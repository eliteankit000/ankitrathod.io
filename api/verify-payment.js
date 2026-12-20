import {
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
  rupeesToPaise
} from "./_lib/cashfree.js";
import {
  clearCheckoutBindingCookie,
  hasVerifiedCheckoutBinding,
  setCustomerAccessCookie
} from "./_lib/customer-access.js";
import { sendDownloadEmail } from "./_lib/email.js";
import {
  buildCustomerProductAccessUrl,
  deriveEntitlementStatus,
  issueEntitlementIfAbsent
} from "./_lib/entitlements.js";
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

async function buildAlreadyProcessedResponse({ supabase, order, prod, req, res, env }) {
  const isBoundCheckoutSession = hasVerifiedCheckoutBinding(req, order.id, env);
  if (!isBoundCheckoutSession) {
    return sendJson(res, 200, {
      status: "paid",
      order_id: order.id,
      product_name: prod?.name || "Digital Playbook",
      already_processed: true,
      download_token: null,
      email_masked: maskEmail(order.email)
    });
  }

  const { data: ent } = await supabase
    .from("entitlements")
    .select("id, expires_at, max_downloads, download_count, revoked")
    .eq("order_id", order.id)
    .maybeSingle();

  const entitlementStatus = ent
    ? deriveEntitlementStatus({ ...ent, orders: { status: order.status } })
    : "missing";

  if (entitlementStatus === "active") {
    setCustomerAccessCookie(
      res,
      req,
      {
        entitlementId: ent.id,
        productId: order.product_id,
        expiresAt: ent.expires_at
      },
      env
    );
    clearCheckoutBindingCookie(res, req, env);
  }

  return sendJson(res, 200, {
    status: "paid",
    order_id: order.id,
    product_id: order.product_id,
    product_name: prod?.name || "Digital Playbook",
    product_slug: prod?.slug || "",
    product_category: prod?.category || "",
    amount_paise: order.amount_paise,
    is_free: false,
    paid_at: order.paid_at || null,
    expires_at: ent?.expires_at || null,
    entitlement_status: entitlementStatus,
    max_downloads: ent?.max_downloads ?? env.downloadMaxCount,
    download_count: ent?.download_count ?? 0,
    session_authorized: entitlementStatus === "active",
    download_url:
      entitlementStatus === "active"
        ? `/api/download?product_id=${encodeURIComponent(order.product_id)}`
        : null,
    already_processed: true,
    download_token: null,
    email_masked: maskEmail(order.email)
  });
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
          "id, product_id, email, amount_paise, currency, status, paid_at, cashfree_order_id, cashfree_payment_id, products(name, slug, category)"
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
        return await buildAlreadyProcessedResponse({ supabase, order, prod, req, res, env });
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

      const paidAtIso = new Date().toISOString();

      // Atomic conditional transition so concurrent verify/webhook cannot double-issue tokens.
      const { data: updatedOrder, error: updateErr } = await supabase
        .from("orders")
        .update({
          status: "paid",
          cashfree_payment_id: cashfreePaymentId,
          paid_at: paidAtIso
        })
        .eq("id", order.id)
        .in("status", ["created", "failed"])
        .select("id, paid_at")
        .maybeSingle();

      if (updateErr) {
        if (updateErr.code === "23505") {
          throw new HttpError(409, "Payment ID is already linked to another order.");
        }
        throw updateErr;
      }

      if (!updatedOrder) {
        return await buildAlreadyProcessedResponse({
          supabase,
          order: { ...order, status: "paid" },
          prod,
          req,
          res,
          env
        });
      }

      const effectivePaidAt = updatedOrder.paid_at || paidAtIso;
      const issued = await issueEntitlementIfAbsent({
        supabase,
        orderId: order.id,
        productId: order.product_id,
        paidAt: effectivePaidAt,
        paymentReference: cashfreePaymentId,
        env
      });

      if (!issued.created) {
        return await buildAlreadyProcessedResponse({
          supabase,
          order: { ...order, status: "paid", paid_at: effectivePaidAt },
          prod,
          req,
          res,
          env
        });
      }

      const baseUrl = env.siteUrl || `https://${req.headers?.host || "localhost"}`;
      const emailDownloadUrl = buildCustomerProductAccessUrl(baseUrl, prod?.slug, issued.rawToken);

      const [emailResult, gaResult] = await Promise.allSettled([
        deliverEmail(
          {
            to: order.email,
            productName: prod?.name || "Digital Playbook",
            orderReference: order.cashfree_order_id || order.id,
            paidAt: effectivePaidAt,
            downloadUrl: emailDownloadUrl,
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

      setCustomerAccessCookie(
        res,
        req,
        {
          entitlementId: issued.entitlementId,
          productId: order.product_id,
          expiresAt: issued.expiresAt
        },
        env
      );
      clearCheckoutBindingCookie(res, req, env);

      sendJson(res, 200, {
        status: "paid",
        order_id: order.id,
        product_id: order.product_id,
        product_name: prod?.name || "Digital Playbook",
        product_slug: prod?.slug || "",
        product_category: prod?.category || "",
        amount_paise: order.amount_paise,
        is_free: false,
        ga_mp_sent: Boolean(gaOutcome?.sent),
        already_processed: false,
        session_authorized: true,
        download_token: issued.rawToken,
        download_url: `/api/download?product_id=${encodeURIComponent(order.product_id)}`,
        paid_at: effectivePaidAt,
        expires_at: issued.expiresAt,
        entitlement_status: "active",
        max_downloads: issued.maxDownloads,
        download_count: 0,
        email_sent: Boolean(emailOutcome?.sent),
        email_masked: maskEmail(order.email)
      });
    } catch (err) {
      handleRouteError(res, err, "verify-payment");
    }
  };
}

export default createVerifyPaymentHandler();
