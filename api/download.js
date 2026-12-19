import { getEnv } from "./_lib/env.js";
import { buildSafeDownloadFilename, hashToken } from "./_lib/entitlements.js";
import {
  enforceHttpGuard,
  getClientIp,
  handleRouteError,
  hashIp,
  sendError
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { dispatchGa4Download } from "./_lib/ga4.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { downloadTokenSchema } from "./_lib/validation.js";

const GENERIC_UNAVAILABLE_MSG =
  "This download link is invalid, expired, or has reached its download limit.";

function sendGenericUnavailable(req, res) {
  const accept = String(req.headers?.accept || "").toLowerCase();
  if (accept.includes("text/html") && !accept.includes("application/json")) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Download Unavailable — Ankit Rathod</title>
<link rel="stylesheet" href="/assets/main.css">
</head>
<body>
<main class="wrap page-shell">
  <p class="label">Digital Delivery</p>
  <h1>Download unavailable.</h1>
  <p class="lead">${GENERIC_UNAVAILABLE_MSG}</p>
  <p>If you believe this is a mistake, check your confirmation email or <a href="/contact">contact support</a> with your order ID.</p>
  <div class="actions"><a class="btn" href="/">Back to store</a></div>
</main>
</body>
</html>`);
    return;
  }
  sendError(res, 404, GENERIC_UNAVAILABLE_MSG);
}

function extractQueryToken(req) {
  if (req.query?.token !== undefined) {
    return Array.isArray(req.query.token) ? req.query.token[0] : req.query.token;
  }
  try {
    const u = new URL(req.url || "", "http://localhost");
    return u.searchParams.get("token") || "";
  } catch {
    return "";
  }
}

export function createDownloadHandler({
  getSupabase = getServiceSupabase,
  gaDispatchDownload = dispatchGa4Download
} = {}) {
  return async function handler(req, res) {
    try {
      if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "download"))) {
        return;
      }

      const rawToken = extractQueryToken(req);
      const parsedToken = downloadTokenSchema.safeParse(rawToken);
      if (!parsedToken.success) {
        return sendGenericUnavailable(req, res);
      }

      const env = getEnv();
      const supabase = getSupabase(env);
      const tokenHash = hashToken(parsedToken.data);
      const ipHash = hashIp(getClientIp(req), env.ipHashSecret);
      const userAgent = String(req.headers?.["user-agent"] || "").slice(0, 255);

      const { data: claimRows, error: rpcErr } = await supabase.rpc("claim_download_token", {
        p_token_hash: tokenHash,
        p_ip_hash: ipHash,
        p_user_agent: userAgent
      });

      if (rpcErr || !Array.isArray(claimRows) || claimRows.length === 0) {
        return sendGenericUnavailable(req, res);
      }

      const claim = claimRows[0];
      const downloadFilename = buildSafeDownloadFilename(claim.product_slug, claim.original_name);

      const { data: signedData, error: signedErr } = await supabase.storage
        .from("product-files")
        .createSignedUrl(claim.storage_path, 60, {
          download: downloadFilename
        });

      if (signedErr || !signedData?.signedUrl) {
        console.error("[download] Failed to create signed URL");
        return sendGenericUnavailable(req, res);
      }

      await gaDispatchDownload({ supabase, claim, env });

      res.statusCode = 302;
      res.setHeader("Location", signedData.signedUrl);
      res.end();
    } catch (err) {
      handleRouteError(res, err, "download");
    }
  };
}

export default createDownloadHandler();
