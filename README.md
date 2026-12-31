# Ankit Rathod — Digital Playbooks Storefront

Production-ready digital storefront built on **Vercel** (static HTML/CSS/JS + Node.js serverless `/api`), **Supabase** (Postgres, Auth with mandatory TOTP MFA, private Storage, RLS), and **Cashfree Payments** (INR payments with server-side PG verification & webhook verification).

---

## Project Structure

```text
├── index.html                  # Public storefront (design preserved)
├── success.html                # Order confirmation & immediate download screen
├── download.html               # Token-hash download helper page
├── 404.html                    # Custom editorial 404 page
├── privacy.html                # Draft Privacy Policy (India / Cashfree review)
├── terms.html                  # Draft Terms & Conditions
├── refund-policy.html          # Draft Refund & Cancellation Policy
├── delivery-policy.html        # Draft Digital Delivery Policy
├── contact.html                # Draft Contact & Business Details
├── robots.txt                  # Crawler directives (not a security boundary)
├── sitemap.xml                 # Public page sitemap
├── admin/                      # Admin console (/admin) — Supabase Auth + TOTP MFA
├── public/
│   ├── assets/                 # main.css, store.js, success.js, download.js, SVGs
│   └── vendor/                 # Self-hosted pinned supabase-js UMD bundle (built)
├── api/
│   ├── _lib/                   # Shared server-only security, DB, Cashfree, email helpers
│   ├── config.js               # Safe public config endpoint
│   ├── products.js             # Cached public published catalog endpoint
│   ├── create-order.js         # Server-priced Cashfree order creation
│   ├── verify-payment.js       # Server-side Cashfree PG order & payment verification
│   ├── cashfree-webhook.js     # Raw-body verified webhook (source of truth)
│   ├── claim-free.js           # Turnstile-protected free guide entitlement
│   ├── subscribe.js            # Turnstile-protected newsletter signup
│   ├── download.js             # Atomic token claim + 60s Storage signed URL redirect
│   ├── admin.js                # MFA-verified admin actions & upload inspector
│   └── health.js               # Basic health check
├── supabase/migrations/        # SQL schema, RLS policies, Storage bucket, seed
├── scripts/                    # build.mjs & scan-secrets.mjs
├── tests/                      # Automated security & payment flow tests
├── vercel.json                 # Strict CSP, HSTS, CORS/header & routing config
├── package.json
├── .env.example
└── .gitignore
```

---

## 1. Local Development & Verification

```bash
npm install
cp .env.example .env   # Fill in test keys locally (never commit .env)
npm run verify         # Runs: build -> secret/CSP scan -> automated security tests
```

To test full Vercel routes + static output locally:
```bash
npx vercel dev
```

---

## 2. Environment Variables

Configure all of these in **Vercel → Project Settings → Environment Variables** (never expose server-only secrets in client code):

