import crypto from "node:crypto";
import net from "node:net";
import { getEnv } from "./env.js";

export class HttpError extends Error {
  constructor(status, publicMessage) {
    super(publicMessage);
    this.name = "HttpError";
    this.status = status;
    this.publicMessage = publicMessage;
  }
}

export function applySecurityHeaders(
  res,
  {
    cacheControl = "no-store, no-cache, must-revalidate, private",
    csp = "default-src 'none'; frame-ancestors 'none'"
  } = {}
) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("Content-Security-Policy", csp);
}

function safeParseOrigin(rawUrl) {
  try {
    return rawUrl ? new URL(rawUrl).origin : "";
  } catch {
    return "";
  }
}

function safeParseHost(rawUrl) {
  try {
    return rawUrl ? new URL(rawUrl).host : "";
  } catch {
    return "";
  }
}

function getAllowedOriginsSet(req, env) {
  const allowed = new Set(env.allowedOrigins);
  const host = String(req.headers?.host || "").trim();
  if (host) {
    const isLocalHost =
      host.startsWith("localhost:") ||
      host === "localhost" ||
      host.startsWith("127.0.0.1:");
    if (isLocalHost && env.nodeEnv !== "production") {
      allowed.add(`http://${host}`);
    } else if (safeParseHost(env.siteUrl) === host) {
      allowed.add(`https://${host}`);
    }
  }
  return allowed;
}

export function parseCookies(req) {
  const rawCookie = String(req.headers?.cookie || "");
  const out = {};
  if (!rawCookie) return out;
  for (const part of rawCookie.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function logSecurityEvent(eventName, details = {}) {
  try {
    console.warn(`[security] ${eventName}`, JSON.stringify(details));
  } catch {
    console.warn(`[security] ${eventName}`);
  }
}

/**
 * Validates HTTP method, strict CORS origin allowlist, and cross-site fetch guard.
 * Returns false if the response has already been ended (OPTIONS or rejected).
 */
export function enforceHttpGuard(
  req,
  res,
  {
    methods = ["GET"],
    requireOriginMatch = true,
    requireExplicitOrigin = false,
    cacheControl = "no-store, no-cache, must-revalidate, private"
  } = {}
) {
  applySecurityHeaders(res, { cacheControl });
  const env = getEnv();
  const origin = req.headers?.origin ? String(req.headers.origin).trim() : "";
  const allowedOrigins = getAllowedOriginsSet(req, env);

  if (origin) {
    const originBlocked =
      allowedOrigins.size > 0 ? !allowedOrigins.has(origin) : env.nodeEnv === "production";
    if (originBlocked) {
      if (env.nodeEnv === "production") {
        logSecurityEvent("origin_rejected", { origin });
      }
      sendError(res, 403, "Origin not allowed.");
      return false;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", methods.join(", "));
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (req.method === "OPTIONS") {
    if (!origin || (allowedOrigins.size > 0 && !allowedOrigins.has(origin))) {
      sendError(res, 403, "Origin not allowed.");
      return false;
    }
    res.statusCode = 204;
    res.end();
    return false;
  }

  if (!methods.includes(req.method)) {
    res.setHeader("Allow", methods.join(", "));
    sendError(res, 405, "Method not allowed.");
    return false;
  }

  if (requireOriginMatch && req.method !== "GET" && req.method !== "HEAD") {
    const secFetchSite = String(req.headers?.["sec-fetch-site"] || "").toLowerCase();
    if (secFetchSite === "cross-site") {
      logSecurityEvent("cross_site_rejected", { secFetchSite });
      sendError(res, 403, "Cross-site requests are not permitted.");
      return false;
    }
    if (origin) {
      if (
        (allowedOrigins.size > 0 && !allowedOrigins.has(origin)) ||
        (allowedOrigins.size === 0 && env.nodeEnv === "production")
      ) {
        sendError(res, 403, "Origin not allowed.");
        return false;
      }
    } else {
      const referer = String(req.headers?.referer || "").trim();
      const refOrigin = safeParseOrigin(referer);
      if (refOrigin && allowedOrigins.size > 0 && !allowedOrigins.has(refOrigin)) {
        logSecurityEvent("referer_rejected", { refOrigin });
        sendError(res, 403, "Origin not allowed.");
        return false;
      }
      if (requireExplicitOrigin && secFetchSite !== "same-origin" && !refOrigin) {
        sendError(res, 403, "Missing request origin.");
        return false;
      }
    }
  }

  return true;
}

export async function readRawBody(req, maxBytes = 65536) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      throw new HttpError(413, "Request payload too large.");
    }
    return req.rawBody;
  }
  if (typeof req.rawBody === "string") {
    const buf = Buffer.from(req.rawBody, "utf8");
    if (buf.length > maxBytes) {
      throw new HttpError(413, "Request payload too large.");
    }
    return buf;
  }
  if (req.body !== undefined && typeof req.on !== "function") {
    const text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    const buf = Buffer.from(text, "utf8");
    if (buf.length > maxBytes) {
      throw new HttpError(413, "Request payload too large.");
    }
    return buf;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, "Request payload too large.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = 16384) {
  const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
  if (!contentType.split(";")[0].trim().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  let parsed;
  if (
    req.body !== undefined &&
    typeof req.body === "object" &&
    !Buffer.isBuffer(req.body) &&
    typeof req.on !== "function"
  ) {
    const size = Buffer.byteLength(JSON.stringify(req.body), "utf8");
    if (size > maxBytes) {
      throw new HttpError(413, "Request payload too large.");
    }
    parsed = req.body;
  } else {
    const raw = await readRawBody(req, maxBytes);
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "Invalid JSON payload.");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return parsed;
}

export function normalizeIpAddress(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const candidate = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  return net.isIP(candidate) ? candidate : "";
}

export function getClientIp(req, env = getEnv()) {
  if (env.trustCloudflareProxy) {
    const cfIp = normalizeIpAddress(req.headers?.["cf-connecting-ip"]);
    if (cfIp) return cfIp;
  }

  const vercelFwd = String(req.headers?.["x-vercel-forwarded-for"] || "");
  if (vercelFwd) {
    const parts = vercelFwd.split(",").map((p) => normalizeIpAddress(p)).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  const realIp = normalizeIpAddress(req.headers?.["x-real-ip"]);
  if (realIp) return realIp;

  const forwarded = String(req.headers?.["x-forwarded-for"] || "");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => normalizeIpAddress(p)).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  return normalizeIpAddress(req.socket?.remoteAddress) || "0.0.0.0";
}

export function hashIp(ip, secret) {
  const key = secret || "ephemeral-fallback-hash-key";
  return crypto.createHmac("sha256", key).update(String(ip || "0.0.0.0")).digest("hex");
}

export function maskEmail(email) {
  const [local = "", domain = ""] = String(email || "").split("@");
  if (!local || !domain) return "***";
  return `${local[0]}***@${domain}`;
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

export function sendError(res, status, publicMessage, extraHeaders = {}) {
  sendJson(res, status, { error: publicMessage }, extraHeaders);
}

export function handleRouteError(res, err, contextLabel = "api") {
  if (err instanceof HttpError) {
    return sendError(res, err.status, err.publicMessage);
  }
  const message = err?.name === "ConfigError" ? err.message : "An unexpected error occurred.";
  console.error(`[${contextLabel}]`, err?.name || "Error", err?.message || "Unknown");
  return sendError(res, 500, message);
}
