
    // Returns true when a modelTemplate value should be treated as an external URL
    function looksLikeUrl(val) {
      return /^https?:\/\//i.test(val) || val.includes(".");
    }
    // Ensures a URL-like value has a protocol prefix
    function normalizeTemplateUrl(val) {
      return /^https?:\/\//i.test(val) ? val : "https://" + val;
    }

    // ----------------------------
    // Resume analysis cache
    // ----------------------------
    let resumeAnalysisCache = null;   // parsed JSON from analyzeResume (debug mode only)
    let lastAnalysisData    = null;   // always set after analysis — used for palette rendering
    let resumeAnalysisPending   = false; // true while request in flight
    let _resumeAnalysisRunId    = 0;    // incremented on each new call; polling loop checks for staleness
    let _analysisCountdownTimer = null; // single shared timer — cleared synchronously on each new run

    // The countdown that currently owns a status line, held as a DEADLINE rather than a
    // tick count. Both halves of that matter. A hidden tab's setInterval is throttled —
    // Chrome drops to one callback per minute once a page has been hidden five minutes —
    // so a counter decremented once per tick falls ~60x behind the wall clock, which is
    // what made a running generation look stalled. And the form tab IS hidden for the
    // whole wait: page-4 submit opens the editor in a new tab, so the countdown the user
    // actually reads is the copy the editor renders from this deadline.
    // Keyed by status-line id, not a single global: two lines can be counting down at
    // once (a re-uploaded resume re-analyzing while a braid run is in flight), and each
    // interval must only ever repaint its own line.
    const activeCountdowns = new Map();  // statusId -> { statusId, label, deadlineAt, color }

    // ----------------------------
    // Generation state
    // ----------------------------
    let generationResult    = null;  // data object when done
    let generationError     = null;  // error message on failure
    let generationInProgress = false;

    // Job Ad Extraction (triggered on page 2 Next, parallel with resume analysis wait)
    let jobAdResult      = null;   // {job_ad: {...}} when done
    let jobAdInProgress  = false;
    let jobAdErrorDetail = null;
    let page2Submitted   = false;  // set true when user presses Next on page 2

    // Bridge Profile & Design (triggered on Colors Next — legacy path)
    let bridgeResult      = null;   // {bridge_json, model} when done
    let bridgeInProgress  = false;

    // Braid (single-pass layout clone + content substitution — replaces bridge+render for options 1 & 2)
    let braidInProgress = false;
    // How long the client waits for a braid job, and the countdown it shows — one
    // constant so the two cannot drift apart again. 15 min is the Netlify
    // background-function ceiling and what doGenerateWebsite() already allows itself.
    const BRAID_MAX_WAIT_MS = 900000;
    let mastheadImageInProgress = false;
    let mastheadImageResult = null;
    let mastheadImageError = null;
    let autoMastheadImageTriggered = false;
    let mastheadImageTicker = null;       // interval handle for the generating countdown
    let mastheadImageStartTimestamp = null; // when masthead image generation started
    let mastheadWaitTicker = null;        // interval handle for braidStatus while waiting for image
    const MASTHEAD_IMAGE_TIMEOUT_SEC = 360;

    function mastheadImageRemainingSeconds(timeoutSec = MASTHEAD_IMAGE_TIMEOUT_SEC) {
      const start = Number(mastheadImageStartTimestamp) || Date.now();
      const remainingMs = (start + timeoutSec * 1000) - Date.now();
      return Math.max(0, Math.ceil(remainingMs / 1000));
    }

    function mastheadImageProgressMessage(timeoutSec = MASTHEAD_IMAGE_TIMEOUT_SEC) {
      const remaining = mastheadImageRemainingSeconds(timeoutSec);
      return remaining > 0
        ? `Masthead image still generating in background… ${remaining}s remaining`
        : "Masthead image still generating in background… finalizing";
    }

    // Slot-fill (fast Cheerio path against annotated.html)
    let slotFillInProgress = false;
    let userHasCustomizedColors = false;  // true only when user manually edits a color input
    let suppressPage4Invalidation = false;

    // Epoch counters — increment to abort any in-flight poll loop for that task
    let _jobAdRunId      = 0;
    let _braidRunId      = 0;
    let _slotFillRunId   = 0;
    let _mastheadImageRunId = 0;
    let _bridgeRunId     = 0;
    let _generationRunId = 0;

    // Set true when the braid/generate pipeline is first triggered; enables auto-restart
    // after upstream inputs change on pages 1–4.
    let page3Submitted = false;  // set when page 3 Next fires in braid mode
    let page4Submitted = false;  // set when page 4 Next fires in slot-fill/design-options mode
    let editorRerunRequest = null; // { kind, requestedAt } from editor quick actions
    let editorRerunInProgress = false;

    function tracePortfolioPipeline(stage, details = {}) {
      try {
        const trace = window._debugPortfolioPipeline || { events: [] };
        trace.last = {
          stage,
          at: new Date().toISOString(),
          details,
          state: {
            generationInProgress,
            slotFillInProgress,
            braidInProgress,
            page4Submitted,
            activePage: typeof activePageId === "function" ? activePageId() : "",
            templateMode: extractedTemplateCache?.templateMode || "",
            templateInputKind: extractedTemplateCache?.templateInputKind || "",
            templateHtmlLength: (extractedTemplateCache?.templateHtml || "").length,
            hasGenerationHtml: !!generationResult?.site_html,
            generationHtmlLength: (generationResult?.site_html || "").length,
          }
        };
        trace.events = [...(trace.events || []), trace.last].slice(-80);
        window._debugPortfolioPipeline = trace;
        try { localStorage.setItem("portfolio_debug_pipeline", JSON.stringify(trace)); } catch {}
      } catch {}
    }

    // ----------------------------
    // Auth / tier helpers
    // ----------------------------
    function currentUserId() { return window.getSupabaseUser?.()?.id || null; }
    function isPaidUser() {
      const tier = window.getSupabaseMembership?.()?.tier;
      return tier === "graduate" || tier === "prime";
    }
    const ANON_CREDIT_LIMIT = 3;
    const ANON_CREDITS_KEY  = "anon_credits_used";

    function getAnonCreditsUsed() {
      return parseInt(localStorage.getItem(ANON_CREDITS_KEY) || "0", 10);
    }
    function incrementAnonCredits() {
      localStorage.setItem(ANON_CREDITS_KEY, String(getAnonCreditsUsed() + 1));
    }
    function onCreditUsed(condition = true) {
      if (!condition) return;
      if (!currentUserId()) incrementAnonCredits();
      window.refreshMembershipDisplay?.();
    }

    function showAnonCreditPrompt() {
      if (typeof openAuthModal === "function") {
        openAuthModal();
        const msgEl = document.getElementById("authMsg");
        if (msgEl) {
          msgEl.className = "authMsg";
          msgEl.style.color = "#f5a623";
          msgEl.textContent = `You've used all ${ANON_CREDIT_LIMIT} free credits. Sign in or create an account to keep going.`;
        }
      } else {
        showUpgradePrompt({ tier: "free", used: getAnonCreditsUsed(), limit: ANON_CREDIT_LIMIT, anon: true });
      }
    }

    function cachePreviewHtml(html) {
      const value = String(html || "");
      window.__portfolioPreviewHtml = value;
      try {
        localStorage.setItem("portfolio_preview_html", value);
      } catch (err) {
        try { localStorage.removeItem("portfolio_preview_html"); } catch {}
        console.warn("Could not persist portfolio_preview_html to localStorage:", err?.message || err);
      }
    }

    function cachePage4Colors(colors) {
      const value = colors && typeof colors === "object" ? { ...colors } : null;
      window.__portfolioPage4Colors = value;
      try {
        localStorage.setItem("portfolio_page4_colors", JSON.stringify(value));
      } catch (err) {
        try { localStorage.removeItem("portfolio_page4_colors"); } catch {}
        console.warn("Could not persist portfolio_page4_colors to localStorage:", err?.message || err);
      }
    }

    function cacheImageGenerationContext(context) {
      const value = context && typeof context === "object" ? JSON.parse(JSON.stringify(context)) : null;
      window.__portfolioImageGenerationContext = value;
      try {
        localStorage.setItem("portfolio_image_generation_context", JSON.stringify(value));
      } catch (err) {
        try { localStorage.removeItem("portfolio_image_generation_context"); } catch {}
        console.warn("Could not persist portfolio_image_generation_context to localStorage:", err?.message || err);
      }
    }

    function hasCreditsRemaining() {
      if (!currentUserId()) {
        return getAnonCreditsUsed() < ANON_CREDIT_LIMIT;
      }
      const m = window.getSupabaseMembership?.();
      if (!m) return true; // not loaded yet — don't block
      if (m.credits_limit === -1) return true; // unlimited
      return (m.credits_used ?? 0) < (m.credits_limit ?? 0);
    }

    // Pre-flight gate: shows the right upgrade prompt and returns false if blocked.
    // Use this instead of bare hasCreditsRemaining() so auth'd users also get the popup.
    function requireCredits(cost = 1) {
      if (!currentUserId()) {
        if (getAnonCreditsUsed() >= ANON_CREDIT_LIMIT) { showAnonCreditPrompt(); return false; }
        return true;
      }
      const m = window.getSupabaseMembership?.();
      if (!m) return true; // membership not yet loaded — let server enforce
      if (m.credits_limit === -1) return true; // unlimited
      const remaining = (m.credits_limit ?? 0) - (m.credits_used ?? 0);
      if (remaining < cost) {
        showUpgradePrompt({ tier: m.tier, used: m.credits_used ?? 0, limit: m.credits_limit ?? 0 });
        return false;
      }
      return true;
    }

    // Called by the auth script in index.html whenever login state changes
    window.onAuthStateUpdated = function() {
      // When signing in, clear only the anonymous-path "No credits remaining" message
      // from the resume slot — it no longer applies now that the account is loaded.
      // "Credit limit reached" messages are left intact as they may still be accurate.
      if (currentUserId()) {
        const resumeEl = document.getElementById("resumeAnalysisStatus");
        if (resumeEl && /no credits remaining/i.test(resumeEl.textContent)) {
          setResumeAnalysisStatus("");
        }
      }
      updateSubmitReadiness();
      applyTierGating();
    };

    // Maps the user's CURRENT tier → which Stripe tier to upgrade them to
    const UPGRADE_TIER_KEY = {
      free:     "graduate",
      graduate: "prime",
    };

    // Graduated unit prices for graduate: index 0 = unit 1, index 4 = unit 5, 6+ = $2.95
    const PREMIUM_UNIT_PRICES = [19, 11, 7, 5, 4];
    const PREMIUM_UNIT_PRICE_EXTRA = 2.95;

    function calcPremiumTotal(qty) {
      let total = 0;
      for (let i = 0; i < qty; i++) {
        total += i < PREMIUM_UNIT_PRICES.length ? PREMIUM_UNIT_PRICES[i] : PREMIUM_UNIT_PRICE_EXTRA;
      }
      return total;
    }

    window.updateUnitPrice = function() {
      const qty = Math.max(1, parseInt(document.getElementById("unitQty")?.value || "1", 10));
      const total = calcPremiumTotal(qty);
      const display = document.getElementById("unitPriceDisplay");
      if (display) display.textContent = `= $${total.toFixed(2)} total`;
    };

    // A quota stop is not a retryable failure, so it gets its own message rather than the
    // generic "Generation failed". Written to generatingWebsiteStatus because that bar is
    // always present on the colours page and is never cleared by the dispatcher —
    // braidStatus is, so a message left only there can be wiped before it is read.
    function setQuotaStatus(data) {
      const used = Number.isFinite(+data?.used) ? +data.used : null;
      const limit = Number.isFinite(+data?.limit) ? +data.limit : null;
      const counts = used !== null && limit !== null ? ` (${used}/${limit})` : "";
      const tier = data?.tier ? ` on the ${data.tier} plan` : "";
      setHeaderStatus(
        "generatingWebsiteStatus",
        `⚠ Credit limit reached${counts}${tier} — generation stopped.`,
        "rgba(251,171,156,.9)"
      );
    }

    function showUpgradePrompt(data) {
      clearInterval(typeof renderCountdown !== "undefined" ? renderCountdown : null);
      generationInProgress = false;
      setApplyBtnState(true);
      setHeaderStatus("generatingWebsiteStatus", "Credit limit reached.", "rgba(251,171,156,.9)");

      const tier = data.tier || window.getSupabaseMembership?.()?.tier || "free";
      const used  = data.used  ?? "?";
      const limit = data.limit ?? "?";

      const nextTier = tier === "free" ? "graduate" : "prime";
      // No prices here. These read "Graduate (from $19/unit)" and "Prime ($99)" while the
      // real figures were $7 and $12 — a copy of the price list that nothing kept in step,
      // which is the same drift that has produced three wrong-price bugs in this codebase.
      // The upgrade page states the price; this sentence only needs to name the plan.
      const tierLabels = { graduate: "Graduate", prime: "Prime" };

      const prompt      = document.getElementById("upgradePrompt");

      // #upgradePrompt exists in NO page in this repo — every lookup below is null-guarded,
      // so this function ran start to finish and showed the user nothing. They hit the credit
      // limit, saw one line of red text, and had no way forward: a dead end at the exact
      // moment they wanted to pay. Indistinguishable, in the data, from losing interest.
      //
      // Rather than reintroduce the markup on every page, use the upgrade path each page
      // already has. Ordered most specific first.
      if (!prompt) {
        if (typeof window.openAccountAddonsMenu === "function") {
          window.openAccountAddonsMenu();          // overview.html — offers "Buy extra credit"
          return;
        }
        if (typeof window.openUpgradeModal === "function") {
          window.openUpgradeModal(                 // editor.html — its own upgrade modal
            data.anon
              ? "You have used your free previews. Sign in to keep going."
              : "You are out of credits. Upgrade to keep generating."
          );
          return;
        }
        if (data.anon && typeof openAuthModal === "function") { openAuthModal(); return; }
        // Nothing to open: send them somewhere that can actually sell them a plan.
        setHeaderStatus("generatingWebsiteStatus",
          "Out of credits — opening Plans & Billing…", "rgba(251,171,156,.9)");
        setTimeout(() => { window.location.href = "pricing.html"; }, 1200);
        return;
      }
      const msgEl       = document.getElementById("upgradePromptMsg");
      const linkEl      = document.getElementById("upgradeLink");
      const pickerWrap  = document.getElementById("unitPickerWrap");
      const qtyInput    = document.getElementById("unitQty");

      // Anonymous user: prompt sign-in rather than upgrade
      if (data.anon) {
        if (msgEl) msgEl.textContent =
          `You've used ${used} of ${limit} free previews. Sign in to keep going.`;
        if (pickerWrap) pickerWrap.classList.add("hidden");
        if (linkEl) {
          linkEl.textContent = "Sign in";
          linkEl.href = "#";
          linkEl.onclick = e => { e.preventDefault(); if (typeof openAuthModal === "function") openAuthModal(); };
        }
        if (prompt) prompt.classList.remove("hidden");
        return;
      }

      if (msgEl) msgEl.textContent =
        `You've used ${used} of ${limit} credits on the ${tier} plan. Upgrade to ${tierLabels[nextTier] || nextTier} for more.`;

      // Show unit picker only for graduate (graduated pricing requires a quantity)
      const isPremiumUpgrade = nextTier === "graduate";
      if (pickerWrap) pickerWrap.classList.toggle("hidden", !isPremiumUpgrade);
      if (isPremiumUpgrade) {
        if (qtyInput) qtyInput.value = "1";
        window.updateUnitPrice();
      }

      // Wire upgrade button to create a Stripe Checkout session
      if (linkEl) {
        linkEl.href = "#";
        linkEl.onclick = async (e) => {
          e.preventDefault();
          const user = window.getSupabaseUser?.();
          if (!user) { if (typeof openAuthModal === "function") openAuthModal(); return; }
          const quantity = isPremiumUpgrade
            ? Math.max(1, parseInt(qtyInput?.value || "1", 10))
            : 1;
          window.umami?.track("checkout-start", { tier: UPGRADE_TIER_KEY[tier] || "graduate" });
          linkEl.textContent = "Redirecting…";
          linkEl.style.opacity = "0.6";
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            const res = await fetch("/.netlify/functions/createCheckoutSession", {
              method: "POST",
              headers: { "content-type": "application/json" },
              signal: controller.signal,
              body: JSON.stringify({
                tier:       UPGRADE_TIER_KEY[tier] || "graduate",
                userId:     user.id,
                userEmail:  user.email,
                returnUrl:  location.origin + "/src/purchased.html",
                quantity
              })
            });
            clearTimeout(timer);
            const text = await res.text();
            let data = null;
            try { data = JSON.parse(text); } catch {}
            if (!res.ok || !data?.url) {
              throw new Error(data?.error || `Could not start checkout.${text ? ` ${text.slice(0, 200)}` : ""}`);
            }
            location.href = data.url;
          } catch (err) {
            linkEl.textContent = "Upgrade →";
            linkEl.style.opacity = "";
            const message = err?.name === "AbortError"
              ? "Checkout request timed out after 15 seconds. The checkout function may be hanging or Stripe may be unreachable."
              : `Checkout error: ${err.message}`;
            console.error("Checkout error:", err);
            alert(message);
          }
        };
      }

      if (prompt) prompt.classList.remove("hidden");
    }

    function applyTierGating() {
      const paid = isPaidUser();
      // Gate dl/cp/vw buttons — only enable for paid when output exists
      const hasHtml = !!generationResult?.site_html;
      ["dlFinalHtml", "cpFinalHtml", "vwFinalHtml", "dlSummaryHtml", "cpSummaryHtml", "vwSummaryHtml"].forEach(id => {
        const btn = document.getElementById(id);
        if (!btn) return;
        const allow = paid && hasHtml;
        btn.disabled      = !allow;
        btn.style.opacity = allow ? "" : "0.35";
        btn.style.cursor  = allow ? "" : "not-allowed";
        btn.title         = !paid ? "Upgrade to access sites" : (!hasHtml ? "Generate a site first" : "");
      });
    }

    // ----------------------------
    // Per-field validation
    // ----------------------------
    const FIELD_VALIDATORS = {
      major:          v => v.trim() ? null : "Major is required.",
      specialization: v => v.trim() ? null : "Specialization is required.",
      modelTemplate: v => {
        if (!v.trim()) return null;
        if (looksLikeUrl(v.trim())) return "Please enter a name or keyword, not a URL.";
        return null;
      },
      linkedin: v => {
        if (!v.trim()) return null;
        try { new URL(v.trim()); return null; }
        catch { return "Enter a valid URL (e.g., https://linkedin.com/in/yourname)."; }
      },
      desiredRole: () => null,
      jobAd:       () => null,
    };

    // Lazily create (or retrieve) the inline error message element below a field
    function getFieldMsg(id) {
      let el = document.getElementById(`_msg_${id}`);
      if (!el) {
        const input = document.getElementById(id);
        if (!input) return null;
        el = document.createElement("div");
        el.id = `_msg_${id}`;
        el.style.cssText = "font-size:11.5px; margin-top:3px; min-height:14px;";
        input.parentNode.insertBefore(el, input.nextSibling);
      }
      return el;
    }

    // Lazily create (or retrieve) the ✓ overlay inside the field on the left
    function getFieldOkMark(id) {
      let el = document.getElementById(`_ok_${id}`);
      if (!el) {
        const input = document.getElementById(id);
        if (!input) return null;
        // Wrap just the input so top:50% is relative to the input height, not the whole field div
        const inputWrap = document.createElement("div");
        inputWrap.style.cssText = "position:relative; display:block;";
        input.parentNode.insertBefore(inputWrap, input);
        inputWrap.appendChild(input);
        input.style.paddingLeft = "26px";
        el = document.createElement("span");
        el.id = `_ok_${id}`;
        el.style.cssText = "position:absolute; left:9px; top:50%; transform:translateY(-50%); font-size:13px; pointer-events:none; color:rgba(118,176,34,.9);";
        inputWrap.appendChild(el);
      }
      return el;
    }

    function validateField(id, showOk = false) {
      const fn = FIELD_VALIDATORS[id];
      if (!fn) return true;
      const input = document.getElementById(id);
      if (!input) return true;
      const msg = getFieldMsg(id);
      const ok  = getFieldOkMark(id);
      const err = fn(input.value);
      if (err) {
        input.style.borderColor = "rgba(251,171,156,.75)";
        if (msg) { msg.textContent = err; msg.style.color = "rgba(251,171,156,.9)"; }
        if (ok)  ok.textContent = "";
        return false;
      }
      input.style.borderColor = "";
      if (msg) msg.textContent = "";
      if (ok)  ok.textContent = (showOk && input.value.trim()) ? "✓" : "";
      return true;
    }

    // Pre-create validation message/checkmark scaffolding so the first focus on an
    // input does not trigger DOM reparenting that can dismiss the browser's native
    // autofill/autocomplete popup.
    Object.keys(FIELD_VALIDATORS).forEach(id => {
      getFieldMsg(id);
      getFieldOkMark(id);
    });

    // Wire each field: validate on blur; re-check on input once an error is showing.
    // Blur validation is deferred 200ms so browser autocomplete selections aren't
    // dismissed by DOM changes fired during the blur event.
    Object.keys(FIELD_VALIDATORS).forEach(id => {
      const input = document.getElementById(id);
      if (!input) return;
      input.addEventListener("blur",  () => setTimeout(() => validateField(id, true), 200));
      input.addEventListener("input", () => {
        if (getFieldMsg(id)?.textContent) validateField(id, false);
      });
    });

    // Resume upload: show filename, then kick off background analysis
    document.getElementById("resumeUpload")?.addEventListener("change", () => {
      const input  = document.getElementById("resumeUpload");
      const hasFile = !!input?.files?.length;
      let msg = document.getElementById("_msg_resumeUpload");
      if (!msg) {
        msg = document.createElement("div");
        msg.id = "_msg_resumeUpload";
        msg.style.cssText = "font-size:11.5px; margin-top:3px; min-height:14px;";
        input.closest(".dropzone")?.after(msg);
      }
      msg.textContent = hasFile ? "✓ " + input.files[0].name : "";
      msg.style.color = "rgba(118,176,34,.9)";

      // Reset cache and kick off analysis
      resumeAnalysisCache = null;
      lastAnalysisData = null;
      jobAdResult = null; // job_resolved depends on resume — clear so it reruns
      document.getElementById("reanalyzeResume").style.display = hasFile ? "inline" : "none";
      if (hasFile) {
        analyzeResumeInBackground(input.files[0]);
      } else {
        setResumeAnalysisStatus("");
      }
    });

    document.getElementById("reanalyzeResume")?.addEventListener("click", () => {
      if (!requireCredits()) {
        setResumeAnalysisStatus("No credits remaining — upgrade to re-analyze.", "rgba(251,171,156,.8)");
        return;
      }
      const input = document.getElementById("resumeUpload");
      if (!input?.files?.[0]) return;
      const file = input.files[0];
      try { localStorage.removeItem(resumeCacheKey(file)); } catch {}
      resumeAnalysisCache = null;
      lastAnalysisData = null;
      jobAdResult = null; // job_resolved depends on resume — force re-extraction
      analyzeResumeInBackground(file);
    });

    // ----------------------------
    // Debug mode + provider selection
    // ----------------------------
    function isDebugMode() {
      return (document.getElementById("major")?.value || "").toUpperCase().includes("DEBUG");
    }

    // Returns "openai" when major contains CHATGPT or OPENAI, else "claude"
    function getAnalysisProvider() {
      const v = (document.getElementById("major")?.value || "").toUpperCase();
      if (v.includes("CHATGPT") || v.includes("OPENAI")) return "openai";
      return "claude";
    }

    function updateProviderBadge() {
      const badge = document.getElementById("providerBadge");
      if (!badge) return;
      const v = (document.getElementById("major")?.value || "").toUpperCase();
      const hasKeyword = v.includes("CHATGPT") || v.includes("OPENAI") || v.includes("CLAUDE");
      if (!hasKeyword) { badge.classList.add("hidden"); return; }
      badge.classList.remove("hidden");
      if (getAnalysisProvider() === "openai") {
        badge.innerHTML = `<span style="background:rgba(16,163,127,.18);border:1px solid rgba(16,163,127,.45);border-radius:6px;padding:2px 7px;color:rgba(16,163,127,.95);">⚡ ChatGPT / GPT-4o</span>`;
      } else {
        badge.innerHTML = `<span style="background:rgba(251,171,156,.12);border:1px solid rgba(251,171,156,.4);border-radius:6px;padding:2px 7px;color:rgba(251,171,156,.9);">✦ Claude (Anthropic)</span>`;
      }
    }

    function updateDebugBanner() {
      const debug = isDebugMode();
      const banner = document.getElementById("debugBanner");
      if (banner) {
        banner.classList.toggle("hidden", !debug);
        if (debug) {
          const label = getAnalysisProvider() === "openai" ? "ChatGPT/GPT-4o" : "Claude";
          banner.textContent = `🐛 DEBUG MODE [${label}] — intermediate results and raw outputs will be available after generation`;
        }
      }
      // Show the model picker only in debug mode + when we're running the Claude path.
      const modelRow = document.getElementById("debugModelRow");
      if (modelRow) {
        const showModelPicker = debug && getAnalysisProvider() === "claude";
        modelRow.classList.toggle("hidden", !showModelPicker);
        modelRow.style.display = showModelPicker ? "flex" : "none";
      }
      // Show/hide debug Submit buttons on all pages
      document.querySelectorAll(".dbg-submit-row").forEach(el => {
        el.style.display = debug ? "flex" : "none";
      });
      // templateModeRow requires both debug mode AND keyword source — re-evaluate now
      updateTemplateUI();
      // Show debug panel if debug enabled and we're on page 2+ (step 2+)
      document.getElementById("stagesDebugSection")?.classList.toggle("hidden", !debug || currentStep < 2);
      if (debug) populateJobAdDebug(jobAdResult);
      if (debug) wireStage2Debug();
      if (debug) populateBridgeDebug(bridgeResult);
      if (debug) populateTemplateExtractPanel(extractedTemplateCache ?? {});
      if (debug) greyRendererButtons(!generationResult);
      if (debug) wireMastheadImageDebug(mastheadImageResult?.image_url || null);
      if (debug) wirePayloadDebug();
    }

    document.getElementById("major")?.addEventListener("input", () => {
      updateDebugBanner();
      updateProviderBadge();
    });

    // ----------------------------
    // Resume analysis (background)
    // ----------------------------
    function updateSubmitReadiness() {
      // Show/hide the resume-pending notice near the Colors Next button
      const notice = document.getElementById("resumePendingNotice");
      if (notice) notice.style.display = resumeAnalysisPending ? "block" : "none";

      // Update suggested palettes status message
      const palMsg = document.getElementById("suggestedPalettesMsg");
      if (palMsg && resumeAnalysisPending) {
        palMsg.textContent = "Analyzing resume…";
        palMsg.style.color = "rgba(141,224,255,.7)";
      }
    }

    function setApplyBtnState(enabled) {
      ["submit_top", "next2_bottom"].forEach(id => {
        const btn = document.getElementById(id);
        if (!btn) return;
        btn.disabled = !enabled;
        btn.style.opacity = enabled ? "" : "0.45";
        btn.style.cursor  = enabled ? "" : "not-allowed";
      });
    }

    // ----------------------------
    function resumeFooterStatusText(text) {
      const value = String(text || "").trim();
      if (!value) return "";
      return /resume/i.test(value) ? value : `Resume: ${value}`;
    }

    function shouldShowResumeFooterStatus() {
      try {
        const pageId = typeof activePageId === "function" ? activePageId() : "";
        return !!pageId && pageId !== "page0" && pageId !== "page1";
      } catch {
        return false;
      }
    }

    function syncResumeFooterStatus(text = null, color = "") {
      const primaryEl = document.getElementById("resumeAnalysisStatus");
      const rawText = text == null ? (primaryEl?.textContent || "") : text;
      const rawColor = color || primaryEl?.style?.color || "rgba(234,240,255,.6)";
      const footerText = resumeFooterStatusText(rawText);
      const showFooter = shouldShowResumeFooterStatus();
      document.querySelectorAll("[data-resume-status-footer]").forEach(el => {
        el.textContent = footerText;
        el.style.color = rawColor;
        el.style.display = showFooter && footerText ? "block" : "none";
      });
      if (primaryEl) primaryEl.style.display = showFooter ? "none" : "";
    }

    function setResumeAnalysisStatus(text, color = "rgba(234,240,255,.6)") {
      // Inline element (Page 1, beside upload): always updated
      const inlineEl = document.getElementById("resumeAnalysisStatusInline");
      if (inlineEl) { inlineEl.textContent = text; inlineEl.style.color = color; }
      // Nav-bar element: always updated so the editor ticker sees countdown text too
      const el = document.getElementById("resumeAnalysisStatus");
      if (el) { el.textContent = text; el.style.color = color; }
      syncResumeFooterStatus(text, color);
      forwardEditorProcessStatus();
    }

    function setHeaderStatus(id, text, color = "rgba(234,240,255,.6)") {
      const el = document.getElementById(id);
      if (el) { el.textContent = text; el.style.color = color; }
      forwardEditorProcessStatus();
    }

    function currentEditorProcessStatus() {
      const candidates = [
        "generatingWebsiteStatus",
        "braidStatus",
        "bridgeStatus",
        "colorsChosenStatus",
        "templateExtractStatus",
        "jobAnalysisStatus",
        "resumeAnalysisStatus",
        "editorAutoOpenStatus"
      ];
      for (const id of candidates) {
        const el = document.getElementById(id);
        const text = el?.textContent?.trim() || "";
        if (!text) continue;
        if (/not needed|credit limit reached|design options selected/i.test(text)) continue;
        // ✓ statuses are skipped — the editor already received the actual result via
        // postMessage by the time success is shown, so re-broadcasting "✓ ready" would
        // just be noise.
        if (/^✓/.test(text)) continue;
        // ⚠ warnings/errors DO forward — the user is most likely looking at the editor
        // tab while waiting, and an actionable error (e.g. "Braid AI error:
        // ReferenceError: module is not defined …") needs to surface there. Without this,
        // the user stares at the trivia overlay until they think to check the form tab.
        // Hand the deadline over with the text when this line is a live countdown, so the
        // editor tab can count down locally instead of mirroring a number this tab is too
        // throttled to keep current.
        const live = activeCountdowns.get(id);
        const countdown = live && text.startsWith(live.label)
          ? { label: live.label, deadlineAt: live.deadlineAt }
          : null;
        return { text, color: el?.style?.color || "rgba(234,240,255,.6)", countdown };
      }
      return null;
    }

    const EDITOR_PROCESS_STATUS_STORAGE_KEY = "portfolio_editor_process_status";

    function persistEditorProcessStatus(status) {
      try {
        if (status) {
          localStorage.setItem(EDITOR_PROCESS_STATUS_STORAGE_KEY, JSON.stringify({
            text: status.text,
            color: status.color,
            countdown: status.countdown || null,
            at: Date.now()
          }));
        } else {
          localStorage.removeItem(EDITOR_PROCESS_STATUS_STORAGE_KEY);
        }
      } catch {}
    }

    function forwardEditorProcessStatus() {
      const status = currentEditorProcessStatus();
      persistEditorProcessStatus(status);
      const editorWin = window.__portfolioEditorWindow;
      if (!editorWin || editorWin.closed) return;
      try {
        editorWin.postMessage(
          status
            ? { type: "editor_process_status", text: status.text, color: status.color, countdown: status.countdown || null }
            : { type: "editor_process_status_clear" },
          location.origin
        );
      } catch {}
    }

    function restorePersistentHeaderStatuses() {
      const resumeEl = document.getElementById("resumeAnalysisStatus");
      if (resumeEl && !resumeEl.textContent.trim() && lastAnalysisData && !resumeAnalysisPending) {
        setResumeAnalysisStatus("✓ Resume analyzed", "rgba(118,176,34,.9)");
      }

      const jobEl = document.getElementById("jobAnalysisStatus");
      if (jobEl && !jobEl.textContent.trim() && jobAdResult && !jobAdInProgress) {
        setHeaderStatus("jobAnalysisStatus", "✓ Job info extracted", "rgba(118,176,34,.9)");
      }
    }

    function viewJson(str) {
      const blob = new Blob([str], { type: "application/json" });
      const url  = URL.createObjectURL(blob);
      window.open(url, "_blank");
    }

    function setOpenEditorReady(ready) {
      const btn = document.getElementById("next2_bottom");
      if (!btn) return;
      btn.disabled      = !ready;
      btn.style.opacity = ready ? "" : ".4";
      btn.style.cursor  = ready ? "" : "not-allowed";
      if (ready && !pillNavUnlocked) {
        pillNavUnlocked = true;
        renderStepUI();
      }
    }

    function greyRendererButtons(grey) {
      // Preview/editor button is always available regardless of tier
      // Download/copy/view buttons additionally require a paid tier
      ["dlFinalHtml", "cpFinalHtml", "vwFinalHtml", "dlSummaryHtml", "cpSummaryHtml", "vwSummaryHtml"].forEach(id => {
        const btn = document.getElementById(id);
        if (!btn) return;
        const allow = !grey && isPaidUser();
        btn.disabled      = !allow;
        btn.style.opacity = allow ? "" : "0.35";
        btn.style.cursor  = allow ? "" : "not-allowed";
        btn.title         = !isPaidUser() ? "Upgrade to access sites" : (grey ? "Generate a site first" : "");
      });
    }

    function wireDebugRow(prefix, str, filename) {
      const dl = document.getElementById(`dl${prefix}`);
      const cp = document.getElementById(`cp${prefix}`);
      const vw = document.getElementById(`vw${prefix}`);
      const hasData = str !== "null" && str !== null && str !== undefined;
      [dl, cp, vw].forEach(btn => {
        if (!btn) return;
        btn.disabled = !hasData;
        btn.style.opacity = hasData ? "" : "0.35";
        btn.style.cursor  = hasData ? "" : "not-allowed";
      });
      if (!hasData) {
        if (dl) dl.onclick = null;
        if (cp) cp.onclick = null;
        if (vw) vw.onclick = null;
        return;
      }
      if (dl) dl.onclick = () => downloadText(filename, str, "application/json");
      if (cp) cp.onclick = e => copyToClipboard(str, e.currentTarget);
      if (vw) vw.onclick = () => viewJson(str);
    }

    function toDebugText(value) {
      if (value == null) return null;
      if (typeof value === "string") return value;
      try { return JSON.stringify(value, null, 2); }
      catch { return String(value); }
    }

    function summarizeDebugText(value, maxLen = 140) {
      const text = (toDebugText(value) || "").replace(/\s+/g, " ").trim();
      if (!text) return "";
      return text.length > maxLen ? text.slice(0, maxLen - 1) + "…" : text;
    }

    async function readJsonResponseSafely(res) {
      const text = await res.text().catch(() => "");
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch {}
      }
      return { ok: res.ok, status: res.status, text, data };
    }

    async function responseErrorMessage(res, fallback = "Server error") {
      const parsed = await readJsonResponseSafely(res);
      return parsed.data?.error ||
        parsed.data?.message ||
        parsed.text?.slice(0, 400) ||
        `${fallback} ${res.status}`;
    }

    function escapeRegExp(value) {
      return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function stripCssComments(value = "") {
      return String(value || "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
    }

    function parseEmbeddedMastheadMeta(html = "") {
      const match = String(html || "").match(/<!--\s*IW_MASTHEAD_META:\s*(\{[\s\S]*?\})\s*-->/i);
      if (!match) return null;
      try { return JSON.parse(match[1]); } catch { return null; }
    }

    function analyzeSampleMastheadLocal(sampleHtml = "") {
      const MASTHEAD_PLACEHOLDER_URL = "braid-masthead.png";
      let sampleHasRasterHeroImage = false;
      let sampleRasterCssUrl = "";
      let sampleRasterCssSelector = "";
      let sampleRasterBackgroundDecl = "";
      let sampleRasterImgSrc = "";
      let sampleHeaderContainsHero = false;

      const headerMatch = sampleHtml.match(/<header\b[^>]*>([\s\S]{0,8000})<\/header>/i);
      const heroMatch = sampleHtml.match(/<(?:section|header|div)[^>]*(?:id|class)=["'][^"']*hero[^"']*["'][^>]*>([\s\S]{0,5000})/i);
      const searchRegions = [headerMatch?.[1], heroMatch?.[1], sampleHtml.slice(0, 6000)]
        .filter(Boolean)
        .join("\n");
      const styleBlock = (sampleHtml.match(/<style[^>]*>([\s\S]*?)<\/style>/i) || [])[1] || "";
      const isLikelyProfileOrBrandImage = (imgTag = "", src = "") => {
        const haystack = `${imgTag} ${src}`.toLowerCase();
        return /\b(headshot|profile|avatar|portrait|logo|brand|selfie|photo)\b|stockphoto|youngman|youngwoman|person/.test(haystack);
      };
      const isLikelyMastheadImageTag = (imgTag = "", src = "") => {
        if (isLikelyProfileOrBrandImage(imgTag, src)) return false;
        const haystack = `${imgTag} ${src}`.toLowerCase();
        return /\b(masthead|banner|cover|splash|hero[-_\s]?(image|visual|media|art|bg|background)|featured[-_\s]?image)\b/.test(haystack);
      };
      const rasterImgMatch = [...searchRegions.matchAll(
        /<img\b[^>]*src=["']((?!data:)[^"']+\.(?:png|jpe?g)(?:\?[^"']*)?)["'][^>]*>/ig
      )].find(match => isLikelyMastheadImageTag(match[0], match[1]));
      sampleRasterImgSrc = rasterImgMatch?.[1] || "";
      const cssBlocks = [...styleBlock.matchAll(/([^{}]+)\{([\s\S]*?)\}/g)];
      const rasterBgBlock = cssBlocks.find(([, selector, body]) =>
        /(header|\bhero\b)/i.test(selector) &&
        /url\(\s*["']?[^"')]+\.(?:png|jpe?g)(?:\?[^"')]*)?["']?\s*\)/i.test(body)
      );
      sampleRasterCssSelector = stripCssComments(rasterBgBlock?.[1] || "");
      sampleRasterBackgroundDecl = rasterBgBlock?.[2]?.match(/background\s*:\s*[\s\S]*?;/i)?.[0]?.trim() || "";
      const rasterBgMatch = rasterBgBlock
        ? (rasterBgBlock[2].match(/url\(\s*["']?([^"')]+\.(?:png|jpe?g)(?:\?[^"')]*)?)["']?\s*\)/i) || [])[1] || true
        : null;
      sampleRasterCssUrl = typeof rasterBgMatch === "string" ? rasterBgMatch : "";

      // Fallback: CSS custom property indirection (e.g. :root { --hero-bg-image: url("img.png"); }
      // referenced as var(--hero-bg-image) inside a .hero / header / .masthead selector).
      if (!sampleRasterCssUrl) {
        const cssVarUrlRe = /(--[\w-]+)\s*:\s*url\(\s*["']?([^"')]+\.(?:png|jpe?g)(?:\?[^"')]*)?)\s*["']?\s*\)/i;
        for (const [, blockSelector, blockBody] of cssBlocks) {
          const varMatch = cssVarUrlRe.exec(blockBody);
          if (!varMatch) continue;
          const varName = varMatch[1];
          const varUrl  = varMatch[2];
          const varUsedInHero = cssBlocks.some(([, sel, bod]) =>
            /(header|\bhero\b|\bmasthead\b)/i.test(sel) && bod.includes(`var(${varName})`)
          );
          if (varUsedInHero) {
            sampleRasterCssUrl = varUrl;
            sampleRasterCssSelector = stripCssComments(blockSelector).trim();
            const declMatch = blockBody.match(new RegExp(escapeRegExp(varName) + "\\s*:[^;]+;"));
            sampleRasterBackgroundDecl = declMatch ? declMatch[0].trim() : "";
            sampleHasRasterHeroImage = true;
            break;
          }
        }
      }

      sampleHeaderContainsHero = /class=["'][^"']*\bhero\b[^"']*["']/i.test(headerMatch?.[1] || "");
      sampleHasRasterHeroImage = !!(rasterImgMatch || rasterBgMatch || sampleHasRasterHeroImage);

      return {
        sampleHasRasterHeroImage,
        sampleRasterCssUrl,
        sampleRasterCssSelector,
        sampleRasterBackgroundDecl,
        sampleRasterImgSrc,
        sampleHeaderContainsHero,
        mastheadPlaceholderUrl: MASTHEAD_PLACEHOLDER_URL,
        domainContext: ""
      };
    }

    function findBalancedElementByClass(html, className, startIndex = 0) {
      const openRe = new RegExp(`<([a-z0-9:-]+)\\b[^>]*class=["'][^"']*\\b${escapeRegExp(className)}\\b[^"']*["'][^>]*>`, "ig");
      openRe.lastIndex = startIndex;
      const openMatch = openRe.exec(html);
      if (!openMatch) return null;
      const tagName = openMatch[1];
      const openIndex = openMatch.index;
      const tagRe = new RegExp(`<\\/?${escapeRegExp(tagName)}\\b[^>]*>`, "ig");
      tagRe.lastIndex = openIndex;
      let depth = 0;
      let tagMatch;
      while ((tagMatch = tagRe.exec(html)) !== null) {
        const token = tagMatch[0];
        const isClose = /^<\//.test(token);
        if (!isClose && !/\/>$/.test(token)) depth += 1;
        else if (isClose) depth -= 1;
        if (depth === 0) {
          return {
            start: openIndex,
            end: tagRe.lastIndex,
            html: html.slice(openIndex, tagRe.lastIndex),
            tagName
          };
        }
      }
      return null;
    }

    function findBalancedElementByTagContaining(html, tagNames, innerPattern, startIndex = 0) {
      const tagsAlt = tagNames.map(escapeRegExp).join("|");
      const openRe = new RegExp(`<(${tagsAlt})\\b[^>]*>`, "ig");
      openRe.lastIndex = startIndex;
      let openMatch;
      while ((openMatch = openRe.exec(html)) !== null) {
        const tagName = openMatch[1];
        const openIndex = openMatch.index;
        const tagRe = new RegExp(`<\\/?${escapeRegExp(tagName)}\\b[^>]*>`, "ig");
        tagRe.lastIndex = openIndex;
        let depth = 0;
        let tagMatch;
        while ((tagMatch = tagRe.exec(html)) !== null) {
          const token = tagMatch[0];
          const isClose = /^<\//.test(token);
          if (!isClose && !/\/>$/.test(token)) depth += 1;
          else if (isClose) depth -= 1;
          if (depth === 0) {
            const blockHtml = html.slice(openIndex, tagRe.lastIndex);
            if (innerPattern.test(blockHtml)) {
              return {
                start: openIndex,
                end: tagRe.lastIndex,
                html: blockHtml,
                tagName
              };
            }
            break;
          }
        }
      }
      return null;
    }

    function stripHeroBgImageLayer(html) {
      return String(html || "").replace(/var\(--hero-bg-image\)\s*,\s*/g, "");
    }

    function moveGeneratedHeroIntoHeader(html, mastheadMeta) {
      if (!mastheadMeta?.sampleHeaderContainsHero) return html;
      const headerCloseMatch = html.match(/<\/header>/i);
      if (!headerCloseMatch || headerCloseMatch.index == null) return html;
      const headerCloseIdx = headerCloseMatch.index;
      if (/<h1\b/i.test(html.slice(0, headerCloseIdx))) return html;
      let heroBlock = findBalancedElementByClass(html, "hero", headerCloseIdx);
      if (!heroBlock || heroBlock.start < headerCloseIdx) {
        heroBlock = findBalancedElementByTagContaining(
          html,
          ["section", "div"],
          /<h1\b[\s\S]*?(?:<a\b|<button\b|class=["'][^"']*(?:cta|pill|chip|card)[^"']*["'])/i,
          headerCloseIdx
        );
      }
      if (!heroBlock || heroBlock.start < headerCloseIdx) return html;
      const withoutHero = html.slice(0, heroBlock.start) + html.slice(heroBlock.end);
      const insertIdx = withoutHero.search(/<\/header>/i);
      if (insertIdx === -1) return html;
      return withoutHero.slice(0, insertIdx) + "\n" + heroBlock.html + "\n" + withoutHero.slice(insertIdx);
    }

    function injectHeroBackgroundCleanup(html, mastheadMeta) {
      if (!mastheadMeta?.sampleHeaderContainsHero) return html;
      const overrideCss = `
<style id="braid-masthead-fix">
header .hero,
header > section:has(h1),
header > div:has(h1){background:transparent !important;background-image:none !important;}
header .hero::before,header .hero::after,
header > section:has(h1)::before,header > section:has(h1)::after,
header > div:has(h1)::before,header > div:has(h1)::after{background:none !important;background-image:none !important;box-shadow:none !important;}
</style>`;
      if (html.includes('id="braid-masthead-fix"')) return html;
      if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${overrideCss}\n</head>`);
      return overrideCss + html;
    }

    function injectForcedMastheadSelectorCss(html, imageUrl, mastheadMeta) {
      if (!mastheadMeta?.sampleRasterCssSelector || !mastheadMeta?.sampleRasterBackgroundDecl || !mastheadMeta?.sampleRasterCssUrl) {
        return html;
      }
      const forcedBackgroundDecl = mastheadMeta.sampleRasterBackgroundDecl
        .replace(mastheadMeta.sampleRasterCssUrl, imageUrl)
        .replace(/;\s*$/, " !important;");
      const forcedCss = `
<style id="braid-masthead-force">
${mastheadMeta.sampleRasterCssSelector}{${forcedBackgroundDecl}}
${mastheadMeta.sampleRasterCssSelector}::before,
${mastheadMeta.sampleRasterCssSelector}::after{background:none !important;background-image:none !important;box-shadow:none !important;content:none !important;}
</style>`;
      if (html.includes('id="braid-masthead-force"')) return html;
      if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${forcedCss}\n</head>`);
      return forcedCss + html;
    }

    function upsertHeadStyle(html, id, css) {
      const block = `<style id="${id}">\n${String(css || "").trim()}\n</style>`;
      const existingRe = new RegExp(`<style\\b[^>]*id=["']${escapeRegExp(id)}["'][^>]*>[\\s\\S]*?<\\/style>`, "i");
      if (existingRe.test(html)) return html.replace(existingRe, block);
      if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${block}\n</head>`);
      return `${block}\n${html}`;
    }

    function genericMastheadSelectorsForHtml(html = "", mastheadMeta = null) {
      const source = String(html || "");
      const selectors = [];
      const hasClass = (className) => new RegExp(`\\bclass=["'][^"']*\\b${escapeRegExp(className)}\\b[^"']*["']`, "i").test(source);

      if (hasClass("hero")) selectors.push(".hero");
      if (hasClass("masthead")) selectors.push(".masthead");
      if (hasClass("banner")) selectors.push(".banner");
      if (hasClass("cover")) selectors.push(".cover");
      if (hasClass("splash")) selectors.push(".splash");

      const headerBlock = source.match(/<header\b[^>]*>[\s\S]{0,12000}<\/header>/i)?.[0] || "";
      const headerLooksLikeMasthead = !!headerBlock && (
        !!mastheadMeta?.sampleHeaderContainsHero ||
        /<h1\b/i.test(headerBlock) ||
        /\bclass=["'][^"']*\b(?:hero|masthead|banner|cover|splash)\b/i.test(headerBlock)
      );
      if (headerLooksLikeMasthead) selectors.push("header");

      return Array.from(new Set(selectors));
    }

    function hasGenericMastheadTarget(html = "", mastheadMeta = null) {
      return genericMastheadSelectorsForHtml(html, mastheadMeta).length > 0;
    }

    function currentMastheadMeta() {
      return normalizedTemplateResult?.mastheadMeta || extractedTemplateCache?.mastheadMeta || null;
    }

    function currentTemplateNeedsMastheadImage() {
      const mastheadMeta = currentMastheadMeta();
      // Only true when the sample template actually has a raster background image in the hero/header.
      // hasGenericMastheadTarget is intentionally excluded — it detects *where* to inject, not *whether*.
      const hasCssTarget = !!(mastheadMeta?.sampleRasterCssUrl || mastheadMeta?.sampleRasterCssSelector);
      return !!(
        mastheadMeta?.sampleRasterCssUrl ||
        mastheadMeta?.sampleRasterImgSrc ||
        (mastheadMeta?.sampleHasRasterHeroImage && hasCssTarget)
      );
    }

    function injectGenericMastheadImageCss(html, imageUrl, mastheadMeta) {
      const selectors = genericMastheadSelectorsForHtml(html, mastheadMeta);
      if (!selectors.length) return html;

      const overlayTop    = (html.match(/--hero-overlay-top\s*:\s*([^;]+);/i)    || [])[1]?.trim() || "rgba(0,0,0,.55)";
      const overlayBottom = (html.match(/--hero-overlay-bottom\s*:\s*([^;]+);/i) || [])[1]?.trim() || "rgba(0,0,0,.25)";

      const targetSelectors = selectors.join(",\n");
      const pseudoSelectors = selectors
        .flatMap(selector => [`${selector}::before`, `${selector}::after`])
        .join(",\n");
      const css = `
:root { --hero-bg-image: url("${imageUrl}"); }
${targetSelectors} {
  background: linear-gradient(to bottom, ${overlayTop}, ${overlayBottom}), url("${imageUrl}") center/cover no-repeat !important;
}
${pseudoSelectors} {
  background: none !important;
  background-image: none !important;
  box-shadow: none !important;
  opacity: 0 !important;
  pointer-events: none !important;
}`;

      return upsertHeadStyle(html, "braid-masthead-image-fallback", css);
    }

    function enforceSampleMastheadBackground(html, dataUri, mastheadMeta) {
      if (!mastheadMeta?.sampleRasterCssSelector || !mastheadMeta?.sampleRasterBackgroundDecl || !mastheadMeta?.sampleRasterCssUrl) {
        return html;
      }
      const normalizedBackgroundDecl = mastheadMeta.sampleRasterBackgroundDecl.replace(
        mastheadMeta.sampleRasterCssUrl,
        dataUri
      );
      const selectorRe = new RegExp(`(${escapeRegExp(mastheadMeta.sampleRasterCssSelector)}\\s*\\{)([\\s\\S]*?)(\\})`, "i");
      let matched = false;
      const updated = html.replace(selectorRe, (match, open, body, close) => {
        matched = true;
        let nextBody = body;
        if (/background\s*:\s*[\s\S]*?;/i.test(nextBody)) {
          nextBody = nextBody.replace(/background\s*:\s*[\s\S]*?;/i, normalizedBackgroundDecl);
        } else if (/background-image\s*:\s*[\s\S]*?;/i.test(nextBody)) {
          nextBody = nextBody.replace(/background-image\s*:\s*[\s\S]*?;/i, normalizedBackgroundDecl);
        } else {
          nextBody = `\n  ${normalizedBackgroundDecl}\n${nextBody}`;
        }
        return `${open}${nextBody}${close}`;
      });
      let nextHtml = matched ? updated : stripHeroBgImageLayer(html);
      nextHtml = stripHeroBgImageLayer(nextHtml);
      nextHtml = moveGeneratedHeroIntoHeader(nextHtml, mastheadMeta);
      nextHtml = injectHeroBackgroundCleanup(nextHtml, mastheadMeta);
      nextHtml = injectForcedMastheadSelectorCss(nextHtml, dataUri, mastheadMeta);
      return nextHtml;
    }

    function applyGeneratedMastheadImageToHtml(html, imageUrl, mastheadMeta) {
      if (!html || !imageUrl) { return html || ""; }
      let nextHtml = String(html);

      // Path 1: braid-img placeholder <img> tag
      if (nextHtml.includes('id="braid-img"')) {
        console.log("[masthead] Path 1: braid-img");
        return nextHtml.replace(/(<img[^>]*id="braid-img"[^>]*)src=""/, `$1src="${imageUrl}"`);
      }

      // Path 2: braid-masthead.png placeholder URL in CSS
      if (mastheadMeta?.mastheadPlaceholderUrl && new RegExp(`url\\(\\s*["']?${escapeRegExp(mastheadMeta.mastheadPlaceholderUrl)}["']?\\s*\\)`, "i").test(nextHtml)) {
        console.log("[masthead] Path 2: placeholder URL");
        nextHtml = nextHtml.replaceAll(mastheadMeta.mastheadPlaceholderUrl, imageUrl);
        return enforceSampleMastheadBackground(nextHtml, imageUrl, mastheadMeta);
      }

      // Path 3: canonical masthead slot (--hero-bg-image CSS variable).
      // With a URL the value is tiny so CSS custom properties work fine in srcdoc iframes.
      if (/--hero-bg-image\s*:/i.test(nextHtml)) {
        console.log("[masthead] Path 3: --hero-bg-image CSS var");
        nextHtml = nextHtml.replaceAll(/--hero-bg-image\s*:\s*[^;]+;/gi, `--hero-bg-image: url("${imageUrl}");`);
        // Suppress body bleed; give body a subtle 92% ghost of the hero image instead.
        nextHtml = upsertHeadStyle(nextHtml, "braid-masthead-image",
          `:root { --hero-bg-image: url("${imageUrl}"); --site-bg-image: none; }` +
          ` body { background-image: linear-gradient(` +
          `color-mix(in srgb, var(--color-canvas, var(--background, #fff)) 92%, transparent),` +
          `color-mix(in srgb, var(--color-canvas, var(--background, #fff)) 92%, transparent)),` +
          `url("${imageUrl}"); }`);
        return nextHtml;
      }

      // Path 4: original sample raster URL survived into braid output
      if (mastheadMeta?.sampleRasterCssUrl && new RegExp(`url\\(\\s*["']?${escapeRegExp(mastheadMeta.sampleRasterCssUrl)}["']?\\s*\\)`, "i").test(nextHtml)) {
        console.log("[masthead] Path 4: sampleRasterCssUrl match");
        nextHtml = nextHtml.replaceAll(mastheadMeta.sampleRasterCssUrl, imageUrl);
        return enforceSampleMastheadBackground(nextHtml, imageUrl, mastheadMeta);
      }

      // Path 5: original sample raster <img> src survived into slot-fill/braid output
      if (mastheadMeta?.sampleRasterImgSrc && nextHtml.includes(mastheadMeta.sampleRasterImgSrc)) {
        console.log("[masthead] Path 5: sampleRasterImgSrc match");
        return nextHtml.replaceAll(mastheadMeta.sampleRasterImgSrc, imageUrl);
      }
      console.log("[masthead] Path 6+: fallback, hasHeroBgVar=", /--hero-bg-image\s*:/i.test(nextHtml), "sampleRasterCssUrl=", mastheadMeta?.sampleRasterCssUrl, "htmlLength=", nextHtml.length);

      // Path 6: LLM output that missed the --hero-bg-image declaration — inject it.
      nextHtml = nextHtml.replace(/--hero-bg-image\s*:\s*[^;]+;/i, `--hero-bg-image: url("${imageUrl}");`);
      nextHtml = upsertHeadStyle(nextHtml, "braid-masthead-image",
        `:root { --hero-bg-image: url("${imageUrl}"); --site-bg-image: none; }` +
        ` body { background-image: linear-gradient(` +
        `color-mix(in srgb, var(--color-canvas, var(--background, #fff)) 92%, transparent),` +
        `color-mix(in srgb, var(--color-canvas, var(--background, #fff)) 92%, transparent)),` +
        `url("${imageUrl}"); }`);
      nextHtml = injectForcedMastheadSelectorCss(nextHtml, imageUrl, mastheadMeta);
      nextHtml = injectGenericMastheadImageCss(nextHtml, imageUrl, mastheadMeta);
      return nextHtml;
    }

    function applyBraidColorOverridesToHtml(html) {
      const theme = normalizeThemeColors(getPage3Colors().theme);
      if (!html || !theme) return html || "";

      // Parse --color-* variable names and their slot numbers from the first <style> block.
      // Templates annotate each root color with a comment like /* 1. Canvas */ through /* 5. Panel */,
      // letting us map slot indices to semantic theme roles so swatch changes propagate.
      const slotToSemantic = { 1: "--background", 2: "--foreground", 3: "--primary", 4: "--secondary", 5: "--accent" };
      const colorVarAliases = [];
      const firstStyleMatch = html.match(/<style[\s\S]*?<\/style>/i);
      if (firstStyleMatch) {
        const colorVarRe = /(--(?:color|c)-[\w-]+)\s*:[^;]+;\s*\/\*\s*(\d+)\./g;
        let m;
        while ((m = colorVarRe.exec(firstStyleMatch[0])) !== null) {
          const cssVarName = m[1];
          const slotNum = parseInt(m[2], 10);
          const semanticVar = slotToSemantic[slotNum];
          if (semanticVar) {
            colorVarAliases.push([cssVarName, `var(${semanticVar})`]);
          }
        }
      }

      const fullCVarOverrides = buildFullCVarOverridePairs(html, theme);
	      const overridePairs = [
	        // Full normalized palette vars, including derived variants beyond --c-5
	        ...fullCVarOverrides,
        // Canonical semantic names
        ["--background", theme.c5],
        ["--foreground", theme.c4],
        ["--primary", theme.c1],
        ["--secondary", theme.c2],
        ["--accent", theme.c3],
        // Normalized template --color-* vars (current format)
        ["--color-bg",         theme.c5],
        ["--color-text",       theme.c4],
        ["--color-primary",    theme.c1],
        ["--color-secondary",  theme.c2],
        ["--color-tertiary",   theme.c3],
        // New normalized template palette vars
        ["--c-1", theme.c1],
        ["--c-2", theme.c2],
        ["--c-3", theme.c3],
        ["--c-4", theme.c4],
        ["--c-5", theme.c5],
        // Backward-compatible aliases for older generated HTML
        ["--dominant", theme.c1],
        ["--tertiary", theme.c3],
        ["--quaternary", theme.c4],
        ["--quinary", theme.c5],
        ["--bp-slot1", theme.c1],
        ["--bp-slot2", theme.c2],
        ["--bp-slot3", theme.c3],
        ["--bp-slot4", theme.c4],
        ["--bp-slot5", theme.c5],
        ["--bp-slot-1", theme.c1],
        ["--bp-slot-2", theme.c2],
        ["--bp-slot-3", theme.c3],
        ["--bp-slot-4", theme.c4],
        ["--bp-slot-5", theme.c5],
        ["--slot1", theme.c1],
        ["--slot2", theme.c2],
        ["--slot3", theme.c3],
        ["--slot4", theme.c4],
        ["--slot5", theme.c5],
        ["--slot-1", theme.c1],
        ["--slot-2", theme.c2],
        ["--slot-3", theme.c3],
        ["--slot-4", theme.c4],
        ["--slot-5", theme.c5],
        ["--bp-primary", theme.c1],
        ["--bp-secondary", theme.c2],
        ["--bp-tertiary", theme.c3],
        ["--bp-accent2", theme.c4],
        ["--bp-accent1", theme.c5],
	        // Template-specific --color-* aliases inferred from numbered slot comments
	        ...colorVarAliases
	      ];
	      const emittedOverrideVars = new Set();
	      const overrides = overridePairs
	        .filter(([k, v]) => {
	          if (!v || emittedOverrideVars.has(k)) return false;
	          emittedOverrideVars.add(k);
	          return true;
	        })
	        .map(([k, v]) => `${k}: ${v};`)
	        .join(" ");
      if (!overrides) return html;
      const overrideBlock = `<style id="braid-user-colors">:root { ${overrides} }</style>`;
      if (/id="braid-user-colors"/i.test(html)) {
        return html.replace(/<style id="braid-user-colors">[\s\S]*?<\/style>/i, overrideBlock);
      }
      return html.replace("</head>", `${overrideBlock}\n</head>`);
    }

    function composeBraidPreviewHtml(result = generationResult) {
      if (!result) return "";
      let html = String(result.base_site_html || result.site_html || "");
      if (mastheadImageResult?.image_url) {
        html = applyGeneratedMastheadImageToHtml(
          html,
          mastheadImageResult.image_url,
          result.masthead_meta || mastheadImageResult.masthead_meta || null
        );
      }
      const colorPrefs = result.colorPreferences || result.color_preferences || null;
      if (colorPrefs?.mode !== "text") {
        html = applyBraidColorOverridesToHtml(html);
      }
      return html;
    }

    function currentPortfolioHtmlForEditor(result = generationResult) {
      if (!result) return "";
      if (result.base_site_html || mastheadImageResult?.image_url) {
        result.site_html = composeBraidPreviewHtml(result);
      }
      return String(result.site_html || "");
    }

    function isEditorLoadingHtml(html) {
      return /<title>\s*Preparing Editor/i.test(String(html || ""));
    }

    function markEditorDeliveryHtml(html) {
      const source = String(html || "");
      if (!source || isEditorLoadingHtml(source)) return source;
      const marker = `<!-- portfolio-editor-delivery:${Date.now()}:${Math.random().toString(36).slice(2)} -->`;
      if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `${marker}\n</head>`);
      return `${marker}\n${source}`;
    }

    let lastPreviewHtmlPushed = "";
    function pushPreviewHtmlUpdate(html, options = {}) {
      const rawHtml = String(html || "");
      const nextHtml = options.fresh ? markEditorDeliveryHtml(rawHtml) : rawHtml;
      if (!options.fresh && nextHtml && nextHtml === lastPreviewHtmlPushed) {
        forwardEditorProcessStatus();
        return;
      }
      lastPreviewHtmlPushed = nextHtml;
      cachePreviewHtml(nextHtml);
      const editorWin = window.__portfolioEditorWindow;
      if (editorWin && !editorWin.closed) {
        try { editorWin.postMessage({ type: "portfolio_html", html: nextHtml }, location.origin); } catch {}
        try {
          setTimeout(forwardEditorProcessStatus, 0);
          setTimeout(forwardEditorProcessStatus, 250);
        } catch {}
      }
    }

    function editorLoadingHtml(message = "Preparing website…\nWhy not sign in while you wait? (It's free!) Click in the top right corner.") {
      const escaped = String(message || "Preparing website…").replace(/[&<>"']/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      }[ch]));
      // Preserve newlines in the placeholder message so callers can drop in
      // multi-line nudges (e.g. "Preparing website…\nWhy not sign in…") and
      // have them render as separate lines.
      const safeMessage = escaped.replace(/\n/g, "<br>");
      return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Preparing Editor…</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      min-height: 100vh;
      /* Anchor the status card near the top so it stays visible above the editor's
         trivia overlay (which centers its own card mid-viewport). place-items:
         start center == align-items:start, justify-items:center → top-center. */
      display: grid;
      place-items: start center;
      padding-top: 24px;
      box-sizing: border-box;
      background: #0f172a;
      color: #eaf0ff;
      font: 600 18px/1.4 ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;
    }
    .card {
      padding: 14px 20px;
      border-radius: 14px;
      border: 1px solid rgba(255,255,255,.12);
      background: rgba(255,255,255,.05);
      box-shadow: 0 20px 60px rgba(0,0,0,.35);
      max-width: 90vw;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="card">${safeMessage}</div>
</body>
</html>`;
    }

    function isEditorWaitingPlaceholder(html = window.__portfolioPreviewHtml || "") {
      return /<title>\s*Preparing Editor/i.test(String(html || ""));
    }

    function refreshPendingMastheadPlaceholder(message) {
      if (!isEditorWaitingPlaceholder()) return;
      pushPreviewHtmlUpdate(editorLoadingHtml(message));
    }

    function showEditorPendingMasthead(message = null) {
      pushPreviewHtmlUpdate(editorLoadingHtml(message || mastheadImageProgressMessage()));
    }

    function keepPortfolioReadyAfterMastheadSettled(message = "✓ Alpha version ready", color = "rgba(118,176,34,.9)") {
      clearInterval(mastheadWaitTicker);
      mastheadWaitTicker = null;
      if (generationResult?.base_site_html) {
        generationResult.site_html = composeBraidPreviewHtml(generationResult);
        pushPreviewHtmlUpdate(generationResult.site_html || "", { fresh: true });
        if (page4Submitted) doPreview();
      }
      setHeaderStatus("braidStatus", message, color);
      greyRendererButtons(false);
    }

    function editorShellUrl() {
      return `editor.html?editorRun=${Date.now()}`;
    }

    function ensureEditorWindow(options = {}) {
      const existing = window.__portfolioEditorWindow;
      if (existing && !existing.closed) {
        if (options.refresh) {
          cachePreviewHtml(editorLoadingHtml(options.message || "Preparing website…"));
          try {
            existing.location.href = editorShellUrl();
          } catch {}
        }
        return existing;
      }
      cachePreviewHtml(editorLoadingHtml());
      const win = window.open(editorShellUrl(), "_blank");
      window.__portfolioEditorWindow = win;
      return win;
    }

    function populateResumeDebugPanel(json) {
      const facts    = json?.resume_facts    ?? json;
      const strategy = json?.resume_strategy ?? null;
      const resolved = json?.resume_resolved ?? null;

      wireDebugRow("ResumeFacts",    JSON.stringify(facts,    null, 2), "resume-facts.json");
      wireDebugRow("ResumeStrategy", JSON.stringify(strategy, null, 2), "resume-strategy.json");
      wireDebugRow("ResumeResolved", JSON.stringify(resolved, null, 2), "resume-resolved.json");

      applyColorDefaults(json);
    }

    function countdownStatusSetter(statusId, color) {
      return statusId === "resumeAnalysisStatus"
        ? t => setResumeAnalysisStatus(t, color)
        : t => setHeaderStatus(statusId, t, color);
    }

    function countdownRemainingSec(countdown) {
      return Math.max(0, Math.ceil((countdown.deadlineAt - Date.now()) / 1000));
    }

    function countdownText(countdown) {
      const remaining = countdownRemainingSec(countdown);
      return remaining > 0 ? `${countdown.label} ${remaining}s` : countdown.label;
    }

    // Repaint one countdown from its deadline. Called on each of its ticks and again when
    // the tab is shown, since a throttled tick can be up to a minute away.
    //
    // Retires the countdown — and paints nothing — once the line stops being its own.
    // That covers both ways a countdown ends: a caller finishes with a bare
    // clearInterval() and writes its own result ("✓ Portfolio generated", "⚠ Braid timed
    // out"), and a newer countdown can claim the same line. Without the check, a stale
    // tick or a visibilitychange would paint over either.
    function renderCountdownFor(countdown) {
      if (!countdown || activeCountdowns.get(countdown.statusId) !== countdown) return 0;
      const shown = document.getElementById(countdown.statusId)?.textContent?.trim() || "";
      if (shown && !shown.startsWith(countdown.label)) {
        activeCountdowns.delete(countdown.statusId);
        return 0;
      }
      countdownStatusSetter(countdown.statusId, countdown.color)(countdownText(countdown));
      const remaining = countdownRemainingSec(countdown);
      // Expired: the line now reads as the bare label and there is nothing left to count,
      // so stop claiming it — later forwards carry the plain text instead of a dead deadline.
      if (remaining <= 0) activeCountdowns.delete(countdown.statusId);
      return remaining;
    }

    function startCountdown(statusId, label, timeoutSec, color = "rgba(141,224,255,.75)") {
      const countdown = { statusId, label, deadlineAt: Date.now() + timeoutSec * 1000, color };
      activeCountdowns.set(statusId, countdown);
      // First paint goes through the setter directly: the line still holds whatever the
      // previous stage wrote, which renderCountdownFor would read as "not mine".
      countdownStatusSetter(statusId, color)(countdownText(countdown));
      const timer = setInterval(() => {
        if (renderCountdownFor(countdown) <= 0) clearInterval(timer);
      }, 1000);
      return timer;
    }

    // One listener for all of them: a tab that has just been shown may be holding ticks
    // scheduled up to a minute out, and the numbers must be right the moment the user
    // looks at them rather than whenever those ticks land.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      for (const countdown of [...activeCountdowns.values()]) renderCountdownFor(countdown);
    });

    function setMastheadImageProgressStatus(timeoutSec = MASTHEAD_IMAGE_TIMEOUT_SEC) {
      const message = mastheadImageProgressMessage(timeoutSec);
      setHeaderStatus("colorsChosenStatus", message, "rgba(141,224,255,.75)");
      refreshPendingMastheadPlaceholder(message);
    }

    function startMastheadImageCountdown(timeoutSec = MASTHEAD_IMAGE_TIMEOUT_SEC) {
      let timer = null;
      const tick = () => {
        setMastheadImageProgressStatus(timeoutSec);
        if (mastheadImageRemainingSeconds(timeoutSec) <= 0 && timer) {
          clearInterval(timer);
          timer = null;
        }
      };
      tick();
      timer = setInterval(tick, 1000);
      return timer;
    }

    function startAnalysisCountdown(timeoutSec) {
      return startCountdown("resumeAnalysisStatus", "Analyzing resume…", timeoutSec);
    }

    function setPipelineWaitStatus(statusId, text, color = "rgba(141,224,255,.75)") {
      if (statusId === "resumeAnalysisStatus") setResumeAnalysisStatus(text, color);
      else setHeaderStatus(statusId, text, color);
    }

    async function waitForResumeAnalysis(statusId, timeoutMs = 300000) {
      if (lastAnalysisData) return true;

      if (!resumeAnalysisPending) {
        const file = document.getElementById("resumeUpload")?.files?.[0];
        if (!file) {
          setPipelineWaitStatus(statusId, "⚠ Resume PDF not found — please re-upload your resume.", "rgba(251,171,156,.9)");
          return false;
        }
        setPipelineWaitStatus(statusId, "Starting resume analysis…", "rgba(141,224,255,.75)");
        analyzeResumeInBackground(file);
      }

      const startedAt = Date.now();
      let lastRemaining = null;
      while ((resumeAnalysisPending || !lastAnalysisData) && Date.now() - startedAt < timeoutMs) {
        const remaining = Math.max(0, Math.ceil((timeoutMs - (Date.now() - startedAt)) / 1000));
        if (remaining !== lastRemaining) {
          lastRemaining = remaining;
          setPipelineWaitStatus(statusId, `Waiting for resume analysis… ${remaining}s`, "rgba(141,224,255,.75)");
        }

        if (!resumeAnalysisPending && !lastAnalysisData) {
          const resumeStatus = document.getElementById("resumeAnalysisStatus")?.textContent?.trim() || "";
          if (/failed|timed out|requires|credit|empty|could not|upgrade/i.test(resumeStatus)) {
            setPipelineWaitStatus(
              statusId,
              resumeStatus.startsWith("⚠") ? resumeStatus : `⚠ ${resumeStatus}`,
              "rgba(251,171,156,.9)"
            );
            return false;
          }
        }

        await new Promise(r => setTimeout(r, 500));
      }

      if (lastAnalysisData) return true;
      setPipelineWaitStatus(statusId, "⚠ Resume analysis did not complete.", "rgba(251,171,156,.9)");
      return false;
    }

    function getCompatibleColorSchemes(data) {
      const text = [
        data?.resume_facts?.identity?.major,
        data?.resume_facts?.identity?.specialization,
        data?.resume_resolved?.target_role?.industry,
        data?.resume_resolved?.target_role?.role_title,
        data?.resume_strategy?.motifs?.broad_primary_domain,
        data?.resume_strategy?.editorial_direction?.color_strategy
      ].filter(Boolean).join(" ").toLowerCase();

      const fallbackPalettes = (() => {
        // Design rule: within a set, at least background + primary differ across
        // palettes so the choices feel meaningfully distinct — not "same navy,
        // different accent." Include at least one light-background option per
        // set where it fits, and vary warm vs cool by palette.
        if (!text) return [
          {
            how_used: "Dark professional — navy structure with emerald accent.",
            base_colors: { background: "#0f172a", foreground: "#f8fafc", primary: "#2563eb", secondary: "#94a3b8", accent: "#22c55e" }
          },
          {
            how_used: "Warm editorial — cream canvas, deep espresso ink, terracotta emphasis.",
            base_colors: { background: "#fdf6ec", foreground: "#2b1f18", primary: "#b8410e", secondary: "#8a7862", accent: "#e6a545" }
          }
        ];
        if (/bio|chem|health|medical|nurs|clinic|pharma|environment|ecolog|lab|science/.test(text)) return [
          {
            how_used: "Clinical dark — deep slate canvas, medical-blue primary, lab-green accent.",
            base_colors: { background: "#102a43", foreground: "#f8fbff", primary: "#2c7be5", secondary: "#9fb3c8", accent: "#2bb673" }
          },
          {
            how_used: "Field-research light — cream paper canvas, forest-green ink, mineral-teal primary.",
            base_colors: { background: "#f6f4ee", foreground: "#1b3a30", primary: "#0e766e", secondary: "#8a9a8f", accent: "#c78538" }
          },
          {
            how_used: "Molecular indigo — indigo depth, violet-purple primary, pale cyan detail.",
            base_colors: { background: "#1e1b4b", foreground: "#eef2ff", primary: "#8b5cf6", secondary: "#a5b4c8", accent: "#67e8f9" }
          }
        ];
        if (/engineer|electrical|mechanical|computer|software|data|ai|robot|technical|hardware|systems|cyber/.test(text)) return [
          {
            how_used: "Signal-lab dark — near-black canvas, electric-blue primary, mint accent.",
            base_colors: { background: "#0b132b", foreground: "#f5faff", primary: "#3a86ff", secondary: "#98a7c1", accent: "#2ec4b6" }
          },
          {
            how_used: "Blueprint light — off-white canvas, engineering-graphite ink, blueprint-blue primary, safety-orange accent.",
            base_colors: { background: "#f7f5f0", foreground: "#232b36", primary: "#1e4b8f", secondary: "#7d8798", accent: "#e07b1a" }
          },
          {
            how_used: "Neon-terminal — deep purple-black canvas, magenta primary, cyan accent.",
            base_colors: { background: "#1a0b2e", foreground: "#f0e8ff", primary: "#d946ef", secondary: "#8b7aa1", accent: "#06e2f0" }
          }
        ];
        if (/business|finance|account|econom|market|consult|admin|operations|sales/.test(text)) return [
          {
            how_used: "Executive dark — navy structure, gold accent, restrained gray support.",
            base_colors: { background: "#14213d", foreground: "#fffdf7", primary: "#1d4ed8", secondary: "#9ca3af", accent: "#d4a017" }
          },
          {
            how_used: "Boardroom light — bone-white canvas, deep-emerald primary, burgundy accent.",
            base_colors: { background: "#f8f5ee", foreground: "#1b2417", primary: "#0f5132", secondary: "#8a8578", accent: "#8b1a2b" }
          },
          {
            how_used: "Fintech twilight — graphite canvas, teal primary, saffron accent.",
            base_colors: { background: "#1f2933", foreground: "#f8fafc", primary: "#0f766e", secondary: "#a7b0bb", accent: "#f7b955" }
          }
        ];
        if (/design|art|media|film|architecture|creative|illustration|fashion/.test(text)) return [
          {
            how_used: "Studio noir — plum-black canvas, magenta primary, coral pop.",
            base_colors: { background: "#2d1e2f", foreground: "#fff7fb", primary: "#c026d3", secondary: "#b8a3b9", accent: "#fb7185" }
          },
          {
            how_used: "Gallery light — bone-cream canvas, ink-black text, ultramarine primary, cadmium-red accent.",
            base_colors: { background: "#f4efe6", foreground: "#181818", primary: "#1e40af", secondary: "#8a8378", accent: "#d63a2f" }
          },
          {
            how_used: "Editorial spice — warm charcoal canvas, terracotta primary, citron accent.",
            base_colors: { background: "#2f2a24", foreground: "#fffbeb", primary: "#c25a2b", secondary: "#b9afa1", accent: "#e2c744" }
          }
        ];
        if (/education|teaching|psych|social|history|english|policy|community|public/.test(text)) return [
          {
            how_used: "Warm study dark — indigo depth, amber warmth, coral highlight.",
            base_colors: { background: "#243b53", foreground: "#fffdf7", primary: "#4f46e5", secondary: "#a8b2c1", accent: "#f59e0b" }
          },
          {
            how_used: "Bright classroom — buttermilk canvas, deep-plum ink, chalkboard-green primary.",
            base_colors: { background: "#faf3e0", foreground: "#3b2145", primary: "#2b5f45", secondary: "#a1907f", accent: "#c94a3f" }
          },
          {
            how_used: "Community teal — deep teal canvas, sky-blue primary, warm-coral accent.",
            base_colors: { background: "#164e63", foreground: "#fffaf7", primary: "#38bdf8", secondary: "#b6c2c9", accent: "#fb7185" }
          }
        ];
        return [
          {
            how_used: "Dark professional — navy structure with emerald accent.",
            base_colors: { background: "#0f172a", foreground: "#f8fafc", primary: "#2563eb", secondary: "#94a3b8", accent: "#22c55e" }
          },
          {
            how_used: "Warm editorial — cream canvas, deep espresso ink, terracotta emphasis.",
            base_colors: { background: "#fdf6ec", foreground: "#2b1f18", primary: "#b8410e", secondary: "#8a7862", accent: "#e6a545" }
          }
        ];
      })();

      const candidates = [
        data?.resume_strategy?.compatible_color_schemes,
        data?.compatible_color_schemes,
        data?.resume_resolved?.compatible_color_schemes,
        data?.resume_strategy?.website_copy_seed?.compatible_color_schemes,
        data?.color_strategy?.compatible_color_schemes
      ];
      const ai = candidates.find(arr => Array.isArray(arr) && arr.length) || [];
      // Show AI palettes first (they're tailored to the specific resume), then
      // the rule-based fallbacks derived from the major/specialization keywords.
      // The renderer dedupes by hex signature, so any accidental overlap is
      // collapsed automatically. If the AI hasn't returned anything yet, the
      // fallback set stands alone so the user always sees something.
      const combined = [...ai, ...fallbackPalettes];
      // Tag each palette with its origin so the renderer / labels can
      // distinguish them if useful. Uses a fresh object per palette to avoid
      // mutating the underlying analysis JSON in place.
      const tagged = combined.map((p, idx) => ({
        ...p,
        _paletteSource: idx < ai.length ? "ai" : "rule"
      }));
      return tagged.length ? tagged : fallbackPalettes;
    }

    function hasUsablePaletteData(data) {
      return getCompatibleColorSchemes(data).some(scheme => {
        if (Array.isArray(scheme?.colors)) {
          return scheme.colors.some(color => !!normalizeToHex(color));
        }
        if (scheme?.base_colors) {
          // AI colour-scheme payloads are written in role names, not slots.
          return LEGACY_ROLE_KEYS.some(role => !!normalizeToHex(scheme.base_colors?.[role]));
        }
        return LEGACY_ROLE_KEYS.some(role => !!normalizeToHex(scheme?.[role])) ||
          ["primary", "secondary", "tertiary", "accent2", "accent1"].some(slot => !!normalizeToHex(scheme?.[slot]));
      });
    }

    function resumeCacheKey(file) {
      return `resumeAnalysis_v5:${file.name}:${file.size}:${file.lastModified}`;
    }

    // Guard against caching error blobs like { error: "Netlify Blobs has generated
    // an internal error (401 status code)" }. A well-formed analysis always carries
    // an identity.name (either at resume_facts.identity or the top-level identity).
    function isValidResumeAnalysis(data) {
      if (!data || typeof data !== "object") return false;
      if (data.status === "error") return false;
      const identity = data?.resume_facts?.identity ?? data?.identity;
      const name = String(identity?.name || "").trim();
      if (!name) return false;
      // If the payload also carries a top-level `error` string, treat it as poisoned.
      if (typeof data.error === "string" && data.error.trim()) return false;
      return true;
    }

    function jobAdCacheKey(rawText) {
      // Include resume file identity so cache is invalidated when resume changes
      const file = resumeUpload?.files?.[0];
      const resumeId = file ? `${file.name}:${file.size}:${file.lastModified}` : "no-resume";
      // Include desired job position so different targets don't share a cache entry
      const desiredRole = document.getElementById("desiredRole")?.value?.trim() || "";
      // Use text length + first/last 40 chars as a lightweight fingerprint
      const snippet = rawText.slice(0, 40) + rawText.slice(-40);
      return `jobAdAnalysis_v1:${resumeId}:${desiredRole}:${rawText.length}:${snippet}`;
    }

    async function analyzeResumeInBackground(file) {
      // Only PDFs are supported for analysis
      if (file.type && !file.type.includes("pdf")) {
        setResumeAnalysisStatus("Analysis requires a PDF. Upload complete.", "rgba(234,240,255,.5)");
        return;
      }

      // Bump run ID — any in-flight poll loop will see its ID is stale and exit.
      // Clear the previous countdown immediately (synchronous — before any await)
      // so only one timer is ever running.
      const myRunId = ++_resumeAnalysisRunId;
      clearInterval(_analysisCountdownTimer);
      _analysisCountdownTimer = null;

      // Check localStorage cache before hitting the API
      let cachedData = null;
      try {
        const cached = localStorage.getItem(resumeCacheKey(file));
        if (cached) {
          const parsed = JSON.parse(cached);
          if (isValidResumeAnalysis(parsed) && hasUsablePaletteData(parsed)) {
            cachedData = parsed;
          } else {
            localStorage.removeItem(resumeCacheKey(file));
          }
        }
      } catch {}
      if (cachedData) {
        lastAnalysisData = cachedData;
        if (isDebugMode()) resumeAnalysisCache = cachedData;
        setResumeAnalysisStatus("✓ Resume analyzed (cached)", "rgba(118,176,34,.9)");
        populateResumeDebugPanel(cachedData);
        renderSuggestedPalettes(cachedData);
        const notice = document.getElementById("resumePendingNotice");
        if (notice) notice.style.display = "none";
        return;
      }

      // No cache — a credit will be consumed; check before calling the API
      if (!requireCredits()) {
        setResumeAnalysisStatus("No credits remaining — upgrade to analyze your resume.", "rgba(251,171,156,.8)");
        return;
      }

      resumeAnalysisPending = true;
      updateSubmitReadiness();

      let base64;
      try {
        base64 = await readFileAsBase64(file);
      } catch (e) {
        if (myRunId !== _resumeAnalysisRunId) return;
        resumeAnalysisPending = false;
        updateSubmitReadiness();
        setResumeAnalysisStatus("Could not read resume file.", "rgba(251,171,156,.8)");
        return;
      }

      // Another run may have started while the file was being read
      if (myRunId !== _resumeAnalysisRunId) return;

      const major          = document.getElementById("major")?.value?.trim() || "";
      const specialization = document.getElementById("specialization")?.value?.trim() || "";
      const provider       = getAnalysisProvider();

      // Generate a unique jobId for this analysis run
      const jobId = "resume_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);

      _analysisCountdownTimer = startAnalysisCountdown(300);

      // Submit to background function (returns 202 immediately)
      try {
        const submitRes = await fetch("/.netlify/functions/analyzeResume-background", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId, resumePdfBase64: base64, resumeMime: file.type || "application/pdf", major, specialization, provider, userId: currentUserId() })
        });
        if (!submitRes.ok) {
          if (myRunId !== _resumeAnalysisRunId) return;
          clearInterval(_analysisCountdownTimer); _analysisCountdownTimer = null;
          resumeAnalysisPending = false;
          updateSubmitReadiness();
          setResumeAnalysisStatus("Resume analysis failed (could not start).", "rgba(251,171,156,.8)");
          return;
        }
      } catch (e) {
        if (myRunId !== _resumeAnalysisRunId) return;
        clearInterval(_analysisCountdownTimer); _analysisCountdownTimer = null;
        resumeAnalysisPending = false;
        updateSubmitReadiness();
        setResumeAnalysisStatus("Resume analysis failed (network error).", "rgba(251,171,156,.8)");
        return;
      }

      // Poll getPreviewResult until done or timeout
      const POLL_INTERVAL_MS = 2500;
      const POLL_TIMEOUT_MS  = 300000; // 5 minutes // 3 minutes max
      const pollStart = Date.now();

      const poll = async () => {
        if (myRunId !== _resumeAnalysisRunId) return; // superseded — new run already cleared the timer
        if (!resumeAnalysisPending) return; // cancelled externally (e.g. new file uploaded)
        if (Date.now() - pollStart > POLL_TIMEOUT_MS) {
          clearInterval(_analysisCountdownTimer); _analysisCountdownTimer = null;
          resumeAnalysisPending = false;
          updateSubmitReadiness();
          setResumeAnalysisStatus("Resume analysis timed out — try again.", "rgba(251,171,156,.8)");
          return;
        }

        let result;
        try {
          const res = await fetch(`/.netlify/functions/getPreviewResult?jobId=${encodeURIComponent(jobId)}`);
          const text = await res.text();
          try { result = JSON.parse(text); } catch { result = null; }
        } catch {
          // Network blip — keep polling
          setTimeout(poll, POLL_INTERVAL_MS);
          return;
        }

        if (!result || result.status === "pending") {
          setTimeout(poll, POLL_INTERVAL_MS);
          return;
        }

        clearInterval(_analysisCountdownTimer); _analysisCountdownTimer = null;
        resumeAnalysisPending = false;
        updateSubmitReadiness();

        // Treat any non-"done" response (including a naked `{ error: "..." }` from
        // getPreviewResult's own 500 handler) as an error. Otherwise the fall-through
        // below would cache that error blob as if it were valid analysis data.
        if (result.status !== "done") {
          if (result.quota) {
            setResumeAnalysisStatus("");
            showUpgradePrompt(result);
            return;
          }
          setResumeAnalysisStatus("Resume analysis failed: " + (result.error || "Unknown error"), "rgba(251,171,156,.8)");
          return;
        }

        // result.status === "done" — strip the status field to get the analysis data
        const data = Object.fromEntries(Object.entries(result).filter(([k]) => k !== "status"));

        if (!data || Object.keys(data).length === 0) {
          setResumeAnalysisStatus("Resume analysis returned empty data.", "rgba(251,171,156,.8)");
          return;
        }

        // Ensure form-supplied values win over AI inferences
        const identity = data.resume_facts?.identity ?? data.identity;
        if (identity) {
          if (major)          identity.major          = major;
          if (specialization) identity.specialization = specialization;
        }

        // Persist to localStorage for reuse after refresh — but only if the payload
        // is a real analysis. Guards against caching error blobs (e.g. Netlify Blobs
        // 401 responses) that would otherwise poison future runs against this file.
        if (isValidResumeAnalysis(data)) {
          try { localStorage.setItem(resumeCacheKey(file), JSON.stringify(data)); } catch {}
        } else {
          try { localStorage.removeItem(resumeCacheKey(file)); } catch {}
          setResumeAnalysisStatus("Resume analysis returned incomplete data — try again.", "rgba(251,171,156,.8)");
          return;
        }
        onCreditUsed();

        lastAnalysisData = data;
        if (isDebugMode()) resumeAnalysisCache = data;
        else               resumeAnalysisCache = null;

        setResumeAnalysisStatus("✓ Resume analyzed", "rgba(118,176,34,.9)");
        populateResumeDebugPanel(data);
        renderSuggestedPalettes(data);
        // Clear the pending notices now that analysis is done
        const notice = document.getElementById("resumePendingNotice");
        if (notice) notice.style.display = "none";
        const palMsg = document.getElementById("suggestedPalettesMsg");
        if (palMsg && palMsg.textContent === "Analyzing resume…") palMsg.textContent = "";
      };

      setTimeout(poll, POLL_INTERVAL_MS);
    }

    // Enter in Major field while containing "DEBUG" activates debug mode immediately
    document.getElementById("major")?.addEventListener("keydown", e => {
      if (e.key !== "Enter") return;
      if (!isDebugMode()) return;
      e.preventDefault();
      updateDebugBanner();
      const msg = getFieldMsg("major");
      if (msg) {
        msg.textContent = "🐛 Debug mode active";
        msg.style.color = "rgba(251,171,156,.9)";
        setTimeout(() => { if (msg.textContent.startsWith("🐛")) msg.textContent = ""; }, 2500);
      }
    });

    // ----------------------------
    // Step/page navigation (Page 0..4)
    // ----------------------------
    const PAGES = [
      { id: "page0", label: "0 Overview" },
      { id: "page1", label: "1 Resume" },
      { id: "page2", label: "2 Job" },
      { id: "page3", label: "3 Design" },
      { id: "page4", label: "4 Colors" },
      { id: "page5b", pageId: "page4", label: "5 Edit" },
      { id: "page5c", pageId: "page4", label: "6 Publish" },
    ];
    let currentStep = 0;

    const stepPills = document.getElementById("stepPills");
    const stepLabel = document.getElementById("stepLabel");
    const progressBar = document.getElementById("progressBar");

    function getPageId(entry){ return entry.pageId ?? entry.id; }
    function activePageId(){ return getPageId(PAGES[currentStep]); }

    let pillNavUnlocked = false;

    function renderStepUI(){
      const activePageId = getPageId(PAGES[currentStep]);
      stepPills.innerHTML = "";
      PAGES.forEach((p, idx) => {
        if (idx === 0) return; // skip Overview pill
        const pill = document.createElement("div");
        pill.className = "pill" + (getPageId(p) === activePageId ? " active" : "");
        pill.textContent = p.label;
        if (pillNavUnlocked) {
          pill.style.cursor = "pointer";
          pill.addEventListener("click", () => setStep(idx));
        }
        stepPills.appendChild(pill);
      });
      stepPills.style.display = currentStep > 0 ? "flex" : "none";
      stepLabel.textContent = currentStep > 0 ? `Step ${currentStep} of ${PAGES.length - 1}` : "";
      const pct = currentStep > 0 ? (currentStep / (PAGES.length - 1)) * 100 : 0;
      progressBar.style.width = `${pct}%`;
    }

    function moveSharedStatusPanel() {
      const panel = document.getElementById("headerStatusPanel");
      if (!panel) return;
      const slotIdByPage = {
        page1: "statusSlotPage1",
        page2: "statusSlotPage2",
        page3: "statusSlotPage3",
        page4: "statusSlotPage4",
      };
      const target = document.getElementById(slotIdByPage[activePageId()] || "");
      if (target && panel.parentElement !== target) target.appendChild(panel);
      panel.classList.toggle("hidden", !target);
      syncResumeFooterStatus();
    }

    function setStep(step){
      currentStep = Math.max(0, Math.min(PAGES.length - 1, step));
      if (currentStep >= 5) pillNavUnlocked = true;
      const activePageId = getPageId(PAGES[currentStep]);
      const seen = new Set();
      PAGES.forEach(p => {
        const pageId = getPageId(p);
        if (seen.has(pageId)) return;
        seen.add(pageId);
        const el = document.getElementById(pageId);
        if (el) el.classList.toggle("hidden", pageId !== activePageId);
      });
      // Show debug panel on pages 2-5 (steps 2+), hide on overview/resume
      if (isDebugMode()) {
        document.getElementById("stagesDebugSection")?.classList.toggle("hidden", currentStep < 2);
      }
      renderStepUI();
      moveSharedStatusPanel();
      restorePersistentHeaderStatuses();
      window.scrollTo({ top: 0, behavior: "smooth" });
      if (currentStep === 3) updateTemplateUI();
      if (currentStep === 4) renderSuggestedPalettes();
      if (currentStep === 4) setOpenEditorReady(true);
    }

    // ----------------------------
    // Helpers: double-click reset
    // ----------------------------
    function makeDoubleClickReset(buttonEl, resetFn){
      let lastClick = 0;
      buttonEl.addEventListener("click", () => {
        const now = Date.now();
        if (now - lastClick < 1200) {
          lastClick = 0;
          resetFn();
          buttonEl.textContent = "Reset (done)";
          setTimeout(() => buttonEl.textContent = "Reset (double-click)", 900);
        } else {
          lastClick = now;
          buttonEl.textContent = "Click again to confirm reset";
          setTimeout(() => {
            if (Date.now() - lastClick >= 1200) buttonEl.textContent = "Reset (double-click)";
          }, 1200);
        }
      });
    }

    // ----------------------------
    // Helpers: downloads / clipboard
    // ----------------------------
    function downloadText(filename, text, mime="text/plain"){
      const blob = new Blob([text], { type: `${mime};charset=utf-8` });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 600);
    }

    // Package the portfolio as a ZIP: index.html + hero.png (relative reference).
    // Falls back to a single self-contained HTML if JSZip is unavailable or image fetch fails.
    async function downloadPortfolioAsZip(html, zipName = "portfolio") {
      const urlPattern = /\/\.netlify\/functions\/getPreviewImage\?key=[^"') \n]+/g;
      const imageUrls = [...new Set(html.match(urlPattern) || [])];

      if (!imageUrls.length || typeof JSZip === "undefined") {
        // No image or no JSZip — fall back to single HTML file with data URI
        if (imageUrls.length) {
          try {
            const res = await fetch(imageUrls[0]);
            if (res.ok) {
              const blob = await res.blob();
              const dataUri = await new Promise(r => { const fr = new FileReader(); fr.onloadend = () => r(fr.result); fr.readAsDataURL(blob); });
              html = html.replaceAll(imageUrls[0], dataUri);
            }
          } catch {}
        }
        downloadText(`${zipName}.html`, html, "text/html");
        return;
      }

      // Fetch the first image (there's only one masthead per portfolio)
      let imgBytes = null;
      try {
        const res = await fetch(imageUrls[0]);
        if (res.ok) imgBytes = await res.arrayBuffer();
      } catch {}

      // Rewrite all image URL occurrences to the relative filename
      const heroFilename = "hero.png";
      let indexHtml = html;
      for (const url of imageUrls) {
        indexHtml = indexHtml.replaceAll(url, `./${heroFilename}`);
      }

      const zip = new JSZip();
      zip.file("index.html", indexHtml);
      if (imgBytes) zip.file(heroFilename, imgBytes);

      const zipBlob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(zipBlob);
      a.download = `${zipName}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 600);
    }
    function copyToClipboard(text, btn){
      const label = btn?.textContent;
      const done = () => {
        if (!btn) return;
        btn.textContent = "Copied!";
        btn.style.background = "#4CAF50";
        btn.style.color = "#fff";
        setTimeout(() => {
          btn.textContent = label;
          btn.style.background = "";
          btn.style.color = "";
        }, 1800);
      };
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallback(text, done));
      } else {
        fallback(text, done);
      }
    }
    function fallback(text, done){
      const el = document.createElement("textarea");
      el.value = text;
      el.style.cssText = "position:fixed;opacity:0;pointer-events:none";
      document.body.appendChild(el);
      el.select();
      try { document.execCommand("copy"); done(); } catch {}
      document.body.removeChild(el);
    }

    // ----------------------------
    // Page 1: template screenshot preview
    // ----------------------------
    const templateScreenshotInput   = document.getElementById("templateScreenshot");
    const templateScreenshotPreview = document.getElementById("templateScreenshotPreview");
    const templateScreenshotImg     = document.getElementById("templateScreenshotImg");
    templateScreenshotInput?.addEventListener("change", async () => {
      const file = templateScreenshotInput.files?.[0];
      if (file && file.type.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = e => {
          templateScreenshotImg.src = e.target.result;
          templateScreenshotPreview.style.display = "block";
        };
        reader.readAsDataURL(file);
        uploadedImagePalette = await inferPaletteFromImageFile(file);
      } else {
        templateScreenshotPreview.style.display = "none";
        templateScreenshotImg.src = "";
        uploadedImagePalette = null;
      }
      renderSuggestedPalettes();
    });

    // ----------------------------
    // Page 1: headshot preview
    // ----------------------------
    const headshotInput   = document.getElementById("headshot");
    const headshotPreview = document.getElementById("headshotPreview");
    const headshotImg     = document.getElementById("headshotImg");
    headshotInput?.addEventListener("change", () => {
      const file = headshotInput.files?.[0];
      if (file && file.type.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = e => {
          headshotImg.src = e.target.result;
          headshotPreview.style.display = "block";
        };
        reader.readAsDataURL(file);
      } else {
        headshotPreview.style.display = "none";
        headshotImg.src = "";
      }
    });

    // ----------------------------
    // Page 1: resume file input
    // ----------------------------
    const resumeUpload = document.getElementById("resumeUpload");

    // ----------------------------
    // Template list — populate datalist dynamically, cached in localStorage for 24h
    // ----------------------------
    const TEMPLATE_CACHE_KEY = "templateKeywordsCache";
    const TEMPLATE_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

    // Populate the #modelTemplate <select> with the curated template list from
    // /templates/templates.json. Kept alphabetized so users can scan easily.
    // Preserves the "— Select a template —" placeholder option at index 0 and
    // (if the user has already picked one) re-selects it after re-populating.
    function applyTemplatesToSelect(templates) {
      const sel = document.getElementById("modelTemplate");
      if (!sel || !Array.isArray(templates) || templates.length === 0) return;
      const previous = sel.value;
      const sorted = templates.slice().sort((a, b) => a.localeCompare(b));
      sel.innerHTML =
        `<option value="" disabled${previous ? "" : " selected"}>— Select a template —</option>` +
        sorted.map(t => `<option value="${t}"${t === previous ? " selected" : ""}>${t}</option>`).join("");
    }

    async function loadTemplateSuggestions({ force = false } = {}) {
      const btn = document.getElementById("refreshTemplateList");
      // Try cache first (unless forced)
      if (!force) {
        try {
          const cached = JSON.parse(localStorage.getItem(TEMPLATE_CACHE_KEY) || "null");
          if (cached && Date.now() - cached.timestamp < TEMPLATE_CACHE_TTL) {
            applyTemplatesToSelect(cached.templates);
            return;
          }
        } catch {}
      }

      if (btn) { btn.textContent = "…"; btn.disabled = true; }
      try {
        const res = await fetch("/templates/templates.json");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (Array.isArray(data.templates) && data.templates.length > 0) {
          applyTemplatesToSelect(data.templates);
          localStorage.setItem(TEMPLATE_CACHE_KEY, JSON.stringify({ templates: data.templates, timestamp: Date.now() }));
        }
      } catch { /* silently skip */ }
      finally {
        if (btn) { btn.textContent = "↻"; btn.disabled = false; }
      }
    }

    loadTemplateSuggestions();
    document.getElementById("refreshTemplateList")?.addEventListener("click", () => loadTemplateSuggestions({ force: true }));
    document.getElementById("resetTemplateKeyword")?.addEventListener("click", () => {
      const input = document.getElementById("modelTemplate");
      if (input) input.value = "";
      sampleColors            = null;
      lastExtractedUrl        = "";
      extractedTemplateCache  = null;
      lastExtractedTemplate   = "";
      normalizedTemplateResult = null;
      normalizeTemplatePending = null;
      uploadedImagePalette = null;
      ++_normalizeRunId;
      templatePaletteRendered = false;
      userHasSelectedPalette  = false;
      userHasCustomizedColors = false;
      paletteSuggestionsLocked = false;
      displayedSuggestedPalettes = [];
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      const sampleColorsBar = document.getElementById("sampleColorsBar");
      const sampleColorsStatus = document.getElementById("sampleColorsStatus");
      const useSampleColors = document.getElementById("useSampleColors");
      const sampleColorsOverlay = document.getElementById("sampleColorsOverlay");
      if (sampleColorsBar) sampleColorsBar.style.display = "none";
      if (sampleColorsStatus) sampleColorsStatus.textContent = "";
      if (useSampleColors) useSampleColors.checked = false;
      if (sampleColorsOverlay) sampleColorsOverlay.style.display = "none";
      updateTemplateCopyrightVisibility();
      updateTemplateUI();
      setTemplateExtractStatus("");
      renderSuggestedPalettes();
      updateSubmitReadiness();
    });

    // Convert a user-entered label → local file path.
    // Labels are subject first names (see templates/templates.json), and the
    // directory name matches the lowercased first name.
    // "Marcus"   → /templates/marcus/sample.html
    // "Hal"      → /templates/hal/sample.html
    // "Mellissa" → /templates/mellissa/sample.html
    function templateLabelToPath(val) {
      const slug = val.trim().toLowerCase().replace(/\s+/g, "-");
      return `/templates/${slug}/sample.html`;
    }

    // ----------------------------
    // Template extraction cache
    // ----------------------------
    let extractedTemplateCache = null;   // { templateHtml, rawTemplateHtml, mastheadMeta, embeddedJson, templateMode, templateInputKind }
    let templatePaletteRendered = false; // true once template palette has been auto-applied; resets on template clear
    let userHasSelectedPalette  = false; // true once user actively picks any palette/theme; resets on template clear
    let paletteSuggestionsLocked = false; // true once visible suggestions should stop being replaced by later analysis
    let displayedSuggestedPalettes = []; // current visible palette rows, preserved when late arrivals appear
    let selectedSuggestedPaletteKey = ""; // selected suggested palette, preserved across rerenders
    let selectedPaletteComplements = null; // role → complement color for split swatches
    let uploadedImagePalette = null;     // semantic palette inferred directly from an uploaded screenshot/template image
    let extractTemplatePending = null;   // holds the in-flight extraction promise
    let lastExtractedTemplate = "";      // URL or file name to avoid redundant calls
    let extractTicker = null;            // active countdown interval — cleared on each new extraction
    let normalizeTemplatePending = null; // in-flight preprocessing promise (option 2 file upload)
    let normalizedTemplateResult = null; // { normalizedHtml, annotated, mastheadMeta } once preprocessing completes
    let _normalizeRunId = 0;             // epoch counter to abort stale preprocessing poll loops

    function setTemplateExtractStatus(text, color = "rgba(234,240,255,.6)") {
      const el = document.getElementById("templateExtractStatus");
      if (el) { el.textContent = text; el.style.color = color; }
    }

    function populateTemplateExtractPanel(result) {
      const jsonStr  = result?.embeddedJson ? JSON.stringify(result.embeddedJson, null, 2) : null;
      const htmlStr  = result?.templateHtml || null;

      // Activate spec.json buttons whenever the template has loaded (same caching as template.html).
      // If there's no embedded JSON, show a placeholder object.
      const specStr  = htmlStr ? (jsonStr ?? JSON.stringify({ note: "no embedded spec" }, null, 2)) : null;
      wireDebugRow("TemplateJson", specStr, "spec.json");

      const dlHtml = document.getElementById("dlTemplateHtml");
      const vwHtml = document.getElementById("vwTemplateHtml");
      [dlHtml, vwHtml].forEach(btn => {
        if (!btn) return;
        btn.disabled = !htmlStr;
        btn.style.opacity = htmlStr ? "" : "0.35";
        btn.style.cursor  = htmlStr ? "" : "not-allowed";
      });
      if (htmlStr) {
        if (dlHtml) dlHtml.onclick = () => downloadText("template.html", htmlStr, "text/html");
        if (vwHtml) vwHtml.onclick = () => {
          const blob = new Blob([htmlStr], { type: "text/html" });
          window.open(URL.createObjectURL(blob), "_blank");
        };
      }

      // Apply colors from the embedded JSON default_color_scheme (overrides resume colors)
      const colors = result.embeddedJson?.default_color_scheme;
      if (shouldUseInputPalette() && Array.isArray(colors) && colors.length >= 1) {
        const mapped = mapAiPaletteToUiSlots(colors);
        if (Object.keys(mapped).length) {
          sampleColors = { ...sampleColors, ...mapped };
          applyColors(sampleColors);
        }
      }
    }

    function extractTemplateInBackground() {
      if (extractTemplatePending) return extractTemplatePending; // join in-flight call
      extractTemplatePending = _doExtractTemplate().finally(() => {
        extractTemplatePending = null;
        updateSubmitReadiness();
      });
      updateSubmitReadiness();
      return extractTemplatePending;
    }

    function buildWebsiteFunctionPath() {
      const host = window.location.hostname;
      return (host === "localhost" || host === "127.0.0.1" || host === "::1")
        ? "/.netlify/functions/buildWebsite"
        : "/.netlify/functions/buildWebsite-background";
    }

    function templateExtractionRequired() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      return !!source && source !== "none";
    }

    function hasUsableExtractedTemplate() {
      return !!extractedTemplateCache?.templateHtml;
    }

    // Submits an uploaded sample HTML to the backend for the same annotate +
    // color-normalize preprocessing that templates/<name>/annotated.html gets
    // offline. Polls until done, then stores result in normalizedTemplateResult.
    async function doPreprocessTemplate(sampleHtml) {
      const myRunId = ++_normalizeRunId;
      normalizedTemplateResult = null;
      const jobId = "preprocess_" + crypto.randomUUID();
      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "preprocessTemplate",
            jobId,
            sampleHtml,
            provider: getAnalysisProvider(),
            userId: currentUserId()
          })
        });
        if (!res.ok && res.status !== 202) return null;
      } catch { return null; }

      // 5 minutes: preprocessing is now two stages (a 32k-token annotation call
      // followed by deterministic colorization), not the single call it replaced.
      const startTime = Date.now();
      while (Date.now() - startTime < 300000) {
        await new Promise(r => setTimeout(r, 3000));
        if (myRunId !== _normalizeRunId) return null; // superseded by newer call
        try {
          const pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${encodeURIComponent(jobId)}`);
          const parsed = await readJsonResponseSafely(pollRes);
          const data = pollRes.ok ? parsed.data : null;
          if (data?.status === "done") {
            normalizedTemplateResult = {
              normalizedHtml: data.normalizedHtml,
              annotated: !!data.annotated,
              mastheadMeta: data.mastheadMeta || null
            };
            return normalizedTemplateResult;
          }
          if (data?.status === "error") return null;
        } catch {}
      }
      return null;
    }

    async function waitForTemplateExtraction(statusId) {
      if (!extractTemplatePending || !templateExtractionRequired()) return;
      setHeaderStatus(statusId, "Website drafter waiting for design…", "rgba(141,224,255,.6)");
      try {
        await extractTemplatePending;
      } catch {
        // _doExtractTemplate already sets user-facing error state; downstream stages will proceed
        // with whatever template state is available.
      }
    }

    async function _doExtractTemplate() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (!source) return;
      if (source === "none") {
        setTemplateExtractStatus("Design options selected", "rgba(234,240,255,.45)");
        tracePortfolioPipeline("template-extract:none", { source });
        return;
      }

      // Keyword source defaults to annotated (slot-fill path); file uploads stay on analysis/braid.
      const extractMode = document.getElementById("extractTemplateMode")?.value
        || (source === "keyword" ? "annotated" : "analysis");
      tracePortfolioPipeline("template-extract:start", { source, extractMode });

      let key = "";
      let templateInputKind = "template";
      let requestBody = { provider: getAnalysisProvider(), templateMode: extractMode };

      if (source === "keyword") {
        const val = document.getElementById("modelTemplate")?.value?.trim() || "";
        if (!val || looksLikeUrl(val)) return;

        // Keyword — try pre-compiled file first, fall back to API
        const srcPath = templateLabelToPath(val);
        tracePortfolioPipeline("template-extract:keyword", { keyword: val, srcPath, extractMode });

        // Each mode has its own pre-compiled path:
        //   annotated → annotated.html  (Cheerio slot-fill)
        //   analysis  → template.html   (braid/analysis path)
        const modeFile    = extractMode === "annotated" ? "annotated" : "template";
        const compiledKey = srcPath.replace(/\/sample\.html$/, `/${modeFile}.html`);
        if (extractMode === "annotated") requestBody.targetOutputPath = compiledKey;

        // Braid path: prefer annotated.html (pre-processed offline) over raw HTML.
        // Only taken when extractMode is explicitly set to analysis/braid (debug override).
        if (extractMode === "analysis") {
          const normalizedKey = srcPath.replace(/\/sample\.html$/, "/annotated.html");
          // Cache key includes extractMode so changing the dropdown (annotated ↔ analysis)
          // invalidates this entry and forces a re-extraction in the new mode.
          const cacheKey = normalizedKey + "#" + extractMode;
          if (cacheKey === lastExtractedTemplate && hasUsableExtractedTemplate()) return;
          let html = null;
          let usedKey = srcPath;
          let rawTemplateHtml = "";
          let mastheadMeta = null;
          try {
            const normRes = await fetch(normalizedKey);
            if (normRes.ok) {
              html = await normRes.text();
              usedKey = normalizedKey;
              mastheadMeta = parseEmbeddedMastheadMeta(html);
              // annotated.html is preprocessed offline, so it arrives already
              // annotated — the same state doPreprocessTemplate produces for uploads.
              // Its palette is read from the embedded color-palette JSON by
              // buildTemplatePalette, so nothing needs parsing out here.
              normalizedTemplateResult = { normalizedHtml: html, annotated: true, mastheadMeta };
            }
          } catch {}
          if (!html) {
            try {
              const res = await fetch(srcPath);
              if (!res.ok) throw new Error(`"${srcPath}" not found (HTTP ${res.status})`);
              html = await res.text();
              rawTemplateHtml = html;
              mastheadMeta = analyzeSampleMastheadLocal(rawTemplateHtml);
            } catch (e) {
              setTemplateExtractStatus(`Could not load template: ${e.message}`, "rgba(251,171,156,.8)");
              return;
            }
          }
          lastExtractedTemplate = cacheKey;
          if (usedKey === normalizedKey && !mastheadMeta) {
            try {
              const rawRes = await fetch(srcPath);
              if (rawRes.ok) rawTemplateHtml = await rawRes.text();
            } catch {}
            mastheadMeta = analyzeSampleMastheadLocal(rawTemplateHtml);
            if (normalizedTemplateResult?.normalizedHtml === html) {
              normalizedTemplateResult = { ...normalizedTemplateResult, mastheadMeta };
            }
          }
          rawTemplateHtml = rawTemplateHtml || html;
          mastheadMeta = mastheadMeta || normalizedTemplateResult?.mastheadMeta || null;
          extractedTemplateCache = { templateHtml: html, rawTemplateHtml, mastheadMeta, embeddedJson: null, templateMode: "braid", templateInputKind: "template" };
          tracePortfolioPipeline("template-extract:loaded", {
            keyword: val,
            usedKey,
            extractMode,
            resolvedMode: "braid",
            templateHtmlLength: html.length
          });
          setTemplateExtractStatus(
            usedKey === normalizedKey ? "✓ Sample website loaded (pre-normalized)" : "✓ Sample website loaded",
            "rgba(118,176,34,.9)"
          );
          renderSuggestedPalettes();
          return;
        }

        // Same mode-aware cache key as the braid path above — without this, switching
        // the dropdown from analysis to annotated (or vice versa) wouldn't trigger
        // a fresh extraction, and the cache would keep its previously-resolved templateMode.
        if ((compiledKey + "#" + extractMode) === lastExtractedTemplate && hasUsableExtractedTemplate()) return;

        // Try pre-compiled version (fast path, no API call).
        const candidateKeys = [compiledKey];
        for (const candidateKey of candidateKeys) {
          try {
            const res = await fetch(candidateKey);
            if (!res.ok) continue;
            const templateHtml = await res.text();
            const commentMatch = templateHtml.match(/<!--\s*(\{[\s\S]*?\})\s*-->/);
            let embeddedJson = null;
            if (commentMatch) { try { embeddedJson = JSON.parse(commentMatch[1]); } catch {} }
            lastExtractedTemplate = candidateKey + "#" + extractMode;
            const isAnnotated = candidateKey.endsWith("/annotated.html");
            const resolvedMode = isAnnotated ? "annotated" : "analysis";
            extractedTemplateCache = { templateHtml, rawTemplateHtml: templateHtml, mastheadMeta: analyzeSampleMastheadLocal(templateHtml), embeddedJson, templateMode: resolvedMode, templateInputKind: "template" };
            tracePortfolioPipeline("template-extract:loaded", {
              keyword: val,
              usedKey: candidateKey,
              extractMode,
              resolvedMode,
              templateHtmlLength: templateHtml.length
            });
            const label = isAnnotated ? "✓ Template loaded" : "✓ Template loaded (analysis fallback)";
            setTemplateExtractStatus(label, "rgba(118,176,34,.9)");
            populateTemplateExtractPanel(extractedTemplateCache);
            renderSuggestedPalettes();
            return;
          } catch {}
        }

        // No pre-compiled file — fetch source HTML and send to AI extraction
        const apiKey = srcPath + "#" + extractMode;
        if (apiKey === lastExtractedTemplate && hasUsableExtractedTemplate()) return;
        try {
          const res = await fetch(srcPath);
          if (!res.ok) throw new Error(`"${srcPath}" not found (HTTP ${res.status})`);
          const html = await res.text();
          requestBody.templateHtmlBase64 = btoa(encodeURIComponent(html).replace(/%([0-9A-F]{2})/g, (_, p) => String.fromCharCode(parseInt(p, 16))));
          key = apiKey;
        } catch (e) {
          setTemplateExtractStatus(`Could not load template: ${e.message}`, "rgba(251,171,156,.8)");
          return;
        }
      } else if (source === "file") {
        const file = templateScreenshotInput?.files?.[0];
        if (!file) return;
        // Files have no pre-compiled version — include mode in key so switching re-extracts
        const fileKey = file.name + "_" + file.size + "#" + extractMode;
        if (fileKey === lastExtractedTemplate && hasUsableExtractedTemplate()) return;
        key = fileKey;
        try {
          if (file.type.startsWith("image/")) {
            setTemplateExtractStatus("Optimizing screenshot…", "rgba(141,224,255,.75)");
            const optimized = await optimizeImageForAiUpload(file);
            templateInputKind = "image-upload";
            requestBody.templateImageBase64 = optimized.base64;
            requestBody.templateImageMime   = optimized.mime;
          } else {
            const b64 = await readFileAsBase64(file);
            templateInputKind = "html-upload";
            // HTML file — for braid mode, skip AI extraction and cache raw HTML directly,
            // then preprocess it in the background into the same annotated +
            // color-normalized shape a gallery template ships with.
            if (isBraidMode()) {
              const rawHtml = atob(b64);
              lastExtractedTemplate = fileKey;
              normalizedTemplateResult = null;
              extractedTemplateCache = {
                templateHtml: rawHtml,
                rawTemplateHtml: rawHtml,
                mastheadMeta: analyzeSampleMastheadLocal(rawHtml),
                embeddedJson: null,
                templateMode: "braid",
                templateInputKind
              };
              setTemplateExtractStatus("✓ Sample website loaded — preparing template…", "rgba(118,176,34,.9)");
              renderSuggestedPalettes();
              // doPreprocessTemplate bumps _normalizeRunId synchronously, so reading it right
              // after the call yields this run's id. Needed twice below: a superseded run
              // must not report failure (the run that replaced it owns the status now), and
              // must not null out the normalizeTemplatePending that newer run just set —
              // which would tell braid nothing is in flight while preprocessing still is.
              const preprocessPromise = doPreprocessTemplate(rawHtml);
              const myNormalizeRunId  = _normalizeRunId;
              normalizeTemplatePending = preprocessPromise.finally(() => {
                if (myNormalizeRunId !== _normalizeRunId) return;
                normalizeTemplatePending = null;
                if (normalizedTemplateResult) {
                  // Swap template cache to use the preprocessed HTML
                  extractedTemplateCache = { ...extractedTemplateCache, templateHtml: normalizedTemplateResult.normalizedHtml, mastheadMeta: normalizedTemplateResult.mastheadMeta || extractedTemplateCache?.mastheadMeta || null };
                  setTemplateExtractStatus(
                    normalizedTemplateResult.annotated
                      ? "✓ Sample website loaded (annotated, colors normalized)"
                      : "✓ Sample website loaded (colors normalized)",
                    "rgba(118,176,34,.9)"
                  );
                  // The swap above is not visible on its own: the pickers still hold the
                  // preliminary guess auto-applied from the raw HTML, and they are what gets
                  // submitted. Runs before braid resumes from `await normalizeTemplatePending`,
                  // because braid awaits this composed promise, not the inner one.
                  adoptNormalizedTemplatePalette();
                } else {
                  // Preprocessing produced nothing — an error, or five minutes of polling
                  // without a result (a superseded run returned above). Say so: the status
                  // still reads "✓ Sample website loaded — preparing template…" from before
                  // the call, a ✓ that looks like success while the cache holds raw HTML and
                  // the colours on offer are still the guess.
                  setTemplateExtractStatus(
                    "⚠ Sample website loaded, but colour normalization failed — using the template's original colours.",
                    "rgba(251,171,156,.9)"
                  );
                }
              });
              return;
            }
            requestBody.templateHtmlBase64 = b64;
          }
        } catch {
          setTemplateExtractStatus("Could not read template file.", "rgba(251,171,156,.8)");
          return;
        }
      }

      if (!key) return;
      lastExtractedTemplate = key;

      const jobId = "extract_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);

      clearInterval(extractTicker); // cancel any previous countdown
      let seconds = 300;
      setTemplateExtractStatus(`Drafting design… ${seconds}s`, "rgba(141,224,255,.75)");
      extractTicker = setInterval(() => {
        seconds = Math.max(1, seconds - 1);
        setTemplateExtractStatus(`Drafting design… ${seconds}s`, "rgba(141,224,255,.75)");
      }, 1000);

      // Submit to background function (returns 202 immediately)
      try {
        const submitRes = await fetch("/.netlify/functions/extractTemplate-background", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId, ...requestBody })
        });
        if (!submitRes.ok) {
          clearInterval(extractTicker);
          setTemplateExtractStatus("Template extraction failed (could not start).", "rgba(251,171,156,.8)");
          return;
        }
      } catch (e) {
        clearInterval(extractTicker);
        setTemplateExtractStatus(`Template extraction failed: ${e?.message || e}`, "rgba(251,171,156,.8)");
        return;
      }

      // Poll for result. Keep this function pending until extraction actually
      // finishes so downstream bridge/render stages can await it correctly.
      const POLL_INTERVAL_MS = 2500;
      const POLL_TIMEOUT_MS  = 300000; // 5 minutes
      const pollStart = Date.now();

      while (true) {
        await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

        if (lastExtractedTemplate !== key) {
          clearInterval(extractTicker);
          return;
        }
        if (Date.now() - pollStart > POLL_TIMEOUT_MS) {
          clearInterval(extractTicker);
          if (lastExtractedTemplate === key && !hasUsableExtractedTemplate()) lastExtractedTemplate = "";
          setTemplateExtractStatus("Template extraction timed out — try a smaller page or upload the HTML file instead.", "rgba(251,171,156,.8)");
          return;
        }

        let result;
        try {
          const res = await fetch(`/.netlify/functions/getPreviewResult?jobId=${encodeURIComponent(jobId)}`);
          const text = await res.text();
          try { result = JSON.parse(text); } catch { result = null; }
        } catch {
          continue;
        }

        if (!result || result.status === "pending") {
          continue;
        }

        clearInterval(extractTicker);

        if (result.status === "error") {
          if (lastExtractedTemplate === key && !hasUsableExtractedTemplate()) lastExtractedTemplate = "";
          const isNetworkErr = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(result.error || "");
          const msg = isNetworkErr
            ? "Can't reach that URL from the server (DNS/network error). Save the page as HTML and use the \"Upload\" option instead."
            : "Template extraction failed: " + (result.error || "Unknown error");
          setTemplateExtractStatus(msg, "rgba(251,171,156,.8)");
          return;
        }

        const data = { templateHtml: result.templateHtml, rawTemplateHtml: result.templateHtml, mastheadMeta: null, embeddedJson: result.embeddedJson, templateMode: extractMode, templateInputKind };
        extractedTemplateCache = data;
        setTemplateExtractStatus("✓ Design ready", "rgba(118,176,34,.9)");
        populateTemplateExtractPanel(data);
        renderSuggestedPalettes();
        return;
      }
    }

    // ----------------------------
    // Page 2: sample color extraction
    // ----------------------------
    let sampleColors = null;
    let lastExtractedUrl = "";

    // Parse numbered --color-* role comments from a template's :root block.
    // Existing normalized templates may still annotate semantic roles with numbers 1–5.
    // Returns [{index, label, hex}] sorted by index.
    function parseEmbeddedColorPalette(html) {
      if (!html) return null;
      const m = html.match(/<script[^>]*id=["']color-palette["'][^>]*>([\s\S]*?)<\/script>/i);
      if (!m) return null;
      try {
        const json = JSON.parse(m[1]);
        const scheme = json?.scheme;
        if (!scheme) return null;
        const hex = role => scheme[role]?.hex || null;
        const complementHex = role => scheme[role]?.complement?.memberCount > 0 ? (scheme[role]?.complement?.hex || null) : null;
        // New format (ordinal vars from preprocessSamples): --c-1 … --c-5, ranked by
        // frequency. Old format (semantic vars): --color-primary, --color-secondary, …
        // Fall back to the old keys when the new ones aren't present so legacy templates still work.
        // Take EVERY --c-N the template declares, not the first five. Real templates carry
        // 9–18 slots, so capping at five silently truncated the palette this function exists
        // to report. --c-N maps straight onto slot cN.
        const useNew = scheme["--c-1"] || scheme["--c-2"];
        const keys = useNew
          ? Object.keys(scheme)
              .filter(k => /^--c-\d+$/.test(k))
              .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
          : ["--color-primary", "--color-secondary", "--color-tertiary", "--color-quaternary", "--color-quinary"];
        const result = {};
        const complements = {};
        keys.forEach((key, i) => {
          const slot = slotKey(i);
          result[slot] = hex(key);
          complements[slot] = complementHex(key);
        });
        if (Object.values(complements).some(Boolean)) result.__complements = complements;
        return Object.values(result).some(Boolean) ? result : null;
      } catch { return null; }
    }

    function parseRootHexVars(html) {
      if (!html) return [];
      const rootMatch = html.match(/:root\s*\{([\s\S]*?)\}/);
      if (!rootMatch) return [];
      const vars = [];
      const re = /--([\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8})/g;
      let m;
      while ((m = re.exec(rootMatch[1])) !== null) {
        vars.push({ name: m[1], hex: m[2] });
      }
      return vars;
    }

    function normalizeHex(hex) {
      if (!hex) return null;
      const h = String(hex).trim().toLowerCase();
      if (!/^#[0-9a-f]{3,8}$/.test(h)) return h;
      if (h.length === 4) return "#" + h.slice(1).split("").map(ch => ch + ch).join("");
      return h.slice(0, 7);
    }

    function getPaletteComplements(colors) {
      const raw = colors?.__complements || colors?.complements || null;
      if (!raw || typeof raw !== "object") return null;
      const complements = {};
      THEME_SLOT_KEYS.forEach(slot => {
        complements[slot] = normalizeHex(raw[slot]) || "";
      });
      return Object.values(complements).some(Boolean) ? complements : null;
    }

    function getPaletteComplementColor(colors, slot) {
      return getPaletteComplements(colors)?.[slot] || "";
    }

    function ensureSplitColorInputStyles() {
      if (document.getElementById("iw-split-color-input-style")) return;
      const style = document.createElement("style");
      style.id = "iw-split-color-input-style";
      style.textContent = `
input[type="color"].split-color::-webkit-color-swatch {
  background: linear-gradient(135deg, var(--split-main-color) 0%, var(--split-main-color) 50%, var(--split-complement-color) 50%, var(--split-complement-color) 100%) !important;
}
input[type="color"].split-color::-moz-color-swatch {
  background: linear-gradient(135deg, var(--split-main-color) 0%, var(--split-main-color) 50%, var(--split-complement-color) 50%, var(--split-complement-color) 100%) !important;
}`;
      document.head?.appendChild(style);
    }

    function updatePageColorInputSplitSwatches() {
      ensureSplitColorInputStyles();
      Object.entries(SLOT_TO_INPUT_ID).forEach(([role, id]) => {
        const input = document.getElementById(id);
        if (!input) return;
        const complementColor = selectedPaletteComplements?.[role] || "";
        input.classList.toggle("split-color", !!complementColor);
        if (!complementColor) {
          input.style.removeProperty("--split-main-color");
          input.style.removeProperty("--split-complement-color");
          return;
        }
        input.style.setProperty("--split-main-color", input.value || "#000000");
        input.style.setProperty("--split-complement-color", complementColor);
      });
    }

    function rgbToHex(r, g, b) {
      return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
    }

    function hexToRgb(hex) {
      const n = normalizeHex(hex);
      if (!n || n.length !== 7) return null;
      return {
        r: parseInt(n.slice(1, 3), 16),
        g: parseInt(n.slice(3, 5), 16),
        b: parseInt(n.slice(5, 7), 16)
      };
    }

    function clampNumber(value, min, max) {
      return Math.max(min, Math.min(max, value));
    }

    function srgbToLinearChannel(value) {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }

    function linearToSrgbChannel(value) {
      const c = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(Math.max(0, value), 1 / 2.4) - 0.055;
      return clampNumber(c, 0, 1) * 255;
    }

    function hexToOklchColor(hex) {
      const rgb = hexToRgb(hex);
      if (!rgb) return null;
      const r = srgbToLinearChannel(rgb.r);
      const g = srgbToLinearChannel(rgb.g);
      const b = srgbToLinearChannel(rgb.b);

      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
      const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
      const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

      const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
      const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
      const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
      return {
        l: L,
        c: Math.sqrt(A * A + B * B),
        h: ((Math.atan2(B, A) * 180 / Math.PI) + 360) % 360
      };
    }

    function oklchToHexColor(ok) {
      if (!ok) return "";
      const hRad = ((ok.h ?? 0) * Math.PI) / 180;
      const a = (ok.c ?? 0) * Math.cos(hRad);
      const b = (ok.c ?? 0) * Math.sin(hRad);
      const L = ok.l ?? 0;

      const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
      const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
      const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

      const l = l_ ** 3;
      const m = m_ ** 3;
      const s = s_ ** 3;

      const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
      const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
      const blue = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
      return rgbToHex(linearToSrgbChannel(r), linearToSrgbChannel(g), linearToSrgbChannel(blue));
    }

    function normalizeHue(hue) {
      return ((hue % 360) + 360) % 360;
    }

    function shortestHueDelta(from, to) {
      let delta = normalizeHue(to ?? 0) - normalizeHue(from ?? 0);
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      return delta;
    }

    function oklchColorDistance(a, b) {
      if (!a || !b) return Infinity;
      const dL = (a.l - b.l) * 1.5;
      const aA = (a.c ?? 0) * Math.cos(((a.h ?? 0) * Math.PI) / 180);
      const aB = (a.c ?? 0) * Math.sin(((a.h ?? 0) * Math.PI) / 180);
      const bA = (b.c ?? 0) * Math.cos(((b.h ?? 0) * Math.PI) / 180);
      const bB = (b.c ?? 0) * Math.sin(((b.h ?? 0) * Math.PI) / 180);
      return Math.sqrt(dL * dL + (aA - bA) ** 2 + (aB - bB) ** 2);
    }

    function parseEmbeddedPaletteSchemeFromHtml(html) {
      if (!html) return null;
      const m = html.match(/<script[^>]*id=["']color-palette["'][^>]*>([\s\S]*?)<\/script>/i);
      if (!m) return null;
      try {
        return JSON.parse(m[1])?.scheme || null;
      } catch {
        return null;
      }
    }

    function oklchFromPaletteSchemeEntry(entry) {
      if (entry?.oklch) {
        const l = Number(entry.oklch.l);
        const c = Number(entry.oklch.c ?? 0);
        const h = Number(entry.oklch.h ?? 0);
        if ([l, c, h].every(Number.isFinite)) return { l, c, h: normalizeHue(h) };
      }
      return hexToOklchColor(entry?.hex);
    }

    function paletteEntriesFromScheme(scheme) {
      return Object.entries(scheme || {})
        .map(([varName, entry]) => {
          const match = varName.match(/^--c-(\d+)$/);
          if (!match) return null;
          const ok = oklchFromPaletteSchemeEntry(entry);
          if (!ok) return null;
          return { varName, index: Number(match[1]), hex: normalizeHex(entry?.hex), ok };
        })
        .filter(Boolean)
        .sort((a, b) => a.index - b.index);
    }

    function paletteAnchorsFromTheme(theme) {
      return THEME_SLOT_KEYS
        .map((role, idx) => {
          const hex = normalizeHex(theme?.[role]);
          const ok = hexToOklchColor(hex);
          return hex && ok ? { role, index: idx + 1, varName: `--c-${idx + 1}`, hex, ok } : null;
        })
        .filter(Boolean);
    }

    function mapAnchorsToNearestPaletteEntries(anchors, entries) {
      if (!entries?.length || !anchors?.length) return anchors || [];
      const pairs = [];
      anchors.forEach(anchor => {
        entries.forEach(entry => {
          pairs.push({ anchor, entry, distance: oklchColorDistance(anchor.ok, entry.ok) });
        });
      });
      pairs.sort((a, b) => a.distance - b.distance);

      const assignedRoles = new Set();
      const assignedEntries = new Set();
      const mapped = [];
      pairs.forEach(pair => {
        if (assignedRoles.has(pair.anchor.role) || assignedEntries.has(pair.entry.varName)) return;
        assignedRoles.add(pair.anchor.role);
        assignedEntries.add(pair.entry.varName);
        mapped.push({
          ...pair.anchor,
          index: pair.entry.index,
          varName: pair.entry.varName,
          sourceOk: pair.entry.ok,
          sourceHex: pair.entry.hex
        });
      });

      anchors.forEach(anchor => {
        if (assignedRoles.has(anchor.role)) return;
        const nearest = nearestPaletteEntry(entries, anchor.ok);
        mapped.push(nearest ? {
          ...anchor,
          index: nearest.index,
          varName: nearest.varName,
          sourceOk: nearest.ok,
          sourceHex: nearest.hex
        } : anchor);
      });

      return mapped.sort((a, b) => a.index - b.index);
    }

    function nearestPaletteEntry(entries, ok) {
      let best = null;
      let bestDistance = Infinity;
      (entries || []).forEach(entry => {
        const distance = oklchColorDistance(entry.ok, ok);
        if (distance < bestDistance) {
          best = entry;
          bestDistance = distance;
        }
      });
      return best;
    }

    function nearestAnchorBySource(anchors, ok) {
      let best = null;
      let bestDistance = Infinity;
      (anchors || []).forEach(anchor => {
        const sourceOk = anchor.sourceOk || anchor.ok;
        const distance = oklchColorDistance(sourceOk, ok);
        if (distance < bestDistance) {
          best = anchor;
          bestDistance = distance;
        }
      });
      return best;
    }

    function derivePaletteHex(entry, entries, anchors) {
      const directAnchor = anchors.find(anchor => anchor.index === entry.index);
      if (directAnchor) return directAnchor.hex;
      if (!anchors.length || !entry?.ok) return "";

      const selectedBase = nearestAnchorBySource(anchors, entry.ok) || anchors[0];
      const sourceOk = selectedBase?.sourceOk
        || entries.find(e => e.index === selectedBase?.index)?.ok
        || selectedBase?.ok;
      if (!sourceOk || !selectedBase) return "";

      if ((entry.ok.c ?? 0) <= 0.055) {
        const neutralChroma = Math.min(Math.max((selectedBase.ok.c ?? 0) * 0.14, 0.004), 0.035);
        const edgeChroma = entry.ok.l < 0.14 || entry.ok.l > 0.94 ? Math.min(neutralChroma, 0.012) : neutralChroma;
        return oklchToHexColor({
          l: clampNumber(entry.ok.l, 0.03, 0.985),
          c: edgeChroma,
          h: selectedBase.ok.h
        });
      }

      return oklchToHexColor({
        l: clampNumber(selectedBase.ok.l + (entry.ok.l - sourceOk.l), 0.03, 0.985),
        c: clampNumber(selectedBase.ok.c + ((entry.ok.c ?? 0) - (sourceOk.c ?? 0)), 0.004, 0.36),
        h: normalizeHue(selectedBase.ok.h + shortestHueDelta(sourceOk.h, entry.ok.h))
      });
    }

    function buildFullCVarOverridePairs(html, theme) {
      const entries = paletteEntriesFromScheme(parseEmbeddedPaletteSchemeFromHtml(html));
      const anchors = mapAnchorsToNearestPaletteEntries(paletteAnchorsFromTheme(theme), entries);
      if (!anchors.length) return [];

      const pairs = [];
      const emitted = new Set();

      entries.forEach(entry => {
        const hex = derivePaletteHex(entry, entries, anchors);
        if (!hex) return;
        pairs.push([entry.varName, hex]);
        emitted.add(entry.varName);
      });

      anchors.forEach(anchor => {
        if (emitted.has(anchor.varName)) return;
        pairs.push([anchor.varName, anchor.hex]);
      });

      return pairs;
    }

    function colorDistance(a, b) {
      const ra = typeof a === "string" ? hexToRgb(a) : a;
      const rb = typeof b === "string" ? hexToRgb(b) : b;
      if (!ra || !rb) return 0;
      const dr = ra.r - rb.r;
      const dg = ra.g - rb.g;
      const db = ra.b - rb.b;
      return Math.sqrt(dr * dr + dg * dg + db * db);
    }

    function hexMetrics(hex) {
      const n = normalizeHex(hex);
      if (!n || n.length !== 7) return { chroma: 0, luminance: 0 };
      const r = parseInt(n.slice(1, 3), 16);
      const g = parseInt(n.slice(3, 5), 16);
      const b = parseInt(n.slice(5, 7), 16);
      return {
        chroma: Math.max(r, g, b) - Math.min(r, g, b),
        luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b
      };
    }

    function isNeutralHex(hex) {
      return hexMetrics(hex).chroma < 22;
    }

    // Canonical theme shape: five POSITIONAL slots, c1 (most dominant) … c5 — the same
    // vocabulary the backend and the templates' --c-N variables use. The five key-colour
    // pickers ARE these slots, left to right, so what the user types into the first picker
    // is c1. Nothing re-ranks them afterwards.
    // A palette carries as many slots as its source actually has — a template's embedded
    // palette runs 9–18. THEME_SLOT_KEYS is only the ANCHOR set: the five key-colour
    // pickers the user edits, which renderPortfolio places onto the template's --c-1…--c-N
    // by rank and derives the rest from. Palettes are variable length; anchors are five.
    const slotKey = i => `c${i + 1}`;
    const slotIndex = key => (/^c\d+$/.test(key) ? Number(key.slice(1)) - 1 : -1);
    // The slot keys a given palette actually holds, in order.
    const paletteSlots = colors => Object.keys(colors || {})
      .filter(k => slotIndex(k) >= 0 && colors[k])
      .sort((a, b) => slotIndex(a) - slotIndex(b));

    const THEME_SLOT_KEYS = ["c1", "c2", "c3", "c4", "c5"];
    const THEME_INPUT_IDS = ["primary", "secondary", "tertiary", "accent2", "accent1"];
    // Input ids are historical and carry no meaning; only the ORDER matters.
    const SLOT_TO_INPUT_ID = {
      c1: "primary",
      c2: "secondary",
      c3: "tertiary",
      c4: "accent2",
      c5: "accent1",
    };
    const INPUT_ID_TO_SLOT = Object.fromEntries(Object.entries(SLOT_TO_INPUT_ID).map(([slot, id]) => [id, slot]));
    const THEME_SLOT_LABELS = {
      c1: "C1",
      c2: "C2",
      c3: "C3",
      c4: "C4",
      c5: "C5",
    };

    // Role names still arrive from OUTSIDE — AI colour-scheme suggestions and embedded
    // template palettes are written in them. They are accepted as input spellings only;
    // nothing downstream is keyed by them.
    const LEGACY_ROLE_KEYS = ["primary", "secondary", "accent", "foreground", "background"];

    // The one conversion point. The `||` chains accept every spelling external palette
    // data arrives in — role names, ordinals, historical input ids — and the OUTPUT is
    // always exactly c1…c5. Positions match the legacy role order that the rest of the
    // pipeline already assumed: primary→c1, secondary→c2, accent→c3, foreground→c4,
    // background→c5 (see paletteAnchorsFromTheme, which already mapped index → --c-N).
    function normalizeThemeColors(value = {}) {
      const out = {
        c1: normalizeHex(value.c1 || value.primary    || value.slot1 || null),
        c2: normalizeHex(value.c2 || value.secondary  || value.slot2 || null),
        c3: normalizeHex(value.c3 || value.accent     || value.tertiary || value.slot3 || null),
        c4: normalizeHex(value.c4 || value.foreground || value.quaternary || value.accent2 || value.slot4 || null),
        c5: normalizeHex(value.c5 || value.background || value.quinary    || value.accent1 || value.slot5 || null),
      };
      // Slots past the anchor five have no legacy spelling to reconcile — carry them through
      // as-is so a template's full c6…cN palette survives normalisation.
      Object.keys(value || {}).forEach(key => {
        if (slotIndex(key) >= THEME_SLOT_KEYS.length) out[key] = normalizeHex(value[key]);
      });
      return out;
    }


    function inferPaletteFromImageFile(file) {
      return new Promise(resolve => {
        if (!file || !file.type?.startsWith("image/")) return resolve(null);
        const reader = new FileReader();
        reader.onerror = () => resolve(null);
        reader.onload = () => {
          const img = new Image();
          img.onerror = () => resolve(null);
          img.onload = () => {
            try {
              const maxDim = 160;
              const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width || 1, img.naturalHeight || img.height || 1));
              const width = Math.max(24, Math.round((img.naturalWidth || img.width) * scale));
              const height = Math.max(24, Math.round((img.naturalHeight || img.height) * scale));
              const canvas = document.createElement("canvas");
              canvas.width = width;
              canvas.height = height;
              const ctx = canvas.getContext("2d", { willReadFrequently: true });
              if (!ctx) return resolve(null);
              ctx.drawImage(img, 0, 0, width, height);
              const { data } = ctx.getImageData(0, 0, width, height);
              const buckets = new Map();
              let totalLum = 0;
              let totalCount = 0;
              for (let i = 0; i < data.length; i += 16) {
                const a = data[i + 3];
                if (a < 180) continue;
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                const qr = Math.round(r / 24) * 24;
                const qg = Math.round(g / 24) * 24;
                const qb = Math.round(b / 24) * 24;
                const key = `${qr},${qg},${qb}`;
                const entry = buckets.get(key) || { r: 0, g: 0, b: 0, count: 0 };
                entry.r += r;
                entry.g += g;
                entry.b += b;
                entry.count += 1;
                buckets.set(key, entry);
                totalLum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
                totalCount += 1;
              }
              if (!buckets.size || !totalCount) return resolve(null);
              const avgLum = totalLum / totalCount;
              const candidates = Array.from(buckets.values()).map(entry => {
                const r = entry.r / entry.count;
                const g = entry.g / entry.count;
                const b = entry.b / entry.count;
                const hex = rgbToHex(r, g, b);
                const metrics = hexMetrics(hex);
                return { hex, count: entry.count, chroma: metrics.chroma, luminance: metrics.luminance, neutral: isNeutralHex(hex) };
              }).sort((a, b) => b.count - a.count);

              const background = candidates.slice().sort((a, b) => {
                const scoreA = a.count * (avgLum < 145 ? (a.luminance < 150 ? 1.25 : 0.55) : (a.luminance > 110 ? 1.25 : 0.65));
                const scoreB = b.count * (avgLum < 145 ? (b.luminance < 150 ? 1.25 : 0.55) : (b.luminance > 110 ? 1.25 : 0.65));
                return scoreB - scoreA;
              })[0];
              if (!background) return resolve(null);

              const foreground = candidates
                .filter(c => c.hex !== background.hex)
                .sort((a, b) => {
                  const scoreA = colorDistance(a.hex, background.hex) * (a.neutral ? 1.25 : 0.9) * (1 + a.count / 2500);
                  const scoreB = colorDistance(b.hex, background.hex) * (b.neutral ? 1.25 : 0.9) * (1 + b.count / 2500);
                  return scoreB - scoreA;
                })[0] || { hex: background.luminance < 140 ? "#f2f5fb" : "#111827" };

              const accents = candidates
                .filter(c => c.hex !== background.hex && c.hex !== foreground.hex && colorDistance(c.hex, background.hex) > 42 && colorDistance(c.hex, foreground.hex) > 36)
                .sort((a, b) => (b.count * (1 + b.chroma / 120)) - (a.count * (1 + a.chroma / 120)));

              const chosen = [];
              for (const candidate of accents) {
                if (chosen.every(existing => colorDistance(existing.hex, candidate.hex) > 38)) {
                  chosen.push(candidate);
                }
                if (chosen.length >= 3) break;
              }

              const primary = chosen[0]?.hex || candidates.find(c => ![background.hex, foreground.hex].includes(c.hex))?.hex || foreground.hex;
              const secondary = chosen[1]?.hex || candidates.find(c => ![background.hex, foreground.hex, primary].includes(c.hex))?.hex || background.hex;
              const accent = chosen[2]?.hex || candidates.find(c => ![background.hex, foreground.hex, primary, secondary].includes(c.hex))?.hex || primary;

              resolve(normalizeThemeColors({ background: background.hex, foreground: foreground.hex, primary, secondary, accent }));
            } catch {
              resolve(null);
            }
          };
          img.src = reader.result;
        };
        reader.readAsDataURL(file);
      });
    }

    // Labels the five key-colour pickers from THEME_SLOT_LABELS, via SLOT_TO_INPUT_ID —
    // the same map getPage3Colors() reads, so the label on a picker always names the role
    // that picker actually feeds.
    //
    // This used to write textContent into `#<id>-label` elements that do not exist in
    // overview.html, so it was a silent no-op and the static aria-label/title attributes
    // stood unchallenged — and those had drifted a full slot out of step with the code
    // (#primary was labelled "Background" while feeding `primary`). Driving both
    // attributes from the map here means the markup can no longer disagree with the code.
    function updateColorSlotLabels() {
      Object.entries(THEME_SLOT_LABELS).forEach(([role, label]) => {
        const input = document.getElementById(SLOT_TO_INPUT_ID[role]);
        if (input) {
          input.setAttribute("aria-label", `${label} color`);
          input.title = `${label} color`;
        }
        // Optional visible caption, if one is ever added alongside the input.
        const el = document.getElementById(`${SLOT_TO_INPUT_ID[role]}-label`);
        if (el) el.textContent = label;
      });
    }

    function mapAiPaletteToUiSlots(colorsArray) {
      if (!Array.isArray(colorsArray) || !colorsArray.length) return null;
      const ordered = colorsArray.map(color => normalizeToHex(color) || null);
      return normalizeThemeColors({
        primary: ordered[0],
        secondary: ordered[1],
        accent: ordered[2],
        foreground: ordered[3],
        background: ordered[4]
      });
    }

    // Dedup signature. Spans the palette's own slots, not a fixed five, so two palettes that
    // agree on c1…c5 but differ at c6+ are no longer collapsed into one.
    function getPaletteKey(palette) {
      if (!palette?.colors) return "";
      const norm = normalizeThemeColors(palette.colors);
      return paletteSlots(norm).map(slot => normalizeHex(norm[slot]) || "").join("|");
    }

    // True once an uploaded HTML file has been preprocessed — i.e. it carries the
    // embedded color-palette JSON, the same marker a gallery annotated.html has.
    // Before that the palette shown is only a preliminary guess off the raw upload.
    function hasNormalizedTemplatePalette(cache) {
      if (!cache) return false;
      if (cache.templateInputKind !== "html-upload") return false;
      return !!parseEmbeddedColorPalette(cache.templateHtml);
    }

    function buildTemplatePalette(cache) {
      if (!cache) return null;

      // Authoritative path: annotated.html embeds the extracted palette as structured JSON.
      const embeddedPalette = parseEmbeddedColorPalette(cache.templateHtml);
      if (embeddedPalette) return { label: "Template palette", colors: embeddedPalette };

      // Fallback heuristics below, for HTML that hasn't been preprocessed yet
      // (a raw upload still awaiting doPreprocessTemplate) or AI-extracted
      // template.html, neither of which carries a color-palette block.
      const rootVars = parseRootHexVars(cache.templateHtml);
      const embedded = cache.embeddedJson?.default_color_scheme || {};

      const seen = new Set();
      const candidates = [];
      const pushCandidate = (hex, score = 0, tag = "") => {
        const norm = normalizeHex(hex);
        if (!norm || seen.has(norm)) return;
        seen.add(norm);
        candidates.push({ hex, norm, score, tag, neutral: isNeutralHex(norm), ...hexMetrics(norm) });
      };

      Object.entries(embedded).forEach(([slot, hex]) => {
        const bonus = ({ primary: 90, secondary: 80, accent: 85, tertiary: 85, foreground: 60, accent2: 60, background: 65, accent1: 65 })[slot] || 0;
        pushCandidate(hex, bonus, slot);
      });
      rootVars.forEach(v => {
        const name = v.name.toLowerCase();
        let score = 20;
        if (/accent|brand|hero|signature|highlight|pop|vibrant/.test(name)) score += 40;
        if (/accent2|accent3|secondary|tertiary/.test(name)) score += 25;
        if (/bg|canvas|paper|surface|panel|ink|text|muted/.test(name)) score += 10;
        if (/white|black|success|warning|danger|error|info/.test(name)) score -= 25;
        pushCandidate(v.hex, score, name);
      });


      // Rank every candidate by the same measure the rest of the pipeline uses — relevance
      // × chroma, chroma floored so a strongly-named neutral still places rather than
      // collapsing to zero. This mirrors prominenceScore() in renderPortfolio.mjs; `score`
      // stands in for usage count, which isn't available when scraping loose CSS vars.
      //
      // No role split and no manufactured neutrals. This used to force c1–c3 chromatic
      // (evicting any neutral found there) and then plant the darkest neutral in c4 and the
      // lightest in c5 — the retired primary/secondary/accent vs foreground/background
      // taxonomy, hardcoded twice. Slots now fall out of the ranking: chromatic colours lead
      // because their score × chroma is higher, neutrals trail because it isn't.
      const PROMINENCE_CHROMA_FLOOR = 6;   // ≈ the 0.02 OKLab floor on this 0–255 chroma scale
      const prominence = c => (c.score || 1) * Math.max(c.chroma, PROMINENCE_CHROMA_FLOOR);

      const ranked = candidates.slice().sort((a, b) => prominence(b) - prominence(a));
      const picked = [];
      for (const c of ranked) {
        if (picked.length >= THEME_SLOT_KEYS.length) break;
        if (picked.some(p => p.norm === c.norm)) continue;
        picked.push(c);
      }
      if (!picked.length) return null;

      // Fewer candidates than slots is a legitimate outcome, not a failure: a template with
      // three distinct colours yields a three-colour palette. Unfilled slots stay null and
      // the renderer invents a neutral if it actually needs one.
      const colors = {};
      THEME_SLOT_KEYS.forEach((slot, i) => { colors[slot] = picked[i]?.hex || null; });
      return { label: "Template palette", colors: normalizeThemeColors(colors) };
    }

    function buildUploadedImagePalette(cache) {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (source !== "file") return null;
      const isImageUpload = uploadedImagePalette || cache?.templateInputKind === "image-upload";
      if (!isImageUpload) return null;
      const palette = normalizeThemeColors(uploadedImagePalette || cache?.embeddedJson?.default_color_scheme || {});
      if (!THEME_SLOT_KEYS.some(role => palette[role])) return null;
      return { label: "Uploaded image palette", colors: palette };
    }

    function getInputPaletteSuggestion() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (source !== "keyword" && source !== "file") return null;

      if (source === "file") {
        const uploadedPalette = buildUploadedImagePalette(extractedTemplateCache);
        if (uploadedPalette) {
          return { ...uploadedPalette, label: "Original template colors", sourceKind: "input" };
        }

        const htmlUploadPalette = buildTemplatePalette(extractedTemplateCache);
        if (htmlUploadPalette) {
          const label = extractedTemplateCache?.templateInputKind === "html-upload" && !hasNormalizedTemplatePalette(extractedTemplateCache)
            ? "Original template colors (preliminary)"
            : "Original template colors";
          return { ...htmlUploadPalette, label, sourceKind: "input" };
        }

        if (extractedTemplateCache?.templateInputKind === "html-upload" && !hasNormalizedTemplatePalette(extractedTemplateCache)) {
          return { label: "Original template colors", colors: null, sourceKind: "input-pending", pending: true };
        }

        return null;
      }

      let tplPalette = buildTemplatePalette(extractedTemplateCache);
      if (!tplPalette && extractedTemplateCache?.templateHtml) {
        const rootMatch = extractedTemplateCache.templateHtml.match(/:root\s*\{([^}]+)\}/);
        if (rootMatch) {
          const css = rootMatch[1];
          const cssVar = name => css.match(new RegExp(`--${name}\\s*:\\s*(#[0-9a-fA-F]{3,8})`))?.[1] || null;
          const primary = cssVar("accent");
          const secondary = cssVar("accent-2");
          const dark = cssVar("bg");
          const light = cssVar("light") || cssVar("panel");
          if (primary || secondary) {
            tplPalette = {
              label: "Template palette",
              colors: normalizeThemeColors({ background: light, foreground: dark, primary, secondary, accent: null })
            };
          }
        }
      }

      return tplPalette ? { ...tplPalette, label: "Original template colors", sourceKind: "input" } : null;
    }

    function applyColors(colors) {
      if (!colors) return;
      selectedPaletteComplements = getPaletteComplements(colors);
      const theme = normalizeThemeColors(colors);
      const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
      Object.entries(SLOT_TO_INPUT_ID).forEach(([role, id]) => set(id, theme[role]));
      updateColorSlotLabels();
      updatePageColorInputSplitSwatches();
      userHasCustomizedColors = false;
    }

    function isOwnLibraryUrl(url) {
      if (!url) return true;
      try {
        const parsed = new URL(url, window.location.href);
        return parsed.origin === window.location.origin && parsed.pathname.startsWith("/templates/");
      } catch { return false; }
    }

    function updateTemplateCopyrightVisibility() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      const wrap   = document.getElementById("templateCopyrightWrap");
      if (!wrap) return;
      let show = false;
      if (source === "file") {
        show = true;
      }
      wrap.style.display = show ? "block" : "none";
      if (!show) document.querySelectorAll('input[name="templateCopyrightMode"]').forEach(r => r.checked = false);
    }

    function shouldUseInputPalette() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (!source || source === "none") return false;
      const inputPalette = getInputPaletteSuggestion();
      if (!inputPalette) return false;
      const inputKey = getPaletteKey(inputPalette);
      if (!inputKey) return false;
      if (selectedSuggestedPaletteKey) return selectedSuggestedPaletteKey === inputKey;
      return !userHasSelectedPalette;
    }

    function updateTemplateUI() {
      let source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (!source) {
        const defaultSource = document.getElementById("tplNone");
        if (defaultSource) {
          defaultSource.checked = true;
          source = "none";
        }
      }
      const modeSelect = document.getElementById("extractTemplateMode");
      if (modeSelect && !modeSelect.value) modeSelect.value = "annotated";
      document.getElementById("tplUrlWrap")?.classList.toggle("hidden", source !== "keyword");
      document.getElementById("tplFileWrap")?.classList.toggle("hidden", source !== "file");
      const modeRow = document.getElementById("templateModeRow");
      if (modeRow) modeRow.style.display = (isDebugMode() && source === "keyword") ? "" : "none";
      const designWrap = document.getElementById("designOptionsWrap");
      if (designWrap) {
        if (source === "none") {
          designWrap.classList.remove("hidden");
        } else {
          designWrap.classList.add("hidden");
        }
      }
      updateTemplateCopyrightVisibility();

      // Show the spec panel in debug mode when cached result is available
      const extractPanel = document.getElementById("templateExtractPanel");
      if (isDebugMode()) {
        if (extractedTemplateCache) {
          populateTemplateExtractPanel(extractedTemplateCache);
        } else {
          extractPanel?.classList.add("hidden");
          const pre = document.getElementById("templateExtractJsonPre");
          if (pre && !pre.textContent) pre.textContent = "Click Next → to extract the template spec.";
        }
      } else {
        extractPanel?.classList.add("hidden");
      }
    }

    function updateDesignOptionsReadiness() { /* no-op: option 3 is human-only */ }

    function applyDesignDefaults() {
      const { major, specialization } = getPage1();
      const t = (major + " " + specialization).toLowerCase();

      // ── Composition — only if unset ───────────────────────────────────────────
      const comp = document.getElementById("designComposition");
      if (comp && !comp.value) {
        if      (/bio|chem|sci|ecolog|environ|nature|field|lab|pharma/i.test(t)) comp.value = "scene-based";
        else if (/art|graphic|design|architect|creat|media|illustrat|film/i.test(t)) comp.value = "abstract_layered";
        else if (/business|market|finance|account|econom|manage|admin|hr\b/i.test(t)) comp.value = "central";
        else                                                                      comp.value = "split-left";
      }

    }

    // Normalize any CSS color string to a 6-digit hex value using canvas
    function normalizeToHex(color) {
      if (!color) return null;
      const s = String(color).trim();
      if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
      if (/^#[0-9a-f]{3}$/i.test(s)) {
        const [, r, g, b] = s;
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
      }
      try {
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.fillStyle = s;
        const hex = ctx.fillStyle; // browser normalises to #rrggbb or rgba(...)
        if (/^#[0-9a-f]{6}$/i.test(hex)) return hex.toLowerCase();
      } catch {}
      return null;
    }

    function applyColorDefaults(resumeJson) {
      // Template colors take priority — skip if already extracted from a template
      if (sampleColors) return;
      const firstScheme = getCompatibleColorSchemes(resumeJson)[0];
      let colors = null;
      if (Array.isArray(firstScheme?.colors) && firstScheme.colors.length) {
        // Legacy ordered slot schema: [slot1, slot2, slot3, slot4, slot5]
        colors = mapAiPaletteToUiSlots(firstScheme.colors);
      } else if (firstScheme?.base_colors) {
        colors = normalizeThemeColors(firstScheme.base_colors);
      } else if (firstScheme?.background || firstScheme?.foreground || firstScheme?.accent) {
        colors = normalizeThemeColors(firstScheme);
      } else if (firstScheme?.primary) {
        // Legacy named-slot schema
        colors = normalizeThemeColors(firstScheme);
      } else {
        // Oldest legacy: compatible_color_scheme.five_key_colors array
        const arr = resumeJson?.compatible_color_scheme?.five_key_colors;
        if (Array.isArray(arr) && arr.length)
          colors = mapAiPaletteToUiSlots(arr);
      }
      if (colors) applyColors(colors);
    }

    document.querySelectorAll('input[name="templateSource"]').forEach(r =>
      r.addEventListener("change", () => {
        updateTemplateUI();
        extractTemplateInBackground();
      }));
    document.getElementById("modelTemplate")?.addEventListener("input", updateTemplateCopyrightVisibility);
    document.getElementById("modelTemplate")?.addEventListener("blur", extractTemplateInBackground);
    // Also trigger extraction when a file is selected while source=file
    templateScreenshotInput?.addEventListener("change", extractTemplateInBackground);

    // Which design controls the user actually touched. Every design <select> has
    // a `selected` default, so the submitted value alone can't distinguish "user
    // chose Medium" from "never opened More options". Recorded here and sent as
    // design_chosen so the generated page's IW_DESIGN_META can mark which of its
    // effective values were human choices rather than defaults.
    const DESIGN_CONTROL_META_KEYS = {
      designComposition: "composition",
      designStyle:       "style",
      designStyleOther:  "style",
      designRenderMode:  "render_mode",
      designDensity:     "density",
      useEmojiIcons:     "use_emoji_icons",
      alternateSections: "alternate_sections",
      mainSectionMode:   "main_section_mode",
    };
    const designTouchedKeys = new Set();
    Object.entries(DESIGN_CONTROL_META_KEYS).forEach(([id, metaKey]) => {
      const el = document.getElementById(id);
      el?.addEventListener("change", () => designTouchedKeys.add(metaKey));
      el?.addEventListener("input",  () => designTouchedKeys.add(metaKey));
    });

    // Re-extract when design option dropdowns change (option #3)
    ["designComposition", "designStyle", "designRenderMode", "designDensity", "useEmojiIcons", "alternateSections"].forEach(id => {
      document.getElementById(id)?.addEventListener("change", () => {
        extractTemplateInBackground();
      });
    });

    // Show/hide "Other" style text field
    document.getElementById("designStyle")?.addEventListener("change", () => {
      const other = document.getElementById("designStyleOther");
      if (other) other.style.display = document.getElementById("designStyle").value === "other" ? "block" : "none";
    });

    async function fetchSampleColors(templateUrl) {
      if (!templateUrl || templateUrl === lastExtractedUrl) return;
      lastExtractedUrl = templateUrl;

      const bar          = document.getElementById("sampleColorsBar");
      const status       = document.getElementById("sampleColorsStatus");
      const useSampleLbl = document.getElementById("useSampleColorsLabel");
      const resetBtn     = document.getElementById("resetToSampleColors");
      const fixedNote    = document.getElementById("fixedColorsNote");
      const palettes     = document.getElementById("suggestedPalettes");

      if (bar) bar.style.display = "flex";
      if (status) status.textContent = "Extracting colors from template…";

      try {
        const res  = await fetch(`/.netlify/functions/extractTemplateColors?url=${encodeURIComponent(templateUrl)}`);
        const data = await res.json();
        if (data.error) {
          if (status) status.textContent = "Could not extract colors from template.";
          return;
        }

        if (data.nonRecolorizable) {
          // Template uses fixed colors — hide customization UI
          if (status)       status.textContent = "";
          if (useSampleLbl) useSampleLbl.style.display = "none";
          if (resetBtn)     resetBtn.style.display     = "none";
          if (fixedNote)    fixedNote.style.display     = "block";
          if (palettes)     palettes.style.display      = "none";
          const overlay = document.getElementById("sampleColorsOverlay");
          const cb      = document.getElementById("useSampleColors");
          if (cb)      cb.checked = true;
          if (overlay) overlay.style.display = "block";
        } else {
          // Normal template — restore customization UI in case we previously hid it
          if (useSampleLbl) useSampleLbl.style.display = "";
          if (resetBtn)     resetBtn.style.display     = "";
          if (fixedNote)    fixedNote.style.display     = "none";
          if (palettes)     palettes.style.display      = "";
          sampleColors = data;
          applyColors(sampleColors);
          if (status) status.textContent = "Colors pre-filled from template.";
        }
      } catch {
        if (status) status.textContent = "Color extraction failed.";
      }
    }

    document.getElementById("resetToSampleColors")?.addEventListener("click", () => {
      applyColors(sampleColors);
    });

    document.getElementById("useSampleColors")?.addEventListener("change", function () {
      const overlay = document.getElementById("sampleColorsOverlay");
      if (overlay) overlay.style.display = this.checked ? "block" : "none";
    });

    // ----------------------------
    // Page 2: theme embed (best-effort)
    // ----------------------------
  



    // ----------------------------
    // Collectors
    // ----------------------------
    function getPage1(){
      const rawMajor = document.getElementById("major").value.trim();
      const major = rawMajor.replace(/\b(DEBUG|CHATGPT|OPENAI|CLAUDE)\b/gi, "").replace(/\s{2,}/g, " ").trim();
      return {
        major,
        specialization: document.getElementById("specialization").value.trim()
      };
    }

    // ----------------------------
    // Artifact rows (Page 2)
    // ----------------------------
    const ARTIFACT_TYPES = [
      { value: "image",    label: "Image (png/jpg/svg)" },
      { value: "html",     label: "HTML" },
      { value: "youtube",  label: "YouTube video" },
      { value: "text",     label: "Text / Markdown" },
    ];
    let artifactRowCount = 0;

    function buildArtifactContentInput(wrap, type, existingContent = "") {
      wrap.innerHTML = "";
      if (type === "image") {
        const fi = document.createElement("input");
        fi.type = "file";
        fi.accept = "image/*";
        wrap.appendChild(fi);
      } else if (type === "youtube") {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.placeholder = "https://www.youtube.com/watch?v=…";
        inp.value = existingContent;
        const warn = document.createElement("span");
        warn.style.cssText = "font-size:11px; color:rgba(251,100,100,.9); display:none;";
        warn.textContent = "Must be a YouTube URL (youtube.com or youtu.be)";
        inp.addEventListener("blur", () => {
          const val = inp.value.trim();
          const ok = !val || /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(val);
          warn.style.display = ok ? "none" : "block";
          inp.style.borderColor = ok ? "" : "rgba(251,100,100,.8)";
        });
        inp.addEventListener("focus", () => { warn.style.display = "none"; inp.style.borderColor = ""; });
        wrap.append(inp, warn);
      } else if (type === "text") {
        const ta = document.createElement("textarea");
        ta.placeholder = "Paste your text or Markdown here…";
        ta.value = existingContent;
        ta.style.cssText = "width:100%; min-height:80px; resize:vertical;";
        wrap.appendChild(ta);
      } else {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.placeholder = type === "html" ? "File name or HTML URL…" : "File name, URL, or content…";
        inp.value = existingContent;
        wrap.appendChild(inp);
      }
    }

    function addArtifactRow(type = "", content = "", placement = "") {
      const id = ++artifactRowCount;
      const row = document.createElement("div");
      row.id = `artifactRow_${id}`;
      row.className = "artifactRow";

      const sel = document.createElement("select");
      sel.innerHTML = `<option value="">— type —</option>` +
        ARTIFACT_TYPES.map(t =>
          `<option value="${t.value}"${type === t.value ? " selected" : ""}>${t.label}</option>`
        ).join("");

      const contentWrap = document.createElement("div");
      contentWrap.className = "artifactContentWrap";
      buildArtifactContentInput(contentWrap, type, content);
      sel.addEventListener("change", () => buildArtifactContentInput(contentWrap, sel.value, ""));

      const tag = document.createElement("input");
      tag.type = "text";
      tag.className = "artifactTagline";
      tag.placeholder = "Placement position (e.g. hero, projects, about)…";
      tag.value = placement;

      const del = document.createElement("button");
      del.type = "button";
      del.textContent = "×";
      del.className = "btn ghost mini";
      del.style.cssText = "padding:4px 9px; font-size:15px; line-height:1;";
      del.addEventListener("click", () => row.remove());

      row.append(sel, contentWrap, tag, del);
      document.getElementById("artifactRows").appendChild(row);
    }

    async function getPage5Artifacts(){
      const rows = [];
      for (const row of document.querySelectorAll("#artifactRows .artifactRow")) {
        const type      = row.querySelector("select")?.value || "";
        const wrap      = row.querySelector(".artifactContentWrap");
        const placement = row.querySelector(".artifactTagline")?.value?.trim() || "";

        let content = "";
        if (type === "image") {
          const file = wrap?.querySelector("input[type='file']")?.files?.[0];
          if (file) { try { content = await readFileAsBase64(file); } catch {} }
        } else if (type === "text") {
          content = wrap?.querySelector("textarea")?.value?.trim() || "";
        } else {
          content = wrap?.querySelector("input[type='text']")?.value?.trim() || "";
        }

        rows.push({ type, content, placement });
      }
      return { artifacts: rows };
    }

    function getPage2Template(){
      const templateSource = document.querySelector('input[name="templateSource"]:checked')?.value || "";
      const styleVal = document.getElementById("designStyle")?.value || "";
      return {
        template_source: templateSource,
        model_template: templateSource === "keyword" ? (document.getElementById("modelTemplate")?.value?.trim() || "") : "",
        template_copyright_mode: document.querySelector('input[name="templateCopyrightMode"]:checked')?.value || "",
        use_input_palette: shouldUseInputPalette(),
        design_composition:  document.getElementById("designComposition")?.value  || "",
        design_style:        styleVal === "other" ? (document.getElementById("designStyleOther")?.value?.trim() || "other") : styleVal,
        design_render_mode:  document.getElementById("designRenderMode")?.value   || "",
        design_density:        document.getElementById("designDensity")?.value        || "medium",
        use_emoji_icons:       document.getElementById("useEmojiIcons")?.value       === "yes",
        alternate_sections:    document.getElementById("alternateSections")?.value   !== "no",
        // Whether the main section (hero + primary content) uses a light or
        // dark background. Kept as a separate axis from design_style so users
        // can pick e.g. "Modern" + "Dark" without needing a "Dark modern" style.
        main_section_mode:     document.getElementById("mainSectionMode")?.value     || "light",
        // "template" | "image-upload" | "html-upload" — lets the backend record
        // an uploaded template as "image" vs "html" rather than a bare "file".
        template_input_kind: extractedTemplateCache?.templateInputKind || "",
        // Meta-keys of the design controls the user actively changed.
        design_chosen: [...designTouchedKeys]
      };
    }

    function getPage3Colors(){
      // The five pickers ARE c1…c5, left to right. Their element ids are historical and
      // carry no meaning — SLOT_TO_INPUT_ID is the only thing that knows which is which.
      const theme = normalizeThemeColors(Object.fromEntries(
        THEME_SLOT_KEYS.map(slot => [slot, document.getElementById(SLOT_TO_INPUT_ID[slot])?.value.trim() || ""])
      ));
      if (selectedPaletteComplements) theme.__complements = { ...selectedPaletteComplements };
      return {
        themeNumber: document.getElementById("themeNumber")?.value?.trim() || "",
        use_sample_colors: document.getElementById("useSampleColors")?.checked || false,
        theme
      };
    }

    function getPage4Job(){
      return {
        desired_role: document.getElementById("desiredRole").value.trim(),
        job_ad: document.getElementById("jobAd").value
      };
    }

    function validatePage1Lenient(){
      return null;
    }

    // ----------------------------
    // Helpers
    // ----------------------------
    const MAX_AI_IMAGE_BYTES = 5 * 1024 * 1024;
    const TARGET_AI_IMAGE_BYTES = Math.floor(MAX_AI_IMAGE_BYTES * 0.92);

    function estimateBase64Bytes(base64) {
      return String(base64 || "").replace(/\s+/g, "").length;
    }

    async function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
    }

    async function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
    }

    async function optimizeImageForAiUpload(file, maxBytes = TARGET_AI_IMAGE_BYTES) {
      const originalBase64 = await readFileAsBase64(file);
      const originalBytes = estimateBase64Bytes(originalBase64);
      const originalMime = file.type || "image/png";
      if (originalBytes <= maxBytes) {
        return { base64: originalBase64, mime: originalMime, bytes: originalBytes, optimized: false };
      }

      const dataUrl = await readFileAsDataUrl(file);
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("Could not decode uploaded image."));
        image.src = dataUrl;
      });

      const naturalWidth = img.naturalWidth || img.width || 1;
      const naturalHeight = img.naturalHeight || img.height || 1;
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not optimize uploaded image.");

      const attempts = [
        { scale: 1.00, quality: 0.88 },
        { scale: 0.92, quality: 0.82 },
        { scale: 0.84, quality: 0.76 },
        { scale: 0.76, quality: 0.70 },
        { scale: 0.68, quality: 0.64 },
        { scale: 0.60, quality: 0.58 },
        { scale: 0.52, quality: 0.52 },
        { scale: 0.44, quality: 0.46 }
      ];

      let best = null;
      for (const attempt of attempts) {
        const width = Math.max(320, Math.round(naturalWidth * attempt.scale));
        const height = Math.max(180, Math.round(naturalHeight * attempt.scale));
        canvas.width = width;
        canvas.height = height;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const attemptDataUrl = canvas.toDataURL("image/jpeg", attempt.quality);
        const attemptBase64 = attemptDataUrl.split(",")[1] || "";
        const attemptBytes = estimateBase64Bytes(attemptBase64);
        if (!best || attemptBytes < best.bytes) {
          best = { base64: attemptBase64, mime: "image/jpeg", bytes: attemptBytes, optimized: true };
        }
        if (attemptBytes <= maxBytes) return best;
      }

      if (best && best.bytes <= MAX_AI_IMAGE_BYTES) return best;
      throw new Error("Image is still too large after optimization. Please upload a smaller screenshot.");
    }

    // ----------------------------
    // Artifact injection helpers
    // ----------------------------
    function injectArtifacts(htmlString, artifacts) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(htmlString, "text/html");
      const userArtifacts = (artifacts || []).filter(a => a.type && a.content);

      for (const artifact of userArtifacts) {
        const sectionHint = artifact.placement || null;

        // Background image: override the --hero-bg-image CSS custom property
        if (artifact.type === "image" && sectionHint === "background") {
          const src = artifact.content.startsWith("data:") ? artifact.content : `data:image/jpeg;base64,${artifact.content}`;
          const style = doc.createElement("style");
          style.textContent = `:root { --hero-bg-image: url("${src}"); }`;
          doc.head.appendChild(style);
          continue;
        }

        // Find target container
        let targetEl = null;
        if (sectionHint) {
          const allEls = doc.querySelectorAll("section, article, div[id], div[class]");
          for (const el of allEls) {
            const heading = el.querySelector("h1, h2, h3");
            if (heading && heading.textContent.toLowerCase().includes(sectionHint.toLowerCase())) {
              targetEl = el; break;
            }
            if ((el.id || el.className || "").toLowerCase().includes(sectionHint.toLowerCase())) {
              targetEl = el; break;
            }
          }
        }
        if (!targetEl) targetEl = doc.body;

        let newEl = null;
        if (artifact.type === "image") {
          const img = doc.createElement("img");
          img.src = artifact.content.startsWith("data:") ? artifact.content : `data:image/jpeg;base64,${artifact.content}`;
          img.alt = artifact.placement || "";
          img.style.cssText = "max-width:100%; height:auto; display:block; border-radius:8px; margin:12px 0;";
          if (artifact.colorized) img.classList.add("colorized-artifact");
          newEl = img;
        } else if (artifact.type === "youtube") {
          const m = artifact.content.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&\s]+)/);
          const videoId = m ? m[1] : null;
          if (videoId) {
            const iframe = doc.createElement("iframe");
            iframe.src = `https://www.youtube.com/embed/${videoId}`;
            iframe.style.cssText = "width:100%; aspect-ratio:16/9; border:none; border-radius:8px; display:block; margin:12px 0;";
            iframe.setAttribute("allowfullscreen", "");
            iframe.setAttribute("allow", "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture");
            newEl = iframe;
          }
        } else if (artifact.type === "text") {
          const p = doc.createElement("p");
          p.textContent = artifact.content;
          p.style.cssText = "margin:12px 0;";
          if (artifact.placement) p.setAttribute("title", artifact.placement);
          newEl = p;
        } else if (artifact.type === "html") {
          const div = doc.createElement("div");
          div.innerHTML = artifact.content;
          div.style.cssText = "margin:12px 0;";
          newEl = div;
        }

        if (newEl) targetEl.appendChild(newEl);
      }

      return doc.documentElement.outerHTML;
    }

    async function collectStructuredArtifacts() {
      const result = [];

      // Headshot — inject into hero section
      const headshotFile = headshotInput?.files?.[0];
      if (headshotFile) {
        try {
          const b64 = await readFileAsBase64(headshotFile);
          result.push({ type: "image", content: `data:${headshotFile.type};base64,${b64}`, placement: "hero" });
        } catch {}
      }

      // GitHub / Portfolio link — inject into contact section
      const githubUrl = document.getElementById("githubLink")?.value?.trim() || "";
      const githubDesc = document.getElementById("githubDesc")?.value?.trim() || "";
      if (githubUrl) {
        result.push({ type: "html", content: `<a href="${githubUrl}" target="_blank" rel="noopener">${githubDesc || githubUrl}</a>`, placement: "contact" });
      }

      // Uploaded images — inject into projects section
      const imagesInput = document.getElementById("artifactImages");
      if (imagesInput?.files?.length) {
        for (const file of imagesInput.files) {
          try {
            const b64 = await readFileAsBase64(file);
            result.push({ type: "image", content: `data:${file.type};base64,${b64}`, placement: "projects" });
          } catch {}
        }
      }

      // YouTube / Video links — inject into projects section
      const ytRaw = document.getElementById("youtubeLinks")?.value?.trim() || "";
      ytRaw.split(/\n+/).map(s => s.trim()).filter(Boolean).forEach(url => {
        result.push({ type: "youtube", content: url, placement: "projects" });
      });

      return result;
    }

    // ----------------------------
    // Job ad extraction — fires on page 2 Next, parallel with resume analysis wait
    // ----------------------------
    async function doExtractJobAd() {
      const p4 = getPage4Job();
      const rawText = [p4.desired_role, p4.job_ad].filter(Boolean).join("\n\n").trim();
      if (!rawText) {
        setHeaderStatus("jobAnalysisStatus", "✓ Job skipped", "rgba(234,240,255,.4)");
        return;
      }
      if (!requireCredits()) {
        setHeaderStatus("jobAnalysisStatus", "Credit limit reached.", "rgba(251,171,156,.8)");
        return;
      }

      // Check localStorage cache before hitting the API
      try {
        const cached = localStorage.getItem(jobAdCacheKey(rawText));
        if (cached) {
          const cachedData = JSON.parse(cached);
          jobAdResult = cachedData;
          setHeaderStatus("jobAnalysisStatus", "✓ Job info extracted (cached)", "rgba(118,176,34,.9)");
          populateJobAdDebug(cachedData);
          if (isDebugMode()) wireStage2Debug();
          return;
        }
      } catch {}

      const myRunId = ++_jobAdRunId;
      jobAdResult     = null;
      jobAdInProgress = true;
      jobAdErrorDetail = null;
      const jobAdCountdown = startCountdown("jobAnalysisStatus", "Analyzing job info…", 120);

      const jobId = "jobad_" + crypto.randomUUID();
      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "extractJobAd",
            jobId,
            jobAdText: rawText,
            resumeStrategy: lastAnalysisData?.resume_strategy || null,
            resumeFacts:    lastAnalysisData?.resume_facts    || null,
            provider: getAnalysisProvider(),
            userId: currentUserId()
          })
        });
        if (!res.ok && res.status !== 202) {
          const errBody = await res.text().catch(() => "");
          jobAdErrorDetail = { stage: "request", status: res.status, body: errBody };
          clearInterval(jobAdCountdown);
          setHeaderStatus("jobAnalysisStatus", `Job extraction failed (HTTP ${res.status}): ${errBody.slice(0, 120)}`, "rgba(251,171,156,.8)");
          if (isDebugMode()) wireDebugRow("JobError", toDebugText(jobAdErrorDetail), "job-error.txt");
          jobAdInProgress = false;
          return;
        }

        const startTime = Date.now();
        let lastPollData = null;
        let pollFailures = 0;
        while (Date.now() - startTime < 120000) {
          await new Promise(r => setTimeout(r, 2500));
          if (myRunId !== _jobAdRunId) { clearInterval(jobAdCountdown); jobAdInProgress = false; return; }
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${encodeURIComponent(jobId)}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed = await readJsonResponseSafely(pollRes);
          lastPollData = parsed.data ?? {
            status: pollRes.ok ? "pending" : "error",
            poll_status: pollRes.status,
            raw_body: parsed.text
          };
          if (!pollRes.ok) {
            jobAdErrorDetail = lastPollData?.error
              ? lastPollData
              : { stage: "poll", status: pollRes.status, details: lastPollData };
            populateJobAdDebug({ error: jobAdErrorDetail, job_resolved: null });
            break;
          }
          if (lastPollData.status === "done") {
            jobAdResult = lastPollData;
            populateJobAdDebug(lastPollData);
            try { localStorage.setItem(jobAdCacheKey(rawText), JSON.stringify(lastPollData)); } catch {}
            onCreditUsed();
            break;
          }
          if (lastPollData.status === "error") {
            jobAdErrorDetail = lastPollData?.quota ? lastPollData : (lastPollData?.error ?? lastPollData);
            populateJobAdDebug(lastPollData);
            if (lastPollData?.quota) {
              setHeaderStatus("jobAnalysisStatus", "Credit limit reached.", "rgba(251,171,156,.8)");
              showUpgradePrompt(lastPollData);
            }
            break;
          }
        }
        if (!jobAdResult && isDebugMode()) {
          if (!jobAdErrorDetail) {
            jobAdErrorDetail = {
              stage: "poll-timeout",
              message: "Poll timed out waiting for job extraction result.",
              last_blob_response: lastPollData
            };
          }
          wireDebugRow("JobError", toDebugText(jobAdErrorDetail), "job-error.txt");
        }
      } catch (err) {
        jobAdErrorDetail = { stage: "client", message: err?.message || String(err) };
        if (isDebugMode()) wireDebugRow("JobError", toDebugText(jobAdErrorDetail), "job-error.txt");
      }

      clearInterval(jobAdCountdown);
      jobAdInProgress = false;
      if (jobAdErrorDetail?.quota) return;
      if (jobAdResult) {
        setHeaderStatus("jobAnalysisStatus", "✓ Job info extracted", "rgba(118,176,34,.9)");
      } else {
        const detail = summarizeDebugText(jobAdErrorDetail || "see JobError in debug panel", 110);
        setHeaderStatus("jobAnalysisStatus", `Job extraction failed — ${detail || "see JobError in debug panel"}`, "rgba(251,171,156,.8)");
      }
    }

    // ----------------------------
    // Orchestrator — triggered on page 2 (Job) Next
    // Waits for resume analysis (extractJobAd needs resume_strategy + resume_facts), then fires
    // job ad extraction. job_resolved from extractJobAd IS the resolved strategy — no separate
    // unification step needed.
    // ----------------------------
    async function doAnalyzeAndExtractJobAd() {
      const p4 = getPage4Job();
      const rawText = [p4.desired_role, p4.job_ad].filter(Boolean).join("\n\n").trim();
      // Block until Stage 1 only when there is job text to analyze.
      if (rawText && !(await waitForResumeAnalysis("jobAnalysisStatus", 300000))) {
        return;
      }

      await doExtractJobAd();
      if (jobAdResult) wireStage2Debug();
      // If the pipeline was already triggered and job just re-completed, restart it
      if (!braidInProgress && !slotFillInProgress && !bridgeInProgress && !generationInProgress) {
        if (page3Submitted && isBraidMode()) doBraidWebsite();
        else if (page3Submitted && isSlotFillMode()) doSlotFillWebsite();
        else if (page4Submitted) page4OpenEditorAction();
      }
    }

    // ----------------------------
    // Bridge Content & Design — triggered on page 4 (Colors) Next
    // Waits for Stage 2 (content strategy) if still in flight, then runs bridgeContentAndDesign.md
    // ----------------------------
    // Braid — single-pass layout clone + content substitution
    // ----------------------------
    async function doBraidWebsite(colorPreferences = null) {
      const myRunId = ++_braidRunId;
      braidInProgress  = true;
      autoMastheadImageTriggered = false;
      mastheadImageInProgress = false;
      mastheadImageResult = null;
      mastheadImageError = null;
      mastheadImageStartTimestamp = null;
      clearInterval(mastheadWaitTicker);
      mastheadWaitTicker = null;
      _mastheadImageRunId += 1;
      generationResult = null;
      generationError  = null;
      setOpenEditorReady(false);
      setApplyBtnState(false);
      setHeaderStatus("generatingWebsiteStatus", "");
      greyRendererButtons(true);

      await waitForTemplateExtraction("braidStatus");

      // Wait for resume analysis
      if (!(await waitForResumeAnalysis("braidStatus", 300000))) {
        braidInProgress = false;
        setApplyBtnState(true);
        return;
      }

      // Wait for job ad if in flight
      if (jobAdInProgress) {
        setHeaderStatus("braidStatus", "Waiting for job analysis…", "rgba(141,224,255,.6)");
        while (jobAdInProgress) await new Promise(r => setTimeout(r, 500));
      }

      // Wait for template color normalization if in flight (option 2 — file upload)
      if (normalizeTemplatePending) {
        // Named after what it is waiting for, matching the resume/job waits above. "Analyzing
        // template colors…" read as a contradiction of the "Original template colors" card
        // already on screen, which is a different thing: that card is the preliminary guess.
        setHeaderStatus("braidStatus", "Waiting for uploaded sample's color normalization…", "rgba(141,224,255,.6)");
        await normalizeTemplatePending;
      }

      const sampleHtml = extractedTemplateCache?.templateHtml || null;
      const mastheadMeta = normalizedTemplateResult?.mastheadMeta || extractedTemplateCache?.mastheadMeta || null;
      if (!sampleHtml) {
        setHeaderStatus("braidStatus", "⚠ No sample website loaded — please select a template.", "rgba(251,171,156,.9)");
        braidInProgress = false;
        setApplyBtnState(true);
        return;
      }

      // The old 420s was shorter than the render it was timing: braid asks for 40000
      // output tokens against Stage 5's 32000, and Stage 5 is documented at ~7-10 min, so
      // a normal run could outlast the clock.
      const braidCountdown = startCountdown("braidStatus", "Generating portfolio…", BRAID_MAX_WAIT_MS / 1000);
      const jobId = crypto.randomUUID();

      const resumeFacts      = lastAnalysisData?.resume_facts      ?? lastAnalysisData ?? null;
      const resolvedStrategy = jobAdResult?.job_resolved || lastAnalysisData?.resume_resolved || null;

      // Prefer the user's chosen semantic palette so the braid generates color-mix()
      // expressions calibrated to those colors. Fall back to the sample's own palette
      // only when the user hasn't picked anything yet.
      const samplePalette = shouldUseInputPalette() ? buildTemplatePalette(extractedTemplateCache) : null;
      const userColors    = getPage3Colors().theme;
      const colorSpec     = (userColors?.primary ? userColors : null) ?? samplePalette?.colors;

      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
	          body: JSON.stringify({
	            mode: "braid",
	            jobId,
	            page1: getPage1(),
	            resumeFacts,
	            resolvedStrategy,
	            sampleHtml,
              mastheadMeta,
	            colorSpec,
            colorPreferences,
            headshotName: headshotInput?.files?.[0]?.name || "",
            provider:     getAnalysisProvider(),
            userId:       currentUserId()
          })
        });
        if (!res.ok && res.status !== 202) {
          throw new Error(await responseErrorMessage(res, "Braid request failed"));
        }

        // Giving up earlier than the backend can finish did not just lose the run:
        // doPreview() treats a missing generationResult as "generation never started" and
        // falls back to the full design-options pipeline, so an early timeout silently
        // swapped pipelines and spent a second generation while the braid job it
        // abandoned was still running.
        const maxWaitMs = BRAID_MAX_WAIT_MS;
        const startTime = Date.now();
        let pollFailures = 0;
        while (Date.now() - startTime < maxWaitMs) {
          await new Promise(r => setTimeout(r, 4000));
          if (myRunId !== _braidRunId) {
            clearInterval(braidCountdown);
            braidInProgress = false;
            setHeaderStatus("braidStatus", "⚠ Generation was interrupted by a newer request. Please try again.", "rgba(251,171,156,.9)");
            return;
          }
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${jobId}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed  = await readJsonResponseSafely(pollRes);
          const data    = parsed.data ?? { poll_status: pollRes.status, raw_body: parsed.text };
          try {
            window._debugBraidPoll = {
              jobId,
              pollHttpStatus: pollRes.status,
              ok: pollRes.ok,
              status: data.status || "",
              error: data.error || "",
              siteHtmlLength: (data.site_html || "").length,
              rawBodyStart: (parsed.text || "").slice(0, 300),
              elapsedMs: Date.now() - startTime
            };
          } catch {}
          if (data.status === "done") {
            clearInterval(braidCountdown);
            generationResult    = { ...data, base_site_html: data.site_html || "", colorPreferences };
            braidInProgress     = false;
            generationInProgress = false;
            window.umami?.track("portfolio-generated");
            onCreditUsed();
            generationResult.site_html = page4Submitted ? composeBraidPreviewHtml(generationResult) : generationResult.base_site_html;
            setHeaderStatus("braidStatus", "✓ Portfolio generated", "rgba(118,176,34,.9)");
            setApplyBtnState(true);
            if (isDebugMode()) mergeTokenReport(data?.token_report);
            pushPreviewHtmlUpdate(generationResult.site_html || "", { fresh: true });
            setHeaderStatus("braidStatus", "✓ Alpha version ready", "rgba(118,176,34,.9)");
            setHeaderStatus("bridgeStatus", "");
            greyRendererButtons(false);
            return;
          }
          if (!pollRes.ok || data.status === "error") {
            clearInterval(braidCountdown);
            const errMsg = data.error || "Braid failed.";
            generationError  = errMsg;
            braidInProgress  = false;
            setHeaderStatus("braidStatus", "⚠ " + errMsg, "rgba(251,171,156,.9)");
            setApplyBtnState(true);
            return;
          }
        }
        clearInterval(braidCountdown);
        setHeaderStatus("braidStatus", "⚠ Braid timed out. Please try again.", "rgba(251,171,156,.9)");
      } catch (err) {
        clearInterval(braidCountdown);
        setHeaderStatus("braidStatus", "⚠ " + (err?.message || "Braid failed."), "rgba(251,171,156,.9)");
      } finally {
        braidInProgress = false;
        setApplyBtnState(true);
      }
    }

    async function doSlotFillWebsite(colorPreferences = null) {
      const myRunId = ++_slotFillRunId;
      tracePortfolioPipeline("slot-fill:start", { myRunId, colorPreferences });
      const keepRunningMastheadImage = mastheadImageInProgress && autoMastheadImageTriggered;
      slotFillInProgress = true;
      if (!keepRunningMastheadImage) {
        autoMastheadImageTriggered = false;
        clearInterval(mastheadImageTicker);
        mastheadImageInProgress = false;
        mastheadImageResult = null;
        mastheadImageError = null;
        mastheadImageStartTimestamp = null;
        _mastheadImageRunId += 1;
      }
      clearInterval(mastheadWaitTicker);
      mastheadWaitTicker = null;
      generationResult = null;
      generationError = null;
      setOpenEditorReady(false);
      setApplyBtnState(false);
      greyRendererButtons(true);

      await waitForTemplateExtraction("braidStatus");
      tracePortfolioPipeline("slot-fill:after-template-wait", { myRunId });
      if (myRunId !== _slotFillRunId) {
        tracePortfolioPipeline("slot-fill:stale-after-template-wait", { myRunId, currentRunId: _slotFillRunId });
        slotFillInProgress = false;
        setHeaderStatus("braidStatus", "⚠ Generation was interrupted before slot-fill started. Please try again.", "rgba(251,171,156,.9)");
        return;
      }
      const loadedMode = extractedTemplateCache?.templateMode;
      if (loadedMode !== "annotated") {
        tracePortfolioPipeline("slot-fill:bad-template-mode", { loadedMode, hasTemplateHtml: !!extractedTemplateCache?.templateHtml });
        slotFillInProgress = false;
        if (extractedTemplateCache?.templateHtml) {
          setHeaderStatus("braidStatus", "Slot-fill template unavailable — using standard generator…", "rgba(141,224,255,.75)");
          doBraidWebsite();
        } else {
          setHeaderStatus("braidStatus", "⚠ No slot-fill template loaded.", "rgba(251,171,156,.9)");
          setApplyBtnState(true);
        }
        return;
      }

      tracePortfolioPipeline("slot-fill:waiting-resume", { hasLastAnalysisData: !!lastAnalysisData, resumeAnalysisPending });
      const resumeWaitStart = Date.now();
      if (!(await waitForResumeAnalysis("braidStatus", 300000))) {
        tracePortfolioPipeline("slot-fill:no-resume-analysis", { waitedMs: Date.now() - resumeWaitStart });
        slotFillInProgress = false;
        setApplyBtnState(true);
        return;
      }

      if (jobAdInProgress) {
        tracePortfolioPipeline("slot-fill:waiting-job", {});
        setHeaderStatus("braidStatus", "Waiting for job analysis…", "rgba(141,224,255,.6)");
        while (jobAdInProgress) await new Promise(r => setTimeout(r, 500));
      }

      const sampleHtml = extractedTemplateCache?.templateHtml || null;
      if (!sampleHtml) {
        tracePortfolioPipeline("slot-fill:no-template-html", {});
        setHeaderStatus("braidStatus", "⚠ No slot-fill template loaded.", "rgba(251,171,156,.9)");
        slotFillInProgress = false;
        setApplyBtnState(true);
        return;
      }

      const slotFillCountdown = startCountdown("braidStatus", "Generating portfolio…", 120);
      const jobId = crypto.randomUUID();

      const resumeFacts      = lastAnalysisData?.resume_facts ?? lastAnalysisData ?? null;
      const resolvedStrategy = jobAdResult?.job_resolved || lastAnalysisData?.resume_resolved || null;
      const page3            = getPage3Colors();
      const userColors       = page3.theme;
      const colorSpec        = shouldSubmitPage4ColorSpec() && userColors?.primary ? userColors : {};

      try {
        tracePortfolioPipeline("slot-fill:submit", {
          jobId,
          sampleHtmlLength: sampleHtml.length,
          provider: getAnalysisProvider(),
          colorSpecSubmitted: Object.values(colorSpec || {}).some(Boolean),
          colorSpec,
        });
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "slot-fill",
            jobId,
            page1:            getPage1(),
            resumeFacts,
            resolvedStrategy,
            sampleHtml,
            mastheadMeta:     extractedTemplateCache?.mastheadMeta || null,
            colorSpec,
            colorPreferences,
            headshotName:     headshotInput?.files?.[0]?.name || "",
            provider:         getAnalysisProvider(),
            userId:           currentUserId(),
          })
        });
        if (!res.ok && res.status !== 202) {
          throw new Error(await responseErrorMessage(res, "Slot-fill request failed"));
        }
        tracePortfolioPipeline("slot-fill:submitted", { jobId, httpStatus: res.status });

        const maxWaitMs = 120000;
        const startTime = Date.now();
        let pollFailures = 0;
        while (Date.now() - startTime < maxWaitMs) {
          await new Promise(r => setTimeout(r, 3000));
          if (myRunId !== _slotFillRunId) {
            tracePortfolioPipeline("slot-fill:stale-during-poll", { myRunId, currentRunId: _slotFillRunId });
            clearInterval(slotFillCountdown);
            slotFillInProgress = false;
            setHeaderStatus("braidStatus", "⚠ Generation was interrupted by a newer request. Please try again.", "rgba(251,171,156,.9)");
            return;
          }
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${jobId}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed  = await readJsonResponseSafely(pollRes);
          const data    = parsed.data ?? { poll_status: pollRes.status, raw_body: parsed.text };
          try {
            window._debugSlotFillPoll = {
              jobId,
              pollHttpStatus: pollRes.status,
              ok: pollRes.ok,
              status: data.status || "",
              error: data.error || "",
              siteHtmlLength: (data.site_html || "").length,
              rawBodyStart: (parsed.text || "").slice(0, 300),
              elapsedMs: Date.now() - startTime
            };
            try { localStorage.setItem("portfolio_debug_slotfill_poll", JSON.stringify(window._debugSlotFillPoll)); } catch {}
          } catch {}
          if (data.status === "done") {
            tracePortfolioPipeline("slot-fill:done", { jobId, siteHtmlLength: (data.site_html || "").length, model: data.model, truncated: data.truncated });
            clearInterval(slotFillCountdown);
            if (!String(data.site_html || "").trim()) {
              tracePortfolioPipeline("slot-fill:done-empty-html", { jobId });
              generationError    = "Slot-fill completed without returning portfolio HTML.";
              slotFillInProgress = false;
              setHeaderStatus("braidStatus", "⚠ " + generationError, "rgba(251,171,156,.9)");
              setApplyBtnState(true);
              return;
            }
            generationResult     = { ...data, base_site_html: data.site_html || "", colorPreferences };
            try {
              window._debugSlotFillData = {
                rawSiteHtmlLength: (data.site_html || "").length,
                rawSiteHtmlStart: (data.site_html || "").slice(0, 300),
                model: data.model,
                truncated: data.truncated,
                error: data.error,
                hasBody: /<body[\s\S]{0,5000}\w/.test(data.site_html || ""),
              };
            } catch {}
            const needsMastheadImage = isSlotFillMode() && currentTemplateNeedsMastheadImage();
            const hasMastheadImage = !!mastheadImageResult?.image_url;
            const holdPreviewForMasthead = needsMastheadImage && !hasMastheadImage;
            // Always compose with color overrides; masthead image injected if ready
            generationResult.site_html = composeBraidPreviewHtml(generationResult);
            slotFillInProgress   = false;
            generationInProgress = false;
            window.umami?.track("portfolio-generated");
            onCreditUsed();
            setApplyBtnState(true);
            if (isDebugMode()) mergeTokenReport(data?.token_report);
            // Push the portfolio immediately so the editor shows the real page (with
            // placeholder masthead if the AI image isn't ready yet), not a dark loading screen.
            pushPreviewHtmlUpdate(generationResult.site_html || "", { fresh: true });
            if (page4Submitted) {
              try {
                await doPreview();
                setOpenEditorReady(true);
              } catch (err) {
                setHeaderStatus("editorAutoOpenStatus", `⚠ Could not display generated website: ${err?.message || err}`, "rgba(251,171,156,.9)");
              }
            }
            if (!holdPreviewForMasthead) {
              setHeaderStatus("braidStatus", "✓ Alpha version ready", "rgba(118,176,34,.9)");
              greyRendererButtons(false);
            } else {
              clearInterval(mastheadWaitTicker);
              mastheadWaitTicker = null;
              setHeaderStatus("braidStatus", "✓ Alpha version ready (masthead image still generating)", "rgba(118,176,34,.9)");
              greyRendererButtons(false);
            }
            return;
          }
          if (!pollRes.ok || data.status === "error") {
            clearInterval(slotFillCountdown);
            const errMsg = data.error || "Slot-fill failed.";
            tracePortfolioPipeline("slot-fill:error", { jobId, httpStatus: pollRes.status, errMsg, rawBodyStart: (parsed.text || "").slice(0, 300) });
            try {
              window._debugSlotFillError = { jobId, httpStatus: pollRes.status, errMsg, data, rawBodyStart: (parsed.text || "").slice(0, 800) };
              localStorage.setItem("portfolio_debug_slotfill_error", JSON.stringify(window._debugSlotFillError));
            } catch {}
            generationError    = errMsg;
            slotFillInProgress = false;
            setHeaderStatus("braidStatus", "⚠ " + errMsg, "rgba(251,171,156,.9)");
            if (data.quota) { setQuotaStatus(data); showUpgradePrompt(data); }
            setApplyBtnState(true);
            return;
          }
        }
        clearInterval(slotFillCountdown);
        tracePortfolioPipeline("slot-fill:timeout", { jobId, maxWaitMs });
        setHeaderStatus("braidStatus", "⚠ Slot-fill timed out. Please try again.", "rgba(251,171,156,.9)");
      } catch (err) {
        clearInterval(slotFillCountdown);
        tracePortfolioPipeline("slot-fill:catch", { message: err?.message || String(err) });
        setHeaderStatus("braidStatus", "⚠ " + (err?.message || "Slot-fill failed."), "rgba(251,171,156,.9)");
      } finally {
        slotFillInProgress = false;
        setApplyBtnState(true);
      }
    }

    async function startMastheadImageGeneration() {
      const sampleHtml = extractedTemplateCache?.templateHtml || "";
      const mastheadMeta = normalizedTemplateResult?.mastheadMeta || extractedTemplateCache?.mastheadMeta || null;
      if (!sampleHtml) {
        mastheadImageError = "No template HTML was available for masthead image generation.";
        return;
      }
      if (!requireCredits()) {
        mastheadImageError = "No credits remaining for masthead image generation.";
        return;
      }

      const myRunId = ++_mastheadImageRunId;
      mastheadImageInProgress = true;
      mastheadImageResult = null;
      mastheadImageError = null;
      const jobId = crypto.randomUUID();
      const colors = getPage3Colors().theme;
      const page1 = getPage1();

      clearInterval(mastheadImageTicker);
      mastheadImageStartTimestamp = Date.now();
      const mastheadImageTimeoutSec = MASTHEAD_IMAGE_TIMEOUT_SEC;
      mastheadImageTicker = startMastheadImageCountdown(mastheadImageTimeoutSec);

      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "generateImage",
            imageKind: "masthead",
            jobId,
            page1,
            sampleHtml,
            mastheadMeta,
            colorSpec: colors,
            provider: "openai",
            userId: currentUserId()
          })
        });
        if (!res.ok && res.status !== 202) {
          throw new Error(await responseErrorMessage(res, "Image generation request failed"));
        }

        const maxWaitMs = mastheadImageTimeoutSec * 1000;
        const startTime = Date.now();
        let pollFailures = 0;
        while (Date.now() - startTime < maxWaitMs) {
          await new Promise(r => setTimeout(r, 2500));
          if (myRunId !== _mastheadImageRunId) {
            clearInterval(mastheadImageTicker);
            mastheadImageInProgress = false;
            return;
          }
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${jobId}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed = await readJsonResponseSafely(pollRes);
          const data = parsed.data ?? { poll_status: pollRes.status, raw_body: parsed.text };
          if (data.status === "done") {
            clearInterval(mastheadImageTicker);
            clearInterval(mastheadWaitTicker);
            mastheadWaitTicker = null;
            mastheadImageInProgress = false;
            mastheadImageResult = data;
            onCreditUsed(!data.skipped);
            if (generationResult?.base_site_html && data.image_url) {
              generationResult.site_html = composeBraidPreviewHtml(generationResult);
              pushPreviewHtmlUpdate(generationResult.site_html || "", { fresh: true });
              if (page4Submitted) doPreview();
              setHeaderStatus("braidStatus", "✓ Alpha version ready", "rgba(118,176,34,.9)");
              greyRendererButtons(false);
            } else if (generationResult?.base_site_html) {
              keepPortfolioReadyAfterMastheadSettled(
                data.skipped
                  ? "✓ Alpha version ready (using template masthead)"
                  : "✓ Alpha version ready",
                "rgba(118,176,34,.9)"
              );
            }
            const mastheadUnavailable = data.skipped && /image_service_unavailable|image_generation_timeout/i.test(data.skip_reason || "");
            setHeaderStatus(
              "colorsChosenStatus",
              data.skipped
                ? mastheadUnavailable
                  ? "⚠ Masthead image unavailable; using template masthead."
                  : "✓ Colors chosen • Masthead image skipped"
                : "✓ Colors chosen • Masthead image ready",
              mastheadUnavailable ? "rgba(251,171,156,.9)" : "rgba(118,176,34,.9)"
            );
            if (isDebugMode()) {
              mergeTokenReport(data?.token_report);
              wireMastheadImageDebug(data.image_url || null);
            }
            return;
          }
          if (!pollRes.ok || data.status === "error") {
            if (data.quota) {
              clearInterval(mastheadImageTicker);
              clearInterval(mastheadWaitTicker);
              mastheadWaitTicker = null;
              mastheadImageInProgress = false;
              mastheadImageError = data.error || "Credit limit reached.";
              setHeaderStatus("colorsChosenStatus", `⚠ Masthead image failed: ${mastheadImageError}`, "rgba(251,171,156,.9)");
              if (generationResult?.base_site_html) {
                keepPortfolioReadyAfterMastheadSettled("✓ Alpha version ready (masthead image unavailable)", "rgba(118,176,34,.9)");
              } else {
                showEditorPendingMasthead(`Masthead image failed: ${mastheadImageError}`);
              }
              setQuotaStatus(data);
              showUpgradePrompt(data);
              return;
            }
            throw new Error(data.error || "Image generation failed.");
          }
        }
        throw new Error(`Image generation timed out after ${mastheadImageTimeoutSec} seconds.`);
      } catch (err) {
        clearInterval(mastheadImageTicker);
        clearInterval(mastheadWaitTicker);
        mastheadWaitTicker = null;
        mastheadImageInProgress = false;
        mastheadImageError = err?.message || String(err);
        setHeaderStatus("colorsChosenStatus", `⚠ Masthead image failed: ${mastheadImageError}`, "rgba(251,171,156,.9)");
        if (generationResult?.base_site_html) {
          keepPortfolioReadyAfterMastheadSettled("✓ Alpha version ready (masthead image unavailable)", "rgba(118,176,34,.9)");
        } else {
          showEditorPendingMasthead(`Masthead image failed: ${mastheadImageError}`);
        }
      }
    }

    // ----------------------------
    async function doBridgeContentAndDesign() {
      const myRunId = ++_bridgeRunId;
      bridgeResult     = null;
      bridgeInProgress = true;
      // Clear token report here — this is the start of a new render cycle
      Object.keys(_tokenReportRows).forEach(k => delete _tokenReportRows[k]);
      const reportEl = document.getElementById("tokenReport");
      if (reportEl) reportEl.style.display = "none";

      await waitForTemplateExtraction("bridgeStatus");

      // Block until resume analysis is finished (bridge needs resume_facts + resume_strategy)
      if (!(await waitForResumeAnalysis("bridgeStatus", 300000))) {
        bridgeInProgress = false;
        return;
      }

      // Block until job ad extraction is finished (bridge needs job_resolved)
      if (jobAdInProgress) {
        setHeaderStatus("bridgeStatus", "Waiting for job analysis…", "rgba(141,224,255,.6)");
        while (jobAdInProgress) {
          await new Promise(r => setTimeout(r, 500));
        }
      }

      const bridgeCountdown = startCountdown("bridgeStatus", "Planning design…", 300);
      const jobId = "bridge_" + crypto.randomUUID();

      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "bridgeContentAndDesign",
            jobId,
            templateHtml: extractedTemplateCache?.templateHtml || null,
            templateMode: extractedTemplateCache?.templateMode || "none",
            contentJson:  jobAdResult?.job_resolved || lastAnalysisData?.resume_resolved || null,
            colorSpec:    getPage3Colors().theme,
            provider:     getAnalysisProvider()
          })
        });
        if (!res.ok && res.status !== 202) {
          clearInterval(bridgeCountdown);
          bridgeInProgress = false;
          return;
        }

        const startTime = Date.now();
        let pollFailures = 0;
        while (Date.now() - startTime < 300000) {
          await new Promise(r => setTimeout(r, 3000));
          if (myRunId !== _bridgeRunId) {
            clearInterval(bridgeCountdown);
            bridgeInProgress = false;
            setHeaderStatus("bridgeStatus", "⚠ Design planning was interrupted by a newer request. Please try again.", "rgba(251,171,156,.9)");
            return;
          }
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${encodeURIComponent(jobId)}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed = await readJsonResponseSafely(pollRes);
          const data = parsed.data ?? { poll_status: pollRes.status, raw_body: parsed.text };
          if (data.status === "done") { bridgeResult = data; break; }
          if (!pollRes.ok || data.status === "error") { bridgeResult = data; break; }
        }
      } catch { /* silent */ }

      clearInterval(bridgeCountdown);
      bridgeInProgress = false;
      if (bridgeResult?.bridge_json) {
        setHeaderStatus("bridgeStatus", "✓ Design plan ready", "rgba(118,176,34,.9)");
      } else {
        const detail = bridgeResult?.bridge_parse_error ? ` (${bridgeResult.bridge_parse_error})` : "";
        setHeaderStatus("bridgeStatus", `Design plan unavailable${detail}`, "rgba(251,171,156,.8)");
      }
      populateBridgeDebug(bridgeResult);

      // Auto-start renderer now that bridge is done (fire-and-forget)
      if (!generationResult && !generationInProgress) {
        doGenerateWebsite();
      }
    }

    function wireMastheadImageDebug(imageUrl) {
      const dl = document.getElementById("dlMastheadImage");
      const vw = document.getElementById("vwMastheadImage");
      const hasData = !!imageUrl;
      [dl, vw].forEach(btn => {
        if (!btn) return;
        btn.disabled = !hasData;
        btn.style.opacity = hasData ? "" : "0.35";
        btn.style.cursor  = hasData ? "" : "not-allowed";
      });
      if (!hasData) {
        if (dl) dl.onclick = null;
        if (vw) vw.onclick = null;
        return;
      }
      if (dl) dl.onclick = () => {
        const a = document.createElement("a");
        a.href = imageUrl;
        a.download = "masthead-image.png";
        a.click();
      };
      if (vw) vw.onclick = () => window.open(imageUrl, "_blank");
    }

    function wirePayloadDebug() {
      const resumeFile = resumeUpload?.files?.[0];
      const payload = {
        page1:               getPage1(),
        page2:               getPage4Job(),
        page3:               getPage2Template(),
        page4:               getPage3Colors(),
        resumePdf:           resumeFile ? `${resumeFile.name} (${Math.round(resumeFile.size / 1024)} KB)` : null,
        resumeAnalysisJson:  lastAnalysisData || null,
        templateAnalysisJson: extractedTemplateCache?.embeddedJson || null,
        templateHtml:        extractedTemplateCache?.templateHtml ? `(${extractedTemplateCache.templateHtml.length} chars)` : null,
        resolvedStrategy:    jobAdResult?.job_resolved || lastAnalysisData?.resume_resolved || null,
        bridgeJson:          bridgeResult?.bridge_json || null,
      };
      wireDebugRow("DebugPayload", JSON.stringify(payload, null, 2), "payload.json");
    }

    // Accumulated token rows from all stages — keyed by stage name so later updates overwrite earlier ones
    const _tokenReportRows = {};

    function mergeTokenReport(rows) {
      if (!Array.isArray(rows)) return;
      rows.forEach(r => { if (r?.stage) _tokenReportRows[r.stage] = r; });
      renderTokenReport();
    }

    function renderTokenReport() {
      const reportEl = document.getElementById("tokenReport");
      if (!reportEl) return;
      const rows = Object.values(_tokenReportRows);
      if (!rows.length) { reportEl.style.display = "none"; return; }
      // Sort by stage name so they appear in pipeline order
      rows.sort((a, b) => a.stage.localeCompare(b.stage));
      const lines = rows.map(r => {
        const inp = r.input  != null ? String(r.input).padStart(6)  : "     ?";
        const out = r.output != null ? String(r.output).padStart(6) : "     ?";
        const tot = (r.input != null && r.output != null) ? String(r.input + r.output).padStart(7) : "      ?";
        return `${r.stage.padEnd(28)}  in ${inp}  out ${out}  total ${tot}`;
      });
      const totIn  = rows.reduce((s, r) => s + (r.input  ?? 0), 0);
      const totOut = rows.reduce((s, r) => s + (r.output ?? 0), 0);
      lines.push("─".repeat(68));
      lines.push(`${"TOTAL".padEnd(28)}  in ${String(totIn).padStart(6)}  out ${String(totOut).padStart(6)}  total ${String(totIn + totOut).padStart(7)}`);
      reportEl.textContent = lines.join("\n");
      reportEl.style.display = "block";
    }

    function populateBridgeDebug(data) {
      const content = data?.bridge_json
        ?? (data?.bridge_raw ? { _parse_error: data.bridge_parse_error, _raw_preview: data.bridge_raw } : null);
      wireDebugRow("Stage4", JSON.stringify(content, null, 2), "bridge.json");
      if (isDebugMode()) mergeTokenReport(data?.token_report);
    }

    function populateJobAdDebug(data) {
      wireDebugRow("JobError", toDebugText(data?.error ?? jobAdErrorDetail), "job-error.txt");
      wireDebugRow("JobResolved", JSON.stringify(data?.job_resolved ?? null, null, 2), "job-resolved.json");
      if (isDebugMode()) mergeTokenReport(data?.token_report);
    }

    // ----------------------------
    // Wire Stage 2 (Unified Strategy) debug buttons — called from doUnifyResumeAndJobAnalyses
    // AND from populateGenerationDebug so both paths keep buttons live.
    // ----------------------------
    function wireStage2Debug() {
      const resolved = jobAdResult?.job_resolved ?? lastAnalysisData?.resume_resolved ?? null;
      wireDebugRow("Stage2", JSON.stringify(resolved, null, 2), "resolved-strategy.json");
    }

    // ----------------------------
    // Populate generation debug outputs — called as soon as doGenerateWebsite() gets a result
    // ----------------------------
    function populateGenerationDebug(data) {
      if (data.model) {
        const modelEl = document.getElementById("debugModelName");
        if (modelEl) modelEl.textContent = `Model: ${data.model}`;
      }

      if (isDebugMode()) mergeTokenReport(data?.token_report);

      wireStage2Debug(data);

      // Stage 1: Resume Facts + Strategy (re-wire in case page 5 loaded before page 1)
      const resumeJsonToShow = data.resume_json || resumeAnalysisCache;
      if (resumeJsonToShow) populateResumeDebugPanel(resumeJsonToShow);

      // Enable download buttons and Open Editor once we have real HTML output
      const siteHtml = generationResult?.site_html;
      if (siteHtml) {
        const resumeData = getPage1();
        const designData = getPage2Template();
        const colorsData = getPage3Colors();
        const jobData    = getPage4Job();
        const summaryHtml = buildSummaryHtml({ resume: resumeData, job: jobData, design: designData, colors: colorsData, visuals: [] });
        const dlFinalHtml = document.getElementById("dlFinalHtml");
        const dlSummary   = document.getElementById("dlSummaryHtml");
        greyRendererButtons(false);
        if (dlFinalHtml) dlFinalHtml.onclick = async () => downloadPortfolioAsZip(siteHtml, "portfolio");
        const cpFinalHtml = document.getElementById("cpFinalHtml");
        if (cpFinalHtml) cpFinalHtml.onclick = e => copyToClipboard(siteHtml, e.currentTarget);
        const vwFinalHtml = document.getElementById("vwFinalHtml");
        if (vwFinalHtml) vwFinalHtml.onclick = () => { const u = URL.createObjectURL(new Blob([siteHtml], {type:"text/html"})); window.open(u, "_blank"); };
        if (dlSummary)   dlSummary.onclick   = () => downloadText("MyPersonalPortfolioWebsiteSummary.html", summaryHtml, "text/html");
        const cpSummaryHtml = document.getElementById("cpSummaryHtml");
        if (cpSummaryHtml) cpSummaryHtml.onclick = e => copyToClipboard(summaryHtml, e.currentTarget);
        const vwSummaryHtml = document.getElementById("vwSummaryHtml");
        if (vwSummaryHtml) vwSummaryHtml.onclick = () => { const u = URL.createObjectURL(new Blob([summaryHtml], {type:"text/html"})); window.open(u, "_blank"); };
        setOpenEditorReady(true);
      }
    }

    // ----------------------------
    // Generation — called from page 4 Next (fire-and-forget); visuals injected client-side after generation
    // ----------------------------
    async function doGenerateWebsite(colorPreferences = null) {
      const myRunId = ++_generationRunId;
      generationResult    = null;
      generationError     = null;
      generationInProgress = true;
      // Wipe any status text from a previous run up front. The first message this
      // run writes is several awaits away (resume upload, template extraction,
      // resume analysis), so without this a prior failure stays on screen and
      // reads as if it belongs to the run just started.
      setHeaderStatus("generatingWebsiteStatus", "");
      // In slot-fill mode the bridge is skipped — don't clear accumulated job-ad tokens here;
      // mergeTokenReport overwrites by stage key so re-renders stay clean.
      setApplyBtnState(false);
      setOpenEditorReady(false);
      document.getElementById("upgradePrompt")?.classList.add("hidden");

      const resumeFile = resumeUpload.files[0];
      if (!resumeFile) {
        generationError = "Resume PDF not found — please re-upload your resume.";
        generationInProgress = false;
        setHeaderStatus("generatingWebsiteStatus", "⚠ " + generationError, "rgba(251,171,156,.9)");
        setApplyBtnState(true);
        return;
      }

      setHeaderStatus("generatingWebsiteStatus", "Generating portfolio…", "rgba(141,224,255,.75)");

      await waitForTemplateExtraction("generatingWebsiteStatus");

      // Block until resume analysis is finished — resume_facts and resume_strategy are required
      if (!(await waitForResumeAnalysis("generatingWebsiteStatus", 300000))) {
        generationError = "Resume analysis did not complete. Please try re-uploading your resume.";
        generationInProgress = false;
        setApplyBtnState(true);
        return;
      }

      setHeaderStatus("generatingWebsiteStatus", "Generating portfolio…", "rgba(141,224,255,.75)");

      // If the job ad field has content but page 2 hasn't been submitted yet, wait silently
      const jobAdFieldText = [
        document.getElementById("desiredRole")?.value?.trim(),
        document.getElementById("jobAd")?.value?.trim()
      ].filter(Boolean).join("").trim();
      if (jobAdFieldText && !page2Submitted) {
        setHeaderStatus("generatingWebsiteStatus", "Waiting for job ad step…", "rgba(141,224,255,.6)");
        while (!page2Submitted) {
          await new Promise(r => setTimeout(r, 500));
        }
        setHeaderStatus("generatingWebsiteStatus", "Generating portfolio…", "rgba(141,224,255,.75)");
      }

      // If job extraction is still running, wait for it
      if (jobAdInProgress) {
        setHeaderStatus("generatingWebsiteStatus", "Waiting for job analysis…", "rgba(141,224,255,.6)");
        while (jobAdInProgress) {
          await new Promise(r => setTimeout(r, 500));
        }
        setHeaderStatus("generatingWebsiteStatus", "Generating portfolio…", "rgba(141,224,255,.75)");
      }
      const renderCountdown = null;

      let resumePdfBase64 = "";
      try {
        resumePdfBase64 = await readFileAsBase64(resumeFile);
      } catch (e) {
        generationError = "Could not read resume PDF: " + e.message;
        generationInProgress = false;
        setHeaderStatus("generatingWebsiteStatus", "");
        setApplyBtnState(true);
        return;
      }

      const p1    = getPage1();
      const p2    = getPage2Template();
      const p3    = getPage3Colors();
      const p4    = getPage4Job();
      const page1 = { ...p1, ...p2 };
      const page2 = p3;
      const page3 = p4;
      const headshotName = headshotInput?.files?.[0]?.name || "";
      const jobId = crypto.randomUUID();

      // Netlify rejects background-function POSTs above ~150 KB with a platform
      // 500 before the function runs. A base64 resume PDF is typically 100–250 KB,
      // so upload it separately (small handler → blob store) and pass just a
      // blob key in the main generation POST.
      let resumePdfBlobKey = "";
      try {
        const upRes = await fetch("/.netlify/functions/uploadResumePdf", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId, resumePdfBase64 })
        });
        if (upRes.ok) {
          const upData = await upRes.json().catch(() => ({}));
          if (upData?.key) resumePdfBlobKey = upData.key;
        } else {
          console.warn("[doGenerateWebsite] resume PDF upload failed with", upRes.status, "— falling back to inline base64");
        }
      } catch (upErr) {
        console.warn("[doGenerateWebsite] resume PDF upload threw — falling back to inline base64:", upErr?.message || upErr);
      }

      try {
        const res = await fetch(buildWebsiteFunctionPath(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            page1, page2, page3, artifactsData: [],
            jobId,
            // Prefer the blob key over inline base64 to keep the POST body small.
            // Fall back to inline base64 only if the upload step failed (the
            // backend also accepts either).
            ...(resumePdfBlobKey ? { resumePdfBlobKey } : { resumePdfBase64 }),
            headshotName,
            resumeAnalysisJson:   lastAnalysisData || null,
            templateAnalysisJson: extractedTemplateCache?.embeddedJson || null,
            templateHtml:         extractedTemplateCache?.templateHtml || null,
            strategyJson:         jobAdResult?.job_resolved || lastAnalysisData?.resume_resolved || null,
            bridgeJson:           isDebugMode() ? (bridgeResult?.bridge_json || null) : null,
            colorPreferences,
            provider:             getAnalysisProvider(),
            userId:               currentUserId(),
            // Debug-mode Claude model override; empty string when unset. Server
            // validates against an allowlist and falls back to the default if
            // the value isn't recognized.
            debugModel:           (isDebugMode() && getAnalysisProvider() === "claude"
                                    ? (document.getElementById("debugModelSelect")?.value || "")
                                    : "")
          })
        });
        if (!res.ok && res.status !== 202) {
          throw new Error(await responseErrorMessage(res, "Generation request failed"));
        }

        const startTime = Date.now();
        // Netlify background functions have a 15-minute hard cap, so wait right
        // up to that ceiling. Long resumes (multi-page PDFs) can push Stage 1
        // extraction alone past the previous 12-minute cap.
        const maxWaitMs = 900000; // 15 min
        const pollIntervalMs = 4000;

        // Track whether we've forwarded the intermediate derived_palette to the
        // editor yet. Only send it once — subsequent polls carry the same payload
        // until "status: done" arrives with the finished HTML.
        let forwardedDerivedPalette = false;
        // For streaming previews: track the last partial HTML we pushed so we
        // don't re-push identical content on every 4 s poll (the SDK writes
        // partials every ~1 s, so many polls will see the same HTML).
        let lastPartialHtmlPushed = "";
        let editorOpenedForStreaming = false;
        let pollFailures = 0;
        while (Date.now() - startTime < maxWaitMs) {
          await new Promise(r => setTimeout(r, pollIntervalMs));
          if (myRunId !== _generationRunId) {
            generationInProgress = false;
            setHeaderStatus("generatingWebsiteStatus", "⚠ Generation was interrupted by a newer request. Please try again.", "rgba(251,171,156,.9)");
            return;
          }
          const remaining = Math.max(0, Math.round((maxWaitMs - (Date.now() - startTime)) / 1000));
          let pollRes;
          try {
            pollRes = await fetch(`/.netlify/functions/getPreviewResult?jobId=${jobId}`);
            pollFailures = 0;
          } catch {
            // Network blip (wifi drop, sleep/wake, edge hiccup). The background
            // job keeps running server-side, so skip this poll rather than
            // failing the whole run on one lost request.
            if (++pollFailures >= 5) {
              throw new Error("Lost connection while waiting for results.");
            }
            continue;
          }
          const parsed = await readJsonResponseSafely(pollRes);
          const data = parsed.data ?? { poll_status: pollRes.status, raw_body: parsed.text };
          // As soon as the backend publishes the derived palette (before HTML
          // is finished), push it to the editor so the vertical workbench fills
          // in early instead of staying blank until "done".
          if (!forwardedDerivedPalette && data?.derived_palette) {
            forwardedDerivedPalette = true;
            const editorWin = window.__portfolioEditorWindow;
            if (editorWin && !editorWin.closed) {
              try {
                editorWin.postMessage({ type: "provisional_palette", palette: data.derived_palette }, location.origin);
              } catch {}
            }
          }
          const stageMsg = data.stage
            ? `${data.stage} (${remaining}s) — Wait for completion to edit.`
            : `Generating portfolio… ${remaining}s — Wait for completion to edit.`;
          setHeaderStatus("generatingWebsiteStatus", stageMsg, "rgba(141,224,255,.75)");

          // Stage 5 streaming: partial HTML available. Open the editor early
          // (idempotent) and push each new partial. Controls stay disabled on
          // the editor side until the final "done" HTML arrives.
          if (data.status === "streaming" && typeof data.partial_html === "string") {
            if (!editorOpenedForStreaming) {
              editorOpenedForStreaming = true;
              try { ensureEditorWindow(); } catch {}
            }
            if (data.partial_html && data.partial_html !== lastPartialHtmlPushed) {
              lastPartialHtmlPushed = data.partial_html;
              const editorWin = window.__portfolioEditorWindow;
              if (editorWin && !editorWin.closed) {
                try {
                  editorWin.postMessage({
                    type: "portfolio_html_streaming",
                    html: data.partial_html,
                  }, location.origin);
                } catch {}
              }
            }
          }

          if (data.status === "done") {
            clearInterval(renderCountdown);
            generationResult    = { ...data, colorPreferences };
            generationInProgress = false;
            onCreditUsed();
            setHeaderStatus("generatingWebsiteStatus", "✓ Website generated", "rgba(118,176,34,.9)");
            setApplyBtnState(true);
            populateGenerationDebug(data);
            return;
          }
          if (!pollRes.ok) {
            throw new Error(data.error || `Poll failed with HTTP ${pollRes.status}${parsed.text ? `: ${parsed.text.slice(0, 160)}` : ""}`);
          }
          if (data.status === "error") {
            if (data.quota) { setQuotaStatus(data); showUpgradePrompt(data); return; }
            throw new Error(data.error || "Generation failed.");
          }
        }
        throw new Error("Generation timed out after 15 minutes.");
      } catch (e) {
        clearInterval(renderCountdown);
        generationError     = e.message;
        generationInProgress = false;
        setHeaderStatus("generatingWebsiteStatus", "Generation failed: " + e.message, "rgba(251,171,156,.9)");
        setApplyBtnState(true);
      }
    }

    // ----------------------------
    // Submission (Page 3)
    // ----------------------------

    function buildSummaryHtml(all){
      const esc = (s) => String(s ?? "")
        .replaceAll("&","&amp;")
        .replaceAll("<","&lt;")
        .replaceAll(">","&gt;")
        .replaceAll('"',"&quot;")
        .replaceAll("'","&#39;");

      return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>MyPersonalPortfolioWebsiteSummary</title>
  <style>
    body{ font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; margin: 20px; line-height:1.5; }
    h1{ margin:0 0 8px; }
    .muted{ color:#444; }
    pre{ background:#f6f6f6; border:1px solid #ddd; border-radius:10px; padding:12px; overflow:auto; }
  </style>
</head>
<body>
  <h1>My Personal Portfolio Website Summary</h1>
  <div class="muted">Generated from form submission.</div>
  <h2>Raw data</h2>
  <pre>${esc(JSON.stringify(all, null, 2))}</pre>
</body>
</html>`;
    }

    async function doPreview() {
      if (generationInProgress) {
        setHeaderStatus("generatingWebsiteStatus", "Still generating… please wait.", "rgba(141,224,255,.75)");
        return;
      }

      if (!generationResult) {
        if (!requireCredits()) return;
        // Fallback: generation wasn't triggered automatically — run it now
        generationError = null;
        await doGenerateWebsite();
        if (!generationResult) return;
      }

      setHeaderStatus("editorAutoOpenStatus", "Preparing website preview…", "rgba(141,224,255,.75)");

      if (isSlotFillMode() && currentTemplateNeedsMastheadImage() && !mastheadImageResult?.image_url) {
        const message = mastheadImageResult?.skipped
          ? "Masthead image skipped; using template masthead."
          : mastheadImageError
          ? `⚠ Masthead image failed: ${mastheadImageError}`
          : mastheadImageProgressMessage();
        const statusColor = mastheadImageResult?.skipped
          ? "rgba(118,176,34,.9)"
          : mastheadImageError
            ? "rgba(251,171,156,.9)"
            : "rgba(141,224,255,.75)";
        setHeaderStatus("colorsChosenStatus", message, statusColor);
      }

      const previewHtml = currentPortfolioHtmlForEditor(generationResult);

      // Set localStorage with the current HTML *before* opening the window so the
      // editor never reads an empty slot. The popup-blocker rule only fires on
      // window.open(), not on localStorage writes.
      const existingEditorWin = window.__portfolioEditorWindow;
      const hasExistingEditorWin = !!(existingEditorWin && !existingEditorWin.closed);
      if (!hasExistingEditorWin) cachePreviewHtml(previewHtml);
      // Pass page 4 colors so the editor can offer a "Reset to default" option
      const p4Colors = getPage3Colors().theme;
      cachePage4Colors(p4Colors);
      cacheImageGenerationContext({ page1: getPage1(), colorSpec: p4Colors });
      const editorWin = hasExistingEditorWin
        ? existingEditorWin
        : window.open(editorShellUrl(), "_blank");
      window.__portfolioEditorWindow = editorWin;

      // Collect visuals and inject them (client-side, may be instant or async).
      const { artifacts: dynamicVisuals } = await getPage5Artifacts();
      const structuredVisuals = await collectStructuredArtifacts();
      const allVisuals = [...structuredVisuals, ...dynamicVisuals];

      const data = generationResult;

      let finalHtml = currentPortfolioHtmlForEditor(data);
      if (allVisuals.length > 0) {
        const preInjectHasMastheadStyle = /id="braid-masthead-image"/i.test(finalHtml);
        finalHtml = injectArtifacts(finalHtml, allVisuals);
        const postInjectHasMastheadStyle = /id="braid-masthead-image"/i.test(finalHtml);
        console.log("[doPreview] injectArtifacts: visuals=", allVisuals.length, "pre-inject masthead style=", preInjectHasMastheadStyle, "post-inject=", postInjectHasMastheadStyle, "finalHtml length=", finalHtml.length);
      }
      // Push the final HTML to the already-open editor window via postMessage
      // even when there were no artifact edits; otherwise the editor can stay
      // stuck on the pre-opened "Preparing website…" placeholder.
      setHeaderStatus("editorAutoOpenStatus", "Sending website to editor…", "rgba(141,224,255,.75)");
      pushPreviewHtmlUpdate(finalHtml, { fresh: true });
      setHeaderStatus("editorAutoOpenStatus", "Website sent to editor.", "rgba(141,224,255,.75)");
      setTimeout(() => {
        const el = document.getElementById("editorAutoOpenStatus");
        if (el?.textContent?.trim() === "Website sent to editor.") {
          setHeaderStatus("editorAutoOpenStatus", "");
        }
      }, 4000);

      const resumeData = getPage1();
      const designData = getPage2Template();
      const colorsData = getPage3Colors();
      const jobData    = getPage4Job();

      const all = { resume: resumeData, job: jobData, design: designData, colors: colorsData, visuals: allVisuals };
      const summaryHtml = buildSummaryHtml(all);
      const dlFinalHtml = document.getElementById("dlFinalHtml");
      const dlSummary   = document.getElementById("dlSummaryHtml");
      greyRendererButtons(false);
      if (dlFinalHtml) dlFinalHtml.onclick = async () => downloadPortfolioAsZip(finalHtml, "portfolio");
      if (dlSummary)   dlSummary.onclick   = () => downloadText("MyPersonalPortfolioWebsiteSummary.html", summaryHtml, "text/html");

      // ── Debug panel — re-wire payload with visuals included now that generation ran ──
      if (isDebugMode()) wirePayloadDebug();

      setHeaderStatus("bridgeStatus", "");
      if (data.truncated) {
        setHeaderStatus("generatingWebsiteStatus", "✓ Portfolio ready — output cut short, try regenerating", "rgba(251,171,156,.8)");
      } else {
        setHeaderStatus("generatingWebsiteStatus", "✓ Portfolio ready", "rgba(118,176,34,.9)");
      }

      // If the popup was blocked, editorWin is null — open now that localStorage is set.
      if (!editorWin || editorWin.closed) {
        window.open(editorShellUrl(), "_blank");
      }
    }

    // ----------------------------
    // Page button wiring
    // ----------------------------
    document.getElementById("toPage1")?.addEventListener("click", () => setStep(1));

    // Design page (displayed Page 3) — track which template source the user
    // picked, and if they picked "url" (Enter a name) capture the name they
    // typed. This is a detail event with params, fired manually here instead
    // of via data-umami-event on the button, because the mirror only picks up
    // static data-umami-event-* attributes and we need the values at click
    // time. Umami and GA both receive the same event with the same params.
    document.getElementById("next2")?.addEventListener("click", () => {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value || "";
      const params = { template_source: source };
      // "keyword" is the "Pick a template" radio — the <select> value is a
      // template name from templates.json (Marcus, Hal, etc.). Clean enum for
      // analytics dashboards; no length cap needed.
      if (source === "keyword") {
        const name = document.getElementById("modelTemplate")?.value || "";
        if (name) params.template_name = name;
      }
      try { window.umami?.track?.("intake-page3-complete", params); } catch {}
      try { window.gtag?.("event", "intake_page3_complete", params); } catch {}
    });

    // Page 1 — reset resets only page 1 fields (major, specialization, resume)
    const reset1 = document.getElementById("reset1");
    if (reset1) makeDoubleClickReset(reset1, () => {
      ["major","specialization"].forEach(id => {
        const el = document.getElementById(id); if (el) el.value = "";
      });
      if (resumeUpload) resumeUpload.value = "";
      resumeAnalysisCache = null;
      lastAnalysisData = null;
      userHasSelectedPalette = false;
      userHasCustomizedColors = false;
      paletteSuggestionsLocked = false;
      displayedSuggestedPalettes = [];
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      setResumeAnalysisStatus("");
    });

    // ── Downstream invalidation ───────────────────────────────────────────────
    // When the user goes back to a page and changes an input, invalidate everything
    // downstream that depended on that input. Attach listeners once at init time;
    // they only invalidate if the user is currently on that page (currentStep check).

    // Clear a status only if the corresponding background task is not currently running.
    // If it IS running, its own countdown/update messages are still accurate — leave them.
    function clearIfIdle(statusId, inProgressFlag) {
      if (!inProgressFlag) setHeaderStatus(statusId, "");
    }

    function invalidateFromPage1() {
      if (activePageId() !== "page1") return;
      // Resume/major/specialization changed — everything downstream is stale
      lastAnalysisData     = null;
      resumeAnalysisCache  = null;
      userHasSelectedPalette = false;
      userHasCustomizedColors = false;
      paletteSuggestionsLocked = false;
      displayedSuggestedPalettes = [];
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      jobAdResult          = null;
      page2Submitted       = false;
      page3Submitted       = false;
      page4Submitted       = false;
      extractedTemplateCache = null;
      bridgeResult         = null;
      generationResult     = null;
      autoMastheadImageTriggered = false;
      // Abort any in-flight downstream tasks
      ++_jobAdRunId; ++_braidRunId; ++_bridgeRunId; ++_generationRunId;
      // Resume analysis may have already auto-started on file change — don't stomp it
      if (!resumeAnalysisPending) setResumeAnalysisStatus("");
      setHeaderStatus("jobAnalysisStatus", "");
      setHeaderStatus("templateExtractStatus", "");
      setHeaderStatus("braidStatus", "");
      setHeaderStatus("bridgeStatus", "");
      setHeaderStatus("editorAutoOpenStatus", "");
      setHeaderStatus("generatingWebsiteStatus", "");
      setApplyBtnState(false);
      setOpenEditorReady(false);
    }

    function invalidateFromPage2() {
      if (activePageId() !== "page2") return;
      // Job ad changed — job result and everything downstream is stale
      jobAdResult      = null;
      page2Submitted   = false;
      bridgeResult     = null;
      generationResult = null;
      autoMastheadImageTriggered = false;
      // Abort any in-flight downstream tasks
      ++_jobAdRunId; ++_braidRunId; ++_bridgeRunId; ++_generationRunId;
      setHeaderStatus("jobAnalysisStatus", "");
      setHeaderStatus("braidStatus", "");
      setHeaderStatus("bridgeStatus", "");
      setHeaderStatus("editorAutoOpenStatus", "");
      setHeaderStatus("generatingWebsiteStatus", "");
      setApplyBtnState(false);
      setOpenEditorReady(false);
      // Auto-restart job analysis (page2Submitted was just cleared, re-trigger via flag check below)
      if (page4Submitted) doAnalyzeAndExtractJobAd();
    }

    function invalidateFromPage3() {
      if (activePageId() !== "page3") return;
      // Design/template changed — template cache and everything downstream is stale
      extractedTemplateCache = null;
      lastExtractedTemplate  = "";   // force re-extraction even if same file/keyword
      normalizedTemplateResult = null;
      normalizeTemplatePending = null;
      ++_normalizeRunId;
      templatePaletteRendered = false;
      userHasSelectedPalette = false;
      userHasCustomizedColors = false;
      paletteSuggestionsLocked = false;
      displayedSuggestedPalettes = [];
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      bridgeResult           = null;
      generationResult       = null;
      autoMastheadImageTriggered = false;
      // Abort any in-flight downstream tasks
      ++_braidRunId; ++_bridgeRunId; ++_generationRunId;
      page3Submitted = false;
      setHeaderStatus("templateExtractStatus", "");
      setHeaderStatus("braidStatus", "");
      setHeaderStatus("bridgeStatus", "");
      setHeaderStatus("editorAutoOpenStatus", "");
      setHeaderStatus("generatingWebsiteStatus", "");
      setApplyBtnState(false);
      setOpenEditorReady(false);
      // Re-run extraction if a template source is already selected (restores the status message)
      extractTemplateInBackground();
      // Auto-restart: braid triggers from page 3, slot-fill/design-options from page 4
      if (page4Submitted) page4OpenEditorAction();
    }

    function invalidateFromPage4({ preserveComplements = false } = {}) {
      if (activePageId() !== "page4") return;
      if (suppressPage4Invalidation) return;
      if (!preserveComplements) selectedPaletteComplements = null;
      updatePageColorInputSplitSwatches();

      if (slotFillInProgress || generationInProgress || braidInProgress) {
        tracePortfolioPipeline("page4:ignore-invalidation-during-generation", {});
        return;
      }

      if (!page4Submitted && !generationResult && !bridgeResult) {
        setOpenEditorReady(true);
        return;
      }

      if (isBraidMode()) {
        // Live-apply new colors to already-generated result without re-triggering generation
        if (generationResult?.base_site_html) {
          generationResult.site_html = composeBraidPreviewHtml(generationResult);
          pushPreviewHtmlUpdate(generationResult.site_html);
        }
        return;
      }

      // Slot-fill / design-options: colors changed — generation is stale
      tracePortfolioPipeline("page4:invalidate-colors", {});
      page4Submitted = false;
      clearColorRelatedStatusMessages();
      setApplyBtnState(false);
      setOpenEditorReady(false);
      bridgeResult     = null;
      generationResult = null;
      ++_bridgeRunId; ++_generationRunId;
    }

    function clearColorRelatedStatusMessages() {
      setHeaderStatus("colorsChosenStatus", "");
      setHeaderStatus("braidStatus", "");
      setHeaderStatus("bridgeStatus", "");
      setHeaderStatus("editorAutoOpenStatus", "");
      setHeaderStatus("generatingWebsiteStatus", "");
    }

    const EDITOR_REVISION_STEPS = { resume: 1, job: 2, design: 3 };
    const EDITOR_REVISION_LABELS = { resume: "New resume", job: "New Job", design: "New Design", palette: "AI color guidance" };

    function postEditorRevisionStatus(kind, message, level = "ok") {
      const editorWin = window.__portfolioEditorWindow;
      if (!editorWin || editorWin.closed) return;
      try {
        editorWin.postMessage({ type: "editor_revision_status", kind, message, level }, location.origin);
      } catch {}
    }

    function requestEditorInputRevision(kind, sourceWindow = null) {
      const step = EDITOR_REVISION_STEPS[kind];
      const label = EDITOR_REVISION_LABELS[kind] || "Revision";
      if (!step) {
        postEditorRevisionStatus(kind, "Unknown revision request.", "error");
        return;
      }

      if (sourceWindow && !sourceWindow.closed) window.__portfolioEditorWindow = sourceWindow;
      editorRerunRequest = { kind, requestedAt: Date.now() };
      // Pause page-4 auto-restarts while the user is editing earlier inputs.
      page4Submitted = false;
      setOpenEditorReady(false);
      setHeaderStatus(
        "editorAutoOpenStatus",
        `${label}: update this step, then click Next to regenerate.`,
        "rgba(141,224,255,.75)"
      );
      setStep(step);
      try { window.focus(); } catch {}
      postEditorRevisionStatus(kind, `${label}: update the intake form, then click Next to regenerate.`);
    }

    function applyEditorSubmittedResume(msg, sourceWindow) {
      try {
        const majorEl = document.getElementById("major");
        const specEl  = document.getElementById("specialization");
        if (majorEl && typeof msg.major === "string")          majorEl.value = msg.major;
        if (specEl  && typeof msg.specialization === "string") specEl.value  = msg.specialization;
        majorEl?.dispatchEvent(new Event("input", { bubbles: true }));
        specEl?.dispatchEvent(new Event("input", { bubbles: true }));

        const fileInput = document.getElementById("resumeUpload");
        if (fileInput && typeof msg.base64 === "string" && msg.base64) {
          const byteString = atob(msg.base64);
          const len = byteString.length;
          const buf = new Uint8Array(len);
          for (let i = 0; i < len; i++) buf[i] = byteString.charCodeAt(i);
          const file = new File([buf], msg.fileName || "resume.pdf", { type: msg.fileMime || "application/pdf" });
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
          // Reuse the existing change-handler pipeline (filename display + auto-analysis kickoff).
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        }

        // Switch the form to the resume step and queue the regen — same path as the
        // existing "New resume" button flow.
        requestEditorInputRevision("resume", sourceWindow);
      } catch (err) {
        console.error("[applyEditorSubmittedResume] error:", err);
        try {
          sourceWindow?.postMessage({
            type: "editor_revision_status",
            kind: "resume",
            text: `Could not apply new resume: ${err?.message || err}`,
            level: "error"
          }, location.origin);
        } catch {}
      }
    }

    function sanitizeEditorPalettePreferences(value) {
      if (!value || typeof value !== "object") return null;
      if (value.mode === "text") {
        const text = String(value.text || "").trim();
        if (!text) return null;
        return { mode: "text", text: text.slice(0, 500) };
      }
      const swatches = Array.isArray(value.swatches)
        ? value.swatches.map(hex => normalizeToHex(hex)).filter(Boolean).slice(0, 8)
        : [];
      if (!swatches.length) return null;
      const assignments = Array.isArray(value.assignments)
        ? value.assignments.map((item, index) => ({
            rank: Number.isFinite(Number(item?.rank)) ? Number(item.rank) : index + 1,
            hex: normalizeToHex(item?.hex) || swatches[index] || "",
            sourceOrdinal: item?.sourceOrdinal ?? null,
            sourceVariable: String(item?.sourceVariable || "").slice(0, 80),
            original: normalizeToHex(item?.original) || "",
          })).filter(item => item.hex).slice(0, 8)
        : [];
      return { mode: "swatches", swatches, assignments };
    }

    function applyEditorPaletteSwatchesToPage4(swatches = []) {
      const ids = ["primary", "secondary", "tertiary", "accent2", "accent1"];
      suppressPage4Invalidation = true;
      try {
        ids.forEach((id, index) => {
          const el = document.getElementById(id);
          const hex = swatches[index];
          if (el && hex) {
            el.value = hex;
            el.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
      } finally {
        suppressPage4Invalidation = false;
      }
      userHasCustomizedColors = true;
      userHasSelectedPalette = true;
      paletteSuggestionsLocked = true;
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      updatePageColorInputSplitSwatches();
      cachePage4Colors(getPage3Colors().theme);
    }

    async function handleEditorPaletteRegeneration(msg, sourceWindow) {
      if (sourceWindow && !sourceWindow.closed) window.__portfolioEditorWindow = sourceWindow;
      const colorPreferences = sanitizeEditorPalettePreferences(msg?.colorPreferences);
      if (!colorPreferences) {
        postEditorRevisionStatus("palette", "Choose swatches or enter color instructions before regenerating.", "error");
        return;
      }

      const colorError = await validatePage4ColorChoice(colorPreferences);
      if (colorError) {
        postEditorRevisionStatus("palette", colorError, "error");
        return;
      }

      if (colorPreferences.mode === "swatches") {
        applyEditorPaletteSwatchesToPage4(colorPreferences.swatches);
      }

      try {
        postEditorRevisionStatus("palette", "Regenerating portfolio with AI color guidance.");
        const started = await page4OpenEditorAction({
          forceRegenerateKind: "palette",
          colorPreferences,
        });
        if (!started) {
          postEditorRevisionStatus("palette", "Regeneration did not start. Check the color guidance and try again.", "error");
        }
      } catch (err) {
        postEditorRevisionStatus("palette", `Regeneration could not start: ${err?.message || err}`, "error");
      }
    }

    function resetGeneratedPortfolioForEditorRerun(kind) {
      const label = EDITOR_REVISION_LABELS[kind] || "revised inputs";
      ++_braidRunId;
      ++_slotFillRunId;
      ++_bridgeRunId;
      ++_generationRunId;
      ++_mastheadImageRunId;

      generationResult = null;
      generationError = null;
      generationInProgress = false;
      braidInProgress = false;
      slotFillInProgress = false;
      bridgeInProgress = false;
      autoMastheadImageTriggered = false;
      mastheadImageInProgress = false;
      mastheadImageResult = null;
      mastheadImageError = null;
      mastheadImageStartTimestamp = null;
      clearInterval(mastheadImageTicker);
      clearInterval(mastheadWaitTicker);
      mastheadImageTicker = null;
      mastheadWaitTicker = null;

      clearColorRelatedStatusMessages();
      setApplyBtnState(false);
      setOpenEditorReady(false);
      greyRendererButtons(true);
      const message = `Regenerating portfolio from ${label.toLowerCase()}…`;
      setHeaderStatus("editorAutoOpenStatus", message, "rgba(141,224,255,.75)");
      pushPreviewHtmlUpdate(editorLoadingHtml(message));
    }

    function scheduleEditorRevisionRerun(completedKind) {
      if (!editorRerunRequest || editorRerunInProgress) return;
      setTimeout(() => { continueEditorRevisionRerun(completedKind); }, 0);
    }

    async function continueEditorRevisionRerun(completedKind) {
      const request = editorRerunRequest;
      if (!request || editorRerunInProgress) return;
      const kind = request.kind;
      if (
        completedKind !== kind &&
        !(completedKind === "design" && (kind === "resume" || kind === "job"))
      ) {
        return;
      }

      editorRerunInProgress = true;
      try {
        if (kind === "resume" && completedKind === "resume") {
          page2Action();
          if (!page3Action()) {
            setStep(3);
            setHeaderStatus("editorAutoOpenStatus", "Choose a design, then click Next to regenerate.", "rgba(141,224,255,.75)");
            postEditorRevisionStatus(kind, "Choose a design in the intake form, then click Next to regenerate.");
            return;
          }
        } else if (kind === "job" && completedKind === "job") {
          if (!page3Action()) {
            setStep(3);
            setHeaderStatus("editorAutoOpenStatus", "Choose a design, then click Next to regenerate.", "rgba(141,224,255,.75)");
            postEditorRevisionStatus(kind, "Choose a design in the intake form, then click Next to regenerate.");
            return;
          }
        }

        setStep(4);
        postEditorRevisionStatus(kind, "Preparing to regenerate portfolio from revised inputs.");
        const started = await page4OpenEditorAction({ forceRegenerateKind: kind });
        if (!started) {
          postEditorRevisionStatus(kind, "Fix the color choice on page 4, then click Open Editor to regenerate.", "error");
        }
      } catch (err) {
        const message = err?.message || String(err);
        setHeaderStatus("editorAutoOpenStatus", `⚠ Regeneration could not start: ${message}`, "rgba(251,171,156,.9)");
        postEditorRevisionStatus(kind, `Regeneration could not start: ${message}`, "error");
      } finally {
        editorRerunInProgress = false;
      }
    }

    // Page 1 inputs
    ["major", "specialization"].forEach(id => {
      document.getElementById(id)?.addEventListener("input", invalidateFromPage1);
    });
    resumeUpload?.addEventListener("change", invalidateFromPage1);

    // Page 2 inputs
    ["desiredRole", "jobAd"].forEach(id => {
      document.getElementById(id)?.addEventListener("input", invalidateFromPage2);
    });

    // Page 3 inputs — template source radios, design selects, template keyword/file
    ["designStyle", "designStyleOther", "designComposition", "designRenderMode", "designDensity",
     "useEmojiIcons", "mainSectionMode", "alternateSections", "modelTemplate"].forEach(id => {
      const el = document.getElementById(id);
      el?.addEventListener("change", invalidateFromPage3);
      el?.addEventListener("input",  invalidateFromPage3);
    });
    document.querySelectorAll('input[name="templateSource"], input[name="templateCopyrightMode"]')
      .forEach(el => el.addEventListener("change", invalidateFromPage3));
    document.getElementById("templateScreenshotInput")
      ?.addEventListener("change", invalidateFromPage3);

    // Page 4 inputs — color pickers
    THEME_INPUT_IDS.forEach(id => {
      const el = document.getElementById(id);
      el?.addEventListener("input", invalidateFromPage4);
      el?.addEventListener("change", invalidateFromPage4);
    });
    document.getElementById("useSampleColors")?.addEventListener("change", invalidateFromPage4);

    // ── Page action helpers (action = everything except setStep) ─────────────
    function page1Action() {
      const errs = [];
      if (!validateField("major",          true)) errs.push("major");
      if (!validateField("specialization", true)) errs.push("specialization");
      if (!resumeUpload.files?.length) {
        const dropzone = resumeUpload.closest(".dropzone");
        const msg = document.getElementById("_msg_resumeUpload") || (() => {
          const m = document.createElement("div");
          m.id = "_msg_resumeUpload";
          m.style.cssText = "font-size:13px; font-weight:600; margin-top:6px; min-height:16px;";
          dropzone?.after(m);
          return m;
        })();
        msg.textContent = "⚠ Please upload your resume to continue.";
        msg.style.color = "#fbab9c";
        if (dropzone) {
          dropzone.style.borderColor = "#fbab9c";
          dropzone.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        errs.push("resume");
      } else {
        const dropzone = resumeUpload.closest(".dropzone");
        if (dropzone) dropzone.style.borderColor = "";
        const msg = document.getElementById("_msg_resumeUpload");
        if (msg) msg.textContent = "";
      }
      return errs.length === 0; // returns true if valid
    }

    document.getElementById("next1")?.addEventListener("click", () => {
      if (!page1Action()) return;
      window.umami?.track("form-step-complete", { step: 1 });
      if (resumeUpload.files?.[0] && hasCreditsRemaining()) analyzeResumeInBackground(resumeUpload.files[0]);
      setStep(2);
      scheduleEditorRevisionRerun("resume");
    });
    document.getElementById("dbgSubmit1")?.addEventListener("click", () => { page1Action(); });

    // Page 3 (Design / Template)
    document.getElementById("back2")?.addEventListener("click", () => setStep(1));
    document.getElementById("next2")?.addEventListener("click", () => {
      if (!page3Action()) return;
      window.umami?.track("form-step-complete", { step: 2 });
      setStep(3);
    });

    function onEnterPage2() {
      applyDesignDefaults();
      updateTemplateUI();
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      if (extractedTemplateCache) {
        populateTemplateExtractPanel(extractedTemplateCache);
      } else if (source && source !== "none") {
        extractTemplateInBackground();
      } else if (source === "none") {
        setTemplateExtractStatus("Design options selected", "rgba(234,240,255,.45)");
      }
    }

    function page3Action() {
      const source = document.querySelector('input[name="templateSource"]:checked')?.value;
      tracePortfolioPipeline("page3:submit", {
        source,
        keyword: document.getElementById("modelTemplate")?.value?.trim() || "",
        extractTemplateMode: document.getElementById("extractTemplateMode")?.value || "(default)",
        hasExtractedCache: !!extractedTemplateCache,
        cacheTemplateMode: extractedTemplateCache?.templateMode || null
      });

      function showSourceMsg(text) {
        let msg = document.getElementById("_msg_templateSource");
        if (!msg) {
          msg = document.createElement("div");
          msg.id = "_msg_templateSource";
          msg.style.cssText = "font-size:11.5px; margin-top:4px; min-height:14px; color:rgba(251,171,156,.9);";
          const anchor = document.querySelector('[name="templateSource"]')?.closest(".grid");
          if (anchor) anchor.after(msg);
        }
        msg.textContent = text;
      }

      if (!source) { showSourceMsg("Please select a template option."); return false; }
      document.getElementById("_msg_templateSource") && (document.getElementById("_msg_templateSource").textContent = "");

      if (source === "keyword") {
        const val = document.getElementById("modelTemplate")?.value?.trim() || "";
        if (!val) { showSourceMsg("Please enter a name or keyword (e.g. Biology, Psychology)."); return false; }
        if (looksLikeUrl(val)) { showSourceMsg("Please enter a name or keyword, not a URL."); return false; }
      }
      if (source === "file") {
        const file = templateScreenshotInput?.files?.[0];
        if (!file) { showSourceMsg("Please select a screenshot or HTML file."); return false; }
      }

      const copyrightWrap = document.getElementById("templateCopyrightWrap");
      if (copyrightWrap && copyrightWrap.style.display !== "none") {
        const copyrightAnswered = !!document.querySelector('input[name="templateCopyrightMode"]:checked');
        if (!copyrightAnswered) {
          showSourceMsg("Please answer the website spec question before continuing.");
          copyrightWrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
          return false;
        }
      }

      if (source !== "none") {
        extractTemplateInBackground().then(() => {
          tracePortfolioPipeline("page3:template-ready", {
            source,
            keyword: document.getElementById("modelTemplate")?.value?.trim() || "",
            cacheTemplateMode: extractedTemplateCache?.templateMode || null,
            isSlotFill: isSlotFillMode(),
            isBraid: isBraidMode(),
            pipelineThatWillRun: isSlotFillMode() ? "slot-fill" : isBraidMode() ? "braid" : "(none)"
          });
          if (isDebugMode() && extractedTemplateCache) {
            populateTemplateExtractPanel(extractedTemplateCache);
            document.getElementById("templateExtractPanel")?.classList.remove("hidden");
            document.getElementById("templateExtractPanel")?.querySelector("details")?.setAttribute("open", "");
          }
        });
      } else {
        setTemplateExtractStatus("Design options selected", "rgba(234,240,255,.45)");
      }
      return true;
    }

    document.getElementById("dbgSubmit3")?.addEventListener("click", () => { page3Action(); });

    // back3 on Color scheme returns to Website spec (step 3), re-populating its panels
    document.getElementById("back3")?.addEventListener("click", () => { onEnterPage2(); setStep(3); });

    // Page 3 (Colors)
    // Slots are already in dominance order (c1 most dominant), so suggested palettes and
    // the key-colour pickers both display c1…c5 left to right and stay in step. This used
    // to re-sort the suggested swatches by an area-prior × chroma prominence score while
    // the pickers sat in fixed DOM order, so clicking a palette appeared to shuffle it.
    const PALETTE_SLOTS = THEME_SLOT_KEYS;
    const MISSING_PALETTE_SWATCH_BACKGROUND = "linear-gradient(135deg, transparent 0%, transparent 46%, #ff2f2f 46%, #ff2f2f 54%, transparent 54%, transparent 100%), #000000";

    function isMissingPaletteColor(value) {
      return value == null || String(value).trim() === "";
    }

    function renderSuggestedPalettes(analysisData) {
      const msg = document.getElementById("suggestedPalettesMsg");
      const container = document.getElementById("suggestedPalettes");
      const rows      = document.getElementById("suggestedPalettesRows");
      if (!container || !rows) return;
      const inputPalette = getInputPaletteSuggestion();

      // Combined slots: AI palettes from resume analysis first, then rule-based
      // fallback palettes derived from the major/specialization. The renderer
      // dedupes by hex signature so identical suggestions across the two sets
      // collapse automatically.
      const resolvedData = analysisData ?? lastAnalysisData;
      const aiPalettes = getCompatibleColorSchemes(resolvedData);
      // Track counters so the labels reset per source (e.g. "AI palette 1/2"
      // and "Suggested palette 1/2") rather than counting globally.
      let aiCounter = 0;
      let ruleCounter = 0;
      const aiRows = aiPalettes
        .filter(p => (Array.isArray(p.colors) && p.colors.length) || p.base_colors || p.background || p.foreground || p.primary || p.secondary || p.accent || p.tertiary)
        .slice(0, 6)
        .map(p => {
          // New format: semantic base colors
          // Legacy format: ordered slot array or named slot aliases
          const colors = Array.isArray(p.colors)
            ? mapAiPaletteToUiSlots(p.colors)
            : normalizeThemeColors(p.base_colors || p);
          const isRule = p._paletteSource === "rule";
          const idx = isRule ? ++ruleCounter : ++aiCounter;
          const defaultLabel = isRule ? `Suggested palette ${idx}` : `AI palette ${idx}`;
          return { label: p.how_used || defaultLabel, colors };
        });

      const dedupePalettes = list => {
        const seen = new Set();
        return list.filter(palette => {
          if (palette?.pending) return true;
          const key = getPaletteKey(palette);
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      };

      // Bumped from 4/5 to 6/7 so both the AI-generated palettes and the
      // rule-based fallback palettes fit side-by-side.
      const MAX = inputPalette ? 7 : 6;
      const incoming = dedupePalettes([...(inputPalette ? [inputPalette] : []), ...aiRows]);
      let visible;
      if (paletteSuggestionsLocked && displayedSuggestedPalettes.length) {
        const merged = [...displayedSuggestedPalettes];
        const seen = new Set(merged.map(getPaletteKey).filter(Boolean));
        incoming.forEach(palette => {
          const key = getPaletteKey(palette);
          if (!key || seen.has(key) || merged.length >= MAX) return;
          seen.add(key);
          merged.push(palette);
        });
        displayedSuggestedPalettes = merged.slice(0, MAX);
        visible = displayedSuggestedPalettes;
      } else {
        visible = incoming.slice(0, MAX);
        displayedSuggestedPalettes = visible.slice();
      }

      const populated = visible.filter(Boolean).length;
      const totalAvailable = Math.max(populated, Math.min(MAX, incoming.length));
      const dataLoaded = !!(resolvedData);
      if (msg) {
        if (populated >= MAX) {
          msg.style.display = "none";
        } else if (dataLoaded) {
          msg.textContent = populated === 0
            ? "(No palettes found in analysis)"
            : paletteSuggestionsLocked
              ? `(${populated} visible; late arrivals append only)`
              : `(${populated} of ${totalAvailable} loaded)`;
          msg.style.display = "block";
        } else {
          msg.textContent = "(Thinking\u2026)";
          msg.style.display = "block";
        }
      }

      rows.innerHTML = "";
      // The first non-empty/non-pending palette is the "default" — gets a subtle outline.
      // Covers both keyword/file mode (template-derived palette is prepended at index 0)
      // and DirectDesign mode (first AI palette is the default).
      let defaultMarked = false;
      visible.slice(0, MAX).forEach(palette => {
        const empty = !palette;
        const pending = !!palette?.pending;
        const isDefault = !empty && !pending && !defaultMarked;
        if (isDefault) defaultMarked = true;
        const row = document.createElement("div");
        let rowStyle = `display:flex; flex-direction:column; gap:6px; padding:7px 10px; border-radius:8px; border:1px solid rgba(255,255,255,.1); background:rgba(0,0,0,.15);`;
        if (isDefault) {
          rowStyle += " outline: 1px solid rgba(141,186,255,.5); outline-offset: -1px; background: rgba(102,126,234,.08);";
        }
        row.style.cssText = rowStyle;

        const swatches = document.createElement("div");
        swatches.style.cssText = "display:flex; gap:3px; flex-wrap:wrap;";
        if (!pending) {
          // A palette carries as many colours as its source actually had — a template's
          // embedded palette runs 9–18, a sparse one fewer than five. Draw exactly those.
          // The missing-swatch marker is kept only for placeholder (`empty`) rows, where a
          // fixed-width skeleton is what we want.
          const drawnSlots = empty ? PALETTE_SLOTS : paletteSlots(palette.colors);
          drawnSlots.forEach(slot => {
            const s = document.createElement("span");
            const rawColor = empty ? "" : palette.colors?.[slot];
            const missingColor = !empty && isMissingPaletteColor(rawColor);
            const complementColor = missingColor ? "" : getPaletteComplementColor(palette.colors, slot);
            const color = empty ? "rgba(255,255,255,.07)" : rawColor;
            const background = missingColor
              ? MISSING_PALETTE_SWATCH_BACKGROUND
              : complementColor
                ? `linear-gradient(135deg, ${color} 0%, ${color} 50%, ${complementColor} 50%, ${complementColor} 100%)`
                : color;
            // Works for any slot, including c6+ which has no THEME_SLOT_LABELS entry.
            const roleLabel = THEME_SLOT_LABELS[slot] || slot.toUpperCase();
            s.title = missingColor
              ? `${roleLabel}: no extracted color`
              : complementColor
                ? `${roleLabel}: ${color || ""} / complement ${complementColor}`
                : `${roleLabel}: ${color || ""}`;
            s.setAttribute("aria-label", missingColor
              ? `${roleLabel} color missing`
              : complementColor
                ? `${roleLabel} ${color || ""} with complement ${complementColor}`
                : `${roleLabel} ${color || ""}`);
            s.style.cssText = `width:44px; height:23px; border-radius:4px; background:${background}; border:2px solid rgba(255,255,255,.85); display:inline-block; box-shadow:0 0 0 1px rgba(0,0,0,.25);${empty ? "" : missingColor ? " cursor:not-allowed;" : " cursor:pointer;"}`;
            if (!empty) {
              const stopSwatchClick = e => {
                e.stopPropagation();
                e.preventDefault();
              };
              if (missingColor) {
                s.addEventListener("click", stopSwatchClick);
                s.addEventListener("dblclick", stopSwatchClick);
              } else {
                // Click (single or double): apply this swatch's color to the last-focused (or first) color picker
                const applySwatchColor = e => {
                  stopSwatchClick(e);
                  userHasSelectedPalette = true;
                  userHasCustomizedColors = true;
                  paletteSuggestionsLocked = true;
                  selectedSuggestedPaletteKey = "";
                  selectedPaletteComplements = null;
                  const targetId = typeof focusedColorId !== "undefined" ? focusedColorId : "primary";
                  const input = document.getElementById(targetId);
                  if (input) input.value = rawColor;
                  updatePageColorInputSplitSwatches();
                  invalidateFromPage4();
                };
                s.addEventListener("click", applySwatchColor);
                s.addEventListener("dblclick", applySwatchColor);
              }
            }
            swatches.appendChild(s);
          });
        }

        const lbl = document.createElement("span");
        lbl.style.cssText = "font-size:12px; font-weight:400; line-height:1.4; white-space:normal; width:100%;";
        lbl.style.color = empty ? "rgba(255,255,255,.18)" : "rgba(234,240,255,.7)";
        lbl.textContent = empty ? "" : palette.label;

        // Top row: swatches grow on the left, Copy All button sits on the right.
        const topRow = document.createElement("div");
        topRow.style.cssText = "display:flex; align-items:center; gap:8px;";
        if (!pending) {
          swatches.style.flex = "1";
          topRow.append(swatches);
        }

        if (!empty && !pending) {
          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.textContent = "Copy All";
          copyBtn.style.cssText = "flex:0 0 auto; padding:4px 10px; background:#333; color:#fff; border:none; border-radius:4px; cursor:pointer; font-size:11px; font-weight:700; transition:background .2s ease; white-space:nowrap;";
          copyBtn.addEventListener("mouseenter", () => { if (copyBtn.dataset.state !== "copied") copyBtn.style.background = "#555"; });
          copyBtn.addEventListener("mouseleave", () => { if (copyBtn.dataset.state !== "copied") copyBtn.style.background = "#333"; });
          copyBtn.addEventListener("click", () => {
            userHasSelectedPalette = true;
            paletteSuggestionsLocked = true;
            selectedSuggestedPaletteKey = getPaletteKey(palette);
            applyColors(palette.colors);
            invalidateFromPage4({ preserveComplements: true });
            copyBtn.dataset.state = "copied";
            copyBtn.textContent = "Copied! ✓";
            copyBtn.style.background = "#4CAF50";
            setTimeout(() => {
              copyBtn.dataset.state = "";
              copyBtn.textContent = "Copy All";
              copyBtn.style.background = "#333";
            }, 2000);
          });
          topRow.append(copyBtn);
        }

        row.append(topRow);
        row.append(lbl);

        rows.appendChild(row);
      });

      const selectedVisiblePalette = selectedSuggestedPaletteKey
        ? visible.find(palette => palette && getPaletteKey(palette) === selectedSuggestedPaletteKey)
        : null;
      const generationLocked = page4Submitted || slotFillInProgress || generationInProgress || braidInProgress || bridgeInProgress;

      // If a palette is already selected and the list rerendered (for example when an
      // uploaded-image palette arrives late), re-apply that palette to the actual
      // picker inputs so the left-side swatches stay in sync.
      if (selectedVisiblePalette && !generationLocked) {
        applyColors(selectedVisiblePalette.colors);
        return;
      }

      // Auto-apply the first available suggested palette the first time it arrives,
      // but only if the user hasn't already made an active palette or theme choice.
      if (!generationLocked && !userHasSelectedPalette && visible.length > 0) {
        applyColors(visible[0].colors);
        selectedSuggestedPaletteKey = getPaletteKey(visible[0]);
        if (inputPalette && getPaletteKey(visible[0]) === getPaletteKey(inputPalette)) templatePaletteRendered = true;
      }
    }

    // Adopt the authoritative template palette once an uploaded file finishes preprocessing.
    //
    // Until then the palette on offer is a guess off the raw HTML — buildTemplatePalette's
    // heuristic fallback, labelled "(preliminary)" — and renderSuggestedPalettes has already
    // auto-applied it into the five pickers, because at that moment it is the only palette
    // there is. A plain rerender is not enough to replace it, for three reasons:
    //
    //   * It has to apply even when generation is locked. page4Submitted is already true for
    //     anyone who pressed Next and is now waiting on this, which makes renderSuggestedPalettes
    //     skip both of its apply branches. Braid reads the pickers immediately after awaiting
    //     the very promise this runs on, so this is the last moment the real colours can still
    //     reach the request.
    //   * selectedSuggestedPaletteKey has to move onto the new colours. The key IS the colour
    //     values, so leaving it pointing at the preliminary ones also makes
    //     shouldUseInputPalette() false and drops samplePalette from the braid payload — the
    //     normalized palette would be computed and then ignored twice over.
    //   * An explicit choice stays untouched. userHasSelectedPalette means the user picked a
    //     palette themselves, and a late-arriving default must never overwrite that.
    function adoptNormalizedTemplatePalette() {
      renderSuggestedPalettes();
      if (userHasSelectedPalette) return;
      const inputPalette = getInputPaletteSuggestion();
      if (!inputPalette?.colors) return;
      applyColors(inputPalette.colors);
      selectedSuggestedPaletteKey = getPaletteKey(inputPalette);
      templatePaletteRendered = true;
    }

    // Label the key-colour pickers up front. Previously this only ran from applyColors(),
    // so a fresh load showed whatever the static markup said until a palette was clicked.
    updateColorSlotLabels();
    renderSuggestedPalettes(); // render blank rows immediately
    document.getElementById("continueTo4")?.addEventListener("click", () => setStep(5));

    // Page 2 (Job)
    function page2Action() { page2Submitted = true; onEnterPage2(); doAnalyzeAndExtractJobAd(); }
    document.getElementById("back5")?.addEventListener("click", () => setStep(1));
    document.getElementById("submit_bottom")?.addEventListener("click", () => {
      page2Action();
      window.umami?.track("form-step-complete", { step: 2 });
      setStep(3);
      scheduleEditorRevisionRerun("job");
    });
    document.getElementById("dbgSubmit2")?.addEventListener("click", page2Action);

    // Page 3 (Design) — Back returns to Job; Next validates then advances to Colors
    document.getElementById("back3_bottom")?.addEventListener("click", () => setStep(2));
    document.getElementById("back3")?.addEventListener("click", () => setStep(2));
    document.getElementById("back3_from_preview")?.addEventListener("click", () => setStep(2));
    const _next3Handler = () => {
      if (!page3Action()) return;
      tracePortfolioPipeline("page3:next", {
        routingSnapshot: window._debugRoutingState?.() || null
      });
      window.umami?.track("form-step-complete", { step: 3 });
      // Just navigate to page 4. Braid/slot-fill kickoff happens on the page-4 Next click,
      // so the user's color choices (page 4) get folded into the request.
      setStep(4);
      scheduleEditorRevisionRerun("design");
    };
    document.getElementById("next3_bottom")?.addEventListener("click", _next3Handler);
    document.getElementById("next3")?.addEventListener("click", _next3Handler);

    // Page 4 (Colors) — "Choose key colors" card mode toggle
    (function setupColorChoiceMode() {
      const modes = [...document.querySelectorAll(".colorChoiceMode")];
      const radios = [...document.querySelectorAll('input[name="colorChoiceMode"]')];
      if (!modes.length || !radios.length) return;
      function applyActive() {
        const checked = document.querySelector('input[name="colorChoiceMode"]:checked')?.value || "swatches";
        modes.forEach(m => m.classList.toggle("active", m.dataset.colorChoiceMode === checked));
      }
      radios.forEach(r => r.addEventListener("change", applyActive));
      // Clicking anywhere in a mode box selects its radio (except clicks on inputs/textarea)
      modes.forEach(m => {
        m.addEventListener("click", ev => {
          const target = ev.target instanceof Element ? ev.target : null;
          if (target?.closest("input,textarea,button")) return;
          const radio = m.querySelector('input[type="radio"]');
          if (radio && !radio.checked) { radio.checked = true; applyActive(); }
        });
      });
      // Typing in textarea or interacting with a swatch auto-selects that mode
      document.getElementById("colorTextDescription")?.addEventListener("focus", () => {
        const r = document.getElementById("colorChoiceRadioText");
        if (r && !r.checked) { r.checked = true; applyActive(); }
      });
      ["primary","secondary","tertiary","accent2","accent1"].forEach(id => {
        document.getElementById(id)?.addEventListener("input", () => {
          const r = document.getElementById("colorChoiceRadioSwatches");
          if (r && !r.checked) { r.checked = true; applyActive(); }
        });
      });
      applyActive();
    })();

    // Page 4 (Colors)
    function selectedTemplateSource() {
      return document.querySelector('input[name="templateSource"]:checked')?.value || "";
    }
    function wantsSlotFillMode() {
      const source = selectedTemplateSource();
      if (source !== "keyword") return false;
      const mode = document.getElementById("extractTemplateMode")?.value || "annotated";
      return mode === "annotated";
    }
    function isSlotFillMode() {
      const mode = extractedTemplateCache?.templateMode;
      return mode === "annotated" || (!extractedTemplateCache && wantsSlotFillMode());
    }
    function isDirectDesignMode() {
      return selectedTemplateSource() === "none";
    }
    function isBraidMode() {
      const source = selectedTemplateSource();
      return (source === "keyword" || source === "file") && !isSlotFillMode() && !isDirectDesignMode();
    }
    // Console diagnostic — read the closure-scoped routing state from outside the IIFE.
    // Returns a snapshot of which pipeline page-4 Next would currently invoke.
    window._debugRoutingState = () => ({
      templateSource:      selectedTemplateSource(),
      modelTemplateValue:  document.getElementById("modelTemplate")?.value?.trim() || "",
      extractTemplateMode: document.getElementById("extractTemplateMode")?.value || "(default)",
      hasExtractedCache:   !!extractedTemplateCache,
      cacheTemplateMode:   extractedTemplateCache?.templateMode || null,
      cacheTemplateInputKind: extractedTemplateCache?.templateInputKind || null,
      lastExtractedTemplate: lastExtractedTemplate || null,
      wantsSlotFill:       wantsSlotFillMode(),
      isSlotFill:          isSlotFillMode(),
      isBraid:             isBraidMode(),
      isDirectDesign:      isDirectDesignMode(),
      templateExtractStatus: document.getElementById("templateExtractStatus")?.textContent?.trim() || "",
      pipelineThatWillRun: isSlotFillMode() ? "slot-fill" : isBraidMode() ? "braid" : isDirectDesignMode() ? "direct-design" : "(none)",
    });

    function applyBraidColorOverrides(result) {
      if (!result?.site_html) return;
      result.site_html = composeBraidPreviewHtml(result);
    }

    // ── Page-4 color preferences: collect + validate ─────────────────────────────
    // Returns { mode: "swatches"|"text", swatches: string[], text: string }
    // If the user touched nothing, the swatches reflect the auto-applied default —
    // typically "Original template colors" (or the first AI palette in DirectDesign mode).
    // Only when ALL five inputs are still the untouched HTML default (#000000) do we
    // treat the choice as "no preference" — that's the case when no template/palette
    // ever loaded and the user didn't pick anything either.
    function collectPage4ColorPreferences() {
      // Send only the fields that belong to the selected mode. Previously this
      // returned all three ({mode, swatches, text}) regardless, which let stale
      // data from the other mode leak into the payload. The backend already
      // gates on mode, so this is a client-side tightening: leaner payload,
      // no cross-mode contamination if any code ever peeks at the "wrong" field.
      const mode = document.querySelector('input[name="colorChoiceMode"]:checked')?.value || "swatches";

      if (mode === "text") {
        const text = (document.getElementById("colorTextDescription")?.value || "").trim();
        return { mode, text };
      }

      // mode === "swatches"
      const ids = ["primary", "secondary", "tertiary", "accent2", "accent1"];
      const raw = ids.map(id => document.getElementById(id)?.value?.toLowerCase() || "");
      const allUntouched = raw.every(h => h === "#000000");

      // If the current swatches look like the template's auto-applied "Original template
      // colors" palette and the user hasn't manually edited any input, treat as "no anchors"
      // so the backend's empty-color_preferences branch fires and the AI leaves the template's
      // palette untouched. Comparison is set-based: every non-default hex in `raw` must come
      // from the template's original palette. Editing even one swatch breaks the match and we
      // send the (now-customized) swatches as anchors.
      if (!userHasCustomizedColors) {
        try {
          const inputPalette = getInputPaletteSuggestion();
          const originalHexes = inputPalette?.colors
            ? Object.values(inputPalette.colors)
                .filter(v => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v))
                .map(v => v.toLowerCase())
            : [];
          if (originalHexes.length > 0) {
            const origSet = new Set(originalHexes);
            const nonDefault = raw.filter(h => h !== "#000000");
            const allFromOriginal = nonDefault.length > 0 && nonDefault.every(h => origSet.has(h));
            if (allFromOriginal) {
              return { mode, swatches: [] };
            }
          }
        } catch {} // fail open — fall through to the standard path on any error
      }

      const swatches = allUntouched
        ? []
        : raw.filter(hex => /^#[0-9a-f]{6}$/.test(hex));
      return { mode, swatches };
    }

    function hasAnySubmittedThemeColor(theme) {
      return THEME_SLOT_KEYS.some(role => /^#[0-9a-f]{6}$/i.test(normalizeHex(theme?.[role]) || ""));
    }

    function shouldSubmitPage4ColorSpec() {
      const currentTheme = getPage3Colors().theme;
      if (!hasAnySubmittedThemeColor(currentTheme)) return false;
      if (userHasCustomizedColors || userHasSelectedPalette) return true;

      // If the only palette present is the auto-applied original template palette,
      // omit colorSpec so slot-fill can leave the sample untouched. If the visible
      // swatches differ from the original, submit them as the user's selected colors.
      const inputPalette = getInputPaletteSuggestion();
      const inputKey = getPaletteKey(inputPalette);
      if (!inputKey) return true;
      return getPaletteKey({ colors: currentTheme }) !== inputKey;
    }

    function showPage4ColorError(message) {
      const el = document.getElementById("colorTextDescription");
      if (!el) { alert(message); return; }
      let msgEl = document.getElementById("_msg_colorChoice");
      if (!msgEl) {
        msgEl = document.createElement("div");
        msgEl.id = "_msg_colorChoice";
        msgEl.style.cssText = "font-size:12px; margin-top:6px; color:rgba(251,171,156,.95); font-weight:600;";
        el.closest(".colorChoiceCard")?.appendChild(msgEl);
      }
      msgEl.textContent = message;
      setTimeout(() => { if (msgEl) msgEl.textContent = ""; }, 6000);
    }

    // Heuristic check: enough length, has some alphabetic content, includes at
    // least one color-related term. The colorish check is the important one —
    // length is deliberately low (3 chars) so terse inputs like "red" pass.
    function heuristicValidateColorText(text) {
      const trimmed = String(text || "").trim();
      if (trimmed.length < 3)   return "Please enter at least 3 characters describing your color preferences.";
      if (trimmed.length > 500) return "Please keep your color description under 500 characters.";
      if (!/[a-z]/i.test(trimmed)) return "Please describe your color preferences in words.";
      const colorish = /\b(red|orange|yellow|green|blue|teal|cyan|purple|violet|magenta|pink|brown|tan|beige|cream|ivory|white|gray|grey|black|navy|maroon|gold|silver|copper|bronze|olive|mint|coral|peach|lavender|indigo|amber|crimson|scarlet|salmon|charcoal|slate|emerald|jade|sage|rust|burgundy|warm|cool|bright|dark|light|muted|vibrant|pastels?|neons?|fluorescent|electric|neutral|earthy|bold|soft|deep|pale|saturated|hue|tone|tint|shade|palette|gradient|monochrom|color|colour|#[0-9a-f]{3,8})\b/i;
      if (!colorish.test(trimmed)) return "Please mention at least one color or descriptor (e.g. “deep navy”, “warm earth tones”).";
      return null; // valid
    }

    async function aiValidateColorText(text) {
      try {
        const res = await fetch("/.netlify/functions/validateColorText", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: true, error: "" }; // fail open on server error
        return { ok: !!data.valid, error: data.reason || "" };
      } catch {
        return { ok: true, error: "" }; // fail open on network error
      }
    }

    // Validates the color choice; returns null if OK, or an error string.
    // For text mode, runs heuristic → AI sanity check.
    async function validatePage4ColorChoice(prefs) {
      if (prefs.mode === "text") {
        const heur = heuristicValidateColorText(prefs.text);
        if (heur) return heur;
        const ai = await aiValidateColorText(prefs.text);
        if (!ai.ok) return ai.error || "That doesn't look like a clear color description. Please rephrase.";
      }
      // Swatches mode: anything goes (zero or more swatches; backend treats as anchors).
      return null;
    }

    async function page4OpenEditorAction(options = {}) {
      const actionOptions = options && typeof options === "object" && !("type" in options && "target" in options)
        ? options
        : {};
      const forceRegenerateKind = actionOptions.forceRegenerateKind || editorRerunRequest?.kind || "";
      const explicitColorPreferences = actionOptions.colorPreferences || null;
      tracePortfolioPipeline("page4:click-start", {
        source: selectedTemplateSource(),
        extractTemplatePending: !!extractTemplatePending,
        slotFillMode: isSlotFillMode(),
        directDesignMode: isDirectDesignMode(),
        braidMode: isBraidMode(),
        forceRegenerateKind,
        explicitColorPreferences: !!explicitColorPreferences
      });
      // Grey the button immediately — re-enabled when the editor opens.
      const openBtn = document.getElementById("next2_bottom");
      if (openBtn) { openBtn.disabled = true; openBtn.style.opacity = ".4"; openBtn.style.cursor = "not-allowed"; }

      // Collect + validate the user's color choice before any AI calls.
      const colorPreferences = explicitColorPreferences || collectPage4ColorPreferences();
      const colorError = await validatePage4ColorChoice(colorPreferences);
      if (colorError) {
        tracePortfolioPipeline("page4:color-validation-error", { colorError });
        showPage4ColorError(colorError);
        if (openBtn) { openBtn.disabled = false; openBtn.style.opacity = ""; openBtn.style.cursor = ""; }
        return false;
      }

      if (forceRegenerateKind) {
        editorRerunRequest = null;
        resetGeneratedPortfolioForEditorRerun(forceRegenerateKind);
      }

      // Resubmit colors every time.
      cachePage4Colors(getPage3Colors().theme);
      cacheImageGenerationContext({ page1: getPage1(), colorSpec: getPage3Colors().theme });
      const editorLoadingMessage = forceRegenerateKind
        ? `Regenerating portfolio from ${(EDITOR_REVISION_LABELS[forceRegenerateKind] || "revised inputs").toLowerCase()}…`
        : "Preparing website…";
      ensureEditorWindow({
        refresh: !!forceRegenerateKind || !generationResult,
        message: editorLoadingMessage
      });
      // Push the "Preparing website…" placeholder to the editor even when we
      // didn't force a page reload — this triggers the editor's waiting branch,
      // which now clears the vertical workbench so leftover swatches from the
      // previous generation don't linger while the new palette is being derived.
      pushPreviewHtmlUpdate(editorLoadingHtml(editorLoadingMessage));
      window.umami?.track("form-step-complete", { step: 4 });

      // Wait for extraction to settle so we route to the resolved pipeline.
      if (extractTemplatePending) {
        tracePortfolioPipeline("page4:waiting-template-extraction", {});
        try { await extractTemplatePending; } catch {}
        tracePortfolioPipeline("page4:template-extraction-settled", {});
      }

      if (isSlotFillMode()) {
        tracePortfolioPipeline("page4:route-slot-fill", {});
        page4Submitted = true;
        const needsMastheadImage = currentTemplateNeedsMastheadImage();
        if (needsMastheadImage && !mastheadImageResult?.image_url) {
          showEditorPendingMasthead();
        }
        if (needsMastheadImage && !autoMastheadImageTriggered) {
          autoMastheadImageTriggered = true;
          startMastheadImageGeneration();
        } else {
          autoMastheadImageTriggered = true;
        }
        // Kick off slot-fill now (with the page-4 color preferences in scope).
        if (!slotFillInProgress && !generationResult) {
          doSlotFillWebsite(colorPreferences);
        } else {
          tracePortfolioPipeline("page4:skip-slot-fill-start", { slotFillInProgress, hasGenerationResult: !!generationResult });
        }
        setOpenEditorReady(true);
        return true;
      }

      if (isDirectDesignMode()) {
        tracePortfolioPipeline("page4:route-direct-design", {});
        page4Submitted = true;
        // Design-options uses `generatingWebsiteStatus` (with a countdown) from
        // doGenerateWebsite() below. Don't also write to `braidStatus` — that
        // element belongs to the braid pipeline and would duplicate the
        // "Generating portfolio…" line on Page 4 without a countdown.
        setHeaderStatus("braidStatus", "");
        if (!autoMastheadImageTriggered && currentTemplateNeedsMastheadImage()) {
          autoMastheadImageTriggered = true;
          startMastheadImageGeneration();
        } else {
          autoMastheadImageTriggered = true;
        }
        // Fire-and-forget so the intake form returns immediately and the user
        // naturally moves to the editor window (which is already open with the
        // "Preparing website…" placeholder + trivia overlay). Matches slot-fill's
        // pattern — the caller doesn't await; completion handling happens inside
        // the async chain below.
        (async () => {
          await doGenerateWebsite(colorPreferences);
          setHeaderStatus("braidStatus", "");
          if (!generationResult) return;
          while (mastheadImageInProgress) { await new Promise(r => setTimeout(r, 500)); }
          // Push the finished HTML to the editor and swap the placeholder out.
          pushPreviewHtmlUpdate(generationResult.site_html || "", { fresh: true });
          try {
            await doPreview();
          } catch (err) {
            setHeaderStatus("editorAutoOpenStatus", `⚠ Could not display generated website: ${err?.message || err}`, "rgba(251,171,156,.9)");
          }
        })();
        setOpenEditorReady(true);
        return true;
      }

      // Braid mode.
      tracePortfolioPipeline("page4:route-braid", {});
      page4Submitted = true;

      // Start braid now (with color preferences in scope).
      if (!braidInProgress && !generationResult) {
        doBraidWebsite(colorPreferences);
      } else if (generationResult) {
        applyBraidColorOverrides(generationResult);
      }

      // Start masthead image generation on the first click only, and only when needed.
      if (!autoMastheadImageTriggered) {
        autoMastheadImageTriggered = true;
        if (currentTemplateNeedsMastheadImage()) startMastheadImageGeneration();
      }

      // Wait for braid HTML (may still be in progress if user clicked quickly).
      while (braidInProgress) {
        await new Promise(r => setTimeout(r, 500));
      }

      // Wait for masthead image.
      while (mastheadImageInProgress) {
        await new Promise(r => setTimeout(r, 500));
      }

      try {
        await doPreview();
      } catch (err) {
        setHeaderStatus("editorAutoOpenStatus", `⚠ Could not display generated website: ${err?.message || err}`, "rgba(251,171,156,.9)");
        return false;
      }
      setOpenEditorReady(true);
      return true;
    }
    document.getElementById("back4")?.addEventListener("click", () => { onEnterPage2(); setStep(3); });
    document.getElementById("next4")?.addEventListener("click", page4OpenEditorAction);
    document.getElementById("dbgSubmit4")?.addEventListener("click", page4OpenEditorAction);

    // Open Editor / visuals (now on page 4)
    document.getElementById("next2_bottom")?.addEventListener("click", page4OpenEditorAction);
    document.getElementById("dbgSubmit5")?.addEventListener("click", doPreview);

    // Debug recompute buttons
    document.getElementById("recomputeStage5")?.addEventListener("click", () => {
      if (generationInProgress || slotFillInProgress) return;
      generationResult = null;
      greyRendererButtons(true);
      setApplyBtnState(false);
      if (isSlotFillMode()) doSlotFillWebsite();
      else doGenerateWebsite();
    });
    // Track which color input last had focus
    const colorInputIds = THEME_INPUT_IDS;
    let focusedColorId = "primary";
    colorInputIds.forEach(id => {
      document.getElementById(id)?.addEventListener("focus", () => { focusedColorId = id; });
      document.getElementById(id)?.addEventListener("input", () => {
        selectedPaletteComplements = null;
        updatePageColorInputSplitSwatches();
      });
      document.getElementById(id)?.addEventListener("change", () => {
        userHasCustomizedColors = true;
        selectedPaletteComplements = null;
        updatePageColorInputSplitSwatches();
      });
    });

    // Resize color-themes iframe to its exact content height (posted by ResizeObserver inside)
    window.addEventListener("message", e => {
      if (!e.data || e.data.type !== "colorThemesHeight") return;
      const f = document.getElementById("colorThemesFrame");
      if (f) f.style.height = e.data.height + "px";
    });

    window.addEventListener("message", e => {
      if (!e.data || e.data.type !== "editor_process_status_request") return;
      forwardEditorProcessStatus();
    });

    window.addEventListener("message", e => {
      if (!e.data || e.data.type !== "editor_request_intake_revision") return;
      requestEditorInputRevision(e.data.kind, e.source);
    });

    window.addEventListener("message", e => {
      const msg = e.data;
      if (!msg || msg.type !== "editor_request_intake_values") return;
      const majorEl = document.getElementById("major");
      const specEl  = document.getElementById("specialization");
      try {
        e.source?.postMessage({
          type: "editor_intake_values_response",
          reqId: msg.reqId,
          major:          (majorEl?.value || "").trim(),
          specialization: (specEl?.value  || "").trim()
        }, location.origin);
      } catch {}
    });

    window.addEventListener("message", e => {
      const msg = e.data;
      if (!msg || msg.type !== "editor_submit_new_resume") return;
      applyEditorSubmittedResume(msg, e.source);
    });

    window.addEventListener("message", e => {
      const msg = e.data;
      if (!msg || msg.type !== "editor_regenerate_with_palette") return;
      handleEditorPaletteRegeneration(msg, e.source);
    });

    window.addEventListener("message", e => {
      if (!e.data || e.data.type !== "portfolio_editor_ready") return;
      const html = generationResult ? currentPortfolioHtmlForEditor(generationResult) : (window.__portfolioPreviewHtml || "");
      if (!html) return;
      try { e.source?.postMessage({ type: "portfolio_html", html }, location.origin); } catch {}
      forwardEditorProcessStatus();
    });

    // Single color pick from iframe — fills whichever field is active
    window.addEventListener("message", e => {
      const msg = e.data;
      if (!msg || msg.type !== "colorPick") return;
      userHasSelectedPalette = true;
      userHasCustomizedColors = true;
      paletteSuggestionsLocked = true;
      selectedSuggestedPaletteKey = "";
      selectedPaletteComplements = null;
      const el = document.getElementById(focusedColorId);
      if (el) el.value = msg.color;
      updatePageColorInputSplitSwatches();
      invalidateFromPage4();
    });

    document.getElementById("submit_top")?.addEventListener("click", doPreview);

    // ----------------------------
    // Boot
    // ----------------------------
    function applyDefaults(){
      // Semantic starter palette
      applyColors({
        background: "#eaf0ff",
        foreground: "#0b1220",
        primary: "#4E70F1",
        secondary: "#FBAB9C",
        accent: "#8DE0FF"
      });
    }

    updateDebugBanner();
    updateProviderBadge();
    renderStepUI();
    setStep(0);
    // The Thumbnails gallery (html/actual-html-outputs.html), opened in a new tab from the
    // Style field, posts back the style whose card tag was clicked.
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.type !== "styleSelected") return;
      if (event.origin !== window.location.origin && event.origin !== "null") return;

      const select = document.getElementById("designStyle");
      const wanted = String(msg.style || "").trim();
      if (!select || !wanted) return;

      // The gallery speaks display labels ("Clean minimal"); the dropdown stores tokens
      // ("clean-minimal"). Match either so both spellings resolve.
      const option = [...select.options].find(o =>
        o.value === wanted || o.textContent.trim().toLowerCase() === wanted.toLowerCase());
      if (!option) return;

      select.value = option.value;
      // Assigning .value fires nothing, and #designStyle carries four listeners — touched-key
      // tracking, template re-extraction, the "Other" text-field toggle, and page-3
      // invalidation. Dispatch both events so a message-driven pick behaves like a real one.
      select.dispatchEvent(new Event("input",  { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || msg.type !== "colorThemeSelected") return;

        userHasSelectedPalette = true;
        userHasCustomizedColors = true;
        paletteSuggestionsLocked = true;
        selectedSuggestedPaletteKey = "";
        selectedPaletteComplements = null;
        const t = msg.theme || {};
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ""; };
        const theme = normalizeThemeColors(t.base_colors || t);

        set("themeNumber", msg.number ?? "");
        // The gallery sends c1…c5 already in dominance order, so this is a straight
        // slot-to-picker assignment. normalizeThemeColors is kept only to validate and
        // lower-case the hexes — it does no renaming on this path.
        THEME_SLOT_KEYS.forEach(slot => set(SLOT_TO_INPUT_ID[slot], theme[slot]));
        updatePageColorInputSplitSwatches();
        invalidateFromPage4();
      });
