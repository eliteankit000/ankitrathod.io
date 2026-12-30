import crypto from "node:crypto";
import nodemailer from "nodemailer";
import { getEnv } from "./env.js";
import { maskEmail } from "./http.js";

const EMAIL_ADDR_RE = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;
const SMTP_HOST_RE = /^[A-Za-z0-9.-]+$/;
const transporterCache = new Map();

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hasHeaderInjection(value) {
  return /[\r\n\0]/.test(String(value ?? ""));
}

function extractEmailAddress(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw || hasHeaderInjection(raw) || raw.length > 320) return null;
  const angleMatch = raw.match(/<([^<>]+)>$/);
  const candidate = (angleMatch ? angleMatch[1] : raw).trim().toLowerCase();
  if (!EMAIL_ADDR_RE.test(candidate) || candidate.length > 254) return null;
  return candidate;
}

export function validateGmailSmtpConfig(env = getEnv()) {
  const provider = String(env.emailProvider || "none").trim().toLowerCase();
  if (!provider || provider === "none") {
    return {
      ok: false,
      disabled: true,
      provider: "none",
      error: "Email delivery is disabled (EMAIL_PROVIDER=none)."
    };
  }

  if (provider !== "gmail") {
    return {
      ok: false,
      disabled: false,
      provider,
      error: `Unsupported EMAIL_PROVIDER "${provider}". Expected "gmail" or "none".`
    };
  }

  const missing = [];
  const fromRaw = String(env.emailFrom || "").trim();
  const fromAddress = extractEmailAddress(fromRaw);
  if (!fromRaw || !fromAddress) missing.push("EMAIL_FROM");

  const host = String(env.smtpHost || "").trim();
  if (!host || !SMTP_HOST_RE.test(host) || hasHeaderInjection(host)) missing.push("SMTP_HOST");

  const portRaw = String(env.smtpPortRaw || "").trim();
  const portNum = portRaw ? (/^\d+$/.test(portRaw) ? Number(portRaw) : NaN) : Number(env.smtpPort || 0);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) missing.push("SMTP_PORT");

  const secureRaw = String(env.smtpSecureRaw || (env.smtpSecure === true ? "true" : "")).trim().toLowerCase();
  if (secureRaw !== "true" && secureRaw !== "false") missing.push("SMTP_SECURE");
  const secure = secureRaw === "true";

  const userRaw = String(env.smtpUser || "").trim();
  const userAddress = extractEmailAddress(userRaw);
  if (!userRaw || !userAddress || userRaw.includes("<")) missing.push("SMTP_USER");

  let pass = String(env.smtpPass || "").trim();
  if (!pass) {
    missing.push("SMTP_PASS");
  } else if (
    host.toLowerCase() === "smtp.gmail.com" &&
    /^[A-Za-z0-9]{4}(?:\s+[A-Za-z0-9]{4}){3}$/.test(pass)
  ) {
    // Google displays 16-character App Passwords in 4x4 space-separated groups.
    pass = pass.replace(/\s+/g, "");
  }

  if (missing.length > 0) {
    return {
      ok: false,
      disabled: false,
      provider: "gmail",
      missing,
      error: `Missing or invalid Gmail SMTP configuration: ${missing.join(", ")}`
    };
  }

  if (host.toLowerCase() === "smtp.gmail.com" && portNum === 465 && !secure) {
    return {
      ok: false,
      disabled: false,
      provider: "gmail",
      missing: ["SMTP_SECURE"],
      error: "SMTP_SECURE must be \"true\" when using smtp.gmail.com on port 465."
    };
  }

  if (host.toLowerCase() === "smtp.gmail.com" && portNum === 587 && secure) {
    return {
      ok: false,
      disabled: false,
      provider: "gmail",
      missing: ["SMTP_SECURE"],
      error: "SMTP_SECURE must be \"false\" when using smtp.gmail.com on port 587 (STARTTLS)."
    };
  }

  if (fromAddress.toLowerCase() !== userAddress.toLowerCase()) {
    console.warn(
      `[email] EMAIL_FROM (${maskEmail(fromAddress)}) differs from SMTP_USER (${maskEmail(userAddress)}); ensure it is configured as a Gmail Send-Mail-As alias.`
    );
  }

  return {
    ok: true,
    disabled: false,
    provider: "gmail",
    config: {
      from: fromRaw,
      fromAddress,
      host,
      port: portNum,
      secure,
      user: userAddress,
      pass
    }
  };
}

