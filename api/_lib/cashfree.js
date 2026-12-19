import crypto from "node:crypto";
import { getEnv, requireEnvValue } from "./env.js";

const DEFAULT_API_VERSION = "2025-01-01";
const WEBHOOK_MAX_AGE_SECONDS = 86400; // 24 hours (covers Cashfree automatic retry backoff)
const WEBHOOK_MAX_FUTURE_SECONDS = 300;

export function getCashfreeMode(env = getEnv()) {
  return env.cashfreeEnv === "production" ? "production" : "sandbox";
}

export function getCashfreeBaseUrl(env = getEnv()) {
  return getCashfreeMode(env) === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
}

export function paiseToRupees(amountPaise) {
  const num = Number(amountPaise || 0);
  return Number((num / 100).toFixed(2));
}

export function rupeesToPaise(amountRupees) {
  const num = Number(amountRupees);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

export function timingSafeEqualBase64(sigA, sigB) {
  if (typeof sigA !== "string" || typeof sigB !== "string") return false;
  const aClean = sigA.trim();
  const bClean = sigB.trim();
  if (!aClean || !bClean || aClean.length !== bClean.length) return false;
  const bufA = Buffer.from(aClean, "utf8");
  const bufB = Buffer.from(bClean, "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidWebhookTimestamp(
  timestamp,
  {
    maxAgeSeconds = WEBHOOK_MAX_AGE_SECONDS,
    maxFutureSeconds = WEBHOOK_MAX_FUTURE_SECONDS,
    nowMs = Date.now()
  } = {}
) {
  const tsStr = String(timestamp || "").trim();
  if (!/^\d{10,16}$/.test(tsStr)) return false;
  const parsed = Number(tsStr);
  if (!Number.isFinite(parsed) || parsed <= 0) return false;
  const tsMs = tsStr.length <= 10 ? parsed * 1000 : parsed;
  if (tsMs - nowMs > maxFutureSeconds * 1000) return false;
  if (maxAgeSeconds > 0 && nowMs - tsMs > maxAgeSeconds * 1000) return false;
  return true;
}

/**
 * Verifies Cashfree webhook signature:
 * HMAC-SHA256(x-webhook-timestamp + rawBodyUtf8, CASHFREE_SECRET_KEY) in Base64.
 */
export function verifyCashfreeWebhookSignature({
  rawBodyBuffer,
  signature,
  timestamp,
  secretKey,
  maxAgeSeconds = WEBHOOK_MAX_AGE_SECONDS,
  nowMs = Date.now()
}) {
  if (!Buffer.isBuffer(rawBodyBuffer) && typeof rawBodyBuffer !== "string") return false;
  const sigClean = String(signature || "").trim();
  const tsClean = String(timestamp || "").trim();
  if (!sigClean || !tsClean || !secretKey) return false;
  if (!isValidWebhookTimestamp(tsClean, { maxAgeSeconds, nowMs })) return false;

  const rawText = Buffer.isBuffer(rawBodyBuffer) ? rawBodyBuffer.toString("utf8") : rawBodyBuffer;
  const expected = crypto
    .createHmac("sha256", secretKey)
    .update(`${tsClean}${rawText}`, "utf8")
    .digest("base64");

  return timingSafeEqualBase64(expected, sigClean);
}

function cashfreeHeaders(env) {
  const appId = requireEnvValue(env.cashfreeAppId, "CASHFREE_APP_ID");
  const secretKey = requireEnvValue(env.cashfreeSecretKey, "CASHFREE_SECRET_KEY");
  const apiVersion = env.cashfreeApiVersion || DEFAULT_API_VERSION;

  return {
    "x-client-id": appId,
    "x-client-secret": secretKey,
    "x-api-version": apiVersion,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
}

export async function createCashfreeOrder(
  {
    orderId,
    amountPaise,
    currency = "INR",
    customerId,
    customerEmail,
    customerPhone,
    returnUrl,
    notifyUrl,
    orderNote,
    orderTags
  },
  env = getEnv(),
  fetchImpl = fetch
) {
  const baseUrl = getCashfreeBaseUrl(env);
  const payload = {
    order_id: String(orderId),
    order_amount: paiseToRupees(amountPaise),
    order_currency: String(currency || "INR").toUpperCase(),
    customer_details: {
      customer_id: String(customerId),
      customer_email: String(customerEmail),
      customer_phone: String(customerPhone)
    }
  };

  if (returnUrl || notifyUrl) {
    payload.order_meta = {
      ...(returnUrl ? { return_url: returnUrl } : {}),
      ...(notifyUrl ? { notify_url: notifyUrl } : {})
    };
  }
  if (orderNote) {
    payload.order_note = String(orderNote).slice(0, 250);
  }
  if (orderTags && typeof orderTags === "object") {
    payload.order_tags = orderTags;
  }

  const response = await fetchImpl(`${baseUrl}/orders`, {
    method: "POST",
    headers: cashfreeHeaders(env),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Cashfree order creation failed (${response.status}): ${errBody.slice(0, 180)}`);
  }

  const data = await response.json();
  if (!data?.order_id || !data?.payment_session_id) {
    throw new Error("Cashfree order creation returned an incomplete response.");
  }
  return data;
}

export async function fetchCashfreeOrder(orderId, env = getEnv(), fetchImpl = fetch) {
  const safeId = encodeURIComponent(String(orderId || "").trim());
  const baseUrl = getCashfreeBaseUrl(env);
  const response = await fetchImpl(`${baseUrl}/orders/${safeId}`, {
    method: "GET",
    headers: cashfreeHeaders(env),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Cashfree order lookup failed (${response.status}): ${errBody.slice(0, 180)}`);
  }

  return response.json();
}

export async function fetchCashfreeOrderPayments(orderId, env = getEnv(), fetchImpl = fetch) {
  const safeId = encodeURIComponent(String(orderId || "").trim());
  const baseUrl = getCashfreeBaseUrl(env);
  const response = await fetchImpl(`${baseUrl}/orders/${safeId}/payments`, {
    method: "GET",
    headers: cashfreeHeaders(env),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Cashfree payment lookup failed (${response.status}): ${errBody.slice(0, 180)}`);
  }

  const data = await response.json();
  return Array.isArray(data) ? data : [];
}
