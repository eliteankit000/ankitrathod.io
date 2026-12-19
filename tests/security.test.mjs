import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

import { createProductsHandler } from "../api/products.js";
import { createCreateOrderHandler } from "../api/create-order.js";
import { createVerifyPaymentHandler } from "../api/verify-payment.js";
import { createWebhookHandler } from "../api/razorpay-webhook.js";
import { createClaimFreeHandler } from "../api/claim-free.js";
import { createSubscribeHandler } from "../api/subscribe.js";
import { createDownloadHandler } from "../api/download.js";
import { createAdminHandler, inspectUploadedObjectStream } from "../api/admin.js";
import configHandler from "../api/config.js";
import {
  extractOrderAnalyticsColumns,
  dispatchGa4OrderPurchase,
  dispatchGa4OrderRefund,
  dispatchGa4Download,
  insertOrderSafe
} from "../api/_lib/ga4.js";
import { __resetMemoryRateLimitForTests } from "../api/_lib/ratelimit.js";
import { hashToken } from "../api/_lib/entitlements.js";
import { verifyTurnstileToken } from "../api/_lib/turnstile.js";
import { requireAdminSession } from "../api/_lib/supabase.js";
import { hexColorSchema, validateUploadMetadata, detectMagicBytes } from "../api/_lib/validation.js";

// Setup clean test environment variables (synthetic test-only values)
function resetTestEnv() {
  process.env.NODE_ENV = "test";
  process.env.SUPABASE_URL = "https://iqoixboqgjsesjzuojlf.supabase.co";
  process.env.SUPABASE_ANON_KEY = "test-anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  process.env.RAZORPAY_KEY_ID = "rzp_test_1234567890";
  process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret_abc";
  process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_test_xyz";
  process.env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
  process.env.TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
  process.env.IP_HASH_SECRET = "test-ip-hash-secret-64-chars-long";
  process.env.SITE_URL = "https://store.example.com";
  process.env.ALLOWED_ORIGINS = "https://store.example.com";
  process.env.EMAIL_PROVIDER = "none";
  process.env.DOWNLOAD_EXPIRY_DAYS = "7";
  process.env.DOWNLOAD_MAX_COUNT = "5";
  process.env.MAX_UPLOAD_MB = "100";
  process.env.ADMIN_SESSION_TIMEOUT_MINUTES = "60";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.GA_MEASUREMENT_ID;
  delete process.env.GA_API_SECRET;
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
function createMockSupabase() {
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
          if (table === "orders" && item.razorpay_payment_id && rows.some((r) => r.razorpay_payment_id === item.razorpay_payment_id)) {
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
            state.payload.razorpay_payment_id &&
            rows.some((other) => other.id !== r.id && other.razorpay_payment_id === state.payload.razorpay_payment_id)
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
        const remaining = [];
        const deleted = [];
        for (const r of rows) {
          if (matches(r)) deleted.push(r);
          else remaining.push(r);
        }
        db[table] = remaining;
        return { data: deleted, error: null };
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
      from() {
        return {
          async createSignedUrl(storagePath, _expiresIn, opts = {}) {
            return {
              data: {
                signedUrl: `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/sign/product-files/${storagePath}?download=${encodeURIComponent(opts.download || "")}`
              },
              error: null
            };
          },
          async createSignedUploadUrl(storagePath) {
            return {
              data: {
                signedUrl: `https://iqoixboqgjsesjzuojlf.supabase.co/storage/v1/object/upload/sign/product-files/${storagePath}`,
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
      assert.equal(fnName, "claim_download_token");
      const now = Date.now();
      const ent = db.entitlements.find((e) => e.token_hash === params.p_token_hash);
      if (!ent) return { data: [], error: null };
      const order = db.orders.find((o) => o.id === ent.order_id);
      const product = db.products.find((p) => p.id === ent.product_id);
      const file = db.product_files.find((f) => f.product_id === ent.product_id);

      if (
        !order ||
        order.status !== "paid" ||
        !product ||
        product.status !== "published" ||
        !file ||
        ent.revoked ||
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

test("Full paid Razorpay flow: create-order ignores tampered price, verify-payment confirms live amount, download enforces limit & hash-only token", async () => {
  const mockDb = createMockSupabase();
  let capturedOrderAmount = null;

  const createOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    razorpayCreateOrder: async ({ amountPaise, currency }) => {
      capturedOrderAmount = amountPaise;
      assert.equal(currency, "INR");
      return { id: "order_rzp_001" };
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
        price_paise: 1,
        amount: 1
      }
    }),
    res1
  );
  assert.equal(res1.statusCode, 201);
  assert.equal(capturedOrderAmount, 49900);
  const orderOut = res1.json();
  assert.equal(orderOut.amount_paise, 49900);
  assert.equal(mockDb.db.orders[0].email, "buyer@example.com");

  // 2. Verify payment with valid HMAC signature and captured Razorpay payment
  const rzpPaymentId = "pay_rzp_001";
  const validSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`order_rzp_001|${rzpPaymentId}`)
    .digest("hex");

  const verifyPayment = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    razorpayFetchPayment: async () => ({
      id: rzpPaymentId,
      order_id: "order_rzp_001",
      status: "captured",
      amount: 49900,
      currency: "INR"
    }),
    deliverEmail: async () => ({ sent: true })
  });

  const res2 = makeRes();
  await verifyPayment(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        razorpay_order_id: "order_rzp_001",
        razorpay_payment_id: rzpPaymentId,
        razorpay_signature: validSig
      }
    }),
    res2
  );
  assert.equal(res2.statusCode, 200);
  const verified = res2.json();
  assert.equal(verified.status, "paid");
  assert.ok(verified.download_token);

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
        razorpay_order_id: "order_rzp_001",
        razorpay_payment_id: rzpPaymentId,
        razorpay_signature: validSig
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

test("Verify-payment rejects tampered Razorpay amount", async () => {
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-tamper-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "attacker@example.com",
    razorpay_order_id: "order_rzp_tamper",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });

  const sig = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update("order_rzp_tamper|pay_tamper")
    .digest("hex");

  const handler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    razorpayFetchPayment: async () => ({
      id: "pay_tamper",
      order_id: "order_rzp_tamper",
      status: "captured",
      amount: 100, // tampered 1 rupee instead of 499 rupees!
      currency: "INR"
    })
  });

  const res = makeRes();
  await handler(
    makeReq({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        razorpay_order_id: "order_rzp_tamper",
        razorpay_payment_id: "pay_tamper",
        razorpay_signature: sig
      }
    }),
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(mockDb.db.orders[0].status, "created");
  assert.equal(mockDb.db.entitlements.length, 0);
});

