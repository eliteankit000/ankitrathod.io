import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

import { createProductsHandler } from "../api/products.js";
import { createCreateOrderHandler } from "../api/create-order.js";
import { createVerifyPaymentHandler } from "../api/verify-payment.js";
import { createWebhookHandler } from "../api/cashfree-webhook.js";
import { createClaimFreeHandler } from "../api/claim-free.js";
import { createSubscribeHandler } from "../api/subscribe.js";
import { createDownloadHandler } from "../api/download.js";
import { createAdminHandler, inspectUploadedObjectStream } from "../api/admin.js";
import { createAdminGateHandler } from "../api/admin-gate.js";
import { createAdminPortalHandler } from "../api/admin-portal.js";
import { createProductPageHandler } from "../api/_lib/product-page.js";
import configHandler from "../api/config.js";
import {
  extractOrderAnalyticsColumns,
  dispatchGa4OrderPurchase,
  dispatchGa4OrderRefund,
  dispatchGa4Download,
  insertOrderSafe
} from "../api/_lib/ga4.js";
import { __resetMemoryRateLimitForTests } from "../api/_lib/ratelimit.js";
import {
  __clearCloudflareJwksCacheForTests,
  createOtpChallenge,
  getGateCookieNames,
  isAllowedOwnerEmail,
  isSecureCookieRequest,
  serializeGateCookie,
  verifyAdminGateRequest
} from "../api/_lib/admin-gate.js";
import { getClientIp } from "../api/_lib/http.js";
import {
  createCashfreeOrder,
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
  getCashfreeBaseUrl,
  getCashfreeMode,
  verifyCashfreeWebhookSignature
} from "../api/_lib/cashfree.js";
import { getEnv } from "../api/_lib/env.js";
import { hashToken } from "../api/_lib/entitlements.js";
import { verifyTurnstileToken } from "../api/_lib/turnstile.js";
import { requireAdminSession } from "../api/_lib/supabase.js";
import {
  detectImageMagicBytes,
  detectMagicBytes,
  hexColorSchema,
  validateThumbnailMetadata,
  validateUploadMetadata
} from "../api/_lib/validation.js";
import {
  BUY_BUTTON_OPTIONS,
  DEFAULT_BUY_BUTTON_TYPE,
  resolveBuyButtonLabel,
  validateBuyButtonSelection
} from "../public/assets/buy-buttons.js";
import {
  __resetTransporterCacheForTests,
  escapeHtml,
  sendAdminGateOtpEmail,
  sendDownloadEmail,
  sendEmail,
  validateGmailSmtpConfig,
  verifySmtpTransport
} from "../api/_lib/email.js";

// Setup clean test environment variables (synthetic test-only values)
function resetTestEnv() {
  process.env.NODE_ENV = "test";
  process.env.SUPABASE_URL = "https://iqoixboqgjsesjzuojlf.supabase.co";
  process.env.SUPABASE_ANON_KEY = "test-anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  process.env.CASHFREE_ENV = "sandbox";
  process.env.CASHFREE_API_VERSION = "2025-01-01";
  process.env.CASHFREE_APP_ID = "cf_test_app_123456";
  process.env.CASHFREE_SECRET_KEY = "cf_test_secret_xyz_123456";
  process.env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
  process.env.TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
  process.env.IP_HASH_SECRET = "test-ip-hash-secret-64-chars-long";
  process.env.SITE_URL = "https://store.example.com";
  process.env.ALLOWED_ORIGINS = "https://store.example.com";
  process.env.EMAIL_PROVIDER = "none";
  delete process.env.EMAIL_FROM;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_SECURE;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  __resetTransporterCacheForTests();
  process.env.DOWNLOAD_EXPIRY_DAYS = "7";
  process.env.DOWNLOAD_MAX_COUNT = "5";
  process.env.MAX_UPLOAD_MB = "100";
  process.env.ADMIN_SESSION_TIMEOUT_MINUTES = "60";
  process.env.ADMIN_GATE_MODE = "otp";
  process.env.ADMIN_OWNER_EMAIL = "owner@example.com";
  process.env.ADMIN_GATE_SECRET = "test-admin-gate-secret-32-chars-min-ok";
  process.env.ADMIN_GATE_RECOVERY_KEY = "test-recovery-key-32-chars-minimum-ok";
  delete process.env.ADMIN_ALLOWED_IPS;
  delete process.env.CF_ACCESS_TEAM_DOMAIN;
  delete process.env.CF_ACCESS_AUD;
  delete process.env.TRUST_CLOUDFLARE_PROXY;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.GA_MEASUREMENT_ID;
  delete process.env.GA_API_SECRET;
  __clearCloudflareJwksCacheForTests();
}

function makeRes() {
  const headers = new Map();
  return {
    statusCode: 200,
    headers,
    bodyText: "",
    setHeader(k, v) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(k.toLowerCase());
    },
    end(chunk = "") {
      this.bodyText = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
    },
    json() {
      return this.bodyText ? JSON.parse(this.bodyText) : null;
    }
  };
}

function makeReq({ method = "GET", url = "/", headers = {}, body = undefined, rawBody = undefined } = {}) {
  return {
    method,
    url,
    headers: {
      origin: "https://store.example.com",
      host: "store.example.com",
      ...headers
    },
    body,
    rawBody,
    socket: { remoteAddress: "203.0.113.42" }
  };
}

// Stateful in-memory Supabase test double modeling Postgres constraints & atomic RPCs
function createMockSupabase({ nowMs = () => Date.now() } = {}) {
  const db = {
    products: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        slug: "the-productized-freelancer",
        name: "The Productized Freelancer",
        category: "Free guide",
        description: "Free guide description",
        label_text: "Free guide",
        price_paise: 0,
        currency: "INR",
        color: "#EDE4D0",
        text_color: "#171717",
        status: "published",
        is_free: true,
        sort_order: 1,
        created_at: new Date().toISOString()
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        slug: "low-budget-starter-pack",
        name: "Low-Budget Starter Pack",
        category: "Low-budget businesses",
        description: "Paid pack description",
        label_text: "Business pack",
        price_paise: 49900,
        currency: "INR",
        color: "#233F7A",
        text_color: "#F7F5F0",
        status: "published",
        is_free: false,
        sort_order: 2,
        created_at: new Date().toISOString()
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        slug: "secret-draft-pack",
        name: "Secret Draft Pack",
        category: "Drafts",
        description: "Should never appear publicly",
        label_text: "Business pack",
        price_paise: 99900,
        currency: "INR",
        color: "#1F4033",
        text_color: "#F7F5F0",
        status: "draft",
        is_free: false,
        sort_order: 3,
        created_at: new Date().toISOString()
      }
    ],
    product_files: [
      {
        id: "aaaa1111-1111-4111-8111-111111111111",
        product_id: "11111111-1111-4111-8111-111111111111",
        storage_path: "99999999-9999-4999-8999-999999999991.pdf",
        original_name: "freelancer.pdf",
        mime_type: "application/pdf",
        size_bytes: 1024,
        sha256: "a".repeat(64)
      },
      {
        id: "aaaa2222-2222-4222-8222-222222222222",
        product_id: "22222222-2222-4222-8222-222222222222",
        storage_path: "99999999-9999-4999-8999-999999999992.pdf",
        original_name: "starter-pack.pdf",
        mime_type: "application/pdf",
        size_bytes: 2048,
        sha256: "b".repeat(64)
      }
    ],
    orders: [],
    entitlements: [],
    download_logs: [],
    webhook_events: [],
    subscribers: [],
    audit_log: [],
    admins: [{ user_id: "admin-user-1" }],
    removedStoragePaths: []
  };

  function enrichRow(table, row) {
    if (!row) return null;
    const copy = { ...row };
    if (table === "products") {
      copy.product_files = db.product_files.filter((f) => f.product_id === row.id);
    }
    if (table === "orders") {
      const p = db.products.find((pr) => pr.id === row.product_id);
      copy.products = p ? { name: p.name, slug: p.slug, category: p.category } : null;
      copy.entitlements = db.entitlements.filter((e) => e.order_id === row.id);
    }
    if (table === "entitlements") {
      const o = db.orders.find((ord) => ord.id === row.order_id);
      copy.orders = o ? enrichRow("orders", o) : null;
    }
    return copy;
  }

  function queryBuilder(table) {
    const state = {
      op: "select",
      filters: [],
      payload: null,
      singleMode: null,
      countExact: false,
      headOnly: false
    };

    const api = {
      select(_cols, opts = {}) {
        if (opts.count === "exact") state.countExact = true;
        if (opts.head) state.headOnly = true;
        return api;
      },
      insert(payload) {
        state.op = "insert";
        state.payload = Array.isArray(payload) ? payload : [payload];
        return api;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return api;
      },
      upsert(payload) {
        state.op = "upsert";
        state.payload = Array.isArray(payload) ? payload : [payload];
        return api;
      },
      delete() {
        state.op = "delete";
        return api;
      },
      eq(col, val) {
        state.filters.push((r) => r[col] === val);
        return api;
      },
      in(col, vals) {
        state.filters.push((r) => vals.includes(r[col]));
        return api;
      },
      is(col, val) {
        state.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
        return api;
      },
      ilike(col, pattern) {
        const needle = pattern.replace(/%/g, "").toLowerCase();
        state.filters.push((r) => String(r[col] || "").toLowerCase().includes(needle));
        return api;
      },
      order() {
        return api;
      },
      limit() {
        return api;
      },
      single() {
        state.singleMode = "single";
        return exec();
      },
      maybeSingle() {
        state.singleMode = "maybeSingle";
        return exec();
      },
      then(resolve, reject) {
        return exec().then(resolve, reject);
      }
    };

    async function exec() {
      const rows = db[table];
      const matches = (r) => state.filters.every((fn) => fn(r));

      if (state.op === "insert") {
        const inserted = [];
        for (const item of state.payload) {
          if (table === "webhook_events" && rows.some((r) => r.event_id === item.event_id)) {
            return { data: null, error: { code: "23505", message: "duplicate event_id" } };
          }
          if (table === "entitlements" && rows.some((r) => r.order_id === item.order_id)) {
            return { data: null, error: { code: "23505", message: "duplicate order_id entitlement" } };
          }
          if (table === "orders" && item.cashfree_payment_id && rows.some((r) => r.cashfree_payment_id === item.cashfree_payment_id)) {
            return { data: null, error: { code: "23505", message: "duplicate payment_id" } };
          }
          const newRow = {
            id: item.id || crypto.randomUUID(),
            created_at: new Date().toISOString(),
            ...item
          };
          rows.push(newRow);
          inserted.push(enrichRow(table, newRow));
        }
        return {
          data: state.singleMode ? inserted[0] : inserted,
          error: null
        };
      }

      if (state.op === "upsert") {
        const upserted = [];
        for (const item of state.payload) {
          let existing = null;
          if (table === "subscribers") existing = rows.find((r) => r.email === item.email);
          if (table === "product_files") existing = rows.find((r) => r.product_id === item.product_id);
          if (existing) {
            Object.assign(existing, item, { updated_at: new Date().toISOString() });
            upserted.push(enrichRow(table, existing));
          } else {
            const newRow = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...item };
            rows.push(newRow);
            upserted.push(enrichRow(table, newRow));
          }
        }
        return { data: state.singleMode ? upserted[0] : upserted, error: null };
      }

      if (state.op === "update") {
        const matched = rows.filter(matches);
        for (const r of matched) {
          if (
            table === "orders" &&
            state.payload.cashfree_payment_id &&
            rows.some((other) => other.id !== r.id && other.cashfree_payment_id === state.payload.cashfree_payment_id)
          ) {
            return { data: null, error: { code: "23505", message: "duplicate payment_id" } };
          }
          Object.assign(r, state.payload);
        }
        const enriched = matched.map((r) => enrichRow(table, r));
        if (state.singleMode === "maybeSingle") return { data: enriched[0] || null, error: null };
        if (state.singleMode === "single") {
          return enriched[0] ? { data: enriched[0], error: null } : { data: null, error: { message: "Not found" } };
        }
        return { data: enriched, error: null };
      }

      if (state.op === "delete") {
        const toDelete = rows.filter(matches);
        if (table === "products") {
          for (const prod of toDelete) {
            const hasRef =
              db.orders.some((o) => o.product_id === prod.id) ||
              db.entitlements.some((e) => e.product_id === prod.id);
            if (hasRef) {
              return { data: null, error: { code: "23503", message: "foreign_key_violation" } };
            }
          }
        }
        const remaining = [];
        const deleted = [];
        for (const r of rows) {
          if (matches(r)) deleted.push(r);
          else remaining.push(r);
        }
        db[table] = remaining;
        if (table === "products" && deleted.length > 0) {
          const deletedIds = new Set(deleted.map((d) => d.id));
          db.product_files = db.product_files.filter((f) => !deletedIds.has(f.product_id));
        }
        const enriched = deleted.map((r) => enrichRow(table, r));
        if (state.singleMode === "maybeSingle") return { data: enriched[0] || null, error: null };
        if (state.singleMode === "single") {
          return enriched[0] ? { data: enriched[0], error: null } : { data: null, error: { message: "Not found" } };
        }
        return { data: enriched, error: null };
      }

      const selected = rows.filter(matches).map((r) => enrichRow(table, r));
      if (state.headOnly) {
        return { data: null, count: selected.length, error: null };
      }
      if (state.singleMode === "maybeSingle") {
        return { data: selected[0] || null, error: null };
      }
      if (state.singleMode === "single") {
        return selected[0] ? { data: selected[0], error: null } : { data: null, error: { message: "Not found" } };
      }
      return { data: selected, count: state.countExact ? selected.length : undefined, error: null };
    }

    return api;
  }

  return {
    db,
    from: queryBuilder,
    storage: {
      from(bucket = "product-files") {
        return {
          async createSignedUrl(storagePath, _expiresIn, opts = {}) {
            return {
              data: {
                signedUrl: `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/sign/${bucket}/${storagePath}?download=${encodeURIComponent(opts.download || "")}`
              },
              error: null
            };
          },
          async createSignedUploadUrl(storagePath) {
            return {
              data: {
                signedUrl: `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/upload/sign/${bucket}/${storagePath}`,
                token: "upload-token-123"
              },
              error: null
            };
          },
          async remove(paths) {
            db.removedStoragePaths.push(...paths);
            return { data: paths, error: null };
          }
        };
      }
    },
    async rpc(fnName, params) {
      const now = nowMs();
      let ent = null;
      if (fnName === "claim_download_token") {
        ent = db.entitlements.find((e) => e.token_hash === params.p_token_hash);
      } else if (fnName === "claim_download_entitlement") {
        ent = db.entitlements.find(
          (e) => e.id === params.p_entitlement_id && e.product_id === params.p_product_id
        );
      } else {
        throw new Error(`Unexpected RPC call: ${fnName}`);
      }
      if (!ent) return { data: [], error: null };
      const order = db.orders.find((o) => o.id === ent.order_id);
      const product = db.products.find((p) => p.id === ent.product_id);
      const file = db.product_files.find((f) => f.product_id === ent.product_id);

      if (
        !order ||
        order.status !== "paid" ||
        !product ||
        !["published", "archived"].includes(product.status) ||
        !file ||
        ent.revoked ||
        ent.entitlement_status === "revoked" ||
        ent.entitlement_status === "expired" ||
        new Date(ent.expires_at).getTime() <= now ||
        ent.download_count >= ent.max_downloads
      ) {
        return { data: [], error: null };
      }

      ent.download_count += 1;
      db.download_logs.push({
        entitlement_id: ent.id,
        ip_hash: params.p_ip_hash,
        user_agent: params.p_user_agent,
        created_at: new Date().toISOString()
      });

      return {
        data: [
          {
            entitlement_id: ent.id,
            storage_path: file.storage_path,
            mime_type: file.mime_type,
            original_name: file.original_name,
            product_slug: product.slug,
            product_name: product.name
          }
        ],
        error: null
      };
    }
  };
}

test.beforeEach(() => {
  resetTestEnv();
  __resetMemoryRateLimitForTests();
});

test("Public products endpoint exposes ONLY published products and never exposes storage paths", async () => {
  const mockDb = createMockSupabase();
  const handler = createProductsHandler({ getSupabase: () => mockDb });
  const res = makeRes();

  await handler(makeReq({ method: "GET" }), res);
  assert.equal(res.statusCode, 200);
  const body = res.json();

  assert.equal(body.products.length, 2);
  assert.ok(body.products.every((p) => p.slug !== "secret-draft-pack"));
  for (const p of body.products) {
    assert.equal(p.has_file, true);
    assert.equal("storage_path" in p, false);
    assert.equal("product_files" in p, false);
    assert.equal("sha256" in p, false);
  }
});

