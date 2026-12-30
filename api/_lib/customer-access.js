import crypto from "node:crypto";
import { ConfigError, getEnv } from "./env.js";
import { parseCookies } from "./http.js";

const ACCESS_MAX_ENTRIES = 16;
const EXPIRED_DISPLAY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const CHECKOUT_COOKIE_TTL_SEC = 60 * 60;

function timingSafeEqualUtf8(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getCustomerSigningKey(env = getEnv(), purpose = "ar-customer-access-v1") {
  const baseSecret =
    env.customerAccessSecret || env.ipHashSecret || env.adminGateSecret || "";
  if (!baseSecret || baseSecret.length < 16) {
    if (env.nodeEnv === "production") {
      throw new ConfigError("Missing required server secret for customer access cookies.");
    }
    return crypto
      .createHmac("sha256", "dev-only-customer-access-secret")
      .update(purpose, "utf8")
      .digest();
  }
  return crypto.createHmac("sha256", baseSecret).update(purpose, "utf8").digest();
}

function signToken(payloadObj, key) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", key).update(payloadB64, "utf8").digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

function verifyToken(rawToken, key) {
  if (typeof rawToken !== "string" || !rawToken) return null;
  const parts = rawToken.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  const expectedSig = crypto
    .createHmac("sha256", key)
    .update(payloadB64, "utf8")
    .digest("base64url");
  if (!timingSafeEqualUtf8(expectedSig, sigB64)) return null;
  try {
    return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function isSecureCookieRequest(req, env = getEnv()) {
  const proto = String(req.headers?.["x-forwarded-proto"] || "").toLowerCase();
  const host = String(req.headers?.host || "").trim().toLowerCase();
  const isLocalHttp =
    (host === "localhost" ||
      host.startsWith("localhost:") ||
      host === "127.0.0.1" ||
      host.startsWith("127.0.0.1:") ||
      host === "[::1]" ||
      host.startsWith("[::1]:")) &&
    proto !== "https" &&
    !req.socket?.encrypted;
  if (isLocalHttp) {
    return false;
  }
  return env.siteUrl.startsWith("https://") || proto === "https" || env.nodeEnv === "production";
}

export function getCustomerCookieNames(req, env = getEnv()) {
  const secure = isSecureCookieRequest(req, env);
  return {
    secure,
    accessCookie: secure ? "__Host-ar_access" : "ar_access",
    checkoutCookie: secure ? "__Host-ar_checkout" : "ar_checkout"
  };
}

function serializeCookie(name, value, { maxAgeSec, secure }) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function appendSetCookieHeader(res, cookieValue) {
  if (!res || !cookieValue) return;
  const existing = res.getHeader?.("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", [cookieValue]);
    return;
  }
  const list = Array.isArray(existing) ? existing : [String(existing)];
  res.setHeader("Set-Cookie", [...list, cookieValue]);
}

export function readVerifiedAccessEntries(req, env = getEnv(), nowMs = Date.now()) {
  const cookies = parseCookies(req);
  const { accessCookie } = getCustomerCookieNames(req, env);
  const raw = cookies[accessCookie] || cookies.ar_access || cookies["__Host-ar_access"];
  if (!raw) return [];

  const key = getCustomerSigningKey(env, "ar-customer-access-v1");
  const parsed = verifyToken(raw, key);
  if (!parsed || !Array.isArray(parsed.e)) return [];

  const out = [];
  for (const item of parsed.e) {
    if (!item || typeof item.eid !== "string" || typeof item.pid !== "string") continue;
    const expMs = Number(item.exp || 0);
    if (!Number.isFinite(expMs)) continue;
    if (nowMs - expMs > EXPIRED_DISPLAY_GRACE_MS) continue;
    out.push({
      entitlementId: item.eid,
      productId: item.pid,
      expiresAtMs: expMs
    });
  }
  return out;
}

export function setCustomerAccessCookie(res, req, entry, env = getEnv(), nowMs = Date.now()) {
  if (!entry?.entitlementId || !entry?.productId) return;
  const { secure, accessCookie } = getCustomerCookieNames(req, env);
  const existing = readVerifiedAccessEntries(req, env, nowMs);
  const expMs = Number.isFinite(Number(entry.expiresAtMs))
    ? Number(entry.expiresAtMs)
    : new Date(entry.expiresAt || Date.now() + 7 * 86_400_000).getTime();

  const merged = [
    {
      eid: String(entry.entitlementId),
      pid: String(entry.productId),
      exp: expMs
    },
    ...existing
      .filter((x) => x.productId !== entry.productId && x.entitlementId !== entry.entitlementId)
      .map((x) => ({ eid: x.entitlementId, pid: x.productId, exp: x.expiresAtMs }))
  ].slice(0, ACCESS_MAX_ENTRIES);

  const maxExpiryMs = merged.reduce(
    (max, item) => Math.max(max, Number(item.exp || 0) + EXPIRED_DISPLAY_GRACE_MS),
    nowMs + EXPIRED_DISPLAY_GRACE_MS
  );
  const maxAgeSec = Math.max(60, Math.min(30 * 24 * 60 * 60, Math.ceil((maxExpiryMs - nowMs) / 1000)));
  const key = getCustomerSigningKey(env, "ar-customer-access-v1");
  const signed = signToken({ v: 1, e: merged }, key);

  appendSetCookieHeader(res, serializeCookie(accessCookie, signed, { maxAgeSec, secure }));
}

export function setCheckoutBindingCookie(res, req, { orderId, productId }, env = getEnv(), nowMs = Date.now()) {
  if (!orderId || !productId) return;
  const { secure, checkoutCookie } = getCustomerCookieNames(req, env);
  const key = getCustomerSigningKey(env, "ar-checkout-bind-v1");
  const signed = signToken(
    {
      v: 1,
      oid: String(orderId),
      pid: String(productId),
      exp: nowMs + CHECKOUT_COOKIE_TTL_SEC * 1000
    },
    key
  );
  appendSetCookieHeader(
    res,
    serializeCookie(checkoutCookie, signed, { maxAgeSec: CHECKOUT_COOKIE_TTL_SEC, secure })
  );
}

export function clearCheckoutBindingCookie(res, req, env = getEnv()) {
  const { secure, checkoutCookie } = getCustomerCookieNames(req, env);
  appendSetCookieHeader(res, serializeCookie(checkoutCookie, "", { maxAgeSec: 0, secure }));
}

export function hasVerifiedCheckoutBinding(req, orderId, env = getEnv(), nowMs = Date.now()) {
  if (!orderId) return false;
  const cookies = parseCookies(req);
  const { checkoutCookie } = getCustomerCookieNames(req, env);
  const raw = cookies[checkoutCookie] || cookies.ar_checkout || cookies["__Host-ar_checkout"];
  if (!raw) return false;
  const key = getCustomerSigningKey(env, "ar-checkout-bind-v1");
  const parsed = verifyToken(raw, key);
  if (!parsed || parsed.oid !== orderId) return false;
  return Number(parsed.exp || 0) > nowMs;
}
