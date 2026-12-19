import crypto from "node:crypto";
import { getEnv, requireEnvValue } from "./_lib/env.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { createRazorpayOrder } from "./_lib/razorpay.js";
import { insertOrderSafe } from "./_lib/ga4.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { createOrderSchema, formatZodError } from "./_lib/validation.js";

export function createCreateOrderHandler({
  getSupabase = getServiceSupabase,
  razorpayCreateOrder = createRazorpayOrder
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

      const { product_id: productId, email, analytics } = parsed.data;
      const env = getEnv();
      const keyId = requireEnvValue(env.razorpayKeyId, "RAZORPAY_KEY_ID");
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
      const rzpOrder = await razorpayCreateOrder(
        {
          amountPaise: product.price_paise,
          currency: product.currency || "INR",
          receipt: internalOrderId.replace(/-/g, "").slice(0, 32),
          notes: {
            internal_order_id: internalOrderId,
            product_id: product.id
          }
        },
        env
      );

      const { error: insertErr } = await insertOrderSafe({
        supabase,
        coreOrder: {
          id: internalOrderId,
          product_id: product.id,
          email,
          razorpay_order_id: rzpOrder.id,
          amount_paise: product.price_paise,
          currency: product.currency || "INR",
          status: "created"
        },
        rawAnalytics: analytics
      });

      if (insertErr) {
        throw insertErr;
      }

      sendJson(res, 201, {
        order_id: internalOrderId,
        razorpay_order_id: rzpOrder.id,
        amount_paise: product.price_paise,
        currency: product.currency || "INR",
        key_id: keyId,
        product_name: product.name
      });
    } catch (err) {
      handleRouteError(res, err, "create-order");
    }
  };
}

export default createCreateOrderHandler();
