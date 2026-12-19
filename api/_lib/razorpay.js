import crypto from "node:crypto";
import { getEnv, requireEnvValue } from "./env.js";

export function timingSafeEqualHex(hexA, hexB) {
  if (typeof hexA !== "string" || typeof hexB !== "string") return false;
  const aClean = hexA.trim().toLowerCase();
  const bClean = hexB.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(aClean) || !/^[0-9a-f]+$/.test(bClean)) return false;
  if (aClean.length !== bClean.length) return false;
  const bufA = Buffer.from(aClean, "hex");
  const bufB = Buffer.from(bClean, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyCheckoutSignature({ orderId, paymentId, signature, keySecret }) {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`, "utf8")
    .digest("hex");
  return timingSafeEqualHex(expected, signature);
}

export function verifyWebhookSignature({ rawBodyBuffer, signature, webhookSecret }) {
  if (!Buffer.isBuffer(rawBodyBuffer) || !signature || !webhookSecret) return false;
  const expected = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBodyBuffer)
    .digest("hex");
  return timingSafeEqualHex(expected, signature);
}

function razorpayAuthHeader(env) {
  const keyId = requireEnvValue(env.razorpayKeyId, "RAZORPAY_KEY_ID");
  const keySecret = requireEnvValue(env.razorpayKeySecret, "RAZORPAY_KEY_SECRET");
  return "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
}

export async function createRazorpayOrder(
  { amountPaise, currency = "INR", receipt, notes = {} },
  env = getEnv()
) {
  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: razorpayAuthHeader(env),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency,
      receipt: String(receipt).slice(0, 40),
      payment_capture: 1,
      notes
    })
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Razorpay order creation failed (${response.status}): ${errBody.slice(0, 180)}`);
  }

  return response.json();
}

export async function fetchRazorpayPayment(paymentId, env = getEnv()) {
  const safeId = encodeURIComponent(String(paymentId || "").trim());
  const response = await fetch(`https://api.razorpay.com/v1/payments/${safeId}`, {
    method: "GET",
    headers: {
      Authorization: razorpayAuthHeader(env)
    }
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Razorpay payment lookup failed (${response.status}): ${errBody.slice(0, 180)}`);
  }

  return response.json();
}
