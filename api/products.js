import { enforceHttpGuard, handleRouteError, sendJson } from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";

export function createProductsHandler({ getSupabase = getServiceSupabase } = {}) {
  return async function handler(req, res) {
    try {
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

      const supabase = getSupabase();
      const { data: products, error } = await supabase
        .from("products")
        .select(
          "id, slug, name, category, description, label_text, price_paise, currency, color, text_color, is_free, sort_order, product_files(id)"
        )
        .eq("status", "published")
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });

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
          has_file: files.length > 0
        };
      });

      sendJson(res, 200, { products: safeProducts });
    } catch (err) {
      handleRouteError(res, err, "products");
    }
  };
}

export default createProductsHandler();