function getOrCreateTransporter(cfg, createTransportFn = nodemailer.createTransport) {
  const key = crypto
    .createHash("sha256")
    .update([cfg.host, cfg.port, cfg.secure, cfg.user, cfg.pass].join("\0"), "utf8")
    .digest("hex");

  if (transporterCache.has(key)) {
    return transporterCache.get(key);
  }

  if (transporterCache.size >= 4) {
    const oldestKey = transporterCache.keys().next().value;
    transporterCache.delete(oldestKey);
  }

  const transporter = createTransportFn({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass
    },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000
  });

  transporterCache.set(key, transporter);
  return transporter;
}

export function __resetTransporterCacheForTests() {
  transporterCache.clear();
}

export async function verifySmtpTransport(
  env = getEnv(),
  { createTransport = nodemailer.createTransport } = {}
) {
  const validation = validateGmailSmtpConfig(env);
  if (!validation.ok) {
    return {
      ok: false,
      provider: validation.provider,
      error: validation.error
    };
  }

  try {
    const transporter = getOrCreateTransporter(validation.config, createTransport);
    await transporter.verify();
    return {
      ok: true,
      provider: "gmail",
      host: validation.config.host,
      port: validation.config.port,
      secure: validation.config.secure
    };
  } catch (err) {
    console.error("[email] Gmail SMTP verification failed:", err?.code || err?.name || "Error");
    return {
      ok: false,
      provider: "gmail",
      error: "Gmail SMTP connection verification failed."
    };
  }
}

export async function sendEmail(
  { to, subject, html, text, replyTo = undefined, attachments = undefined },
  env = getEnv(),
  { createTransport = nodemailer.createTransport } = {}
) {
  const cleanTo = extractEmailAddress(to);
  if (!cleanTo) {
    return { sent: false, provider: env?.emailProvider || "none", error: "Invalid recipient email." };
  }

  const cleanSubject = String(subject || "").trim();
  if (!cleanSubject || hasHeaderInjection(cleanSubject) || cleanSubject.length > 200) {
    return { sent: false, provider: env?.emailProvider || "none", error: "Invalid email subject." };
  }

  const cleanText = typeof text === "string" ? text : "";
  const cleanHtml = typeof html === "string" ? html : "";
  if (!cleanText.trim() && !cleanHtml.trim()) {
    return { sent: false, provider: env?.emailProvider || "none", error: "Email body cannot be empty." };
  }

  let cleanReplyTo;
  if (replyTo !== undefined && replyTo !== null && String(replyTo).trim() !== "") {
    cleanReplyTo = extractEmailAddress(replyTo);
    if (!cleanReplyTo) {
      return { sent: false, provider: env?.emailProvider || "none", error: "Invalid reply-to email." };
    }
  }

  const validation = validateGmailSmtpConfig(env);
  if (!validation.ok) {
    if (validation.disabled) {
      console.info(`[email] Provider disabled (none); skipped email to ${maskEmail(cleanTo)}.`);
      return { sent: false, provider: "none" };
    }
    console.error(`[email] ${validation.error}`);
    return { sent: false, provider: validation.provider, error: validation.error };
  }

  try {
    const transporter = getOrCreateTransporter(validation.config, createTransport);
    const info = await transporter.sendMail({
      from: validation.config.from,
      to: cleanTo,
      subject: cleanSubject,
      ...(cleanText ? { text: cleanText } : {}),
      ...(cleanHtml ? { html: cleanHtml } : {}),
      ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {})
    });

    return {
      sent: true,
      provider: "gmail",
      messageId: info?.messageId || null
    };
  } catch (err) {
    console.error(
      `[email] Gmail SMTP send failed to ${maskEmail(cleanTo)}:`,
      err?.code || err?.responseCode || err?.name || "Error"
    );
    return {
      sent: false,
      provider: "gmail",
      error: "Email delivery failed."
    };
  }
}

