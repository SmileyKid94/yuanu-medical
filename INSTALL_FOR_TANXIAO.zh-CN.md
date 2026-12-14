# 谭笑安装说明｜YuanU 官网纯净安装包

## 先看这六条

1. 这是完整网站覆盖包，不是只含 HTML 的静态页面包。必须同时运行 `server.cjs`，否则预约、订单和支付 API 会失效。
2. 运行环境：Node.js 24、pnpm、PostgreSQL。静态页面和 API 必须使用同一域名。
3. 所有 USD 249 和五档套餐按钮均已保留。真实 PayPal 尚未配置，最后再按 `USD249_PayPal配置步骤_中文.md` 挂接。
4. 未配置真实 PayPal 时，支付环节进入 `mock-pay.html` 测试页；该页不代表真实付款成功。未完成支付挂接前，不要引导真实客户付款。
5. 本包不包含真实密钥、测试数据库、审计截图或内部测试脚本。真实凭据只能放在托管平台的机密环境变量中。
6. 生产覆盖和真实支付测试须先获得 Sir 当次明确确认。先备份、先在空目录安装验证，不要直接覆盖唯一生产副本。

## 一、覆盖前备份

1. 备份现有网站完整目录，保留原目录路径和启动方式。
2. 保存现有环境变量清单及敏感值的安全快照；不要把 Secret 写进本文或 ZIP。
3. 备份现有 PostgreSQL 数据库，并确认备份可恢复。
4. 记录现有域名、DNS、HTTPS 证书和反向代理配置。
5. 在一个新的空目录解压本包，不要直接解压进旧生产目录。

## 二、核对安装包完整性

1. 按交付消息核对 ZIP 文件名、字节数和 SHA-256；不一致就停止。
2. 解压后进入包根目录，执行：

```bash
cd /绝对路径/解压后的包根目录
sha256sum -c PACKAGE_MANIFEST.sha256
```

必须全部显示 `OK`。

3. 确认这些关键文件存在：

```text
server.cjs
scripts/build.sh
scripts/run.sh
config/pricing.js
db/schema.sql
package.json
pnpm-lock.yaml
index.html
patient-support.html
booking.html
mock-pay.html
PRICE_SERVICE_MATRIX.md
USD249_PayPal配置步骤_中文.md
```

## 三、准备环境

```bash
node --version
pnpm --version
```

Node.js 必须为 24 或兼容的 24.x。若没有 pnpm，可使用：

```bash
corepack enable
corepack prepare pnpm@10.33.0 --activate
```

如服务器没有 Corepack，再用：

```bash
npm install -g pnpm@10.33.0
```

同时准备 PostgreSQL 数据库和 `psql` 客户端。

## 四、配置环境变量

在托管平台的机密配置界面设置，不要把真实值写进 HTML、Markdown、`.coze` 或命令历史。

| 变量 | 初次覆盖/验收 | 正式生产 |
|---|---|---|
| `PGDATABASE_URL` | 验收数据库连接串 | 生产数据库连接串，必填 |
| `PUBLIC_BASE_URL` | 实际 HTTPS 验收域名 | `https://beijinghealthcarenavigation.com` |
| `HOST` | 平台未注入时用 `0.0.0.0` | 同左 |
| `PORT` | 使用平台注入值；自建主机可暂用 `5000` | 与实际反向代理一致 |
| `PAYPAL_CLIENT_ID` | 暂不设置，或仅设置 Sandbox | 最后配置 Live 值 |
| `PAYPAL_CLIENT_SECRET` | 暂不设置，或仅设置 Sandbox | 最后配置 Live 值 |
| `PAYPAL_MODE` | 暂不设置，或为 `sandbox` | 最后改为 `live` |
| `PAYPAL_WEBHOOK_ID` | 暂不设置，或仅设置 Sandbox | 最后配置 Live Webhook ID |

以下测试变量不要设置：

```text
PAYPAL_API_BASE
YUANU_TEST_ALLOW_MOCK_CAPTURE
MOCK_DB_FILE
```

## 五、初始化 PostgreSQL

确认当前目录是包根目录，并且 `PGDATABASE_URL` 指向本次准备的数据库：

```bash
psql "$PGDATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
```

1. 命令失败就停止，不要跳过约束或手工删表。
2. 确认订单、支付事件、同意记录及抵扣约束已创建。
3. 特别检查 `uq_orders_assessment_once`，它用于防止同一笔 USD 249 评估被重复抵扣。
4. 此步骤会写数据库；只应对本次已确认的验收库或生产库执行。

