// nah-pay-drawers.js (v6.8.3) — Layer 3A: Drawer Shell, GET Quote Runner & Signed Ceremonies (Send, Top-Up & Withdraw)

(function () {
    "use strict";

    const BUILD_ID = "6.8";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js & nah-pay-pocket.js) must load before nah-pay-drawers.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-drawers.js");

    const DEPOSIT_COINS_AUTO_REFRESH_MS = 25000;
    const MAX_CONFIRMING_DEPOSITS_PER_WALLET = 8;
    const WITHDRAW_FEE_JUMP_CONFIRM_SATS = 600;

    const byId = P.byId;
    const esc = P.esc;

    // --- 1. SHARED DRAWER SHELL, LIFECYCLE HOOKS, RECEIPT VERIFIERS, AMOUNT CHIPS & SUBMISSION ENGINE ---
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let activeDrawerSyncFn = null;
    let activeDrawerHasRetryFn = null;
    let activeDrawerInUseFn = null;
    let activeDrawerCloseFn = null;
    let activeDrawerCrossTabSettledFn = null;
    let drawerGateInFlight = false;
    let retryDiscardApproved = false;
    let drawerCooldownTimer = null;
    let quoteDebounceTimer = null;
    let sendQuoteSeq = 0;
    let depositLoadSeq = 0;
    let withdrawQuoteSeq = 0;

    const getActiveDrawerMode = () => activeDrawerMode;
    const isDrawerGateInFlight = () => drawerGateInFlight;
    const hasPendingSignedRetry = () => typeof activeDrawerHasRetryFn === "function" && Boolean(activeDrawerHasRetryFn());

    function isDrawerActivelyInUse() {
        if (!activeDrawerMode) return false;
        if (P.isPocketActionBusy() || drawerGateInFlight || hasPendingSignedRetry()) return true;
        return typeof activeDrawerInUseFn === "function" ? Boolean(activeDrawerInUseFn()) : true;
    }

    function setActiveDrawerHooks({
        onSync = undefined,
        onClose = undefined,
        hasRetry = undefined,
        isInUse = undefined,
        onCrossTabSettled = undefined
    } = {}) {
        if (onSync !== undefined) activeDrawerSyncFn = onSync;
        if (onClose !== undefined) activeDrawerCloseFn = onClose;
        if (hasRetry !== undefined) activeDrawerHasRetryFn = hasRetry;
        if (isInUse !== undefined) activeDrawerInUseFn = isInUse;
        if (onCrossTabSettled !== undefined) activeDrawerCrossTabSettledFn = onCrossTabSettled;
    }

    function runActiveDrawerClose(isForced = false) {
        const fn = activeDrawerCloseFn;
        activeDrawerCloseFn = null;
        if (typeof fn === "function") {
            try { fn(Boolean(isForced)); } catch (e) {}
        }
    }

    function confirmDiscardPendingRetry(isForced = false) {
        if (isForced || !hasPendingSignedRetry()) return true;
        const msg = activeDrawerMode === "withdraw"
            ? "You have a signed withdrawal waiting to confirm with this Station. Closing this drawer discards that signature while your prepared lock is still active.\n\nDiscard signed withdrawal and close?"
            : "You have a signed top-up transaction waiting to send to this Station.\n\nDiscard signed top-up and close?";
        return confirm(msg);
    }

    const canAutoRouteIncomingZap = () => !P.isPocketActionBusy() && !drawerGateInFlight && !hasPendingSignedRetry();

    function notifyCrossTabPaymentSettled(settlementInfo) {
        if (typeof activeDrawerCrossTabSettledFn === "function") {
            try { return Boolean(activeDrawerCrossTabSettledFn(settlementInfo || {})); } catch (e) {}
        }
        return false;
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

    const snapshotRecentTransferIds = (snap) => new Set(
        ((snap && snap.recent_transfers) || []).map((t) => K.normLower(t && t.transfer_id)).filter(Boolean)
    );

    function doesReceiptMatchExpectedFields(rObj, {
        rail,
        senderAddr,
        recipientAddr,
        amountBig,
        minFeeBig = 0n,
        maxFeeBig = K.MAX_NAH_SUPPLY
    }) {
        if (!rObj || typeof rObj !== "object") return false;
        if (String(rObj.rail || "").trim().toUpperCase() !== String(rail || "").trim().toUpperCase()) return false;
        if (K.normLower(rObj.sender_address) !== K.normLower(senderAddr)) return false;
        if (K.normLower(rObj.recipient_address) !== K.normLower(recipientAddr)) return false;
        if (K.nahBig(rObj.amount_nah) !== amountBig) return false;
        const hitFeeBig = K.nahBig(rObj.operator_fee_nah ?? 0);
        return hitFeeBig >= minFeeBig && hitFeeBig <= maxFeeBig;
    }

    async function verifyExpectedReceipt(rObj, stationPubkeyHex, expected) {
        return Boolean(
            stationPubkeyHex &&
            doesReceiptMatchExpectedFields(rObj, expected) &&
            (await K.verifyPaymentReceipt(rObj, stationPubkeyHex))
        );
    }

    async function findNewVerifiedTransferReceipt({ afterSnap, prevTransferIds, stationPubkeyHex, ...expected }) {
        const recentList = (afterSnap && Array.isArray(afterSnap.recent_transfers)) ? afterSnap.recent_transfers : [];
        if (!recentList.length || !stationPubkeyHex) return null;
        for (const tx of recentList) {
            const tid = K.normLower(tx && tx.transfer_id);
            if (!tid || (prevTransferIds && prevTransferIds.has(tid))) continue;
            if (await verifyExpectedReceipt(tx, stationPubkeyHex, expected)) return tx;
        }
        return null;
    }

    function makeCrossTabSettledHandler({
        mode,
        state,
        recipInp,
        amtInp,
        execBtn,
        resBox,
        rejectIfRetryPending = false,
        rejectRecipientAddr = "",
        getExpectedStationUrl = null
    }) {
        return (info) => {
            if (
                activeDrawerMode !== mode ||
                state.submitting ||
                state.justSucceeded ||
                (rejectIfRetryPending && hasPendingSignedRetry()) ||
                P.isPocketActionBusy() ||
                !info ||
                !P.isUnlockedFor(info.senderAddress)
            ) {
                return false;
            }
            if (typeof getExpectedStationUrl === "function") {
                const effTargetSt = getExpectedStationUrl();
                if (info.rail === "POCKET_TO_POCKET" && info.stationUrl && effTargetSt && info.stationUrl !== effTargetSt) {
                    return false;
                }
            }
            const liveCleanR = extractNormalizedInputAddress(recipInp.value, P.getActivePocketStationUrl());
            if (!liveCleanR || (rejectRecipientAddr && liveCleanR === rejectRecipientAddr)) return false;
            if (liveCleanR !== K.normLower(info.recipientAddress)) return false;
            const settledAmtBig = K.parseStrictNahAmount(info.amountNah);
            const liveAmtBig = K.parseStrictNahAmount(amtInp.value);
            if (liveAmtBig && settledAmtBig && liveAmtBig !== settledAmtBig) return false;

            state.justSucceeded = true;
            if (execBtn) {
                execBtn.disabled = true;
                execBtn.textContent = "✓ PAID IN OTHER TAB";
            }
            if (resBox) {
                const amtLabel = settledAmtBig ? K.formatNahInt(settledAmtBig) : "payment";
                resBox.style.display = "block";
                resBox.innerHTML = `<div class="notice-box notice-tight">✓ <strong>Paid in Another Open Tab:</strong> Sent <strong>${esc(amtLabel)}</strong> to ${P.shortAddress(liveCleanR)} — double-zap prevented.</div>`;
            }
            return true;
        };
    }

    const formatFeeCoinsPendingText = (cnt, satsBig) =>
        `This Station is finishing its timechain explorer check on ${cnt} fee coin${cnt > 1 ? "s" : ""} (${K.formatSatsInt(satsBig)})`;

    function setQuoteErrorHtml(boxEl, innerHtml, trailingHtml = "") {
        P.setHtmlIfChanged(boxEl, `<span class="txt-purple">${innerHtml}</span>${trailingHtml}`);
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

    const formatPreparedLockHeadline = (prefixLabel, amountNah, remSec, expiredSuffix = "clearing expired lock...") =>
        `⏳ ${prefixLabel} (-${K.formatNahInt(amountNah)} • ${remSec > 0 ? `${remSec}s left` : expiredSuffix})`;

    function syncDrawerReserveBanner(el, gateNow, isWithdrawMode = false) {
        if (!gateNow || gateNow.reserveHealthy || !gateNow.reason) {
            P.setNoticeBox(el, "");
            return;
        }
        const html = isWithdrawMode
            ? `⚠️ <strong>Station Reserve Alert:</strong> ${esc(gateNow.reason)} — Bitcoin timechain withdrawal checks remain active.`
            : `${gateNow.severeAlert ? "🚨" : "⚠️"} <strong>Station Reserve ${gateNow.severeAlert ? "Alert" : "Notice"}:</strong> ${esc(gateNow.reason)}`;
        P.setNoticeBox(el, html, isWithdrawMode ? true : Boolean(gateNow.severeAlert));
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

    function runScheduledStationQuote({ mode, state, isCurrentSeq, quoteEl, buildPayload, onQuote, delayMs = 160 }) {
        if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
        quoteDebounceTimer = setTimeout(async () => {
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
        }, delayMs);
    }

    function resetDrawerTimersAndSeqs(isForced = false) {
        retryDiscardApproved = false;
        runActiveDrawerClose(isForced);
        stopDrawerCooldownTimer();
        if (quoteDebounceTimer) { clearTimeout(quoteDebounceTimer); quoteDebounceTimer = null; }
        sendQuoteSeq++;
        depositLoadSeq++;
        withdrawQuoteSeq++;
        activeDrawerSyncFn = null;
        activeDrawerHasRetryFn = null;
        activeDrawerInUseFn = null;
        activeDrawerCrossTabSettledFn = null;
    }

    function closePocketDrawer(forceArg = false) {
        const isForced = forceArg === true || Boolean(
            forceArg && typeof forceArg === "object" && forceArg.type === P.EVT_TEARDOWN_DRAWERS
        );
        if (!isForced && P.isPocketActionBusy()) return false;
        if (!confirmDiscardPendingRetry(isForced)) return false;
        resetDrawerTimersAndSeqs(isForced);
        activeDrawerMode = "";
        P.hideAndClearElements("pocket-drawer-box");
        return true;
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
        retryDiscardApproved = false;
        if (P.isPocketActionBusy() || drawerGateInFlight) return null;
        P.touchActivity();
        if (!P.getUnlockedAccount() || toggleCloseDrawerIfOpen(mode, forceOpen)) return null;
        const hadPendingRetry = hasPendingSignedRetry();
        if (!confirmDiscardPendingRetry(false)) return null;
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
        retryDiscardApproved = hadPendingRetry;
        return acc;
    }

    function openDrawerShell(mode, titleText, opts = false) {
        const isObj = Boolean(opts && typeof opts === "object");
        const skipConfirm = retryDiscardApproved || Boolean(isObj && opts.skipRetryConfirm);
        retryDiscardApproved = false;

        if (P.isPocketActionBusy()) return null;
        const forceOpen = isObj ? Boolean(opts.forceOpen) : Boolean(opts);
        P.touchActivity();
        if (toggleCloseDrawerIfOpen(mode, forceOpen)) return null;
        if (!skipConfirm && !confirmDiscardPendingRetry(false)) return null;

        resetDrawerTimersAndSeqs(false);
        activeDrawerMode = mode;
        if (isObj) {
            if (typeof opts.onSync === "function") activeDrawerSyncFn = opts.onSync;
            if (typeof opts.onClose === "function") activeDrawerCloseFn = opts.onClose;
            if (typeof opts.isInUse === "function") activeDrawerInUseFn = opts.isInUse;
        }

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
            P.hideAndClearElements(badgeEl);
            return;
        }
        const memoHtml = memoText
            ? `<div class="txt-blue mt-2" style="font-family:var(--font-ui);">📝 Note: ${esc(memoText)}</div>`
            : "";
        badgeEl.style.display = "block";
        P.setHtmlIfChanged(badgeEl, `
            <div class="flex-between">
                <div class="flex-1">${esc(prefixText)}<span class="break-all">${P.formatAddressHighlight(cleanAddr)}</span></div>
                <button type="button" class="zap-mini-btn" data-copy-text="${esc(cleanAddr)}">📋 COPY</button>
            </div>
            ${memoHtml}
        `);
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
        if (roomBig > zapReadyBig && roomBig <= maxCapBig) chips.push(fmtChip(roomBig, "OPEN + ZAP ROOM"));
        const hasZapReady = Boolean(allowZapReady && zapReadyBig > openFloorBig && zapReadyBig <= maxCapBig);
        if (hasZapReady) chips.push(fmtChip(zapReadyBig, zapReadyLabel));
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
        balKeepLabel = "KEEP OPEN",
        balSweepLabel = "EMPTY TO 0",
        floorKeepLabel = "KEEP OPEN",
        floorSweepLabel = "EMPTY TO 0"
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

    function renderPreparedLockNotice({
        boxEl,
        headlinePrefix,
        amountNah,
        remSec,
        noteText,
        noteClass = "",
        cancelBtnId,
        cancelBtnClass,
        cancelBtnLabel,
        wrapChipRow = false,
        withdrawalId,
        stateObj,
        onCancelled = null
    }) {
        const headline = esc(formatPreparedLockHeadline(headlinePrefix, amountNah, remSec));
        const btnHtml = `<button type="button" id="${esc(cancelBtnId)}" class="${esc(cancelBtnClass)}">${esc(cancelBtnLabel)}</button>`;
        const html = wrapChipRow
            ? `<strong>${headline}:</strong> ${esc(noteText)}<div class="chip-row">${btnHtml}</div>`
            : `<div class="fw-700 mb-1">${headline}</div><div class="mb-2 ${esc(noteClass)}">${esc(noteText)}</div>${btnHtml}`;
        P.setNoticeBox(boxEl, html, true);
        const btn = byId(cancelBtnId);
        if (btn && withdrawalId) {
            btn.onclick = async () => {
                if ((stateObj && stateObj.submitting) || P.isPocketActionBusy()) return;
                P.touchActivity();
                if ((await P.cancelPreparedWithdrawal(withdrawalId, btn)) && typeof onCancelled === "function") {
                    onCancelled();
                }
            };
        }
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
                P.withButtonBusy(retryBtn, primaryBusyLabel, () => onRetry(payload));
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

    function renderTimechainBroadcastCard({ headline, detailHtml, txid, receiptId = "", stationUrl = "" }) {
        const cleanTx = K.cleanHex64(txid) || String(txid ?? "").trim();
        const cleanRid = K.normLower(receiptId);
        const normSt = stationUrl ? K.tryNormalizeStationUrl(stationUrl, true) : "";
        const stAttr = normSt ? ` data-inspect-station="${esc(normSt)}"` : "";
        const inspectBtnHtml = K.isHexStr(cleanRid, 32)
            ? `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(cleanRid)}"${stAttr}>🔎 INSPECT RECEIPT</button>`
            : "";
        return `
            <div class="card-dark mb-0">
                <div class="txt-blue fw-700 mb-1">${esc(headline)}</div>
                <div class="fs-xs">
                    ${detailHtml}<br>
                    TxID: <span class="mono txt-white break-all">${esc(cleanTx)}</span>
                </div>
                <div class="btn-row mt-2">
                    <button type="button" class="zap-mini-btn" data-copy-text="${esc(cleanTx)}">📋 COPY TxID</button>
                    ${P.timechainTxLinkHtml(cleanTx, "Verify on nahkahmotors.com ↗", "zap-mini-btn")}
                    ${inspectBtnHtml}
                </div>
            </div>
        `;
    }

    function resetDrawerBanner(state, resBox, btnEl, defaultBtnLabel) {
        state.justSucceeded = false;
        P.hideAndClearElements(resBox);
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
                P.hideAndClearElements(resBox);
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

        if (canAutoRouteIncomingZap() && P.tryConsumePendingDeepLink()) return;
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

    async function handleBoardCheckIn() {
        if (P.isPocketActionBusy()) return;
        const uri = await P.prepareBoardCheckInUri();
        if (uri) await openSendDrawer(uri, true, true);
    }

    // --- 2. CEREMONY 1: ZAP / PAY PURE NAHS (KEEP-OPEN MAX, 100,101 CHIP & DOWNLINK TIMEOUT RECOVERY) ---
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
        const tid = K.normLower(receipt && receipt.transfer_id);
        const matchCode = K.formatReceiptMatchCode(tid);
        const proofLink = P.renderReceiptProofAnchorHtml(stationUrl, tid, true);
        const copyIdHtml = K.isHexStr(tid, 32)
            ? `<div class="btn-row mt-2" style="justify-content:center;"><button type="button" class="zap-mini-btn" data-copy-text="${esc(tid)}">📋 COPY RECEIPT ID</button></div>`
            : "";
        return `
            <div class="card-dark mb-0 text-center">
                <div class="mono fw-700 txt-gold mb-1" style="font-size:15px;">
                    ⚡ ZAPPED ${K.formatNahInt(amtBig)}
                </div>
                <div class="mb-1">
                    <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                </div>
                <div class="fs-xs">
                    ${rcptOk ? "✓ Signed Station Receipt Verified" : "🚨 Receipt signature verification failed"}${proofLink}<br>
                    Remaining Pocket: <strong class="txt-blue">${K.formatNahInt(remainingBal)}</strong>
                </div>
                ${copyIdHtml}
            </div>
        `;
    }

    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        let prefillDec = null;
        if (prefillRaw) {
            try {
                prefillDec = K.decodeNahPaymentUri(prefillRaw, P.getActivePocketStationUrl(), true);
            } catch (e) {
                prefillDec = null;
            }
        }
        if (prefillDec) {
            const wdPromise = tryRouteTimechainUriToWithdraw(prefillDec, scrollToDrawer);
            if (wdPromise) return await wdPromise;
        }

        const isRemotePrefill = Boolean(prefillDec && !prefillDec.is_local_station && prefillDec.station_url);
        const acc = await prepareAuthenticatedDrawer("send", {
            gateMode: isRemotePrefill ? "cross_station" : "send",
            forceOpen: Boolean(forceOpen || prefillRaw)
        });
        if (!acc) return false;

        const body = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nahs", true);
        if (!body) return false;

        const stInfo = P.getPocketStationInfo();

        let initAddr = "";
        let initAmt = "";
        const uriTracker = K.createBoundUriTracker();

        if (prefillDec) {
            initAddr = prefillDec.recipient_address;
            uriTracker.boundAddr = prefillDec.recipient_address;
            if (prefillDec.amount_nah_big > 0n) initAmt = prefillDec.amount_nah_big.toLocaleString("en-US");
            uriTracker.memo = prefillDec.memo || "";
            if (!prefillDec.is_local_station && prefillDec.station_url) uriTracker.destStation = prefillDec.station_url;
        } else if (typeof prefillRaw === "string" && prefillRaw) {
            initAddr = prefillRaw;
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

        let uriPrefilledAmt = Boolean(initAmt);
        let userEditedInputs = false;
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

        const hideCrossBox = () => P.hideAndClearElements(crossEl);
        const getCurSendFeePpm = () => {
            const info = P.getPocketStationInfo();
            return Number((info && info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        };

        const renderSendBalanceHintHtml = (curBal, hasSyncedSnap) => {
            if (!hasSyncedSnap) return "";
            const info = P.getPocketStationInfo();
            if (curBal === 0n) {
                return P.isStationAtPocketCapacity(info)
                    ? `⚠️ <strong>Station Active Pocket Limit Reached:</strong> Your Pocket balance is <strong>0 nahs</strong> and this Station cannot open new Pockets right now — send or receive directly on the Bitcoin timechain at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">nahkahmotors.com ↗</a>.`
                    : ZERO_BAL_HINT_HTML;
            }
            const bounds = P.getPocketZapFloorBounds(info);
            if (curBal > 0n && curBal < bounds.minKeepOpenZapBig) {
                const needMore = bounds.minKeepOpenZapBig - curBal;
                return `💡 <strong>Keep-Open Zap Floor (${K.formatNahInt(bounds.minKeepOpenZapBig)}):</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong> — receive or top up <strong>+${K.formatNahInt(needMore)}</strong> more to send zaps while keeping your Pocket open (or tap <strong>MAX</strong> to empty your Pocket to 0).`;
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
            sendBtn.disabled = !(P.getPocketStationGate().allowSend && latestQuote.eligible && latestQuote.debitOk && !isSendBlockedByLockOrCd());
        };

        const syncSendTopBanners = () => {
            const gateNow = P.getPocketStationGate();
            const hasSnap = P.getWalletStateSnap() !== null;
            const curBal = P.getPocketBalanceBig();
            const cd = P.checkExpiredPreparedLock();

            syncDrawerReserveBanner(reserveNoticeEl, gateNow, false);

            if (cd.hasPreparedLock && cd.prepWithdrawal) {
                renderPreparedLockNotice({
                    boxEl: cdNoticeEl,
                    headlinePrefix: "Prepared Withdrawal Lock Active",
                    amountNah: cd.prepWithdrawal.amount_nah,
                    remSec: cd.prepExpiresInSec,
                    noteText: "Finish or cancel your prepared Bitcoin timechain withdrawal before sending a local zap.",
                    cancelBtnId: "btn-send-cancel-prep",
                    cancelBtnClass: "zap-mini-btn txt-purple",
                    cancelBtnLabel: "✕ CANCEL PREPARED WITHDRAWAL LOCK",
                    wrapChipRow: true,
                    withdrawalId: cd.prepWithdrawal.withdrawal_id,
                    stateObj: sendState
                });
            } else {
                let lockOrCdHtml = "";
                if (cd.prepExpiredNeedsSync) lockOrCdHtml = "⏳ <strong>Clearing Expired Withdrawal Lock:</strong> Syncing Pocket balance...";
                else if (cd.hasBroadcastingWd) lockOrCdHtml = "⏳ <strong>Bitcoin Timechain Withdrawal Sending:</strong> Wait a few seconds for your withdrawal to finish sending before starting a zap.";
                else if (cd.sendCdSec > 0) lockOrCdHtml = `⏳ <strong>Pocket Pause Active:</strong> Wait ~${cd.sendCdSec}s before sending your next payment.`;
                P.setNoticeBox(cdNoticeEl, lockOrCdHtml, true);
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
        const applySuggestedSendAmount = () => {
            userEditedInputs = true;
            uriPrefilledAmt = false;
            triggerQuote(true);
        };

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
                    K.syncBoundUriTracker(uriTracker, parsed, recipInp, {
                        shouldAdoptUri: (dec) => !P.isTimechainRailPreference(dec.preferred_rail),
                        onAdoptUri: (dec) => {
                            if (dec.amount_nah_big > 0n) {
                                amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                                uriPrefilledAmt = true;
                            } else if (uriPrefilledAmt) {
                                amtInp.value = "";
                                uriPrefilledAmt = false;
                            }
                        },
                        onClearBound: () => {
                            if (uriPrefilledAmt) { amtInp.value = ""; uriPrefilledAmt = false; }
                        }
                    });
                    const isColdReg = Boolean(curInfo && cleanAddr === P.getStationColdAddress(curInfo));
                    const savedName = P.findSavedPeerHandle(cleanAddr);
                    return isColdReg
                        ? (savedName ? `🏪 ${savedName}: ` : "🏪 Shop Register / Pool: ")
                        : (savedName ? `⚡ ${savedName}: ` : "✓ Recipient Address: ");
                },
                getMemoText: () => uriTracker.memo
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
                const remoteStation = uriTracker.destStation;
                if (remoteStation && remoteStation !== curStation) {
                    const switchBtnHtml = K.canSwitchToStationUrl(remoteStation, curStation)
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = P.getPocketStationGate().allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    P.setHtmlIfChanged(crossEl, `
                        <div class="notice-box notice-tight">
                            🌐 This link belongs to Station <strong>${esc(remoteStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : "mt-2"}">
                                ${switchBtnHtml}
                                ${tcCrossBtn}
                            </div>
                        </div>
                    `);
                    const swBtn = byId("btn-switch-to-qr-station");
                    if (swBtn) {
                        swBtn.onclick = () => P.withButtonBusy(swBtn, "🔄 SWITCHING...", async () => {
                            const keepAmt = amtInp.value;
                            const keepMemo = uriTracker.memo;
                            if (await P.connectPocketStation(remoteStation, false, true)) {
                                await openSendDrawer(K.encodeNahPaymentUri({
                                    recipientAddress: cleanR,
                                    amountNah: K.parseStrictNahAmount(keepAmt) || 0n,
                                    stationUrl: remoteStation,
                                    memo: keepMemo
                                }), true, true);
                            }
                        }, "🔄 SWITCH STATION");
                    }
                    const tcBtn = byId("btn-pay-cross-tc");
                    if (tcBtn) {
                        tcBtn.onclick = () => openWithdrawDrawer(cleanR, amtInp.value, remoteStation, "", true, true, uriTracker.memo).catch(() => {});
                    }
                    P.setHtmlIfChanged(
                        quoteEl,
                        tcCrossBtn
                            ? `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to pay directly to their <span class="inline-code">bc1p</span> address).`
                            : `Tap <strong>SWITCH STATION</strong> above to connect to <strong>${esc(P.formatShopChipLabel(remoteStation))}</strong>, or copy their <span class="inline-code">bc1p</span> address above to pay from Cool Wallet.`
                    );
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
                if (uriTracker.boundAddr === curAcc.address || (evalRes.parsed && evalRes.parsed.isUri)) {
                    P.setHtmlIfChanged(
                        quoteEl,
                        `<span class="txt-blue fw-700">✓ Your #nah: Zap Link works!</span> That is your own Pocket <span class="inline-code">bc1p</span> address — share this link anywhere so others can zap you (enter another <span class="inline-code">bc1p</span> address above to send a zap).`
                    );
                } else {
                    setQuoteErrorHtml(quoteEl, "⚠️ Recipient matches your own Pocket address — enter another member or shop <span class='inline-code'>bc1p</span> address.");
                }
                return;
            }
            if (!rawR) {
                P.setHtmlIfChanged(quoteEl, "Paste a <span class='inline-code'>bc1p</span> recipient (or <span class='inline-code'>#nah:</span> link) and choose a whole-number <strong>nahs</strong> amount.");
                return;
            }

            const amtBig = K.parseStrictNahAmount(amtInp.value);
            if (!amtBig) {
                P.setHtmlIfChanged(quoteEl, "Tap a quick-zap preset above or enter a whole-number <strong>nahs</strong> amount to see fee details.");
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
                setQuoteErrorHtml(quoteEl, `⚠️ Single-zap limit on this Station is <strong>${K.formatNahInt(liveMaxPayNow)}</strong> — send larger payments directly on the Bitcoin timechain at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-purple fw-700 nowrap">nahkahmotors.com ↗</a>.`);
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
                        const openBtnsHtml = (!P.isStationAtPocketCapacity(liveInfo) && /open a new Pocket/i.test(rNote) && qAmtBig < reqOpenFloor)
                            ? renderSetAmountChipsRowHtml(buildZeroPocketOpenChips({
                                openFloorBig: reqOpenFloor,
                                zapReadyBig: reqOpenFloor > boundsNow.minKeepOpenZapBig ? reqOpenFloor : boundsNow.minKeepOpenZapBig,
                                maxCapBig: boundsNow.maxPayBig,
                                minOnlyLabel: "TO OPEN THEIR POCKET"
                            }))
                            : "";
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
                            balSweepLabel: (hasKeep) => ((hasKeep || (fullSweepBig > 0n && maxSpendableBig === fullSweepBig)) ? "EMPTY TO 0" : "MAX SPENDABLE")
                        });
                    } else if (curBal > 0n && (curBal - totBig) === 0n) {
                        const keepChip = (maxPartialBig >= liveMinTap && maxPartialBig !== qAmtBig)
                            ? renderSetAmountChipsRowHtml([{ amtBig: maxPartialBig, suffixLabel: "KEEP OPEN", forceMini: true }])
                            : "";
                        warnLine = `<div class="mt-2"><span class="txt-gold">🧹 <strong>Empty to 0:</strong> Empties your Pocket to <strong>0 nahs</strong>.</span>${keepChip}</div>`;
                    } else if (qAmtBig === maxPartialBig && maxSpendableBig > maxPartialBig) {
                        warnLine = `<div class="txt-blue mt-2">✓ Keeps <strong>${K.formatNahInt(boundsNow.baseFloorBig)}</strong> open minimum in your Pocket.${renderSetAmountChipsRowHtml([{ amtBig: maxSpendableBig, suffixLabel: "EMPTY TO 0", forceMini: true }])}</div>`;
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

                    const remAfterSend = (hasKnownBal && debitCheck.enough) ? (curBal - totBig) : null;
                    const sendQuoteRows = [
                        { label: "Method", valueHtml: q.direct_to_cold_register ? "COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)", valueClass: "txt-blue" },
                        { label: "Amount", valueHtml: esc(K.formatNahInt(qAmtBig)) },
                        { label: "Local Zap Fee", valueHtml: esc(K.formatNahInt(feeBig)) },
                        { label: "Total Deducted", valueHtml: esc(K.formatNahInt(totBig)), isTotal: true }
                    ];
                    if (remAfterSend !== null) {
                        sendQuoteRows.push({
                            label: "Remaining Pocket",
                            valueHtml: esc(remAfterSend === 0n ? "0 nahs (Empty to 0)" : K.formatNahInt(remAfterSend)),
                            valueClass: !debitCheck.floorOk ? "txt-purple" : (remAfterSend === 0n ? "txt-gold" : "")
                        });
                    }

                    P.setHtmlIfChanged(quoteEl, renderQuoteRowsHtml(sendQuoteRows, warnLine));

                    bindSetAmountChips(quoteEl, amtInp, applySuggestedSendAmount);
                    syncSendExecDisabled();
                }
            });
        };

        setActiveDrawerHooks({
            isInUse: () => Boolean(
                sendState.submitting ||
                (!sendState.justSucceeded && userEditedInputs && (recipInp.value.trim() || amtInp.value.trim()))
            ),
            onSync: makeQuotedDrawerSyncFn({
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
            }),
            onCrossTabSettled: makeCrossTabSettledHandler({
                mode: "send",
                state: sendState,
                recipInp,
                amtInp,
                execBtn: sendBtn,
                resBox,
                getExpectedStationUrl: () => uriTracker.destStation || P.getActivePocketStationUrl()
            })
        });

        chipBtns.forEach((btn) => {
            btn.onclick = () => {
                if (sendState.submitting || P.isPocketActionBusy()) return;
                P.touchActivity();
                const val = K.parseStrictNahAmount(btn.getAttribute("data-zap-preset"));
                if (val) {
                    userEditedInputs = true;
                    uriPrefilledAmt = false;
                    amtInp.value = val.toLocaleString("en-US");
                    triggerQuote(true);
                }
            };
        });

        recipInp.oninput = () => {
            P.touchActivity();
            userEditedInputs = true;
            triggerQuote(true);
        };
        bindNahAmountInput(amtInp, () => {
            userEditedInputs = true;
            uriPrefilledAmt = false;
            triggerQuote(true);
        });

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = () => P.withButtonBusy(maxBtn, "...", async () => {
                if (!(await prepareMaxButtonAction(sendState, resetPostTxBanner, true)) || activeDrawerMode !== "send") return;
                const liveSnap = P.getWalletStateSnap();
                const boundsSrc = (liveSnap && liveSnap.pocket_bounds) || (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds) || null;
                const liveMinTap = P.getPolicyBound(P.getPocketStationInfo(), "min_transfer_nah", 1n);
                const maxPartial = K.nahBig(boundsSrc && boundsSrc.max_partial_send_nah);
                const maxSpendable = K.nahBig(boundsSrc && boundsSrc.max_spendable_send_nah);

                if (maxSpendable > 0n) {
                    const curTypedBig = K.parseStrictNahAmount(amtInp.value);
                    const targetMax = (maxPartial >= liveMinTap && curTypedBig !== maxPartial) ? maxPartial : maxSpendable;
                    if (uriPrefilledAmt && curTypedBig && curTypedBig !== targetMax) {
                        const targetDesc = targetMax === maxPartial ? "your maximum keep-open zap budget" : "emptying your Pocket to 0";
                        if (!confirm(`Replace the payment link's requested price (${K.formatNahInt(curTypedBig)}) with ${targetDesc} (${K.formatNahInt(targetMax)})?`)) {
                            return;
                        }
                    }
                    userEditedInputs = true;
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

            userEditedInputs = true;
            const senderAddr = ctx.acc.address;
            const cleanR = latestQuote.recipientAddr;
            const amtBig = latestQuote.qAmtBig;
            const feeBig = latestQuote.feeBig;
            const isColdTarget = cleanR === P.getStationColdAddress(ctx.info);
            const peerMemoToSave = (!isColdTarget && uriTracker.boundAddr === cleanR) ? uriTracker.memo : "";
            const prevTransferIds = snapshotRecentTransferIds(ctx.snap);
            const expectedSendRcpt = {
                rail: "POCKET_TO_POCKET",
                senderAddr,
                recipientAddr: cleanR,
                amountBig: amtBig,
                minFeeBig: feeBig,
                maxFeeBig: feeBig + 2n
            };

            const finalizeLocalZapSuccess = (receiptObj, rcptVerified) => {
                if (!rcptVerified) return;
                if (!isColdTarget) P.rememberZapPeer(cleanR, peerMemoToSave, ctx.stationUrl, false);
                P.notifyPaymentSettled({
                    rail: "POCKET_TO_POCKET",
                    stationUrl: ctx.stationUrl,
                    senderAddress: senderAddr,
                    recipientAddress: cleanR,
                    amountNah: amtBig.toString(),
                    transferId: K.normLower(receiptObj && receiptObj.transfer_id)
                });
            };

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
                    const rcptOk = await verifyExpectedReceipt(resp && resp.receipt, ctx.info.station_pubkey_hex, expectedSendRcpt);
                    finalizeLocalZapSuccess(resp.receipt, rcptOk);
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

                    const hitReceipt = await findNewVerifiedTransferReceipt({
                        afterSnap,
                        prevTransferIds,
                        stationPubkeyHex: ctx.info.station_pubkey_hex,
                        ...expectedSendRcpt
                    });
                    if (!hitReceipt) return "";

                    finalizeLocalZapSuccess(hitReceipt, true);
                    return renderSendSuccessCardHtml({
                        amtBig,
                        receipt: hitReceipt,
                        rcptOk: true,
                        stationUrl: ctx.stationUrl,
                        remainingBal: P.getPocketBalanceBig(afterSnap)
                    });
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
        if (isFinePointerDesktop() && K.isValidP2trAddress(initAddr) && !initAmt && !uriTracker.destStation && amtInp) {
            setTimeout(() => {
                if (activeDrawerMode === "send") {
                    try { amtInp.focus({ preventScroll: true }); } catch (e) {}
                }
            }, 90);
        }
        return true;
    }

    // --- 3. CEREMONY 2: TOP UP POCKET FROM BITCOIN TIMECHAIN (LIVE CHECK + TARGET VAULT + ZAP-READY CHIP + RETRY) ---
    function normalizeDepCoins(cObj = {}) {
        return {
            nahCoins: (cObj.nah_coins || []).slice(),
            feeCoins: (cObj.deposit_btc_fee_coins || cObj.btc_fee_coins || []).slice(),
            confCoins: (cObj.confirming_coins || []).slice(),
            incomingConfNah: cObj.incoming_confirming_nah || 0n,
            lockedNahCnt: Number(cObj.locked_nah_coins_count || 0),
            lockedNahTot: cObj.locked_nah_total || 0n,
            lockedFeeCnt: Number(cObj.locked_btc_fee_coins_count || 0),
            lockedFeeSats: cObj.locked_btc_fee_sats || 0n,
            feeSyncUncertain: Boolean(cObj.fee_coins_sync_uncertain),
            nahSyncUncertain: Boolean(cObj.nah_coins_sync_uncertain)
        };
    }

    function renderEmptyNahDepositHtml(dc) {
        const leadCard = (leadHtml, subHtml, extraHtml = "") =>
            `<div class="txt-blue fw-700 mb-1">${leadHtml}</div><div class="fs-xs">${subHtml}</div>${extraHtml}`;
        const bridgeHint = `<div class="fs-xs mt-2">🔄 Holding <strong>nahs</strong> in a <span class="inline-code">bc1q...</span> address on <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">nahkahmotors.com ↗</a>? Send them to your <span class="inline-code">bc1p</span> address above first.</div>`;

        if (dc.lockedNahCnt > 0) {
            const plural = dc.lockedNahCnt > 1 ? "s" : "";
            return dc.nahSyncUncertain
                ? leadCard(
                    `⏳ This Station is finishing its timechain explorer check on your ${dc.lockedNahCnt} confirmed <strong>nahs</strong> coin${plural} (${K.formatNahInt(dc.lockedNahTot)}).`,
                    `Wait a few seconds and tap <strong>↻ SYNC</strong> above (if you just spent this coin on another device, wait for 3 Bitcoin timechain confirmations on your change).`
                )
                : leadCard(
                    `🔒 Your ${dc.lockedNahCnt} confirmed <strong>nahs</strong> coin${plural} (${K.formatNahInt(dc.lockedNahTot)}) on this <span class="inline-code">bc1p</span> address ${dc.lockedNahCnt > 1 ? "are" : "is"} temporarily reserved by an active Station top-up lock.`,
                    `Wait for your pending top-up to reach 3 Bitcoin timechain confirmations (or up to 15 minutes for an unused lock to clear), then tap <strong>↻ SYNC</strong>.`
                );
        }
        if (dc.incomingConfNah > 0n) {
            return leadCard(
                `⏳ Incoming <strong>${K.formatNahInt(dc.incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.`,
                `Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain fee balance (e.g. 5,000–10,000 sats) to cover the top-up network fee.`
            );
        }
        const acquireSub = `Get <strong>NAH•SOVEREIGN•DIAMOND</strong> (<strong>nahs</strong>) on ${P.buildAcquireNahLinksHtml()} (plus 5,000–10,000 plain sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.`;
        if (dc.confCoins.length > 0) {
            return leadCard(
                `⏳ You have ${dc.confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin timechain confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.`,
                acquireSub,
                bridgeHint
            );
        }
        return `<div>💎 <strong>No confirmed nahs coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>${acquireSub}${bridgeHint}</div>`;
    }

    async function openDepositDrawer() {
        const acc = await prepareAuthenticatedDrawer("deposit", {
            gateMode: "deposit",
            requireStationInfo: true
        });
        if (!acc) return false;

        const myAddr = acc.address;
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN TIMECHAIN", true);
        if (!body) return false;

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
                if (!P.getWalletStateSnap() && navigator.onLine !== false) {
                    await P.refreshPocketState(false);
                }
                const coins = await P.fetchPocketTimechainCoins(false);
                if (myDepSeq !== depositLoadSeq || activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;

                initialLoadDone = true;
                let lastCoinsFetchAt = Date.now();
                let depCoinsRefreshing = false;
                let retryableSignedDep = null;
                const depState = { submitting: false, justSucceeded: false };
                setActiveDrawerHooks({
                    hasRetry: () => Boolean(retryableSignedDep),
                    isInUse: () => !depState.justSucceeded
                });

                const stInfo = P.getPocketStationInfo();
                let dc = normalizeDepCoins(coins);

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
                    pendingDepSum = pendList.reduce((sum, d) => sum + K.nahBig(d && d.amount_nah), 0n);
                };
                syncLocalSnapBalances();

                const getMaxPocketCap = () => P.getPolicyBound(P.getPocketStationInfo(), "max_pocket_nahs", K.MAX_NAH_SUPPLY);
                const sumAvailNah = () => dc.nahCoins.reduce((sum, c) => sum + c.nah, 0n);
                const sumBatchableNah = () => dc.nahCoins
                    .slice()
                    .sort((a, b) => K.cmpBigDesc(a.nah, b.nah))
                    .slice(0, maxPktsPerTx)
                    .reduce((sum, c) => sum + c.nah, 0n);
                const sumAvailSats = () => dc.feeCoins.reduce((sum, c) => sum + c.sats, 0n);
                const calcAvailCap = () => {
                    const maxPocketBig = getMaxPocketCap();
                    return maxPocketBig > (curBal + pendingDepSum) ? (maxPocketBig - curBal - pendingDepSum) : 0n;
                };
                const clampToCap = (nahBig, capBig) => (nahBig > capBig ? capBig : nahBig);

                const initDepBig = clampToCap(sumBatchableNah(), calcAvailCap());

                body.innerHTML = `
                    <div class="notice-box mt-0 mb-2 fs-xs">
                        💡 <strong>At a shop counter with 0 nahs Pocket balance?</strong> Top-ups take 3 Bitcoin timechain confirmations (~30 mins). To pay a counter QR right away from your confirmed <strong>nahs</strong>, copy the shop's <span class="inline-code">bc1p</span> address and send from your Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">nahkahmotors.com ↗</a> — then top up this Pocket for 0.1s taps next visit.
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
                    const liveStUrl = P.getActivePocketStationUrl();
                    const liveInfoNow = P.getPocketStationInfo();
                    const liveVaultAddr = K.normLower(liveInfoNow && liveInfoNow.vault_address);
                    const vaultHeaderHtml = liveVaultAddr
                        ? `
                            <div class="mb-1">• Target Station: <strong class="txt-gold">${esc(P.formatShopChipLabel(liveStUrl))}</strong></div>
                            <div class="mb-2">
                                • Hot Vault: <strong class="mono break-all">${P.formatAddressHighlight(liveVaultAddr)}</strong>
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(liveVaultAddr)}">📋 COPY</button>
                                ${P.timechainAddrLinkHtml(liveVaultAddr, "nahkahmotors.com ↗", "txt-gold fw-700 nowrap")}
                            </div>
                        `
                        : "";
                    const totAvailNah = sumAvailNah();
                    const availCapNow = calcAvailCap();
                    const batchCapLine = dc.nahCoins.length > maxPktsPerTx
                        ? `<div class="txt-gold">• Max Per Single Top-Up (${maxPktsPerTx} largest coins): <strong>${K.formatNahInt(sumBatchableNah())}</strong></div>`
                        : "";
                    const pocketCapChangeLine = (availCapNow > 0n && totAvailNah > availCapNow)
                        ? `<div class="txt-blue">• Extra nahs above Pocket limit (${K.formatNahInt(getMaxPocketCap())}) stay safely in your bc1p wallet as Bitcoin timechain change.</div>`
                        : "";
                    const confLineHtml = dc.incomingConfNah > 0n
                        ? `<div class="txt-gold">• Incoming Bitcoin Timechain <strong>nahs</strong> (under 3 blocks): <strong>${K.formatNahInt(dc.incomingConfNah)}</strong> confirming</div>`
                        : (dc.confCoins.length > 0 ? `<div class="txt-gold">• Confirming (under 3 blocks): ${dc.confCoins.length} coin(s)</div>` : "");
                    const lockedNahHtml = dc.lockedNahCnt > 0
                        ? (dc.nahSyncUncertain
                            ? `<div>• Station Explorer Check Pending on nahs: <span class="txt-gold">${dc.lockedNahCnt} coin(s) (${K.formatNahInt(dc.lockedNahTot)}) — tap ↻ SYNC</span></div>`
                            : `<div>• Temporarily Station-Locked nahs (15m): <span class="txt-purple">${dc.lockedNahCnt} coin(s) (${K.formatNahInt(dc.lockedNahTot)})</span></div>`)
                        : "";
                    const lockedFeeHtml = (dc.lockedFeeCnt > 0 && !dc.feeSyncUncertain)
                        ? `<div>• Temporarily Station-Locked sats Fee Coin(s): <span class="txt-purple">${dc.lockedFeeCnt} (${K.formatSatsInt(dc.lockedFeeSats)})</span></div>`
                        : "";
                    P.setHtmlIfChanged(summaryCard, `
                        ${vaultHeaderHtml}
                        <div>• Confirmed Bitcoin Timechain <strong>nahs</strong> (3+ blocks): <strong class="txt-blue">${K.formatNahInt(totAvailNah)}</strong> (${dc.nahCoins.length} coins)</div>
                        ${batchCapLine}
                        ${pocketCapChangeLine}
                        <div>• Plain sats Fee Balance (3+ blocks): <strong class="txt-gold">${K.formatSatsInt(sumAvailSats())}</strong> (${dc.feeCoins.length} coins)</div>
                        ${confLineHtml}
                        ${lockedNahHtml}
                        ${lockedFeeHtml}
                    `);
                };

                const resetDepBanner = () => {
                    retryableSignedDep = null;
                    resetDrawerBanner(depState, resBox, depBtn, DEFAULT_DEP_BTN_LABEL);
                };

                const applyLocalSpentDeposit = (signedObj, alreadySyncedOrCredited = false) => {
                    K.markSessionOutpointsSpent(signedObj.spentOutpoints);
                    const spentSet = new Set((signedObj.spentOutpoints || []).map(K.normLower));
                    dc.nahCoins = dc.nahCoins.filter((c) => !spentSet.has(K.normLower(c.outpoint)));
                    dc.feeCoins = dc.feeCoins.filter((c) => !spentSet.has(K.normLower(c.outpoint)));
                    if (!alreadySyncedOrCredited) {
                        pendingDepCount += 1;
                        pendingDepSum += signedObj.amountNahBig;
                    }
                    retryableSignedDep = null;
                    if (activeDrawerMode === "deposit") renderSummaryCard();
                };

                const failDepPreview = (errHtml, trailingHtml = "") => {
                    setQuoteErrorHtml(prevBox, errHtml, trailingHtml);
                    if (trailingHtml.includes("data-set-nah-amt")) {
                        bindSetAmountChips(prevBox, amtInp, () => updatePreview(true));
                    }
                    depBtn.disabled = true;
                };

                const updatePreview = (clearBanner = false) => {
                    if (clearBanner) resetDepBanner();
                    if (depState.submitting || depState.justSucceeded) return;

                    const gate = P.getPocketStationGate();
                    const liveInfo = P.getPocketStationInfo();
                    if (!gate.allowDeposit || !liveInfo) {
                        return failDepPreview(`🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}`, gate.switchBtnHtml);
                    }
                    if (pendingDepCount >= MAX_CONFIRMING_DEPOSITS_PER_WALLET) {
                        return failDepPreview(
                            `⚠️ Too many unconfirmed top-ups pending (<strong>${MAX_CONFIRMING_DEPOSITS_PER_WALLET} max</strong>) — wait for 3 Bitcoin timechain confirmations before sending another.`
                        );
                    }
                    if (dc.nahCoins.length === 0) {
                        P.setHtmlIfChanged(prevBox, renderEmptyNahDepositHtml(dc));
                        depBtn.disabled = true;
                        return;
                    }

                    const maxPocketBig = getMaxPocketCap();
                    const availCapNow = calcAvailCap();
                    if (availCapNow === 0n) {
                        return failDepPreview(
                            `⚠️ Your Pocket balance plus pending top-ups has reached this Station's Pocket limit (<strong>${K.formatNahInt(maxPocketBig)}</strong>) — keep long-term wealth offline at <span class="nowrap">nahkahmotors.com</span>.`
                        );
                    }

                    const amtBig = K.parseStrictNahAmount(amtInp.value);
                    const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                    const minRate = getMinDepositFeerate(liveInfo);
                    if (!amtBig) {
                        return failDepPreview("Enter a valid whole-number <strong>nahs</strong> top-up amount.");
                    }
                    if (!Number.isFinite(rate) || rate < minRate || rate > K.MAX_FEERATE_SAT_VB) {
                        const rateMsg = (Number.isFinite(rate) && rate > 0 && rate < minRate)
                            ? `⚠️ Current minimum Bitcoin timechain fee speed is <strong>${minRate} sats/vB</strong> — raise fee speed to at least ${minRate} sats/vB.`
                            : `⚠️ Enter a valid Bitcoin timechain fee speed between <strong>${minRate}</strong> and <strong>${K.MAX_FEERATE_SAT_VB}</strong> sats/vB.`;
                        return failDepPreview(rateMsg);
                    }

                    const boundsNow = P.getPocketZapFloorBounds(liveInfo);
                    const maxDepFitBig = clampToCap(sumBatchableNah(), availCapNow);

                    if (curBal === 0n) {
                        if (P.isStationAtPocketCapacity(liveInfo)) {
                            return failDepPreview(`⚠️ This Station has reached its active Pocket limit — use direct Bitcoin timechain self-custody at <span class="nowrap">nahkahmotors.com</span>.`);
                        }
                        const openFloor = boundsNow.openFloorBig;
                        if (amtBig < openFloor) {
                            const pendingHint = pendingDepSum > 0n ? " while your first top-up is still confirming (or wait for 3 confirmations first)" : "";
                            return failDepPreview(
                                `⚠️ New Pocket opening minimum on this Station is <strong>${K.formatNahInt(openFloor)}</strong>${pendingHint}.`,
                                renderSetAmountChipsRowHtml(buildZeroPocketOpenChips({
                                    openFloorBig: openFloor,
                                    zapReadyBig: boundsNow.minFirstZapReadyBig,
                                    maxCapBig: maxDepFitBig,
                                    allowZapReady: pendingDepSum === 0n
                                }))
                            );
                        }
                    } else if ((curBal + amtBig) < boundsNow.baseFloorBig) {
                        const needFloorBig = boundsNow.baseFloorBig - curBal;
                        const needZapBig = boundsNow.minKeepOpenZapBig > curBal ? (boundsNow.minKeepOpenZapBig - curBal) : needFloorBig;
                        return failDepPreview(
                            `⚠️ Top-up must bring your Pocket balance (${K.formatNahInt(curBal)}) to at least this Station's <strong>${K.formatNahInt(boundsNow.baseFloorBig)}</strong> open minimum (+${K.formatNahInt(needFloorBig)} needed).`,
                            renderSetAmountChipsRowHtml(buildZeroPocketOpenChips({
                                openFloorBig: needFloorBig,
                                zapReadyBig: needZapBig,
                                maxCapBig: maxDepFitBig,
                                minOnlyLabel: "REACH POCKET MIN",
                                zapReadyLabel: "REACH ZAP FLOOR"
                            }))
                        );
                    }
                    if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                        const canOfferRoom = maxDepFitBig > 0n && (
                            curBal > 0n
                                ? (curBal + maxDepFitBig) >= boundsNow.baseFloorBig
                                : maxDepFitBig >= boundsNow.openFloorBig
                        );
                        return failDepPreview(
                            `⚠️ Top-up would exceed this Station's Pocket limit (<strong>${K.formatNahInt(maxPocketBig)}</strong>; remaining room: <strong>${K.formatNahInt(availCapNow)}</strong>) — keep long-term wealth offline at <span class="nowrap">nahkahmotors.com</span>.`,
                            canOfferRoom ? renderSetAmountChipHtml(maxDepFitBig, "MAX ROOM") : ""
                        );
                    }

                    let plan;
                    try {
                        plan = K.planPocketDepositTx({
                            userAddress: myAddr,
                            vaultAddress: liveInfo.vault_address,
                            amountNah: amtBig,
                            nahCoins: dc.nahCoins,
                            btcFeeCoins: dc.feeCoins,
                            feerateSatVb: rate
                        });
                    } catch (planErr) {
                        plan = { ok: false, reason: (planErr && planErr.message) || "Could not calculate top-up network fee." };
                    }
                    if (!plan.ok) {
                        let lockSuffix = "";
                        if (dc.feeCoins.length === 0 && dc.lockedFeeCnt > 0) {
                            lockSuffix = dc.feeSyncUncertain
                                ? `<div class="mt-2 txt-blue">⏳ Note: ${esc(formatFeeCoinsPendingText(dc.lockedFeeCnt, dc.lockedFeeSats))} — wait a few seconds and tap ↻ SYNC.</div>`
                                : `<div class="mt-2 txt-blue">🔒 Note: ${dc.lockedFeeCnt} fee coin${dc.lockedFeeCnt > 1 ? "s" : ""} (${K.formatSatsInt(dc.lockedFeeSats)}) on your address ${dc.lockedFeeCnt > 1 ? "are" : "is"} temporarily locked by an active Station reservation — cancel any prepared withdrawal lock or wait up to 15m and tap ↻ SYNC.</div>`;
                        }
                        return failDepPreview(`⚠️ ${esc(plan.reason)}`, lockSuffix);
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

                    P.setHtmlIfChanged(prevBox, renderQuoteRowsHtml([
                        { label: "Credited to Pocket (after 3 blocks)", valueHtml: esc(K.formatNahInt(plan.wantNah)), valueClass: "txt-blue" },
                        { label: "Bitcoin Timechain nahs Change Returned", valueHtml: esc(K.formatNahInt(plan.changeNah)) },
                        { label: "Bitcoin Timechain Network Fee", valueHtml: esc(K.formatSatsInt(plan.feeSats)), isTotal: true }
                    ], zapReadyFooterHtml));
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
                        dc = normalizeDepCoins(freshCoins);
                        if (!depState.justSucceeded && !retryableSignedDep && amtInp && !amtInp.value.trim()) {
                            const prefillBig = clampToCap(sumBatchableNah(), calcAvailCap());
                            if (prefillBig > 0n) amtInp.value = prefillBig.toLocaleString("en-US");
                        }
                    } catch (e) {
                    } finally {
                        depCoinsRefreshing = false;
                    }
                };

                setActiveDrawerHooks({
                    isInUse: () => !depState.justSucceeded,
                    onSync: async (isManual = false) => {
                        if (activeDrawerMode !== "deposit" || depState.submitting || depCoinsRefreshing || !P.isUnlockedFor(myAddr)) return;
                        syncLocalSnapBalances();
                        if (isManual || (Date.now() - lastCoinsFetchAt) >= DEPOSIT_COINS_AUTO_REFRESH_MS) {
                            await refreshDepositCoinsNow(Boolean(isManual));
                        }
                        if (activeDrawerMode === "deposit" && !depState.submitting) {
                            renderSummaryCard();
                            if (!depState.justSucceeded) updatePreview(false);
                        }
                    }
                });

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
                            nahCoins: dc.nahCoins,
                            btcFeeCoins: dc.feeCoins,
                            feerateSatVb: rate
                        });
                        if (prePlan.ok && Number(prePlan.feeSats) >= P.HIGH_MINER_FEE_WARN_SATS) {
                            if (!confirm(`High Bitcoin timechain network fee warning: ${K.formatSatsInt(prePlan.feeSats)}. Send top-up?`)) {
                                return;
                            }
                        }
                    }

                    const prevDepTransferIds = snapshotRecentTransferIds(P.getWalletStateSnap());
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
                                    nahCoins: dc.nahCoins,
                                    btcFeeCoins: dc.feeCoins,
                                    feerateSatVb: rate
                                });
                            }
                            retryableSignedDep = attemptSigned;

                            const depResp = await P.postSignedPocketAction({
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

                            const isCreditedNow = Boolean(
                                depResp && depResp.deposit && String(depResp.deposit.status || "").toUpperCase() === "CREDITED"
                            );
                            if (isCreditedNow) {
                                curBal = K.nahBig((depResp.pocket_sync && depResp.pocket_sync.pocket_nahs) ?? (curBal + attemptSigned.amountNahBig));
                            }
                            const creditedRid = isCreditedNow ? K.normLower(depResp.deposit && depResp.deposit.deposit_id) : "";
                            applyLocalSpentDeposit(attemptSigned, isCreditedNow);
                            return renderTimechainBroadcastCard({
                                headline: isCreditedNow ? "✅ BITCOIN TIMECHAIN TOP-UP CREDITED!" : "✅ BITCOIN TIMECHAIN TOP-UP SENT!",
                                detailHtml: isCreditedNow
                                    ? "Confirmed on the Bitcoin timechain (3+ blocks) and credited to your Pocket."
                                    : "Credits automatically after 3 Bitcoin timechain confirmations.",
                                txid: attemptSigned.txid,
                                receiptId: creditedRid,
                                stationUrl: liveStUrl
                            });
                        },
                        recoverAfterErrorFn: async (err) => {
                            if (attemptSigned) {
                                const afterSnap = P.getWalletStateSnap();
                                const pendList = (afterSnap && afterSnap.pending_deposits) || [];
                                if (pendList.some((d) => d && K.normLower(d.txid) === attemptSigned.txid)) {
                                    syncLocalSnapBalances();
                                    applyLocalSpentDeposit(attemptSigned, true);
                                    return renderTimechainBroadcastCard({
                                        headline: "✅ BITCOIN TIMECHAIN TOP-UP REGISTERED!",
                                        detailHtml: "Verified in pending Station top-ups — credits automatically after 3 Bitcoin timechain confirmations.",
                                        txid: attemptSigned.txid
                                    });
                                }
                                const hitDepReceipt = await findNewVerifiedTransferReceipt({
                                    afterSnap,
                                    prevTransferIds: prevDepTransferIds,
                                    rail: "POCKET_DEPOSIT",
                                    senderAddr: myAddr,
                                    recipientAddr: myAddr,
                                    amountBig: attemptSigned.amountNahBig,
                                    minFeeBig: 0n,
                                    maxFeeBig: 0n,
                                    stationPubkeyHex: liveInfo.station_pubkey_hex
                                });
                                if (hitDepReceipt) {
                                    syncLocalSnapBalances();
                                    applyLocalSpentDeposit(attemptSigned, true);
                                    return renderTimechainBroadcastCard({
                                        headline: "✅ BITCOIN TIMECHAIN TOP-UP CREDITED!",
                                        detailHtml: "Confirmed on the Bitcoin timechain (3+ blocks) and credited to your Pocket.",
                                        txid: attemptSigned.txid,
                                        receiptId: hitDepReceipt.transfer_id,
                                        stationUrl: liveStUrl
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

        setActiveDrawerHooks({
            isInUse: () => true,
            onSync: async () => {
                if (activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;
                if (!initialLoadDone) await loadDepositWorkspace();
            }
        });

        await loadDepositWorkspace();
        return true;
    }

    // --- 4. CEREMONY 3: WITHDRAW TO BITCOIN TIMECHAIN (sats / nahs + MEMO + EMPTY-TO-0 SUPPORT) ---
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
        if (!acc) return false;

        const myAddr = acc.address;
        const body = openDrawerShell(
            "withdraw",
            prefillDestStation ? "⛓️ CROSS-STATION BITCOIN TIMECHAIN PAYOUT" : "📤 WITHDRAW TO BITCOIN TIMECHAIN",
            true
        );
        if (!body) return false;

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

        const initRecipClean = K.normLower(prefillRecip || myAddr);
        const initDestSt = prefillDestStation ? String(prefillDestStation).trim() : "";
        const initWdMemo = prefillMemo ? K.truncateUtf8Str(prefillMemo, 80) : "";
        const uriTracker = K.createBoundUriTracker({
            boundAddr: (initDestSt || initWdMemo || prefillAmt) ? initRecipClean : "",
            destStation: initDestSt,
            memo: initWdMemo
        });
        let lockedInvoiceAmtBig = (initDestSt && prefillAmt) ? (K.parseStrictNahAmount(prefillAmt) || 0n) : 0n;
        let activeQuote = null;
        let retryableSignedWd = null;
        const wdState = { submitting: false, justSucceeded: false };
        setActiveDrawerHooks({
            hasRetry: () => Boolean(retryableSignedWd && Date.now() < retryableSignedWd.expiresAtMs),
            isInUse: () => !wdState.justSucceeded
        });

        const computeAmtHeadingText = () => {
            const liveBal = P.getPocketBalanceBig();
            const liveMin = P.getPolicyBound(P.getPocketStationInfo(), "min_l1_withdraw_nah", 1n);
            const hint = (selectedRail === "POCKET_WITHDRAW" && liveBal > 0n && liveBal < liveMin && lockedInvoiceAmtBig === 0n)
                ? `EMPTY TO 0 (${K.formatNahInt(liveBal)})`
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
                uriTracker.destStation &&
                cleanAddr &&
                cleanAddr !== myAddr &&
                (!uriTracker.boundAddr || cleanAddr === uriTracker.boundAddr)
            );
            P.setNoticeBox(
                crossBannerEl,
                showCross
                    ? `🌐 <strong>Cross-Station Bitcoin Timechain Payout:</strong> Recipient is on <strong>${esc(P.formatShopChipLabel(uriTracker.destStation))}</strong> — paying directly on the Bitcoin timechain to their <span class="inline-code">bc1p</span> address.`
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
            syncDrawerReserveBanner(reserveWarnEl, P.getPocketStationGate(), true);
        };

        const bindInflightRefreshButtons = () => {
            if (!inflightBox) return;
            inflightBox.querySelectorAll("button[data-wd-refresh-status]").forEach((rBtn) => {
                rBtn.onclick = () => {
                    if (wdState.submitting || P.isPocketActionBusy()) return;
                    P.touchActivity();
                    P.withButtonBusy(rBtn, "SYNCING...", async () => {
                        await P.refreshPocketState(false);
                        if (activeDrawerMode === "withdraw" && !wdState.submitting) {
                            renderWdInflightStatus();
                            if (!wdState.justSucceeded) refreshWdQuote(false);
                        }
                    });
                };
            });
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

                renderPreparedLockNotice({
                    boxEl: inflightBox,
                    headlinePrefix: "Unfinished Prepared Withdrawal Lock",
                    amountNah: lockAmt,
                    remSec: effRemSec,
                    noteText: hasRetryReady
                        ? "Your fee-coin signature is ready below — tap 📡 RETRY CONFIRMING WITHDRAWAL below to finish sending, or cancel this lock."
                        : "Cancel this lock first to release your fee coin and avoid a 5-minute wait.",
                    noteClass: "txt-purple",
                    cancelBtnId: "btn-wd-drawer-cancel-prep",
                    cancelBtnClass: "btn-coral btn-compact",
                    cancelBtnLabel: "✕ CANCEL PREPARED LOCK NOW",
                    withdrawalId: lockWid,
                    stateObj: wdState,
                    onCancelled: resetWdBanner
                });
                syncWdExecDisabled();
                return;
            }

            if (inflightW) {
                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="flex-between mb-1">
                            <strong class="txt-blue">⏳ Previous Withdrawal Confirming (-${K.formatNahInt(inflightW.amount_nah)})</strong>
                            <button type="button" data-wd-refresh-status="1" class="zap-mini-btn">↻ SYNC STATUS</button>
                        </div>
                        <div>
                            Waiting to reach 3 Bitcoin timechain confirmations before starting another withdrawal (${P.timechainTxLinkHtml(inflightW.txid, "nahkahmotors.com ↗", "txt-blue fw-700 nowrap")} <button type="button" class="zap-mini-btn" data-copy-text="${esc(inflightW.txid)}">📋 COPY TxID</button>).
                        </div>
                    `,
                    false
                );
                bindInflightRefreshButtons();
                syncWdExecDisabled();
                return;
            }

            if (cd.withdrawCdSec > 0) {
                P.setNoticeBox(
                    inflightBox,
                    `
                        <div class="flex-between">
                            <span>⏳ <strong>Withdrawal Pause:</strong> ~${cd.withdrawCdSec}s remaining before next withdrawal.</span>
                            <button type="button" data-wd-refresh-status="1" class="zap-mini-btn">↻ REFRESH</button>
                        </div>
                    `,
                    false
                );
                bindInflightRefreshButtons();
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
            uriTracker.boundAddr = "";
            uriTracker.destStation = "";
            uriTracker.memo = "";
            lockedInvoiceAmtBig = 0n;
            recipInp.value = myAddr;
            refreshWdQuote(true);
        };

        const renderUnderMinWithdrawHtml = ({ isSelf, hasSnap, curBal, liveMinWd, amtBig }) => {
            const warnSpan = (inner, chip = "") => `<span class="txt-purple">${inner}</span>${chip}`;
            if (!isSelf) {
                const isExactRemoteBill = Boolean(lockedInvoiceAmtBig > 0n && amtBig === lockedInvoiceAmtBig);
                if (!isExactRemoteBill && selectedRail === "POCKET_WITHDRAW" && hasSnap && curBal > 0n && curBal < liveMinWd) {
                    return warnSpan(
                        `⚠️ Minimum partial payout is <strong>${K.formatNahInt(liveMinWd)}</strong> — empty your <strong>${K.formatNahInt(curBal)}</strong> Pocket to 0 instead:`,
                        renderSetAmountChipHtml(curBal, "EMPTY TO 0")
                    );
                }
                const minPayoutChip = (!isExactRemoteBill && (!hasSnap || curBal >= liveMinWd))
                    ? renderSetAmountChipHtml(liveMinWd, "MIN PAYOUT")
                    : "";
                return warnSpan(
                    `⚠️ Minimum cross-Station Bitcoin timechain payout is <strong>${K.formatNahInt(liveMinWd)}</strong> — to pay <strong>${K.formatNahInt(amtBig)}</strong> directly on the Bitcoin timechain without overpaying, send from Cool Wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-purple fw-700 nowrap">nahkahmotors.com ↗</a> (or withdraw to <strong>SELF</strong> first).`,
                    minPayoutChip
                );
            }
            if (selectedRail === "SPONSORED_WITHDRAW") {
                if (hasSnap && curBal > 0n && curBal < liveMinWd) {
                    return warnSpan(`⚠️ Minimum nahs-paid withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — tap <strong>⛓️ PAY FEE IN sats</strong> above to empty your <strong>${K.formatNahInt(curBal)}</strong> Pocket to 0.`);
                }
                return warnSpan(
                    `⚠️ Minimum nahs-paid withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.`,
                    (!hasSnap || curBal >= liveMinWd) ? renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL") : ""
                );
            }
            if (curBal === 0n) {
                return warnSpan("⚠️ Your Pocket balance on this Station is currently <strong>0 nahs</strong>.");
            }
            if (curBal < liveMinWd) {
                return warnSpan(
                    `⚠️ Minimum partial withdrawal is <strong>${K.formatNahInt(liveMinWd)}</strong> — empty your <strong>${K.formatNahInt(curBal)}</strong> Pocket to 0 instead:`,
                    renderSetAmountChipHtml(curBal, "EMPTY TO 0")
                );
            }
            return warnSpan(
                `⚠️ Minimum withdrawal on this Station is <strong>${K.formatNahInt(liveMinWd)}</strong>.`,
                renderSetAmountChipHtml(liveMinWd, "MIN WITHDRAWAL")
            );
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
                    K.syncBoundUriTracker(uriTracker, parsed, recipInp, {
                        onAdoptUri: (dec, tr) => {
                            if (dec.amount_nah_big > 0n) {
                                amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                                lockedInvoiceAmtBig = tr.destStation ? dec.amount_nah_big : 0n;
                            } else {
                                lockedInvoiceAmtBig = 0n;
                            }
                            if (dec.preferred_rail === "POCKET_WITHDRAW" || (dec.preferred_rail === "SPONSORED_WITHDRAW" && sponsConfigured)) {
                                selectedRail = dec.preferred_rail;
                                userManuallyChoseRail = true;
                                syncRailButtons();
                            }
                        },
                        onClearBound: () => { lockedInvoiceAmtBig = 0n; }
                    });
                    const savedName = cleanAddr !== myAddr ? P.findSavedPeerHandle(cleanAddr) : "";
                    return cleanAddr === myAddr
                        ? "✓ Your Pocket Address: "
                        : (savedName ? `⚡ ${savedName}: ` : "✓ Destination Address: ");
                },
                getMemoText: () => uriTracker.memo
            });
            if (!evalRes.ok) return;

            syncWdCrossStationBanner(evalRes.cleanAddr);
            if (amtHeadingEl) amtHeadingEl.textContent = computeAmtHeadingText();

            const { cleanAddr: cleanR, rawAddr: rawR, addrErr, curInfo } = evalRes;
            if (addrErr) { setQuoteError(qBox, addrErr); return; }
            if (!rawR) {
                P.setHtmlIfChanged(qBox, "Paste a destination <span class='inline-code'>bc1p</span> address (or tap <strong>SELF</strong>) and enter a whole-number <strong>nahs</strong> amount.");
                return;
            }

            const amtBig = K.parseStrictNahAmount(amtInp.value);
            const liveMinWdPre = P.getPolicyBound(curInfo, "min_l1_withdraw_nah", 1n);
            const hasSnapPre = Boolean(P.getWalletStateSnap());
            const snapBalPre = P.getPocketBalanceBig();
            const isSelfPre = cleanR === myAddr;

            if (!amtBig) {
                let emptyPromptHtml = "Enter a whole-number <strong>nahs</strong> amount (or tap <strong>MAX</strong>) to calculate Bitcoin timechain payout details.";
                if (isSelfPre && hasSnapPre && snapBalPre > 0n && selectedRail === "POCKET_WITHDRAW") {
                    const baseFloorPre = P.getPolicyBound(curInfo, "min_pocket_balance_nah", 100000n);
                    const keepOpenPre = snapBalPre > baseFloorPre ? (snapBalPre - baseFloorPre) : 0n;
                    const quickChips = renderSetAmountChipsRowHtml([
                        { amtBig: snapBalPre, customLabel: `🧹 EMPTY TO 0 (${K.formatNahInt(snapBalPre)})` },
                        keepOpenPre >= liveMinWdPre
                            ? { amtBig: keepOpenPre, customLabel: `⚡ KEEP POCKET OPEN (${K.formatNahInt(keepOpenPre)})` }
                            : null
                    ]);
                    emptyPromptHtml = `Choose a withdrawal option (or enter whole-number <strong>nahs</strong> above):${quickChips}`;
                }
                P.setHtmlIfChanged(qBox, emptyPromptHtml);
                bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
                return;
            }

            if (amtBig < liveMinWdPre && (selectedRail === "SPONSORED_WITHDRAW" || (hasSnapPre && !(snapBalPre > 0n && amtBig === snapBalPre)))) {
                P.setHtmlIfChanged(qBox, renderUnderMinWithdrawHtml({ isSelf: isSelfPre, hasSnap: hasSnapPre, curBal: snapBalPre, liveMinWd: liveMinWdPre, amtBig }));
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
                        const sponsSweepLbl = (maxWdBig > 0n && (maxWdBig + maxWdFeeBig) === curBal) ? "EMPTY TO 0" : "MAX WITHDRAWABLE";

                        activeQuote = {
                            ...q,
                            quotedRail: "SPONSORED_WITHDRAW",
                            recipientAddr: cleanR,
                            quotedAmtBig: amtBig,
                            quotedPocketBal: curBal,
                            quoteValid: Boolean(debitCheck.ok),
                            resolvedSponsoredFeeBig: feeNah
                        };

                        const remAfterSpons = debitCheck.enough ? (curBal - totDebit) : null;
                        let sponsStateNoteHtml = "";
                        if (debitCheck.ok && remAfterSpons !== null) {
                            if (remAfterSpons === 0n) {
                                const keepChip = (approxKeepOpen >= liveMinWd && lockedInvoiceAmtBig === 0n)
                                    ? renderSetAmountChipsRowHtml([{ amtBig: approxKeepOpen, suffixLabel: "KEEP POCKET OPEN", forceMini: true }])
                                    : "";
                                sponsStateNoteHtml = `<div class="mt-2"><span class="txt-gold">🧹 <strong>Empty to 0:</strong> Empties your Pocket to <strong>0 nahs</strong>.</span>${keepChip}</div>`;
                            } else if (remAfterSpons >= debitCheck.minFloorBig) {
                                const sweepChip = (isSelfRecip && lockedInvoiceAmtBig === 0n && maxWdBig > amtBig && (maxWdBig + maxWdFeeBig) === curBal)
                                    ? renderSetAmountChipsRowHtml([{ amtBig: maxWdBig, suffixLabel: "EMPTY TO 0", forceMini: true }])
                                    : "";
                                sponsStateNoteHtml = `<div class="mt-2"><span class="txt-blue">✓ Keeps <strong>${K.formatNahInt(remAfterSpons)}</strong> open in your Pocket.</span>${sweepChip}</div>`;
                            }
                        }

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

                        const sponsRows = [
                            { label: "Timechain Payout", valueHtml: esc(K.formatNahInt(amtBig)), valueClass: "txt-blue" },
                            { label: "Exit Fee (paid in nahs)", valueHtml: esc(K.formatNahInt(feeNah)) },
                            { label: "Total Deducted", valueHtml: esc(K.formatNahInt(totDebit)), isTotal: true }
                        ];
                        if (remAfterSpons !== null) {
                            sponsRows.push({
                                label: "Remaining Pocket",
                                valueHtml: esc(remAfterSpons === 0n ? "0 nahs (Empty to 0)" : K.formatNahInt(remAfterSpons)),
                                valueClass: !debitCheck.floorOk ? "txt-purple" : (remAfterSpons === 0n ? "txt-gold" : "")
                            });
                        }

                        P.setHtmlIfChanged(qBox, renderQuoteRowsHtml(sponsRows, `${sponsStateNoteHtml}${sponsWarnHtml}`));
                        bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
                        syncWdExecDisabled();
                    } else {
                        const std = q.standard_withdraw || {};
                        const totSats = Number(std.recommended_fee_sats || 0) + Number(std.station_fee_sats || 0);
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

                        const remAfterStd = debitCheck.enough ? (curBal - amtBig) : null;
                        let stdStateNoteHtml = "";
                        if (debitCheck.ok && !tooSmallNonSweep && remAfterStd !== null) {
                            if (remAfterStd === 0n) {
                                const destNoun = isSelfRecip
                                    ? "your <span class=\"inline-code\">bc1p</span> wallet"
                                    : "the destination <span class=\"inline-code\">bc1p</span> address";
                                const keepChip = (maxKeepOpenBig >= liveMinWd && lockedInvoiceAmtBig === 0n)
                                    ? renderSetAmountChipsRowHtml([{ amtBig: maxKeepOpenBig, suffixLabel: "KEEP POCKET OPEN", forceMini: true }])
                                    : "";
                                stdStateNoteHtml = `<div class="mt-2"><span class="txt-gold">🧹 <strong>Empty to 0:</strong> Withdraws 100% of your Pocket balance (${K.formatNahInt(amtBig)}, 0 nahs fee) to ${destNoun}.</span>${keepChip}</div>`;
                            } else if (remAfterStd >= debitCheck.minFloorBig) {
                                const sweepChip = (isSelfRecip && lockedInvoiceAmtBig === 0n)
                                    ? renderSetAmountChipsRowHtml([{ amtBig: curBal, suffixLabel: "EMPTY TO 0", forceMini: true }])
                                    : "";
                                stdStateNoteHtml = `<div class="mt-2"><span class="txt-blue">✓ Keeps <strong>${K.formatNahInt(remAfterStd)}</strong> open in your Pocket.</span>${sweepChip}</div>`;
                            }
                        }

                        const stdRows = [
                            { label: "Timechain Payout (0 nahs fee)", valueHtml: esc(K.formatNahInt(amtBig)), valueClass: "txt-blue" },
                            { label: "Est. Network + Exit Fee", valueHtml: esc(K.formatSatsInt(totSats)) }
                        ];
                        if (remAfterStd !== null) {
                            stdRows.push({
                                label: "Remaining Pocket",
                                valueHtml: esc(remAfterStd === 0n ? "0 nahs (Empty to 0)" : K.formatNahInt(remAfterStd)),
                                valueClass: (!debitCheck.floorOk || tooSmallNonSweep) ? "txt-purple" : (remAfterStd === 0n ? "txt-gold" : ""),
                                isTotal: true
                            });
                        }

                        P.setHtmlIfChanged(qBox, renderQuoteRowsHtml(
                            stdRows,
                            `${stdStateNoteHtml}<div class="fs-xs txt-muted mt-2">🛡️ Your browser checks the Station's Bitcoin timechain Vault coins and confirms your exact nahs payout before signing.</div>${highFeeNote}${warnHtml}`
                        ));
                        bindSetAmountChips(qBox, amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });
                        syncWdExecDisabled();
                    }
                }
            });
        };

        setActiveDrawerHooks({
            isInUse: () => !wdState.justSucceeded,
            onSync: makeQuotedDrawerSyncFn({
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
            }),
            onCrossTabSettled: makeCrossTabSettledHandler({
                mode: "withdraw",
                state: wdState,
                recipInp,
                amtInp,
                execBtn,
                resBox,
                rejectIfRetryPending: true,
                rejectRecipientAddr: myAddr
            })
        });

        recipInp.oninput = () => { P.touchActivity(); refreshWdQuote(true); };
        bindNahAmountInput(amtInp, () => { lockedInvoiceAmtBig = 0n; refreshWdQuote(true); });

        const applyMaxWithdrawFill = (fillAmtBig, descLabel, destRaw, isThirdParty) => {
            if (isThirdParty && !confirm(`Send ${descLabel} (${K.formatNahInt(fillAmtBig)}) to external address ${P.shortAddrText(destRaw)}?`)) {
                return false;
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
                            setQuoteErrorHtml(qBox, `⚠️ Balance (${K.formatNahInt(curBal)}) is below the nahs-paid withdrawal minimum (${reqTxt}) — tap <strong>⛓️ PAY FEE IN sats</strong> above to empty your Pocket to 0.`);
                        }
                    } catch (err) {
                        if (activeDrawerMode !== "withdraw") return;
                        execBtn.disabled = true;
                        setQuoteError(qBox, err.message || "Could not calculate max withdrawal");
                    }
                }
            }, "MAX");
        }

        const renderWdBroadcastSuccessHtml = (amtBig, cleanR, txid, rcptOk = true, receiptId = "", stationUrl = "") => {
            const warnLine = rcptOk
                ? ""
                : `<br><span class="txt-gold">⚠️ Station receipt signature could not be verified — verify TxID on <span class="nowrap">nahkahmotors.com</span>.</span>`;
            return renderTimechainBroadcastCard({
                headline: "✅ BITCOIN TIMECHAIN PAYOUT SENT!",
                detailHtml: `Sent <strong>${K.formatNahInt(amtBig)}</strong> to <span class="mono break-all">${esc(cleanR)}</span>${warnLine}`,
                txid,
                receiptId: rcptOk ? receiptId : "",
                stationUrl
            });
        };

        const postWithdrawConfirm = async (sc, liveStation, liveInfo, cleanR, amtBig) => {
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
            const respTxid = K.cleanHex64(finalResp && finalResp.txid);
            if (respTxid && respTxid !== sc.txid) {
                throw new Error("Station confirmation returned a mismatched withdrawal transaction ID.");
            }
            const rcptOk = (finalResp && finalResp.receipt)
                ? await verifyExpectedReceipt(finalResp.receipt, liveInfo.station_pubkey_hex, {
                    rail: "POCKET_WITHDRAW",
                    senderAddr: myAddr,
                    recipientAddr: cleanR,
                    amountBig: amtBig,
                    minFeeBig: 0n,
                    maxFeeBig: 0n
                })
                : Boolean(finalResp && finalResp.already_confirmed);
            K.markSessionOutpointsSpent(sc.spent_user_outpoints);
            retryableSignedWd = null;
            return { txid: sc.txid, rcptOk, receiptId: sc.withdrawal_id };
        };

        const submitWithdrawFlow = async (reuseSigned = null) => {
            let ctx = null;
            let liveInfo = P.getPocketStationInfo();
            let liveStation = P.getActivePocketStationUrl();

            if (reuseSigned) {
                if (!P.isUnlockedFor(myAddr) || !liveInfo || wdState.submitting || P.isPocketActionBusy()) return;
                P.touchActivity();
                const gateNow = P.getPocketStationGate();
                if (!checkDrawerSubmitGate(gateNow.allowWithdraw, gateNow.reason, resBox, execBtn)) return;
            } else {
                ctx = await prepareQuotedDrawerSubmit({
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
                liveInfo = ctx.info;
                liveStation = ctx.stationUrl;
                retryableSignedWd = null;
            }

            const isSpons = !reuseSigned && selectedRail === "SPONSORED_WITHDRAW";
            const cleanR = reuseSigned ? reuseSigned.cleanR : activeQuote.recipientAddr;
            const amtBig = reuseSigned ? reuseSigned.amtBig : activeQuote.quotedAmtBig;
            const sMaxFeeBig = isSpons
                ? (activeQuote.resolvedSponsoredFeeBig ?? resolveSponsoredWithdrawFeeBig(activeQuote.sponsored_withdraw, amtBig))
                : 0n;
            const quotedTotalSats = reuseSigned ? 0 : Number(activeQuote.quotedTotalSats || 0);
            const peerStationToSave = reuseSigned
                ? (reuseSigned.peerStation || "")
                : ((uriTracker.boundAddr === cleanR && uriTracker.destStation) ? uriTracker.destStation : "");
            const peerMemoToSave = reuseSigned
                ? (reuseSigned.peerMemo || "")
                : (uriTracker.boundAddr === cleanR ? (uriTracker.memo || "") : "");
            const prevWdIds = reuseSigned
                ? null
                : new Set(((ctx.snap.pending_withdrawals) || []).map((w) => w && w.withdrawal_id).filter(Boolean));
            const sponsAvailNow = Boolean(
                !reuseSigned && sponsConfigured && activeQuote.sponsored_withdraw && activeQuote.sponsored_withdraw.available
            );

            let preparedWdId = reuseSigned ? reuseSigned.signedConf.withdrawal_id : "";
            let preparedTxid = reuseSigned ? reuseSigned.signedConf.txid : "";
            let selectedFeeOps = reuseSigned ? (reuseSigned.signedConf.spent_user_outpoints || []) : [];

            const finalizeWithdrawSuccess = (outTxid, rcptVerified = true, receiptId = "") => {
                const cleanTx = K.cleanHex64(outTxid);
                if (cleanTx && rcptVerified) {
                    if (cleanR !== myAddr && cleanR !== P.getStationColdAddress(liveInfo)) {
                        P.rememberZapPeer(cleanR, peerMemoToSave, peerStationToSave, false);
                    }
                    P.notifyPaymentSettled({
                        rail: isSpons ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW",
                        stationUrl: liveStation,
                        senderAddress: myAddr,
                        recipientAddress: cleanR,
                        amountNah: amtBig.toString(),
                        txid: cleanTx
                    });
                }
                return renderWdBroadcastSuccessHtml(amtBig, cleanR, cleanTx || outTxid, rcptVerified, receiptId, liveStation);
            };

            await runDrawerSubmission({
                mode: "withdraw",
                state: wdState,
                accountAddr: myAddr,
                execBtn,
                busyLabel: reuseSigned ? "📡 CONFIRMING WITHDRAWAL..." : "🔐 VERIFYING & SIGNING TIMECHAIN TX...",
                defaultBtnLabel: DEFAULT_WD_BTN_LABEL,
                doneBtnLabel: "✓ SENT ON BITCOIN TIMECHAIN",
                resBox,
                executeFn: async () => {
                    if (reuseSigned) {
                        const confRes = await postWithdrawConfirm(reuseSigned.signedConf, liveStation, liveInfo, cleanR, amtBig);
                        return finalizeWithdrawSuccess(confRes.txid, confRes.rcptOk, confRes.receiptId);
                    }

                    if (isSpons) {
                        const finalResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/sponsored",
                            action: "withdraw_spons",
                            parts: [myAddr, cleanR, amtBig.toString(), sMaxFeeBig.toString(), String(ctx.nonce)],
                            payload: {
                                user_address: myAddr,
                                recipient_address: cleanR,
                                amount_nah: K.toJsonSafeInt(amtBig),
                                max_sponsored_fee_nah: K.toJsonSafeInt(sMaxFeeBig),
                                auth_nonce: ctx.nonce
                            },
                            stationUrl: liveStation,
                            stationPubkeyHex: liveInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                        const outTxid = K.cleanHex64(finalResp && finalResp.txid);
                        if (!outTxid) {
                            throw new Error("Station returned an invalid Bitcoin transaction ID for withdrawal.");
                        }
                        const rcptOk = await verifyExpectedReceipt(finalResp && finalResp.receipt, liveInfo.station_pubkey_hex, {
                            rail: "SPONSORED_WITHDRAW",
                            senderAddr: myAddr,
                            recipientAddr: cleanR,
                            amountBig: amtBig,
                            minFeeBig: 1n,
                            maxFeeBig: sMaxFeeBig
                        });
                        const sponsRid = K.normLower((finalResp && finalResp.receipt && finalResp.receipt.transfer_id) || (finalResp && finalResp.withdrawal_id));
                        return finalizeWithdrawSuccess(outTxid, rcptOk, sponsRid);
                    }

                    const coins = await P.fetchPocketTimechainCoins(false);
                    const availFeeList = coins.btc_fee_coins || [];
                    if (availFeeList.length === 0) {
                        if (Number(coins.cloud_unverified_fee_coins_count || 0) > 0) {
                            const skippedTxt = K.formatSatsInt(coins.cloud_unverified_fee_sats || 0n);
                            const altHint = sponsAvailNow
                                ? "switch to ⚡ PAY FEE IN nahs above"
                                : "send a small self-transfer in Cool Wallet at nahkahmotors.com first";
                            throw new Error(
                                `This cloud-hosted Station needs a plain sats fee coin from a recent change output (${skippedTxt} skipped for nah-burn safety) — ${altHint}.`
                            );
                        }
                        if (coins.fee_coins_sync_uncertain) {
                            const sponsAlt = sponsAvailNow ? " (or switch to ⚡ PAY FEE IN nahs above)" : "";
                            throw new Error(
                                `${formatFeeCoinsPendingText(coins.locked_btc_fee_coins_count, coins.locked_btc_fee_sats || 0n)} — wait a few seconds and retry${sponsAlt}.`
                            );
                        }
                    }

                    const std = activeQuote.standard_withdraw || {};
                    const quotedStationFeeSats = Math.max(0, Math.floor(Number(std.station_fee_sats || 0)));
                    const pick = K.selectFeeCoinsForWithdrawal({
                        recommendedFeeSats: std.recommended_fee_sats,
                        stationFeeSats: quotedStationFeeSats,
                        btcFeeCoins: availFeeList,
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
                            `(initial estimate was ${K.formatSatsInt(quotedTotalSats)}).\n\n` +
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
                        stationUrl: liveStation,
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        expectedAddress: myAddr
                    });
                    preparedWdId = K.normLower(prepResp.withdrawal_id);
                    preparedTxid = K.normLower(prepResp.txid);

                    let signedConf;
                    try {
                        signedConf = await K.verifyAndSignPreparedWithdrawal({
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
                        await P.cancelPreparedWithdrawal(prepResp.withdrawal_id, null, true).catch(() => {});
                        window.dispatchEvent(new CustomEvent(P.EVT_WITHDRAW_LOCK_CLEARED));
                        preparedWdId = "";
                        preparedTxid = "";
                        throw verifyErr;
                    }

                    retryableSignedWd = {
                        signedConf,
                        amtBig,
                        cleanR,
                        peerStation: peerStationToSave,
                        peerMemo: peerMemoToSave,
                        createdAtMs: Date.now(),
                        expiresAtMs: P.serverTsToLocalMs(prepResp.expires_at, 120, liveStation)
                    };

                    const confRes = await postWithdrawConfirm(signedConf, liveStation, liveInfo, cleanR, amtBig);
                    return finalizeWithdrawSuccess(confRes.txid, confRes.rcptOk, confRes.receiptId);
                },
                recoverAfterErrorFn: async (err) => {
                    const afterSnap = P.getWalletStateSnap();
                    const pendWds = (afterSnap && afterSnap.pending_withdrawals) || [];
                    const recentTxs = (afterSnap && afterSnap.recent_transfers) || [];
                    let hitPend = null;
                    let targetWid = "";
                    let candTxid = "";
                    let expectedRcpt = null;

                    if (preparedWdId) {
                        targetWid = preparedWdId;
                        hitPend = pendWds.find((w) =>
                            w && K.normLower(w.withdrawal_id) === preparedWdId &&
                            w.status !== "PREPARED" && w.status !== "EVICTED_REVERTED" &&
                            K.normLower(w.recipient_address || myAddr) === cleanR &&
                            K.nahBig(w.amount_nah) === amtBig
                        ) || null;
                        candTxid = (hitPend && (preparedTxid || K.cleanHex64(hitPend.txid))) || preparedTxid;
                        expectedRcpt = {
                            rail: "POCKET_WITHDRAW",
                            senderAddr: myAddr,
                            recipientAddr: cleanR,
                            amountBig: amtBig,
                            minFeeBig: 0n,
                            maxFeeBig: 0n
                        };
                    } else if (isSpons && prevWdIds) {
                        hitPend = pendWds.find((w) =>
                            w && !prevWdIds.has(w.withdrawal_id) && Boolean(w.is_sponsored) &&
                            w.status !== "EVICTED_REVERTED" &&
                            K.normLower(w.recipient_address) === cleanR &&
                            K.nahBig(w.amount_nah) === amtBig &&
                            K.cleanHex64(w.txid)
                        ) || null;
                        if (hitPend) {
                            targetWid = K.normLower(hitPend.withdrawal_id);
                            candTxid = K.cleanHex64(hitPend.txid);
                            expectedRcpt = {
                                rail: "SPONSORED_WITHDRAW",
                                senderAddr: myAddr,
                                recipientAddr: cleanR,
                                amountBig: amtBig,
                                minFeeBig: 1n,
                                maxFeeBig: sMaxFeeBig
                            };
                        }
                    }

                    const hitRcpt = targetWid
                        ? (recentTxs.find((t) => t && K.normLower(t.transfer_id) === targetWid) || null)
                        : null;
                    if ((hitPend || hitRcpt) && candTxid && expectedRcpt) {
                        const gateNow = P.getPocketStationGate();
                        const hitVerified = hitRcpt
                            ? await verifyExpectedReceipt(hitRcpt, liveInfo.station_pubkey_hex, expectedRcpt)
                            : Boolean(hitPend && gateNow.urlOk && !gateNow.severeAlert);
                        if (hitPend || hitVerified) {
                            if (selectedFeeOps.length > 0) K.markSessionOutpointsSpent(selectedFeeOps);
                            retryableSignedWd = null;
                            return finalizeWithdrawSuccess(candTxid, hitVerified, hitRcpt ? targetWid : "");
                        }
                    }
                    if (retryableSignedWd && ((err && err.isClientReject) || !isPreparedLockStillWaiting(preparedWdId, retryableSignedWd))) {
                        retryableSignedWd = null;
                    }
                    return "";
                },
                renderErrorHtmlFn: (err) => {
                    const baseErr = P.renderErrorNoticeHtml((err && err.message) || "Withdrawal failed");
                    if (!retryableSignedWd) return baseErr;
                    return renderSignedActionRetryCard({
                        baseErrHtml: baseErr,
                        titleText: `Signed Withdrawal Ready (${K.formatNahInt(retryableSignedWd.amtBig)} → ${P.shortAddrText(retryableSignedWd.cleanR)})`,
                        primaryBtnId: "btn-retry-confirm-wd",
                        primaryBtnClass: "btn-zap",
                        primaryBtnLabel: "📡 RETRY CONFIRMING WITHDRAWAL"
                    });
                },
                onAfterErrorRender: () => bindSignedActionRetryCard({
                    state: wdState,
                    getRetryPayload: () => retryableSignedWd,
                    primaryBtnId: "btn-retry-confirm-wd",
                    primaryBusyLabel: "📡 CONFIRMING...",
                    onRetry: (savedWd) => submitWithdrawFlow(savedWd)
                }),
                onAfterSuccessSync: (stillOpen) => { if (stillOpen) renderWdInflightStatus(); },
                onRequote: () => { renderWdInflightStatus(); if (!retryableSignedWd) refreshWdQuote(false); }
            });
        };

        execBtn.onclick = () => submitWithdrawFlow(null);
        renderWdInflightStatus();
        refreshWdQuote(false);

        if (scrollToDrawer) P.scrollElementIntoViewSmooth("pocket-drawer-box", "start");
        return true;
    }

    window.NahPayDrawers = Object.freeze({
        BUILD_ID,
        getActiveDrawerMode,
        isDrawerGateInFlight,
        isDrawerActivelyInUse,
        setActiveDrawerHooks,
        canAutoRouteIncomingZap,
        notifyCrossTabPaymentSettled,
        syncActiveDrawer,
        prepareAuthenticatedDrawer,
        openDrawerShell,
        closePocketDrawer,
        bindNahAmountInput,
        renderSetAmountChipsRowHtml,
        renderSetAmountChipHtml,
        buildZeroPocketOpenChips,
        bindSetAmountChips,
        tryRouteTimechainUriToWithdraw,
        handleBoardCheckIn,
        openSendDrawer,
        openDepositDrawer,
        openWithdrawDrawer
    });
})();
