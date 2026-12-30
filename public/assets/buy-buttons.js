/* Shared single source of truth for per-product Buy button options (Browser + Node ESM) */
export const DEFAULT_BUY_BUTTON_TYPE = "coffee";
export const CUSTOM_BUY_BUTTON_MIN_LEN = 2;
export const CUSTOM_BUY_BUTTON_MAX_LEN = 30;

export const BUY_BUTTON_OPTIONS = Object.freeze([
  Object.freeze({
    type: "toffee",
    emoji: "🍬",
    text: "Buy me a toffee",
    label: "🍬 Buy me a toffee",
    isCustom: false
  }),
  Object.freeze({
    type: "coffee",
    emoji: "☕",
    text: "Buy me a coffee",
    label: "☕ Buy me a coffee",
    isCustom: false
  }),
  Object.freeze({
    type: "tea",
    emoji: "🍵",
    text: "Buy me a tea",
    label: "🍵 Buy me a tea",
    isCustom: false
  }),
  Object.freeze({
    type: "custom",
    emoji: "",
    text: "Custom text",
    label: "Custom text",
    isCustom: true
  })
]);

const OPTION_BY_TYPE = new Map(BUY_BUTTON_OPTIONS.map((opt) => [opt.type, opt]));

export function normalizeCustomBuyText(raw) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function getCharLength(value) {
  return Array.from(String(value ?? "")).length;
}

export function getBuyButtonOption(type) {
  const clean = String(type || "").trim().toLowerCase();
  return OPTION_BY_TYPE.get(clean) || OPTION_BY_TYPE.get(DEFAULT_BUY_BUTTON_TYPE);
}

export function validateBuyButtonSelection(rawType, rawCustomText) {
  const cleanType = String(rawType ?? DEFAULT_BUY_BUTTON_TYPE).trim().toLowerCase();
  const option = OPTION_BY_TYPE.get(cleanType);
  if (!option) {
    return { valid: false, error: "Invalid buy button option selected." };
  }
  if (option.isCustom) {
    const cleanText = normalizeCustomBuyText(rawCustomText);
    const len = getCharLength(cleanText);
    if (len < CUSTOM_BUY_BUTTON_MIN_LEN || len > CUSTOM_BUY_BUTTON_MAX_LEN) {
      return {
        valid: false,
        error: `Custom buy button text must be between ${CUSTOM_BUY_BUTTON_MIN_LEN} and ${CUSTOM_BUY_BUTTON_MAX_LEN} characters.`
      };
    }
    return {
      valid: true,
      buyButtonType: "custom",
      buyButtonCustomText: cleanText
    };
  }
  return {
    valid: true,
    buyButtonType: option.type,
    buyButtonCustomText: null
  };
}

export function resolveBuyButtonLabel(productOrType, rawCustomText) {
  const rawType =
    productOrType && typeof productOrType === "object"
      ? productOrType.buy_button_type
      : productOrType;
  const customInput =
    productOrType && typeof productOrType === "object"
      ? productOrType.buy_button_custom_text
      : rawCustomText;

  const cleanType = String(rawType || "").trim().toLowerCase();
  const option = OPTION_BY_TYPE.get(cleanType);
  if (!option) {
    return OPTION_BY_TYPE.get(DEFAULT_BUY_BUTTON_TYPE).label;
  }
  if (option.isCustom) {
    const cleanCustom = normalizeCustomBuyText(customInput);
    const len = getCharLength(cleanCustom);
    if (len >= CUSTOM_BUY_BUTTON_MIN_LEN && len <= CUSTOM_BUY_BUTTON_MAX_LEN) {
      return cleanCustom;
    }
    return OPTION_BY_TYPE.get(DEFAULT_BUY_BUTTON_TYPE).label;
  }
  return option.label;
}

if (typeof window !== "undefined") {
  window.BuyButtonConfig = Object.freeze({
    DEFAULT_BUY_BUTTON_TYPE,
    CUSTOM_BUY_BUTTON_MIN_LEN,
    CUSTOM_BUY_BUTTON_MAX_LEN,
    BUY_BUTTON_OPTIONS,
    normalizeCustomBuyText,
    getCharLength,
    getBuyButtonOption,
    validateBuyButtonSelection,
    resolveBuyButtonLabel
  });
}