| Variable | Scope | Description |
|---|---|---|
| `SUPABASE_URL` | Public (via `/api/config`) | `https://iqoixboqgjsesjzuojlf.supabase.co` |
| `SUPABASE_ANON_KEY` | Public (via `/api/config`) | Supabase project `anon` / publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | **Server-only Secret** | Supabase `service_role` key (bypasses RLS inside `/api` only) |
| `CASHFREE_ENV` | Public (`cashfreeMode` via `/api/config`) | Cashfree environment: `sandbox` or `production` (defaults to `sandbox`) |
| `CASHFREE_API_VERSION` | Server | Cashfree PG API version (`2025-01-01`) |
| `CASHFREE_APP_ID` | **Server-only Secret** | Cashfree App ID / Client ID |
| `CASHFREE_SECRET_KEY` | **Server-only Secret** | Cashfree Secret Key (API auth + webhook verification) |
| `TURNSTILE_SITE_KEY` | Public (via `/api/config`) | Cloudflare Turnstile widget site key |
| `TURNSTILE_SECRET_KEY` | **Server-only Secret** | Cloudflare Turnstile server secret key |
| `UPSTASH_REDIS_REST_URL` | **Server-only** | Upstash Redis REST URL for distributed rate limiting |
| `UPSTASH_REDIS_REST_TOKEN` | **Server-only Secret** | Upstash Redis REST token |
| `EMAIL_PROVIDER` | Server | `gmail` (or `none` for local testing without email) |
| `EMAIL_FROM` | Server | Sender address, e.g. `Your Business Name <your-gmail-address@gmail.com>` |
| `SMTP_HOST` | Server | `smtp.gmail.com` |
| `SMTP_PORT` | Server | `465` |
| `SMTP_SECURE` | Server | `true` |
| `SMTP_USER` | **Server-only Secret** | Your Gmail address |
| `SMTP_PASS` | **Server-only Secret** | Google App Password |
| `IP_HASH_SECRET` | **Server-only Secret** | Random 64-char hex string (`openssl rand -hex 32`) for hashing download log IPs |
| `CUSTOMER_ACCESS_SECRET` | **Server-only Secret** | Separate random 64-char hex string (`openssl rand -hex 32`) for signing customer access/checkout cookies |
| `SITE_URL` | Server | Canonical origin (e.g. `https://ankitrathod.in`) |
| `ALLOWED_ORIGINS` | Server | Comma-separated allowed CORS origins (e.g. `https://ankitrathod.in`) |
| `DOWNLOAD_EXPIRY_DAYS` | Server | Default `7` |
| `DOWNLOAD_MAX_COUNT` | Server | Default `5` |
| `MAX_UPLOAD_MB` | Server | Default `100` |
| `ADMIN_SESSION_TIMEOUT_MINUTES` | Server | Default `60` |
| `ADMIN_GATE_MODE` | Server | Pre-login admin gate mode: `otp`, `cloudflare`, or `cloudflare+otp` (default `otp`) |
| `ADMIN_OWNER_EMAIL` | **Server-only** | Explicit authorized owner email(s) allowed through the `/admin` access gate |
| `ADMIN_GATE_SECRET` | **Server-only Secret** | Random 64-char hex secret signing `__Host-ar_admin_gate` & OTP challenges |
| `ADMIN_GATE_RECOVERY_KEY` | **Server-only Secret** | Optional break-glass recovery secret for owner access if email delivery fails |
| `ADMIN_ALLOWED_IPS` | Server | Optional comma-separated static public IPs allowed to access `/admin` |
| `ADMIN_GATE_TTL_MINUTES` | Server | Pre-auth gate cookie TTL in minutes (default `240`) |
| `CF_ACCESS_TEAM_DOMAIN` | Server | Required if `ADMIN_GATE_MODE` uses `cloudflare` (e.g. `team.cloudflareaccess.com`) |
| `CF_ACCESS_AUD` | Server | Cloudflare Access Application Audience (`AUD`) tag |
| `TRUST_CLOUDFLARE_PROXY` | Server | Set `true` only when domain traffic is proxied through Cloudflare |

---

## 3. Supabase Setup (Database, RLS, Auth & Admin MFA)

Project reference: `iqoixboqgjsesjzuojlf` (`https://iqoixboqgjsesjzuojlf.supabase.co`).

### Step A: Apply SQL Migrations
Option 1 — **Supabase Dashboard SQL Editor**:
1. Open **SQL Editor** in your Supabase Dashboard for project `iqoixboqgjsesjzuojlf`.
2. Copy and run `supabase/migrations/202612170001_initial_schema.sql`.
3. Copy and run `supabase/migrations/202612170002_seed_products.sql`.

Option 2 — **Supabase CLI**:
```bash
supabase link --project-ref iqoixboqgjsesjzuojlf
supabase db push
```

### Step B: Disable Public Signups & Create First Admin
1. In **Supabase Dashboard → Authentication → Sign In / Providers → User Signups**:
   - Turn **OFF** `Allow new users to sign up` so nobody can register an account.
2. In **Authentication → Multi-Factor Authentication**:
   - Ensure **TOTP (App Authenticator)** is enabled.
3. In **Authentication → Users → Add user → Create new user**:
   - Enter your admin email and a strong unique password, check **Auto Confirm User**, and copy the created user's UUID.
4. Add that user UUID to `public.admins` in **SQL Editor**:
```sql
insert into public.admins (user_id)
values ('PASTE-ADMIN-USER-UUID-HERE');
```
5. Visit `https://<your-domain>/admin`, sign in with your email and password, scan the QR code into Google Authenticator / 1Password / Authy, and enter the 6-digit code to upgrade your session to `aal2`.

### Step C: Verify RLS Live in SQL Editor
Run this read-only verification block in SQL Editor (inside a rolled-back transaction) to verify `anon` and `authenticated` non-admin users are blocked on all tables:
```sql
begin;
  set local role anon;
  -- Should return 0 rows or permission denied on every table:
  select count(*) from public.products;
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000000","aal":"aal1"}', true);
  -- Should fail or return 0 rows because neither admins membership nor aal2 is satisfied:
  select count(*) from public.orders;
rollback;
```

### Step D: Upload Your First Guide & Packs
In `/admin`, upload the PDF for **The Productized Freelancer** (already seeded as `published` and Free) and upload files + publish the 3 Idea Packs when ready.

