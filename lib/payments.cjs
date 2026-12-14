'use strict';
/*
 * 支付服务：PayPal Orders API v2（真实，凭据来自环境变量）或 mock（预览/测试）。
 *
 * 安全不变量：
 *  - 真实模式（PAYPAL_CLIENT_ID/SECRET 齐全）返回的 pay_link 指向 .html 页面并保留内部 order_id；
 *    创建/捕获均带稳定 PayPal-Request-Id（同订单同操作幂等）。
 *  - 真实模式强制合法 HTTPS PUBLIC_BASE_URL，否则拒绝创建（避免生成不可用的 return/cancel URL）。
 *  - capture 与 webhook 只是"调用 PayPal + 返回原始结果"；是否标 paid 由 server 校验金额/币种/引用后决定。
 *  - PAYPAL_API_BASE 仅用于自动化测试指向本地 fake PayPal；生产使用官方 endpoint，无后门逻辑。
 */
const crypto = require('crypto');

const CLIENT_ID = process.env.PAYPAL_CLIENT_ID || '';
const CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET || '';
const MODE = process.env.PAYPAL_MODE || 'sandbox'; // sandbox | live
const OFFICIAL_BASE = MODE === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
// 仅测试注入：指向本地 fake PayPal 服务；生产不设置
const BASE = process.env.PAYPAL_API_BASE || OFFICIAL_BASE;
const WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID || '';
const HOST = process.env.PUBLIC_BASE_URL || '';

const isRealPayPal = !!(CLIENT_ID && CLIENT_SECRET);
const isRealPayPalConfiguredForWebhook = !!(CLIENT_ID && CLIENT_SECRET && WEBHOOK_ID);

function requestId(orderId, op) {
  // 稳定幂等标识：同订单同操作头一致，PayPal 侧去重
  return `YUANU-${orderId}-${op}`;
}

function validPublicBase() {
  try {
    const u = new URL(HOST);
    return u.protocol === 'https:' && u.hostname;
  } catch { return false; }
}

async function paypalAuth() {
  const token = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${token}`,
    },
    body: 'grant_type=client_credentials',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`PayPal auth failed (HTTP ${res.status})`);
  }
  return data.access_token;
}

// 创建 PayPal 订单（真实）或 mock 支付上下文
async function createPayOrder({ orderId, sku, nameEn, amount, currency }) {
  if (!isRealPayPal) {
    // mock 支付链接：由前端调用 /api/payments/mock/capture 模拟支付成功
    return {
      mode: 'mock',
      gatewayOrderId: `MOCK-${orderId}`,
      payLink: `/mock-pay.html?order_id=${encodeURIComponent(orderId)}`,
    };
  }
  if (!validPublicBase()) {
    throw new Error('PUBLIC_BASE_URL must be a valid HTTPS URL in real PayPal mode / 真实 PayPal 模式必须配置合法 HTTPS 的 PUBLIC_BASE_URL');
  }
  const token = await paypalAuth();
  const res = await fetch(`${BASE}/v2/checkout/orders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'PayPal-Request-Id': requestId(orderId, 'create'),
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: orderId,
          custom_id: orderId,
          invoice_id: orderId,
          description: `${nameEn} (${sku})`,
          amount: { currency_code: currency, value: amount.toFixed(2) },
        },
      ],
      application_context: {
        brand_name: 'YuanU Medical Concierge',
        user_action: 'PAY_NOW',
        return_url: `${HOST}/payment-success.html?order_id=${encodeURIComponent(orderId)}`,
        cancel_url: `${HOST}/payment-cancel.html?order_id=${encodeURIComponent(orderId)}`,
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`PayPal create order failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  const approveLink = (data.links || []).find((l) => l.rel === 'approve');
  if (!approveLink || !approveLink.href) {
    throw new Error(`PayPal create order returned no approve link: ${JSON.stringify(data)}`);
  }
  return { mode: 'paypal', gatewayOrderId: data.id, payLink: approveLink.href };
}

// 获取订单状态（真实）
async function getPayPalOrder(gatewayOrderId) {
  const token = await paypalAuth();
  const res = await fetch(`${BASE}/v2/checkout/orders/${encodeURIComponent(gatewayOrderId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

// 捕获（真实）：返回原始响应与 HTTP 状态，是否标 paid 由调用方核对金额/币种/引用后决定
async function capturePayPalOrder(gatewayOrderId, orderId) {
  const token = await paypalAuth();
  const res = await fetch(`${BASE}/v2/checkout/orders/${encodeURIComponent(gatewayOrderId)}/capture`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': requestId(orderId, 'capture'),
    },
    body: '{}',
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// 校验金额/币种/capture 状态与内部订单一致。返回 { valid, reason }
function validateCaptureAgainstOrder(captureData, orderId, amount, currency) {
  if (!captureData || captureData.status !== 'COMPLETED') {
    return { valid: false, reason: 'capture not COMPLETED' };
  }
  const unit = (captureData.purchase_units || [])[0];
  if (!unit) return { valid: false, reason: 'no purchase unit' };
  const refId = unit.reference_id || unit.custom_id || '';
  if (refId !== orderId) return { valid: false, reason: 'order reference mismatch' };
  const captured = (unit.payments && unit.payments.captures && unit.payments.captures[0]) || {};
  if (captured.status !== 'COMPLETED') return { valid: false, reason: 'capture status not COMPLETED' };
  const amt = captured.amount || {};
  if (amt.currency_code !== currency) return { valid: false, reason: 'currency mismatch' };
  if (Number(amt.value) !== Number(amount)) return { valid: false, reason: 'amount mismatch' };
  return { valid: true };
}

// webhook 验签：POST 到 PayPal verify-webhook-signature，
// 只有返回 verification_status=SUCCESS 才认为有效。失败抛错，调用方按 401 处理且订单不变。
async function verifyWebhookSignature(webhookEventBody, headers) {
  if (!WEBHOOK_ID) throw new Error('PAYPAL_WEBHOOK_ID not configured');
  const token = await paypalAuth();
  const authAlgo = headers['paypal-auth-algo'] || '';
  const certUrl = headers['paypal-cert-url'] || '';
  const transmissionId = headers['paypal-transmission-id'] || '';
  const transmissionSig = headers['paypal-transmission-sig'] || '';
  const transmissionTime = headers['paypal-transmission-time'] || '';
  if (!authAlgo || !certUrl || !transmissionId || !transmissionSig || !transmissionTime) {
    throw new Error('Missing PayPal transmission headers');
  }
  const res = await fetch(`${BASE}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      auth_algo: authAlgo,
      cert_url: certUrl,
      transmission_id: transmissionId,
      transmission_sig: transmissionSig,
      transmission_time: transmissionTime,
      webhook_id: WEBHOOK_ID,
      webhook_event: webhookEventBody,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.verification_status !== 'SUCCESS') {
    const err = new Error(`PayPal webhook signature verification failed (${data.verification_status || res.status})`);
    err.verificationStatus = data.verification_status || '';
    throw err;
  }
  return data.verification_status;
}

// 归一化 webhook 事件字段（完整事件类型保留，不做 pop）
function normalizeWebhookEvent(body) {
  const eventType = body.event_type || body.eventType || '';
  const resource = body.resource || {};
  return { eventType, resource };
}

module.exports = {
  isRealPayPal,
  isRealPayPalConfiguredForWebhook,
  createPayOrder,
  getPayPalOrder,
  capturePayPalOrder,
  validateCaptureAgainstOrder,
  verifyWebhookSignature,
  normalizeWebhookEvent,
  requestId,
  validPublicBase,
};