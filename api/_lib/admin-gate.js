import crypto from "node:crypto";
import { Redis } from "@upstash/redis";
import { getEnv } from "./env.js";
import { getClientIp, HttpError, logSecurityEvent, parseCookies } from "./http.js";
import { getServiceSupabase } from "./supabase.js";

const JWKS_CACHE = new Map();
const JWKS_TTL_MS = 60 * 60 * 1000;
const MEMORY_USED_NONCES = new Map();

function timingSafeEqualUtf8(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function signPayload(payloadObj, secret) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", secret).update(payloadB64, "utf8").digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

function verifySignedPayload(token, secret) {
  if (typeof token !== "string" || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  const expectedSig = crypto
    .createHmac("sha256", secret)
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

export function getGateCookieNames(req, env = getEnv()) {
  const secure = isSecureCookieRequest(req, env);
  return {
    secure,
    gateCookie: secure ? "__Host-ar_admin_gate" : "ar_admin_gate",
    challengeCookie: secure ? "__Host-ar_admin_chal" : "ar_admin_chal"
  };
}

export function serializeGateCookie(name, value, { maxAgeSec, secure }) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function isAllowedOwnerEmail(email, env = getEnv()) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized || !Array.isArray(env.adminOwnerEmails) || env.adminOwnerEmails.length === 0) {
    return false;
  }
  const targetHash = sha256Hex(normalized);
  let matched = false;
  for (const allowed of env.adminOwnerEmails) {
    if (timingSafeEqualUtf8(targetHash, sha256Hex(allowed))) {
      matched = true;
    }
  }
  return matched;
}

export function checkAdminIpAllowlist(req, env = getEnv()) {
  if (!Array.isArray(env.adminAllowedIps) || env.adminAllowedIps.length === 0) {
    return true;
  }
  const clientIp = getClientIp(req, env);
  return env.adminAllowedIps.includes(clientIp);
}

export function isGateModeConfigured(env = getEnv()) {
  if (!Array.isArray(env.adminOwnerEmails) || env.adminOwnerEmails.length === 0) {
    return false;
  }
  if (env.adminGateMode === "otp") {
    return env.adminGateSecret.length >= 16;
  }
  if (env.adminGateMode === "cloudflare") {
    return Boolean(env.cfAccessTeamDomain && env.cfAccessAud);
  }
  if (env.adminGateMode === "cloudflare+otp") {
    return Boolean(
      env.cfAccessTeamDomain && env.cfAccessAud && env.adminGateSecret.length >= 16
    );
  }
  return false;
}

async function fetchCloudflareJwks(teamDomain, { fetchImpl = fetch, forceRefresh = false } = {}) {
  const now = Date.now();
  const cached = JWKS_CACHE.get(teamDomain);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.keys;
  }
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const resp = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000)
  });
  if (!resp.ok) {
    throw new Error(`Cloudflare Access JWKS fetch failed (${resp.status}).`);
  }
  const data = await resp.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  JWKS_CACHE.set(teamDomain, { keys, expiresAt: now + JWKS_TTL_MS });
  return keys;
}

export function __clearCloudflareJwksCacheForTests() {
  JWKS_CACHE.clear();
  MEMORY_USED_NONCES.clear();
}

