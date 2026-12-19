import { getEnv } from "./_lib/env.js";
import { enforceHttpGuard, handleRouteError, sendJson } from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";

export default async function handler(req, res) {
  try {
    if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
      return;
    }
    if (!(await enforceRateLimit(req, res, "config"))) {
      return;
    }

    const env = getEnv();
    sendJson(res, 200, {
      supabaseUrl: env.supabaseUrl,
      supabaseAnonKey: env.supabaseAnonKey,
      razorpayKeyId: env.razorpayKeyId,
      turnstileSiteKey: env.turnstileSiteKey,
      gaMeasurementId: env.gaMeasurementId,
      gaMpEnabled: Boolean(env.gaMeasurementId && env.gaApiSecret),
      siteUrl: env.siteUrl,
      maxUploadMb: env.maxUploadMb
    });
  } catch (err) {
    handleRouteError(res, err, "config");
  }
}
