/* Success page runtime — pure textContent, verifies order_id server-side, initiates one-time auto-download */
(function () {
  const titleEl = document.getElementById("success-title");
  const leadEl = document.getElementById("success-lead");
  const prodEl = document.getElementById("receipt-product");
  const metaEl = document.getElementById("receipt-meta");
  const expiryEl = document.getElementById("receipt-expiry");
  const dlLink = document.getElementById("download-link");
  const viewProductLink = document.getElementById("view-product-link");
  let downloadClickBound = false;

  function setTextWithSupportEmail(targetEl, prefix, suffix) {
    if (!targetEl) return;
    targetEl.textContent = "";
    const mail = document.createElement("a");
    mail.href = "mailto:anthoraiofficial@gmail.com";
    mail.textContent = "anthoraiofficial@gmail.com";
    targetEl.append(document.createTextNode(prefix), mail, document.createTextNode(suffix));
  }

  function formatDateLabel(iso) {
    if (!iso) return "7 days from purchase";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "7 days from purchase";
    return d.toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function renderDefaultFallback() {
    titleEl.textContent = "Check your email for your download link.";
    leadEl.textContent =
      "If you completed payment on Cashfree, your private download link is sent automatically to the email address used at checkout.";
    prodEl.textContent = "Private Delivery";
    metaEl.textContent =
      "Access remains available for 7 days from verified payment. Check your spam or promotions folder if needed.";
    if (expiryEl) expiryEl.hidden = true;
    dlLink.hidden = true;
    if (viewProductLink) viewProductLink.hidden = true;
  }

  function triggerAutoDownloadOnce(orderId, downloadHref, productSlug) {
    if (!orderId || !downloadHref) return false;
    const guardKey = `ar_auto_dl_started_${orderId}`;
    try {
      if (sessionStorage.getItem(guardKey) === "1") {
        return false;
      }
      sessionStorage.setItem(guardKey, "1");
    } catch {
      return false;
    }

    setTimeout(() => {
      try {
        const temp = document.createElement("a");
        temp.href = downloadHref;
        if (productSlug) {
          temp.setAttribute("download", productSlug);
        }
        temp.rel = "noopener";
        temp.style.display = "none";
        document.body.appendChild(temp);
        temp.click();
        temp.remove();
      } catch {
        // Fallback button remains visible if browser blocks programmatic download
      }
    }, 150);

    return true;
  }

  function showExpiredState(productName, expiresAt) {
    titleEl.textContent = "Download access expired.";
    leadEl.textContent =
      "Your 7-day download access has expired. Please contact support if you need assistance.";
    prodEl.textContent = productName || "Digital Playbook";
    metaEl.textContent = expiresAt
      ? `7-day access ended on ${formatDateLabel(expiresAt)}.`
      : "Your 7-day access window has ended.";
    if (expiryEl) {
      expiryEl.textContent = "Access Expired";
      expiryEl.classList.add("is-expired");
      expiryEl.hidden = false;
    }
    dlLink.hidden = true;
  }

  function resolveDownloadHref(receipt) {
    if (receipt.download_token) {
      return `/api/download?token=${encodeURIComponent(receipt.download_token)}`;
    }
    if (receipt.download_url) {
      return receipt.download_url;
    }
    if (receipt.product_id && receipt.session_authorized) {
      return `/api/download?product_id=${encodeURIComponent(receipt.product_id)}`;
    }
    return "";
  }

  function renderReceipt(receipt, { allowAutoDownload = true } = {}) {
    prodEl.textContent = receipt.product_name || "Digital Playbook";

    if (viewProductLink && receipt.product_slug) {
      viewProductLink.href = `/products/${encodeURIComponent(receipt.product_slug)}`;
      viewProductLink.hidden = false;
    }

    const status = receipt.entitlement_status || "active";
    if (status === "expired") {
      showExpiredState(receipt.product_name, receipt.expires_at);
      return;
    }
    if (status === "revoked") {
      titleEl.textContent = "Access revoked.";
      leadEl.textContent = "Download access for this order has been revoked.";
      setTextWithSupportEmail(metaEl, "Email ", " if you believe this is an error.");
      dlLink.hidden = true;
      return;
    }

    const downloadHref = resolveDownloadHref(receipt);

    if (downloadHref) {
      const expiresLabel = formatDateLabel(receipt.expires_at);
      const maxDl = receipt.max_downloads || 5;
      dlLink.href = downloadHref;
      dlLink.textContent = "Download Now";
      dlLink.hidden = false;

      titleEl.textContent = "Payment successful!";
      const autoStarted =
        allowAutoDownload &&
        (!receipt.already_processed || receipt.session_authorized) &&
        triggerAutoDownloadOnce(receipt.order_id, downloadHref, receipt.product_slug);

      leadEl.textContent = autoStarted
        ? "Your download should start automatically. If your browser blocks it, click Download Now below."
        : "Your order is verified and ready. Click Download Now below to download your digital file.";

      const emailNote = receipt.email_sent
        ? `A purchase confirmation email with your download link was sent to ${receipt.email_masked || "your email"}.`
        : `Save or download your copy below (${receipt.email_masked || "your order"}).`;
      metaEl.textContent = `${emailNote} Valid for up to ${maxDl} downloads.`;

      if (expiryEl) {
        expiryEl.textContent = `Download access expires on ${expiresLabel}.`;
        expiryEl.classList.remove("is-expired");
        expiryEl.hidden = false;
      }

      if (!downloadClickBound) {
        downloadClickBound = true;
        dlLink.addEventListener("click", () => {
          window.StoreAnalytics?.trackDownloadFallback({
            slug: receipt.product_slug || "",
            name: receipt.product_name || "Digital Playbook",
            channel: "success_page"
          });
        });
      }
    } else {
      titleEl.textContent = "Payment confirmed.";
      leadEl.textContent =
        "Your order has been verified. Open the download link sent to your email address.";
      metaEl.textContent = `Your download link was sent to ${receipt.email_masked || "your email address"}.`;
      if (expiryEl) expiryEl.hidden = true;
      dlLink.hidden = true;
    }

    window.StoreAnalytics?.handleSuccessReceipt(receipt);
  }

  async function syncServerEntitlementStatus(receipt) {
    if (!receipt?.product_id) return;
    try {
      const res = await fetch("/api/download?action=status", {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.entitlements) ? data.entitlements : [];
      const match = list.find((e) => e.product_id === receipt.product_id);
      if (!match) return;

      if (match.entitlement_status === "expired") {
        showExpiredState(match.product_name || receipt.product_name, match.expires_at);
      } else if (match.entitlement_status === "revoked") {
        titleEl.textContent = "Access revoked.";
        leadEl.textContent = "Download access for this order has been revoked.";
        dlLink.hidden = true;
      } else if (match.entitlement_status === "exhausted") {
        titleEl.textContent = "Download limit reached.";
        leadEl.textContent =
          "Maximum download limit reached for this order. Please contact support if you need assistance.";
        dlLink.hidden = true;
      }
    } catch {
      // Keep existing receipt UI on transient network error
    }
  }

  async function verifyRedirectOrder(orderId) {
    titleEl.textContent = "Verifying payment…";
    leadEl.textContent = "Confirming your payment status directly with Cashfree.";
    prodEl.textContent = "Order Verification";
    metaEl.textContent = "Please wait a moment…";
    if (expiryEl) expiryEl.hidden = true;
    dlLink.hidden = true;

    try {
      const res = await fetch("/api/verify-payment", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ order_id: orderId })
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.status === "paid") {
        try {
          sessionStorage.setItem("ar_order_receipt", JSON.stringify(data));
        } catch {
          // Ignore storage failures in private webviews
        }
        renderReceipt(data, { allowAutoDownload: true });
        return;
      }

      if (res.ok && data.status === "pending") {
        titleEl.textContent = "Payment pending confirmation.";
        leadEl.textContent =
          "Your bank or UPI provider has not confirmed this payment yet. Once confirmed, your private download link will be emailed automatically.";
        prodEl.textContent = data.product_name || "Pending Order";
        metaEl.textContent = `Confirmation email will be sent to ${data.email_masked || "your email address"} if payment succeeds.`;
        dlLink.hidden = true;
        return;
      }

      titleEl.textContent = "Payment not completed.";
      leadEl.textContent = data.error || "This payment was not confirmed. You were not charged.";
      prodEl.textContent = "No Charge Recorded";
      setTextWithSupportEmail(metaEl, "Return to the store to try checkout again, or email ", " if you need help.");
      dlLink.hidden = true;
    } catch {
      renderDefaultFallback();
    }
  }

  let receipt = null;
  try {
    const raw = sessionStorage.getItem("ar_order_receipt");
    if (raw) receipt = JSON.parse(raw);
  } catch {
    receipt = null;
  }

  const params = new URLSearchParams(window.location.search || "");
  const queryOrderId = (params.get("order_id") || "").trim();

  if (receipt && (!queryOrderId || receipt.order_id === queryOrderId)) {
    renderReceipt(receipt, { allowAutoDownload: true });
    syncServerEntitlementStatus(receipt);
    return;
  }

  if (queryOrderId && /^[A-Za-z0-9_-]{3,80}$/.test(queryOrderId)) {
    try {
      window.history?.replaceState?.({}, "", "/success");
    } catch {
      // Ignore history errors
    }
    verifyRedirectOrder(queryOrderId);
    return;
  }

  renderDefaultFallback();
})();
