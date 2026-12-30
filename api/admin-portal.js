import fs from "node:fs";
import path from "node:path";
import { verifyAdminGateRequest } from "./_lib/admin-gate.js";
import { getEnv } from "./_lib/env.js";
import {
  applySecurityHeaders,
  handleRouteError,
  logSecurityEvent,
  sendError
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";

const ADMIN_ASSETS = {
  "index.html": {
    file: "index.html",
    contentType: "text/html; charset=utf-8"
  },
  "admin.js": {
    file: "admin.js",
    contentType: "application/javascript; charset=utf-8"
  },
  "admin-helpers.js": {
    file: "admin-helpers.js",
    contentType: "application/javascript; charset=utf-8"
  },
  "admin.css": {
    file: "admin.css",
    contentType: "text/css; charset=utf-8"
  }
};

const GATE_PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests";

function getAdminPortalCsp(env) {
  const supabaseOrigin = env.supabaseUrl || "https://iqoixboqgjsesjzuojlf.supabase.co";
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: ${supabaseOrigin}; connect-src 'self' ${supabaseOrigin}; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests`;
}

function renderNeutralGateHtml({ status = 401, mode = "otp", reason = "" } = {}) {
  const isDenied = status === 403 || status === 503;
  const title =
    status === 503
      ? "Access Temporarily Unavailable"
      : isDenied
      ? "Access Restricted"
      : "Owner Verification Required";
  const subtitle =
    status === 503
      ? "Access control configuration is incomplete."
      : isDenied
      ? "This endpoint is restricted to the authorized owner."
      : "Enter your authorized owner email to receive a one-time access code.";

  const formHtml =
    !isDenied && (mode === "otp" || mode === "cloudflare+otp")
      ? `
    <form id="gate-request-form" class="gate-form" novalidate>
      <label for="gate-email">Owner Email</label>
      <input id="gate-email" name="email" type="email" autocomplete="email" placeholder="owner@example.com" required>
      <button type="submit">Send Access Code</button>
    </form>
    <form id="gate-verify-form" class="gate-form" hidden novalidate>
      <label for="gate-code">6-Digit Access Code</label>
      <input id="gate-code" name="code" type="text" inputmode="numeric" pattern="[0-9\\s]{6,12}" maxlength="12" autocomplete="one-time-code" placeholder="123456" required>
      <button type="submit">Continue</button>
    </form>
    <details class="gate-recovery">
      <summary>Emergency recovery key</summary>
      <form id="gate-recovery-form" class="gate-form" novalidate>
        <label for="rec-email">Owner Email</label>
        <input id="rec-email" name="email" type="email" autocomplete="email" required>
        <label for="rec-key">Recovery Key</label>
        <input id="rec-key" name="recovery_key" type="password" autocomplete="off" minlength="16" required>
        <button type="submit">Verify Recovery Key</button>
      </form>
    </details>
    <p id="gate-status" class="status" role="status"></p>
    <script src="/api/admin-gate?asset=gate.js" defer></script>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>${title} — Ankit Rathod</title>
<meta name="theme-color" content="#F7F5F0">
<link rel="icon" type="image/x-icon" href="/assets/favicon.ico?v=3">
<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32x32.png?v=3">
<link rel="icon" type="image/png" sizes="16x16" href="/assets/favicon-16x16.png?v=3">
<link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png?v=3">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Playfair+Display:ital,wght@0,400;0,500;0,600;1,400&display=swap">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#F7F5F0;color:#171717;font:400 16px/1.6 'Inter',system-ui,-apple-system,sans-serif;min-height:100vh;display:grid;place-items:center;padding:24px}
.box{width:min(440px,100%);background:#FBFAF6;border:1px solid #E6E1D8;padding:32px;display:grid;gap:16px}
.brand-lockup{display:inline-flex;align-items:center;gap:12px;padding-bottom:14px;border-bottom:1px solid #E6E1D8;font:600 18px/1.2 'Playfair Display',Georgia,serif;letter-spacing:.08em;color:#171717}
.brand-lockup small{display:block;font:500 9px/1.8 'Inter',system-ui,sans-serif;letter-spacing:.24em;color:#6C6860}
.brand-logo{width:44px;height:44px;border-radius:50%;object-fit:cover;object-position:center;flex-shrink:0;display:block;border:1px solid #E6E1D8}
h1{font:500 26px/1.15 'Playfair Display',Georgia,serif}
p{color:#6C6860;font-size:14px}
.gate-form{display:grid;gap:10px}
label{font-size:11px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#6C6860}
input{width:100%;height:44px;padding:0 12px;border:1px solid #817B70;background:#F7F5F0;color:#171717;font-size:15px}
button{height:44px;border:1px solid #171717;background:#171717;color:#F7F5F0;font-size:12px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;cursor:pointer;transition:background .25s,color .25s,border-color .25s}
button:hover{background:#B99A6B;border-color:#B99A6B;color:#171717}
button:disabled{opacity:.6;cursor:not-allowed}
.status{min-height:20px;font-size:13px;color:#171717}
.status.err{color:#8A2418}
.gate-recovery{margin-top:6px;border-top:1px solid #E6E1D8;padding-top:12px}
.gate-recovery summary{cursor:pointer;font-size:12px;color:#6C6860}
.gate-recovery .gate-form{margin-top:12px}
[hidden]{display:none!important}
</style>
</head>
<body>
<main class="box" data-gate-state="${reason ? "restricted" : "locked"}">
  <div class="brand-lockup">
    <img class="brand-logo" src="/assets/brand-logo.webp?v=3" alt="Ankit Rathod portrait" width="44" height="44">
    <span>ANKIT RATHOD<small>STORE ADMINISTRATION</small></span>
  </div>
  <h1>${title}</h1>
  <p>${subtitle}</p>
  ${formHtml}
</main>
</body>
</html>`;
}

function extractAssetParam(req) {
  if (req.query?.asset !== undefined) {
    return Array.isArray(req.query.asset) ? req.query.asset[0] : req.query.asset;
  }
  try {
    return new URL(req.url || "", "http://localhost").searchParams.get("asset") || "index.html";
  } catch {
    return "index.html";
  }
}

export function createAdminPortalHandler({
  verifyGate = verifyAdminGateRequest,
  adminDir = path.join(process.cwd(), "admin")
} = {}) {
  return async function handler(req, res) {
    try {
      const env = getEnv();
      const assetKey = String(extractAssetParam(req) || "index.html").trim();

      res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      if (req.method !== "GET" && req.method !== "HEAD") {
        applySecurityHeaders(res);
        res.setHeader("Allow", "GET, HEAD");
        return sendError(res, 405, "Method not allowed.");
      }

      if (!(await enforceRateLimit(req, res, "admin-portal"))) {
        return;
      }

      const gate = await verifyGate(req, env);
      if (!gate.ok) {
        logSecurityEvent("admin_portal_blocked", {
          asset: assetKey,
          mode: gate.mode,
          reason: gate.reason,
          status: gate.status
        });

        if (assetKey === "index.html") {
          applySecurityHeaders(res, { csp: GATE_PAGE_CSP });
          res.statusCode = gate.status;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            req.method === "HEAD"
              ? ""
              : renderNeutralGateHtml({ status: gate.status, mode: gate.mode, reason: gate.reason })
          );
          return;
        }

        applySecurityHeaders(res);
        return sendError(
          res,
          gate.status,
          gate.status === 503
            ? "Admin access gate is not configured."
            : gate.status === 403
            ? "Access denied."
            : "Owner verification required."
        );
      }

      const spec = ADMIN_ASSETS[assetKey];
      if (!spec) {
        applySecurityHeaders(res);
        return sendError(res, 404, "Not found.");
      }

      const resolvedRoot = path.resolve(adminDir);
      const targetPath = path.resolve(resolvedRoot, spec.file);
      if (!targetPath.startsWith(resolvedRoot + path.sep) || !fs.existsSync(targetPath)) {
        applySecurityHeaders(res);
        return sendError(res, 404, "Not found.");
      }

      const csp =
        assetKey === "index.html"
          ? getAdminPortalCsp(env)
          : "default-src 'none'; frame-ancestors 'none'";
      applySecurityHeaders(res, { csp });
      res.statusCode = 200;
      res.setHeader("Content-Type", spec.contentType);
      res.end(req.method === "HEAD" ? "" : fs.readFileSync(targetPath, "utf8"));
    } catch (err) {
      handleRouteError(res, err, "admin-portal");
    }
  };
}

export default createAdminPortalHandler();
