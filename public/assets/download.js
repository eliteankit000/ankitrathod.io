/* Download helper page — reads token from URL hash fragment (#token=...) so tokens avoid referrer leakage */
(function () {
  const heading = document.getElementById("dl-heading");
  const desc = document.getElementById("dl-desc");
  const btn = document.getElementById("dl-btn");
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

  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    heading.textContent = "Download link required.";
    desc.textContent = "Open the private download link from your purchase confirmation email or order confirmation page.";
    btn.hidden = true;
    note.textContent = "If your link has expired or you lost access, contact support with your order ID.";
    return;
  }

  btn.href = `/api/download?token=${encodeURIComponent(token)}`;
  btn.hidden = false;
  btn.addEventListener("click", () => {
    window.StoreAnalytics?.trackDownloadFallback({
      slug: "",
      name: "Digital Playbook",
      channel: "download_page"
    });
  });
  note.textContent = "Do not share this URL. Each click opens a single-use 60-second download session.";
})();
