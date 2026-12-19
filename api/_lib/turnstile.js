import { getEnv, requireEnvValue } from "./env.js";
import { getClientIp } from "./http.js";

export async function verifyTurnstileToken(token, req, env = getEnv()) {
  const secret = requireEnvValue(env.turnstileSecretKey, "TURNSTILE_SECRET_KEY");
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    return { ok: false, error: "Verification challenge is required." };
  }

  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", cleanToken);
  const ip = getClientIp(req);
  if (ip && ip !== "0.0.0.0") {
    form.set("remoteip", ip);
  }

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  });

  if (!response.ok) {
    return { ok: false, error: "Verification service could not be reached. Please try again." };
  }

  const data = await response.json().catch(() => ({}));
  if (!data?.success) {
    return { ok: false, error: "Verification failed. Please complete the check and try again." };
  }

  return { ok: true };
}