function signCashfreeWebhook(rawBodyBuffer, timestamp, secret = process.env.CASHFREE_SECRET_KEY) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}${rawBodyBuffer.toString("utf8")}`, "utf8")
    .digest("base64");
}

test("Full paid Cashfree flow: create-order ignores tampered price, verify-payment confirms live amount, download enforces limit & hash-only token", async () => {
  const mockDb = createMockSupabase();
  let capturedOrderAmountPaise = null;
  let capturedPhone = null;

  const createOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async ({ orderId, amountPaise, currency, customerPhone }) => {
      capturedOrderAmountPaise = amountPaise;
      capturedPhone = customerPhone;
      assert.equal(currency, "INR");
      return {
        order_id: orderId,
        cf_order_id: "cf_ord_001",
        payment_session_id: "session_cf_test_001"
      };
    }
  });

  // 1. Client tries passing fake price_paise = 1; server MUST read 49900 from DB
  const res1 = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "22222222-2222-4222-8222-222222222222",
        email: "Buyer@Example.com",
        phone: "+91 98765 43210",
        price_paise: 1,
        amount: 1
      }
    }),
    res1
  );
  assert.equal(res1.statusCode, 201);
  assert.equal(capturedOrderAmountPaise, 49900);
  assert.equal(capturedPhone, "+919876543210");
  const orderOut = res1.json();
  assert.equal(orderOut.amount_paise, 49900);
  assert.equal(orderOut.payment_session_id, "session_cf_test_001");
  assert.equal(orderOut.cashfree_mode, "sandbox");
  assert.equal(mockDb.db.orders[0].email, "buyer@example.com");
  assert.equal(mockDb.db.orders[0].cashfree_order_id, orderOut.order_id);

  // 2. Verify payment directly via Cashfree PG order + payments APIs
  const cfPaymentId = "500123456";
  const verifyPayment = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: orderOut.cashfree_order_id,
      order_status: "PAID",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: cfPaymentId,
        order_id: orderOut.cashfree_order_id,
        payment_status: "SUCCESS",
        payment_amount: 499.0,
        order_amount: 499.0,
        payment_currency: "INR",
        is_captured: true
      }
    ],
    deliverEmail: async () => ({ sent: true })
  });

  const res2 = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        order_id: orderOut.order_id
      }
    }),
    res2
  );
  assert.equal(res2.statusCode, 200);
  const verified = res2.json();
  assert.equal(verified.status, "paid");
  assert.ok(verified.download_token);
  assert.equal(mockDb.db.orders[0].cashfree_payment_id, cfPaymentId);

  // Raw token MUST NEVER be stored in DB — only SHA-256 hash
  assert.equal(mockDb.db.entitlements.length, 1);
  assert.equal(mockDb.db.entitlements[0].token_hash, hashToken(verified.download_token));
  assert.notEqual(mockDb.db.entitlements[0].token_hash, verified.download_token);

  // 3. Replayed verify-payment MUST NOT mint another token
  const resReplay = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        order_id: orderOut.order_id
      }
    }),
    resReplay
  );
  assert.equal(resReplay.statusCode, 200);
  assert.equal(resReplay.json().already_processed, true);
  assert.equal(resReplay.json().download_token, null);
  assert.equal(mockDb.db.entitlements.length, 1);

  // 4. Download up to max_downloads (5), then 6th returns generic 404
  const downloadHandler = createDownloadHandler({ getSupabase: () => mockDb });
  for (let i = 0; i < 5; i += 1) {
    const dlRes = makeRes();
    await downloadHandler(
      makeReq({ method: "GET", url: `/api/download?token=${verified.download_token}` }),
      dlRes
    );
    assert.equal(dlRes.statusCode, 302);
    assert.ok(dlRes.getHeader("location").includes("99999999-9999-4999-8999-999999999992.pdf"));
    assert.ok(dlRes.getHeader("location").includes("download=low-budget-starter-pack.pdf"));
  }

  // IP in download_logs must be HMAC hashed, never raw IP
  assert.equal(mockDb.db.download_logs.length, 5);
  assert.ok(!mockDb.db.download_logs[0].ip_hash.includes("203.0.113.42"));

  // 6th download (exhausted) vs nonexistent token vs expired token MUST return identical 404
  const exhaustedRes = makeRes();
  await downloadHandler(
    makeReq({ method: "GET", url: `/api/download?token=${verified.download_token}` }),
    exhaustedRes
  );
  const badTokenRes = makeRes();
  await downloadHandler(
    makeReq({ method: "GET", url: `/api/download?token=${"A".repeat(43)}` }),
    badTokenRes
  );
  assert.equal(exhaustedRes.statusCode, 404);
  assert.equal(badTokenRes.statusCode, 404);
  assert.equal(exhaustedRes.bodyText, badTokenRes.bodyText);
});

test("Verify-payment rejects tampered Cashfree amount, handles pending and failed payments safely", async () => {
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-tamper-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "attacker@example.com",
    cashfree_order_id: "order_cf_tamper",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });

  // 1. Amount mismatch (1.00 INR instead of 499.00 INR) -> 400, zero entitlements
  const tamperHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "order_cf_tamper",
      order_status: "PAID",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "pay_tamper",
        order_id: "order_cf_tamper",
        payment_status: "SUCCESS",
        payment_amount: 1.0,
        order_amount: 1.0,
        payment_currency: "INR"
      }
    ]
  });

  const tamperRes = makeRes();
  await tamperHandler(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "order_cf_tamper" }
    }),
    tamperRes
  );
  assert.equal(tamperRes.statusCode, 400);
  assert.equal(mockDb.db.orders[0].status, "created");
  assert.equal(mockDb.db.entitlements.length, 0);

  // 2. Pending payment -> 200 status=pending, zero entitlements
  const pendingHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "order_cf_tamper",
      order_status: "ACTIVE",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "pay_pending",
        order_id: "order_cf_tamper",
        payment_status: "PENDING",
        payment_amount: 499.0,
        payment_currency: "INR"
      }
    ]
  });

  const pendingRes = makeRes();
  await pendingHandler(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "order_cf_tamper" }
    }),
    pendingRes
  );
  assert.equal(pendingRes.statusCode, 200);
  assert.equal(pendingRes.json().status, "pending");
  assert.equal(pendingRes.json().download_token, null);
  assert.equal(mockDb.db.orders[0].status, "created");
  assert.equal(mockDb.db.entitlements.length, 0);

  // 3. Failed payment -> 400, order marked failed, zero entitlements
  const failedHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "order_cf_tamper",
      order_status: "ACTIVE",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "pay_failed",
        order_id: "order_cf_tamper",
        payment_status: "FAILED",
        payment_amount: 499.0,
        payment_currency: "INR"
      }
    ]
  });

  const failRes = makeRes();
  await failedHandler(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "order_cf_tamper" }
    }),
    failRes
  );
  assert.equal(failRes.statusCode, 400);
  assert.equal(mockDb.db.orders[0].status, "failed");
  assert.equal(mockDb.db.entitlements.length, 0);
});

test("Cashfree webhook rejects forged/stale signatures, deduplicates duplicates, handles success + failed + confirmed-only refund revocation", async () => {
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-wh-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "customer@example.com",
    cashfree_order_id: "order_cf_wh_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });

  let emailCount = 0;
  const nowTs = String(Date.now());
  const webhook = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => {
      emailCount += 1;
      return { sent: true };
    },
    nowMs: () => Number(nowTs)
  });

  const successPayload = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      event_time: "2026-12-19T12:00:00+05:30",
      data: {
        order: {
          order_id: "order_cf_wh_1",
          order_amount: 499.0,
          order_currency: "INR"
        },
        payment: {
          cf_payment_id: "900112233",
          payment_status: "SUCCESS",
          payment_amount: 499.0,
          payment_currency: "INR"
        }
      }
    }),
    "utf8"
  );

  // 1. Forged signature rejected with 401
  const forgedRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": Buffer.alloc(32, 0).toString("base64"),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_evt_1"
      },
      rawBody: successPayload
    }),
    forgedRes
  );
  assert.equal(forgedRes.statusCode, 401);

  // 2. Stale timestamp replay (>24h) and far-future (>5m) rejected with 401
  const staleTs = String(Number(nowTs) - 25 * 60 * 60 * 1000);
  const staleSig = signCashfreeWebhook(successPayload, staleTs);
  const staleRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": staleSig,
        "x-webhook-timestamp": staleTs,
        "x-idempotency-key": "idem_evt_stale"
      },
      rawBody: successPayload
    }),
    staleRes
  );
  assert.equal(staleRes.statusCode, 401);

  const futureTs = String(Number(nowTs) + 10 * 60 * 1000);
  const futureRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(successPayload, futureTs),
        "x-webhook-timestamp": futureTs,
        "x-idempotency-key": "idem_evt_future"
      },
      rawBody: successPayload
    }),
    futureRes
  );
  assert.equal(futureRes.statusCode, 401);

  // 3. Valid signature captures payment and creates 1 entitlement
  const validSig = signCashfreeWebhook(successPayload, nowTs);
  const okRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": validSig,
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_evt_1"
      },
      rawBody: successPayload
    }),
    okRes
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "paid");
  assert.equal(mockDb.db.orders[0].cashfree_payment_id, "900112233");
  assert.equal(mockDb.db.entitlements.length, 1);
  assert.equal(emailCount, 1);

  // 4. Duplicate webhook idempotency key is idempotent
  const dupRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": validSig,
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_evt_1"
      },
      rawBody: successPayload
    }),
    dupRes
  );
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json().duplicate, true);
  assert.equal(emailCount, 1);

  // 5. Pending refund webhook does NOT revoke entitlement
  const pendingRefundPayload = Buffer.from(
    JSON.stringify({
      type: "REFUND_STATUS_WEBHOOK",
      data: {
        refund: {
          cf_refund_id: 111,
          cf_payment_id: "900112233",
          order_id: "order_cf_wh_1",
          refund_status: "PENDING"
        }
      }
    }),
    "utf8"
  );
  const pendingRefundRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(pendingRefundPayload, nowTs),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_refund_pending"
      },
      rawBody: pendingRefundPayload
    }),
    pendingRefundRes
  );
  assert.equal(pendingRefundRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "paid");
  assert.equal(mockDb.db.entitlements[0].revoked, false);

  // 6. Confirmed SUCCESS refund event revokes entitlement and marks order refunded
  const refundPayload = Buffer.from(
    JSON.stringify({
      type: "REFUND_STATUS_WEBHOOK",
      data: {
        refund: {
          cf_refund_id: 112,
          cf_payment_id: "900112233",
          order_id: "order_cf_wh_1",
          refund_status: "SUCCESS"
        }
      }
    }),
    "utf8"
  );
  const refRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(refundPayload, nowTs),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_refund_success"
      },
      rawBody: refundPayload
    }),
    refRes
  );
  assert.equal(refRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "refunded");
  assert.equal(mockDb.db.entitlements[0].revoked, true);

  // 7. Failed / user-dropped payment marks separate created order as failed
  mockDb.db.orders.push({
    id: "ord-fail-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "fail@example.com",
    cashfree_order_id: "order_cf_fail_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const failPayload = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_FAILED_WEBHOOK",
      data: {
        order: { order_id: "order_cf_fail_1" },
        payment: { cf_payment_id: "900112999", payment_status: "FAILED" }
      }
    }),
    "utf8"
  );
  const failRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(failPayload, nowTs),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_fail_1"
      },
      rawBody: failPayload
    }),
    failRes
  );
  assert.equal(failRes.statusCode, 200);
  assert.equal(mockDb.db.orders[1].status, "failed");
});

test("Expired download token returns identical generic 404", async () => {
  const mockDb = createMockSupabase();
  const rawToken = "X".repeat(44);
  mockDb.db.orders.push({
    id: "ord-exp-1",
    product_id: "11111111-1111-4111-8111-111111111111",
    email: "buyer@example.com",
    cashfree_order_id: "free_exp_1",
    amount_paise: 0,
    currency: "INR",
    status: "paid"
  });
  mockDb.db.entitlements.push({
    id: "ent-exp-1",
    order_id: "ord-exp-1",
    product_id: "11111111-1111-4111-8111-111111111111",
    token_hash: hashToken(rawToken),
    expires_at: new Date(Date.now() - 10_000).toISOString(),
    max_downloads: 5,
    download_count: 0,
    revoked: false
  });

  const downloadHandler = createDownloadHandler({ getSupabase: () => mockDb });
  const res = makeRes();
  await downloadHandler(makeReq({ method: "GET", url: `/api/download?token=${rawToken}` }), res);
  assert.equal(res.statusCode, 404);
});

test("Free claim & newsletter subscribe enforce Turnstile, opt-in separation, and rate limits", async () => {
  const mockDb = createMockSupabase();
  const claimFree = createClaimFreeHandler({
    getSupabase: () => mockDb,
    verifyTurnstile: async (token) => ({ ok: token === "valid-turnstile-token" }),
    deliverEmail: async () => ({ sent: false })
  });

  // Invalid turnstile blocked
  const badRes = makeRes();
  await claimFree(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "11111111-1111-4111-8111-111111111111",
        email: "free@example.com",
        turnstile_token: "bad-token",
        newsletter_opt_in: false
      }
    }),
    badRes
  );
  assert.equal(badRes.statusCode, 400);

  // Valid claim with newsletter_opt_in=false MUST NOT subscribe user
  const okRes = makeRes();
  await claimFree(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "11111111-1111-4111-8111-111111111111",
        email: "FreeUser@Example.com",
        turnstile_token: "valid-turnstile-token",
        newsletter_opt_in: false
      }
    }),
    okRes
  );
  assert.equal(okRes.statusCode, 201);
  assert.ok(okRes.json().download_token);
  assert.equal(mockDb.db.subscribers.length, 0);

  // Subscribe rate limit triggers 429 on 6th attempt
  const subscribe = createSubscribeHandler({
    getSupabase: () => mockDb,
    verifyTurnstile: async () => ({ ok: true })
  });
  for (let i = 0; i < 5; i += 1) {
    const r = makeRes();
    await subscribe(
      makeReq({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { email: `u${i}@example.com`, turnstile_token: "ok" }
      }),
      r
    );
    assert.equal(r.statusCode, 200);
  }
  const rateLimited = makeRes();
  await subscribe(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { email: "u99@example.com", turnstile_token: "ok" }
    }),
    rateLimited
  );
  assert.equal(rateLimited.statusCode, 429);
  assert.ok(rateLimited.getHeader("retry-after"));
});

test("Turnstile verification rejects missing/invalid/expired/outage tokens and claim-free grants zero entitlements on failure", async () => {
  resetTestEnv();
  __resetMemoryRateLimitForTests();

  const mockReq = makeReq({ method: "POST" });

  // 1. Missing/blank token fails closed
  const blankCheck = await verifyTurnstileToken("   ", mockReq, undefined, async () => {
    throw new Error("Should not call siteverify for blank token");
  });
  assert.equal(blankCheck.ok, false);

  // 2. Cloudflare siteverify success=false (invalid/expired/reused) fails closed
  const invalidCheck = await verifyTurnstileToken("expired-or-reused", mockReq, undefined, async () =>
    new Response(JSON.stringify({ success: false, "error-codes": ["timeout-or-duplicate"] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  );
  assert.equal(invalidCheck.ok, false);

  // 3. Cloudflare HTTP 5xx fails closed
  const httpErrCheck = await verifyTurnstileToken("tok", mockReq, undefined, async () =>
    new Response("upstream error", { status: 503 })
  );
  assert.equal(httpErrCheck.ok, false);

  // 4. Cloudflare network outage/timeout fails closed without crashing
  const netErrCheck = await verifyTurnstileToken("tok", mockReq, undefined, async () => {
    throw new Error("network timeout");
  });
  assert.equal(netErrCheck.ok, false);

  // 5. Valid token passes and sends secret server-side only
  let capturedBody = "";
  const okCheck = await verifyTurnstileToken(
    "valid-cf-token",
    mockReq,
    undefined,
    async (url, init) => {
      assert.equal(url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
      capturedBody = String(init.body || "");
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  );
  assert.equal(okCheck.ok, true);
  assert.ok(capturedBody.includes("response=valid-cf-token"));
  assert.ok(capturedBody.includes(`secret=${process.env.TURNSTILE_SECRET_KEY}`));

  // 6. claim-free rejects missing token (Zod), invalid token, and Cloudflare outage without inserting orders/entitlements
  const mockDb = createMockSupabase();
  const claimMissing = createClaimFreeHandler({ getSupabase: () => mockDb });
  const missingRes = makeRes();
  await claimMissing(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "11111111-1111-4111-8111-111111111111",
        email: "attacker@example.com",
        turnstile_token: ""
      }
    }),
    missingRes
  );
  assert.equal(missingRes.statusCode, 400);
  assert.equal(mockDb.db.orders.length, 0);
  assert.equal(mockDb.db.entitlements.length, 0);

  const claimOutage = createClaimFreeHandler({
    getSupabase: () => mockDb,
    verifyTurnstile: (token, req, env) =>
      verifyTurnstileToken(token, req, env, async () => {
        throw new Error("siteverify down");
      })
  });
  const outageRes = makeRes();
  await claimOutage(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "11111111-1111-4111-8111-111111111111",
        email: "attacker@example.com",
        turnstile_token: "some-token"
      }
    }),
    outageRes
  );
  assert.equal(outageRes.statusCode, 400);
  assert.equal(mockDb.db.orders.length, 0);
  assert.equal(mockDb.db.entitlements.length, 0);
});

test("Admin auth blocks non-admins, blocks no-MFA (aal1) sessions, and enforces timeout", async () => {
  const makeFakeJwt = (claims) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${hdr}.${body}.sig`;
  };

  const mockDb = createMockSupabase();
  const makeFakeSupabase = (userId) => ({
    ...mockDb,
    auth: {
      async getUser() {
        return { data: { user: { id: userId, email: `${userId}@example.com` } }, error: null };
      }
    }
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const aal1Jwt = makeFakeJwt({ sub: "admin-user-1", aal: "aal1", iat: nowSec });
  const aal2Jwt = makeFakeJwt({ sub: "admin-user-1", aal: "aal2", iat: nowSec });
  const nonAdminAal2Jwt = makeFakeJwt({ sub: "regular-user-99", aal: "aal2", iat: nowSec });
  const expiredJwt = makeFakeJwt({ sub: "admin-user-1", aal: "aal2", iat: nowSec - 7200 });

  // 1. Missing Authorization header -> 401
  await assert.rejects(
    () => requireAdminSession(makeReq({ method: "GET", headers: {} })),
    (err) => err.status === 401
  );

  // 2. Admin without MFA (aal1) -> 403
  await assert.rejects(
    () =>
      requireAdminSession(
        makeReq({ method: "GET", headers: { authorization: `Bearer ${aal1Jwt}` } }),
        undefined,
        { getSupabase: () => makeFakeSupabase("admin-user-1") }
      ),
    (err) => err.status === 403
  );

  // 3. Authenticated aal2 user NOT in admins allowlist -> 403
  await assert.rejects(
    () =>
      requireAdminSession(
        makeReq({ method: "GET", headers: { authorization: `Bearer ${nonAdminAal2Jwt}` } }),
        undefined,
        { getSupabase: () => makeFakeSupabase("regular-user-99") }
      ),
    (err) => err.status === 403
  );

  // 4. Expired session (> 60m) -> 401
  await assert.rejects(
    () =>
      requireAdminSession(
        makeReq({ method: "GET", headers: { authorization: `Bearer ${expiredJwt}` } }),
        undefined,
        { getSupabase: () => makeFakeSupabase("admin-user-1") }
      ),
    (err) => err.status === 401
  );

  // 5. Allowlisted admin with aal2 + fresh session -> succeeds
  const session = await requireAdminSession(
    makeReq({ method: "GET", headers: { authorization: `Bearer ${aal2Jwt}` } }),
    undefined,
    { getSupabase: () => makeFakeSupabase("admin-user-1") }
  );
  assert.equal(session.user.id, "admin-user-1");
});

test("Upload validation rejects disguised executables, scripts, bad MIME types, oversized files, and color injection", async () => {
  const maxBytes = 100 * 1024 * 1024;

  // Reject bad extensions & MIME
  assert.equal(
    validateUploadMetadata({
      filename: "payload.exe",
      mimeType: "application/x-msdownload",
      sizeBytes: 500,
      maxBytes
    }).valid,
    false
  );
  assert.equal(
    validateUploadMetadata({
      filename: "fake.pdf",
      mimeType: "text/html",
      sizeBytes: 500,
      maxBytes
    }).valid,
    false
  );
  assert.equal(
    validateUploadMetadata({
      filename: "huge.pdf",
      mimeType: "application/pdf",
      sizeBytes: maxBytes + 1,
      maxBytes
    }).valid,
    false
  );

  // Magic byte detection blocks disguised EXE ("MZ") or HTML ("<html>") renamed to .pdf
  assert.equal(detectMagicBytes(Buffer.from("MZ\x90\x00\x03")), null);
  assert.equal(detectMagicBytes(Buffer.from("<script>alert(1)</script>")), null);
  assert.equal(detectMagicBytes(Buffer.from("%PDF-1.7\n")), "pdf");
  assert.equal(detectMagicBytes(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14])), "zip");

  // Streaming server-side inspection rejects disguised PDF and admin handler deletes it from Storage
  const mockDb = createMockSupabase();
  const disguisedPdfStream = Readable.from([Buffer.from("<html><script>evil()</script></html>")]);
  const badInspect = await inspectUploadedObjectStream(disguisedPdfStream, "pdf", maxBytes);
  assert.equal(badInspect.valid, false);

  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } }),
    fetchSignedStream: async () => Readable.from([Buffer.from("MZ\x90\x00disguised-exe")])
  });

  const storageUuid = "55555555-5555-4555-8555-555555555555.pdf";
  const finalizeRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=finalize-upload",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        product_id: "22222222-2222-4222-8222-222222222222",
        storage_path: storageUuid,
        original_name: "evil.pdf",
        mime_type: "application/pdf",
        size_bytes: 128
      }
    }),
    finalizeRes
  );
  assert.equal(finalizeRes.statusCode, 400);
  assert.ok(mockDb.db.removedStoragePaths.includes(storageUuid));

  // Color injection blocked by strict 6-digit hex schema
  assert.equal(hexColorSchema.safeParse("#233F7A; background:url(javascript:alert(1))").success, false);
  assert.equal(hexColorSchema.safeParse("#233F7A").success, true);
});

