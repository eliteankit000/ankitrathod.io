import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const distDir = path.join(root, "dist");

const FORBIDDEN_SECRET_LITERALS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "CASHFREE_APP_ID",
  "CASHFREE_SECRET_KEY",
  "ADMIN_GATE_SECRET",
  "ADMIN_GATE_RECOVERY_KEY",
  "TURNSTILE_SECRET_KEY",
  "GA_API_SECRET",
  "UPSTASH_REDIS_REST_TOKEN",
  "RESEND_API_KEY",
  "IP_HASH_SECRET"
];

const FORBIDDEN_KEY_PATTERNS = [
  /cfsk_ma_prod_[A-Za-z0-9_-]{10,}/,
  /cfsk_ma_test_[A-Za-z0-9_-]{10,}/,
  /re_[A-Za-z0-9_]{16,}/,
  /whsec_[A-Za-z0-9]{12,}/,
  /"role"\s*:\s*"service_role"/,
  /sbp_[A-Za-z0-9]{20,}/
];

function walkFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

const failures = [];

if (!fs.existsSync(distDir)) {
  throw new Error("dist/ does not exist. Run npm run build first.");
}

// 1. Ensure no private server/migration/config/admin files leaked into dist/
for (const forbidden of [
  "api",
  "admin",
  "supabase",
  "package.json",
  "package-lock.json",
  ".env",
  ".env.example",
  "README.md",
  "SECURITY.md"
]) {
  if (fs.existsSync(path.join(distDir, forbidden))) {
    failures.push(`Forbidden server/config path found in dist/: ${forbidden}`);
  }
}

// 2. Scan all built client files in dist/
for (const filePath of walkFiles(distDir)) {
  const rel = path.relative(root, filePath);
  // Skip scanning vendored minified supabase.js for generic property names, but check key literals
  const content = fs.readFileSync(filePath, "utf8");

  for (const literal of FORBIDDEN_SECRET_LITERALS) {
    if (content.includes(literal)) {
      failures.push(`Secret env name "${literal}" found in client output: ${rel}`);
    }
  }
  for (const regex of FORBIDDEN_KEY_PATTERNS) {
    if (regex.test(content)) {
      failures.push(`Secret key pattern ${regex} matched in client output: ${rel}`);
    }
  }

  if (filePath.endsWith(".html")) {
    // Reject any inline <script> tag without a src attribute
    const scriptTags = content.match(/<script\b[^>]*>/gi) || [];
    for (const tag of scriptTags) {
      if (!/\bsrc\s*=/i.test(tag)) {
        failures.push(`Inline <script> tag found in ${rel}: ${tag}`);
      }
    }
  }

  if (filePath.endsWith(".js") && !rel.endsWith("vendor\\supabase.js") && !rel.endsWith("vendor/supabase.js")) {
    if (/\.innerHTML\b/.test(content) || /insertAdjacentHTML\b/.test(content)) {
      failures.push(`Unsafe DOM HTML sink (innerHTML/insertAdjacentHTML) found in ${rel}`);
    }
  }
}

// 3. Scan source /api and /scripts and /tests for accidentally committed real keys
for (const srcDir of ["api", "admin", "public", "scripts"]) {
  for (const filePath of walkFiles(path.join(root, srcDir))) {
    const rel = path.relative(root, filePath);
    if (rel.endsWith("scan-secrets.mjs") || rel.endsWith("supabase.js")) continue;
    const content = fs.readFileSync(filePath, "utf8");
    for (const regex of FORBIDDEN_KEY_PATTERNS) {
      if (regex.test(content)) {
        failures.push(`Possible hardcoded secret ${regex} found in source file: ${rel}`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error("SECRET & CSP SCAN FAILED:");
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}

console.log(`[scan:secrets] Passed cleanly on ${walkFiles(distDir).length} built files and source directories.`);
