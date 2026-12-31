import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { getEnv } from "./env.js";
import { getClientIp, hashIp, logSecurityEvent, sendError } from "./http.js";

const ROUTE_LIMITS = {
  "create-order": { limit: 10, window: "10 m", windowMs: 10 * 60 * 1000 },
  "create-order-email": { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  "verify-payment": { limit: 20, window: "10 m", windowMs: 10 * 60 * 1000 },
  "claim-free": { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  "claim-free-email": { limit: 3, window: "10 m", windowMs: 10 * 60 * 1000 },
  subscribe: { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  "subscribe-email": { limit: 3, window: "10 m", windowMs: 10 * 60 * 1000 },
  download: { limit: 30, window: "10 m", windowMs: 10 * 60 * 1000 },
  "download-status": { limit: 60, window: "1 m", windowMs: 60 * 1000 },
  "download-redeem": { limit: 20, window: "10 m", windowMs: 10 * 60 * 1000 },
  "restore-access": { limit: 5, window: "10 m", windowMs: 10 * 60 * 1000 },
  "restore-access-email": { limit: 3, window: "10 m", windowMs: 10 * 60 * 1000 },
  products: { limit: 120, window: "1 m", windowMs: 60 * 1000 },
  config: { limit: 120, window: "1 m", windowMs: 60 * 1000 },
  health: { limit: 60, window: "1 m", windowMs: 60 * 1000 },
  admin: { limit: 60, window: "1 m", windowMs: 60 * 1000 },
  "admin-portal": { limit: 60, window: "1 m", windowMs: 60 * 1000 },
  "admin-gate-request": { limit: 3, window: "15 m", windowMs: 15 * 60 * 1000 },
  "admin-gate-verify": { limit: 5, window: "15 m", windowMs: 15 * 60 * 1000 }
};

const FAIL_CLOSED_IN_PROD = new Set(["admin-gate-request", "admin-gate-verify"]);

const memoryBuckets = new Map();
const limitersCache = new Map();
let warnedMissingRedis = false;

function checkMemoryRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (memoryBuckets.get(key) || []).filter((ts) => ts > cutoff);

  if (timestamps.length >= limit) {
    const oldest = timestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    memoryBuckets.set(key, timestamps);
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  timestamps.push(now);
  memoryBuckets.set(key, timestamps);

  if (memoryBuckets.size > 5000) {
    for (const [bucketKey, list] of memoryBuckets.entries()) {
      if (list.length === 0 || list[list.length - 1] < cutoff) {
        memoryBuckets.delete(bucketKey);
      }
    }
  }

  return { allowed: true, remaining: Math.max(0, limit - timestamps.length), retryAfterSec: 0 };
}

function getUpstashLimiter(routeName, env) {
  const spec = ROUTE_LIMITS[routeName] || ROUTE_LIMITS.products;
  const cacheKey = `${env.upstashUrl}:${routeName}`;
  if (limitersCache.has(cacheKey)) {
    return limitersCache.get(cacheKey);
  }
  const redis = new Redis({ url: env.upstashUrl, token: env.upstashToken });
  const ratelimit = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(spec.limit, spec.window),
    prefix: `rl:${routeName}`
  });
  limitersCache.set(cacheKey, ratelimit);
  return ratelimit;
}

async function consumeRateLimit(routeName, identifier, env) {
  const spec = ROUTE_LIMITS[routeName] || ROUTE_LIMITS.products;
  const failClosed = env.nodeEnv === "production" && FAIL_CLOSED_IN_PROD.has(routeName);
  if (env.upstashUrl && env.upstashToken) {
    try {
      const limiter = getUpstashLimiter(routeName, env);
      const outcome = await limiter.limit(identifier);
      const retryAfterSec = outcome.success
        ? 0
        : Math.max(1, Math.ceil((outcome.reset - Date.now()) / 1000));
      return {
        allowed: outcome.success,
        remaining: outcome.remaining,
        retryAfterSec
      };
    } catch (err) {
      if (failClosed) {
        console.error("[ratelimit] Upstash error on fail-closed route:", routeName, err?.message || "Unknown");
        return { allowed: false, unavailable: true, remaining: 0, retryAfterSec: 60 };
      }
      console.error("[ratelimit] Upstash error, falling back to memory:", err?.message || "Unknown");
      return checkMemoryRateLimit(`${routeName}:${identifier}`, spec.limit, spec.windowMs);
    }
  }

  if (failClosed) {
    console.error("[ratelimit] UPSTASH_REDIS_REST_URL/TOKEN unset on fail-closed route:", routeName);
    return { allowed: false, unavailable: true, remaining: 0, retryAfterSec: 60 };
  }

  if (env.nodeEnv === "production" && !warnedMissingRedis) {
    warnedMissingRedis = true;
    console.warn("[ratelimit] UPSTASH_REDIS_REST_URL/TOKEN unset in production; using memory fallback.");
  }
  return checkMemoryRateLimit(`${routeName}:${identifier}`, spec.limit, spec.windowMs);
}

export async function enforceRateLimit(req, res, routeName, extraKey = "") {
  const env = getEnv();
  const ipHash = hashIp(getClientIp(req, env), env.ipHashSecret);
  const identifier = extraKey ? `${ipHash}:${extraKey}` : ipHash;
  const result = await consumeRateLimit(routeName, identifier, env);

  if (result.unavailable) {
    logSecurityEvent("rate_limit_unavailable", { routeName });
    res.setHeader("Retry-After", String(result.retryAfterSec));
    sendError(res, 503, "Security rate limiter is temporarily unavailable. Please try again shortly.");
    return false;
  }

  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  if (!result.allowed) {
    logSecurityEvent("rate_limit_exceeded", { routeName, ipHashPrefix: ipHash.slice(0, 12) });
    res.setHeader("Retry-After", String(result.retryAfterSec));
    sendError(res, 429, "Too many requests. Please try again in a few minutes.");
    return false;
  }

  return true;
}

export async function enforceIdentifierRateLimit(req, res, routeName, rawIdentifier) {
  const clean = String(rawIdentifier || "").trim().toLowerCase();
  if (!clean) return true;
  const env = getEnv();
  const idHash = hashIp(clean, env.ipHashSecret);
  const result = await consumeRateLimit(routeName, idHash, env);

  if (!result.allowed) {
    logSecurityEvent("identifier_rate_limit_exceeded", { routeName, idHashPrefix: idHash.slice(0, 12) });
    res.setHeader("Retry-After", String(result.retryAfterSec));
    sendError(res, 429, "Too many requests for this email. Please wait a few minutes.");
    return false;
  }

  return true;
}

export function __resetMemoryRateLimitForTests() {
  memoryBuckets.clear();
}