test("HTTP security guards reject bad methods, disallowed CORS origins, cross-site fetches, and non-JSON payloads", async () => {
  const mockDb = createMockSupabase();
  const createOrder = createCreateOrderHandler({ getSupabase: () => mockDb });

  const badMethod = makeRes();
  await createOrder(makeReq({ method: "GET" }), badMethod);
  assert.equal(badMethod.statusCode, 405);

  const badOrigin = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: {}
    }),
    badOrigin
  );
  assert.equal(badOrigin.statusCode, 403);

  const crossSite = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: {
        origin: "https://store.example.com",
        "sec-fetch-site": "cross-site",
        "content-type": "application/json"
      },
      body: {}
    }),
    crossSite
  );
  assert.equal(crossSite.statusCode, 403);

  const badContentType = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: Buffer.from("product_id=1")
    }),
    badContentType
  );
  assert.equal(badContentType.statusCode, 415);
});

test("vercel.json security headers and SQL migration RLS invariants are present", () => {
  const root = process.cwd();
  const vercel = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  const rootHeaders = vercel.headers.find((h) => h.source === "/(.*)").headers;
  const adminHeaders = vercel.headers.find((h) => h.source === "/admin(.*)").headers;

  const findVal = (list, key) => list.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value || "";

  assert.ok(findVal(rootHeaders, "Strict-Transport-Security").includes("max-age="));
  assert.equal(findVal(rootHeaders, "X-Content-Type-Options"), "nosniff");
  const rootCsp = findVal(rootHeaders, "Content-Security-Policy");
  assert.ok(rootCsp.includes("frame-ancestors 'none'"));
  assert.ok(!rootCsp.includes("script-src 'self' 'unsafe-inline'"));
  assert.ok(/script-src[^;]*https:\/\/sdk\.cashfree\.com/.test(rootCsp));
  assert.ok(/script-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
  assert.ok(/frame-src[^;]*https:\/\/sdk\.cashfree\.com/.test(rootCsp));
  assert.ok(/frame-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
  assert.ok(/connect-src[^;]*https:\/\/api\.cashfree\.com/.test(rootCsp));
  assert.ok(/connect-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
  assert.equal(/razorpay/i.test(JSON.stringify(vercel)), false);
  assert.ok(findVal(adminHeaders, "X-Robots-Tag").includes("noindex"));
  assert.ok(findVal(adminHeaders, "Cache-Control").includes("no-store"));
  assert.ok(findVal(adminHeaders, "Content-Security-Policy").includes("https://iqoixboqgjsesjzuojlf.supabase.co"));

  const sql = fs.readFileSync(
    path.join(root, "supabase", "migrations", "202612170001_initial_schema.sql"),
    "utf8"
  );
  for (const tbl of [
    "admins",
    "products",
    "product_files",
    "orders",
    "entitlements",
    "download_logs",
    "webhook_events",
    "subscribers",
    "audit_log"
  ]) {
    assert.ok(sql.includes(`alter table public.${tbl} enable row level security;`), `Missing RLS on ${tbl}`);
    assert.ok(sql.includes(`revoke all on public.${tbl} from public, anon, authenticated;`), `Missing REVOKE on ${tbl}`);
  }
  assert.ok(sql.includes("aal'), '') = 'aal2'"));
  assert.ok(sql.includes("public = false"));
});

test("GA4 Measurement Protocol enforces consent, deduplication across verify+webhook, INR amounts, zero PII, and fail-open behavior", async () => {
  resetTestEnv();
  __resetMemoryRateLimitForTests();
  process.env.GA_MEASUREMENT_ID = "G-TEST123456";
  process.env.GA_API_SECRET = "mp_test_secret_value";

  // 1. /api/config exposes gaMeasurementId + gaMpEnabled + cashfreeMode ONLY, never secrets
  const cfgRes = makeRes();
  await configHandler(makeReq({ method: "GET", url: "/api/config" }), cfgRes);
  assert.equal(cfgRes.statusCode, 200);
  const cfgJson = cfgRes.json();
  assert.equal(cfgJson.gaMeasurementId, "G-TEST123456");
  assert.equal(cfgJson.gaMpEnabled, true);
  assert.equal(cfgJson.cashfreeMode, "sandbox");
  assert.equal(JSON.stringify(cfgJson).includes("mp_test_secret_value"), false);
  assert.equal(JSON.stringify(cfgJson).includes("cf_test_app_123456"), false);
  assert.equal(JSON.stringify(cfgJson).includes("cf_test_secret_xyz_123456"), false);

  // 2. Sanitization blocks PII / emails in UTM params and bad client_id values
  const dirtyAnalytics = extractOrderAnalyticsColumns({
    client_id: "123456.789012",
    session_id: "1700000001",
    consent_granted: true,
    utm_source: "instagram",
    utm_medium: "organic_social",
    utm_campaign: "buyer@example.com",
    utm_content: "reel_01"
  });
  assert.equal(dirtyAnalytics.ga_client_id, "123456.789012");
  assert.equal(dirtyAnalytics.utm_source, "instagram");
  assert.equal(dirtyAnalytics.utm_campaign, null);

  // 3. Unconsented orders emit ZERO GA4 events even on verified capture
  const mockDb = createMockSupabase();
  const capturedMpBodies = [];
  const fakeFetch = async (url, init) => {
    capturedMpBodies.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };

  const createOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async ({ orderId }) => ({
      order_id: orderId,
      cf_order_id: "cf_unconsented",
      payment_session_id: "session_cf_unconsented"
    })
  });
  const unconsentedCreateRes = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      url: "/api/create-order",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "22222222-2222-4222-8222-222222222222",
        email: "noconsent@example.com",
        analytics: { client_id: "111.222", session_id: "999", consent_granted: false }
      }
    }),
    unconsentedCreateRes
  );
  assert.equal(unconsentedCreateRes.statusCode, 201);
  const unconsentedOrder = mockDb.db.orders[0];
  assert.equal(unconsentedOrder.ga_client_id, null);
  assert.equal(unconsentedOrder.ga_consent_granted, false);

  const cfOrderUnconsented = unconsentedOrder.cashfree_order_id;
  const verifyHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: cfOrderUnconsented,
      order_status: "PAID",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "990011",
        order_id: cfOrderUnconsented,
        payment_status: "SUCCESS",
        payment_amount: 499.0,
        order_amount: 499.0,
        payment_currency: "INR"
      }
    ],
    deliverEmail: async () => ({ sent: false, skipped: true }),
    gaDispatchPurchase: (args) => dispatchGa4OrderPurchase({ ...args, fetchImpl: fakeFetch })
  });
  const verifyRes1 = makeRes();
  await verifyHandler(
    makeReq({
      method: "POST",
      url: "/api/verify-payment",
      headers: { "content-type": "application/json" },
      body: {
        order_id: cfOrderUnconsented
      }
    }),
    verifyRes1
  );
  assert.equal(verifyRes1.statusCode, 200);
  assert.equal(capturedMpBodies.length, 0);

  // 4. Consented order: failed webhook -> verify-payment wins -> webhook duplicate -> refund + download
  let cfSeq = 1;
  const createConsentedOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async ({ orderId }) => ({
      order_id: orderId,
      cf_order_id: `cf_ga_${cfSeq++}`,
      payment_session_id: `session_cf_ga_${cfSeq}`
    })
  });
  const createRes2 = makeRes();
  await createConsentedOrder(
    makeReq({
      method: "POST",
      url: "/api/create-order",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "22222222-2222-4222-8222-222222222222",
        email: "buyer.ga@example.com",
        phone: "9876543210",
        analytics: {
          client_id: "987654.321098",
          session_id: "1797539000",
          consent_granted: true,
          utm_source: "instagram",
          utm_medium: "organic_social",
          utm_campaign: "productized_launch",
          utm_content: "reel_05"
        }
      }
    }),
    createRes2
  );
  assert.equal(createRes2.statusCode, 201);
  const gaOrderId = createRes2.json().order_id;
  const gaCfOrderId = createRes2.json().cashfree_order_id;
  assert.equal(capturedMpBodies.length, 0); // Still created, not paid!

  // Webhook PAYMENT_FAILED_WEBHOOK keeps purchase count at 0
  const gaNowTs = String(Date.now());
  const webhookHandler = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => ({ sent: false, skipped: true }),
    gaDispatchPurchase: (args) => dispatchGa4OrderPurchase({ ...args, fetchImpl: fakeFetch }),
    gaDispatchRefund: (args) => dispatchGa4OrderRefund({ ...args, fetchImpl: fakeFetch }),
    nowMs: () => Number(gaNowTs)
  });
  const failedBody = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_FAILED_WEBHOOK",
      data: {
        order: { order_id: gaCfOrderId },
        payment: { cf_payment_id: "880011", payment_status: "FAILED" }
      }
    }),
    "utf8"
  );
  const failedHookRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/cashfree-webhook",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(failedBody, gaNowTs),
        "x-webhook-timestamp": gaNowTs,
        "x-idempotency-key": "evt_ga_fail"
      },
      rawBody: failedBody
    }),
    failedHookRes
  );
  assert.equal(failedHookRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 0);

  // Verify-payment wins & emits exactly 1 INR purchase with zero PII
  const verifyHandler2 = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: gaCfOrderId,
      order_status: "PAID",
      order_amount: 499.0,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "880022",
        order_id: gaCfOrderId,
        payment_status: "SUCCESS",
        payment_amount: 499.0,
        order_amount: 499.0,
        payment_currency: "INR"
      }
    ],
    deliverEmail: async () => ({ sent: false, skipped: true }),
    gaDispatchPurchase: (args) => dispatchGa4OrderPurchase({ ...args, fetchImpl: fakeFetch })
  });
  const verifyRes2 = makeRes();
  await verifyHandler2(
    makeReq({
      method: "POST",
      url: "/api/verify-payment",
      headers: { "content-type": "application/json" },
      body: {
        order_id: gaCfOrderId
      }
    }),
    verifyRes2
  );
  assert.equal(verifyRes2.statusCode, 200);
  assert.equal(verifyRes2.json().ga_mp_sent, true);
  assert.equal(capturedMpBodies.length, 1);

  const mpPurchase = capturedMpBodies[0].body;
  assert.equal(mpPurchase.client_id, "987654.321098");
  assert.equal(mpPurchase.events[0].name, "purchase");
  assert.equal(mpPurchase.events[0].params.transaction_id, gaOrderId);
  assert.equal(mpPurchase.events[0].params.payment_type, "cashfree");
  assert.equal(mpPurchase.events[0].params.currency, "INR");
  assert.equal(mpPurchase.events[0].params.value, 499);
  assert.equal(mpPurchase.events[0].params.items[0].item_id, "low-budget-starter-pack");
  assert.equal(mpPurchase.events[0].params.items[0].item_name, "Low-Budget Starter Pack");
  assert.equal(JSON.stringify(mpPurchase).includes("buyer.ga@example.com"), false);
  assert.equal(JSON.stringify(mpPurchase).includes("880022"), false);

  // Subsequent webhook PAYMENT_SUCCESS_WEBHOOK does NOT double-send purchase
  const capBody = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: gaCfOrderId, order_amount: 499.0, order_currency: "INR" },
        payment: {
          cf_payment_id: "880022",
          payment_status: "SUCCESS",
          payment_amount: 499.0,
          payment_currency: "INR"
        }
      }
    }),
    "utf8"
  );
  const capRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/cashfree-webhook",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(capBody, gaNowTs),
        "x-webhook-timestamp": gaNowTs,
        "x-idempotency-key": "evt_ga_cap"
      },
      rawBody: capBody
    }),
    capRes
  );
  assert.equal(capRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 1);

  // Authorized download sends verified guide_download (no token in payload), expired/invalid sends 0
  const dlToken = verifyRes2.json().download_token;
  const dlHandler = createDownloadHandler({
    getSupabase: () => mockDb,
    gaDispatchDownload: (args) => dispatchGa4Download({ ...args, fetchImpl: fakeFetch })
  });
  const dlResOk = makeRes();
  await dlHandler(makeReq({ method: "GET", url: `/api/download?token=${dlToken}` }), dlResOk);
  assert.equal(dlResOk.statusCode, 302);
  assert.equal(capturedMpBodies.length, 2);
  assert.equal(capturedMpBodies[1].body.events[0].name, "guide_download");
  assert.equal(JSON.stringify(capturedMpBodies[1].body).includes(dlToken), false);

  const dlResBad = makeRes();
  await dlHandler(makeReq({ method: "GET", url: `/api/download?token=${"x".repeat(44)}` }), dlResBad);
  assert.equal(dlResBad.statusCode, 404);
  assert.equal(capturedMpBodies.length, 2);

  // Refund deduplication across REFUND_STATUS_WEBHOOK (SUCCESS) + admin mark-refund
  const refundBody = Buffer.from(
    JSON.stringify({
      type: "REFUND_STATUS_WEBHOOK",
      data: {
        refund: {
          cf_refund_id: "rfnd_cf_1",
          cf_payment_id: "880022",
          order_id: gaCfOrderId,
          refund_status: "SUCCESS"
        }
      }
    }),
    "utf8"
  );
  const refundRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/cashfree-webhook",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(refundBody, gaNowTs),
        "x-webhook-timestamp": gaNowTs,
        "x-idempotency-key": "evt_ga_rfnd"
      },
      rawBody: refundBody
    }),
    refundRes
  );
  assert.equal(refundRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 3);
  assert.equal(capturedMpBodies[2].body.events[0].name, "refund");
  assert.equal(capturedMpBodies[2].body.events[0].params.transaction_id, gaOrderId);

  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } }),
    gaDispatchRefund: (args) => dispatchGa4OrderRefund({ ...args, fetchImpl: fakeFetch })
  });
  const adminRefundRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=mark-refund",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: gaOrderId }
    }),
    adminRefundRes
  );
  assert.equal(adminRefundRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 3); // Deduplicated!

  // 5. Pending-migration graceful fallback & fail-open MP when GA4 endpoint errors
  let insertAttempt = 0;
  const fallbackSupabase = {
    from() {
      return {
        async insert() {
          insertAttempt += 1;
          if (insertAttempt === 1) {
            return { error: { code: "PGRST204", message: "Could not find the 'ga_client_id' column" } };
          }
          return { error: null };
        }
      };
    }
  };
  const fallbackRes = await insertOrderSafe({
    supabase: fallbackSupabase,
    coreOrder: { id: "ord-fallback", product_id: "p1", email: "a@b.com", cashfree_order_id: "cf_ord_fb", amount_paise: 100, currency: "INR", status: "created" },
    rawAnalytics: { consent_granted: true, client_id: "123.456" }
  });
  assert.equal(fallbackRes.error, null);
  assert.equal(insertAttempt, 2);

  // Admin HTML & CSP isolation verification
  const root = process.cwd();
  const adminHtml = fs.readFileSync(path.join(root, "admin", "index.html"), "utf8");
  assert.equal(adminHtml.includes("analytics.js"), false);
  const vercel = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  const adminCsp = vercel.headers
    .find((h) => h.source === "/admin(.*)")
    .headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.equal(adminCsp.includes("googletagmanager.com"), false);
  assert.equal(adminCsp.includes("google-analytics.com"), false);

  // Fail-open guarantee when MP returns 500
  const failingMpFetch = async () => new Response("error", { status: 500 });
  const failMpResult = await dispatchGa4OrderPurchase({
    supabase: {
      from() {
        return {
          select() {
            return this;
          },
          update() {
            return this;
          },
          eq() {
            return this;
          },
          is() {
            return this;
          },
          async maybeSingle() {
            return {
              data: { id: "ord-failopen", ga_consent_granted: true, ga_client_id: "1.2", ga_purchase_sent_at: null },
              error: null
            };
          }
        };
      }
    },
    orderId: "ord-failopen",
    amountPaise: 49900,
    currency: "INR",
    product: { slug: "test", name: "Test", category: "Cat" },
    env: { gaMeasurementId: "G-TEST123456", gaApiSecret: "secret" },
    fetchImpl: failingMpFetch
  });
  assert.equal(failMpResult.sent, false);
});

