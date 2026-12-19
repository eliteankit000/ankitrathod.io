import crypto from "node:crypto";
import { getEnv, requireEnvValue } from "./_lib/env.js";
import { sendDownloadEmail } from "./_lib/email.js";
import { issueEntitlementIfAbsent } from "./_lib/entitlements.js";
import {
  applySecurityHeaders,
  handleRouteError,
  HttpError,
  readRawBody,
  sendJson
} from "./_lib/http.js";
import { dispatchGa4OrderPurchase, dispatchGa4OrderRefund } from "./_lib/ga4.js";
import { verifyWebhookSignature } from "./_lib/razorpay.js";
import { getServiceSupabase } from "./_lib/supabase.js";

export const config = {
  api: {
    bodyParser: false
  }
};

export function createWebhookHandler({
  getSupabase = getServiceSupabase,
  deliverEmail = sendDownloadEmail,
  gaDispatchPurchase = dispatchGa4OrderPurchase,
  gaDispatchRefund = dispatchGa4OrderRefund
} = {}) {
  return async function handler(req, res) {
    let insertedEventId = null;
    let supabase = null;

    try {
      applySecurityHeaders(res);

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        throw new HttpError(405, "Method not allowed.");
      }

      const rawBody = await readRawBody(req, 262144);
      const signatureHeader = String(req.headers?.["x-razorpay-signature"] || "").trim();
      if (!signatureHeader) {
        throw new HttpError(401, "Missing webhook signature.");
      }

      const env = getEnv();
      const webhookSecret = requireEnvValue(env.razorpayWebhookSecret, "RAZORPAY_WEBHOOK_SECRET");

      if (!verifyWebhookSignature({ rawBodyBuffer: rawBody, signature: signatureHeader, webhookSecret })) {
        throw new HttpError(401, "Invalid webhook signature.");
      }

      let event;
      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid webhook payload.");
      }

      const eventType = String(event?.event || "").trim();
      if (!eventType) {
        throw new HttpError(400, "Missing event type.");
      }

      const headerEventId = String(req.headers?.["x-razorpay-event-id"] || "").trim();
      const eventId =
        headerEventId ||
        `hash_${crypto.createHash("sha256").update(rawBody).digest("hex")}`;

      supabase = getSupabase(env);

      // Idempotency lock: claim event_id before processing.
      const { error: eventInsertErr } = await supabase.from("webhook_events").insert({
        event_id: eventId,
        type: eventType
      });

      if (eventInsertErr) {
        if (eventInsertErr.code === "23505") {
          return sendJson(res, 200, { ok: true, duplicate: true });
        }
        throw eventInsertErr;
      }
      insertedEventId = eventId;

      if (eventType === "payment.captured") {
        const payment = event?.payload?.payment?.entity;
        if (!payment?.id || !payment?.order_id) {
          throw new HttpError(400, "Incomplete payment.captured payload.");
        }

        const { data: order, error: orderErr } = await supabase
          .from("orders")
          .select("id, product_id, email, amount_paise, currency, status, razorpay_payment_id, products(name, slug, category)")
          .eq("razorpay_order_id", payment.order_id)
          .maybeSingle();

        if (orderErr) throw orderErr;
        if (!order) {
          return sendJson(res, 200, { ok: true, ignored: "unknown_order" });
        }

        if (
          Number(payment.amount) !== Number(order.amount_paise) ||
          String(payment.currency || "").toUpperCase() !== order.currency
        ) {
          console.error(`[webhook] Amount/currency mismatch for order ${order.id}`);
          return sendJson(res, 200, { ok: true, ignored: "amount_mismatch" });
        }

        if (order.status === "refunded") {
          return sendJson(res, 200, { ok: true, ignored: "already_refunded" });
        }

        const { data: updatedOrder, error: updateErr } = await supabase
          .from("orders")
          .update({
            status: "paid",
            razorpay_payment_id: payment.id,
            paid_at: new Date().toISOString()
          })
          .eq("id", order.id)
          .in("status", ["created", "failed"])
          .select("id")
          .maybeSingle();

        if (updateErr && updateErr.code !== "23505") {
          throw updateErr;
        }

        if (updatedOrder) {
          const issued = await issueEntitlementIfAbsent({
            supabase,
            orderId: order.id,
            productId: order.product_id,
            env
          });

          if (issued.created) {
            const prod = Array.isArray(order.products) ? order.products[0] : order.products;
            const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
            const downloadUrl = `${baseUrl}/api/download?token=${encodeURIComponent(issued.rawToken)}`;
            await Promise.allSettled([
              deliverEmail(
                {
                  to: order.email,
                  productName: prod?.name || "Digital Playbook",
                  downloadUrl,
                  expiresAt: issued.expiresAt,
                  maxDownloads: issued.maxDownloads,
                  isFree: false
                },
                env
              ),
              gaDispatchPurchase({
                supabase,
                orderId: order.id,
                amountPaise: order.amount_paise,
                currency: order.currency,
                product: prod,
                env
              })
            ]);
          }
        }
      } else if (eventType === "payment.failed") {
        const payment = event?.payload?.payment?.entity;
        if (payment?.order_id) {
          await supabase
            .from("orders")
            .update({ status: "failed" })
            .eq("razorpay_order_id", payment.order_id)
            .eq("status", "created");
        }
      } else if (
        eventType === "refund.created" ||
        eventType === "refund.processed" ||
        eventType === "payment.refunded"
      ) {
        const refundEntity = event?.payload?.refund?.entity;
        const paymentEntity = event?.payload?.payment?.entity;
        const paymentId = refundEntity?.payment_id || paymentEntity?.id || null;
        const razorpayOrderId = paymentEntity?.order_id || null;

        let targetOrder = null;
        if (paymentId) {
          const { data } = await supabase
            .from("orders")
            .select("id")
            .eq("razorpay_payment_id", paymentId)
            .maybeSingle();
          targetOrder = data;
        } else if (razorpayOrderId) {
          const { data } = await supabase
            .from("orders")
            .select("id")
            .eq("razorpay_order_id", razorpayOrderId)
            .maybeSingle();
          targetOrder = data;
        }

        if (targetOrder) {
          await supabase
            .from("orders")
            .update({ status: "refunded" })
            .eq("id", targetOrder.id);

          await supabase
            .from("entitlements")
            .update({ revoked: true })
            .eq("order_id", targetOrder.id);

          await gaDispatchRefund({
            supabase,
            orderId: targetOrder.id,
            env
          });
        }
      }

      sendJson(res, 200, { ok: true });
    } catch (err) {
      // Allow retry if an internal error occurred before completion (never release on client 4xx).
      if (insertedEventId && supabase && !(err instanceof HttpError)) {
        await supabase.from("webhook_events").delete().eq("event_id", insertedEventId).catch(() => {});
      }
      handleRouteError(res, err, "razorpay-webhook");
    }
  };
}

export default createWebhookHandler();
