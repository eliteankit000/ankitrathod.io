/* Success page runtime — pure textContent, reads short-lived receipt from sessionStorage */
(function () {
  const titleEl = document.getElementById("success-title");
  const leadEl = document.getElementById("success-lead");
  const prodEl = document.getElementById("receipt-product");
  const metaEl = document.getElementById("receipt-meta");
  const dlLink = document.getElementById("download-link");

  let receipt = null;
  try {
    const raw = sessionStorage.getItem("ar_order_receipt");
    if (raw) receipt = JSON.parse(raw);
  } catch {
    receipt = null;
  }

  if (!receipt) {
    titleEl.textContent = "Check your email for your download link.";
    leadEl.textContent =
      "If you completed payment on Razorpay, your private download link is sent automatically to the email address used at checkout.";
    prodEl.textContent = "Private Delivery";
    metaEl.textContent =
      "Links remain valid for 7 days (up to 5 downloads). Check your spam or promotions folder if needed.";
    dlLink.hidden = true;
    return;
  }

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
})();
