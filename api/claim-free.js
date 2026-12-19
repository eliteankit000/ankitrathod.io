import crypto from "node:crypto";
import { getEnv } from "./_lib/env.js";
import { sendDownloadEmail } from "./_lib/email.js";
import { issueEntitlementIfAbsent } from "./_lib/entitlements.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  maskEmail,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceIdentifierRateLimit, enforceRateLimit } from "./_lib/ratelimit.js";
import { insertOrderSafe } from "./_lib/ga4.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { verifyTurnstileToken } from "./_lib/turnstile.js";
import { claimFreeSchema, formatZodError } from "./_lib/validation.js";

export function createClaimFreeHandler({
  getSupabase = getServiceSupabase,
  verifyTurnstile = verifyTurnstileToken,
  deliverEmail = sendDownloadEmail
} = {}) {
  return async function handler(req, res) {
    try {
      if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "claim-free"))) {
        return;
      }

      const body = await readJsonBody(req, 8192);
      const parsed = claimFreeSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpError(400, formatZodError(parsed.error));
      }

      const {
        product_id: productId,
        email,
        turnstile_token: turnstileToken,
        newsletter_opt_in: newsletterOptIn,
        analytics
      } = parsed.data;

      const env = getEnv();
      const turnstile = await verifyTurnstile(turnstileToken, req, env);
      if (!turnstile.ok) {
        throw new HttpError(400, turnstile.error);
      }
      if (!(await enforceIdentifierRateLimit(req, res, "claim-free-email", email))) {
        return;
      }

      const supabase = getSupabase(env);
      const { data: product, error: prodErr } = await supabase
        .from("products")
        .select("id, slug, name, category, price_paise, currency, status, product_files(id)")
        .eq("id", productId)
        .eq("status", "published")
        .maybeSingle();

      if (prodErr) throw prodErr;
      if (!product) {
        throw new HttpError(404, "Guide not found.");
      }

      if (product.price_paise !== 0) {
        throw new HttpError(400, "Paid products require Cashfree checkout.");
      }

      const files = Array.isArray(product.product_files)
        ? product.product_files
        : product.product_files
        ? [product.product_files]
        : [];
      if (files.length === 0) {
        throw new HttpError(409, "The PDF for this guide is being uploaded. Please check back shortly.");
      }

      const internalOrderId = crypto.randomUUID();
      const nowIso = new Date().toISOString();

      const { error: orderErr } = await insertOrderSafe({
        supabase,
        coreOrder: {
          id: internalOrderId,
          product_id: product.id,
          email,
          cashfree_order_id: `free_${internalOrderId}`,
          amount_paise: 0,
          currency: "INR",
          status: "paid",
          paid_at: nowIso
        },
        rawAnalytics: analytics
      });

      if (orderErr) throw orderErr;

      const issued = await issueEntitlementIfAbsent({
        supabase,
        orderId: internalOrderId,
        productId: product.id,
        env
      });

      if (newsletterOptIn) {
        await supabase.from("subscribers").upsert(
          {
            email,
            consented_at: nowIso,
            source: "free_guide",
            unsubscribed_at: null
          },
          { onConflict: "email" }
        );
      }

      const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
      const downloadUrl = `${baseUrl}/api/download?token=${encodeURIComponent(issued.rawToken)}`;
      const emailOutcome = await deliverEmail(
        {
          to: email,
          productName: product.name,
          downloadUrl,
          expiresAt: issued.expiresAt,
          maxDownloads: issued.maxDownloads,
          isFree: true
        },
        env
      );

      sendJson(res, 201, {
        status: "paid",
        order_id: internalOrderId,
        product_name: product.name,
        product_slug: product.slug || "",
        product_category: product.category || "",
        amount_paise: 0,
        is_free: true,
        newsletter_opt_in: Boolean(newsletterOptIn),
        download_token: issued.rawToken,
        expires_at: issued.expiresAt,
        max_downloads: issued.maxDownloads,
        email_sent: emailOutcome.sent,
        email_masked: maskEmail(email)
      });
    } catch (err) {
      handleRouteError(res, err, "claim-free");
    }
  };
}

export default createClaimFreeHandler();
