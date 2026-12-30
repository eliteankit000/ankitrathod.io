import { z } from "zod";
import {
  checkAdminIpAllowlist,
  consumeChallengeNonceOnce,
  createGateSessionCookieValue,
  createOtpChallenge,
  getGateCookieNames,
  isAllowedOwnerEmail,
  isGateModeConfigured,
  serializeGateCookie,
  verifyCloudflareAccessJwt,
  verifyOtpSubmission,
  verifyRecoverySubmission
} from "./_lib/admin-gate.js";
import { sendAdminGateOtpEmail, validateGmailSmtpConfig } from "./_lib/email.js";
import { getEnv } from "./_lib/env.js";
import {
  applySecurityHeaders,
  enforceHttpGuard,
  handleRouteError,
  HttpError,
  logSecurityEvent,
  maskEmail,
  readJsonBody,
  sendJson
} from "./_lib/http.js";
import { enforceRateLimit } from "./_lib/ratelimit.js";
import { getServiceSupabase } from "./_lib/supabase.js";
import { emailSchema, formatZodError } from "./_lib/validation.js";

const requestOtpSchema = z.object({
  email: emailSchema
});

const verifyOtpSchema = z.object({
  code: z
    .string()
    .transform((v) => v.replace(/\s+/g, ""))
    .refine((v) => /^[0-9]{6}$/.test(v), "Enter the 6-digit verification code.")
    .optional(),
  email: emailSchema.optional(),
  recovery_key: z.string().trim().min(16).max(256).optional()
});

const GATE_CLIENT_JS = `(function () {
  var reqForm = document.getElementById("gate-request-form");
  var verifyForm = document.getElementById("gate-verify-form");
  var recoveryForm = document.getElementById("gate-recovery-form");
  var statusEl = document.getElementById("gate-status");

  function setStatus(msg, isErr) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("err", Boolean(isErr));
  }

  if (reqForm) {
    reqForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var emailInput = reqForm.elements.email;
      var btn = reqForm.querySelector("button[type=submit]");
      var email = emailInput.value.trim();
      if (!email || !emailInput.validity.valid) {
        setStatus("Enter a valid email address.", true);
        emailInput.focus();
        return;
      }
      if (recoveryForm && recoveryForm.elements.email && !recoveryForm.elements.email.value.trim()) {
        recoveryForm.elements.email.value = email;
      }
      btn.disabled = true;
      setStatus("Sending verification code…", false);
      fetch("/api/admin-gate?action=request-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: email })
      })
        .then(function (r) {
          return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        })
        .then(function (res) {
          if (!res.ok) throw new Error(res.data.error || "Unable to process request.");
          setStatus(res.data.message || "If authorized, a verification code has been sent.", false);
          if (verifyForm) {
            verifyForm.hidden = false;
            var codeInput = verifyForm.elements.code;
            if (codeInput) codeInput.focus();
          }
        })
        .catch(function (err) {
          setStatus(err.message || "Verification request failed.", true);
        })
        .finally(function () {
          btn.disabled = false;
        });
    });
  }

  if (verifyForm) {
    verifyForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var codeInput = verifyForm.elements.code;
      var btn = verifyForm.querySelector("button[type=submit]");
      var code = codeInput.value.replace(/\\s+/g, "");
      if (!/^[0-9]{6}$/.test(code)) {
        setStatus("Enter the 6-digit verification code.", true);
        codeInput.focus();
        return;
      }
      btn.disabled = true;
      setStatus("Verifying code…", false);
      fetch("/api/admin-gate?action=verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code: code })
      })
        .then(function (r) {
          return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        })
        .then(function (res) {
          if (!res.ok) throw new Error(res.data.error || "Verification failed.");
          window.location.replace("/admin");
        })
        .catch(function (err) {
          setStatus(err.message || "Verification failed.", true);
          btn.disabled = false;
        });
    });
  }

  if (recoveryForm) {
    recoveryForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var emailInput = recoveryForm.elements.email;
      var keyInput = recoveryForm.elements.recovery_key;
      var btn = recoveryForm.querySelector("button[type=submit]");
      var email = emailInput.value.trim();
      var key = keyInput.value.trim();
      if (!email || !emailInput.validity.valid || key.length < 16) {
        setStatus("Enter your owner email and recovery key.", true);
        return;
      }
      btn.disabled = true;
      setStatus("Verifying recovery key…", false);
      fetch("/api/admin-gate?action=verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: email, recovery_key: key })
      })
        .then(function (r) {
          return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        })
        .then(function (res) {
          if (!res.ok) throw new Error(res.data.error || "Verification failed.");
          window.location.replace("/admin");
        })
        .catch(function (err) {
          setStatus(err.message || "Verification failed.", true);
          btn.disabled = false;
        });
    });
  }
})();
`;

function extractParam(req, key) {
  if (req.query?.[key] !== undefined) {
    return Array.isArray(req.query[key]) ? req.query[key][0] : req.query[key];
  }
  try {
    return new URL(req.url || "", "http://localhost").searchParams.get(key) || "";
  } catch {
    return "";
  }
}

