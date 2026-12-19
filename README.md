# Ankit Rathod — Digital Playbooks Storefront

Production-ready digital storefront built on **Vercel** (static HTML/CSS/JS + Node.js serverless `/api`), **Supabase** (Postgres, Auth with mandatory TOTP MFA, private Storage, RLS), and **Razorpay** (INR payments with server-side signature & webhook verification).

---

## Project Structure

```text
├── index.html                  # Public storefront (design preserved)
├── success.html                # Order confirmation & immediate download screen
├── download.html               # Token-hash download helper page
├── 404.html                    # Custom editorial 404 page
├── privacy.html                # Draft Privacy Policy (India / Razorpay review)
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
│   ├── _lib/                   # Shared server-only security, DB, Razorpay, email helpers
│   ├── config.js               # Safe public config endpoint
│   ├── products.js             # Cached public published catalog endpoint
│   ├── create-order.js         # Server-priced Razorpay order creation
│   ├── verify-payment.js       # Timing-safe HMAC + live Razorpay capture check
│   ├── razorpay-webhook.js     # Raw-body verified webhook (source of truth)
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
| `RAZORPAY_KEY_ID` | Public (via `/api/config`) | Razorpay Key ID (`rzp_test_...` for testing, `rzp_live_...` for production) |
| `RAZORPAY_KEY_SECRET` | **Server-only Secret** | Razorpay Key Secret |
| `RAZORPAY_WEBHOOK_SECRET` | **Server-only Secret** | Webhook secret created in Razorpay Dashboard |
| `TURNSTILE_SITE_KEY` | Public (via `/api/config`) | Cloudflare Turnstile widget site key |
| `TURNSTILE_SECRET_KEY` | **Server-only Secret** | Cloudflare Turnstile server secret key |
| `UPSTASH_REDIS_REST_URL` | **Server-only** | Upstash Redis REST URL for distributed rate limiting |
| `UPSTASH_REDIS_REST_TOKEN` | **Server-only Secret** | Upstash Redis REST token |
| `EMAIL_PROVIDER` | Server | `resend` (or `none` for local testing without email) |
| `RESEND_API_KEY` | **Server-only Secret** | Resend API key |
| `EMAIL_FROM` | Server | Verified sender address, e.g. `Ankit Rathod <downloads@yourdomain.com>` |
| `IP_HASH_SECRET` | **Server-only Secret** | Random 64-char hex string (`openssl rand -hex 32`) for hashing download log IPs |
| `SITE_URL` | Server | Canonical origin (e.g. `https://ankitrathod.in`) |
| `ALLOWED_ORIGINS` | Server | Comma-separated allowed CORS origins (e.g. `https://ankitrathod.in`) |
| `DOWNLOAD_EXPIRY_DAYS` | Server | Default `7` |
| `DOWNLOAD_MAX_COUNT` | Server | Default `5` |
| `MAX_UPLOAD_MB` | Server | Default `100` |
| `ADMIN_SESSION_TIMEOUT_MINUTES` | Server | Default `60` |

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

---

## 4. Razorpay Setup (Test Mode First)

1. Log in to **Razorpay Dashboard** and switch to **Test Mode**.
2. Go to **Account & Settings → API Keys → Generate Test Key**:
   - Copy `Key ID` (`rzp_test_...`) → `RAZORPAY_KEY_ID`.
   - Copy `Key Secret` → `RAZORPAY_KEY_SECRET`.
3. Go to **Account & Settings → Webhooks → Add New Webhook**:
   - **Webhook URL:** `https://<your-domain>/api/razorpay-webhook`
   - **Secret:** Generate a strong secret (`openssl rand -hex 24`) → set identical value in `RAZORPAY_WEBHOOK_SECRET`.
   - **Active Events (select all 5):**
     - `payment.captured`
     - `payment.failed`
     - `refund.created`
     - `refund.processed`
     - `payment.refunded`
4. Test checkout, checkout cancellation, failed payment, duplicate webhook, and refund revocation in Test Mode before switching to Live Mode.

---

## 5. Turnstile, Upstash Redis & Resend Email Setup

- **Cloudflare Turnstile:** Create a widget (Managed mode) for your domain + `localhost` in Cloudflare Dashboard → copy Site Key & Secret Key.
- **Upstash Redis:** Create a free Redis database in Upstash Console → copy REST URL and REST Token into `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
- **Resend:** Verify your sending domain (SPF/DKIM DNS records) in Resend, create an API key, set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, and `EMAIL_FROM`.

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
- [ ] Complete Razorpay KYC using your live domain and compliance URLs.
- [ ] Switch `RAZORPAY_KEY_ID` (`rzp_live_...`) and `RAZORPAY_KEY_SECRET` to **Live Mode** keys in Vercel.
- [ ] Create the **Live Mode** Razorpay webhook pointing to `https://<your-domain>/api/razorpay-webhook` with the 5 events and update `RAZORPAY_WEBHOOK_SECRET`.
- [ ] Confirm `SUPABASE_URL`, `SITE_URL`, `ALLOWED_ORIGINS`, `UPSTASH_REDIS_*`, `TURNSTILE_*`, and `RESEND_*` are set for Production.
- [ ] Confirm at least one published product has a verified `.pdf`/`.zip` uploaded via `/admin`.
- [ ] Execute one real small purchase (e.g. a ₹10 test item or temporary ₹10 price) end-to-end: checkout → confirmation page → email receipt → download file → refund in Razorpay Dashboard → verify token is revoked.
