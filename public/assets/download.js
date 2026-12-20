/* Download helper page — verifies token server-side from URL hash (#token=...) without referrer leakage */
(function () {
  const heading = document.getElementById("dl-heading");
  const desc = document.getElementById("dl-desc");
  const btn = document.getElementById("dl-btn");
  const productBtn = document.getElementById("dl-product-btn");
  const note = document.getElementById("dl-note");

  let token = "";
  if (window.location.hash) {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    token = hashParams.get("token") || "";
  }
  if (!token && window.location.search) {
    const queryParams = new URLSearchParams(window.location.search);
    token = queryParams.get("token") || "";
  }

  try {
    if (window.location.hash || window.location.search) {
      window.history?.replaceState?.({}, "", "/download");
    }
  } catch {
    // Ignore history errors
  }

  function setTextWithSupportEmail(targetEl, prefix, suffix) {
    if (!targetEl) return;
    targetEl.textContent = "";
    const mail = document.createElement("a");
    mail.href = "mailto:anthoraiofficial@gmail.com";
    mail.textContent = "anthoraiofficial@gmail.com";
    targetEl.append(document.createTextNode(prefix), mail, document.createTextNode(suffix));
  }

  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    heading.textContent = "Download link required.";
    desc.textContent = "Open the private download link from your purchase confirmation email or order confirmation page.";
    btn.hidden = true;
    setTextWithSupportEmail(note, "If your link has expired or you lost access, email ", " with your order reference.");
    return;
  }

  async function redeemAndPrepare() {
    try {
      const res = await fetch("/api/download?action=redeem", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ token })
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.ok && data.entitlement) {
        const ent = data.entitlement;
        const expText = ent.expires_at
          ? new Date(ent.expires_at).toLocaleString("en-IN", {
              day: "numeric",
              month: "short",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit"
            })
          : "7 days from purchase";

        heading.textContent = ent.product_name || "Download your file.";
        desc.textContent = `Access verified. Download access remains active until ${expText}.`;
        btn.href = `/api/download?product_id=${encodeURIComponent(ent.product_id)}`;
        btn.hidden = false;
        btn.addEventListener("click", () => {
          window.StoreAnalytics?.trackDownloadFallback({
            slug: ent.product_slug || "",
            name: ent.product_name || "Digital Playbook",
            channel: "download_page"
          });
        });

        if (productBtn && ent.product_slug) {
          productBtn.href = `/products/${encodeURIComponent(ent.product_slug)}`;
          productBtn.hidden = false;
        }
        note.textContent = `Up to ${ent.max_downloads || 5} downloads allowed during your 7-day access window.`;
        return;
      }

      if (data.entitlement_status === "expired") {
        heading.textContent = "Download access expired.";
        desc.textContent = "Your 7-day download access has expired. Please contact support if you need assistance.";
        btn.hidden = true;
        setTextWithSupportEmail(note, "Email ", " or visit our Contact page with your checkout email and order reference for help.");
        return;
      }

      heading.textContent = "Download unavailable.";
      desc.textContent = data.error || "This download link is invalid or unavailable.";
      btn.hidden = true;
      note.textContent = "Check your latest confirmation email or contact support with your order reference.";
    } catch {
      heading.textContent = "Verification error.";
      desc.textContent = "Could not verify your download link right now. Please try again shortly.";
      btn.hidden = true;
    }
  }

  redeemAndPrepare();
})();