export async function verifyCloudflareAccessJwt(
  req,
  env = getEnv(),
  { fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  const jwt = String(req.headers?.["cf-access-jwt-assertion"] || "").trim();
  if (!jwt) {
    return { ok: false, reason: "cf_missing_jwt" };
  }
  const parts = jwt.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "cf_malformed_jwt" };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "cf_invalid_json" };
  }

  if (header?.alg !== "RS256" || !header?.kid) {
    return { ok: false, reason: "cf_invalid_alg" };
  }

  const expectedIssuer = `https://${env.cfAccessTeamDomain}`;
  const audValid = Array.isArray(payload?.aud)
    ? payload.aud.includes(env.cfAccessAud)
    : payload?.aud === env.cfAccessAud;

  if (
    payload?.iss !== expectedIssuer ||
    !audValid ||
    !payload?.exp ||
    Number(payload.exp) <= nowSec ||
    (payload?.nbf && Number(payload.nbf) > nowSec + 30)
  ) {
    return { ok: false, reason: "cf_invalid_claims" };
  }

  if (!isAllowedOwnerEmail(payload?.email, env)) {
    return { ok: false, reason: "cf_email_not_allowed" };
  }

  let keys = await fetchCloudflareJwks(env.cfAccessTeamDomain, { fetchImpl });
  let matchingJwk = keys.find((k) => k?.kid === header.kid);
  if (!matchingJwk) {
    keys = await fetchCloudflareJwks(env.cfAccessTeamDomain, { fetchImpl, forceRefresh: true });
    matchingJwk = keys.find((k) => k?.kid === header.kid);
  }
  if (!matchingJwk) {
    return { ok: false, reason: "cf_unknown_kid" };
  }

  try {
    const publicKey = crypto.createPublicKey({ key: matchingJwk, format: "jwk" });
    const sigValid = crypto.verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
      publicKey,
      Buffer.from(sigB64, "base64url")
    );
    if (!sigValid) {
      return { ok: false, reason: "cf_invalid_sig" };
    }
  } catch {
    return { ok: false, reason: "cf_verify_error" };
  }

  return { ok: true, email: String(payload.email).trim().toLowerCase() };
}

