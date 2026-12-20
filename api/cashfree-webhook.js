import crypto from "node:crypto";
import { rupeesToPaise, verifyCashfreeWebhookSignature } from "./_lib/cashfree.js";
import { sendDownloadEmail } from "./_lib/email.js";
import { buildCustomerProductAccessUrl, isMissingEntitlementColumnError, issueEntitlementIfAbsent } from "./_lib/entitlements.js";
import { getEnv, requireEnvValue } from "./_lib/env.js";
import { dispatchGa4OrderPurchase, dispatchGa4OrderRefund } from "./_lib/ga4.js";
import {
  applySecurityHeaders,
  handleRouteError,
  HttpError,
  logSecurityEvent,
  readRawBody,
  sendJson
} from "./_lib/http.js";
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
  gaDispatchRefund = dispatchGa4OrderRefund,
  nowMs = () => Date.now()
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
      const signatureHeader = String(req.headers?.["x-webhook-signature"] || "").trim();
      const timestampHeader = String(req.headers?.["x-webhook-timestamp"] || "").trim();
      if (!signatureHeader || !timestampHeader) {
        logSecurityEvent("webhook_missing_signature");
        throw new HttpError(401, "Missing webhook signature headers.");
      }

      const env = getEnv();
      const secretKey = requireEnvValue(env.cashfreeSecretKey, "CASHFREE_SECRET_KEY");

      if (
        !verifyCashfreeWebhookSignature({
          rawBodyBuffer: rawBody,
          signature: signatureHeader,
          timestamp: timestampHeader,
          secretKey,
          nowMs: nowMs()
        })
      ) {
        logSecurityEvent("webhook_invalid_signature");
        throw new HttpError(401, "Invalid webhook signature.");
      }

      let event;
      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid webhook payload.");
      }

      const eventType = String(event?.type || "").trim();
      if (!eventType) {
        throw new HttpError(400, "Missing webhook event type.");
      }

      const headerIdempotencyKey = String(req.headers?.["x-idempotency-key"] || "").trim();
      const eventId =
        headerIdempotencyKey ||
        `cf_${eventType}_${timestampHeader}_${crypto
          .createHash("sha256")
          .update(rawBody)
          .digest("hex")
          .slice(0, 24)}`;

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

      if (eventType === "PAYMENT_SUCCESS_WEBHOOK") {
        const cfOrder = event?.data?.order;
        const payment = event?.data?.payment;
        if (!cfOrder?.order_id || !payment?.cf_payment_id) {
          throw new HttpError(400, "Incomplete PAYMENT_SUCCESS_WEBHOOK payload.");
        }

        if (String(payment.payment_status || "").toUpperCase() !== "SUCCESS") {
          return sendJson(res, 200, { ok: true, ignored: "non_success_payment" });
        }

        const { data: order, error: orderErr } = await supabase
          .from("orders")
          .select(
            "id, product_id, email, amount_paise, currency, status, cashfree_payment_id, products(name, slug, category)"
          )
          .eq("cashfree_order_id", String(cfOrder.order_id))
          .maybeSingle();

        if (orderErr) throw orderErr;
        if (!order) {
          return sendJson(res, 200, { ok: true, ignored: "unknown_order" });
        }

        const orderCurrency = String(cfOrder.order_currency || "").toUpperCase();
        const paymentCurrency = String(payment.payment_currency || orderCurrency).toUpperCase();
        const paymentAmountPaise = rupeesToPaise(payment.payment_amount);
        const orderAmountPaise =
          cfOrder.order_amount !== undefined ? rupeesToPaise(cfOrder.order_amount) : paymentAmountPaise;

        if (
          paymentAmountPaise !== Number(order.amount_paise) ||
          orderAmountPaise !== Number(order.amount_paise) ||
          paymentCurrency !== order.currency ||
          (orderCurrency && orderCurrency !== order.currency)
        ) {
          console.error(`[webhook] Amount/currency mismatch for order ${order.id}`);
          return sendJson(res, 200, { ok: true, ignored: "amount_mismatch" });
        }

        if (order.status === "refunded") {
          return sendJson(res, 200, { ok: true, ignored: "already_refunded" });
        }

        const paidAtIso = new Date().toISOString();
        const paymentRef = String(payment.cf_payment_id);

        const { data: updatedOrder, error: updateErr } = await supabase
          .from("orders")
          .update({
            status: "paid",
            cashfree_payment_id: paymentRef,
            paid_at: paidAtIso
          })
          .eq("id", order.id)
          .in("status", ["created", "failed"])
          .select("id, paid_at")
          .maybeSingle();

        if (updateErr && updateErr.code !== "23505") {
          throw updateErr;
        }

        if (updatedOrder) {
          const effectivePaidAt = updatedOrder.paid_at || paidAtIso;
          const issued = await issueEntitlementIfAbsent({
            supabase,
            orderId: order.id,
            productId: order.product_id,
            paidAt: effectivePaidAt,
            paymentReference: paymentRef,
            env
          });

          if (issued.created) {
            const prod = Array.isArray(order.products) ? order.products[0] : order.products;
            const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
            const downloadUrl = buildCustomerProductAccessUrl(baseUrl, prod?.slug, issued.rawToken);
            await Promise.allSettled([
              deliverEmail(
                {
                  to: order.email,
                  productName: prod?.name || "Digital Playbook",
                  orderReference: cfOrder.order_id || order.id,
                  paidAt: effectivePaidAt,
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
      } else if (
        eventType === "PAYMENT_FAILED_WEBHOOK" ||
        eventType === "PAYMENT_USER_DROPPED_WEBHOOK"
      ) {
        const orderId = event?.data?.order?.order_id;
        if (orderId) {
          await supabase
            .from("orders")
            .update({ status: "failed" })
            .eq("cashfree_order_id", String(orderId))
            .eq("status", "created");
        }
      } else if (eventType === "REFUND_STATUS_WEBHOOK") {
        const refund = event?.data?.refund;
        if (!refund) {
          throw new HttpError(400, "Incomplete REFUND_STATUS_WEBHOOK payload.");
        }

        // Revoke entitlement ONLY when Cashfree confirms refund completion (SUCCESS).
        if (String(refund.refund_status || "").toUpperCase() !== "SUCCESS") {
          return sendJson(res, 200, { ok: true, ignored: "refund_not_confirmed" });
        }

        const paymentId = refund.cf_payment_id ? String(refund.cf_payment_id) : null;
        const cashfreeOrderId = refund.order_id ? String(refund.order_id) : null;

        let targetOrder = null;
        if (paymentId) {
          const { data } = await supabase
            .from("orders")
            .select("id")
            .eq("cashfree_payment_id", paymentId)
            .maybeSingle();
          targetOrder = data;
        }
        if (!targetOrder && cashfreeOrderId) {
          const { data } = await supabase
            .from("orders")
            .select("id")
            .eq("cashfree_order_id", cashfreeOrderId)
            .maybeSingle();
          targetOrder = data;
        }

        if (targetOrder) {
          await supabase
            .from("orders")
            .update({ status: "refunded" })
            .eq("id", targetOrder.id);

          let { error: revokeErr } = await supabase
            .from("entitlements")
            .update({ revoked: true, entitlement_status: "revoked" })
            .eq("order_id", targetOrder.id);

          if (revokeErr && isMissingEntitlementColumnError(revokeErr)) {
            await supabase
              .from("entitlements")
              .update({ revoked: true })
              .eq("order_id", targetOrder.id);
          }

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
      handleRouteError(res, err, "cashfree-webhook");
    }
  };
}

export default createWebhookHandler();
