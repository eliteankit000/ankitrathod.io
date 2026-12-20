import crypto from "node:crypto";
import { getEnv } from "./env.js";

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function generateRawToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken || ""), "utf8").digest("hex");
}

export function computeEntitlementWindow(paidAtInput = null, days = getEnv().downloadExpiryDays) {
  const parsedPaidMs = paidAtInput ? new Date(paidAtInput).getTime() : Date.now();
  const paidMs = Number.isFinite(parsedPaidMs) ? parsedPaidMs : Date.now();
  const expiryDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 7;
  const expiresMs = paidMs + expiryDays * 24 * 60 * 60 * 1000;
  return {
    paidAt: new Date(paidMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString()
  };
}

export function buildExpiryTimestamp(days = getEnv().downloadExpiryDays, fromPaidAt = null) {
  return computeEntitlementWindow(fromPaidAt, days).expiresAt;
}

export function deriveEntitlementStatus(ent, nowMs = Date.now()) {
  if (!ent) return "missing";
  if (
    ent.revoked === true ||
    ent.entitlement_status === "revoked" ||
    ent.orders?.status === "refunded"
  ) {
    return "revoked";
  }
  if (ent.orders && ent.orders.status !== "paid") {
    return "inactive";
  }
  const expMs = new Date(ent.expires_at).getTime();
  if (!Number.isFinite(expMs) || nowMs >= expMs) {
    return "expired";
  }
  if (
    Number.isFinite(Number(ent.max_downloads)) &&
    Number(ent.max_downloads) > 0 &&
    Number(ent.download_count || 0) >= Number(ent.max_downloads)
  ) {
    return "exhausted";
  }
  return "active";
}

export function buildSafeDownloadFilename(productSlug, originalName) {
  const extMatch = String(originalName || "").toLowerCase().match(/\.(pdf|zip)$/);
  const ext = extMatch ? extMatch[0] : ".pdf";
  const safeBase =
    String(productSlug || "digital-playbook")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "digital-playbook";
  return `${safeBase}${ext}`;
}

export function buildCustomerProductAccessUrl(baseUrl, productSlug, rawToken) {
  const cleanBase = String(baseUrl || "https://ankitrathodio.us.ci").replace(/\/+$/, "");
  const cleanSlug = String(productSlug || "").trim();
  const encodedToken = encodeURIComponent(rawToken);
  if (cleanSlug) {
    return `${cleanBase}/products/${encodeURIComponent(cleanSlug)}#token=${encodedToken}`;
  }
  return `${cleanBase}/download#token=${encodedToken}`;
}

export function isMissingEntitlementColumnError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  return (
    code === "PGRST204" ||
    code === "42703" ||
    /paid_at|payment_reference|entitlement_status/i.test(msg)
  );
}

/**
 * Inserts a new entitlement for an order if one does not already exist.
 * Expiration is strictly derived from the verified UTC paidAt timestamp (paidAt + 7 days).
 */
export async function issueEntitlementIfAbsent({
  supabase,
  orderId,
  productId,
  paidAt = null,
  paymentReference = null,
  env = getEnv()
}) {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const window = computeEntitlementWindow(paidAt, env.downloadExpiryDays);
  const maxDownloads = env.downloadMaxCount;

  const coreRecord = {
    order_id: orderId,
    product_id: productId,
    token_hash: tokenHash,
    expires_at: window.expiresAt,
    max_downloads: maxDownloads,
    download_count: 0,
    revoked: false
  };

  const extendedRecord = {
    ...coreRecord,
    paid_at: window.paidAt,
    payment_reference: paymentReference ? String(paymentReference).slice(0, 120) : null,
    entitlement_status: "active"
  };

  let { data, error } = await supabase
    .from("entitlements")
    .insert(extendedRecord)
    .select("id, expires_at, max_downloads")
    .single();

  if (error && isMissingEntitlementColumnError(error)) {
    ({ data, error } = await supabase
      .from("entitlements")
      .insert(coreRecord)
      .select("id, expires_at, max_downloads")
      .single());
  }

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
    paidAt: window.paidAt,
    expiresAt: data.expires_at,
    paymentReference: extendedRecord.payment_reference,
    entitlementStatus: "active",
    maxDownloads: data.max_downloads
  };
}

/**
 * Replaces the token hash for an existing entitlement (used by admin resend-link and customer restore-access).
 * Never resets expiration unless extendDays is explicitly provided by an admin.
 */
export async function rotateEntitlementToken({
  supabase,
  orderId,
  extendDays = null,
  env = getEnv()
}) {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const updates = {
    token_hash: tokenHash
  };
  if (extendDays) {
    updates.expires_at = buildExpiryTimestamp(extendDays);
    updates.revoked = false;
  }

  let query = supabase
    .from("entitlements")
    .update(extendDays ? { ...updates, entitlement_status: "active" } : updates)
    .eq("order_id", orderId)
    .select("id, expires_at, max_downloads, download_count, revoked")
    .single();

  let { data, error } = await query;
  if (error && isMissingEntitlementColumnError(error)) {
    ({ data, error } = await supabase
      .from("entitlements")
      .update(updates)
      .eq("order_id", orderId)
      .select("id, expires_at, max_downloads, download_count, revoked")
      .single());
  }

  if (error || !data) {
    throw error || new Error("Entitlement not found.");
  }

  return {
    entitlementId: data.id,
    rawToken,
    expiresAt: data.expires_at,
    maxDownloads: data.max_downloads,
    downloadCount: data.download_count,
    revoked: Boolean(data.revoked)
  };
}
