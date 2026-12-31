import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const distDir = path.join(root, "dist");

const ROOT_HTML_AND_SEO_FILES = [
  "index.html",
  "success.html",
  "download.html",
  "404.html",
  "privacy.html",
  "terms.html",
  "refund-policy.html",
  "delivery-policy.html",
  "contact.html",
  "robots.txt",
  "sitemap.xml"
];

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const DEFAULT_SITE_URL = "https://ankitrathodio.us.ci";
const rawSiteUrl = (process.env.SITE_URL || "").trim().replace(/\/+$/, "");
const siteUrl = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(rawSiteUrl)
  ? rawSiteUrl
  : DEFAULT_SITE_URL;

for (const file of ROOT_HTML_AND_SEO_FILES) {
  const srcPath = path.join(root, file);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing required deliverable file: ${file}`);
  }
  const destPath = path.join(distDir, file);
  if (siteUrl && file === "index.html") {
    let html = fs.readFileSync(srcPath, "utf8");
    html = html
      .replace('<link rel="canonical" href="/">', `<link rel="canonical" href="${siteUrl}/">`)
      .replace('<meta property="og:image" content="/assets/og-card.png">', `<meta property="og:url" content="${siteUrl}/">\n<meta property="og:image" content="${siteUrl}/assets/og-card.png">`)
      .replace('<meta name="twitter:image" content="/assets/og-card.png">', `<meta name="twitter:image" content="${siteUrl}/assets/og-card.png">`);
    fs.writeFileSync(destPath, html, "utf8");
  } else if (siteUrl && file === "sitemap.xml") {
    let xml = fs.readFileSync(srcPath, "utf8");
    xml = xml.replace(/<loc>(\/[^<]*)<\/loc>/g, `<loc>${siteUrl}$1</loc>`);
    fs.writeFileSync(destPath, xml, "utf8");
  } else {
    fs.copyFileSync(srcPath, destPath);
  }
}

// Store admin portal is served exclusively via gated /api/admin-portal (never statically in dist/).

// Copy public assets (CSS, JS, SVG, portraits, favicons)
copyRecursive(path.join(root, "public", "assets"), path.join(distDir, "assets"));
const rootFaviconSrc = path.join(root, "public", "assets", "favicon.ico");
if (fs.existsSync(rootFaviconSrc)) {
  fs.copyFileSync(rootFaviconSrc, path.join(distDir, "favicon.ico"));
}

// Self-host pinned supabase-js browser UMD bundle
const supabaseUmdSrc = path.join(
  root,
  "node_modules",
  "@supabase",
  "supabase-js",
  "dist",
  "umd",
  "supabase.js"
);
if (!fs.existsSync(supabaseUmdSrc)) {
  throw new Error("Pinned @supabase/supabase-js browser bundle not found in node_modules.");
}
const vendorPublicDir = path.join(root, "public", "vendor");
const vendorDistDir = path.join(distDir, "vendor");
fs.mkdirSync(vendorPublicDir, { recursive: true });
fs.mkdirSync(vendorDistDir, { recursive: true });
fs.copyFileSync(supabaseUmdSrc, path.join(vendorPublicDir, "supabase.js"));
fs.copyFileSync(supabaseUmdSrc, path.join(vendorDistDir, "supabase.js"));

console.log("[build] Built clean static output in dist/ with pinned self-hosted supabase-js.");