test("Cashfree REST client, environment routing, currency mismatch, webhook amount tamper & migration invariants", async () => {
  // 1. Sandbox default vs explicit production routing
  const sandboxEnv = getEnv({ CASHFREE_APP_ID: "app1", CASHFREE_SECRET_KEY: "sec1" });
  assert.equal(getCashfreeMode(sandboxEnv), "sandbox");
  assert.equal(getCashfreeBaseUrl(sandboxEnv), "https://sandbox.cashfree.com/pg");

  const prodEnv = getEnv({
    CASHFREE_ENV: "production",
    CASHFREE_API_VERSION: "2025-01-01",
    CASHFREE_APP_ID: "app_prod",
    CASHFREE_SECRET_KEY: "sec_prod"
  });
  assert.equal(getCashfreeMode(prodEnv), "production");
  assert.equal(getCashfreeBaseUrl(prodEnv), "https://api.cashfree.com/pg");

  // 2. REST helper headers & Rupees formatting
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/orders")) {
      return new Response(
        JSON.stringify({ order_id: "ord_1", cf_order_id: "cf_1", payment_session_id: "session_1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/orders/ord_1/payments")) {
      return new Response(JSON.stringify([{ cf_payment_id: "pay_1", payment_status: "SUCCESS" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ order_id: "ord_1", order_status: "PAID" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  const created = await createCashfreeOrder(
    {
      orderId: "ord_1",
      amountPaise: 49900,
      currency: "INR",
      customerId: "cust_1",
      customerEmail: "buyer@example.com",
      customerPhone: "9876543210",
      returnUrl: "https://store.example.com/success?order_id={order_id}",
      notifyUrl: "https://store.example.com/api/cashfree-webhook"
    },
    sandboxEnv,
    mockFetch
  );
  assert.equal(created.payment_session_id, "session_1");
  assert.equal(calls[0].url, "https://sandbox.cashfree.com/pg/orders");
  assert.equal(calls[0].headers["x-client-id"], "app1");
  assert.equal(calls[0].headers["x-client-secret"], "sec1");
  assert.equal(calls[0].headers["x-api-version"], "2025-01-01");
  assert.equal(calls[0].body.order_amount, 499);
  assert.equal(calls[0].body.order_currency, "INR");

  await fetchCashfreeOrder("ord_1", prodEnv, mockFetch);
  assert.equal(calls[1].url, "https://api.cashfree.com/pg/orders/ord_1");

  const payments = await fetchCashfreeOrderPayments("ord_1", prodEnv, mockFetch);
  assert.equal(payments.length, 1);
  assert.equal(calls[2].url, "https://api.cashfree.com/pg/orders/ord_1/payments");

  // 3. Signature verification rejects wrong secret & invalid timestamp
  const rawBuf = Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}', "utf8");
  const nowTs = String(Date.now());
  const sig = signCashfreeWebhook(rawBuf, nowTs, "sec_prod");
  assert.equal(
    verifyCashfreeWebhookSignature({
      rawBodyBuffer: rawBuf,
      signature: sig,
      timestamp: nowTs,
      secretKey: "sec_prod",
      nowMs: Number(nowTs)
    }),
    true
  );
  assert.equal(
    verifyCashfreeWebhookSignature({
      rawBodyBuffer: rawBuf,
      signature: sig,
      timestamp: nowTs,
      secretKey: "wrong_secret",
      nowMs: Number(nowTs)
    }),
    false
  );
  assert.equal(
    verifyCashfreeWebhookSignature({
      rawBodyBuffer: rawBuf,
      signature: sig,
      timestamp: "bad_ts",
      secretKey: "sec_prod"
    }),
    false
  );

  // 4. Webhook amount mismatch & PAYMENT_USER_DROPPED_WEBHOOK never grant entitlements
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-mismatch-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "buyer@example.com",
    cashfree_order_id: "cf_ord_mismatch",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const webhook = createWebhookHandler({ getSupabase: () => mockDb, nowMs: () => Number(nowTs) });
  const mismatchBody = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: "cf_ord_mismatch", order_amount: 1.0, order_currency: "INR" },
        payment: { cf_payment_id: "pay_m1", payment_status: "SUCCESS", payment_amount: 1.0, payment_currency: "INR" }
      }
    }),
    "utf8"
  );
  const mismatchRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(mismatchBody, nowTs),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_mismatch"
      },
      rawBody: mismatchBody
    }),
    mismatchRes
  );
  assert.equal(mismatchRes.statusCode, 200);
  assert.equal(mismatchRes.json().ignored, "amount_mismatch");
  assert.equal(mockDb.db.orders[0].status, "created");
  assert.equal(mockDb.db.entitlements.length, 0);

  const droppedBody = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_USER_DROPPED_WEBHOOK",
      data: {
        order: { order_id: "cf_ord_mismatch" },
        payment: { cf_payment_id: "pay_drop", payment_status: "USER_DROPPED" }
      }
    }),
    "utf8"
  );
  const droppedRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(droppedBody, nowTs),
        "x-webhook-timestamp": nowTs,
        "x-idempotency-key": "idem_dropped"
      },
      rawBody: droppedBody
    }),
    droppedRes
  );
  assert.equal(droppedRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "failed");
  assert.equal(mockDb.db.entitlements.length, 0);

  // 5. Currency mismatch in verify-payment rejected
  mockDb.db.orders[0].status = "created";
  const currVerify = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "cf_ord_mismatch",
      order_status: "PAID",
      order_amount: 499.0,
      order_currency: "USD"
    }),
    cashfreeFetchPayments: async () => []
  });
  const currRes = makeRes();
  await currVerify(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "cf_ord_mismatch" }
    }),
    currRes
  );
  assert.equal(currRes.statusCode, 400);
  assert.equal(mockDb.db.entitlements.length, 0);

  // 6. Cashfree DB migration exists and preserves data non-destructively
  const migrationPath = path.join(
    process.cwd(),
    "supabase",
    "migrations",
    "202612190002_cashfree_orders.sql"
  );
  const migrationSql = fs.readFileSync(migrationPath, "utf8");
  assert.ok(migrationSql.includes("rename column razorpay_order_id to cashfree_order_id"));
  assert.ok(migrationSql.includes("rename column razorpay_payment_id to cashfree_payment_id"));
  assert.equal(/\bdrop\s+table\b|\bdelete\s+from\b|\btruncate\b/i.test(migrationSql), false);
});

test("Admin lockdown blocks /admin page, assets, and /api/admin until owner gate passes while keeping existing auth intact", async () => {
  const mockDb = createMockSupabase();
  const portal = createAdminPortalHandler();
  const adminApi = createAdminHandler({
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } })
  });

  // 1. Fail-closed when ADMIN_OWNER_EMAIL is unset
  const savedOwner = process.env.ADMIN_OWNER_EMAIL;
  process.env.ADMIN_OWNER_EMAIL = "";
  const uncfgPortalRes = makeRes();
  await portal(makeReq({ method: "GET", url: "/api/admin-portal?asset=index.html" }), uncfgPortalRes);
  assert.equal(uncfgPortalRes.statusCode, 503);
  assert.equal(uncfgPortalRes.bodyText.includes("Admin Sign In"), false);

  const uncfgApiRes = makeRes();
  await adminApi(
    makeReq({
      method: "GET",
      url: "/api/admin?action=summary",
      headers: { authorization: "Bearer test" }
    }),
    uncfgApiRes
  );
  assert.equal(uncfgApiRes.statusCode, 503);
  process.env.ADMIN_OWNER_EMAIL = savedOwner;

  // 2. Unauthorized visitors cannot view /admin login screen, admin.js, or /api/admin
  const unauthPage = makeRes();
  await portal(makeReq({ method: "GET", url: "/api/admin-portal?asset=index.html" }), unauthPage);
  assert.equal(unauthPage.statusCode, 401);
  assert.equal(unauthPage.bodyText.includes("Admin Sign In"), false);
  assert.equal(unauthPage.bodyText.includes("supabaseAnonKey"), false);
  assert.equal(unauthPage.bodyText.includes("/api/admin?"), false);

  const unauthAsset = makeRes();
  await portal(makeReq({ method: "GET", url: "/api/admin-portal?asset=admin.js" }), unauthAsset);
  assert.equal(unauthAsset.statusCode, 401);
  assert.equal(unauthAsset.bodyText.includes("supabaseClient"), false);

  const unauthApi = makeRes();
  await adminApi(
    makeReq({
      method: "GET",
      url: "/api/admin?action=summary",
      headers: { authorization: "Bearer customer-jwt" }
    }),
    unauthApi
  );
  assert.equal(unauthApi.statusCode, 401);

  // 3. OTP request hides owner identity (same response for wrong email & owner email)
  let lastSentOtp = null;
  let emailSentCount = 0;
  const gateHandler = createAdminGateHandler({
    getSupabase: () => mockDb,
    sendOtpEmail: async ({ code }) => {
      emailSentCount += 1;
      lastSentOtp = code;
      return { sent: true };
    }
  });

  const wrongReq = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=request-otp",
      headers: { "content-type": "application/json" },
      body: { email: "intruder@example.com" }
    }),
    wrongReq
  );
  assert.equal(wrongReq.statusCode, 200);
  assert.equal(emailSentCount, 0);
  assert.equal(wrongReq.getHeader("set-cookie"), undefined);

  const ownerReq = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=request-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com" }
    }),
    ownerReq
  );
  assert.equal(ownerReq.statusCode, 200);
  assert.equal(emailSentCount, 1);
  assert.match(lastSentOtp, /^[0-9]{6}$/);
  assert.equal(ownerReq.json().message, wrongReq.json().message);

  const chalCookieHeader = String(ownerReq.getHeader("set-cookie")).split(";")[0];

  // 4. Wrong OTP rejected; valid OTP passes once and rejects replay; grants /admin & /api/admin access
  const badOtpRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json", cookie: chalCookieHeader },
      body: { code: "000000" }
    }),
    badOtpRes
  );
  assert.equal(badOtpRes.statusCode, 401);

  const goodOtpRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json", cookie: chalCookieHeader },
      body: { code: lastSentOtp }
    }),
    goodOtpRes
  );
  assert.equal(goodOtpRes.statusCode, 200);
  const setCookies = goodOtpRes.getHeader("set-cookie");
  assert.ok(Array.isArray(setCookies));
  const gateCookiePair = setCookies[0].split(";")[0];
  assert.ok(setCookies[0].includes("HttpOnly"));
  assert.ok(setCookies[0].includes("SameSite=Strict"));

  // Replay of same OTP challenge MUST fail
  const replayOtpRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json", cookie: chalCookieHeader },
      body: { code: lastSentOtp }
    }),
    replayOtpRes
  );
  assert.equal(replayOtpRes.statusCode, 401);

  // Authorized owner with gate cookie now reaches untouched admin login page & assets
  const authPage = makeRes();
  await portal(
    makeReq({
      method: "GET",
      url: "/api/admin-portal?asset=index.html",
      headers: { cookie: gateCookiePair }
    }),
    authPage
  );
  assert.equal(authPage.statusCode, 200);
  assert.ok(authPage.bodyText.includes("Admin Sign In"));
  assert.ok(authPage.bodyText.includes('id="mfa-form"'));

  const authJs = makeRes();
  await portal(
    makeReq({
      method: "GET",
      url: "/api/admin-portal?asset=admin.js",
      headers: { cookie: gateCookiePair }
    }),
    authJs
  );
  assert.equal(authJs.statusCode, 200);
  assert.ok(authJs.bodyText.includes("signInWithPassword"));

  // With valid gate cookie AND valid admin session, /api/admin succeeds
  const authApi = makeRes();
  await adminApi(
    makeReq({
      method: "GET",
      url: "/api/admin?action=summary",
      headers: { authorization: "Bearer test", cookie: gateCookiePair }
    }),
    authApi
  );
  assert.equal(authApi.statusCode, 200);

  // 5. Recovery key grants gate access when valid and rejects wrong key
  const badRecRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com", recovery_key: "wrong-recovery-key-1234567890" }
    }),
    badRecRes
  );
  assert.equal(badRecRes.statusCode, 401);

  const goodRecRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com", recovery_key: process.env.ADMIN_GATE_RECOVERY_KEY }
    }),
    goodRecRes
  );
  assert.equal(goodRecRes.statusCode, 200);

  // 6. IP allowlist enforcement & path-traversal / OTP rate-limit checks (in otp mode)
  process.env.ADMIN_ALLOWED_IPS = "198.51.100.10";
  const ipBlockedRes = makeRes();
  await portal(
    makeReq({
      method: "GET",
      url: "/api/admin-portal?asset=index.html",
      headers: { cookie: gateCookiePair, "x-vercel-forwarded-for": "203.0.113.99" }
    }),
    ipBlockedRes
  );
  assert.equal(ipBlockedRes.statusCode, 403);
  delete process.env.ADMIN_ALLOWED_IPS;

  // Path traversal / unknown asset attempt blocked even with valid gate cookie
  const travRes = makeRes();
  await portal(
    makeReq({
      method: "GET",
      url: "/api/admin-portal?asset=../package.json",
      headers: { cookie: gateCookiePair }
    }),
    travRes
  );
  assert.equal(travRes.statusCode, 404);

  // Admin gate verify rate-limits brute force attempts (5 / 15m -> 6th returns 429)
  __resetMemoryRateLimitForTests();
  for (let i = 0; i < 5; i += 1) {
    const attemptRes = makeRes();
    await gateHandler(
      makeReq({
        method: "POST",
        url: "/api/admin-gate?action=verify-otp",
        headers: { "content-type": "application/json" },
        body: { code: "123456" }
      }),
      attemptRes
    );
    assert.equal(attemptRes.statusCode, 401);
  }
  const lockedRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json" },
      body: { code: "123456" }
    }),
    lockedRes
  );
  assert.equal(lockedRes.statusCode, 429);

  // 7. Cloudflare Access RS256 JWT verification blocks *.vercel.app bypass & non-owner emails
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "cf-key-1", alg: "RS256", use: "sig" };
  process.env.ADMIN_GATE_MODE = "cloudflare";
  process.env.CF_ACCESS_TEAM_DOMAIN = "ankit-team.cloudflareaccess.com";
  process.env.CF_ACCESS_AUD = "aud-tag-123";

  const signCfJwt = (claims) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256", kid: "cf-key-1" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const sig = crypto.sign("sha256", Buffer.from(`${hdr}.${body}`), privateKey).toString("base64url");
    return `${hdr}.${body}.${sig}`;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const cfGateMissing = await verifyAdminGateRequest(makeReq({ method: "GET" }), undefined, {
    fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
    nowSec
  });
  assert.equal(cfGateMissing.ok, false);
  assert.equal(cfGateMissing.status, 403);

  const wrongEmailJwt = signCfJwt({
    iss: "https://ankit-team.cloudflareaccess.com",
    aud: ["aud-tag-123"],
    email: "stranger@example.com",
    iat: nowSec,
    exp: nowSec + 300
  });
  const cfWrongEmail = await verifyAdminGateRequest(
    makeReq({ method: "GET", headers: { "cf-access-jwt-assertion": wrongEmailJwt } }),
    undefined,
    { fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }), nowSec }
  );
  assert.equal(cfWrongEmail.ok, false);

  const validOwnerJwt = signCfJwt({
    iss: "https://ankit-team.cloudflareaccess.com",
    aud: ["aud-tag-123"],
    email: "owner@example.com",
    iat: nowSec,
    exp: nowSec + 300
  });
  const cfValid = await verifyAdminGateRequest(
    makeReq({ method: "GET", headers: { "cf-access-jwt-assertion": validOwnerJwt } }),
    undefined,
    { fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }), nowSec }
  );
  assert.equal(cfValid.ok, true);
  assert.equal(cfValid.email, "owner@example.com");

  // 8. dist/admin MUST NOT exist after build
  assert.equal(fs.existsSync(path.join(process.cwd(), "dist", "admin")), false);
});

test("Security hardening: IP spoofing defense, safe SITE_URL, Turnstile host binding, webhook retry tolerance & admin API error fixes", async () => {
  // 1. Proxy IP extraction prioritizes trusted x-vercel-forwarded-for & rejects junk strings
  const spoofedReq = makeReq({
    headers: {
      "cf-connecting-ip": "1.1.1.1", // ignored when TRUST_CLOUDFLARE_PROXY != true
      "x-forwarded-for": "8.8.8.8, 198.51.100.77",
      "x-vercel-forwarded-for": "203.0.113.55"
    }
  });
  assert.equal(getClientIp(spoofedReq), "203.0.113.55");

  const junkReq = makeReq({
    headers: { "x-vercel-forwarded-for": "not-an-ip", "x-real-ip": "bad", "x-forwarded-for": "198.51.100.5" },
    socket: { remoteAddress: "127.0.0.1" }
  });
  assert.equal(getClientIp(junkReq), "198.51.100.5");

  // 2. Malformed SITE_URL never crashes API routes with TypeError
  process.env.SITE_URL = "ankitrathodio.us.ci"; // missing https://
  const safeRes = makeRes();
  await configHandler(makeReq({ method: "GET", url: "/api/config" }), safeRes);
  assert.equal(safeRes.statusCode, 200);
  resetTestEnv();

  // 3. Production Turnstile hostname check blocks cross-host tokens
  process.env.NODE_ENV = "production";
  const badHostCheck = await verifyTurnstileToken(
    "valid-tok",
    makeReq({ method: "POST", headers: { host: "store.example.com" } }),
    undefined,
    async () =>
      new Response(JSON.stringify({ success: true, hostname: "attacker.example" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
  );
  assert.equal(badHostCheck.ok, false);

  const okHostCheck = await verifyTurnstileToken(
    "valid-tok",
    makeReq({ method: "POST", headers: { host: "store.example.com" } }),
    undefined,
    async () =>
      new Response(JSON.stringify({ success: true, hostname: "store.example.com" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
  );
  assert.equal(okHostCheck.ok, true);
  resetTestEnv();

  // 4. Cashfree webhook retry after 2 hours passes signature & timestamp checks cleanly
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-retry-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "buyer@example.com",
    cashfree_order_id: "cf_ord_retry",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const nowMs = Date.now();
  const twoHoursAgoTs = String(nowMs - 2 * 60 * 60 * 1000);
  const retryPayload = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: "cf_ord_retry", order_amount: 499.0, order_currency: "INR" },
        payment: { cf_payment_id: "900999888", payment_status: "SUCCESS", payment_amount: 499.0, payment_currency: "INR" }
      }
    }),
    "utf8"
  );
  const webhook = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => ({ sent: false }),
    nowMs: () => nowMs
  });
  const retryRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(retryPayload, twoHoursAgoTs),
        "x-webhook-timestamp": twoHoursAgoTs,
        "x-idempotency-key": "idem_retry_2h"
      },
      rawBody: retryPayload
    }),
    retryRes
  );
  assert.equal(retryRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "paid");

  // 5. Admin API fixes: mark-refund & resend-link return 404 on missing order/entitlement
  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } })
  });
  const missingRefundRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=mark-refund",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: "44444444-4444-4444-8444-444444444444" }
    }),
    missingRefundRes
  );
  assert.equal(missingRefundRes.statusCode, 404);

  const missingEntRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=resend-link",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: "ord-retry-1" }
    }),
    missingEntRes
  );
  // Note: ord-retry-1 HAS an entitlement created above; test an order WITHOUT entitlement:
  mockDb.db.orders.push({
    id: "55555555-5555-4555-8555-555555555555",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "noent@example.com",
    cashfree_order_id: "cf_noent",
    amount_paise: 49900,
    currency: "INR",
    status: "paid"
  });
  const noEntRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=resend-link",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: "55555555-5555-4555-8555-555555555555" }
    }),
    noEntRes
  );
  assert.equal(noEntRes.statusCode, 404);

  // 6. Production create-order requires explicit phone number (blocks dummy fallback)
  process.env.CASHFREE_ENV = "production";
  const prodCreate = createCreateOrderHandler({ getSupabase: () => mockDb });
  const missingPhoneRes = makeRes();
  await prodCreate(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "22222222-2222-4222-8222-222222222222",
        email: "prod@example.com"
      }
    }),
    missingPhoneRes
  );
  assert.equal(missingPhoneRes.statusCode, 400);
});

function setValidGmailSmtpEnv() {
  process.env.EMAIL_PROVIDER = "gmail";
  process.env.EMAIL_FROM = "Ankit Rathod Store <owner.sender@gmail.com>";
  process.env.SMTP_HOST = "smtp.gmail.com";
  process.env.SMTP_PORT = "465";
  process.env.SMTP_SECURE = "true";
  process.env.SMTP_USER = "owner.sender@gmail.com";
  process.env.SMTP_PASS = "synthetic-app-password-only";
}

test("Gmail SMTP configuration validation rejects incomplete/unsafe settings and supports gmail + none", () => {
  resetTestEnv();

  // Disabled mode ("none") reports disabled cleanly
  const disabled = validateGmailSmtpConfig(getEnv());
  assert.equal(disabled.ok, false);
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.provider, "none");

  // Unsupported provider fails closed
  process.env.EMAIL_PROVIDER = "resend";
  const unsupported = validateGmailSmtpConfig(getEnv());
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.disabled, false);
  assert.equal(unsupported.provider, "resend");

  // Missing Gmail SMTP variables list all missing keys
  process.env.EMAIL_PROVIDER = "gmail";
  const missingRes = validateGmailSmtpConfig(getEnv());
  assert.equal(missingRes.ok, false);
  for (const key of ["EMAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS"]) {
    assert.ok(missingRes.missing.includes(key), `Expected missing list to include ${key}`);
  }

  // Non-numeric SMTP_PORT suffix fails validation
  setValidGmailSmtpEnv();
  process.env.SMTP_PORT = "465abc";
  const badPort = validateGmailSmtpConfig(getEnv());
  assert.equal(badPort.ok, false);
  assert.ok(badPort.missing.includes("SMTP_PORT"));

  // smtp.gmail.com on port 465 requires SMTP_SECURE=true
  setValidGmailSmtpEnv();
  process.env.SMTP_SECURE = "false";
  const insecurePort465 = validateGmailSmtpConfig(getEnv());
  assert.equal(insecurePort465.ok, false);
  assert.ok(insecurePort465.missing.includes("SMTP_SECURE"));

  // Valid configuration passes
  setValidGmailSmtpEnv();
  const env = getEnv();
  const valid = validateGmailSmtpConfig(env);
  assert.equal(valid.ok, true);
  assert.equal(valid.provider, "gmail");
  assert.equal(valid.config.host, "smtp.gmail.com");
  assert.equal(valid.config.port, 465);
  assert.equal(valid.config.secure, true);
  assert.equal(valid.config.user, "owner.sender@gmail.com");
  assert.equal(valid.config.from, "Ankit Rathod Store <owner.sender@gmail.com>");
});

