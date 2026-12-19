import crypto from "node:crypto";
import { getEnv } from "./env.js";

export function generateRawToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken || ""), "utf8").digest("hex");
}

export function buildExpiryTimestamp(days = getEnv().downloadExpiryDays) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function buildSafeDownloadFilename(productSlug, originalName) {
  const extMatch = String(originalName || "").toLowerCase().match(/\.(pdf|zip)$/);
  const ext = extMatch ? extMatch[0] : ".pdf";
  const safeBase = String(productSlug || "digital-playbook")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "digital-playbook";
  return `${safeBase}${ext}`;
}

/**
 * Inserts a new entitlement for an order if one does not already exist.
 * Returns { created: true, rawToken, expiresAt, maxDownloads } on insert,
 * or { created: false } if another concurrent path (e.g., webhook) already minted it.
 */
export async function issueEntitlementIfAbsent({ supabase, orderId, productId, env = getEnv() }) {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = buildExpiryTimestamp(env.downloadExpiryDays);
  const maxDownloads = env.downloadMaxCount;

  const { data, error } = await supabase
    .from("entitlements")
    .insert({
      order_id: orderId,
      product_id: productId,
      token_hash: tokenHash,
      expires_at: expiresAt,
      max_downloads: maxDownloads,
      download_count: 0,
      revoked: false
    })
    .select("id, expires_at, max_downloads")
    .single();

  if (error) {
    if (error.code === "23505") {
      return { created: false };
    }
    throw error;
  }

  return {
    created: true,
    entitlementId: data.id,
    rawToken,
    expiresAt: data.expires_at,
    maxDownloads: data.max_downloads
  };
}

/**
 * Replaces the token hash for an existing entitlement (used by admin resend-link).
 */
export async function rotateEntitlementToken({ supabase, orderId, extendDays, env = getEnv() }) {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const updates = {
    token_hash: tokenHash,
    revoked: false
  };
  if (extendDays) {
    updates.expires_at = buildExpiryTimestamp(extendDays);
  }

  const { data, error } = await supabase
    .from("entitlements")
    .update(updates)
    .eq("order_id", orderId)
    .select("id, expires_at, max_downloads, download_count")
    .single();

  if (error || !data) {
    throw error || new Error("Entitlement not found.");
  }

  return {
    entitlementId: data.id,
    rawToken,
    expiresAt: data.expires_at,
    maxDownloads: data.max_downloads
  };
}
