import crypto from "node:crypto";
import { getEnv } from "./env.js";

const GA_MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,24}$/i;
const GA_CLIENT_ID_RE = /^[0-9]{1,20}\.[0-9]{1,20}$/;
const GA_SESSION_ID_RE = /^[0-9]{1,32}$/;
const SAFE_UTM_RE = /^[A-Za-z0-9._-]{1,100}$/;

function cleanUtmValue(val, maxLen) {
  const s = String(val || "").trim();
  if (!s || s.includes("@") || !SAFE_UTM_RE.test(s)) return null;
  return s.slice(0, maxLen);
}

/**
 * Normalizes optional client analytics & attribution context passed during checkout.
 * Guarantees zero PII or malformed values ever reach Postgres or GA4.
 */
export function extractOrderAnalyticsColumns(rawAnalytics) {
  const src = rawAnalytics && typeof rawAnalytics === "object" ? rawAnalytics : {};
  const consentGranted = src.consent_granted === true;
  const rawClientId = String(src.client_id || "").trim();
  const rawSessionId = String(src.session_id || "").trim();

  return {
    ga_client_id: consentGranted && GA_CLIENT_ID_RE.test(rawClientId) ? rawClientId : null,
    ga_session_id: consentGranted && GA_SESSION_ID_RE.test(rawSessionId) ? rawSessionId : null,
    ga_consent_granted: consentGranted,
    utm_source: cleanUtmValue(src.utm_source, 64),
    utm_medium: cleanUtmValue(src.utm_medium, 64),
    utm_campaign: cleanUtmValue(src.utm_campaign, 100),
    utm_content: cleanUtmValue(src.utm_content, 100),
    utm_term: cleanUtmValue(src.utm_term, 100)
  };
}

export function isMissingAnalyticsColumnError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  return (
    code === "PGRST204" ||
    code === "42703" ||
    /ga_client_id|ga_session_id|ga_consent_granted|ga_purchase_sent_at|ga_refund_sent_at|utm_source/i.test(msg)
  );
}

/**
 * Inserts an order row including optional analytics/attribution columns, automatically
 * falling back to the core order columns if the additive migration is not yet applied.
 */
export async function insertOrderSafe({ supabase, coreOrder, rawAnalytics }) {
  const analyticsCols = extractOrderAnalyticsColumns(rawAnalytics);
  let { error } = await supabase.from("orders").insert({
    ...coreOrder,
    ...analyticsCols
  });

  if (error && isMissingAnalyticsColumnError(error)) {
    console.warn("[ga4] orders insert falling back without analytics columns (migration pending)");
    ({ error } = await supabase.from("orders").insert(coreOrder));
  }

  return { error };
}

export function buildGa4OrderItem({ slug, name, category, amountPaise }) {
  const priceInr = Number((Number(amountPaise || 0) / 100).toFixed(2));
  return {
    item_id: String(slug || "digital-playbook").slice(0, 120),
    item_name: String(name || "Digital Playbook").slice(0, 140),
    item_category: String(category || "Business playbook").slice(0, 80),
    price: priceInr,
    quantity: 1
  };
}

function buildFallbackLandingUrl(baseUrl, utm) {
  const cleanBase = String(baseUrl || "https://ankit-rathod-store.vercel.app").replace(/\/+$/, "");
  const params = new URLSearchParams();
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    if (utm?.[key]) params.set(key, utm[key]);
  }
  const qs = params.toString();
  return qs ? `${cleanBase}/?${qs}` : `${cleanBase}/`;
}

/**
 * Sends events to Google Analytics 4 Measurement Protocol v2 with strict timeout & fail-open behavior.
 * Never throws or logs sensitive secrets.
 */
