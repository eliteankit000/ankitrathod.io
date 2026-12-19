import { createClient } from "@supabase/supabase-js";
import { getEnv, requireEnvValue } from "./env.js";
import { HttpError, logSecurityEvent } from "./http.js";

export function getServiceSupabase(env = getEnv()) {
  const url = requireEnvValue(env.supabaseUrl, "SUPABASE_URL");
  const serviceRoleKey = requireEnvValue(env.supabaseServiceRoleKey, "SUPABASE_SERVICE_ROLE_KEY");

  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || "").split(".");
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Verifies an admin API request:
 * 1. Valid Bearer JWT verified live against Supabase Auth (catches deleted/revoked users).
 * 2. JWT assurance level is strictly aal2 (TOTP MFA verified).
 * 3. Session age is within ADMIN_SESSION_TIMEOUT_MINUTES.
 * 4. User ID exists in public.admins allowlist.
 */
export async function requireAdminSession(req, env = getEnv(), { getSupabase = getServiceSupabase } = {}) {
  const authHeader = String(req.headers?.authorization || "");
  if (!authHeader.startsWith("Bearer ")) {
    logSecurityEvent("admin_auth_missing_token");
    throw new HttpError(401, "Authentication required.");
  }
  const jwt = authHeader.slice(7).trim();
  if (!jwt || jwt.length > 8192) {
    logSecurityEvent("admin_auth_malformed_token");
    throw new HttpError(401, "Invalid access token.");
  }

  const supabase = getSupabase(env);
  const { data, error } = await supabase.auth.getUser(jwt);
  if (error || !data?.user) {
    logSecurityEvent("admin_auth_invalid_session", {
      status: error?.status || null,
      code: error?.code || error?.name || null
    });
    throw new HttpError(401, "Session is invalid or expired.");
  }

  const payload = decodeJwtPayload(jwt);
  if (!payload || payload.sub !== data.user.id) {
    logSecurityEvent("admin_auth_invalid_claims");
    throw new HttpError(401, "Invalid token claims.");
  }

  if (payload.aal !== "aal2") {
    logSecurityEvent("admin_auth_mfa_required", { aal: payload.aal || null });
    throw new HttpError(403, "Multi-factor authentication (TOTP) is required.");
  }

  const issuedAtSec = Number(payload.iat || 0);
  const maxAgeSec = env.adminSessionTimeoutMinutes * 60;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!issuedAtSec || nowSec - issuedAtSec > maxAgeSec) {
    logSecurityEvent("admin_auth_session_timeout");
    throw new HttpError(401, "Admin session timed out. Please sign in again.");
  }

  const { data: adminRow, error: adminErr } = await supabase
    .from("admins")
    .select("user_id")
    .eq("user_id", data.user.id)
    .maybeSingle();

  if (adminErr || !adminRow) {
    logSecurityEvent("admin_auth_privilege_denied", {
      hasError: Boolean(adminErr),
      code: adminErr?.code || null
    });
    throw new HttpError(403, "Access denied.");
  }

  return { supabase, user: data.user, jwtPayload: payload };
}
