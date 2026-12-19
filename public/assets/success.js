/* Success page runtime — pure textContent, reads sessionStorage receipt or verifies order_id server-side */
(function () {
  const titleEl = document.getElementById("success-title");
  const leadEl = document.getElementById("success-lead");
  const prodEl = document.getElementById("receipt-product");
  const metaEl = document.getElementById("receipt-meta");
  const dlLink = document.getElementById("download-link");

  function renderDefaultFallback() {
    titleEl.textContent = "Check your email for your download link.";
    leadEl.textContent =
      "If you completed payment on Cashfree, your private download link is sent automatically to the email address used at checkout.";
    prodEl.textContent = "Private Delivery";
    metaEl.textContent =
      "Links remain valid for 7 days (up to 5 downloads). Check your spam or promotions folder if needed.";
    dlLink.hidden = true;
  }

  function renderReceipt(receipt) {
    prodEl.textContent = receipt.product_name || "Digital Playbook";

    if (receipt.download_token) {
      const expiresLabel = receipt.expires_at
        ? new Date(receipt.expires_at).toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric"
          })
        : "7 days";
      const maxDl = receipt.max_downloads || 5;
      dlLink.href = `/api/download?token=${encodeURIComponent(receipt.download_token)}`;
      dlLink.hidden = false;

      const emailNote = receipt.email_sent
        ? `A copy was also emailed to ${receipt.email_masked || "your email"}.`
        : `Bookmark or download now (${receipt.email_masked || "your order"}).`;
      metaEl.textContent = `${emailNote} Valid for up to ${maxDl} downloads until ${expiresLabel}.`;

      dlLink.addEventListener("click", () => {
        window.StoreAnalytics?.trackDownloadFallback({
          slug: receipt.product_slug || "",
          name: receipt.product_name || "Digital Playbook",
          channel: "success_page"
        });
      });
    } else {
      titleEl.textContent = "Payment confirmed.";
      leadEl.textContent = "Your order has been verified and confirmed.";
      metaEl.textContent = `Your download link was sent to ${receipt.email_masked || "your email address"}.`;
      dlLink.hidden = true;
    }

    window.StoreAnalytics?.handleSuccessReceipt(receipt);
  }

  async function verifyRedirectOrder(orderId) {
    titleEl.textContent = "Verifying payment…";
    leadEl.textContent = "Confirming your payment status directly with Cashfree.";
    prodEl.textContent = "Order Verification";
    metaEl.textContent = "Please wait a moment…";
    dlLink.hidden = true;

    try {
      const res = await fetch("/api/verify-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ order_id: orderId })
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.status === "paid") {
        titleEl.textContent = "Your file is ready.";
        leadEl.textContent =
          "Thank you for your order. Use the private button below to download your digital playbook.";
        try {
          sessionStorage.setItem("ar_order_receipt", JSON.stringify(data));
        } catch {
          // Ignore storage failures in private webviews
        }
        renderReceipt(data);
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
      metaEl.textContent = "Return to the store to try checkout again, or contact support if you need help.";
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
    renderReceipt(receipt);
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
