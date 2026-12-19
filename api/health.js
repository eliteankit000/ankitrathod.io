import { enforceHttpGuard, sendJson } from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";

export default async function handler(req, res) {
  if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
    return;
  }
  if (!(await enforceRateLimit(req, res, "health"))) {
    return;
  }
  sendJson(res, 200, { ok: true, timestamp: new Date().toISOString() });
}
