import path from "node:path";
import { getEnv } from "./_lib/env.js";
import { enforceHttpGuard, handleRouteError, sendJson } from "./_lib/http.js";
import { createProductPageHandler } from "./_lib/product-page.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { buildPublicThumbnailUrl, isMissingThumbnailColumnError } from "./_lib/validation.js";

function isHtmlViewRequest(req) {
  if (req.query?.view !== undefined) {
    const val = Array.isArray(req.query.view) ? req.query.view[0] : req.query.view;
    if (String(val || "").trim().toLowerCase() === "html") return true;
  }
  try {
    const u = new URL(req.url || "/", "https://ankitrathodio.us.ci");
    return (
      u.searchParams.get("view") === "html" || /^\/products\/[^/]+\/?$/i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

export function createProductsHandler({
  getSupabase = getServiceSupabase,
  htmlPath = path.join(process.cwd(), "index.html")
} = {}) {
  const renderHtmlPage = createProductPageHandler({ getSupabase, htmlPath });

  return async function handler(req, res) {
    try {
      if (isHtmlViewRequest(req)) {
        return await renderHtmlPage(req, res);
      }

      if (
        !enforceHttpGuard(req, res, {
          methods: ["GET"],
          requireOriginMatch: false,
          cacheControl: "public, s-maxage=30, stale-while-revalidate=120"
        })
      ) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "products"))) {
        return;
      }

      const env = getEnv();
      const supabase = getSupabase(env);
      let { data: products, error } = await supabase
        .from("products")
        .select(
          "id, slug, name, category, description, label_text, price_paise, currency, color, text_color, is_free, sort_order, thumbnail_path, product_files(id)"
        )
        .eq("status", "published")
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });

      if (error && isMissingThumbnailColumnError(error)) {
        ({ data: products, error } = await supabase
          .from("products")
          .select(
            "id, slug, name, category, description, label_text, price_paise, currency, color, text_color, is_free, sort_order, product_files(id)"
          )
          .eq("status", "published")
          .order("sort_order", { ascending: true })
          .order("created_at", { ascending: true }));
      }

      if (error) {
        throw error;
      }

      // Return ONLY an explicit allowlist of public fields; never expose file metadata or paths.
      const safeProducts = (products || []).map((p) => {
        const files = Array.isArray(p.product_files) ? p.product_files : p.product_files ? [p.product_files] : [];
        return {
          id: p.id,
          slug: p.slug,
          name: p.name,
          category: p.category,
          description: p.description,
          label_text: p.label_text,
          price_paise: p.price_paise,
          currency: p.currency,
          color: p.color,
          text_color: p.text_color,
          is_free: Boolean(p.is_free ?? p.price_paise === 0),
          sort_order: p.sort_order,
          has_file: files.length > 0,
          thumbnail_url: buildPublicThumbnailUrl(p.thumbnail_path, env.supabaseUrl)
        };
      });

      sendJson(res, 200, { products: safeProducts });
    } catch (err) {
      handleRouteError(res, err, "products");
    }
  };
}

export default createProductsHandler();
