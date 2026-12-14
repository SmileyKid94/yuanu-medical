# USD 249 前置评估：PayPal 配置与上线核查步骤

## 一、先明确收款方式

USD 249 前置评估使用独立 SKU `pre_assessment_249`、独立订单类型 `assessment`。网站**不应使用一个固定 PayPal.Me 链接或客户端写死金额**；每次提交预约后，服务端完成以下动作：

1. 校验预约信息、条款版本、同意记录和幂等键。
2. 创建预约号 `booking_id` 与订单号 `order_id`。
3. 服务端按白名单确定金额 **USD 249**，调用 PayPal Orders API v2 创建订单。
4. 将本站订单号写入 PayPal `invoice_id/custom_id`，返回该订单专属 `pay_link`。
5. 支付确认与 Webhook 均核对订单号、金额、币种和最终 capture 状态。

后续购买正式套餐时，已支付的 USD 249 可全额抵扣一次。五档尾款为 USD 250 / 750 / 1,250 / 1,750 / 3,050 起；Premium 正式套餐仍为 USD 3,299 起。

## 二、部署前先准备

- PayPal Business 账户及 Developer Dashboard 权限。
- 已启用 HTTPS 的正式域名；回调基础地址最终应为 `https://beijinghealthcarenavigation.com`。
- 生产 PostgreSQL 数据库；连接串只放环境变量，不写入源码或文档。
- 由技术同事执行配置和真实支付测试。本文不包含也不索取任何真实密钥。

## 三、先配置 Sandbox

### 1. 创建 PayPal 应用

在 PayPal Developer Dashboard 创建 Sandbox 应用，取得：

- Client ID → 环境变量 `PAYPAL_CLIENT_ID`
- Client Secret → 环境变量 `PAYPAL_CLIENT_SECRET`
- 模式 → `PAYPAL_MODE=sandbox`

### 2. 配置网站基础地址和数据库

```text
PUBLIC_BASE_URL=https://实际测试域名
PGDATABASE_URL=由技术同事安全注入
```

在生产数据库中应用随包 `db/schema.sql`。其中包含订单、支付事件、同意记录及抵扣唯一约束；不得只在浏览器或 mock JSON 中验证后上线。

### 3. 配置 Webhook

Webhook URL：

```text
https://实际测试域名/api/payments/webhook/paypal
```

至少订阅：

- `CHECKOUT.ORDER.APPROVED`
- `PAYMENT.CAPTURE.COMPLETED`
- `PAYMENT.CAPTURE.DENIED`
- `PAYMENT.CAPTURE.PENDING`
- `PAYMENT.CAPTURE.REFUNDED`
- `PAYMENT.CAPTURE.REVERSED`

保存 Dashboard 生成的 Webhook ID 到：

```text
PAYPAL_WEBHOOK_ID=实际Webhook ID
```

Webhook 验签需要使用 PayPal 原始 transmission headers；`CHECKOUT.ORDER.APPROVED` 只能标记 approved，不能直接当作已付款。只有核对通过的 `PAYMENT.CAPTURE.COMPLETED` 才能把订单标记为 paid。

### 4. 检查生产禁止项

Sandbox 联调时也应明确区分测试与真实配置。正式上线前必须移除：

```text
PAYPAL_API_BASE
YUANU_TEST_ALLOW_MOCK_CAPTURE
MOCK_DB_FILE
```

真实 PayPal 模式下，`/api/payments/mock/capture` 应默认返回 404，不得用 mock capture 把真实订单改成 paid。

## 四、USD 249 Sandbox 验收顺序

1. 打开预约页，选择“前置评估与医院接收协调 / Pre-assessment & Hospital Acceptance Coordination”。
2. 确认页面显示 **USD 249**，并明确不含现场陪诊、就诊用车或机场接送，不保证医院接收、医生档期或治疗结果。
3. 使用测试资料提交；只进行一次受控 Sandbox 测试，不使用真实患者敏感信息。
4. 检查服务端返回：HTTP 成功、业务 `ok=true`、同时存在 `booking_id`、`order_id` 和 PayPal `pay_link`。
5. 核对数据库：订单类型为 `assessment`、SKU 为 `pre_assessment_249`、金额为 `249`、币种为 `USD`，并关联同一预约号。
6. 在 PayPal Sandbox 完成付款；返回 `payment-success.html` 后，页面必须向服务端查询真实订单状态，不能仅凭 URL 显示“已支付”。
7. 核对 confirm/capture 与 Webhook：验签成功、事件去重、订单号一致、金额 `249 USD`、capture 状态为 `COMPLETED`。
8. 再创建一笔正式套餐尾款订单，确认同一客户、同一有效评估订单只能抵扣一次；换客户或重复抵扣必须被拒绝。
9. 单独测试取消返回：`payment-cancel.html` 应显示未完成，不能显示预约或支付成功。

## 五、切换 Live

Sandbox 全流程通过后，才由技术同事切换：

```text
PAYPAL_MODE=live
PAYPAL_CLIENT_ID=Live应用Client ID
PAYPAL_CLIENT_SECRET=Live应用Client Secret
PAYPAL_WEBHOOK_ID=Live应用Webhook ID
PUBLIC_BASE_URL=https://beijinghealthcarenavigation.com
PGDATABASE_URL=生产PostgreSQL连接串
```

Live 应用的 Webhook 需要单独配置，不能复用 Sandbox Webhook ID。切换后重新核查环境变量、Webhook 验签、订单金额和回调地址。

## 六、真实上线前最终检查

- [ ] `/api/pricing` 返回 `storageMode=postgres`；未泄露连接串或密钥。
- [ ] 正式域名、成功页和取消页均为 HTTPS 且可访问。
- [ ] USD 249、五档价格和五项尾款与服务端白名单一致。
- [ ] Premium 保持 USD 3,299 起、尾款 USD 3,050 起。
- [ ] 预约号、订单号、PayPal gateway order ID、capture 和 Webhook event 可追踪绑定。
- [ ] 同键同请求幂等重放；同键不同请求被拒绝；重复提交不会生成错误订单。
- [ ] 同一评估订单跨客户、重复使用及并发抵扣均被服务端拒绝。
- [ ] Webhook 验签失败、金额/币种不符、乱序 approved/capture 不会错误标记 paid。
- [ ] mock capture 在 Live 下不可用。
- [ ] 真实 PayPal 扣款、取消、退款和异常处理由技术同事用受控测试另行确认。

## 七、当前验证边界

当前待部署版已经验证沙箱 PostgreSQL 公开 HTTP 下单及 mock 支付安全矩阵；这不等于真实 PayPal、真实 Webhook 验签或生产数据库已经验证。正式部署、真实预约和真实收款均须另行授权并执行上线核查。
