/**
 * Server-side environment configuration loader.
 * Never logs or exposes server-only secrets.
 */

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function parsePositiveInt(raw, fallback, { min = 1, max = 1_000_000 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const num = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(num) || num < min || num > max) {
    return fallback;
  }
  return num;
}

function normalizeOriginHost(val) {
  const clean = String(val || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  return clean ? `https://${clean}` : "";
}

function stripWrappingQuotes(raw) {
  const trimmed = String(raw || "").trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseCsvList(raw, { lowercase = false } = {}) {
  return Array.from(
    new Set(
      stripWrappingQuotes(raw)
        .split(",")
        .map((s) => (lowercase ? stripWrappingQuotes(s).toLowerCase() : stripWrappingQuotes(s)))
        .filter(Boolean)
    )
  );
}

function parseOwnerEmailList(raw) {
  return Array.from(
    new Set(
      stripWrappingQuotes(raw)
        .split(/[,;\r\n]+/)
        .map((entry) => {
          let clean = stripWrappingQuotes(entry);
          const angleMatch = clean.match(/<([^<>]+)>$/);
          if (angleMatch) {
            clean = angleMatch[1].trim();
          }
          return clean.toLowerCase();
        })
        .filter(Boolean)
    )
  );
}

export function getEnv(source = process.env) {
  const siteUrl = stripWrappingQuotes(source.SITE_URL).replace(/\/+$/, "");
  const extraOrigins = stripWrappingQuotes(source.ALLOWED_ORIGINS)
    .split(",")
    .map((s) => stripWrappingQuotes(s).replace(/\/+$/, ""))
    .filter(Boolean);

  const vercelUrl = normalizeOriginHost(source.VERCEL_URL);
  const vercelProdUrl = normalizeOriginHost(source.VERCEL_PROJECT_PRODUCTION_URL);
  const vercelBranchUrl = normalizeOriginHost(source.VERCEL_BRANCH_URL);

  const allowedOrigins = Array.from(
    new Set([siteUrl, vercelUrl, vercelProdUrl, vercelBranchUrl, ...extraOrigins].filter(Boolean))
  );

  const maxUploadMb = parsePositiveInt(source.MAX_UPLOAD_MB, 100, { min: 1, max: 500 });
  const rawCashfreeEnv = stripWrappingQuotes(source.CASHFREE_ENV).toLowerCase();
  const cashfreeEnv = rawCashfreeEnv === "production" ? "production" : "sandbox";
  const cashfreeApiVersion = stripWrappingQuotes(source.CASHFREE_API_VERSION) || "2025-01-01";

  const rawGateMode = (stripWrappingQuotes(source.ADMIN_GATE_MODE) || "otp").toLowerCase();
  const adminGateMode = ["otp", "cloudflare", "cloudflare+otp"].includes(rawGateMode)
    ? rawGateMode
    : "otp";

  return {
    nodeEnv: source.NODE_ENV || "development",
    supabaseUrl: stripWrappingQuotes(source.SUPABASE_URL).replace(/\/+$/, ""),
    supabaseAnonKey: stripWrappingQuotes(source.SUPABASE_ANON_KEY),
    supabaseServiceRoleKey: stripWrappingQuotes(source.SUPABASE_SERVICE_ROLE_KEY),
    cashfreeAppId: stripWrappingQuotes(source.CASHFREE_APP_ID),
    cashfreeSecretKey: stripWrappingQuotes(source.CASHFREE_SECRET_KEY),
    cashfreeEnv,
    cashfreeApiVersion,
    turnstileSiteKey: stripWrappingQuotes(source.TURNSTILE_SITE_KEY),
    turnstileSecretKey: stripWrappingQuotes(source.TURNSTILE_SECRET_KEY),
    gaMeasurementId: stripWrappingQuotes(source.GA_MEASUREMENT_ID),
    gaApiSecret: stripWrappingQuotes(source.GA_API_SECRET),
    upstashUrl: stripWrappingQuotes(source.UPSTASH_REDIS_REST_URL),
    upstashToken: stripWrappingQuotes(source.UPSTASH_REDIS_REST_TOKEN),
    emailProvider: (stripWrappingQuotes(source.EMAIL_PROVIDER) || "none").toLowerCase(),
    emailFrom: stripWrappingQuotes(source.EMAIL_FROM),
    smtpHost: stripWrappingQuotes(source.SMTP_HOST),
    smtpPortRaw: stripWrappingQuotes(source.SMTP_PORT),
    smtpPort: parsePositiveInt(stripWrappingQuotes(source.SMTP_PORT), 0, { min: 1, max: 65535 }),
    smtpSecureRaw: stripWrappingQuotes(source.SMTP_SECURE).toLowerCase(),
    smtpSecure: stripWrappingQuotes(source.SMTP_SECURE).toLowerCase() === "true",
    smtpUser: stripWrappingQuotes(source.SMTP_USER),
    smtpPass: (source.SMTP_PASS || "").trim(),
    ipHashSecret: (source.IP_HASH_SECRET || "").trim(),
    customerAccessSecret: (source.CUSTOMER_ACCESS_SECRET || "").trim(),
    siteUrl,
    allowedOrigins,
    trustCloudflareProxy: stripWrappingQuotes(source.TRUST_CLOUDFLARE_PROXY).toLowerCase() === "true",
    adminGateMode,
    adminOwnerEmails: parseOwnerEmailList(source.ADMIN_OWNER_EMAIL),
    adminGateSecret: (source.ADMIN_GATE_SECRET || "").trim(),
    adminGateRecoveryKey: (source.ADMIN_GATE_RECOVERY_KEY || "").trim(),
    adminAllowedIps: parseCsvList(source.ADMIN_ALLOWED_IPS),
    adminGateTtlMinutes: parsePositiveInt(source.ADMIN_GATE_TTL_MINUTES, 240, {
      min: 15,
      max: 1440
    }),
    cfAccessTeamDomain: stripWrappingQuotes(source.CF_ACCESS_TEAM_DOMAIN)
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, ""),
    cfAccessAud: stripWrappingQuotes(source.CF_ACCESS_AUD),
    downloadExpiryDays: parsePositiveInt(source.DOWNLOAD_EXPIRY_DAYS, 7, { min: 1, max: 365 }),
    downloadMaxCount: parsePositiveInt(source.DOWNLOAD_MAX_COUNT, 5, { min: 1, max: 100 }),
    maxUploadMb,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    adminSessionTimeoutMinutes: parsePositiveInt(source.ADMIN_SESSION_TIMEOUT_MINUTES, 60, {
      min: 5,
      max: 1440
    })
  };
}

export function requireEnvValue(value, name) {
  if (!value) {
    throw new ConfigError(`Missing required server configuration: ${name}`);
  }
  return value;
}