### Step E: Configure the Pre-Login `/admin` Access Gate
`/admin` and `/api/admin` are gated server-side **before** the Supabase login page or admin JS/CSS are served:
1. Set `ADMIN_OWNER_EMAIL` to your exact owner email address in Vercel Environment Variables.
2. Generate `ADMIN_GATE_SECRET` (`openssl rand -hex 32`) and `ADMIN_GATE_RECOVERY_KEY` (`openssl rand -hex 24`) and add them to Vercel Environment Variables.
3. Ensure `EMAIL_PROVIDER=gmail`, `EMAIL_FROM`, `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, and `SMTP_PASS` (Google App Password) are configured so one-time access codes can be sent (or use `ADMIN_GATE_RECOVERY_KEY` if needed).
4. Optional: If proxying your custom domain through Cloudflare Access, set `ADMIN_GATE_MODE=cloudflare` (or `cloudflare+otp`), `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, and `TRUST_CLOUDFLARE_PROXY=true`. Direct `*.vercel.app` bypass attempts without the signed Cloudflare JWT are automatically rejected with HTTP `403`.
5. Keep `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` configured in Production so `/api/admin-gate` rate limiting and OTP replay protection remain distributed (otherwise `/api/admin-gate` fails closed with HTTP `503`). If Upstash ever fell back to Postgres, you can periodically prune expired OTP nonces from `webhook_events`:
```sql
delete from public.webhook_events
where type = 'admin_gate_otp' and created_at < now() - interval '1 day';
```

---

## 4. Cashfree Setup (Sandbox First)

1. Log in to **Cashfree Merchant Dashboard** and start in **Sandbox / Test Mode**.
2. Go to **Payment Gateway → Developers → API Keys**:
   - Copy `App ID` (`x-client-id`) → `CASHFREE_APP_ID`.
   - Copy `Secret Key` (`x-client-secret`) → `CASHFREE_SECRET_KEY`.
   - Set `CASHFREE_ENV=sandbox` and `CASHFREE_API_VERSION=2025-01-01`.
3. Go to **Payment Gateway → Developers → Webhooks**:
   - **Webhook URL:** `https://<your-domain>/api/cashfree-webhook`
   - **Webhook Version:** `2025-01-01` (or match `CASHFREE_API_VERSION`)
   - **Active Events:**
     - `PAYMENT_SUCCESS_WEBHOOK`
     - `PAYMENT_FAILED_WEBHOOK`
     - `PAYMENT_USER_DROPPED_WEBHOOK`
     - `REFUND_STATUS_WEBHOOK`
4. Test checkout, checkout cancellation, failed/pending payment, duplicate webhook, and confirmed refund revocation in Sandbox before switching to Production.

---

## 5. Turnstile, Upstash Redis & Gmail SMTP Setup

- **Cloudflare Turnstile:** Create a widget (Managed mode) for your domain + `localhost` in Cloudflare Dashboard → copy Site Key & Secret Key.
- **Upstash Redis:** Create a free Redis database in Upstash Console → copy REST URL and REST Token into `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
- **Gmail SMTP (Nodemailer):** Enable 2-Step Verification on your Google account, generate a Google App Password, and configure `EMAIL_PROVIDER=gmail`, `EMAIL_FROM`, `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, and `SMTP_PASS` in Vercel → Project → Settings → Environment Variables → Production.

---

## 6. Vercel Deployment & Custom Domain

1. Push this repo to a private GitHub repository (verify `.env` is ignored via `git status`).
2. Import the repo in **Vercel → Add New Project** (Framework Preset: **Other**; Build Command: `npm run build`; Output Directory: `dist`).
3. Add all environment variables from Section 2.
4. Deploy and attach your custom domain under **Settings → Domains**.
5. Update `SITE_URL` and `ALLOWED_ORIGINS` to your exact HTTPS custom domain and redeploy.

---

## 7. Go-Live Checklist

- [ ] Replace all `[BUSINESS LEGAL NAME]`, `[REGISTERED BUSINESS ADDRESS]`, `[SUPPORT EMAIL]`, and `[GSTIN]` placeholders in `privacy.html`, `terms.html`, `refund-policy.html`, `delivery-policy.html`, and `contact.html`, and review them carefully.
- [ ] Complete Cashfree KYC using your live domain and compliance URLs.
- [ ] Apply `supabase/migrations/202612190002_cashfree_orders.sql` in Supabase SQL Editor / CLI.
- [ ] Set `CASHFREE_ENV=production` along with Production `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY` in Vercel.
- [ ] Configure the **Production** Cashfree webhook pointing to `https://<your-domain>/api/cashfree-webhook`.
- [ ] Remove legacy `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` variables in Vercel once verified.
- [ ] Confirm `SUPABASE_URL`, `SITE_URL`, `ALLOWED_ORIGINS`, `UPSTASH_REDIS_*`, `TURNSTILE_*`, `EMAIL_*`, and `SMTP_*` are set for Production.
- [ ] Confirm at least one published product has a verified `.pdf`/`.zip` uploaded via `/admin`.
- [ ] Execute one real small purchase (e.g. a ₹10 test item or temporary ₹10 price) end-to-end: checkout → confirmation page → email receipt → download file → refund in Cashfree Dashboard → verify token is revoked.
