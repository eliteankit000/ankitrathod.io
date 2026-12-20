import { z } from "zod";

export const uuidSchema = z.string().trim().uuid("Invalid identifier.");

export const emailSchema = z
  .string()
  .trim()
  .min(3, "Enter a valid email address.")
  .max(254, "Email address is too long.")
  .email("Enter a valid email address, like name@example.com.")
  .transform((v) => v.toLowerCase());

export const hexColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, "Color must be a 6-digit hex value like #233F7A.")
  .transform((v) => v.toUpperCase());

export const slugSchema = z
  .string()
  .trim()
  .min(1, "Slug is required.")
  .max(120, "Slug is too long.")
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must contain lowercase letters, numbers, and hyphens only.");

export const analyticsContextSchema = z
  .object({
    client_id: z.string().trim().max(128).optional(),
    session_id: z.string().trim().max(64).optional(),
    consent_granted: z.boolean().optional().default(false),
    utm_source: z.string().trim().max(64).optional(),
    utm_medium: z.string().trim().max(64).optional(),
    utm_campaign: z.string().trim().max(100).optional(),
    utm_content: z.string().trim().max(100).optional(),
    utm_term: z.string().trim().max(100).optional()
  })
  .optional()
  .catch(undefined);

export const phoneSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s()-]+/g, ""))
  .refine(
    (v) => /^(?:\d{10}|\+[1-9]\d{7,14})$/.test(v),
    "Enter a valid 10-digit mobile number (or include country code, e.g. +919876543210)."
  );

export const cashfreeOrderIdSchema = z
  .string()
  .trim()
  .min(3, "Invalid order identifier.")
  .max(80, "Invalid order identifier.")
  .regex(/^[A-Za-z0-9_-]{3,80}$/, "Invalid order identifier.");

export const createOrderSchema = z.object({
  product_id: uuidSchema,
  email: emailSchema,
  phone: phoneSchema.optional(),
  analytics: analyticsContextSchema
});

export const verifyPaymentSchema = z.object({
  order_id: cashfreeOrderIdSchema
});

export const claimFreeSchema = z.object({
  product_id: uuidSchema,
  email: emailSchema,
  turnstile_token: z.string().trim().min(1, "Complete the verification challenge.").max(4096),
  newsletter_opt_in: z.boolean().optional().default(false),
  analytics: analyticsContextSchema
});

export const subscribeSchema = z.object({
  email: emailSchema,
  turnstile_token: z.string().trim().min(1, "Complete the verification challenge.").max(4096)
});

export const downloadTokenSchema = z
  .string()
  .trim()
  .min(32)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const redeemAccessSchema = z.object({
  token: downloadTokenSchema,
  product_id: uuidSchema.optional(),
  product_slug: slugSchema.optional()
});

export const restoreAccessSchema = z.object({
  email: emailSchema,
  order_reference: z
    .string()
    .trim()
    .min(3, "Enter your order or payment reference.")
    .max(120, "Order reference is too long.")
    .regex(/^[A-Za-z0-9_-]{3,120}$/, "Enter a valid order or payment reference."),
  turnstile_token: z.string().trim().min(1, "Complete the verification challenge.").max(4096)
});

export const adminProductInputSchema = z.object({
  name: z.string().trim().min(1).max(140),
  slug: slugSchema,
  category: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(1000),
  label_text: z.string().trim().min(1).max(40).default("Business pack"),
  price_paise: z.number().int().min(0).max(100_000_000),
  color: hexColorSchema,
  text_color: hexColorSchema,
  status: z.enum(["draft", "published"]).default("draft"),
  sort_order: z.number().int().min(0).max(100_000).default(0)
});

const ALLOWED_FILE_SPECS = {
  pdf: {
    ext: ".pdf",
    mimes: new Set(["application/pdf"])
  },
  zip: {
    ext: ".zip",
    mimes: new Set(["application/zip", "application/x-zip-compressed"])
  }
};

export function validateUploadMetadata({ filename, mimeType, sizeBytes, maxBytes }) {
  const cleanName = String(filename || "").trim();
  const lowerName = cleanName.toLowerCase();
  const cleanMime = String(mimeType || "").trim().toLowerCase();
  const numericSize = Number(sizeBytes);

  if (!cleanName || cleanName.length > 255) {
    return { valid: false, error: "Invalid file name." };
  }
  if (!Number.isInteger(numericSize) || numericSize <= 0) {
    return { valid: false, error: "File cannot be empty." };
  }
  if (numericSize > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    return { valid: false, error: `File exceeds the ${maxMb} MB maximum size limit.` };
  }

  let kind = null;
  if (lowerName.endsWith(".pdf")) kind = "pdf";
  else if (lowerName.endsWith(".zip")) kind = "zip";

  if (!kind) {
    return { valid: false, error: "Only .pdf and .zip files are allowed." };
  }

  if (!ALLOWED_FILE_SPECS[kind].mimes.has(cleanMime)) {
    return { valid: false, error: `Invalid MIME type for .${kind} upload.` };
  }

  return { valid: true, kind, ext: ALLOWED_FILE_SPECS[kind].ext };
}

/**
 * Verifies real magic bytes of an uploaded buffer/Uint8Array:
 * - PDF starts with "%PDF-" (25 50 44 46 2D)
 * - ZIP starts with PK\x03\x04, PK\x05\x06, or PK\x07\x08 (50 4B ...)
 */
export function detectMagicBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (buf.length < 4) return null;

  // %PDF-
  if (
    buf.length >= 5 &&
    buf[0] === 0x25 &&
    buf[1] === 0x50 &&
    buf[2] === 0x44 &&
    buf[3] === 0x46 &&
    buf[4] === 0x2d
  ) {
    return "pdf";
  }

  // PK\x03\x04 or PK\x05\x06 (empty zip) or PK\x07\x08 (spanned zip)
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return "zip";
  }

  return null;
}

export function formatZodError(zodError) {
  const first = zodError?.issues?.[0];
  return first?.message || "Validation failed.";
}