export async function sendGa4MeasurementEvent({
  clientId,
  sessionId,
  events,
  env = getEnv(),
  fetchImpl = fetch
}) {
  const measurementId = String(env.gaMeasurementId || "").trim();
  const apiSecret = String(env.gaApiSecret || "").trim();

  if (!measurementId || !apiSecret || !GA_MEASUREMENT_ID_RE.test(measurementId)) {
    return { sent: false, skipped: "unconfigured" };
  }
  if (!clientId || !Array.isArray(events) || events.length === 0) {
    return { sent: false, skipped: "invalid_payload" };
  }

  const numericSessionId =
    sessionId && GA_SESSION_ID_RE.test(String(sessionId)) ? Number(sessionId) : undefined;

  const formattedEvents = events.map((ev) => ({
    name: ev.name,
    params: {
      ...(numericSessionId && Number.isSafeInteger(numericSessionId)
        ? { session_id: numericSessionId }
        : {}),
      engagement_time_msec: 1,
      ...ev.params
    }
  }));

  const endpoint =
    `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}` +
    `&api_secret=${encodeURIComponent(apiSecret)}`;

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: String(clientId),
        consent: {
          ad_user_data: "DENIED",
          ad_personalization: "DENIED"
        },
        events: formattedEvents
      }),
      signal: AbortSignal.timeout(1500)
    });

    if (!response.ok) {
      console.warn("[ga4] Measurement Protocol rejected request", { status: response.status });
      return { sent: false, status: response.status };
    }
    return { sent: true };
  } catch (err) {
    console.warn("[ga4] Measurement Protocol failed:", err?.name || "Error");
    return { sent: false, skipped: "network_error" };
  }
}

/**
 * Atomically records a single verified paid purchase in GA4 (transaction_id = order.id).
 * Never runs for ₹0 orders or unconsented sessions. Fail-open before migration completes.
 */
export async function dispatchGa4OrderPurchase({
  supabase,
  orderId,
  amountPaise,
  currency = "INR",
  product = null,
  env = getEnv(),
  fetchImpl = fetch
}) {
  if (!Number.isFinite(Number(amountPaise)) || Number(amountPaise) <= 0) {
    return { sent: false, skipped: "zero_amount" };
  }
  if (!env.gaMeasurementId || !env.gaApiSecret) {
    return { sent: false, skipped: "unconfigured" };
  }

  try {
    const { data: orderMeta, error: metaErr } = await supabase
      .from("orders")
      .select(
        "id, ga_client_id, ga_session_id, ga_consent_granted, utm_source, utm_medium, utm_campaign, utm_content, utm_term, ga_purchase_sent_at"
      )
      .eq("id", orderId)
      .maybeSingle();

    if (metaErr) {
      if (isMissingAnalyticsColumnError(metaErr)) {
        console.warn("[ga4] analytics columns pending migration on orders");
      }
      return { sent: false, skipped: "lookup_error" };
    }

    if (!orderMeta || orderMeta.ga_consent_granted !== true) {
      return { sent: false, skipped: "no_consent" };
    }
    if (orderMeta.ga_purchase_sent_at) {
      return { sent: false, skipped: "already_sent" };
    }

    const { data: claimed, error: claimErr } = await supabase
      .from("orders")
      .update({ ga_purchase_sent_at: new Date().toISOString() })
      .eq("id", orderId)
      .is("ga_purchase_sent_at", null)
      .select("id")
      .maybeSingle();

    if (claimErr || !claimed) {
      return { sent: false, skipped: "already_claimed" };
    }

    const hadBrowserClient = Boolean(orderMeta.ga_client_id);
    const clientId = orderMeta.ga_client_id || crypto.randomUUID();
    const events = [];

    if (!hadBrowserClient && orderMeta.utm_source) {
      events.push({
        name: "page_view",
        params: {
          page_location: buildFallbackLandingUrl(env.siteUrl, orderMeta),
          page_title: "Checkout Complete"
        }
      });
    }

    events.push({
      name: "purchase",
      params: {
        transaction_id: orderId,
        currency: String(currency || "INR").toUpperCase(),
        value: Number((Number(amountPaise) / 100).toFixed(2)),
        payment_type: "razorpay",
        items: [
          buildGa4OrderItem({
            slug: product?.slug,
            name: product?.name,
            category: product?.category,
            amountPaise
          })
        ]
      }
    });

    return await sendGa4MeasurementEvent({
      clientId,
      sessionId: hadBrowserClient ? orderMeta.ga_session_id : undefined,
      events,
      env,
      fetchImpl
    });
  } catch {
    return { sent: false, skipped: "exception" };
  }
}

