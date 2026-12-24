// ============================================================================
// NAH-PAY-DRAWERS.JS (v4.8): LAYER 3A — POCKET DRAWERS A–E & SUBMISSION ENGINE
// Design Philosophy: Pure Whole-Number nahs • Everyday English • 1-Way DAG
// Sections:
//   1. Shared Drawer Shell, Amount Chips, Quote Gates & Submission Engine
//   2. Drawer A: Camera QR Scanner + Clipboard Paste
//   3. Drawer B: Zap / Pay Pure nahs (Keep-Open MAX, 100,101 Chips & Lock Guard)
//   4. Drawer C: My Forum Zap Link, Handle Markdown Button, Print & Receive QR
//   5. Drawer D: Top Up Pocket From Bitcoin Timechain (Live Check + Retry)
//   6. Drawer E: Withdraw To Bitcoin Timechain (sats / nahs + Unified Confirm)
// Load Order: keys (1) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    const DEPOSIT_COINS_AUTO_REFRESH_MS = 25000;
    const WITHDRAW_FEE_JUMP_CONFIRM_SATS = 600;

    function keys() {
        if (!window.NahPayKeys) {
            throw new Error("Wallet module (nah-pay-keys.js) has not finished loading — refresh the page.");
        }
        return window.NahPayKeys;
    }

    function pocket() {
        if (!window.NahPayPocket) {
            throw new Error("Pocket module (nah-pay-pocket.js) has not finished loading — refresh the page.");
        }
        return window.NahPayPocket;
    }

    const byId = (id) => pocket().byId(id);
    const esc = (v) => pocket().esc(v);

    // --- 1. SHARED DRAWER SHELL, AMOUNT CHIPS, QUOTE GATES & SUBMISSION ENGINE ---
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

    function getActiveDrawerMode() {
        return activeDrawerMode;
    }

    function syncActiveDrawer(isManual = false) {
        if (!pocket().isPocketActionBusy() && typeof activeDrawerSyncFn === "function") {
            return Promise.resolve(activeDrawerSyncFn(Boolean(isManual))).catch(() => {});
        }
        return Promise.resolve();
    }

    function isFinePointerDesktop() {
        try {
            return Boolean(window.matchMedia && window.matchMedia("(pointer: fine)").matches);
        } catch (e) {
            return false;
        }
    }

    function extractNormalizedInputAddress(rawVal, stationUrl = "") {
        return keys().tryParseNahInput(rawVal, stationUrl, false).address;
    }

    function isQuoteInputUnchanged(recipInp, amtInp, quoteObj, expectedAmtBig, checkBalance = true) {
        if (!quoteObj || !recipInp || !amtInp) return false;
        const K = keys();
        const P = pocket();
        const liveCleanR = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
        const liveAmtBig = K.parseStrictNahAmount(amtInp.value);
        if (liveCleanR !== quoteObj.recipientAddr || liveAmtBig !== expectedAmtBig) return false;
        return !checkBalance || P.getPocketBalanceBig() === quoteObj.quotedPocketBal;
    }

    function setQuoteErrorHtml(boxEl, innerHtml, trailingHtml = "") {
        if (boxEl) boxEl.innerHTML = `<span style="color:var(--tone-err);">${innerHtml}</span>${trailingHtml}`;
    }

    function setQuoteError(boxEl, plainMsg, trailingHtml = "") {
        setQuoteErrorHtml(boxEl, `⚠️ ${esc(plainMsg)}`, trailingHtml);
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
            <div class="drawer-head no-print">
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

    async function prepareMaxButtonAction(state, resetBannerFn, syncIfMissing = true) {
        if (state && state.submitting) return false;
        const P = pocket();
        P.touchActivity();
        if (typeof resetBannerFn === "function") resetBannerFn();
        if (syncIfMissing && !P.getWalletStateSnap() && navigator.onLine !== false) {
            await P.refreshPocketState(false);
        }
        return !(state && state.submitting);
    }

    function renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixText, memoText = "") {
        if (!badgeEl) return;
        if (!rawAddr || addrErr) {
            badgeEl.style.display = "none";
            badgeEl.innerHTML = "";
            return;
        }
        const memoHtml = memoText
            ? `<div style="color:var(--tone-ok); font-family:var(--font-ui); margin-top:3px;">📝 Note: ${esc(memoText)}</div>`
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
        const K = keys();
        const parsed = K.tryParseNahInput(rawInputVal, curStation, true);
        const cleanAddr = parsed.address;
        const rawAddr = parsed.rawAddress;
        const addrErr = rawAddr ? K.explainInvalidRecipientAddress(rawAddr, curInfo) : "";
        const prefixTxt = typeof getPrefixText === "function" ? getPrefixText(cleanAddr, parsed) : "";
        const memoTxt = typeof getMemoText === "function" ? getMemoText(parsed) : "";
        renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixTxt, memoTxt);
        return { parsed, cleanAddr, rawAddr, addrErr };
    }

    function renderSetAmountChipsRowHtml(chipsList, actionPrefix = "⚡ SET ") {
        const K = keys();
        const valid = (chipsList || []).filter((c) => c && c.amtBig && c.amtBig > 0n);
        if (!valid.length) return "";
        const btns = valid.map((c, idx) => {
            const suffix = c.suffixLabel ? ` (${c.suffixLabel})` : "";
            const cls = c.forceMini ? "zap-mini-btn" : (idx === 0 ? "zap-inline-btn" : "zap-mini-btn");
            const label = c.customLabel || `${actionPrefix}${K.formatNahInt(c.amtBig)}${suffix}`;
            return `<button type="button" class="${cls}" data-set-nah-amt="${c.amtBig.toString()}">${esc(label)}</button>`;
        }).join("");
        return `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${btns}</div>`;
    }

    function renderSetAmountChipHtml(amtBig, suffixLabel = "") {
        return renderSetAmountChipsRowHtml([{ amtBig, suffixLabel }]);
    }

    function bindSetAmountChips(containerEl, amtInp, onAfterSet) {
        if (!containerEl || !amtInp) return;
        containerEl.querySelectorAll("button[data-set-nah-amt]").forEach((btn) => {
            btn.onclick = () => {
                const K = keys();
                pocket().touchActivity();
                const targetBig = K.parseStrictNahAmount(btn.getAttribute("data-set-nah-amt"));
                if (!targetBig) return;
                amtInp.value = targetBig.toLocaleString("en-US");
                if (typeof onAfterSet === "function") onAfterSet(targetBig);
            };
        });
    }

    function renderDebitWarningWithChips({
        debitCheck,
        amtBig,
        minKeepBig,
        minSweepBig = minKeepBig,
        balKeepCandBig = 0n,
        balSweepCandBig = 0n,
        floorKeepCandBig = 0n,
        floorSweepCandBig = 0n,
        balKeepLabel = "MAX KEEP-OPEN",
        balSweepLabel = "FULL SWEEP",
        floorKeepLabel = "KEEP POCKET OPEN",
        floorSweepLabel = "FULL SWEEP"
    }) {
        if (debitCheck.balWarnHtml) {
            const overBig = (balSweepCandBig >= minSweepBig && balSweepCandBig < amtBig) ? balSweepCandBig : 0n;
            const keepBig = (balKeepCandBig >= minKeepBig && balKeepCandBig < overBig) ? balKeepCandBig : 0n;
            const sweepLbl = typeof balSweepLabel === "function" ? balSweepLabel(keepBig > 0n) : balSweepLabel;
            return debitCheck.balWarnHtml + renderSetAmountChipsRowHtml([
                keepBig > 0n ? { amtBig: keepBig, suffixLabel: balKeepLabel } : null,
                overBig > 0n ? { amtBig: overBig, suffixLabel: sweepLbl } : null
            ]);
        }
        if (!debitCheck.floorOk) {
            const keepBig = (floorKeepCandBig >= minKeepBig && floorKeepCandBig !== amtBig) ? floorKeepCandBig : 0n;
            const sweepBig = (floorSweepCandBig >= minSweepBig && floorSweepCandBig !== amtBig && floorSweepCandBig !== keepBig) ? floorSweepCandBig : 0n;
            return debitCheck.floorWarnHtml + renderSetAmountChipsRowHtml([
                keepBig > 0n ? { amtBig: keepBig, suffixLabel: floorKeepLabel } : null,
                sweepBig > 0n ? { amtBig: sweepBig, suffixLabel: floorSweepLabel } : null
            ]);
        }
        return "";
    }

    function bindPreparedLockCancelBtn(btnId, withdrawalId, stateObj, onCancelled = null) {
        const btn = byId(btnId);
        if (!btn || !withdrawalId) return;
        btn.onclick = async () => {
            if (stateObj && stateObj.submitting) return;
            const P = pocket();
            P.touchActivity();
            const cancelled = await P.cancelPreparedWithdrawal(withdrawalId, btn);
            if (cancelled && typeof onCancelled === "function") onCancelled();
        };
    }

    function renderSignedActionRetryCard({ baseErrHtml, titleText, primaryBtnId, primaryBtnClass, primaryBtnLabel, secondaryBtnId = "", secondaryBtnLabel = "" }) {
        const secBtnHtml = (secondaryBtnId && secondaryBtnLabel)
            ? `<button type="button" id="${esc(secondaryBtnId)}" class="zap-mini-btn">${esc(secondaryBtnLabel)}</button>`
            : "";
        const btnWrapStyle = secBtnHtml ? "display:flex; gap:6px; flex-wrap:wrap;" : "";
        return `
            ${baseErrHtml}
            <div class="card-dark" style="margin:8px 0 0 0; padding:10px 11px; font-size:11px;">
                <div style="color:var(--champagne); font-weight:700; margin-bottom:6px;">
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

    function bindSignedActionRetryCard({
        state,
        getRetryPayload,
        primaryBtnId,
        primaryBusyLabel,
        onRetry,
        secondaryBtnId = "",
        getCopyText = null,
        copiedLabel = "✓ COPIED!"
    }) {
        const P = pocket();
        const retryBtn = byId(primaryBtnId);
        if (retryBtn && getRetryPayload()) {
            retryBtn.onclick = () => {
                const payload = getRetryPayload();
                if ((state && state.submitting) || !payload) return;
                retryBtn.disabled = true;
                if (primaryBusyLabel) retryBtn.textContent = primaryBusyLabel;
                onRetry(payload);
            };
        }
        if (secondaryBtnId && typeof getCopyText === "function") {
            const secBtn = byId(secondaryBtnId);
            if (secBtn && getRetryPayload()) {
                secBtn.onclick = () => {
                    const txt = getCopyText(getRetryPayload());
                    if (!txt) return;
                    P.touchActivity();
                    P.copyTextWithFeedback(txt, secBtn, copiedLabel);
                };
            }
        }
    }

    function renderTimechainBroadcastCard({ headline, detailHtml, txid }) {
        return `
            <div class="card-dark" style="margin:0; border-color:var(--emerald);">
                <div style="color:var(--tone-dark-ok); font-weight:700; margin-bottom:4px;">${esc(headline)}</div>
                <div style="font-size:11px; color:var(--tone-dark-body); word-break:break-all;">
                    ${detailHtml}<br>
                    TxID: <a href="https://mempool.space/tx/${esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:var(--zap-gold); text-decoration:underline;">${esc(txid)} ↗</a>
                </div>
            </div>
        `;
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

    async function ensureSyncedPocketSnapForSubmit(resBox, execBtn) {
        const P = pocket();
        let snap = P.getWalletStateSnap();
        if (!snap && navigator.onLine !== false) {
            if (execBtn) execBtn.disabled = true;
            await P.refreshPocketState(false);
            snap = P.getWalletStateSnap();
        }
        return checkDrawerSubmitGate(
            Boolean(snap),
            "Pocket balance has not synced with this Station yet — check your connection and tap ↻ SYNC first.",
            resBox,
            execBtn
        ) ? snap : null;
    }

    async function prepareQuotedDrawerSubmit({
        quoteObj,
        state,
        expectedAddr = "",
        recipInp,
        amtInp,
        expectedAmtBig,
        extraMismatch = false,
        isBlockedFn,
        onBlockedFn,
        onRequoteFn,
        gateMode,
        resBox,
        execBtn
    }) {
        const P = pocket();
        if (!quoteObj || !P.getUnlockedAccount() || !P.getPocketStationInfo() || state.submitting) return null;
        if (expectedAddr && !P.isUnlockedFor(expectedAddr)) return null;
        P.touchActivity();

        const hasInputDrift = (checkBal = false) => Boolean(
            extraMismatch || !isQuoteInputUnchanged(recipInp, amtInp, quoteObj, expectedAmtBig, checkBal)
        );
        if (hasInputDrift(false)) {
            onRequoteFn();
            return null;
        }

        // Sync any missing Pocket snapshot BEFORE checking Station gates, locks, or cooldowns
        const hadSnapBefore = P.getWalletStateSnap() !== null;
        const snap = await ensureSyncedPocketSnapForSubmit(resBox, execBtn);
        const acc = P.getUnlockedAccount();
        const info = P.getPocketStationInfo();
        const stationUrl = P.getActivePocketStationUrl();
        if (!snap || !acc || !info || state.submitting || (expectedAddr && !P.isUnlockedFor(expectedAddr))) {
            return null;
        }
        if (hasInputDrift(!hadSnapBefore)) {
            onRequoteFn();
            return null;
        }

        const gate = P.getPocketStationGate();
        const allowed = gateMode === "withdraw" ? gate.allowWithdraw : gate.allowSend;
        if (!checkDrawerSubmitGate(allowed, gate.reason, resBox, execBtn)) return null;

        if (isBlockedFn()) {
            onBlockedFn();
            return null;
        }

        return {
            acc,
            info,
            stationUrl,
            snap,
            nonce: Number((snap.pocket_sync && snap.pocket_sync.next_auth_nonce) || 1)
        };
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
            if (shouldSyncState) await P.refreshPocketState(false);
            if (typeof onAfterSuccessSync === "function") await onAfterSuccessSync(activeDrawerMode === mode);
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
                        : P.renderErrorNoticeHtml(err && err.message ? err.message : "Action failed");
                }
                if (typeof onAfterErrorRender === "function") onAfterErrorRender(err);
                if (execBtn) execBtn.textContent = defaultBtnLabel;
                if (!isUserCancel && typeof onAfterErrorSync === "function") await onAfterErrorSync();
                recheckAfterError = true;
            }
        } finally {
            state.submitting = false;
        }

        if (P.maybeConsumePendingDeepLink()) return;
        if (recheckAfterError && activeDrawerMode === mode && P.isUnlockedFor(accountAddr) && typeof onRequote === "function") {
            onRequote();
        }
    }

    function routeDecodedUriOrSend(rawVal, scrollToDrawer = false) {
        const K = keys();
        const P = pocket();
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = K.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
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

    // --- 2. DRAWER A: CAMERA QR SCANNER + CLIPBOARD PASTE ---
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
        const K = keys();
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
                <div style="background:var(--obsidian); border:2.5px solid var(--ink-outline); border-radius:14px; overflow:hidden; margin-bottom:9px; position:relative; box-shadow:inset 0 0 0 1.5px var(--neon-cyan);">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:11.5px; font-weight:700; color:var(--tone-ok); text-align:center; margin-bottom:9px;">
                    📷 Point camera at shop or member QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Phone Camera QR</strong> straight from your phone's Camera app to open it automatically, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste #nah: link, nah: link, or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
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
                    P.showPocketNotice("⚠️ Paste a <span class='inline-code'>#nah:</span> link, <span class='inline-code'>nah:</span> link, or <span class='inline-code'>bc1p</span> address first.", true);
                    if (inp) inp.focus();
                }
                return false;
            }
            try {
                const dec = K.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
                closePocketDrawer();
                P.hidePocketNotice();
                routeDecodedUriOrSend(dec.nah_uri, true);
                return true;
            } catch (err) {
                if (fromCamera) {
                    if (stEl) {
                        stEl.style.color = "var(--tone-warn)";
                        stEl.textContent = "⚠️ Unrecognized QR ignored — point camera at a nah pay or bc1p QR...";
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
                    if (activeDrawerMode === "scan" && activeMediaStream) scanLoopTimer = setTimeout(tick, 140);
                };
                tick();
            } catch (err) {
                if (stEl) {
                    stEl.style.color = "var(--tone-err)";
                    stEl.textContent = "Camera permission declined — paste QR link below.";
                }
            }
        }
    }

    // --- 3. DRAWER B: ZAP / PAY PURE NAHS (KEEP-OPEN MAX, 100,101 CHIPS & LOCK GUARD) ---
    function computeQuickZapPresets(infoObj) {
        const K = keys();
        const P = pocket();
        const minTap = P.getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const openFl = P.getEffectiveOpenFloor(infoObj);
        const maxPay = P.getPolicyBound(infoObj, "max_payment_nahs", K.MAX_NAH_SUPPLY);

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
        unique.sort(K.cmpBigAsc);
        return unique.slice(0, 4);
    }

    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        const K = keys();
        const P = pocket();
        P.touchActivity();
        const shouldForceOpen = Boolean(forceOpen || prefillRaw);
        if (toggleCloseDrawerIfOpen("send", shouldForceOpen)) return;
        if (!(await P.ensurePocketStationReady("send"))) return;

        const body = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nahs", true);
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
                const dec = K.decodeNahPaymentUri(prefillRaw, activeStationUrl, true);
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
                if (!dec.is_local_station && dec.station_url) initRemoteStation = dec.station_url;
            } catch (e) {
                initAddr = prefillRaw;
            }
        }

        const minTapBig = P.getPolicyBound(stInfo, "min_transfer_nah", 1n);
        const presets = computeQuickZapPresets(stInfo);
        const DEFAULT_SEND_BTN_LABEL = "⚡ CONFIRM & ZAP nahs";
        const ZERO_BAL_HINT_HTML = `💡 <strong>Your Pocket Balance Is 0 nahs:</strong> Tap <button type="button" class="zap-mini-btn" data-open-deposit="1">📥 TOP UP</button> if you already hold <strong>nahs</strong> on your <span class="inline-code">bc1p</span> address (or get <strong>nahs</strong> on ${P.buildAcquireNahLinksHtml()}), or tap <button type="button" class="zap-mini-btn" data-open-recv="1">📲 MY ZAP LINK</button> to receive a zap.`;

        body.innerHTML = `
            <div id="send-reserve-notice" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11px;"></div>
            <div id="send-cooldown-notice" class="notice-box notice-error" style="display:none; margin:0 0 9px 0; font-size:11px;"></div>
            <div id="send-zero-hint" class="notice-box" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT bc1p ADDRESS OR #nah: ZAP LINK</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste #nah: link, nah: link, or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-send-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:12.5px;">MAX</button>
            </div>
            <div id="send-recip-badge" class="checksum-box"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:5px;">QUICK-ZAP PRESETS OR ENTER AMOUNT (MIN ${K.formatNahInt(minTapBig)})</div>
            <div class="zap-chip-row">
                ${presets.map((v) => `<button type="button" class="zap-chip" data-zap-preset="${v.toString()}">${esc("⚡ " + v.toLocaleString("en-US"))}</button>`).join("")}
            </div>
            <input type="text" inputmode="numeric" maxlength="26" id="send-amt-input" class="sovereign-input mono-input-lg" value="${esc(initAmt)}" placeholder="e.g. 100,000" style="margin-bottom:9px;">

            <div id="send-quote-box" class="quote-box">
                Enter recipient and whole-number <strong>nahs</strong> amount to see fee details.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ${esc(DEFAULT_SEND_BTN_LABEL)}
            </button>
            <div id="send-result-box" style="display:none; margin-top:11px;"></div>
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

        const renderSendBalanceHintHtml = (curBal, hasSyncedSnap) => {
            if (!hasSyncedSnap) return "";
            if (curBal === 0n) return ZERO_BAL_HINT_HTML;
            const bounds = P.getPocketZapFloorBounds(P.getPocketStationInfo());
            if (curBal > 0n && curBal < bounds.minKeepOpenZapBig) {
                const needMore = bounds.minKeepOpenZapBig - curBal;
                return `💡 <strong>Keep-Open Zap Floor (${K.formatNahInt(bounds.minKeepOpenZapBig)}):</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong> — receive or top up <strong>+${K.formatNahInt(needMore)}</strong> more to send zaps while keeping your Pocket open (or tap <strong>MAX</strong> to sweep your entire Pocket to 0 nahs).`;
            }
            return "";
        };

        const isSendBlockedByLockOrCd = (cdObj = null) => {
            const cd = cdObj || P.getLivePocketCooldowns();
            return Boolean(cd.sendCdSec > 0 || cd.hasPreparedLock || cd.prepExpiredNeedsSync || cd.hasBroadcastingWd);
        };

        const syncSendExecDisabled = () => {
            if (!sendBtn) return;
            if (sendState.submitting || sendState.justSucceeded || !latestQuote) {
                sendBtn.disabled = true;
                return;
            }
            const gateNow = P.getPocketStationGate();
            sendBtn.disabled = !(gateNow.allowSend && latestQuote.eligible && latestQuote.debitOk && !isSendBlockedByLockOrCd());
        };

        const syncSendTopBanners = () => {
            const gateNow = P.getPocketStationGate();
            const hasSnap = P.getWalletStateSnap() !== null;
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
                    ⏳ <strong>Prepared Withdrawal Lock Active (-${K.formatNahInt(cd.prepWithdrawal.amount_nah)} • ${cd.prepExpiresInSec}s left):</strong>
                    Finish or cancel your prepared Bitcoin timechain withdrawal before sending a local zap.
                    <div style="margin-top:6px;">
                        <button type="button" id="btn-send-cancel-prep" class="zap-mini-btn" style="color:var(--tone-err); border-color:var(--tone-err-border);">✕ CANCEL PREPARED WITHDRAWAL LOCK</button>
                    </div>
                `;
            } else if (cd.prepExpiredNeedsSync) {
                lockOrCdHtml = `⏳ <strong>Clearing Expired Withdrawal Lock:</strong> Syncing Pocket balance...`;
            } else if (cd.hasBroadcastingWd) {
                lockOrCdHtml = `⏳ <strong>Bitcoin Timechain Withdrawal Sending:</strong> Wait a few seconds for your withdrawal to finish sending before starting a zap.`;
            } else if (cd.sendCdSec > 0) {
                lockOrCdHtml = `⏳ <strong>Pocket Pause Active:</strong> Wait ~${cd.sendCdSec}s before sending your next payment.`;
            }

            P.setNoticeBox(cdNoticeEl, lockOrCdHtml, true);
            if (cd.prepWithdrawal) {
                bindPreparedLockCancelBtn("btn-send-cancel-prep", cd.prepWithdrawal.withdrawal_id, sendState);
            }

            const needsTick = Boolean(cd.sendCdSec > 0 || (cd.hasPreparedLock && cd.prepExpiresInSec > 0));
            syncDrawerCooldownTicker("send", needsTick, syncSendTopBanners);
            P.setNoticeBox(zeroHintEl, renderSendBalanceHintHtml(curBal, hasSnap), false);
            syncSendExecDisabled();
        };

        const syncActivePresetChip = () => {
            const curAmt = K.parseStrictNahAmount(amtInp.value);
            chipBtns.forEach((b) => {
                b.classList.toggle("active", Boolean(curAmt && b.getAttribute("data-zap-preset") === curAmt.toString()));
            });
        };

        const resetPostTxBanner = () => resetDrawerBanner(sendState, resBox, sendBtn, DEFAULT_SEND_BTN_LABEL);

        const applySuggestedSendAmount = () => {
            uriPrefilledAmt = false;
            triggerQuote(true);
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
                            ? (savedName ? `🏪 ${savedName}: ` : "🏪 Shop Register / Pool: ")
                            : (savedName ? `⚡ ${savedName}: ` : "✓ Recipient Address: ");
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
                setQuoteError(quoteEl, err.message);
                return;
            }

            const cleanR = evalRes.cleanAddr;
            const rawR = evalRes.rawAddr;
            const addrErr = evalRes.addrErr;

            if (addrErr) {
                if (crossEl) { crossEl.style.display = "none"; crossEl.innerHTML = ""; }
                setQuoteError(quoteEl, addrErr);
                return;
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== curStation) {
                    const gateForCross = P.getPocketStationGate();
                    const canSwitchRemote = !K.isLoopbackStationUrl(activeDestStation) || K.isLoopbackStationUrl(curStation);
                    const switchBtnHtml = canSwitchRemote
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:8px; font-size:12.5px;">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark" style="padding:8px; font-size:12.5px;">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box notice-tight">
                            🌐 This link belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : ""}" style="margin-top:8px;">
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
                                await openSendDrawer(K.encodeNahPaymentUri({
                                    recipientAddress: keepRecip,
                                    amountNah: K.parseStrictNahAmount(keepAmt) || 0n,
                                    stationUrl: targetSt,
                                    memo: keepMemo
                                }), true, true);
                            }
                        }, "🔄 SWITCH STATION");
                    }
                    const tcBtn = byId("btn-pay-cross-tc");
                    if (tcBtn) {
                        tcBtn.onclick = () => openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true, true).catch(() => {});
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to pay directly to their <span class="inline-code">bc1p</span> address).`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const gate = P.getPocketStationGate();
            if (!gate.allowSend) {
                setQuoteErrorHtml(quoteEl, `🛡️ <strong>Zap Paused:</strong> ${esc(gate.reason)}`, gate.switchBtnHtml);
                return;
            }
            if (curAcc && cleanR === curAcc.address) {
                setQuoteErrorHtml(quoteEl, "⚠️ Recipient matches your own Pocket address — enter another member or shop <span class='inline-code'>bc1p</span> address.");
                return;
            }
            if (!rawR) {
                if (quoteEl) quoteEl.innerHTML = "Paste a <span class='inline-code'>bc1p</span> recipient (or <span class='inline-code'>#nah:</span> link) and choose a whole-number <strong>nahs</strong> amount.";
                return;
            }

            const amtBig = K.parseStrictNahAmount(amtInp.value);
            if (!amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Tap a quick-zap preset above or enter a whole-number <strong>nahs</strong> amount to see fee details.";
                return;
            }

            const liveMinTapNow = P.getPolicyBound(curInfo, "min_transfer_nah", 1n);
            const liveMaxPayNow = P.getPolicyBound(curInfo, "max_payment_nahs", K.MAX_NAH_SUPPLY);
            if (amtBig < liveMinTapNow) {
                setQuoteErrorHtml(quoteEl, `⚠️ Minimum zap on this Station is <strong>${K.formatNahInt(liveMinTapNow)}</strong>.`, renderSetAmountChipHtml(liveMinTapNow, "MIN ZAP"));
                bindSetAmountChips(quoteEl, amtInp, applySuggestedSendAmount);
                return;
            }
            if (amtBig > liveMaxPayNow) {
                setQuoteErrorHtml(quoteEl, `⚠️ Single-zap limit on this Station is <strong>${K.formatNahInt(liveMaxPayNow)}</strong> — send larger payments directly on the Bitcoin timechain at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:var(--tone-err); font-weight:700; text-decoration:underline;">nahkahmotors.com ↗</a>.`);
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
                        amount_nah: K.toJsonSafeInt(amtBig)
                    });
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send" || sendState.submitting || sendState.justSucceeded) return;

                    const qAmtBig = K.parseNonNegBigInt(q.amount_nah, K.MAX_NAH_SUPPLY) ?? amtBig;
                    const feeBig = K.parseNonNegBigInt(q.operator_fee_nah ?? 0, K.MAX_NAH_SUPPLY) ?? 0n;
                    const totBig = K.parseNonNegBigInt(q.total_debit_nah ?? (qAmtBig + feeBig), K.MAX_NAH_SUPPLY) ?? (qAmtBig + feeBig);

                    const curBal = P.resolveQuotedPocketBalance(q);
                    const hasKnownBal = Boolean(P.getWalletStateSnap() !== null || (q && q.pocket_bounds));
                    P.setNoticeBox(zeroHintEl, renderSendBalanceHintHtml(curBal, hasKnownBal), false);

                    const debitCheck = P.checkPocketDebitFeasibility(curBal, totBig, liveInfo, "total deducted");
                    const boundsNow = P.getPocketZapFloorBounds(liveInfo);
                    const openFl = boundsNow.openFloorBig;
                    const liveMinTap = boundsNow.minTapBig;
                    const maxPartialBig = K.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.max_partial_send_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                    const maxSpendableBig = K.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.max_spendable_send_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                    const fullSweepBig = K.parseNonNegBigInt(q.pocket_bounds && q.pocket_bounds.full_sweep_send_nah, K.MAX_NAH_SUPPLY) ?? 0n;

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
                    if (!q.recipient_eligible) {
                        const rNote = String(q.recipient_note || "Recipient cannot accept this transfer size.");
                        const dynMatch = /below the ([\d,]+) nah minimum to open a new Pocket/i.exec(rNote);
                        const parsedNoteFloor = dynMatch ? K.parseStrictNahAmount(dynMatch[1]) : null;
                        const reqOpenFloor = (parsedNoteFloor && parsedNoteFloor > openFl) ? parsedNoteFloor : openFl;
                        const needsOpenFloor = /open a new Pocket/i.test(rNote) && qAmtBig < reqOpenFloor;

                        let openBtnsHtml = "";
                        if (needsOpenFloor) {
                            const zapReadyOpenBig = reqOpenFloor > boundsNow.minKeepOpenZapBig ? reqOpenFloor : boundsNow.minKeepOpenZapBig;
                            const openChips = [];
                            if (zapReadyOpenBig > reqOpenFloor && zapReadyOpenBig <= boundsNow.maxPayBig) {
                                openChips.push({ amtBig: zapReadyOpenBig, suffixLabel: "OPEN + ZAP-READY" });
                                openChips.push({ amtBig: reqOpenFloor, suffixLabel: "MIN TO OPEN" });
                            } else {
                                openChips.push({ amtBig: reqOpenFloor, suffixLabel: "TO OPEN THEIR POCKET" });
                            }
                            openBtnsHtml = renderSetAmountChipsRowHtml(openChips);
                        }
                        warnLine = `<div style="color:var(--tone-err); margin-top:4px;">⚠️ ${esc(rNote)}${openBtnsHtml}</div>`;
                    } else if (!debitCheck.ok) {
                        warnLine = renderDebitWarningWithChips({
                            debitCheck,
                            amtBig: qAmtBig,
                            minKeepBig: liveMinTap,
                            balKeepCandBig: maxPartialBig,
                            balSweepCandBig: maxSpendableBig,
                            floorKeepCandBig: maxPartialBig,
                            floorSweepCandBig: fullSweepBig > 0n ? fullSweepBig : (maxPartialBig === 0n ? maxSpendableBig : 0n),
                            balSweepLabel: (hasKeep) => (hasKeep ? "FULL SWEEP" : "MAX SPENDABLE")
                        });
                    } else if (curBal > 0n && (curBal - totBig) === 0n) {
                        const keepChip = (maxPartialBig >= liveMinTap && maxPartialBig !== qAmtBig)
                            ? renderSetAmountChipsRowHtml([{ amtBig: maxPartialBig, suffixLabel: "KEEP POCKET OPEN", forceMini: true }])
                            : "";
                        warnLine = `<div style="color:var(--tone-warn); margin-top:4px;">🧹 <strong>Full Pocket Sweep:</strong> Empties your Pocket to <strong>0 nahs</strong>.${keepChip}</div>`;
                    } else if (qAmtBig === maxPartialBig && maxSpendableBig > maxPartialBig) {
                        warnLine = `<div style="color:var(--tone-ok); margin-top:4px;">✓ Keeps <strong>${K.formatNahInt(boundsNow.baseFloorBig)}</strong> open minimum in your Pocket.${renderSetAmountChipsRowHtml([{ amtBig: maxSpendableBig, suffixLabel: "FULL SWEEP TO 0", forceMini: true }])}</div>`;
                    } else if (
                        !q.direct_to_cold_register &&
                        qAmtBig >= openFl &&
                        qAmtBig < boundsNow.minFirstZapReadyBig &&
                        boundsNow.minFirstZapReadyBig <= boundsNow.maxPayBig &&
                        (boundsNow.minFirstZapReadyBig <= maxPartialBig || boundsNow.minFirstZapReadyBig === fullSweepBig)
                    ) {
                        const deltaReady = boundsNow.minFirstZapReadyBig - qAmtBig;
                        warnLine = `<div style="color:var(--tone-accent); margin-top:5px;">💡 <strong>Opening a 0-Balance Pocket?</strong> Add +${K.formatNahInt(deltaReady)} so they can zap right back while keeping their Pocket open:${renderSetAmountChipsRowHtml([{ amtBig: boundsNow.minFirstZapReadyBig, suffixLabel: "OPEN + ZAP-READY" }])}</div>`;
                    }

                    quoteEl.innerHTML = `
                        <div class="quote-row"><span>• Method:</span><strong style="color:var(--tone-ok);">${q.direct_to_cold_register ? "COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)"}</strong></div>
                        <div class="quote-row"><span>• Amount:</span><strong>${K.formatNahInt(qAmtBig)}</strong></div>
                        <div class="quote-row"><span>• Fee:</span><strong>${K.formatNahInt(feeBig)}</strong></div>
                        <div class="quote-row quote-row-total"><span>• Total Deducted:</span><strong style="color:var(--tone-ink);">${K.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;

                    bindSetAmountChips(quoteEl, amtInp, applySuggestedSendAmount);
                    syncSendExecDisabled();
                } catch (err) {
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send" || sendState.submitting || sendState.justSucceeded) return;
                    setQuoteError(quoteEl, err.message);
                }
            });
        };

        activeDrawerSyncFn = (isManual = false) => {
            if (activeDrawerMode !== "send" || sendState.submitting) return;
            syncSendTopBanners();
            if (sendState.justSucceeded) return;
            if (!isManual && latestQuote && isQuoteInputUnchanged(recipInp, amtInp, latestQuote, latestQuote.qAmtBig) &&
                getCurSendFeePpm() === latestQuote.quotedFeePpm) {
                syncSendExecDisabled();
                return;
            }
            triggerQuote(false);
        };

        chipBtns.forEach((btn) => {
            btn.onclick = () => {
                if (sendState.submitting) return;
                P.touchActivity();
                const val = K.parseStrictNahAmount(btn.getAttribute("data-zap-preset"));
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
                if (!(await prepareMaxButtonAction(sendState, resetPostTxBanner, true))) return;
                const liveSnap = P.getWalletStateSnap();
                const boundsSrc = (liveSnap && liveSnap.pocket_bounds) || (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds) || null;
                const liveMinTap = P.getPolicyBound(P.getPocketStationInfo(), "min_transfer_nah", 1n);
                const maxPartial = K.parseNonNegBigInt(boundsSrc && boundsSrc.max_partial_send_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                const maxSpendable = K.parseNonNegBigInt(boundsSrc && boundsSrc.max_spendable_send_nah, K.MAX_NAH_SUPPLY) ?? 0n;

                if (maxSpendable > 0n) {
                    const curTypedBig = K.parseStrictNahAmount(amtInp.value);
                    const targetMax = (maxPartial >= liveMinTap && curTypedBig !== maxPartial) ? maxPartial : maxSpendable;
                    if (uriPrefilledAmt && curTypedBig && curTypedBig !== targetMax) {
                        const targetDesc = targetMax === maxPartial ? "your maximum keep-open zap budget" : "your full Pocket balance";
                        const okOverwrite = confirm(
                            `Replace the payment link's requested price (${K.formatNahInt(curTypedBig)}) with ${targetDesc} (${K.formatNahInt(targetMax)})?`
                        );
                        if (!okOverwrite) return;
                    }
                    uriPrefilledAmt = false;
                    amtInp.value = targetMax.toLocaleString("en-US");
                    triggerQuote(true);
                } else {
                    if (sendBtn) sendBtn.disabled = true;
                    setQuoteErrorHtml(quoteEl, "⚠️ No spendable balance right now (your Pocket balance is <strong>0 nahs</strong>).");
                }
            };
        }

        sendBtn.onclick = async () => {
            const ctx = await prepareQuotedDrawerSubmit({
                quoteObj: latestQuote,
                state: sendState,
                recipInp,
                amtInp,
                expectedAmtBig: latestQuote ? latestQuote.qAmtBig : 0n,
                isBlockedFn: isSendBlockedByLockOrCd,
                onBlockedFn: syncSendTopBanners,
                onRequoteFn: () => triggerQuote(false),
                gateMode: "send",
                resBox,
                execBtn: sendBtn
            });
            if (!ctx) return;

            const senderAddr = ctx.acc.address;
            const cleanR = latestQuote.recipientAddr;
            const amtBig = latestQuote.qAmtBig;
            const feeBig = latestQuote.feeBig;
            const isColdTarget = cleanR === P.getStationColdAddress(ctx.info);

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
                        parts: [senderAddr, cleanR, amtBig.toString(), feeBig.toString(), String(ctx.nonce)],
                        payload: {
                            sender_address: senderAddr,
                            recipient_address: cleanR,
                            amount_nah: K.toJsonSafeInt(amtBig),
                            signed_fee_nah: K.toJsonSafeInt(feeBig),
                            auth_nonce: ctx.nonce
                        },
                        stationUrl: ctx.stationUrl,
                        stationPubkeyHex: ctx.info.station_pubkey_hex,
                        expectedAddress: senderAddr
                    });
                    const rcptOk = await K.verifyPaymentReceipt(resp.receipt, ctx.info.station_pubkey_hex);
                    const tid = resp.receipt && resp.receipt.transfer_id;
                    const matchCode = K.formatReceiptMatchCode(tid);
                    const proofLink = P.renderReceiptProofAnchorHtml(ctx.stationUrl, tid, true);
                    return `
                        <div class="card-dark" style="margin:0; border-color:var(--emerald); text-align:center;">
                            <div style="color:var(--zap-gold); font-family:var(--font-mono); font-weight:700; font-size:15px; margin-bottom:5px;">
                                ⚡ ZAPPED ${K.formatNahInt(amtBig)}
                            </div>
                            <div style="margin-bottom:6px;">
                                <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                            </div>
                            <div style="font-size:11px; color:var(--tone-dark-body); word-break:break-all; line-height:1.48;">
                                ${rcptOk ? "✓ Signed Station Receipt Verified" : "⚠️ Receipt signature check warning"}${proofLink}<br>
                                Remaining Pocket: <strong style="color:var(--tone-dark-cyan);">${K.formatNahInt(resp.sender_balance_nah)}</strong>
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
        if (isFinePointerDesktop() && K.isValidP2trAddress(initAddr) && !initAmt && !initRemoteStation && amtInp) {
            setTimeout(() => {
                if (activeDrawerMode === "send") {
                    try { amtInp.focus({ preventScroll: true }); } catch (e) {}
                }
            }, 90);
        }
    }

    // --- 4. DRAWER C: MY FORUM ZAP LINK, HANDLE MARKDOWN BUTTON, PRINT & RECEIVE QR ---
    function openReceiveQrDrawer() {
        const K = keys();
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        const body = openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR");
        if (!body) return;

        body.innerHTML = `
            <div id="recv-zero-hint" class="notice-box no-print" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div class="no-print" style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input" placeholder="Optional nahs amount" style="flex:1; text-align:right; font-family:var(--font-mono);">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note / handle" style="flex:1;">
            </div>
            <div id="recv-amt-warn" class="notice-box notice-error no-print" style="display:none; margin:0 0 9px 0; font-size:11.5px;"></div>
            <div style="text-align:center;">
                <div id="recv-print-headline" style="display:none; font-family:var(--font-mono); font-size:13.5px; font-weight:700; color:var(--tone-ink); margin-bottom:4px;"></div>
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 PHONE CAMERA &amp; FORUM LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ WALLET-ONLY nah: LINK</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10.5px; text-align:left;"></div>
                <div class="cta-grid-2" style="margin-top:6px;">
                    <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
                    <button type="button" id="btn-copy-recv-md" class="btn-cream">📋 COPY MARKDOWN BUTTON</button>
                </div>
                <button type="button" id="btn-print-recv-qr" class="btn-cream" style="margin-top:10px; padding:9.5px 12px;">
                    🖨️ PRINT RECEIVE QR SIGN
                </button>
            </div>
        `;

        let curDisplayedUri = "";
        let curMarkdownSnippet = "";
        const hintEl = byId("recv-zero-hint");
        const warnEl = byId("recv-amt-warn");
        const headEl = byId("recv-print-headline");
        const btnWeb = byId("btn-recv-mode-web");
        const btnRaw = byId("btn-recv-mode-raw");
        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");
        const cpBtn = byId("btn-copy-recv-uri");
        const mdBtn = byId("btn-copy-recv-md");
        const prBtn = byId("btn-print-recv-qr");
        const qrSlot = byId("recv-qr-slot");
        const uriBox = byId("recv-uri-box");

        const computeRecvBounds = () => {
            const stInfo = P.getPocketStationInfo();
            const isColdReg = P.isColdRegisterUnlocked();
            const hasSnap = P.getWalletStateSnap() !== null;
            const bounds = P.getPocketZapFloorBounds(stInfo);
            const curBal = P.getPocketBalanceBig();
            const minAllowedBig = (!isColdReg && hasSnap && curBal === 0n) ? bounds.openFloorBig : bounds.minTapBig;
            return {
                isColdReg,
                hasSnap,
                curBal,
                floorBig: bounds.openFloorBig,
                minTapBig: bounds.minTapBig,
                maxPayBig: bounds.maxPayBig,
                minKeepOpenZapBig: bounds.minKeepOpenZapBig,
                minFirstZapReadyBig: bounds.minFirstZapReadyBig,
                minAllowedBig
            };
        };

        const render = () => {
            const curAcc = P.getUnlockedAccount();
            if (!curAcc) return;
            const rawAmtStr = String((aInp && aInp.value) || "").trim();
            const cleanMemo = K.truncateUtf8Str((mInp && mInp.value) || "", 40);
            const amtBig = rawAmtStr ? K.parseStrictNahAmount(rawAmtStr) : 0n;
            const { isColdReg, hasSnap, curBal, minAllowedBig, maxPayBig } = computeRecvBounds();

            if (rawAmtStr && (!amtBig || amtBig < minAllowedBig || amtBig > maxPayBig)) {
                const targetSetBig = (!amtBig || amtBig < minAllowedBig) ? minAllowedBig : maxPayBig;
                const reasonTxt = (!amtBig || amtBig < minAllowedBig)
                    ? ((!isColdReg && hasSnap && curBal === 0n)
                        ? `Your Pocket balance is currently 0 nahs, so an opening zap link must request at least <strong>${K.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`
                        : `Minimum zap on this Station is <strong>${K.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`)
                    : `Maximum single zap on this Station is <strong>${K.formatNahInt(maxPayBig)}</strong>.`;

                P.setNoticeBox(warnEl, `⚠️ ${reasonTxt}${renderSetAmountChipHtml(targetSetBig)}`, true);
                bindSetAmountChips(warnEl, aInp, () => render());
                curDisplayedUri = "";
                curMarkdownSnippet = "";
                if (headEl) { headEl.style.display = "none"; headEl.textContent = ""; }
                if (cpBtn) cpBtn.disabled = true;
                if (mdBtn) mdBtn.disabled = true;
                if (prBtn) prBtn.disabled = true;
                if (qrSlot) {
                    qrSlot.innerHTML = `<div style="padding:22px 12px; font-size:11.5px; font-weight:700; color:var(--tone-err); text-align:center;">Enter at least ${K.formatNahInt(minAllowedBig)} (or clear the optional amount box) to create a payable QR.</div>`;
                }
                if (uriBox) uriBox.textContent = "Adjust optional nahs amount above to create link...";
                return;
            }

            P.setNoticeBox(warnEl, "");
            if (cpBtn) cpBtn.disabled = false;
            if (mdBtn) mdBtn.disabled = false;
            if (prBtn) prBtn.disabled = false;

            if (headEl) {
                if ((amtBig && amtBig > 0n) || cleanMemo) {
                    const amtLabel = (amtBig && amtBig > 0n) ? `⚡ ZAP ${K.formatNahInt(amtBig)}` : "⚡ ZAP WHOLE-NUMBER nahs";
                    headEl.style.display = "block";
                    headEl.textContent = cleanMemo ? `${amtLabel} • ${cleanMemo}` : amtLabel;
                } else {
                    headEl.style.display = "none";
                    headEl.textContent = "";
                }
            }

            const rawNahUri = K.encodeNahPaymentUri({
                recipientAddress: curAcc.address,
                amountNah: amtBig ? amtBig : 0n,
                stationUrl: P.getActivePocketStationUrl(),
                memo: cleanMemo
            });
            const webUri = K.encodeNahWebQrUrl(rawNahUri);

            const mdSafeMemo = cleanMemo.replace(/[\[\]]/g, "").trim();
            const mdLabel = (amtBig && amtBig > 0n)
                ? (mdSafeMemo ? `⚡ Zap ${mdSafeMemo} ${K.formatNahInt(amtBig)}` : `⚡ Zap ${K.formatNahInt(amtBig)}`)
                : (mdSafeMemo ? `⚡ Zap ${mdSafeMemo} nahs` : "⚡ Zap me nahs");
            curMarkdownSnippet = `[${mdLabel}](${webUri})`;

            curDisplayedUri = P.renderQrModeStage({
                format: recvQrFormat,
                webBtn: btnWeb,
                rawBtn: btnRaw,
                svgSlot: qrSlot,
                uriEl: uriBox,
                rawNahUri,
                webUri,
                copyBtn: cpBtn,
                webCopyLabel: "⚡ COPY MY ZAP LINK",
                rawCopyLabel: "⚡ COPY nah: WALLET LINK"
            });
        };

        const syncRecvZeroHint = () => {
            if (!hintEl) return;
            const {
                isColdReg,
                hasSnap,
                curBal,
                floorBig,
                minTapBig,
                maxPayBig,
                minKeepOpenZapBig,
                minFirstZapReadyBig
            } = computeRecvBounds();

            if (isColdReg) {
                P.setNoticeBox(
                    hintEl,
                    `❄️ <strong>Station Cold Register QR:</strong> This address is this Station's Cold Wallet — incoming taps start at <strong>${K.formatNahInt(minTapBig)}</strong> and sweep automatically to Bitcoin Cold Storage (use <strong>🏪 MERCHANT</strong> for live counter sound &amp; receipt tracking).`,
                    false
                );
                return;
            }

            if (hasSnap && curBal === 0n && floorBig > 1n) {
                const rawRoomBig = floorBig >= 100000n
                    ? ((floorBig * 5n) / 2n)
                    : (floorBig + (minTapBig * 100n > floorBig ? minTapBig * 100n : floorBig));
                const zapRoomBig = rawRoomBig <= maxPayBig ? rawRoomBig : minFirstZapReadyBig;

                const chips = [];
                if (zapRoomBig > minFirstZapReadyBig) {
                    chips.push({ amtBig: zapRoomBig, customLabel: `⚡ ${K.formatNahInt(zapRoomBig)} (OPEN + ZAP ROOM)` });
                }
                if (minFirstZapReadyBig > floorBig) {
                    chips.push({ amtBig: minFirstZapReadyBig, customLabel: `⚡ ${K.formatNahInt(minFirstZapReadyBig)} (ZAP-READY MIN)` });
                }
                chips.push({ amtBig: floorBig, customLabel: `⚡ ${K.formatNahInt(floorBig)} (MIN TO OPEN)` });

                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Opening a 0-Balance Pocket:</strong> Your first incoming zap must be at least <strong>${K.formatNahInt(floorBig)}</strong> to open this Pocket (and <strong>${K.formatNahInt(minFirstZapReadyBig)}+</strong> so you can send <strong>${K.formatNahInt(minTapBig)}+</strong> zaps while keeping your Pocket open):${renderSetAmountChipsRowHtml(chips)}`,
                    false
                );
                bindSetAmountChips(hintEl, aInp, () => render());
                return;
            }

            if (hasSnap && curBal > 0n && curBal < minKeepOpenZapBig) {
                const shortfall = minKeepOpenZapBig - curBal;
                const reqPreset = shortfall > minTapBig ? shortfall : minTapBig;
                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Keep-Open Zap Floor:</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong> — receive at least <strong>+${K.formatNahInt(reqPreset)}</strong> more to reach <strong>${K.formatNahInt(minKeepOpenZapBig)}</strong> for outgoing zaps while keeping your Pocket open:${renderSetAmountChipsRowHtml([{ amtBig: reqPreset, customLabel: `⚡ REQUEST +${K.formatNahInt(reqPreset)}` }])}`,
                    false
                );
                bindSetAmountChips(hintEl, aInp, () => render());
                return;
            }

            P.setNoticeBox(hintEl, "");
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
                P.copyTextWithFeedback(curDisplayedUri, cpBtn, recvQrFormat === "raw" ? "✓ nah: LINK COPIED!" : "✓ ZAP LINK COPIED!");
            };
        }
        if (mdBtn) mdBtn.onclick = () => { if (curMarkdownSnippet) P.copyTextWithFeedback(curMarkdownSnippet, mdBtn, "✓ MARKDOWN COPIED!"); };
        if (prBtn) prBtn.onclick = () => { P.touchActivity(); window.print(); };

        syncRecvZeroHint();
        render();
    }

    // --- 5. DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN (LIVE CHECK + RETRY) ---
    function renderEmptyNahDepositHtml({ lockedCnt, lockedTot, incomingConfNah, confCoins }) {
        const K = keys();
        const P = pocket();
        const bridgeHint = `<div style="margin-top:5px; font-size:11px; color:var(--tone-body);">🔄 Holding <strong>nahs</strong> in a <span class="inline-code">bc1q...</span> address on <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); font-weight:700;">nahkahmotors.com ↗</a>? Send them to your <span class="inline-code">bc1p</span> address above first.</div>`;

        if (lockedCnt > 0) {
            return `
                <div style="color:var(--tone-accent); font-weight:700; margin-bottom:5px;">
                    🔒 Your ${lockedCnt} confirmed <strong>nahs</strong> coin${lockedCnt > 1 ? "s" : ""} (${K.formatNahInt(lockedTot)}) on this <span class="inline-code">bc1p</span> address ${lockedCnt > 1 ? "are" : "is"} temporarily reserved by an active Station top-up lock.
                </div>
                <div style="font-size:11px; color:var(--tone-body);">
                    Wait for your pending top-up to reach 3 Bitcoin timechain confirmations (or up to 15 minutes for an unused lock to clear), then tap <strong>↻ SYNC</strong>.
                </div>
            `;
        }
        if (incomingConfNah > 0n) {
            return `
                <div style="color:var(--tone-accent); font-weight:700; margin-bottom:5px;">
                    ⏳ Incoming <strong>${K.formatNahInt(incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div style="font-size:11px; color:var(--tone-body);">
                    Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain fee balance (e.g. 5,000–10,000 sats) to cover the top-up network fee.
                </div>
            `;
        }
        const acquireSub = `Get <strong>NAH•SOVEREIGN•DIAMOND</strong> (<strong>nahs</strong>) on ${P.buildAcquireNahLinksHtml()} (plus 5,000–10,000 plain sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.`;
        if (confCoins.length > 0) {
            return `
                <div style="color:var(--tone-accent); font-weight:700; margin-bottom:5px;">
                    ⏳ You have ${confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin timechain confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div style="font-size:11px; color:var(--tone-body);">${acquireSub}</div>
                ${bridgeHint}
            `;
        }
        return `
            <div style="color:var(--tone-ink);">
                💎 <strong>No confirmed nahs coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>
                ${acquireSub}
                ${bridgeHint}
            </div>
        `;
    }

    async function openDepositDrawer() {
        const K = keys();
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
        const DEFAULT_DEP_BTN_LABEL = "📥 SIGN & SEND BITCOIN TIMECHAIN TOP-UP";
        const maxPktsPerTx = Number(K.MAX_DEPOSIT_PACKETS_PER_TX || 12);

        const getMinDepositFeerate = (infoObj) => Math.max(
            K.MIN_RELAY_FEERATE_SAT_VB,
            Number((infoObj && infoObj.feerates_sat_vb && infoObj.feerates_sat_vb.minimum_sat_vb) || 0),
            Number((infoObj && infoObj.fee_schedule && infoObj.fee_schedule.min_relay_feerate) || 0)
        );

        const loadDepositWorkspace = async () => {
            if (loadAttemptInFlight || activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;
            loadAttemptInFlight = true;
            const myDepSeq = ++depositLoadSeq;

            body.innerHTML = `<div style="font-size:12px; font-weight:600; text-align:center; padding:12px;">Checking your confirmed coins on the Bitcoin timechain...</div>`;

            try {
                const coins = await P.fetchPocketTimechainCoins(false);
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
                        (sum, d) => sum + (K.parseNonNegBigInt(d && d.amount_nah, K.MAX_NAH_SUPPLY) ?? 0n),
                        0n
                    );
                };
                syncLocalSnapBalances();

                const getMaxPocketCap = () => {
                    const info = P.getPocketStationInfo();
                    return P.getPolicyBound(info, "max_pocket_nahs", P.getPolicyBound(info, "max_pocket_balance_nah", K.MAX_NAH_SUPPLY));
                };
                const sumAvailNah = () => availNahCoins.reduce((sum, c) => sum + c.nah, 0n);
                const sumBatchableNah = () => availNahCoins
                    .slice()
                    .sort((a, b) => K.cmpBigDesc(a.nah, b.nah))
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
                        💡 <strong>At a shop counter with 0 nahs Pocket balance?</strong> Top-ups take 3 Bitcoin timechain confirmations (~30 mins). To pay a counter QR right away from your confirmed <strong>nahs</strong>, copy the shop's <span class="inline-code">bc1p</span> address and send from your Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); font-weight:700;">nahkahmotors.com ↗</a> — then top up this Pocket for 0.1s taps next visit.
                    </div>
                    <div id="dep-summary-card" class="card-dark" style="margin:0 0 11px 0; padding:11px 12px; font-size:11px; line-height:1.52;"></div>
                    <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nahs</div>
                    <div style="display:flex; gap:6px; margin-bottom:8px;">
                        <input type="text" inputmode="numeric" maxlength="26" id="dep-amt-input" class="sovereign-input mono-input-lg" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nahs amount" style="flex:1;">
                        <button type="button" id="btn-dep-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:12.5px;">MAX</button>
                    </div>
                    <div class="flex-between" style="margin-bottom:8px; font-size:11.5px; font-weight:600;">
                        <span>Bitcoin Timechain Fee Speed (sats/vB — pre-filled):</span>
                        <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:88px; text-align:right; padding:7px; font-family:var(--font-mono);">
                    </div>
                    <div id="dep-preview-box" class="quote-box"></div>
                    <button type="button" id="btn-exec-deposit" class="btn-green" disabled>${esc(DEFAULT_DEP_BTN_LABEL)}</button>
                    <div id="dep-result-box" style="display:none; margin-top:11px;"></div>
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
                        ? `<div style="color:var(--champagne);">• Max Per Single Top-Up (${maxPktsPerTx} largest coins): <strong>${K.formatNahInt(sumBatchableNah())}</strong></div>`
                        : "";
                    const pocketCapChangeLine = (availCapNow > 0n && totAvailNah > availCapNow)
                        ? `<div style="color:var(--tone-dark-ok);">• Extra nahs above Pocket limit (${K.formatNahInt(getMaxPocketCap())}) stay safely in your bc1p wallet as Bitcoin timechain change.</div>`
                        : "";
                    let confLineHtml = "";
                    if (incomingConfNah > 0n) {
                        confLineHtml = `<div style="color:var(--champagne);">• Incoming Bitcoin Timechain <strong>nahs</strong> (under 3 blocks): <strong>${K.formatNahInt(incomingConfNah)}</strong> confirming</div>`;
                    } else if (confCoins.length > 0) {
                        confLineHtml = `<div style="color:var(--champagne);">• Confirming (under 3 blocks): ${confCoins.length} coin(s)</div>`;
                    }
                    const lockedNahHtml = lockedCnt > 0
                        ? `<div style="color:var(--tone-dark-err);">• Temporarily Station-Locked nahs (15m): ${lockedCnt} coin(s) (${K.formatNahInt(lockedTot)})</div>`
                        : "";
                    const lockedFeeHtml = lockedFeeCnt > 0
                        ? `<div style="color:var(--tone-dark-err);">• Temporarily Station-Locked sats Fee Coin(s): ${lockedFeeCnt} (${K.formatSatsInt(lockedFeeSats)})</div>`
                        : "";
                    summaryCard.innerHTML = `
                        <div>• Confirmed Bitcoin Timechain <strong>nahs</strong> (3+ blocks): <strong style="color:var(--tone-dark-cyan);">${K.formatNahInt(totAvailNah)}</strong> (${availNahCoins.length} coins)</div>
                        ${batchCapLine}
                        ${pocketCapChangeLine}
                        <div>• Plain sats Fee Balance (3+ blocks): <strong style="color:var(--zap-gold);">${K.formatSatsInt(sumAvailSats())}</strong> (${availDepFeeCoins.length} coins)</div>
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
                    K.markSessionOutpointsSpent(signedObj.spentOutpoints);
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
                        setQuoteErrorHtml(prevBox, `🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}`, gate.switchBtnHtml);
                        depBtn.disabled = true;
                        return;
                    }
                    if (availNahCoins.length === 0) {
                        prevBox.innerHTML = renderEmptyNahDepositHtml({ lockedCnt, lockedTot, incomingConfNah, confCoins });
                        depBtn.disabled = true;
                        return;
                    }

                    const maxPocketBig = getMaxPocketCap();
                    const availCapNow = calcAvailCap();
                    if (availCapNow === 0n) {
                        setQuoteErrorHtml(prevBox, `⚠️ Your Pocket balance plus pending top-ups has reached this Station's Pocket limit (<strong>${K.formatNahInt(maxPocketBig)}</strong>) — keep long-term wealth offline at nahkahmotors.com.`);
                        depBtn.disabled = true;
                        return;
                    }

                    const amtBig = K.parseStrictNahAmount(amtInp.value);
                    const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                    const minRate = getMinDepositFeerate(liveInfo);
                    if (!amtBig) {
                        setQuoteErrorHtml(prevBox, "Enter a valid whole-number <strong>nahs</strong> top-up amount.");
                        depBtn.disabled = true;
                        return;
                    }
                    if (!Number.isFinite(rate) || rate < minRate || rate > K.MAX_FEERATE_SAT_VB) {
                        const rateMsg = (Number.isFinite(rate) && rate > 0 && rate < minRate)
                            ? `⚠️ Current minimum Bitcoin timechain fee speed is <strong>${minRate} sats/vB</strong> — raise fee speed to at least ${minRate} sats/vB.`
                            : `⚠️ Enter a valid Bitcoin timechain fee speed between <strong>${minRate}</strong> and <strong>${K.MAX_FEERATE_SAT_VB}</strong> sats/vB.`;
                        setQuoteErrorHtml(prevBox, rateMsg);
                        depBtn.disabled = true;
                        return;
                    }

                    if (curBal === 0n) {
                        if (liveInfo.effective_new_pocket_floor_nah === null) {
                            setQuoteError(prevBox, "This Station has reached its active Pocket limit — use direct Bitcoin timechain self-custody at nahkahmotors.com.");
                            depBtn.disabled = true;
                            return;
                        }
                        const openFloor = P.getEffectiveOpenFloor(liveInfo);
                        if (amtBig < openFloor) {
                            const pendingHint = pendingDepSum > 0n ? " while your first top-up is still confirming (or wait for 3 confirmations first)" : "";
                            setQuoteErrorHtml(prevBox, `⚠️ New Pocket opening minimum on this Station is <strong>${K.formatNahInt(openFloor)}</strong>${pendingHint}.`);
                            depBtn.disabled = true;
                            return;
                        }
                    }
                    if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                        setQuoteErrorHtml(prevBox, `⚠️ Top-up would exceed this Station's Pocket limit (<strong>${K.formatNahInt(maxPocketBig)}</strong>; remaining room: <strong>${K.formatNahInt(availCapNow)}</strong>) — keep long-term wealth offline at nahkahmotors.com.`);
                        depBtn.disabled = true;
                        return;
                    }

                    const plan = K.planPocketDepositTx({
                        userAddress: myAddr,
                        vaultAddress: liveInfo.vault_address,
                        amountNah: amtBig,
                        nahCoins: availNahCoins,
                        btcFeeCoins: availDepFeeCoins,
                        feerateSatVb: rate
                    });
                    if (!plan.ok) {
                        const lockSuffix = (availDepFeeCoins.length === 0 && lockedFeeCnt > 0)
                            ? `<div style="margin-top:4px; color:var(--tone-accent);">🔒 Note: ${lockedFeeCnt} fee coin${lockedFeeCnt > 1 ? "s" : ""} (${K.formatSatsInt(lockedFeeSats)}) on your address ${lockedFeeCnt > 1 ? "are" : "is"} temporarily locked by an active Station reservation — cancel any prepared withdrawal lock or wait up to 15m and tap ↻ SYNC.</div>`
                            : "";
                        setQuoteError(prevBox, plan.reason, lockSuffix);
                        depBtn.disabled = true;
                        return;
                    }
                    prevBox.innerHTML = `
                        <div class="quote-row"><span>• Credited to Pocket (after 3 blocks):</span><strong style="color:var(--tone-ok);">${K.formatNahInt(plan.wantNah)}</strong></div>
                        <div class="quote-row"><span>• Bitcoin Timechain nahs Change Returned:</span><strong>${K.formatNahInt(plan.changeNah)}</strong></div>
                        <div class="quote-row quote-row-total"><span>• Bitcoin Timechain Network Fee:</span><strong>${K.formatSatsInt(plan.feeSats)}</strong></div>
                    `;
                    depBtn.disabled = false;
                };

                const refreshDepositCoinsNow = async (forceTip = false) => {
                    if (navigator.onLine === false || !P.isUnlockedFor(myAddr)) return;
                    depCoinsRefreshing = true;
                    try {
                        const freshCoins = await P.fetchPocketTimechainCoins(forceTip);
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
                    if (activeDrawerMode !== "deposit" || depState.submitting || depCoinsRefreshing || !P.isUnlockedFor(myAddr)) return;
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
                    maxB.onclick = async () => {
                        if (!(await prepareMaxButtonAction(depState, resetDepBanner, false))) return;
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

                    const amtBig = K.parseStrictNahAmount(amtInp.value);
                    const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                    const minRate = getMinDepositFeerate(liveInfo);
                    if (!reuseSigned) {
                        if (!Number.isFinite(rate) || rate < minRate || rate > K.MAX_FEERATE_SAT_VB) {
                            updatePreview(false);
                            return;
                        }
                        const prePlan = K.planPocketDepositTx({
                            userAddress: myAddr,
                            vaultAddress: liveInfo.vault_address,
                            amountNah: amtBig,
                            nahCoins: availNahCoins,
                            btcFeeCoins: availDepFeeCoins,
                            feerateSatVb: rate
                        });
                        if (prePlan.ok && Number(prePlan.feeSats) >= P.HIGH_MINER_FEE_WARN_SATS) {
                            if (!confirm(`High Bitcoin timechain network fee warning: ${K.formatSatsInt(prePlan.feeSats)}. Send top-up?`)) {
                                return;
                            }
                        }
                    }

                    let attemptSigned = reuseSigned;

                    await runDrawerSubmission({
                        mode: "deposit",
                        state: depState,
                        accountAddr: myAddr,
                        execBtn: depBtn,
                        busyLabel: reuseSigned ? "📡 RETRYING TOP-UP..." : "🔐 SIGNING & SENDING...",
                        defaultBtnLabel: DEFAULT_DEP_BTN_LABEL,
                        doneBtnLabel: "✓ TOP-UP SENT",
                        resBox,
                        executeFn: async () => {
                            if (!attemptSigned) {
                                retryableSignedDep = null;
                                attemptSigned = await K.buildSignedPocketDepositTx({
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
                                headline: "✅ BITCOIN TIMECHAIN TOP-UP SENT!",
                                detailHtml: "Credits automatically after 3 Bitcoin timechain confirmations.",
                                txid: attemptSigned.txid
                            });
                        },
                        recoverAfterErrorFn: async (err) => {
                            if (attemptSigned) {
                                const afterSnap = P.getWalletStateSnap();
                                const pendList = (afterSnap && afterSnap.pending_deposits) || [];
                                if (pendList.some((d) => d && String(d.txid || "").trim().toLowerCase() === attemptSigned.txid)) {
                                    applyLocalSpentDeposit(attemptSigned);
                                    return renderTimechainBroadcastCard({
                                        headline: "✅ BITCOIN TIMECHAIN TOP-UP REGISTERED!",
                                        detailHtml: "Verified in pending Station top-ups — credits automatically after 3 Bitcoin timechain confirmations.",
                                        txid: attemptSigned.txid
                                    });
                                }
                            }
                            if (err && err.isClientReject) retryableSignedDep = null;
                            return "";
                        },
                        renderErrorHtmlFn: (err) => {
                            const baseErr = P.renderErrorNoticeHtml((err && err.message) || "Top-up submission failed");
                            if (!retryableSignedDep || !retryableSignedDep.rawHex) return baseErr;
                            return renderSignedActionRetryCard({
                                baseErrHtml: baseErr,
                                titleText: `Signed Top-Up Ready (Fee: ${K.formatSatsInt(retryableSignedDep.feeSats)})`,
                                primaryBtnId: "btn-retry-submit-dep",
                                primaryBtnClass: "zap-inline-btn",
                                primaryBtnLabel: "📡 RETRY SENDING TOP-UP",
                                secondaryBtnId: "btn-copy-dep-hex",
                                secondaryBtnLabel: "📋 COPY SIGNED TRANSACTION"
                            });
                        },
                        onAfterErrorRender: () => bindSignedActionRetryCard({
                            state: depState,
                            getRetryPayload: () => retryableSignedDep,
                            primaryBtnId: "btn-retry-submit-dep",
                            primaryBusyLabel: "📡 SENDING...",
                            onRetry: (savedDep) => submitDepositFlow(savedDep),
                            secondaryBtnId: "btn-copy-dep-hex",
                            getCopyText: (savedDep) => savedDep && savedDep.rawHex,
                            copiedLabel: "✓ TRANSACTION COPIED!"
                        }),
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
                        ${P.renderErrorNoticeHtml(err.message || "Could not check Bitcoin timechain coins")}
                        <button type="button" id="btn-retry-dep-coins" class="btn-primary" style="margin-top:10px;">
                            ↻ RETRY COIN CHECK
                        </button>
                    `;
                    const retryBtn = byId("btn-retry-dep-coins");
                    if (retryBtn) retryBtn.onclick = () => { P.touchActivity(); loadDepositWorkspace(); };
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

    // --- 6. DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN (sats / nahs + UNIFIED CONFIRM) ---
    function resolveSponsoredWithdrawFeeBig(sq, amtBig) {
        const K = keys();
        const maxWdBig = K.parseNonNegBigInt(sq && sq.max_withdraw_nah, K.MAX_NAH_SUPPLY) ?? 0n;
        const maxWdFeeBig = K.parseNonNegBigInt(sq && sq.max_withdraw_fee_nah, K.MAX_NAH_SUPPLY) ?? 0n;
        const sponsFeeBig = K.parseNonNegBigInt(sq && sq.sponsored_fee_nah, K.MAX_NAH_SUPPLY) ?? 0n;
        return (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;
    }

    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "", preferredRail = "", forceOpen = false, scrollToDrawer = false) {
        const K = keys();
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
        const sponsConfigured = (K.parseNonNegBigInt(stInfo.fee_schedule && stInfo.fee_schedule.sponsored_nah_per_ksat, K.MAX_NAH_SUPPLY) ?? 0n) > 0n;
        const sponsReadyInit = P.isSponsoredWithdrawReadyOnStation(stInfo);
        const snapBalInit = P.getPocketBalanceBig();
        const minWdBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 1n);
        const DEFAULT_WD_BTN_LABEL = "📤 VERIFY & SEND ON BITCOIN TIMECHAIN";

        let selectedRail = sponsReadyInit ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW";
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
                ? `FULL BALANCE SWEEP (${K.formatNahInt(liveBal)})`
                : `MIN ${K.formatNahInt(liveMin)}`;
            return `AMOUNT IN WHOLE-NUMBER nahs (${hint})`;
        };

        const crossStationBannerHtml = prefillDestStation
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11px; padding:7px 10px;">
                🌐 <strong>Cross-Station Bitcoin Timechain Payout:</strong> Recipient is on <strong>${esc(P.formatShopChipLabel(prefillDestStation))}</strong> — paying directly on the Bitcoin timechain to their <span class="inline-code">bc1p</span> address.
               </div>`
            : "";

        const railToggleHtml = sponsConfigured
            ? `
                <div class="cta-grid-2" style="margin-top:0; margin-bottom:10px;">
                    <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:12.5px;">
                        ⛓️ PAY FEE IN sats
                    </button>
                    <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:12.5px;">
                        ⚡ PAY FEE IN nahs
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
                <button type="button" id="btn-wd-self" class="btn-cream btn-auto" style="padding:0 11px; font-size:12px;">SELF</button>
            </div>
            <div id="wd-recip-badge" class="checksum-box"></div>

            <div id="wd-amt-heading" class="sub-heading" style="margin-bottom:4px;">${esc(computeAmtHeadingText())}</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="26" id="wd-amt-input" class="sovereign-input mono-input-lg" value="${esc(prefillAmt)}" placeholder="Enter whole-number nahs" style="flex:1;">
                <button type="button" id="btn-wd-max" class="btn-cream btn-auto" style="padding:0 11px; font-size:12.5px;">MAX</button>
            </div>
            <div id="wd-quote-box" class="quote-box">
                Enter withdrawal amount to calculate Bitcoin timechain payout details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                ${esc(DEFAULT_WD_BTN_LABEL)}
            </button>
            <div id="wd-result-box" style="display:none; margin-top:11px;"></div>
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
            return Boolean(cd.hasPreparedLock || cd.prepExpiredNeedsSync || cd.hasInflightStandardWd || cd.withdrawCdSec > 0);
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
                    ? `⚠️ <strong>Station Reserve Alert:</strong> ${esc(gateNow.reason)} — Bitcoin timechain withdrawal checks remain active.`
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
                    !prepW || prepW.withdrawal_id !== retryableSignedWd.signedConf.withdrawal_id || cd.prepExpiresInSec <= 0
                );
                if (expiredLocal || missingAfterSync) resetWdBanner();
            }

            if (prepW || (retryableSignedWd && Date.now() < retryableSignedWd.expiresAtMs)) {
                const lockWid = prepW ? prepW.withdrawal_id : retryableSignedWd.signedConf.withdrawal_id;
                const lockAmt = prepW ? prepW.amount_nah : retryableSignedWd.amtBig;
                const localRemSec = retryableSignedWd ? Math.max(0, Math.ceil((retryableSignedWd.expiresAtMs - Date.now()) / 1000)) : 0;
                const effRemSec = prepW ? cd.prepExpiresInSec : localRemSec;
                const expTxt = effRemSec > 0 ? ` (${effRemSec}s left)` : " (clearing expired lock...)";
                const hasRetryReady = Boolean(retryableSignedWd && retryableSignedWd.signedConf.withdrawal_id === lockWid && effRemSec > 0);
                const subNote = hasRetryReady
                    ? "Your fee-coin signature is ready below — tap 📡 RETRY CONFIRMING WITHDRAWAL below to finish sending, or cancel this lock."
                    : "Cancel this lock first to release your fee coin and avoid a 5-minute wait.";

                P.setNoticeBox(
                    inflightBox,
                    `
                        <div style="font-weight:700; margin-bottom:5px;">
                            ⏳ Unfinished Prepared Withdrawal Lock (-${K.formatNahInt(lockAmt)}${esc(expTxt)})
                        </div>
                        <div style="margin-bottom:8px; color:var(--tone-err);">${esc(subNote)}</div>
                        <button type="button" id="btn-wd-drawer-cancel-prep" class="btn-coral" style="padding:7px 11px; font-size:12px;">
                            ✕ CANCEL PREPARED LOCK NOW
                        </button>
                    `,
                    true
                );
                bindPreparedLockCancelBtn("btn-wd-drawer-cancel-prep", lockWid, wdState, resetWdBanner);
                syncWdExecDisabled();
                return;
            }

            if (inflightW) {
                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="flex-between" style="margin-bottom:4px;">
                            <strong style="color:var(--tone-accent);">⏳ Previous Withdrawal Confirming (-${K.formatNahInt(inflightW.amount_nah)})</strong>
                            <button type="button" id="btn-wd-refresh-inflight" class="zap-mini-btn">↻ SYNC STATUS</button>
                        </div>
                        <div style="color:var(--tone-body);">
                            Waiting to reach 3 Bitcoin timechain confirmations before starting another withdrawal (<a href="https://mempool.space/tx/${esc(inflightW.txid)}" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); font-weight:700; text-decoration:underline;">View Tx ↗</a>).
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
                            <span>⏳ <strong>Withdrawal Pause:</strong> ~${cd.withdrawCdSec}s remaining before next withdrawal.</span>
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
            if (btnSp && sponsConfigured) btnSp.className = selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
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

        const renderUnderMinWithdrawHtml = ({ isSelf, hasSnap, curBal, liveMinWd, amtBig }) => {
            if (!isSelf) {
                return `<span style="color:var(--tone-err);">⚠️ Minimum cross-Station Bitcoin timechain payout is <strong>${K.formatNahInt(liveMinWd)}</strong> — to pay <strong>${K.formatNahInt(amtBig)}</strong> directly on the Bitcoin timechain without overpaying, send from Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:var(--tone-err); font-weight:700; text-decoration:underline;">nahkahmotors.com ↗</a> (or withdraw to <strong>SELF</strong> first).</span>`;
            }
            if (selectedRail === "SPONSORED_WITHDRAW") {
                if (hasSnap && curBal > 0n && curBal < liveMinWd) {
                    return `<span style="color:var(--tone-err);">⚠️ Minimum nahs-paid withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — tap <strong>⛓️ PAY FEE IN sats</strong> above to sweep your full <strong>${K.formatNahInt(curBal)}</strong> balance to your own bc1p address.</span>`;
                }
                const chipHtml = (!hasSnap || curBal >= liveMinWd) ? renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL") : "";
                return `<span style="color:var(--tone-err);">⚠️ Minimum nahs-paid withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.</span>${chipHtml}`;
            }
            if (curBal === 0n) {
                return `<span style="color:var(--tone-err);">⚠️ Your Pocket balance on this Station is currently <strong>0 nahs</strong>.</span>`;
            }
            if (curBal < liveMinWd) {
                return `<span style="color:var(--tone-err);">⚠️ Minimum partial withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — sweep your full <strong>${K.formatNahInt(curBal)}</strong> balance to your own bc1p address instead:</span>${renderSetAmountChipHtml(curBal, "FULL BALANCE SWEEP")}`;
            }
            return `<span style="color:var(--tone-err);">⚠️ Minimum withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.</span>${renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL")}`;
        };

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
                        return cleanAddr === myAddr ? "✓ Your Pocket Address: " : "✓ Destination Address: ";
                    }
                });
            } catch (err) {
                renderRecipientChecksumBadge(badgeEl, "", "", "");
                setQuoteError(qBox, err.message);
                return;
            }

            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();

            const cleanR = evalRes.cleanAddr;
            const rawR = evalRes.rawAddr;
            const addrErr = evalRes.addrErr;

            if (addrErr) { setQuoteError(qBox, addrErr); return; }
            if (!rawR) {
                qBox.innerHTML = "Paste a destination <span class='inline-code'>bc1p</span> address (or tap <strong>SELF</strong>) and enter a whole-number <strong>nahs</strong> amount.";
                return;
            }

            const amtBig = K.parseStrictNahAmount(amtInp.value);
            if (!amtBig) {
                qBox.innerHTML = "Enter a whole-number <strong>nahs</strong> amount (or tap <strong>MAX</strong>) to calculate Bitcoin timechain payout details.";
                return;
            }

            const liveMinWdPre = P.getPolicyBound(curInfo, "min_l1_withdraw_nah", 1n);
            const hasSnapPre = Boolean(P.getWalletStateSnap());
            const snapBalPre = P.getPocketBalanceBig();
            const isSelfPre = cleanR === myAddr;

            if (amtBig < liveMinWdPre && (selectedRail === "SPONSORED_WITHDRAW" || (hasSnapPre && !(snapBalPre > 0n && amtBig === snapBalPre)))) {
                qBox.innerHTML = renderUnderMinWithdrawHtml({ isSelf: isSelfPre, hasSnap: hasSnapPre, curBal: snapBalPre, liveMinWd: liveMinWdPre, amtBig });
                bindSetAmountChips(qBox, amtInp, () => refreshWdQuote(true));
                return;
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
                        amount_nah: K.toJsonSafeInt(amtBig)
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
                            setQuoteErrorHtml(qBox, "⚠️ nahs-paid withdrawals are temporarily paused on this Station — switch to <strong>⛓️ PAY FEE IN sats</strong> above.");
                            return;
                        }
                        const feeNah = resolveSponsoredWithdrawFeeBig(sq, amtBig);
                        const totDebit = amtBig + feeNah;
                        const debitCheck = P.checkPocketDebitFeasibility(curBal, totDebit, liveInfo, "total deducted");
                        const approxKeepOpen = curBal > (debitCheck.minFloorBig + feeNah) ? (curBal - debitCheck.minFloorBig - feeNah) : 0n;
                        const maxWdBig = K.parseNonNegBigInt(sq.max_withdraw_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                        const maxWdFeeBig = K.parseNonNegBigInt(sq.max_withdraw_fee_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                        const sponsSweepLbl = (maxWdBig > 0n && (maxWdBig + maxWdFeeBig) === curBal) ? "FULL SWEEP" : "MAX WITHDRAWABLE";

                        activeQuote = {
                            ...q,
                            quotedRail: "SPONSORED_WITHDRAW",
                            recipientAddr: cleanR,
                            quotedAmtBig: amtBig,
                            quotedPocketBal: curBal,
                            quoteValid: Boolean(debitCheck.ok),
                            resolvedSponsoredFeeBig: feeNah
                        };

                        const sponsWarnHtml = renderDebitWarningWithChips({
                            debitCheck,
                            amtBig,
                            minKeepBig: liveMinWd,
                            balSweepCandBig: maxWdBig,
                            floorKeepCandBig: approxKeepOpen,
                            floorSweepCandBig: maxWdBig,
                            balSweepLabel: sponsSweepLbl,
                            floorSweepLabel: sponsSweepLbl
                        });

                        qBox.innerHTML = `
                            <div class="quote-row"><span>• Bitcoin Timechain Payout to Recipient:</span><strong style="color:var(--tone-ok);">${K.formatNahInt(amtBig)}</strong></div>
                            <div class="quote-row"><span>• Station Exit Fee (paid in nahs):</span><strong>${K.formatNahInt(feeNah)}</strong></div>
                            <div class="quote-row quote-row-total"><span>• Total Deducted:</span><strong>${K.formatNahInt(totDebit)}</strong></div>
                            ${sponsWarnHtml}
                        `;
                        bindSetAmountChips(qBox, amtInp, () => refreshWdQuote(true));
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
                            ? `<div style="color:var(--tone-warn); margin-top:4px;">⚠️ High network fee notice: Network + exit fee is ${K.formatSatsInt(totSats)}.</div>`
                            : "";

                        const warnHtml = (!debitCheck.balWarnHtml && tooSmallNonSweep)
                            ? `<div style="margin-top:4px;">${renderUnderMinWithdrawHtml({ isSelf: isSelfRecip, hasSnap: true, curBal, liveMinWd, amtBig })}</div>`
                            : renderDebitWarningWithChips({
                                debitCheck,
                                amtBig,
                                minKeepBig: liveMinWd,
                                minSweepBig: isSelfRecip ? 1n : liveMinWd,
                                balSweepCandBig: curBal,
                                floorKeepCandBig: maxKeepOpenBig,
                                floorSweepCandBig: curBal
                            });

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
                            <div class="quote-row"><span>• Bitcoin Timechain Payout to Recipient:</span><strong style="color:var(--tone-ok);">${K.formatNahInt(amtBig)} (0 nahs fee)</strong></div>
                            <div class="quote-row"><span>• Network + Exit Fee (paid in sats):</span><strong>${K.formatSatsInt(totSats)} (1-coin est.)</strong></div>
                            <div style="font-size:10.5px; color:var(--tone-muted); margin-top:4px;">🛡️ Your browser checks the Station's Bitcoin timechain Vault coins and confirms your exact nahs payout before signing.</div>
                            ${highFeeNote}
                            ${warnHtml}
                        `;
                        bindSetAmountChips(qBox, amtInp, () => refreshWdQuote(true));
                        syncWdExecDisabled();
                    }
                } catch (err) {
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw" || wdState.submitting || wdState.justSucceeded) return;
                    setQuoteError(qBox, err.message);
                }
            });
        };

        activeDrawerSyncFn = (isManual = false) => {
            if (activeDrawerMode !== "withdraw" || wdState.submitting) return;
            renderWdInflightStatus();
            if (wdState.justSucceeded) return;
            if (!isManual && activeQuote && activeQuote.quotedRail === selectedRail &&
                isQuoteInputUnchanged(recipInp, amtInp, activeQuote, activeQuote.quotedAmtBig)) {
                syncWdExecDisabled();
                return;
            }
            refreshWdQuote(false);
        };

        recipInp.oninput = () => { P.touchActivity(); refreshWdQuote(true); };
        bindNahAmountInput(amtInp, () => refreshWdQuote(true));

        const applyMaxWithdrawFill = (fillAmtBig, descLabel, destRaw, isThirdParty) => {
            if (isThirdParty) {
                const okExternalSweep = confirm(
                    `Send ${descLabel} (${K.formatNahInt(fillAmtBig)}) to external address ${P.shortAddrText(destRaw)}?`
                );
                if (!okExternalSweep) return false;
            }
            amtInp.value = fillAmtBig.toLocaleString("en-US");
            refreshWdQuote(true);
            return true;
        };

        byId("btn-wd-max").onclick = async () => {
            if (!(await prepareMaxButtonAction(wdState, resetWdBanner, true))) return;
            const curBal = P.getPocketBalanceBig() || (
                K.parseNonNegBigInt(activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs, K.MAX_NAH_SUPPLY) ?? 0n
            );
            if (curBal <= 0n) {
                execBtn.disabled = true;
                setQuoteError(qBox, "Your Pocket balance on this Station is currently 0 nahs.");
                return;
            }
            const destRaw = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
            const isThirdParty = Boolean(destRaw && destRaw !== myAddr);

            if (selectedRail === "POCKET_WITHDRAW") {
                applyMaxWithdrawFill(curBal, "your entire Pocket balance", destRaw, isThirdParty);
            } else {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/quote", {
                        rail: "SPONSORED_WITHDRAW",
                        sender_address: myAddr
                    });
                    const sq = q.sponsored_withdraw || {};
                    const mx = K.parseNonNegBigInt(sq.max_withdraw_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                    const liveMinWd = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
                    if (mx > 0n) {
                        applyMaxWithdrawFill(mx, "your maximum withdrawable Pocket balance", destRaw, isThirdParty);
                    } else if (!userManuallyChoseRail && (!isThirdParty || curBal >= liveMinWd)) {
                        selectedRail = "POCKET_WITHDRAW";
                        syncRailButtons();
                        applyMaxWithdrawFill(curBal, "your entire Pocket balance", destRaw, isThirdParty);
                    } else if (!sq.available) {
                        execBtn.disabled = true;
                        setQuoteErrorHtml(qBox, "⚠️ nahs-paid withdrawals are temporarily paused on this Station — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw.");
                    } else {
                        execBtn.disabled = true;
                        const minFeeBig = K.parseNonNegBigInt(sq.sponsored_fee_nah, K.MAX_NAH_SUPPLY) ?? 0n;
                        const reqTxt = minFeeBig > 0n ? `${K.formatNahInt(liveMinWd)} + ${K.formatNahInt(minFeeBig)} fee` : K.formatNahInt(liveMinWd);
                        setQuoteErrorHtml(qBox, `⚠️ Balance (${K.formatNahInt(curBal)}) is below the nahs-paid withdrawal minimum (${reqTxt}) — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw your full balance.`);
                    }
                } catch (err) {
                    execBtn.disabled = true;
                    setQuoteError(qBox, err.message || "Could not calculate max withdrawal");
                }
            }
        };

        const renderWdBroadcastSuccessHtml = (amtBig, cleanR, txid) => renderTimechainBroadcastCard({
            headline: "✅ BITCOIN TIMECHAIN PAYOUT SENT!",
            detailHtml: `Sent <strong>${K.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}`,
            txid
        });

        const executeWithdrawConfirmPost = async (sc, liveStation, liveInfo) => {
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
            K.markSessionOutpointsSpent(sc.spent_user_outpoints);
            retryableSignedWd = null;
            return finalResp.txid || sc.txid;
        };

        const findRecoveredWdTxid = (wid, fallbackTxid, isSpons, amtBig, cleanR, prevWdIds) => {
            const afterSnap = P.getWalletStateSnap();
            const pendWds = (afterSnap && afterSnap.pending_withdrawals) || [];
            const recentTxs = (afterSnap && afterSnap.recent_transfers) || [];
            if (wid) {
                const hitPend = pendWds.find((w) => w && w.withdrawal_id === wid && w.status !== "PREPARED" && w.status !== "EVICTED_REVERTED");
                if (hitPend && hitPend.txid) return hitPend.txid;
                const hitRcpt = recentTxs.find((t) => t && String(t.transfer_id || "").trim().toLowerCase() === wid);
                if (hitRcpt && fallbackTxid) return fallbackTxid;
            } else if (isSpons && prevWdIds) {
                const hitSpons = pendWds.find((w) =>
                    w && !prevWdIds.has(w.withdrawal_id) && Boolean(w.is_sponsored) &&
                    w.status !== "EVICTED_REVERTED" &&
                    String(w.recipient_address || "").trim().toLowerCase() === cleanR &&
                    (K.parseNonNegBigInt(w.amount_nah, K.MAX_NAH_SUPPLY) === amtBig)
                );
                if (hitSpons && hitSpons.txid) return hitSpons.txid;
            }
            return "";
        };

        const recoverWithdrawalOrClearRetry = ({ err, wid, fallbackTxid, isSpons, amtBig, cleanR, prevWdIds, spentOps, savedRetryObj }) => {
            const hitTxid = findRecoveredWdTxid(wid, fallbackTxid, isSpons, amtBig, cleanR, prevWdIds);
            if (hitTxid) {
                if (spentOps && spentOps.length > 0) K.markSessionOutpointsSpent(spentOps);
                retryableSignedWd = null;
                return renderWdBroadcastSuccessHtml(amtBig, cleanR, hitTxid);
            }
            if (retryableSignedWd && ((err && err.isClientReject) || !isPreparedLockStillWaiting(wid, savedRetryObj))) {
                retryableSignedWd = null;
            }
            return "";
        };

        const renderWithdrawErrorWithOptionalRetry = (err) => {
            const baseErr = P.renderErrorNoticeHtml((err && err.message) || "Withdrawal failed");
            if (!retryableSignedWd) return baseErr;
            const destShort = P.shortAddrText(retryableSignedWd.cleanR);
            return renderSignedActionRetryCard({
                baseErrHtml: baseErr,
                titleText: `Signed Withdrawal Ready (${K.formatNahInt(retryableSignedWd.amtBig)} -> ${destShort})`,
                primaryBtnId: "btn-retry-confirm-wd",
                primaryBtnClass: "btn-zap",
                primaryBtnLabel: "📡 RETRY CONFIRMING WITHDRAWAL"
            });
        };

        const bindRetryConfirmWdButton = () => bindSignedActionRetryCard({
            state: wdState,
            getRetryPayload: () => retryableSignedWd,
            primaryBtnId: "btn-retry-confirm-wd",
            primaryBusyLabel: "📡 CONFIRMING...",
            onRetry: (savedWd) => submitWithdrawConfirmRetry(savedWd)
        });

        const runWithdrawSubmission = async ({ busyLabel, executeFn, getRecoverParams }) => {
            await runDrawerSubmission({
                mode: "withdraw",
                state: wdState,
                accountAddr: myAddr,
                execBtn,
                busyLabel,
                defaultBtnLabel: DEFAULT_WD_BTN_LABEL,
                doneBtnLabel: "✓ SENT ON BITCOIN TIMECHAIN",
                resBox,
                executeFn,
                recoverAfterErrorFn: async (err) => recoverWithdrawalOrClearRetry({ err, ...getRecoverParams() }),
                renderErrorHtmlFn: renderWithdrawErrorWithOptionalRetry,
                onAfterErrorRender: bindRetryConfirmWdButton,
                onAfterSuccessSync: (stillOpen) => { if (stillOpen) renderWdInflightStatus(); },
                onRequote: () => { renderWdInflightStatus(); if (!retryableSignedWd) refreshWdQuote(false); }
            });
        };

        const submitWithdrawConfirmRetry = async (savedRetry) => {
            const liveInfo = P.getPocketStationInfo();
            const liveStation = P.getActivePocketStationUrl();
            if (!savedRetry || !P.isUnlockedFor(myAddr) || !liveInfo || wdState.submitting) return;
            P.touchActivity();
            const gateNow = P.getPocketStationGate();
            if (!checkDrawerSubmitGate(gateNow.allowWithdraw, gateNow.reason, resBox, execBtn)) return;

            const sc = savedRetry.signedConf;
            await runWithdrawSubmission({
                busyLabel: "📡 CONFIRMING WITHDRAWAL...",
                executeFn: async () => {
                    const outTxid = await executeWithdrawConfirmPost(sc, liveStation, liveInfo);
                    return renderWdBroadcastSuccessHtml(savedRetry.amtBig, savedRetry.cleanR, outTxid);
                },
                getRecoverParams: () => ({
                    wid: sc.withdrawal_id,
                    fallbackTxid: sc.txid,
                    isSpons: false,
                    amtBig: savedRetry.amtBig,
                    cleanR: savedRetry.cleanR,
                    prevWdIds: null,
                    spentOps: sc.spent_user_outpoints,
                    savedRetryObj: savedRetry
                })
            });
        };

        execBtn.onclick = async () => {
            const ctx = await prepareQuotedDrawerSubmit({
                quoteObj: activeQuote,
                state: wdState,
                expectedAddr: myAddr,
                recipInp,
                amtInp,
                expectedAmtBig: activeQuote ? activeQuote.quotedAmtBig : 0n,
                extraMismatch: Boolean(activeQuote && activeQuote.quotedRail !== selectedRail),
                isBlockedFn: isWithdrawBlockedByLockOrCd,
                onBlockedFn: renderWdInflightStatus,
                onRequoteFn: () => refreshWdQuote(false),
                gateMode: "withdraw",
                resBox,
                execBtn
            });
            if (!ctx) return;

            const cleanR = activeQuote.recipientAddr;
            const amtBig = activeQuote.quotedAmtBig;
            const quotedTotalSats = Number(activeQuote.quotedTotalSats || 0);
            const prevWdIds = new Set(((ctx.snap.pending_withdrawals) || []).map((w) => w && w.withdrawal_id).filter(Boolean));
            const sponsAvailNow = Boolean(sponsConfigured && activeQuote.sponsored_withdraw && activeQuote.sponsored_withdraw.available);

            let preparedWdId = "";
            let preparedTxid = "";
            let selectedFeeOps = [];
            retryableSignedWd = null;

            await runWithdrawSubmission({
                busyLabel: "🔐 VERIFYING & SIGNING TIMECHAIN TX...",
                executeFn: async () => {
                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const maxFeeBig = activeQuote.resolvedSponsoredFeeBig ?? resolveSponsoredWithdrawFeeBig(activeQuote.sponsored_withdraw, amtBig);
                        const finalResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/sponsored",
                            action: "withdraw_spons",
                            parts: [myAddr, cleanR, amtBig.toString(), maxFeeBig.toString(), String(ctx.nonce)],
                            payload: {
                                user_address: myAddr,
                                recipient_address: cleanR,
                                amount_nah: K.toJsonSafeInt(amtBig),
                                max_sponsored_fee_nah: K.toJsonSafeInt(maxFeeBig),
                                auth_nonce: ctx.nonce
                            },
                            stationUrl: ctx.stationUrl,
                            stationPubkeyHex: ctx.info.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                        return renderWdBroadcastSuccessHtml(amtBig, cleanR, finalResp.txid);
                    }

                    const coins = await P.fetchPocketTimechainCoins(false);
                    if ((coins.btc_fee_coins || []).length === 0 && Number(coins.cloud_unverified_fee_coins_count || 0) > 0) {
                        const skippedTxt = K.formatSatsInt(coins.cloud_unverified_fee_sats || 0n);
                        const altHint = sponsAvailNow
                            ? "switch to ⚡ PAY FEE IN nahs above"
                            : "send a small self-transfer in Cool Wallet at nahkahmotors.com so your plain sats change lands on output #1";
                        throw new Error(
                            `This Station could not verify your fee coin on output #0 (${skippedTxt} skipped) — ${altHint}.`
                        );
                    }

                    const std = activeQuote.standard_withdraw || {};
                    const quotedStationFeeSats = Math.max(0, Math.floor(Number(std.station_fee_sats || 0)));
                    const pick = K.selectFeeCoinsForWithdrawal({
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

                    const exactMinerSats = pick.userPaidFeeSats ?? pick.feeSats;
                    const actualTotalSats = exactMinerSats + quotedStationFeeSats;
                    const feeDeltaSats = actualTotalSats - quotedTotalSats;
                    const crossedHighFee = actualTotalSats > P.HIGH_MINER_FEE_WARN_SATS && quotedTotalSats <= P.HIGH_MINER_FEE_WARN_SATS;
                    if (quotedTotalSats > 0 && (feeDeltaSats > WITHDRAW_FEE_JUMP_CONFIRM_SATS || crossedHighFee)) {
                        const coinCnt = pick.selected.length;
                        const dustFoldNote = exactMinerSats > pick.feeSats
                            ? ` (includes ${K.formatSatsInt(exactMinerSats - pick.feeSats)} tiny change folded into fee)`
                            : "";
                        const okFee = confirm(
                            `Fee Confirmation:\n\n` +
                            `Using ${coinCnt} fee coin${coinCnt > 1 ? "s" : ""} sets network fee to ${K.formatSatsInt(exactMinerSats)}${dustFoldNote} ` +
                            `+ ${K.formatSatsInt(quotedStationFeeSats)} exit fee = ${K.formatSatsInt(actualTotalSats)} total ` +
                            `(quoted 1-coin estimate was ${K.formatSatsInt(quotedTotalSats)}).\n\n` +
                            `Continue with ${K.formatSatsInt(actualTotalSats)} fee?`
                        );
                        if (!okFee) {
                            const cancelErr = new Error(
                                `Withdrawal cancelled — ${K.formatSatsInt(actualTotalSats)} fee across ${coinCnt} fee coin${coinCnt > 1 ? "s" : ""} was not approved.`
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
                        parts: [myAddr, cleanR, amtBig.toString(), String(pick.feeSats), reqOps.join(","), String(ctx.nonce)],
                        payload: {
                            user_address: myAddr,
                            recipient_address: cleanR,
                            amount_nah: K.toJsonSafeInt(amtBig),
                            fee_sats: pick.feeSats,
                            user_sat_outpoints: reqOps,
                            auth_nonce: ctx.nonce
                        },
                        stationUrl: ctx.stationUrl,
                        stationPubkeyHex: ctx.info.station_pubkey_hex,
                        expectedAddress: myAddr
                    });
                    preparedWdId = String(prepResp.withdrawal_id || "").trim().toLowerCase();
                    preparedTxid = String(prepResp.txid || "").trim().toLowerCase();

                    let signedConf;
                    try {
                        signedConf = await K.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: myAddr,
                            recipientAddress: cleanR,
                            amountNah: amtBig,
                            selectedFeeCoins: pick.selected,
                            vaultAddress: ctx.info.vault_address,
                            expectedMinerFeeSats: pick.feeSats,
                            expectedStationFeeSats: quotedStationFeeSats
                        });
                    } catch (verifyErr) {
                        await P.cancelPreparedWithdrawal(prepResp.withdrawal_id, null).catch(() => {});
                        preparedWdId = "";
                        preparedTxid = "";
                        throw verifyErr;
                    }

                    const nowMs = Date.now();
                    const expiresAtMs = P.serverTsToLocalMs(prepResp.expires_at, 120);
                    retryableSignedWd = { signedConf, amtBig, cleanR, createdAtMs: nowMs, expiresAtMs };

                    const outTxid = await executeWithdrawConfirmPost(signedConf, ctx.stationUrl, ctx.info);
                    return renderWdBroadcastSuccessHtml(amtBig, cleanR, outTxid);
                },
                getRecoverParams: () => ({
                    wid: preparedWdId,
                    fallbackTxid: preparedTxid,
                    isSpons: selectedRail === "SPONSORED_WITHDRAW",
                    amtBig,
                    cleanR,
                    prevWdIds,
                    spentOps: selectedFeeOps,
                    savedRetryObj: retryableSignedWd
                })
            });
        };

        renderWdInflightStatus();
        refreshWdQuote(false);

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box");
    }

    const drawersApi = {
        getActiveDrawerMode,
        syncActiveDrawer,
        stopCameraStream,
        closePocketDrawer,
        bindNahAmountInput,
        routeDecodedUriOrSend,
        handleBoardCheckIn,
        openScanDrawer,
        openSendDrawer,
        openReceiveQrDrawer,
        openDepositDrawer,
        openWithdrawDrawer
    };

    Object.freeze(drawersApi);
    window.NahPayDrawers = drawersApi;
})();
