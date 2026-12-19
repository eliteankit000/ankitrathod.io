import { getEnv } from "./env.js";
import { maskEmail } from "./http.js";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function sendDownloadEmail(
  { to, productName, downloadUrl, expiresAt, maxDownloads, isFree = false },
  env = getEnv()
) {
  if (env.emailProvider !== "resend" || !env.resendApiKey || !env.emailFrom) {
    console.info(
      `[email] Provider unconfigured (${env.emailProvider}); skipped delivery email to ${maskEmail(to)} for "${productName}".`
    );
    return { sent: false, provider: "none" };
  }

  const formattedExpiry = new Date(expiresAt).toUTCString();
  const safeName = escapeHtml(productName);
  const safeUrl = escapeHtml(downloadUrl);
  const subject = isFree
    ? `Your free guide: ${productName}`
    : `Your purchase is ready: ${productName}`;

  const text = [
    `Thank you for ${isFree ? "claiming" : "purchasing"} ${productName} from Ankit Rathod.`,
    "",
    "Download your file here:",
    downloadUrl,
    "",
    `This link works for up to ${maxDownloads} downloads and expires on ${formattedExpiry}.`,
    "Please do not share this link or redistribute the file.",
    "",
    "Need help? Reply or message @ankitrathod.io on Instagram."
  ].join("\n");

  const html = `
  <div style="font-family:Georgia,serif;background:#F7F5F0;color:#171717;padding:32px;max-width:560px;margin:0 auto;border:1px solid #E6E1D8;">
    <p style="font-family:sans-serif;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#6C6860;margin:0 0 12px;">ANKIT RATHOD</p>
    <h1 style="font-size:26px;font-weight:500;margin:0 0 16px;">${safeName}</h1>
    <p style="font-family:sans-serif;font-size:15px;line-height:1.6;margin:0 0 24px;">
      Thank you for ${isFree ? "claiming" : "purchasing"} this playbook. Use the button below to download your digital file.
    </p>
    <p style="margin:0 0 24px;">
      <a href="${safeUrl}" style="display:inline-block;background:#171717;color:#F7F5F0;text-decoration:none;font-family:sans-serif;font-size:12px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;padding:14px 24px;">Download Now</a>
    </p>
    <p style="font-family:sans-serif;font-size:13px;color:#6C6860;line-height:1.6;margin:0 0 12px;">
      This private link allows up to ${Number(maxDownloads)} downloads and expires on ${escapeHtml(formattedExpiry)}.
    </p>
    <p style="font-family:sans-serif;font-size:12px;color:#6C6860;margin:0;">
      Files are for personal use only. Do not resell or redistribute.
    </p>
  </div>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.resendApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: env.emailFrom,
      to: [to],
      subject,
      text,
      html
    })
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error(`[email] Resend failed (${response.status}): ${body.slice(0, 140)}`);
    return { sent: false, provider: "resend" };
  }

  return { sent: true, provider: "resend" };
}

export async function sendAdminGateOtpEmail(
  { to, code, expiresMinutes = 5 },
  env = getEnv(),
  fetchImpl = fetch
) {
  if (env.emailProvider !== "resend" || !env.resendApiKey || !env.emailFrom) {
    console.warn(`[email] Admin gate OTP skipped: provider=${env.emailProvider} not configured.`);
    return { sent: false, provider: "none" };
  }

  const safeCode = escapeHtml(String(code || "").trim());
  const text = [
    "Owner Access Verification Code",
    "",
    `Your verification code is: ${String(code || "").trim()}`,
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

  const response = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.resendApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: env.emailFrom,
      to: [to],
      subject: "Admin access verification code",
      text,
      html
    }),
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error(`[email] Admin OTP Resend failed (${response.status}): ${body.slice(0, 140)}`);
    return { sent: false, provider: "resend" };
  }

  return { sent: true, provider: "resend" };
}
