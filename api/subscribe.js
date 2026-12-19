import { getEnv } from "./_lib/env.js";
import {
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceIdentifierRateLimit, enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { verifyTurnstileToken } from "./_lib/turnstile.js";
import { formatZodError, subscribeSchema } from "./_lib/validation.js";

export function createSubscribeHandler({
  getSupabase = getServiceSupabase,
  verifyTurnstile = verifyTurnstileToken
} = {}) {
  return async function handler(req, res) {
    try {
      if (!enforceHttpGuard(req, res, { methods: ["POST"], requireOriginMatch: true })) {
        return;
      }
      if (!(await enforceRateLimit(req, res, "subscribe"))) {
        return;
      }

      const body = await readJsonBody(req, 4096);
      const parsed = subscribeSchema.safeParse(body);
      if (!parsed.success) {
        throw new HttpError(400, formatZodError(parsed.error));
      }

      const { email, turnstile_token: turnstileToken } = parsed.data;
      const env = getEnv();

      const turnstile = await verifyTurnstile(turnstileToken, req, env);
      if (!turnstile.ok) {
        throw new HttpError(400, turnstile.error);
      }
      if (!(await enforceIdentifierRateLimit(req, res, "subscribe-email", email))) {
        return;
      }

      const supabase = getSupabase(env);
      const { error } = await supabase.from("subscribers").upsert(
        {
          email,
          consented_at: new Date().toISOString(),
          source: "newsletter",
          unsubscribed_at: null
        },
        { onConflict: "email" }
      );

      if (error) throw error;

      sendJson(res, 200, {
        ok: true,
        message: "Subscribed. Watch your inbox for the next business playbook."
      });
    } catch (err) {
      handleRouteError(res, err, "subscribe");
    }
  };
}

export default createSubscribeHandler();