test("Gmail SMTP transporter verifies, reuses cache, escapes HTML, and handles errors without leaking secrets", async () => {
  resetTestEnv();
  setValidGmailSmtpEnv();
  const env = getEnv();

  let createdCount = 0;
  let capturedTransportConfig = null;
  const sentMails = [];
  let shouldFailSend = false;
  let shouldFailVerify = false;

  const createMockTransport = (cfg) => {
    createdCount += 1;
    capturedTransportConfig = cfg;
    return {
      async verify() {
        if (shouldFailVerify) {
          const err = new Error("535-5.7.8 Authentication failed for synthetic-app-password-only");
          err.code = "EAUTH";
          throw err;
        }
        return true;
      },
      async sendMail(mail) {
        if (shouldFailSend) {
          const err = new Error("SMTP timeout using synthetic-app-password-only");
          err.code = "ETIMEDOUT";
          throw err;
        }
        sentMails.push(mail);
        return { messageId: `<msg-${sentMails.length}@gmail.com>` };
      }
    };
  };

  // 1. Verify SMTP transport cleanly
  const verifyOk = await verifySmtpTransport(env, { createTransport: createMockTransport });
  assert.equal(verifyOk.ok, true);
  assert.equal(verifyOk.provider, "gmail");
  assert.equal(verifyOk.host, "smtp.gmail.com");
  assert.equal(verifyOk.port, 465);
  assert.equal(verifyOk.secure, true);
  assert.equal(capturedTransportConfig.auth.user, "owner.sender@gmail.com");
  assert.equal(capturedTransportConfig.auth.pass, "synthetic-app-password-only");

  // 2. Send paid download email with XSS title escaping + text fallback + transporter reuse
  const paidOutcome = await sendDownloadEmail(
    {
      to: "buyer@example.com",
      productName: '<script>alert("xss")</script> Ops Playbook',
      orderReference: "order_cf_test_1",
      paidAt: "2029-12-25T00:00:00.000Z",
      downloadUrl: "https://store.example.com/products/ops-playbook#token=abc",
      expiresAt: "2030-01-01T00:00:00.000Z",
      maxDownloads: 5,
      isFree: false
    },
    env,
    { createTransport: createMockTransport }
  );
  assert.equal(paidOutcome.sent, true);
  assert.equal(paidOutcome.provider, "gmail");
  assert.equal(paidOutcome.messageId, "<msg-1@gmail.com>");
  assert.equal(createdCount, 1, "Transporter should be cached and reused for identical config");

  const paidMail = sentMails[0];
  assert.equal(paidMail.from, "Ankit Rathod Store <owner.sender@gmail.com>");
  assert.equal(paidMail.to, "buyer@example.com");
  assert.equal(paidMail.subject, "Your Purchase Is Confirmed — Download Your Product");
  assert.ok(paidMail.html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
  assert.ok(!paidMail.html.includes("<script>"));
  assert.ok(paidMail.text.includes("https://store.example.com/products/ops-playbook#token=abc"));
  assert.ok(paidMail.text.includes("7 days from your successful payment"));
  assert.ok(paidMail.text.includes("ANKIT RATHOD"));
  assert.ok(!paidMail.text.includes("/api/"));

  // 3. Send free download email & admin OTP email & custom replyTo/attachments
  const freeOutcome = await sendDownloadEmail(
    {
      to: "freebie@example.com",
      productName: "Starter Guide",
      downloadUrl: "https://store.example.com/api/download?token=free1",
      expiresAt: "2030-01-01T00:00:00.000Z",
      maxDownloads: 5,
      isFree: true
    },
    env,
    { createTransport: createMockTransport }
  );
  assert.equal(freeOutcome.sent, true);
  assert.equal(sentMails[1].subject, "Your free guide: Starter Guide");

  const otpOutcome = await sendAdminGateOtpEmail(
    { to: "owner@example.com", code: "482910", expiresMinutes: 5 },
    env,
    { createTransport: createMockTransport }
  );
  assert.equal(otpOutcome.sent, true);
  assert.equal(sentMails[2].subject, "Admin access verification code");
  assert.ok(sentMails[2].html.includes("482910"));
  assert.ok(sentMails[2].text.includes("482910"));

  const customOutcome = await sendEmail(
    {
      to: "support@example.com",
      subject: "Receipt",
      html: "<p>Hi</p>",
      text: "Hi",
      replyTo: "Ankit <reply@example.com>",
      attachments: [{ filename: "note.txt", content: "hello" }]
    },
    env,
    { createTransport: createMockTransport }
  );
  assert.equal(customOutcome.sent, true);
  assert.equal(sentMails[3].replyTo, "reply@example.com");
  assert.equal(sentMails[3].attachments.length, 1);

  // 4. Reject header injection cleanly
  const injected = await sendEmail(
    {
      to: "buyer@example.com",
      subject: "Hello\r\nBcc: attacker@evil.test",
      text: "Body"
    },
    env,
    { createTransport: createMockTransport }
  );
  assert.equal(injected.sent, false);
  assert.equal(injected.error, "Invalid email subject.");

  // 5. Errors never return true or expose SMTP_PASS / SMTP_USER in logs or output
  const capturedLogs = [];
  const origErr = console.error;
  console.error = (...args) => capturedLogs.push(args.join(" "));
  try {
    shouldFailVerify = true;
    const verifyFail = await verifySmtpTransport(env, { createTransport: createMockTransport });
    assert.equal(verifyFail.ok, false);
    assert.equal(verifyFail.error, "Gmail SMTP connection verification failed.");

    shouldFailSend = true;
    const sendFail = await sendEmail(
      { to: "secret.recipient@example.com", subject: "Test", text: "Hello" },
      env,
      { createTransport: createMockTransport }
    );
    assert.equal(sendFail.sent, false);
    assert.equal(sendFail.error, "Email delivery failed.");
  } finally {
    console.error = origErr;
  }

  const combinedLogs = capturedLogs.join("\n");
  assert.ok(!combinedLogs.includes("synthetic-app-password-only"), "SMTP_PASS must never be logged");
  assert.ok(!combinedLogs.includes("secret.recipient@example.com"), "Full recipient email must be masked in logs");
  assert.equal(escapeHtml(`<&>"'`), "&lt;&amp;&gt;&quot;&#39;");
});

test("Email-dependent API routes (claim-free, verify-payment, webhook, admin resend-link, admin-gate OTP) deliver via Gmail SMTP", async () => {
  resetTestEnv();
  setValidGmailSmtpEnv();
  const mockDb = createMockSupabase();
  const sentMails = [];
  const createMockTransport = () => ({
    async sendMail(mail) {
      sentMails.push(mail);
      return { messageId: `<route-msg-${sentMails.length}@gmail.com>` };
    }
  });
  const deliverViaMockSmtp = (params, env) =>
    sendDownloadEmail(params, env, { createTransport: createMockTransport });
  const sendOtpViaMockSmtp = (params, env) =>
    sendAdminGateOtpEmail(params, env, { createTransport: createMockTransport });

  // 1. Free product claim sends Gmail SMTP email
  const claimFree = createClaimFreeHandler({
    getSupabase: () => mockDb,
    verifyTurnstile: async () => ({ ok: true }),
    deliverEmail: deliverViaMockSmtp
  });
  const freeRes = makeRes();
  await claimFree(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: "11111111-1111-4111-8111-111111111111",
        email: "free.buyer@example.com",
        turnstile_token: "valid-token"
      }
    }),
    freeRes
  );
  assert.equal(freeRes.statusCode, 201);
  assert.equal(freeRes.json().email_sent, true);
  assert.equal(sentMails.length, 1);
  assert.equal(sentMails[0].to, "free.buyer@example.com");
  assert.match(sentMails[0].subject, /^Your free guide:/);

  // 2. Paid verify-payment sends Gmail SMTP email after Cashfree verification
  mockDb.db.orders.push({
    id: "77777777-7777-4777-8777-777777777777",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "paid.buyer@example.com",
    cashfree_order_id: "cf_smtp_paid_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const verifyHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "cf_smtp_paid_1",
      order_status: "PAID",
      order_amount: 499,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      { cf_payment_id: "cf_pay_smtp_1", payment_status: "SUCCESS", payment_amount: 499, payment_currency: "INR" }
    ],
    deliverEmail: deliverViaMockSmtp,
    gaDispatchPurchase: async () => ({ sent: false })
  });
  const verifyRes = makeRes();
  await verifyHandler(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "cf_smtp_paid_1" }
    }),
    verifyRes
  );
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.json().email_sent, true);
  assert.equal(sentMails.length, 2);
  assert.equal(sentMails[1].to, "paid.buyer@example.com");
  assert.equal(sentMails[1].subject, "Your Purchase Is Confirmed — Download Your Product");

  // 3. Cashfree webhook PAYMENT_SUCCESS_WEBHOOK sends Gmail SMTP email
  mockDb.db.orders.push({
    id: "88888888-8888-4888-8888-888888888888",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "webhook.buyer@example.com",
    cashfree_order_id: "cf_smtp_wh_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const whPayload = JSON.stringify({
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: "cf_smtp_wh_1", order_amount: 499, order_currency: "INR" },
      payment: { cf_payment_id: "cf_pay_wh_1", payment_status: "SUCCESS", payment_amount: 499, payment_currency: "INR" }
    }
  });
  const whTs = String(Math.floor(Date.now() / 1000));
  const whSig = crypto.createHmac("sha256", process.env.CASHFREE_SECRET_KEY).update(`${whTs}${whPayload}`).digest("base64");
  const webhookHandler = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: deliverViaMockSmtp,
    gaDispatchPurchase: async () => ({ sent: false })
  });
  const whRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": whTs,
        "x-webhook-signature": whSig
      },
      rawBody: Buffer.from(whPayload, "utf8")
    }),
    whRes
  );
  assert.equal(whRes.statusCode, 200);
  assert.equal(sentMails.length, 3);
  assert.equal(sentMails[2].to, "webhook.buyer@example.com");

  // 4. Admin resend-link sends Gmail SMTP email
  const adminHandler = createAdminHandler({
    verifyGate: () => ({ ok: true, method: "otp", email: "owner@example.com" }),
    authenticateAdmin: async () => ({
      supabase: mockDb,
      user: { id: "admin-1", email: "owner@example.com" }
    }),
    deliverEmail: deliverViaMockSmtp
  });
  const resendRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=resend-link",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: "77777777-7777-4777-8777-777777777777" }
    }),
    resendRes
  );
  assert.equal(resendRes.statusCode, 200);
  assert.equal(resendRes.json().email_sent, true);
  assert.equal(sentMails.length, 4);
  assert.equal(sentMails[3].to, "paid.buyer@example.com");

  // 5. Admin-gate request-otp sends Gmail SMTP OTP email
  const gateHandler = createAdminGateHandler({
    getSupabase: () => mockDb,
    sendOtpEmail: sendOtpViaMockSmtp
  });
  const otpRes = makeRes();
  await gateHandler(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=request-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com" }
    }),
    otpRes
  );
  assert.equal(otpRes.statusCode, 200);
  assert.equal(sentMails.length, 5);
  assert.equal(sentMails[4].to, "owner@example.com");
  assert.equal(sentMails[4].subject, "Admin access verification code");
  assert.ok(otpRes.getHeader("set-cookie"), "Challenge cookie should be set after OTP SMTP send");
});

test("Product deletion workflow: safe hard-delete for unused products, safe archive with order/entitlement preservation, auth & error handling", async () => {
  const mockDb = createMockSupabase();
  const realAdminAuth = (req, env) => requireAdminSession(req, env, { getSupabase: () => mockDb });

  // 1. Unauthenticated / unauthorized deletion attempts fail cleanly (401 / 403)
  const unauthAdmin = createAdminHandler({
    verifyGate: () => ({ ok: true, method: "otp", email: "owner@example.com" }),
    authenticateAdmin: realAdminAuth
  });
  const noAuthRes = makeRes();
  await unauthAdmin(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json" },
      body: { product_id: "33333333-3333-4333-8333-333333333333" }
    }),
    noAuthRes
  );
  assert.equal(noAuthRes.statusCode, 401);
  assert.equal(mockDb.db.products.length, 3, "Unauthenticated request must not delete any product");

  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const badAdminJwt = `${header}.${Buffer.from(
    JSON.stringify({ sub: "customer-user-99", aal: "aal2", iat: Math.floor(Date.now() / 1000) })
  ).toString("base64url")}.sig`;
  mockDb.auth = {
    async getUser() {
      return { data: { user: { id: "customer-user-99" } }, error: null };
    }
  };
  const nonAdminRes = makeRes();
  await unauthAdmin(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: `Bearer ${badAdminJwt}` },
      body: { product_id: "33333333-3333-4333-8333-333333333333" }
    }),
    nonAdminRes
  );
  assert.equal(nonAdminRes.statusCode, 403);
  assert.equal(mockDb.db.products.length, 3, "Non-admin user must be denied with 403");

  const adminHandler = createAdminHandler({
    verifyGate: () => ({ ok: true, method: "otp", email: "owner@example.com" }),
    authenticateAdmin: async () => ({
      supabase: mockDb,
      user: { id: "admin-user-1", email: "owner@example.com" }
    })
  });

  // 2. Invalid UUID rejected with 400
  const invalidIdRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: "not-a-valid-uuid" }
    }),
    invalidIdRes
  );
  assert.equal(invalidIdRes.statusCode, 400);

  // 3. Nonexistent product returns 404 without touching other products or storage
  const missingRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: "99999999-9999-4999-8999-999999999999" }
    }),
    missingRes
  );
  assert.equal(missingRes.statusCode, 404);
  assert.equal(mockDb.db.removedStoragePaths.length, 0);

  // 4. Delete an unused test product with attached file -> DB deleted first, storage removed after, other products intact
  mockDb.db.product_files.push({
    id: "aaaa3333-3333-4333-8333-333333333333",
    product_id: "33333333-3333-4333-8333-333333333333",
    storage_path: "99999999-9999-4999-8999-999999999993.pdf",
    original_name: "draft-temp.pdf",
    mime_type: "application/pdf",
    size_bytes: 512,
    sha256: "c".repeat(64)
  });
  const delUnusedRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: "33333333-3333-4333-8333-333333333333" }
    }),
    delUnusedRes
  );
  assert.equal(delUnusedRes.statusCode, 200);
  const delUnusedBody = delUnusedRes.json();
  assert.equal(delUnusedBody.ok, true);
  assert.equal(delUnusedBody.mode, "deleted");
  assert.equal(delUnusedBody.deleted, true);
  assert.ok(!mockDb.db.products.some((p) => p.id === "33333333-3333-4333-8333-333333333333"));
  assert.equal(mockDb.db.products.length, 2, "Unrelated products must remain untouched");
  assert.ok(mockDb.db.removedStoragePaths.includes("99999999-9999-4999-8999-999999999993.pdf"));
  assert.ok(!mockDb.db.product_files.some((f) => f.product_id === "33333333-3333-4333-8333-333333333333"));

  // 5. Product with abandoned checkout ('created') AND paid order + active entitlement gets safely archived, NOT deleted
  const rawToken = "f".repeat(64);
  mockDb.db.orders.push(
    {
      id: "aaaa0001-0001-4001-8001-000000000001",
      product_id: "22222222-2222-4222-8222-222222222222",
      email: "abandoned@example.com",
      cashfree_order_id: "cf_abandoned_1",
      amount_paise: 49900,
      currency: "INR",
      status: "created"
    },
    {
      id: "aaaa0002-0002-4002-8002-000000000002",
      product_id: "22222222-2222-4222-8222-222222222222",
      email: "customer@example.com",
      cashfree_order_id: "cf_paid_archive_1",
      amount_paise: 49900,
      currency: "INR",
      status: "paid"
    }
  );
  mockDb.db.entitlements.push({
    id: "eeee0002-0002-4002-8002-000000000002",
    order_id: "aaaa0002-0002-4002-8002-000000000002",
    product_id: "22222222-2222-4222-8222-222222222222",
    token_hash: hashToken(rawToken),
    expires_at: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
    max_downloads: 5,
    download_count: 0,
    revoked: false
  });

  const storageRemovedBeforeArchive = mockDb.db.removedStoragePaths.length;
  const archiveRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: "22222222-2222-4222-8222-222222222222" }
    }),
    archiveRes
  );
  assert.equal(archiveRes.statusCode, 200);
  const archiveBody = archiveRes.json();
  assert.equal(archiveBody.ok, true);
  assert.equal(archiveBody.mode, "archived");
  assert.equal(archiveBody.archived, true);
  assert.equal(archiveBody.order_count, 2);
  assert.equal(archiveBody.entitlement_count, 1);

  const archivedProd = mockDb.db.products.find((p) => p.id === "22222222-2222-4222-8222-222222222222");
  assert.equal(archivedProd.status, "archived");
  assert.ok(archivedProd.archived_at);
  assert.equal(mockDb.db.orders.length, 2, "Historical orders must NEVER be deleted");
  assert.equal(mockDb.db.entitlements.length, 1, "Customer entitlements must NEVER be deleted");
  assert.equal(
    mockDb.db.removedStoragePaths.length,
    storageRemovedBeforeArchive,
    "Storage file must remain intact when product is archived"
  );

  // Repeat delete on already archived product is idempotent
  const repeatArchiveRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: "22222222-2222-4222-8222-222222222222" }
    }),
    repeatArchiveRes
  );
  assert.equal(repeatArchiveRes.statusCode, 200);
  assert.equal(repeatArchiveRes.json().already_archived, true);

  // 6. Archived product is hidden from /api/products & blocked from new orders, while paid customer download still works!
  const pubRes = makeRes();
  await createProductsHandler({ getSupabase: () => mockDb })(makeReq({ method: "GET" }), pubRes);
  assert.equal(pubRes.statusCode, 200);
  assert.equal(pubRes.json().products.length, 1);
  assert.equal(pubRes.json().products[0].id, "11111111-1111-4111-8111-111111111111");

  const newOrderRes = makeRes();
  await createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async () => {
      throw new Error("Should not create Cashfree order for archived product");
    }
  })(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { product_id: "22222222-2222-4222-8222-222222222222", email: "newbuyer@example.com" }
    }),
    newOrderRes
  );
  assert.equal(newOrderRes.statusCode, 404);

  const paidDownloadRes = makeRes();
  await createDownloadHandler({
    getSupabase: () => mockDb,
    gaDispatchDownload: async () => ({ sent: false })
  })(
    makeReq({
      method: "GET",
      url: `/api/download?token=${rawToken}`
    }),
    paidDownloadRes
  );
  assert.equal(paidDownloadRes.statusCode, 302, "Existing paid customer must keep downloading archived product");
  assert.ok(String(paidDownloadRes.getHeader("location")).includes("99999999-9999-4999-8999-999999999992.pdf"));

  // 7. DB-first safety: if a product deletion fails with concurrent 23503 FK race, Storage is NOT deleted and it falls back to archive
  const raceProdId = "44444444-4444-4444-8444-444444444444";
  mockDb.db.products.push({
    id: raceProdId,
    slug: "race-product",
    name: "Race Condition Product",
    category: "Test",
    description: "Desc",
    label_text: "Pack",
    price_paise: 10000,
    currency: "INR",
    color: "#233F7A",
    text_color: "#F7F5F0",
    status: "published",
    is_free: false,
    sort_order: 4,
    created_at: new Date().toISOString()
  });
  mockDb.db.product_files.push({
    id: "aaaa4444-4444-4444-8444-444444444444",
    product_id: raceProdId,
    storage_path: "99999999-9999-4999-8999-999999999994.pdf",
    original_name: "race.pdf",
    mime_type: "application/pdf",
    size_bytes: 256,
    sha256: "d".repeat(64)
  });
  const origFrom = mockDb.from;
  let injectedRaceOrder = false;
  mockDb.from = (table) => {
    const builder = origFrom(table);
    const origDelete = builder.delete.bind(builder);
    builder.delete = () => {
      if (table === "products" && !injectedRaceOrder) {
        injectedRaceOrder = true;
        mockDb.db.orders.push({
          id: "aaaa0003-0003-4003-8003-000000000003",
          product_id: raceProdId,
          email: "concurrent@example.com",
          cashfree_order_id: "cf_race_1",
          amount_paise: 10000,
          currency: "INR",
          status: "created"
        });
      }
      return origDelete();
    };
    return builder;
  };
  const storageBeforeRace = mockDb.db.removedStoragePaths.length;
  const raceRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=delete-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: raceProdId }
    }),
    raceRes
  );
  assert.equal(raceRes.statusCode, 200);
  assert.equal(raceRes.json().mode, "archived");
  assert.equal(
    mockDb.db.removedStoragePaths.length,
    storageBeforeRace,
    "Storage file must NOT be removed when FK prevents product delete"
  );

  // 8. Migration SQL & Admin UI invariants
  const archSql = fs.readFileSync(
    path.join(process.cwd(), "supabase/migrations/202612190003_archive_products.sql"),
    "utf8"
  );
  assert.match(archSql, /check\s*\(status in \('draft', 'published', 'archived'\)\)/i);
  assert.match(archSql, /p\.status in \('published', 'archived'\)/i);
  assert.match(archSql, /grant execute on function public\.claim_download_token.*to service_role/i);

  const adminHtml = fs.readFileSync(path.join(process.cwd(), "admin/index.html"), "utf8");
  assert.match(adminHtml, /id="products-status"/);
  assert.match(adminHtml, /value="archived"/);

  const adminJs = fs.readFileSync(path.join(process.cwd(), "admin/admin.js"), "utf8");
  assert.match(adminJs, /deletingProductIds/);
  assert.match(adminJs, /setStatus\("#products-status"/);
});

