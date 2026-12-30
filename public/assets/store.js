/* Storefront runtime — pure DOM/textContent, zero innerHTML, strict CSP compliant */
(function () {
  // Optional fallback image URL overrides keyed by product slug.
  // Admin-uploaded custom thumbnails (product.thumbnail_url) take precedence automatically.
  const PRODUCT_THUMBNAIL_IMAGES = {};

  const INSTAGRAM_URL = "https://www.instagram.com/ankitrathod.io/";
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null && text !== "") n.textContent = String(text);
    return n;
  };

  let runtimeConfig = {
    cashfreeMode: "sandbox",
    turnstileSiteKey: ""
  };
  let configLoaded = false;
  let configPromise = null;
  let catalogProducts = [];
  let activeProduct = null;
  const turnstileWidgets = {
    newsletter: null,
    free: null,
    restore: null
  };
  const turnstileTokens = {
    newsletter: "",
    free: "",
    restore: ""
  };
  const turnstileRenderSeq = {
    newsletter: 0,
    free: 0,
    restore: 0
  };
  const turnstileErrorShown = {
    newsletter: false,
    free: false,
    restore: false
  };
  let turnstileLoaderPromise = null;
  let cashfreeLoaderPromise = null;
  let checkoutInFlight = false;
  let freeInFlight = false;
  let subscribeInFlight = false;
  let restoreInFlight = false;
  let revealObserver = null;
  const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const DEFAULT_PAGE_TITLE = "Ankit Rathod: Practical Business Ideas and Startup Playbooks";
  let catalogImpressionObserver = null;
  let catalogListTracked = false;
  let catalogLoaded = false;
  let detailModalProduct = null;
  let suppressProductModalHistoryReset = false;
  const purchasedEntitlementsByProductId = new Map();
  let initialAccessToken = extractAccessTokenFromHash();

  function extractAccessTokenFromHash() {
    try {
      let token = "";
      if (window.location.hash) {
        const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
        token = hashParams.get("token") || "";
        if (token) {
          hashParams.delete("token");
          const remainingHash = hashParams.toString();
          const cleanUrl = `${window.location.pathname}${window.location.search}${remainingHash ? `#${remainingHash}` : ""}`;
          window.history?.replaceState?.(null, "", cleanUrl);
        }
      }
      if (token && /^[A-Za-z0-9_-]{32,128}$/.test(token)) {
        return token;
      }
    } catch {
      return "";
    }
    return "";
  }

  function formatExpiryDate(iso) {
    if (!iso) return "7 days";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "7 days";
    return d.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric"
    });
  }

  function showAccessNotice(message, { isError = false, linkHref = "", linkText = "" } = {}) {
    const box = $("#access-notice");
    if (!box) return;
    box.textContent = "";
    box.classList.toggle("err", Boolean(isError));
    if (!message) {
      box.hidden = true;
      return;
    }
    const p = el("p", "", message);
    if (linkHref && linkText) {
      const space = document.createTextNode(" ");
      const a = el("a", "", linkText);
      a.href = linkHref;
      p.append(space, a);
    }
    box.append(p);
    box.hidden = false;
  }

  function formatInr(paise) {
    if (!Number.isFinite(paise) || paise <= 0) return "Free";
    const rupees = paise / 100;
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: paise % 100 === 0 ? 0 : 2
    }).format(rupees);
  }

  function observeReveals(root = document) {
    const nodes = root.querySelectorAll(".reveal");
    if (!revealObserver) {
      nodes.forEach((n) => n.classList.add("in"));
      return;
    }
    nodes.forEach((n) => {
      if (!n.classList.contains("in")) {
        revealObserver.observe(n);
      }
    });
  }

  function initRevealObserver() {
    if ("IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      document.documentElement.classList.add("js");
      revealObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add("in");
              revealObserver.unobserve(entry.target);
            }
          });
        },
        { rootMargin: "0px 0px -40px" }
      );
      observeReveals(document);
    }
  }

  function waitForGlobalCheck(globalCheck, timeoutMs = 3000) {
    if (globalCheck()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        if (globalCheck()) {
          resolve();
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          reject(new Error("Script loaded without expected API."));
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  }

  function loadExternalScript(src, globalCheck, { crossOrigin = "anonymous" } = {}) {
    if (globalCheck()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loadState === "error") {
          existing.remove();
        } else if (existing.dataset.loadState === "loaded") {
          waitForGlobalCheck(globalCheck).then(resolve, () => {
            existing.remove();
            reject(new Error("Script failed to initialize."));
          });
          return;
        } else {
          existing.addEventListener("load", () => waitForGlobalCheck(globalCheck).then(resolve, reject), {
            once: true
          });
          existing.addEventListener("error", () => reject(new Error("Script failed to load.")), {
            once: true
          });
          return;
        }
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.defer = true;
      if (crossOrigin) {
        script.crossOrigin = crossOrigin;
      }
      script.dataset.loadState = "loading";
      script.onload = () => {
        script.dataset.loadState = "loaded";
        waitForGlobalCheck(globalCheck).then(resolve, reject);
      };
      script.onerror = () => {
        script.dataset.loadState = "error";
        script.remove();
        reject(new Error("Could not load verification/checkout service."));
      };
      document.head.appendChild(script);
    });
  }

  function ensureCashfreeLoaded() {
    if (!cashfreeLoaderPromise) {
      cashfreeLoaderPromise = loadExternalScript(
        "https://sdk.cashfree.com/js/v3/cashfree.js",
        () => typeof window.Cashfree === "function",
        { crossOrigin: null }
      ).catch((err) => {
        cashfreeLoaderPromise = null;
        throw err;
      });
    }
    return cashfreeLoaderPromise;
  }

  function ensureTurnstileLoaded() {
    if (!runtimeConfig.turnstileSiteKey) {
      return Promise.resolve(false);
    }
    if (window.turnstile && typeof window.turnstile.render === "function") {
      return Promise.resolve(true);
    }
    if (!turnstileLoaderPromise) {
      turnstileLoaderPromise = loadExternalScript(
        "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
        () => Boolean(window.turnstile && typeof window.turnstile.render === "function")
      )
        .then(() => true)
        .catch(() => {
          turnstileLoaderPromise = null;
          return false;
        });
    }
    return turnstileLoaderPromise;
  }

  function setTurnstileErrorStatus(keyName, statusSelector, dialog, message) {
    if (!statusSelector || (dialog && !dialog.open)) return;
    turnstileErrorShown[keyName] = true;
    setDialogStatus($(statusSelector), message, true);
  }

  function clearTurnstileErrorStatus(keyName, statusSelector) {
    if (!turnstileErrorShown[keyName]) return;
    turnstileErrorShown[keyName] = false;
    if (statusSelector) {
      setDialogStatus($(statusSelector), "", false);
    }
  }

  function clearTurnstileWidget(keyName, slotId) {
    turnstileRenderSeq[keyName] += 1;
    turnstileTokens[keyName] = "";
    turnstileErrorShown[keyName] = false;
    const widgetId = turnstileWidgets[keyName];
    turnstileWidgets[keyName] = null;
    if (widgetId !== null && window.turnstile && typeof window.turnstile.remove === "function") {
      try {
        window.turnstile.remove(widgetId);
      } catch {
        // Ignore stale widget removal failure
      }
    }
    const slot = slotId ? document.getElementById(slotId) : null;
    if (slot) slot.textContent = "";
  }

  async function renderTurnstileWidget(slotId, keyName, { dialog = null, statusSelector = null } = {}) {
    const slot = document.getElementById(slotId);
    if (!slot) return false;
    const seq = ++turnstileRenderSeq[keyName];

    if (!configLoaded && configPromise) {
      await configPromise;
    }

    if (seq !== turnstileRenderSeq[keyName]) return false;
    if (!runtimeConfig.turnstileSiteKey) {
      turnstileTokens[keyName] = "";
      return true;
    }
    if (dialog && !dialog.open) return false;

    turnstileTokens[keyName] = "";
    const ready = await ensureTurnstileLoaded();

    if (seq !== turnstileRenderSeq[keyName]) return false;
    if (dialog && !dialog.open) return false;

    if (!ready || !window.turnstile || typeof window.turnstile.render !== "function") {
      setTurnstileErrorStatus(
        keyName,
        statusSelector,
        dialog,
        "Human verification failed to load. Please check your connection or ad blocker and try again."
      );
      return false;
    }

    if (dialog && typeof requestAnimationFrame === "function") {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      if (seq !== turnstileRenderSeq[keyName] || !dialog.open) return false;
    }

    const existingId = turnstileWidgets[keyName];
    if (existingId !== null) {
      if (slot.childElementCount > 0) {
        try {
          window.turnstile.reset(existingId);
          return true;
        } catch {
          // Fall through to full removal and re-render
        }
      }
      if (typeof window.turnstile.remove === "function") {
        try {
          window.turnstile.remove(existingId);
        } catch {
          // Ignore stale removal failure
        }
      }
      turnstileWidgets[keyName] = null;
    }

    slot.textContent = "";
    const widgetSize = slot.clientWidth > 0 && slot.clientWidth < 300 ? "compact" : "normal";
    try {
      turnstileWidgets[keyName] = window.turnstile.render(slot, {
        sitekey: runtimeConfig.turnstileSiteKey,
        theme: "light",
        size: widgetSize,
        callback: (token) => {
          if (seq !== turnstileRenderSeq[keyName]) return;
          turnstileTokens[keyName] = String(token || "");
          clearTurnstileErrorStatus(keyName, statusSelector);
        },
        "expired-callback": () => {
          if (seq !== turnstileRenderSeq[keyName]) return;
          turnstileTokens[keyName] = "";
          setTurnstileErrorStatus(
            keyName,
            statusSelector,
            dialog,
            "Verification expired. Please complete the check again."
          );
        },
        "timeout-callback": () => {
          if (seq !== turnstileRenderSeq[keyName]) return;
          turnstileTokens[keyName] = "";
          setTurnstileErrorStatus(
            keyName,
            statusSelector,
            dialog,
            "Verification timed out. Please complete the check again."
          );
        },
        "error-callback": () => {
          if (seq !== turnstileRenderSeq[keyName]) return;
          turnstileTokens[keyName] = "";
          setTurnstileErrorStatus(
            keyName,
            statusSelector,
            dialog,
            "Human verification check failed. Please retry."
          );
        }
      });
      return true;
    } catch {
      turnstileWidgets[keyName] = null;
      turnstileTokens[keyName] = "";
      slot.textContent = "";
      setTurnstileErrorStatus(
        keyName,
        statusSelector,
        dialog,
        "Verification widget could not be displayed. Please reload and try again."
      );
      return false;
    }
  }

  function getTurnstileToken(keyName, slotId) {
    if (window.turnstile && turnstileWidgets[keyName] !== null && typeof window.turnstile.getResponse === "function") {
      try {
        const resp = window.turnstile.getResponse(turnstileWidgets[keyName]) || "";
        turnstileTokens[keyName] = resp;
        if (resp) return resp;
      } catch {
        // Ignore stale widget lookup failure
      }
    }
    if (turnstileTokens[keyName]) {
      return turnstileTokens[keyName];
    }
    const slot = document.getElementById(slotId);
    const input = slot?.querySelector('input[name="cf-turnstile-response"]');
    return input ? input.value : "";
  }

  function resetTurnstile(keyName) {
    turnstileTokens[keyName] = "";
    if (window.turnstile && turnstileWidgets[keyName] !== null) {
      try {
        window.turnstile.reset(turnstileWidgets[keyName]);
      } catch {
        // Ignore widget reset error
      }
    }
  }

  function setDialogStatus(elNode, message, isError) {
    if (!elNode) return;
    elNode.textContent = message || "";
    elNode.classList.toggle("err", Boolean(isError));
  }

  function appendFallbackBookCover(container, product) {
    const book = el("div", "book");
    const face = el("div");

    book.setAttribute("aria-hidden", "true");
    book.style.setProperty("--c", product.color || "#233F7A");
    book.style.setProperty("--t", product.text_color || "#F7F5F0");

    const topLabel = product.label_text || (product.is_free ? "Free guide" : "Business pack");
    face.append(
      el("span", "", topLabel),
      el("strong", "", String(product.name || "").replace(/ Pack$/, "")),
      el("u"),
      el("span", "", "Ankit Rathod")
    );
    book.append(face);
    container.append(book);
  }

  function resolveProductThumbnailUrl(product) {
    return String(
      product?.thumbnail_url || PRODUCT_THUMBNAIL_IMAGES[product?.slug] || ""
    ).trim();
  }

  function buildProductCard(product, index = 0) {
    const card = el("article", "card reveal");
    const plinth = el("div", "plinth card-thumb");
    const thumbUrl = resolveProductThumbnailUrl(product);

    if (thumbUrl) {
      plinth.classList.add("has-image");
      const img = el("img", "card-thumb-img");
      img.src = thumbUrl;
      img.alt = product.name || "Digital playbook";
      const firstScreenCount = window.matchMedia?.("(max-width: 700px)").matches
        ? 1
        : window.matchMedia?.("(max-width: 1024px)").matches
        ? 2
        : 3;
      img.loading = index >= firstScreenCount ? "lazy" : "eager";
      img.decoding = "async";
      img.addEventListener(
        "error",
        () => {
          img.remove();
          plinth.classList.remove("has-image");
          appendFallbackBookCover(plinth, product);
        },
        { once: true }
      );
      plinth.append(img);
    } else {
      appendFallbackBookCover(plinth, product);
    }

    const body = el("div", "body");
    body.append(
      el("p", "label", product.category || "Business playbook"),
      el("h3", "", product.name),
      el("p", "", product.description)
    );

    const buy = el("div", "buy");
    const readyForDelivery = Boolean(product.has_file);
    const entitlement = purchasedEntitlementsByProductId.get(product.id) || null;

    if (entitlement && entitlement.entitlement_status === "active" && readyForDelivery) {
      const dlBtn = el("a", "btn", "Download");
      dlBtn.href = `/api/download?product_id=${encodeURIComponent(product.id)}`;
      dlBtn.setAttribute("download", product.slug || "digital-playbook");
      dlBtn.setAttribute("aria-label", `Download ${product.name}`);
      dlBtn.addEventListener("click", () => {
        window.StoreAnalytics?.trackDownloadFallback({
          slug: product.slug || "",
          name: product.name || "Digital Playbook",
          channel: "store_card"
        });
      });
      const expNote = el("p", "access-meta", `Access until ${formatExpiryDate(entitlement.expires_at)}`);
      buy.append(el("p", "price", "Purchased"), expNote, dlBtn);
    } else if (entitlement && entitlement.entitlement_status === "expired") {
      const expNote = el(
        "p",
        "access-meta is-expired",
        "Your 7-day download access has expired. Please contact support if you need assistance."
      );
      const helpLink = el("a", "btn ghost", "Contact support");
      helpLink.href = "/contact";
      buy.append(el("p", "price", "Access Expired"), expNote, helpLink);
    } else if (entitlement && entitlement.entitlement_status === "revoked") {
      const revNote = el("p", "access-meta is-expired", "Access for this order has been revoked.");
      const helpLink = el("a", "btn ghost", "Contact support");
      helpLink.href = "/contact";
      buy.append(el("p", "price", "Access Revoked"), revNote, helpLink);
    } else if (entitlement && entitlement.entitlement_status === "exhausted") {
      const exhNote = el("p", "access-meta is-expired", "Maximum download limit reached for this order.");
      const helpLink = el("a", "btn ghost", "Contact support");
      helpLink.href = "/contact";
      buy.append(el("p", "price", "Limit Reached"), exhNote, helpLink);
    } else if (!readyForDelivery) {
      const link = el("a", "btn ghost", "Notify me");
      link.href = "#newsletter";
      link.setAttribute("aria-label", `Notify me about ${product.name}`);
      buy.append(el("p", "price", "Coming soon"), link);
    } else if (product.is_free || product.price_paise === 0) {
      const btn = el("button", "btn", "Get free guide");
      btn.type = "button";
      btn.setAttribute("aria-label", `Get free guide: ${product.name}`);
      btn.addEventListener("click", () => {
        window.StoreAnalytics?.trackSelectItem(product, {
          id: "idea_packs_grid",
          name: "Idea Packs",
          index
        });
        openFreeModal(product);
      });
      buy.append(el("p", "price", "Free"), btn);
    } else {
      const priceStr = formatInr(product.price_paise);
      const btnLabel = window.BuyButtonConfig?.resolveBuyButtonLabel(product) || "☕ Buy me a coffee";
      const btn = el("button", "btn", btnLabel);
      btn.type = "button";
      btn.setAttribute("aria-label", `${btnLabel} — ${product.name} (${priceStr})`);
      btn.addEventListener("click", () => {
        window.StoreAnalytics?.trackSelectItem(product, {
          id: "idea_packs_grid",
          name: "Idea Packs",
          index
        });
        openCheckoutModal(product);
      });
      buy.append(el("p", "price", priceStr), btn);
    }

    body.append(buy);
    card.append(plinth, body);
    return card;
  }

  function renderCatalogState(title, message, showRetry) {
    const grid = $("#products");
    if (!grid) return;
    grid.classList.remove("four");
    grid.textContent = "";
    const box = el("div", "catalog-state");
    box.append(el("h3", "", title), el("p", "lead", message));
    if (showRetry) {
      const retry = el("button", "btn ghost", "Try again");
      retry.type = "button";
      retry.addEventListener("click", loadCatalog);
      box.append(retry);
    }
    grid.append(box);
  }

  function renderProductsGrid({ immediateVisible = false } = {}) {
    const grid = $("#products");
    if (!grid || !catalogLoaded) return;
    grid.textContent = "";
    if (catalogProducts.length === 0) {
      renderCatalogState(
        "Library launching soon",
        "New business playbooks are being prepared. Subscribe below to get notified first.",
        false
      );
      return;
    }

    catalogProducts.forEach((p, idx) => {
      const card = buildProductCard(p, idx);
      if (immediateVisible) {
        card.classList.add("in");
      }
      grid.append(card);
    });
    grid.classList.toggle("four", catalogProducts.length === 4);
    if (!immediateVisible) {
      observeReveals(grid);
    }
  }

  function applyVerifiedEntitlement(ent) {
    if (!ent?.product_id) return;
    purchasedEntitlementsByProductId.set(ent.product_id, ent);
    if (catalogLoaded) {
      renderProductsGrid({ immediateVisible: true });
      if (detailModalProduct && detailModalProduct.id === ent.product_id && $("#product-modal")?.open) {
        openProductDetailModal(detailModalProduct);
      }
    }
  }

  async function redeemAccessToken(token) {
    if (!token) return;
    try {
      const { requested, key } = getRequestedProductParam();
      const redeemPayload = { token };
      if (requested && key && SLUG_RE.test(key)) {
        redeemPayload.product_slug = key;
      }
      const res = await fetch("/api/download?action=redeem", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(redeemPayload)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok && data.entitlement) {
        applyVerifiedEntitlement(data.entitlement);
        showAccessNotice(
          `Download access verified for ${data.entitlement.product_name || "your playbook"}. Available until ${formatExpiryDate(data.entitlement.expires_at)}.`,
          {
            linkHref: `/api/download?product_id=${encodeURIComponent(data.entitlement.product_id)}`,
            linkText: "Download Now"
          }
        );
      } else if (data.entitlement_status === "expired") {
        if (data.entitlement) {
          applyVerifiedEntitlement(data.entitlement);
        }
        showAccessNotice(
          "Your 7-day download access has expired. Please contact support if you need assistance.",
          { isError: true, linkHref: "/contact", linkText: "Contact support" }
        );
      } else if (data.error) {
        showAccessNotice(data.error, { isError: true, linkHref: "/contact", linkText: "Contact support" });
      }
    } catch {
      // Non-fatal; status check may still succeed
    }
  }

  async function initCustomerEntitlements() {
    if (initialAccessToken) {
      const token = initialAccessToken;
      initialAccessToken = "";
      await redeemAccessToken(token);
    }

    try {
      const res = await fetch("/api/download?action=status", {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.entitlements) ? data.entitlements : [];
      if (list.length > 0) {
        list.forEach((ent) => {
          if (ent?.product_id) {
            purchasedEntitlementsByProductId.set(ent.product_id, ent);
          }
        });
        if (catalogLoaded) {
          renderProductsGrid({ immediateVisible: true });
          if (detailModalProduct && $("#product-modal")?.open) {
            openProductDetailModal(detailModalProduct);
          }
        }
      }
    } catch {
      // Non-fatal; unauthenticated catalog remains usable
    }
  }

  async function loadCatalog() {
    const grid = $("#products");
    if (!grid) return;
    renderCatalogState("Loading playbooks…", "Fetching published guides and packs.", false);

    try {
      const res = await fetch("/api/products", { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error("Failed to fetch catalog.");
      const data = await res.json();
      catalogProducts = Array.isArray(data.products) ? data.products : [];
      catalogLoaded = true;

      renderProductsGrid({ immediateVisible: false });
      handleDirectProductRoute();

      if (!catalogListTracked) {
        if ("IntersectionObserver" in window) {
          if (catalogImpressionObserver) catalogImpressionObserver.disconnect();
          catalogImpressionObserver = new IntersectionObserver(
            (entries) => {
              if (entries.some((e) => e.isIntersecting) && !catalogListTracked) {
                catalogListTracked = true;
                catalogImpressionObserver.disconnect();
                window.StoreAnalytics?.trackViewItemList(catalogProducts, {
                  id: "idea_packs_grid",
                  name: "Idea Packs"
                });
              }
            },
            { threshold: 0.1 }
          );
          catalogImpressionObserver.observe(grid);
        } else {
          catalogListTracked = true;
          window.StoreAnalytics?.trackViewItemList(catalogProducts, {
            id: "idea_packs_grid",
            name: "Idea Packs"
          });
        }
      }
    } catch {
      renderCatalogState(
        "Unable to load playbooks",
        "Please check your connection and try loading the library again.",
        true
      );
    }
  }

  function getRequestedProductParam() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      if (params.has("product")) {
        return { requested: true, key: String(params.get("product") || "").trim().toLowerCase() };
      }
      const pathMatch = String(window.location.pathname || "").match(/^\/products\/([^/]+)\/?$/i);
      if (pathMatch) {
        return {
          requested: true,
          key: decodeURIComponent(pathMatch[1] || "").trim().toLowerCase()
        };
      }
    } catch {
      return { requested: false, key: "" };
    }
    return { requested: false, key: "" };
  }

  function findRequestedPublishedProduct(key) {
    if (!key || key.length > 120) return null;
    const isUuid = UUID_RE.test(key);
    if (!isUuid && !SLUG_RE.test(key)) return null;
    return (
      catalogProducts.find(
        (p) => p.slug === key || (isUuid && String(p.id || "").toLowerCase() === key)
      ) || null
    );
  }

  function openProductDetailModal(product) {
    const dialog = $("#product-modal");
    const body = $("#product-modal-body");
    const coverWrap = $("#product-modal-cover-wrap");
    const thumbImg = $("#product-modal-thumb-img");
    const book = $("#product-modal-book");
    const coverLabel = $("#product-modal-cover-label");
    const coverTitle = $("#product-modal-cover-title");
    const category = $("#product-modal-category");
    const title = $("#product-modal-title");
    const desc = $("#product-modal-desc");
    const price = $("#product-modal-price");
    const accessMeta = $("#product-modal-access");
    const cta = $("#product-modal-cta");
    const downloadLink = $("#product-modal-download");
    const notify = $("#product-modal-notify");
    if (!dialog || !body) return;

    detailModalProduct = product;
    if (category) category.textContent = product.category || "Business playbook";
    if (title) title.textContent = product.name;
    body.classList.remove("is-not-found");
    if (coverWrap) coverWrap.hidden = false;
    if (book) {
      book.style.setProperty("--c", product.color || "#233F7A");
      book.style.setProperty("--t", product.text_color || "#F7F5F0");
    }
    if (coverLabel) {
      coverLabel.textContent =
        product.label_text || (product.is_free ? "Free guide" : "Business pack");
    }
    if (coverTitle) {
      coverTitle.textContent = String(product.name || "").replace(/ Pack$/, "");
    }

    const thumbUrl = resolveProductThumbnailUrl(product);
    if (thumbUrl && thumbImg && coverWrap) {
      thumbImg.onerror = null;
      coverWrap.classList.add("has-image");
      if (book) book.hidden = true;
      thumbImg.alt = product.name || "Digital playbook";
      thumbImg.onerror = () => {
        coverWrap.classList.remove("has-image");
        thumbImg.removeAttribute("src");
        thumbImg.hidden = true;
        if (book) book.hidden = false;
      };
      thumbImg.src = thumbUrl;
      thumbImg.hidden = false;
    } else {
      if (coverWrap) coverWrap.classList.remove("has-image");
      if (thumbImg) {
        thumbImg.onerror = null;
        thumbImg.removeAttribute("src");
        thumbImg.hidden = true;
      }
      if (book) book.hidden = false;
    }
    if (desc) desc.textContent = product.description || "";

    const readyForDelivery = Boolean(product.has_file);
    const entitlement = purchasedEntitlementsByProductId.get(product.id) || null;
    if (accessMeta) {
      accessMeta.hidden = true;
      accessMeta.textContent = "";
      accessMeta.classList.remove("is-expired");
    }
    if (downloadLink) downloadLink.hidden = true;

    if (entitlement && entitlement.entitlement_status === "active" && readyForDelivery) {
      if (price) price.textContent = "Purchased";
      if (accessMeta) {
        accessMeta.textContent = `Download access active until ${formatExpiryDate(entitlement.expires_at)} (${Math.max(0, (entitlement.max_downloads || 5) - (entitlement.download_count || 0))} of ${entitlement.max_downloads || 5} downloads remaining).`;
        accessMeta.hidden = false;
      }
      if (cta) cta.hidden = true;
      if (downloadLink) {
        downloadLink.href = `/api/download?product_id=${encodeURIComponent(product.id)}`;
        downloadLink.textContent = "Download";
        downloadLink.setAttribute("download", product.slug || "digital-playbook");
        downloadLink.hidden = false;
      }
      if (notify) notify.hidden = true;
    } else if (entitlement && entitlement.entitlement_status === "expired") {
      if (price) price.textContent = "Access Expired";
      if (accessMeta) {
        accessMeta.textContent = "Your 7-day download access has expired. Please contact support if you need assistance.";
        accessMeta.classList.add("is-expired");
        accessMeta.hidden = false;
      }
      if (cta) cta.hidden = true;
      if (notify) notify.hidden = true;
    } else if (entitlement && entitlement.entitlement_status === "revoked") {
      if (price) price.textContent = "Access Revoked";
      if (accessMeta) {
        accessMeta.textContent = "Download access for this order has been revoked.";
        accessMeta.classList.add("is-expired");
        accessMeta.hidden = false;
      }
      if (cta) cta.hidden = true;
      if (notify) notify.hidden = true;
    } else if (entitlement && entitlement.entitlement_status === "exhausted") {
      if (price) price.textContent = "Download Limit Reached";
      if (accessMeta) {
        accessMeta.textContent = "Maximum download limit reached for this order. Please contact support if you need assistance.";
        accessMeta.classList.add("is-expired");
        accessMeta.hidden = false;
      }
      if (cta) cta.hidden = true;
      if (notify) notify.hidden = true;
    } else if (!readyForDelivery) {
      if (price) price.textContent = "Coming soon";
      if (cta) cta.hidden = true;
      if (notify) notify.hidden = false;
    } else if (product.is_free || product.price_paise === 0) {
      if (price) price.textContent = "Free";
      if (cta) {
        cta.hidden = false;
        cta.textContent = "Get free guide";
      }
      if (notify) notify.hidden = true;
    } else {
      const priceStr = formatInr(product.price_paise);
      const btnLabel = window.BuyButtonConfig?.resolveBuyButtonLabel(product) || "☕ Buy me a coffee";
      if (price) price.textContent = priceStr;
      if (cta) {
        cta.hidden = false;
        cta.textContent = btnLabel;
        cta.setAttribute("aria-label", `${btnLabel} — ${product.name} (${priceStr})`);
      }
      if (notify) notify.hidden = true;
    }

    document.title = `${product.name} — Ankit Rathod`;
    if (!dialog.open) {
      dialog.showModal();
    }
    window.StoreAnalytics?.trackViewItem(product);
  }

  function openProductNotFoundModal() {
    const dialog = $("#product-modal");
    const body = $("#product-modal-body");
    const coverWrap = $("#product-modal-cover-wrap");
    const category = $("#product-modal-category");
    const title = $("#product-modal-title");
    const desc = $("#product-modal-desc");
    const price = $("#product-modal-price");
    const accessMeta = $("#product-modal-access");
    const cta = $("#product-modal-cta");
    const downloadLink = $("#product-modal-download");
    const notify = $("#product-modal-notify");
    if (!dialog || !body) return;

    detailModalProduct = null;
    if (category) category.textContent = "Unavailable";
    if (title) title.textContent = "Product not found";
    body.classList.add("is-not-found");
    if (coverWrap) coverWrap.hidden = true;
    if (desc) {
      desc.textContent = "This product is unavailable, unpublished, or the link may be outdated.";
    }
    if (price) price.textContent = "";
    if (accessMeta) accessMeta.hidden = true;
    if (cta) cta.hidden = true;
    if (downloadLink) downloadLink.hidden = true;
    if (notify) notify.hidden = true;

    document.title = "Product Not Found — Ankit Rathod";
    if (!dialog.open) {
      dialog.showModal();
    }
  }

  function closeProductDetailModal({ clearUrl = true, scrollToCatalog = false } = {}) {
    const dialog = $("#product-modal");
    if (!clearUrl && dialog?.open) {
      suppressProductModalHistoryReset = true;
    }
    if (dialog?.open) {
      dialog.close();
    }
    if (scrollToCatalog) {
      document.getElementById("packs")?.scrollIntoView({ behavior: "smooth" });
    }
  }

  function handleDirectProductRoute({ fromPopstate = false } = {}) {
    if (!catalogLoaded) return;
    const { requested, key } = getRequestedProductParam();
    if (!requested) {
      if (fromPopstate) {
        closeProductDetailModal({ clearUrl: false });
        document.title = DEFAULT_PAGE_TITLE;
      }
      return;
    }
    const matched = findRequestedPublishedProduct(key);
    if (matched) {
      openProductDetailModal(matched);
    } else {
      openProductNotFoundModal();
    }
  }

  function openCheckoutModal(product) {
    activeProduct = product;
    const dialog = $("#checkout-modal");
    const title = $("#checkout-product-title");
    const price = $("#checkout-product-price");
    const status = $("#checkout-status");
    const form = $("#checkout-form");

    if (!dialog || !form) return;
    title.textContent = product.name;
    price.textContent = `${formatInr(product.price_paise)} — Instant digital download`;
    setDialogStatus(status, "", false);
    form.elements.email.removeAttribute("aria-invalid");
    form.elements.phone?.removeAttribute("aria-invalid");
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = checkoutInFlight;
    dialog.showModal();
    window.StoreAnalytics?.trackViewItem(product);
  }

  function openFreeModal(product) {
    activeProduct = product;
    const dialog = $("#free-modal");
    const title = $("#free-product-title");
    const status = $("#free-status");
    const form = $("#free-form");

    if (!dialog || !form) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = false;
    title.textContent = product.name;
    setDialogStatus(status, "", false);
    form.elements.email.removeAttribute("aria-invalid");
    if (!dialog.open) {
      dialog.showModal();
    }
    window.StoreAnalytics?.trackViewItem(product);
    renderTurnstileWidget("free-turnstile", "free", {
      dialog,
      statusSelector: "#free-status"
    });
  }

  async function handleCheckoutSubmit(event) {
    event.preventDefault();
    if (!activeProduct || checkoutInFlight) return;

    const form = event.currentTarget;
    const emailInput = form.elements.email;
    const phoneInput = form.elements.phone;
    const btn = form.querySelector('button[type="submit"]');
    const status = $("#checkout-status");
    const emailVal = emailInput.value.trim();
    const rawPhoneVal = phoneInput ? phoneInput.value.trim() : "";
    const normalizedPhone = rawPhoneVal.replace(/[\s()-]+/g, "");

    if (!emailVal || !emailInput.validity.valid) {
      emailInput.setAttribute("aria-invalid", "true");
      setDialogStatus(status, "Enter a valid email address, like name@example.com.", true);
      emailInput.focus();
      return;
    }

    if (!/^(?:\d{10}|\+[1-9]\d{7,14})$/.test(normalizedPhone)) {
      emailInput.removeAttribute("aria-invalid");
      if (phoneInput) {
        phoneInput.setAttribute("aria-invalid", "true");
        phoneInput.focus();
      }
      setDialogStatus(
        status,
        "Enter a valid 10-digit mobile number (or include country code, e.g. +919876543210).",
        true
      );
      return;
    }

    emailInput.removeAttribute("aria-invalid");
    phoneInput?.removeAttribute("aria-invalid");
    setDialogStatus(status, "Preparing secure checkout…", false);
    checkoutInFlight = true;
    btn.disabled = true;
    window.StoreAnalytics?.trackBeginCheckout(activeProduct);

    const dialog = $("#checkout-modal");

    try {
      await ensureCashfreeLoaded();

      const orderRes = await fetch("/api/create-order", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          product_id: activeProduct.id,
          email: emailVal,
          phone: normalizedPhone,
          analytics: window.StoreAnalytics?.getOrderAttributionContext()
        })
      });
      const orderData = await orderRes.json().catch(() => ({}));
      if (!orderRes.ok || !orderData.payment_session_id) {
        throw new Error(orderData.error || "Could not start checkout.");
      }

      const cfMode =
        (orderData.cashfree_mode || runtimeConfig.cashfreeMode) === "production"
          ? "production"
          : "sandbox";
      const cashfree = window.Cashfree({ mode: cfMode });

      dialog.close();
      window.StoreAnalytics?.trackDiagnostic("cashfree_opened", activeProduct);

      const result = await cashfree.checkout({
        paymentSessionId: orderData.payment_session_id,
        redirectTarget: "_modal"
      });

      if (result?.redirect) {
        if (!dialog.open) dialog.showModal();
        setDialogStatus(status, "Redirecting to complete payment…", false);
        return;
      }

      if (result?.error) {
        const isAborted = result.error.code === "user_aborted";
        if (!dialog.open) dialog.showModal();
        setDialogStatus(
          status,
          isAborted
            ? "Checkout closed. You were not charged."
            : result.error.message || "Payment could not be completed. Please try again.",
          true
        );
        window.StoreAnalytics?.trackDiagnostic(
          isAborted ? "checkout_abandoned" : "payment_failed",
          activeProduct,
          isAborted
            ? { stage: "cashfree_modal" }
            : { error_code: String(result.error.code || "payment_failed").slice(0, 40) }
        );
        checkoutInFlight = false;
        btn.disabled = false;
        return;
      }

      if (result?.paymentDetails) {
        if (!dialog.open) dialog.showModal();
        setDialogStatus(status, "Verifying payment with Cashfree…", false);

        const verifyRes = await fetch("/api/verify-payment", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            order_id: orderData.order_id
          })
        });
        const verifyData = await verifyRes.json().catch(() => ({}));

        if (verifyRes.ok && verifyData.status === "paid") {
          applyVerifiedEntitlement({
            product_id: verifyData.product_id || activeProduct.id,
            product_slug: verifyData.product_slug || activeProduct.slug,
            product_name: verifyData.product_name || activeProduct.name,
            paid_at: verifyData.paid_at || null,
            expires_at: verifyData.expires_at || null,
            entitlement_status: verifyData.entitlement_status || "active",
            max_downloads: verifyData.max_downloads || 5,
            download_count: verifyData.download_count || 0
          });
          sessionStorage.setItem("ar_order_receipt", JSON.stringify(verifyData));
          window.location.href = "/success";
          return;
        }

        if (verifyRes.ok && verifyData.status === "pending") {
          setDialogStatus(
            status,
            "Payment is pending bank confirmation. Once confirmed, your download link will be sent to your email.",
            false
          );
          window.StoreAnalytics?.trackDiagnostic("payment_pending", activeProduct);
          checkoutInFlight = false;
          btn.disabled = false;
          return;
        }

        throw new Error(verifyData.error || "Payment could not be verified. Please try again.");
      }

      checkoutInFlight = false;
      btn.disabled = false;
      if (!dialog.open) dialog.showModal();
      setDialogStatus(status, "Checkout closed. You were not charged.", true);
    } catch (err) {
      checkoutInFlight = false;
      btn.disabled = false;
      if (!dialog.open) dialog.showModal();
      setDialogStatus(status, err.message || "Checkout could not be initialized.", true);
      window.StoreAnalytics?.trackDiagnostic("payment_failed", activeProduct, {
        error_code: "checkout_error"
      });
    }
  }

  async function handleFreeSubmit(event) {
    event.preventDefault();
    if (!activeProduct || freeInFlight) return;

    const form = event.currentTarget;
    const emailInput = form.elements.email;
    const optIn = Boolean(form.elements.newsletter_opt_in?.checked);
    const btn = form.querySelector('button[type="submit"]');
    const status = $("#free-status");
    const emailVal = emailInput.value.trim();

    if (!emailVal || !emailInput.validity.valid) {
      emailInput.setAttribute("aria-invalid", "true");
      setDialogStatus(status, "Enter a valid email address, like name@example.com.", true);
      emailInput.focus();
      return;
    }

    const turnstileToken = getTurnstileToken("free", "free-turnstile");
    if (runtimeConfig.turnstileSiteKey && !turnstileToken) {
      setDialogStatus(status, "Please complete the verification check first.", true);
      return;
    }

    emailInput.removeAttribute("aria-invalid");
    setDialogStatus(status, "Preparing your free download…", false);
    freeInFlight = true;
    btn.disabled = true;

    try {
      const res = await fetch("/api/claim-free", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          product_id: activeProduct.id,
          email: emailVal,
          turnstile_token: turnstileToken || "dev-unconfigured",
          newsletter_opt_in: optIn,
          analytics: window.StoreAnalytics?.getOrderAttributionContext()
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Could not prepare your download.");
      }

      applyVerifiedEntitlement({
        product_id: data.product_id || activeProduct.id,
        product_slug: data.product_slug || activeProduct.slug,
        product_name: data.product_name || activeProduct.name,
        paid_at: data.paid_at || null,
        expires_at: data.expires_at || null,
        entitlement_status: data.entitlement_status || "active",
        max_downloads: data.max_downloads || 5,
        download_count: data.download_count || 0
      });
      sessionStorage.setItem("ar_order_receipt", JSON.stringify(data));
      window.location.href = "/success";
    } catch (err) {
      freeInFlight = false;
      btn.disabled = false;
      resetTurnstile("free");
      setDialogStatus(status, err.message || "Unable to process request.", true);
    }
  }

  function initNewsletterForm() {
    const form = $("#signup");
    if (!form) return;
    const email = form.elements.email;
    const status = $("#status");
    const send = form.querySelector("button");

    const say = (msg, err) => {
      status.textContent = msg;
      status.classList.toggle("err", Boolean(err));
      email.setAttribute("aria-invalid", Boolean(err));
    };

    email.addEventListener("input", () => say(""));

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (subscribeInFlight) return;
      if (!email.value.trim() || !email.validity.valid) {
        say("Enter a valid email address, like name@example.com.", true);
        email.focus();
        return;
      }

      const token = getTurnstileToken("newsletter", "newsletter-turnstile");
      if (runtimeConfig.turnstileSiteKey && !token) {
        say("Please complete the verification check first.", true);
        return;
      }

      say("Sending…");
      subscribeInFlight = true;
      send.disabled = true;

      try {
        const res = await fetch("/api/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            email: email.value.trim(),
            turnstile_token: token || "dev-unconfigured"
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "Subscription failed. Please try again.");
        }
        form.reset();
        resetTurnstile("newsletter");
        window.StoreAnalytics?.trackNewsletterSubscribe("footer_form");
        say(data.message || "Subscribed. Watch your inbox for the next playbook.", false);
      } catch (err) {
        resetTurnstile("newsletter");
        say(err.message || "Subscription failed.", true);
      } finally {
        subscribeInFlight = false;
        send.disabled = false;
      }
    });
  }

  function initNavigationAndModals() {
    $$("[data-social]").forEach((a) => {
      a.href = INSTAGRAM_URL;
    });

    const menu = $(".menu");
    const nav = $("#nav");
    if (menu && nav) {
      const setMenu = (open) => {
        nav.classList.toggle("open", open);
        menu.setAttribute("aria-expanded", String(open));
        menu.textContent = open ? "Close" : "Menu";
      };
      menu.addEventListener("click", () => setMenu(!nav.classList.contains("open")));
      nav.addEventListener("click", (e) => {
        if (e.target.closest("a")) setMenu(false);
      });
      addEventListener("keydown", (e) => {
        if (e.key === "Escape" && nav.classList.contains("open")) {
          setMenu(false);
          menu.focus();
        }
      });
    }

    $$("[data-open]").forEach((b) =>
      b.addEventListener("click", () => {
        document.getElementById(b.dataset.open)?.showModal();
      })
    );

    $$("[data-close-dialog]").forEach((b) =>
      b.addEventListener("click", () => {
        b.closest("dialog")?.close();
      })
    );

    $("#free-modal")?.addEventListener("close", () => {
      freeInFlight = false;
      clearTurnstileWidget("free", "free-turnstile");
      const freeForm = $("#free-form");
      const submitBtn = freeForm?.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = false;
      freeForm?.elements?.email?.removeAttribute("aria-invalid");
      setDialogStatus($("#free-status"), "", false);
    });

    $("#product-modal")?.addEventListener("close", () => {
      detailModalProduct = null;
      if (suppressProductModalHistoryReset) {
        suppressProductModalHistoryReset = false;
        return;
      }
      document.title = DEFAULT_PAGE_TITLE;
      const { requested } = getRequestedProductParam();
      if (requested && window.history && typeof window.history.pushState === "function") {
        window.history.pushState({ productModalClosed: true }, "", "/");
      }
    });

    $("#product-modal-cta")?.addEventListener("click", () => {
      const selected = detailModalProduct;
      if (!selected) return;
      closeProductDetailModal({ clearUrl: false });
      if (selected.is_free || selected.price_paise === 0) {
        window.StoreAnalytics?.trackSelectItem(selected, {
          id: "direct_product_link",
          name: "Direct Product Link",
          index: 0
        });
        openFreeModal(selected);
      } else {
        window.StoreAnalytics?.trackSelectItem(selected, {
          id: "direct_product_link",
          name: "Direct Product Link",
          index: 0
        });
        openCheckoutModal(selected);
      }
    });

    $("#product-modal-notify")?.addEventListener("click", () => {
      closeProductDetailModal({ clearUrl: true });
    });

    $("#product-modal-browse")?.addEventListener("click", () => {
      closeProductDetailModal({ clearUrl: true, scrollToCatalog: true });
    });

    window.addEventListener("popstate", () => {
      handleDirectProductRoute({ fromPopstate: true });
    });

    window.addEventListener("hashchange", () => {
      const nextToken = extractAccessTokenFromHash();
      if (nextToken) {
        redeemAccessToken(nextToken);
      }
    });

    $$("[data-free]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const freeProduct = catalogProducts.find(
          (p) => (p.is_free || p.price_paise === 0) && p.has_file
        );
        if (freeProduct) {
          window.StoreAnalytics?.trackSelectItem(freeProduct, {
            id: "hero_free_guide",
            name: "Featured Free Guide",
            index: 0
          });
          openFreeModal(freeProduct);
        } else {
          document.getElementById("packs")?.scrollIntoView({ behavior: "smooth" });
        }
      });
    });

    $("#checkout-form")?.addEventListener("submit", handleCheckoutSubmit);
    $("#free-form")?.addEventListener("submit", handleFreeSubmit);

    $("#product-modal-download")?.addEventListener("click", () => {
      if (!detailModalProduct) return;
      window.StoreAnalytics?.trackDownloadFallback({
        slug: detailModalProduct.slug || "",
        name: detailModalProduct.name || "Digital Playbook",
        channel: "product_modal"
      });
    });

    $("#open-restore-btn")?.addEventListener("click", () => {
      const dialog = $("#restore-modal");
      const form = $("#restore-form");
      const status = $("#restore-status");
      if (!dialog || !form) return;
      setDialogStatus(status, "", false);
      form.elements.email?.removeAttribute("aria-invalid");
      form.elements.order_reference?.removeAttribute("aria-invalid");
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = false;
      if (!dialog.open) dialog.showModal();
      renderTurnstileWidget("restore-turnstile", "restore", {
        dialog,
        statusSelector: "#restore-status"
      });
    });

    $("#restore-modal")?.addEventListener("close", () => {
      restoreInFlight = false;
      clearTurnstileWidget("restore", "restore-turnstile");
      const form = $("#restore-form");
      const submitBtn = form?.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = false;
      setDialogStatus($("#restore-status"), "", false);
    });

    $("#restore-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (restoreInFlight) return;
      const form = event.currentTarget;
      const emailInput = form.elements.email;
      const refInput = form.elements.order_reference;
      const status = $("#restore-status");
      const btn = form.querySelector('button[type="submit"]');
      const emailVal = emailInput?.value.trim() || "";
      const refVal = refInput?.value.trim() || "";

      if (!emailVal || !emailInput?.validity.valid) {
        emailInput?.setAttribute("aria-invalid", "true");
        setDialogStatus(status, "Enter a valid email address, like name@example.com.", true);
        emailInput?.focus();
        return;
      }
      if (!/^[A-Za-z0-9_-]{3,120}$/.test(refVal)) {
        emailInput.removeAttribute("aria-invalid");
        refInput?.setAttribute("aria-invalid", "true");
        setDialogStatus(status, "Enter a valid order or payment reference from your receipt.", true);
        refInput?.focus();
        return;
      }

      const token = getTurnstileToken("restore", "restore-turnstile");
      if (runtimeConfig.turnstileSiteKey && !token) {
        setDialogStatus(status, "Please complete the verification check first.", true);
        return;
      }

      emailInput.removeAttribute("aria-invalid");
      refInput.removeAttribute("aria-invalid");
      setDialogStatus(status, "Checking your purchase details…", false);
      restoreInFlight = true;
      if (btn) btn.disabled = true;

      try {
        const res = await fetch("/api/download?action=restore-access", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            email: emailVal,
            order_reference: refVal,
            turnstile_token: token || "dev-unconfigured"
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "Unable to verify request.");
        }
        resetTurnstile("restore");
        setDialogStatus(
          status,
          data.message ||
            "If an active purchase matches those details, a download link has been sent to your email.",
          false
        );
      } catch (err) {
        resetTurnstile("restore");
        setDialogStatus(status, err.message || "Unable to process request.", true);
      } finally {
        restoreInFlight = false;
        if (btn) btn.disabled = false;
      }
    });
  }

  function initConfig() {
    if (configPromise) return configPromise;
    configPromise = (async () => {
      try {
        const res = await fetch("/api/config", { headers: { Accept: "application/json" } });
        if (res.ok) {
          const cfg = await res.json();
          runtimeConfig = { ...runtimeConfig, ...cfg };
          configLoaded = true;
          window.StoreAnalytics?.initFromConfig(cfg);
          if (runtimeConfig.turnstileSiteKey) {
            renderTurnstileWidget("newsletter-turnstile", "newsletter", {
              statusSelector: "#status"
            });
            const freeDialog = $("#free-modal");
            if (freeDialog?.open && turnstileWidgets.free === null) {
              renderTurnstileWidget("free-turnstile", "free", {
                dialog: freeDialog,
                statusSelector: "#free-status"
              });
            }
          }
        }
      } catch {
        // Non-fatal; catalog and error messaging still work
      } finally {
        configLoaded = true;
      }
      return runtimeConfig;
    })();
    return configPromise;
  }

  document.addEventListener("DOMContentLoaded", () => {
    initRevealObserver();
    initNavigationAndModals();
    initNewsletterForm();
    initConfig();
    loadCatalog();
    initCustomerEntitlements();
  });
})();
