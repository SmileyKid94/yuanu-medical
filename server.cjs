'use strict';
/*
 * YuanU Medical Concierge 服务端
 *  - 静态站点服务：公开文件 allowlist，拒绝后端源码/配置/dotfiles（404），路径边界用 relative 校验
 *  - /api/* 预约-订单-支付闭环（PostgreSQL 或 mock 存储；PayPal v2 或 mock 支付）
 *  - 预览/部署共用：从 .preview 读取 expose_port，fallback 5000；绑定 0.0.0.0
 */
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');

const ROOT = __dirname;
const pricing = require('./config/pricing.js');
const storeM = require('./lib/store.cjs');
const payM = require('./lib/payments.cjs');

// 仅自动化测试环境显式开启（生产绝不设置）：
//  - YUANU_TEST_ALLOW_MOCK_CAPTURE=1 允许真实模式调用 mock capture（验证保护逻辑本身）
const TEST_ALLOW_MOCK_CAPTURE = process.env.YUANU_TEST_ALLOW_MOCK_CAPTURE === '1';

function readPreviewPort() {
  // 平台托管（preview/deploy）注入 PORT 时优先使用；否则读 .preview 的 expose_port；最后 fallback 5000
  if (/^\d+$/.test(String(process.env.PORT || ''))) return Number(process.env.PORT);
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.preview'), 'utf8');
    const m = raw.match(/expose_port\s*=\s*(\d+)/);
    return m ? Number(m[1]) : 5000;
  } catch {
    return 5000;
  }
}
const PORT = readPreviewPort();
const HOST = process.env.HOST || '0.0.0.0';

let store;
let storeInitPromise;

async function initStore() {
  if (store) return store;
  if (!storeInitPromise) {
    storeInitPromise = storeM.init()
      .then((s) => {
        store = s;
        return s;
      })
      .catch((err) => {
        storeInitPromise = null;
        throw err;
      });
  }
  return storeInitPromise;
}

// ---------- 工具 ----------
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readRawBody(req, limit = 2e6) {
  if (req.readableEnded) {
    if (typeof req.rawBody === 'string') return Promise.resolve(req.rawBody);
    if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody.toString('utf8'));
    if (typeof req.body === 'string') return Promise.resolve(req.body);
    if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body.toString('utf8'));
    if (req.body && typeof req.body === 'object') return Promise.resolve(JSON.stringify(req.body));
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(Buffer.concat(chunks).toString('utf8')); }
      catch { reject(new Error('read failed')); }
    });
    req.on('error', reject);
  });
}

function readBody(req, limit = 1e6) {
  if (req.readableEnded && req.body !== undefined) {
    if (typeof req.body === 'string') {
      try { return Promise.resolve(JSON.parse(req.body || '{}')); }
      catch { return Promise.reject(new Error('invalid JSON')); }
    }
    if (Buffer.isBuffer(req.body)) {
      try { return Promise.resolve(JSON.parse(req.body.toString('utf8') || '{}')); }
      catch { return Promise.reject(new Error('invalid JSON')); }
    }
    if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  }
  return readRawBody(req, limit).then((raw) => {
    try { return JSON.parse(raw || '{}'); }
    catch { throw new Error('invalid JSON'); }
  });
}

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function ok(obj) { return { ok: true, ...obj }; }
function fail(msg, code) { return { ok: false, error: msg, code: code || 'invalid_request' }; }

