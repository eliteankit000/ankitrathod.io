/* Shared DOM, WCAG contrast, preview, upload validation, CSV, and reporting helpers for Admin Console */
(function () {
  const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
  const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const PRESET_SWATCHES = [
    { name: "Royal Blue", hex: "#233F7A" },
    { name: "Warm Sand", hex: "#D9C7A3" },
    { name: "Forest Green", hex: "#1F4033" },
    { name: "Parchment", hex: "#EDE4D0" },
    { name: "Obsidian", hex: "#171717" },
    { name: "Oxblood", hex: "#6B2D26" },
    { name: "Slate", hex: "#3B4252" },
    { name: "Espresso", hex: "#4A3F35" }
  ];

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null && text !== "") n.textContent = String(text);
    return n;
  };

  function setStatus(selector, msg, isErr) {
    const node = $(selector);
    if (!node) return;
    node.textContent = msg || "";
    node.classList.toggle("err", Boolean(isErr));
  }

  function formatInr(paise) {
    if (!Number.isFinite(paise) || paise <= 0) return "Free";
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: paise % 100 === 0 ? 0 : 2
    }).format(paise / 100);
  }

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function slugify(value) {
    return String(value || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120);
  }

  // WCAG 2.1 relative luminance & contrast ratio
  function hexToRgb(hex) {
    const clean = hex.slice(1);
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255
    ];
  }

  function relativeLuminance(hex) {
    const [r, g, b] = hexToRgb(hex).map((c) =>
      c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(hexA, hexB) {
    const l1 = relativeLuminance(hexA);
    const l2 = relativeLuminance(hexB);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function pickWcagTextColor(bgHex) {
    const light = "#F7F5F0";
    const dark = "#171717";
    return contrastRatio(bgHex, light) >= contrastRatio(bgHex, dark) ? light : dark;
  }

  let activeSavedThumbnailUrl = null;
  let pendingThumbnailObjectUrl = null;

  function revokePendingThumbnailUrl() {
    if (pendingThumbnailObjectUrl) {
      URL.revokeObjectURL(pendingThumbnailObjectUrl);
      pendingThumbnailObjectUrl = null;
    }
  }

  function setSavedThumbnailUrl(url) {
    activeSavedThumbnailUrl = url || null;
  }

  function getSavedThumbnailUrl() {
    return activeSavedThumbnailUrl;
  }

  function updateLivePreview() {
    const name = $("#prod-name").value.trim() || "Untitled Playbook";
    const category = $("#prod-category").value.trim() || "Business playbook";
    const label = $("#prod-label").value.trim() || "Business pack";
    const desc = $("#prod-desc").value.trim() || "Product description appears here.";
    const priceInr = Number($("#prod-price").value || 0);
    const bgHex = HEX_RE.test($("#prod-color-hex").value.trim())
      ? $("#prod-color-hex").value.trim().toUpperCase()
      : "#233F7A";

    const mode = $("#prod-text-mode").value;
    let textHex = $("#prod-text-hex").value.trim().toUpperCase();
    if (mode === "auto") {
      textHex = pickWcagTextColor(bgHex);
      $("#prod-text-hex").value = textHex;
      $("#prod-text-hex").readOnly = true;
    } else if (mode === "#F7F5F0" || mode === "#171717") {
      textHex = mode;
      $("#prod-text-hex").value = textHex;
      $("#prod-text-hex").readOnly = true;
    } else {
      $("#prod-text-hex").readOnly = false;
      if (!HEX_RE.test(textHex)) textHex = pickWcagTextColor(bgHex);
    }

    const ratio = contrastRatio(bgHex, textHex);
    $("#contrast-badge").textContent = `Contrast ${ratio.toFixed(1)}:1 (${ratio >= 4.5 ? "WCAG AA Pass" : "Low contrast"})`;

    const thumbBox = $("#preview-thumb-box");
    const thumbImg = $("#preview-thumb-img");
    const book = $("#preview-book");
    const selectedFile = $("#prod-thumbnail")?.files?.[0] || null;

    revokePendingThumbnailUrl();
    let previewImgUrl = activeSavedThumbnailUrl;
    if (selectedFile) {
      pendingThumbnailObjectUrl = URL.createObjectURL(selectedFile);
      previewImgUrl = pendingThumbnailObjectUrl;
    }

    if (thumbBox && thumbImg) {
      if (previewImgUrl) {
        thumbImg.src = previewImgUrl;
        thumbImg.alt = name;
        thumbImg.hidden = false;
        thumbBox.classList.add("has-image");
        if (book) book.hidden = true;
      } else {
        thumbImg.removeAttribute("src");
        thumbImg.hidden = true;
        thumbBox.classList.remove("has-image");
        if (book) book.hidden = false;
      }
    }

    book.style.setProperty("--c", bgHex);
    book.style.setProperty("--t", textHex);
    $("#preview-cover-label").textContent = label;
    $("#preview-cover-title").textContent = name.replace(/ Pack$/, "");
    $("#preview-category").textContent = category;
    $("#preview-name").textContent = name;
    $("#preview-desc").textContent = desc;
    $("#preview-price").textContent = priceInr <= 0 ? "Free" : formatInr(Math.round(priceInr * 100));

    const previewBuyBtn = $("#preview-buy-btn");
    if (previewBuyBtn) {
      const cfg = getBuyConfig();
      const selectedType = $("#prod-buy-type")?.value || cfg.DEFAULT_BUY_BUTTON_TYPE;
      const customText = $("#prod-buy-custom")?.value || "";
      previewBuyBtn.textContent = cfg.resolveBuyButtonLabel(selectedType, customText);
    }

    $$("#color-swatches .swatch").forEach((sw) => {
      sw.setAttribute("aria-pressed", String(sw.dataset.hex === bgHex));
    });
  }

  function getBuyConfig() {
    if (window.BuyButtonConfig) {
      return window.BuyButtonConfig;
    }
    return {
      DEFAULT_BUY_BUTTON_TYPE: "coffee",
      CUSTOM_BUY_BUTTON_MIN_LEN: 2,
      CUSTOM_BUY_BUTTON_MAX_LEN: 30,
      BUY_BUTTON_OPTIONS: [
        { type: "coffee", label: "☕ Buy me a coffee", isCustom: false }
      ],
      normalizeCustomBuyText: (raw) => String(raw || "").trim(),
      getCharLength: (val) => Array.from(String(val || "")).length,
      getBuyButtonOption: () => ({ type: "coffee", label: "☕ Buy me a coffee", isCustom: false }),
      validateBuyButtonSelection: () => ({ valid: true, buyButtonType: "coffee", buyButtonCustomText: null }),
      resolveBuyButtonLabel: () => "☕ Buy me a coffee"
    };
  }

  function updateCustomBuyCounter() {
    const input = $("#prod-buy-custom");
    const counter = $("#prod-buy-custom-count");
    if (!input || !counter) return;
    const cfg = getBuyConfig();
    const normalized = cfg.normalizeCustomBuyText(input.value);
    const len = cfg.getCharLength(normalized);
    counter.textContent = `${len}/${cfg.CUSTOM_BUY_BUTTON_MAX_LEN}`;
    const badLen = len > 0 && (len < cfg.CUSTOM_BUY_BUTTON_MIN_LEN || len > cfg.CUSTOM_BUY_BUTTON_MAX_LEN);
    counter.classList.toggle("err", badLen);
    input.setAttribute("aria-invalid", String(badLen));
  }

  function selectBuyButtonType(type, customText) {
    initBuyButtonSelector(false);
    const cfg = getBuyConfig();
    const option = cfg.getBuyButtonOption(type);
    const hidden = $("#prod-buy-type");
    const customWrap = $("#prod-buy-custom-wrap");
    const customInput = $("#prod-buy-custom");
    if (hidden) hidden.value = option.type;

    $$("#buy-button-selector .buy-style-btn").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.buyType === option.type));
    });

    if (customWrap) {
      customWrap.hidden = !option.isCustom;
    }
    if (customInput) {
      if (customText !== undefined) {
        customInput.value = String(customText || "");
      }
      customInput.required = Boolean(option.isCustom);
      if (!option.isCustom) {
        customInput.setAttribute("aria-invalid", "false");
      }
    }
    updateCustomBuyCounter();
    updateLivePreview();
  }

  function initBuyButtonSelector(force = true) {
    const container = $("#buy-button-selector");
    if (!container) return;
    if (!force && container.childElementCount > 0) return;

    const cfg = getBuyConfig();
    const activeType = $("#prod-buy-type")?.value || cfg.DEFAULT_BUY_BUTTON_TYPE;
    container.textContent = "";
    cfg.BUY_BUTTON_OPTIONS.forEach((opt) => {
      const btn = el("button", "btn buy-style-btn", opt.label);
      btn.type = "button";
      btn.dataset.buyType = opt.type;
      btn.setAttribute("aria-pressed", String(opt.type === activeType));
      btn.addEventListener("click", () => {
        selectBuyButtonType(opt.type);
        if (opt.isCustom) {
          $("#prod-buy-custom")?.focus();
        }
      });
      container.append(btn);
    });

    const customInput = $("#prod-buy-custom");
    if (customInput && !customInput.dataset.wired) {
      customInput.dataset.wired = "1";
      customInput.addEventListener("input", () => {
        updateCustomBuyCounter();
        updateLivePreview();
      });
    }
    updateCustomBuyCounter();
  }

  function validateBuyButtonClientSide() {
    const cfg = getBuyConfig();
    const rawType = $("#prod-buy-type")?.value || cfg.DEFAULT_BUY_BUTTON_TYPE;
    const rawCustom = $("#prod-buy-custom")?.value || "";
    return cfg.validateBuyButtonSelection(rawType, rawCustom);
  }

  function initSwatches() {
    const container = $("#color-swatches");
    container.textContent = "";
    PRESET_SWATCHES.forEach((sw) => {
      const btn = el("button", "swatch");
      btn.type = "button";
      btn.title = `${sw.name} (${sw.hex})`;
      btn.setAttribute("aria-label", `Use ${sw.name} color ${sw.hex}`);
      btn.dataset.hex = sw.hex;
      btn.style.backgroundColor = sw.hex;
      btn.addEventListener("click", () => {
        $("#prod-color-picker").value = sw.hex;
        $("#prod-color-hex").value = sw.hex;
        updateLivePreview();
      });
      container.append(btn);
    });
  }

  function resetProductForm(productCount = 0) {
    $("#product-form").reset();
    $("#prod-id").value = "";
    $("#prod-label").value = "Business pack";
    $("#prod-price").value = "499";
    $("#prod-sort").value = String((productCount + 1) * 10);
    $("#prod-color-picker").value = "#233F7A";
    $("#prod-color-hex").value = "#233F7A";
    $("#prod-text-mode").value = "auto";
    $("#prod-status").value = "draft";
    $("#product-form-heading").textContent = "Create Product";
    $("#current-file-info").textContent = "";
    if ($("#prod-thumbnail")) $("#prod-thumbnail").value = "";
    setSavedThumbnailUrl(null);
    if ($("#current-thumbnail-info")) {
      $("#current-thumbnail-info").textContent = "Using generated book cover fallback.";
    }
    if ($("#remove-thumbnail-btn")) {
      $("#remove-thumbnail-btn").hidden = true;
    }
    setStatus("#product-form-status", "", false);
    selectBuyButtonType(getBuyConfig().DEFAULT_BUY_BUTTON_TYPE, "");
  }

  function populateProductForm(prod) {
    $("#prod-id").value = prod.id;
    $("#prod-name").value = prod.name;
    $("#prod-slug").value = prod.slug;
    $("#prod-category").value = prod.category;
    $("#prod-label").value = prod.label_text;
    $("#prod-desc").value = prod.description;
    $("#prod-price").value = String(Math.round((prod.price_paise || 0) / 100));
    $("#prod-sort").value = String(prod.sort_order ?? 0);
    $("#prod-color-picker").value = prod.color;
    $("#prod-color-hex").value = prod.color;
    $("#prod-text-mode").value =
      prod.text_color === "#F7F5F0" || prod.text_color === "#171717" ? prod.text_color : "custom";
    $("#prod-text-hex").value = prod.text_color;
    $("#prod-status").value = prod.status;
    $("#prod-file").value = "";
    if ($("#prod-thumbnail")) $("#prod-thumbnail").value = "";

    const fileRow = Array.isArray(prod.product_files) ? prod.product_files[0] : prod.product_files;
    $("#current-file-info").textContent = fileRow
      ? `Attached: ${fileRow.original_name} (${formatBytes(fileRow.size_bytes)})`
      : "No file attached yet.";

    setSavedThumbnailUrl(prod.thumbnail_url || null);
    if ($("#current-thumbnail-info")) {
      $("#current-thumbnail-info").textContent = prod.thumbnail_url
        ? "Custom thumbnail attached."
        : "Using generated book cover fallback.";
    }
    if ($("#remove-thumbnail-btn")) {
      $("#remove-thumbnail-btn").hidden = !prod.thumbnail_url;
    }

    $("#product-form-heading").textContent = `Edit: ${prod.name}`;
    setStatus("#product-form-status", "", false);
    selectBuyButtonType(
      prod.buy_button_type || getBuyConfig().DEFAULT_BUY_BUTTON_TYPE,
      prod.buy_button_custom_text || ""
    );
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function validateThumbnailClientSide(file, maxMb = 5) {
    const maxBytes = maxMb * 1024 * 1024;
    const lower = file.name.toLowerCase();
    const isJpg = lower.endsWith(".jpg") || lower.endsWith(".jpeg");
    const isPng = lower.endsWith(".png");
    const isWebp = lower.endsWith(".webp");

    if (!isJpg && !isPng && !isWebp) {
      throw new Error("Thumbnail must be a .jpg, .png, or .webp image.");
    }
    if (file.size <= 0 || file.size > maxBytes) {
      throw new Error(`Thumbnail must be between 1 byte and ${maxMb} MB.`);
    }

    const allowedMimes = isJpg
      ? ["image/jpeg", "image/jpg"]
      : isPng
      ? ["image/png"]
      : ["image/webp"];
    const fallbackMime = isJpg ? "image/jpeg" : isPng ? "image/png" : "image/webp";
    const mime = (file.type || fallbackMime).toLowerCase();
    if (!allowedMimes.includes(mime)) {
      throw new Error(`Invalid thumbnail MIME type (${mime}).`);
    }

    const headBuf = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const matchesJpg =
      isJpg && headBuf.length >= 3 && headBuf[0] === 0xff && headBuf[1] === 0xd8 && headBuf[2] === 0xff;
    const matchesPng =
      isPng &&
      headBuf.length >= 8 &&
      headBuf[0] === 0x89 &&
      headBuf[1] === 0x50 &&
      headBuf[2] === 0x4e &&
      headBuf[3] === 0x47 &&
      headBuf[4] === 0x0d &&
      headBuf[5] === 0x0a &&
      headBuf[6] === 0x1a &&
      headBuf[7] === 0x0a;
    const matchesWebp =
      isWebp &&
      headBuf.length >= 12 &&
      headBuf[0] === 0x52 &&
      headBuf[1] === 0x49 &&
      headBuf[2] === 0x46 &&
      headBuf[3] === 0x46 &&
      headBuf[8] === 0x57 &&
      headBuf[9] === 0x45 &&
      headBuf[10] === 0x42 &&
      headBuf[11] === 0x50;

    if (!matchesJpg && !matchesPng && !matchesWebp) {
      throw new Error("Thumbnail file signature does not match a valid JPG, PNG, or WebP image.");
    }

    return fallbackMime;
  }

  async function validateFileClientSide(file, maxUploadMb = 100) {
    const maxBytes = maxUploadMb * 1024 * 1024;
    const lower = file.name.toLowerCase();
    const isPdf = lower.endsWith(".pdf");
    const isZip = lower.endsWith(".zip");

    if (!isPdf && !isZip) {
      throw new Error("Only .pdf and .zip files are allowed.");
    }
    if (file.size <= 0 || file.size > maxBytes) {
      throw new Error(`File must be between 1 byte and ${maxUploadMb} MB.`);
    }

    const allowedMimes = isPdf
      ? ["application/pdf"]
      : ["application/zip", "application/x-zip-compressed"];
    const mime = file.type || (isPdf ? "application/pdf" : "application/zip");
    if (!allowedMimes.includes(mime)) {
      throw new Error(`Invalid file MIME type (${mime}).`);
    }

    const headBuf = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const matchesPdf =
      isPdf &&
      headBuf.length >= 5 &&
      headBuf[0] === 0x25 &&
      headBuf[1] === 0x50 &&
      headBuf[2] === 0x44 &&
      headBuf[3] === 0x46 &&
      headBuf[4] === 0x2d;
    const matchesZip =
      isZip &&
      headBuf.length >= 4 &&
      headBuf[0] === 0x50 &&
      headBuf[1] === 0x4b &&
      ((headBuf[2] === 0x03 && headBuf[3] === 0x04) ||
        (headBuf[2] === 0x05 && headBuf[3] === 0x06) ||
        (headBuf[2] === 0x07 && headBuf[3] === 0x08));

    if (!matchesPdf && !matchesZip) {
      throw new Error("File signature (magic bytes) does not match a valid PDF or ZIP file.");
    }

    return mime;
  }

  async function loadDashboard(apiAdmin) {
    const data = await apiAdmin("GET", "summary");
    const s = data.stats || {};
    $("#stat-orders").textContent = String(s.total_paid_orders ?? 0);
    $("#stat-revenue").textContent = formatInr(s.total_revenue_paise || 0);
    $("#stat-published").textContent = String(s.published_products ?? 0);
    $("#stat-subs").textContent = String(s.active_subscribers ?? 0);
    $("#stat-downloads").textContent = String(s.total_downloads ?? 0);

    const tbody = $("#dashboard-orders-body");
    tbody.textContent = "";
    (data.orders || []).slice(0, 15).forEach((ord) => {
      const ent = Array.isArray(ord.entitlements) ? ord.entitlements[0] : ord.entitlements;
      const tr = el("tr");
      tr.append(
        el("td", "", new Date(ord.created_at).toLocaleDateString("en-IN")),
        el("td", "", ord.email),
        el("td", "", ord.products?.name || "—"),
        el("td", "", formatInr(ord.amount_paise)),
        el("td", "", ord.status),
        el("td", "", ent ? `${ent.download_count}/${ent.max_downloads}` : "—")
      );
      tbody.append(tr);
    });
  }

  async function runOrderAction(apiAdmin, action, payload) {
    setStatus("#orders-status", "Processing…", false);
    try {
      const res = await apiAdmin("POST", action, payload);
      await loadOrders(apiAdmin, $("#order-search-input").value.trim());
      if (action === "resend-link") {
        setStatus(
          "#orders-status",
          res.email_sent
            ? "Fresh download link emailed to customer."
            : "Token rotated (email provider unconfigured).",
          false
        );
      } else {
        setStatus("#orders-status", "Order updated.", false);
      }
    } catch (err) {
      setStatus("#orders-status", err.message, true);
    }
  }

  async function loadOrders(apiAdmin, searchEmail = "") {
    setStatus("#orders-status", "Loading orders…", false);
    try {
      const data = await apiAdmin("GET", "orders", undefined, searchEmail ? { q: searchEmail } : {});
      const tbody = $("#orders-table-body");
      tbody.textContent = "";

      (data.orders || []).forEach((ord) => {
        const ent = Array.isArray(ord.entitlements) ? ord.entitlements[0] : ord.entitlements;
        const tr = el("tr");

        const statusBadge = el(
          "span",
          `badge ${ord.status === "paid" ? "ok" : ord.status === "refunded" ? "warn" : ""}`,
          ord.status
        );
        const statusTd = el("td");
        statusTd.append(statusBadge);

        const entText = ent
          ? `${ent.download_count}/${ent.max_downloads} · Exp ${new Date(ent.expires_at).toLocaleDateString("en-IN")}${ent.revoked ? " · REVOKED" : ""}`
          : "None";

        const actTd = el("td");
        const grp = el("div", "action-group");
        if (ord.status === "paid" && ent) {
          const resendBtn = el("button", "btn ghost btn-sm", "Resend");
          resendBtn.type = "button";
          resendBtn.addEventListener("click", () =>
            runOrderAction(apiAdmin, "resend-link", { order_id: ord.id })
          );

          const extendBtn = el("button", "btn ghost btn-sm", "+7d/+3");
          extendBtn.type = "button";
          extendBtn.addEventListener("click", () =>
            runOrderAction(apiAdmin, "extend-entitlement", {
              order_id: ord.id,
              extra_days: 7,
              extra_downloads: 3
            })
          );

          const revokeBtn = el("button", "btn ghost btn-sm", "Revoke");
          revokeBtn.type = "button";
          revokeBtn.addEventListener("click", () =>
            runOrderAction(apiAdmin, "revoke-entitlement", { order_id: ord.id })
          );

          const refundBtn = el("button", "btn ghost btn-sm", "Mark Refund");
          refundBtn.type = "button";
          refundBtn.addEventListener("click", () => {
            if (window.confirm(`Mark ${ord.email}'s order as refunded and revoke download access?`)) {
              runOrderAction(apiAdmin, "mark-refund", { order_id: ord.id });
            }
          });

          grp.append(resendBtn, extendBtn, revokeBtn, refundBtn);
        }
        actTd.append(grp);

        tr.append(
          el("td", "", new Date(ord.created_at).toLocaleDateString("en-IN")),
          el("td", "", ord.email),
          el("td", "", ord.products?.name || "—"),
          el("td", "", formatInr(ord.amount_paise)),
          statusTd,
          el("td", "", entText),
          actTd
        );
        tbody.append(tr);
      });
      setStatus("#orders-status", "", false);
    } catch (err) {
      setStatus("#orders-status", err.message, true);
    }
  }

  async function loadSubscribers(apiAdmin) {
    const data = await apiAdmin("GET", "subscribers");
    const subscribers = data.subscribers || [];
    const tbody = $("#subs-table-body");
    tbody.textContent = "";
    subscribers.forEach((s) => {
      const tr = el("tr");
      tr.append(
        el("td", "", s.email),
        el("td", "", s.source),
        el("td", "", new Date(s.consented_at).toLocaleDateString("en-IN")),
        el("td", "", s.unsubscribed_at ? "Unsubscribed" : "Active")
      );
      tbody.append(tr);
    });
    return subscribers;
  }

  function escapeCsvCell(raw) {
    let val = String(raw ?? "");
    if (/^[=+\-@\t\r]/.test(val)) {
      val = "'" + val;
    }
    if (/[",\n\r]/.test(val)) {
      return `"${val.replace(/"/g, '""')}"`;
    }
    return val;
  }

  function exportSubscribersCsv(subscribers) {
    const header = ["email", "source", "consented_at", "unsubscribed_at"];
    const lines = [header.join(",")];
    (subscribers || []).forEach((s) => {
      lines.push(
        [s.email, s.source, s.consented_at, s.unsubscribed_at || ""].map(escapeCsvCell).join(",")
      );
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subscribers-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function loadAuditLog(apiAdmin) {
    const data = await apiAdmin("GET", "audit-log");
    const tbody = $("#audit-table-body");
    tbody.textContent = "";
    (data.entries || []).forEach((entry) => {
      const tr = el("tr");
      tr.append(
        el("td", "", new Date(entry.created_at).toLocaleString("en-IN")),
        el("td", "", entry.action),
        el("td", "", entry.entity),
        el("td", "", entry.entity_id),
        el("td", "", JSON.stringify(entry.metadata || {}))
      );
      tbody.append(tr);
    });
  }

  window.AdminHelpers = Object.freeze({
    HEX_RE,
    SLUG_RE,
    $,
    $$,
    el,
    setStatus,
    formatInr,
    formatBytes,
    slugify,
    setSavedThumbnailUrl,
    getSavedThumbnailUrl,
    updateLivePreview,
    initSwatches,
    initBuyButtonSelector,
    selectBuyButtonType,
    validateBuyButtonClientSide,
    resetProductForm,
    populateProductForm,
    validateFileClientSide,
    validateThumbnailClientSide,
    loadDashboard,
    loadOrders,
    loadSubscribers,
    exportSubscribersCsv,
    loadAuditLog
  });
})();
