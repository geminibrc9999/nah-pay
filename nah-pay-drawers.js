// nah-pay-drawers.js (v5.6) — Layer 3A: Pocket Drawers A–E, GET Quote Runner & Submission Engine

(function () {
    "use strict";

    const BUILD_ID = "5.6";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js & nah-pay-pocket.js) must load before nah-pay-drawers.js.");
    }
    K.assertBuildVersion(K, "nah-pay-keys.js / nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");

    const DEPOSIT_COINS_AUTO_REFRESH_MS = 25000;
    const MAX_CONFIRMING_DEPOSITS_PER_WALLET = 8;
    const WITHDRAW_FEE_JUMP_CONFIRM_SATS = 600;

    const byId = P.byId;
    const esc = P.esc;

    // --- 1. SHARED DRAWER SHELL, GET QUOTE RUNNER, AMOUNT CHIPS & SUBMISSION ENGINE ---
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let activeDrawerSyncFn = null;
    let activeDrawerHasRetryFn = null;
    let drawerGateInFlight = false;
    let recvQrFormat = "web";        // "web" | "raw"
    let lastRecvMemo = "";
    let activeMediaStream = null;
    let scanLoopTimer = null;
    let drawerCooldownTimer = null;
    let quoteDebounceTimer = null;
    let sendQuoteSeq = 0;
    let depositLoadSeq = 0;
    let withdrawQuoteSeq = 0;

    const getActiveDrawerMode = () => activeDrawerMode;

    function canAutoRouteIncomingZap() {
        if (P.isPocketActionBusy() || drawerGateInFlight) return false;
        if (typeof activeDrawerHasRetryFn === "function" && activeDrawerHasRetryFn()) return false;
        return true;
    }

    function syncActiveDrawer(isManual = false) {
        if (!P.isPocketActionBusy() && typeof activeDrawerSyncFn === "function") {
            return Promise.resolve(activeDrawerSyncFn(Boolean(isManual))).catch(() => {});
        }
        return Promise.resolve();
    }

    function makeQuotedDrawerSyncFn({ mode, state, onSyncStatus, canReuseQuote, onReuseQuote, onTriggerQuote }) {
        return (isManual = false) => {
            if (activeDrawerMode !== mode || state.submitting) return;
            onSyncStatus();
            if (state.justSucceeded) return;
            if (!isManual && canReuseQuote()) {
                onReuseQuote();
                return;
            }
            onTriggerQuote();
        };
    }

    function isFinePointerDesktop() {
        try { return Boolean(window.matchMedia && window.matchMedia("(pointer: fine)").matches); } catch (e) { return false; }
    }

    const extractNormalizedInputAddress = (rawVal, stationUrl = "") => K.tryParseNahInput(rawVal, stationUrl, false).address;

    function isQuoteInputUnchanged(recipInp, amtInp, quoteObj, expectedAmtBig, checkBalance = true) {
        if (!quoteObj || !recipInp || !amtInp) return false;
        const liveCleanR = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
        const liveAmtBig = K.parseStrictNahAmount(amtInp.value);
        if (liveCleanR !== quoteObj.recipientAddr || liveAmtBig !== expectedAmtBig) return false;
        return !checkBalance || P.getPocketBalanceBig() === quoteObj.quotedPocketBal;
    }

    function setQuoteErrorHtml(boxEl, innerHtml, trailingHtml = "") {
        if (boxEl) boxEl.innerHTML = `<span class="txt-purple">${innerHtml}</span>${trailingHtml}`;
    }

    const setQuoteError = (boxEl, plainMsg, trailingHtml = "") => setQuoteErrorHtml(boxEl, `⚠️ ${esc(plainMsg)}`, trailingHtml);

    function renderQuoteRowsHtml(rows, footerHtml = "") {
        const html = (rows || []).map((r) => {
            const rowCls = r.isTotal ? "quote-row quote-row-total" : "quote-row";
            const valCls = r.valueClass ? ` class="${r.valueClass}"` : "";
            return `<div class="${rowCls}"><span>• ${r.label}:</span><strong${valCls}>${r.valueHtml}</strong></div>`;
        }).join("");
        return html + footerHtml;
    }

    function formatPreparedLockHeadline(prefixLabel, amountNah, remSec, expiredSuffix = "clearing expired lock...") {
        const remTxt = remSec > 0 ? `${remSec}s left` : expiredSuffix;
        return `⏳ ${prefixLabel} (-${K.formatNahInt(amountNah)} • ${remTxt})`;
    }

    function stopCameraStream() {
        if (scanLoopTimer) { clearTimeout(scanLoopTimer); scanLoopTimer = null; }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

    function stopDrawerCooldownTimer() {
        if (drawerCooldownTimer) { clearInterval(drawerCooldownTimer); drawerCooldownTimer = null; }
    }

    function syncDrawerCooldownTicker(mode, shouldRun, onTick) {
        if (!shouldRun) { stopDrawerCooldownTimer(); return; }
        if (!drawerCooldownTimer) {
            drawerCooldownTimer = setInterval(() => {
                if (activeDrawerMode !== mode) { stopDrawerCooldownTimer(); return; }
                onTick();
            }, 1000);
        }
    }

    function scheduleDrawerQuote(fn, delayMs = 160) {
        if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
        quoteDebounceTimer = setTimeout(fn, delayMs);
    }

    function runScheduledStationQuote({ mode, state, isCurrentSeq, quoteEl, buildPayload, onQuote }) {
        scheduleDrawerQuote(async () => {
            if (!isCurrentSeq() || activeDrawerMode !== mode || state.submitting || state.justSucceeded) return;
            try {
                const liveStation = P.getActivePocketStationUrl();
                const liveInfo = P.getPocketStationInfo();
                const q = await P.fetchStationQuote(liveStation, buildPayload(liveInfo));
                if (!isCurrentSeq() || activeDrawerMode !== mode || state.submitting || state.justSucceeded) return;
                onQuote(q, liveInfo, liveStation);
            } catch (err) {
                if (!isCurrentSeq() || activeDrawerMode !== mode || state.submitting || state.justSucceeded) return;
                setQuoteError(quoteEl, err.message);
            }
        });
    }

    function closePocketDrawer(forceArg = false) {
        const isForced = forceArg === true || Boolean(
            forceArg && typeof forceArg === "object" && forceArg.type === P.EVT_TEARDOWN_DRAWERS
        );
        if (!isForced && P.isPocketActionBusy()) return;
        if (isForced) lastRecvMemo = "";
        stopCameraStream();
        stopDrawerCooldownTimer();
        if (quoteDebounceTimer) { clearTimeout(quoteDebounceTimer); quoteDebounceTimer = null; }
        sendQuoteSeq++;
        depositLoadSeq++;
        withdrawQuoteSeq++;
        activeDrawerMode = "";
        activeDrawerSyncFn = null;
        activeDrawerHasRetryFn = null;
        const box = byId("pocket-drawer-box");
        if (box) { box.style.display = "none"; box.innerHTML = ""; }
    }

    function toggleCloseDrawerIfOpen(mode, forceOpen = false) {
        if (P.isPocketActionBusy()) return true;
        const box = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === mode && box && box.style.display === "block") {
            closePocketDrawer(false);
            return true;
        }
        return false;
    }

    async function prepareAuthenticatedDrawer(mode, { gateMode = "", forceOpen = false, requireStationInfo = false } = {}) {
        if (P.isPocketActionBusy() || drawerGateInFlight) return null;
        P.touchActivity();
        if (!P.getUnlockedAccount() || toggleCloseDrawerIfOpen(mode, forceOpen)) return null;
        if (gateMode) {
            drawerGateInFlight = true;
            try {
                if (!(await P.ensurePocketStationReady(gateMode))) return null;
            } finally {
                drawerGateInFlight = false;
            }
        }
        const acc = P.getUnlockedAccount();
        if (!acc || P.isPocketActionBusy() || (requireStationInfo && !P.getPocketStationInfo())) return null;
        return acc;
    }

    function openDrawerShell(mode, titleText, forceOpen = false) {
        if (P.isPocketActionBusy()) return null;
        P.touchActivity();
        if (toggleCloseDrawerIfOpen(mode, forceOpen)) return null;
        stopCameraStream();
        stopDrawerCooldownTimer();
        if (quoteDebounceTimer) { clearTimeout(quoteDebounceTimer); quoteDebounceTimer = null; }
        activeDrawerMode = mode;
        activeDrawerSyncFn = null;
        activeDrawerHasRetryFn = null;
        const box = byId("pocket-drawer-box");
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div class="drawer-head no-print">
                <span class="sub-heading mb-0">${esc(titleText)}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream btn-compact">✕</button>
            </div>
            <div id="pocket-drawer-body"></div>
        `;
        const closeBtn = byId("btn-close-pocket-drawer");
        if (closeBtn) closeBtn.onclick = () => closePocketDrawer(false);
        return byId("pocket-drawer-body");
    }

    function bindNahAmountInput(inpEl, onChange, touchSession = true) {
        if (!inpEl) return;
        inpEl.oninput = () => {
            if (touchSession) P.touchActivity();
            P.formatInputDigitsAsNah(inpEl);
            onChange();
        };
    }

    async function prepareMaxButtonAction(state, resetBannerFn, syncIfMissing = true) {
        if ((state && state.submitting) || P.isPocketActionBusy()) return false;
        P.touchActivity();
        if (typeof resetBannerFn === "function") resetBannerFn();
        if (syncIfMissing && !P.getWalletStateSnap() && navigator.onLine !== false) {
            await P.refreshPocketState(false);
        }
        return !((state && state.submitting) || P.isPocketActionBusy());
    }

    function renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixText, memoText = "") {
        if (!badgeEl) return;
        if (!rawAddr || addrErr) {
            badgeEl.style.display = "none";
            badgeEl.innerHTML = "";
            return;
        }
        const memoHtml = memoText
            ? `<div class="txt-blue mt-2" style="font-family:var(--font-ui);">📝 Note: ${esc(memoText)}</div>`
            : "";
        badgeEl.style.display = "block";
        badgeEl.innerHTML = `
            <div class="flex-between">
                <div class="flex-1">${esc(prefixText)}${P.formatAddressHighlight(cleanAddr)}</div>
                <button type="button" class="zap-mini-btn" data-copy-text="${esc(cleanAddr)}">📋 COPY</button>
            </div>
            ${memoHtml}
        `;
    }

    function safeEvaluateRecipient({ rawInputVal, badgeEl, quoteEl, getPrefixText, getMemoText = null, onParseFail = null }) {
        const curStation = P.getActivePocketStationUrl();
        const curInfo = P.getPocketStationInfo();
        try {
            const parsed = K.tryParseNahInput(rawInputVal, curStation, true);
            const cleanAddr = parsed.address;
            const rawAddr = parsed.rawAddress;
            const addrErr = rawAddr ? K.explainInvalidRecipientAddress(rawAddr, curInfo) : "";
            const prefixTxt = typeof getPrefixText === "function" ? getPrefixText(cleanAddr, parsed, curInfo) : "";
            const memoTxt = typeof getMemoText === "function" ? getMemoText(parsed) : "";
            renderRecipientChecksumBadge(badgeEl, rawAddr, cleanAddr, addrErr, prefixTxt, memoTxt);
            return { ok: true, parsed, cleanAddr, rawAddr, addrErr, curStation, curInfo };
        } catch (err) {
            if (typeof onParseFail === "function") onParseFail();
            renderRecipientChecksumBadge(badgeEl, "", "", "");
            setQuoteError(quoteEl, err.message);
            return { ok: false, err };
        }
    }

    function renderSetAmountChipsRowHtml(chipsList, actionPrefix = "⚡ SET ") {
        const valid = (chipsList || []).filter((c) => c && c.amtBig && c.amtBig > 0n);
        if (!valid.length) return "";
        const btns = valid.map((c, idx) => {
            const suffix = c.suffixLabel ? ` (${c.suffixLabel})` : "";
            const cls = c.forceMini ? "zap-mini-btn" : (idx === 0 ? "zap-inline-btn" : "zap-mini-btn");
            const label = c.customLabel || `${actionPrefix}${K.formatNahInt(c.amtBig)}${suffix}`;
            return `<button type="button" class="${cls}" data-set-nah-amt="${c.amtBig.toString()}">${esc(label)}</button>`;
        }).join("");
        return `<div class="chip-row">${btns}</div>`;
    }

    const renderSetAmountChipHtml = (amtBig, suffixLabel = "") => renderSetAmountChipsRowHtml([{ amtBig, suffixLabel }]);

    function buildZeroPocketOpenChips({
        openFloorBig,
        zapReadyBig,
        maxCapBig = K.MAX_NAH_SUPPLY,
        roomBig = 0n,
        allowZapReady = true,
        minOnlyLabel = "MIN TO OPEN",
        zapReadyLabel = "OPEN + ZAP-READY",
        useShortPrefix = false
    }) {
        const fmtChip = (amtBig, suffixLabel) => (useShortPrefix
            ? { amtBig, customLabel: `⚡ ${K.formatNahInt(amtBig)} (${suffixLabel})` }
            : { amtBig, suffixLabel });
        const chips = [];
        if (roomBig > zapReadyBig && roomBig <= maxCapBig) {
            chips.push(fmtChip(roomBig, "OPEN + ZAP ROOM"));
        }
        const hasZapReady = Boolean(allowZapReady && zapReadyBig > openFloorBig && zapReadyBig <= maxCapBig);
        if (hasZapReady) {
            chips.push(fmtChip(zapReadyBig, zapReadyLabel));
        }
        if (openFloorBig > 0n && openFloorBig <= maxCapBig) {
            chips.push(fmtChip(openFloorBig, hasZapReady ? "MIN TO OPEN" : minOnlyLabel));
        }
        return chips;
    }

    function bindSetAmountChips(containerEl, amtInp, onAfterSet) {
        if (!containerEl || !amtInp) return;
        containerEl.querySelectorAll("button[data-set-nah-amt]").forEach((btn) => {
            btn.onclick = () => {
                if (P.isPocketActionBusy()) return;
                P.touchActivity();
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
            if ((stateObj && stateObj.submitting) || P.isPocketActionBusy()) return;
            P.touchActivity();
            const cancelled = await P.cancelPreparedWithdrawal(withdrawalId, btn);
            if (cancelled && typeof onCancelled === "function") onCancelled();
        };
    }

    function renderSignedActionRetryCard({ baseErrHtml, titleText, primaryBtnId, primaryBtnClass, primaryBtnLabel, secondaryBtnId = "", secondaryBtnLabel = "" }) {
        const secBtnHtml = (secondaryBtnId && secondaryBtnLabel)
            ? `<button type="button" id="${esc(secondaryBtnId)}" class="zap-mini-btn">${esc(secondaryBtnLabel)}</button>`
            : "";
        return `
            ${baseErrHtml}
            <div class="card-dark mt-2 mb-0 fs-xs">
                <div class="txt-gold fw-700 mb-1">${esc(titleText)}</div>
                <div class="btn-row">
                    <button type="button" id="${esc(primaryBtnId)}" class="${esc(primaryBtnClass)}">${esc(primaryBtnLabel)}</button>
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
        const retryBtn = byId(primaryBtnId);
        if (retryBtn && getRetryPayload()) {
            retryBtn.onclick = () => {
                const payload = getRetryPayload();
                if ((state && state.submitting) || P.isPocketActionBusy() || !payload) return;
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
            <div class="card-dark mb-0">
                <div class="txt-blue fw-700 mb-1">${esc(headline)}</div>
                <div class="fs-xs break-all">
                    ${detailHtml}<br>
                    TxID: <a href="https://mempool.space/tx/${esc(txid)}" target="_blank" rel="noopener noreferrer" class="txt-gold fw-700">${esc(txid)} ↗</a>
                </div>
            </div>
        `;
    }

    function hideResultBoxDom(resBox) {
        if (resBox && resBox.style.display !== "none") {
            resBox.style.display = "none";
            resBox.innerHTML = "";
        }
    }

    function resetDrawerBanner(state, resBox, btnEl, defaultBtnLabel) {
        state.justSucceeded = false;
        hideResultBoxDom(resBox);
        if (btnEl) btnEl.textContent = defaultBtnLabel;
    }

    function checkDrawerSubmitGate(allowed, reason, resBox, execBtn) {
        if (allowed) return true;
        if (resBox) {
            resBox.style.display = "block";
            resBox.innerHTML = P.renderErrorNoticeHtml(reason || "Station connection is not ready.");
        }
        if (execBtn) execBtn.disabled = true;
        return false;
    }

    async function ensureSyncedPocketSnapForSubmit(resBox, execBtn) {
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
        if (!quoteObj || !P.getUnlockedAccount() || !P.getPocketStationInfo() || state.submitting || P.isPocketActionBusy()) return null;
        if (expectedAddr && !P.isUnlockedFor(expectedAddr)) return null;
        P.touchActivity();

        const hasInputDrift = (checkBal = false) => Boolean(
            extraMismatch || !isQuoteInputUnchanged(recipInp, amtInp, quoteObj, expectedAmtBig, checkBal)
        );
        if (hasInputDrift(false)) { onRequoteFn(); return null; }

        const hadSnapBefore = P.getWalletStateSnap() !== null;
        const snap = await ensureSyncedPocketSnapForSubmit(resBox, execBtn);
        const acc = P.getUnlockedAccount();
        const info = P.getPocketStationInfo();
        const stationUrl = P.getActivePocketStationUrl();
        if (!snap || !acc || !info || state.submitting || P.isPocketActionBusy() || (expectedAddr && !P.isUnlockedFor(expectedAddr))) return null;
        if (hasInputDrift(!hadSnapBefore)) { onRequoteFn(); return null; }

        const gate = P.getPocketStationGate();
        const allowed = gateMode === "withdraw" ? gate.allowWithdraw : gate.allowSend;
        if (!checkDrawerSubmitGate(allowed, gate.reason, resBox, execBtn)) return null;

        if (isBlockedFn()) { onBlockedFn(); return null; }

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
                hideResultBoxDom(resBox);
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

        if (canAutoRouteIncomingZap() && P.maybeConsumePendingDeepLink()) return;
        if (recheckAfterError && activeDrawerMode === mode && P.isUnlockedFor(accountAddr) && typeof onRequote === "function") {
            onRequote();
        }
    }

    function tryRouteTimechainUriToWithdraw(dec, scrollToDrawer = false, fallbackAmtStr = "") {
        if (!dec || !P.isTimechainRailPreference(dec.preferred_rail)) return null;
        const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : String(fallbackAmtStr || "");
        const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
        return openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer, dec.memo || "");
    }

    function routeDecodedUriOrSend(rawVal, scrollToDrawer = false) {
        if (P.isPocketActionBusy()) return;
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = K.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
            const wdPromise = tryRouteTimechainUriToWithdraw(dec, scrollToDrawer);
            if (wdPromise) { wdPromise.catch(() => {}); return; }
            openSendDrawer(dec.nah_uri, true, scrollToDrawer).catch(() => {});
            return;
        } catch (e) {}
        openSendDrawer(val, true, scrollToDrawer).catch(() => {});
    }

    async function handleBoardCheckIn() {
        if (P.isPocketActionBusy()) return;
        const uri = await P.prepareBoardCheckInUri();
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
        const acc = await prepareAuthenticatedDrawer("scan", {
            gateMode: P.isColdRegisterUnlocked() ? "send" : ""
        });
        if (!acc) return;

        const body = openDrawerShell("scan", "📷 SCAN PAYMENT OR ZAP QR", true);
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        if (activeDrawerMode !== "scan") return;

        body.innerHTML = `
            ${hasDetector ? `
                <div class="scan-viewport">
                    <video id="scan-video-el" playsinline muted autoplay></video>
                </div>
                <div id="scan-cam-status" class="fs-xs fw-700 txt-blue text-center mb-2">
                    📷 Point camera at shop or member QR...
                </div>
            ` : `
                <div class="notice-box mt-0">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Phone Camera QR</strong> straight from your phone's Camera app to open it automatically, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div class="input-row">
                <input type="text" id="scan-manual-input" class="sovereign-input flex-1" placeholder="Paste #nah: link, nah: link, or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
                <button type="button" id="btn-scan-paste" class="btn-cream btn-auto">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ REVIEW ZAP / PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const stEl = byId("scan-cam-status");

        const go = (rawVal, fromCamera = false) => {
            if (P.isPocketActionBusy()) return false;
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
                const forbiddenErr = K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo());
                if (forbiddenErr) throw new Error(forbiddenErr);
                closePocketDrawer(false);
                P.hidePocketNotice();
                routeDecodedUriOrSend(dec.nah_uri, true);
                return true;
            } catch (err) {
                if (fromCamera) {
                    if (stEl) {
                        stEl.className = "fs-xs fw-700 txt-gold text-center mb-2";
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
                    } catch (e) {
                        P.showPocketNotice("📋 Clipboard access blocked by browser — long-press or press Cmd/Ctrl+V inside the box to paste.", false);
                    }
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
                    stEl.className = "fs-xs fw-700 txt-purple text-center mb-2";
                    stEl.textContent = "Camera permission declined — paste QR link below.";
                }
            }
        }
    }

    // --- 3. DRAWER B: ZAP / PAY PURE NAHS (KEEP-OPEN MAX, 100,101 CHIP & DOWNLINK TIMEOUT RECOVERY) ---
    function computeQuickZapPresets(infoObj) {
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

    function renderSendSuccessCardHtml({ amtBig, receipt, rcptOk, stationUrl, remainingBal }) {
        const tid = receipt && receipt.transfer_id;
        const matchCode = K.formatReceiptMatchCode(tid);
        const proofLink = P.renderReceiptProofAnchorHtml(stationUrl, tid, true);
        return `
            <div class="card-dark mb-0 text-center">
                <div class="mono fw-700 txt-gold mb-1" style="font-size:15px;">
                    ⚡ ZAPPED ${K.formatNahInt(amtBig)}
                </div>
                <div class="mb-1">
                    <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                </div>
                <div class="fs-xs break-all">
                    ${rcptOk ? "✓ Signed Station Receipt Verified" : "⚠️ Receipt signature check warning"}${proofLink}<br>
                    Remaining Pocket: <strong class="txt-blue">${K.formatNahInt(remainingBal)}</strong>
                </div>
            </div>
        `;
    }

    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        const shouldForceOpen = Boolean(forceOpen || prefillRaw);
        const acc = await prepareAuthenticatedDrawer("send", {
            gateMode: "send",
            forceOpen: shouldForceOpen
        });
        if (!acc) return;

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
                const wdPromise = tryRouteTimechainUriToWithdraw(dec, scrollToDrawer);
                if (wdPromise) { await wdPromise; return; }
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
            <div id="send-reserve-notice" class="notice-box mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div id="send-cooldown-notice" class="notice-box notice-error mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div id="send-zero-hint" class="notice-box mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="sub-heading mb-1">RECIPIENT bc1p ADDRESS OR #nah: ZAP LINK</div>
            <div class="input-row">
                <input type="text" id="send-recip-input" class="sovereign-input flex-1" value="${esc(initAddr)}" placeholder="Paste #nah: link, nah: link, or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
                <button type="button" id="btn-send-max" class="btn-cream btn-auto">MAX</button>
            </div>
            <div id="send-recip-badge" class="checksum-box"></div>
            <div id="send-cross-station-box" class="mb-2" style="display:none;"></div>

            <div class="sub-heading mb-1">QUICK-ZAP PRESETS OR ENTER AMOUNT (MIN ${K.formatNahInt(minTapBig)})</div>
            <div class="zap-chip-row">
                ${presets.map((v) => `<button type="button" class="zap-chip" data-zap-preset="${v.toString()}">${esc("⚡ " + v.toLocaleString("en-US"))}</button>`).join("")}
            </div>
            <input type="text" inputmode="numeric" maxlength="26" id="send-amt-input" class="sovereign-input mono-input-lg mb-2" value="${esc(initAmt)}" placeholder="e.g. 100,000">

            <div id="send-quote-box" class="quote-box">
                Enter recipient and whole-number <strong>nahs</strong> amount to see fee details.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ${esc(DEFAULT_SEND_BTN_LABEL)}
            </button>
            <div id="send-result-box" class="mt-3" style="display:none;"></div>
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

        const hideCrossBox = () => { if (crossEl) { crossEl.style.display = "none"; crossEl.innerHTML = ""; } };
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
                    <strong>${esc(formatPreparedLockHeadline("Prepared Withdrawal Lock Active", cd.prepWithdrawal.amount_nah, cd.prepExpiresInSec))}:</strong>
                    Finish or cancel your prepared Bitcoin timechain withdrawal before sending a local zap.
                    <div class="chip-row">
                        <button type="button" id="btn-send-cancel-prep" class="zap-mini-btn txt-purple">✕ CANCEL PREPARED WITHDRAWAL LOCK</button>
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

            syncDrawerCooldownTicker("send", Boolean(cd.sendCdSec > 0 || (cd.hasPreparedLock && cd.prepExpiresInSec > 0)), syncSendTopBanners);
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
        const applySuggestedSendAmount = () => { uriPrefilledAmt = false; triggerQuote(true); };

        const triggerQuote = (clearBanner = false) => {
            if (clearBanner) resetPostTxBanner();
            syncSendTopBanners();
            if (sendState.submitting || sendState.justSucceeded) { syncActivePresetChip(); return; }

            const myQuoteSeq = ++sendQuoteSeq;
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;

            const evalRes = safeEvaluateRecipient({
                rawInputVal: recipInp.value,
                badgeEl,
                quoteEl,
                onParseFail: () => { syncActivePresetChip(); hideCrossBox(); },
                getPrefixText: (cleanAddr, parsed, curInfo) => {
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
                        if (uriPrefilledAmt) { amtInp.value = ""; uriPrefilledAmt = false; }
                    }
                    const isColdReg = Boolean(curInfo && cleanAddr === P.getStationColdAddress(curInfo));
                    const savedName = P.findSavedPeerHandle(cleanAddr);
                    return isColdReg
                        ? (savedName ? `🏪 ${savedName}: ` : "🏪 Shop Register / Pool: ")
                        : (savedName ? `⚡ ${savedName}: ` : "✓ Recipient Address: ");
                },
                getMemoText: () => activeMemo
            });
            if (!evalRes.ok) return;

            if (evalRes.parsed.isUri && evalRes.parsed.decoded) {
                const wdPromise = tryRouteTimechainUriToWithdraw(evalRes.parsed.decoded, true, uriPrefilledAmt ? "" : amtInp.value);
                if (wdPromise) { wdPromise.catch(() => {}); return; }
            }
            syncActivePresetChip();

            const { cleanAddr: cleanR, rawAddr: rawR, addrErr, curStation, curInfo } = evalRes;
            if (addrErr) { hideCrossBox(); setQuoteError(quoteEl, addrErr); return; }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== curStation) {
                    const gateForCross = P.getPocketStationGate();
                    const canSwitchRemote = K.canSwitchToStationUrl(activeDestStation, curStation);
                    const switchBtnHtml = canSwitchRemote
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box notice-tight">
                            🌐 This link belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : "mt-2"}">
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
                        tcBtn.onclick = () => openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true, true, activeMemo).catch(() => {});
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to pay directly to their <span class="inline-code">bc1p</span> address).`;
                    }
                    return;
                }
                hideCrossBox();
            }

            const gate = P.getPocketStationGate();
            if (!gate.allowSend) {
                setQuoteErrorHtml(quoteEl, `🛡️ <strong>Zap Paused:</strong> ${esc(gate.reason)}`, gate.switchBtnHtml);
                return;
            }
            const curAcc = P.getUnlockedAccount();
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
                setQuoteErrorHtml(quoteEl, `⚠️ Single-zap limit on this Station is <strong>${K.formatNahInt(liveMaxPayNow)}</strong> — send larger payments directly on the Bitcoin timechain at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-purple fw-700">nahkahmotors.com ↗</a>.`);
                return;
            }

            runScheduledStationQuote({
                mode: "send",
                state: sendState,
                isCurrentSeq: () => myQuoteSeq === sendQuoteSeq,
                quoteEl,
                buildPayload: () => {
                    const liveAcc = P.getUnlockedAccount();
                    return {
                        rail: "POCKET_TO_POCKET",
                        sender_address: liveAcc ? liveAcc.address : "",
                        recipient_address: cleanR,
                        amount_nah: amtBig.toString()
                    };
                },
                onQuote: (q, liveInfo) => {
                    const qAmtBig = K.parseNonNegBigInt(q.amount_nah, K.MAX_NAH_SUPPLY) ?? amtBig;
                    const feeBig = K.nahBig(q.operator_fee_nah ?? 0);
                    const totBig = K.parseNonNegBigInt(q.total_debit_nah ?? (qAmtBig + feeBig), K.MAX_NAH_SUPPLY) ?? (qAmtBig + feeBig);

                    const curBal = P.resolveQuotedPocketBalance(q);
                    const hasKnownBal = Boolean(P.getWalletStateSnap() !== null || (q && q.pocket_bounds));
                    P.setNoticeBox(zeroHintEl, renderSendBalanceHintHtml(curBal, hasKnownBal), false);

                    const debitCheck = P.checkPocketDebitFeasibility(curBal, totBig, liveInfo, "total deducted");
                    const boundsNow = P.getPocketZapFloorBounds(liveInfo);
                    const openFl = boundsNow.openFloorBig;
                    const liveMinTap = boundsNow.minTapBig;
                    const maxPartialBig = K.nahBig(q.pocket_bounds && q.pocket_bounds.max_partial_send_nah);
                    const maxSpendableBig = K.nahBig(q.pocket_bounds && q.pocket_bounds.max_spendable_send_nah);
                    const fullSweepBig = K.nahBig(q.pocket_bounds && q.pocket_bounds.full_sweep_send_nah);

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
                            openBtnsHtml = renderSetAmountChipsRowHtml(buildZeroPocketOpenChips({
                                openFloorBig: reqOpenFloor,
                                zapReadyBig: zapReadyOpenBig,
                                maxCapBig: boundsNow.maxPayBig,
                                minOnlyLabel: "TO OPEN THEIR POCKET"
                            }));
                        }
                        warnLine = `<div class="txt-purple mt-2">⚠️ ${esc(rNote)}${openBtnsHtml}</div>`;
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
                        warnLine = `<div class="mt-2"><span class="txt-gold">🧹 <strong>Full Pocket Sweep:</strong> Empties your Pocket to <strong>0 nahs</strong>.</span>${keepChip}</div>`;
                    } else if (qAmtBig === maxPartialBig && maxSpendableBig > maxPartialBig) {
                        warnLine = `<div class="txt-blue mt-2">✓ Keeps <strong>${K.formatNahInt(boundsNow.baseFloorBig)}</strong> open minimum in your Pocket.${renderSetAmountChipsRowHtml([{ amtBig: maxSpendableBig, suffixLabel: "FULL SWEEP TO 0", forceMini: true }])}</div>`;
                    } else if (
                        !q.direct_to_cold_register &&
                        qAmtBig === openFl &&
                        qAmtBig < boundsNow.minFirstZapReadyBig &&
                        boundsNow.minFirstZapReadyBig <= boundsNow.maxPayBig &&
                        (boundsNow.minFirstZapReadyBig <= maxPartialBig || boundsNow.minFirstZapReadyBig === fullSweepBig)
                    ) {
                        const deltaReady = boundsNow.minFirstZapReadyBig - qAmtBig;
                        warnLine = `<div class="txt-blue mt-2">💡 <strong>Opening a 0-Balance Pocket?</strong> Add +${K.formatNahInt(deltaReady)} so they can zap right back while keeping their Pocket open:${renderSetAmountChipsRowHtml([{ amtBig: boundsNow.minFirstZapReadyBig, suffixLabel: "OPEN + ZAP-READY" }])}</div>`;
                    }

                    quoteEl.innerHTML = renderQuoteRowsHtml([
                        { label: "Method", valueHtml: q.direct_to_cold_register ? "COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)", valueClass: "txt-blue" },
                        { label: "Amount", valueHtml: esc(K.formatNahInt(qAmtBig)) },
                        { label: "Fee", valueHtml: esc(K.formatNahInt(feeBig)) },
                        { label: "Total Deducted", valueHtml: esc(K.formatNahInt(totBig)), isTotal: true }
                    ], warnLine);

                    bindSetAmountChips(quoteEl, amtInp, applySuggestedSendAmount);
                    syncSendExecDisabled();
                }
            });
        };

        activeDrawerSyncFn = makeQuotedDrawerSyncFn({
            mode: "send",
            state: sendState,
            onSyncStatus: syncSendTopBanners,
            canReuseQuote: () => Boolean(
                latestQuote &&
                isQuoteInputUnchanged(recipInp, amtInp, latestQuote, latestQuote.qAmtBig) &&
                getCurSendFeePpm() === latestQuote.quotedFeePpm
            ),
            onReuseQuote: syncSendExecDisabled,
            onTriggerQuote: () => triggerQuote(false)
        });

        chipBtns.forEach((btn) => {
            btn.onclick = () => {
                if (sendState.submitting || P.isPocketActionBusy()) return;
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
        bindNahAmountInput(amtInp, () => { uriPrefilledAmt = false; triggerQuote(true); });

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = () => P.withButtonBusy(maxBtn, "...", async () => {
                if (!(await prepareMaxButtonAction(sendState, resetPostTxBanner, true))) return;
                if (activeDrawerMode !== "send") return;
                const liveSnap = P.getWalletStateSnap();
                const boundsSrc = (liveSnap && liveSnap.pocket_bounds) || (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds) || null;
                const liveMinTap = P.getPolicyBound(P.getPocketStationInfo(), "min_transfer_nah", 1n);
                const maxPartial = K.nahBig(boundsSrc && boundsSrc.max_partial_send_nah);
                const maxSpendable = K.nahBig(boundsSrc && boundsSrc.max_spendable_send_nah);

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
            }, "MAX");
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
            const peerMemoToSave = !isColdTarget ? activeMemo : "";
            const prevTransferIds = new Set(
                ((ctx.snap && ctx.snap.recent_transfers) || [])
                    .map((t) => String((t && t.transfer_id) || "").trim().toLowerCase())
                    .filter(Boolean)
            );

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
                    if (!isColdTarget) {
                        P.rememberZapPeer(cleanR, peerMemoToSave, ctx.stationUrl, false);
                    }
                    const rcptOk = await K.verifyPaymentReceipt(resp.receipt, ctx.info.station_pubkey_hex);
                    return renderSendSuccessCardHtml({
                        amtBig,
                        receipt: resp.receipt,
                        rcptOk,
                        stationUrl: ctx.stationUrl,
                        remainingBal: resp.sender_balance_nah
                    });
                },
                recoverAfterErrorFn: async (err) => {
                    if (err && err.isClientReject) return "";
                    const afterSnap = P.getWalletStateSnap();
                    const afterNonce = Number((afterSnap && afterSnap.pocket_sync && afterSnap.pocket_sync.next_auth_nonce) || 0);
                    if (!afterSnap || afterNonce <= ctx.nonce) return "";

                    const recentList = Array.isArray(afterSnap.recent_transfers) ? afterSnap.recent_transfers : [];
                    for (const tx of recentList) {
                        const tid = String((tx && tx.transfer_id) || "").trim().toLowerCase();
                        if (!tid || prevTransferIds.has(tid)) continue;
                        if (String(tx.rail || "").trim().toUpperCase() !== "POCKET_TO_POCKET") continue;
                        if (String(tx.sender_address || "").trim().toLowerCase() !== senderAddr) continue;
                        if (String(tx.recipient_address || "").trim().toLowerCase() !== cleanR) continue;
                        if (K.nahBig(tx.amount_nah) !== amtBig) continue;
                        const hitFeeBig = K.nahBig(tx.operator_fee_nah ?? 0);
                        if (hitFeeBig < feeBig || hitFeeBig > (feeBig + 2n)) continue;
                        const rcptOk = await K.verifyPaymentReceipt(tx, ctx.info.station_pubkey_hex);
                        if (!rcptOk) continue;

                        if (!isColdTarget) {
                            P.rememberZapPeer(cleanR, peerMemoToSave, ctx.stationUrl, false);
                        }
                        return renderSendSuccessCardHtml({
                            amtBig,
                            receipt: tx,
                            rcptOk: true,
                            stationUrl: ctx.stationUrl,
                            remainingBal: P.getPocketBalanceBig(afterSnap)
                        });
                    }
                    return "";
                },
                onAfterSuccessSync: (stillOpen) => {
                    if (stillOpen) syncSendTopBanners();
                    if (isColdTarget) P.refreshZapBoard(true).catch(() => {});
                },
                onRequote: () => triggerQuote(false)
            });
        };

        triggerQuote(false);

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box", "start");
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
        if (!P.getUnlockedAccount()) return;
        const body = openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR");
        if (!body) return;

        body.innerHTML = `
            <div id="recv-zero-hint" class="notice-box no-print mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="input-row no-print">
                <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input flex-1 mono" placeholder="Optional nahs amount" style="text-align:right;">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input flex-1" value="${esc(lastRecvMemo)}" placeholder="Optional note / handle">
            </div>
            <div id="recv-amt-warn" class="notice-box notice-error no-print mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="text-center">
                <div id="recv-print-headline" class="mono fw-700 mb-1" style="display:none;"></div>
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 PHONE CAMERA &amp; FORUM LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ WALLET-ONLY nah: LINK</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner text-left"></div>
                <div class="cta-grid-2">
                    <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
                    <button type="button" id="btn-copy-recv-md" class="btn-cream">📋 COPY MARKDOWN BUTTON</button>
                </div>
                <button type="button" id="btn-print-recv-qr" class="btn-cream mt-2">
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
                isColdReg, hasSnap, curBal,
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
                    qrSlot.innerHTML = `<div class="fs-xs fw-700 txt-purple text-center">Enter at least ${K.formatNahInt(minAllowedBig)} (or clear the optional amount box) to create a payable QR.</div>`;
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

            const mdSafeMemo = cleanMemo.replace(/[\[\]\\]/g, "").trim();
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
            const { isColdReg, hasSnap, curBal, floorBig, minTapBig, maxPayBig, minKeepOpenZapBig, minFirstZapReadyBig } = computeRecvBounds();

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

                const chips = buildZeroPocketOpenChips({
                    openFloorBig: floorBig,
                    zapReadyBig: minFirstZapReadyBig,
                    maxCapBig: maxPayBig,
                    roomBig: zapRoomBig,
                    zapReadyLabel: "ZAP-READY MIN",
                    useShortPrefix: true
                });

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
        if (mInp) {
            mInp.oninput = () => {
                P.touchActivity();
                lastRecvMemo = K.truncateUtf8Str(mInp.value || "", 40);
                render();
            };
        }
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

    // --- 5. DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN (LIVE CHECK + ZAP-READY CHIP + RETRY) ---
    function renderEmptyNahDepositHtml({ lockedCnt, lockedTot, incomingConfNah, confCoins }) {
        const bridgeHint = `<div class="fs-xs mt-2">🔄 Holding <strong>nahs</strong> in a <span class="inline-code">bc1q...</span> address on <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700">nahkahmotors.com ↗</a>? Send them to your <span class="inline-code">bc1p</span> address above first.</div>`;

        if (lockedCnt > 0) {
            return `
                <div class="txt-blue fw-700 mb-1">
                    🔒 Your ${lockedCnt} confirmed <strong>nahs</strong> coin${lockedCnt > 1 ? "s" : ""} (${K.formatNahInt(lockedTot)}) on this <span class="inline-code">bc1p</span> address ${lockedCnt > 1 ? "are" : "is"} temporarily reserved by an active Station top-up lock.
                </div>
                <div class="fs-xs">
                    Wait for your pending top-up to reach 3 Bitcoin timechain confirmations (or up to 15 minutes for an unused lock to clear), then tap <strong>↻ SYNC</strong>.
                </div>
            `;
        }
        if (incomingConfNah > 0n) {
            return `
                <div class="txt-blue fw-700 mb-1">
                    ⏳ Incoming <strong>${K.formatNahInt(incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div class="fs-xs">
                    Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain fee balance (e.g. 5,000–10,000 sats) to cover the top-up network fee.
                </div>
            `;
        }
        const acquireSub = `Get <strong>NAH•SOVEREIGN•DIAMOND</strong> (<strong>nahs</strong>) on ${P.buildAcquireNahLinksHtml()} (plus 5,000–10,000 plain sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.`;
        if (confCoins.length > 0) {
            return `
                <div class="txt-blue fw-700 mb-1">
                    ⏳ You have ${confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin timechain confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                </div>
                <div class="fs-xs">${acquireSub}</div>
                ${bridgeHint}
            `;
        }
        return `
            <div>
                💎 <strong>No confirmed nahs coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>
                ${acquireSub}
                ${bridgeHint}
            </div>
        `;
    }

    async function openDepositDrawer() {
        const acc = await prepareAuthenticatedDrawer("deposit", {
            gateMode: "deposit",
            requireStationInfo: true
        });
        if (!acc) return;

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

            body.innerHTML = `<div class="fs-sm fw-600 text-center">Checking your confirmed coins on the Bitcoin timechain...</div>`;

            try {
                const coins = await P.fetchPocketTimechainCoins(false);
                if (myDepSeq !== depositLoadSeq || activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;

                initialLoadDone = true;
                let lastCoinsFetchAt = Date.now();
                let depCoinsRefreshing = false;
                let retryableSignedDep = null;
                activeDrawerHasRetryFn = () => Boolean(retryableSignedDep);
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
                let pendingDepCount = 0;

                const syncLocalSnapBalances = () => {
                    const liveSnap = P.getWalletStateSnap();
                    const pendList = (liveSnap && Array.isArray(liveSnap.pending_deposits)) ? liveSnap.pending_deposits : [];
                    curBal = P.getPocketBalanceBig(liveSnap);
                    pendingDepCount = pendList.length;
                    pendingDepSum = pendList.reduce(
                        (sum, d) => sum + K.nahBig(d && d.amount_nah),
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
                    <div class="notice-box mt-0 mb-2 fs-xs">
                        💡 <strong>At a shop counter with 0 nahs Pocket balance?</strong> Top-ups take 3 Bitcoin timechain confirmations (~30 mins). To pay a counter QR right away from your confirmed <strong>nahs</strong>, copy the shop's <span class="inline-code">bc1p</span> address and send from your Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700">nahkahmotors.com ↗</a> — then top up this Pocket for 0.1s taps next visit.
                    </div>
                    <div id="dep-summary-card" class="card-dark mt-0 mb-3 fs-xs"></div>
                    <div class="sub-heading mb-1">TOP-UP AMOUNT IN WHOLE-NUMBER nahs</div>
                    <div class="input-row">
                        <input type="text" inputmode="numeric" maxlength="26" id="dep-amt-input" class="sovereign-input mono-input-lg flex-1" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nahs amount">
                        <button type="button" id="btn-dep-max" class="btn-cream btn-auto">MAX</button>
                    </div>
                    <div class="flex-between mb-2 fs-xs fw-600">
                        <span>Bitcoin Timechain Fee Speed (sats/vB — pre-filled):</span>
                        <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input input-compact mono" value="${defRate}" style="width:88px; text-align:right;">
                    </div>
                    <div id="dep-preview-box" class="quote-box"></div>
                    <button type="button" id="btn-exec-deposit" class="btn-green" disabled>${esc(DEFAULT_DEP_BTN_LABEL)}</button>
                    <div id="dep-result-box" class="mt-3" style="display:none;"></div>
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
                        ? `<div class="txt-gold">• Max Per Single Top-Up (${maxPktsPerTx} largest coins): <strong>${K.formatNahInt(sumBatchableNah())}</strong></div>`
                        : "";
                    const pocketCapChangeLine = (availCapNow > 0n && totAvailNah > availCapNow)
                        ? `<div class="txt-blue">• Extra nahs above Pocket limit (${K.formatNahInt(getMaxPocketCap())}) stay safely in your bc1p wallet as Bitcoin timechain change.</div>`
                        : "";
                    let confLineHtml = "";
                    if (incomingConfNah > 0n) {
                        confLineHtml = `<div class="txt-gold">• Incoming Bitcoin Timechain <strong>nahs</strong> (under 3 blocks): <strong>${K.formatNahInt(incomingConfNah)}</strong> confirming</div>`;
                    } else if (confCoins.length > 0) {
                        confLineHtml = `<div class="txt-gold">• Confirming (under 3 blocks): ${confCoins.length} coin(s)</div>`;
                    }
                    const lockedNahHtml = lockedCnt > 0
                        ? `<div>• Temporarily Station-Locked nahs (15m): <span class="txt-purple">${lockedCnt} coin(s) (${K.formatNahInt(lockedTot)})</span></div>`
                        : "";
                    const lockedFeeHtml = lockedFeeCnt > 0
                        ? `<div>• Temporarily Station-Locked sats Fee Coin(s): <span class="txt-purple">${lockedFeeCnt} (${K.formatSatsInt(lockedFeeSats)})</span></div>`
                        : "";
                    summaryCard.innerHTML = `
                        <div>• Confirmed Bitcoin Timechain <strong>nahs</strong> (3+ blocks): <strong class="txt-blue">${K.formatNahInt(totAvailNah)}</strong> (${availNahCoins.length} coins)</div>
                        ${batchCapLine}
                        ${pocketCapChangeLine}
                        <div>• Plain sats Fee Balance (3+ blocks): <strong class="txt-gold">${K.formatSatsInt(sumAvailSats())}</strong> (${availDepFeeCoins.length} coins)</div>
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
                    pendingDepCount += 1;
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
                    if (pendingDepCount >= MAX_CONFIRMING_DEPOSITS_PER_WALLET) {
                        setQuoteErrorHtml(
                            prevBox,
                            `⚠️ Too many unconfirmed top-ups pending (<strong>${MAX_CONFIRMING_DEPOSITS_PER_WALLET} max</strong>) — wait for 3 Bitcoin timechain confirmations before sending another.`
                        );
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

                    const boundsNow = P.getPocketZapFloorBounds(liveInfo);
                    const batchMaxNow = sumBatchableNah();
                    const maxDepFitBig = clampToCap(batchMaxNow, availCapNow);

                    if (curBal === 0n) {
                        if (liveInfo.effective_new_pocket_floor_nah === null) {
                            setQuoteError(prevBox, "This Station has reached its active Pocket limit — use direct Bitcoin timechain self-custody at nahkahmotors.com.");
                            depBtn.disabled = true;
                            return;
                        }
                        const openFloor = boundsNow.openFloorBig;
                        if (amtBig < openFloor) {
                            const pendingHint = pendingDepSum > 0n ? " while your first top-up is still confirming (or wait for 3 confirmations first)" : "";
                            const openChips = buildZeroPocketOpenChips({
                                openFloorBig: openFloor,
                                zapReadyBig: boundsNow.minFirstZapReadyBig,
                                maxCapBig: maxDepFitBig,
                                allowZapReady: pendingDepSum === 0n
                            });
                            setQuoteErrorHtml(
                                prevBox,
                                `⚠️ New Pocket opening minimum on this Station is <strong>${K.formatNahInt(openFloor)}</strong>${pendingHint}.`,
                                renderSetAmountChipsRowHtml(openChips)
                            );
                            bindSetAmountChips(prevBox, amtInp, () => updatePreview(true));
                            depBtn.disabled = true;
                            return;
                        }
                    } else if ((curBal + amtBig) < boundsNow.baseFloorBig) {
                        const needFloorBig = boundsNow.baseFloorBig - curBal;
                        const needZapBig = boundsNow.minKeepOpenZapBig > curBal ? (boundsNow.minKeepOpenZapBig - curBal) : needFloorBig;
                        const floorChips = buildZeroPocketOpenChips({
                            openFloorBig: needFloorBig,
                            zapReadyBig: needZapBig,
                            maxCapBig: maxDepFitBig,
                            minOnlyLabel: "REACH POCKET MIN",
                            zapReadyLabel: "REACH ZAP FLOOR"
                        });
                        setQuoteErrorHtml(
                            prevBox,
                            `⚠️ Top-up must bring your Pocket balance (${K.formatNahInt(curBal)}) to at least this Station's <strong>${K.formatNahInt(boundsNow.baseFloorBig)}</strong> open minimum (+${K.formatNahInt(needFloorBig)} needed).`,
                            renderSetAmountChipsRowHtml(floorChips)
                        );
                        bindSetAmountChips(prevBox, amtInp, () => updatePreview(true));
                        depBtn.disabled = true;
                        return;
                    }
                    if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                        const canOfferRoom = maxDepFitBig > 0n && (
                            curBal > 0n
                                ? (curBal + maxDepFitBig) >= boundsNow.baseFloorBig
                                : maxDepFitBig >= boundsNow.openFloorBig
                        );
                        setQuoteErrorHtml(
                            prevBox,
                            `⚠️ Top-up would exceed this Station's Pocket limit (<strong>${K.formatNahInt(maxPocketBig)}</strong>; remaining room: <strong>${K.formatNahInt(availCapNow)}</strong>) — keep long-term wealth offline at nahkahmotors.com.`,
                            canOfferRoom ? renderSetAmountChipHtml(maxDepFitBig, "MAX ROOM") : ""
                        );
                        bindSetAmountChips(prevBox, amtInp, () => updatePreview(true));
                        depBtn.disabled = true;
                        return;
                    }

                    let plan;
                    try {
                        plan = K.planPocketDepositTx({
                            userAddress: myAddr,
                            vaultAddress: liveInfo.vault_address,
                            amountNah: amtBig,
                            nahCoins: availNahCoins,
                            btcFeeCoins: availDepFeeCoins,
                            feerateSatVb: rate
                        });
                    } catch (planErr) {
                        plan = { ok: false, reason: (planErr && planErr.message) || "Could not calculate top-up network fee." };
                    }
                    if (!plan.ok) {
                        const lockSuffix = (availDepFeeCoins.length === 0 && lockedFeeCnt > 0)
                            ? `<div class="mt-2 txt-blue">🔒 Note: ${lockedFeeCnt} fee coin${lockedFeeCnt > 1 ? "s" : ""} (${K.formatSatsInt(lockedFeeSats)}) on your address ${lockedFeeCnt > 1 ? "are" : "is"} temporarily locked by an active Station reservation — cancel any prepared withdrawal lock or wait up to 15m and tap ↻ SYNC.</div>`
                            : "";
                        setQuoteError(prevBox, plan.reason, lockSuffix);
                        depBtn.disabled = true;
                        return;
                    }

                    let zapReadyFooterHtml = "";
                    if (
                        curBal === 0n &&
                        pendingDepSum === 0n &&
                        plan.wantNah >= boundsNow.openFloorBig &&
                        plan.wantNah < boundsNow.minFirstZapReadyBig &&
                        boundsNow.minFirstZapReadyBig <= maxDepFitBig
                    ) {
                        const extraNeeded = boundsNow.minFirstZapReadyBig - plan.wantNah;
                        zapReadyFooterHtml = `<div class="txt-blue mt-2">💡 <strong>Opening a 0-Balance Pocket?</strong> Add +${K.formatNahInt(extraNeeded)} so you can zap right away while keeping your Pocket open:${renderSetAmountChipsRowHtml([{ amtBig: boundsNow.minFirstZapReadyBig, suffixLabel: "OPEN + ZAP-READY" }])}</div>`;
                    }

                    prevBox.innerHTML = renderQuoteRowsHtml([
                        { label: "Credited to Pocket (after 3 blocks)", valueHtml: esc(K.formatNahInt(plan.wantNah)), valueClass: "txt-blue" },
                        { label: "Bitcoin Timechain nahs Change Returned", valueHtml: esc(K.formatNahInt(plan.changeNah)) },
                        { label: "Bitcoin Timechain Network Fee", valueHtml: esc(K.formatSatsInt(plan.feeSats)), isTotal: true }
                    ], zapReadyFooterHtml);
                    if (zapReadyFooterHtml) bindSetAmountChips(prevBox, amtInp, () => updatePreview(true));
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
                    if (!P.isUnlockedFor(myAddr) || depState.submitting || P.isPocketActionBusy()) return;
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
                        <button type="button" id="btn-retry-dep-coins" class="btn-primary mt-2">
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

    // --- 6. DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN (sats / nahs + MEMO + FULL-SWEEP COLD SUPPORT) ---
    function resolveSponsoredWithdrawFeeBig(sq, amtBig) {
        const maxWdBig = K.nahBig(sq && sq.max_withdraw_nah);
        const maxWdFeeBig = K.nahBig(sq && sq.max_withdraw_fee_nah);
        const sponsFeeBig = K.nahBig(sq && sq.sponsored_fee_nah);
        return (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;
    }

    async function openWithdrawDrawer(
        prefillRecip = "",
        prefillAmt = "",
        prefillDestStation = "",
        preferredRail = "",
        forceOpen = false,
        scrollToDrawer = false,
        prefillMemo = ""
    ) {
        const acc = await prepareAuthenticatedDrawer("withdraw", {
            gateMode: "withdraw",
            forceOpen,
            requireStationInfo: true
        });
        if (!acc) return;

        const myAddr = acc.address;
        const drawerTitle = prefillDestStation
            ? "⛓️ CROSS-STATION BITCOIN TIMECHAIN PAYOUT"
            : "📤 WITHDRAW TO BITCOIN TIMECHAIN";
        const body = openDrawerShell("withdraw", drawerTitle, true);
        if (!body) return;

        const stInfo = P.getPocketStationInfo();
        const sponsConfigured = K.nahBig(stInfo.fee_schedule && stInfo.fee_schedule.sponsored_nah_per_ksat) > 0n;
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

        const initRecipClean = String(prefillRecip || myAddr).trim().toLowerCase();
        let activeCrossStation = prefillDestStation ? String(prefillDestStation).trim() : "";
        let activeWdMemo = prefillMemo ? K.truncateUtf8Str(prefillMemo, 80) : "";
        let wdUriBoundAddr = (activeCrossStation || activeWdMemo || prefillAmt) ? initRecipClean : "";
        let lockedInvoiceAmtBig = (activeCrossStation && prefillAmt) ? (K.parseStrictNahAmount(prefillAmt) || 0n) : 0n;
        let activeQuote = null;
        let retryableSignedWd = null;
        activeDrawerHasRetryFn = () => Boolean(retryableSignedWd);
        const wdState = { submitting: false, justSucceeded: false };

        const computeAmtHeadingText = () => {
            const liveBal = P.getPocketBalanceBig();
            const liveMin = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
            const hint = (selectedRail === "POCKET_WITHDRAW" && liveBal > 0n && liveBal < liveMin && lockedInvoiceAmtBig === 0n)
                ? `FULL BALANCE SWEEP (${K.formatNahInt(liveBal)})`
                : `MIN ${K.formatNahInt(liveMin)}`;
            return `AMOUNT IN WHOLE-NUMBER nahs (${hint})`;
        };

        const railToggleHtml = sponsConfigured
            ? `
                <div class="cta-grid-2 mt-0 mb-2">
                    <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}">
                        ⛓️ PAY FEE IN sats
                    </button>
                    <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}">
                        ⚡ PAY FEE IN nahs
                    </button>
                </div>
            `
            : "";

        body.innerHTML = `
            <div id="wd-cross-station-banner" class="notice-box mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div id="wd-reserve-warn" class="notice-box notice-error mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div id="wd-inflight-box" class="notice-box mt-0 mb-2 fs-xs" style="display:none;"></div>
            ${railToggleHtml}
            <div class="sub-heading mb-1">DESTINATION BITCOIN ADDRESS (bc1p...)</div>
            <div class="input-row">
                <input type="text" id="wd-recip-input" class="sovereign-input flex-1" value="${esc(prefillRecip || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
                <button type="button" id="btn-wd-self" class="btn-cream btn-auto">SELF</button>
            </div>
            <div id="wd-recip-badge" class="checksum-box"></div>

            <div id="wd-amt-heading" class="sub-heading mb-1">${esc(computeAmtHeadingText())}</div>
            <div class="input-row">
                <input type="text" inputmode="numeric" maxlength="26" id="wd-amt-input" class="sovereign-input mono-input-lg flex-1" value="${esc(prefillAmt)}" placeholder="Enter whole-number nahs">
                <button type="button" id="btn-wd-max" class="btn-cream btn-auto">MAX</button>
            </div>
            <div id="wd-quote-box" class="quote-box">
                Enter withdrawal amount to calculate Bitcoin timechain payout details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                ${esc(DEFAULT_WD_BTN_LABEL)}
            </button>
            <div id="wd-result-box" class="mt-3" style="display:none;"></div>
        `;

        const crossBannerEl = byId("wd-cross-station-banner");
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

        const syncWdCrossStationBanner = (cleanAddr) => {
            const showCross = Boolean(
                activeCrossStation &&
                cleanAddr &&
                cleanAddr !== myAddr &&
                (!wdUriBoundAddr || cleanAddr === wdUriBoundAddr)
            );
            P.setNoticeBox(
                crossBannerEl,
                showCross
                    ? `🌐 <strong>Cross-Station Bitcoin Timechain Payout:</strong> Recipient is on <strong>${esc(P.formatShopChipLabel(activeCrossStation))}</strong> — paying directly on the Bitcoin timechain to their <span class="inline-code">bc1p</span> address.`
                    : "",
                false
            );
        };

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
                if (wdState.submitting || P.isPocketActionBusy()) return;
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
                const hasRetryReady = Boolean(retryableSignedWd && retryableSignedWd.signedConf.withdrawal_id === lockWid && effRemSec > 0);
                const subNote = hasRetryReady
                    ? "Your fee-coin signature is ready below — tap 📡 RETRY CONFIRMING WITHDRAWAL below to finish sending, or cancel this lock."
                    : "Cancel this lock first to release your fee coin and avoid a 5-minute wait.";

                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="fw-700 mb-1">
                            ${esc(formatPreparedLockHeadline("Unfinished Prepared Withdrawal Lock", lockAmt, effRemSec))}
                        </div>
                        <div class="mb-2 txt-purple">${esc(subNote)}</div>
                        <button type="button" id="btn-wd-drawer-cancel-prep" class="btn-coral btn-compact">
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
                        <div class="flex-between mb-1">
                            <strong class="txt-blue">⏳ Previous Withdrawal Confirming (-${K.formatNahInt(inflightW.amount_nah)})</strong>
                            <button type="button" id="btn-wd-refresh-inflight" class="zap-mini-btn">↻ SYNC STATUS</button>
                        </div>
                        <div>
                            Waiting to reach 3 Bitcoin timechain confirmations before starting another withdrawal (<a href="https://mempool.space/tx/${esc(inflightW.txid)}" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700">View Tx ↗</a>).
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
            if (wdState.submitting || P.isPocketActionBusy() || (r === "SPONSORED_WITHDRAW" && !sponsConfigured)) return;
            userManuallyChoseRail = true;
            selectedRail = r;
            syncRailButtons();
            refreshWdQuote(true);
        };
        if (btnStd) btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        if (btnSp && sponsConfigured) btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");

        byId("btn-wd-self").onclick = () => {
            if (wdState.submitting || P.isPocketActionBusy()) return;
            P.touchActivity();
            wdUriBoundAddr = "";
            activeCrossStation = "";
            activeWdMemo = "";
            lockedInvoiceAmtBig = 0n;
            recipInp.value = myAddr;
            refreshWdQuote(true);
        };

        const renderUnderMinWithdrawHtml = ({ isSelf, hasSnap, curBal, liveMinWd, amtBig }) => {
            if (!isSelf) {
                const isExactRemoteBill = Boolean(lockedInvoiceAmtBig > 0n && amtBig === lockedInvoiceAmtBig);
                if (!isExactRemoteBill && selectedRail === "POCKET_WITHDRAW" && hasSnap && curBal > 0n && curBal < liveMinWd) {
                    return `<span class="txt-purple">⚠️ Minimum partial payout is <strong>${K.formatNahInt(liveMinWd)}</strong> — sweep your full <strong>${K.formatNahInt(curBal)}</strong> Pocket balance instead:</span>${renderSetAmountChipHtml(curBal, "FULL BALANCE SWEEP")}`;
                }
                const minPayoutChip = (!isExactRemoteBill && (!hasSnap || curBal >= liveMinWd))
                    ? renderSetAmountChipHtml(liveMinWd, "MIN PAYOUT")
                    : "";
                return `<span class="txt-purple">⚠️ Minimum cross-Station Bitcoin timechain payout is <strong>${K.formatNahInt(liveMinWd)}</strong> — to pay <strong>${K.formatNahInt(amtBig)}</strong> directly on the Bitcoin timechain without overpaying, send from Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-purple fw-700">nahkahmotors.com ↗</a> (or withdraw to <strong>SELF</strong> first).</span>${minPayoutChip}`;
            }
            if (selectedRail === "SPONSORED_WITHDRAW") {
                if (hasSnap && curBal > 0n && curBal < liveMinWd) {
                    return `<span class="txt-purple">⚠️ Minimum nahs-paid withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — tap <strong>⛓️ PAY FEE IN sats</strong> above to sweep your full <strong>${K.formatNahInt(curBal)}</strong> balance to your own bc1p address.</span>`;
                }
                const chipHtml = (!hasSnap || curBal >= liveMinWd) ? renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL") : "";
                return `<span class="txt-purple">⚠️ Minimum nahs-paid withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.</span>${chipHtml}`;
            }
            if (curBal === 0n) {
                return `<span class="txt-purple">⚠️ Your Pocket balance on this Station is currently <strong>0 nahs</strong>.</span>`;
            }
            if (curBal < liveMinWd) {
                return `<span class="txt-purple">⚠️ Minimum partial withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — sweep your full <strong>${K.formatNahInt(curBal)}</strong> balance to your own bc1p address instead:</span>${renderSetAmountChipHtml(curBal, "FULL BALANCE SWEEP")}`;
            }
            return `<span class="txt-purple">⚠️ Minimum withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.</span>${renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL")}`;
        };

        const refreshWdQuote = (clearBanner = false) => {
            if (clearBanner) resetWdBanner();
            if (wdState.submitting || wdState.justSucceeded) return;

            const myWdSeq = ++withdrawQuoteSeq;
            activeQuote = null;
            execBtn.disabled = true;

            const evalRes = safeEvaluateRecipient({
                rawInputVal: recipInp.value,
                badgeEl,
                quoteEl: qBox,
                onParseFail: () => syncWdCrossStationBanner(""),
                getPrefixText: (cleanAddr, parsed) => {
                    if (parsed.isUri && parsed.decoded) {
                        const dec = parsed.decoded;
                        recipInp.value = dec.recipient_address;
                        wdUriBoundAddr = dec.recipient_address;
                        activeWdMemo = dec.memo || "";
                        activeCrossStation = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                        if (dec.amount_nah_big > 0n) {
                            amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                            lockedInvoiceAmtBig = activeCrossStation ? dec.amount_nah_big : 0n;
                        } else {
                            lockedInvoiceAmtBig = 0n;
                        }
                        if (dec.preferred_rail === "POCKET_WITHDRAW" || (dec.preferred_rail === "SPONSORED_WITHDRAW" && sponsConfigured)) {
                            selectedRail = dec.preferred_rail;
                            userManuallyChoseRail = true;
                            syncRailButtons();
                        }
                    } else if (wdUriBoundAddr && cleanAddr !== wdUriBoundAddr) {
                        wdUriBoundAddr = "";
                        activeCrossStation = "";
                        activeWdMemo = "";
                        lockedInvoiceAmtBig = 0n;
                    }
                    const savedName = cleanAddr !== myAddr ? P.findSavedPeerHandle(cleanAddr) : "";
                    return cleanAddr === myAddr
                        ? "✓ Your Pocket Address: "
                        : (savedName ? `⚡ ${savedName}: ` : "✓ Destination Address: ");
                },
                getMemoText: () => activeWdMemo
            });
            if (!evalRes.ok) return;

            syncWdCrossStationBanner(evalRes.cleanAddr);
            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();

            const { cleanAddr: cleanR, rawAddr: rawR, addrErr, curInfo } = evalRes;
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
                bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
                return;
            }

            runScheduledStationQuote({
                mode: "withdraw",
                state: wdState,
                isCurrentSeq: () => myWdSeq === withdrawQuoteSeq,
                quoteEl: qBox,
                buildPayload: () => ({
                    rail: selectedRail,
                    sender_address: myAddr,
                    recipient_address: cleanR,
                    amount_nah: amtBig.toString()
                }),
                onQuote: (q, liveInfo) => {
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
                        const maxWdBig = K.nahBig(sq.max_withdraw_nah);
                        const maxWdFeeBig = K.nahBig(sq.max_withdraw_fee_nah);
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

                        qBox.innerHTML = renderQuoteRowsHtml([
                            { label: "Bitcoin Timechain Payout to Recipient", valueHtml: esc(K.formatNahInt(amtBig)), valueClass: "txt-blue" },
                            { label: "Station Exit Fee (paid in nahs)", valueHtml: esc(K.formatNahInt(feeNah)) },
                            { label: "Total Deducted", valueHtml: esc(K.formatNahInt(totDebit)), isTotal: true }
                        ], sponsWarnHtml);
                        bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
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
                            ? `<div class="mt-2"><span class="txt-gold">⚠️ High network fee notice: Network + exit fee is ${K.formatSatsInt(totSats)}.</span></div>`
                            : "";

                        const warnHtml = (!debitCheck.balWarnHtml && tooSmallNonSweep)
                            ? `<div class="mt-2">${renderUnderMinWithdrawHtml({ isSelf: isSelfRecip, hasSnap: true, curBal, liveMinWd, amtBig })}</div>`
                            : renderDebitWarningWithChips({
                                debitCheck,
                                amtBig,
                                minKeepBig: liveMinWd,
                                minSweepBig: 1n,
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

                        qBox.innerHTML = renderQuoteRowsHtml([
                            { label: "Bitcoin Timechain Payout to Recipient", valueHtml: `${esc(K.formatNahInt(amtBig))} (0 nahs fee)`, valueClass: "txt-blue" },
                            { label: "Network + Exit Fee (paid in sats)", valueHtml: `${esc(K.formatSatsInt(totSats))} (1-coin est.)` }
                        ], `<div class="fs-xs txt-muted mt-2">🛡️ Your browser checks the Station's Bitcoin timechain Vault coins and confirms your exact nahs payout before signing.</div>${highFeeNote}${warnHtml}`);
                        bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
                        syncWdExecDisabled();
                    }
                }
            });
        };

        activeDrawerSyncFn = makeQuotedDrawerSyncFn({
            mode: "withdraw",
            state: wdState,
            onSyncStatus: renderWdInflightStatus,
            canReuseQuote: () => Boolean(
                activeQuote &&
                activeQuote.quotedRail === selectedRail &&
                isQuoteInputUnchanged(recipInp, amtInp, activeQuote, activeQuote.quotedAmtBig)
            ),
            onReuseQuote: syncWdExecDisabled,
            onTriggerQuote: () => refreshWdQuote(false)
        });

        recipInp.oninput = () => { P.touchActivity(); refreshWdQuote(true); };
        bindNahAmountInput(amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });

        const applyMaxWithdrawFill = (fillAmtBig, descLabel, destRaw, isThirdParty) => {
            if (isThirdParty) {
                const okExternalSweep = confirm(
                    `Send ${descLabel} (${K.formatNahInt(fillAmtBig)}) to external address ${P.shortAddrText(destRaw)}?`
                );
                if (!okExternalSweep) return false;
            }
            lockedInvoiceAmtBig = 0n;
            amtInp.value = fillAmtBig.toLocaleString("en-US");
            refreshWdQuote(true);
            return true;
        };

        const maxWdBtn = byId("btn-wd-max");
        if (maxWdBtn) {
            maxWdBtn.onclick = () => P.withButtonBusy(maxWdBtn, "...", async () => {
                if (!(await prepareMaxButtonAction(wdState, resetWdBanner, true))) return;
                if (activeDrawerMode !== "withdraw" || wdState.submitting || !P.isUnlockedFor(myAddr)) return;
                const curBal = P.getPocketBalanceBig() || K.nahBig(activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs);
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
                        const q = await P.fetchStationQuote(P.getActivePocketStationUrl(), {
                            rail: "SPONSORED_WITHDRAW",
                            sender_address: myAddr
                        });
                        if (activeDrawerMode !== "withdraw" || wdState.submitting || !P.isUnlockedFor(myAddr)) return;
                        const sq = q.sponsored_withdraw || {};
                        const mx = K.nahBig(sq.max_withdraw_nah);
                        const liveMinWd = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
                        if (mx > 0n) {
                            applyMaxWithdrawFill(mx, "your maximum withdrawable Pocket balance", destRaw, isThirdParty);
                        } else if (!userManuallyChoseRail) {
                            selectedRail = "POCKET_WITHDRAW";
                            syncRailButtons();
                            applyMaxWithdrawFill(curBal, "your entire Pocket balance", destRaw, isThirdParty);
                        } else if (!sq.available) {
                            execBtn.disabled = true;
                            setQuoteErrorHtml(qBox, "⚠️ nahs-paid withdrawals are temporarily paused on this Station — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw.");
                        } else {
                            execBtn.disabled = true;
                            const minFeeBig = K.nahBig(sq.sponsored_fee_nah);
                            const reqTxt = minFeeBig > 0n ? `${K.formatNahInt(liveMinWd)} + ${K.formatNahInt(minFeeBig)} fee` : K.formatNahInt(liveMinWd);
                            setQuoteErrorHtml(qBox, `⚠️ Balance (${K.formatNahInt(curBal)}) is below the nahs-paid withdrawal minimum (${reqTxt}) — tap <strong>⛓️ PAY FEE IN sats</strong> above to withdraw your full balance.`);
                        }
                    } catch (err) {
                        if (activeDrawerMode !== "withdraw") return;
                        execBtn.disabled = true;
                        setQuoteError(qBox, err.message || "Could not calculate max withdrawal");
                    }
                }
            }, "MAX");
        }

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
                    (K.nahBig(w.amount_nah) === amtBig)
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
            if (!savedRetry || !P.isUnlockedFor(myAddr) || !liveInfo || wdState.submitting || P.isPocketActionBusy()) return;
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
                        const skippedTxt = K.formatSatsInt(coins.cloud_unverified_fee_coins_count > 0 ? (coins.cloud_unverified_fee_sats || 0n) : 0n);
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

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box", "start");
    }

    window.NahPayDrawers = Object.freeze({
        BUILD_ID,
        getActiveDrawerMode,
        canAutoRouteIncomingZap,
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
    });
})();
