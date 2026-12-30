import fs from "node:fs";
import path from "node:path";
import { escapeHtml } from "./email.js";
import { getEnv } from "./env.js";
import { applySecurityHeaders, handleRouteError, sendError } from "./http.js";
import { enforceRateLimit } from "./ratelimit.js";
import { getServiceSupabase } from "./supabase.js";
import { buildPublicThumbnailUrl, isMissingThumbnailColumnError } from "./validation.js";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getStorefrontCsp(env) {
  const supabaseOrigin = env?.supabaseUrl || "https://iqoixboqgjsesjzuojlf.supabase.co";
  return `default-src 'self'; script-src 'self' https://sdk.cashfree.com https://challenges.cloudflare.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: ${supabaseOrigin} https://*.cashfree.com https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com; connect-src 'self' https://sdk.cashfree.com https://api.cashfree.com https://sandbox.cashfree.com https://payments.cashfree.com https://payments-test.cashfree.com https://challenges.cloudflare.com https://www.google-analytics.com https://region1.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com; frame-src 'self' https://sdk.cashfree.com https://api.cashfree.com https://sandbox.cashfree.com https://payments.cashfree.com https://payments-test.cashfree.com https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self' https:; frame-ancestors 'none'; upgrade-insecure-requests`;
}

function extractProductParam(req) {
  if (req.query && Object.prototype.hasOwnProperty.call(req.query, "product")) {
    const val = Array.isArray(req.query.product) ? req.query.product[0] : req.query.product;
    return { provided: true, value: String(val || "").trim() };
  }
  try {
    const u = new URL(req.url || "/", "https://ankitrathodio.us.ci");
    if (u.searchParams.has("product")) {
      return { provided: true, value: String(u.searchParams.get("product") || "").trim() };
    }
    const match = u.pathname.match(/^\/products\/([^/]+)\/?$/i);
    if (match) {
      return { provided: true, value: decodeURIComponent(match[1]).trim() };
    }
  } catch {
    return { provided: false, value: "" };
  }
  return { provided: false, value: "" };
}

function resolvePublicOrigin(req, env) {
  if (env.siteUrl && /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/i.test(env.siteUrl)) {
    return env.siteUrl;
  }
  const host = String(req.headers?.host || "").trim();
  if (/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host)) {
    const proto = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
    return `${proto}://${host}`;
  }
  return "https://ankitrathodio.us.ci";
}

function formatInrPlain(paise) {
  if (!Number.isFinite(paise) || paise <= 0) return "Free Guide";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: paise % 100 === 0 ? 0 : 2
  }).format(paise / 100);
}

