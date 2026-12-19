import { getEnv, requireEnvValue } from "./_lib/env.js";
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
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { fetchRazorpayPayment, verifyCheckoutSignature } from "./_lib/razorpay.js";
import { dispatchGa4OrderPurchase } from "./_lib/ga4.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { formatZodError, verifyPaymentSchema } from "./_lib/validation.js";

export function createVerifyPaymentHandler({
  getSupabase = getServiceSupabase,
  razorpayFetchPayment = fetchRazorpayPayment,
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

      const {
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature
      } = parsed.data;

      const env = getEnv();
      const keySecret = requireEnvValue(env.razorpayKeySecret, "RAZORPAY_KEY_SECRET");

      const sigValid = verifyCheckoutSignature({
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature,
        keySecret
      });
      if (!sigValid) {
        throw new HttpError(400, "Payment signature verification failed.");
      }

      const supabase = getSupabase(env);
      const { data: order, error: orderErr } = await supabase
        .from("orders")
        .select(
          "id, product_id, email, amount_paise, currency, status, razorpay_payment_id, products(name, slug, category)"
        )
        .eq("razorpay_order_id", razorpayOrderId)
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
        if (order.razorpay_payment_id && order.razorpay_payment_id !== razorpayPaymentId) {
          throw new HttpError(409, "Order is already associated with a different payment.");
        }
        return sendJson(res, 200, {
          status: "paid",
          order_id: order.id,
          product_name: order.products?.name || "Digital Playbook",
          already_processed: true,
          download_token: null,
          email_masked: maskEmail(order.email)
        });
      }

      // Confirm live payment status, amount, currency, and order_id directly from Razorpay API.
      const payment = await razorpayFetchPayment(razorpayPaymentId, env);
      if (
        !payment ||
        payment.id !== razorpayPaymentId ||
        payment.order_id !== razorpayOrderId ||
        payment.status !== "captured" ||
        Number(payment.amount) !== Number(order.amount_paise) ||
        String(payment.currency || "").toUpperCase() !== order.currency
      ) {
        throw new HttpError(400, "Payment amount, currency, or capture status does not match order.");
      }

      // Atomic conditional transition so concurrent verify/webhook cannot double-issue tokens.
      const { data: updatedOrder, error: updateErr } = await supabase
        .from("orders")
        .update({
          status: "paid",
          razorpay_payment_id: razorpayPaymentId,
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
          product_name: order.products?.name || "Digital Playbook",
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
          product_name: order.products?.name || "Digital Playbook",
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
