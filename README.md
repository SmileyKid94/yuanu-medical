# YuanU Medical Concierge — Website (v2)

Bilingual (EN / 中文) website with booking, order, and PayPal payment API (`server.cjs` + PostgreSQL).

- 详细安装与验收步骤见 `INSTALL_FOR_TANXIAO.zh-CN.md`
- 价格与服务对账表见 `PRICE_SERVICE_MATRIX.md`
- USD 249 PayPal 配置步骤见 `USD249_PayPal配置步骤_中文.md`

## Deployment

### 1. Vercel (Static + Serverless API)

- Static pages (`*.html`, `assets/**`, `favicon.svg`, `robots.txt`, `sitemap.xml`) are served directly by Vercel.
- `/api/*` routes are handled by `api/index.js` (delegating to `server.cjs`) via `vercel.json` rewrites.
- Backend files (`server.cjs`, `lib/*`, `db/*`, `scripts/*`, `config/*`, `*.md`, etc.) are blocked from direct static download and return `404`.
- **Required Vercel Environment Variables (Production):**
  - Database: `PGDATABASE_URL`, or the Supabase integration variables `POSTGRES_URL_NON_POOLING` / `POSTGRES_URL` (already injected when the database is connected). Initialize tables with `db/schema.sql`.
  - `PUBLIC_BASE_URL` — `https://beijinghealthcarenavigation.com`
  - `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_MODE` (`sandbox` then `live`), `PAYPAL_WEBHOOK_ID` (configure per `USD249_PayPal配置步骤_中文.md`)
- Do **NOT** set test variables (`PAYPAL_API_BASE`, `YUANU_TEST_ALLOW_MOCK_CAPTURE`, `MOCK_DB_FILE`) in production.

### 2. Standalone Node.js 24

```bash
psql "$PGDATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
bash scripts/build.sh
bash scripts/run.sh
```
