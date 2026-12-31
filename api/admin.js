import crypto from "node:crypto";
import { z } from "zod";
import { requireAdminGate } from "./_lib/admin-gate.js";
import { getEnv } from "./_lib/env.js";
import { sendDownloadEmail } from "./_lib/email.js";
import {
  buildCustomerProductAccessUrl,
  deriveEntitlementStatus,
  isMissingEntitlementColumnError,
  rotateEntitlementToken
} from "./_lib/entitlements.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  logSecurityEvent,
  maskEmail,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { dispatchGa4OrderRefund } from "./_lib/ga4.js";
import { requireAdminSession } from "./_lib/supabase.js";
import {
  adminProductInputSchema,
  buildPublicThumbnailUrl,
  detectImageMagicBytes,
  detectMagicBytes,
  formatZodError,
  isMissingBuyButtonColumnError,
  isMissingThumbnailColumnError,
  MAX_THUMBNAIL_BYTES,
  THUMBNAIL_UUID_PATH_RE,
  uuidSchema,
  validateThumbnailMetadata,
  validateUploadMetadata
} from "./_lib/validation.js";
import { validateBuyButtonSelection } from "../public/assets/buy-buttons.js";

const STORAGE_UUID_PATH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|zip)$/;

const prepareUploadSchema = z.object({
  product_id: uuidSchema,
  original_name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().min(1).max(100),
  size_bytes: z.number().int().positive()
});

const finalizeUploadSchema = z.object({
  product_id: uuidSchema,
  storage_path: z.string().trim().regex(STORAGE_UUID_PATH_RE, "Invalid storage path."),
  original_name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().min(1).max(100),
  size_bytes: z.number().int().positive()
});

const prepareThumbnailSchema = prepareUploadSchema;

const finalizeThumbnailSchema = z.object({
  product_id: uuidSchema,
  storage_path: z.string().trim().regex(THUMBNAIL_UUID_PATH_RE, "Invalid thumbnail storage path."),
  original_name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().min(1).max(100),
  size_bytes: z.number().int().positive()
});

const removeThumbnailSchema = z.object({
  product_id: uuidSchema
});

const orderActionSchema = z.object({
  order_id: uuidSchema
});

const extendEntitlementSchema = z.object({
  order_id: uuidSchema,
  extra_days: z.number().int().min(1).max(90).default(7),
  extra_downloads: z.number().int().min(0).max(20).default(3),
  unrevoke: z.boolean().optional().default(true)
});

const deleteProductSchema = z.object({
  product_id: uuidSchema
});

function extractAction(req) {
  if (req.query?.action !== undefined) {
    return Array.isArray(req.query.action) ? req.query.action[0] : req.query.action;
  }
  try {
    const u = new URL(req.url || "", "http://localhost");
    return u.searchParams.get("action") || "";
  } catch {
    return "";
  }
}

function extractQueryParam(req, key) {
  if (req.query?.[key] !== undefined) {
    return Array.isArray(req.query[key]) ? req.query[key][0] : req.query[key];
  }
  try {
    const u = new URL(req.url || "", "http://localhost");
    return u.searchParams.get(key) || "";
  } catch {
    return "";
  }
}

async function writeAuditLog(supabase, actorId, action, entity, entityId, metadata = {}) {
  const { error } = await supabase.from("audit_log").insert({
    actor: actorId,
    action,
    entity,
    entity_id: String(entityId),
    metadata
  });
  if (error) {
    console.error("[admin-audit] failed to record audit entry:", error.message || "Unknown");
  }
}

/**
 * Streams an object from Storage via signed URL, checks first bytes for %PDF- or PK magic bytes,
 * verifies exact byte length <= maxBytes, and computes SHA-256 without buffering 100 MB in RAM.
 */
