'use strict';
/*
 * 存储层：PostgreSQL（PGDATABASE_URL 存在时）或 mock 文件存储（预览/测试）。
 * mock 模式会在启动日志明确标注，且绝不冒充生产持久化。
 *
 * 关键不变量：
 *  - balance（$249 抵扣）必须原子完成：校验已支付同客户 assessment + 创建 balance 订单，
 *    同一事务/关键段内完成，靠数据库唯一约束（uq_orders_assessment_once）兜底并发。
 *  - 幂等重放：同 idempotencyKey + 同指纹才重放首次订单；同键不同 payload 返回冲突。
 *  - payments.pay_link 保存首次支付上下文，重放时不伪造 mock 链接。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Vercel 的 Supabase 集成注入的是 POSTGRES_URL*，不是安装说明里的 PGDATABASE_URL。
// Supabase 直连主机经常只有 IPv6，Vercel 函数访问不到。事务池（6543）又不支持
// node-pg 的参数化查询。因此在 Vercel 上把连接改到同一主机的 5432 会话池。
function resolveDatabaseUrl() {
  if (process.env.PGDATABASE_URL) return process.env.PGDATABASE_URL;
  if (process.env.VERCEL && process.env.POSTGRES_URL) {
    const url = new URL(process.env.POSTGRES_URL);
    url.port = '5432';
    url.searchParams.delete('pgbouncer');
    url.searchParams.set('sslmode', 'no-verify');
    return url.toString();
  }
  return process.env.POSTGRES_URL_NON_POOLING
    || process.env.POSTGRES_URL
    || '';
}
const DB_URL = resolveDatabaseUrl();

function sqlStatements(sql) {
  return sql
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.split('\n').some((line) => {
      const trimmed = line.trim();
      return trimmed && !trimmed.startsWith('--');
    }));
}

function rid(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

// 业务异常：与 HTTP 层解耦，由 store 抛出，server 捕获后映射为响应
class StoreError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// ---------------- Postgres 实现 ----------------
async function createPgStore() {
  const { Pool } = require('pg');
  const useSupabaseSsl = /supabase\.(co|com)/i.test(DB_URL);
  const pool = new Pool({
    connectionString: DB_URL,
    max: process.env.VERCEL ? 1 : 10,
    ssl: useSupabaseSsl ? { rejectUnauthorized: false } : undefined,
  });
  await pool.query(`SELECT 1`);
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  for (const statement of sqlStatements(schema)) {
    await pool.query(statement);
  }

  const DEFAULT_FIELDS = `o.order_id, o.booking_id, o.sku, o.order_type, o.list_price, o.discount_amount, o.amount_due, o.currency, o.assessment_order_id, o.payment_status, o.gateway_order_id`;

  const store = {
    mode: 'postgres',

    // 幂等指纹：稳定序列化请求关键字段
    fingerprint(payload) {
      const stable = JSON.stringify({
        sku: payload.sku || '',
        email: String(payload.email || '').trim().toLowerCase(),
        name: String(payload.name || '').trim(),
        phone: String(payload.phone || '').trim(),
        wechat: String(payload.wechat || '').trim(),
        adminNote: String(payload.adminNote || '').slice(0, 500),
        orderType: payload.orderType || '',
        balanceMode: payload.balanceMode === true,
        assessmentOrderId: payload.assessmentOrderId || '',
        providesHealthInfo: payload.providesHealthInfo === true,
        sensitiveConsent: payload.sensitiveConsent === true,
        crossBorderConsent: payload.crossBorderConsent === true,
      });
      return crypto.createHash('sha256').update(stable).digest('hex');
    },

    mapOrderRow(r) {
      return {
        order_id: r.order_id,
        booking_id: r.booking_id,
        sku: r.sku,
        order_type: r.order_type,
        list_price: Number(r.list_price),
        discount_amount: Number(r.discount_amount || 0),
        amount_due: Number(r.amount_due),
        currency: r.currency,
        assessment_order_id: r.assessment_order_id,
        payment_status: r.payment_status,
        gateway_order_id: r.gateway_order_id,
      };
    },

    async createBooking(b) {
      const res = await pool.query(
        `INSERT INTO bookings (booking_id, customer_name, contact_email, contact_phone, contact_wechat, preferred_date, admin_note, idempotency_key, request_fingerprint)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [b.bookingId, b.name, b.email, b.phone || null, b.wechat || null, b.preferredDate || null, b.adminNote || '', b.idempotencyKey || null, b.fingerprint || null]
      );
      return res.rows[0];
    },
    async getBookingByOrder(orderId) {
      const res = await pool.query(
        `SELECT b.* FROM bookings b JOIN orders o ON o.booking_id = b.booking_id WHERE o.order_id = $1`, [orderId]);
      return res.rows[0] || null;
    },
    // 幂等：按 idempotency_key + 指纹查询已存在订单。
    // 返回 { order: <mapOrderRow>, fingerprint, same: boolean }
    async findOrderByIdempotency(idempotencyKey, fingerprint) {
      const res = await pool.query(
        `SELECT b.request_fingerprint AS fingerprint, ${DEFAULT_FIELDS}
         FROM bookings b JOIN orders o ON o.booking_id = b.booking_id
         WHERE b.idempotency_key = $1 AND o.sku = (SELECT o2.sku FROM orders o2 JOIN bookings b2 ON b2.booking_id = o2.booking_id WHERE b2.idempotency_key = $1 ORDER BY o2.created_at DESC LIMIT 1)
         ORDER BY o.created_at DESC LIMIT 1`,
        [idempotencyKey]
      );
      if (!res.rows[0]) return null;
      const row = res.rows[0];
      return { order: store.mapOrderRow(row), fingerprint: row.fingerprint, same: (row.fingerprint === fingerprint) };
    },
    async getPaymentContext(orderId) {
      const res = await pool.query(
        `SELECT payment_id, order_id, gateway, gateway_order_id, pay_link, status FROM payments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [orderId]);
      return res.rows[0] || null;
    },
    async createConsent(c) {
      await pool.query(
        `INSERT INTO consents (consent_id, booking_id, terms_version, privacy_version, sensitive_consent, cross_border_consent, health_info_flag, sensitive_offered)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [c.consentId, c.bookingId, c.termsVersion, c.privacyVersion, c.sensitiveOffered === true, c.crossBorder === true, c.healthInfo === true, c.sensitive === true]
      );
    },
    // 普通订单创建（assessment / full_service），无并发敏感点
    async createOrder(o) {
      const res = await pool.query(
        `INSERT INTO orders (order_id, booking_id, sku, order_type, list_price, discount_amount, amount_due, currency, assessment_order_id, payment_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'created') RETURNING *`,
        [o.orderId, o.bookingId, o.sku, o.orderType, o.listPrice, o.discount, o.amountDue, o.currency, o.assessmentOrderId || null]
      );
      return store.mapOrderRow(res.rows[0]);
    },
    // balance 抵扣：事务内校验"已支付同客户 assessment + 创建订单"，唯一约束冲突 → assessment_used
    async createBalanceOrder(o, email) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const used = await client.query(
          `SELECT 1 FROM orders WHERE assessment_order_id = $1 FOR UPDATE`, [o.assessmentOrderId]);
        if (used.rowCount > 0) {
          await client.query('ROLLBACK');
          throw new StoreError('This $249 assessment has already been applied / 该 249 美元评估服务已被使用', 'assessment_used');
        }
        const assess = await client.query(
          `SELECT o.* FROM orders o JOIN bookings b ON b.booking_id = o.booking_id
           WHERE o.order_id = $1 AND lower(b.contact_email) = lower($2)
             AND o.order_type = 'assessment' AND o.payment_status = 'paid'`,
          [o.assessmentOrderId, email]);
        if (assess.rowCount === 0) {
          await client.query('ROLLBACK');
          throw new StoreError('Assessment order not found, not paid, or not linked to this email', 'invalid_assessment');
        }
        const res = await client.query(
          `INSERT INTO orders (order_id, booking_id, sku, order_type, list_price, discount_amount, amount_due, currency, assessment_order_id, payment_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'created') RETURNING *`,
          [o.orderId, o.bookingId, o.sku, o.orderType, o.listPrice, o.discount, o.amountDue, o.currency, o.assessmentOrderId]
        );
        await client.query('COMMIT');
        return store.mapOrderRow(res.rows[0]);
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* 连接可能已断 */ }
        if (e.code === '23505') {
          throw new StoreError('This $249 assessment has already been applied / 该 249 美元评估服务已被使用', 'assessment_used');
        }
        throw e;
      } finally {
        client.release();
      }
    },
    async getOrder(orderId) {
      const res = await pool.query(`SELECT * FROM orders WHERE order_id = $1`, [orderId]);
      return res.rows[0] ? store.mapOrderRow(res.rows[0]) : null;
    },
    async updateOrderPaymentStatus(orderId, status, gatewayOrderId) {
      await pool.query(
        `UPDATE orders SET payment_status = $2, updated_at = now(),
           gateway_order_id = COALESCE($3, gateway_order_id)
         WHERE order_id = $1`, [orderId, status, gatewayOrderId || null]);
    },
    async createPayment(p) {
      await pool.query(
        `INSERT INTO payments (payment_id, order_id, gateway, gateway_order_id, pay_link, amount, currency, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [p.paymentId, p.orderId, p.gateway, p.gatewayOrderId || null, p.payLink || null, p.amount, p.currency, p.status]
      );
    },
    async updatePaymentStatus(paymentId, status) {
      await pool.query(`UPDATE payments SET status = $2, updated_at = now() WHERE payment_id = $1`, [paymentId, status]);
    },
    async markPaymentSuccessByOrder(orderId) {
      await pool.query(`UPDATE payments SET status = 'success', captured_at = now(), updated_at = now() WHERE order_id = $1`, [orderId]);
    },
    // 返回 true=新插入；false=已存在（唯一约束幂等，不依赖 check-then-insert）
    async savePaymentEvent(ev) {
      const res = await pool.query(
        `INSERT INTO payment_events (event_id, gateway, gateway_event_id, event_type, payload, verified, processed_at)
         VALUES ($1,$2,$3,$4,$5,$6, now())
         ON CONFLICT (gateway_event_id) DO NOTHING`,
        [ev.eventId, ev.gateway, ev.gatewayEventId, ev.eventType, ev.payload, ev.verified]
      );
      return (res.rowCount || 0) > 0;
    },
    async eventExists(gatewayEventId) {
      const res = await pool.query(`SELECT 1 FROM payment_events WHERE gateway_event_id = $1`, [gatewayEventId]);
      return (res.rowCount || 0) > 0;
    },
    // 校验 balance 前置（用于返回前端描述性错误；实际防并发由 createBalanceOrder 的约束承担）
    async findUsableAssessment(email, assessmentOrderId) {
      const res = await pool.query(
        `SELECT o.* FROM orders o JOIN bookings b ON b.booking_id = o.booking_id
         WHERE o.order_id = $1 AND lower(b.contact_email) = lower($2)
           AND o.order_type = 'assessment' AND o.payment_status = 'paid'`,
        [assessmentOrderId, email]);
      return res.rows[0] || null;
    },
    async isAssessmentUsed(assessmentOrderId) {
      const res = await pool.query(
        `SELECT 1 FROM orders WHERE assessment_order_id = $1`, [assessmentOrderId]);
      return (res.rowCount || 0) > 0;
    },
    async close() { await pool.end(); },
  };
  return store;
}

// ---------------- Mock 文件存储 ----------------
const MOCK_FILE = process.env.MOCK_DB_FILE || '/tmp/yuanu-mock-db.json';
function loadMock() {
  try {
    return JSON.parse(fs.readFileSync(MOCK_FILE, 'utf8'));
  } catch {
    return { bookings: [], consents: [], orders: [], payments: [], events: [] };
  }
}
function saveMock(data) {
  fs.mkdirSync(path.dirname(MOCK_FILE), { recursive: true });
  fs.writeFileSync(MOCK_FILE, JSON.stringify(data, null, 2));
}

// Mock 关键段：Node 单线程内，同步完成 load→校验→写入→save 即无可交错窗口。
function createMockStore() {
  const store = {
    mode: 'mock',

    fingerprint(payload) {
      const stable = JSON.stringify({
        sku: payload.sku || '',
        email: String(payload.email || '').trim().toLowerCase(),
        name: String(payload.name || '').trim(),
        phone: String(payload.phone || '').trim(),
        wechat: String(payload.wechat || '').trim(),
        adminNote: String(payload.adminNote || '').slice(0, 500),
        orderType: payload.orderType || '',
        balanceMode: payload.balanceMode === true,
        assessmentOrderId: payload.assessmentOrderId || '',
        providesHealthInfo: payload.providesHealthInfo === true,
        sensitiveConsent: payload.sensitiveConsent === true,
        crossBorderConsent: payload.crossBorderConsent === true,
      });
      return crypto.createHash('sha256').update(stable).digest('hex');
    },

    mapOrderRow(x) {
      return {
        order_id: x.orderId,
        booking_id: x.bookingId,
        sku: x.sku,
        order_type: x.orderType,
        list_price: x.listPrice,
        discount_amount: x.discount,
        amount_due: x.amountDue,
        currency: x.currency,
        assessment_order_id: x.assessmentOrderId,
        payment_status: x.paymentStatus,
        gateway_order_id: x.gatewayOrderId,
      };
    },

    async createBooking(b) {
      const data = loadMock();
      data.bookings.push({ bookingId: b.bookingId, name: b.name, email: b.email, phone: b.phone || '', wechat: b.wechat || '', preferredDate: b.preferredDate || '', adminNote: b.adminNote || '', idempotencyKey: b.idempotencyKey || '', fingerprint: b.fingerprint || null, status: 'pending', createdAt: new Date().toISOString() });
      saveMock(data); return data.bookings[data.bookings.length - 1];
    },
    async getBookingByOrder(orderId) {
      const data = loadMock();
      const o = data.orders.find((x) => x.orderId === orderId);
      return o ? data.bookings.find((b) => b.bookingId === o.bookingId) || null : null;
    },
    async findOrderByIdempotency(idempotencyKey, fingerprint) {
      const data = loadMock();
      const bk = data.bookings.find((b) => b.idempotencyKey === idempotencyKey);
      if (!bk) return null;
      const o = data.orders.find((x) => x.bookingId === bk.bookingId);
      if (!o) return null;
      const row = store.mapOrderRow(o);
      return { order: row, fingerprint: bk.fingerprint || null, same: (bk.fingerprint === fingerprint) };
    },
    async getPaymentContext(orderId) {
      const data = loadMock();
      const p = data.payments.filter((x) => x.orderId === orderId).pop();
      if (!p) return null;
      // 归一化为 PG 行同构（pay_link/gateway/gateway_order_id），供重放分支读取
      return {
        payment_id: p.paymentId,
        order_id: p.orderId,
        gateway: p.gateway,
        gateway_order_id: p.gatewayOrderId || null,
        pay_link: p.payLink || null,
        status: p.status,
      };
    },
    async createConsent(c) {
      const data = loadMock();
      data.consents.push({ consentId: c.consentId, bookingId: c.bookingId, termsVersion: c.termsVersion, privacyVersion: c.privacyVersion, sensitive: c.sensitive === true, crossBorder: c.crossBorder === true, healthInfo: c.healthInfo === true, sensitiveOffered: c.sensitive === true, createdAt: new Date().toISOString() });
      saveMock(data);
    },
    async createOrder(o) {
      const data = loadMock();
      const row = { orderId: o.orderId, bookingId: o.bookingId, sku: o.sku, orderType: o.orderType, listPrice: o.listPrice, discount: o.discount, amountDue: o.amountDue, currency: o.currency, assessmentOrderId: o.assessmentOrderId || null, gatewayOrderId: null, paymentStatus: 'created', createdAt: new Date().toISOString() };
      data.orders.push(row);
      saveMock(data); return store.mapOrderRow(row);
    },
    // balance 抵扣：同步关键段（load→校验→push→save 无 await 间隙）
    async createBalanceOrder(o, email) {
      const data = loadMock();
      const used = data.orders.some((x) => x.assessmentOrderId === o.assessmentOrderId);
      if (used) throw new StoreError('This $249 assessment has already been applied / 该 249 美元评估服务已被使用', 'assessment_used');
      const assess = data.orders.find((x) => {
        if (!(x.orderId === o.assessmentOrderId && x.orderType === 'assessment' && x.paymentStatus === 'paid')) return false;
        const bk = data.bookings.find((b) => b.bookingId === x.bookingId);
        return bk && String(bk.email).toLowerCase() === String(email).toLowerCase();
      });
      if (!assess) throw new StoreError('Assessment order not found, not paid, or not linked to this email', 'invalid_assessment');
      const row = { orderId: o.orderId, bookingId: o.bookingId, sku: o.sku, orderType: o.orderType, listPrice: o.listPrice, discount: o.discount, amountDue: o.amountDue, currency: o.currency, assessmentOrderId: o.assessmentOrderId, gatewayOrderId: null, paymentStatus: 'created', createdAt: new Date().toISOString() };
      data.orders.push(row);
      saveMock(data);
      return store.mapOrderRow(row);
    },
    async getOrder(orderId) {
      const data = loadMock();
      const o = data.orders.find((x) => x.orderId === orderId);
      return o ? store.mapOrderRow(o) : null;
    },
    async updateOrderPaymentStatus(orderId, status, gatewayOrderId) {
      const data = loadMock();
      const o = data.orders.find((x) => x.orderId === orderId);
      if (o) { o.paymentStatus = status; if (gatewayOrderId) o.gatewayOrderId = gatewayOrderId; saveMock(data); }
    },
    async createPayment(p) {
      const data = loadMock();
      data.payments.push({ paymentId: p.paymentId, orderId: p.orderId, gateway: p.gateway, gatewayOrderId: p.gatewayOrderId || null, payLink: p.payLink || null, amount: p.amount, currency: p.currency, status: p.status, createdAt: new Date().toISOString() });
      saveMock(data);
    },
    async updatePaymentStatus(paymentId, status) {
      const data = loadMock();
      const p = data.payments.find((x) => x.paymentId === paymentId);
      if (p) { p.status = status; saveMock(data); }
    },
    async markPaymentSuccessByOrder(orderId) {
      const data = loadMock();
      let p = null;
      data.payments.forEach((x) => { if (x.orderId === orderId) p = x; });
      if (p) { p.status = 'success'; saveMock(data); }
      return !!p;
    },
    // mock 端同样保证幂等：同 gatewayEventId 只插入一次
    async savePaymentEvent(ev) {
      const data = loadMock();
      if (data.events.some((e) => e.gatewayEventId === ev.gatewayEventId)) return false;
      data.events.push({ ...ev, createdAt: new Date().toISOString() });
      saveMock(data);
      return true;
    },
    async eventExists(gatewayEventId) {
      const data = loadMock();
      return data.events.some((e) => e.gatewayEventId === gatewayEventId);
    },
    async findUsableAssessment(email, assessmentOrderId) {
      const data = loadMock();
      const assess = data.orders.find((x) => {
        if (!(x.orderId === assessmentOrderId && x.orderType === 'assessment' && x.paymentStatus === 'paid')) return false;
        const bk = data.bookings.find((b) => b.bookingId === x.bookingId);
        return bk && String(bk.email).toLowerCase() === String(email).toLowerCase();
      });
      return assess ? store.mapOrderRow(assess) : null;
    },
    async isAssessmentUsed(assessmentOrderId) {
      const data = loadMock();
      return data.orders.some((x) => x.assessmentOrderId === assessmentOrderId);
    },
    async close() {},
  };
  return store;
}

module.exports = {
  init: async function () {
    if (DB_URL) {
      const s = await createPgStore();
      console.log('[db] mode=postgres');
      return s;
    }
    console.log('[db] PGDATABASE_URL 未配置，使用 mock 文件存储（仅预览/测试，非生产持久化）');
    return createMockStore();
  },
  StoreError,
  rid,
};