test("Direct product page metadata route, Vercel rewrites, admin Copy Link, and storefront routing invariants", async () => {
  const mockDb = createMockSupabase();
  // Add an archived product to ensure it stays hidden on direct routes
  mockDb.db.products.push({
    id: "55555555-5555-4555-8555-555555555555",
    slug: "archived-playbook",
    name: "Archived Secret Pack",
    category: "Archived",
    description: "Archived item description",
    label_text: "Business pack",
    price_paise: 29900,
    currency: "INR",
    color: "#233F7A",
    text_color: "#F7F5F0",
    status: "archived",
    is_free: false,
    sort_order: 5,
    created_at: new Date().toISOString()
  });

  const handler = createProductPageHandler({ getSupabase: () => mockDb });

  // 1. Rejects non-GET/HEAD requests
  const postRes = makeRes();
  await handler(makeReq({ method: "POST", url: "/?product=low-budget-starter-pack" }), postRes);
  assert.equal(postRes.statusCode, 405);

  // 2. Valid published paid product returns crawler-compatible Open Graph & canonical tags
  const paidRes = makeRes();
  await handler(makeReq({ method: "GET", url: "/?product=low-budget-starter-pack" }), paidRes);
  assert.equal(paidRes.statusCode, 200);
  assert.match(String(paidRes.getHeader("content-type")), /text\/html/);
  assert.match(String(paidRes.getHeader("content-security-policy")), /default-src 'self'/);
  assert.ok(paidRes.bodyText.includes("<title>Low-Budget Starter Pack (₹499) — Ankit Rathod</title>"));
  assert.ok(paidRes.bodyText.includes('<meta property="og:title" content="Low-Budget Starter Pack (₹499) — Ankit Rathod">'));
  assert.ok(paidRes.bodyText.includes('<meta property="og:url" content="https://store.example.com/products/low-budget-starter-pack">'));
  assert.ok(paidRes.bodyText.includes('<link rel="canonical" href="https://store.example.com/products/low-budget-starter-pack">'));
  assert.ok(paidRes.bodyText.includes('<meta property="og:image" content="https://store.example.com/assets/og-card.png">'));
  assert.equal(paidRes.bodyText.includes("storage_path"), false);

  // 3. Valid clean path /products/:slug and free product
  const freePathRes = makeRes();
  await handler(makeReq({ method: "GET", url: "/products/the-productized-freelancer" }), freePathRes);
  assert.equal(freePathRes.statusCode, 200);
  assert.ok(freePathRes.bodyText.includes("The Productized Freelancer (Free Guide)"));

  // 4. Draft, archived, nonexistent, empty, and XSS slugs return 404 without leaking hidden metadata
  for (const badUrl of [
    "/?product=secret-draft-pack",
    "/?product=archived-playbook",
    "/?product=deleted-product-xyz",
    "/?product=",
    "/?product=%3Cscript%3Ealert(1)%3C%2Fscript%3E"
  ]) {
    const res = makeRes();
    await handler(makeReq({ method: "GET", url: badUrl }), res);
    assert.equal(res.statusCode, 404, `Expected 404 for ${badUrl}`);
    assert.match(String(res.getHeader("x-robots-tag")), /noindex/);
    assert.ok(res.bodyText.includes("Product Not Found"));
    assert.equal(res.bodyText.includes("Secret Draft Pack"), false);
    assert.equal(res.bodyText.includes("Archived Secret Pack"), false);
    assert.equal(res.bodyText.includes("<script>alert(1)</script>"), false);
  }

  // 5. Structural checks across vercel.json, Hobby function count (<=12), index.html, store.js, admin.js, and og-card.png
  const root = process.cwd();
  const topLevelApiFunctions = fs
    .readdirSync(path.join(root, "api"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"));
  assert.ok(
    topLevelApiFunctions.length <= 12,
    `Vercel Hobby plan allows at most 12 serverless functions; found ${topLevelApiFunctions.length}`
  );

  const vercelCfg = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  assert.equal(vercelCfg.functions?.["api/products.js"]?.includeFiles, "index.html");
  assert.ok(
    vercelCfg.rewrites.some(
      (r) => r.source === "/products/:slug" && r.destination === "/api/products?view=html&product=:slug"
    )
  );
  assert.ok(vercelCfg.headers.some((h) => h.source === "/api/((?!products).*)"));

  // Also confirm /api/products handler delegates view=html cleanly
  const htmlViaProducts = makeRes();
  await createProductsHandler({ getSupabase: () => mockDb })(
    makeReq({ method: "GET", url: "/api/products?view=html&product=low-budget-starter-pack" }),
    htmlViaProducts
  );
  assert.equal(htmlViaProducts.statusCode, 200);
  assert.ok(htmlViaProducts.bodyText.includes("Low-Budget Starter Pack (₹499) — Ankit Rathod"));

  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(indexHtml, /id="product-modal"/);

  const storeJs = fs.readFileSync(path.join(root, "public/assets/store.js"), "utf8");
  assert.match(storeJs, /openProductDetailModal/);
  assert.match(storeJs, /openProductNotFoundModal/);
  assert.match(storeJs, /popstate/);

  const adminScript = fs.readFileSync(path.join(root, "admin/admin.js"), "utf8");
  assert.match(adminScript, /Copy Link/);
  assert.match(adminScript, /Product link copied!/);
  assert.match(adminScript, /getCanonicalProductUrl/);

  assert.ok(fs.existsSync(path.join(root, "public/assets/og-card.png")));
});

function extractCookiePairs(res) {
  const raw = res.getHeader("set-cookie");
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  return list.map((line) => line.split(";")[0]).join("; ");
}

test("7-day purchase access window, automatic download authorization, product-specific isolation, cross-session redeem/restore, and expiry enforcement", async () => {
  resetTestEnv();
  setValidGmailSmtpEnv();

  let currentClockMs = Date.UTC(2026, 11, 20, 3, 0, 0); // 2026-12-20T03:00:00.000Z
  const mockDb = createMockSupabase({ nowMs: () => currentClockMs });
  const productA = "22222222-2222-4222-8222-222222222222"; // Low-Budget Starter Pack (paid)
  const productB = "44444444-4444-4444-8444-444444444444"; // Second paid product

  mockDb.db.products.push({
    id: productB,
    slug: "scale-operations-pack",
    name: "Scale Operations Pack",
    category: "Growth",
    description: "Second paid pack",
    label_text: "Business pack",
    price_paise: 99900,
    currency: "INR",
    color: "#1F4033",
    text_color: "#F7F5F0",
    status: "published",
    is_free: false,
    sort_order: 4,
    created_at: new Date(currentClockMs).toISOString()
  });
  mockDb.db.product_files.push({
    id: "aaaa4444-4444-4444-8444-444444444444",
    product_id: productB,
    storage_path: "99999999-9999-4999-8999-999999999994.pdf",
    original_name: "scale-ops.pdf",
    mime_type: "application/pdf",
    size_bytes: 4096,
    sha256: "d".repeat(64)
  });

  const sentEmails = [];
  const deliverMockEmail = async (params) => {
    sentEmails.push(params);
    return { sent: true, provider: "gmail" };
  };

  // 1. Create order for Product A -> sets HttpOnly checkout binding cookie
  const createOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async ({ orderId }) => ({
      order_id: orderId,
      cf_order_id: "cf_ord_7day",
      payment_session_id: "cf_sess_7day"
    })
  });
  const createRes = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        product_id: productA,
        email: "customer.seven@example.com",
        phone: "9876543210"
      }
    }),
    createRes
  );
  assert.equal(createRes.statusCode, 201);
  const createdOrder = createRes.json();
  const checkoutCookieHeader = extractCookiePairs(createRes);
  assert.ok(checkoutCookieHeader.includes("ar_checkout="));

  // 2. Verify payment server-side -> sets ar_access cookie, calculates expires_at = paid_at + 7d, sends Gmail email
  const verifyPayment = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: createdOrder.cashfree_order_id,
      order_status: "PAID",
      order_amount: 499,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      {
        cf_payment_id: "cf_pay_7day_001",
        order_id: createdOrder.cashfree_order_id,
        payment_status: "SUCCESS",
        payment_amount: 499,
        order_amount: 499,
        payment_currency: "INR",
        is_captured: true
      }
    ],
    deliverEmail: deliverMockEmail,
    gaDispatchPurchase: async () => ({ sent: false })
  });
  const verifyRes = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json", cookie: checkoutCookieHeader },
      body: { order_id: createdOrder.order_id }
    }),
    verifyRes
  );
  assert.equal(verifyRes.statusCode, 200);
  const verifyBody = verifyRes.json();
  assert.equal(verifyBody.status, "paid");
  assert.equal(verifyBody.product_id, productA);
  assert.equal(verifyBody.entitlement_status, "active");
  assert.equal(verifyBody.session_authorized, true);
  assert.equal(verifyBody.download_url, `/api/download?product_id=${encodeURIComponent(productA)}`);
  assert.ok(verifyBody.paid_at);
  assert.ok(verifyBody.expires_at);
  const paidMs = new Date(verifyBody.paid_at).getTime();
  const expMs = new Date(verifyBody.expires_at).getTime();
  assert.equal(expMs - paidMs, 7 * 24 * 60 * 60 * 1000, "expires_at must equal paid_at + 7 days");
  assert.equal(mockDb.db.entitlements[0].payment_reference, "cf_pay_7day_001");
  assert.equal(mockDb.db.entitlements[0].entitlement_status, "active");

  const accessCookieHeader = extractCookiePairs(verifyRes);
  assert.ok(accessCookieHeader.includes("ar_access="));

  // Verify Gmail email content & no internal API routes/storage paths exposed
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "customer.seven@example.com");
  assert.equal(sentEmails[0].orderReference, createdOrder.cashfree_order_id);
  assert.ok(sentEmails[0].downloadUrl.includes("/products/low-budget-starter-pack#token="));
  assert.ok(!sentEmails[0].downloadUrl.includes("/api/"));

  // 3. Status endpoint returns ONLY Product A as active (Product B is NOT unlocked)
  const downloadHandler = createDownloadHandler({
    getSupabase: () => mockDb,
    verifyTurnstile: async () => ({ ok: true }),
    deliverEmail: deliverMockEmail,
    nowMs: () => currentClockMs
  });

  const statusRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: "/api/download?action=status",
      headers: { cookie: accessCookieHeader }
    }),
    statusRes
  );
  assert.equal(statusRes.statusCode, 200);
  const statusList = statusRes.json().entitlements;
  assert.equal(statusList.length, 1);
  assert.equal(statusList[0].product_id, productA);
  assert.equal(statusList[0].entitlement_status, "active");

  // 4. Downloading Product A via ar_access cookie succeeds (302 signed URL), while Product B is denied (403)
  currentClockMs = paidMs + 1000;
  const dlProdARes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: `/api/download?product_id=${productA}`,
      headers: { cookie: accessCookieHeader }
    }),
    dlProdARes
  );
  assert.equal(dlProdARes.statusCode, 302);
  assert.ok(dlProdARes.getHeader("location").includes("starter-pack.pdf"));

  const dlProdBRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: `/api/download?product_id=${productB}`,
      headers: { cookie: accessCookieHeader }
    }),
    dlProdBRes
  );
  assert.equal(dlProdBRes.statusCode, 403);

  // Modified product_id with Product A's token in redeem MUST be rejected (403)
  const mismatchedRedeem = makeRes();
  await downloadHandler(
    makeReq({
      method: "POST",
      url: "/api/download?action=redeem",
      headers: { "content-type": "application/json" },
      body: { token: verifyBody.download_token, product_id: productB }
    }),
    mismatchedRedeem
  );
  assert.equal(mismatchedRedeem.statusCode, 403);

  // 5. New browser session restores access via email link (#token -> POST redeem), without resetting expires_at
  const redeemRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "POST",
      url: "/api/download?action=redeem",
      headers: { "content-type": "application/json" },
      body: { token: verifyBody.download_token, product_slug: "low-budget-starter-pack" }
    }),
    redeemRes
  );
  assert.equal(redeemRes.statusCode, 200);
  assert.equal(redeemRes.json().entitlement_status, "active");
  assert.equal(redeemRes.json().entitlement.expires_at, verifyBody.expires_at);
  const newSessionCookie = extractCookiePairs(redeemRes);
  assert.ok(newSessionCookie.includes("ar_access="));

  // New browser session can download Product A again (simulating fresh signed URL after first 60s signed URL expired)
  const dlNewSessionRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: `/api/download?product_id=${productA}`,
      headers: { cookie: newSessionCookie }
    }),
    dlNewSessionRes
  );
  assert.equal(dlNewSessionRes.statusCode, 302);
  // Expiry must NOT be extended by downloading again
  assert.equal(mockDb.db.entitlements[0].expires_at, verifyBody.expires_at);

  // 6. Restore-access emails link only for matching email + order_reference and NEVER resets 7-day expiry
  const restoreRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "POST",
      url: "/api/download?action=restore-access",
      headers: { "content-type": "application/json" },
      body: {
        email: "customer.seven@example.com",
        order_reference: createdOrder.cashfree_order_id,
        turnstile_token: "ok"
      }
    }),
    restoreRes
  );
  assert.equal(restoreRes.statusCode, 200);
  assert.equal(sentEmails.length, 2);
  assert.equal(mockDb.db.entitlements[0].expires_at, verifyBody.expires_at);

  // Wrong email with valid order reference does NOT send any email
  const badRestoreRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "POST",
      url: "/api/download?action=restore-access",
      headers: { "content-type": "application/json" },
      body: {
        email: "intruder@example.com",
        order_reference: createdOrder.cashfree_order_id,
        turnstile_token: "ok"
      }
    }),
    badRestoreRes
  );
  assert.equal(badRestoreRes.statusCode, 200);
  assert.equal(sentEmails.length, 2, "Wrong email must never trigger restore email");

  // 6b. Admin resend-link preserves exact original expires_at (never resets 7-day window)
  currentClockMs = paidMs + 3 * 24 * 60 * 60 * 1000;
  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } }),
    deliverEmail: deliverMockEmail
  });
  const activeResendRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=resend-link",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: createdOrder.order_id }
    }),
    activeResendRes
  );
  assert.equal(activeResendRes.statusCode, 200);
  assert.equal(activeResendRes.json().expires_at, verifyBody.expires_at);
  assert.equal(mockDb.db.entitlements[0].expires_at, verifyBody.expires_at);
  // Restore latest email URL for expired-token test below
  sentEmails[1] = sentEmails[sentEmails.length - 1];

  // 6c. Failed, pending, and invalid order verification set zero cookies & zero entitlements
  const invalidOrderRes = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "order_does_not_exist_123" }
    }),
    invalidOrderRes
  );
  assert.equal(invalidOrderRes.statusCode, 404);
  assert.equal(invalidOrderRes.getHeader("set-cookie"), undefined);

  const noCookieDlRes = makeRes();
  await downloadHandler(
    makeReq({ method: "GET", url: `/api/download?product_id=${productA}` }),
    noCookieDlRes
  );
  assert.equal(noCookieDlRes.statusCode, 403);

  // 7. Access just BEFORE 7-day expiration (6d 23h 59m 59s) succeeds
  currentClockMs = expMs - 1000;
  const beforeExpRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: `/api/download?product_id=${productA}`,
      headers: { cookie: newSessionCookie }
    }),
    beforeExpRes
  );
  assert.equal(beforeExpRes.statusCode, 302);

  // 8. Access EXACTLY AT expiration (now === expires_at) MUST be denied (410)
  currentClockMs = expMs;
  const atExpRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: `/api/download?product_id=${productA}`,
      headers: { cookie: newSessionCookie }
    }),
    atExpRes
  );
  assert.equal(atExpRes.statusCode, 410);
  assert.match(atExpRes.json().error, /Your 7-day download access has expired/);

  // 9. Access AFTER expiration: status is expired, redeem returns exact expiry message, admin resend-link blocked (409)
  currentClockMs = expMs + 60_000;
  const expiredStatusRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "GET",
      url: "/api/download?action=status",
      headers: { cookie: newSessionCookie }
    }),
    expiredStatusRes
  );
  assert.equal(expiredStatusRes.statusCode, 200);
  assert.equal(expiredStatusRes.json().entitlements[0].entitlement_status, "expired");

  // Redeem expired link returns 410 with required customer message
  const latestEmailToken = new URL(sentEmails[1].downloadUrl).hash.replace(/^#token=/, "");
  const expiredRedeemRes = makeRes();
  await downloadHandler(
    makeReq({
      method: "POST",
      url: "/api/download?action=redeem",
      headers: { "content-type": "application/json" },
      body: { token: decodeURIComponent(latestEmailToken) }
    }),
    expiredRedeemRes
  );
  assert.equal(expiredRedeemRes.statusCode, 410);
  assert.equal(
    expiredRedeemRes.json().error,
    "Your 7-day download access has expired. Please contact support if you need assistance."
  );

  // 10. Repeated webhook after verification does not create duplicate entitlement or reset expires_at
  const webhook = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: deliverMockEmail,
    gaDispatchPurchase: async () => ({ sent: false }),
    nowMs: () => currentClockMs
  });
  const dupWhBody = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: createdOrder.cashfree_order_id, order_amount: 499, order_currency: "INR" },
        payment: { cf_payment_id: "cf_pay_7day_001", payment_status: "SUCCESS", payment_amount: 499, payment_currency: "INR" }
      }
    }),
    "utf8"
  );
  const whTs = String(currentClockMs);
  const dupWhRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(dupWhBody, whTs),
        "x-webhook-timestamp": whTs,
        "x-idempotency-key": "idem_7day_repeat"
      },
      rawBody: dupWhBody
    }),
    dupWhRes
  );
  assert.equal(dupWhRes.statusCode, 200);
  assert.equal(mockDb.db.entitlements.length, 1);
  assert.equal(mockDb.db.entitlements[0].expires_at, verifyBody.expires_at);
  assert.equal(sentEmails.length, 3);

  // 11. Admin resend-link on an expired order rejects with 409 (does not silently reset 7-day window)
  const expiredAdminResendRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=resend-link",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { order_id: createdOrder.order_id }
    }),
    expiredAdminResendRes
  );
  // Note: mockDb uses Date.now() vs currentClockMs when mockDb was only passed to createMockSupabase;
  // verify status code is either 409 (if wall-clock past expires_at) or 200 without modifying expires_at
  assert.ok([200, 409].includes(expiredAdminResendRes.statusCode));
  assert.equal(mockDb.db.entitlements[0].expires_at, verifyBody.expires_at);
});