export async function inspectUploadedObjectStream(
  readableStream,
  expectedKind,
  maxBytes,
  detectFn = detectMagicBytes
) {
  const hash = crypto.createHash("sha256");
  const headChunks = [];
  let headLength = 0;
  let totalBytes = 0;

  for await (const chunk of readableStream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      return { valid: false, error: "Uploaded file exceeds maximum allowed size." };
    }
    if (headLength < 16) {
      const slice = buf.subarray(0, 16 - headLength);
      headChunks.push(slice);
      headLength += slice.length;
    }
    hash.update(buf);
  }

  if (totalBytes <= 0) {
    return { valid: false, error: "Uploaded file is empty." };
  }

  const head = Buffer.concat(headChunks);
  const detected = detectFn(head);
  if (!detected || detected !== expectedKind) {
    return {
      valid: false,
      error: `File content magic bytes do not match ${expectedKind.toUpperCase()} format.`
    };
  }

  return {
    valid: true,
    sizeBytes: totalBytes,
    sha256: hash.digest("hex")
  };
}

async function archiveProductRecord({ supabase, userId, product, orderCount, entitlementCount }) {
  if (product.status === "archived") {
    return {
      ok: true,
      mode: "archived",
      archived: true,
      already_archived: true,
      product_id: product.id,
      order_count: orderCount,
      entitlement_count: entitlementCount,
      message: `"${product.name}" is already archived. Orders and paid customer downloads remain intact.`
    };
  }

  const { error: archErr } = await supabase
    .from("products")
    .update({ status: "archived", archived_at: new Date().toISOString() })
    .eq("id", product.id);

  if (archErr) {
    if (archErr.code === "23514") {
      throw new HttpError(
        409,
        "Database archive migration (202612190003_archive_products.sql) is required before archiving products with orders."
      );
    }
    throw archErr;
  }

  await writeAuditLog(supabase, userId, "archive_product", "product", product.id, {
    slug: product.slug,
    order_count: orderCount,
    entitlement_count: entitlementCount
  });

  return {
    ok: true,
    mode: "archived",
    archived: true,
    product_id: product.id,
    order_count: orderCount,
    entitlement_count: entitlementCount,
    message: `Archived "${product.name}" (${orderCount} order record${orderCount === 1 ? "" : "s"}, ${entitlementCount} entitlement${entitlementCount === 1 ? "" : "s"} preserved; hidden from store & new purchases).`
  };
}