/**
 * Atomically records a single verified refund in GA4 (transaction_id = order.id).
 */
export async function dispatchGa4OrderRefund({
  supabase,
  orderId,
  env = getEnv(),
  fetchImpl = fetch
}) {
  if (!env.gaMeasurementId || !env.gaApiSecret) {
    return { sent: false, skipped: "unconfigured" };
  }

  try {
    const { data: orderRow, error: rowErr } = await supabase
      .from("orders")
      .select(
        "id, amount_paise, currency, ga_client_id, ga_session_id, ga_consent_granted, ga_refund_sent_at, products(slug, name, category)"
      )
      .eq("id", orderId)
      .maybeSingle();

    if (rowErr) {
      if (isMissingAnalyticsColumnError(rowErr)) {
        console.warn("[ga4] analytics columns pending migration on orders");
      }
      return { sent: false, skipped: "lookup_error" };
    }

    if (!orderRow || Number(orderRow.amount_paise) <= 0 || orderRow.ga_consent_granted !== true) {
      return { sent: false, skipped: "ineligible" };
    }
    if (orderRow.ga_refund_sent_at) {
      return { sent: false, skipped: "already_sent" };
    }

    const { data: claimed, error: claimErr } = await supabase
      .from("orders")
      .update({ ga_refund_sent_at: new Date().toISOString() })
      .eq("id", orderId)
      .is("ga_refund_sent_at", null)
      .select("id")
      .maybeSingle();

    if (claimErr || !claimed) {
      return { sent: false, skipped: "already_claimed" };
    }

    const prod = Array.isArray(orderRow.products) ? orderRow.products[0] : orderRow.products;
    return await sendGa4MeasurementEvent({
      clientId: orderRow.ga_client_id || crypto.randomUUID(),
      sessionId: orderRow.ga_client_id ? orderRow.ga_session_id : undefined,
      events: [
        {
          name: "refund",
          params: {
            transaction_id: orderId,
            currency: String(orderRow.currency || "INR").toUpperCase(),
            value: Number((Number(orderRow.amount_paise) / 100).toFixed(2)),
            items: [
              buildGa4OrderItem({
                slug: prod?.slug,
                name: prod?.name,
                category: prod?.category,
                amountPaise: orderRow.amount_paise
              })
            ]
          }
        }
      ],
      env,
      fetchImpl
    });
  } catch {
    return { sent: false, skipped: "exception" };
  }
}

/**
 * Records a verified post-RPC guide download in GA4 when consented & MP configured.
 * Strictly strips tokens/PII; only sends non-sensitive item slug & name.
 */
export async function dispatchGa4Download({
  supabase,
  claim,
  env = getEnv(),
  fetchImpl = fetch
}) {
  if (!env.gaMeasurementId || !env.gaApiSecret || !claim?.entitlement_id) {
    return { sent: false, skipped: "unconfigured" };
  }

  try {
    const { data: entRow, error: entErr } = await supabase
      .from("entitlements")
      .select("order_id, orders(id, ga_client_id, ga_session_id, ga_consent_granted)")
      .eq("id", claim.entitlement_id)
      .maybeSingle();

    if (entErr) return { sent: false, skipped: "lookup_error" };
    const order = Array.isArray(entRow?.orders) ? entRow.orders[0] : entRow?.orders;
    if (!order || order.ga_consent_granted !== true) {
      return { sent: false, skipped: "no_consent" };
    }

    return await sendGa4MeasurementEvent({
      clientId: order.ga_client_id || crypto.randomUUID(),
      sessionId: order.ga_client_id ? order.ga_session_id : undefined,
      events: [
        {
          name: "guide_download",
          params: {
            item_id: String(claim.product_slug || "digital-playbook").slice(0, 120),
            item_name: String(claim.product_name || "Digital Playbook").slice(0, 140),
            delivery_channel: "server_download"
          }
        }
      ],
      env,
      fetchImpl
    });
  } catch {
    return { sent: false, skipped: "exception" };
  }
}
