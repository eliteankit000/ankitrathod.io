/* Storefront runtime — pure DOM/textContent, zero innerHTML, strict CSP compliant */
(function () {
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
    razorpayKeyId: "",
    turnstileSiteKey: ""
  };
  let catalogProducts = [];
  let activeProduct = null;
  let turnstileWidgets = {
    newsletter: null,
    free: null
  };
  let turnstileLoaderPromise = null;
  let razorpayLoaderPromise = null;
  let revealObserver = null;
  let catalogImpressionObserver = null;
  let catalogListTracked = false;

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

  function loadExternalScript(src, globalCheck) {
    if (globalCheck()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error("Script failed to load.")), {
          once: true
        });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.defer = true;
      script.crossOrigin = "anonymous";
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Could not load verification/checkout service."));
      document.head.appendChild(script);
    });
  }

  function ensureRazorpayLoaded() {
    if (!razorpayLoaderPromise) {
      razorpayLoaderPromise = loadExternalScript(
        "https://checkout.razorpay.com/v1/checkout.js",
        () => typeof window.Razorpay === "function"
      ).catch((err) => {
        razorpayLoaderPromise = null;
        throw err;
      });
    }
    return razorpayLoaderPromise;
  }

  function ensureTurnstileLoaded() {
    if (!runtimeConfig.turnstileSiteKey) {
      return Promise.resolve(false);
    }
    if (!turnstileLoaderPromise) {
      turnstileLoaderPromise = loadExternalScript(
        "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
        () => Boolean(window.turnstile)
      )
        .then(() => true)
        .catch(() => {
          turnstileLoaderPromise = null;
          return false;
        });
    }
    return turnstileLoaderPromise;
  }

  async function renderTurnstileWidget(slotId, keyName) {
    const slot = document.getElementById(slotId);
    if (!slot || !runtimeConfig.turnstileSiteKey) return;
    const ready = await ensureTurnstileLoaded();
    if (!ready || !window.turnstile) return;
    if (turnstileWidgets[keyName] !== null) {
      try {
        window.turnstile.reset(turnstileWidgets[keyName]);
        return;
      } catch {
        slot.textContent = "";
      }
    }
    turnstileWidgets[keyName] = window.turnstile.render(slot, {
      sitekey: runtimeConfig.turnstileSiteKey,
      theme: "light"
    });
  }

  function getTurnstileToken(keyName, slotId) {
    if (window.turnstile && turnstileWidgets[keyName] !== null) {
      return window.turnstile.getResponse(turnstileWidgets[keyName]) || "";
    }
    const slot = document.getElementById(slotId);
    const input = slot?.querySelector('input[name="cf-turnstile-response"]');
    return input ? input.value : "";
  }

  function resetTurnstile(keyName) {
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

  function buildProductCard(product, index = 0) {
    const card = el("article", "card reveal");
    const plinth = el("div", "plinth");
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
    plinth.append(book);

    const body = el("div", "body");
    body.append(
      el("p", "label", product.category || "Business playbook"),
      el("h3", "", product.name),
      el("p", "", product.description)
    );

    const buy = el("div", "buy");
    const readyForDelivery = Boolean(product.has_file);

    if (!readyForDelivery) {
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
      const btn = el("button", "btn", "Buy now");
      btn.type = "button";
      btn.setAttribute("aria-label", `Buy ${product.name} for ${priceStr}`);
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

  async function loadCatalog() {
    const grid = $("#products");
    if (!grid) return;
    renderCatalogState("Loading playbooks…", "Fetching published guides and packs.", false);

    try {
      const res = await fetch("/api/products", { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error("Failed to fetch catalog.");
      const data = await res.json();
      catalogProducts = Array.isArray(data.products) ? data.products : [];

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
        grid.append(buildProductCard(p, idx));
      });
      grid.classList.toggle("four", catalogProducts.length === 4);
      observeReveals(grid);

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
    title.textContent = product.name;
    setDialogStatus(status, "", false);
    form.elements.email.removeAttribute("aria-invalid");
    dialog.showModal();
    window.StoreAnalytics?.trackViewItem(product);
    renderTurnstileWidget("free-turnstile", "free");
  }

  async function handleCheckoutSubmit(event) {
    event.preventDefault();
    if (!activeProduct) return;

    const form = event.currentTarget;
    const emailInput = form.elements.email;
    const btn = form.querySelector('button[type="submit"]');
    const status = $("#checkout-status");
    const emailVal = emailInput.value.trim();

    if (!emailVal || !emailInput.validity.valid) {
      emailInput.setAttribute("aria-invalid", "true");
      setDialogStatus(status, "Enter a valid email address, like name@example.com.", true);
      emailInput.focus();
      return;
    }

    emailInput.removeAttribute("aria-invalid");
    setDialogStatus(status, "Preparing secure checkout…", false);
    btn.disabled = true;
    window.StoreAnalytics?.trackBeginCheckout(activeProduct);

    try {
      await ensureRazorpayLoaded();

      const orderRes = await fetch("/api/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          product_id: activeProduct.id,
          email: emailVal,
          analytics: window.StoreAnalytics?.getOrderAttributionContext()
        })
      });
      const orderData = await orderRes.json().catch(() => ({}));
      if (!orderRes.ok) {
        throw new Error(orderData.error || "Could not start checkout.");
      }

      const dialog = $("#checkout-modal");
      dialog.close();

      const rzp = new window.Razorpay({
        key: orderData.key_id || runtimeConfig.razorpayKeyId,
        amount: orderData.amount_paise,
        currency: orderData.currency || "INR",
        name: "Ankit Rathod",
        description: orderData.product_name || activeProduct.name,
        order_id: orderData.razorpay_order_id,
        prefill: { email: emailVal },
        theme: { color: "#171717" },
        modal: {
          ondismiss: () => {
            btn.disabled = false;
            dialog.showModal();
            setDialogStatus(status, "Checkout closed. You were not charged.", true);
            window.StoreAnalytics?.trackDiagnostic("checkout_abandoned", activeProduct, {
              stage: "razorpay_modal"
            });
          }
        },
        handler: async (paymentResp) => {
          dialog.showModal();
          setDialogStatus(status, "Verifying payment with Razorpay…", false);
          try {
            const verifyRes = await fetch("/api/verify-payment", {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify({
                razorpay_order_id: paymentResp.razorpay_order_id,
                razorpay_payment_id: paymentResp.razorpay_payment_id,
                razorpay_signature: paymentResp.razorpay_signature
              })
            });
            const verifyData = await verifyRes.json().catch(() => ({}));
            if (!verifyRes.ok) {
              throw new Error(verifyData.error || "Payment verification failed.");
            }
            sessionStorage.setItem("ar_order_receipt", JSON.stringify(verifyData));
            window.location.href = "/success";
          } catch (err) {
            btn.disabled = false;
            setDialogStatus(
              status,
              err.message || "Payment recorded. Check your email for your download link.",
              true
            );
          }
        }
      });

      rzp.on("payment.failed", (resp) => {
        btn.disabled = false;
        dialog.showModal();
        setDialogStatus(
          status,
          resp?.error?.description || "Payment failed. Please try another method.",
          true
        );
        window.StoreAnalytics?.trackDiagnostic("payment_failed", activeProduct, {
          error_code: String(resp?.error?.code || "payment_failed").slice(0, 40)
        });
      });

      rzp.open();
      window.StoreAnalytics?.trackDiagnostic("razorpay_opened", activeProduct);
    } catch (err) {
      btn.disabled = false;
      setDialogStatus(status, err.message || "Checkout could not be initialized.", true);
    }
  }

  async function handleFreeSubmit(event) {
    event.preventDefault();
    if (!activeProduct) return;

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
    btn.disabled = true;

    try {
      const res = await fetch("/api/claim-free", {
        method: "POST",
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

      sessionStorage.setItem("ar_order_receipt", JSON.stringify(data));
      window.location.href = "/success";
    } catch (err) {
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
  }

  async function initConfig() {
    try {
      const res = await fetch("/api/config", { headers: { Accept: "application/json" } });
      if (res.ok) {
        const cfg = await res.json();
        runtimeConfig = { ...runtimeConfig, ...cfg };
        window.StoreAnalytics?.initFromConfig(cfg);
        if (runtimeConfig.turnstileSiteKey) {
          renderTurnstileWidget("newsletter-turnstile", "newsletter");
        }
      }
    } catch {
      // Non-fatal; catalog and error messaging still work
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    initRevealObserver();
    initNavigationAndModals();
    initNewsletterForm();
    initConfig();
    loadCatalog();
  });
})();