function formatEmailUtcDate(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return "N/A";
  return d.toUTCString();
}

export async function sendDownloadEmail(
  {
    to,
    productName,
    orderReference = "",
    paidAt = null,
    downloadUrl,
    expiresAt,
    maxDownloads,
    isFree = false
  },
  env = getEnv(),
  transportOpts = {}
) {
  const formattedExpiry = formatEmailUtcDate(expiresAt);
  const formattedPaidAt = paidAt ? formatEmailUtcDate(paidAt) : "";
  const safeProductTitle = String(productName || "Digital Playbook").replace(/[\r\n\0]+/g, " ").trim();
  const safeOrderRef = String(orderReference || "").replace(/[\r\n\0]+/g, " ").trim();
  const safeName = escapeHtml(safeProductTitle);
  const safeRefHtml = escapeHtml(safeOrderRef);
  const safeUrl = escapeHtml(downloadUrl);
  const subject = isFree
    ? `Your free guide: ${safeProductTitle}`
    : "Your Purchase Is Confirmed — Download Your Product";

  const text = isFree
    ? [
        `Thank you for claiming ${safeProductTitle} from Ankit Rathod.`,
        "",
        "Download your file here:",
        downloadUrl,
        "",
        `This link works for up to ${maxDownloads} downloads and expires on ${formattedExpiry}.`,
        "Please do not share this link or redistribute the file.",
        "",
        "Need help? Contact anthoraiofficial@gmail.com or message @ankitrathod.io on Instagram."
      ].join("\n")
    : [
        "Hello,",
        "",
        "Thank you for your purchase!",
        "",
        "Your payment has been successfully verified.",
        "",
        `Product: ${safeProductTitle}`,
        ...(safeOrderRef ? [`Order Reference: ${safeOrderRef}`] : []),
        ...(formattedPaidAt ? [`Purchase Date: ${formattedPaidAt}`] : []),
        `Download Access Expires: ${formattedExpiry}`,
        "",
        "Download Your Product:",
        downloadUrl,
        "",
        "Your download access is available for 7 days from your successful payment.",
        "",
        "If you experience any difficulty accessing your product, contact our support team at anthoraiofficial@gmail.com.",
        "",
        "Thank you for your purchase.",
        "",
        "ANKIT RATHOD"
      ].join("\n");

  const html = isFree
    ? `
  <div style="font-family:Georgia,serif;background:#F7F5F0;color:#171717;padding:32px;max-width:560px;margin:0 auto;border:1px solid #E6E1D8;">
    <p style="font-family:sans-serif;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#6C6860;margin:0 0 12px;">ANKIT RATHOD</p>
    <h1 style="font-size:26px;font-weight:500;margin:0 0 16px;">${safeName}</h1>
    <p style="font-family:sans-serif;font-size:15px;line-height:1.6;margin:0 0 24px;">
      Thank you for claiming this guide. Use the button below to access your digital file.
    </p>
    <p style="margin:0 0 24px;">
      <a href="${safeUrl}" style="display:inline-block;background:#171717;color:#F7F5F0;text-decoration:none;font-family:sans-serif;font-size:12px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;padding:14px 24px;">Download Your Guide</a>
    </p>
    <p style="font-family:sans-serif;font-size:13px;color:#6C6860;line-height:1.6;margin:0 0 12px;">
      This private link allows up to ${Number(maxDownloads)} downloads and expires on ${escapeHtml(formattedExpiry)}.
    </p>
    <p style="font-family:sans-serif;font-size:12px;color:#6C6860;margin:0;">
      Files are for personal use only. Do not resell or redistribute. Need help? Contact anthoraiofficial@gmail.com.
    </p>
  </div>`
    : `
  <div style="font-family:Georgia,serif;background:#F7F5F0;color:#171717;padding:32px;max-width:560px;margin:0 auto;border:1px solid #E6E1D8;">
    <p style="font-family:sans-serif;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#6C6860;margin:0 0 12px;">ANKIT RATHOD</p>
    <h1 style="font-size:26px;font-weight:500;margin:0 0 16px;">Your Purchase Is Confirmed</h1>
    <p style="font-family:sans-serif;font-size:15px;line-height:1.6;margin:0 0 16px;">
      Hello,<br><br>Thank you for your purchase! Your payment has been successfully verified.
    </p>
    <div style="font-family:sans-serif;font-size:14px;line-height:1.7;background:#FBFAF6;border:1px solid #E6E1D8;padding:16px 20px;margin:0 0 24px;">
      <div><strong>Product:</strong> ${safeName}</div>
      ${safeOrderRef ? `<div><strong>Order Reference:</strong> ${safeRefHtml}</div>` : ""}
      ${formattedPaidAt ? `<div><strong>Purchase Date:</strong> ${escapeHtml(formattedPaidAt)}</div>` : ""}
      <div><strong>Download Access Expires:</strong> ${escapeHtml(formattedExpiry)}</div>
    </div>
    <p style="margin:0 0 24px;">
      <a href="${safeUrl}" style="display:inline-block;background:#171717;color:#F7F5F0;text-decoration:none;font-family:sans-serif;font-size:12px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;padding:14px 24px;">Download Your Product</a>
    </p>
    <p style="font-family:sans-serif;font-size:13px;color:#6C6860;line-height:1.6;margin:0 0 12px;">
      Your download access is available for 7 days from your successful payment (up to ${Number(maxDownloads)} downloads).
    </p>
    <p style="font-family:sans-serif;font-size:12px;color:#6C6860;line-height:1.6;margin:0 0 12px;">
      If you experience any difficulty accessing your product, contact our support team at <a href="mailto:anthoraiofficial@gmail.com" style="color:#171717;">anthoraiofficial@gmail.com</a>.
    </p>
    <p style="font-family:sans-serif;font-size:12px;color:#171717;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;margin:0;">
      Thank you for your purchase.<br>ANKIT RATHOD
    </p>
  </div>`;

  return sendEmail({ to, subject, text, html }, env, transportOpts);
}