export function createGateSessionCookieValue({
  email,
  env = getEnv(),
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const ttlSec = env.adminGateTtlMinutes * 60;
  return signPayload(
    {
      purpose: "admin_gate",
      email: String(email).trim().toLowerCase(),
      iat: nowSec,
      exp: nowSec + ttlSec
    },
    env.adminGateSecret
  );
}

export function verifyGateCookie(req, env = getEnv(), { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const cookies = parseCookies(req);
  const { gateCookie } = getGateCookieNames(req, env);
  const token = cookies[gateCookie] || cookies.ar_admin_gate || cookies["__Host-ar_admin_gate"];
  const payload = verifySignedPayload(token, env.adminGateSecret);
  if (!payload || payload.purpose !== "admin_gate") {
    return { ok: false, reason: "gate_cookie_missing" };
  }
  if (!payload.exp || Number(payload.exp) <= nowSec) {
    return { ok: false, reason: "gate_cookie_expired" };
  }
  if (!isAllowedOwnerEmail(payload.email, env)) {
    return { ok: false, reason: "gate_email_not_allowed" };
  }
  return { ok: true, email: String(payload.email).trim().toLowerCase() };
}

export function createOtpChallenge({
  email,
  env = getEnv(),
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const normalized = String(email).trim().toLowerCase();
  const otp = String(crypto.randomInt(100000, 1000000));
  const nonce = crypto.randomBytes(16).toString("base64url");
  const emailHash = sha256Hex(normalized);
  const otpHmac = crypto
    .createHmac("sha256", env.adminGateSecret)
    .update(`otp:${nonce}:${emailHash}:${otp}`, "utf8")
    .digest("hex");

  const cookieValue = signPayload(
    {
      purpose: "admin_chal",
      nonce,
      emailHash,
      otpHmac,
      exp: nowSec + 300
    },
    env.adminGateSecret
  );

  return { otp, nonce, cookieValue, expiresInSec: 300 };
}

export function verifyOtpSubmission({
  req,
  submittedCode,
  env = getEnv(),
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const cleanCode = String(submittedCode || "").replace(/\s+/g, "");
  if (!/^[0-9]{6}$/.test(cleanCode)) {
    return { ok: false, reason: "invalid_code_format" };
  }

  const cookies = parseCookies(req);
  const { challengeCookie } = getGateCookieNames(req, env);
  const token =
    cookies[challengeCookie] || cookies.ar_admin_chal || cookies["__Host-ar_admin_chal"];
  const challenge = verifySignedPayload(token, env.adminGateSecret);
  if (!challenge || challenge.purpose !== "admin_chal") {
    return { ok: false, reason: "challenge_missing" };
  }
  if (!challenge.exp || Number(challenge.exp) <= nowSec) {
    return { ok: false, reason: "challenge_expired" };
  }

  const expectedHmac = crypto
    .createHmac("sha256", env.adminGateSecret)
    .update(`otp:${challenge.nonce}:${challenge.emailHash}:${cleanCode}`, "utf8")
    .digest("hex");

  if (!timingSafeEqualUtf8(expectedHmac, challenge.otpHmac)) {
    return { ok: false, reason: "otp_mismatch" };
  }

  const matchedEmail = env.adminOwnerEmails.find(
    (allowed) => sha256Hex(allowed) === challenge.emailHash
  );
  if (!matchedEmail) {
    return { ok: false, reason: "owner_mismatch" };
  }

  return { ok: true, nonce: challenge.nonce, email: matchedEmail };
}

export function verifyRecoverySubmission({ email, recoveryKey, env = getEnv() }) {
  if (!env.adminGateRecoveryKey || env.adminGateRecoveryKey.length < 16) {
    return { ok: false, reason: "recovery_unconfigured" };
  }
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanKey = String(recoveryKey || "").trim();
  if (!cleanEmail || !cleanKey) {
    return { ok: false, reason: "recovery_invalid" };
  }
  const emailOk = isAllowedOwnerEmail(cleanEmail, env);
  const keyOk = timingSafeEqualUtf8(sha256Hex(cleanKey), sha256Hex(env.adminGateRecoveryKey));
  if (!emailOk || !keyOk) {
    return { ok: false, reason: "recovery_mismatch" };
  }
  return { ok: true, email: cleanEmail };
}

export async function consumeChallengeNonceOnce({
  nonce,
  env = getEnv(),
  getSupabase = getServiceSupabase
}) {
  const cleanNonce = String(nonce || "").trim();
  if (!cleanNonce) return false;
  const key = `gate_chal_${cleanNonce}`;

  if (env.upstashUrl && env.upstashToken) {
    try {
      const redis = new Redis({ url: env.upstashUrl, token: env.upstashToken });
      const res = await redis.set(key, "1", { nx: true, ex: 360 });
      return res === "OK";
    } catch {
      // Fall through to Supabase single-use lock
    }
  }

  if (env.supabaseUrl && env.supabaseServiceRoleKey) {
    try {
      const supabase = getSupabase(env);
      const { error } = await supabase.from("webhook_events").insert({
        event_id: key,
        type: "admin_gate_otp"
      });
      if (!error) return true;
      if (error.code === "23505") return false;
    } catch {
      // Fall through to memory lock only if DB unreachable in tests
    }
  }

  if (MEMORY_USED_NONCES.has(key)) return false;
  MEMORY_USED_NONCES.set(key, Date.now());
  return true;
}

export async function verifyAdminGateRequest(
  req,
  env = getEnv(),
  { fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  if (!isGateModeConfigured(env)) {
    return { ok: false, status: 503, mode: env.adminGateMode, reason: "not_configured" };
  }

  if (!checkAdminIpAllowlist(req, env)) {
    return { ok: false, status: 403, mode: env.adminGateMode, reason: "ip_blocked" };
  }

  let cfEmail = null;
  if (env.adminGateMode === "cloudflare" || env.adminGateMode === "cloudflare+otp") {
    const cfRes = await verifyCloudflareAccessJwt(req, env, { fetchImpl, nowSec });
    if (!cfRes.ok) {
      return { ok: false, status: 403, mode: env.adminGateMode, reason: cfRes.reason };
    }
    cfEmail = cfRes.email;
  }

  if (env.adminGateMode === "otp" || env.adminGateMode === "cloudflare+otp") {
    const otpRes = verifyGateCookie(req, env, { nowSec });
    if (!otpRes.ok) {
      return { ok: false, status: 401, mode: env.adminGateMode, reason: otpRes.reason };
    }
    if (cfEmail && otpRes.email !== cfEmail) {
      return { ok: false, status: 403, mode: env.adminGateMode, reason: "identity_mismatch" };
    }
    return { ok: true, mode: env.adminGateMode, email: otpRes.email };
  }

  return { ok: true, mode: env.adminGateMode, email: cfEmail };
}

export async function requireAdminGate(req, env = getEnv(), opts = {}) {
  const gate = await verifyAdminGateRequest(req, env, opts);
  if (!gate.ok) {
    logSecurityEvent("admin_gate_blocked", {
      mode: gate.mode,
      reason: gate.reason,
      status: gate.status
    });
    const message =
      gate.status === 503
        ? "Admin access gate is not configured."
        : gate.status === 403
        ? "Access denied."
        : "Owner verification required.";
    throw new HttpError(gate.status, message);
  }
  return gate;
}