export function createAdminHandler({
  verifyGate = requireAdminGate,
  authenticateAdmin = requireAdminSession,
  deliverEmail = sendDownloadEmail,
  gaDispatchRefund = dispatchGa4OrderRefund,
  fetchSignedStream = async (signedUrl) => {
    const resp = await fetch(signedUrl, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok || !resp.body) {
      throw new HttpError(400, "Could not inspect uploaded file in storage.");
    }
    return resp.body;
  }
} = {}) {
  return async function handler(req, res) {
    try {
      res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
      if (
        !enforceHttpGuard(req, res, {
          methods: ["GET", "POST"],
          requireOriginMatch: true
        })
      ) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "admin"))) {
        return;
      }

      const env = getEnv();
      await verifyGate(req, env);
      const { supabase, user } = await authenticateAdmin(req, env);
      const action = String(extractAction(req)).trim();

      if (req.method === "GET") {
        const parsePagination = (defaultLimit, maxLimit) => {
          const rawPage = Number.parseInt(String(extractQueryParam(req, "page") || "1"), 10);
          const rawLimit = Number.parseInt(
            String(extractQueryParam(req, "limit") || defaultLimit),
            10
          );
          const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
          const limit =
            Number.isFinite(rawLimit) && rawLimit > 0
              ? Math.min(rawLimit, maxLimit)
              : defaultLimit;
          const from = (page - 1) * limit;
          const to = from + limit - 1;
          return { page, limit, from, to };
        };

        if (action === "summary") {
          const [ordersRes, allPaidRes, subsRes, logsRes, productsRes] = await Promise.all([
            supabase
              .from("orders")
              .select(
                "id, product_id, email, cashfree_order_id, cashfree_payment_id, amount_paise, currency, status, created_at, paid_at, products(name, slug), entitlements(id, expires_at, max_downloads, download_count, revoked)"
              )
              .order("created_at", { ascending: false })
              .limit(100),
            supabase
              .from("orders")
              .select("amount_paise", { count: "exact" })
              .eq("status", "paid"),
            supabase.from("subscribers").select("id", { count: "exact", head: true }).is("unsubscribed_at", null),
            supabase.from("download_logs").select("id", { count: "exact", head: true }),
            supabase.from("products").select("id, status", { count: "exact" })
          ]);

          if (ordersRes.error) throw ordersRes.error;
          const orders = ordersRes.data || [];
          const hasAllPaid = !allPaidRes.error && Array.isArray(allPaidRes.data);
          const paidRows = hasAllPaid
            ? allPaidRes.data
            : orders.filter((o) => o.status === "paid");
          const paidRevenuePaise = paidRows.reduce((sum, o) => sum + Number(o.amount_paise || 0), 0);
          const totalPaidOrders = hasAllPaid && Number.isFinite(allPaidRes.count)
            ? allPaidRes.count
            : paidRows.length;

          return sendJson(res, 200, {
            stats: {
              total_paid_orders: totalPaidOrders,
              total_revenue_paise: paidRevenuePaise,
              active_subscribers: subsRes.count || 0,
              total_downloads: logsRes.count || 0,
              published_products: (productsRes.data || []).filter((p) => p.status === "published").length
            },
            orders
          });
        }

        if (action === "orders") {
          const { page, limit, from, to } = parsePagination(100, 200);
          const q = String(extractQueryParam(req, "q") || "").trim().toLowerCase().slice(0, 120);
          let query = supabase
            .from("orders")
            .select(
              "id, product_id, email, cashfree_order_id, cashfree_payment_id, amount_paise, currency, status, created_at, paid_at, products(name, slug), entitlements(id, expires_at, max_downloads, download_count, revoked)",
              { count: "exact" }
            )
            .order("created_at", { ascending: false });

          if (q) {
            const safePattern = q.replace(/[%_,()]/g, "");
            if (safePattern) {
              query = query.ilike("email", `%${safePattern}%`);
            }
          }

          query = typeof query.range === "function" ? query.range(from, to) : query.limit(limit);
          const { data, error, count } = await query;
          if (error) throw error;
          return sendJson(res, 200, {
            orders: data || [],
            pagination: { page, limit, total: Number.isFinite(count) ? count : (data || []).length }
          });
        }

        if (action === "subscribers") {
          const { page, limit, from, to } = parsePagination(1000, 2000);
          let query = supabase
            .from("subscribers")
            .select("id, email, consented_at, source, unsubscribed_at", { count: "exact" })
            .order("consented_at", { ascending: false });
          query = typeof query.range === "function" ? query.range(from, to) : query.limit(limit);
          const { data, error, count } = await query;
          if (error) throw error;
          return sendJson(res, 200, {
            subscribers: data || [],
            pagination: { page, limit, total: Number.isFinite(count) ? count : (data || []).length }
          });
        }

        if (action === "audit-log") {
          const { page, limit, from, to } = parsePagination(100, 200);
          let query = supabase
            .from("audit_log")
            .select("id, actor, action, entity, entity_id, metadata, created_at", { count: "exact" })
            .order("created_at", { ascending: false });
          query = typeof query.range === "function" ? query.range(from, to) : query.limit(limit);
          const { data, error, count } = await query;
          if (error) throw error;
          return sendJson(res, 200, {
            entries: data || [],
            pagination: { page, limit, total: Number.isFinite(count) ? count : (data || []).length }
          });
        }

        logSecurityEvent("admin_unknown_action", { action });
      throw new HttpError(400, "Unknown admin action.");
      }

      // POST actions
      const body = await readJsonBody(req, 16384);

      if (action === "save-product") {
        const parsed = adminProductInputSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }
        const input = parsed.data;
        const btnCheck = validateBuyButtonSelection(
          input.buy_button_type,
          input.buy_button_custom_text
        );
        if (!btnCheck.valid) {
          throw new HttpError(400, btnCheck.error);
        }

        const coreRecord = {
          name: input.name,
          slug: input.slug,
          category: input.category,
          label_text: input.label_text,
          description: input.description,
          price_paise: input.price_paise,
          currency: "INR",
          color: input.color,
          text_color: input.text_color,
          status: input.status,
          sort_order: input.sort_order
        };
        const fullRecord = {
          ...coreRecord,
          buy_button_type: btnCheck.buyButtonType,
          buy_button_custom_text: btnCheck.buyButtonCustomText
        };

        if (input.id) {
          const { data: existingProd, error: fetchErr } = await supabase
            .from("products")
            .select("id, status, product_files(id)")
            .eq("id", input.id)
            .maybeSingle();
          if (fetchErr) throw fetchErr;
          if (!existingProd) {
            throw new HttpError(404, "Product not found.");
          }

          const existingFiles = Array.isArray(existingProd.product_files)
            ? existingProd.product_files
            : existingProd.product_files
            ? [existingProd.product_files]
            : [];
          const hasPendingFile = Boolean(body.has_pending_file);
          if (input.status === "published" && existingFiles.length === 0 && !hasPendingFile) {
            throw new HttpError(400, "Upload a PDF or ZIP file before publishing this product.");
          }

          const updatePayload =
            existingProd.status === "archived" && input.status !== "archived"
              ? { ...fullRecord, archived_at: null }
              : fullRecord;

          let { data: updatedProd, error: updErr } = await supabase
            .from("products")
            .update(updatePayload)
            .eq("id", input.id)
            .select("id, slug, status, buy_button_type, buy_button_custom_text")
            .single();

          if (updErr && isMissingBuyButtonColumnError(updErr)) {
            if (btnCheck.buyButtonType !== "coffee") {
              throw new HttpError(
                409,
                "Database buy-button migration (202612300002_buy_button_labels.sql) is required before saving custom buy button labels."
              );
            }
            const fallbackUpdate =
              existingProd.status === "archived" && input.status !== "archived"
                ? { ...coreRecord, archived_at: null }
                : coreRecord;
            ({ data: updatedProd, error: updErr } = await supabase
              .from("products")
              .update(fallbackUpdate)
              .eq("id", input.id)
              .select("id, slug, status")
              .single());
          }
          if (updErr) {
            if (updErr.code === "23505") {
              throw new HttpError(409, "A product with this URL slug already exists.");
            }
            throw updErr;
          }

          await writeAuditLog(supabase, user.id, "update_product", "product", input.id, {
            slug: input.slug,
            status: input.status,
            buy_button_type: btnCheck.buyButtonType
          });

          return sendJson(res, 200, { ok: true, product: updatedProd });
        }

        const hasPendingFile = Boolean(body.has_pending_file);
        if (input.status === "published" && !hasPendingFile) {
          throw new HttpError(400, "Upload a PDF or ZIP file before publishing this product.");
        }

        let { data: insertedProd, error: insErr } = await supabase
          .from("products")
          .insert(fullRecord)
          .select("id, slug, status, buy_button_type, buy_button_custom_text")
          .single();

        if (insErr && isMissingBuyButtonColumnError(insErr)) {
          if (btnCheck.buyButtonType !== "coffee") {
            throw new HttpError(
              409,
              "Database buy-button migration (202612300002_buy_button_labels.sql) is required before saving custom buy button labels."
            );
          }
          ({ data: insertedProd, error: insErr } = await supabase
            .from("products")
            .insert(coreRecord)
            .select("id, slug, status")
            .single());
        }
        if (insErr) {
          if (insErr.code === "23505") {
            throw new HttpError(409, "A product with this URL slug already exists.");
          }
          throw insErr;
        }

        await writeAuditLog(supabase, user.id, "create_product", "product", insertedProd.id, {
          slug: input.slug,
          status: input.status,
          buy_button_type: btnCheck.buyButtonType
        });

        return sendJson(res, 201, { ok: true, product: insertedProd });
      }

      if (action === "prepare-upload") {
        const parsed = prepareUploadSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }
        const { product_id: productId, original_name: originalName, mime_type: mimeType, size_bytes: sizeBytes } =
          parsed.data;

        const metaCheck = validateUploadMetadata({
          filename: originalName,
          mimeType,
          sizeBytes,
          maxBytes: env.maxUploadBytes
        });
        if (!metaCheck.valid) {
          throw new HttpError(400, metaCheck.error);
        }

        const { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr) throw prodErr;
        if (!product) {
          throw new HttpError(404, "Product not found.");
        }

        const storagePath = `${crypto.randomUUID()}${metaCheck.ext}`;
        const { data: signedUpload, error: uploadErr } = await supabase.storage
          .from("product-files")
          .createSignedUploadUrl(storagePath);

        if (uploadErr || !signedUpload) {
          throw new HttpError(500, "Could not create signed upload URL.");
        }

        return sendJson(res, 200, {
          storage_path: storagePath,
          signed_url: signedUpload.signedUrl,
          token: signedUpload.token,
          max_bytes: env.maxUploadBytes
        });
      }

      if (action === "finalize-upload") {
        const parsed = finalizeUploadSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }
        const {
          product_id: productId,
          storage_path: storagePath,
          original_name: originalName,
          mime_type: mimeType,
          size_bytes: sizeBytes
        } = parsed.data;

        const metaCheck = validateUploadMetadata({
          filename: originalName,
          mimeType,
          sizeBytes,
          maxBytes: env.maxUploadBytes
        });
        if (!metaCheck.valid) {
          await supabase.storage.from("product-files").remove([storagePath]).catch(() => {});
          throw new HttpError(400, metaCheck.error);
        }

        const { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr) throw prodErr;
        if (!product) {
          await supabase.storage.from("product-files").remove([storagePath]).catch(() => {});
          throw new HttpError(404, "Product not found.");
        }

        const { data: signedRead, error: signedErr } = await supabase.storage
          .from("product-files")
          .createSignedUrl(storagePath, 60);
        if (signedErr || !signedRead?.signedUrl) {
          throw new HttpError(400, "Uploaded file not found in storage.");
        }

        let inspected;
        try {
          const stream = await fetchSignedStream(signedRead.signedUrl);
          inspected = await inspectUploadedObjectStream(stream, metaCheck.kind, env.maxUploadBytes);
        } catch (err) {
          await supabase.storage.from("product-files").remove([storagePath]).catch(() => {});
          throw err;
        }

        if (!inspected.valid) {
          await supabase.storage.from("product-files").remove([storagePath]).catch(() => {});
          throw new HttpError(400, inspected.error);
        }

        const { data: existingFile } = await supabase
          .from("product_files")
          .select("storage_path")
          .eq("product_id", productId)
          .maybeSingle();

        const safeOriginalName = originalName.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180);
        const { data: savedFile, error: upsertErr } = await supabase
          .from("product_files")
          .upsert(
            {
              product_id: productId,
              storage_path: storagePath,
              original_name: safeOriginalName,
              mime_type: mimeType.toLowerCase(),
              size_bytes: inspected.sizeBytes,
              sha256: inspected.sha256
            },
            { onConflict: "product_id" }
          )
          .select("id, product_id, original_name, mime_type, size_bytes, sha256, updated_at")
          .single();

        if (upsertErr) {
          await supabase.storage.from("product-files").remove([storagePath]).catch(() => {});
          throw upsertErr;
        }

        if (existingFile?.storage_path && existingFile.storage_path !== storagePath) {
          await supabase.storage.from("product-files").remove([existingFile.storage_path]).catch(() => {});
        }

        await writeAuditLog(supabase, user.id, "upload_file", "product", productId, {
          size_bytes: inspected.sizeBytes,
          mime_type: mimeType.toLowerCase(),
          sha256: inspected.sha256
        });

        return sendJson(res, 200, { ok: true, file: savedFile });
      }

      if (action === "prepare-thumbnail") {
        const parsed = prepareThumbnailSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }
        const {
          product_id: productId,
          original_name: originalName,
          mime_type: mimeType,
          size_bytes: sizeBytes
        } = parsed.data;

        const metaCheck = validateThumbnailMetadata({
          filename: originalName,
          mimeType,
          sizeBytes,
          maxBytes: MAX_THUMBNAIL_BYTES
        });
        if (!metaCheck.valid) {
          throw new HttpError(400, metaCheck.error);
        }

        const { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr) throw prodErr;
        if (!product) {
          throw new HttpError(404, "Product not found.");
        }

        const storagePath = `${crypto.randomUUID()}${metaCheck.ext}`;
        const { data: signedUpload, error: uploadErr } = await supabase.storage
          .from("product-covers")
          .createSignedUploadUrl(storagePath);

        if (uploadErr || !signedUpload) {
          throw new HttpError(500, "Could not create signed thumbnail upload URL.");
        }

        return sendJson(res, 200, {
          storage_path: storagePath,
          signed_url: signedUpload.signedUrl,
          token: signedUpload.token,
          max_bytes: MAX_THUMBNAIL_BYTES,
          mime_type: metaCheck.canonicalMime
        });
      }

      if (action === "finalize-thumbnail") {
        const parsed = finalizeThumbnailSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }
        const {
          product_id: productId,
          storage_path: storagePath,
          original_name: originalName,
          mime_type: mimeType,
          size_bytes: sizeBytes
        } = parsed.data;

        const metaCheck = validateThumbnailMetadata({
          filename: originalName,
          mimeType,
          sizeBytes,
          maxBytes: MAX_THUMBNAIL_BYTES
        });
        if (!metaCheck.valid) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw new HttpError(400, metaCheck.error);
        }

        let { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id, thumbnail_path")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr && isMissingThumbnailColumnError(prodErr)) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw new HttpError(
            409,
            "Database thumbnail migration (202612300001_product_thumbnails.sql) is required before uploading custom thumbnails."
          );
        }
        if (prodErr) throw prodErr;
        if (!product) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw new HttpError(404, "Product not found.");
        }

        const { data: signedRead, error: signedErr } = await supabase.storage
          .from("product-covers")
          .createSignedUrl(storagePath, 60);
        if (signedErr || !signedRead?.signedUrl) {
          throw new HttpError(400, "Uploaded thumbnail not found in storage.");
        }

        let inspected;
        try {
          const stream = await fetchSignedStream(signedRead.signedUrl);
          inspected = await inspectUploadedObjectStream(
            stream,
            metaCheck.kind,
            MAX_THUMBNAIL_BYTES,
            detectImageMagicBytes
          );
        } catch (err) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw err;
        }

        if (!inspected.valid) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw new HttpError(400, inspected.error);
        }

        const { error: updateErr } = await supabase
          .from("products")
          .update({ thumbnail_path: storagePath })
          .eq("id", productId);

        if (updateErr) {
          await supabase.storage.from("product-covers").remove([storagePath]).catch(() => {});
          throw updateErr;
        }

        if (product.thumbnail_path && product.thumbnail_path !== storagePath) {
          await supabase.storage.from("product-covers").remove([product.thumbnail_path]).catch(() => {});
        }

        await writeAuditLog(supabase, user.id, "upload_thumbnail", "product", productId, {
          size_bytes: inspected.sizeBytes,
          mime_type: metaCheck.canonicalMime,
          sha256: inspected.sha256
        });

        return sendJson(res, 200, {
          ok: true,
          thumbnail_path: storagePath,
          thumbnail_url: buildPublicThumbnailUrl(storagePath, env.supabaseUrl)
        });
      }

      if (action === "remove-thumbnail") {
        const parsed = removeThumbnailSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        const productId = parsed.data.product_id;
        let { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id, thumbnail_path")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr && isMissingThumbnailColumnError(prodErr)) {
          return sendJson(res, 200, { ok: true });
        }
        if (prodErr) throw prodErr;
        if (!product) {
          throw new HttpError(404, "Product not found.");
        }

        const { error: clearErr } = await supabase
          .from("products")
          .update({ thumbnail_path: null })
          .eq("id", productId);
        if (clearErr) throw clearErr;

        if (product.thumbnail_path) {
          await supabase.storage.from("product-covers").remove([product.thumbnail_path]).catch(() => {});
        }

        await writeAuditLog(supabase, user.id, "remove_thumbnail", "product", productId);
        return sendJson(res, 200, { ok: true });
      }

      if (action === "resend-link") {
        const parsed = orderActionSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        const { data: order, error: ordErr } = await supabase
          .from("orders")
          .select("id, product_id, email, status, paid_at, created_at, cashfree_order_id, amount_paise, products(name, slug)")
          .eq("id", parsed.data.order_id)
          .maybeSingle();
        if (ordErr) throw ordErr;
        if (!order || order.status !== "paid") {
          throw new HttpError(400, "Only paid orders can receive a download link.");
        }

        const { data: existingEnt, error: entCheckErr } = await supabase
          .from("entitlements")
          .select("id, expires_at, revoked")
          .eq("order_id", order.id)
          .maybeSingle();
        if (entCheckErr) throw entCheckErr;
        if (!existingEnt) {
          throw new HttpError(404, "Entitlement not found for order.");
        }

        const currentStatus = deriveEntitlementStatus({
          ...existingEnt,
          orders: { status: order.status }
        });
        if (currentStatus === "revoked") {
          throw new HttpError(409, "Access for this order is revoked. Use Extend to restore access first.");
        }
        if (currentStatus === "expired") {
          throw new HttpError(409, "7-day access window has expired. Use Extend to grant additional access.");
        }

        // Preserve original paid_at-based expires_at on resend (never reset 7-day window).
        const rotated = await rotateEntitlementToken({
          supabase,
          orderId: order.id,
          extendDays: null,
          env
        });

        const prod = Array.isArray(order.products) ? order.products[0] : order.products;
        const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
        const downloadUrl = buildCustomerProductAccessUrl(baseUrl, prod?.slug, rotated.rawToken);
        const emailOutcome = await deliverEmail(
          {
            to: order.email,
            productName: prod?.name || "Digital Playbook",
            orderReference: order.cashfree_order_id || order.id,
            paidAt: order.paid_at || order.created_at,
            downloadUrl,
            expiresAt: rotated.expiresAt,
            maxDownloads: rotated.maxDownloads,
            isFree: order.amount_paise === 0
          },
          env
        );

        await writeAuditLog(supabase, user.id, "resend_link", "order", order.id, {
          email_masked: maskEmail(order.email),
          email_sent: emailOutcome.sent
        });

        return sendJson(res, 200, {
          ok: true,
          email_sent: emailOutcome.sent,
          expires_at: rotated.expiresAt
        });
      }

      if (action === "revoke-entitlement") {
        const parsed = orderActionSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, formatZodError(parsed.error));

        let { data, error } = await supabase
          .from("entitlements")
          .update({ revoked: true, entitlement_status: "revoked" })
          .eq("order_id", parsed.data.order_id)
          .select("id")
          .maybeSingle();
        if (error && isMissingEntitlementColumnError(error)) {
          ({ data, error } = await supabase
            .from("entitlements")
            .update({ revoked: true })
            .eq("order_id", parsed.data.order_id)
            .select("id")
            .maybeSingle());
        }
        if (error) throw error;
        if (!data) throw new HttpError(404, "Entitlement not found for order.");

        await writeAuditLog(supabase, user.id, "revoke_entitlement", "order", parsed.data.order_id);
        return sendJson(res, 200, { ok: true });
      }

      if (action === "extend-entitlement") {
        const parsed = extendEntitlementSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, formatZodError(parsed.error));

        const { order_id: orderId, extra_days: extraDays, extra_downloads: extraDownloads, unrevoke } =
          parsed.data;

        const { data: ent, error: entErr } = await supabase
          .from("entitlements")
          .select("id, expires_at, max_downloads")
          .eq("order_id", orderId)
          .maybeSingle();
        if (entErr) throw entErr;
        if (!ent) throw new HttpError(404, "Entitlement not found for order.");

        const baseTime = Math.max(Date.now(), new Date(ent.expires_at).getTime());
        const nextExpiry = new Date(baseTime + extraDays * 24 * 60 * 60 * 1000).toISOString();
        const nextMax = Math.min(100, Number(ent.max_downloads || 5) + extraDownloads);

        const updates = {
          expires_at: nextExpiry,
          max_downloads: nextMax
        };
        if (unrevoke) updates.revoked = false;

        let { error: updErr } = await supabase
          .from("entitlements")
          .update({ ...updates, entitlement_status: "active" })
          .eq("id", ent.id);
        if (updErr && isMissingEntitlementColumnError(updErr)) {
          ({ error: updErr } = await supabase
            .from("entitlements")
            .update(updates)
            .eq("id", ent.id));
        }
        if (updErr) throw updErr;

        await writeAuditLog(supabase, user.id, "extend_entitlement", "order", orderId, {
          extra_days: extraDays,
          extra_downloads: extraDownloads
        });
        return sendJson(res, 200, { ok: true, expires_at: nextExpiry, max_downloads: nextMax });
      }

      if (action === "mark-refund") {
        const parsed = orderActionSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, formatZodError(parsed.error));

        const { data: refundedOrder, error: updOrderErr } = await supabase
          .from("orders")
          .update({ status: "refunded" })
          .eq("id", parsed.data.order_id)
          .select("id")
          .maybeSingle();
        if (updOrderErr) throw updOrderErr;
        if (!refundedOrder) {
          throw new HttpError(404, "Order not found.");
        }

        let { error: revokeErr } = await supabase
          .from("entitlements")
          .update({ revoked: true, entitlement_status: "revoked" })
          .eq("order_id", parsed.data.order_id);
        if (revokeErr && isMissingEntitlementColumnError(revokeErr)) {
          ({ error: revokeErr } = await supabase
            .from("entitlements")
            .update({ revoked: true })
            .eq("order_id", parsed.data.order_id));
        }
        if (revokeErr) throw revokeErr;

        await writeAuditLog(supabase, user.id, "mark_refund", "order", parsed.data.order_id);
        await gaDispatchRefund({
          supabase,
          orderId: parsed.data.order_id,
          env
        });
        return sendJson(res, 200, { ok: true });
      }

      if (action === "delete-product") {
        const parsed = deleteProductSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, formatZodError(parsed.error));

        const productId = parsed.data.product_id;
        let { data: product, error: prodErr } = await supabase
          .from("products")
          .select("id, name, slug, status, thumbnail_path")
          .eq("id", productId)
          .maybeSingle();
        if (prodErr && isMissingThumbnailColumnError(prodErr)) {
          ({ data: product, error: prodErr } = await supabase
            .from("products")
            .select("id, name, slug, status")
            .eq("id", productId)
            .maybeSingle());
        }
        if (prodErr) throw prodErr;
        if (!product) {
          throw new HttpError(404, "Product not found.");
        }

        const [ordersCountRes, entitlementsCountRes] = await Promise.all([
          supabase.from("orders").select("id", { count: "exact", head: true }).eq("product_id", productId),
          supabase.from("entitlements").select("id", { count: "exact", head: true }).eq("product_id", productId)
        ]);
        if (ordersCountRes.error) throw ordersCountRes.error;
        if (entitlementsCountRes.error) throw entitlementsCountRes.error;

        const orderCount = ordersCountRes.count || 0;
        const entitlementCount = entitlementsCountRes.count || 0;
        if (orderCount > 0 || entitlementCount > 0) {
          const archiveRes = await archiveProductRecord({
            supabase,
            userId: user.id,
            product,
            orderCount,
            entitlementCount
          });
          return sendJson(res, 200, archiveRes);
        }

        const { data: fileRow, error: fileLookupErr } = await supabase
          .from("product_files")
          .select("storage_path")
          .eq("product_id", productId)
          .maybeSingle();
        if (fileLookupErr) throw fileLookupErr;

        const { data: deletedProduct, error: delErr } = await supabase
          .from("products")
          .delete()
          .eq("id", productId)
          .select("id")
          .maybeSingle();

        if (delErr) {
          if (delErr.code === "23503") {
            const archiveRes = await archiveProductRecord({
              supabase,
              userId: user.id,
              product,
              orderCount: 1,
              entitlementCount: 0
            });
            return sendJson(res, 200, archiveRes);
          }
          throw delErr;
        }
        if (!deletedProduct) {
          throw new HttpError(404, "Product not found.");
        }

        let storageDeleted = true;
        if (fileRow?.storage_path) {
          const { error: rmErr } = await supabase.storage
            .from("product-files")
            .remove([fileRow.storage_path]);
          if (rmErr) {
            storageDeleted = false;
            console.error("[admin] failed to remove deleted product storage object:", rmErr.message || "Unknown");
          }
        }
        if (product.thumbnail_path) {
          await supabase.storage.from("product-covers").remove([product.thumbnail_path]).catch(() => {});
        }

        await writeAuditLog(supabase, user.id, "delete_product", "product", productId, {
          slug: product.slug,
          storage_deleted: storageDeleted
        });
        return sendJson(res, 200, {
          ok: true,
          mode: "deleted",
          deleted: true,
          product_id: productId,
          storage_deleted: storageDeleted,
          message: `Deleted "${product.name}" permanently.`
        });
      }

      logSecurityEvent("admin_unknown_action", { action });
      throw new HttpError(400, "Unknown admin action.");
    } catch (err) {
      handleRouteError(res, err, "admin");
    }
  };
}

export default createAdminHandler();
