/* Storefront Privacy-First GA4 Analytics & Instagram Attribution (Zero PII, Zero innerHTML, Strict CSP) */
(function () {
  const CONSENT_KEY = "ar_analytics_consent_v1";
  const UTM_STORAGE_KEY = "ar_utm_attribution_v1";
  const UTM_ALLOWED_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  const SAFE_UTM_RE = /^[A-Za-z0-9._-]{1,100}$/;
  const GA_MEASUREMENT_RE = /^G-[A-Z0-9]{4,24}$/i;

  let gaMeasurementId = "";
  let gaMpEnabled = false;
  let configLoaded = false;
  let gtagScriptInjected = false;
  let configPromise = null;
  let pageViewSent = false;
  let cachedClientId = null;
  let cachedSessionId = null;
  let pendingCatalogList = null;
  const pendingEvents = [];
  let bannerEl = null;

  function safeStorageGet(storage, key) {
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(storage, key, val) {
    try {
      storage.setItem(key, val);
    } catch {
      // Ignore storage failures in private webviews
    }
  }

  function readConsentState() {
    const raw = safeStorageGet(window.localStorage, CONSENT_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.status === "granted" || parsed?.status === "denied") {
        return parsed.status;
      }
    } catch {
      // Ignore malformed stored consent
    }
    return null;
  }

  function writeConsentState(status) {
    safeStorageSet(
      window.localStorage,
      CONSENT_KEY,
      JSON.stringify({ status, updatedAt: new Date().toISOString() })
    );
  }

  function sanitizeUtmValue(raw) {
    const s = String(raw || "").trim();
    if (!s || s.includes("@") || !SAFE_UTM_RE.test(s)) return "";
    return s;
  }

  function captureSessionUtms() {
    const params = new URLSearchParams(window.location.search || "");
    const fresh = {};
    let hasFresh = false;
    UTM_ALLOWED_KEYS.forEach((key) => {
      const clean = sanitizeUtmValue(params.get(key));
      if (clean) {
        fresh[key] = clean;
        hasFresh = true;
      }
    });

    if (hasFresh) {
      safeStorageSet(window.sessionStorage, UTM_STORAGE_KEY, JSON.stringify(fresh));
      return fresh;
    }

    const stored = safeStorageGet(window.sessionStorage, UTM_STORAGE_KEY);
    if (!stored) return {};
    try {
      const parsed = JSON.parse(stored);
      const cleanObj = {};
      UTM_ALLOWED_KEYS.forEach((k) => {
        const v = sanitizeUtmValue(parsed?.[k]);
        if (v) cleanObj[k] = v;
      });
      return cleanObj;
    } catch {
      return {};
    }
  }

  const sessionUtms = captureSessionUtms();

  function getCleanPageLocation() {
    const cleanSearch = new URLSearchParams();
    UTM_ALLOWED_KEYS.forEach((k) => {
      if (sessionUtms[k]) cleanSearch.set(k, sessionUtms[k]);
    });
    const qs = cleanSearch.toString();
    // Explicitly omit hash fragments (#token=...) and any query token (?token=...)
    return `${window.location.origin}${window.location.pathname}${qs ? `?${qs}` : ""}`;
  }

  function ensureGtagStub() {
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== "function") {
      window.gtag = function () {
        window.dataLayer.push(arguments);
      };
    }
  }

  function clearGaCookies() {
    const cookies = String(document.cookie || "").split(";");
    const hostParts = String(window.location.hostname || "").split(".");
    const domains = [window.location.hostname];
    if (hostParts.length >= 2) {
      domains.push(`.${hostParts.slice(-2).join(".")}`);
    }
    cookies.forEach((entry) => {
      const name = entry.split("=")[0].trim();
      if (name === "_ga" || name.startsWith("_ga_")) {
        document.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`;
        domains.forEach((d) => {
          document.cookie = `${name}=; Max-Age=0; path=/; domain=${d}; SameSite=Lax`;
        });
      }
    });
  }

  function parseClientIdCookie() {
    const match = String(document.cookie || "").match(/(?:^|;\s*)_ga=([^;]+)/);
    if (!match) return null;
    const parts = decodeURIComponent(match[1]).split(".");
    if (parts.length >= 4) {
      const candidate = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (/^[0-9]{1,20}\.[0-9]{1,20}$/.test(candidate)) return candidate;
    }
    return null;
  }

  function refreshGaIds() {
    if (!gaMeasurementId || typeof window.gtag !== "function") return;
    try {
      window.gtag("get", gaMeasurementId, "client_id", (cid) => {
        if (cid && /^[0-9]{1,20}\.[0-9]{1,20}$/.test(String(cid))) {
          cachedClientId = String(cid);
        }
      });
      window.gtag("get", gaMeasurementId, "session_id", (sid) => {
        if (sid && /^[0-9]{1,32}$/.test(String(sid))) {
          cachedSessionId = String(sid);
        }
      });
    } catch {
      // Ignore gtag get failures
    }
  }

  function activateGtagIfConsented() {
    if (!gaMeasurementId || !GA_MEASUREMENT_RE.test(gaMeasurementId)) return;
    if (readConsentState() !== "granted") return;

    window[`ga-disable-${gaMeasurementId}`] = false;
    ensureGtagStub();

    if (!gtagScriptInjected) {
      gtagScriptInjected = true;
      window.gtag("consent", "default", {
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied",
        analytics_storage: "granted"
      });
      window.gtag("js", new Date());
      window.gtag("config", gaMeasurementId, {
        send_page_view: false,
        anonymize_ip: true,
        page_location: getCleanPageLocation()
      });

      const script = document.createElement("script");
      script.async = true;
      script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaMeasurementId)}`;
      script.onload = refreshGaIds;
      document.head.appendChild(script);
    } else {
      window.gtag("consent", "update", {
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied",
        analytics_storage: "granted"
      });
      refreshGaIds();
    }

    if (!pageViewSent) {
      pageViewSent = true;
      window.gtag("event", "page_view", {
        page_title: document.title || "",
        page_location: getCleanPageLocation()
      });
    }

    if (pendingCatalogList) {
      const queued = pendingCatalogList;
      pendingCatalogList = null;
      trackViewItemList(queued.products, queued.listInfo);
    }

    while (pendingEvents.length > 0) {
      const ev = pendingEvents.shift();
      if (ev.kind === "download_fallback" && gaMpEnabled) continue;
      window.gtag("event", ev.name, {
        page_location: getCleanPageLocation(),
        ...ev.params
      });
    }
  }

  function emitEvent(name, params = {}, kind = "standard") {
    const consent = readConsentState();
    if (consent !== "granted") return;
    if (!configLoaded) {
      if (pendingEvents.length < 30) {
        pendingEvents.push({ name, params, kind });
      }
      return;
    }
    if (!gaMeasurementId) return;
    if (kind === "download_fallback" && gaMpEnabled) return;
    activateGtagIfConsented();
    if (typeof window.gtag === "function") {
      window.gtag("event", name, {
        page_location: getCleanPageLocation(),
        ...params
      });
    }
  }

  function paiseToInr(paise) {
    const n = Number(paise || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Number((n / 100).toFixed(2));
  }

  function mapProductItem(product, index = 0, listInfo = null) {
    if (!product) return null;
    const item = {
      item_id: String(product.slug || product.id || "digital-playbook"),
      item_name: String(product.name || "Digital Playbook"),
      item_category: String(product.category || "Business playbook"),
      price: paiseToInr(product.price_paise),
      quantity: 1,
      index
    };
    if (listInfo?.id) item.item_list_id = String(listInfo.id);
    if (listInfo?.name) item.item_list_name = String(listInfo.name);
    return item;
  }

  function trackViewItemList(products, listInfo = { id: "idea_packs_grid", name: "Idea Packs" }) {
    if (!Array.isArray(products) || products.length === 0) return;
    if (readConsentState() !== "granted") {
      // Hold once for this session so accepting consent on / still logs catalog discovery cleanly
      if (readConsentState() === null) {
        pendingCatalogList = { products, listInfo };
      }
      return;
    }
    const items = products.map((p, idx) => mapProductItem(p, idx, listInfo)).filter(Boolean);
    emitEvent("view_item_list", {
      item_list_id: listInfo.id,
      item_list_name: listInfo.name,
      items
    });
  }

  function trackSelectItem(product, listInfo = { id: "idea_packs_grid", name: "Idea Packs", index: 0 }) {
    const item = mapProductItem(product, listInfo.index || 0, listInfo);
    if (!item) return;
    emitEvent("select_item", {
      item_list_id: listInfo.id,
      item_list_name: listInfo.name,
      items: [item]
    });
  }

  function trackViewItem(product) {
    const item = mapProductItem(product, 0);
    if (!item) return;
    emitEvent("view_item", {
      currency: "INR",
      value: item.price,
      items: [item]
    });
  }

  function trackBeginCheckout(product) {
    const item = mapProductItem(product, 0);
    if (!item) return;
    emitEvent("begin_checkout", {
      currency: "INR",
      value: item.price,
      items: [item]
    });
  }

  function trackDiagnostic(eventName, product, extra = {}) {
    const item = product ? mapProductItem(product, 0) : null;
    emitEvent(eventName, {
      ...(item ? { currency: "INR", value: item.price, items: [item] } : {}),
      ...extra
    });
  }

  function trackNewsletterSubscribe(method = "footer_form") {
    emitEvent("newsletter_subscribe", { method });
  }

  function handleSuccessReceipt(receipt) {
    if (!receipt || !receipt.order_id) return;
    const dedupeKey = `ar_ga_confirmed_${receipt.order_id}`;
    if (safeStorageGet(window.sessionStorage, dedupeKey)) return;
    safeStorageSet(window.sessionStorage, dedupeKey, "1");

    const item = {
      item_id: String(receipt.product_slug || receipt.order_id),
      item_name: String(receipt.product_name || "Digital Playbook"),
      item_category: String(receipt.product_category || "Business playbook"),
      price: paiseToInr(receipt.amount_paise),
      quantity: 1
    };

    if (receipt.is_free || Number(receipt.amount_paise || 0) === 0) {
      emitEvent("free_guide_claim", {
        currency: "INR",
        value: 0,
        newsletter_opt_in: Boolean(receipt.newsletter_opt_in),
        items: [item]
      });
      if (receipt.newsletter_opt_in) {
        trackNewsletterSubscribe("free_guide_opt_in");
      }
      return;
    }

    // Fallback browser purchase ONLY when server Measurement Protocol did not dispatch
    // and verify-payment returned fresh confirmation (prevents duplicate revenue on refresh/webhook).
    if (!receipt.already_processed && !receipt.ga_mp_sent && Number(receipt.amount_paise) > 0) {
      emitEvent("purchase", {
        transaction_id: receipt.order_id,
        currency: "INR",
        value: paiseToInr(receipt.amount_paise),
        payment_type: "razorpay",
        items: [item]
      });
    }
  }

  function trackDownloadFallback({ slug = "", name = "Digital Playbook", channel = "web" } = {}) {
    emitEvent(
      "guide_download",
      {
        item_id: slug || "digital-playbook",
        item_name: name || "Digital Playbook",
        delivery_channel: channel
      },
      "download_fallback"
    );
  }

  function getOrderAttributionContext() {
    const consentGranted = readConsentState() === "granted";
    const ctx = {
      consent_granted: consentGranted
    };
    if (consentGranted) {
      const cid = cachedClientId || parseClientIdCookie();
      if (cid) ctx.client_id = cid;
      if (cachedSessionId) ctx.session_id = cachedSessionId;
    }
    UTM_ALLOWED_KEYS.forEach((k) => {
      if (sessionUtms[k]) ctx[k] = sessionUtms[k];
    });
    return ctx;
  }

  function buildConsentBanner() {
    if (bannerEl) return bannerEl;
    const aside = document.createElement("aside");
    aside.className = "consent-bar";
    aside.setAttribute("role", "dialog");
    aside.setAttribute("aria-label", "Analytics cookie consent");
    aside.hidden = true;

    const copy = document.createElement("div");
    copy.className = "consent-copy";

    const msg = document.createElement("p");
    msg.textContent =
      "We use optional Google Analytics 4 cookies to measure store traffic and improve playbooks. No payment details or email addresses are shared. See our ";
    const link = document.createElement("a");
    link.href = "/privacy";
    link.textContent = "Privacy Policy";
    msg.append(link, ".");
    copy.append(msg);

    const actions = document.createElement("div");
    actions.className = "consent-actions";

    const acceptBtn = document.createElement("button");
    acceptBtn.type = "button";
    acceptBtn.className = "btn btn-sm";
    acceptBtn.textContent = "Accept analytics";
    acceptBtn.addEventListener("click", () => {
      writeConsentState("granted");
      aside.hidden = true;
      activateGtagIfConsented();
    });

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "btn ghost btn-sm";
    declineBtn.textContent = "Decline";
    declineBtn.addEventListener("click", () => {
      writeConsentState("denied");
      aside.hidden = true;
      if (gaMeasurementId) {
        window[`ga-disable-${gaMeasurementId}`] = true;
      }
      if (typeof window.gtag === "function") {
        window.gtag("consent", "update", {
          ad_storage: "denied",
          ad_user_data: "denied",
          ad_personalization: "denied",
          analytics_storage: "denied"
        });
      }
      clearGaCookies();
      cachedClientId = null;
      cachedSessionId = null;
    });

    actions.append(acceptBtn, declineBtn);
    aside.append(copy, actions);
    document.body.appendChild(aside);
    bannerEl = aside;
    return aside;
  }

  function applyLoadedConfig(cfg) {
    if (!cfg || typeof cfg !== "object") {
      configLoaded = true;
      pendingEvents.length = 0;
      return;
    }
    const rawId = String(cfg.gaMeasurementId || "").trim();
    gaMeasurementId = GA_MEASUREMENT_RE.test(rawId) ? rawId : "";
    gaMpEnabled = Boolean(cfg.gaMpEnabled && gaMeasurementId);
    configLoaded = true;

    document.querySelectorAll("[data-consent-reset]").forEach((btn) => {
      btn.hidden = !Boolean(gaMeasurementId);
    });

    if (!gaMeasurementId) {
      pendingEvents.length = 0;
      return;
    }

    const status = readConsentState();
    if (status === "granted") {
      activateGtagIfConsented();
    } else if (status === null) {
      pendingEvents.length = 0;
      buildConsentBanner().hidden = false;
    } else {
      pendingEvents.length = 0;
      window[`ga-disable-${gaMeasurementId}`] = true;
    }
  }

  function initFromConfig(cfg) {
    applyLoadedConfig(cfg);
  }

  async function initStandalone() {
    document.querySelectorAll("[data-consent-reset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!gaMeasurementId) return;
        const bar = buildConsentBanner();
        bar.hidden = false;
        bar.querySelector("button")?.focus();
      });
    });

    if (configLoaded || gaMeasurementId) return;
    if (!configPromise) {
      configPromise = fetch("/api/config", { headers: { Accept: "application/json" } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    }
    const cfg = await configPromise;
    if (!configLoaded) {
      applyLoadedConfig(cfg);
    }
  }

  window.StoreAnalytics = Object.freeze({
    initFromConfig,
    trackViewItemList,
    trackSelectItem,
    trackViewItem,
    trackBeginCheckout,
    trackDiagnostic,
    trackNewsletterSubscribe,
    handleSuccessReceipt,
    trackDownloadFallback,
    getOrderAttributionContext
  });

  document.addEventListener("DOMContentLoaded", () => {
    // Allow store.js or standalone pages to drive config without duplicate /api/config fetch
    queueMicrotask(() => {
      if (!gaMeasurementId) {
        initStandalone();
      } else {
        document.querySelectorAll("[data-consent-reset]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const bar = buildConsentBanner();
            bar.hidden = false;
            bar.querySelector("button")?.focus();
          });
        });
      }
    });
  });
})();
