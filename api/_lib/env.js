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

function parseCsvList(raw, { lowercase = false } = {}) {
  return Array.from(
    new Set(
      String(raw || "")
        .split(",")
        .map((s) => (lowercase ? s.trim().toLowerCase() : s.trim()))
        .filter(Boolean)
    )
  );
}

export function getEnv(source = process.env) {
  const siteUrl = (source.SITE_URL || "").trim().replace(/\/+$/, "");
  const extraOrigins = (source.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  const vercelUrl = normalizeOriginHost(source.VERCEL_URL);
  const vercelProdUrl = normalizeOriginHost(source.VERCEL_PROJECT_PRODUCTION_URL);
  const vercelBranchUrl = normalizeOriginHost(source.VERCEL_BRANCH_URL);

  const allowedOrigins = Array.from(
    new Set([siteUrl, vercelUrl, vercelProdUrl, vercelBranchUrl, ...extraOrigins].filter(Boolean))
  );

  const maxUploadMb = parsePositiveInt(source.MAX_UPLOAD_MB, 100, { min: 1, max: 500 });
  const rawCashfreeEnv = (source.CASHFREE_ENV || "").trim().toLowerCase();
  const cashfreeEnv = rawCashfreeEnv === "production" ? "production" : "sandbox";
  const cashfreeApiVersion = (source.CASHFREE_API_VERSION || "2025-01-01").trim() || "2025-01-01";

  const rawGateMode = (source.ADMIN_GATE_MODE || "otp").trim().toLowerCase();
  const adminGateMode = ["otp", "cloudflare", "cloudflare+otp"].includes(rawGateMode)
    ? rawGateMode
    : "otp";

  return {
    nodeEnv: source.NODE_ENV || "development",
    supabaseUrl: (source.SUPABASE_URL || "").trim().replace(/\/+$/, ""),
    supabaseAnonKey: (source.SUPABASE_ANON_KEY || "").trim(),
    supabaseServiceRoleKey: (source.SUPABASE_SERVICE_ROLE_KEY || "").trim(),
    cashfreeAppId: (source.CASHFREE_APP_ID || "").trim(),
    cashfreeSecretKey: (source.CASHFREE_SECRET_KEY || "").trim(),
    cashfreeEnv,
    cashfreeApiVersion,
    turnstileSiteKey: (source.TURNSTILE_SITE_KEY || "").trim(),
    turnstileSecretKey: (source.TURNSTILE_SECRET_KEY || "").trim(),
    gaMeasurementId: (source.GA_MEASUREMENT_ID || "").trim(),
    gaApiSecret: (source.GA_API_SECRET || "").trim(),
    upstashUrl: (source.UPSTASH_REDIS_REST_URL || "").trim(),
    upstashToken: (source.UPSTASH_REDIS_REST_TOKEN || "").trim(),
    emailProvider: (source.EMAIL_PROVIDER || "none").trim().toLowerCase(),
    emailFrom: (source.EMAIL_FROM || "").trim(),
    smtpHost: (source.SMTP_HOST || "").trim(),
    smtpPortRaw: (source.SMTP_PORT || "").trim(),
    smtpPort: parsePositiveInt(source.SMTP_PORT, 0, { min: 1, max: 65535 }),
    smtpSecureRaw: (source.SMTP_SECURE || "").trim().toLowerCase(),
    smtpSecure: (source.SMTP_SECURE || "").trim().toLowerCase() === "true",
    smtpUser: (source.SMTP_USER || "").trim(),
    smtpPass: (source.SMTP_PASS || "").trim(),
    ipHashSecret: (source.IP_HASH_SECRET || "").trim(),
    customerAccessSecret: (source.CUSTOMER_ACCESS_SECRET || "").trim(),
    siteUrl,
    allowedOrigins,
    trustCloudflareProxy: String(source.TRUST_CLOUDFLARE_PROXY || "").trim().toLowerCase() === "true",
    adminGateMode,
    adminOwnerEmails: parseCsvList(source.ADMIN_OWNER_EMAIL, { lowercase: true }),
    adminGateSecret: (source.ADMIN_GATE_SECRET || "").trim(),
    adminGateRecoveryKey: (source.ADMIN_GATE_RECOVERY_KEY || "").trim(),
    adminAllowedIps: parseCsvList(source.ADMIN_ALLOWED_IPS),
    adminGateTtlMinutes: parsePositiveInt(source.ADMIN_GATE_TTL_MINUTES, 240, {
      min: 15,
      max: 1440
    }),
    cfAccessTeamDomain: (source.CF_ACCESS_TEAM_DOMAIN || "")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, ""),
    cfAccessAud: (source.CF_ACCESS_AUD || "").trim(),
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