export async function sendAdminGateOtpEmail(
  { to, code, expiresMinutes = 5 },
  env = getEnv(),
  transportOpts = {}
) {
  const cleanCode = String(code || "").trim();
  const safeCode = escapeHtml(cleanCode);
  const text = [
    "Owner Access Verification Code",
    "",
    `Your verification code is: ${cleanCode}`,
    `This code expires in ${expiresMinutes} minutes and can only be used once.`,
    "",
    "If you did not request access to /admin, ignore this message and review Vercel security logs."
  ].join("\n");

  const html = `
  <div style="font-family:Georgia,serif;background:#F7F5F0;color:#171717;padding:32px;max-width:520px;margin:0 auto;border:1px solid #E6E1D8;">
    <p style="font-family:sans-serif;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#6C6860;margin:0 0 12px;">OWNER ACCESS VERIFICATION</p>
    <h1 style="font-size:24px;font-weight:500;margin:0 0 16px;">Admin Gate Code</h1>
    <p style="font-family:sans-serif;font-size:15px;line-height:1.6;margin:0 0 20px;">
      Use this one-time code to continue to the admin login screen:
    </p>
    <p style="font-family:monospace;font-size:28px;font-weight:700;letter-spacing:0.25em;background:#FBFAF6;border:1px solid #E6E1D8;padding:16px 20px;text-align:center;margin:0 0 20px;">${safeCode}</p>
    <p style="font-family:sans-serif;font-size:13px;color:#6C6860;margin:0;">
      Valid for ${Number(expiresMinutes)} minutes (single use). If you did not initiate this request, do not share this code.
    </p>
  </div>`;

  return sendEmail(
    { to, subject: "Admin access verification code", text, html },
    env,
    transportOpts
  );
}
