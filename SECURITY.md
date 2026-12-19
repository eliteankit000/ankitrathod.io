# Security Architecture & Threat Model

This document summarizes the threat model, implemented defense-in-depth controls, residual risks, key rotation procedures, and backup/recovery practices for the Ankit Rathod digital storefront.

> **Honest security posture:** No networked application is "unhackable." Every control below reduces realistic attack risk through layered defenses rather than relying on a single check.

---

## 1. Threat Model & Protections

| Threat / Attack Path | Implemented Control |
|---|---|
| **Client-side price tampering (`price = 0` or `₹1`)** | `/api/create-order` accepts only `{ product_id, email, phone }` and reads `price_paise` and `currency` directly from Postgres. `/api/verify-payment` and `/api/cashfree-webhook` both compare Cashfree's `order_amount`, `payment_amount`, currency, and `PAYMENT_SUCCESS` status against the stored order row. |
| **Forged payment confirmation or webhook spoofing** | `/api/verify-payment` ignores client assertions and queries Cashfree's PG Orders & Payments APIs directly using server-only credentials. `/api/cashfree-webhook` disables body parsing (`bodyParser: false`), verifies `x-webhook-signature` and `x-webhook-timestamp` (`HMAC-SHA256(timestamp + rawBody, CASHFREE_SECRET_KEY)`) via `crypto.timingSafeEqual`, and rejects stale timestamps. |
| **Replay / race / duplicate webhook attacks** | `orders` uses conditional state transitions (`WHERE status IN ('created', 'failed')`). `entitlements` has a `UNIQUE(order_id)` constraint. `webhook_events` enforces `UNIQUE(event_id)` before processing. Replaying `verify-payment` returns `already_processed: true` without issuing extra tokens. |
| **Unauthenticated download or bucket URL leakage** | Storage bucket `product-files` is private (`public = false`) with zero `anon` policies. `/api/products` returns an explicit allowlist of columns and never exposes `storage_path`. Customers only receive 60-second signed URLs from `/api/download` after atomic validation. |
| **Token theft from database dump or enumeration** | Raw 32-byte CSPRNG tokens are never stored in Postgres — only their `sha256` hex digest (`token_hash`). `/api/download` returns an identical generic `404` for nonexistent, expired, revoked, refunded, or exhausted tokens. |
| **Parallel download race bypassing `max_downloads`** | `public.claim_download_token(...)` atomically checks `revoked = false`, `expires_at > now()`, `download_count < max_downloads`, `order.status = 'paid'`, increments `download_count`, and writes `download_logs` in a single Postgres `UPDATE ... RETURNING` statement. |
| **Refund abuse (keeping access after refund)** | Cashfree confirmed refund webhooks (`REFUND_STATUS_WEBHOOK` with `refund_status === 'SUCCESS'`) and admin `mark-refund` mark `orders.status = 'refunded'` and set `entitlements.revoked = true`. Pending/unconfirmed refunds do not revoke access. |
| **Unauthorized admin access or missing MFA** | `/admin` assets are excluded from static `dist/` and served exclusively via `/api/admin-portal` behind a fail-closed server-side Owner Access Gate (`api/_lib/admin-gate.js` supporting signed Owner Email OTP `__Host-ar_admin_gate` cookies, optional IP allowlist, break-glass recovery key, and RS256 Cloudflare Access JWT verification blocking `*.vercel.app` bypasses). Public signups are disabled in Supabase Auth. Every RLS policy checks `private.is_admin_aal2()` (`public.admins` + `aal2`). `/api/admin` enforces BOTH the access gate AND `requireAdminSession` (`auth.getUser`, `aal2`, `admins`, session timeout). |
| **Malicious file uploads (.exe/.html disguised as .pdf/.zip)** | Client checks extension, MIME type, size, and magic bytes before upload. Server (`prepare-upload`) assigns a random UUID path (`^[0-9a-f-]{36}\.(pdf\|zip)$`) and `finalize-upload` streams the uploaded file from Storage, verifies `%PDF-` or `PK` magic bytes, verifies exact byte length `<= MAX_UPLOAD_MB`, computes `sha256`, and deletes any invalid object immediately. Files are never extracted or executed. |
| **XSS, clickjacking, CSRF, and CSS/color injection** | All DOM rendering uses `document.createElement` + `textContent` (zero `innerHTML`). Strict CSP removes `'unsafe-inline'` for scripts (`script-src 'self'` on admin; allowlisted Cashfree/Turnstile hosts on storefront). `frame-ancestors 'none'` and `X-Frame-Options: DENY` block framing. JSON APIs reject non-`application/json` `Content-Type`, cross-site `Sec-Fetch-Site`, and untrusted `Origin` headers. Colors are strictly checked against `^#[0-9A-Fa-f]{6}$` in Zod and Postgres `CHECK` constraints. |
| **Bot abuse, spam, and DoS** | Free guide claims and newsletter signups require Cloudflare Turnstile verification (with production hostname binding), Upstash Redis IP rate limits (`5 / 10m`), and hashed per-email rate limits. Request payloads are capped (`4 KB`–`16 KB` for JSON, `256 KB` for webhook). Client IPs prefer trusted proxy headers (`x-vercel-forwarded-for`, or `cf-connecting-ip` when `TRUST_CLOUDFLARE_PROXY=true`) with `net.isIP()` validation. |
| **PII & CSV formula injection** | Download logs store HMAC-SHA256 IP hashes (`IP_HASH_SECRET`), never raw IPs. Subscriber CSV exports prefix cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'`. |