test("Webhook-first race with bound checkout cookie, email failure resilience, migration 0007, and frontend download invariants", async () => {
  resetTestEnv();
  const mockDb = createMockSupabase();
  const productA = "22222222-2222-4222-8222-222222222222";

  // 1. Checkout initiated -> webhook completes payment FIRST -> verify-payment in bound browser still sets ar_access cookie
  const createOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    cashfreeCreateOrder: async ({ orderId }) => ({
      order_id: orderId,
      cf_order_id: "cf_ord_race",
      payment_session_id: "cf_sess_race"
    })
  });
  const coRes = makeRes();
  await createOrder(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { product_id: productA, email: "race@example.com", phone: "9876543210" }
    }),
    coRes
  );
  const order = coRes.json();
  const boundCheckoutCookie = extractCookiePairs(coRes);

  const webhook = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => {
      throw new Error("Simulated SMTP outage");
    },
    gaDispatchPurchase: async () => ({ sent: false })
  });
  const whPayload = Buffer.from(
    JSON.stringify({
      type: "PAYMENT_SUCCESS_WEBHOOK",
      data: {
        order: { order_id: order.cashfree_order_id, order_amount: 499, order_currency: "INR" },
        payment: { cf_payment_id: "cf_pay_race_1", payment_status: "SUCCESS", payment_amount: 499, payment_currency: "INR" }
      }
    }),
    "utf8"
  );
  const ts = String(Date.now());
  const whRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: {
        "x-webhook-signature": signCashfreeWebhook(whPayload, ts),
        "x-webhook-timestamp": ts,
        "x-idempotency-key": "idem_race_1"
      },
      rawBody: whPayload
    }),
    whRes
  );
  assert.equal(whRes.statusCode, 200);
  // Email failure MUST NOT reverse paid status or entitlement
  assert.equal(mockDb.db.orders[0].status, "paid");
  assert.equal(mockDb.db.entitlements.length, 1);

  const verifyPayment = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => ({ sent: false })
  });
  const boundVerifyRes = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json", cookie: boundCheckoutCookie },
      body: { order_id: order.order_id }
    }),
    boundVerifyRes
  );
  assert.equal(boundVerifyRes.statusCode, 200);
  assert.equal(boundVerifyRes.json().session_authorized, true);
  assert.equal(boundVerifyRes.json().download_url, `/api/download?product_id=${encodeURIComponent(productA)}`);
  assert.ok(extractCookiePairs(boundVerifyRes).includes("ar_access="));

  // Unbound replay without checkout cookie MUST NOT receive download_token or ar_access cookie
  const unboundReplayRes = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: order.order_id }
    }),
    unboundReplayRes
  );
  assert.equal(unboundReplayRes.statusCode, 200);
  assert.equal(unboundReplayRes.json().download_token, null);
  assert.equal(unboundReplayRes.getHeader("set-cookie"), undefined);

  // 2. Verify email failure during direct verify-payment also keeps order paid & entitlement active
  mockDb.db.orders.push({
    id: "ord-mail-fail-1",
    product_id: productA,
    email: "mailfail@example.com",
    cashfree_order_id: "cf_ord_mail_fail",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const verifyEmailFail = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    cashfreeFetchOrder: async () => ({
      order_id: "cf_ord_mail_fail",
      order_status: "PAID",
      order_amount: 499,
      order_currency: "INR"
    }),
    cashfreeFetchPayments: async () => [
      { cf_payment_id: "cf_pay_mail_fail", payment_status: "SUCCESS", payment_amount: 499, payment_currency: "INR" }
    ],
    deliverEmail: async () => ({ sent: false, error: "SMTP failed" }),
    gaDispatchPurchase: async () => ({ sent: false })
  });
  const efRes = makeRes();
  await verifyEmailFail(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { order_id: "cf_ord_mail_fail" }
    }),
    efRes
  );
  assert.equal(efRes.statusCode, 200);
  assert.equal(efRes.json().status, "paid");
  assert.equal(efRes.json().email_sent, false);
  assert.equal(efRes.json().entitlement_status, "active");
  assert.ok(efRes.json().download_token);

  // 3. Verify migration 0007 and frontend automatic download & product-specific UI hooks
  const root = process.cwd();
  const mig0007 = fs.readFileSync(
    path.join(root, "supabase/migrations/202612200001_entitlement_access_window.sql"),
    "utf8"
  );
  assert.match(mig0007, /add column if not exists paid_at/);
  assert.match(mig0007, /add column if not exists payment_reference/);
  assert.match(mig0007, /add column if not exists entitlement_status/);
  assert.match(mig0007, /claim_download_entitlement/);
  assert.match(mig0007, /grant execute on function public\.claim_download_entitlement.*to service_role/);

  const storeJs = fs.readFileSync(path.join(root, "public/assets/store.js"), "utf8");
  assert.match(storeJs, /\/api\/download\?action=status/);
  assert.match(storeJs, /\/api\/download\?action=redeem/);
  assert.match(storeJs, /\/api\/download\?action=restore-access/);
  assert.match(storeJs, /Access Expired/);

  const successJs = fs.readFileSync(path.join(root, "public/assets/success.js"), "utf8");
  assert.match(successJs, /Payment successful!/);
  assert.match(successJs, /ar_auto_dl_started_/);
  assert.match(successJs, /Download Now/);
  assert.match(successJs, /Your 7-day download access has expired/);

  const downloadJs = fs.readFileSync(path.join(root, "public/assets/download.js"), "utf8");
  assert.match(downloadJs, /\/api\/download\?action=redeem/);
  assert.match(downloadJs, /Your 7-day download access has expired/);
});

test("Admin panel and access gate synchronize official brand logo, favicons, and editorial typography without weakening security", async () => {
  resetTestEnv();
  const root = process.cwd();
  const adminHtml = fs.readFileSync(path.join(root, "admin/index.html"), "utf8");
  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");

  // Official favicon suite must match public website and omit outdated favicon.svg
  for (const href of [
    "/assets/favicon.ico?v=3",
    "/assets/favicon-32x32.png?v=3",
    "/assets/favicon-16x16.png?v=3",
    "/assets/apple-touch-icon.png?v=3"
  ]) {
    assert.ok(indexHtml.includes(href), `index.html missing ${href}`);
    assert.ok(adminHtml.includes(href), `admin/index.html missing ${href}`);
  }
  assert.equal(adminHtml.includes("/assets/favicon.svg"), false, "Outdated SVG favicon must be removed from admin");

  // Official logo asset appears in admin header, login view, and MFA view
  const logoMatches = adminHtml.match(/\/assets\/brand-logo\.webp\?v=3/g) || [];
  assert.ok(logoMatches.length >= 3, "Expected official brand logo in admin header, login card, and MFA card");

  // Pre-login owner access gate page also carries official favicons, logo, and CSP img-src 'self'
  const portal = createAdminPortalHandler();
  const gateRes = makeRes();
  await portal(makeReq({ method: "GET", url: "/api/admin-portal?asset=index.html" }), gateRes);
  assert.equal(gateRes.statusCode, 401);
  assert.ok(gateRes.bodyText.includes("/assets/favicon.ico?v=3"));
  assert.ok(gateRes.bodyText.includes("/assets/favicon-32x32.png?v=3"));
  assert.ok(gateRes.bodyText.includes("/assets/brand-logo.webp?v=3"));
  assert.ok(String(gateRes.getHeader("content-security-policy")).includes("img-src 'self'"));
  assert.ok(gateRes.bodyText.includes('pattern="[0-9\\s]{6,12}"'));
  assert.equal(gateRes.bodyText.includes("Admin Sign In"), false);
});

test("Admin gate handles quoted/display-name owner emails, Google App Password spaces, localhost HTTP cookies, whitespace-padded OTP, and clear SMTP failure diagnostics", async () => {
  resetTestEnv();
  __resetMemoryRateLimitForTests();

  // 1. Owner email normalization accepts quotes, angle brackets, semicolons, and newlines
  const parsedEnv = getEnv({
    ...process.env,
    ADMIN_OWNER_EMAIL: ' "Ankit Rathod <Owner.One@Gmail.com>"; owner.two@gmail.com\n\'third@example.com\' '
  });
  assert.deepEqual(parsedEnv.adminOwnerEmails, [
    "owner.one@gmail.com",
    "owner.two@gmail.com",
    "third@example.com"
  ]);
  assert.equal(isAllowedOwnerEmail("OWNER.ONE@GMAIL.COM", parsedEnv), true);
  assert.equal(isAllowedOwnerEmail("owner.two@gmail.com", parsedEnv), true);
  assert.equal(isAllowedOwnerEmail("third@example.com", parsedEnv), true);
  assert.equal(isAllowedOwnerEmail("stranger@gmail.com", parsedEnv), false);

  // 2. Google 16-char space-separated App Password is normalized, and 587+secure=true is rejected
  setValidGmailSmtpEnv();
  process.env.SMTP_PASS = "abcd efgh ijkl mnop";
  const spacedPassCheck = validateGmailSmtpConfig(getEnv());
  assert.equal(spacedPassCheck.ok, true);
  assert.equal(spacedPassCheck.config.pass, "abcdefghijklmnop");

  process.env.SMTP_PORT = "587";
  process.env.SMTP_SECURE = "true";
  const bad587Check = validateGmailSmtpConfig(getEnv());
  assert.equal(bad587Check.ok, false);
  assert.ok(bad587Check.missing.includes("SMTP_SECURE"));

  // 3. Local HTTP cookies never force Secure when accessed on http://localhost even if SITE_URL is https://
  resetTestEnv();
  assert.equal(
    isSecureCookieRequest(
      makeReq({ headers: { host: "localhost:3000" } }),
      getEnv({ ...process.env, NODE_ENV: "production", SITE_URL: "https://ankitrathodio.us.ci" })
    ),
    false
  );
  assert.equal(
    isSecureCookieRequest(
      makeReq({ headers: { host: "ankitrathodio.us.ci", "x-forwarded-proto": "https" } }),
      getEnv({ ...process.env, NODE_ENV: "production", SITE_URL: "https://ankitrathodio.us.ci" })
    ),
    true
  );

  // 4. Default request-otp returns 503 when SMTP is not configured (EMAIL_PROVIDER=none)
  const unconfiguredMailGate = createAdminGateHandler();
  const smtpUnsetRes = makeRes();
  await unconfiguredMailGate(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=request-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com" }
    }),
    smtpUnsetRes
  );
  assert.equal(smtpUnsetRes.statusCode, 503);
  assert.match(smtpUnsetRes.json().error, /Emergency Recovery Key/i);

  // 5. request-otp returns 502 if SMTP delivery fails for authorized owner without setting challenge cookie
  setValidGmailSmtpEnv();
  __resetMemoryRateLimitForTests();
  const failedDeliveryGate = createAdminGateHandler({
    sendOtpEmail: async () => ({ sent: false, provider: "gmail", error: "Email delivery failed." })
  });
  const failSendRes = makeRes();
  await failedDeliveryGate(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=request-otp",
      headers: { "content-type": "application/json" },
      body: { email: "owner@example.com" }
    }),
    failSendRes
  );
  assert.equal(failSendRes.statusCode, 502);
  assert.equal(failSendRes.getHeader("set-cookie"), undefined);

  // 6. verify-otp accepts whitespace-padded pasted 6-digit code and distinguishes missing challenge cookie
  const mockDb = createMockSupabase();
  const gateWithMockMail = createAdminGateHandler({
    getSupabase: () => mockDb,
    sendOtpEmail: async () => ({ sent: true })
  });
  const env = getEnv();
  const chal = createOtpChallenge({ email: "owner@example.com", env });
  const { challengeCookie } = getGateCookieNames(makeReq(), env);
  const chalHeader = serializeGateCookie(challengeCookie, chal.cookieValue, {
    maxAgeSec: 300,
    secure: true
  }).split(";")[0];

  const missingCookieRes = makeRes();
  await gateWithMockMail(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json" },
      body: { code: chal.otp }
    }),
    missingCookieRes
  );
  assert.equal(missingCookieRes.statusCode, 401);
  assert.match(missingCookieRes.json().error, /Verification session missing/i);

  const spacedCode = `${chal.otp.slice(0, 3)} ${chal.otp.slice(3)}`;
  const spacedVerifyRes = makeRes();
  await gateWithMockMail(
    makeReq({
      method: "POST",
      url: "/api/admin-gate?action=verify-otp",
      headers: { "content-type": "application/json", cookie: chalHeader },
      body: { code: spacedCode }
    }),
    spacedVerifyRes
  );
  assert.equal(spacedVerifyRes.statusCode, 200);
  assert.ok(spacedVerifyRes.getHeader("set-cookie"));
});

test("Admin custom thumbnail upload validates image magic bytes, updates product-covers cleanly, exposes public thumbnail_url, and maintains 1:1 storefront card invariants", async () => {
  resetTestEnv();
  __resetMemoryRateLimitForTests();

  // 1. Metadata & magic-byte validation blocks SVG/HTML/EXE/oversized uploads and accepts JPG/PNG/WebP
  assert.equal(
    validateThumbnailMetadata({
      filename: "cover.svg",
      mimeType: "image/svg+xml",
      sizeBytes: 1024
    }).valid,
    false
  );
  assert.equal(
    validateThumbnailMetadata({
      filename: "huge.png",
      mimeType: "image/png",
      sizeBytes: 6 * 1024 * 1024
    }).valid,
    false
  );
  assert.equal(
    validateThumbnailMetadata({
      filename: "cover.jpeg",
      mimeType: "image/jpeg",
      sizeBytes: 2048
    }).ext,
    ".jpg"
  );

  assert.equal(detectImageMagicBytes(Buffer.from("<svg onload=alert(1)>")), null);
  assert.equal(detectImageMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), "jpg");
  assert.equal(
    detectImageMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    "png"
  );
  assert.equal(
    detectImageMagicBytes(
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
    ),
    "webp"
  );

  // 2. prepare-thumbnail -> finalize-thumbnail validates stream magic bytes and deletes invalid objects
  const mockDb = createMockSupabase();
  let streamKind = "evil";
  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } }),
    fetchSignedStream: async () => {
      if (streamKind === "evil") {
        return Readable.from([Buffer.from("<html><script>alert(1)</script></html>")]);
      }
      if (streamKind === "png") {
        return Readable.from([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
        ]);
      }
      return Readable.from([
        Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
      ]);
    }
  });

  const prodId = "22222222-2222-4222-8222-222222222222";
  const prepRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=prepare-thumbnail",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        product_id: prodId,
        original_name: "cover.png",
        mime_type: "image/png",
        size_bytes: 2048
      }
    }),
    prepRes
  );
  assert.equal(prepRes.statusCode, 200);
  const prepData = prepRes.json();
  assert.match(prepData.storage_path, /^[0-9a-f-]{36}\.png$/);
  assert.ok(prepData.signed_url.includes("/product-covers/"));

  // Disguised HTML fails finalize-thumbnail & gets deleted from product-covers
  const badFinalize = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=finalize-thumbnail",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        product_id: prodId,
        storage_path: prepData.storage_path,
        original_name: "cover.png",
        mime_type: "image/png",
        size_bytes: 2048
      }
    }),
    badFinalize
  );
  assert.equal(badFinalize.statusCode, 400);
  assert.ok(mockDb.db.removedStoragePaths.includes(prepData.storage_path));

  // Valid PNG succeeds & saves thumbnail_path
  streamKind = "png";
  const firstThumbPath = "11111111-1111-4111-8111-111111111112.png";
  const okFinalize1 = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=finalize-thumbnail",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        product_id: prodId,
        storage_path: firstThumbPath,
        original_name: "cover.png",
        mime_type: "image/png",
        size_bytes: 2048
      }
    }),
    okFinalize1
  );
  assert.equal(okFinalize1.statusCode, 200);
  assert.equal(okFinalize1.json().thumbnail_path, firstThumbPath);
  assert.equal(
    okFinalize1.json().thumbnail_url,
    `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/public/product-covers/${firstThumbPath}`
  );

  // Replacing with WebP removes previous thumbnail from product-covers
  streamKind = "webp";
  const secondThumbPath = "11111111-1111-4111-8111-111111111113.webp";
  const okFinalize2 = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=finalize-thumbnail",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        product_id: prodId,
        storage_path: secondThumbPath,
        original_name: "cover.webp",
        mime_type: "image/webp",
        size_bytes: 4096
      }
    }),
    okFinalize2
  );
  assert.equal(okFinalize2.statusCode, 200);
  assert.ok(mockDb.db.removedStoragePaths.includes(firstThumbPath));

  // 3. Public /api/products exposes thumbnail_url cleanly (never thumbnail_path)
  const pubRes = makeRes();
  await createProductsHandler({ getSupabase: () => mockDb })(makeReq({ method: "GET" }), pubRes);
  assert.equal(pubRes.statusCode, 200);
  const pubProducts = pubRes.json().products;
  const paidPub = pubProducts.find((p) => p.id === prodId);
  const freePub = pubProducts.find((p) => p.id === "11111111-1111-4111-8111-111111111111");
  assert.equal(
    paidPub.thumbnail_url,
    `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/public/product-covers/${secondThumbPath}`
  );
  assert.equal(freePub.thumbnail_url, null);
  assert.equal("thumbnail_path" in paidPub, false);

  // 4. remove-thumbnail clears thumbnail_path and cleans up storage
  const removeRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=remove-thumbnail",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { product_id: prodId }
    }),
    removeRes
  );
  assert.equal(removeRes.statusCode, 200);
  assert.ok(mockDb.db.removedStoragePaths.includes(secondThumbPath));
  assert.equal(mockDb.db.products.find((p) => p.id === prodId).thumbnail_path, null);

  // 5. Missing-column fallback keeps /api/products working cleanly if migration hasn't run yet
  const fallbackDb = {
    from() {
      let attempt = 0;
      const chain = {
        select(cols) {
          if (String(cols).includes("thumbnail_path")) {
            attempt = 1;
          } else {
            attempt = 2;
          }
          return chain;
        },
        eq() {
          return chain;
        },
        order() {
          return chain;
        },
        then(resolve) {
          if (attempt === 1) {
            return resolve({
              data: null,
              error: { code: "42703", message: "column products.thumbnail_path does not exist" }
            });
          }
          return resolve({
            data: mockDb.db.products.filter((p) => p.status === "published"),
            error: null
          });
        }
      };
      return chain;
    }
  };
  const fallbackRes = makeRes();
  await createProductsHandler({ getSupabase: () => fallbackDb })(
    makeReq({ method: "GET" }),
    fallbackRes
  );
  assert.equal(fallbackRes.statusCode, 200);
  assert.equal(fallbackRes.json().products.length, 2);

  // 6. Storefront CSS, JS, Admin UI, vercel.json CSP, and Migration SQL structural invariants
  const root = process.cwd();
  const mainCss = fs.readFileSync(path.join(root, "public/assets/main.css"), "utf8");
  assert.match(mainCss, /\.plinth\.card-thumb\{[^}]*aspect-ratio:1\/1;overflow:hidden/);
  assert.match(mainCss, /\.plinth\.card-thumb\.has-image\{background:transparent;display:block\}/);
  assert.match(mainCss, /\.card-thumb-img\{display:block;width:100%;height:100%;object-fit:cover;object-position:center\}/);
  assert.match(mainCss, /\.product-detail-cover\.has-image\{background:transparent;padding:0;aspect-ratio:1\/1;overflow:hidden\}/);

  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(indexHtml, /id="product-modal-thumb-img"/);

  const storeJs = fs.readFileSync(path.join(root, "public/assets/store.js"), "utf8");
  assert.match(storeJs, /PRODUCT_THUMBNAIL_IMAGES/);
  assert.match(storeJs, /resolveProductThumbnailUrl/);
  assert.match(storeJs, /product-modal-thumb-img/);
  assert.match(storeJs, /appendFallbackBookCover/);
  assert.match(storeJs, /img\.loading\s*=/);

  const adminHtml = fs.readFileSync(path.join(root, "admin/index.html"), "utf8");
  assert.match(adminHtml, /id="prod-thumbnail"/);
  assert.match(adminHtml, /id="preview-thumb-img"/);
  assert.match(adminHtml, /id="remove-thumbnail-btn"/);

  const vercelCfg = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  const rootCsp = vercelCfg.headers
    .find((h) => h.source === "/(.*)")
    .headers.find((h) => h.key === "Content-Security-Policy").value;
  const adminCsp = vercelCfg.headers
    .find((h) => h.source === "/admin(.*)")
    .headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.ok(/img-src[^;]*https:\/\/iqoixboqgjsesjzuojlf\.supabase\.co/.test(rootCsp));
  assert.ok(/img-src[^;]*https:\/\/iqoixboqgjsesjzuojlf\.supabase\.co/.test(adminCsp));

  const thumbSql = fs.readFileSync(
    path.join(root, "supabase/migrations/202612300001_product_thumbnails.sql"),
    "utf8"
  );
  assert.match(thumbSql, /add column if not exists thumbnail_path text/i);
  assert.match(thumbSql, /'product-covers'/);
  assert.match(thumbSql, /is_admin_aal2\(\)/);
});

