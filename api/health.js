import { enforceHttpGuard, sendJson } from "./_lib/http.js";

export default async function handler(req, res) {
  if (!enforceHttpGuard(req, res, { methods: ["GET"], requireOriginMatch: false })) {
    return;
  }
  sendJson(res, 200, { ok: true, timestamp: new Date().toISOString() });
}