---

## 2. Known Residual Risks

1. **Offline Digital File Sharing:** Once a paying buyer legitimately downloads a PDF or ZIP, technical controls cannot stop them from sharing that unlocked file offline.
2. **Rolling Third-Party Scripts (SRI Limitation):** `https://sdk.cashfree.com/js/v3/cashfree.js` and `https://challenges.cloudflare.com/turnstile/v0/api.js` are unversioned vendor scripts updated in-place by Cashfree and Cloudflare. Adding static `integrity="..."` hashes to unversioned URLs would break checkout/Turnstile on vendor updates. Instead, `supabase-js` is self-hosted locally and third-party scripts are constrained by strict `script-src` host allowlists and HTTPS.
3. **Cold-Start Rate Limiting Without Redis:** If `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are unset, rate limiting falls back to an in-memory per-instance window that resets across serverless cold starts. Configure Upstash Redis in production.
4. **Admin Endpoint & Credential Security:** Compromising the admin's email/password *and* TOTP authenticator device grants admin privileges. Use a strong unique password manager entry, keep TOTP backup codes offline, and enable login alerts on your email account.
5. **Cashfree Merchant Account & Email Deliverability:** If `SMTP_USER` / `SMTP_PASS` or Gmail SMTP settings are misconfigured, emails may fail; buyers still receive immediate confirmation links on `/success` when checkout completes in the browser.

---

## 3. Key Rotation Runbook

Rotate keys immediately in **Vercel Environment Variables** and redeploy whenever staff access changes or a leak is suspected:

1. **`CASHFREE_APP_ID` & `CASHFREE_SECRET_KEY`:** Generate a new API key pair in Cashfree Dashboard, update `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY` in Vercel (note `CASHFREE_SECRET_KEY` also verifies webhooks), redeploy, then deactivate the old key in Cashfree.
2. **`SUPABASE_SERVICE_ROLE_KEY`:** Rotate the service-role / secret key in Supabase Dashboard → Project Settings → API, update Vercel env var, and redeploy.
3. **`IP_HASH_SECRET`:** Generate a new `openssl rand -hex 32` value and update Vercel env var (note: historic IP hashes in `download_logs` will no longer correlate with future IPs, which is privacy-safe).
4. **`SMTP_PASS` / `UPSTASH_REDIS_REST_TOKEN`:** Create new Google App Password / token, update Vercel env var, redeploy, revoke old credential.
5. **Compromised Admin Session:** Remove the user from `public.admins` immediately (`delete from public.admins where user_id = '...';`), ban/delete the user in Supabase Auth, and invalidate sessions.

---

## 4. Backup & Recovery Recommendations

- **Master Digital Assets:** Store encrypted master copies of all `.pdf` and `.zip` product files in offline / redundant cloud storage outside Supabase.
- **Database Backups:** Enable Supabase daily backups (or Point-in-Time Recovery on Supabase Pro) so `orders`, `entitlements`, `products`, and `subscribers` can be restored cleanly.
- **Subscriber Exports:** Export subscribers periodically via `/admin` → **Subscribers → Export CSV**.
- **Recovery Drill:** Periodically verify you can deploy from a fresh commit, restore schema from `/supabase/migrations`, and re-link products and files cleanly.
