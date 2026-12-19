import crypto from "node:crypto";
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
  { cacheControl = "no-store, no-cache, must-revalidate, private" } = {}
) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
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
    } else if (env.siteUrl && new URL(env.siteUrl).host === host) {
      allowed.add(`https://${host}`);
    }
  }
  return allowed;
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
    cacheControl = "no-store, no-cache, must-revalidate, private"
  } = {}
) {
  applySecurityHeaders(res, { cacheControl });
  const env = getEnv();
  const origin = req.headers?.origin ? String(req.headers.origin).trim() : "";
  const allowedOrigins = getAllowedOriginsSet(req, env);

  if (origin) {
    if (allowedOrigins.size > 0 && !allowedOrigins.has(origin)) {
      if (env.nodeEnv === "production") {
        console.warn("[http-guard] origin rejected", { origin });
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
      sendError(res, 403, "Cross-site requests are not permitted.");
      return false;
    }
    if (origin && allowedOrigins.size > 0 && !allowedOrigins.has(origin)) {
      sendError(res, 403, "Origin not allowed.");
      return false;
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
  if (req.body !== undefined && typeof req.body === "object" && !Buffer.isBuffer(req.body) && typeof req.on !== "function") {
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

export function getClientIp(req) {
  const realIp = req.headers?.["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "0.0.0.0";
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
  return sendError(res, err?.name === "ConfigError" ? 500 : 500, message);
}