test("Webhook rejects forged signature, deduplicates duplicates, handles captured + failed + refund revocation", async () => {
  const mockDb = createMockSupabase();
  mockDb.db.orders.push({
    id: "ord-wh-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "customer@example.com",
    razorpay_order_id: "order_wh_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });

  let emailCount = 0;
  const webhook = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => {
      emailCount += 1;
      return { sent: true };
    }
  });

  const capturedPayload = Buffer.from(
    JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_wh_1",
            order_id: "order_wh_1",
            amount: 49900,
            currency: "INR",
            status: "captured"
          }
        }
      }
    })
  );

  // 1. Forged signature rejected with 401
  const forgedRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: { "x-razorpay-signature": "0".repeat(64), "x-razorpay-event-id": "evt_1" },
      rawBody: capturedPayload
    }),
    forgedRes
  );
  assert.equal(forgedRes.statusCode, 401);

  // 2. Valid signature captures payment and creates 1 entitlement
  const validSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(capturedPayload)
    .digest("hex");

  const okRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: { "x-razorpay-signature": validSig, "x-razorpay-event-id": "evt_1" },
      rawBody: capturedPayload
    }),
    okRes
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "paid");
  assert.equal(mockDb.db.entitlements.length, 1);
  assert.equal(emailCount, 1);

  // 3. Duplicate webhook event_id is idempotent
  const dupRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: { "x-razorpay-signature": validSig, "x-razorpay-event-id": "evt_1" },
      rawBody: capturedPayload
    }),
    dupRes
  );
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json().duplicate, true);
  assert.equal(emailCount, 1);

  // 4. Refund event revokes entitlement and marks order refunded
  const refundPayload = Buffer.from(
    JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_1", payment_id: "pay_wh_1" } }
      }
    })
  );
  const refundSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(refundPayload)
    .digest("hex");

  const refRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: { "x-razorpay-signature": refundSig, "x-razorpay-event-id": "evt_refund_1" },
      rawBody: refundPayload
    }),
    refRes
  );
  assert.equal(refRes.statusCode, 200);
  assert.equal(mockDb.db.orders[0].status, "refunded");
  assert.equal(mockDb.db.entitlements[0].revoked, true);

  // 5. Failed payment marks separate created order as failed
  mockDb.db.orders.push({
    id: "ord-fail-1",
    product_id: "22222222-2222-4222-8222-222222222222",
    email: "fail@example.com",
    razorpay_order_id: "order_fail_1",
    amount_paise: 49900,
    currency: "INR",
    status: "created"
  });
  const failPayload = Buffer.from(
    JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_fail_1", order_id: "order_fail_1" } } }
    })
  );
  const failSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(failPayload)
    .digest("hex");
  const failRes = makeRes();
  await webhook(
    makeReq({
      method: "POST",
      headers: { "x-razorpay-signature": failSig, "x-razorpay-event-id": "evt_fail_1" },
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
    razorpay_order_id: "free_exp_1",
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
  assert.ok(/script-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
  assert.ok(/frame-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
  assert.ok(/connect-src[^;]*https:\/\/challenges\.cloudflare\.com/.test(rootCsp));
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

  // 1. /api/config exposes gaMeasurementId + gaMpEnabled flag ONLY, never GA_API_SECRET
  const cfgRes = makeRes();
  await configHandler(makeReq({ method: "GET", url: "/api/config" }), cfgRes);
  assert.equal(cfgRes.statusCode, 200);
  const cfgJson = cfgRes.json();
  assert.equal(cfgJson.gaMeasurementId, "G-TEST123456");
  assert.equal(cfgJson.gaMpEnabled, true);
  assert.equal(JSON.stringify(cfgJson).includes("mp_test_secret_value"), false);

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
    razorpayCreateOrder: async () => ({ id: "order_rzp_unconsented" })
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

  const rzpOrderUnconsented = "order_rzp_unconsented";
  const sig1 = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${rzpOrderUnconsented}|pay_unconsented`)
    .digest("hex");

  const verifyHandler = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    razorpayFetchPayment: async () => ({
      id: "pay_unconsented",
      order_id: rzpOrderUnconsented,
      status: "captured",
      amount: 49900,
      currency: "INR"
    }),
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
        razorpay_order_id: rzpOrderUnconsented,
        razorpay_payment_id: "pay_unconsented",
        razorpay_signature: sig1
      }
    }),
    verifyRes1
  );
  assert.equal(verifyRes1.statusCode, 200);
  assert.equal(capturedMpBodies.length, 0);

  // 4. Consented order: failed webhook -> verify-payment wins -> webhook duplicate -> refund + download
  let rzpSeq = 1;
  const createConsentedOrder = createCreateOrderHandler({
    getSupabase: () => mockDb,
    razorpayCreateOrder: async () => ({ id: `order_rzp_ga_${rzpSeq++}` })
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
  assert.equal(capturedMpBodies.length, 0); // Still created, not paid!

  // Webhook payment.failed keeps purchase count at 0
  const webhookHandler = createWebhookHandler({
    getSupabase: () => mockDb,
    deliverEmail: async () => ({ sent: false, skipped: true }),
    gaDispatchPurchase: (args) => dispatchGa4OrderPurchase({ ...args, fetchImpl: fakeFetch }),
    gaDispatchRefund: (args) => dispatchGa4OrderRefund({ ...args, fetchImpl: fakeFetch })
  });
  const failedBody = Buffer.from(
    JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_fail_1", order_id: "order_rzp_ga_1" } } }
    }),
    "utf8"
  );
  const failedSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(failedBody)
    .digest("hex");
  const failedHookRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/razorpay-webhook",
      headers: { "x-razorpay-signature": failedSig, "x-razorpay-event-id": "evt_ga_fail" },
      rawBody: failedBody
    }),
    failedHookRes
  );
  assert.equal(failedHookRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 0);

  // Verify-payment wins & emits exactly 1 INR purchase with zero PII
  const sig2 = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update("order_rzp_ga_1|pay_ga_1")
    .digest("hex");
  const verifyHandler2 = createVerifyPaymentHandler({
    getSupabase: () => mockDb,
    razorpayFetchPayment: async () => ({
      id: "pay_ga_1",
      order_id: "order_rzp_ga_1",
      status: "captured",
      amount: 49900,
      currency: "INR"
    }),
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
        razorpay_order_id: "order_rzp_ga_1",
        razorpay_payment_id: "pay_ga_1",
        razorpay_signature: sig2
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
  assert.equal(mpPurchase.events[0].params.currency, "INR");
  assert.equal(mpPurchase.events[0].params.value, 499);
  assert.equal(mpPurchase.events[0].params.items[0].item_id, "low-budget-starter-pack");
  assert.equal(mpPurchase.events[0].params.items[0].item_name, "Low-Budget Starter Pack");
  assert.equal(JSON.stringify(mpPurchase).includes("buyer.ga@example.com"), false);
  assert.equal(JSON.stringify(mpPurchase).includes("pay_ga_1"), false);

  // Subsequent webhook payment.captured does NOT double-send purchase
  const capBody = Buffer.from(
    JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_ga_1", order_id: "order_rzp_ga_1", amount: 49900, currency: "INR" } } }
    }),
    "utf8"
  );
  const capSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(capBody)
    .digest("hex");
  const capRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/razorpay-webhook",
      headers: { "x-razorpay-signature": capSig, "x-razorpay-event-id": "evt_ga_cap" },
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

  // Refund deduplication across refund.created webhook + admin mark-refund
  const refundBody = Buffer.from(
    JSON.stringify({
      event: "refund.created",
      payload: { refund: { entity: { id: "rfnd_1", payment_id: "pay_ga_1" } } }
    }),
    "utf8"
  );
  const refundSig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(refundBody)
    .digest("hex");
  const refundRes = makeRes();
  await webhookHandler(
    makeReq({
      method: "POST",
      url: "/api/razorpay-webhook",
      headers: { "x-razorpay-signature": refundSig, "x-razorpay-event-id": "evt_ga_rfnd" },
      rawBody: refundBody
    }),
    refundRes
  );
  assert.equal(refundRes.statusCode, 200);
  assert.equal(capturedMpBodies.length, 3);
  assert.equal(capturedMpBodies[2].body.events[0].name, "refund");
  assert.equal(capturedMpBodies[2].body.events[0].params.transaction_id, gaOrderId);

  const adminHandler = createAdminHandler({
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
    coreOrder: { id: "ord-fallback", product_id: "p1", email: "a@b.com", razorpay_order_id: "rzp", amount_paise: 100, currency: "INR", status: "created" },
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
