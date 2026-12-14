-- YuanU booking/order/payment schema (PostgreSQL)
-- 连接信息由环境变量 PGDATABASE_URL 提供；预览环境无库时走 mock 存储。

CREATE TABLE IF NOT EXISTS bookings (
  booking_id          TEXT PRIMARY KEY,
  customer_name       TEXT NOT NULL,
  contact_email       TEXT NOT NULL,
  contact_phone       TEXT,
  contact_wechat      TEXT,
  preferred_date      TEXT,
  admin_note          TEXT DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'pending',
  idempotency_key     TEXT UNIQUE,
  request_fingerprint TEXT,                     -- 幂等请求指纹（同键同指纹才允许重放）
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS consents (
  consent_id           TEXT PRIMARY KEY,
  booking_id           TEXT NOT NULL REFERENCES bookings(booking_id),
  terms_version        TEXT NOT NULL,
  privacy_version      TEXT NOT NULL,
  sensitive_consent    BOOLEAN NOT NULL DEFAULT FALSE,
  cross_border_consent BOOLEAN NOT NULL DEFAULT FALSE,
  health_info_flag     BOOLEAN NOT NULL DEFAULT FALSE,   -- 客户是否实际提供健康信息
  sensitive_offered    BOOLEAN NOT NULL DEFAULT FALSE,   -- 是否提供了敏感同意（勾选）
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  order_id              TEXT PRIMARY KEY,
  booking_id            TEXT NOT NULL REFERENCES bookings(booking_id),
  sku                   TEXT NOT NULL,
  order_type            TEXT NOT NULL,            -- assessment | full_service | balance
  list_price            NUMERIC(10,2) NOT NULL,
  discount_amount       NUMERIC(10,2) NOT NULL DEFAULT 0,
  amount_due            NUMERIC(10,2) NOT NULL,
  currency              TEXT NOT NULL DEFAULT 'USD',
  assessment_order_id   TEXT,                     -- balance 订单关联的已支付评估订单
  payment_status        TEXT NOT NULL DEFAULT 'created', -- created | approved | paid | cancelled | failed
  gateway_order_id      TEXT,                     -- PayPal 侧 order id（如 PAYID-xxx / MOCK-xxx）
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_orders_assessment FOREIGN KEY (assessment_order_id) REFERENCES orders(order_id)
);

-- 数据库级唯一：同一 $249 评估订单只能被抵扣一次（部分唯一索引，NULL 不参与）
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_assessment_once
  ON orders(assessment_order_id) WHERE assessment_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS payments (
  payment_id        TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL REFERENCES orders(order_id),
  gateway           TEXT NOT NULL,
  gateway_order_id  TEXT,
  pay_link          TEXT,                         -- 保存首次创建的支付跳转链接（重放时复用，不伪造）
  amount            NUMERIC(10,2) NOT NULL,
  currency          TEXT NOT NULL DEFAULT 'USD',
  status            TEXT NOT NULL,                -- initiated | success | cancelled | refunded
  captured_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 支付事件（webhook 原始事件），gateway_event_id 唯一约束防重复
CREATE TABLE IF NOT EXISTS payment_events (
  event_id          TEXT PRIMARY KEY,
  gateway           TEXT NOT NULL,
  gateway_event_id  TEXT NOT NULL UNIQUE,
  event_type        TEXT NOT NULL,
  payload           TEXT NOT NULL DEFAULT '{}',
  verified          BOOLEAN NOT NULL DEFAULT FALSE,
  processed_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_orders_booking   ON orders(booking_id);
CREATE INDEX IF NOT EXISTS idx_orders_gateway   ON orders(gateway_order_id);
CREATE INDEX IF NOT EXISTS idx_consents_booking ON consents(booking_id);
CREATE INDEX IF NOT EXISTS idx_payments_order   ON payments(order_id);

-- Supabase 会通过 PostgREST 暴露 public 表。开启 RLS 且不建公开策略后，
-- anon/authenticated 无法读写；服务端使用的 postgres 角色不受 RLS 限制。
ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;