// ---------- API 路由 ----------
async function handleAPI(req, res, urlPath) {
  // 统一价格表（前端页面可引用，保证单一来源）
  if (urlPath === '/api/pricing' && req.method === 'GET') {
    const p = pricing;
    return sendJSON(res, 200, ok({
      currency: p.currency,
      legal: p.legal,
      assessment: p.assessment,
      tiers: p.tiers,
      balanceOf: p.tiers.map((t) => {
        const b = p.balanceOf(t.sku);
        return { sku: b.sku, orderType: b.orderType, price: b.price, balancePrice: b.balancePrice, balanceLabel: b.balanceLabel, nameEn: b.nameEn, nameZh: b.nameZh };
      }),
      paymentConfigured: payM.isRealPayPal,
      storageMode: store ? store.mode : 'pending',
    }));
  }

  // 预约下单：校验 SKU/字段/同意（最小必要）/幂等 → booking+consents+order → 创建支付
  if (urlPath === '/api/booking' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch { return sendJSON(res, 400, fail('Invalid JSON body')); }
    const { sku, name, email, phone, wechat, preferredDate, adminNote, idempotencyKey, termsVersion, privacyVersion, sensitiveConsent, crossBorderConsent, assessmentOrderId, providesHealthInfo } = body || {};

    const allowed = pricing.allowedSkus();
    if (!allowed.includes(sku)) return sendJSON(res, 400, fail('Unknown or non-whitelisted SKU', 'invalid_sku'));
    if (!name || typeof name !== 'string' || !name.trim()) return sendJSON(res, 400, fail('Name is required', 'missing_name'));
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJSON(res, 400, fail('A valid email is required', 'invalid_email'));
    if (!termsVersion || !privacyVersion) {
      return sendJSON(res, 400, fail('Terms and privacy consent are required', 'missing_consent'));
    }
    // 同意记录必须绑定当前有效法律版本（见 config/pricing.js legal 字段），阻止旧版本 / 伪版本写入
    if (termsVersion !== pricing.legal.termsVersion || privacyVersion !== pricing.legal.privacyVersion) {
      return sendJSON(res, 400, fail('Consent version is outdated. Please refresh the booking page and try again. / 同意条款版本已过期，请刷新预约页面后重试。', 'consent_version_outdated'));
    }
    // 同意最小必要：仅当客户选择提供健康信息时，才强制敏感个人信息单独同意；
    // 普通行政备注与空备注不要求 sensitiveConsent，也不默认预勾选。
    const healthInfo = providesHealthInfo === true;
    if (healthInfo && sensitiveConsent !== true) {
      return sendJSON(res, 400, fail('You chose to share health information. Please give your separate consent for sensitive personal information, or do not share health details. / 您选择提供健康信息，请为敏感个人信息单独同意，或不要提供健康信息详情。', 'missing_sensitive_consent'));
    }
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return sendJSON(res, 400, fail('Idempotency key is required', 'missing_idempotency'));
    }

    // 计算金额（服务端绝不信任客户端金额）
    let orderType, listPrice, discount = 0, amountDue, refAssessmentOrderId = null;
    if (sku === 'pre_assessment_249') {
      if (assessmentOrderId || body.balanceMode) return sendJSON(res, 400, fail('Assessment order cannot reference another order', 'invalid_assessment'));
      orderType = 'assessment';
      listPrice = pricing.assessment.price;
      amountDue = listPrice;
    } else {
      const tier = pricing.tierBySku(sku);
      if (!tier) return sendJSON(res, 400, fail('Unknown tier', 'invalid_sku'));
      listPrice = tier.price;
      if (body.balanceMode === true) {
        if (!assessmentOrderId) return sendJSON(res, 400, fail('Assessment order id is required for balance payment', 'missing_assessment_id'));
        orderType = 'balance';
        refAssessmentOrderId = assessmentOrderId;
        discount = pricing.assessment.price;
        amountDue = listPrice - discount;
      } else {
        orderType = 'full_service';
        amountDue = listPrice;
      }
    }

    // 幂等指纹：同 idempotencyKey + 同指纹才重放；同键不同 payload 拒绝
    const idemKey = String(idempotencyKey || '');
    const fingerprint = store.fingerprint({
      sku, email, name, phone, wechat, adminNote,
      orderType, balanceMode: body.balanceMode === true, assessmentOrderId: refAssessmentOrderId,
      providesHealthInfo: healthInfo, sensitiveConsent: sensitiveConsent === true,
      crossBorderConsent: crossBorderConsent === true,
    });
    if (idemKey) {
      const existing = await store.findOrderByIdempotency(idemKey, fingerprint);
      if (existing) {
        if (!existing.same) {
          return sendJSON(res, 409, fail('Idempotency key was already used with a different request (sku/email/amount/order type) / 该幂等键已用于不同的请求', 'idempotency_conflict'));
        }
        // 同键同 payload：重放首次订单。支付上下文从首次记录读取，绝不伪造 mock 链接
        const o = existing.order;
        const payCtx = await store.getPaymentContext(o.order_id);
        return sendJSON(res, 200, ok({
          booking_id: o.booking_id,
          order_id: o.order_id,
          order_type: o.order_type,
          sku: o.sku,
          list_price: o.list_price,
          discount_amount: o.discount_amount,
          amount_due: o.amount_due,
          currency: o.currency || pricing.currency,
          payment_status: o.payment_status,
          payment_mode: payCtx ? payCtx.gateway : null,
          payment_configured: payM.isRealPayPal,
          pay_link: payCtx && payCtx.pay_link ? payCtx.pay_link : null,
          idempotent: true,
        }));
      }
    }

    // 创建 booking（一次，唯一域对象；idempotency_key 唯一约束兜底重复键）
    const bookingRow = await store.createBooking({
      bookingId: genId('bk'), name: name.trim(), email: email.trim(), phone: phone || '',
      wechat: wechat || '', preferredDate: preferredDate || '',
      adminNote: (adminNote || '').slice(0, 500), idempotencyKey: idemKey, fingerprint,
    });
    // mock 返回 camelCase bookingId、PG 返回 snake_case booking_id —— 归一化为领域值，
    // 下游 consent/order/响应统一使用，避免 PG 下 undefined 导致 500。
    const bookingId = bookingRow && (bookingRow.bookingId || bookingRow.booking_id);
    if (!bookingId) {
      return sendJSON(res, 500, fail('Booking could not be created', 'booking_create_failed'));
    }

    // 创建同意记录（敏感同意按客户实际选择记录，不捆绑所有订单）
    await store.createConsent({
      consentId: genId('cons'), bookingId, termsVersion, privacyVersion,
      sensitive: sensitiveConsent === true, crossBorder: crossBorderConsent === true,
      healthInfo, sensitiveOffered: sensitiveConsent === true,
    });

    // 创建订单：balance 走原子流程（事务/关键段 + 唯一约束），其他直接插入
    const orderId = genId('ord');
    let order;
    if (orderType === 'balance') {
      try {
        order = await store.createBalanceOrder({
          orderId, bookingId, sku, orderType, listPrice, discount, amountDue,
          currency: pricing.currency, assessmentOrderId: refAssessmentOrderId,
        }, email.trim());
      } catch (e) {
        if (e instanceof storeM.StoreError) {
          return sendJSON(res, 400, fail(e.message, e.code));
        }
        throw e;
      }
    } else {
      order = await store.createOrder({
        orderId, bookingId, sku, orderType, listPrice, discount, amountDue,
        currency: pricing.currency, assessmentOrderId: refAssessmentOrderId,
      });
    }

    // 创建支付订单：失败时订单保留（payment_status=created），同键重试可重建支付，不伪造链接
    let payCtx;
    try {
      payCtx = await payM.createPayOrder({
        orderId, sku,
        nameEn: sku === 'pre_assessment_249' ? pricing.assessment.nameEn : (pricing.tierBySku(sku) || {}).nameEn || sku,
        amount: amountDue, currency: pricing.currency,
      });
    } catch (e) {
      console.error('[booking] pay creation failed:', e.message);
      return sendJSON(res, 502, fail('Payment provider temporarily unavailable, please retry', 'payment_provider_error'));
    }
    await store.createPayment({
      paymentId: genId('pay'), orderId, gateway: payCtx.mode,
      gatewayOrderId: payCtx.gatewayOrderId, payLink: payCtx.payLink,
      amount: amountDue, currency: pricing.currency, status: 'initiated',
    });
    if (payCtx.gatewayOrderId) {
      await store.updateOrderPaymentStatus(orderId, 'created', payCtx.gatewayOrderId);
    }

    return sendJSON(res, 201, ok({
      booking_id: bookingId,
      order_id: orderId,
      order_type: orderType,
      sku, list_price: listPrice, discount_amount: discount, amount_due: amountDue,
      currency: pricing.currency,
      payment_mode: payCtx.mode,
      payment_configured: payM.isRealPayPal,
      pay_link: payCtx.payLink,
    }));
  }

  // 查询订单状态（成功页等）：返回 booking_id，不暴露 contact_email 等个人信息
  if (urlPath.startsWith('/api/orders/') && req.method === 'GET') {
    const orderId = decodeURIComponent(urlPath.slice('/api/orders/'.length));
    const order = await store.getOrder(orderId);
    if (!order) return sendJSON(res, 404, fail('Order not found', 'not_found'));
    return sendJSON(res, 200, ok({
      order_id: order.order_id,
      booking_id: order.booking_id,
      sku: order.sku,
      order_type: order.order_type,
      list_price: order.list_price,
      discount_amount: order.discount_amount,
      amount_due: order.amount_due,
      currency: order.currency,
      payment_status: order.payment_status,
    }));
  }

  // mock 支付捕获：仅测试模式可用。真实 PayPal 模式下必须显式测试环境变量才允许（用来验证保护本身）；
  // 生产配置下直接 404，绝不能通过 mock capture 把订单标 paid。
  if (urlPath === '/api/payments/mock/capture' && req.method === 'POST') {
    let body; try { body = await readBody(req); } catch { return sendJSON(res, 400, fail('Invalid JSON')); }
    const { order_id: orderId } = body || {};
    if (!orderId) return sendJSON(res, 400, fail('order_id required', 'missing_order_id'));
    if (payM.isRealPayPal && !TEST_ALLOW_MOCK_CAPTURE) {
      return sendJSON(res, 404, fail('Mock capture is disabled in real payment mode', 'mock_capture_disabled'));
    }
    const order = await store.getOrder(orderId);
    if (!order) return sendJSON(res, 404, fail('Order not found', 'not_found'));
    const status = order.payment_status;
    if (status === 'paid') return sendJSON(res, 200, ok({ order_id: orderId, status: 'paid', message: 'Already paid' }));
    await store.updateOrderPaymentStatus(orderId, 'paid');
    await store.markPaymentSuccessByOrder(orderId);
    return sendJSON(res, 200, ok({ order_id: orderId, status: 'paid' }));
  }

  // 真实 PayPal 返回后的服务端确认捕获：校验内部 order_id + token 等于订单 gateway_order_id，
  // 调用 Orders API capture，校验 COMPLETED/引用/金额/币种后才标 paid；重复返回幂等不重复扣款。
  if (urlPath === '/api/payments/paypal/confirm' && req.method === 'POST') {
    if (!payM.isRealPayPal) {
      return sendJSON(res, 400, fail('Real PayPal is not configured', 'paypal_not_configured'));
    }
    let body; try { body = await readBody(req); } catch { return sendJSON(res, 400, fail('Invalid JSON')); }
    const { order_id: orderId, token } = body || {};
    if (!orderId || !token) return sendJSON(res, 400, fail('order_id and token are required', 'missing_capture_fields'));
    const order = await store.getOrder(orderId);
    if (!order) return sendJSON(res, 404, fail('Order not found', 'not_found'));
    if (order.gateway_order_id !== token) {
      return sendJSON(res, 400, fail('Token does not match this order', 'token_mismatch'));
    }
    if (order.payment_status === 'paid') {
      return sendJSON(res, 200, ok({ order_id: orderId, status: 'paid', message: 'Already paid' }));
    }
    const cap = await payM.capturePayPalOrder(token, orderId);
    if (!cap.ok) {
      await store.updateOrderPaymentStatus(orderId, 'failed', token);
      console.error('[paypal confirm] capture failed:', cap.status, JSON.stringify(cap.data).slice(0, 400));
      return sendJSON(res, 502, fail('PayPal capture failed; no payment was recorded', 'paypal_capture_error'));
    }
    const v = payM.validateCaptureAgainstOrder(cap.data, orderId, order.amount_due, order.currency);
    if (!v.valid) {
      await store.updateOrderPaymentStatus(orderId, 'failed', token);
      console.error('[paypal confirm] capture validation failed:', v.reason, JSON.stringify(cap.data).slice(0, 400));
      return sendJSON(res, 502, fail('PayPal capture could not be verified; no payment was recorded', 'paypal_verification_error'));
    }
    await store.updateOrderPaymentStatus(orderId, 'paid', token);
    await store.markPaymentSuccessByOrder(orderId);
    return sendJSON(res, 200, ok({ order_id: orderId, status: 'paid' }));
  }

  // PayPal webhook：验签 → 幂等去重 → 完整事件类型 + 金额/币种/引用绑定后才更新订单。
  // 未配置真实 PayPal（无验签能力）时拒绝处理，不允许未验签事件改动订单状态。
  if (urlPath === '/api/payments/webhook/paypal' && req.method === 'POST') {
    const rawBody = await readRawBody(req);
    let body; try { body = JSON.parse(rawBody); } catch { return sendJSON(res, 400, fail('Invalid JSON')); }

    if (!payM.isRealPayPalConfiguredForWebhook) {
      return sendJSON(res, 401, fail('Webhook signature verification is not configured (PAYPAL_WEBHOOK_ID required)', 'webhook_not_configured'));
    }
    // 验签在前，失败则订单不变，返回 401
    try {
      await payM.verifyWebhookSignature(body, req.headers);
    } catch (e) {
      console.error('[webhook] signature verification failed:', e.message, e.verificationStatus || '');
      return sendJSON(res, 401, fail('Webhook signature verification failed', 'webhook_verification_failed'));
    }

    const gatewayEventId = (body.id) || (body.event_id) || '';
    const { eventType, resource } = payM.normalizeWebhookEvent(body);
    // 先落库（唯一约束幂等），冲突视为重复事件
    const inserted = await store.savePaymentEvent({
      eventId: genId('pe'), gateway: 'paypal', gatewayEventId,
      eventType, payload: rawBody, verified: true,
    });
    if (!inserted) {
      return sendJSON(res, 200, ok({ deduped: true, event_type: eventType }));
    }

    // CHECKOUT.ORDER.APPROVED：只能标 approved（created → approved），绝不标 paid，也不回退 paid
    if (eventType === 'CHECKOUT.ORDER.APPROVED') {
      const orderId = (resource && resource.custom_id) || (body.custom_id) || '';
      if (orderId) {
        const order = await store.getOrder(orderId);
        if (order && order.payment_status === 'created') {
          await store.updateOrderPaymentStatus(orderId, 'approved', resource.id || body.id || '');
        }
      }
      return sendJSON(res, 200, ok({ received: true, event_type: eventType }));
    }

    // 仅 PAYMENT.CAPTURE.COMPLETED 且 capture=COMPLETED、引用/金额/币种一致才标 paid
    if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
      const orderId = (resource && resource.custom_id) ||
        (resource && resource.supplementary_data && resource.supplementary_data.related_ids && resource.supplementary_data.related_ids.order_id) || '';
      const order = orderId ? await store.getOrder(orderId) : null;
      if (order) {
        const capture = resource || {};
        const capStatus = (capture.status || '').toUpperCase();
        const amt = capture.amount || {};
        const refId = capture.custom_id || '';
        const currencyOk = amt.currency_code === order.currency;
        const amountOk = Number(amt.value) === Number(order.amount_due);
        const refOk = refId === orderId;
        if (capStatus === 'COMPLETED' && currencyOk && amountOk && refOk) {
          // 幂等：paid 不重复更新，approved 不回退
          if (order.payment_status !== 'paid') {
            await store.updateOrderPaymentStatus(orderId, 'paid', resource.id || body.id || '');
            await store.markPaymentSuccessByOrder(orderId);
          }
        } else {
          console.error('[webhook] capture validation mismatch:', { capStatus, currencyOk, amountOk, refOk });
        }
      }
      return sendJSON(res, 200, ok({ received: true, event_type: eventType }));
    }

    // 其他事件：仅记录，不改订单
    return sendJSON(res, 200, ok({ received: true, event_type: eventType }));
  }

  return sendJSON(res, 404, fail('API route not found', 'not_found'));
}

