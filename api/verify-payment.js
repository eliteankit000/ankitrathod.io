import {
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
  rupeesToPaise
} from "./_lib/cashfree.js";
import { sendDownloadEmail } from "./_lib/email.js";
import { issueEntitlementIfAbsent } from "./_lib/entitlements.js";
import { getEnv, requireEnvValue } from "./_lib/env.js";
import { dispatchGa4OrderPurchase } from "./_lib/ga4.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  maskEmail,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { formatZodError, verifyPaymentSchema } from "./_lib/validation.js";

function pickLatestPayment(payments) {
  if (!Array.isArray(payments) || payments.length === 0) return null;
  return [...payments].sort((a, b) => {
    const tA = new Date(a?.payment_completion_time || a?.payment_time || 0).getTime();
    const tB = new Date(b?.payment_completion_time || b?.payment_time || 0).getTime();
    return tB - tA;
  })[0];
}

export function createVerifyPaymentHandler({
  getSupabase = getServiceSupabase,
  cashfreeFetchOrder = fetchCashfreeOrder,
  cashfreeFetchPayments = fetchCashfreeOrderPayments,
  deliverEmail = sendDownloadEmail,
  gaDispatchPurchase = dispatchGa4OrderPurchase
} = {}) {
  return async function handler(req, res) {
    try {
      if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "verify-payment"))) {
        return;
      }

      const body = await readJsonBody(req, 8192);
      const parsed = verifyPaymentSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpError(400, formatZodError(parsed.error));
      }

      const { order_id: orderId } = parsed.data;
      const env = getEnv();
      requireEnvValue(env.cashfreeAppId, "CASHFREE_APP_ID");
      requireEnvValue(env.cashfreeSecretKey, "CASHFREE_SECRET_KEY");

      const supabase = getSupabase(env);
      const { data: order, error: orderErr } = await supabase
        .from("orders")
        .select(
          "id, product_id, email, amount_paise, currency, status, cashfree_order_id, cashfree_payment_id, products(name, slug, category)"
        )
        .eq("cashfree_order_id", orderId)
        .maybeSingle();

      if (orderErr) throw orderErr;
      if (!order) {
        throw new HttpError(404, "Order not found.");
      }

      const prod = Array.isArray(order.products) ? order.products[0] : order.products;

      if (order.status === "refunded") {
        throw new HttpError(409, "This order has been refunded.");
      }

      // Idempotent guard against verify-payment replay attacks or webhook winning first.
      if (order.status === "paid") {
        return sendJson(res, 200, {
          status: "paid",
          order_id: order.id,
          product_name: prod?.name || "Digital Playbook",
          already_processed: true,
          download_token: null,
          email_masked: maskEmail(order.email)
        });
      }

      // Confirm live order and payment details directly from Cashfree PG API.
      const [cfOrder, cfPayments] = await Promise.all([
        cashfreeFetchOrder(order.cashfree_order_id, env),
        cashfreeFetchPayments(order.cashfree_order_id, env)
      ]);

      if (!cfOrder || cfOrder.order_id !== order.cashfree_order_id) {
        throw new HttpError(400, "Order reference mismatch with Cashfree.");
      }

      const orderCurrency = String(cfOrder.order_currency || "").toUpperCase();
      if (
        orderCurrency !== order.currency ||
        rupeesToPaise(cfOrder.order_amount) !== Number(order.amount_paise)
      ) {
        throw new HttpError(400, "Order amount or currency does not match record.");
      }

      const payments = Array.isArray(cfPayments) ? cfPayments : [];
      const successPayments = payments.filter(
        (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
      );

      if (String(cfOrder.order_status || "").toUpperCase() !== "PAID" || successPayments.length === 0) {
        const latest = pickLatestPayment(payments);
        const latestStatus = String(latest?.payment_status || "").toUpperCase();
        const cfStatus = String(cfOrder.order_status || "").toUpperCase();

        if (
          latestStatus === "PENDING" ||
          (cfStatus === "ACTIVE" && (!latestStatus || latestStatus === "NOT_ATTEMPTED"))
        ) {
          return sendJson(res, 200, {
            status: "pending",
            order_id: order.id,
            product_name: prod?.name || "Digital Playbook",
            already_processed: false,
            download_token: null,
            email_masked: maskEmail(order.email)
          });
        }

        if (
          ["FAILED", "CANCELLED", "USER_DROPPED", "VOID"].includes(latestStatus) ||
          ["EXPIRED", "TERMINATED"].includes(cfStatus)
        ) {
          await supabase
            .from("orders")
            .update({ status: "failed" })
            .eq("id", order.id)
            .eq("status", "created");
        }

        throw new HttpError(400, "Payment was not completed. You were not charged.");
      }

      const validPayment = successPayments.find(
        (p) =>
          p?.cf_payment_id &&
          (!p.order_id || p.order_id === order.cashfree_order_id) &&
          p.is_captured !== false &&
          String(p.payment_currency || cfOrder.order_currency || "").toUpperCase() === order.currency &&
          rupeesToPaise(p.payment_amount) === Number(order.amount_paise) &&
          (p.order_amount === undefined || rupeesToPaise(p.order_amount) === Number(order.amount_paise))
      );

      if (!validPayment) {
        throw new HttpError(400, "Payment amount, currency, or capture status does not match order.");
      }

      const cashfreePaymentId = String(validPayment.cf_payment_id);
      if (order.cashfree_payment_id && order.cashfree_payment_id !== cashfreePaymentId) {
        throw new HttpError(409, "Order is already associated with a different payment.");
      }

      // Atomic conditional transition so concurrent verify/webhook cannot double-issue tokens.
      const { data: updatedOrder, error: updateErr } = await supabase
        .from("orders")
        .update({
          status: "paid",
          cashfree_payment_id: cashfreePaymentId,
          paid_at: new Date().toISOString()
        })
        .eq("id", order.id)
        .in("status", ["created", "failed"])
        .select("id")
        .maybeSingle();

      if (updateErr) {
        if (updateErr.code === "23505") {
          throw new HttpError(409, "Payment ID is already linked to another order.");
        }
        throw updateErr;
      }

      if (!updatedOrder) {
        return sendJson(res, 200, {
          status: "paid",
          order_id: order.id,
          product_name: prod?.name || "Digital Playbook",
          already_processed: true,
          download_token: null,
          email_masked: maskEmail(order.email)
        });
      }

      const issued = await issueEntitlementIfAbsent({
        supabase,
        orderId: order.id,
        productId: order.product_id,
        env
      });

      if (!issued.created) {
        return sendJson(res, 200, {
          status: "paid",
          order_id: order.id,
          product_name: prod?.name || "Digital Playbook",
          already_processed: true,
          download_token: null,
          email_masked: maskEmail(order.email)
        });
      }

      const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
      const downloadUrl = `${baseUrl}/api/download?token=${encodeURIComponent(issued.rawToken)}`;
      const [emailResult, gaResult] = await Promise.allSettled([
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

      const emailOutcome = emailResult.status === "fulfilled" ? emailResult.value : { sent: false };
      const gaOutcome = gaResult.status === "fulfilled" ? gaResult.value : { sent: false };

      sendJson(res, 200, {
        status: "paid",
        order_id: order.id,
        product_name: prod?.name || "Digital Playbook",
        product_slug: prod?.slug || "",
        product_category: prod?.category || "",
        amount_paise: order.amount_paise,
        is_free: false,
        ga_mp_sent: Boolean(gaOutcome?.sent),
        already_processed: false,
        download_token: issued.rawToken,
        expires_at: issued.expiresAt,
        max_downloads: issued.maxDownloads,
        email_sent: emailOutcome.sent,
        email_masked: maskEmail(order.email)
      });
    } catch (err) {
      handleRouteError(res, err, "verify-payment");
    }
  };
}

export default createVerifyPaymentHandler();