function injectProductMeta(html, { title, description, canonicalUrl, ogImageUrl, robots = "" }) {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(description);
  const safeUrl = escapeHtml(canonicalUrl);
  const safeImage = escapeHtml(ogImageUrl);

  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`)
    .replace(
      /<meta name="description" content="[^"]*">/i,
      `<meta name="description" content="${safeDesc}">`
    )
    .replace(
      /<meta property="og:title" content="[^"]*">/i,
      `<meta property="og:title" content="${safeTitle}">`
    )
    .replace(
      /<meta property="og:description" content="[^"]*">/i,
      `<meta property="og:description" content="${safeDesc}">\n<meta property="og:url" content="${safeUrl}">`
    )
    .replace(
      /<meta property="og:image" content="[^"]*">/i,
      `<meta property="og:image" content="${safeImage}">`
    )
    .replace(
      /<meta name="twitter:card" content="[^"]*">/i,
      `<meta name="twitter:card" content="summary_large_image">\n<meta name="twitter:title" content="${safeTitle}">\n<meta name="twitter:description" content="${safeDesc}">\n<meta name="twitter:image" content="${safeImage}">`
    )
    .replace(
      /<link rel="canonical" href="[^"]*">/i,
      `<link rel="canonical" href="${safeUrl}">`
    );

  if (robots) {
    out = out.replace(
      /<meta name="viewport"[^>]*>/i,
      (m) => `${m}\n<meta name="robots" content="${escapeHtml(robots)}">`
    );
  }
  return out;
}

export function createProductPageHandler({
  getSupabase = getServiceSupabase,
  htmlPath = path.join(process.cwd(), "index.html")
} = {}) {
  return async function handler(req, res) {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        applySecurityHeaders(res);
        res.setHeader("Allow", "GET, HEAD");
        return sendError(res, 405, "Method not allowed.");
      }

      if (!(await enforceRateLimit(req, res, "products"))) {
        return;
      }

      if (!fs.existsSync(htmlPath)) {
        applySecurityHeaders(res);
        return sendError(res, 500, "Storefront template unavailable.");
      }

      const rawHtml = fs.readFileSync(htmlPath, "utf8");
      const env = getEnv();
      const storefrontCsp = getStorefrontCsp(env);
      const baseOrigin = resolvePublicOrigin(req, env);
      const { provided: hasProductParam, value: rawParam } = extractProductParam(req);

      if (!hasProductParam) {
        applySecurityHeaders(res, {
          csp: storefrontCsp,
          cacheControl: "public, s-maxage=30, stale-while-revalidate=60"
        });
        res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(req.method === "HEAD" ? "" : rawHtml);
        return;
      }

      const normalized = rawParam.length <= 120 ? rawParam : "";
      const isSlug = SLUG_RE.test(normalized);
      const isUuid = UUID_RE.test(normalized);

      let product = null;
      if (isSlug || isUuid) {
        const supabase = getSupabase(env);
        let { data, error } = await supabase
          .from("products")
          .select("id, slug, name, category, description, price_paise, currency, is_free, thumbnail_path")
          .eq("status", "published")
          .eq(isUuid ? "id" : "slug", isUuid ? normalized.toLowerCase() : normalized)
          .maybeSingle();

        if (error && isMissingThumbnailColumnError(error)) {
          ({ data, error } = await supabase
            .from("products")
            .select("id, slug, name, category, description, price_paise, currency, is_free")
            .eq("status", "published")
            .eq(isUuid ? "id" : "slug", isUuid ? normalized.toLowerCase() : normalized)
            .maybeSingle());
        }

        if (error) throw error;
        product = data || null;
      }

      if (!product) {
        const notFoundHtml = injectProductMeta(rawHtml, {
          title: "Product Not Found — Ankit Rathod",
          description: "The requested playbook is unavailable, unpublished, or does not exist.",
          canonicalUrl: `${baseOrigin}/`,
          ogImageUrl: `${baseOrigin}/assets/og-card.png`,
          robots: "noindex, nofollow"
        });
        applySecurityHeaders(res, {
          csp: storefrontCsp,
          cacheControl: "no-store, no-cache, must-revalidate, private"
        });
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(req.method === "HEAD" ? "" : notFoundHtml);
        return;
      }

      const priceLabel = formatInrPlain(product.price_paise);
      const cleanDesc = String(product.description || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const customThumbUrl = buildPublicThumbnailUrl(product.thumbnail_path, env.supabaseUrl);
      const productHtml = injectProductMeta(rawHtml, {
        title: `${product.name} (${priceLabel}) — Ankit Rathod`,
        description: cleanDesc || `${product.name} digital playbook by Ankit Rathod.`,
        canonicalUrl: `${baseOrigin}/products/${encodeURIComponent(product.slug)}`,
        ogImageUrl: customThumbUrl || `${baseOrigin}/assets/og-card.png`
      });

      applySecurityHeaders(res, {
        csp: storefrontCsp,
        cacheControl: "public, s-maxage=30, stale-while-revalidate=60"
      });
      res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(req.method === "HEAD" ? "" : productHtml);
    } catch (err) {
      handleRouteError(res, err, "product-page");
    }
  };
}