// ---------- 静态资源：公开文件 allowlist ----------
// 只暴露：根目录 .html 页面、assets/**、robots.txt、sitemap.xml、favicon 资产。
// 后端源码（server.cjs、lib/、db/、scripts/、config/、tests/、package*.json、lock、AGENTS.md、
// .coze/.preview 等 dotfiles）一律 404，不暴露存在性。
function isPublicStatic(urlPath) {
  if (!urlPath.startsWith('/')) return false;
  if (urlPath === '/' ) return true;
  const norm = urlPath.replace(/\\/g, '/');
  // dotfile 或含 dotfile 段：.coze、.preview、.git 等一律拒绝
  if (norm.split('/').some((seg) => seg.startsWith('.'))) return false;
  if (norm === '/robots.txt' || norm === '/sitemap.xml' || norm === '/favicon.ico' || norm === '/favicon.svg') return true;
  if (norm.startsWith('/assets/')) return true;
  if (/^\/[^/]+\.html$/i.test(norm)) return true; // 仅仓库根 .html 文件
  return false;
}

function serveStatic(res, urlPath) {
  if (!isPublicStatic(urlPath)) {
    fs.readFile(path.join(ROOT, '404.html'), (e404, notFound) => {
      if (e404) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(notFound);
    });
    return;
  }
  let filePath;
  try {
    filePath = path.normalize(path.join(ROOT, decodeURIComponent(urlPath)));
  } catch {
    filePath = path.normalize(path.join(ROOT, '/'));
  }
  // 路径边界：用相对路径判断，避免 string startsWith 前缀误判
  const rel = path.relative(ROOT, filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isDirectory()) filePath = path.join(filePath, 'index.html');
    fs.readFile(filePath, (readErr, data) => {
      if (readErr) {
        if (readErr.code === 'ENOENT') {
          fs.readFile(path.join(ROOT, '404.html'), (e404, notFound) => {
            if (e404) { res.writeHead(404); res.end('Not Found'); return; }
            res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(notFound);
          });
          return;
        }
        res.writeHead(500); res.end('Server Error'); return;
      }
      const mime = {
        '.html': 'text/html; charset=utf-8',
        '.htm': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.ico': 'image/x-icon',
        '.avif': 'image/avif',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.txt': 'text/plain; charset=utf-8',
        '.xml': 'application/xml',
        '.pdf': 'application/pdf',
      };
      res.writeHead(200, { 'Content-Type': mime[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
  });
}

// ---------- 入口 ----------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const urlPath = u.pathname;
  if (urlPath.startsWith('/api/')) {
    handleAPI(req, res, urlPath).catch((e) => {
      console.error('[api] unexpected error:', e);
      if (!res.headersSent) sendJSON(res, 500, fail('Internal server error', 'internal_error'));
    });
    return;
  }
  serveStatic(res, urlPath);
});

if (require.main === module) {
  (async () => {
    await initStore();
    server.listen(PORT, HOST, () => {
      console.log(`YuanU server listening on ${HOST}:${PORT} (db=${store.mode}, paypal=${payM.isRealPayPal ? 'real' : 'mock'})`);
    });
  })();
}

module.exports = {
  handleAPI,
  initStore,
  serveStatic,
  sendJSON,
  fail,
};