export function createAdminGateHandler({
  sendOtpEmail = sendAdminGateOtpEmail,
  getSupabase = getServiceSupabase,
  consumeNonce = consumeChallengeNonceOnce,
  fetchImpl = fetch
} = {}) {
  return async function handler(req, res) {
    try {
      const asset = String(extractParam(req, "asset")).trim();
      if (req.method === "GET" && asset === "gate.js") {
        applySecurityHeaders(res);
        res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end(GATE_CLIENT_JS);
        return;
      }

      if (
        !enforceHttpGuard(req, res, {
          methods: ["POST"],
          requireOriginMatch: true,
          requireExplicitOrigin: true
        })
      ) {
        return;
      }

      const env = getEnv();
      const action = String(extractParam(req, "action")).trim();
      res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");

      if (action === "logout") {
        const { secure, gateCookie, challengeCookie } = getGateCookieNames(req, env);
        res.setHeader("Set-Cookie", [
          serializeGateCookie(gateCookie, "", { maxAgeSec: 0, secure }),
          serializeGateCookie(challengeCookie, "", { maxAgeSec: 0, secure })
        ]);
        return sendJson(res, 200, { ok: true });
      }

      if (!isGateModeConfigured(env)) {
        throw new HttpError(503, "Admin access gate is not configured.");
      }

      if (!checkAdminIpAllowlist(req, env)) {
        logSecurityEvent("admin_gate_ip_blocked", { action });
        throw new HttpError(403, "Access denied.");
      }

      if (env.adminGateMode === "cloudflare+otp") {
        const cfRes = await verifyCloudflareAccessJwt(req, env, { fetchImpl });
        if (!cfRes.ok) {
          logSecurityEvent("admin_gate_cf_blocked", { reason: cfRes.reason });
          throw new HttpError(403, "Access denied.");
        }
      }

      if (action === "request-otp") {
        if (!(await enforceRateLimit(req, res, "admin-gate-request"))) {
          return;
        }
        const body = await readJsonBody(req, 4096);
        const parsed = requestOtpSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        if (sendOtpEmail === sendAdminGateOtpEmail) {
          const smtpCheck = validateGmailSmtpConfig(env);
          if (!smtpCheck.ok) {
            logSecurityEvent("admin_gate_smtp_unconfigured", { provider: smtpCheck.provider });
            throw new HttpError(
              503,
              "Email delivery is not configured on the server. Use the Emergency Recovery Key below or configure Gmail SMTP."
            );
          }
        }

        const submittedEmail = parsed.data.email;
        if (isAllowedOwnerEmail(submittedEmail, env)) {
          const challenge = createOtpChallenge({ email: submittedEmail, env });
          const sent = await sendOtpEmail({ to: submittedEmail, code: challenge.otp, expiresMinutes: 5 }, env);
          if (sent?.sent) {
            const { secure, challengeCookie } = getGateCookieNames(req, env);
            res.setHeader(
              "Set-Cookie",
              serializeGateCookie(challengeCookie, challenge.cookieValue, {
                maxAgeSec: challenge.expiresInSec,
                secure
              })
            );
          } else {
            logSecurityEvent("admin_gate_otp_delivery_failed", {
              emailMasked: maskEmail(submittedEmail)
            });
            throw new HttpError(
              502,
              "Unable to send verification code email. Check Gmail SMTP settings or use the Emergency Recovery Key below."
            );
          }
        } else {
          logSecurityEvent("admin_gate_unrecognized_email", {
            emailMasked: maskEmail(submittedEmail)
          });
        }

        return sendJson(res, 200, {
          ok: true,
          message: "If this email is authorized, a verification code has been sent."
        });
      }

      if (action === "verify-otp") {
        if (!(await enforceRateLimit(req, res, "admin-gate-verify"))) {
          return;
        }
        const body = await readJsonBody(req, 4096);
        const parsed = verifyOtpSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpError(400, formatZodError(parsed.error));
        }

        let verifiedEmail = null;

        if (parsed.data.recovery_key) {
          const rec = verifyRecoverySubmission({
            email: parsed.data.email,
            recoveryKey: parsed.data.recovery_key,
            env
          });
          if (!rec.ok) {
            logSecurityEvent("admin_gate_recovery_failed", { reason: rec.reason });
            throw new HttpError(401, "Verification failed.");
          }
          verifiedEmail = rec.email;
        } else if (parsed.data.code) {
          const otpCheck = verifyOtpSubmission({ req, submittedCode: parsed.data.code, env });
          if (!otpCheck.ok) {
            logSecurityEvent("admin_gate_otp_failed", { reason: otpCheck.reason });
            const otpErrMsg =
              otpCheck.reason === "challenge_missing"
                ? "Verification session missing or expired. Request a new code in this browser or use the Emergency Recovery Key."
                : otpCheck.reason === "challenge_expired"
                ? "Verification code has expired. Request a new code."
                : "Invalid or expired verification code.";
            throw new HttpError(401, otpErrMsg);
          }
          const unused = await consumeNonce({ nonce: otpCheck.nonce, env, getSupabase });
          if (!unused) {
            logSecurityEvent("admin_gate_otp_replay");
            throw new HttpError(401, "Verification code has already been used.");
          }
          verifiedEmail = otpCheck.email;
        } else {
          throw new HttpError(400, "Enter a verification code or recovery key.");
        }

        const { secure, gateCookie, challengeCookie } = getGateCookieNames(req, env);
        const sessionValue = createGateSessionCookieValue({ email: verifiedEmail, env });
        res.setHeader("Set-Cookie", [
          serializeGateCookie(gateCookie, sessionValue, {
            maxAgeSec: env.adminGateTtlMinutes * 60,
            secure
          }),
          serializeGateCookie(challengeCookie, "", { maxAgeSec: 0, secure })
        ]);

        return sendJson(res, 200, { ok: true });
      }

      throw new HttpError(400, "Unknown gate action.");
    } catch (err) {
      handleRouteError(res, err, "admin-gate");
    }
  };
}

export default createAdminGateHandler();
