// ============================================================================
// NAH-PAY-APP.JS (v4.1): LAYER 3 — DRAWERS, KEYLESS POS, ROUTER & BOOT
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict 1-Way DAG
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> nah-pay-app.js (3)
// ============================================================================

(function () {
    "use strict";

    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const AUTO_SYNC_THROTTLE_MS = 10000;
    const DEPOSIT_COINS_AUTO_REFRESH_MS = 25000;
    const WITHDRAW_FEE_JUMP_CONFIRM_SATS = 600;

    const PAYMENT_HASH_PREFIX_RE = /^(?:nah[:;/?%]|bitcoin[:%]|(?:bc1|tb1|bcrt1)[a-z0-9]{6,}|[13][a-km-zA-HJ-NP-Z1-9]{24,35}(?:[?&]|$))/i;

    const TAB_BUTTON_MAP = {
        "tab-intro": "tab-btn-intro",
        "tab-zaps": "tab-btn-zaps",
        "tab-pocket": "tab-btn-pocket",
        "tab-merchant": "tab-btn-merchant"
    };

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core Taproot module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function pocket() {
        if (!window.NahPayPocket) {
            throw new Error("Pocket module (nah-pay-pocket.js) has not finished loading — refresh the page.");
        }
        return window.NahPayPocket;
    }

    const byId = (id) => document.getElementById(id);
    const esc = (v) => (window.NahPayPocket ? window.NahPayPocket.esc(v) : String(v ?? "").replace(/[&<>"']/g, ""));

    // --- DRAWER, SCANNER, COOLDOWN & QUOTE STATE ---
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let activeDrawerSyncFn = null;
    let recvQrFormat = "web";        // "web" | "raw"
    let activeMediaStream = null;
    let scanLoopTimer = null;
    let drawerCooldownTimer = null;
    let quoteDebounceTimer = null;
    let sendQuoteSeq = 0;
    let depositLoadSeq = 0;
    let withdrawQuoteSeq = 0;

    // --- KEYLESS MERCHANT POS STATE ---
    let activePosStationUrl = "https://station.nahkahmotors.com";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posReserveHealth = null;
    let posColdAddress = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;
    let posPollTimer = null;
    let posPollInFlight = false;
    let posConnectSeq = 0;
    let posSaleSeq = 0;
    let posLoadedOnce = false;
    let posAudioCtx = null;

    // --- 1. TOP-LEVEL ROUTER, SYNC, SHARED DRAWER PRIMITIVES & TEMPLATES ---
    function isFinePointerDesktop() {
        try {
            return Boolean(window.matchMedia && window.matchMedia("(pointer: fine)").matches);
        } catch (e) {
            return false;
        }
    }

    function extractNormalizedInputAddress(rawVal, stationUrl = "") {
        return core().tryParseNahInput(rawVal, stationUrl, false).address;
    }

    function flushQueuedDeepLinkIfReady() {
        const C = core();
        const P = pocket();
        const queued = P.getPendingDeepLinkUri();
        if (
            !queued ||
            !navigator.onLine ||
            P.isPocketActionBusy() ||
            !P.getUnlockedAccount() ||
            !C.isSessionUnlocked() ||
            !P.getWalletStateSnap() ||
            P.isColdRegisterUnlocked()
        ) {
            return false;
        }
        P.setPendingDeepLinkUri("");
        P.clearAddressBarDeepLink();
        P.hidePocketNotice();
        openPayTab("tab-pocket");
        routeDecodedUriOrSend(queued, true);
        return true;
    }

    function maybeBackgroundSyncUnlockedPocket(throttleMs = AUTO_SYNC_THROTTLE_MS) {
        if (!window.NahPayCore || !window.NahPayPocket) return;
        const C = core();
        const P = pocket();
        if (
            !navigator.onLine ||
            !P.getUnlockedAccount() ||
            !C.isSessionUnlocked() ||
            P.isPocketActionBusy() ||
            (Date.now() - P.getLastPocketSyncAt()) < throttleMs
        ) {
            return;
        }
        P.refreshPocketState(false).then((ok) => {
            if (ok && !P.isPocketActionBusy() && typeof activeDrawerSyncFn === "function") {
                Promise.resolve(activeDrawerSyncFn(false)).catch(() => {});
            }
        }).catch(() => {});
    }

    async function handleManualPocketSync() {
        const P = pocket();
        P.touchActivity();
        await P.withButtonBusy("btn-pocket-refresh", "↻ SYNCING...", async () => {
            const ok = await P.refreshPocketState(true);
            if (ok && !P.isPocketActionBusy() && typeof activeDrawerSyncFn === "function") {
                await activeDrawerSyncFn(true);
            }
        }, "↻ SYNC");
    }

    function openPayTab(tabId) {
        if (!TAB_BUTTON_MAP[tabId]) return;
        for (const [paneId, btnId] of Object.entries(TAB_BUTTON_MAP)) {
            const pane = byId(paneId);
            const btn = byId(btnId);
            const isTarget = paneId === tabId;
            if (pane) pane.classList.toggle("active", isTarget);
            if (btn) btn.classList.toggle("active", isTarget);
        }
        const P = window.NahPayPocket || null;
        if (tabId !== "tab-pocket") {
            stopCameraStream();
            if (P) {
                P.maskImportChips();
                P.resetPasswordFields();
            }
        } else {
            maybeBackgroundSyncUnlockedPocket(15000);
        }
        if (tabId === "tab-merchant") {
            onMerchantTabActivated();
        } else {
            stopPosPolling();
        }
    }

    function stopCameraStream() {
        if (scanLoopTimer) {
            clearTimeout(scanLoopTimer);
            scanLoopTimer = null;
        }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

    function stopDrawerCooldownTimer() {
        if (drawerCooldownTimer) {
            clearInterval(drawerCooldownTimer);
            drawerCooldownTimer = null;
        }
    }

    function syncDrawerCooldownTicker(mode, shouldRun, onTick) {
        if (!shouldRun) {
            stopDrawerCooldownTimer();
            return;
        }
        if (!drawerCooldownTimer) {
            drawerCooldownTimer = setInterval(() => {
                if (activeDrawerMode !== mode) {
                    stopDrawerCooldownTimer();
                    return;
                }
                onTick();
            }, 1000);
        }
    }

    function scheduleDrawerQuote(fn, delayMs = 160) {
        if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
        quoteDebounceTimer = setTimeout(fn, delayMs);
    }

    function closePocketDrawer() {
        stopCameraStream();
        stopDrawerCooldownTimer();
        if (quoteDebounceTimer) {
            clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = null;
        }
        sendQuoteSeq++;
        depositLoadSeq++;
        withdrawQuoteSeq++;
        activeDrawerMode = "";
        activeDrawerSyncFn = null;
        const box = byId("pocket-drawer-box");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function toggleCloseDrawerIfOpen(mode, forceOpen = false) {
        const box = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === mode && box && box.style.display === "block") {
            closePocketDrawer();
            return true;
        }
        return false;
    }

    function openDrawerShell(mode, titleText, forceOpen = false) {
        if (toggleCloseDrawerIfOpen(mode, forceOpen)) return null;
        stopCameraStream();
        stopDrawerCooldownTimer();
        if (quoteDebounceTimer) {
            clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = null;
        }
        activeDrawerMode = mode;
        activeDrawerSyncFn = null;
        const box = byId("pocket-drawer-box");
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div class="drawer-head">
                <span class="sub-heading" style="margin:0;">${esc(titleText)}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream btn-compact" style="padding:3px 9px; font-size:11px;">✕</button>
            </div>
            <div id="pocket-drawer-body"></div>
        `;
        const closeBtn = byId("btn-close-pocket-drawer");
        if (closeBtn) closeBtn.onclick = closePocketDrawer;
        return byId("pocket-drawer-body");
    }

    function bindNahAmountInput(inpEl, onChange, touchSession = true) {
        if (!inpEl) return;
        inpEl.oninput = () => {
            const P = pocket();
            if (touchSession) P.touchActivity();
            P.formatInputDigitsAsNah(inpEl);
            onChange();
        };
    }

    function renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixText, memoText = "") {
        if (!badgeEl) return;
        if (!rawAddr || addrErr) {
            badgeEl.style.display = "none";
            badgeEl.innerHTML = "";
            return;
        }
        const memoHtml = memoText
            ? `<div style="color:#059669; font-family:var(--font-ui); margin-top:3px;">📝 Note: ${esc(memoText)}</div>`
            : "";
        badgeEl.style.display = "block";
        badgeEl.innerHTML = `
            <div class="flex-between" style="align-items:flex-start; flex-wrap:nowrap; gap:8px;">
                <div style="min-width:0; flex:1;">${esc(prefixText)}${pocket().formatAddressHighlight(cleanAddr)}</div>
                <button type="button" class="zap-mini-btn" data-copy-text="${esc(cleanAddr)}" style="padding:2px 7px; font-size:9px; flex-shrink:0;">📋 COPY</button>
            </div>
            ${memoHtml}
        `;
    }

    function evaluateRecipientAndBadge({ rawInputVal, curStation, curInfo, badgeEl, getPrefixText, getMemoText = null }) {
        const C = core();
        const parsed = C.tryParseNahInput(rawInputVal, curStation, true);
        const cleanAddr = parsed.address;
        const rawAddr = parsed.rawAddress;
        const addrErr = rawAddr ? C.explainInvalidRecipientAddress(rawAddr, curInfo) : "";
        const prefixTxt = typeof getPrefixText === "function" ? getPrefixText(cleanAddr, parsed) : "";
        const memoTxt = typeof getMemoText === "function" ? getMemoText(parsed) : "";
        renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixTxt, memoTxt);
        return { parsed, cleanAddr, rawAddr, addrErr };
    }

    function renderSignedActionRetryCard({ baseErrHtml, titleText, primaryBtnId, primaryBtnClass, primaryBtnLabel, secondaryBtnId = "", secondaryBtnLabel = "" }) {
        const secBtnHtml = (secondaryBtnId && secondaryBtnLabel)
            ? `<button type="button" id="${esc(secondaryBtnId)}" class="zap-mini-btn">${esc(secondaryBtnLabel)}</button>`
            : "";
        const btnWrapStyle = secBtnHtml ? "display:flex; gap:6px; flex-wrap:wrap;" : "";
        return `
            ${baseErrHtml}
            <div class="card-dark" style="margin:8px 0 0 0; padding:10px 11px; font-size:11px;">
                <div style="color:#fceea7; font-weight:700; margin-bottom:6px;">
                    ${esc(titleText)}
                </div>
                <div style="${btnWrapStyle}">
                    <button type="button" id="${esc(primaryBtnId)}" class="${esc(primaryBtnClass)}"${secBtnHtml ? "" : ' style="padding:8px 12px; font-size:11px;"'}>
                        ${esc(primaryBtnLabel)}
                    </button>
                    ${secBtnHtml}
                </div>
            </div>
        `;
    }

    function renderSetAmountChipsRowHtml(chipsList) {
        const valid = (chipsList || []).filter((c) => c && c.id && c.amtBig && c.amtBig > 0n);
        if (!valid.length) return "";
        const btns = valid.map((c, idx) => {
            const suffix = c.suffixLabel ? ` (${c.suffixLabel})` : "";
            const cls = idx === 0 ? "zap-inline-btn" : "zap-mini-btn";
            return `<button type="button" id="${esc(c.id)}" class="${cls}">⚡ SET ${esc(core().formatNahInt(c.amtBig))}${esc(suffix)}</button>`;
        }).join("");
        return `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${btns}</div>`;
    }

    function renderSetAmountChipHtml(btnId, amtBig, suffixLabel = "") {
        return renderSetAmountChipsRowHtml([{ id: btnId, amtBig, suffixLabel }]);
    }

    async function ensureSyncedPocketSnapForSubmit(resBox, execBtn) {
        const P = pocket();
        let snap = P.getWalletStateSnap();
        if (!snap && navigator.onLine) {
            await P.refreshPocketState(false);
            snap = P.getWalletStateSnap();
        }
        if (!snap) {
            if (resBox) {
                resBox.style.display = "block";
                resBox.innerHTML = P.renderErrorNoticeHtml("Pocket balance has not synced with this Station yet — check your connection and tap ↻ SYNC first.");
            }
            if (execBtn) execBtn.disabled = true;
            return null;
        }
        return snap;
    }

    function resetDrawerBanner(state, resBox, btnEl, defaultBtnLabel) {
        state.justSucceeded = false;
        if (resBox && resBox.style.display !== "none") {
            resBox.style.display = "none";
            resBox.innerHTML = "";
        }
        if (btnEl) btnEl.textContent = defaultBtnLabel;
    }

    function checkDrawerSubmitGate(allowed, reason, resBox, execBtn) {
        if (allowed) return true;
        if (resBox) {
            resBox.style.display = "block";
            resBox.innerHTML = pocket().renderErrorNoticeHtml(reason || "Station connection is not ready.");
        }
        if (execBtn) execBtn.disabled = true;
        return false;
    }

    async function runDrawerSubmission({
        mode,
        state,
        accountAddr,
        execBtn,
        busyLabel,
        defaultBtnLabel,
        doneBtnLabel,
        resBox,
        executeFn,
        recoverAfterErrorFn = null,
        renderErrorHtmlFn = null,
        onAfterErrorRender = null,
        onAfterSuccessSync = null,
        onAfterErrorSync = null,
        onRequote = null
    }) {
        const P = pocket();
        state.submitting = true;
        let recheckAfterError = false;

        const applySuccessUi = async (resultHtml, shouldSyncState) => {
            state.justSucceeded = true;
            if (resBox && resultHtml) {
                resBox.style.display = "block";
                resBox.innerHTML = resultHtml;
            }
            if (execBtn) {
                execBtn.disabled = true;
                execBtn.textContent = doneBtnLabel;
            }
            if (shouldSyncState) {
                await P.refreshPocketState(false);
            }
            if (typeof onAfterSuccessSync === "function") {
                await onAfterSuccessSync(activeDrawerMode === mode);
            }
        };

        try {
            await P.withPocketActionBusy(async () => {
                if (execBtn) {
                    execBtn.disabled = true;
                    execBtn.textContent = busyLabel;
                }
                const resultHtml = await executeFn();
                if (!P.isUnlockedFor(accountAddr)) return;
                await applySuccessUi(resultHtml, true);
            });
        } catch (err) {
            state.justSucceeded = false;
            if (P.isUnlockedFor(accountAddr)) {
                const isUserCancel = Boolean(err && err.userCancelled);
                if (!isUserCancel) {
                    await P.refreshPocketState(false);
                    if (typeof recoverAfterErrorFn === "function") {
                        const recoveredHtml = await recoverAfterErrorFn(err);
                        if (recoveredHtml && P.isUnlockedFor(accountAddr)) {
                            await applySuccessUi(recoveredHtml, false);
                            return;
                        }
                    }
                }
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = typeof renderErrorHtmlFn === "function"
                        ? renderErrorHtmlFn(err)
                        : P.renderErrorNoticeHtml(err && err.message ? err.message : "Operation failed");
                }
                if (typeof onAfterErrorRender === "function") {
                    onAfterErrorRender(err);
                }
                if (execBtn) execBtn.textContent = defaultBtnLabel;
                if (!isUserCancel && typeof onAfterErrorSync === "function") {
                    await onAfterErrorSync();
                }
                recheckAfterError = true;
            }
        } finally {
            state.submitting = false;
        }

        if (flushQueuedDeepLinkIfReady()) {
            return;
        }
        if (recheckAfterError && activeDrawerMode === mode && P.isUnlockedFor(accountAddr) && typeof onRequote === "function") {
            onRequote();
        }
    }

    function renderTimechainBroadcastCard({ headline, detailHtml, txid }) {
        return `
            <div class="card-dark" style="margin:0; border-color:#10b981;">
                <div style="color:#34d399; font-weight:700; margin-bottom:4px;">${esc(headline)}</div>
                <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                    ${detailHtml}<br>
                    TxID: <a href="https://mempool.space/tx/${esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${esc(txid)} ↗</a>
                </div>
            </div>
        `;
    }

    function renderPosPaidBannerHtml({ headline, matchCode = "", detailHtml }) {
        const codeHtml = matchCode
            ? `<div style="margin-bottom:6px;"><span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span></div>`
            : "";
        return `
            <div style="font-family:var(--font-mono); font-size:16px; margin-bottom:5px;">
                ${esc(headline)}
            </div>
            ${codeHtml}
            <div style="font-size:11.5px; font-weight:500;">
                ${detailHtml}
            </div>
        `;
    }

    function renderPosMempoolBannerHtml({ headline, bodyHtml }) {
        return `
            <div style="color:#fada5e; font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                ${esc(headline)}
            </div>
            <div style="font-weight:500; color:#fceea7;">
                ${bodyHtml}
            </div>
        `;
    }

    function routeDecodedUriOrSend(rawVal, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = C.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
            if (P.isTimechainRailPreference(dec.preferred_rail)) {
                const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer).catch(() => {});
                return;
            }
            openSendDrawer(dec.nah_uri, true, scrollToDrawer).catch(() => {});
            return;
        } catch (e) {}
        openSendDrawer(val, true, scrollToDrawer).catch(() => {});
    }

    async function handleBoardCheckIn() {
        const uri = await pocket().prepareBoardCheckInUri();
        if (uri) await openSendDrawer(uri, true, true);
    }

    // --- 2. DRAWER A: CAMERA QR SCANNER + PASTE ---
    async function canUseNativeQrDetector() {
        if (typeof window.BarcodeDetector !== "function" || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            return false;
        }
        try {
            if (typeof window.BarcodeDetector.getSupportedFormats === "function") {
                const fmts = await window.BarcodeDetector.getSupportedFormats();
                return Array.isArray(fmts) && fmts.includes("qr_code");
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    async function openScanDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        if (toggleCloseDrawerIfOpen("scan")) return;
        if (P.isColdRegisterUnlocked()) {
            await P.ensurePocketStationReady("send");
            return;
        }

        const body = openDrawerShell("scan", "📷 SCAN PAYMENT OR ZAP QR", true);
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        if (activeDrawerMode !== "scan") return;

        body.innerHTML = `
            ${hasDetector ? `
                <div style="background:#050a14; border:2px solid #00f0ff; border-radius:13px; overflow:hidden; margin-bottom:9px; position:relative;">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:11.5px; font-weight:700; color:#059669; text-align:center; margin-bottom:9px;">
                    📷 Point camera at shop or member QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Phone Camera QR</strong> straight from your phone's Camera app to open it automatically, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste #nah: link, nah:... or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-scan-paste" class="btn-cream btn-auto" style="padding:0 12px;">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ REVIEW ZAP / PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const stEl = byId("scan-cam-status");

        const go = (rawVal, fromCamera = false) => {
            const val = String(rawVal !== undefined ? rawVal : ((inp && inp.value) || "")).trim();
            if (!val) {
                if (!fromCamera) {
                    P.showPocketNotice("⚠️ Paste a <span class='inline-code'>#nah:</span> link, <span class='inline-code'>nah:</span> URI, or <span class='inline-code'>bc1p</span> address first.", true);
                    if (inp) inp.focus();
                }
                return false;
            }
            try {
                const dec = C.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
                closePocketDrawer();
                P.hidePocketNotice();
                routeDecodedUriOrSend(dec.nah_uri, true);
                return true;
            } catch (err) {
                if (fromCamera) {
                    if (stEl) {
                        stEl.style.color = "#b45309";
                        stEl.textContent = "⚠️ Non-nah QR ignored — point camera at a nah pay or bc1p QR...";
                    }
                    return false;
                }
                P.showPocketNotice("⚠️ " + esc(err.message), true);
                return false;
            }
        };

        const pasteBtn = byId("btn-scan-paste");
        if (pasteBtn) {
            pasteBtn.onclick = async () => {
                P.touchActivity();
                if (navigator.clipboard && navigator.clipboard.readText) {
                    try {
                        const clip = (await navigator.clipboard.readText()).trim();
                        if (clip && inp) {
                            inp.value = clip;
                            go(clip, false);
                            return;
                        }
                    } catch (e) {}
                }
                if (inp) inp.focus();
            };
        }
        const contBtn = byId("btn-scan-continue");
        if (contBtn) contBtn.onclick = () => { P.touchActivity(); go(undefined, false); };
        P.bindEnterKey(inp, () => { P.touchActivity(); go(undefined, false); });

        if (hasDetector) {
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: "environment" } },
                    audio: false
                });
                if (activeDrawerMode !== "scan") {
                    stream.getTracks().forEach((t) => t.stop());
                    return;
                }
                activeMediaStream = stream;
                const videoEl = byId("scan-video-el");
                if (videoEl) {
                    videoEl.srcObject = stream;
                    await videoEl.play().catch(() => {});
                }
                const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
                let lastIgnoredQr = "";
                const tick = async () => {
                    if (activeDrawerMode !== "scan" || !activeMediaStream || !videoEl) return;
                    try {
                        if (videoEl.readyState >= 2) {
                            const hits = await detector.detect(videoEl);
                            if (hits && hits.length > 0 && hits[0].rawValue) {
                                const rawHit = String(hits[0].rawValue).trim();
                                if (rawHit && rawHit !== lastIgnoredQr) {
                                    if (go(rawHit, true)) return;
                                    lastIgnoredQr = rawHit;
                                }
                            } else {
                                lastIgnoredQr = "";
                            }
                        }
                    } catch (e) {}
                    if (activeDrawerMode === "scan" && activeMediaStream) {
                        scanLoopTimer = setTimeout(tick, 140);
                    }
                };
                tick();
            } catch (err) {
                if (stEl) {
                    stEl.style.color = "#be123c";
                    stEl.textContent = "Camera permission declined — paste QR link below.";
                }
            }
        }
    }

    // --- 3. DRAWER B: ZAP / PAY PURE NAH (LOCK GUARD, FULL-SWEEP CLIFF CHIPS & DESKTOP FOCUS) ---
    function computeQuickZapPresets(infoObj) {
        const C = core();
        const P = pocket();
        const minTap = P.getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const openFl = P.getEffectiveOpenFloor(infoObj);
        const maxPay = P.getPolicyBound(infoObj, "max_payment_nahs", C.MAX_NAH_SUPPLY);

        let rawList;
        if (minTap <= 1n && openFl <= 10n) {
            rawList = [1n, 21n, 100n, 1000n];
        } else if (minTap <= 10n) {
            rawList = [minTap, 100n, openFl > 100n ? openFl : 1000n, 10000n];
        } else {
            const openPreset = openFl >= 100000n ? openFl : 100000n;
            rawList = [minTap, minTap * 100n, openPreset, openPreset * 10n];
        }

        const unique = [];
        for (const v of rawList) {
            if (v >= minTap && v <= maxPay && !unique.includes(v)) unique.push(v);
        }
        while (unique.length < 4) {
            const last = unique.length ? unique[unique.length - 1] : minTap;
            const next = last * 10n;
            if (next > maxPay || unique.includes(next)) break;
            unique.push(next);
        }
        unique.sort(C.cmpBigAsc);
        return unique.slice(0, 4);
    }

    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const shouldForceOpen = Boolean(forceOpen || prefillRaw);
        if (toggleCloseDrawerIfOpen("send", shouldForceOpen)) return;
        if (!(await P.ensurePocketStationReady("send"))) return;

        const body = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nah", true);
        if (!body) return;

        const activeStationUrl = P.getActivePocketStationUrl();
        const stInfo = P.getPocketStationInfo();

        let initAddr = "";
        let initAmt = "";
        let initMemo = "";
        let initRemoteStation = "";
        let boundUriAddr = "";

        if (prefillRaw) {
            try {
                const dec = C.decodeNahPaymentUri(prefillRaw, activeStationUrl, true);
                if (P.isTimechainRailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    await openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer);
                    return;
                }
                initAddr = dec.recipient_address;
                boundUriAddr = dec.recipient_address;
                if (dec.amount_nah_big > 0n) initAmt = dec.amount_nah_big.toLocaleString("en-US");
                initMemo = dec.memo || "";
                if (!dec.is_local_station && dec.station_url) {
                    initRemoteStation = dec.station_url;
                }
            } catch (e) {
                initAddr = prefillRaw;
            }
        }

        const minTapBig = P.getPolicyBound(stInfo, "min_transfer_nah", 1n);
        const presets = computeQuickZapPresets(stInfo);
        const DEFAULT_SEND_BTN_LABEL = "⚡ CONFIRM & ZAP nah";
        const ZERO_BAL_HINT_HTML = `💡 <strong>Your Pocket Balance Is 0 nahs:</strong> Tap <button type="button" class="zap-mini-btn" data-open-deposit="1">📥 TOP UP</button> if you already hold <strong>nah</strong> on your <span class="inline-code">bc1p</span> address (or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}), or tap <button type="button" class="zap-mini-btn" data-open-recv="1">📲 MY ZAP LINK</button> to receive a zap.`;

        body.innerHTML = `
            <div id="send-reserve-notice" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11px;"></div>
            <div id="send-cooldown-notice" class="notice-box notice-error" style="display:none; margin:0 0 9px 0; font-size:11px;"></div>
            <div id="send-zero-hint" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT bc1p ADDRESS OR #nah: ZAP LINK</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste #nah: link, nah:... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-send-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:10.5px;">MAX</button>
            </div>
            <div id="send-recip-badge" class="checksum-box"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:5px;">QUICK-ZAP PRESETS OR ENTER AMOUNT (MIN ${C.formatNahInt(minTapBig)})</div>
            <div class="zap-chip-row">
                ${presets.map((v) => `<button type="button" class="zap-chip" data-zap-preset="${v.toString()}">${esc("⚡ " + v.toLocaleString("en-US"))}</button>`).join("")}
            </div>
            <input type="text" inputmode="numeric" maxlength="26" id="send-amt-input" class="sovereign-input mono-input-lg" value="${esc(initAmt)}" placeholder="e.g. 100,000" style="margin-bottom:9px;">

            <div id="send-quote-box" class="quote-box">
                Enter recipient and whole-number <strong>nah</strong> amount to quote fee.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ${esc(DEFAULT_SEND_BTN_LABEL)}
            </button>
            <div id="send-result-box" style="display:none; margin-top:9px;"></div>
        `;

        let activeDestStation = initRemoteStation;
        let activeMemo = initMemo;
        let uriPrefilledAmt = Boolean(initAmt);
        let latestQuote = null;
        const sendState = { submitting: false, justSucceeded: false };

        const reserveNoticeEl = byId("send-reserve-notice");
        const cdNoticeEl = byId("send-cooldown-notice");
        const zeroHintEl = byId("send-zero-hint");
        const recipInp = byId("send-recip-input");
        const amtInp = byId("send-amt-input");
        const badgeEl = byId("send-recip-badge");
        const crossEl = byId("send-cross-station-box");
        const quoteEl = byId("send-quote-box");
        const sendBtn = byId("btn-exec-pocket-send");
        const resBox = byId("send-result-box");
        const chipBtns = body.querySelectorAll("button[data-zap-preset]");

        const getCurSendFeePpm = () => {
            const info = P.getPocketStationInfo();
            return Number((info && info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        };

        const isSendBlockedByLockOrCd = (cdObj = null) => {
            const cd = cdObj || P.getLivePocketCooldowns();
            return Boolean(
                cd.sendCdSec > 0 ||
                cd.hasPreparedLock ||
                cd.prepExpiredNeedsSync ||
                cd.hasBroadcastingWd
            );
        };

        const syncSendExecDisabled = () => {
            if (!sendBtn) return;
            if (sendState.submitting || sendState.justSucceeded || !latestQuote) {
                sendBtn.disabled = true;
                return;
            }
            const gateNow = P.getPocketStationGate();
            sendBtn.disabled = !(
                gateNow.allowSend &&
                latestQuote.eligible &&
                latestQuote.debitOk &&
                !isSendBlockedByLockOrCd()
            );
        };

        const syncSendTopBanners = () => {
            const gateNow = P.getPocketStationGate();
            const curBal = P.getPocketBalanceBig();
            const cd = P.checkExpiredPreparedLock();

            P.setNoticeBox(
                reserveNoticeEl,
                (!gateNow.reserveHealthy && gateNow.reason)
                    ? `${gateNow.severeAlert ? "🚨" : "⚠️"} <strong>Station Reserve ${gateNow.severeAlert ? "Alert" : "Notice"}:</strong> ${esc(gateNow.reason)}`
                    : "",
                Boolean(gateNow.severeAlert)
            );

            let lockOrCdHtml = "";
            if (cd.hasPreparedLock && cd.prepWithdrawal) {
                lockOrCdHtml = `
                    ⏳ <strong>Prepared Withdrawal Lock Active (-${C.formatNahInt(cd.prepWithdrawal.amount_nah)} • ${cd.prepExpiresInSec}s left):</strong>
                    Finish or cancel your prepared Bitcoin withdrawal before sending a local zap.
                    <div style="margin-top:6px;">
                        <button type="button" id="btn-send-cancel-prep" class="zap-mini-btn" style="color:#be123c; border-color:#fb7185;">✕ CANCEL PREPARED WITHDRAWAL LOCK</button>
                    </div>
                `;
            } else if (cd.prepExpiredNeedsSync) {
                lockOrCdHtml = `⏳ <strong>Clearing Expired Withdrawal Lock:</strong> Syncing Pocket state...`;
            } else if (cd.hasBroadcastingWd) {
                lockOrCdHtml = `⏳ <strong>Bitcoin Withdrawal Broadcasting:</strong> Wait a few seconds for your Bitcoin broadcast to finish before sending a zap.`;
            } else if (cd.sendCdSec > 0) {
                lockOrCdHtml = `⏳ <strong>Pocket Cooldown Active:</strong> Wait ~${cd.sendCdSec}s before sending your next transfer.`;
            }

            P.setNoticeBox(cdNoticeEl, lockOrCdHtml, true);
            const cancelPrepBtn = byId("btn-send-cancel-prep");
            if (cancelPrepBtn && cd.prepWithdrawal) {
                const widToCancel = cd.prepWithdrawal.withdrawal_id;
                cancelPrepBtn.onclick = () => {
                    if (sendState.submitting) return;
                    P.touchActivity();
                    P.cancelPreparedWithdrawal(widToCancel, cancelPrepBtn);
                };
            }

            const needsTick = Boolean(cd.sendCdSec > 0 || (cd.hasPreparedLock && cd.prepExpiresInSec > 0));
            syncDrawerCooldownTicker("send", needsTick, syncSendTopBanners);
            P.setNoticeBox(zeroHintEl, curBal === 0n ? ZERO_BAL_HINT_HTML : "", false);
            syncSendExecDisabled();
        };

        const syncActivePresetChip = () => {
            const curAmt = C.parseStrictNahAmount(amtInp.value);
            chipBtns.forEach((b) => {
                b.classList.toggle("active", Boolean(curAmt && b.getAttribute("data-zap-preset") === curAmt.toString()));
            });
        };

        const resetPostTxBanner = () => resetDrawerBanner(sendState, resBox, sendBtn, DEFAULT_SEND_BTN_LABEL);

        const bindAmountChipButton = (btnId, targetBig) => {
            const btn = byId(btnId);
            if (!btn || !targetBig || targetBig <= 0n) return;
            btn.onclick = () => {
                P.touchActivity();
                uriPrefilledAmt = false;
                amtInp.value = targetBig.toLocaleString("en-US");
                triggerQuote(true);
            };
        };

        const triggerQuote = (clearBanner = false) => {
            if (clearBanner) resetPostTxBanner();
            syncSendTopBanners();
            if (sendState.submitting || sendState.justSucceeded) {
                syncActivePresetChip();
                return;
            }

            const myQuoteSeq = ++sendQuoteSeq;
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;

            const curStation = P.getActivePocketStationUrl();
            const curInfo = P.getPocketStationInfo();
            const curAcc = P.getUnlockedAccount();

            let evalRes;
            try {
                evalRes = evaluateRecipientAndBadge({
                    rawInputVal: recipInp.value,
                    curStation,
                    curInfo,
                    badgeEl,
                    getPrefixText: (cleanAddr, parsed) => {
                        if (parsed.isUri && parsed.decoded) {
                            const dec = parsed.decoded;
                            if (!P.isTimechainRailPreference(dec.preferred_rail)) {
                                recipInp.value = dec.recipient_address;
                                boundUriAddr = dec.recipient_address;
                                if (dec.amount_nah_big > 0n) {
                                    amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                                    uriPrefilledAmt = true;
                                } else if (uriPrefilledAmt) {
                                    amtInp.value = "";
                                    uriPrefilledAmt = false;
                                }
                                activeMemo = dec.memo || "";
                                activeDestStation = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                            }
                        } else if (boundUriAddr && cleanAddr !== boundUriAddr) {
                            boundUriAddr = "";
                            activeDestStation = "";
                            activeMemo = "";
                            if (uriPrefilledAmt) {
                                amtInp.value = "";
                                uriPrefilledAmt = false;
                            }
                        }
                        const isColdReg = Boolean(curInfo && cleanAddr === P.getStationColdAddress(curInfo));
                        const savedName = P.findSavedPeerHandle(cleanAddr);
                        return isColdReg
                            ? (savedName ? `🏪 ${savedName}: ` : "🏪 Station Register / Pool: ")
                            : (savedName ? `⚡ ${savedName}: ` : "✓ Recipient Checksum: ");
                    },
                    getMemoText: () => activeMemo
                });

                if (evalRes.parsed.isUri && evalRes.parsed.decoded && P.isTimechainRailPreference(evalRes.parsed.decoded.preferred_rail)) {
                    const dec = evalRes.parsed.decoded;
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : (uriPrefilledAmt ? "" : amtInp.value);
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, true).catch(() => {});
                    return;
                }
                syncActivePresetChip();
            } catch (err) {
                syncActivePresetChip();
                renderRecipientChecksumBadge(badgeEl, "", "", "");
                if (crossEl) { crossEl.style.display = "none"; crossEl.innerHTML = ""; }
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            const cleanR = evalRes.cleanAddr;
            const rawR = evalRes.rawAddr;
            const addrErr = evalRes.addrErr;

            if (addrErr) {
                if (crossEl) { crossEl.style.display = "none"; crossEl.innerHTML = ""; }
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(addrErr)}</span>`;
                return;
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== curStation) {
                    const gateForCross = P.getPocketStationGate();
                    const canSwitchRemote = !C.isLoopbackStationUrl(activeDestStation) || C.isLoopbackStationUrl(curStation);
                    const switchBtnHtml = canSwitchRemote
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:8px; font-size:10.5px;">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark" style="padding:8px; font-size:10.5px;">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box notice-tight">
                            🌐 This link belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : ""}" style="margin-top:7px;">
                                ${switchBtnHtml}
                                ${tcCrossBtn}
                            </div>
                        </div>
                    `;
                    const swBtn = byId("btn-switch-to-qr-station");
                    if (swBtn) {
                        swBtn.onclick = () => P.withButtonBusy(swBtn, "🔄 SWITCHING...", async () => {
                            const targetSt = activeDestStation;
                            const keepRecip = cleanR;
                            const keepAmt = amtInp.value;
                            const keepMemo = activeMemo;
                            const ok = await P.connectPocketStation(targetSt, false, true);
                            if (ok) {
                                await openSendDrawer(C.encodeNahPaymentUri({
                                    recipientAddress: keepRecip,
                                    amountNah: C.parseStrictNahAmount(keepAmt) || 0n,
                                    stationUrl: targetSt,
                                    memo: keepMemo
                                }), true, true);
                            }
                        }, "🔄 SWITCH STATION");
                    }
                    const tcBtn = byId("btn-pay-cross-tc");
                    if (tcBtn) {
                        tcBtn.onclick = () => {
                            openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true, true).catch(() => {});
                        };
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to settle directly to their <span class="inline-code">bc1p</span> address).`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const gate = P.getPocketStationGate();
            if (!gate.allowSend) {
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Zap Paused:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                }
                return;
            }

            if (curAcc && cleanR === curAcc.address) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Recipient matches your own Pocket address — enter another member or shop <span class="inline-code">bc1p</span> address.</span>`;
                return;
            }

            if (!rawR) {
                if (quoteEl) quoteEl.innerHTML = "Paste a <span class='inline-code'>bc1p</span> recipient (or <span class='inline-code'>#nah:</span> link) and choose a whole-number <strong>nah</strong> amount.";
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Tap a quick-zap preset above or enter a whole-number <strong>nah</strong> amount to quote fee.";
                return;
            }

            const liveMinTapNow = P.getPolicyBound(curInfo, "min_transfer_nah", 1n);
            const liveMaxPayNow = P.getPolicyBound(curInfo, "max_payment_nahs", C.MAX_NAH_SUPPLY);
            if (amtBig < liveMinTapNow) {
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Minimum zap on this Station is <strong>${C.formatNahInt(liveMinTapNow)}</strong>.</span>${renderSetAmountChipHtml("btn-set-min-send", liveMinTapNow, "MIN ZAP")}`;
                    bindAmountChipButton("btn-set-min-send", liveMinTapNow);
                }
                return;
            }
            if (amtBig > liveMaxPayNow) {
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Single-zap limit on this Station is <strong>${C.formatNahInt(liveMaxPayNow)}</strong> — send larger transfers directly on the Bitcoin timechain at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#be123c; font-weight:700; text-decoration:underline;">nahkahmotors.com ↗</a>.</span>`;
                }
                return;
            }

            scheduleDrawerQuote(async () => {
                if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send" || sendState.submitting || sendState.justSucceeded) return;
                try {
                    const liveStation = P.getActivePocketStationUrl();
                    const liveInfo = P.getPocketStationInfo();
                    const liveAcc = P.getUnlockedAccount();
                    const q = await P.postStationJson(liveStation, "/station/v1/quote", {
                        rail: "POCKET_TO_POCKET",
                        sender_address: liveAcc ? liveAcc.address : "",
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send" || sendState.submitting || sendState.justSucceeded) return;

                    const qAmtBig = C.parseNonNegBigInt(q.amount_nah, C.MAX_NAH_SUPPLY) ?? amtBig;
                    const feeBig = C.parseNonNegBigInt(q.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const totBig = C.parseNonNegBigInt(q.total_debit_nah ?? (qAmtBig + feeBig), C.MAX_NAH_SUPPLY) ?? (qAmtBig + feeBig);

                    const curBal = P.resolveQuotedPocketBalance(q);
                    P.setNoticeBox(zeroHintEl, curBal === 0n ? ZERO_BAL_HINT_HTML : "", false);
                    const debitCheck = P.checkPocketDebitFeasibility(curBal, totBig, liveInfo, "total deducted");
                    const openFl = P.getEffectiveOpenFloor(liveInfo);
                    const liveMinTap = P.getPolicyBound(liveInfo, "min_transfer_nah", 1n);
                    const maxPartialBig = C.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.max_partial_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const maxSpendableBig = C.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const fullSweepBig = C.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.full_sweep_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;

                    latestQuote = {
                        raw: q,
                        recipientAddr: cleanR,
                        qAmtBig,
                        feeBig,
                        totBig,
                        eligible: Boolean(q.recipient_eligible),
                        debitOk: Boolean(debitCheck.ok),
                        quotedPocketBal: curBal,
                        quotedFeePpm: getCurSendFeePpm()
                    };

                    let warnLine = "";
                    let targetOpenFloorBig = 0n;
                    let bindMaxOvertypeBig = 0n;
                    let bindKeepOpenBig = 0n;
                    let bindFullSweepBig = 0n;

                    if (!q.recipient_eligible) {
                        const rNote = String(q.recipient_note || "Recipient cannot accept this transfer size.");
                        const dynMatch = /below the ([\d,]+) nah minimum to open a new Pocket/i.exec(rNote);
                        const parsedNoteFloor = dynMatch ? C.parseStrictNahAmount(dynMatch[1]) : null;
                        const reqOpenFloor = (parsedNoteFloor && parsedNoteFloor > openFl) ? parsedNoteFloor : openFl;
                        const needsOpenFloor = /open a new Pocket/i.test(rNote) && qAmtBig < reqOpenFloor;
                        if (needsOpenFloor) targetOpenFloorBig = reqOpenFloor;
                        const openBtnHtml = needsOpenFloor
                            ? renderSetAmountChipHtml("btn-set-open-floor", reqOpenFloor, "TO OPEN THEIR POCKET")
                            : "";
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ ${esc(rNote)}${openBtnHtml}</div>`;
                    } else if (debitCheck.balWarnHtml) {
                        bindMaxOvertypeBig = (maxSpendableBig >= liveMinTap && maxSpendableBig < qAmtBig) ? maxSpendableBig : 0n;
                        const maxChip = bindMaxOvertypeBig > 0n
                            ? renderSetAmountChipHtml("btn-set-max-overtype-send", bindMaxOvertypeBig, "MAX SPENDABLE")
                            : "";
                        warnLine = debitCheck.balWarnHtml + maxChip;
                    } else if (!debitCheck.floorOk) {
                        bindKeepOpenBig = (maxPartialBig >= liveMinTap && maxPartialBig !== qAmtBig) ? maxPartialBig : 0n;
                        const candSweep = fullSweepBig > 0n ? fullSweepBig : (maxPartialBig === 0n ? maxSpendableBig : 0n);
                        bindFullSweepBig = (candSweep >= liveMinTap && candSweep !== qAmtBig && candSweep !== bindKeepOpenBig) ? candSweep : 0n;
                        const cliffChipsHtml = renderSetAmountChipsRowHtml([
                            bindKeepOpenBig > 0n ? { id: "btn-set-keep-open-send", amtBig: bindKeepOpenBig, suffixLabel: "KEEP POCKET OPEN" } : null,
                            bindFullSweepBig > 0n ? { id: "btn-set-full-sweep-send", amtBig: bindFullSweepBig, suffixLabel: "FULL SWEEP" } : null
                        ]);
                        warnLine = debitCheck.floorWarnHtml + cliffChipsHtml;
                    }

                    quoteEl.innerHTML = `
                        <div class="quote-row"><span>• Rail:</span><strong style="color:#059669;">${q.direct_to_cold_register ? "KEYLESS COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)"}</strong></div>
                        <div class="quote-row"><span>• Amount:</span><strong>${C.formatNahInt(qAmtBig)}</strong></div>
                        <div class="quote-row"><span>• Fee:</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                        <div class="quote-row quote-row-total"><span>• Total Deducted:</span><strong style="color:#05224d;">${C.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;

                    bindAmountChipButton("btn-set-open-floor", targetOpenFloorBig);
                    bindAmountChipButton("btn-set-max-overtype-send", bindMaxOvertypeBig);
                    bindAmountChipButton("btn-set-keep-open-send", bindKeepOpenBig);
                    bindAmountChipButton("btn-set-full-sweep-send", bindFullSweepBig);
                    syncSendExecDisabled();
                } catch (err) {
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send" || sendState.submitting || sendState.justSucceeded) return;
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            });
        };

        activeDrawerSyncFn = (isManual = false) => {
            if (activeDrawerMode !== "send" || sendState.submitting) return;
            syncSendTopBanners();
            if (sendState.justSucceeded) return;
            if (!isManual && latestQuote) {
                const liveCleanR = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
                const liveAmtBig = C.parseStrictNahAmount(amtInp.value);
                if (
                    liveCleanR === latestQuote.recipientAddr &&
                    liveAmtBig === latestQuote.qAmtBig &&
                    P.getPocketBalanceBig() === latestQuote.quotedPocketBal &&
                    getCurSendFeePpm() === latestQuote.quotedFeePpm
                ) {
                    syncSendExecDisabled();
                    return;
                }
            }
            triggerQuote(false);
        };

        chipBtns.forEach((btn) => {
            btn.onclick = () => {
                if (sendState.submitting) return;
                P.touchActivity();
                const val = C.parseStrictNahAmount(btn.getAttribute("data-zap-preset"));
                if (val) {
                    uriPrefilledAmt = false;
                    amtInp.value = val.toLocaleString("en-US");
                    triggerQuote(true);
                }
            };
        });

        recipInp.oninput = () => { P.touchActivity(); triggerQuote(true); };
        bindNahAmountInput(amtInp, () => {
            uriPrefilledAmt = false;
            triggerQuote(true);
        });

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = async () => {
                if (sendState.submitting) return;
                P.touchActivity();
                resetPostTxBanner();
                if (!P.getWalletStateSnap() && navigator.onLine) {
                    await P.refreshPocketState(false);
                }
                const liveSnap = P.getWalletStateSnap();
                const mx = C.parseNonNegBigInt(
                    (liveSnap && liveSnap.pocket_bounds && liveSnap.pocket_bounds.max_spendable_send_nah) ??
                    (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds && latestQuote.raw.pocket_bounds.max_spendable_send_nah),
                    C.MAX_NAH_SUPPLY
                ) ?? 0n;
                if (mx > 0n) {
                    const curTypedBig = C.parseStrictNahAmount(amtInp.value);
                    if (uriPrefilledAmt && curTypedBig && curTypedBig !== mx) {
                        const okOverwrite = confirm(
                            `Replace the payment link's requested price (${C.formatNahInt(curTypedBig)}) with your entire Pocket balance (${C.formatNahInt(mx)})?`
                        );
                        if (!okOverwrite) return;
                    }
                    uriPrefilledAmt = false;
                    amtInp.value = mx.toLocaleString("en-US");
                    triggerQuote(true);
                } else {
                    if (sendBtn) sendBtn.disabled = true;
                    if (quoteEl) {
                        quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ No 1-tap spendable balance right now (your Pocket balance is <strong>0 nahs</strong>).</span>`;
                    }
                }
            };
        }

        sendBtn.onclick = async () => {
            const curAcc = P.getUnlockedAccount();
            const curInfo = P.getPocketStationInfo();
            const curStation = P.getActivePocketStationUrl();
            if (!latestQuote || !curAcc || !curInfo || sendState.submitting) return;
            P.touchActivity();

            if (isSendBlockedByLockOrCd()) {
                syncSendTopBanners();
                return;
            }

            const liveCleanR = extractNormalizedInputAddress(recipInp.value, curStation);
            const liveAmtBig = C.parseStrictNahAmount(amtInp.value);
            if (liveCleanR !== latestQuote.recipientAddr || liveAmtBig !== latestQuote.qAmtBig) {
                triggerQuote(false);
                return;
            }

            const gate = P.getPocketStationGate();
            if (!checkDrawerSubmitGate(gate.allowSend, gate.reason, resBox, sendBtn)) return;

            const curSnap = await ensureSyncedPocketSnapForSubmit(resBox, sendBtn);
            if (!curSnap) return;

            const senderAddr = curAcc.address;
            const cleanR = latestQuote.recipientAddr;
            const amtBig = latestQuote.qAmtBig;
            const feeBig = latestQuote.feeBig;
            const nonce = Number((curSnap.pocket_sync && curSnap.pocket_sync.next_auth_nonce) || 1);
            const isColdTarget = cleanR === P.getStationColdAddress(curInfo);

            await runDrawerSubmission({
                mode: "send",
                state: sendState,
                accountAddr: senderAddr,
                execBtn: sendBtn,
                busyLabel: "🔐 SIGNING ZAP...",
                defaultBtnLabel: DEFAULT_SEND_BTN_LABEL,
                doneBtnLabel: "✓ ZAP CONFIRMED",
                resBox,
                executeFn: async () => {
                    const resp = await P.postSignedPocketAction({
                        path: "/station/v1/pocket/send",
                        action: "pocket_send",
                        parts: [senderAddr, cleanR, amtBig.toString(), feeBig.toString(), String(nonce)],
                        payload: {
                            sender_address: senderAddr,
                            recipient_address: cleanR,
                            amount_nah: C.toJsonSafeInt(amtBig),
                            signed_fee_nah: C.toJsonSafeInt(feeBig),
                            auth_nonce: nonce
                        },
                        stationUrl: curStation,
                        stationPubkeyHex: curInfo.station_pubkey_hex,
                        expectedAddress: senderAddr
                    });
                    const rcptOk = await C.verifyPaymentReceipt(resp.receipt, curInfo.station_pubkey_hex);
                    const tid = resp.receipt && resp.receipt.transfer_id;
                    const matchCode = C.formatReceiptMatchCode(tid);
                    const proofUrl = P.buildReceiptProofUrl(curStation, tid);
                    const proofLink = proofUrl
                        ? ` • <a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">Receipt ↗</a>`
                        : "";
                    return `
                        <div class="card-dark" style="margin:0; border-color:#10b981; text-align:center;">
                            <div style="color:#fada5e; font-family:var(--font-mono); font-weight:700; font-size:15px; margin-bottom:5px;">
                                ⚡ ZAPPED ${C.formatNahInt(amtBig)}
                            </div>
                            <div style="margin-bottom:6px;">
                                <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                            </div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all; line-height:1.48;">
                                ${rcptOk ? "✓ Signed Station Receipt Verified" : "⚠️ Receipt signature check warning"}${proofLink}<br>
                                Remaining Pocket: <strong style="color:#00f0ff;">${C.formatNahInt(resp.sender_balance_nah)}</strong>
                            </div>
                        </div>
                    `;
                },
                onAfterSuccessSync: (stillOpen) => {
                    if (stillOpen) syncSendTopBanners();
                    if (isColdTarget) P.refreshZapBoard(true).catch(() => {});
                },
                onRequote: () => triggerQuote(false)
            });
        };

        triggerQuote(false);

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box");
        if (isFinePointerDesktop() && C.isValidP2trAddress(initAddr) && !initAmt && !initRemoteStation && amtInp) {
            setTimeout(() => {
                if (activeDrawerMode === "send") {
                    try { amtInp.focus({ preventScroll: true }); } catch (e) {}
                }
            }, 90);
        }
    }

    // --- 4. DRAWER C: MY FORUM ZAP LINK, MARKDOWN BUTTON & RECEIVE QR ---
    function openReceiveQrDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        const body = openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR");
        if (!body) return;

        body.innerHTML = `
            <div id="recv-zero-hint" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input" placeholder="Optional nah amount" style="flex:1; text-align:right; font-family:var(--font-mono);">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note / handle" style="flex:1;">
            </div>
            <div id="recv-amt-warn" class="notice-box notice-error" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div style="text-align:center;">
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 PHONE CAMERA &amp; FORUM LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ WALLET-ONLY nah: URI</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10.5px; text-align:left;"></div>
                <div class="cta-grid-2" style="margin-top:6px;">
                    <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
                    <button type="button" id="btn-copy-recv-md" class="btn-cream">📋 COPY MARKDOWN BUTTON</button>
                </div>
            </div>
        `;

        let curDisplayedUri = "";
        let curMarkdownSnippet = "";
        const hintEl = byId("recv-zero-hint");
        const warnEl = byId("recv-amt-warn");
        const btnWeb = byId("btn-recv-mode-web");
        const btnRaw = byId("btn-recv-mode-raw");
        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");
        const cpBtn = byId("btn-copy-recv-uri");
        const mdBtn = byId("btn-copy-recv-md");
        const qrSlot = byId("recv-qr-slot");
        const uriBox = byId("recv-uri-box");

        const syncCopyUriBtnLabel = () => {
            if (!cpBtn || cpBtn.dataset.origLabel) return;
            cpBtn.textContent = recvQrFormat === "raw" ? "⚡ COPY nah: WALLET URI" : "⚡ COPY MY ZAP LINK";
        };

        const computeRecvBounds = () => {
            const stInfo = P.getPocketStationInfo();
            const isColdReg = P.isColdRegisterUnlocked();
            const floorBig = P.getEffectiveOpenFloor(stInfo);
            const minTapBig = P.getPolicyBound(stInfo, "min_transfer_nah", 1n);
            const maxPayBig = P.getPolicyBound(stInfo, "max_payment_nahs", C.MAX_NAH_SUPPLY);
            const curBal = P.getPocketBalanceBig();
            const minAllowedBig = (!isColdReg && curBal === 0n) ? floorBig : minTapBig;
            return { isColdReg, curBal, floorBig, minTapBig, maxPayBig, minAllowedBig };
        };

        const render = () => {
            const curAcc = P.getUnlockedAccount();
            if (!curAcc) return;
            syncCopyUriBtnLabel();
            const rawAmtStr = String((aInp && aInp.value) || "").trim();
            const amtBig = rawAmtStr ? C.parseStrictNahAmount(rawAmtStr) : 0n;
            const { isColdReg, curBal, minAllowedBig, maxPayBig } = computeRecvBounds();

            if (rawAmtStr && (!amtBig || amtBig < minAllowedBig || amtBig > maxPayBig)) {
                const targetSetBig = (!amtBig || amtBig < minAllowedBig) ? minAllowedBig : maxPayBig;
                const reasonTxt = (!amtBig || amtBig < minAllowedBig)
                    ? ((!isColdReg && curBal === 0n)
                        ? `Your Pocket balance is currently 0 nahs, so an opening zap link must request at least <strong>${C.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`
                        : `Minimum zap on this Station is <strong>${C.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`)
                    : `Maximum single zap on this Station is <strong>${C.formatNahInt(maxPayBig)}</strong>.`;

                P.setNoticeBox(
                    warnEl,
                    `⚠️ ${reasonTxt}<div style="margin-top:6px;"><button type="button" id="btn-fix-recv-amt" class="zap-mini-btn">⚡ SET ${esc(C.formatNahInt(targetSetBig))}</button></div>`,
                    true
                );
                const fixBtn = byId("btn-fix-recv-amt");
                if (fixBtn && aInp) {
                    fixBtn.onclick = () => {
                        aInp.value = targetSetBig.toLocaleString("en-US");
                        render();
                    };
                }
                curDisplayedUri = "";
                curMarkdownSnippet = "";
                if (cpBtn) cpBtn.disabled = true;
                if (mdBtn) mdBtn.disabled = true;
                if (qrSlot) {
                    qrSlot.innerHTML = `<div style="padding:22px 12px; font-size:11.5px; font-weight:700; color:#be123c; text-align:center;">Enter at least ${C.formatNahInt(minAllowedBig)} (or clear the optional amount box) to generate a payable QR.</div>`;
                }
                if (uriBox) uriBox.textContent = "Adjust optional nah amount above to generate link...";
                return;
            }

            P.setNoticeBox(warnEl, "");
            if (cpBtn) cpBtn.disabled = false;
            if (mdBtn) mdBtn.disabled = false;

            const rawNahUri = C.encodeNahPaymentUri({
                recipientAddress: curAcc.address,
                amountNah: amtBig ? amtBig : 0n,
                stationUrl: P.getActivePocketStationUrl(),
                memo: (mInp && mInp.value) || ""
            });
            const webUri = C.encodeNahWebQrUrl(rawNahUri);
            const mdLabel = amtBig && amtBig > 0n ? `⚡ Zap ${C.formatNahInt(amtBig)}` : "⚡ Zap me nah";
            curMarkdownSnippet = `[${mdLabel}](${webUri})`;

            curDisplayedUri = P.renderQrModeStage({
                format: recvQrFormat,
                webBtn: btnWeb,
                rawBtn: btnRaw,
                svgSlot: qrSlot,
                uriEl: uriBox,
                rawNahUri,
                webUri
            });
        };

        const syncRecvZeroHint = () => {
            if (!hintEl) return;
            const { isColdReg, curBal, floorBig, minTapBig, maxPayBig } = computeRecvBounds();

            if (isColdReg) {
                P.setNoticeBox(
                    hintEl,
                    `❄️ <strong>Station Cold Register QR:</strong> This address is this Station's Cold Wallet — incoming taps start at <strong>${C.formatNahInt(minTapBig)}</strong> and sweep automatically to Bitcoin Cold Storage (use <strong>🏪 MERCHANT</strong> for live counter audio &amp; receipt tracking).`,
                    false
                );
                return;
            }

            if (curBal === 0n && floorBig > 1n) {
                const rawRoomBig = floorBig >= 100000n
                    ? ((floorBig * 5n) / 2n)
                    : (floorBig + (minTapBig * 100n > floorBig ? minTapBig * 100n : floorBig));
                const zapRoomBig = rawRoomBig <= maxPayBig ? rawRoomBig : floorBig;
                const roomBtnHtml = zapRoomBig > floorBig
                    ? `<button type="button" id="btn-prefill-room-recv" class="zap-inline-btn">⚡ ${esc(zapRoomBig.toLocaleString("en-US"))} (OPEN + ZAP ROOM)</button>`
                    : "";

                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Opening a 0-Balance Pocket:</strong> Your first incoming zap or top-up must be at least <strong>${C.formatNahInt(floorBig)}</strong> to open this Pocket. Requesting <strong>${C.formatNahInt(zapRoomBig)}</strong> or more gives you spending room above the ${C.formatNahInt(floorBig)} minimum open balance so you can send small <strong>${C.formatNahInt(minTapBig)}+</strong> zaps right away:<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${roomBtnHtml}<button type="button" id="btn-prefill-open-recv" class="zap-mini-btn">⚡ ${esc(floorBig.toLocaleString("en-US"))} (MIN TO OPEN)</button></div>`,
                    false
                );
                const openBtn = byId("btn-prefill-open-recv");
                if (openBtn && aInp) {
                    openBtn.onclick = () => {
                        aInp.value = floorBig.toLocaleString("en-US");
                        render();
                    };
                }
                const roomBtn = byId("btn-prefill-room-recv");
                if (roomBtn && aInp) {
                    roomBtn.onclick = () => {
                        aInp.value = zapRoomBig.toLocaleString("en-US");
                        render();
                    };
                }
            } else {
                P.setNoticeBox(hintEl, "");
            }
        };

        activeDrawerSyncFn = () => {
            if (activeDrawerMode !== "recv") return;
            syncRecvZeroHint();
            render();
        };

        if (btnWeb) btnWeb.onclick = () => { recvQrFormat = "web"; render(); };
        if (btnRaw) btnRaw.onclick = () => { recvQrFormat = "raw"; render(); };
        bindNahAmountInput(aInp, render);
        if (mInp) mInp.oninput = () => { P.touchActivity(); render(); };
        if (cpBtn) {
            cpBtn.onclick = () => {
                if (!curDisplayedUri) return;
                const flashTxt = recvQrFormat === "raw" ? "✓ nah: URI COPIED!" : "✓ ZAP LINK COPIED!";
                P.copyTextWithFeedback(curDisplayedUri, cpBtn, flashTxt);
            };
        }
        if (mdBtn) {
            mdBtn.onclick = () => {
                if (curMarkdownSnippet) P.copyTextWithFeedback(curMarkdownSnippet, mdBtn, "✓ MARKDOWN COPIED!");
            };
        }
        syncRecvZeroHint();
        render();
    }

    // --- 5. DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN ---
    function renderEmptyNahDepositHtml({ lockedCnt, lockedTot, incomingConfNah, confCoins }) {
        const C = core();
        const P = pocket();
        const segwitBridgeHint = `<div style="margin-top:5px; font-size:11px; color:#475569;">🔄 Holding <strong>nah</strong> in a SegWit (<span class="inline-code">bc1q...</span>) tab on <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700;">nahkahmotors.com ↗</a>? Send it to your <span class="inline-code">bc1p</span> address above first.</div>`;

        if (lockedCnt > 0) {
            return `
                <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                    🔒 Your ${lockedCnt} confirmed <strong>nah</strong> coin${lockedCnt > 1 ? "s" : ""} (${C.formatNahInt(lockedTot)}) on this <span class="inline-code">bc1p</span> address ${lockedCnt > 1 ? "are" : "is"} temporarily reserved by an active Station deposit lock.
                </div>
                <div style="font-size:11px; color:#475569;">
                    Wait for your pending top-up to reach 3 confirmations (or up to 15 minutes for an unused lock to expire), then tap <strong>↻ SYNC</strong>.
                </div>
            `;
        }
        if (incomingConfNah > 0n) {
            return `
                <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                    ⏳ Incoming <strong>${C.formatNahInt(incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div style="font-size:11px; color:#475569;">
                    Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain fee balance (e.g. 5,000–10,000 sats) to cover the top-up network fee.
                </div>
            `;
        }
        const acquireSub = `Acquire <strong>NAH•SOVEREIGN•DIAMOND</strong> on ${P.buildAcquireNahLinksHtml()} (plus 5,000–10,000 plain sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.`;
        if (confCoins.length > 0) {
            return `
                <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                    ⏳ You have ${confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div style="font-size:11px; color:#475569;">${acquireSub}</div>
                ${segwitBridgeHint}
            `;
        }
        return `
            <div style="color:#05224d;">
                💎 <strong>No confirmed nah coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>
                ${acquireSub}
                ${segwitBridgeHint}
            </div>
        `;
    }

    async function openDepositDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc || toggleCloseDrawerIfOpen("deposit")) return;
        if (!(await P.ensurePocketStationReady("deposit")) || !P.getPocketStationInfo()) return;

        const myAddr = acc.address;
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN TIMECHAIN", true);
        if (!body) return;

        let initialLoadDone = false;
        let loadAttemptInFlight = false;
        const DEFAULT_DEP_BTN_LABEL = "📥 SIGN & SUBMIT TIMECHAIN TOP-UP";
        const maxPktsPerTx = Number(C.MAX_DEPOSIT_PACKETS_PER_TX || 12);

        const getMinDepositFeerate = (infoObj) => Math.max(
            C.MIN_RELAY_FEERATE_SAT_VB,
            Number((infoObj && infoObj.feerates_sat_vb && infoObj.feerates_sat_vb.minimum_sat_vb) || 0),
            Number((infoObj && infoObj.fee_schedule && infoObj.fee_schedule.min_relay_feerate) || 0)
        );

        const loadDepositWorkspace = async () => {
            if (loadAttemptInFlight || activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;
            loadAttemptInFlight = true;
            const myDepSeq = ++depositLoadSeq;

            body.innerHTML = `<div style="font-size:12px; font-weight:600; text-align:center; padding:12px;">Cross-checking 3-confirmation coins on the Bitcoin timechain &amp; nah-core indexers...</div>`;

            try {
                const coins = await P.fetchPocketL1Coins(false);
                if (myDepSeq !== depositLoadSeq || activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;

                initialLoadDone = true;
                let lastCoinsFetchAt = Date.now();
                let depCoinsRefreshing = false;
                let retryableSignedDep = null;
                const depState = { submitting: false, justSucceeded: false };

                const stInfo = P.getPocketStationInfo();
                let availNahCoins = [];
                let availDepFeeCoins = [];
                let confCoins = [];
                let incomingConfNah = 0n;
                let lockedCnt = 0;
                let lockedTot = 0n;
                let lockedFeeCnt = 0;
                let lockedFeeSats = 0n;

                const applyCoinsSnapshot = (cObj) => {
                    availNahCoins = (cObj.nah_coins || []).slice();
                    availDepFeeCoins = (cObj.deposit_btc_fee_coins || cObj.btc_fee_coins || []).slice();
                    confCoins = (cObj.confirming_coins || []).slice();
                    incomingConfNah = cObj.incoming_confirming_nah || 0n;
                    lockedCnt = Number(cObj.locked_nah_coins_count || 0);
                    lockedTot = cObj.locked_nah_total || 0n;
                    lockedFeeCnt = Number(cObj.locked_btc_fee_coins_count || 0);
                    lockedFeeSats = cObj.locked_btc_fee_sats || 0n;
                };
                applyCoinsSnapshot(coins);

                const defRate = Math.max(
                    getMinDepositFeerate(stInfo),
                    Number((stInfo && stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 1.5)
                );
                let curBal = 0n;
                let pendingDepSum = 0n;

                const syncLocalSnapBalances = () => {
                    const liveSnap = P.getWalletStateSnap();
                    curBal = P.getPocketBalanceBig(liveSnap);
                    pendingDepSum = ((liveSnap && liveSnap.pending_deposits) || []).reduce(
                        (sum, d) => sum + (C.parseNonNegBigInt(d && d.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n),
                        0n
                    );
                };
                syncLocalSnapBalances();

                const getMaxPocketCap = () => P.getPolicyBound(P.getPocketStationInfo(), "max_pocket_nahs", C.MAX_NAH_SUPPLY);
                const sumAvailNah = () => availNahCoins.reduce((sum, c) => sum + c.nah, 0n);
                const sumBatchableNah = () => availNahCoins
                    .slice()
                    .sort((a, b) => C.cmpBigDesc(a.nah, b.nah))
                    .slice(0, maxPktsPerTx)
                    .reduce((sum, c) => sum + c.nah, 0n);
                const sumAvailSats = () => availDepFeeCoins.reduce((sum, c) => sum + c.sats, 0n);
                const calcAvailCap = () => {
                    const maxPocketBig = getMaxPocketCap();
                    return maxPocketBig > (curBal + pendingDepSum) ? (maxPocketBig - curBal - pendingDepSum) : 0n;
                };
                const clampToCap = (nahBig, capBig) => (nahBig > capBig ? capBig : nahBig);

                const initDepBig = clampToCap(sumBatchableNah(), calcAvailCap());

                body.innerHTML = `
                    <div class="notice-box" style="margin:0 0 9px 0; font-size:11px; padding:7px 10px;">
                        💡 <strong>At a shop counter with 0 Pocket balance?</strong> Top-ups take 3 Bitcoin confirmations (~30 mins). To pay a counter QR immediately from on-chain <strong>nah</strong> packets, copy the shop's <span class="inline-code">bc1p</span> address and use <strong>📤 SEND nah</strong> in your Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700;">nahkahmotors.com ↗</a> — then top up this Pocket for 0.1s taps next visit.
                    </div>
                    <div id="dep-summary-card" class="card-dark" style="margin:0 0 10px 0; padding:11px 12px; font-size:11px; line-height:1.52;"></div>
                    <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nah</div>
                    <div style="display:flex; gap:6px; margin-bottom:8px;">
                        <input type="text" inputmode="numeric" maxlength="26" id="dep-amt-input" class="sovereign-input mono-input-lg" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nah amount" style="flex:1;">
                        <button type="button" id="btn-dep-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:10.5px;">MAX</button>
                    </div>
                    <div class="flex-between" style="margin-bottom:8px; font-size:11.5px; font-weight:600;">
                        <span>Bitcoin Network Fee Speed (sats/vB — pre-filled):</span>
                        <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:88px; text-align:right; padding:7px; font-family:var(--font-mono);">
                    </div>
                    <div id="dep-preview-box" class="quote-box"></div>
                    <button type="button" id="btn-exec-deposit" class="btn-green" disabled>${esc(DEFAULT_DEP_BTN_LABEL)}</button>
                    <div id="dep-result-box" style="display:none; margin-top:9px;"></div>
                `;

                const summaryCard = byId("dep-summary-card");
                const amtInp = byId("dep-amt-input");
                const rateInp = byId("dep-rate-input");
                const prevBox = byId("dep-preview-box");
                const depBtn = byId("btn-exec-deposit");
                const resBox = byId("dep-result-box");

                const renderSummaryCard = () => {
                    if (!summaryCard) return;
                    const totAvailNah = sumAvailNah();
                    const availCapNow = calcAvailCap();
                    const batchCapLine = availNahCoins.length > maxPktsPerTx
                        ? `<div style="color:#fceea7;">• Max Per Single Top-Up (${maxPktsPerTx} largest packets): <strong>${C.formatNahInt(sumBatchableNah())}</strong></div>`
                        : "";
                    const pocketCapChangeLine = (availCapNow > 0n && totAvailNah > availCapNow)
                        ? `<div style="color:#34d399;">• Excess nah above Pocket limit (${C.formatNahInt(getMaxPocketCap())}) stays safely in your bc1p wallet as timechain change.</div>`
                        : "";
                    let confLineHtml = "";
                    if (incomingConfNah > 0n) {
                        confLineHtml = `<div style="color:#fceea7;">• Incoming Timechain <strong>nah</strong> (&lt; 3 confs): <strong>${C.formatNahInt(incomingConfNah)}</strong> confirming</div>`;
                    } else if (confCoins.length > 0) {
                        confLineHtml = `<div style="color:#fceea7;">• Confirming (&lt; 3 confs): ${confCoins.length} coin(s)</div>`;
                    }
                    const lockedNahHtml = lockedCnt > 0
                        ? `<div style="color:#fda4af;">• Temporarily Station-Locked nah (15m): ${lockedCnt} coin(s) (${C.formatNahInt(lockedTot)})</div>`
                        : "";
                    const lockedFeeHtml = lockedFeeCnt > 0
                        ? `<div style="color:#fda4af;">• Temporarily Station-Locked Fee Coin(s): ${lockedFeeCnt} (${lockedFeeSats.toLocaleString("en-US")} sats)</div>`
                        : "";
                    summaryCard.innerHTML = `
                        <div>• Verified Timechain <strong>nah</strong> (3+ confs): <strong style="color:#00f0ff;">${C.formatNahInt(totAvailNah)}</strong> (${availNahCoins.length} coins)</div>
                        ${batchCapLine}
                        ${pocketCapChangeLine}
                        <div>• Plain Fee Balance (3+ confs): <strong style="color:#fada5e;">${sumAvailSats().toLocaleString("en-US")} sats</strong> (${availDepFeeCoins.length} coins)</div>
                        ${confLineHtml}
                        ${lockedNahHtml}
                        ${lockedFeeHtml}
                    `;
                };

                const resetDepBanner = () => {
                    retryableSignedDep = null;
                    resetDrawerBanner(depState, resBox, depBtn, DEFAULT_DEP_BTN_LABEL);
                };

                const applyLocalSpentDeposit = (signedObj) => {
                    C.markSessionOutpointsSpent(signedObj.spentOutpoints);
                    const spentSet = new Set((signedObj.spentOutpoints || []).map((s) => String(s).toLowerCase()));
                    availNahCoins = availNahCoins.filter((c) => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    availDepFeeCoins = availDepFeeCoins.filter((c) => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    pendingDepSum += signedObj.amountNahBig;
                    retryableSignedDep = null;
                    if (activeDrawerMode === "deposit") renderSummaryCard();
                };

                const updatePreview = (clearBanner = false) => {
                    if (clearBanner) resetDepBanner();
                    if (depState.submitting || depState.justSucceeded) return;

                    const gate = P.getPocketStationGate();
                    const liveInfo = P.getPocketStationInfo();
                    if (!gate.allowDeposit || !liveInfo) {
                        prevBox.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                        depBtn.disabled = true;
                        return;
                    }

                    if (availNahCoins.length === 0) {
                        prevBox.innerHTML = renderEmptyNahDepositHtml({
                            lockedCnt,
                            lockedTot,
                            incomingConfNah,
                            confCoins
                        });
                        depBtn.disabled = true;
                        return;
                    }

                    const maxPocketBig = getMaxPocketCap();
                    const availCapNow = calcAvailCap();
                    if (availCapNow === 0n) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ Your Pocket balance plus pending top-ups has reached this Station's Pocket limit (<strong>${C.formatNahInt(maxPocketBig)}</strong>) — keep larger savings offline at nahkahmotors.com.</span>`;
                        depBtn.disabled = true;
                        return;
                    }

                    const amtBig = C.parseStrictNahAmount(amtInp.value);
                    const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                    const minRate = getMinDepositFeerate(liveInfo);
                    if (!amtBig) {
                        prevBox.innerHTML = `<span style="color:#be123c;">Enter a valid whole-number <strong>nah</strong> top-up amount.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                    if (!Number.isFinite(rate) || rate < minRate || rate > C.MAX_FEERATE_SAT_VB) {
                        const rateMsg = (Number.isFinite(rate) && rate > 0 && rate < minRate)
                            ? `⚠️ Current minimum Bitcoin network fee speed is <strong>${minRate} sats/vB</strong> — raise fee speed to at least ${minRate} sats/vB.`
                            : `⚠️ Enter a valid Bitcoin network fee speed between <strong>${minRate}</strong> and <strong>${C.MAX_FEERATE_SAT_VB}</strong> sats/vB.`;
                        prevBox.innerHTML = `<span style="color:#be123c;">${rateMsg}</span>`;
                        depBtn.disabled = true;
                        return;
                    }

                    if (curBal === 0n) {
                        if (liveInfo.effective_new_pocket_floor_nah === null) {
                            prevBox.innerHTML = `<span style="color:#be123c;">⚠️ This Station has reached its active Pocket cap — use direct Bitcoin self-custody at nahkahmotors.com.</span>`;
                            depBtn.disabled = true;
                            return;
                        }
                        const openFloor = P.getEffectiveOpenFloor(liveInfo);
                        if (amtBig < openFloor) {
                            const pendingHint = pendingDepSum > 0n
                                ? ` while your first top-up is still confirming (or wait for 3 confirmations first)`
                                : "";
                            prevBox.innerHTML = `<span style="color:#be123c;">⚠️ New Pocket opening minimum on this Station is <strong>${C.formatNahInt(openFloor)}</strong>${pendingHint}.</span>`;
                            depBtn.disabled = true;
                            return;
                        }
                    }
                    if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ Top-up would exceed this Station's Pocket limit (<strong>${C.formatNahInt(maxPocketBig)}</strong>; remaining room: <strong>${C.formatNahInt(availCapNow)}</strong>) — keep larger savings offline at nahkahmotors.com.</span>`;
                        depBtn.disabled = true;
                        return;
                    }

                    const plan = C.planPocketDepositTx({
                        userAddress: myAddr,
                        vaultAddress: liveInfo.vault_address,
                        amountNah: amtBig,
                        nahCoins: availNahCoins,
                        btcFeeCoins: availDepFeeCoins,
                        feerateSatVb: rate
                    });
                    if (!plan.ok) {
                        const lockSuffix = (availDepFeeCoins.length === 0 && lockedFeeCnt > 0)
                            ? `<div style="margin-top:4px; color:#0b4594;">🔒 Note: ${lockedFeeCnt} fee coin${lockedFeeCnt > 1 ? "s" : ""} (${lockedFeeSats.toLocaleString("en-US")} sats) on your address ${lockedFeeCnt > 1 ? "are" : "is"} temporarily locked by an active Station reservation — cancel any prepared withdrawal lock or wait up to 15m and tap ↻ SYNC.</div>`
                            : "";
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(plan.reason)}</span>${lockSuffix}`;
                        depBtn.disabled = true;
                        return;
                    }
                    prevBox.innerHTML = `
                        <div class="quote-row"><span>• Credited to Pocket (after 3 confs):</span><strong style="color:#059669;">${C.formatNahInt(plan.wantNah)}</strong></div>
                        <div class="quote-row"><span>• Timechain nah Change Returned:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                        <div class="quote-row quote-row-total"><span>• Exact Bitcoin Network Fee (${plan.vsize} vB):</span><strong>${plan.feeSats.toLocaleString("en-US")} sats</strong></div>
                    `;
                    depBtn.disabled = false;
                };

                const refreshDepositCoinsNow = async (forceTip = false) => {
                    if (!navigator.onLine || !P.isUnlockedFor(myAddr)) return;
                    depCoinsRefreshing = true;
                    try {
                        const freshCoins = await P.fetchPocketL1Coins(forceTip);
                        if (activeDrawerMode !== "deposit" || depState.submitting || !P.isUnlockedFor(myAddr)) return;
                        lastCoinsFetchAt = Date.now();
                        applyCoinsSnapshot(freshCoins);
                        if (!depState.justSucceeded && !retryableSignedDep && amtInp && !amtInp.value.trim()) {
                            const prefillBig = clampToCap(sumBatchableNah(), calcAvailCap());
                            if (prefillBig > 0n) amtInp.value = prefillBig.toLocaleString("en-US");
                        }
                    } catch (e) {
                    } finally {
                        depCoinsRefreshing = false;
                    }
                };

                activeDrawerSyncFn = async (isManual = false) => {
                    if (activeDrawerMode !== "deposit" || depState.submitting || depCoinsRefreshing || !P.isUnlockedFor(myAddr)) {
                        return;
                    }
                    syncLocalSnapBalances();
                    if (isManual || (Date.now() - lastCoinsFetchAt) >= DEPOSIT_COINS_AUTO_REFRESH_MS) {
                        await refreshDepositCoinsNow(Boolean(isManual));
                    }
                    if (activeDrawerMode === "deposit" && !depState.submitting) {
                        renderSummaryCard();
                        if (!depState.justSucceeded) updatePreview(false);
                    }
                };

                bindNahAmountInput(amtInp, () => updatePreview(true));
                rateInp.oninput = () => { P.touchActivity(); updatePreview(true); };

                const maxB = byId("btn-dep-max");
                if (maxB) {
                    maxB.onclick = () => {
                        if (depState.submitting) return;
                        P.touchActivity();
                        resetDepBanner();
                        const batchMax = sumBatchableNah();
                        if (batchMax <= 0n) {
                            depBtn.disabled = true;
                            updatePreview(true);
                            return;
                        }
                        const capN = calcAvailCap();
                        amtInp.value = capN > 0n ? clampToCap(batchMax, capN).toLocaleString("en-US") : "";
                        updatePreview(true);
                    };
                }

                const submitDepositFlow = async (reuseSigned = null) => {
                    if (!P.isUnlockedFor(myAddr) || depState.submitting) return;
                    P.touchActivity();
                    const gate = P.getPocketStationGate();
                    const liveInfo = P.getPocketStationInfo();
                    const liveStUrl = P.getActivePocketStationUrl();
                    const canSubmit = reuseSigned ? Boolean(gate.urlOk && liveInfo) : Boolean(gate.allowDeposit && liveInfo);
                    if (!checkDrawerSubmitGate(canSubmit, gate.reason, resBox, depBtn)) return;

                    const amtBig = C.parseStrictNahAmount(amtInp.value);
                    const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                    const minRate = getMinDepositFeerate(liveInfo);
                    if (!reuseSigned && (!Number.isFinite(rate) || rate < minRate || rate > C.MAX_FEERATE_SAT_VB)) {
                        updatePreview(false);
                        return;
                    }
                    let attemptSigned = reuseSigned;

                    await runDrawerSubmission({
                        mode: "deposit",
                        state: depState,
                        accountAddr: myAddr,
                        execBtn: depBtn,
                        busyLabel: reuseSigned ? "📡 RETRYING TOP-UP..." : "🔐 SIGNING & BROADCASTING...",
                        defaultBtnLabel: DEFAULT_DEP_BTN_LABEL,
                        doneBtnLabel: "✓ TOP-UP SUBMITTED",
                        resBox,
                        executeFn: async () => {
                            if (!attemptSigned) {
                                retryableSignedDep = null;
                                attemptSigned = await C.buildSignedPocketDepositTx({
                                    userAddress: myAddr,
                                    vaultAddress: liveInfo.vault_address,
                                    amountNah: amtBig,
                                    nahCoins: availNahCoins,
                                    btcFeeCoins: availDepFeeCoins,
                                    feerateSatVb: rate
                                });
                            }
                            retryableSignedDep = attemptSigned;

                            await P.postSignedPocketAction({
                                path: "/station/v1/pocket/deposit",
                                action: "pocket_deposit",
                                parts: [myAddr, `${attemptSigned.txid}:${attemptSigned.vout}`, attemptSigned.amountNahStr],
                                payload: {
                                    depositor_address: myAddr,
                                    txid: attemptSigned.txid,
                                    vout: attemptSigned.vout,
                                    amount_nah: attemptSigned.amountNah,
                                    raw_tx_hex: attemptSigned.rawHex
                                },
                                stationUrl: liveStUrl,
                                stationPubkeyHex: liveInfo.station_pubkey_hex,
                                expectedAddress: myAddr
                            });

                            applyLocalSpentDeposit(attemptSigned);
                            return renderTimechainBroadcastCard({
                                headline: "✅ TIMECHAIN TOP-UP BROADCASTED!",
                                detailHtml: "Credits automatically after 3 Bitcoin confirmations.",
                                txid: attemptSigned.txid
                            });
                        },
                        recoverAfterErrorFn: async (err) => {
                            if (attemptSigned) {
                                const afterSnap = P.getWalletStateSnap();
                                const pendList = (afterSnap && afterSnap.pending_deposits) || [];
                                const registered = pendList.some((d) => d && String(d.txid || "").trim().toLowerCase() === attemptSigned.txid);
                                if (registered) {
                                    applyLocalSpentDeposit(attemptSigned);
                                    return renderTimechainBroadcastCard({
                                        headline: "✅ TIMECHAIN TOP-UP REGISTERED!",
                                        detailHtml: "Verified in pending Station top-ups — credits automatically after 3 Bitcoin confirmations.",
                                        txid: attemptSigned.txid
                                    });
                                }
                            }
                            if (err && err.isClientReject) {
                                retryableSignedDep = null;
                            }
                            return "";
                        },
                        renderErrorHtmlFn: (err) => {
                            const baseErr = P.renderErrorNoticeHtml((err && err.message) || "Top-up submission failed");
                            if (!retryableSignedDep || !retryableSignedDep.rawHex) return baseErr;
                            return renderSignedActionRetryCard({
                                baseErrHtml: baseErr,
                                titleText: `Signed Top-Up Ready (${retryableSignedDep.vsize} vB • Fee: ${retryableSignedDep.feeSats.toLocaleString("en-US")} sats)`,
                                primaryBtnId: "btn-retry-submit-dep",
                                primaryBtnClass: "zap-inline-btn",
                                primaryBtnLabel: "📡 RETRY SUBMITTING TOP-UP",
                                secondaryBtnId: "btn-copy-dep-hex",
                                secondaryBtnLabel: "📋 COPY SIGNED HEX"
                            });
                        },
                        onAfterErrorRender: () => {
                            const retrySubBtn = byId("btn-retry-submit-dep");
                            if (retrySubBtn && retryableSignedDep) {
                                retrySubBtn.onclick = () => {
                                    if (depState.submitting || !retryableSignedDep) return;
                                    retrySubBtn.disabled = true;
                                    retrySubBtn.textContent = "📡 SUBMITTING...";
                                    submitDepositFlow(retryableSignedDep);
                                };
                            }
                            const copyHexBtn = byId("btn-copy-dep-hex");
                            if (copyHexBtn && retryableSignedDep) {
                                copyHexBtn.onclick = () => {
                                    P.touchActivity();
                                    P.copyTextWithFeedback(retryableSignedDep.rawHex, copyHexBtn, "✓ HEX COPIED!");
                                };
                            }
                        },
                        onAfterErrorSync: async () => {
                            syncLocalSnapBalances();
                            lastCoinsFetchAt = 0;
                            await refreshDepositCoinsNow(false);
                        },
                        onRequote: () => {
                            renderSummaryCard();
                            updatePreview(false);
                        }
                    });
                };

                depBtn.onclick = () => submitDepositFlow(null);

                renderSummaryCard();
                updatePreview(false);
            } catch (err) {
                if (myDepSeq === depositLoadSeq && activeDrawerMode === "deposit") {
                    body.innerHTML = `
                        ${P.renderErrorNoticeHtml(err.message || "Could not cross-check timechain coins")}
                        <button type="button" id="btn-retry-dep-coins" class="btn-primary" style="margin-top:9px;">
                            ↻ RETRY COIN CHECK
                        </button>
                    `;
                    const retryBtn = byId("btn-retry-dep-coins");
                    if (retryBtn) {
                        retryBtn.onclick = () => {
                            P.touchActivity();
                            loadDepositWorkspace();
                        };
                    }
                }
            } finally {
                loadAttemptInFlight = false;
            }
        };

        activeDrawerSyncFn = async () => {
            if (activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;
            if (!initialLoadDone) await loadDepositWorkspace();
        };

        await loadDepositWorkspace();
    }

    // --- 6. DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN (PAY FEE IN sats / PAY FEE IN nah) ---
    function resolveSponsoredWithdrawFeeBig(sq, amtBig) {
        const C = core();
        const maxWdBig = C.parseNonNegBigInt(sq && sq.max_withdraw_nah, C.MAX_NAH_SUPPLY) ?? 0n;
        const maxWdFeeBig = C.parseNonNegBigInt(sq && sq.max_withdraw_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
        const sponsFeeBig = C.parseNonNegBigInt(sq && sq.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
        return (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;
    }

    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "", preferredRail = "", forceOpen = false, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc || toggleCloseDrawerIfOpen("withdraw", forceOpen)) return;
        if (!(await P.ensurePocketStationReady("withdraw")) || !P.getPocketStationInfo()) return;

        const myAddr = acc.address;
        const drawerTitle = prefillDestStation
            ? "⛓️ CROSS-STATION BITCOIN TIMECHAIN PAYOUT"
            : "📤 WITHDRAW TO BITCOIN TIMECHAIN";
        const body = openDrawerShell("withdraw", drawerTitle, true);
        if (!body) return;

        const stInfo = P.getPocketStationInfo();
        const sponsConfigured = (C.parseNonNegBigInt(stInfo.fee_schedule && stInfo.fee_schedule.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n) > 0n;
        const snapBalInit = P.getPocketBalanceBig();
        const minWdBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 1n);
        const DEFAULT_WD_BTN_LABEL = "📤 VERIFY & BROADCAST ON BITCOIN";

        let selectedRail = sponsConfigured ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW";
        const prefUpper = String(preferredRail || "").trim().toUpperCase();
        let userManuallyChoseRail = Boolean(prefUpper === "POCKET_WITHDRAW" || prefUpper === "SPONSORED_WITHDRAW");
        if (prefUpper === "POCKET_WITHDRAW" || (snapBalInit > 0n && snapBalInit < minWdBig)) {
            selectedRail = "POCKET_WITHDRAW";
        } else if (prefUpper === "SPONSORED_WITHDRAW" && sponsConfigured) {
            selectedRail = "SPONSORED_WITHDRAW";
        }

        let activeQuote = null;
        let retryableSignedWd = null;
        const wdState = { submitting: false, justSucceeded: false };

        const isSelfDestination = () => {
            const rEl = byId("wd-recip-input");
            const curR = rEl
                ? extractNormalizedInputAddress(rEl.value, P.getActivePocketStationUrl())
                : String(prefillRecip || myAddr).trim().toLowerCase();
            return !curR || curR === myAddr;
        };

        const computeAmtHeadingText = () => {
            const liveBal = P.getPocketBalanceBig();
            const liveMin = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
            const hint = (selectedRail === "POCKET_WITHDRAW" && liveBal > 0n && liveBal < liveMin && isSelfDestination())
                ? `FULL BALANCE SWEEP (${C.formatNahInt(liveBal)})`
                : `MIN ${C.formatNahInt(liveMin)}`;
            return `AMOUNT IN WHOLE-NUMBER nah (${hint})`;
        };

        const crossStationBannerHtml = prefillDestStation
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11px; padding:7px 10px;">
                🌐 <strong>Cross-Station Timechain Payout:</strong> Recipient is on <strong>${esc(P.formatShopChipLabel(prefillDestStation))}</strong> — settling directly on the Bitcoin timechain to their <span class="inline-code">bc1p</span> address.
               </div>`
            : "";

        const railToggleHtml = sponsConfigured
            ? `
                <div class="cta-grid-2" style="margin-top:0; margin-bottom:8px;">
                    <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⛓️ PAY FEE IN sats
                    </button>
                    <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⚡ PAY FEE IN nah
                    </button>
                </div>
            `
            : "";

        body.innerHTML = `
            ${crossStationBannerHtml}
            <div id="wd-reserve-warn" class="notice-box notice-error" style="display:none; margin:0 0 9px 0; font-size:11px;"></div>
            <div id="wd-inflight-box" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            ${railToggleHtml}
            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION BITCOIN ADDRESS (bc1p...)</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="wd-recip-input" class="sovereign-input" value="${esc(prefillRecip || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-wd-self" class="btn-cream btn-auto" style="padding:0 10px; font-size:10px;">SELF</button>
            </div>
            <div id="wd-recip-badge" class="checksum-box"></div>

            <div id="wd-amt-heading" class="sub-heading" style="margin-bottom:4px;">${esc(computeAmtHeadingText())}</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="26" id="wd-amt-input" class="sovereign-input mono-input-lg" value="${esc(prefillAmt)}" placeholder="Enter whole-number nah" style="flex:1;">
                <button type="button" id="btn-wd-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:10.5px;">MAX</button>
            </div>
            <div id="wd-quote-box" class="quote-box">
                Enter withdrawal amount to calculate Bitcoin timechain settlement details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                ${esc(DEFAULT_WD_BTN_LABEL)}
            </button>
            <div id="wd-result-box" style="display:none; margin-top:9px;"></div>
        `;

        const reserveWarnEl = byId("wd-reserve-warn");
        const inflightBox = byId("wd-inflight-box");
        const amtHeadingEl = byId("wd-amt-heading");
        const btnStd = byId("btn-wd-rail-std");
        const btnSp = byId("btn-wd-rail-spons");
        const recipInp = byId("wd-recip-input");
        const badgeEl = byId("wd-recip-badge");
        const amtInp = byId("wd-amt-input");
        const qBox = byId("wd-quote-box");
        const execBtn = byId("btn-exec-withdraw");
        const resBox = byId("wd-result-box");

        const resetWdBanner = () => {
            retryableSignedWd = null;
            resetDrawerBanner(wdState, resBox, execBtn, DEFAULT_WD_BTN_LABEL);
        };

        const isWithdrawBlockedByLockOrCd = (cdObj = null) => {
            const cd = cdObj || P.getLivePocketCooldowns();
            return Boolean(
                cd.hasPreparedLock ||
                cd.prepExpiredNeedsSync ||
                cd.hasInflightStandardWd ||
                cd.withdrawCdSec > 0
            );
        };

        const syncWdExecDisabled = () => {
            if (!execBtn) return;
            if (wdState.submitting || wdState.justSucceeded || !activeQuote) {
                execBtn.disabled = true;
                return;
            }
            execBtn.disabled = !P.getPocketStationGate().allowWithdraw || !activeQuote.quoteValid || isWithdrawBlockedByLockOrCd();
        };

        const syncWdReserveWarn = () => {
            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();
            const gateNow = P.getPocketStationGate();
            P.setNoticeBox(
                reserveWarnEl,
                (!gateNow.reserveHealthy && gateNow.reason)
                    ? `⚠️ <strong>Station Reserve Alert:</strong> ${esc(gateNow.reason)} — Bitcoin timechain exit verification remains active.`
                    : "",
                true
            );
        };

        const bindInflightRefreshBtn = (btnId) => {
            const rBtn = byId(btnId);
            if (!rBtn) return;
            rBtn.onclick = async () => {
                if (wdState.submitting) return;
                P.touchActivity();
                rBtn.disabled = true;
                rBtn.textContent = "SYNCING...";
                await P.refreshPocketState(false);
                if (activeDrawerMode === "withdraw" && !wdState.submitting) {
                    renderWdInflightStatus();
                    if (!wdState.justSucceeded) refreshWdQuote(false);
                }
            };
        };

        const isPreparedLockStillWaiting = (wid, savedRetryObj = null) => {
            if (!wid) return false;
            if (savedRetryObj) {
                if (Date.now() >= savedRetryObj.expiresAtMs) return false;
                if (P.getLastPocketSyncAt() < savedRetryObj.createdAtMs) return true;
            }
            const afterSnap = P.getWalletStateSnap();
            const pendWds = (afterSnap && afterSnap.pending_withdrawals) || [];
            return pendWds.some((w) => w && w.withdrawal_id === wid && w.status === "PREPARED" && Number(w.expires_in_seconds || 0) > 0);
        };

        const renderWdInflightStatus = () => {
            syncWdReserveWarn();
            if (!inflightBox) return;
            const cd = P.checkExpiredPreparedLock();
            const prepW = cd.prepWithdrawal;
            const inflightW = cd.inflightWithdrawal;
            const needsTick = Boolean(
                (cd.hasPreparedLock && cd.prepExpiresInSec > 0) ||
                cd.withdrawCdSec > 0 ||
                (retryableSignedWd && Date.now() < retryableSignedWd.expiresAtMs)
            );
            syncDrawerCooldownTicker("withdraw", needsTick, renderWdInflightStatus);

            if (retryableSignedWd && !wdState.submitting && !wdState.justSucceeded) {
                const expiredLocal = Date.now() >= retryableSignedWd.expiresAtMs;
                const syncedAfterPrepare = P.getLastPocketSyncAt() >= retryableSignedWd.createdAtMs;
                const missingAfterSync = syncedAfterPrepare && (
                    !prepW ||
                    prepW.withdrawal_id !== retryableSignedWd.signedConf.withdrawal_id ||
                    cd.prepExpiresInSec <= 0
                );
                if (expiredLocal || missingAfterSync) {
                    resetWdBanner();
                }
            }

            if (prepW || (retryableSignedWd && Date.now() < retryableSignedWd.expiresAtMs)) {
                const lockWid = prepW ? prepW.withdrawal_id : retryableSignedWd.signedConf.withdrawal_id;
                const lockAmt = prepW ? prepW.amount_nah : retryableSignedWd.amtBig;
                const localRemSec = retryableSignedWd
                    ? Math.max(0, Math.ceil((retryableSignedWd.expiresAtMs - Date.now()) / 1000))
                    : 0;
                const effRemSec = prepW ? cd.prepExpiresInSec : localRemSec;
                const expTxt = effRemSec > 0
                    ? ` (${effRemSec}s left)`
                    : ` (syncing expired lock...)`;
                const hasRetryReady = Boolean(
                    retryableSignedWd &&
                    retryableSignedWd.signedConf.withdrawal_id === lockWid &&
                    effRemSec > 0
                );
                const subNote = hasRetryReady
                    ? "Your fee-coin signature is ready below — tap 📡 RETRY CONFIRMING WITHDRAWAL below to finish broadcasting, or cancel this lock."
                    : "Cancel this lock first to release your fee coin and avoid a 5-minute expiry cooldown.";

                P.setNoticeBox(
                    inflightBox,
                    `
                        <div style="font-weight:700; margin-bottom:5px;">
                            ⏳ Unfinished Prepared Withdrawal Lock (-${C.formatNahInt(lockAmt)}${esc(expTxt)})
                        </div>
                        <div style="margin-bottom:7px; color:#881337;">
                            ${esc(subNote)}
                        </div>
                        <button type="button" id="btn-wd-drawer-cancel-prep" class="btn-coral" style="padding:7px 11px; font-size:10.5px;">
                            ✕ CANCEL PREPARED LOCK NOW
                        </button>
                    `,
                    true
                );
                const cBtn = byId("btn-wd-drawer-cancel-prep");
                if (cBtn) {
                    cBtn.onclick = async () => {
                        if (wdState.submitting) return;
                        P.touchActivity();
                        const cancelled = await P.cancelPreparedWithdrawal(lockWid, cBtn);
                        if (cancelled) resetWdBanner();
                    };
                }
                syncWdExecDisabled();
                return;
            }

            if (inflightW) {
                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="flex-between" style="margin-bottom:4px;">
                            <strong style="color:#0b4594;">⏳ Previous Withdrawal Confirming (-${C.formatNahInt(inflightW.amount_nah)})</strong>
                            <button type="button" id="btn-wd-refresh-inflight" class="zap-mini-btn">↻ SYNC STATUS</button>
                        </div>
                        <div style="color:#475569;">
                            Waiting to reach 3 Bitcoin confirmations before starting another timechain withdrawal (<a href="https://mempool.space/tx/${esc(inflightW.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">View Tx ↗</a>).
                        </div>
                    `,
                    false
                );
                bindInflightRefreshBtn("btn-wd-refresh-inflight");
                syncWdExecDisabled();
                return;
            }

            if (cd.withdrawCdSec > 0) {
                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="flex-between">
                            <span>⏳ <strong>Withdrawal Cooldown:</strong> ~${cd.withdrawCdSec}s remaining before next broadcast.</span>
                            <button type="button" id="btn-wd-refresh-cd" class="zap-mini-btn">↻ REFRESH</button>
                        </div>
                    `,
                    false
                );
                bindInflightRefreshBtn("btn-wd-refresh-cd");
                syncWdExecDisabled();
                return;
            }

            P.setNoticeBox(inflightBox, "");
            syncWdExecDisabled();
        };

        const syncRailButtons = () => {
            if (btnStd) btnStd.className = selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream";
            if (btnSp && sponsConfigured) {
                btnSp.className = selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
            }
            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();
        };

        const setRail = (r) => {
            if (wdState.submitting || (r === "SPONSORED_WITHDRAW" && !sponsConfigured)) return;
            userManuallyChoseRail = true;
            selectedRail = r;
            syncRailButtons();
            refreshWdQuote(true);
        };
        if (btnStd) btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        if (btnSp && sponsConfigured) btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");

        byId("btn-wd-self").onclick = () => {
            if (wdState.submitting) return;
            recipInp.value = myAddr;
            refreshWdQuote(true);
        };

        const bindWdAmtChip = (btnId, targetBig) => {
            const btn = byId(btnId);
            if (!btn || !targetBig || targetBig <= 0n) return;
            btn.onclick = () => {
                P.touchActivity();
                amtInp.value = targetBig.toLocaleString("en-US");
                refreshWdQuote(true);
            };
        };

        const renderThirdPartyUnderMinHtml = (liveMinWd, amtBig) => (
            `<span style="color:#be123c;">⚠️ Minimum cross-Station Bitcoin timechain payout is <strong>${C.formatNahInt(liveMinWd)}</strong> — to pay <strong>${C.formatNahInt(amtBig)}</strong> directly on Bitcoin without overpaying, send from Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#be123c; font-weight:700; text-decoration:underline;">nahkahmotors.com ↗</a> (or withdraw to <strong>SELF</strong> first).</span>`
        );

        const refreshWdQuote = (clearBanner = false) => {
            if (clearBanner) resetWdBanner();
            if (wdState.submitting || wdState.justSucceeded) return;

            const myWdSeq = ++withdrawQuoteSeq;
            activeQuote = null;
            execBtn.disabled = true;

            const curStation = P.getActivePocketStationUrl();
            const curInfo = P.getPocketStationInfo();

            let evalRes;
            try {
                evalRes = evaluateRecipientAndBadge({
                    rawInputVal: recipInp.value,
                    curStation,
                    curInfo,
                    badgeEl,
                    getPrefixText: (cleanAddr, parsed) => {
                        if (parsed.isUri && parsed.decoded) {
                            const dec = parsed.decoded;
                            recipInp.value = dec.recipient_address;
                            if (dec.amount_nah_big > 0n) amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                            if (dec.preferred_rail === "POCKET_WITHDRAW" || (dec.preferred_rail === "SPONSORED_WITHDRAW" && sponsConfigured)) {
                                selectedRail = dec.preferred_rail;
                                userManuallyChoseRail = true;
                                syncRailButtons();
                            }
                        }
                        return cleanAddr === myAddr ? "✓ Your Bitcoin Wallet Checksum: " : "✓ Destination Checksum: ";
                    }
                });
            } catch (err) {
                renderRecipientChecksumBadge(badgeEl, "", "", "");
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();

            const cleanR = evalRes.cleanAddr;
            const rawR = evalRes.rawAddr;
            const addrErr = evalRes.addrErr;

            if (addrErr) {
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(addrErr)}</span>`;
                return;
            }

            if (!rawR) {
                qBox.innerHTML = "Paste a destination <span class='inline-code'>bc1p</span> address (or tap <strong>SELF</strong>) and enter a whole-number <strong>nah</strong> amount.";
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!amtBig) {
                qBox.innerHTML = "Enter a whole-number <strong>nah</strong> amount (or tap <strong>MAX</strong>) to calculate Bitcoin timechain settlement details.";
                return;
            }

            const liveMinWdPre = P.getPolicyBound(curInfo, "min_l1_withdraw_nah", 1n);
            const hasSnapPre = Boolean(P.getWalletStateSnap());
            const snapBalPre = P.getPocketBalanceBig();
            const isSelfPre = cleanR === myAddr;

            if (amtBig < liveMinWdPre) {
                if (selectedRail === "SPONSORED_WITHDRAW") {
                    if (!isSelfPre) {
                        qBox.innerHTML = renderThirdPartyUnderMinHtml(liveMinWdPre, amtBig);
                    } else if (hasSnapPre && snapBalPre > 0n && snapBalPre < liveMinWdPre) {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Minimum nah-paid withdrawal is <strong>${C.formatNahInt(liveMinWdPre)}</strong> — tap <strong>⛓️ PAY FEE IN sats</strong> above to sweep your full <strong>${C.formatNahInt(snapBalPre)}</strong> balance to your own bc1p address.</span>`;
                    } else {
                        const chipHtml = (!hasSnapPre || snapBalPre >= liveMinWdPre)
                            ? renderSetAmountChipHtml("btn-set-min-wd", liveMinWdPre, "MIN WITHDRAWAL")
                            : "";
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Minimum nah-paid withdrawal on this Station is <strong>${C.formatNahInt(liveMinWdPre)}</strong>.</span>${chipHtml}`;
                        bindWdAmtChip("btn-set-min-wd", liveMinWdPre);
                    }
                    return;
                }

                if (hasSnapPre && !(snapBalPre > 0n && amtBig === snapBalPre)) {
                    if (!isSelfPre) {
                        qBox.innerHTML = renderThirdPartyUnderMinHtml(liveMinWdPre, amtBig);
                    } else if (snapBalPre === 0n) {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Your Pocket balance on this Station is currently <strong>0 nahs</strong>.</span>`;
                    } else if (snapBalPre < liveMinWdPre) {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Minimum partial withdrawal is <strong>${C.formatNahInt(liveMinWdPre)}</strong> — sweep your full <strong>${C.formatNahInt(snapBalPre)}</strong> balance to your own bc1p address instead:</span>${renderSetAmountChipHtml("btn-set-full-sweep-wd", snapBalPre, "FULL BALANCE SWEEP")}`;
                        bindWdAmtChip("btn-set-full-sweep-wd", snapBalPre);
                    } else {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Minimum withdrawal on this Station is <strong>${C.formatNahInt(liveMinWdPre)}</strong>.</span>${renderSetAmountChipHtml("btn-set-min-wd", liveMinWdPre, "MIN WITHDRAWAL")}`;
                        bindWdAmtChip("btn-set-min-wd", liveMinWdPre);
                    }
                    return;
                }
            }

            scheduleDrawerQuote(async () => {
                if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw" || wdState.submitting || wdState.justSucceeded) return;
                try {
                    const liveStation = P.getActivePocketStationUrl();
                    const liveInfo = P.getPocketStationInfo();
                    const q = await P.postStationJson(liveStation, "/station/v1/quote", {
                        rail: selectedRail,
                        sender_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw" || wdState.submitting || wdState.justSucceeded) return;

                    const curBal = P.resolveQuotedPocketBalance(q);
                    const liveMinWd = P.getPolicyBound(liveInfo, "min_l1_withdraw_nah", 1n);
                    const isSelfRecip = cleanR === myAddr;

                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const sq = q.sponsored_withdraw || {};
                        if (!sq.available) {
                            if (!userManuallyChoseRail) {
                                selectedRail = "POCKET_WITHDRAW";
                                syncRailButtons();
                                refreshWdQuote(false);
                                return;
                            }
                            qBox.innerHTML = `<span style="color:#be123c;">⚠️ nah-paid withdrawals are temporarily paused on this Station — switch to <strong>⛓️ PAY FEE IN sats</strong> above.</span>`;
                            return;
                        }
                        const feeNah = resolveSponsoredWithdrawFeeBig(sq, amtBig);
                        const totDebit = amtBig + feeNah;
                        const debitCheck = P.checkPocketDebitFeasibility(curBal, totDebit, liveInfo, "total deducted");
                        const approxKeepOpen = curBal > (debitCheck.minFloorBig + feeNah)
                            ? (curBal - debitCheck.minFloorBig - feeNah)
                            : 0n;
                        const maxWdBig = C.parseNonNegBigInt(sq.max_withdraw_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                        const maxWdFeeBig = C.parseNonNegBigInt(sq.max_withdraw_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                        const isFullSponsSweep = maxWdBig > 0n && (maxWdBig + maxWdFeeBig) === curBal;

                        activeQuote = {
                            ...q,
                            quotedRail: "SPONSORED_WITHDRAW",
                            recipientAddr: cleanR,
                            quotedAmtBig: amtBig,
                            quotedPocketBal: curBal,
                            quoteValid: Boolean(debitCheck.ok),
                            resolvedSponsoredFeeBig: feeNah
                        };

                        let bindSponsKeepBig = 0n;
                        let bindSponsSweepBig = 0n;
                        let sponsWarnHtml = debitCheck.balWarnHtml;

                        if (sponsWarnHtml) {
                            if (maxWdBig >= liveMinWd && maxWdBig < amtBig) {
                                bindSponsSweepBig = maxWdBig;
                                sponsWarnHtml += renderSetAmountChipHtml("btn-set-spons-max-wd", bindSponsSweepBig, isFullSponsSweep ? "FULL SWEEP" : "MAX WITHDRAWABLE");
                            }
                        } else if (!debitCheck.floorOk) {
                            bindSponsKeepBig = (approxKeepOpen >= liveMinWd && approxKeepOpen !== amtBig) ? approxKeepOpen : 0n;
                            bindSponsSweepBig = (maxWdBig >= liveMinWd && maxWdBig !== amtBig && maxWdBig !== bindSponsKeepBig) ? maxWdBig : 0n;
                            sponsWarnHtml = debitCheck.floorWarnHtml + renderSetAmountChipsRowHtml([
                                bindSponsKeepBig > 0n ? { id: "btn-set-keep-open-wd", amtBig: bindSponsKeepBig, suffixLabel: "KEEP POCKET OPEN" } : null,
                                bindSponsSweepBig > 0n ? { id: "btn-set-spons-max-wd", amtBig: bindSponsSweepBig, suffixLabel: isFullSponsSweep ? "FULL SWEEP" : "MAX WITHDRAWABLE" } : null
                            ]);
                        }

                        qBox.innerHTML = `
                            <div class="quote-row"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)}</strong></div>
                            <div class="quote-row"><span>• Station Exit Fee (paid in nah):</span><strong>${C.formatNahInt(feeNah)}</strong></div>
                            <div class="quote-row quote-row-total"><span>• Total Deducted:</span><strong>${C.formatNahInt(totDebit)}</strong></div>
                            ${sponsWarnHtml}
                        `;
                        bindWdAmtChip("btn-set-keep-open-wd", bindSponsKeepBig);
                        bindWdAmtChip("btn-set-spons-max-wd", bindSponsSweepBig);
                        syncWdExecDisabled();
                    } else {
                        const std = q.standard_withdraw || {};
                        const netSats = Number(std.recommended_fee_sats || 0);
                        const stSats = Number(std.station_fee_sats || 0);
                        const totSats = netSats + stSats;
                        const debitCheck = P.checkPocketDebitFeasibility(curBal, amtBig, liveInfo, "withdrawal amount");
                        const tooSmallNonSweep = debitCheck.enough && amtBig < liveMinWd && amtBig !== curBal;
                        const maxKeepOpenBig = curBal > debitCheck.minFloorBig ? (curBal - debitCheck.minFloorBig) : 0n;
                        const highFeeNote = totSats > P.HIGH_MINER_FEE_WARN_SATS
                            ? `<div style="color:#b45309; margin-top:4px;">⚠️ High network fee notice: Network + exit fee is ${totSats.toLocaleString("en-US")} sats.</div>`
                            : "";

                        let warnHtml = debitCheck.balWarnHtml;
                        let bindKeepAmt = 0n;
                        let bindSweepAmt = 0n;

                        if (warnHtml) {
                            if (curBal > 0n && curBal < amtBig && (curBal >= liveMinWd || isSelfRecip)) {
                                bindSweepAmt = curBal;
                                warnHtml += renderSetAmountChipHtml("btn-set-std-sweep-wd", bindSweepAmt, "FULL SWEEP");
                            }
                        } else if (tooSmallNonSweep) {
                            if (isSelfRecip) {
                                bindSweepAmt = curBal > 0n ? curBal : 0n;
                                warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum withdrawal is ${C.formatNahInt(liveMinWd)} (or sweep your full ${C.formatNahInt(curBal)} balance to your own bc1p address).</div>` +
                                    (bindSweepAmt > 0n ? renderSetAmountChipHtml("btn-set-std-sweep-wd", bindSweepAmt, "FULL SWEEP") : "");
                            } else {
                                warnHtml = `<div style="color:#be123c; margin-top:4px;">${renderThirdPartyUnderMinHtml(liveMinWd, amtBig)}</div>`;
                            }
                        } else if (!debitCheck.floorOk) {
                            bindKeepAmt = (maxKeepOpenBig >= liveMinWd && maxKeepOpenBig !== amtBig) ? maxKeepOpenBig : 0n;
                            bindSweepAmt = (curBal > 0n && curBal !== amtBig && curBal !== bindKeepAmt && (curBal >= liveMinWd || isSelfRecip)) ? curBal : 0n;
                            warnHtml = debitCheck.floorWarnHtml + renderSetAmountChipsRowHtml([
                                bindKeepAmt > 0n ? { id: "btn-set-keep-open-wd", amtBig: bindKeepAmt, suffixLabel: "KEEP POCKET OPEN" } : null,
                                bindSweepAmt > 0n ? { id: "btn-set-std-sweep-wd", amtBig: bindSweepAmt, suffixLabel: "FULL SWEEP" } : null
                            ]);
                        }

                        activeQuote = {
                            ...q,
                            quotedRail: "POCKET_WITHDRAW",
                            recipientAddr: cleanR,
                            quotedAmtBig: amtBig,
                            quotedPocketBal: curBal,
                            quotedTotalSats: totSats,
                            quoteValid: Boolean(debitCheck.ok && !tooSmallNonSweep)
                        };

                        qBox.innerHTML = `
                            <div class="quote-row"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)} (0 nah fee)</strong></div>
                            <div class="quote-row"><span>• Network + Exit Fee (paid in sats):</span><strong>${totSats.toLocaleString("en-US")} sats (1-coin est.)</strong></div>
                            <div style="font-size:10.5px; color:#64748b; margin-top:4px;">🛡️ Browser checks the Station's Bitcoin Vault coins and verifies exact Runestone payout amounts before signing.</div>
                            ${highFeeNote}
                            ${warnHtml}
                        `;
                        bindWdAmtChip("btn-set-keep-open-wd", bindKeepAmt);
                        bindWdAmtChip("btn-set-std-sweep-wd", bindSweepAmt);
                        syncWdExecDisabled();
                    }
                } catch (err) {
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw" || wdState.submitting || wdState.justSucceeded) return;
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            });
        };

        activeDrawerSyncFn = (isManual = false) => {
            if (activeDrawerMode !== "withdraw" || wdState.submitting) return;
            renderWdInflightStatus();
            if (wdState.justSucceeded) return;
            if (!isManual && activeQuote) {
                const liveCleanR = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
                const liveAmtBig = C.parseStrictNahAmount(amtInp.value);
                if (
                    activeQuote.quotedRail === selectedRail &&
                    liveCleanR === activeQuote.recipientAddr &&
                    liveAmtBig === activeQuote.quotedAmtBig &&
                    P.getPocketBalanceBig() === activeQuote.quotedPocketBal
                ) {
                    syncWdExecDisabled();
                    return;
                }
            }
            refreshWdQuote(false);
        };

        recipInp.oninput = () => { P.touchActivity(); refreshWdQuote(true); };
        bindNahAmountInput(amtInp, () => refreshWdQuote(true));

        const applyStandardMaxFill = (curBal, destRaw, isThirdParty) => {
            if (isThirdParty) {
                const okExternalSweep = confirm(
                    `Send your entire Pocket balance (${C.formatNahInt(curBal)}) to external address ${destRaw.slice(0, 10)}...${destRaw.slice(-6)}?`
                );
                if (!okExternalSweep) return false;
            }
            amtInp.value = curBal.toLocaleString("en-US");
            refreshWdQuote(true);
            return true;
        };

        byId("btn-wd-max").onclick = async () => {
            if (wdState.submitting) return;
            P.touchActivity();
            resetWdBanner();
            if (!P.getWalletStateSnap() && navigator.onLine) {
                await P.refreshPocketState(false);
            }
            const curBal = P.getPocketBalanceBig() || (
                C.parseNonNegBigInt(activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n
            );
            if (curBal <= 0n) {
                execBtn.disabled = true;
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ Your Pocket balance on this Station is currently 0 nahs.</span>`;
                return;
            }
            const destRaw = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
            const isThirdParty = Boolean(destRaw && destRaw !== myAddr);

            if (selectedRail === "POCKET_WITHDRAW") {
                applyStandardMaxFill(curBal, destRaw, isThirdParty);
            } else {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/quote", {
                        rail: "SPONSORED_WITHDRAW",
                        sender_address: myAddr
                    });
                    const sq = q.sponsored_withdraw || {};
                    const mx = C.parseNonNegBigInt(sq.max_withdraw_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const liveMinWd = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
                    if (mx > 0n) {
                        if (isThirdParty) {
                            const okExternalSweep = confirm(
                                `Send your maximum withdrawable Pocket balance (${C.formatNahInt(mx)}) to external address ${destRaw.slice(0, 10)}...${destRaw.slice(-6)}?`
                            );
                            if (!okExternalSweep) return;
                        }
                        amtInp.value = mx.toLocaleString("en-US");
                        refreshWdQuote(true);
                    } else if (!userManuallyChoseRail && (!isThirdParty || curBal >= liveMinWd)) {
                        selectedRail = "POCKET_WITHDRAW";
                        syncRailButtons();
                        applyStandardMaxFill(curBal, destRaw, isThirdParty);
                    } else if (!sq.available) {
                        execBtn.disabled = true;
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ nah-paid withdrawals are temporarily paused on this Station — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw.</span>`;
                    } else {
                        execBtn.disabled = true;
                        const minFeeBig = C.parseNonNegBigInt(sq.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                        const reqTxt = minFeeBig > 0n
                            ? `${C.formatNahInt(liveMinWd)} + ${C.formatNahInt(minFeeBig)} fee`
                            : C.formatNahInt(liveMinWd);
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Balance (${C.formatNahInt(curBal)}) is below the nah-paid withdrawal minimum (${reqTxt}) — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw your full balance.</span>`;
                    }
                } catch (err) {
                    execBtn.disabled = true;
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message || "Could not calculate max withdrawal")}</span>`;
                }
            }
        };

        const renderWithdrawErrorWithOptionalRetry = (err) => {
            const baseErr = P.renderErrorNoticeHtml((err && err.message) || "Withdrawal failed");
            if (!retryableSignedWd) return baseErr;
            const destShort = `${retryableSignedWd.cleanR.slice(0, 8)}...${retryableSignedWd.cleanR.slice(-6)}`;
            return renderSignedActionRetryCard({
                baseErrHtml: baseErr,
                titleText: `Signed Withdrawal Ready (${C.formatNahInt(retryableSignedWd.amtBig)} -> ${destShort})`,
                primaryBtnId: "btn-retry-confirm-wd",
                primaryBtnClass: "btn-zap",
                primaryBtnLabel: "📡 RETRY CONFIRMING WITHDRAWAL"
            });
        };

        const findRecoveredWdTxid = (wid, fallbackTxid, isSpons, amtBig, cleanR, prevWdIds) => {
            const afterSnap = P.getWalletStateSnap();
            const pendWds = (afterSnap && afterSnap.pending_withdrawals) || [];
            const recentTxs = (afterSnap && afterSnap.recent_transfers) || [];
            if (wid) {
                const hitPend = pendWds.find((w) =>
                    w &&
                    w.withdrawal_id === wid &&
                    w.status !== "PREPARED" &&
                    w.status !== "EVICTED_REVERTED"
                );
                if (hitPend && hitPend.txid) return hitPend.txid;
                const hitRcpt = recentTxs.find((t) => t && String(t.transfer_id || "").trim().toLowerCase() === wid);
                if (hitRcpt && fallbackTxid) return fallbackTxid;
            } else if (isSpons && prevWdIds) {
                const hitSpons = pendWds.find((w) =>
                    w &&
                    !prevWdIds.has(w.withdrawal_id) &&
                    Boolean(w.is_sponsored) &&
                    w.status !== "EVICTED_REVERTED" &&
                    String(w.recipient_address || "").trim().toLowerCase() === cleanR &&
                    (C.parseNonNegBigInt(w.amount_nah, C.MAX_NAH_SUPPLY) === amtBig)
                );
                if (hitSpons && hitSpons.txid) return hitSpons.txid;
            }
            return "";
        };

        const bindRetryConfirmWdButton = () => {
            const retryBtn = byId("btn-retry-confirm-wd");
            if (!retryBtn || !retryableSignedWd) return;
            retryBtn.onclick = () => {
                if (wdState.submitting || !retryableSignedWd) return;
                retryBtn.disabled = true;
                retryBtn.textContent = "📡 CONFIRMING...";
                submitWithdrawConfirmRetry(retryableSignedWd);
            };
        };

        const submitWithdrawConfirmRetry = async (savedRetry) => {
            const liveInfo = P.getPocketStationInfo();
            const liveStation = P.getActivePocketStationUrl();
            if (!savedRetry || !P.isUnlockedFor(myAddr) || !liveInfo || wdState.submitting) return;
            P.touchActivity();
            const gateNow = P.getPocketStationGate();
            if (!checkDrawerSubmitGate(gateNow.allowWithdraw, gateNow.reason, resBox, execBtn)) return;

            const sc = savedRetry.signedConf;
            await runDrawerSubmission({
                mode: "withdraw",
                state: wdState,
                accountAddr: myAddr,
                execBtn,
                busyLabel: "📡 CONFIRMING WITHDRAWAL...",
                defaultBtnLabel: DEFAULT_WD_BTN_LABEL,
                doneBtnLabel: "✓ BROADCASTED ON BITCOIN",
                resBox,
                executeFn: async () => {
                    const finalResp = await P.postSignedPocketAction({
                        path: "/station/v1/pocket/withdraw/confirm",
                        action: "withdraw_conf",
                        parts: [sc.withdrawal_id, sc.txid],
                        payload: {
                            withdrawal_id: sc.withdrawal_id,
                            user_sat_sigs_hex: sc.user_sat_sigs_hex
                        },
                        stationUrl: liveStation,
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        expectedAddress: myAddr
                    });
                    C.markSessionOutpointsSpent(sc.spent_user_outpoints);
                    retryableSignedWd = null;
                    return renderTimechainBroadcastCard({
                        headline: "✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!",
                        detailHtml: `Sent <strong>${C.formatNahInt(savedRetry.amtBig)}</strong> to ${esc(savedRetry.cleanR)}`,
                        txid: finalResp.txid || sc.txid
                    });
                },
                recoverAfterErrorFn: async (err) => {
                    const hitTxid = findRecoveredWdTxid(sc.withdrawal_id, sc.txid, false, savedRetry.amtBig, savedRetry.cleanR, null);
                    if (hitTxid) {
                        C.markSessionOutpointsSpent(sc.spent_user_outpoints);
                        retryableSignedWd = null;
                        return renderTimechainBroadcastCard({
                            headline: "✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!",
                            detailHtml: `Sent <strong>${C.formatNahInt(savedRetry.amtBig)}</strong> to ${esc(savedRetry.cleanR)}`,
                            txid: hitTxid
                        });
                    }
                    if ((err && err.isClientReject) || !isPreparedLockStillWaiting(sc.withdrawal_id, savedRetry)) {
                        retryableSignedWd = null;
                    }
                    return "";
                },
                renderErrorHtmlFn: renderWithdrawErrorWithOptionalRetry,
                onAfterErrorRender: bindRetryConfirmWdButton,
                onAfterSuccessSync: (stillOpen) => {
                    if (stillOpen) renderWdInflightStatus();
                },
                onRequote: () => {
                    renderWdInflightStatus();
                    if (!retryableSignedWd) refreshWdQuote(false);
                }
            });
        };

        execBtn.onclick = async () => {
            const liveInfo = P.getPocketStationInfo();
            const liveStation = P.getActivePocketStationUrl();
            if (!activeQuote || !P.isUnlockedFor(myAddr) || !liveInfo || wdState.submitting) return;
            P.touchActivity();

            if (isWithdrawBlockedByLockOrCd()) {
                renderWdInflightStatus();
                return;
            }

            const liveCleanR = extractNormalizedInputAddress(recipInp.value, liveStation);
            const liveAmtBig = C.parseStrictNahAmount(amtInp.value);
            if (
                activeQuote.quotedRail !== selectedRail ||
                liveCleanR !== activeQuote.recipientAddr ||
                liveAmtBig !== activeQuote.quotedAmtBig
            ) {
                refreshWdQuote(false);
                return;
            }

            const gateNow = P.getPocketStationGate();
            if (!checkDrawerSubmitGate(gateNow.allowWithdraw, gateNow.reason, resBox, execBtn)) return;

            const liveSnap = await ensureSyncedPocketSnapForSubmit(resBox, execBtn);
            if (!liveSnap) return;

            const cleanR = activeQuote.recipientAddr;
            const amtBig = activeQuote.quotedAmtBig;
            const quotedTotalSats = Number(activeQuote.quotedTotalSats || 0);
            const nonce = Number((liveSnap.pocket_sync && liveSnap.pocket_sync.next_auth_nonce) || 1);
            const prevWdIds = new Set(((liveSnap.pending_withdrawals) || []).map((w) => w && w.withdrawal_id).filter(Boolean));
            const sponsAvailNow = Boolean(
                sponsConfigured &&
                activeQuote.sponsored_withdraw &&
                activeQuote.sponsored_withdraw.available
            );

            let preparedWdId = "";
            let preparedTxid = "";
            let selectedFeeOps = [];
            retryableSignedWd = null;

            await runDrawerSubmission({
                mode: "withdraw",
                state: wdState,
                accountAddr: myAddr,
                execBtn,
                busyLabel: "🔐 VERIFYING & SIGNING BITCOIN TX...",
                defaultBtnLabel: DEFAULT_WD_BTN_LABEL,
                doneBtnLabel: "✓ BROADCASTED ON BITCOIN",
                resBox,
                executeFn: async () => {
                    let finalResp;
                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const maxFeeBig = activeQuote.resolvedSponsoredFeeBig ?? resolveSponsoredWithdrawFeeBig(activeQuote.sponsored_withdraw, amtBig);
                        finalResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/sponsored",
                            action: "withdraw_spons",
                            parts: [myAddr, cleanR, amtBig.toString(), maxFeeBig.toString(), String(nonce)],
                            payload: {
                                user_address: myAddr,
                                recipient_address: cleanR,
                                amount_nah: C.toJsonSafeInt(amtBig),
                                max_sponsored_fee_nah: C.toJsonSafeInt(maxFeeBig),
                                auth_nonce: nonce
                            },
                            stationUrl: liveStation,
                            stationPubkeyHex: liveInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                    } else {
                        const coins = await P.fetchPocketL1Coins(false);
                        if ((coins.btc_fee_coins || []).length === 0 && Number(coins.cloud_unverified_fee_coins_count || 0) > 0) {
                            const skippedSats = BigInt(coins.cloud_unverified_fee_sats || 0n).toLocaleString("en-US");
                            const altHint = sponsAvailNow
                                ? "switch to ⚡ PAY FEE IN nah above"
                                : "send a small self-transfer in Cool Wallet at nahkahmotors.com so your BTC change lands on output #1";
                            throw new Error(
                                `This Station cannot verify output #0 of a transaction without an explicit Runestone (${skippedSats} sats skipped) — ${altHint}.`
                            );
                        }
                        const std = activeQuote.standard_withdraw || {};
                        const quotedStationFeeSats = Math.max(0, Math.floor(Number(std.station_fee_sats || 0)));
                        const pick = C.selectFeeCoinsForWithdrawal({
                            recommendedFeeSats: std.recommended_fee_sats,
                            stationFeeSats: quotedStationFeeSats,
                            btcFeeCoins: coins.btc_fee_coins || [],
                            confirmingCoins: coins.confirming_coins || [],
                            lockedBtcFeeCoinsCount: coins.locked_btc_fee_coins_count || 0,
                            lockedBtcFeeSats: coins.locked_btc_fee_sats || 0n,
                            feerateSatVb: std.feerate_sat_vb || 1.5,
                            sponsoredAvailable: sponsAvailNow
                        });
                        if (!pick.ok) throw new Error(pick.reason);

                        const actualTotalSats = pick.feeSats + quotedStationFeeSats;
                        const feeDeltaSats = actualTotalSats - quotedTotalSats;
                        const crossedHighFee = actualTotalSats > P.HIGH_MINER_FEE_WARN_SATS && quotedTotalSats <= P.HIGH_MINER_FEE_WARN_SATS;
                        if (quotedTotalSats > 0 && (feeDeltaSats > WITHDRAW_FEE_JUMP_CONFIRM_SATS || crossedHighFee)) {
                            const coinCnt = pick.selected.length;
                            const okFee = confirm(
                                `Fee Confirmation:\n\n` +
                                `Using ${coinCnt} fee coin${coinCnt > 1 ? "s" : ""} sets total network + exit fee to ${actualTotalSats.toLocaleString("en-US")} sats ` +
                                `(quoted 1-coin estimate was ${quotedTotalSats.toLocaleString("en-US")} sats).\n\n` +
                                `Proceed with ${actualTotalSats.toLocaleString("en-US")} sats fee?`
                            );
                            if (!okFee) {
                                const cancelErr = new Error(
                                    `Withdrawal cancelled — ${actualTotalSats.toLocaleString("en-US")} sats fee across ${coinCnt} fee coin${coinCnt > 1 ? "s" : ""} was not approved.`
                                );
                                cancelErr.userCancelled = true;
                                throw cancelErr;
                            }
                        }

                        const reqOps = pick.selected.map((c) => c.outpoint);
                        selectedFeeOps = reqOps;
                        const prepResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/prepare",
                            action: "withdraw_prep",
                            parts: [myAddr, cleanR, amtBig.toString(), String(pick.feeSats), reqOps.join(","), String(nonce)],
                            payload: {
                                user_address: myAddr,
                                recipient_address: cleanR,
                                amount_nah: C.toJsonSafeInt(amtBig),
                                fee_sats: pick.feeSats,
                                user_sat_outpoints: reqOps,
                                auth_nonce: nonce
                            },
                            stationUrl: liveStation,
                            stationPubkeyHex: liveInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                        preparedWdId = String(prepResp.withdrawal_id || "").trim().toLowerCase();
                        preparedTxid = String(prepResp.txid || "").trim().toLowerCase();

                        let signedConf;
                        try {
                            signedConf = await C.verifyAndSignPreparedWithdrawal({
                                prepResp,
                                userAddress: myAddr,
                                recipientAddress: cleanR,
                                amountNah: amtBig,
                                selectedFeeCoins: pick.selected,
                                vaultAddress: liveInfo.vault_address,
                                expectedMinerFeeSats: pick.feeSats,
                                expectedStationFeeSats: quotedStationFeeSats
                            });
                        } catch (verifyErr) {
                            await P.cancelPreparedWithdrawal(prepResp.withdrawal_id, null).catch(() => {});
                            preparedWdId = "";
                            preparedTxid = "";
                            throw verifyErr;
                        }

                        const prepLockSecs = Math.max(30, Math.floor(Number(
                            (liveInfo.treasury_policy && liveInfo.treasury_policy.prep_lock_seconds) || 120
                        )));
                        const nowMs = Date.now();
                        const expAtMs = nowMs + prepLockSecs * 1000;
                        retryableSignedWd = {
                            signedConf,
                            amtBig,
                            cleanR,
                            createdAtMs: nowMs,
                            expiresAtMs: expAtMs
                        };

                        finalResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/confirm",
                            action: "withdraw_conf",
                            parts: [signedConf.withdrawal_id, signedConf.txid],
                            payload: {
                                withdrawal_id: signedConf.withdrawal_id,
                                user_sat_sigs_hex: signedConf.user_sat_sigs_hex
                            },
                            stationUrl: liveStation,
                            stationPubkeyHex: liveInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                        C.markSessionOutpointsSpent(signedConf.spent_user_outpoints);
                        retryableSignedWd = null;
                    }

                    return renderTimechainBroadcastCard({
                        headline: "✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!",
                        detailHtml: `Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}`,
                        txid: finalResp.txid
                    });
                },
                recoverAfterErrorFn: async (err) => {
                    const hitTxid = findRecoveredWdTxid(
                        preparedWdId,
                        preparedTxid,
                        selectedRail === "SPONSORED_WITHDRAW",
                        amtBig,
                        cleanR,
                        prevWdIds
                    );
                    if (hitTxid) {
                        if (selectedFeeOps.length > 0) {
                            C.markSessionOutpointsSpent(selectedFeeOps);
                        }
                        retryableSignedWd = null;
                        return renderTimechainBroadcastCard({
                            headline: "✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!",
                            detailHtml: `Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}`,
                            txid: hitTxid
                        });
                    }
                    if (retryableSignedWd && ((err && err.isClientReject) || !isPreparedLockStillWaiting(preparedWdId, retryableSignedWd))) {
                        retryableSignedWd = null;
                    }
                    return "";
                },
                renderErrorHtmlFn: renderWithdrawErrorWithOptionalRetry,
                onAfterErrorRender: bindRetryConfirmWdButton,
                onAfterSuccessSync: (stillOpen) => {
                    if (stillOpen) renderWdInflightStatus();
                },
                onRequote: () => {
                    renderWdInflightStatus();
                    if (!retryableSignedWd) refreshWdQuote(false);
                }
            });
        };

        renderWdInflightStatus();
        refreshWdQuote(false);

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box");
    }

    // --- 7. TAB 4: KEYLESS MERCHANT & COMMUNITY REGISTER POS (LIVE POR + 0-CONF -> 1-CONF) ---
    function stopPosPolling() {
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
    }

    function nextPosPollDelay() {
        if (!posActiveSale) return 0;
        return (!posActiveSale.isStatic && posActiveSale.paid) ? POS_IDLE_POLL_MS : POS_POLL_MS;
    }

    function showPosNotice(htmlMsg, isError = true) {
        pocket().setNoticeBox("pos-status-msg", htmlMsg, isError, "always");
    }

    function hidePosNotice() {
        pocket().setNoticeBox("pos-status-msg", "");
    }

    function renderPosWaitingStatusHtml(sale, coldAddr) {
        if (sale && !sale.isStatic && (sale.mempoolSeenTxid || sale.verifiedExitCounts.size > 0)) {
            return `⏳ Payment seen in Bitcoin mempool (0/1 confirmations) — waiting for next block... (<a href="https://mempool.space/address/${esc(coldAddr)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">View on Bitcoin ↗</a>)`;
        }
        const waitLabel = (sale && sale.isStatic)
            ? "🟢 Static Counter QR live — waiting for taps..."
            : "⏳ Waiting for customer tap...";
        return `${waitLabel} (<a href="https://mempool.space/address/${esc(coldAddr)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>)`;
    }

    function renderPosConnectionWarning() {
        const pollSt = byId("pos-poll-status");
        if (!pollSt) return;
        pollSt.style.color = "#b45309";
        pollSt.textContent = !navigator.onLine
            ? "✈️ Offline — reconnect Wi-Fi/5G to resume live payment checks..."
            : "⚠️ Connection interrupted — retrying Station register automatically...";
    }

    function primePosAudioContext() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            if (!posAudioCtx || posAudioCtx.state === "closed") {
                posAudioCtx = new Ctx();
            }
            if (posAudioCtx.state === "suspended") {
                posAudioCtx.resume().catch(() => {});
            }
        } catch (e) {}
    }

    function playPosSuccessTone() {
        try {
            primePosAudioContext();
            if (!posAudioCtx) return;
            const osc = posAudioCtx.createOscillator();
            const gain = posAudioCtx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, posAudioCtx.currentTime);
            osc.frequency.setValueAtTime(880, posAudioCtx.currentTime + 0.09);
            gain.gain.setValueAtTime(0.08, posAudioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, posAudioCtx.currentTime + 0.28);
            osc.connect(gain);
            gain.connect(posAudioCtx.destination);
            osc.start();
            osc.stop(posAudioCtx.currentTime + 0.29);
        } catch (e) {}
    }

    function recordPosSalePayment({
        sale,
        amountBig,
        verb,
        headlineSuffix = "",
        matchCode = "",
        detailHtml,
        singlePaidStatusText,
        clearStaticMempool = false
    }) {
        const amtStr = core().formatNahInt(amountBig);
        sale.tapCount = (sale.tapCount || 0) + 1;
        playPosSuccessTone();

        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        const pollSt = byId("pos-poll-status");

        if (sale.isStatic) {
            if (clearStaticMempool) {
                sale.mempoolSeenTxid = "";
                if (memBanner) memBanner.style.display = "none";
            }
            if (banner) {
                banner.style.display = "block";
                banner.innerHTML = renderPosPaidBannerHtml({
                    headline: `✅ TAP #${sale.tapCount}: +${amtStr} ${verb}${headlineSuffix}!`,
                    matchCode,
                    detailHtml
                });
            }
            if (pollSt) {
                pollSt.style.color = "#059669";
                pollSt.textContent = "🟢 Static Counter QR live — ready for next tap...";
            }
            return;
        }

        sale.paid = true;
        if (memBanner) memBanner.style.display = "none";
        if (banner) {
            banner.style.display = "block";
            banner.innerHTML = renderPosPaidBannerHtml({
                headline: `✅ ${verb} ${amtStr}${headlineSuffix}!`,
                matchCode,
                detailHtml
            });
        }
        if (pollSt) {
            pollSt.style.color = "#059669";
            pollSt.textContent = singlePaidStatusText;
        }
    }

    function getActivePosQrPayload() {
        if (!posActiveSale) return "";
        return posQrFormat === "web" ? posActiveSale.webUri : posActiveSale.rawUri;
    }

    function renderActivePosQrPayload() {
        const P = pocket();
        const btnWeb = byId("btn-pos-mode-web");
        const btnRaw = byId("btn-pos-mode-raw");
        if (!posActiveSale) {
            if (btnWeb) btnWeb.classList.toggle("active", posQrFormat === "web");
            if (btnRaw) btnRaw.classList.toggle("active", posQrFormat === "raw");
            return;
        }
        P.renderQrModeStage({
            format: posQrFormat,
            webBtn: btnWeb,
            rawBtn: btnRaw,
            svgSlot: byId("pos-qr-svg-slot"),
            uriEl: byId("pos-uri-text"),
            rawNahUri: posActiveSale.rawUri,
            webUri: posActiveSale.webUri
        });
    }

    async function loadMerchantPosStation(rawUrl, forceVaultRefresh = false) {
        const C = core();
        const P = pocket();
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const amtInp = byId("pos-amount-input");
        const loadBtn = byId("btn-pos-connect");
        stopPosPolling();
        hidePosNotice();

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
            return false;
        }

        const myPosConnSeq = ++posConnectSeq;
        const reqStartedAtMs = Date.now();
        if (posActiveSale && normUrl !== activePosStationUrl) clearPosSale();
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading Station register & checking live 1-for-1 proof...";
        if (loadBtn) {
            loadBtn.disabled = true;
            loadBtn.textContent = "LOADING...";
        }

        try {
            const bundle = await P.fetchAndVerifyStationBundle(normUrl, Boolean(forceVaultRefresh), reqStartedAtMs);
            if (myPosConnSeq !== posConnectSeq) return false;

            const info = bundle.info;
            const health = bundle.health;
            const coldAddr = P.getStationColdAddress(info);
            if (!C.isValidP2trAddress(coldAddr)) {
                throw new Error("Station has not configured a personal bc1p Cold Wallet address yet.");
            }
            const forbiddenCold = C.getForbiddenRecipientReason(coldAddr, info);
            if (forbiddenCold) {
                throw new Error(`Station has not configured a personal Cold Wallet address yet (${forbiddenCold})`);
            }

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posUrlBinding = bundle.urlBind;
            posReserveHealth = health;
            posColdAddress = coldAddr;
            posLoadedOnce = true;
            if (P.canPersistPosStation() && bundle.urlBind.ok && health.proofsOk && !health.confirmedDeficit) {
                P.writeStorageStr(P.POS_STATION_KEY, normUrl);
            }

            const minTr = P.getPolicyBound(info, "min_transfer_nah", 1n);
            const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
            if (amtInp) amtInp.placeholder = `e.g. 250,000 (min ${C.formatNahInt(minTr)})`;

            const privateNote = bundle.urlBind.privateUnbound ? " • Private/Unbound URL" : "";
            const posFixBtn = P.buildSafeBoundSwitchBtn(normUrl, bundle.urlBind, "data-switch-pos-station", "LOAD BOUND POS URL");

            let headColor = "#be123c";
            let headLine = `🚨 Reserve Alert: ${esc(health.reason)}`;
            if (!bundle.urlBind.ok) {
                headLine = `🛡️ URL Mismatch: ${esc(bundle.urlBind.reason)}`;
            } else if (health.reserveHealthy) {
                headColor = "#059669";
                headLine = `✓ Register Ready • 1-for-1 Verified${esc(privateNote)}`;
            } else if (info.indexer_synced === false) {
                headColor = "#b45309";
                headLine = `⏳ Register Syncing • ${esc(info.status_note || "Catching up with latest Bitcoin timechain block")}${esc(privateNote)}`;
            } else if (health.explorerOfflineOnly) {
                headColor = "#b45309";
                headLine = `⏳ Register Ready • Signed Proof OK (Bitcoin Timechain Explorer Unreachable)${esc(privateNote)}`;
            }

            if (card) {
                card.innerHTML = `
                    <div style="color:${headColor}; font-weight:700; margin-bottom:4px;">
                        ${headLine}
                    </div>
                    ${posFixBtn}
                    <div style="word-break:break-all; font-family:var(--font-mono); font-size:11px;">
                        ❄️ Cold Wallet Target: <strong>${P.formatAddressHighlight(coldAddr)}</strong>
                    </div>
                    <div style="font-size:11px; color:#64748b; margin-top:3px;">
                        Min counter sale: <strong>${C.formatNahInt(minTr)}</strong> • Fee: <strong>${esc(P.formatFeeRatePlain(feePpm))}</strong>
                    </div>
                `;
            }

            await pollPosCounterState(false);
            return true;
        } catch (err) {
            if (myPosConnSeq !== posConnectSeq) return false;
            posStationInfo = null;
            posUrlBinding = null;
            posReserveHealth = null;
            posColdAddress = "";
            if (card) card.innerHTML = `<span style="color:#be123c;">❌ ${esc(err.message || "Could not load Station POS")}</span>`;
            return false;
        } finally {
            if (myPosConnSeq === posConnectSeq && loadBtn) {
                loadBtn.disabled = false;
                loadBtn.textContent = "LOAD POS";
            }
        }
    }

    async function pollPosCounterState(scheduleNext = true) {
        if (!posStationInfo || !posColdAddress) return;
        if (posPollInFlight) {
            const delay = nextPosPollDelay();
            if (scheduleNext && delay > 0 && !posPollTimer && !document.hidden) {
                posPollTimer = setTimeout(() => pollPosCounterState(true), delay);
            }
            return;
        }

        const C = core();
        const P = pocket();
        const pollUrl = activePosStationUrl;
        const pollCold = posColdAddress;
        const pollPubkey = posStationInfo.station_pubkey_hex;
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const pollReqStartMs = Date.now();
            const st = await P.fetchStationJson(pollUrl, `/station/v1/state/${encodeURIComponent(pollCold)}`);
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) {
                return;
            }

            if (st && st.is_cold_register === false) {
                posSaleSeq++;
                posActiveSale = null;
                posStationInfo = null;
                posReserveHealth = null;
                posColdAddress = "";
                const qrBox = byId("pos-qr-display-box");
                if (qrBox) qrBox.style.display = "none";
                const regCard = byId("pos-register-card");
                if (regCard) {
                    regCard.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Station Cold Wallet address changed — tap LOAD POS above to refresh.</span>`;
                }
                showPosNotice("⚠️ This Station's Cold Wallet address was updated on the server — tap <strong>LOAD POS</strong> above before ringing up the next sale.");
                return;
            }

            const posProof = await P.verifyPosStateProof({
                stationInfo: posStationInfo,
                urlBind: posUrlBinding,
                coldAddress: pollCold,
                stateSnap: st,
                requestStartedAtMs: pollReqStartMs,
                nonBlockingVaultRefresh: true
            });
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) {
                return;
            }
            posReserveHealth = posProof.health;

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart) {
                const pollSt = byId("pos-poll-status");
                if (!posProof.allowCounterTap) {
                    showPosNotice(`🚨 <strong>Reserve Safety Alert:</strong> ${esc(posProof.reason)} — local Pocket taps are paused until 1-for-1 Vault backing is restored.`);
                    if (pollSt && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        pollSt.style.color = "#be123c";
                        pollSt.textContent = "🚨 Reserve proof / Vault deficit alert — local Pocket taps paused.";
                    }
                } else if (posActiveSale.pollFailures > 0 || posActiveSale.hadReserveAlert) {
                    posActiveSale.pollFailures = 0;
                    if (posActiveSale.hadReserveAlert) {
                        posActiveSale.hadReserveAlert = false;
                        hidePosNotice();
                    }
                    if (pollSt && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        const hasMempoolWait = !posActiveSale.isStatic && (posActiveSale.mempoolSeenTxid || posActiveSale.verifiedExitCounts.size > 0);
                        pollSt.style.color = hasMempoolWait
                            ? "#b45309"
                            : ((posActiveSale.isStatic && posActiveSale.tapCount > 0) ? "#059669" : "#0b4594");
                        pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, pollCold);
                    }
                }
                if (!posProof.allowCounterTap) {
                    posActiveSale.hadReserveAlert = true;
                }
            }

            const allRecent = Array.isArray(st.recent_transfers) ? st.recent_transfers : [];
            const incoming = allRecent.filter(
                (tx) => tx && String(tx.recipient_address || "").toLowerCase() === pollCold
            );

            await renderPosRecentReceipts(incoming, pollPubkey);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                posActiveSale.pollCount = (posActiveSale.pollCount || 0) + 1;
                const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
                let sawNewExitReceipt = false;

                if (posProof.allowCounterTap) {
                    const orderedNew = incoming.slice().reverse();
                    for (const tx of orderedNew) {
                        if (!tx || !tx.transfer_id || posActiveSale.baselineIds.has(tx.transfer_id)) continue;
                        const txTs = Number(tx.created_at || 0);
                        if (posActiveSale.serverFloorTs > 0 && txTs > 0 && txTs < posActiveSale.serverFloorTs) {
                            posActiveSale.baselineIds.add(tx.transfer_id);
                            continue;
                        }
                        const txAmtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                        const amtMatches = posActiveSale.isStatic ? (txAmtBig >= minTr) : (txAmtBig === posActiveSale.amountBig);
                        if (!amtMatches) {
                            posActiveSale.baselineIds.add(tx.transfer_id);
                            continue;
                        }

                        const sigOk = await C.verifyPaymentReceipt(tx, pollPubkey);
                        if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                            continue;
                        }

                        const rail = String(tx.rail || "").trim().toUpperCase();
                        const matchCode = C.formatReceiptMatchCode(tx.transfer_id);
                        const proofUrl = P.buildReceiptProofUrl(pollUrl, tx.transfer_id);
                        const proofLink = proofUrl
                            ? ` • <a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">Receipt ↗</a>`
                            : "";

                        if (rail === "POCKET_TO_POCKET") {
                            posActiveSale.baselineIds.add(tx.transfer_id);
                            const payerDetail = posActiveSale.isStatic
                                ? `Signed Receipt Verified • Payer: ${P.shortAddress(tx.sender_address)} • ${esc(P.formatLocalTime(tx.created_at))}${proofLink}`
                                : `Signed Receipt Verified • Payer: ${P.shortAddress(tx.sender_address)}${proofLink}`;
                            recordPosSalePayment({
                                sale: posActiveSale,
                                amountBig: txAmtBig,
                                verb: "PAID",
                                matchCode,
                                detailHtml: payerDetail,
                                singlePaidStatusText: "✓ Instant Pocket payment settled & queued for Cold Wallet sweep."
                            });
                            if (!posActiveSale.isStatic) break;
                        } else if (rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") {
                            posActiveSale.baselineIds.add(tx.transfer_id);
                            const amtKey = txAmtBig.toString();
                            posActiveSale.verifiedExitCounts.set(amtKey, (posActiveSale.verifiedExitCounts.get(amtKey) || 0) + 1);
                            const codeQueue = posActiveSale.exitMatchCodesByAmt.get(amtKey) || [];
                            codeQueue.push(matchCode);
                            posActiveSale.exitMatchCodesByAmt.set(amtKey, codeQueue);
                            sawNewExitReceipt = true;

                            const memBanner = byId("pos-mempool-banner");
                            if (memBanner && (posActiveSale.isStatic || !posActiveSale.mempoolSeenTxid)) {
                                memBanner.style.display = "block";
                                memBanner.innerHTML = renderPosMempoolBannerHtml({
                                    headline: `⏳ BITCOIN TIMECHAIN PAYOUT BROADCAST (0 CONFS • ${matchCode})`,
                                    bodyHtml: `Buyer broadcast <strong>${C.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain — auto-upgrades to green once confirmed (<a href="https://mempool.space/address/${esc(pollCold)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>).`
                                });
                            }
                            if (!posActiveSale.isStatic) {
                                const pollSt = byId("pos-poll-status");
                                if (pollSt) {
                                    pollSt.style.color = "#b45309";
                                    pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, pollCold);
                                }
                            }
                        }
                    }
                }

                if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && pollUrl === activePosStationUrl && (posActiveSale.isStatic || !posActiveSale.paid)) {
                    if (allRecent.length >= 40) {
                        let minWindowTs = Infinity;
                        for (const r of allRecent) {
                            const rTs = Number((r && r.created_at) || 0);
                            if (rTs > 0 && rTs < minWindowTs) minWindowTs = rTs;
                        }
                        if (Number.isFinite(minWindowTs) && minWindowTs > posActiveSale.serverFloorTs) {
                            posActiveSale.serverFloorTs = minWindowTs;
                        }
                    }
                    if (posActiveSale.baselineIds.size > 400) {
                        const keep = new Set(Array.from(posActiveSale.baselineIds).slice(-200));
                        for (const r of allRecent) {
                            if (r && r.transfer_id) keep.add(r.transfer_id);
                        }
                        posActiveSale.baselineIds = keep;
                    }
                }

                const activeVerifiedExitAmts = [];
                for (const [amtKey, cnt] of posActiveSale.verifiedExitCounts.entries()) {
                    if (cnt > 0) activeVerifiedExitAmts.push(amtKey);
                }

                if ((posActiveSale.isStatic || !posActiveSale.paid) &&
                    (sawNewExitReceipt || posActiveSale.pollCount === 1 || posActiveSale.pollCount % 3 === 0)) {
                    const cleanVault = String(posStationInfo.vault_address || "").trim().toLowerCase();
                    const hit = await C.detectColdAddressMempoolNah({
                        coldAddress: pollCold,
                        vaultAddress: cleanVault,
                        exactAmountNah: posActiveSale.isStatic ? 0n : posActiveSale.amountBig,
                        minAmountNah: posActiveSale.isStatic ? minTr : posActiveSale.amountBig,
                        baseline: posActiveSale.coldBaseline,
                        watchedMempoolTxids: posActiveSale.watchedMempoolTxids,
                        paidTxids: posActiveSale.paidL1Txids,
                        verifiedVaultExitAmounts: activeVerifiedExitAmts
                    });
                    if (hit && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && pollUrl === activePosStationUrl && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        const isFromThisVault = Boolean(hit.fromVault);
                        const hitAmtKey = hit.amountNahBig.toString();

                        if (hit.confirmed) {
                            posActiveSale.paidL1Txids.add(hit.txid);
                            posActiveSale.watchedMempoolTxids.delete(hit.txid);
                            if (posActiveSale.mempoolSeenTxid === hit.txid) {
                                posActiveSale.mempoolSeenTxid = "";
                            }

                            let confirmedCode = posActiveSale.matchCodeByTxid.get(hit.txid) || "";
                            posActiveSale.matchCodeByTxid.delete(hit.txid);

                            if (isFromThisVault) {
                                if (!confirmedCode) {
                                    const q = posActiveSale.exitMatchCodesByAmt.get(hitAmtKey);
                                    if (q && q.length > 0) {
                                        confirmedCode = q.shift();
                                        if (q.length === 0) posActiveSale.exitMatchCodesByAmt.delete(hitAmtKey);
                                    }
                                }
                                const prevCnt = posActiveSale.verifiedExitCounts.get(hitAmtKey) || 0;
                                if (prevCnt <= 1) {
                                    posActiveSale.verifiedExitCounts.delete(hitAmtKey);
                                    posActiveSale.exitMatchCodesByAmt.delete(hitAmtKey);
                                } else {
                                    posActiveSale.verifiedExitCounts.set(hitAmtKey, prevCnt - 1);
                                }
                            }

                            const cpLow = String(hit.counterparty || "").trim().toLowerCase();
                            const payerTxt = cpLow
                                ? (cpLow === cleanVault ? " • Via Station Vault Payout" : ` • Payer: ${P.shortAddress(cpLow)}`)
                                : "";
                            const blkTxt = Number(hit.blockHeight || 0) > 0 ? `Block #${Number(hit.blockHeight).toLocaleString("en-US")}` : "Confirmed";
                            const clearStaticMempool = Boolean(
                                posActiveSale.verifiedExitCounts.size === 0 &&
                                posActiveSale.watchedMempoolTxids.size === 0
                            );

                            recordPosSalePayment({
                                sale: posActiveSale,
                                amountBig: hit.amountNahBig,
                                verb: "CONFIRMED",
                                headlineSuffix: " ON BITCOIN",
                                matchCode: confirmedCode,
                                detailHtml: `${esc(blkTxt)}${payerTxt} • <a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">View Tx ↗</a>`,
                                singlePaidStatusText: `✓ Direct Bitcoin timechain payment confirmed (${blkTxt}).`,
                                clearStaticMempool
                            });
                        } else {
                            posActiveSale.watchedMempoolTxids.add(hit.txid);
                            posActiveSale.mempoolSeenTxid = hit.txid;

                            if (isFromThisVault && !posActiveSale.matchCodeByTxid.has(hit.txid)) {
                                const q = posActiveSale.exitMatchCodesByAmt.get(hitAmtKey);
                                if (q && q.length > 0) {
                                    posActiveSale.matchCodeByTxid.set(hit.txid, q.shift());
                                    if (q.length === 0) posActiveSale.exitMatchCodesByAmt.delete(hitAmtKey);
                                }
                            }
                            const boundCode = posActiveSale.matchCodeByTxid.get(hit.txid) || "";
                            const codeSuffix = boundCode ? ` • ${boundCode}` : "";

                            const memBanner = byId("pos-mempool-banner");
                            if (memBanner) {
                                memBanner.style.display = "block";
                                memBanner.innerHTML = renderPosMempoolBannerHtml({
                                    headline: `⏳ BITCOIN TIMECHAIN MEMPOOL DETECTED (0 CONFS${codeSuffix})`,
                                    bodyHtml: `Buyer broadcast <strong>${C.formatNahInt(hit.amountNahBig)}</strong> on the Bitcoin timechain — auto-upgrades to green once confirmed (<a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Mempool Tx ↗</a>).`
                                });
                            }
                            if (!posActiveSale.isStatic && posProof.allowCounterTap) {
                                const pollSt = byId("pos-poll-status");
                                if (pollSt) {
                                    pollSt.style.color = "#b45309";
                                    pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, pollCold);
                                }
                            }
                        }
                    }
                }
            }
        } catch (err) {
            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                posActiveSale.pollFailures = (posActiveSale.pollFailures || 0) + 1;
                if (posActiveSale.pollFailures >= 2 || !navigator.onLine) {
                    renderPosConnectionWarning();
                }
            }
        } finally {
            posPollInFlight = false;
        }

        const nextDelay = nextPosPollDelay();
        if (scheduleNext && nextDelay > 0 && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && !document.hidden) {
            const merchPane = byId("tab-merchant");
            if (merchPane && merchPane.classList.contains("active")) {
                posPollTimer = setTimeout(() => pollPosCounterState(true), nextDelay);
            }
        }
    }

    async function renderPosRecentReceipts(incomingList, stationPubkeyHex) {
        const C = core();
        const P = pocket();
        const el = byId("pos-recent-list");
        if (!el) return;
        if (!incomingList.length) {
            el.innerHTML = `No payments recorded yet for ${P.shortAddress(posColdAddress)}.`;
            return;
        }
        const rows = [];
        for (const tx of incomingList.slice(0, 12)) {
            const ok = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            const isInstantPocket = String(tx.rail || "").trim().toUpperCase() === "POCKET_TO_POCKET";
            const railBadge = isInstantPocket
                ? `<span style="color:#059669; font-size:10.5px; font-weight:700; margin-left:4px;">⚡ INSTANT</span>`
                : `<span style="background:#fff7ed; color:#9a3412; border:1px solid #f4a261; border-radius:4px; padding:1px 5px; font-size:9.5px; font-weight:700; margin-left:4px;">⛓️ TIMECHAIN (CHECK CONFS)</span>`;

            rows.push(`
                <div class="receipt-row flex-between" style="gap:8px;">
                    <div>
                        <strong style="font-family:var(--font-mono); color:${isInstantPocket ? "#059669" : "#9a3412"};">+${C.formatNahInt(tx.amount_nah)}</strong>
                        ${P.renderReceiptCodeAndProofHtml(tx, activePosStationUrl, ok)}
                        ${railBadge}
                        <div style="font-size:10.5px; color:#64748b; margin-top:2px;">From: ${P.shortAddress(tx.sender_address)}</div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${esc(P.formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        el.innerHTML = rows.join("");
    }

    async function launchPosQrSession(isStaticMode = false) {
        const C = core();
        const P = pocket();
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        hidePosNotice();
        primePosAudioContext();

        const needsFreshLoad = !posStationInfo || !posColdAddress || (posReserveHealth && (!posReserveHealth.proofsOk || posReserveHealth.confirmedDeficit));
        if (needsFreshLoad) {
            const ok = await loadMerchantPosStation(undefined, true);
            if (!ok) {
                showPosNotice("⚠️ Could not load your Station register — verify the Station HTTPS URL above and tap <strong>LOAD POS</strong>.");
                return;
            }
        }
        if (posUrlBinding && !posUrlBinding.ok) {
            const fixBtn = P.buildSafeBoundSwitchBtn(activePosStationUrl, posUrlBinding, "data-switch-pos-station", "LOAD BOUND POS URL");
            showPosNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${esc(posUrlBinding.reason)}. Load the bound Station HTTPS URL before displaying a live payment QR.${fixBtn}`);
            return;
        }
        if (posReserveHealth && (!posReserveHealth.proofsOk || posReserveHealth.confirmedDeficit)) {
            showPosNotice(`🚨 <strong>Reserve Safety Gate:</strong> ${esc(posReserveHealth.reason)} — restore 1-for-1 Vault backing and tap <strong>LOAD POS</strong> before ringing up counter taps.`);
            return;
        }

        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const maxPay = P.getPolicyBound(posStationInfo, "max_payment_nahs", C.MAX_NAH_SUPPLY);

        let amtBig = 0n;
        if (!isStaticMode) {
            const parsed = C.parseStrictNahAmount(amtInp ? amtInp.value : "");
            if (!parsed || parsed < minTr) {
                showPosNotice(`⚠️ Enter a whole-number sale price of at least <strong>${C.formatNahInt(minTr)}</strong> (or tap <strong>🪧 STATIC COUNTER QR</strong> to let buyers enter the amount).`);
                if (amtInp) amtInp.focus();
                return;
            }
            if (parsed > maxPay) {
                showPosNotice(`⚠️ Sale price exceeds this Station's single-tap limit (<strong>${C.formatNahInt(maxPay)}</strong>).`);
                if (amtInp) amtInp.focus();
                return;
            }
            amtBig = parsed;
        } else if (amtInp) {
            amtInp.value = "";
        }

        stopPosPolling();
        const mySaleSeq = ++posSaleSeq;
        const memo = C.truncateUtf8Str(String((memoInp && memoInp.value) || "").trim(), 60);
        const snapReqStartMs = Date.now();

        let snap;
        let coldBaseline;
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ LOCKING BASELINE...";
            [snap, coldBaseline] = await Promise.all([
                P.fetchStationJson(activePosStationUrl, `/station/v1/state/${encodeURIComponent(posColdAddress)}`),
                C.snapshotColdAddressBaseline(posColdAddress)
            ]);
        } catch (err) {
            showPosNotice(`⚠️ Cannot generate a live Payment QR while offline or unable to reach <strong>${esc(activePosStationUrl)}</strong> — check Wi-Fi/5G and try again.`);
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (mySaleSeq !== posSaleSeq) return;

        if (snap && snap.is_cold_register === false) {
            posStationInfo = null;
            posReserveHealth = null;
            posColdAddress = "";
            showPosNotice("⚠️ This Station's Cold Wallet address was updated on the server — tap <strong>LOAD POS</strong> above to load the new register address.");
            return;
        }

        const livePosProof = await P.verifyPosStateProof({
            stationInfo: posStationInfo,
            urlBind: posUrlBinding,
            coldAddress: posColdAddress,
            stateSnap: snap,
            requestStartedAtMs: snapReqStartMs,
            nonBlockingVaultRefresh: false
        });
        if (mySaleSeq !== posSaleSeq) return;
        posReserveHealth = livePosProof.health;
        if (!livePosProof.allowCounterTap) {
            showPosNotice(`🚨 <strong>Reserve Safety Gate:</strong> ${esc(livePosProof.reason)} — restore 1-for-1 Vault backing before displaying a counter QR.`);
            return;
        }

        const baselineIds = new Set();
        (snap.recent_transfers || []).forEach((tx) => {
            if (tx && tx.transfer_id) baselineIds.add(tx.transfer_id);
        });
        const serverFloorTs = Math.max(0, Number(snap.server_unix_time || 0) - 1);

        await renderPosRecentReceipts(
            (snap.recent_transfers || []).filter((tx) => tx && String(tx.recipient_address || "").toLowerCase() === posColdAddress),
            posStationInfo.station_pubkey_hex
        );

        const rawUri = C.encodeNahPaymentUri({
            recipientAddress: posColdAddress,
            amountNah: isStaticMode ? 0n : amtBig,
            stationUrl: activePosStationUrl,
            memo
        });
        const webUri = C.encodeNahWebQrUrl(rawUri);

        posActiveSale = {
            saleSeq: mySaleSeq,
            isStatic: Boolean(isStaticMode),
            amountBig: amtBig,
            memo,
            rawUri,
            webUri,
            baselineIds,
            coldBaseline,
            watchedMempoolTxids: new Set(),
            paidL1Txids: new Set(),
            verifiedExitCounts: new Map(),
            exitMatchCodesByAmt: new Map(),
            matchCodeByTxid: new Map(),
            serverFloorTs,
            paid: false,
            tapCount: 0,
            mempoolSeenTxid: "",
            pollCount: 0,
            pollFailures: 0,
            hadReserveAlert: false
        };

        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        const head = byId("pos-sale-headline");
        const pollSt = byId("pos-poll-status");

        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (head) {
            head.textContent = isStaticMode
                ? (`🪧 STATIC COUNTER QR` + (memo ? ` • ${memo}` : ` • Buyer enters nah`))
                : (`💎 ${C.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : ""));
        }
        renderActivePosQrPayload();
        if (pollSt) {
            pollSt.style.color = "#0b4594";
            pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, posColdAddress);
        }
        if (qrBox) {
            qrBox.style.display = "block";
            P.scrollElementIntoViewSmooth(qrBox);
        }

        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        posSaleSeq++;
        stopPosPolling();
        hidePosNotice();
        posActiveSale = null;
        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (qrBox) qrBox.style.display = "none";
        if (amtInp) amtInp.value = "";
        if (memoInp) memoInp.value = "";
    }

    function onMerchantTabActivated() {
        if (!window.NahPayCore || !window.NahPayPocket) return;
        if (!posLoadedOnce && navigator.onLine) {
            loadMerchantPosStation(activePosStationUrl);
        } else if (posActiveSale && !posPollTimer) {
            pollPosCounterState(true);
        }
    }

    // --- 8. DEEP-LINK INSPECTOR, SYNCHRONOUS TAB ROUTER & BOOT ---
    function bindTabNavigationSync() {
        for (const [paneId, btnId] of Object.entries(TAB_BUTTON_MAP)) {
            const btn = byId(btnId);
            if (btn) {
                btn.onclick = (ev) => {
                    ev.preventDefault();
                    openPayTab(paneId);
                };
            }
        }
        document.querySelectorAll("[data-open-tab]").forEach((el) => {
            if (el.classList.contains("tab-btn")) return;
            el.onclick = (ev) => {
                ev.preventDefault();
                const target = el.getAttribute("data-open-tab");
                if (target) setTimeout(() => openPayTab(target), 65);
            };
        });
    }

    function inspectIncomingDeepLink() {
        const C = core();
        const P = pocket();
        let rawCandidate = "";
        let isExplicit = false;
        try {
            const rawHash = String(window.location.hash || "");
            if (rawHash.length > 1) {
                const hashBody = rawHash.slice(1).trim();
                if (PAYMENT_HASH_PREFIX_RE.test(hashBody)) {
                    rawCandidate = C.unwrapNahPaymentInput(rawHash) || hashBody;
                    isExplicit = true;
                }
            }
            if (!isExplicit) {
                const sp = new URLSearchParams(window.location.search || "");
                for (const key of ["uri", "qr", "nah"]) {
                    if (sp.has(key)) {
                        const val = String(sp.get(key) || "").trim();
                        rawCandidate = C.unwrapNahPaymentInput(val) || val;
                        isExplicit = true;
                        break;
                    }
                }
            }
        } catch (e) {
            return { uri: "", error: "" };
        }
        if (!isExplicit) return { uri: "", error: "" };
        if (!rawCandidate) {
            return { uri: "", error: "Payment link is empty — ask the sender for a valid bc1p... #nah: link." };
        }
        try {
            const dec = C.decodeNahPaymentUri(rawCandidate, P.getActivePocketStationUrl(), true);
            return { uri: dec.nah_uri, error: "" };
        } catch (err) {
            return { uri: "", error: (err && err.message) || "Invalid #nah: payment link." };
        }
    }

    function handleIncomingDeepLink() {
        const dl = inspectIncomingDeepLink();
        const C = core();
        const P = pocket();
        if (dl.error) {
            P.setPendingDeepLinkUri("");
            P.clearAddressBarDeepLink();
            openPayTab("tab-pocket");
            P.showPocketNotice(`⚠️ <strong>Invalid Zap / Payment Link:</strong> ${esc(dl.error)}`, true);
            return;
        }
        if (!dl.uri) return;
        openPayTab("tab-pocket");
        if (P.getUnlockedAccount() && C.isSessionUnlocked()) {
            if (P.isColdRegisterUnlocked()) {
                P.setPendingDeepLinkUri(dl.uri);
                P.renderPendingDeepLinkNotice(true);
                return;
            }
            if (P.isPocketActionBusy()) {
                P.setPendingDeepLinkUri(dl.uri);
                P.showPocketNotice("⏳ Queued payment link — opening automatically once your current transaction finishes...", false);
                return;
            }
            if (!navigator.onLine || !P.getWalletStateSnap()) {
                P.setPendingDeepLinkUri(dl.uri);
                P.renderPendingDeepLinkNotice(true);
                if (navigator.onLine) P.refreshPocketState(false).catch(() => {});
                return;
            }
            P.setPendingDeepLinkUri("");
            P.clearAddressBarDeepLink();
            P.hidePocketNotice();
            routeDecodedUriOrSend(dl.uri, true);
        } else {
            P.setPendingDeepLinkUri(dl.uri);
            P.renderPendingDeepLinkNotice(true);
        }
    }

    function bindEvents() {
        const C = core();
        const P = pocket();

        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, closePocketDrawer);
        window.addEventListener(P.EVT_UNLOCK_DEEPLINK, (e) => {
            if (e && e.detail && e.detail.uri) {
                openPayTab("tab-pocket");
                routeDecodedUriOrSend(e.detail.uri, true);
            }
        });
        window.addEventListener(P.EVT_WITHDRAW_LOCK_CLEARED, () => {
            if ((activeDrawerMode === "withdraw" || activeDrawerMode === "send") && typeof activeDrawerSyncFn === "function") {
                Promise.resolve(activeDrawerSyncFn(false)).catch(() => {});
            }
        });

        const DATA_ACTION_HANDLERS = [
            ["[data-open-tab]", (el) => {
                const target = el.getAttribute("data-open-tab");
                if (!target) return;
                if (el.classList.contains("tab-btn")) openPayTab(target);
                else setTimeout(() => openPayTab(target), 65);
            }],
            ["[data-copy-text]", (el) => P.copyTextWithFeedback(el.getAttribute("data-copy-text") || "", el, "✓ COPIED!")],
            ["[data-retry-deeplink]", () => {
                P.touchActivity();
                P.retryPendingDeepLinkNow();
            }],
            ["[data-dismiss-deeplink]", () => {
                P.setPendingDeepLinkUri("");
                P.clearAddressBarDeepLink();
                P.hidePocketNotice();
            }],
            ["[data-remove-shop]", (el) => P.removeSavedShop(el.getAttribute("data-remove-shop"))],
            ["[data-switch-station]", (el) => {
                const url = el.getAttribute("data-switch-station");
                if (url) P.connectPocketStation(url, false, true);
            }],
            ["[data-switch-pos-station]", (el) => {
                const posUrl = el.getAttribute("data-switch-pos-station");
                if (posUrl) loadMerchantPosStation(posUrl, true);
            }],
            ["[data-open-deposit]", () => openDepositDrawer()],
            ["[data-open-recv]", () => openReceiveQrDrawer()],
            ["[data-zap-addr]", (el) => {
                const zapTarget = el.getAttribute("data-zap-addr");
                if (zapTarget && P.getUnlockedAccount()) openSendDrawer(zapTarget, true, true);
            }],
            ["[data-name-peer]", (el) => {
                const peerAddr = String(el.getAttribute("data-name-peer") || "").trim().toLowerCase();
                const existingPeer = P.findSavedPeer(peerAddr);
                const addrInp = byId("zap-peer-addr-input");
                const nameInp = byId("zap-peer-name-input");
                if (addrInp) {
                    addrInp.value = peerAddr;
                    addrInp.dataset.stationUrl = (existingPeer && existingPeer.stationUrl) || "";
                    addrInp.dataset.stationBoundAddr = peerAddr;
                }
                if (nameInp) {
                    nameInp.value = (existingPeer && existingPeer.handle) || "";
                    P.scrollElementIntoViewSmooth(nameInp);
                    nameInp.focus();
                }
            }],
            ["[data-remove-peer]", (el) => P.removeSavedZapPeer(el.getAttribute("data-remove-peer"))]
        ];

        document.addEventListener("click", (e) => {
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            for (const [selector, handler] of DATA_ACTION_HANDLERS) {
                const hit = targetEl.closest(selector);
                if (hit) {
                    if (hit.tagName !== "A") e.preventDefault();
                    handler(hit);
                    return;
                }
            }
        });

        window.addEventListener("hashchange", handleIncomingDeepLink);

        window.addEventListener("pageshow", (e) => {
            if (e.persisted) {
                if (P.getUnlockedAccount() && !C.isSessionUnlocked()) {
                    P.lockPocketSession(true);
                } else if (!P.getUnlockedAccount()) {
                    P.clearSensitiveInputs();
                }
            }
        });

        const bindCopyBox = (btnId, boxId, copiedMsg) => {
            const btn = byId(btnId);
            if (!btn) return;
            btn.onclick = () => {
                const box = byId(boxId);
                if (box) P.copyTextWithFeedback(box.textContent || "", btn, copiedMsg);
            };
        };
        bindCopyBox("btn-copy-llm-prompt", "llm-copilot-prompt", "✓ PROMPT COPIED!");
        bindCopyBox("btn-copy-env-community", "env-preset-community", "✓ ZAP HUB PRESET COPIED!");
        bindCopyBox("btn-copy-env-retail", "env-preset-retail", "✓ RETAIL PRESET COPIED!");

        const chipsBox = byId("pay-import-chips");
        if (chipsBox) {
            ["copy", "cut", "contextmenu"].forEach((evtName) => {
                chipsBox.addEventListener(evtName, (ev) => ev.preventDefault());
            });
        }

        window.addEventListener("online", () => {
            P.updateAirgapBar();
            P.maskImportChips();
            if (!P.getPocketStationInfo()) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            } else if (P.getUnlockedAccount() && !P.isPocketActionBusy()) {
                P.refreshPocketState(false).then((ok) => {
                    if (ok && !P.isPocketActionBusy() && typeof activeDrawerSyncFn === "function") {
                        Promise.resolve(activeDrawerSyncFn(false)).catch(() => {});
                    }
                }).catch(() => {});
            }
            if (posActiveSale && !document.hidden) {
                const merchPane = byId("tab-merchant");
                if (merchPane && merchPane.classList.contains("active")) {
                    pollPosCounterState(true);
                }
            }
        });
        window.addEventListener("offline", () => {
            P.updateAirgapBar();
            if (posActiveSale && (posActiveSale.isStatic || !posActiveSale.paid)) {
                renderPosConnectionWarning();
            }
        });

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                stopCameraStream();
                P.maskImportChips();
                P.resetPasswordFields();
                stopPosPolling();
                return;
            }
            if (posActiveSale) {
                const merchPane = byId("tab-merchant");
                if (merchPane && merchPane.classList.contains("active")) {
                    pollPosCounterState(true);
                }
            }
            const pocketPane = byId("tab-pocket");
            if (pocketPane && pocketPane.classList.contains("active")) {
                maybeBackgroundSyncUnlockedPocket(AUTO_SYNC_THROTTLE_MS);
            }
        });

        const togglePwd = (inpId, pairId, btnId) => {
            const btn = byId(btnId);
            if (!btn) return;
            btn.onclick = () => {
                const i1 = byId(inpId);
                const i2 = pairId ? byId(pairId) : null;
                if (!i1) return;
                const next = i1.type === "password" ? "text" : "password";
                i1.type = next;
                if (i2) i2.type = next;
                btn.textContent = next === "text" ? "HIDE" : "SHOW";
            };
        };
        togglePwd("pay-unlock-pwd", null, "btn-show-unlock-pwd");
        togglePwd("pay-import-pwd1", "pay-import-pwd2", "btn-show-import-pwd");

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        bindClick("btn-pocket-connect", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        bindClick("btn-open-pocket-import", P.openImportScreen);
        bindClick("btn-cancel-pocket-import", () => { P.clearImportPadState(); P.showPocketEntryOrUnlockScreen(); });
        bindClick("btn-pay-undo-word", P.undoImportWord);
        bindClick("btn-pay-clear-words", P.clearAllImportWords);
        bindClick("btn-pay-finalize-import", P.handleFinalizeImport);
        bindClick("btn-pay-unlock", P.handleUnlockPocket);
        bindClick("btn-pay-reset-vault", P.wipePocketPrompt);

        P.bindEnterKey("pocket-station-input", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        P.bindEnterKey("pos-station-input", () => loadMerchantPosStation((byId("pos-station-input") || {}).value, true));
        P.bindEnterKey("pay-unlock-pwd", P.handleUnlockPocket);

        const p1Inp = byId("pay-import-pwd1");
        const p2Inp = byId("pay-import-pwd2");
        if (p1Inp) p1Inp.oninput = P.updatePasswordMeter;
        if (p2Inp) p2Inp.oninput = P.updatePasswordMeter;
        P.bindEnterKey(p2Inp, P.handleFinalizeImport);

        bindClick("btn-pocket-refresh", handleManualPocketSync);
        bindClick("btn-pocket-lock", () => P.lockPocketSession(false));
        bindClick("btn-pocket-wipe", P.wipePocketPrompt);
        bindClick("btn-pocket-copy-addr", () => {
            const acc = P.getUnlockedAccount();
            if (acc) P.copyTextWithFeedback(acc.address, byId("btn-pocket-copy-addr"), "✓ COPIED");
        });
        bindClick("pocket-por-badge", () => {
            const box = byId("pocket-por-box");
            if (box) box.style.display = box.style.display === "block" ? "none" : "block";
        });
        bindClick("btn-pocket-recv-qr", openReceiveQrDrawer);
        bindClick("btn-act-scan", openScanDrawer);
        bindClick("btn-act-send", () => openSendDrawer("", false, false));
        bindClick("btn-act-deposit", openDepositDrawer);
        bindClick("btn-act-withdraw", () => openWithdrawDrawer("", "", "", "", false, false));

        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                P.touchActivity();
                const parsed = C.tryParseNahInput(peerAddrInp.value, P.getActivePocketStationUrl(), false);
                if (parsed.isUri && parsed.decoded) {
                    peerAddrInp.value = parsed.decoded.recipient_address;
                    peerAddrInp.dataset.stationUrl = parsed.decoded.station_url || "";
                    peerAddrInp.dataset.stationBoundAddr = parsed.decoded.recipient_address;
                    if (peerNameInp && !peerNameInp.value.trim() && parsed.decoded.memo) {
                        peerNameInp.value = C.truncateUtf8Str(parsed.decoded.memo, 28);
                    }
                } else if (peerAddrInp.dataset.stationBoundAddr && peerAddrInp.value.trim().toLowerCase() !== peerAddrInp.dataset.stationBoundAddr) {
                    peerAddrInp.dataset.stationUrl = "";
                    peerAddrInp.dataset.stationBoundAddr = "";
                }
            };
        }
        bindClick("btn-add-zap-peer", P.handleAddZapPeerForm);
        P.bindEnterKey("zap-peer-addr-input", P.handleAddZapPeerForm);
        P.bindEnterKey("zap-peer-name-input", P.handleAddZapPeerForm);
        bindClick("btn-refresh-zap-board", () => { P.touchActivity(); P.refreshZapBoard(true); });
        bindClick("btn-board-checkin", handleBoardCheckIn);

        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value, true));
        bindClick("btn-pos-make-qr", () => launchPosQrSession(false));
        bindClick("btn-pos-static-qr", () => launchPosQrSession(true));
        bindClick("btn-pos-clear-qr", clearPosSale);
        bindClick("btn-pos-mode-web", () => { posQrFormat = "web"; renderActivePosQrPayload(); });
        bindClick("btn-pos-mode-raw", () => { posQrFormat = "raw"; renderActivePosQrPayload(); });
        bindClick("btn-pos-copy-uri", () => {
            const payload = getActivePosQrPayload();
            if (payload) P.copyTextWithFeedback(payload, byId("btn-pos-copy-uri"), "✓ QR LINK COPIED!");
        });
        const posAmt = byId("pos-amount-input");
        bindNahAmountInput(posAmt, hidePosNotice, false);
        const posMemo = byId("pos-memo-input");
        if (posMemo) posMemo.oninput = hidePosNotice;
        P.bindEnterKey(posAmt, () => launchPosQrSession(false));
    }

    async function bootNahPayApp() {
        // 1. Bind all 4 tab switches synchronously first so navigation works immediately
        bindTabNavigationSync();

        const C = core();
        const P = pocket();

        P.initTactilePressEngine();
        activePosStationUrl = P.DEFAULT_STATION_URL;

        const savedPocketSt = P.readStorageStr(P.POCKET_STATION_KEY);
        if (savedPocketSt) {
            try { P.setActivePocketStationUrl(C.coerceStationInputUrl(savedPocketSt, true)); } catch (e) {}
        }
        const savedPosSt = P.readStorageStr(P.POS_STATION_KEY);
        if (savedPosSt) {
            try { activePosStationUrl = C.coerceStationInputUrl(savedPosSt, true); } catch (e) {}
        }

        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = P.getActivePocketStationUrl();
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        // 2. Attach all UI listeners before awaiting WebCrypto self-tests
        bindEvents();
        P.renderSavedShopsBar();
        P.updateAirgapBar();
        P.showPocketEntryOrUnlockScreen();

        try {
            await C.runCoreSelfTest();
        } catch (selfTestErr) {
            openPayTab("tab-pocket");
            P.showPocketNotice(`🚨 <strong>Cryptographic Self-Test Halted:</strong> ${esc((selfTestErr && selfTestErr.message) || "Open nah pay over HTTPS.")}`, true);
            return;
        }

        const dl = inspectIncomingDeepLink();
        if (dl.uri) P.setPendingDeepLinkUri(dl.uri);

        C.ensureWordlistReady().then(P.updateAirgapBar).catch(() => {});

        if (dl.error) {
            P.clearAddressBarDeepLink();
            openPayTab("tab-pocket");
            P.showPocketNotice(`⚠️ <strong>Invalid Zap / Payment Link:</strong> ${esc(dl.error)}`, true);
        } else if (dl.uri) {
            openPayTab("tab-pocket");
            P.renderPendingDeepLinkNotice(false);
        } else if (C.hasStoredVault()) {
            openPayTab("tab-pocket");
        }

        if (navigator.onLine) {
            P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
