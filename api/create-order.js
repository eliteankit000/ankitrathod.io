import crypto from "node:crypto";
import { createCashfreeOrder, getCashfreeMode } from "./_lib/cashfree.js";
import { setCheckoutBindingCookie } from "./_lib/customer-access.js";
import { getEnv, requireEnvValue } from "./_lib/env.js";
import { insertOrderSafe } from "./_lib/ga4.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceIdentifierRateLimit, enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { createOrderSchema, formatZodError } from "./_lib/validation.js";

function resolveSafeHttpsBaseUrl(req, env) {
  const candidate = env.siteUrl || (req.headers?.host ? `https://${req.headers.host}` : "");
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(candidate) ? candidate : "";
}

export function createCreateOrderHandler({
  getSupabase = getServiceSupabase,
  cashfreeCreateOrder = createCashfreeOrder
} = {}) {
  return async function handler(req, res) {
    try {
      if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "create-order"))) {
        return;
      }

      const body = await readJsonBody(req, 8192);
      const parsed = createOrderSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpError(400, formatZodError(parsed.error));
      }

      const { product_id: productId, email, phone, analytics } = parsed.data;
      const env = getEnv();
      requireEnvValue(env.cashfreeAppId, "CASHFREE_APP_ID");
      requireEnvValue(env.cashfreeSecretKey, "CASHFREE_SECRET_KEY");

      if (getCashfreeMode(env) === "production" && !phone) {
        throw new HttpError(400, "Enter a valid 10-digit mobile number to proceed.");
      }

      if (!(await enforceIdentifierRateLimit(req, res, "create-order-email", email))) {
        return;
      }

      const supabase = getSupabase(env);

      // Authoritative lookup from database: never trust client-supplied prices.
      const { data: product, error: prodError } = await supabase
        .from("products")
        .select("id, name, price_paise, currency, status, product_files(id)")
        .eq("id", productId)
        .eq("status", "published")
        .maybeSingle();

      if (prodError) throw prodError;
      if (!product) {
        throw new HttpError(404, "Product is unavailable.");
      }

      if (product.price_paise <= 0) {
        throw new HttpError(400, "Free guides must be claimed using the free guide form.");
      }

      const files = Array.isArray(product.product_files)
        ? product.product_files
        : product.product_files
        ? [product.product_files]
        : [];
      if (files.length === 0) {
        throw new HttpError(409, "This product file is not ready for purchase yet.");
      }

      const internalOrderId = crypto.randomUUID();
      const customerId = `cust_${crypto.createHash("sha256").update(email).digest("hex").slice(0, 24)}`;
      const safeHttpsBase = resolveSafeHttpsBaseUrl(req, env);
      const returnUrl = safeHttpsBase ? `${safeHttpsBase}/success?order_id={order_id}` : undefined;
      const notifyUrl = safeHttpsBase ? `${safeHttpsBase}/api/cashfree-webhook` : undefined;

      const cfOrder = await cashfreeCreateOrder(
        {
          orderId: internalOrderId,
          amountPaise: product.price_paise,
          currency: product.currency || "INR",
          customerId,
          customerEmail: email,
          customerPhone: phone || "9999999999",
          returnUrl,
          notifyUrl,
          orderNote: product.name,
          orderTags: {
            internal_order_id: internalOrderId,
            product_id: product.id
          }
        },
        env
      );

      const cashfreeOrderId = String(cfOrder.order_id || internalOrderId);

      const { error: insertErr } = await insertOrderSafe({
        supabase,
        coreOrder: {
          id: internalOrderId,
          product_id: product.id,
          email,
          cashfree_order_id: cashfreeOrderId,
          amount_paise: product.price_paise,
          currency: product.currency || "INR",
          status: "created"
        },
        rawAnalytics: analytics
      });

      if (insertErr) {
        throw insertErr;
      }

      setCheckoutBindingCookie(res, req, { orderId: internalOrderId, productId: product.id }, env);

      sendJson(res, 201, {
        order_id: internalOrderId,
        cashfree_order_id: cashfreeOrderId,
        cf_order_id: cfOrder.cf_order_id ? String(cfOrder.cf_order_id) : null,
        payment_session_id: cfOrder.payment_session_id,
        cashfree_mode: getCashfreeMode(env),
        amount_paise: product.price_paise,
        currency: product.currency || "INR",
        product_name: product.name
      });
    } catch (err) {
      handleRouteError(res, err, "create-order");
    }
  };
}

export default createCreateOrderHandler();
