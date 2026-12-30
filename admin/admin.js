/* Store Admin Console — Supabase Auth (TOTP MFA aal2), RLS CRUD, and server-verified uploads */
(function () {
  const {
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
  } = window.AdminHelpers;

  let supabaseClient = null;
  let config = { supabaseUrl: "", supabaseAnonKey: "", maxUploadMb: 100 };
  let currentSession = null;
  let currentProducts = [];
  let currentSubscribers = [];
  let pendingEnrollFactorId = null;
  let inactivityTimer = null;
  const deletingProductIds = new Set();
  const SESSION_IDLE_MS = 60 * 60 * 1000;

  async function apiAdmin(method, action, body, queryParams = {}) {
    if (!currentSession?.access_token) {
      throw new Error("Session expired. Please sign in again.");
    }
    const qs = new URLSearchParams({ action, ...queryParams });
    const opts = {
      method,
      headers: {
        Authorization: `Bearer ${currentSession.access_token}`,
        Accept: "application/json"
      }
    };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`/api/admin?${qs.toString()}`, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      const msg = data.error || "Your admin session timed out. Please sign in again.";
      if (/owner verification/i.test(msg)) {
        window.location.replace("/admin");
        const err = new Error(msg);
        err.handled = true;
        throw err;
      }
      await handleSignOut(msg);
      const err = new Error(msg);
      err.handled = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(data.error || "Admin request failed.");
    }
    return data;
  }

  function resetIdleTimer() {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    if (!currentSession) return;
    inactivityTimer = setTimeout(() => {
      handleSignOut("Signed out after 60 minutes of inactivity.");
    }, SESSION_IDLE_MS);
  }

  function showView(viewId) {
    $("#view-login").hidden = viewId !== "login";
    $("#view-mfa").hidden = viewId !== "mfa";
    $("#view-console").hidden = viewId !== "console";
    $("#signout-btn").hidden = viewId === "login";
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  async function handleSignOut(message = "") {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    currentSession = null;
    pendingEnrollFactorId = null;
    $("#admin-user-badge").textContent = "";
    try {
      await supabaseClient?.auth.signOut();
    } catch {
      // ignore signout error
    }
    showView("login");
    setStatus("#global-banner", message, Boolean(message));
  }

  async function evaluateAuthState() {
    const { data: sessionRes } = await supabaseClient.auth.getSession();
    const session = sessionRes?.session;
    if (!session) {
      currentSession = null;
      showView("login");
      return;
    }
    currentSession = session;
    $("#admin-user-badge").textContent = session.user?.email || "";

    const { data: aalData, error: aalErr } =
      await supabaseClient.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalErr) {
      await handleSignOut("Unable to verify MFA status.");
      return;
    }

    if (aalData.currentLevel !== "aal2") {
      await prepareMfaScreen();
      showView("mfa");
      $("#mfa-code")?.focus();
      return;
    }

    try {
      await loadDashboard(apiAdmin);
      await loadProducts();
      showView("console");
      resetIdleTimer();
      setStatus("#global-banner", "", false);
    } catch (err) {
      if (err?.handled) return;
      const msg =
        err?.message === "Access denied."
          ? "Access denied: this user is not in public.admins yet. Run the SQL step to insert your user into public.admins, then sign in again."
          : err?.message || "Access denied.";
      await handleSignOut(msg);
    }
  }

  async function prepareMfaScreen() {
    setStatus("#mfa-status", "", false);
    $("#mfa-enroll-box").hidden = true;
    $("#mfa-code").value = "";
    pendingEnrollFactorId = null;

    const { data: factorsData, error } = await supabaseClient.auth.mfa.listFactors();
    if (error) {
      setStatus("#mfa-status", "Could not load authenticator factors.", true);
      return;
    }

    const verifiedTotp = (factorsData?.totp || []).find((f) => f.status === "verified");
    if (verifiedTotp) {
      $("#mfa-heading").textContent = "Enter Authenticator Code";
      pendingEnrollFactorId = verifiedTotp.id;
      return;
    }

    // Remove any unverified stale factors before enrolling
    for (const stale of factorsData?.all || []) {
      if (stale.status !== "verified") {
        await supabaseClient.auth.mfa.unenroll({ factorId: stale.id }).catch(() => {});
      }
    }

    let { data: enrolled, error: enrollErr } = await supabaseClient.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "Ankit Store Admin"
    });
    if (enrollErr && /already exists|friendly name/i.test(enrollErr.message || "")) {
      ({ data: enrolled, error: enrollErr } = await supabaseClient.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: `Ankit Store Admin ${Date.now().toString(36).slice(-4)}`
      }));
    }
    if (enrollErr || !enrolled) {
      setStatus("#mfa-status", enrollErr?.message || "MFA enrollment failed.", true);
      return;
    }

    pendingEnrollFactorId = enrolled.id;
    $("#mfa-heading").textContent = "Set Up Authenticator (Required)";
    const rawQr = enrolled.totp.qr_code || "";
    $("#mfa-qr-img").src = rawQr.startsWith("data:")
      ? rawQr
      : `data:image/svg+xml;utf-8,${encodeURIComponent(rawQr)}`;
    $("#mfa-secret-code").textContent = enrolled.totp.secret;
    $("#mfa-enroll-box").hidden = false;
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const email = form.elements.email.value.trim();
    const password = form.elements.password.value;
    if (!email || !password) {
      setStatus("#login-status", "Enter both email and password.", true);
      return;
    }
    setStatus("#login-status", "Signing in…", false);
    const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) {
      let msg = "Invalid credentials or account disabled.";
      if (
        error.name === "AuthRetryableFetchError" ||
        error.status === 0 ||
        (Number(error.status) >= 500) ||
        /failed to fetch|network|fetch failed|timeout/i.test(error.message || "")
      ) {
        msg = "Cannot reach Supabase authentication service. Check that your Supabase project is active and reachable.";
      } else if (error.code === "email_not_confirmed" || /not confirmed/i.test(error.message || "")) {
        msg = "Email address is not confirmed. In Supabase Authentication -> Users, confirm the admin user first.";
      } else if (error.status === 429 || error.code === "over_request_rate_limit") {
        msg = "Too many login attempts. Please wait a minute and try again.";
      }
      setStatus("#login-status", msg, true);
      return;
    }
    form.reset();
    setStatus("#login-status", "", false);
    await evaluateAuthState();
  }

  async function handleMfaSubmit(e) {
    e.preventDefault();
    const code = $("#mfa-code").value.replace(/\s+/g, "");
    if (!/^[0-9]{6}$/.test(code) || !pendingEnrollFactorId) {
      setStatus("#mfa-status", "Enter a valid 6-digit code from your authenticator app.", true);
      return;
    }
    setStatus("#mfa-status", "Verifying code…", false);
    const { error } = await supabaseClient.auth.mfa.challengeAndVerify({
      factorId: pendingEnrollFactorId,
      code
    });
    if (error) {
      const isFetchErr =
        error.name === "AuthRetryableFetchError" ||
        error.status === 0 ||
        Number(error.status) >= 500 ||
        /failed to fetch|network|fetch failed|timeout/i.test(error.message || "");
      setStatus(
        "#mfa-status",
        isFetchErr
          ? "Cannot reach Supabase authentication service. Check that your Supabase project is active."
          : "Incorrect or expired TOTP code.",
        true
      );
      return;
    }
    const { data: sessionData } = await supabaseClient.auth.getSession();
    currentSession = sessionData?.session || null;
    await evaluateAuthState();
  }

  async function writeClientAudit(action, entity, entityId, metadata = {}) {
    await supabaseClient.from("audit_log").insert({
      actor: currentSession.user.id,
      action,
      entity,
      entity_id: String(entityId),
      metadata
    });
  }

  async function handleSaveProduct(e) {
    e.preventDefault();
    const id = $("#prod-id").value.trim();
    const name = $("#prod-name").value.trim();
    const slug = $("#prod-slug").value.trim();
    const category = $("#prod-category").value.trim();
    const labelText = $("#prod-label").value.trim();
    const description = $("#prod-desc").value.trim();
    const priceInr = Number($("#prod-price").value);
    const sortOrder = Number.parseInt($("#prod-sort").value || "0", 10);
    const color = $("#prod-color-hex").value.trim().toUpperCase();
    const textColor = $("#prod-text-hex").value.trim().toUpperCase();
    const status = $("#prod-status").value;
    const file = $("#prod-file").files[0] || null;
    const thumbFile = $("#prod-thumbnail")?.files?.[0] || null;

    if (!name || !category || !description || !labelText) {
      setStatus("#product-form-status", "All product fields are required.", true);
      return;
    }
    if (!SLUG_RE.test(slug)) {
      setStatus("#product-form-status", "Slug must use lowercase letters, numbers, and hyphens only.", true);
      return;
    }
    if (!HEX_RE.test(color) || !HEX_RE.test(textColor)) {
      setStatus("#product-form-status", "Colors must be valid 6-digit hex values like #233F7A.", true);
      return;
    }
    if (!Number.isFinite(priceInr) || priceInr < 0) {
      setStatus("#product-form-status", "Price must be 0 or greater.", true);
      return;
    }

    const buyBtnCheck = validateBuyButtonClientSide();
    if (!buyBtnCheck.valid) {
      setStatus("#product-form-status", buyBtnCheck.error, true);
      if ($("#prod-buy-type")?.value === "custom") {
        $("#prod-buy-custom")?.setAttribute("aria-invalid", "true");
        $("#prod-buy-custom")?.focus();
      }
      return;
    }
    $("#prod-buy-custom")?.setAttribute("aria-invalid", "false");

    const saveBtn = $("#save-product-btn");
    saveBtn.disabled = true;

    try {
      let validatedMime = null;
      if (file) {
        setStatus("#product-form-status", "Validating file signature…", false);
        validatedMime = await validateFileClientSide(file, config.maxUploadMb || 100);
      }

      let validatedThumbMime = null;
      if (thumbFile) {
        setStatus("#product-form-status", "Validating thumbnail image…", false);
        validatedThumbMime = await validateThumbnailClientSide(thumbFile, 5);
      }

      const existing = id ? currentProducts.find((p) => p.id === id) : null;
      const existingFile = existing
        ? Array.isArray(existing.product_files)
          ? existing.product_files[0]
          : existing.product_files
        : null;

      if (status === "published" && !file && !existingFile) {
        throw new Error("Upload a PDF or ZIP file before publishing this product.");
      }

      setStatus("#product-form-status", "Saving product metadata…", false);
      const savePayload = {
        name,
        slug,
        category,
        label_text: labelText,
        description,
        price_paise: Math.round(priceInr * 100),
        currency: "INR",
        color,
        text_color: textColor,
        status,
        sort_order: Number.isFinite(sortOrder) ? sortOrder : 0,
        buy_button_type: buyBtnCheck.buyButtonType,
        buy_button_custom_text: buyBtnCheck.buyButtonCustomText,
        has_pending_file: Boolean(file)
      };
      if (id) {
        savePayload.id = id;
      }

      const savedRes = await apiAdmin("POST", "save-product", savePayload);
      const productId = id || savedRes?.product?.id;
      if (!productId) {
        throw new Error("Server did not return a saved product ID.");
      }

      if (file) {
        setStatus("#product-form-status", "Preparing secure upload…", false);
        const prep = await apiAdmin("POST", "prepare-upload", {
          product_id: productId,
          original_name: file.name,
          mime_type: validatedMime,
          size_bytes: file.size
        });

        setStatus("#product-form-status", "Uploading encrypted private file…", false);
        const { error: uploadErr } = await supabaseClient.storage
          .from("product-files")
          .uploadToSignedUrl(prep.storage_path, prep.token, file, {
            contentType: validatedMime,
            upsert: false
          });
        if (uploadErr) throw uploadErr;

        setStatus("#product-form-status", "Verifying file magic bytes on server…", false);
        await apiAdmin("POST", "finalize-upload", {
          product_id: productId,
          storage_path: prep.storage_path,
          original_name: file.name,
          mime_type: validatedMime,
          size_bytes: file.size
        });
      }

      if (thumbFile) {
        setStatus("#product-form-status", "Preparing thumbnail upload…", false);
        const prepThumb = await apiAdmin("POST", "prepare-thumbnail", {
          product_id: productId,
          original_name: thumbFile.name,
          mime_type: validatedThumbMime,
          size_bytes: thumbFile.size
        });

        setStatus("#product-form-status", "Uploading custom thumbnail…", false);
        const { error: thumbUploadErr } = await supabaseClient.storage
          .from("product-covers")
          .uploadToSignedUrl(prepThumb.storage_path, prepThumb.token, thumbFile, {
            contentType: validatedThumbMime,
            upsert: false
          });
        if (thumbUploadErr) throw thumbUploadErr;

        setStatus("#product-form-status", "Verifying thumbnail image on server…", false);
        await apiAdmin("POST", "finalize-thumbnail", {
          product_id: productId,
          storage_path: prepThumb.storage_path,
          original_name: thumbFile.name,
          mime_type: validatedThumbMime,
          size_bytes: thumbFile.size
        });
      }

      await loadProducts();
      resetProductForm(currentProducts.length);
      setStatus("#product-form-status", "Product saved successfully.", false);
    } catch (err) {
      if (!err?.handled) {
        setStatus("#product-form-status", err.message || "Failed to save product.", true);
      }
    } finally {
      saveBtn.disabled = false;
    }
  }

  function buildAdminThumbnailUrl(thumbnailPath) {
    if (!thumbnailPath || !config.supabaseUrl) return null;
    const base = String(config.supabaseUrl).replace(/\/+$/, "");
    return `${base}/storage/v1/object/public/product-covers/${encodeURIComponent(thumbnailPath)}`;
  }

  async function handleRemoveThumbnail() {
    const productId = $("#prod-id").value.trim();
    if (!productId || !getSavedThumbnailUrl()) {
      if ($("#prod-thumbnail")) $("#prod-thumbnail").value = "";
      updateLivePreview();
      return;
    }
    const btn = $("#remove-thumbnail-btn");
    if (btn) btn.disabled = true;
    setStatus("#product-form-status", "Removing custom thumbnail…", false);
    try {
      await apiAdmin("POST", "remove-thumbnail", { product_id: productId });
      if ($("#prod-thumbnail")) $("#prod-thumbnail").value = "";
      setSavedThumbnailUrl(null);
      if ($("#current-thumbnail-info")) {
        $("#current-thumbnail-info").textContent = "Using generated book cover fallback.";
      }
      if (btn) btn.hidden = true;
      updateLivePreview();
      await loadProducts();
      setStatus("#product-form-status", "Custom thumbnail removed.", false);
    } catch (err) {
      if (!err?.handled) {
        setStatus("#product-form-status", err.message || "Could not remove thumbnail.", true);
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function loadProducts() {
    let { data, error } = await supabaseClient
      .from("products")
      .select(
        "id, slug, name, category, description, label_text, price_paise, color, text_color, status, sort_order, thumbnail_path, buy_button_type, buy_button_custom_text, product_files(id, original_name, size_bytes)"
      )
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });

    if (error && /buy_button_type|buy_button_custom_text/i.test(error.message || "")) {
      ({ data, error } = await supabaseClient
        .from("products")
        .select(
          "id, slug, name, category, description, label_text, price_paise, color, text_color, status, sort_order, thumbnail_path, product_files(id, original_name, size_bytes)"
        )
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true }));
    }

    if (error && /thumbnail_path/i.test(error.message || "")) {
      ({ data, error } = await supabaseClient
        .from("products")
        .select(
          "id, slug, name, category, description, label_text, price_paise, color, text_color, status, sort_order, product_files(id, original_name, size_bytes)"
        )
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true }));
    }

    if (error) throw error;
    currentProducts = (data || []).map((p) => ({
      ...p,
      thumbnail_url: buildAdminThumbnailUrl(p.thumbnail_path)
    }));
    const tbody = $("#products-table-body");
    tbody.textContent = "";

    currentProducts.forEach((p, idx) => {
      const fileRow = Array.isArray(p.product_files) ? p.product_files[0] : p.product_files;
      const tr = el("tr");

      const orderTd = el("td");
      const orderGroup = el("div", "action-group");
      const upBtn = el("button", "btn ghost btn-sm", "↑");
      upBtn.type = "button";
      upBtn.disabled = idx === 0;
      upBtn.setAttribute("aria-label", `Move ${p.name} up`);
      upBtn.addEventListener("click", () => swapOrder(idx, idx - 1));
      const downBtn = el("button", "btn ghost btn-sm", "↓");
      downBtn.type = "button";
      downBtn.disabled = idx === currentProducts.length - 1;
      downBtn.setAttribute("aria-label", `Move ${p.name} down`);
      downBtn.addEventListener("click", () => swapOrder(idx, idx + 1));
      orderGroup.append(el("span", "", String(p.sort_order)), upBtn, downBtn);
      orderTd.append(orderGroup);

      const titleTd = el("td");
      titleTd.append(
        el("strong", "", p.name),
        el("div", "sm-note", `${p.category} · ${p.thumbnail_url ? "Custom thumbnail" : "Book cover"}`)
      );

      const fileTd = el("td", "", fileRow ? `${fileRow.original_name} (${formatBytes(fileRow.size_bytes)})` : "None");

      const statusTd = el("td");
      const badgeCls = p.status === "published" ? "ok" : p.status === "archived" ? "warn" : "";
      const badge = el("span", `badge ${badgeCls}`.trim(), p.status);
      statusTd.append(badge);

      const actTd = el("td");
      const actGroup = el("div", "action-group");
      const editBtn = el("button", "btn ghost btn-sm", "Edit");
      editBtn.type = "button";
      editBtn.addEventListener("click", () => populateProductForm(p));

      const toggleLabel =
        p.status === "published"
          ? "Unpublish"
          : p.status === "archived"
          ? "Restore Draft"
          : "Publish";
      const toggleBtn = el("button", "btn ghost btn-sm", toggleLabel);
      toggleBtn.type = "button";
      toggleBtn.addEventListener("click", () => toggleProductStatus(p, Boolean(fileRow)));

      const delBtn = el(
        "button",
        "btn ghost btn-sm",
        p.status === "archived" ? "Archived" : deletingProductIds.has(p.id) ? "Deleting…" : "Delete"
      );
      delBtn.type = "button";
      if (p.status === "archived") {
        delBtn.disabled = true;
        delBtn.title = "Archived products remain stored for order and download history.";
      } else {
        delBtn.disabled = deletingProductIds.has(p.id);
        delBtn.addEventListener("click", () => deleteProduct(p, delBtn));
      }

      const copyBtn = el("button", "btn ghost btn-sm", "Copy Link");
      copyBtn.type = "button";
      copyBtn.setAttribute("aria-label", `Copy link for ${p.name}`);
      copyBtn.addEventListener("click", () => copyProductLink(p, copyBtn));

      actGroup.append(copyBtn, editBtn, toggleBtn, delBtn);
      actTd.append(actGroup);

      tr.append(orderTd, titleTd, el("td", "", formatInr(p.price_paise)), fileTd, statusTd, actTd);
      tbody.append(tr);
    });
  }

  async function swapOrder(idxA, idxB) {
    const a = currentProducts[idxA];
    const b = currentProducts[idxB];
    if (!a || !b) return;
    const orderA = a.sort_order === b.sort_order ? idxA : a.sort_order;
    const orderB = a.sort_order === b.sort_order ? idxB : b.sort_order;

    const { error: errA } = await supabaseClient.from("products").update({ sort_order: orderB }).eq("id", a.id);
    const { error: errB } = await supabaseClient.from("products").update({ sort_order: orderA }).eq("id", b.id);
    if (errA || errB) {
      setStatus("#global-banner", (errA || errB).message || "Failed to reorder products.", true);
      return;
    }
    await writeClientAudit("reorder_products", "product", a.id, { swapped_with: b.id });
    await loadProducts();
  }

  async function toggleProductStatus(prod, hasFile) {
    const nextStatus = prod.status === "published" ? "draft" : prod.status === "archived" ? "draft" : "published";
    if (nextStatus === "published" && !hasFile) {
      const msg = `Upload a PDF or ZIP before publishing "${prod.name}".`;
      setStatus("#products-status", msg, true);
      setStatus("#global-banner", msg, true);
      return;
    }
    const updates = { status: nextStatus };
    if (prod.status === "archived") {
      updates.archived_at = null;
    }
    const { error } = await supabaseClient
      .from("products")
      .update(updates)
      .eq("id", prod.id);
    if (error) {
      setStatus("#products-status", error.message, true);
      setStatus("#global-banner", error.message, true);
      return;
    }
    await writeClientAudit("toggle_publish", "product", prod.id, { status: nextStatus });
    await loadProducts();
    const okMsg =
      prod.status === "archived"
        ? `Restored "${prod.name}" to Draft.`
        : `Updated "${prod.name}" status to ${nextStatus}.`;
    setStatus("#products-status", okMsg, false);
    setStatus("#global-banner", okMsg, false);
  }

  function getCanonicalProductUrl(prod) {
    const slug = String(prod?.slug || "").trim();
    if (!slug || !SLUG_RE.test(slug)) {
      return null;
    }
    const configured = String(config.siteUrl || "").trim().replace(/\/+$/, "");
    const hasHttpsSiteUrl =
      /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/i.test(configured) &&
      !/^https:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(configured);
    const currentOrigin =
      typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
    const isProdOrigin =
      /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/i.test(currentOrigin) &&
      !/^https:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(currentOrigin);

    const baseUrl = hasHttpsSiteUrl
      ? configured
      : isProdOrigin
      ? currentOrigin
      : "https://ankitrathodio.us.ci";

    return `${baseUrl}/products/${encodeURIComponent(slug)}`;
  }

  async function copyTextToClipboard(text) {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function" &&
      window.isSecureContext
    ) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } finally {
      ta.remove();
    }
    if (!copied) {
      throw new Error("Clipboard permission unavailable.");
    }
  }

  async function copyProductLink(prod, triggerBtn = null) {
    const shareUrl = getCanonicalProductUrl(prod);
    if (!shareUrl) {
      const msg = `Cannot generate link: "${prod?.name || "Product"}" has an invalid URL slug.`;
      setStatus("#products-status", msg, true);
      setStatus("#global-banner", msg, true);
      return;
    }
    try {
      await copyTextToClipboard(shareUrl);
      if (triggerBtn) {
        if (triggerBtn._copyTimer) clearTimeout(triggerBtn._copyTimer);
        triggerBtn.textContent = "Copied!";
        triggerBtn._copyTimer = setTimeout(() => {
          triggerBtn.textContent = "Copy Link";
        }, 1600);
      }
      const statusMsg =
        prod.status === "published"
          ? `Product link copied! (${shareUrl})`
          : `Product link copied! Note: "${prod.name}" is ${prod.status}, so customers cannot open it until published.`;
      setStatus("#products-status", statusMsg, false);
      setStatus("#global-banner", statusMsg, false);
    } catch {
      const errMsg = `Could not access clipboard. Copy this link manually: ${shareUrl}`;
      setStatus("#products-status", errMsg, true);
      setStatus("#global-banner", errMsg, true);
    }
  }

  async function deleteProduct(prod, triggerBtn = null) {
    if (deletingProductIds.has(prod.id)) return;
    if (
      !window.confirm(
        `Delete "${prod.name}"?\n\nUnused products are deleted permanently. Products with orders or customer entitlements are safely archived instead so purchase history and downloads remain intact.`
      )
    ) {
      return;
    }

    deletingProductIds.add(prod.id);
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "Deleting…";
    }
    setStatus("#products-status", `Deleting "${prod.name}"…`, false);
    setStatus("#global-banner", `Deleting "${prod.name}"…`, false);

    try {
      const result = await apiAdmin("POST", "delete-product", { product_id: prod.id });
      if (result?.deleted && $("#prod-id").value.trim() === prod.id) {
        resetProductForm(Math.max(0, currentProducts.length - 1));
      }
      await loadProducts();
      await loadDashboard(apiAdmin).catch(() => {});
      const msg =
        result?.message ||
        (result?.archived
          ? `Archived "${prod.name}" (orders & customer access preserved).`
          : `Deleted "${prod.name}".`);
      setStatus("#products-status", msg, false);
      setStatus("#global-banner", msg, false);
    } catch (err) {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = "Delete";
      }
      if (!err?.handled) {
        const errMsg = err?.message || "Failed to delete product.";
        setStatus("#products-status", errMsg, true);
        setStatus("#global-banner", errMsg, true);
      }
    } finally {
      deletingProductIds.delete(prod.id);
    }
  }

  function switchTab(tabName) {
    $$(".tab-btn").forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    $$(".tab-panel").forEach((panel) => {
      panel.hidden = panel.id !== `tab-${tabName}`;
    });

    if (tabName === "dashboard") loadDashboard(apiAdmin).catch(() => {});
    if (tabName === "products") loadProducts().catch(() => {});
    if (tabName === "orders") loadOrders(apiAdmin, $("#order-search-input").value.trim()).catch(() => {});
    if (tabName === "subscribers") {
      loadSubscribers(apiAdmin)
        .then((rows) => {
          currentSubscribers = rows;
        })
        .catch(() => {});
    }
    if (tabName === "audit") loadAuditLog(apiAdmin).catch(() => {});
  }

  async function init() {
    try {
      const res = await fetch("/api/config", { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error("Failed to load runtime config.");
      config = await res.json();
      $("#max-upload-label").textContent = String(config.maxUploadMb || 100);

      if (!config.supabaseUrl || !config.supabaseAnonKey) {
        setStatus(
          "#global-banner",
          "Supabase configuration is incomplete. Check SUPABASE_URL and SUPABASE_ANON_KEY.",
          true
        );
        return;
      }

      supabaseClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false
        }
      });

      initSwatches();
      initBuyButtonSelector();
      updateLivePreview();

      $("#login-form").addEventListener("submit", handleLoginSubmit);
      $("#mfa-form").addEventListener("submit", handleMfaSubmit);
      $("#mfa-cancel-btn").addEventListener("click", () => handleSignOut());
      $("#signout-btn").addEventListener("click", () => handleSignOut("Signed out."));

      $$(".tab-btn").forEach((btn) =>
        btn.addEventListener("click", () => switchTab(btn.dataset.tab))
      );

      $("#refresh-dashboard-btn").addEventListener("click", () => loadDashboard(apiAdmin));
      $("#refresh-products-btn").addEventListener("click", () => loadProducts());
      $("#refresh-subs-btn").addEventListener("click", () =>
        loadSubscribers(apiAdmin).then((rows) => {
          currentSubscribers = rows;
        })
      );
      $("#refresh-audit-btn").addEventListener("click", () => loadAuditLog(apiAdmin));
      $("#export-csv-btn").addEventListener("click", () => exportSubscribersCsv(currentSubscribers));

      $("#order-search-form").addEventListener("submit", (e) => {
        e.preventDefault();
        loadOrders(apiAdmin, $("#order-search-input").value.trim());
      });

      $("#prod-name").addEventListener("input", () => {
        if (!$("#prod-id").value) {
          $("#prod-slug").value = slugify($("#prod-name").value);
        }
        updateLivePreview();
      });
      ["#prod-category", "#prod-label", "#prod-desc", "#prod-price"].forEach((sel) => {
        $(sel).addEventListener("input", updateLivePreview);
      });
      $("#prod-color-picker").addEventListener("input", (e) => {
        $("#prod-color-hex").value = e.target.value.toUpperCase();
        updateLivePreview();
      });
      $("#prod-color-hex").addEventListener("input", (e) => {
        const v = e.target.value.trim();
        if (HEX_RE.test(v)) $("#prod-color-picker").value = v;
        updateLivePreview();
      });
      $("#prod-text-mode").addEventListener("change", updateLivePreview);
      $("#prod-text-hex").addEventListener("input", updateLivePreview);
      $("#prod-thumbnail")?.addEventListener("change", async (e) => {
        const chosen = e.currentTarget.files?.[0] || null;
        if (chosen) {
          try {
            await validateThumbnailClientSide(chosen, 5);
            setStatus("#product-form-status", "", false);
          } catch (err) {
            e.currentTarget.value = "";
            setStatus("#product-form-status", err.message, true);
          }
        }
        updateLivePreview();
      });
      $("#remove-thumbnail-btn")?.addEventListener("click", handleRemoveThumbnail);

      $("#reset-product-form-btn").addEventListener("click", () =>
        resetProductForm(currentProducts.length)
      );
      $("#product-form").addEventListener("submit", handleSaveProduct);

      ["click", "keydown"].forEach((ev) =>
        document.addEventListener(ev, resetIdleTimer, { passive: true })
      );

      await evaluateAuthState();
    } catch (err) {
      setStatus("#global-banner", err.message || "Admin initialization error.", true);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