## 六、安装依赖并启动

```bash
bash scripts/build.sh
```

看到 `pg driver load OK`、`schema.sql present` 和 `build ok` 后再继续。

启动：

```bash
bash scripts/run.sh
```

1. 脚本默认监听 `0.0.0.0:5000`；平台注入 `PORT` / `HOST` 时使用平台值。
2. `run.sh` 会清理其目标端口上的残留进程。不要在未备份、未确认切换前直接占用旧生产端口。
3. 生产进程应由托管平台或进程管理器托管，不要依赖交互式 SSH 窗口。

## 七、配置域名和 HTTPS

1. 按实际托管平台提供的记录配置 `beijinghealthcarenavigation.com` 的 DNS，不要猜测或复用其他平台的 CNAME/A 记录。
2. 启用有效 HTTPS 证书。
3. Nginx 或其他反向代理应把页面和 `/api/*` 一并转发到本 Node 服务，不能只代理静态 HTML。
4. 确认以下地址都能通过 HTTPS 访问：

```text
https://beijinghealthcarenavigation.com/
https://beijinghealthcarenavigation.com/booking.html
https://beijinghealthcarenavigation.com/payment-success.html
https://beijinghealthcarenavigation.com/payment-cancel.html
https://beijinghealthcarenavigation.com/api/pricing
```

## 八、只读验收

此阶段不要提交真实预约、不要 capture、不要触发真实 PayPal。

```bash
curl -fsS http://127.0.0.1:5000/api/pricing
curl -fsS http://127.0.0.1:5000/
```

逐项检查：

1. `/api/pricing` 返回 `currency=USD`，`pre_assessment_249 = 249`。
2. 五档全价为 `499 / 999 / 1499 / 1999 / 3299+`。
3. 五项抵扣后尾款为 `250 / 750 / 1250 / 1750 / 3050 (from)`。
4. 生产环境 `storageMode` 必须为 `postgres`；如果是 `mock`，停止上线。
5. 对照 `PRICE_SERVICE_MATRIX.md` 逐档核对陪诊、就诊用车、机场接送、价格和尾款。
6. 在桌面和手机分别检查中英文；切换语言后刷新，语言应保持。
7. `patient-support.html` 价格表每个语言均为 6 列；T1–T5 每行 6 格，服务、价格、尾款不得串列。
8. 点击 USD 249 与五档按钮，应进入 `booking.html?sku=对应SKU`，预约页选中的档位和金额应一致。
9. 首页和患者支持页价格区上方必须能看到 USD 249 抵扣说明。

## 九、最后再挂真实 PayPal

1. 先完成 Sandbox 联调，再切换 Live。
2. 配置 `PAYPAL_CLIENT_ID`、`PAYPAL_CLIENT_SECRET`、`PAYPAL_MODE`、`PAYPAL_WEBHOOK_ID` 和正确的 HTTPS `PUBLIC_BASE_URL`。
3. Webhook 地址：

```text
https://beijinghealthcarenavigation.com/api/payments/webhook/paypal
```

4. Sandbox 与 Live 的 Client ID、Secret、Webhook ID 不可混用。
5. 完整事件订阅、支付验收和安全检查见 `USD249_PayPal配置步骤_中文.md`。
6. 真实预约、扣款、取消、退款和异常处理属于受控支付验收，须另行授权；不能仅凭页面出现“支付成功”就认定完成。

## 十、回滚

1. 新版本异常时，先停止新版本流量，再恢复旧网站目录、旧环境变量和旧反向代理配置。
2. 数据库回滚不能只靠覆盖 ZIP；如有结构变化，按数据库备份和变更记录处理。
3. 回滚后重新检查 `/api/pricing`、HTTPS、订单状态和 Webhook。
4. 在确认新版本和回滚方案都可用前，不删除旧备份。

## 常见错误

- **只复制 HTML 到静态托管：** 会导致预约和支付 API 不可用，必须运行 Node 服务。
- **页面正常但 `/api/pricing` 为 mock：** 生产数据库未正确配置，不能上线。
- **提前删除 `mock-pay.html`：** 真实 PayPal 尚未挂接时会出现 404；本包有意保留该 noindex 测试页。
- **把固定 PayPal.Me 链接写进 HTML：** 不允许。金额和订单绑定必须由服务端生成与校验。
