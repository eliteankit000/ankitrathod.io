import {
  readVerifiedAccessEntries,
  setCustomerAccessCookie
} from "./_lib/customer-access.js";
import { sendDownloadEmail } from "./_lib/email.js";
import {
  buildCustomerProductAccessUrl,
  buildSafeDownloadFilename,
  deriveEntitlementStatus,
  hashToken,
  isMissingEntitlementColumnError,
  rotateEntitlementToken
} from "./_lib/entitlements.js";
import { getEnv } from "./_lib/env.js";
import { dispatchGa4Download } from "./_lib/ga4.js";
import {
  enforceHttpGuard,
  getClientIp,
  handleRouteError,
  hashIp,
  HttpError,
  logSecurityEvent,
  readJsonBody,
  sendError,
  sendJson
} from "./_lib/http.js";
import { enforceIdentifierRateLimit, enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { verifyTurnstileToken } from "./_lib/turnstile.js";
import {
  downloadTokenSchema,
  formatZodError,
  redeemAccessSchema,
  restoreAccessSchema,
  uuidSchema
} from "./_lib/validation.js";

const GENERIC_UNAVAILABLE_MSG =
  "This download link is invalid, expired, or has reached its download limit.";
const EXPIRED_ACCESS_MSG =
  "Your 7-day download access has expired. Please contact support if you need assistance.";

function wantsHtml(req) {
  const accept = String(req.headers?.accept || "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

function sendHtmlNotice(res, statusCode, label, title, message) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${title} — Ankit Rathod</title>
<link rel="stylesheet" href="/assets/main.css?v=12">
</head>
<body>
<main class="wrap page-shell">
  <p class="label">${label}</p>
  <h1>${title}</h1>
  <p class="lead">${message}</p>
  <p>Need assistance? Email <a href="mailto:anthoraiofficial@gmail.com">anthoraiofficial@gmail.com</a> or visit <a href="/contact">Contact support</a> with your order reference.</p>
  <div class="actions"><a class="btn" href="/">Back to store</a></div>
</main>
</body>
</html>`);
}

function sendGenericUnavailable(req, res) {
  if (wantsHtml(req)) {
    return sendHtmlNotice(
      res,
      404,
      "Digital Delivery",
      "Download unavailable.",
      GENERIC_UNAVAILABLE_MSG
    );
  }
  sendError(res, 404, GENERIC_UNAVAILABLE_MSG);
}

function sendAccessDenied(req, res, statusCode, title, message) {
  if (wantsHtml(req)) {
    return sendHtmlNotice(res, statusCode, "Digital Delivery", title, message);
  }
  sendError(res, statusCode, message);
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

async function markEntitlementExpiredBestEffort(supabase, entitlementId) {
  if (!entitlementId) return;
  try {
    const { error } = await supabase
      .from("entitlements")
      .update({ entitlement_status: "expired" })
      .eq("id", entitlementId);
    if (error && !isMissingEntitlementColumnError(error)) {
      console.warn("[download] Failed to mark entitlement expired");
    }
  } catch {
    // Non-fatal best-effort sync
  }
}

async function loadEntitlementContext(supabase, entRow) {
  if (!entRow) return null;
  let order = Array.isArray(entRow.orders) ? entRow.orders[0] : entRow.orders;
  if (!order && entRow.order_id) {
    const { data } = await supabase
      .from("orders")
      .select("id, product_id, email, status, paid_at, created_at, cashfree_order_id, cashfree_payment_id")
      .eq("id", entRow.order_id)
      .maybeSingle();
    order = data || null;
  }

  let product = Array.isArray(order?.products) ? order.products[0] : order?.products;
  let fileRow = null;
  const prodRes = await supabase
    .from("products")
    .select("id, slug, name, status, product_files(storage_path, mime_type, original_name)")
    .eq("id", entRow.product_id)
    .maybeSingle();
  if (prodRes.data) {
    product = prodRes.data;
    const files = Array.isArray(prodRes.data.product_files)
      ? prodRes.data.product_files
      : prodRes.data.product_files
      ? [prodRes.data.product_files]
      : [];
    fileRow = files[0] || null;
  }

  return {
    entitlement: entRow,
    order,
    product,
    file: fileRow
  };
}

function formatSafeEntitlementSummary({ entitlement, order, product }, nowMs = Date.now()) {
  const status = deriveEntitlementStatus({ ...entitlement, orders: order }, nowMs);
  return {
    entitlement_id: entitlement.id,
    product_id: entitlement.product_id,
    product_slug: product?.slug || "",
    product_name: product?.name || "Digital Playbook",
    paid_at: entitlement.paid_at || order?.paid_at || order?.created_at || entitlement.created_at || null,
    expires_at: entitlement.expires_at,
    entitlement_status: status,
    max_downloads: entitlement.max_downloads,
    download_count: entitlement.download_count || 0
  };
}

function isMissingRpcError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  return code === "42883" || code === "PGRST202" || /claim_download_entitlement/i.test(msg);
}

async function claimByEntitlementFallback({
  supabase,
  entitlementId,
  productId,
  ipHash,
  userAgent,
  nowMs
}) {
  const { data: ent, error: entErr } = await supabase
    .from("entitlements")
    .select("id, order_id, product_id, expires_at, max_downloads, download_count, revoked")
    .eq("id", entitlementId)
    .eq("product_id", productId)
    .maybeSingle();

  if (entErr || !ent) return null;
  const ctx = await loadEntitlementContext(supabase, ent);
  if (
    !ctx?.order ||
    ctx.order.status !== "paid" ||
    !ctx.product ||
    !["published", "archived"].includes(ctx.product.status) ||
    !ctx.file
  ) {
    return null;
  }
  const status = deriveEntitlementStatus({ ...ent, orders: ctx.order }, nowMs);
  if (status !== "active") {
    return null;
  }

  const currentCount = Number(ent.download_count || 0);
  const { data: updated, error: updErr } = await supabase
    .from("entitlements")
    .update({ download_count: currentCount + 1 })
    .eq("id", ent.id)
    .eq("download_count", currentCount)
    .select("id")
    .maybeSingle();

  if (updErr || !updated) return null;

  await supabase.from("download_logs").insert({
    entitlement_id: ent.id,
    ip_hash: ipHash,
    user_agent: userAgent
  });

  return {
    entitlement_id: ent.id,
    storage_path: ctx.file.storage_path,
    mime_type: ctx.file.mime_type,
    original_name: ctx.file.original_name,
    product_slug: ctx.product.slug,
    product_name: ctx.product.name
  };
}

export function createDownloadHandler({
  getSupabase = getServiceSupabase,
  gaDispatchDownload = dispatchGa4Download,
  verifyTurnstile = verifyTurnstileToken,
  deliverEmail = sendDownloadEmail,
  nowMs = () => Date.now()
} = {}) {
  return async function handler(req, res) {
    try {
      const action = String(extractQueryParam(req, "action") || "").trim().toLowerCase();

      if (action === "status") {
        if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
          return;
        }
        if (!(await enforceRateLimit(req, res, "download-status"))) {
          return;
        }

        const env = getEnv();
        const currentMs = nowMs();
        const cookieEntries = readVerifiedAccessEntries(req, env, currentMs);
        if (cookieEntries.length === 0) {
          return sendJson(res, 200, { entitlements: [] });
        }

        const supabase = getSupabase(env);
        const ids = cookieEntries.map((e) => e.entitlementId);
        const { data: rows, error } = await supabase
          .from("entitlements")
          .select("id, order_id, product_id, expires_at, max_downloads, download_count, revoked, created_at")
          .in("id", ids);

        if (error) throw error;
        const rowMap = new Map((rows || []).map((r) => [r.id, r]));
        const matchingRows = cookieEntries
          .map((entry) => rowMap.get(entry.entitlementId))
          .filter((row, idx) => row && row.product_id === cookieEntries[idx].productId);

        const orderIds = Array.from(new Set(matchingRows.map((r) => r.order_id).filter(Boolean)));
        const productIds = Array.from(new Set(matchingRows.map((r) => r.product_id).filter(Boolean)));

        const [ordersRes, productsRes] = await Promise.all([
          orderIds.length > 0
            ? supabase
                .from("orders")
                .select("id, product_id, email, status, paid_at, created_at, cashfree_order_id, cashfree_payment_id")
                .in("id", orderIds)
            : Promise.resolve({ data: [], error: null }),
          productIds.length > 0
            ? supabase
                .from("products")
                .select("id, slug, name, status")
                .in("id", productIds)
            : Promise.resolve({ data: [], error: null })
        ]);

        const orderMap = new Map((ordersRes.data || []).map((o) => [o.id, o]));
        const productMap = new Map((productsRes.data || []).map((p) => [p.id, p]));
        const entitlements = [];

        for (const row of matchingRows) {
          const order = orderMap.get(row.order_id) || null;
          if (!order || order.status === "created" || order.status === "failed") continue;
          const product = productMap.get(row.product_id) || null;
          const summary = formatSafeEntitlementSummary({ entitlement: row, order, product }, currentMs);
          if (summary.entitlement_status === "expired" && row.entitlement_status !== "expired") {
            await markEntitlementExpiredBestEffort(supabase, row.id);
          }
          entitlements.push(summary);
        }

        return sendJson(res, 200, { entitlements });
      }

      if (action === "redeem") {
        if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
          return;
        }
        if (!(await enforceRateLimit(req, res, "download-redeem"))) {
          return;
        }

        const body = await readJsonBody(req, 4096);
        const parsed = redeemAccessSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        const env = getEnv();
        const currentMs = nowMs();
        const supabase = getSupabase(env);
        const tokenHash = hashToken(parsed.data.token);

        const { data: ent, error: entErr } = await supabase
          .from("entitlements")
          .select("id, order_id, product_id, expires_at, max_downloads, download_count, revoked, created_at")
          .eq("token_hash", tokenHash)
          .maybeSingle();

        if (entErr) throw entErr;
        if (!ent) {
          return sendJson(res, 404, {
            ok: false,
            entitlement_status: "missing",
            error: "This download link is invalid or unavailable."
          });
        }

        const ctx = await loadEntitlementContext(supabase, ent);
        if (!ctx?.order || ctx.order.status !== "paid" || !ctx.product) {
          return sendJson(res, 404, {
            ok: false,
            entitlement_status: "missing",
            error: "This download link is invalid or unavailable."
          });
        }

        if (
          (parsed.data.product_id && parsed.data.product_id !== ctx.product.id) ||
          (parsed.data.product_slug && parsed.data.product_slug !== ctx.product.slug)
        ) {
          logSecurityEvent("download_product_mismatch", {
            requestedProduct: parsed.data.product_id || parsed.data.product_slug
          });
          return sendJson(res, 403, {
            ok: false,
            entitlement_status: "forbidden",
            error: "This download link does not belong to the requested product."
          });
        }

        const summary = formatSafeEntitlementSummary(ctx, currentMs);
        if (summary.entitlement_status === "revoked") {
          return sendJson(res, 403, {
            ok: false,
            entitlement_status: "revoked",
            product_id: summary.product_id,
            product_slug: summary.product_slug,
            product_name: summary.product_name,
            error: "Download access for this order has been revoked."
          });
        }

        if (summary.entitlement_status === "expired") {
          await markEntitlementExpiredBestEffort(supabase, ent.id);
          return sendJson(res, 410, {
            ok: false,
            entitlement_status: "expired",
            entitlement: summary,
            error: EXPIRED_ACCESS_MSG
          });
        }

        if (summary.entitlement_status === "exhausted") {
          return sendJson(res, 410, {
            ok: false,
            entitlement_status: "exhausted",
            entitlement: summary,
            error: "Maximum download limit reached for this order. Please contact support if you need assistance."
          });
        }

        setCustomerAccessCookie(
          res,
          req,
          {
            entitlementId: ent.id,
            productId: ent.product_id,
            expiresAt: ent.expires_at
          },
          env,
          currentMs
        );

        return sendJson(res, 200, {
          ok: true,
          entitlement_status: "active",
          entitlement: summary
        });
      }

      if (action === "restore-access") {
        if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
          return;
        }
        if (!(await enforceRateLimit(req, res, "restore-access"))) {
          return;
        }

        const body = await readJsonBody(req, 8192);
        const parsed = restoreAccessSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        const { email, order_reference: orderRef, turnstile_token: turnstileToken } = parsed.data;
        const env = getEnv();
        const turnstile = await verifyTurnstile(turnstileToken, req, env);
        if (!turnstile.ok) {
          throw new HttpError(400, turnstile.error);
        }
        if (!(await enforceIdentifierRateLimit(req, res, "restore-access-email", email))) {
          return;
        }

        const supabase = getSupabase(env);
        const { data: orders, error: ordErr } = await supabase
          .from("orders")
          .select("id, product_id, email, status, paid_at, created_at, cashfree_order_id, cashfree_payment_id, amount_paise")
          .eq("email", email);

        if (ordErr) throw ordErr;

        const targetOrder = (orders || []).find(
          (o) =>
            o.status === "paid" &&
            (o.id === orderRef ||
              o.cashfree_order_id === orderRef ||
              o.cashfree_payment_id === orderRef)
        );

        if (targetOrder) {
          const { data: ent } = await supabase
            .from("entitlements")
            .select("id, order_id, product_id, expires_at, max_downloads, download_count, revoked")
            .eq("order_id", targetOrder.id)
            .maybeSingle();

          const currentMs = nowMs();
          if (ent && deriveEntitlementStatus({ ...ent, orders: targetOrder }, currentMs) === "active") {
            const ctx = await loadEntitlementContext(supabase, ent);
            // Rotate raw link token WITHOUT altering original expires_at
            const rotated = await rotateEntitlementToken({
              supabase,
              orderId: targetOrder.id,
              extendDays: null,
              env
            });
            const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
            const downloadUrl = buildCustomerProductAccessUrl(
              baseUrl,
              ctx?.product?.slug,
              rotated.rawToken
            );
            await deliverEmail(
              {
                to: targetOrder.email,
                productName: ctx?.product?.name || "Digital Playbook",
                orderReference: targetOrder.cashfree_order_id || targetOrder.id,
                paidAt: targetOrder.paid_at || targetOrder.created_at,
                downloadUrl,
                expiresAt: rotated.expiresAt,
                maxDownloads: rotated.maxDownloads,
                isFree: targetOrder.amount_paise === 0
              },
              env
            );
          }
        }

        return sendJson(res, 200, {
          ok: true,
          message:
            "If an active purchase matches those details, a download link has been sent to your email."
        });
      }

      if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "download"))) {
        return;
      }

      const env = getEnv();
      const supabase = getSupabase(env);
      const currentMs = nowMs();
      const ipHash = hashIp(getClientIp(req, env), env.ipHashSecret);
      const userAgent = String(req.headers?.["user-agent"] || "").slice(0, 255);

      const rawProductId = extractQueryParam(req, "product_id");
      const rawToken = extractQueryParam(req, "token");

      let claim = null;

      if (rawProductId && !rawToken) {
        const parsedPid = uuidSchema.safeParse(rawProductId);
        if (!parsedPid.success) {
          logSecurityEvent("download_invalid_product_id");
          return sendAccessDenied(req, res, 400, "Invalid product.", "Invalid product identifier.");
        }

        const productId = parsedPid.data;
        const cookieEntries = readVerifiedAccessEntries(req, env, currentMs);
        const matchingEntry = cookieEntries.find((e) => e.productId === productId);

        if (!matchingEntry) {
          logSecurityEvent("download_unauthorized_product", { productId });
          return sendAccessDenied(
            req,
            res,
            403,
            "Access denied.",
            "You do not have an active download authorization for this product."
          );
        }

        const { data: entRow } = await supabase
          .from("entitlements")
          .select("id, order_id, product_id, expires_at, max_downloads, download_count, revoked")
          .eq("id", matchingEntry.entitlementId)
          .maybeSingle();

        if (!entRow || entRow.product_id !== productId) {
          logSecurityEvent("download_entitlement_mismatch", { productId });
          return sendAccessDenied(
            req,
            res,
            403,
            "Access denied.",
            "This purchase authorization does not match the requested product."
          );
        }

        const ctx = await loadEntitlementContext(supabase, entRow);
        const status = deriveEntitlementStatus({ ...entRow, orders: ctx?.order }, currentMs);
        if (status === "expired") {
          await markEntitlementExpiredBestEffort(supabase, entRow.id);
          logSecurityEvent("download_expired_entitlement", { entitlementId: entRow.id });
          return sendAccessDenied(
            req,
            res,
            410,
            "Download access expired.",
            EXPIRED_ACCESS_MSG
          );
        }
        if (status === "revoked") {
          return sendAccessDenied(
            req,
            res,
            403,
            "Access revoked.",
            "Download access for this order has been revoked."
          );
        }
        if (status === "exhausted") {
          return sendAccessDenied(
            req,
            res,
            410,
            "Download limit reached.",
            "Maximum download limit reached for this order. Please contact support if you need assistance."
          );
        }
        if (status !== "active") {
          return sendAccessDenied(
            req,
            res,
            403,
            "Download unavailable.",
            "Order payment is not verified for download."
          );
        }

        const { data: rpcRows, error: rpcErr } = await supabase.rpc("claim_download_entitlement", {
          p_entitlement_id: matchingEntry.entitlementId,
          p_product_id: productId,
          p_ip_hash: ipHash,
          p_user_agent: userAgent
        });

        if (rpcErr && isMissingRpcError(rpcErr)) {
          claim = await claimByEntitlementFallback({
            supabase,
            entitlementId: matchingEntry.entitlementId,
            productId,
            ipHash,
            userAgent,
            nowMs: currentMs
          });
        } else if (!rpcErr && Array.isArray(rpcRows) && rpcRows.length > 0) {
          claim = rpcRows[0];
        }

        if (!claim) {
          return sendAccessDenied(
            req,
            res,
            410,
            "Download unavailable.",
            "This download is expired, revoked, or unavailable."
          );
        }
      } else {
        const parsedToken = downloadTokenSchema.safeParse(rawToken);
        if (!parsedToken.success) {
          return sendGenericUnavailable(req, res);
        }

        const tokenHash = hashToken(parsedToken.data);
        const { data: claimRows, error: rpcErr } = await supabase.rpc("claim_download_token", {
          p_token_hash: tokenHash,
          p_ip_hash: ipHash,
          p_user_agent: userAgent
        });

        if (rpcErr || !Array.isArray(claimRows) || claimRows.length === 0) {
          return sendGenericUnavailable(req, res);
        }
        claim = claimRows[0];
      }

      const downloadFilename = buildSafeDownloadFilename(claim.product_slug, claim.original_name);

      const { data: signedData, error: signedErr } = await supabase.storage
        .from("product-files")
        .createSignedUrl(claim.storage_path, 60, {
          download: downloadFilename
        });

      if (signedErr || !signedData?.signedUrl) {
        console.error("[download] Failed to create signed URL");
        return sendGenericUnavailable(req, res);
      }

      await gaDispatchDownload({ supabase, claim, env });

      res.statusCode = 302;
      res.setHeader("Location", signedData.signedUrl);
      res.end();
    } catch (err) {
      handleRouteError(res, err, "download");
    }
  };
}

export default createDownloadHandler();
