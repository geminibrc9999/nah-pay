// ============================================================================
// NAH-PAY-APP.JS (v4.9): LAYER 3B — ROUTER, SHOP REGISTER COUNTER & BOOTLOADER
// Design Philosophy: Pure Whole-Number nahs • 0 Keys on Tablet • 1-Way DAG
// Sections:
//   1. Top-Level 4-Tab Router, Multi-Tab Zap Handoff & Counter Screen WakeLock
//   2. Tab 4: Keyless Shop Register & Community Counter (Live 1-for-1 Check)
//   3. Deep-Link & Hash Route Inspector, Event Delegation & App Bootloader
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const POS_INFO_REFRESH_TTL_MS = 45000;
    const POS_UNSYNCED_INFO_REFRESH_MS = 10000;
    const POS_L1_POLL_STRIDE = 5;
    const POS_MAX_TIMECHAIN_HITS_PER_POLL = 3;
    const AUTO_SYNC_THROTTLE_MS = 10000;
    const POCKET_BG_WATCHDOG_MS = 6000;
    const POCKET_BG_LOCK_THRESHOLD_MS = 3 * 60 * 1000;

    const ZAP_HANDOFF_CHANNEL = "nah_pay_zap_v1";
    const TAB_INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    const PAYMENT_HASH_PREFIX_RE = /^(?:nah[:;/?%]|bitcoin[:%]|(?:bc1|tb1|bcrt1)[a-z0-9]{6,}|[13][a-km-zA-HJ-NP-Z1-9]{24,35}(?:[?&]|$))/i;

    const TAB_BUTTON_MAP = Object.freeze({
        "tab-intro": "tab-btn-intro",
        "tab-zaps": "tab-btn-zaps",
        "tab-pocket": "tab-btn-pocket",
        "tab-merchant": "tab-btn-merchant"
    });

    const TAB_TO_HASH = Object.freeze({
        "tab-intro": "#why",
        "tab-zaps": "#zaps",
        "tab-pocket": "#pocket",
        "tab-merchant": "#merchant"
    });

    const HASH_TO_TAB = Object.freeze({
        "why": "tab-intro",
        "intro": "tab-intro",
        "tab-intro": "tab-intro",
        "zaps": "tab-zaps",
        "zap": "tab-zaps",
        "tab-zaps": "tab-zaps",
        "pocket": "tab-pocket",
        "wallet": "tab-pocket",
        "tab-pocket": "tab-pocket",
        "merchant": "tab-merchant",
        "pos": "tab-merchant",
        "register": "tab-merchant",
        "tab-merchant": "tab-merchant"
    });

    function keys() {
        if (!window.NahPayKeys || typeof window.NahPayKeys.runSelfTest !== "function") {
            throw new Error("Wallet modules (nah-pay-keys.js & nah-pay-core.js) have not finished loading — check index.html script tags and refresh.");
        }
        return window.NahPayKeys;
    }

    function pocket() {
        if (!window.NahPayPocket) {
            throw new Error("Pocket module (nah-pay-pocket.js) has not finished loading — refresh the page.");
        }
        return window.NahPayPocket;
    }

    function drawers() {
        if (!window.NahPayDrawers) {
            throw new Error("Pocket drawers module (nah-pay-drawers.js) has not finished loading — refresh the page.");
        }
        return window.NahPayDrawers;
    }

    const byId = (id) => (window.NahPayPocket ? window.NahPayPocket.byId(id) : document.getElementById(id));
    const esc = (v) => (window.NahPayPocket ? window.NahPayPocket.esc(v) : String(v ?? "").replace(/[&<>"']/g, ""));

    let activeTabId = "tab-intro";
    let bootCompleted = false;
    let lastGestureTouchMs = 0;
    let appHiddenAtMs = document.hidden ? Date.now() : 0;

    let zapHandoffChannel = null;
    let lastZapHandoffReqId = "";

    // --- KEYLESS SHOP REGISTER STATE (0 WALLET KEYS EVER TOUCH TAB 4) ---
    let activePosStationUrl = "https://station.nahkahmotors.com";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posReserveHealth = null;
    let posColdAddress = "";
    let lastPosInfoFetchedAt = 0;
    let lastPosRegisterKey = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;
    let posPollTimer = null;
    let posPollInFlight = false;
    let posConnectSeq = 0;
    let posSaleSeq = 0;
    let posRecentRenderSeq = 0;
    let posLoadedOnce = false;
    let posAudioCtx = null;
    let posWakeLockSentinel = null;

    function isPosSaleAwaitingTaps(sale = posActiveSale) {
        return Boolean(sale && (sale.isStatic || !sale.paid));
    }

    // --- 1. TOP-LEVEL 4-TAB ROUTER, MULTI-TAB ZAP HANDOFF & COUNTER WAKELOCK ---
    function initZapHandoffChannel() {
        if (zapHandoffChannel || typeof window.BroadcastChannel !== "function") return;
        try {
            zapHandoffChannel = new window.BroadcastChannel(ZAP_HANDOFF_CHANNEL);
        } catch (e) {
            zapHandoffChannel = null;
            return;
        }

        zapHandoffChannel.onmessage = (ev) => {
            const msg = ev && ev.data;
            if (!msg || typeof msg !== "object" || msg.senderTabId === TAB_INSTANCE_ID) return;
            const K = keys();
            const P = pocket();
            const D = drawers();

            if (msg.type === "ZAP_ACK") {
                if (msg.targetTabId === TAB_INSTANCE_ID && msg.reqId && msg.reqId === lastZapHandoffReqId) {
                    P.notePendingDeepLinkAcked();
                }
                return;
            }

            if (msg.type === "ZAP_URI" && typeof msg.uri === "string" && bootCompleted) {
                const bgExpired = document.hidden && appHiddenAtMs > 0 && (Date.now() - appHiddenAtMs) > POCKET_BG_LOCK_THRESHOLD_MS;
                if (bgExpired || !P.getUnlockedAccount() || !K.isSessionUnlocked() || P.isColdRegisterUnlocked()) {
                    return;
                }
                let dec;
                try {
                    dec = K.decodeNahPaymentUri(msg.uri, P.getActivePocketStationUrl(), true);
                } catch (e) {
                    return;
                }

                if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", false);

                const hasActiveDrawerOrTx = Boolean(D.getActiveDrawerMode() || P.isPocketActionBusy());
                if (!hasActiveDrawerOrTx && P.getWalletStateSnap()) {
                    P.hidePocketNotice();
                    D.routeDecodedUriOrSend(dec.nah_uri, true);
                } else {
                    // Defer auto-consume when a drawer or action is active so switching tabs never wipes open inputs
                    P.setPendingDeepLinkUri(dec.nah_uri, hasActiveDrawerOrTx);
                    P.renderPendingDeepLinkNotice(true);
                    if (!P.getWalletStateSnap() && navigator.onLine !== false) {
                        P.refreshPocketState(false).catch(() => {});
                    }
                }

                try {
                    zapHandoffChannel.postMessage({
                        type: "ZAP_ACK",
                        senderTabId: TAB_INSTANCE_ID,
                        targetTabId: String(msg.senderTabId || ""),
                        reqId: String(msg.reqId || "")
                    });
                } catch (e) {}
            }
        };
    }

    function broadcastLockedTabZapUri(nahUri) {
        if (!zapHandoffChannel || !nahUri) return;
        lastZapHandoffReqId = `${TAB_INSTANCE_ID}:${Date.now()}`;
        try {
            zapHandoffChannel.postMessage({
                type: "ZAP_URI",
                senderTabId: TAB_INSTANCE_ID,
                reqId: lastZapHandoffReqId,
                uri: String(nahUri)
            });
        } catch (e) {}
    }

    async function releasePosWakeLock() {
        const cur = posWakeLockSentinel;
        posWakeLockSentinel = null;
        if (cur && typeof cur.release === "function") {
            try { await cur.release(); } catch (e) {}
        }
    }

    async function syncPosWakeLock() {
        const shouldHold = Boolean(!document.hidden && activeTabId === "tab-merchant" && isPosSaleAwaitingTaps());
        if (!shouldHold) {
            if (posWakeLockSentinel) await releasePosWakeLock();
            return;
        }
        if (posWakeLockSentinel && !posWakeLockSentinel.released) return;
        if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") return;
        try {
            const sentinel = await navigator.wakeLock.request("screen");
            if (document.hidden || activeTabId !== "tab-merchant" || !isPosSaleAwaitingTaps()) {
                try { await sentinel.release(); } catch (e) {}
                return;
            }
            posWakeLockSentinel = sentinel;
            sentinel.addEventListener("release", () => {
                if (posWakeLockSentinel === sentinel) posWakeLockSentinel = null;
            });
        } catch (e) {
            posWakeLockSentinel = null;
        }
    }

    function maybeBackgroundSyncUnlockedPocket(throttleMs = AUTO_SYNC_THROTTLE_MS) {
        if (!window.NahPayKeys || typeof window.NahPayKeys.runSelfTest !== "function" || !window.NahPayPocket || !window.NahPayDrawers) return;
        const K = keys();
        const P = pocket();
        const D = drawers();
        if (
            navigator.onLine === false ||
            !P.getUnlockedAccount() ||
            !K.isSessionUnlocked() ||
            P.isPocketActionBusy() ||
            (Date.now() - P.getLastPocketSyncAt()) < throttleMs
        ) {
            return;
        }
        P.refreshPocketState(false).then((ok) => {
            if (ok) D.syncActiveDrawer(false);
        }).catch(() => {});
    }

    async function handleManualPocketSync() {
        const P = pocket();
        const D = drawers();
        P.touchActivity();
        await P.withButtonBusy("btn-pocket-refresh", "↻ SYNCING...", async () => {
            const ok = await P.refreshPocketState(true);
            if (ok) await D.syncActiveDrawer(true);
            await P.refreshZapBoard(false);
        }, "↻ SYNC");
    }

    function openPayTab(tabId, updateUrlHash = false) {
        if (!TAB_BUTTON_MAP[tabId]) return;
        activeTabId = tabId;

        for (const [paneId, btnId] of Object.entries(TAB_BUTTON_MAP)) {
            const pane = byId(paneId);
            const btn = byId(btnId);
            const isTarget = paneId === tabId;
            if (pane) pane.classList.toggle("active", isTarget);
            if (btn) {
                btn.classList.toggle("active", isTarget);
                btn.setAttribute("aria-selected", isTarget ? "true" : "false");
            }
        }

        const P = window.NahPayPocket || null;
        const D = window.NahPayDrawers || null;

        if (updateUrlHash && (!P || !P.getPendingDeepLinkUri())) {
            const desiredHash = TAB_TO_HASH[tabId] || "";
            if (desiredHash && window.location.hash !== desiredHash) {
                try {
                    window.history.replaceState(null, "", `${window.location.pathname || "/"}${desiredHash}`);
                } catch (e) {}
            }
        }

        if (tabId !== "tab-pocket") {
            if (D) D.stopCameraStream();
            if (P) {
                P.maskImportChips();
                P.resetPasswordFields();
            }
        } else if (bootCompleted) {
            if (P && !P.getPocketStationInfo() && navigator.onLine !== false) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            }
            maybeBackgroundSyncUnlockedPocket(15000);
        }

        if (tabId === "tab-merchant") {
            if (bootCompleted) onMerchantTabActivated();
        } else {
            stopPosPolling();
        }
        syncPosWakeLock().catch(() => {});
    }

    // --- 2. TAB 4: KEYLESS SHOP REGISTER & COMMUNITY COUNTER ---
    function stopPosPolling() {
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
    }

    function clearPosStationState() {
        posStationInfo = null;
        posUrlBinding = null;
        posReserveHealth = null;
        posColdAddress = "";
        lastPosInfoFetchedAt = 0;
        lastPosRegisterKey = "";
    }

    function nextPosPollDelay() {
        if (!posActiveSale) return 0;
        return isPosSaleAwaitingTaps() ? POS_POLL_MS : POS_IDLE_POLL_MS;
    }

    function showPosNotice(htmlMsg, isError = true) {
        pocket().setNoticeBox("pos-status-msg", htmlMsg, isError, "always");
    }

    function hidePosNotice() {
        pocket().setNoticeBox("pos-status-msg", "");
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
            <div style="color:var(--gold-orange); font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                ${esc(headline)}
            </div>
            <div style="font-weight:500; color:var(--gold-glint);">
                ${bodyHtml}
            </div>
        `;
    }

    function renderPosWaitingStatusHtml(sale, coldAddr) {
        if (sale && !sale.isStatic && (sale.mempoolSeenTxid || sale.verifiedExitCounts.size > 0)) {
            return `⏳ Payment seen on the Bitcoin timechain (waiting for 1st block confirmation)... (<a href="https://mempool.space/address/${esc(coldAddr)}" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); text-decoration:underline;">View on Bitcoin Timechain ↗</a>)`;
        }
        const waitLabel = (sale && sale.isStatic)
            ? "🟢 Static Counter QR live — waiting for taps..."
            : "⏳ Waiting for customer tap...";
        return `${waitLabel} (<a href="https://mempool.space/address/${esc(coldAddr)}" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); text-decoration:underline;">View Cold Address on Bitcoin Timechain ↗</a>)`;
    }

    function showPosMempoolPendingState({
        sale,
        pollCold,
        allowCounterTap = true,
        headline,
        bodyHtml,
        preserveExistingSingleBanner = false
    }) {
        const memBanner = byId("pos-mempool-banner");
        if (memBanner && (sale.isStatic || !preserveExistingSingleBanner || !sale.mempoolSeenTxid)) {
            memBanner.style.display = "block";
            memBanner.innerHTML = renderPosMempoolBannerHtml({ headline, bodyHtml });
        }
        if (!sale.isStatic && allowCounterTap) {
            const pollSt = byId("pos-poll-status");
            if (pollSt) {
                pollSt.style.color = "var(--tone-warn)";
                pollSt.innerHTML = renderPosWaitingStatusHtml(sale, pollCold);
            }
        }
    }

    function renderPosConnectionWarning() {
        const pollSt = byId("pos-poll-status");
        if (!pollSt) return;
        pollSt.style.color = "var(--tone-warn)";
        pollSt.textContent = navigator.onLine === false
            ? "⚠️ Internet disconnected — reconnect to resume live payment checks..."
            : "⚠️ Connection interrupted — retrying Station register automatically...";
    }

    function renderPosRegisterCard(force = false) {
        const card = byId("pos-register-card");
        const amtInp = byId("pos-amount-input");
        if (!card || !posStationInfo || !posColdAddress) return;
        const K = keys();
        const P = pocket();

        const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const feePpm = Number((posStationInfo.fee_schedule && posStationInfo.fee_schedule.send_fee_ppm) ?? 1);
        if (amtInp) amtInp.placeholder = `e.g. 250,000 (min ${K.formatNahInt(minTr)})`;

        const desc = P.describeStationStatus({
            currentUrl: activePosStationUrl,
            stationInfo: posStationInfo,
            urlBind: posUrlBinding,
            health: posReserveHealth,
            switchAttr: "data-switch-pos-station",
            switchLabel: "LOAD VERIFIED STATION ADDRESS"
        });
        const nextKey = `${activePosStationUrl}|${posColdAddress}|${minTr.toString()}|${feePpm}|${desc.statusKey}`;
        if (!force && nextKey === lastPosRegisterKey) return;
        lastPosRegisterKey = nextKey;

        card.innerHTML = `
            <div style="color:${desc.color}; font-weight:700; margin-bottom:4px;">
                ${desc.posHeadHtml}
            </div>
            ${desc.fixBtnHtml}
            <div style="word-break:break-all; font-family:var(--font-mono); font-size:11px; color:var(--tone-ink);">
                ❄️ Cold Wallet Target: <strong>${P.formatAddressHighlight(posColdAddress)}</strong>
            </div>
            <div style="font-size:11px; color:var(--tone-muted); margin-top:3px;">
                Min counter sale: <strong>${K.formatNahInt(minTr)}</strong> • Fee: <strong>${esc(P.formatFeeRatePlain(feePpm))}</strong>
            </div>
        `;
    }

    function resetPosOnIdentityChange(cardMsgHtml, noticeHtml) {
        posSaleSeq++;
        posActiveSale = null;
        clearPosStationState();
        syncPosWakeLock().catch(() => {});
        const qrBox = byId("pos-qr-display-box");
        if (qrBox) qrBox.style.display = "none";
        const regCard = byId("pos-register-card");
        if (regCard) regCard.innerHTML = cardMsgHtml;
        showPosNotice(noticeHtml);
    }

    function resetPosOnColdAddressChange() {
        resetPosOnIdentityChange(
            `<span style="color:var(--tone-err); font-weight:700;">⚠️ Station Cold Wallet address changed — tap LOAD REGISTER above to refresh.</span>`,
            "⚠️ This Station's Cold Wallet address was updated on the server — tap <strong>LOAD REGISTER</strong> above before ringing up the next sale."
        );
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
        const amtStr = keys().formatNahInt(amountBig);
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
                pollSt.style.color = "var(--tone-ok)";
                pollSt.textContent = "🟢 Static Counter QR live — ready for next tap...";
            }
            return;
        }

        sale.paid = true;
        syncPosWakeLock().catch(() => {});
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
            pollSt.style.color = "var(--tone-ok)";
            pollSt.textContent = singlePaidStatusText;
        }
    }

    function getActivePosQrPayload() {
        if (!posActiveSale) return "";
        return posQrFormat === "web" ? posActiveSale.webUri : posActiveSale.rawUri;
    }

    function renderActivePosQrPayload() {
        if (!posActiveSale) return;
        pocket().renderQrModeStage({
            format: posQrFormat,
            webBtn: byId("btn-pos-mode-web"),
            rawBtn: byId("btn-pos-mode-raw"),
            svgSlot: byId("pos-qr-svg-slot"),
            uriEl: byId("pos-uri-text"),
            rawNahUri: posActiveSale.rawUri,
            webUri: posActiveSale.webUri,
            copyBtn: byId("btn-pos-copy-uri"),
            webCopyLabel: "📋 COPY PAYMENT QR LINK",
            rawCopyLabel: "⚡ COPY nah: WALLET LINK"
        });
    }

    async function loadMerchantPosStation(rawUrl, forceVaultRefresh = false) {
        const K = keys();
        const P = pocket();
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const loadBtn = byId("btn-pos-connect");
        stopPosPolling();
        hidePosNotice();

        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawUrl || (inp && inp.value) || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:var(--tone-err);">⚠️ ${esc(err.message)}</span>`;
            return false;
        }

        const myPosConnSeq = ++posConnectSeq;
        const reqStartedAtMs = Date.now();
        if (posActiveSale && normUrl !== activePosStationUrl) clearPosSale();
        lastPosRegisterKey = "";
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading shop register & checking live 1-for-1 reserve proof...";
        if (loadBtn) {
            loadBtn.disabled = true;
            loadBtn.textContent = "LOADING...";
        }

        try {
            const bundle = await P.fetchAndVerifyStationBundle(normUrl, Boolean(forceVaultRefresh), reqStartedAtMs);
            if (myPosConnSeq !== posConnectSeq) return false;

            const info = bundle.info;
            const health = bundle.health;
            const coldAddr = P.getValidStationColdAddress(info);
            if (!coldAddr) {
                const forbidden = K.getForbiddenRecipientReason(P.getStationColdAddress(info), info);
                throw new Error(
                    forbidden
                        ? `Station has not set up a personal Cold Wallet address yet (${forbidden})`
                        : "Station has not set up a personal bc1p Cold Wallet address yet."
                );
            }

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posUrlBinding = bundle.urlBind;
            posReserveHealth = health;
            posColdAddress = coldAddr;
            lastPosInfoFetchedAt = Date.now();
            posLoadedOnce = true;
            if (P.canPersistPosStation() && bundle.urlBind.ok && health.proofsOk && !health.confirmedDeficit) {
                P.writeStorageStr(P.POS_STATION_KEY, normUrl);
            }

            renderPosRegisterCard(true);
            await pollPosCounterState(false);
            return true;
        } catch (err) {
            if (myPosConnSeq !== posConnectSeq) return false;
            clearPosStationState();
            if (card) card.innerHTML = `<span style="color:var(--tone-err);">❌ ${esc(err.message || "Could not load shop register")}</span>`;
            return false;
        } finally {
            if (myPosConnSeq === posConnectSeq && loadBtn) {
                loadBtn.disabled = false;
                loadBtn.textContent = "LOAD REGISTER";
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

        const K = keys();
        const P = pocket();
        const pollUrl = activePosStationUrl;
        const pollCold = posColdAddress;
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const pollReqStartMs = Date.now();
            const infoRefreshTtl = (posStationInfo.indexer_synced === false)
                ? POS_UNSYNCED_INFO_REFRESH_MS
                : POS_INFO_REFRESH_TTL_MS;
            const shouldRefreshPosInfo = (pollReqStartMs - lastPosInfoFetchedAt) >= infoRefreshTtl;

            const [st, freshInfo] = await Promise.all([
                P.fetchStationJson(pollUrl, `/station/v1/state/${encodeURIComponent(pollCold)}`),
                shouldRefreshPosInfo ? P.fetchStationJson(pollUrl, "/station/v1/info", 10000).catch(() => null) : Promise.resolve(null)
            ]);
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) return;

            if (freshInfo && typeof freshInfo === "object" && freshInfo.vault_address && freshInfo.station_pubkey_hex) {
                if (P.hasStationIdentityChanged(posStationInfo, freshInfo)) {
                    resetPosOnIdentityChange(
                        `<span style="color:var(--tone-err); font-weight:700;">🚨 Station signing key or Vault address changed — tap LOAD REGISTER above to verify.</span>`,
                        "🚨 <strong>Security Alert:</strong> This Station's signing key or Hot Vault address changed — tap <strong>LOAD REGISTER</strong> above and re-check your Cold Wallet address before ringing up sales."
                    );
                    return;
                }
                if (P.getStationColdAddress(freshInfo) !== pollCold) {
                    resetPosOnColdAddressChange();
                    return;
                }
                posStationInfo = freshInfo;
                posUrlBinding = K.inspectStationUrlBinding(pollUrl, freshInfo.public_url);
                lastPosInfoFetchedAt = Date.now();
            }

            if (st && st.is_cold_register === false) {
                resetPosOnColdAddressChange();
                return;
            }

            const pollPubkey = posStationInfo.station_pubkey_hex;
            const posProof = await P.verifyPosStateProof({
                stationInfo: posStationInfo,
                urlBind: posUrlBinding,
                coldAddress: pollCold,
                stateSnap: st,
                requestStartedAtMs: pollReqStartMs,
                nonBlockingVaultRefresh: true
            });
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) return;
            posReserveHealth = posProof.health;
            renderPosRegisterCard(false);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart) {
                const pollSt = byId("pos-poll-status");
                if (!posProof.allowCounterTap) {
                    showPosNotice(`🚨 <strong>Reserve Safety Alert:</strong> ${esc(posProof.reason)} — local Pocket taps are paused until 1-for-1 Vault backing is restored.`);
                    if (pollSt && isPosSaleAwaitingTaps()) {
                        pollSt.style.color = "var(--tone-err)";
                        pollSt.textContent = "🚨 Reserve shortfall alert — local Pocket taps paused.";
                    }
                } else if (posActiveSale.pollFailures > 0 || posActiveSale.hadReserveAlert) {
                    posActiveSale.pollFailures = 0;
                    if (posActiveSale.hadReserveAlert) {
                        posActiveSale.hadReserveAlert = false;
                        hidePosNotice();
                    }
                    if (pollSt && isPosSaleAwaitingTaps()) {
                        const hasMempoolWait = !posActiveSale.isStatic && (posActiveSale.mempoolSeenTxid || posActiveSale.verifiedExitCounts.size > 0);
                        pollSt.style.color = hasMempoolWait
                            ? "var(--tone-warn)"
                            : ((posActiveSale.isStatic && posActiveSale.tapCount > 0) ? "var(--tone-ok)" : "var(--tone-accent)");
                        pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, pollCold);
                    }
                }
                if (!posProof.allowCounterTap) posActiveSale.hadReserveAlert = true;
            }

            const allRecent = Array.isArray(st.recent_transfers) ? st.recent_transfers : [];
            const incoming = allRecent.filter((tx) => tx && String(tx.recipient_address || "").toLowerCase() === pollCold);

            await renderPosRecentReceipts(incoming, pollPubkey, pollUrl, pollCold);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && isPosSaleAwaitingTaps()) {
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
                        const txAmtBig = K.nahBig(tx.amount_nah);
                        const amtMatches = posActiveSale.isStatic ? (txAmtBig >= minTr) : (txAmtBig === posActiveSale.amountBig);
                        if (!amtMatches) {
                            posActiveSale.baselineIds.add(tx.transfer_id);
                            continue;
                        }

                        const sigOk = await K.verifyPaymentReceipt(tx, pollPubkey);
                        if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                            continue;
                        }

                        const rail = String(tx.rail || "").trim().toUpperCase();
                        const matchCode = K.formatReceiptMatchCode(tx.transfer_id);
                        const proofLink = P.renderReceiptProofAnchorHtml(pollUrl, tx.transfer_id, true);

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

                            showPosMempoolPendingState({
                                sale: posActiveSale,
                                pollCold,
                                allowCounterTap: true,
                                headline: `⏳ PAYMENT SENT ON BITCOIN TIMECHAIN (WAITING FOR 1ST BLOCK • ${matchCode})`,
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block (<a href="https://mempool.space/address/${esc(pollCold)}" target="_blank" rel="noopener noreferrer" style="color:var(--tone-dark-cyan); text-decoration:underline;">View Cold Address on Bitcoin Timechain ↗</a>).`,
                                preserveExistingSingleBanner: true
                            });
                        }
                    }
                }

                if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && pollUrl === activePosStationUrl && isPosSaleAwaitingTaps()) {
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

                if (isPosSaleAwaitingTaps() &&
                    (sawNewExitReceipt || posActiveSale.pollCount === 1 || posActiveSale.pollCount % POS_L1_POLL_STRIDE === 0)) {
                    const cleanVault = String(posStationInfo.vault_address || "").trim().toLowerCase();

                    for (let step = 0; step < POS_MAX_TIMECHAIN_HITS_PER_POLL; step++) {
                        if (!isPosSaleAwaitingTaps() || posActiveSale.saleSeq !== saleSeqAtStart) {
                            break;
                        }
                        const activeVerifiedExitAmts = [];
                        for (const [amtKey, cnt] of posActiveSale.verifiedExitCounts.entries()) {
                            if (cnt > 0) activeVerifiedExitAmts.push(amtKey);
                        }

                        const hit = await K.detectColdAddressMempoolNah({
                            coldAddress: pollCold,
                            vaultAddress: cleanVault,
                            exactAmountNah: posActiveSale.isStatic ? 0n : posActiveSale.amountBig,
                            minAmountNah: posActiveSale.isStatic ? minTr : posActiveSale.amountBig,
                            baseline: posActiveSale.coldBaseline,
                            watchedMempoolTxids: posActiveSale.watchedMempoolTxids,
                            paidTxids: posActiveSale.paidTimechainTxids,
                            verifiedVaultExitAmounts: activeVerifiedExitAmts
                        });
                        if (!hit || !isPosSaleAwaitingTaps() || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                            break;
                        }

                        const isFromThisVault = Boolean(hit.fromVault);
                        const hitAmtKey = hit.amountNahBig.toString();

                        if (hit.confirmed) {
                            posActiveSale.paidTimechainTxids.add(hit.txid);
                            posActiveSale.watchedMempoolTxids.delete(hit.txid);
                            if (posActiveSale.mempoolSeenTxid === hit.txid) posActiveSale.mempoolSeenTxid = "";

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
                                headlineSuffix: " ON BITCOIN TIMECHAIN",
                                matchCode: confirmedCode,
                                detailHtml: `${esc(blkTxt)}${payerTxt} • <a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:var(--gold-glint); text-decoration:underline;">View Tx ↗</a>`,
                                singlePaidStatusText: `✓ Direct Bitcoin timechain payment confirmed (${blkTxt}).`,
                                clearStaticMempool
                            });
                            if (!posActiveSale.isStatic) break;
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

                            showPosMempoolPendingState({
                                sale: posActiveSale,
                                pollCold,
                                allowCounterTap: posProof.allowCounterTap,
                                headline: `⏳ PAYMENT SEEN ON BITCOIN TIMECHAIN (WAITING FOR 1ST BLOCK${codeSuffix})`,
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(hit.amountNahBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block (<a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:var(--tone-dark-cyan); text-decoration:underline;">View Payment on Bitcoin Timechain ↗</a>).`
                            });
                        }
                    }
                }
            }
        } catch (err) {
            if (isPosSaleAwaitingTaps() && posActiveSale.saleSeq === saleSeqAtStart) {
                posActiveSale.pollFailures = (posActiveSale.pollFailures || 0) + 1;
                if (posActiveSale.pollFailures >= 2 || navigator.onLine === false) {
                    renderPosConnectionWarning();
                }
            }
        } finally {
            posPollInFlight = false;
        }

        const nextDelay = nextPosPollDelay();
        if (scheduleNext && nextDelay > 0 && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && !document.hidden) {
            if (activeTabId === "tab-merchant") {
                posPollTimer = setTimeout(() => pollPosCounterState(true), nextDelay);
            }
        }
    }

    async function renderPosRecentReceipts(incomingList, stationPubkeyHex, stationUrl = activePosStationUrl, coldAddr = posColdAddress) {
        const K = keys();
        const P = pocket();
        const el = byId("pos-recent-list");
        if (!el) return;
        const myRenderSeq = ++posRecentRenderSeq;

        if (!incomingList.length) {
            el.innerHTML = `No payments recorded yet for ${P.shortAddress(coldAddr)}.`;
            return;
        }
        const rows = [];
        for (const tx of incomingList.slice(0, 12)) {
            const ok = await K.verifyPaymentReceipt(tx, stationPubkeyHex);
            if (myRenderSeq !== posRecentRenderSeq || stationUrl !== activePosStationUrl) return;
            const isInstantPocket = String(tx.rail || "").trim().toUpperCase() === "POCKET_TO_POCKET";
            const railBadge = isInstantPocket
                ? `<span style="color:var(--tone-ok); font-size:10.5px; font-weight:700; margin-left:4px;">⚡ INSTANT</span>`
                : `<span style="background:var(--gold-tint); color:var(--tone-warn); border:1px solid var(--forge-orange); border-radius:4px; padding:1px 5px; font-size:9.5px; font-weight:700; margin-left:4px;">⛓️ BITCOIN TIMECHAIN (CHECK BLOCK)</span>`;

            rows.push(`
                <div class="receipt-row flex-between" style="gap:8px;">
                    <div>
                        <strong style="font-family:var(--font-mono); color:${isInstantPocket ? "var(--tone-ok)" : "var(--tone-warn)"};">+${K.formatNahInt(tx.amount_nah)}</strong>
                        ${P.renderReceiptCodeAndProofHtml(tx, stationUrl, ok)}
                        ${railBadge}
                        <div style="font-size:10.5px; color:var(--tone-muted); margin-top:2px;">From: ${P.shortAddress(tx.sender_address)}</div>
                    </div>
                    <span style="font-size:10.5px; color:var(--tone-muted); white-space:nowrap;">${esc(P.formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        if (myRenderSeq === posRecentRenderSeq && stationUrl === activePosStationUrl) {
            el.innerHTML = rows.join("");
        }
    }

    async function launchPosQrSession(isStaticMode = false) {
        const K = keys();
        const P = pocket();
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        hidePosNotice();
        primePosAudioContext();

        const stInp = byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        if (stInp && stInp.value.trim()) {
            try {
                wantUrl = K.coerceStationInputUrl(stInp.value, true);
            } catch (err) {
                showPosNotice(`⚠️ ${esc(err.message)}`);
                return;
            }
        }

        const needsFreshLoad = !posStationInfo || !posColdAddress || wantUrl !== activePosStationUrl ||
            (posReserveHealth && (!posReserveHealth.proofsOk || posReserveHealth.confirmedDeficit));
        if (needsFreshLoad) {
            const ok = await loadMerchantPosStation(wantUrl, true);
            if (!ok) {
                showPosNotice("⚠️ Could not load your shop register — check the Station web address above and tap <strong>LOAD REGISTER</strong>.");
                return;
            }
        }
        if (posUrlBinding && !posUrlBinding.ok) {
            const fixBtn = P.buildSafeBoundSwitchBtn(activePosStationUrl, posUrlBinding, "data-switch-pos-station", "LOAD VERIFIED STATION ADDRESS");
            showPosNotice(`🛡️ <strong>Station Address Mismatch:</strong> ${esc(posUrlBinding.reason)}. Load the verified Station web address before showing a live payment QR.${fixBtn}`);
            return;
        }
        if (posReserveHealth && (!posReserveHealth.proofsOk || posReserveHealth.confirmedDeficit)) {
            showPosNotice(`🚨 <strong>Reserve Safety Gate:</strong> ${esc(posReserveHealth.reason)} — restore 1-for-1 Vault backing and tap <strong>LOAD REGISTER</strong> before ringing up counter taps.`);
            return;
        }

        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const maxPay = P.getPolicyBound(posStationInfo, "max_payment_nahs", K.MAX_NAH_SUPPLY);

        let amtBig = 0n;
        if (!isStaticMode) {
            const parsed = K.parseStrictNahAmount(amtInp ? amtInp.value : "");
            if (!parsed || parsed < minTr) {
                showPosNotice(`⚠️ Enter a whole-number sale price of at least <strong>${K.formatNahInt(minTr)}</strong> (or tap <strong>🪧 STATIC COUNTER QR</strong> to let buyers enter the amount).`);
                if (amtInp) amtInp.focus();
                return;
            }
            if (parsed > maxPay) {
                showPosNotice(`⚠️ Sale price exceeds this Station's single-tap limit (<strong>${K.formatNahInt(maxPay)}</strong>).`);
                if (amtInp) amtInp.focus();
                return;
            }
            amtBig = parsed;
        } else if (amtInp) {
            amtInp.value = "";
        }

        stopPosPolling();
        const mySaleSeq = ++posSaleSeq;
        const memo = K.truncateUtf8Str(String((memoInp && memoInp.value) || "").trim(), 60);
        const snapReqStartMs = Date.now();

        let snap;
        let coldBaseline;
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ STARTING REGISTER QR...";
            [snap, coldBaseline] = await Promise.all([
                P.fetchStationJson(activePosStationUrl, `/station/v1/state/${encodeURIComponent(posColdAddress)}`),
                K.snapshotColdAddressBaseline(posColdAddress)
            ]);
        } catch (err) {
            showPosNotice(`⚠️ Cannot create a live Payment QR while unable to reach <strong>${esc(activePosStationUrl)}</strong> — check your internet connection and try again.`);
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (mySaleSeq !== posSaleSeq) return;

        if (snap && snap.is_cold_register === false) {
            resetPosOnColdAddressChange();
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
        renderPosRegisterCard(false);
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
            posStationInfo.station_pubkey_hex,
            activePosStationUrl,
            posColdAddress
        );

        const rawUri = K.encodeNahPaymentUri({
            recipientAddress: posColdAddress,
            amountNah: isStaticMode ? 0n : amtBig,
            stationUrl: activePosStationUrl,
            memo
        });
        const webUri = K.encodeNahWebQrUrl(rawUri);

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
            paidTimechainTxids: new Set(),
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
                ? (`🪧 STATIC COUNTER QR` + (memo ? ` • ${memo}` : " • Buyer enters nahs"))
                : (`💎 ${K.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : ""));
        }
        renderActivePosQrPayload();
        if (pollSt) {
            pollSt.style.color = "var(--tone-accent)";
            pollSt.innerHTML = renderPosWaitingStatusHtml(posActiveSale, posColdAddress);
        }
        if (qrBox) {
            qrBox.style.display = "block";
            P.scrollElementIntoViewSmooth(qrBox, "start");
        }

        syncPosWakeLock().catch(() => {});
        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        posSaleSeq++;
        stopPosPolling();
        hidePosNotice();
        posActiveSale = null;
        releasePosWakeLock().catch(() => {});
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
        if (!window.NahPayKeys || typeof window.NahPayKeys.runSelfTest !== "function" || !window.NahPayPocket) return;
        if (!posLoadedOnce && navigator.onLine !== false) {
            loadMerchantPosStation(activePosStationUrl, false);
        } else if (posActiveSale && !posPollTimer) {
            pollPosCounterState(true);
        }
    }

    // --- 3. DEEP-LINK & HASH ROUTE INSPECTOR, EVENT DELEGATION & BOOT ---
    function bindTabNavigationSync() {
        document.addEventListener("click", (e) => {
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            const tabTrigger = targetEl.closest("[data-open-tab]");
            if (!tabTrigger) return;
            e.preventDefault();
            const targetTab = tabTrigger.getAttribute("data-open-tab");
            if (!targetTab) return;
            if (tabTrigger.classList.contains("tab-btn")) {
                openPayTab(targetTab, true);
            } else {
                setTimeout(() => openPayTab(targetTab, true), 65);
            }
        });
    }

    function inspectIncomingRoute(allowQueryFallback = false) {
        const K = keys();
        const P = pocket();
        let rawCandidate = "";
        let isExplicitPayment = false;

        try {
            const rawHash = String(window.location.hash || "");
            if (rawHash.length > 1) {
                const hashBody = rawHash.replace(/^#+/, "").trim();
                const tabMatch = HASH_TO_TAB[hashBody.toLowerCase()];
                if (tabMatch) return { tabId: tabMatch, uri: "", error: "" };
                if (PAYMENT_HASH_PREFIX_RE.test(hashBody)) {
                    rawCandidate = K.unwrapNahPaymentInput(rawHash) || hashBody;
                    isExplicitPayment = true;
                }
            }
            if (!isExplicitPayment && allowQueryFallback) {
                const sp = new URLSearchParams(window.location.search || "");
                for (const key of ["uri", "qr", "nah"]) {
                    if (sp.has(key)) {
                        const val = String(sp.get(key) || "").trim();
                        rawCandidate = K.unwrapNahPaymentInput(val) || val;
                        isExplicitPayment = true;
                        break;
                    }
                }
            }
        } catch (e) {
            return { tabId: "", uri: "", error: "" };
        }

        if (!isExplicitPayment) return { tabId: "", uri: "", error: "" };
        if (!rawCandidate) {
            return { tabId: "", uri: "", error: "Payment link is empty — ask the sender for a valid bc1p... #nah: link." };
        }
        try {
            const dec = K.decodeNahPaymentUri(rawCandidate, P.getActivePocketStationUrl(), true);
            return { tabId: "", uri: dec.nah_uri, error: "" };
        } catch (err) {
            return { tabId: "", uri: "", error: (err && err.message) || "Invalid #nah: payment link." };
        }
    }

    function handleIncomingRoute(isInitialBoot = false) {
        const route = inspectIncomingRoute(isInitialBoot);
        const K = keys();
        const P = pocket();

        if (route.tabId) {
            openPayTab(route.tabId, false);
            return route;
        }
        if (route.error) {
            P.setPendingDeepLinkUri("");
            P.clearAddressBarDeepLink(true);
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`⚠️ <strong>Invalid Zap / Payment Link:</strong> ${esc(route.error)}`, true);
            return route;
        }
        if (!route.uri) return route;

        openPayTab("tab-pocket", false);
        P.setPendingDeepLinkUri(route.uri);
        const hasLocalUnlockedPersonalSession = Boolean(
            P.getUnlockedAccount() && K.isSessionUnlocked() && !P.isColdRegisterUnlocked()
        );
        if (!hasLocalUnlockedPersonalSession) {
            broadcastLockedTabZapUri(route.uri);
        }
        if (navigator.onLine !== false && P.maybeConsumePendingDeepLink(true)) {
            return route;
        }
        if (hasLocalUnlockedPersonalSession && P.isPocketActionBusy()) {
            P.showPocketNotice("⏳ Queued payment link — opening automatically once your current payment finishes...", false);
            return route;
        }
        P.renderPendingDeepLinkNotice(!isInitialBoot);
        if (hasLocalUnlockedPersonalSession && !P.getWalletStateSnap() && navigator.onLine !== false) {
            P.refreshPocketState(false).catch(() => {});
        }
        return route;
    }

    function bindEvents() {
        const K = keys();
        const P = pocket();
        const D = drawers();

        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, D.closePocketDrawer);
        window.addEventListener(P.EVT_UNLOCK_DEEPLINK, (e) => {
            if (e && e.detail && e.detail.uri) {
                openPayTab("tab-pocket", false);
                D.routeDecodedUriOrSend(e.detail.uri, true);
            }
        });
        window.addEventListener(P.EVT_WITHDRAW_LOCK_CLEARED, () => {
            const mode = D.getActiveDrawerMode();
            if (mode === "withdraw" || mode === "send" || mode === "deposit") {
                D.syncActiveDrawer(false);
            }
        });

        const DATA_ACTION_HANDLERS = [
            ["[data-copy-text]", (el) => P.copyTextWithFeedback(el.getAttribute("data-copy-text") || "", el, "✓ COPIED!")],
            ["[data-copy-box]", (el) => {
                const box = byId(el.getAttribute("data-copy-box") || "");
                if (box) P.copyTextWithFeedback(box.textContent || "", el, el.getAttribute("data-copied-label") || "✓ COPIED!");
            }],
            ["[data-retry-deeplink]", () => {
                P.touchActivity();
                P.retryPendingDeepLinkNow();
            }],
            ["[data-dismiss-deeplink]", () => {
                P.setPendingDeepLinkUri("");
                P.clearAddressBarDeepLink(activeTabId === "tab-pocket");
                P.hidePocketNotice();
            }],
            ["[data-remove-shop]", (el) => P.removeSavedShop(el.getAttribute("data-remove-shop"))],
            ["[data-switch-station]", (el) => {
                const url = el.getAttribute("data-switch-station");
                if (url) {
                    if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", true);
                    P.connectPocketStation(url, false, true);
                }
            }],
            ["[data-switch-pos-station]", (el) => {
                const posUrl = el.getAttribute("data-switch-pos-station");
                if (posUrl) loadMerchantPosStation(posUrl, true);
            }],
            ["[data-open-deposit]", () => D.openDepositDrawer()],
            ["[data-open-recv]", () => D.openReceiveQrDrawer()],
            ["[data-zap-addr]", (el) => {
                const zapTarget = el.getAttribute("data-zap-addr");
                if (zapTarget && P.getUnlockedAccount()) D.routeDecodedUriOrSend(zapTarget, true);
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
                    P.scrollElementIntoViewSmooth(nameInp, "nearest");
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

        ["pointerdown", "keydown"].forEach((evType) => {
            document.addEventListener(evType, () => {
                if (activeTabId !== "tab-pocket") return;
                const now = Date.now();
                if ((now - lastGestureTouchMs) > 5000) {
                    lastGestureTouchMs = now;
                    P.touchActivity();
                }
            }, { passive: true });
        });

        window.addEventListener("hashchange", () => handleIncomingRoute(false));

        window.addEventListener("pageshow", (e) => {
            if (e.persisted) {
                if (P.getUnlockedAccount() && !K.isSessionUnlocked()) P.lockPocketSession(true);
                else if (!P.getUnlockedAccount()) P.clearSensitiveInputs();
            }
        });

        const chipsBox = byId("pay-import-chips");
        if (chipsBox) {
            ["copy", "cut", "contextmenu"].forEach((evtName) => {
                chipsBox.addEventListener(evtName, (ev) => ev.preventDefault());
            });
        }

        window.addEventListener("online", () => {
            P.maskImportChips();
            if (!P.getPocketStationInfo()) {
                if (activeTabId === "tab-pocket" || P.getUnlockedAccount()) {
                    P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
                }
            } else if (P.getUnlockedAccount() && !P.isPocketActionBusy()) {
                P.refreshPocketState(false).then((ok) => {
                    if (ok) D.syncActiveDrawer(false);
                }).catch(() => {});
            }
            if (posActiveSale && !document.hidden && activeTabId === "tab-merchant") {
                pollPosCounterState(true);
            }
        });

        window.addEventListener("offline", () => {
            if (isPosSaleAwaitingTaps()) renderPosConnectionWarning();
        });

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                appHiddenAtMs = Date.now();
                D.stopCameraStream();
                P.maskImportChips();
                P.resetPasswordFields();
                stopPosPolling();
                releasePosWakeLock().catch(() => {});
                return;
            }
            appHiddenAtMs = 0;
            syncPosWakeLock().catch(() => {});
            if (posActiveSale && activeTabId === "tab-merchant") pollPosCounterState(true);
            if (activeTabId === "tab-pocket") maybeBackgroundSyncUnlockedPocket(AUTO_SYNC_THROTTLE_MS);
        });

        setInterval(() => {
            if (document.hidden || navigator.onLine === false) return;
            P.checkExpiredPreparedLock();
            if (activeTabId === "tab-pocket") maybeBackgroundSyncUnlockedPocket(20000);
        }, POCKET_BG_WATCHDOG_MS);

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
        if (p1Inp) {
            p1Inp.onfocus = P.maskImportChips;
            p1Inp.oninput = P.updatePasswordMeter;
        }
        if (p2Inp) {
            p2Inp.onfocus = P.maskImportChips;
            p2Inp.oninput = P.updatePasswordMeter;
        }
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
        bindClick("btn-pocket-recv-qr", D.openReceiveQrDrawer);
        bindClick("btn-act-scan", D.openScanDrawer);
        bindClick("btn-act-send", () => D.openSendDrawer("", false, false));
        bindClick("btn-act-deposit", D.openDepositDrawer);
        bindClick("btn-act-withdraw", () => D.openWithdrawDrawer("", "", "", "", false, false));

        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                P.touchActivity();
                const parsed = K.tryParseNahInput(peerAddrInp.value, P.getActivePocketStationUrl(), false);
                if (parsed.isUri && parsed.decoded) {
                    peerAddrInp.value = parsed.decoded.recipient_address;
                    peerAddrInp.dataset.stationUrl = parsed.decoded.station_url || "";
                    peerAddrInp.dataset.stationBoundAddr = parsed.decoded.recipient_address;
                    if (peerNameInp && !peerNameInp.value.trim() && parsed.decoded.memo) {
                        peerNameInp.value = K.truncateUtf8Str(parsed.decoded.memo, 28);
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
        bindClick("btn-board-checkin", D.handleBoardCheckIn);

        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value, true));
        bindClick("btn-pos-make-qr", () => launchPosQrSession(false));
        bindClick("btn-pos-static-qr", () => launchPosQrSession(true));
        bindClick("btn-pos-clear-qr", clearPosSale);
        bindClick("btn-pos-mode-web", () => { posQrFormat = "web"; renderActivePosQrPayload(); });
        bindClick("btn-pos-mode-raw", () => { posQrFormat = "raw"; renderActivePosQrPayload(); });
        bindClick("btn-pos-copy-uri", () => {
            const payload = getActivePosQrPayload();
            if (payload) {
                const flashLbl = posQrFormat === "raw" ? "✓ nah: LINK COPIED!" : "✓ QR LINK COPIED!";
                P.copyTextWithFeedback(payload, byId("btn-pos-copy-uri"), flashLbl);
            }
        });
        bindClick("btn-pos-print-qr", () => window.print());

        const posAmt = byId("pos-amount-input");
        D.bindNahAmountInput(posAmt, hidePosNotice, false);
        const posMemo = byId("pos-memo-input");
        if (posMemo) posMemo.oninput = hidePosNotice;
        P.bindEnterKey(posAmt, () => launchPosQrSession(false));
        P.bindEnterKey(posMemo, () => launchPosQrSession(false));
    }

    async function bootNahPayApp() {
        // 1. Bind all 4 tab switches synchronously first so navigation works immediately
        bindTabNavigationSync();

        let K;
        let P;
        try {
            K = keys();
            P = pocket();
            drawers();
        } catch (loadErr) {
            bootCompleted = true;
            openPayTab("tab-pocket", false);
            const msgEl = byId("pocket-status-msg");
            if (msgEl) {
                msgEl.classList.add("notice-error");
                msgEl.style.display = "block";
                msgEl.textContent = `🚨 ${(loadErr && loadErr.message) || "Required nah pay script failed to load."}`;
            }
            return;
        }

        P.initTactilePressEngine();
        activePosStationUrl = P.DEFAULT_STATION_URL;

        const savedPocketSt = P.readStorageStr(P.POCKET_STATION_KEY);
        if (savedPocketSt) {
            try { P.setActivePocketStationUrl(K.coerceStationInputUrl(savedPocketSt, true)); } catch (e) {}
        }
        const savedPosSt = P.readStorageStr(P.POS_STATION_KEY);
        if (savedPosSt) {
            try { activePosStationUrl = K.coerceStationInputUrl(savedPosSt, true); } catch (e) {}
        }

        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = P.getActivePocketStationUrl();
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        // 2. Attach all UI listeners before awaiting cryptographic & QR self-tests
        bindEvents();
        P.renderSavedShopsBar();
        P.showPocketEntryOrUnlockScreen();

        try {
            await K.runSelfTest();
            P.runQrSelfTest();
        } catch (selfTestErr) {
            bootCompleted = true;
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`🚨 <strong>Cryptographic Self-Test Halted:</strong> ${esc((selfTestErr && selfTestErr.message) || "Open nah pay over HTTPS.")}`, true);
            return;
        }

        // 3. Arm cross-tab #nah: zap handoff & route initial hash, deep-link, or saved vault default
        initZapHandoffChannel();
        const route = handleIncomingRoute(true);
        if (!route.tabId && !route.uri && !route.error && K.hasStoredVault()) {
            openPayTab("tab-pocket", false);
        }

        // 4. Lazy-connect Station only when an active action tab (Pocket or Merchant) is open
        bootCompleted = true;
        if (navigator.onLine !== false) {
            if (activeTabId === "tab-merchant") {
                if (!posLoadedOnce) loadMerchantPosStation(activePosStationUrl, false);
            } else if (activeTabId === "tab-pocket") {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            }
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
