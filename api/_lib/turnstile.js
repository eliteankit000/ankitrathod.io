import { getEnv, requireEnvValue } from "./env.js";
import { getClientIp } from "./http.js";

function collectExpectedHostnames(req, env) {
  const hosts = new Set();
  for (const origin of env.allowedOrigins || []) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // Ignore malformed origin entries
    }
  }
  const reqHost = String(req.headers?.host || "")
    .trim()
    .split(":")[0]
    .toLowerCase();
  if (reqHost) hosts.add(reqHost);
  return hosts;
}

export async function verifyTurnstileToken(token, req, env = getEnv(), fetchImpl = fetch) {
  const secret = requireEnvValue(env.turnstileSecretKey, "TURNSTILE_SECRET_KEY");
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    return { ok: false, error: "Verification challenge is required." };
  }

  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", cleanToken);
  const ip = getClientIp(req, env);
  if (ip && ip !== "0.0.0.0") {
    form.set("remoteip", ip);
  }

  let response;
  try {
    response = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    return { ok: false, error: "Verification service could not be reached. Please try again." };
  }

  if (!response.ok) {
    return { ok: false, error: "Verification service could not be reached. Please try again." };
  }

  const data = await response.json().catch(() => ({}));
  if (!data?.success) {
    return { ok: false, error: "Verification failed. Please complete the check and try again." };
  }

  if (env.nodeEnv === "production" && data.hostname) {
    const allowedHosts = collectExpectedHostnames(req, env);
    if (allowedHosts.size > 0 && !allowedHosts.has(String(data.hostname).trim().toLowerCase())) {
      return { ok: false, error: "Verification hostname mismatch. Please reload and try again." };
    }
  }

  return { ok: true };
}