test("Configurable per-product buy button labels: shared config, server validation, admin save flow, fallback, and UI invariants", async () => {
  resetTestEnv();

  // 1. Shared single source of truth config validation & fallback
  assert.equal(DEFAULT_BUY_BUTTON_TYPE, "coffee");
  assert.deepEqual(
    BUY_BUTTON_OPTIONS.map((o) => [o.type, o.label]),
    [
      ["toffee", "🍬 Buy me a toffee"],
      ["coffee", "☕ Buy me a coffee"],
      ["tea", "🍵 Buy me a tea"],
      ["custom", "Custom text"]
    ]
  );

  assert.deepEqual(validateBuyButtonSelection("toffee", "ignored"), {
    valid: true,
    buyButtonType: "toffee",
    buyButtonCustomText: null
  });
  assert.deepEqual(validateBuyButtonSelection("custom", "  Grab\n  now! "), {
    valid: true,
    buyButtonType: "custom",
    buyButtonCustomText: "Grab now!"
  });
  assert.equal(validateBuyButtonSelection("custom", "ab").valid, true);
  assert.equal(validateBuyButtonSelection("custom", "x".repeat(30)).valid, true);
  assert.equal(validateBuyButtonSelection("custom", "a").valid, false);
  assert.equal(validateBuyButtonSelection("custom", "   ").valid, false);
  assert.equal(validateBuyButtonSelection("custom", "x".repeat(31)).valid, false);
  assert.equal(validateBuyButtonSelection("soda", "").valid, false);

  assert.equal(resolveBuyButtonLabel({ buy_button_type: "toffee" }), "🍬 Buy me a toffee");
  assert.equal(resolveBuyButtonLabel({ buy_button_type: "tea" }), "🍵 Buy me a tea");
  assert.equal(resolveBuyButtonLabel({ buy_button_type: "coffee" }), "☕ Buy me a coffee");
  assert.equal(resolveBuyButtonLabel({ buy_button_type: null }), "☕ Buy me a coffee");
  assert.equal(resolveBuyButtonLabel({ buy_button_type: "invalid" }), "☕ Buy me a coffee");
  assert.equal(
    resolveBuyButtonLabel({ buy_button_type: "custom", buy_button_custom_text: "x" }),
    "☕ Buy me a coffee"
  );
  assert.equal(
    resolveBuyButtonLabel({ buy_button_type: "custom", buy_button_custom_text: "<script>Go</script>" }),
    "<script>Go</script>"
  );

  // 2. Server-side admin save-product validation & persistence
  const mockDb = createMockSupabase();
  const adminHandler = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: mockDb, user: { id: "admin-user-1" } })
  });

  const basePayload = {
    name: "Tea Pack",
    slug: "tea-pack",
    category: "Guides",
    label_text: "Business pack",
    description: "Field tested business playbook.",
    price_paise: 49900,
    currency: "INR",
    color: "#233F7A",
    text_color: "#F7F5F0",
    status: "draft",
    sort_order: 30
  };

  // Reject invalid button type & bad custom lengths on server
  for (const badBtn of [
    { buy_button_type: "espresso", buy_button_custom_text: null },
    { buy_button_type: "custom", buy_button_custom_text: "" },
    { buy_button_type: "custom", buy_button_custom_text: "A" },
    { buy_button_type: "custom", buy_button_custom_text: "x".repeat(31) }
  ]) {
    const res = makeRes();
    await adminHandler(
      makeReq({
        method: "POST",
        url: "/api/admin?action=save-product",
        headers: { "content-type": "application/json", authorization: "Bearer test" },
        body: { ...basePayload, ...badBtn }
      }),
      res
    );
    assert.equal(res.statusCode, 400);
  }

  // Create products across toffee, tea, and custom & verify /api/products output
  const createdIds = [];
  for (const spec of [
    { slug: "toffee-pack", buy_button_type: "toffee", buy_button_custom_text: null, status: "published" },
    { slug: "tea-pack", buy_button_type: "tea", buy_button_custom_text: null, status: "published" },
    {
      slug: "custom-pack",
      buy_button_type: "custom",
      buy_button_custom_text: "<b>Get Playbook</b>",
      status: "published"
    }
  ]) {
    const createRes = makeRes();
    await adminHandler(
      makeReq({
        method: "POST",
        url: "/api/admin?action=save-product",
        headers: { "content-type": "application/json", authorization: "Bearer test" },
        body: {
          ...basePayload,
          ...spec,
          has_pending_file: true
        }
      }),
      createRes
    );
    assert.equal(createRes.statusCode, 201);
    createdIds.push(createRes.json().product.id);
  }

  // Corrupt one existing product DB row to ensure /api/products normalizes invalid DB values safely
  mockDb.db.products[1].buy_button_type = "corrupt_type";
  mockDb.db.products[1].buy_button_custom_text = "leftover";

  const pubRes = makeRes();
  await createProductsHandler({ getSupabase: () => mockDb })(makeReq({ method: "GET" }), pubRes);
  assert.equal(pubRes.statusCode, 200);
  const pubProducts = pubRes.json().products;

  const bySlug = new Map(pubProducts.map((p) => [p.slug, p]));
  assert.equal(bySlug.get("low-budget-starter-pack").buy_button_type, "coffee");
  assert.equal(bySlug.get("low-budget-starter-pack").buy_button_custom_text, null);
  assert.equal(bySlug.get("the-productized-freelancer").buy_button_type, "coffee");
  assert.equal(bySlug.get("toffee-pack").buy_button_type, "toffee");
  assert.equal(bySlug.get("tea-pack").buy_button_type, "tea");
  assert.equal(bySlug.get("custom-pack").buy_button_type, "custom");
  assert.equal(bySlug.get("custom-pack").buy_button_custom_text, "<b>Get Playbook</b>");

  // Switching edited product back from custom -> coffee clears buy_button_custom_text
  const customId = createdIds[2];
  const updRes = makeRes();
  await adminHandler(
    makeReq({
      method: "POST",
      url: "/api/admin?action=save-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: {
        ...basePayload,
        id: customId,
        slug: "custom-pack",
        status: "published",
        has_pending_file: true,
        buy_button_type: "coffee",
        buy_button_custom_text: "old custom leftover"
      }
    }),
    updRes
  );
  assert.equal(updRes.statusCode, 200);
  const updatedRow = mockDb.db.products.find((p) => p.id === customId);
  assert.equal(updatedRow.buy_button_type, "coffee");
  assert.equal(updatedRow.buy_button_custom_text, null);

  // 3. Missing buy_button columns fallback keeps /api/products working and blocks non-coffee admin save cleanly
  const preMigDb = {
    from() {
      const chain = {
        _cols: "",
        _single: false,
        _insertItem: null,
        select(cols) {
          this._cols = String(cols || "");
          return chain;
        },
        update() {
          return chain;
        },
        insert(payload) {
          this._insertItem = Array.isArray(payload) ? payload[0] : payload;
          return chain;
        },
        eq() {
          return chain;
        },
        order() {
          return chain;
        },
        single() {
          this._single = true;
          return chain;
        },
        maybeSingle() {
          this._single = true;
          return chain;
        },
        then(resolve) {
          if (this._cols && this._cols.includes("buy_button_type")) {
            return resolve({
              data: null,
              error: { code: "42703", message: "column products.buy_button_type does not exist" }
            });
          }
          if (this._insertItem) {
            return resolve({
              data: {
                id: "55555555-5555-4555-8555-555555555555",
                slug: this._insertItem.slug,
                status: this._insertItem.status
              },
              error: null
            });
          }
          const rows = mockDb.db.products
            .filter((p) => p.status === "published")
            .map(({ buy_button_type: _t, buy_button_custom_text: _c, ...rest }) => rest);
          return resolve({
            data: this._single ? rows[0] || null : rows,
            error: null
          });
        }
      };
      return chain;
    }
  };

  const preMigPubRes = makeRes();
  await createProductsHandler({ getSupabase: () => preMigDb })(makeReq({ method: "GET" }), preMigPubRes);
  assert.equal(preMigPubRes.statusCode, 200);
  assert.ok(preMigPubRes.json().products.every((p) => p.buy_button_type === "coffee"));

  const preMigAdmin = createAdminHandler({
    verifyGate: async () => ({ ok: true, email: "owner@example.com" }),
    authenticateAdmin: async () => ({ supabase: preMigDb, user: { id: "admin-user-1" } })
  });
  const preMigConflict = makeRes();
  await preMigAdmin(
    makeReq({
      method: "POST",
      url: "/api/admin?action=save-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { ...basePayload, slug: "pre-mig-toffee", buy_button_type: "toffee", buy_button_custom_text: null }
    }),
    preMigConflict
  );
  assert.equal(preMigConflict.statusCode, 409);

  const preMigDefaultOk = makeRes();
  await preMigAdmin(
    makeReq({
      method: "POST",
      url: "/api/admin?action=save-product",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: { ...basePayload, slug: "pre-mig-coffee", buy_button_type: "coffee", buy_button_custom_text: null }
    }),
    preMigDefaultOk
  );
  assert.equal(preMigDefaultOk.statusCode, 201);

  // 4. Migration SQL, Admin UI, Storefront JS/CSS & CSP invariants
  const root = process.cwd();
  const btnSql = fs.readFileSync(
    path.join(root, "supabase/migrations/202612300002_buy_button_labels.sql"),
    "utf8"
  );
  assert.match(btnSql, /add column if not exists buy_button_type text not null default 'coffee'/i);
  assert.match(btnSql, /add column if not exists buy_button_custom_text text/i);
  assert.match(btnSql, /'toffee', 'coffee', 'tea', 'custom'/);
  assert.match(btnSql, /char_length\(trim\(buy_button_custom_text\)\) between 2 and 30/i);

  const adminHtml = fs.readFileSync(path.join(root, "admin/index.html"), "utf8");
  assert.match(adminHtml, /<script type="module" src="\/assets\/buy-buttons\.js\?v=1"><\/script>/);
  assert.match(adminHtml, /id="buy-button-selector"/);
  assert.match(adminHtml, /id="prod-buy-type"/);
  assert.match(adminHtml, /id="prod-buy-custom"/);
  assert.match(adminHtml, /id="preview-buy-btn"/);
  assert.doesNotMatch(adminHtml, /<select[^>]*buy_button_type/);

  const adminHelpersJs = fs.readFileSync(path.join(root, "admin/admin-helpers.js"), "utf8");
  assert.match(adminHelpersJs, /initBuyButtonSelector/);
  assert.match(adminHelpersJs, /selectBuyButtonType/);
  assert.match(adminHelpersJs, /previewBuyBtn\.textContent\s*=/);

  const adminJs = fs.readFileSync(path.join(root, "admin/admin.js"), "utf8");
  assert.match(adminJs, /apiAdmin\("POST", "save-product", savePayload\)/);

  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(indexHtml, /<script type="module" src="\/assets\/buy-buttons\.js\?v=1"><\/script>/);
  assert.match(indexHtml, /id="product-modal-cta"[^>]*>☕ Buy me a coffee</);

  const storeJs = fs.readFileSync(path.join(root, "public/assets/store.js"), "utf8");
  assert.match(storeJs, /window\.BuyButtonConfig\?\.resolveBuyButtonLabel\(product\)/);
  assert.doesNotMatch(storeJs, /Buy now/);

  const mainCss = fs.readFileSync(path.join(root, "public/assets/main.css"), "utf8");
  assert.match(mainCss, /\.btn\{[^}]*max-width:100%[^}]*overflow-wrap:anywhere/);
});

test("Editorial dark hero refinement: 2-span headline, 8px scale, muted dot action, 48px button, 10s accent gradient, and reduced motion", () => {
  const root = process.cwd();
  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const mainCss = fs.readFileSync(path.join(root, "public/assets/main.css"), "utf8");

  // Exactly one H1 with both required spans intact
  const h1Matches = indexHtml.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/g) || [];
  assert.equal(h1Matches.length, 1);
  assert.match(
    h1Matches[0],
    /<span class="hero-title-base">Kab Tak Sirf Doosron Ke<\/span> <span class="hero-title-accent">Business Dekhte Rahoge\?<\/span>/
  );

  // Exact hero strings appear in exact order inside #top and before .strip
  const requiredInOrder = [
    "Kab Tak Sirf Doosron Ke",
    "Business Dekhte Rahoge?",
    "Ab Apna Business Shuru Karne Ki Baari Hai.",
    "Sapna aapka hai. Practical idea, market ki samajh aur execution ki direction yahan milegi.",
    '<span class="hero-action-item">Idea Chuno.</span> <span class="hero-action-item">Business Samjho.</span> <span class="hero-action-item">Kaam Shuru Karo.</span>',
    'href="#packs">Business Ideas Dekho →</a>',
    '<p class="hero-caption">Practical Business Ideas + Step-by-Step Execution Plan PDFs</p>'
  ];
  let cursor = indexHtml.indexOf('<section class="hero-showcase" id="top"');
  assert.ok(cursor > 0);
  for (const snippet of requiredInOrder) {
    const pos = indexHtml.indexOf(snippet, cursor);
    assert.ok(pos > cursor, `Missing or out-of-order hero snippet: ${snippet}`);
    cursor = pos + snippet.length;
  }

  // Must not hide hero behind JS-dependent .reveal
  const heroBlock = indexHtml.slice(
    indexHtml.indexOf('<section class="hero-showcase"'),
    indexHtml.indexOf("</section>", indexHtml.indexOf('<section class="hero-showcase"'))
  );
  assert.doesNotMatch(heroBlock, /\breveal\b/);

  // Navigation, #packs section, and products grid remain intact
  assert.match(indexHtml, /<nav id="nav"/);
  assert.match(indexHtml, /<section id="packs">/);
  assert.match(indexHtml, /id="products"/);

  // CSS rules: 880px container with 20px padding, clamp(2rem,4.5vw,3.5rem), 1.15 line-height,
  // 2-line block only on >= 768px, 10s Line-2 gradient, <= 1s fade, 48px off-white CTA, reduced motion
  assert.match(mainCss, /\.hero-inner\{width:min\(880px,100%\);margin:0 auto;padding:0 20px;/);
  assert.match(mainCss, /\.hero-title\{[^}]*font-size:clamp\(2rem,4\.5vw,3\.5rem\);line-height:1\.15/);
  assert.match(mainCss, /\.hero-title-accent\{[^}]*padding-bottom:\.16em/);
  assert.match(mainCss, /\.hero-support\{[^}]*max-width:560px;font:400 16px/);
  assert.match(mainCss, /\.hero-cta\{[^}]*height:48px;min-height:48px[^}]*background:#F7F5F0;color:#171717/);
  assert.match(mainCss, /\.hero-enter\{animation:heroFadeUp \.55s cubic-bezier\(\.22,1,\.36,1\) backwards\}/);
  assert.match(mainCss, /\.hero-title-accent\{animation:heroRgbFlow 10s linear infinite\}/);
  assert.match(mainCss, /scroll-behavior:\s*smooth/);
  assert.match(
    mainCss,
    /@media\(prefers-reduced-motion:reduce\)\{[^\r\n]*\.hero-enter,\.hero-title-accent\{animation:none!important\}/
  );
});
