// nah-pay-app.js (v6.0) — Layer 3B: 4-Tab Router, Deep-Link & Multi-Tab Zap Controller, Live Receive/Scan QR Drawers, Keyless Shop Register & Public Inspector

(function () {
    "use strict";

    const BUILD_ID = "6.0";
    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const RECV_POLL_MS = 2800;
    const POS_UNSYNCED_INFO_REFRESH_MS = 10000;
    const RECV_UNSYNCED_INFO_REFRESH_MS = 10000;
    const POS_L1_POLL_STRIDE = 5;
    const POS_MAX_TIMECHAIN_HITS_PER_POLL = 3;
    const POS_STATIC_BANNER_MAX_TAPS = 3;
    const AUTO_SYNC_THROTTLE_MS = 10000;
    const POCKET_BG_WATCHDOG_MS = 6000;
    const ZAP_ACK_SAFETY_MARGIN_MS = 15000;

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

    let K = window.NahPayKeys || null;
    let P = window.NahPayPocket || null;
    let D = window.NahPayDrawers || null;

    const byId = (id) => document.getElementById(id);
    const esc = (v) => (K && typeof K.escapeHtml === "function"
        ? K.escapeHtml(v)
        : String(v ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;"));

    let activeTabId = "tab-intro";
    let bootCompleted = false;
    let lastGestureTouchMs = 0;

    // --- UNIFIED DEEP-LINK, MULTI-TAB HANDOFF, SHARED AUDIO/WAKELOCK & QR DRAWER STATE ---
    let pendingDeepLinkUri = "";
    let pendingDeepLinkAcked = false;
    let pendingDeepLinkDeferAuto = false;
    let zapHandoffChannel = null;
    let lastZapHandoffReqId = "";

    let recvQrFormat = "web";        // "web" | "raw"
    let lastRecvMemo = "";
    let recvLiveActive = false;
    let recvPollTimer = null;
    let recvPollInFlight = false;
    let activeMediaStream = null;
    let scanLoopTimer = null;

    let sharedAudioCtx = null;
    let screenWakeLockSentinel = null;

    // --- KEYLESS SHOP REGISTER & PUBLIC INSPECTOR STATE (0 WALLET KEYS EVER TOUCH TAB 4) ---
    let activePosStationUrl = "https://station.nahkahmotors.com";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posReserveHealth = null;
    let posColdAddress = "";
    let lastPosInfoFetchedAt = 0;
    let lastPosRegisterKey = "";
    let lastPosRecentKey = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;
    let posPollTimer = null;
    let posPollInFlight = false;
    let posLoadInFlight = false;
    let posConnectSeq = 0;
    let posSaleSeq = 0;
    let posRecentRenderSeq = 0;
    let posLookupSeq = 0;
    let posLoadedOnce = false;

    const posKnownReceiptsByStation = new Map();

    const isPosSaleAwaitingTaps = (sale = posActiveSale) => Boolean(sale && (sale.isStatic || !sale.paid));
    const isRecvDrawerAwaitingZaps = () => Boolean(
        recvLiveActive &&
        activeTabId === "tab-pocket" &&
        D && D.getActiveDrawerMode() === "recv" &&
        P && P.getUnlockedAccount() &&
        K && K.isSessionUnlocked()
    );

    // --- 1. SHARED AUDIO CHIME, SCREEN WAKELOCK, RECEIPT CACHE & ACTION BUTTON HELPERS ---
    function primeAudioContext() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            if (!sharedAudioCtx || sharedAudioCtx.state === "closed") sharedAudioCtx = new Ctx();
            if (sharedAudioCtx.state === "suspended") sharedAudioCtx.resume().catch(() => {});
        } catch (e) {}
    }

    function playSuccessChime() {
        try {
            primeAudioContext();
            if (!sharedAudioCtx) return;
            const osc = sharedAudioCtx.createOscillator();
            const gain = sharedAudioCtx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, sharedAudioCtx.currentTime);
            osc.frequency.setValueAtTime(880, sharedAudioCtx.currentTime + 0.09);
            gain.gain.setValueAtTime(0.08, sharedAudioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, sharedAudioCtx.currentTime + 0.28);
            osc.connect(gain);
            gain.connect(sharedAudioCtx.destination);
            osc.start();
            osc.stop(sharedAudioCtx.currentTime + 0.29);
        } catch (e) {}
    }

    function rememberKnownStationReceipts(stationUrl, txList) {
        if (!stationUrl || !Array.isArray(txList) || !txList.length) return;
        let bucket = posKnownReceiptsByStation.get(stationUrl);
        if (!bucket) {
            bucket = new Map();
            K.putBoundedLru(posKnownReceiptsByStation, stationUrl, bucket, 8);
        }
        for (const tx of txList) {
            const tid = K.normLower(tx && tx.transfer_id);
            if (K.isHexStr(tid, 32)) K.putBoundedLru(bucket, tid, tx, 256);
        }
    }

    function findKnownReceiptIdsByPrefix(stationUrl, prefixHex) {
        const cleanPrefix = K.normLower(prefixHex);
        if (!cleanPrefix) return [];
        const hits = new Set();
        const bucket = posKnownReceiptsByStation.get(stationUrl);
        if (bucket) {
            for (const tid of bucket.keys()) {
                if (tid.startsWith(cleanPrefix)) hits.add(tid);
            }
        }
        if (P && P.getActivePocketStationUrl() === stationUrl) {
            const snap = P.getWalletStateSnap();
            for (const tx of ((snap && snap.recent_transfers) || [])) {
                const tid = K.normLower(tx && tx.transfer_id);
                if (K.isHexStr(tid, 32) && tid.startsWith(cleanPrefix)) hits.add(tid);
            }
        }
        return Array.from(hits);
    }

    function renderPaidBannerItemHtml({ headline, matchCode = "", detailHtml }) {
        const codeHtml = matchCode
            ? `<div class="mb-1"><span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span></div>`
            : "";
        return `
            <div class="pos-tap-item">
                <div class="mono tier-title mb-1">${esc(headline)}</div>
                ${codeHtml}
                <div class="fs-xs">${detailHtml}</div>
            </div>
        `;
    }

    function canZapCustomerFromRegister(cleanCustomerAddr = "") {
        const acc = P && P.getUnlockedAccount();
        if (acc && K && K.isSessionUnlocked()) {
            return !P.isColdRegisterUnlocked() && (!cleanCustomerAddr || acc.address !== cleanCustomerAddr);
        }
        return Boolean(K && K.hasStoredVault());
    }

    function renderPayerActionButtonsHtml(
        rawAddr,
        stationUrl = activePosStationUrl,
        { allowZap = true, allowInspect = false, onDarkBg = false } = {}
    ) {
        const clean = K.normLower(rawAddr);
        if (!K.isValidP2trAddress(clean)) return "";
        const inspectHtml = allowInspect
            ? ` <button type="button" class="zap-mini-btn" data-inspect-query="${esc(clean)}" title="Inspect this bc1p address on this Station">🔎 INSPECT</button>`
            : "";
        const copyHtml = ` <button type="button" class="zap-mini-btn" data-copy-text="${esc(clean)}" title="Copy bc1p address">📋 COPY bc1p</button>`;
        if (!allowZap || clean === posColdAddress || !canZapCustomerFromRegister(clean)) {
            return `${inspectHtml}${copyHtml}`;
        }
        const savedHandle = P.findSavedPeerHandle(clean);
        const zapUri = K.encodeNahPaymentUri({
            recipientAddress: clean,
            stationUrl: stationUrl || activePosStationUrl,
            memo: savedHandle
        });
        const zapCls = onDarkBg ? "zap-mini-btn" : "zap-inline-btn";
        return ` <button type="button" class="${zapCls}" data-zap-addr="${esc(zapUri)}" title="Zap this bc1p address">⚡ ZAP</button>${inspectHtml}${copyHtml}`;
    }

    async function releaseScreenWakeLock() {
        const cur = screenWakeLockSentinel;
        screenWakeLockSentinel = null;
        if (cur && typeof cur.release === "function") {
            try { await cur.release(); } catch (e) {}
        }
    }

    const shouldHoldScreenWakeLock = () => Boolean(
        !document.hidden && (
            (activeTabId === "tab-merchant" && isPosSaleAwaitingTaps()) ||
            isRecvDrawerAwaitingZaps()
        )
    );

    async function syncScreenWakeLock() {
        if (!shouldHoldScreenWakeLock()) {
            if (screenWakeLockSentinel) await releaseScreenWakeLock();
            return;
        }
        if (screenWakeLockSentinel && !screenWakeLockSentinel.released) return;
        if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") return;
        try {
            const sentinel = await navigator.wakeLock.request("screen");
            if (!shouldHoldScreenWakeLock()) {
                try { await sentinel.release(); } catch (e) {}
                return;
            }
            screenWakeLockSentinel = sentinel;
            sentinel.addEventListener("release", () => {
                if (screenWakeLockSentinel === sentinel) screenWakeLockSentinel = null;
            });
        } catch (e) {
            screenWakeLockSentinel = null;
        }
    }

    // --- 2. UNIFIED #nah: DEEP-LINK CONTROLLER, MULTI-TAB HANDOFF & 4-TAB ROUTER ---
    function inspectSafeIncomingUri(rawOrDecoded) {
        const dec = K.decodeNahPaymentUri(rawOrDecoded, P.getActivePocketStationUrl(), true);
        const forbiddenErr = K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo());
        return { dec, forbiddenErr };
    }

    function decodeSafeIncomingNahUri(rawOrDecoded) {
        const { dec, forbiddenErr } = inspectSafeIncomingUri(rawOrDecoded);
        if (forbiddenErr) throw new Error(forbiddenErr);
        return dec;
    }

    function setPendingDeepLinkUri(uri, deferAutoConsume = false) {
        const next = String(uri || "").trim();
        if (next !== pendingDeepLinkUri) pendingDeepLinkAcked = false;
        pendingDeepLinkUri = next;
        pendingDeepLinkDeferAuto = Boolean(next && deferAutoConsume);
    }

    function clearAddressBarDeepLink(keepPocketHash = false) {
        try {
            if (window.history && typeof window.history.replaceState === "function") {
                const hash = keepPocketHash ? "#pocket" : "";
                window.history.replaceState(null, "", `${window.location.pathname || "/"}${hash}`);
            }
        } catch (e) {}
    }

    function doesUriMatchSettlement(rawUri, info) {
        if (!rawUri || !info || !info.recipientAddress) return false;
        let dec;
        try {
            dec = K.decodeNahPaymentUri(rawUri, P.getActivePocketStationUrl(), true);
        } catch (e) {
            return false;
        }
        if (dec.recipient_address !== K.normLower(info.recipientAddress)) return false;
        const settledAmtBig = K.parseStrictNahAmount(info.amountNah);
        if (dec.amount_nah_big > 0n && settledAmtBig && dec.amount_nah_big !== settledAmtBig) {
            return false;
        }
        if (
            info.rail === "POCKET_TO_POCKET" &&
            dec.station_url &&
            info.stationUrl &&
            dec.station_url !== info.stationUrl
        ) {
            return false;
        }
        return true;
    }

    function handleLocalPaymentSettled(settlementInfo) {
        if (!settlementInfo || typeof settlementInfo !== "object") return;
        if (pendingDeepLinkUri && doesUriMatchSettlement(pendingDeepLinkUri, settlementInfo)) {
            setPendingDeepLinkUri("");
            clearAddressBarDeepLink(activeTabId === "tab-pocket");
        }
        if (!zapHandoffChannel) return;
        try {
            zapHandoffChannel.postMessage({
                type: "ZAP_SETTLED",
                senderTabId: TAB_INSTANCE_ID,
                rail: String(settlementInfo.rail || ""),
                stationUrl: String(settlementInfo.stationUrl || ""),
                senderAddress: String(settlementInfo.senderAddress || ""),
                recipientAddress: String(settlementInfo.recipientAddress || ""),
                amountNah: String(settlementInfo.amountNah || ""),
                transferId: String(settlementInfo.transferId || ""),
                txid: String(settlementInfo.txid || "")
            });
        } catch (e) {}
    }

    function canOpenDrawerForDecodedUri(dec) {
        if (!dec || P.isPocketActionBusy() || D.isDrawerGateInFlight()) return false;
        if (!P.getUnlockedAccount() || !K.isSessionUnlocked() || P.isColdRegisterUnlocked()) return false;
        const gate = P.getPocketStationGate();
        if (P.isTimechainRailPreference(dec.preferred_rail)) {
            return Boolean(P.getPocketStationInfo() && gate.allowWithdraw);
        }
        if (!dec.is_local_station && dec.station_url) {
            return navigator.onLine !== false;
        }
        return Boolean(gate.allowSend);
    }

    async function routeDecodedUriOrSend(rawOrDecoded, scrollToDrawer = false) {
        if (P.isPocketActionBusy() || D.isDrawerGateInFlight() || !rawOrDecoded) return false;
        try {
            const dec = decodeSafeIncomingNahUri(rawOrDecoded);
            const wdPromise = D.tryRouteTimechainUriToWithdraw(dec, scrollToDrawer);
            if (wdPromise) return Boolean(await wdPromise);
            return Boolean(await D.openSendDrawer(dec, true, scrollToDrawer));
        } catch (e) {
            if (typeof rawOrDecoded === "string" && rawOrDecoded.trim()) {
                return Boolean(await D.openSendDrawer(rawOrDecoded.trim(), true, scrollToDrawer));
            }
            return false;
        }
    }

    function renderPendingDeepLinkNotice(scrollIntoView = false) {
        if (!pendingDeepLinkUri) return;
        let dec;
        let forbiddenErr;
        try {
            ({ dec, forbiddenErr } = inspectSafeIncomingUri(pendingDeepLinkUri));
        } catch (e) {
            setPendingDeepLinkUri("");
            return;
        }

        const activeStationUrl = P.getActivePocketStationUrl();
        if (forbiddenErr) {
            setPendingDeepLinkUri("");
            clearAddressBarDeepLink(true);
            P.setNoticeBox(
                "pocket-status-msg",
                `⚠️ <strong>Invalid Zap / Payment Link:</strong> ${esc(forbiddenErr)}`,
                true,
                scrollIntoView ? "always" : "none"
            );
            return;
        }

        const amtTxt = dec.amount_nah_big > 0n ? ` for <strong>${K.formatNahInt(dec.amount_nah_big)}</strong>` : "";
        const memoTxt = dec.memo ? ` (<em>${esc(dec.memo)}</em>)` : "";
        const addrFullHtml = `<div class="mono fs-xs fw-700 break-all mt-2">${P.formatAddressHighlight(dec.recipient_address)}</div>`;

        const isRemoteStation = Boolean(!dec.is_local_station && dec.station_url);
        const canSwitchRemote = isRemoteStation && K.canSwitchToStationUrl(dec.station_url, activeStationUrl);
        const remoteStationNote = isRemoteStation
            ? `<div class="fs-xs txt-blue mt-2">🌐 Target Station: <strong>${esc(P.formatShopChipLabel(dec.station_url))}</strong></div>`
            : "";
        const switchStationBtn = canSwitchRemote
            ? `<button type="button" class="zap-inline-btn" data-switch-station="${esc(dec.station_url)}">🔄 CONNECT TO ${esc(P.formatShopChipLabel(dec.station_url))}</button>`
            : "";
        const copyAddrBtn = `<button type="button" class="zap-mini-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY bc1p ADDRESS</button>`;
        const dismissBtn = `<button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>`;
        const scrollPolicy = scrollIntoView ? "always" : "none";

        if (P.isColdRegisterUnlocked()) {
            P.setNoticeBox(
                "pocket-status-msg",
                `❄️ <strong>Cold Register Address Active:</strong> Queued zap link${amtTxt}${memoTxt} cannot be paid from this Station's own Cold Wallet address — switch to a personal daily Pocket wallet or copy their <span class="inline-code">bc1p</span> address below:${addrFullHtml}${remoteStationNote}<div class="chip-row">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                true,
                scrollPolicy
            );
            return;
        }

        if (P.getUnlockedAccount() && K.isSessionUnlocked()) {
            const gate = P.getPocketStationGate();
            const isLocalZap = !isRemoteStation && !P.isTimechainRailPreference(dec.preferred_rail);
            const gatePauseNote = (isLocalZap && P.getPocketStationInfo() && !gate.allowSend && gate.reason)
                ? `<div class="fs-xs txt-purple mt-2">🛡️ ${esc(gate.reason)}</div>`
                : "";
            P.setNoticeBox(
                "pocket-status-msg",
                `⚡ <strong>Zap Link Ready:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}${gatePauseNote}<div class="chip-row"><button type="button" class="zap-inline-btn" data-retry-deeplink="1">⚡ OPEN ZAP &amp; SYNC NOW</button>${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                false,
                scrollPolicy
            );
            return;
        }

        const crossTabAckHtml = pendingDeepLinkAcked
            ? `<div class="pending-card pending-topup mt-2 mb-0 fw-700 txt-blue">✓ Also loaded in your open unlocked Pocket tab — switch to that tab to zap in 1 tap, or unlock below.</div>`
            : "";

        P.setNoticeBox(
            "pocket-status-msg",
            `⚡ <strong>Zap / Payment Link Detected:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}${crossTabAckHtml}<div class="fs-xs mt-2">Unlock or import your daily Pocket below for a 0.1s zap, or copy this <span class="inline-code">bc1p</span> address to send <strong>nahs</strong> directly on the Bitcoin timechain:</div><div class="chip-row">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
            false,
            scrollPolicy
        );
    }

    function maybeConsumePendingDeepLink(keepPocketHash = true, forceManual = false) {
        if (!pendingDeepLinkUri) return false;
        if (!forceManual && (pendingDeepLinkDeferAuto || !D.canAutoRouteIncomingZap())) {
            return false;
        }
        if (!P.getUnlockedAccount() || !K.isSessionUnlocked() || P.isColdRegisterUnlocked()) {
            return false;
        }

        let dec;
        let forbiddenErr;
        try {
            ({ dec, forbiddenErr } = inspectSafeIncomingUri(pendingDeepLinkUri));
        } catch (e) {
            setPendingDeepLinkUri("");
            return false;
        }
        if (forbiddenErr) {
            renderPendingDeepLinkNotice(true);
            return true;
        }

        const isRemoteCrossStation = Boolean(!dec.is_local_station && dec.station_url && !P.isTimechainRailPreference(dec.preferred_rail));
        if (!P.getWalletStateSnap() && !isRemoteCrossStation) {
            return false;
        }
        if (!canOpenDrawerForDecodedUri(dec)) {
            return false;
        }

        const savedUri = pendingDeepLinkUri;
        setPendingDeepLinkUri("");
        P.hidePocketNotice();
        if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", false);

        routeDecodedUriOrSend(dec, true).then((opened) => {
            if (opened) {
                clearAddressBarDeepLink(keepPocketHash);
            } else if (!pendingDeepLinkUri) {
                setPendingDeepLinkUri(savedUri, true);
                renderPendingDeepLinkNotice(false);
            }
        }).catch(() => {
            if (!pendingDeepLinkUri) {
                setPendingDeepLinkUri(savedUri, true);
                renderPendingDeepLinkNotice(false);
            }
        });
        return true;
    }

    async function retryPendingDeepLinkNow() {
        if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return false;
        if (!pendingDeepLinkUri || !P.getUnlockedAccount() || !K.isSessionUnlocked() || P.isColdRegisterUnlocked()) {
            renderPendingDeepLinkNotice(true);
            return false;
        }
        let dec;
        try {
            dec = decodeSafeIncomingNahUri(pendingDeepLinkUri);
        } catch (e) {
            renderPendingDeepLinkNotice(true);
            return false;
        }
        pendingDeepLinkDeferAuto = false;
        const isRemoteCrossStation = Boolean(
            !dec.is_local_station && dec.station_url && !P.isTimechainRailPreference(dec.preferred_rail)
        );
        if ((!isRemoteCrossStation && !P.getWalletStateSnap()) || !canOpenDrawerForDecodedUri(dec)) {
            await P.refreshPocketState(true);
            if (!pendingDeepLinkUri) return true;
        }
        const consumed = maybeConsumePendingDeepLink(true, true);
        if (!consumed && pendingDeepLinkUri) {
            renderPendingDeepLinkNotice(true);
        }
        return consumed;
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

    function ingestIncomingPaymentUri(nahUri, { isInitialBoot = false, fromBroadcast = false } = {}) {
        if (!nahUri) return;
        if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", false);

        const canAutoRoute = D.canAutoRouteIncomingZap();
        const isBusy = P.isPocketActionBusy();
        const hasBlockingRetryCard = !isBusy && !canAutoRoute;
        const hasLocalUnlockedPersonalSession = Boolean(
            P.getUnlockedAccount() && K.isSessionUnlocked() && !P.isColdRegisterUnlocked()
        );

        setPendingDeepLinkUri(nahUri, hasBlockingRetryCard);
        if (!fromBroadcast && !hasLocalUnlockedPersonalSession) {
            broadcastLockedTabZapUri(nahUri);
        }
        if (navigator.onLine !== false && canAutoRoute && maybeConsumePendingDeepLink(true, false)) {
            return;
        }
        if (hasLocalUnlockedPersonalSession && isBusy) {
            P.showPocketNotice("⏳ Queued payment link — opening automatically once your current payment finishes...", false);
            return;
        }
        renderPendingDeepLinkNotice(!isInitialBoot);
        if (hasLocalUnlockedPersonalSession && !P.getWalletStateSnap() && navigator.onLine !== false) {
            P.refreshPocketState(false).catch(() => {});
        }
    }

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
            if (!msg || typeof msg !== "object" || msg.senderTabId === TAB_INSTANCE_ID || !bootCompleted) return;

            if (msg.type === "ZAP_ACK") {
                if (
                    msg.targetTabId === TAB_INSTANCE_ID &&
                    msg.reqId &&
                    msg.reqId === lastZapHandoffReqId &&
                    pendingDeepLinkUri &&
                    !(P.getUnlockedAccount() && K.isSessionUnlocked())
                ) {
                    pendingDeepLinkAcked = true;
                    renderPendingDeepLinkNotice(false);
                }
                return;
            }

            if (msg.type === "ZAP_SETTLED") {
                const cleanSender = K.normLower(msg.senderAddress);
                const cleanRecip = K.normLower(msg.recipientAddress);
                if (!K.isValidP2trAddress(cleanRecip)) return;

                const isSameSenderUnlocked = Boolean(cleanSender && P.isUnlockedFor(cleanSender));
                const isLockedTab = !(P.getUnlockedAccount() && K.isSessionUnlocked());

                if (pendingDeepLinkUri && (isSameSenderUnlocked || isLockedTab) && doesUriMatchSettlement(pendingDeepLinkUri, msg)) {
                    const settledAmtBig = K.parseStrictNahAmount(msg.amountNah);
                    setPendingDeepLinkUri("");
                    clearAddressBarDeepLink(activeTabId === "tab-pocket");
                    if (isLockedTab) {
                        const amtTxt = settledAmtBig ? `<strong>${K.formatNahInt(settledAmtBig)}</strong>` : "your zap";
                        P.showPocketNotice(
                            `✓ <strong>Zap Completed in Your Open Pocket Tab:</strong> Sent ${amtTxt} to ${P.shortAddress(cleanRecip)}.`,
                            false
                        );
                    } else {
                        P.hidePocketNotice();
                    }
                }

                if (isSameSenderUnlocked) {
                    D.notifyCrossTabPaymentSettled(msg);
                    maybeBackgroundSyncUnlockedPocket(0);
                } else if (P.isUnlockedFor(cleanRecip)) {
                    maybeBackgroundSyncUnlockedPocket(0);
                }
                return;
            }

            if (msg.type === "ZAP_URI" && typeof msg.uri === "string") {
                if (
                    !P.getUnlockedAccount() ||
                    !K.isSessionReadyForBackgroundHandoff(ZAP_ACK_SAFETY_MARGIN_MS) ||
                    P.isColdRegisterUnlocked()
                ) {
                    return;
                }
                let dec;
                try {
                    dec = decodeSafeIncomingNahUri(msg.uri);
                } catch (e) {
                    return;
                }

                P.touchActivity();
                ingestIncomingPaymentUri(dec.nah_uri, { isInitialBoot: false, fromBroadcast: true });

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

    function stopCameraStream() {
        if (scanLoopTimer) { clearTimeout(scanLoopTimer); scanLoopTimer = null; }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

    function stopRecvPolling() {
        if (recvPollTimer) {
            clearTimeout(recvPollTimer);
            recvPollTimer = null;
        }
    }

    function scheduleRecvPoll(delayMs = RECV_POLL_MS) {
        stopRecvPolling();
        if (!document.hidden && navigator.onLine !== false && isRecvDrawerAwaitingZaps()) {
            recvPollTimer = setTimeout(pollRecvDrawerState, delayMs);
        }
    }

    async function pollRecvDrawerState() {
        stopRecvPolling();
        if (document.hidden || navigator.onLine === false || !isRecvDrawerAwaitingZaps()) return;
        if (recvPollInFlight || P.isPocketActionBusy()) {
            scheduleRecvPoll(RECV_POLL_MS);
            return;
        }
        recvPollInFlight = true;
        try {
            const ok = await P.refreshPocketState(false, false, RECV_UNSYNCED_INFO_REFRESH_MS);
            if (ok && isRecvDrawerAwaitingZaps()) {
                await D.syncActiveDrawer(false);
            }
        } catch (e) {
        } finally {
            recvPollInFlight = false;
        }
        if (isRecvDrawerAwaitingZaps()) scheduleRecvPoll(RECV_POLL_MS);
    }

    function maybeBackgroundSyncUnlockedPocket(throttleMs = AUTO_SYNC_THROTTLE_MS) {
        if (!bootCompleted || !K || !P || !D) return;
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
        if (P.isPocketActionBusy()) return;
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

        if (updateUrlHash && !pendingDeepLinkUri) {
            const desiredHash = TAB_TO_HASH[tabId] || "";
            if (desiredHash && window.location.hash !== desiredHash) {
                try {
                    window.history.replaceState(null, "", `${window.location.pathname || "/"}${desiredHash}`);
                } catch (e) {}
            }
        }

        if (tabId !== "tab-pocket") {
            stopCameraStream();
            stopRecvPolling();
            if (P) {
                P.maskImportChips();
                P.resetPasswordFields();
            }
        } else if (bootCompleted) {
            if (P && !P.getPocketStationInfo() && navigator.onLine !== false) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            }
            if (isRecvDrawerAwaitingZaps()) scheduleRecvPoll(400);
            else maybeBackgroundSyncUnlockedPocket(15000);
        }

        if (tabId === "tab-merchant") {
            if (bootCompleted) onMerchantTabActivated();
        } else {
            stopPosPolling();
        }
        syncScreenWakeLock().catch(() => {});
    }

    // --- 3. POCKET QR DRAWERS (SCAN QR & LIVE MY FORUM ZAP LINK / RECEIVE QR) ---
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
        const acc = await D.prepareAuthenticatedDrawer("scan", {
            gateMode: P.isColdRegisterUnlocked() ? "send" : ""
        });
        if (!acc) return;

        const body = D.openDrawerShell("scan", "📷 SCAN PAYMENT OR ZAP QR", {
            forceOpen: true,
            onClose: stopCameraStream
        });
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        if (D.getActiveDrawerMode() !== "scan") return;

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
            if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return false;
            const val = String(rawVal !== undefined ? rawVal : ((inp && inp.value) || "")).trim();
            if (!val) {
                if (!fromCamera) {
                    P.showPocketNotice("⚠️ Paste a <span class='inline-code'>#nah:</span> link, <span class='inline-code'>nah:</span> link, or <span class='inline-code'>bc1p</span> address first.", true);
                    if (inp) inp.focus();
                }
                return false;
            }
            try {
                const dec = decodeSafeIncomingNahUri(val);
                stopCameraStream();
                P.hidePocketNotice();
                routeDecodedUriOrSend(dec, true).then((opened) => {
                    if (!opened && D.getActiveDrawerMode() === "scan") {
                        D.closePocketDrawer(false);
                    }
                }).catch(() => {});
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
                if (D.getActiveDrawerMode() !== "scan") {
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
                    if (D.getActiveDrawerMode() !== "scan" || !activeMediaStream || !videoEl) return;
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
                    if (D.getActiveDrawerMode() === "scan" && activeMediaStream) scanLoopTimer = setTimeout(tick, 140);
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

    function openReceiveQrDrawer() {
        if (!P.getUnlockedAccount()) return;
        const body = D.openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR", {
            onClose: () => {
                recvLiveActive = false;
                stopRecvPolling();
                syncScreenWakeLock().catch(() => {});
            }
        });
        if (!body) return;

        primeAudioContext();
        recvLiveActive = true;

        body.innerHTML = `
            <div id="recv-zero-hint" class="notice-box no-print mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="input-row no-print">
                <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input flex-1 mono" placeholder="Optional nahs amount" style="text-align:right;">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input flex-1" value="${esc(lastRecvMemo)}" placeholder="Optional note / handle">
            </div>
            <div id="recv-amt-warn" class="notice-box notice-error no-print mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="text-center">
                <div id="recv-paid-banner" class="pos-banner-paid no-print" style="display:none;"></div>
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
        const seenRecvIds = new Set();
        const recentRecvTapHtmls = [];
        let recvServerFloorTs = Math.max(0, Math.floor(Date.now() / 1000) - 5);
        let recvTapCount = 0;
        let recvCheckSeq = 0;

        const hintEl = byId("recv-zero-hint");
        const warnEl = byId("recv-amt-warn");
        const paidBannerEl = byId("recv-paid-banner");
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

        const initSnap = P.getWalletStateSnap();
        if (initSnap && typeof initSnap === "object") {
            for (const tx of (initSnap.recent_transfers || [])) {
                const tid = K.normLower(tx && tx.transfer_id);
                if (tid) seenRecvIds.add(tid);
            }
            if (initSnap.server_unix_time) {
                recvServerFloorTs = Math.max(0, Number(initSnap.server_unix_time) - 1);
            }
        }

        const checkIncomingRecvTransfers = async () => {
            const curAcc = P.getUnlockedAccount();
            const stInfo = P.getPocketStationInfo();
            const snap = P.getWalletStateSnap();
            if (!curAcc || !stInfo || !snap || !isRecvDrawerAwaitingZaps()) return;

            const myAddr = curAcc.address;
            const stUrl = P.getActivePocketStationUrl();
            const stPkHex = stInfo.station_pubkey_hex;
            const mySeq = ++recvCheckSeq;
            const ordered = Array.isArray(snap.recent_transfers) ? snap.recent_transfers.slice().reverse() : [];
            let playedTone = false;

            for (const tx of ordered) {
                if (!tx || !tx.transfer_id) continue;
                const tid = K.normLower(tx.transfer_id);
                if (!tid || seenRecvIds.has(tid)) continue;
                const txTs = Number(tx.created_at || 0);
                if (recvServerFloorTs > 0 && txTs > 0 && txTs < recvServerFloorTs) {
                    seenRecvIds.add(tid);
                    continue;
                }
                const rail = String(tx.rail || "").trim().toUpperCase();
                const senderClean = K.normLower(tx.sender_address);
                const recipClean = K.normLower(tx.recipient_address);
                if (rail === "POCKET_DEPOSIT" || recipClean !== myAddr || senderClean === myAddr) {
                    seenRecvIds.add(tid);
                    continue;
                }

                const sigOk = await K.verifyPaymentReceipt(tx, stPkHex);
                if (mySeq !== recvCheckSeq || !isRecvDrawerAwaitingZaps() || !P.isUnlockedFor(myAddr)) {
                    return;
                }
                seenRecvIds.add(tid);
                if (!sigOk) continue;

                recvTapCount++;
                if (!playedTone) {
                    playSuccessChime();
                    playedTone = true;
                }
                const amtBig = K.nahBig(tx.amount_nah);
                const matchCode = K.formatReceiptMatchCode(tid);
                const proofLink = P.renderReceiptProofAnchorHtml(stUrl, tid, true);
                const peerName = P.findSavedPeerHandle(senderClean);
                const senderLabel = peerName
                    ? `${esc(peerName)} (${P.shortAddress(senderClean)})`
                    : P.shortAddress(senderClean);
                const copySenderBtn = renderPayerActionButtonsHtml(senderClean, stUrl, { allowZap: false, onDarkBg: true });
                const isOnChain = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
                const headline = recvTapCount > 1
                    ? `✅ ZAP #${recvTapCount}: +${K.formatNahInt(amtBig)} RECEIVED!`
                    : `✅ +${K.formatNahInt(amtBig)} RECEIVED!`;
                const railNote = isOnChain ? "Bitcoin Timechain Payout" : "Signed Receipt Verified";
                const timeNote = P.formatLocalTime(tx.created_at, true);

                recentRecvTapHtmls.unshift(renderPaidBannerItemHtml({
                    headline,
                    matchCode,
                    detailHtml: `${railNote} • From: ${senderLabel}${copySenderBtn} • ${esc(timeNote)}${proofLink}`
                }));
                if (recentRecvTapHtmls.length > POS_STATIC_BANNER_MAX_TAPS) {
                    recentRecvTapHtmls.length = POS_STATIC_BANNER_MAX_TAPS;
                }
                if (paidBannerEl) {
                    paidBannerEl.style.display = "block";
                    paidBannerEl.innerHTML = recentRecvTapHtmls.join("");
                }
            }
        };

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

                P.setNoticeBox(warnEl, `⚠️ ${reasonTxt}${D.renderSetAmountChipHtml(targetSetBig)}`, true);
                D.bindSetAmountChips(warnEl, aInp, () => render());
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

                const chips = D.buildZeroPocketOpenChips({
                    openFloorBig: floorBig,
                    zapReadyBig: minFirstZapReadyBig,
                    maxCapBig: maxPayBig,
                    roomBig: zapRoomBig,
                    zapReadyLabel: "ZAP-READY MIN",
                    useShortPrefix: true
                });

                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Opening a 0-Balance Pocket:</strong> Your first incoming zap must be at least <strong>${K.formatNahInt(floorBig)}</strong> to open this Pocket (and <strong>${K.formatNahInt(minFirstZapReadyBig)}+</strong> so you can send <strong>${K.formatNahInt(minTapBig)}+</strong> zaps while keeping your Pocket open):${D.renderSetAmountChipsRowHtml(chips)}`,
                    false
                );
                D.bindSetAmountChips(hintEl, aInp, () => render());
                return;
            }

            if (hasSnap && curBal > 0n && curBal < minKeepOpenZapBig) {
                const shortfall = minKeepOpenZapBig - curBal;
                const reqPreset = shortfall > minTapBig ? shortfall : minTapBig;
                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Keep-Open Zap Floor:</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong> — receive at least <strong>+${K.formatNahInt(reqPreset)}</strong> more to reach <strong>${K.formatNahInt(minKeepOpenZapBig)}</strong> for outgoing zaps while keeping your Pocket open:${D.renderSetAmountChipsRowHtml([{ amtBig: reqPreset, customLabel: `⚡ REQUEST +${K.formatNahInt(reqPreset)}` }])}`,
                    false
                );
                D.bindSetAmountChips(hintEl, aInp, () => render());
                return;
            }

            P.setNoticeBox(hintEl, "");
        };

        D.setActiveDrawerHooks({
            onSync: async () => {
                if (!isRecvDrawerAwaitingZaps()) return;
                syncRecvZeroHint();
                render();
                await checkIncomingRecvTransfers();
            }
        });

        if (btnWeb) btnWeb.onclick = () => { recvQrFormat = "web"; render(); };
        if (btnRaw) btnRaw.onclick = () => { recvQrFormat = "raw"; render(); };
        D.bindNahAmountInput(aInp, render);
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
        syncScreenWakeLock().catch(() => {});
        scheduleRecvPoll(initSnap ? RECV_POLL_MS : 400);
    }

    // --- 4. TAB 4: KEYLESS SHOP REGISTER, LATEST-50 FEED & PUBLIC bc1p / RECEIPT INSPECTOR ---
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
        lastPosRecentKey = "";
    }

    function shiftAmtQueue(queueMap, key) {
        const q = queueMap.get(key);
        if (!q || q.length === 0) return "";
        const item = q.shift();
        if (q.length === 0) queueMap.delete(key);
        return item || "";
    }

    const nextPosPollDelay = () => (!posActiveSale ? 0 : (isPosSaleAwaitingTaps() ? POS_POLL_MS : POS_IDLE_POLL_MS));
    const showPosNotice = (htmlMsg, isError = true) => P.setNoticeBox("pos-status-msg", htmlMsg, isError, "always");
    const hidePosNotice = () => P.setNoticeBox("pos-status-msg", "");

    function setPosPollStatus(toneClass, content, isHtml = false) {
        const pollSt = byId("pos-poll-status");
        if (!pollSt) return;
        pollSt.className = `pos-hide-print fs-sm fw-700 ${toneClass || "txt-blue"} mt-2 mb-2`;
        if (isHtml) pollSt.innerHTML = content;
        else pollSt.textContent = content;
    }

    function renderPosMempoolBannerHtml({ headline, bodyHtml }) {
        return `
            <div class="mono fs-xs fw-700 txt-gold mb-1">${esc(headline)}</div>
            <div class="fs-xs txt-white">${bodyHtml}</div>
        `;
    }

    function renderPosWaitingStatusHtml(sale, coldAddr) {
        if (sale && !sale.isStatic && (sale.mempoolSeenTxid || sale.verifiedExitCounts.size > 0)) {
            return `⏳ Payment seen on the Bitcoin timechain (waiting for 1st block confirmation)... (${P.timechainAddrLinkHtml(coldAddr, "Verify on nahkahmotors.com ↗")})`;
        }
        const waitLabel = (sale && sale.isStatic)
            ? "🟢 Static Counter QR live — waiting for taps..."
            : "⏳ Waiting for customer tap...";
        return `${waitLabel} (${P.timechainAddrLinkHtml(coldAddr, "Verify Cold Address on nahkahmotors.com ↗")})`;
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
            setPosPollStatus("txt-gold", renderPosWaitingStatusHtml(sale, pollCold), true);
        }
    }

    function renderPosConnectionWarning() {
        setPosPollStatus(
            "txt-gold",
            navigator.onLine === false
                ? "⚠️ Internet disconnected — reconnect to resume live payment checks..."
                : "⚠️ Connection interrupted — retrying Station register automatically..."
        );
    }

    function renderPosRegisterCard(force = false) {
        const card = byId("pos-register-card");
        const amtInp = byId("pos-amount-input");
        if (!card || !posStationInfo || !posColdAddress) return;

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

        const vaultAddr = K.normLower(posStationInfo.vault_address);
        const vaultLineHtml = vaultAddr
            ? `
                <div class="mono fs-xs break-all txt-ink mt-1">
                    🏦 Station Hot Vault: <strong>${P.formatAddressHighlight(vaultAddr)}</strong>
                    <button type="button" class="zap-mini-btn" data-inspect-query="${esc(vaultAddr)}">🔎 INSPECT</button>
                    <button type="button" class="zap-mini-btn" data-copy-text="${esc(vaultAddr)}">📋 COPY</button>
                    ${P.timechainAddrLinkHtml(vaultAddr, "nahkahmotors.com ↗", "txt-blue fw-700")}
                </div>
            `
            : "";

        card.innerHTML = `
            <div class="mb-1">${desc.posHeadHtml}</div>
            ${desc.fixBtnHtml}
            <div class="mono fs-xs break-all txt-ink">
                ❄️ Cold Wallet Target: <strong>${P.formatAddressHighlight(posColdAddress)}</strong>
                <button type="button" class="zap-mini-btn" data-copy-text="${esc(posColdAddress)}">📋 COPY</button>
                ${P.timechainAddrLinkHtml(posColdAddress, "nahkahmotors.com ↗", "txt-blue fw-700")}
            </div>
            ${vaultLineHtml}
            <div class="fs-xs txt-muted mt-2">
                Min counter sale: <strong>${K.formatNahInt(minTr)}</strong> • Fee: <strong>${esc(P.formatFeeRatePlain(feePpm))}</strong>
            </div>
        `;
    }

    function teardownActivePosSaleDom({ clearInputs = false } = {}) {
        posSaleSeq++;
        stopPosPolling();
        posActiveSale = null;
        syncScreenWakeLock().catch(() => {});
        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (qrBox) qrBox.style.display = "none";
        if (clearInputs) {
            const amtInp = byId("pos-amount-input");
            const memoInp = byId("pos-memo-input");
            if (amtInp) amtInp.value = "";
            if (memoInp) memoInp.value = "";
        }
    }

    function clearPosSale() {
        hidePosNotice();
        teardownActivePosSaleDom({ clearInputs: true });
    }

    function clearPosPublicLookup(clearInput = true) {
        posLookupSeq++;
        P.resetReceiptListExpansion("pos-lookup-tx-list");
        const inp = byId("pos-lookup-input");
        const clearBtn = byId("btn-pos-lookup-clear");
        const resEl = byId("pos-lookup-result");
        if (clearInput && inp) inp.value = "";
        if (clearBtn) clearBtn.style.display = (inp && inp.value.trim()) ? "inline-flex" : "none";
        if (resEl) {
            resEl.style.display = "none";
            resEl.innerHTML = "";
        }
    }

    function resetPosOnIdentityChange(cardMsgHtml, noticeHtml) {
        teardownActivePosSaleDom({ clearInputs: false });
        clearPosPublicLookup(false);
        clearPosStationState();
        const regCard = byId("pos-register-card");
        if (regCard) regCard.innerHTML = cardMsgHtml;
        showPosNotice(noticeHtml);
    }

    function resetPosOnStationKeyOrVaultChange() {
        resetPosOnIdentityChange(
            `<span class="txt-purple fw-700">🚨 Station signing key or Vault address changed — tap LOAD REGISTER above to verify.</span>`,
            "🚨 <strong>Security Alert:</strong> This Station's signing key or Hot Vault address changed — tap <strong>LOAD REGISTER</strong> above and re-check your Cold Wallet address before ringing up sales."
        );
    }

    function resetPosOnColdAddressChange() {
        resetPosOnIdentityChange(
            `<span class="txt-purple fw-700">⚠️ Station Cold Wallet address changed — tap LOAD REGISTER above to refresh.</span>`,
            "⚠️ This Station's Cold Wallet address was updated on the server — tap <strong>LOAD REGISTER</strong> above before ringing up the next sale."
        );
    }

    function applyFreshPosStationInfo(freshInfo, stationUrl, expectedColdAddr, stateSnap = null, expectColdRegisterSnap = false) {
        if (P.hasStationIdentityChanged(posStationInfo, freshInfo) || P.hasStationIdentityChanged(posStationInfo, stateSnap)) {
            resetPosOnStationKeyOrVaultChange();
            return false;
        }
        if (freshInfo) {
            if (expectedColdAddr && P.getStationColdAddress(freshInfo) !== expectedColdAddr) {
                resetPosOnColdAddressChange();
                return false;
            }
            posStationInfo = freshInfo;
            posUrlBinding = K.inspectStationUrlBinding(stationUrl, freshInfo.public_url);
            lastPosInfoFetchedAt = Date.now();
        }
        if (expectColdRegisterSnap && stateSnap && stateSnap.is_cold_register === false) {
            resetPosOnColdAddressChange();
            return false;
        }
        return true;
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
        const amtStr = K.formatNahInt(amountBig);
        sale.tapCount = (sale.tapCount || 0) + 1;
        playSuccessChime();

        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");

        if (sale.isStatic) {
            if (clearStaticMempool) {
                sale.mempoolSeenTxid = "";
                if (memBanner) memBanner.style.display = "none";
            }
            const tapItemHtml = renderPaidBannerItemHtml({
                headline: `✅ TAP #${sale.tapCount}: +${amtStr} ${verb}${headlineSuffix}!`,
                matchCode,
                detailHtml
            });
            if (!Array.isArray(sale.recentStaticTapHtmls)) sale.recentStaticTapHtmls = [];
            sale.recentStaticTapHtmls.unshift(tapItemHtml);
            if (sale.recentStaticTapHtmls.length > POS_STATIC_BANNER_MAX_TAPS) {
                sale.recentStaticTapHtmls.length = POS_STATIC_BANNER_MAX_TAPS;
            }
            if (banner) {
                banner.style.display = "block";
                banner.innerHTML = sale.recentStaticTapHtmls.join("");
            }
            setPosPollStatus("txt-blue", "🟢 Static Counter QR live — ready for next tap...");
            return;
        }

        sale.paid = true;
        syncScreenWakeLock().catch(() => {});
        if (memBanner) memBanner.style.display = "none";
        if (banner) {
            banner.style.display = "block";
            banner.innerHTML = renderPaidBannerItemHtml({
                headline: `✅ ${verb} ${amtStr}${headlineSuffix}!`,
                matchCode,
                detailHtml
            });
        }
        setPosPollStatus("txt-blue", singlePaidStatusText);
    }

    const getActivePosQrPayload = () => (!posActiveSale ? "" : (posQrFormat === "web" ? posActiveSale.webUri : posActiveSale.rawUri));

    function renderActivePosQrPayload() {
        if (!posActiveSale) return;
        P.renderQrModeStage({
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
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const loadBtn = byId("btn-pos-connect");
        stopPosPolling();
        hidePosNotice();

        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawUrl || (inp && inp.value) || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span class="txt-purple fw-700">⚠️ ${esc(err.message)}</span>`;
            return false;
        }

        const myPosConnSeq = ++posConnectSeq;
        const reqStartedAtMs = Date.now();
        posLoadInFlight = true;
        if (normUrl !== activePosStationUrl) {
            if (posActiveSale) clearPosSale();
            P.resetReceiptListExpansion("pos-recent-list");
            clearPosPublicLookup(false);
        }
        lastPosRegisterKey = "";
        lastPosRecentKey = "";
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
            P.maybePersistVerifiedStation(P.POS_STATION_KEY, normUrl, bundle.urlBind, health);

            renderPosRegisterCard(true);
            await pollPosCounterState(false);
            return true;
        } catch (err) {
            if (myPosConnSeq !== posConnectSeq) return false;
            clearPosStationState();
            if (card) card.innerHTML = `<span class="txt-purple fw-700">❌ ${esc(err.message || "Could not load shop register")}</span>`;
            return false;
        } finally {
            if (myPosConnSeq === posConnectSeq) {
                posLoadInFlight = false;
                if (loadBtn) {
                    loadBtn.disabled = false;
                    loadBtn.textContent = "LOAD REGISTER";
                }
            }
        }
    }

    async function renderPosRecentReceipts(incomingList, stationPubkeyHex, stationUrl = activePosStationUrl, coldAddr = posColdAddress) {
        const topSlice = Array.isArray(incomingList) ? incomingList.slice(0, 50) : [];
        rememberKnownStationReceipts(stationUrl, topSlice);
        const unlockedAcc = P.getUnlockedAccount();
        const zapCapKey = (unlockedAcc && K.isSessionUnlocked())
            ? unlockedAcc.address
            : (K.hasStoredVault() ? "LOCKED_VAULT" : "KEYLESS");
        const nextRecentKey = `${stationUrl}|${stationPubkeyHex}|${coldAddr}|${zapCapKey}|` + topSlice.map((tx) =>
            tx ? `${tx.transfer_id}:${tx.amount_nah}:${tx.rail}:${tx.sender_address}:${tx.created_at}:${tx.receipt_sig_hex}` : ""
        ).join(",");
        const recentEl = byId("pos-recent-list");
        if (recentEl && nextRecentKey === lastPosRecentKey && recentEl.innerHTML.trim() !== "") return;

        const myRenderSeq = ++posRecentRenderSeq;
        const isStale = () => (myRenderSeq !== posRecentRenderSeq || stationUrl !== activePosStationUrl);
        await P.renderVerifiedReceiptList({
            containerEl: recentEl,
            txList: topSlice,
            limit: 12,
            maxLimit: 50,
            stationPubkeyHex,
            stationUrl,
            emptyHtml: `No payments recorded yet for ${P.shortAddress(coldAddr)}.`,
            includeSeconds: true,
            inspectableCodes: true,
            isStaleFn: isStale,
            describeTxFn: (tx) => {
                const isInstantPocket = String(tx.rail || "").trim().toUpperCase() === "POCKET_TO_POCKET";
                const senderClean = K.normLower(tx && tx.sender_address);
                const savedName = P.findSavedPeerHandle(senderClean);
                const senderLabel = savedName
                    ? `${esc(savedName)} (${P.shortAddress(senderClean)})`
                    : P.shortAddress(senderClean);
                return {
                    sign: "+",
                    amountClass: isInstantPocket ? "txt-blue" : "txt-gold",
                    badgeHtml: isInstantPocket
                        ? ` <span class="txt-blue fs-xs fw-700">⚡ INSTANT</span>`
                        : `<span class="rail-badge-tc">⛓️ BITCOIN TIMECHAIN (CHECK BLOCK)</span>`,
                    subHtml: `<span class="txt-muted">From: ${senderLabel}</span>${renderPayerActionButtonsHtml(senderClean, stationUrl, { allowZap: true, allowInspect: true, onDarkBg: false })}`
                };
            }
        });
        if (!isStale()) lastPosRecentKey = nextRecentKey;
    }

    function describeRailLabel(rawRail, isColdTarget = false) {
        const rail = String(rawRail || "").trim().toUpperCase();
        if (rail === "POCKET_DEPOSIT") return "📥 Bitcoin Timechain Top-Up Credited (3+ Confirmations)";
        if (rail === "POCKET_WITHDRAW") return "📤 Bitcoin Timechain Withdrawal / Payout (Fee Paid in sats)";
        if (rail === "SPONSORED_WITHDRAW") return "⚡ Bitcoin Timechain Withdrawal / Payout (0-sat, Fee Paid in nahs)";
        if (rail === "POCKET_TO_POCKET") {
            return isColdTarget
                ? "🏪 Instant Counter Checkout (Queued for Cold Wallet Sweep)"
                : "⚡ Instant Local Pocket-to-Pocket Zap";
        }
        return rail || "UNKNOWN";
    }

    async function ensurePosStationLoadedForLookup() {
        const stInp = byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        if (stInp && stInp.value.trim()) {
            wantUrl = K.coerceStationInputUrl(stInp.value, true);
        }
        if (!posStationInfo || !posColdAddress || wantUrl !== activePosStationUrl) {
            const ok = await loadMerchantPosStation(wantUrl, false);
            if (!ok || !posStationInfo) {
                throw new Error("Load a reachable Station web address above first, then tap INSPECT.");
            }
        }
        return { stationUrl: activePosStationUrl, stationInfo: posStationInfo };
    }

    function renderLookupRemoteStationBannerHtml(remoteStationUrl, rawQuery) {
        if (!remoteStationUrl || remoteStationUrl === activePosStationUrl) return "";
        if (!K.canSwitchToStationUrl(remoteStationUrl, activePosStationUrl)) return "";
        const hostLbl = P.formatShopChipLabel(remoteStationUrl);
        return `
            <div class="notice-box mt-0 mb-2 fs-xs">
                🌐 Pasted link references Station <strong>${esc(hostLbl)}</strong> (currently inspecting <strong>${esc(P.formatShopChipLabel(activePosStationUrl))}</strong>).
                <div class="chip-row">
                    <button type="button" class="zap-inline-btn" data-lookup-switch-station="${esc(remoteStationUrl)}" data-lookup-query="${esc(rawQuery)}">
                        🔄 LOAD ${esc(hostLbl)} &amp; INSPECT
                    </button>
                </div>
            </div>
        `;
    }

    async function runPosPublicLookup(overrideRawQuery = undefined, scrollResult = false) {
        const inp = byId("pos-lookup-input");
        const btn = byId("btn-pos-lookup");
        const clearBtn = byId("btn-pos-lookup-clear");
        const resEl = byId("pos-lookup-result");
        if (!resEl) return;

        if (overrideRawQuery !== undefined && inp) {
            inp.value = String(overrideRawQuery || "").trim();
        }
        const rawQuery = String((inp && inp.value) || "").trim();
        if (clearBtn) clearBtn.style.display = rawQuery ? "inline-flex" : "none";

        if (!rawQuery) {
            resEl.style.display = "block";
            resEl.innerHTML = P.renderErrorNoticeHtml("Paste a bc1p... address, #nah: link, or 32-character Receipt ID to inspect.");
            if (inp) inp.focus();
            return;
        }

        const myLookupSeq = ++posLookupSeq;
        P.resetReceiptListExpansion("pos-lookup-tx-list");
        resEl.style.display = "block";
        resEl.innerHTML = `<div class="fs-xs fw-700 txt-blue">🔎 Verifying on Station &amp; checking cryptographic proofs...</div>`;
        if (scrollResult) P.scrollElementIntoViewSmooth(resEl, "nearest");

        await P.withButtonBusy(btn, "CHECKING...", async () => {
            try {
                let parsed = K.parsePublicLookupQuery(rawQuery, activePosStationUrl, true);

                if (parsed.kind === "txid") {
                    if (myLookupSeq !== posLookupSeq) return;
                    resEl.innerHTML = `
                        <div class="card-dark mt-2 mb-0 fs-xs">
                            <div class="txt-gold fw-700 mb-1">⛓️ 64-Character Bitcoin Timechain Transaction ID</div>
                            <div class="mono break-all txt-white mb-2">${esc(parsed.txid)}</div>
                            <div class="mb-2">
                                Direct Bitcoin timechain transactions (<span class="inline-code">sats</span> + <span class="inline-code">nahs</span> Runestones) are verified on the <strong>Bitcoin Sat Nah Sovereign Explorer</strong> at <strong>nahkahmotors.com</strong> (Station Receipt IDs are 32 hexadecimal characters).
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(parsed.txid)}">📋 COPY TxID</button>
                                ${P.timechainTxLinkHtml(parsed.txid, "Open nahkahmotors.com Explorer ↗", "zap-inline-btn")}
                            </div>
                        </div>
                    `;
                    return;
                }

                if (parsed.kind === "l1_address") {
                    if (myLookupSeq !== posLookupSeq) return;
                    resEl.innerHTML = `
                        <div class="card-dark mt-2 mb-0 fs-xs">
                            <div class="txt-gold fw-700 mb-1">⛓️ Bitcoin Timechain Self-Custody Address</div>
                            <div class="mono break-all txt-white mb-2">${esc(parsed.address)}</div>
                            <div class="mb-2">
                                Station Pockets use Taproot (<span class="inline-code">bc1p...</span>) addresses. Inspect direct Bitcoin timechain <span class="inline-code">sats</span> and <span class="inline-code">nahs</span> holdings for <span class="inline-code">bc1q</span>, <span class="inline-code">1...</span>, or <span class="inline-code">3...</span> addresses on <strong>nahkahmotors.com</strong>:
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(parsed.address)}">📋 COPY ADDRESS</button>
                                ${P.timechainAddrLinkHtml(parsed.address, "Open nahkahmotors.com Explorer ↗", "zap-inline-btn")}
                            </div>
                        </div>
                    `;
                    return;
                }

                const { stationUrl, stationInfo } = await ensurePosStationLoadedForLookup();
                if (myLookupSeq !== posLookupSeq) return;

                if (parsed.kind === "match_code") {
                    const matchedTids = findKnownReceiptIdsByPrefix(stationUrl, parsed.prefixHex);
                    if (matchedTids.length === 1) {
                        parsed = { kind: "receipt", transferId: matchedTids[0], stationUrl: "" };
                    } else if (matchedTids.length > 1) {
                        const chipsHtml = matchedTids.map((tid) =>
                            `<button type="button" class="zap-inline-btn" data-inspect-query="${esc(tid)}">🔎 ${esc(parsed.matchCode)} (${esc(tid.slice(0, 12))}...)</button>`
                        ).join("");
                        resEl.innerHTML = `
                            <div class="notice-box notice-tight mt-2 fs-xs">
                                Multiple recent receipts match shorthand code <strong>${esc(parsed.matchCode)}</strong> — choose one to inspect:
                                <div class="chip-row">${chipsHtml}</div>
                            </div>
                        `;
                        return;
                    } else {
                        resEl.innerHTML = `
                            <div class="notice-box notice-error notice-tight mt-2 fs-xs">
                                ⚠️ Shorthand code <strong>${esc(parsed.matchCode)}</strong> was not found in the currently loaded recent receipts — tap any <span class="receipt-code-tag">#XXX-XXX</span> badge in a receipt list or paste the full 32-character Receipt ID.
                            </div>
                        `;
                        return;
                    }
                }

                const remoteBannerHtml = renderLookupRemoteStationBannerHtml(parsed.stationUrl, rawQuery);

                if (parsed.kind === "receipt") {
                    const tid = parsed.transferId;
                    let rcpt;
                    try {
                        rcpt = await P.fetchStationJson(stationUrl, `/station/v1/receipt/${tid}`, 10000);
                    } catch (fetchErr) {
                        if (myLookupSeq !== posLookupSeq) return;
                        resEl.innerHTML = `${remoteBannerHtml}${P.renderErrorNoticeHtml((fetchErr && fetchErr.message) || "Receipt not found on this Station.")}`;
                        return;
                    }
                    if (myLookupSeq !== posLookupSeq) return;

                    rememberKnownStationReceipts(stationUrl, [rcpt]);
                    const stPkHex = stationInfo.station_pubkey_hex;
                    const reportedPk = K.cleanHex64(rcpt && rcpt.station_pubkey_hex);
                    const pkMatches = !reportedPk || reportedPk === K.normLower(stPkHex);
                    const sigOk = pkMatches && (await K.verifyPaymentReceipt(rcpt, stPkHex));
                    if (myLookupSeq !== posLookupSeq) return;

                    const senderClean = K.normLower(rcpt.sender_address);
                    const recipClean = K.normLower(rcpt.recipient_address);
                    const railUpper = String(rcpt.rail || "").trim().toUpperCase();
                    const isColdRecip = recipClean === posColdAddress;
                    const isTimechainRail = railUpper === "POCKET_DEPOSIT" || railUpper === "POCKET_WITHDRAW" || railUpper === "SPONSORED_WITHDRAW";
                    const amtBig = K.nahBig(rcpt.amount_nah);
                    const opFeeBig = K.nahBig(rcpt.operator_fee_nah ?? 0);
                    const stSatsBig = K.nahBig(rcpt.station_fee_sats ?? 0);
                    const matchCode = K.formatReceiptMatchCode(tid);
                    const rawJsonUrl = P.buildReceiptProofUrl(stationUrl, tid);
                    const senderName = P.findSavedPeerHandle(senderClean);
                    const recipName = isColdRecip ? "Shop Cold Wallet Register" : P.findSavedPeerHandle(recipClean);

                    const timechainExplorerRow = isTimechainRail
                        ? `<div class="mt-2">${P.timechainAddrLinkHtml(recipClean, "Verify Bitcoin Timechain Settlement on nahkahmotors.com ↗", "zap-inline-btn")}</div>`
                        : "";

                    resEl.innerHTML = `
                        ${remoteBannerHtml}
                        <div class="quote-box mt-2 mb-0">
                            <div class="flex-between mb-2">
                                <span class="mono fw-700 ${sigOk ? "txt-blue" : "txt-purple"}">
                                    ${sigOk ? "✓ SIGNED STATION RECEIPT VERIFIED" : "🚨 RECEIPT SIGNATURE VERIFICATION FAILED"}
                                </span>
                                <span class="receipt-code-tag">${esc(matchCode)}</span>
                            </div>
                            <div class="quote-row">
                                <span>• Amount:</span>
                                <strong class="mono txt-blue">${esc(K.formatNahInt(amtBig))}</strong>
                            </div>
                            <div class="quote-row">
                                <span>• Operator Fee:</span>
                                <strong class="mono">${esc(K.formatNahInt(opFeeBig))}</strong>
                            </div>
                            ${stSatsBig > 0n ? `
                                <div class="quote-row">
                                    <span>• Station Exit Fee:</span>
                                    <strong class="mono">${esc(K.formatSatsInt(stSatsBig))}</strong>
                                </div>
                            ` : ""}
                            <div class="quote-row">
                                <span>• Settlement Rail:</span>
                                <strong>${esc(describeRailLabel(railUpper, isColdRecip))}</strong>
                            </div>
                            <div class="quote-row">
                                <span>• Timestamp:</span>
                                <strong class="mono">${esc(P.formatLocalTime(rcpt.created_at, true))}</strong>
                            </div>
                            <div class="quote-row-total fs-xs break-all">
                                <div>• <strong>Receipt ID:</strong> <span class="mono">${esc(tid)}</span> <button type="button" class="zap-mini-btn" data-copy-text="${esc(tid)}">📋 COPY ID</button>${rawJsonUrl ? ` <a href="${esc(rawJsonUrl)}" target="_blank" rel="noopener noreferrer" class="receipt-proof-link">Raw JSON ↗</a>` : ""}</div>
                                <div class="mt-2">• <strong>From${senderName ? ` (${esc(senderName)})` : ""}:</strong> <span class="mono">${P.formatAddressHighlight(senderClean)}</span>${renderPayerActionButtonsHtml(senderClean, stationUrl, { allowZap: true, allowInspect: true, onDarkBg: false })}</div>
                                <div class="mt-2">• <strong>To${recipName ? ` (${esc(recipName)})` : ""}:</strong> <span class="mono">${P.formatAddressHighlight(recipClean)}</span>${renderPayerActionButtonsHtml(recipClean, stationUrl, { allowZap: !isColdRecip, allowInspect: true, onDarkBg: false })}</div>
                                ${timechainExplorerRow}
                            </div>
                        </div>
                    `;
                    return;
                }

                // parsed.kind === "address"
                const cleanAddr = parsed.address;
                const vaultAddr = K.normLower(stationInfo.vault_address);
                const stSignAddr = K.normLower(stationInfo.station_address);

                if (cleanAddr === vaultAddr) {
                    const porRoot = stationInfo.por_root || {};
                    const vaultBig = K.nahBig(stationInfo.vault_nahs);
                    const liabBig = K.nahBig(porRoot.por_total_liabilities_nah ?? stationInfo.pocket_liabilities_nahs);
                    const surplusBig = K.nahBig(stationInfo.free_unallocated_nahs);
                    const usableSats = K.nahBig(stationInfo.usable_sats);
                    const memSats = K.nahBig(stationInfo.trusted_mempool_sats);
                    const sweptNah = K.nahBig(stationInfo.total_cold_swept_nahs);
                    const sweptSats = K.nahBig(stationInfo.total_cold_swept_sats);
                    const activePockets = Number(stationInfo.active_pockets ?? porRoot.por_leaf_count ?? 0);
                    const porSeq = Number(porRoot.por_seq || 1);

                    resEl.innerHTML = `
                        ${remoteBannerHtml}
                        <div class="card-dark mt-2 mb-0 fs-xs">
                            <div class="txt-gold fw-700 mb-1">🏦 Station Bitcoin Timechain Hot Vault (1-for-1 Reserve Backing)</div>
                            <div class="mono break-all mb-2">${P.formatAddressHighlight(vaultAddr)}</div>
                            <div>• Vault Backing Balance: <strong class="txt-blue">${esc(K.formatNahInt(vaultBig))}</strong></div>
                            <div>• Total Owed to Active Pockets (${activePockets.toLocaleString("en-US")}): <strong class="txt-white">${esc(K.formatNahInt(liabBig))}</strong></div>
                            <div>• Available Operator Surplus: <strong class="txt-gold">${esc(K.formatNahInt(surplusBig))}</strong></div>
                            <div>• Plain sats Miner Fee Reserve: <strong class="txt-white">${esc(K.formatSatsInt(usableSats))}</strong>${memSats > 0n ? ` (+ ${esc(K.formatSatsInt(memSats))} confirming)` : ""}</div>
                            <div>• Total Swept to Cold Wallet: <strong class="txt-blue">${esc(K.formatNahInt(sweptNah))}</strong> + <strong>${esc(K.formatSatsInt(sweptSats))}</strong></div>
                            <div>• Signed Reserve Proof #${esc(porSeq)}: <strong>${esc(P.formatLocalTime(porRoot.por_root_ts, true))}</strong></div>
                            <div class="btn-row mt-2">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(vaultAddr)}">📋 COPY VAULT bc1p</button>
                                ${P.timechainAddrLinkHtml(vaultAddr, "Verify Hot Vault on nahkahmotors.com ↗", "zap-inline-btn")}
                            </div>
                        </div>
                    `;
                    return;
                }

                if (cleanAddr === stSignAddr) {
                    resEl.innerHTML = `
                        ${remoteBannerHtml}
                        <div class="card-dark mt-2 mb-0 fs-xs">
                            <div class="txt-gold fw-700 mb-1">🔑 Station BIP-340 Signing Public Key Address</div>
                            <div class="mono break-all mb-2">${P.formatAddressHighlight(stSignAddr)}</div>
                            <div class="mb-2">
                                This internal Station key (<span class="mono">${esc(stationInfo.station_pubkey_hex)}</span>) signs payment receipts and 1-for-1 reserve proofs. Customer reserves are held in the Station's Hot Vault (<button type="button" class="zap-mini-btn" data-inspect-query="${esc(vaultAddr)}">🔎 INSPECT HOT VAULT</button>).
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(stSignAddr)}">📋 COPY bc1p</button>
                                ${P.timechainAddrLinkHtml(stSignAddr, "nahkahmotors.com ↗", "zap-mini-btn")}
                            </div>
                        </div>
                    `;
                    return;
                }

                const forbiddenReason = K.getForbiddenRecipientReason(cleanAddr, stationInfo);
                if (forbiddenReason) {
                    resEl.innerHTML = `${remoteBannerHtml}${P.renderErrorNoticeHtml(forbiddenReason)}`;
                    return;
                }

                const reqStartMs = Date.now();
                const { stSnap, freshInfo } = await P.fetchStateAndFreshInfo({
                    stationUrl,
                    address: cleanAddr,
                    curStationInfo: stationInfo,
                    shouldRefreshInfo: false
                });
                if (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl) return;
                if (!applyFreshPosStationInfo(freshInfo, stationUrl, posColdAddress, stSnap, false)) return;

                const isColdReg = Boolean(stSnap.is_cold_register === true || cleanAddr === posColdAddress);
                const balBig = isColdReg ? 0n : P.getPocketBalanceBig(stSnap);
                const verRes = await P.verifyWalletStateSnapshot({
                    stationUrl,
                    stationInfo: posStationInfo,
                    urlBind: posUrlBinding,
                    address: cleanAddr,
                    stateSnap: stSnap,
                    expectedLiabilityBig: balBig,
                    requestStartedAtMs: reqStartMs,
                    forceVaultRefresh: false,
                    nonBlockingVaultRefresh: true
                });
                if (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl) return;

                const porProof = stSnap.por_proof || {};
                const porSeq = Number(porProof.por_seq || 1);
                const totLiabBig = K.nahBig(porProof.por_total_liabilities_nah);
                const vTc = verRes.vaultStatus;
                const h = verRes.health;
                const nextNonce = Number((stSnap.pocket_sync && stSnap.pocket_sync.next_auth_nonce) || 1);
                const unlockedAcc = P.getUnlockedAccount();
                const isMyPocket = Boolean(unlockedAcc && unlockedAcc.address === cleanAddr);
                const savedPeerName = P.findSavedPeerHandle(cleanAddr);

                let roleHeadline = isColdReg
                    ? "❄️ STATION COLD WALLET REGISTER"
                    : "🔐 PUBLIC POCKET 1-FOR-1 AUDIT";
                if (isMyPocket) roleHeadline += " (YOUR POCKET)";
                else if (savedPeerName) roleHeadline += ` (${savedPeerName})`;

                let proofVerdictHtml;
                if (!h.proofsOk || h.confirmedDeficit) {
                    proofVerdictHtml = `<span class="txt-purple fw-700">🚨 ${esc(h.reason || "Reserve proof check failed")}</span>`;
                } else if (h.explorerOfflineOnly) {
                    proofVerdictHtml = `<span class="txt-gold fw-700">⏳ Signed Proof #${esc(porSeq)} Verified (Timechain Explorer Check Pending)</span>`;
                } else {
                    proofVerdictHtml = `<span class="txt-blue fw-700">✓ Proof #${esc(porSeq)} Verified 1-for-1 on Bitcoin Timechain</span>`;
                }

                const vaultBackedTxt = (vTc && vTc.reachable)
                    ? `${K.formatNahInt(vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n)} verified on timechain`
                    : `${K.formatNahInt(posStationInfo.vault_nahs)} reported`;

                const pendDeps = Array.isArray(stSnap.pending_deposits) ? stSnap.pending_deposits : [];
                const pendWds = Array.isArray(stSnap.pending_withdrawals) ? stSnap.pending_withdrawals : [];
                const settlementRows = [];
                for (const d of pendDeps) {
                    settlementRows.push(`
                        <div class="pending-card pending-topup flex-between mt-2">
                            <div>
                                <strong class="txt-blue">📥 Top-Up Confirming (+${K.formatNahInt(d.amount_nah)})</strong>
                                <div class="fs-xs">${esc(P.formatLocalTime(d.created_at, true))} • Waiting for 3 confirmations</div>
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(d.txid)}">📋 COPY TxID</button>
                                ${P.timechainTxLinkHtml(d.txid, "nahkahmotors.com ↗", "zap-mini-btn")}
                            </div>
                        </div>
                    `);
                }
                for (const w of pendWds) {
                    const isPrep = w.status === "PREPARED";
                    settlementRows.push(`
                        <div class="pending-card${isPrep ? " pending-lock" : ""} flex-between mt-2">
                            <div>
                                <strong class="${isPrep ? "txt-purple" : ""}">${isPrep ? "⏳ Prepared Withdrawal Lock" : "📤 Timechain Withdrawal Confirming"} (-${K.formatNahInt(w.amount_nah)})</strong>
                                <div class="fs-xs">To ${P.shortAddress(w.recipient_address)} • ${esc(P.formatLocalTime(w.created_at, true))}</div>
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(w.txid)}">📋 COPY TxID</button>
                                ${P.timechainTxLinkHtml(w.txid, "nahkahmotors.com ↗", "zap-mini-btn")}
                            </div>
                        </div>
                    `);
                }

                const recentList = Array.isArray(stSnap.recent_transfers) ? stSnap.recent_transfers.slice(0, 50) : [];
                rememberKnownStationReceipts(stationUrl, recentList);

                resEl.innerHTML = `
                    ${remoteBannerHtml}
                    <div class="quote-box mt-2 mb-2">
                        <div class="flex-between mb-1">
                            <span class="mono fw-700 txt-ink">${esc(roleHeadline)}</span>
                            ${P.timechainAddrLinkHtml(cleanAddr, "Verify on nahkahmotors.com ↗", "zap-mini-btn")}
                        </div>
                        <div class="mono fs-xs break-all mb-2">
                            ${P.formatAddressHighlight(cleanAddr)}${renderPayerActionButtonsHtml(cleanAddr, stationUrl, { allowZap: !isColdReg, allowInspect: false, onDarkBg: false })}
                        </div>
                        <div class="quote-row">
                            <span>• Pocket Balance on Station:</span>
                            <strong class="mono txt-blue">${isColdReg ? "0 nahs (Direct Cold Sweep Target)" : esc(K.formatNahInt(balBig))}</strong>
                        </div>
                        ${!isColdReg ? `
                            <div class="quote-row">
                                <span>• Pocket Step Counter:</span>
                                <strong class="mono">#${esc(nextNonce)}</strong>
                            </div>
                        ` : ""}
                        <div class="quote-row">
                            <span>• 1-for-1 Reserve Proof:</span>
                            <span>${proofVerdictHtml}</span>
                        </div>
                        <div class="quote-row">
                            <span>• Proof Timestamp:</span>
                            <strong class="mono">${esc(P.formatLocalTime(porProof.por_root_ts, true))}</strong>
                        </div>
                        <div class="quote-row quote-row-total fs-xs">
                            <span>• Station Vault Backing:</span>
                            <strong>${esc(vaultBackedTxt)} &ge; ${esc(K.formatNahInt(totLiabBig))} owed</strong>
                        </div>
                        ${settlementRows.join("")}
                    </div>
                    <div class="sub-heading mb-1">🧾 VERIFIED TRANSACTIONS FOR THIS bc1p ADDRESS (${recentList.length})</div>
                    <div id="pos-lookup-tx-list" class="fs-sm"></div>
                `;

                const txListEl = byId("pos-lookup-tx-list");
                await P.renderVerifiedReceiptList({
                    containerEl: txListEl,
                    txList: recentList,
                    limit: 12,
                    maxLimit: 50,
                    stationPubkeyHex: posStationInfo.station_pubkey_hex,
                    stationUrl,
                    emptyHtml: "No verified transactions recorded yet for this bc1p address on this Station.",
                    includeSeconds: true,
                    inspectableCodes: true,
                    isStaleFn: () => (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl),
                    describeTxFn: (tx) => {
                        const rail = String(tx.rail || "").trim().toUpperCase();
                        const isDep = rail === "POCKET_DEPOSIT";
                        const isWd = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
                        const senderClean = K.normLower(tx.sender_address);
                        const recipClean = K.normLower(tx.recipient_address);
                        const isSent = !isDep && senderClean === cleanAddr;
                        const isIncomingWd = isWd && !isSent;
                        const peerAddr = isSent ? recipClean : senderClean;
                        const peerName = peerAddr === posColdAddress
                            ? "Shop Cold Register"
                            : P.findSavedPeerHandle(peerAddr);
                        const peerDisplay = peerName ? `${esc(peerName)} (${P.shortAddress(peerAddr)})` : P.shortAddress(peerAddr);

                        let sign = isSent ? "-" : "+";
                        let amountClass = isSent ? "txt-gold" : "txt-blue";
                        let descHtml;

                        if (isDep) {
                            descHtml = `📥 Bitcoin Timechain Top-Up Credited (${P.timechainAddrLinkHtml(cleanAddr, "nahkahmotors.com ↗", "txt-blue fw-700")})`;
                        } else if (isIncomingWd) {
                            sign = "💎 ";
                            amountClass = "txt-blue";
                            descHtml = `⛓️ Bitcoin Timechain Payout from ${peerDisplay}${renderPayerActionButtonsHtml(peerAddr, stationUrl, { allowZap: true, allowInspect: true, onDarkBg: false })}`;
                        } else if (isWd) {
                            const targetLabel = peerAddr === cleanAddr ? "Self (bc1p)" : peerDisplay;
                            const peerBtns = peerAddr !== cleanAddr
                                ? renderPayerActionButtonsHtml(peerAddr, stationUrl, { allowZap: peerAddr !== posColdAddress, allowInspect: true, onDarkBg: false })
                                : ` ${P.timechainAddrLinkHtml(cleanAddr, "nahkahmotors.com ↗", "txt-blue fw-700")}`;
                            descHtml = `📤 Bitcoin Timechain Payout to ${targetLabel}${peerBtns}`;
                        } else if (isSent) {
                            descHtml = `⚡ Sent to ${peerDisplay}${renderPayerActionButtonsHtml(peerAddr, stationUrl, { allowZap: peerAddr !== posColdAddress, allowInspect: true, onDarkBg: false })}`;
                        } else {
                            descHtml = `⚡ Received from ${peerDisplay}${renderPayerActionButtonsHtml(peerAddr, stationUrl, { allowZap: peerAddr !== posColdAddress, allowInspect: true, onDarkBg: false })}`;
                        }

                        const feeBig = K.nahBig(tx.operator_fee_nah ?? 0);
                        const feeNote = (isSent && feeBig > 0n) ? ` <span class="txt-muted">• Fee: ${esc(K.formatNahInt(feeBig))}</span>` : "";
                        return { sign, amountClass, badgeHtml: "", subHtml: `${descHtml}${feeNote}` };
                    }
                });
            } catch (err) {
                if (myLookupSeq !== posLookupSeq) return;
                resEl.innerHTML = P.renderErrorNoticeHtml((err && err.message) || "Could not inspect address or Receipt ID.");
            }
        }, "INSPECT");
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

        const pollUrl = activePosStationUrl;
        const pollCold = posColdAddress;
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const pollReqStartMs = Date.now();
            const shouldRefreshPosInfo = P.shouldRefreshStationInfo(
                posStationInfo,
                lastPosInfoFetchedAt,
                false,
                POS_UNSYNCED_INFO_REFRESH_MS,
                pollReqStartMs
            );

            const { stSnap: st, freshInfo } = await P.fetchStateAndFreshInfo({
                stationUrl: pollUrl,
                address: pollCold,
                curStationInfo: posStationInfo,
                shouldRefreshInfo: shouldRefreshPosInfo
            });
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) return;

            if (!applyFreshPosStationInfo(freshInfo, pollUrl, pollCold, st, true)) return;

            const pollPubkey = posStationInfo.station_pubkey_hex;
            const posProof = await P.verifyPosStateProof({
                stationUrl: pollUrl,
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
                if (!posProof.allowCounterTap) {
                    showPosNotice(`🚨 <strong>Reserve Safety Alert:</strong> ${esc(posProof.reason)} — local Pocket taps are paused until 1-for-1 Vault backing is restored.`);
                    if (isPosSaleAwaitingTaps()) {
                        setPosPollStatus("txt-purple", "🚨 Reserve shortfall alert — local Pocket taps paused.");
                    }
                } else if (posActiveSale.pollFailures > 0 || posActiveSale.hadReserveAlert) {
                    posActiveSale.pollFailures = 0;
                    if (posActiveSale.hadReserveAlert) {
                        posActiveSale.hadReserveAlert = false;
                        hidePosNotice();
                    }
                    if (isPosSaleAwaitingTaps()) {
                        const hasMempoolWait = !posActiveSale.isStatic && (posActiveSale.mempoolSeenTxid || posActiveSale.verifiedExitCounts.size > 0);
                        setPosPollStatus(hasMempoolWait ? "txt-gold" : "txt-blue", renderPosWaitingStatusHtml(posActiveSale, pollCold), true);
                    }
                }
                if (!posProof.allowCounterTap) posActiveSale.hadReserveAlert = true;
            }

            const allRecent = Array.isArray(st.recent_transfers) ? st.recent_transfers : [];
            const incoming = allRecent.filter((tx) => tx && K.normLower(tx.recipient_address) === pollCold);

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
                            const senderClean = K.normLower(tx.sender_address);
                            const payerHtml = `${P.shortAddress(senderClean)}${renderPayerActionButtonsHtml(senderClean, pollUrl, { allowZap: true, allowInspect: true, onDarkBg: true })}`;
                            const timeLbl = P.formatLocalTime(tx.created_at, true);
                            const payerDetail = `Signed Receipt Verified • Payer: ${payerHtml} • ${esc(timeLbl)}${proofLink}`;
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
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block (${P.timechainAddrLinkHtml(pollCold, "Verify Cold Address on nahkahmotors.com ↗")}).`,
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
                    const cleanVault = K.normLower(posStationInfo.vault_address);

                    for (let step = 0; step < POS_MAX_TIMECHAIN_HITS_PER_POLL; step++) {
                        if (!isPosSaleAwaitingTaps() || posActiveSale.saleSeq !== saleSeqAtStart) break;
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
                                    confirmedCode = shiftAmtQueue(posActiveSale.exitMatchCodesByAmt, hitAmtKey);
                                }
                                const prevCnt = posActiveSale.verifiedExitCounts.get(hitAmtKey) || 0;
                                if (prevCnt <= 1) {
                                    posActiveSale.verifiedExitCounts.delete(hitAmtKey);
                                    posActiveSale.exitMatchCodesByAmt.delete(hitAmtKey);
                                } else {
                                    posActiveSale.verifiedExitCounts.set(hitAmtKey, prevCnt - 1);
                                }
                            }

                            const cpLow = K.normLower(hit.counterparty);
                            const payerTxt = cpLow
                                ? (cpLow === cleanVault
                                    ? " • Via Station Vault Payout"
                                    : ` • Payer: ${P.shortAddress(cpLow)}${renderPayerActionButtonsHtml(cpLow, pollUrl, { allowZap: true, allowInspect: true, onDarkBg: true })}`)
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
                                detailHtml: `${esc(blkTxt)}${payerTxt} • <button type="button" class="zap-mini-btn" data-copy-text="${esc(hit.txid)}">📋 COPY TxID</button> ${P.timechainTxLinkHtml(hit.txid, "nahkahmotors.com ↗", "txt-white fw-700")}`,
                                singlePaidStatusText: `✓ Direct Bitcoin timechain payment confirmed (${blkTxt}).`,
                                clearStaticMempool
                            });
                            if (!posActiveSale.isStatic) break;
                        } else {
                            posActiveSale.watchedMempoolTxids.add(hit.txid);
                            posActiveSale.mempoolSeenTxid = hit.txid;

                            if (isFromThisVault && !posActiveSale.matchCodeByTxid.has(hit.txid)) {
                                const nextCode = shiftAmtQueue(posActiveSale.exitMatchCodesByAmt, hitAmtKey);
                                if (nextCode) posActiveSale.matchCodeByTxid.set(hit.txid, nextCode);
                            }
                            const boundCode = posActiveSale.matchCodeByTxid.get(hit.txid) || "";
                            const codeSuffix = boundCode ? ` • ${boundCode}` : "";

                            showPosMempoolPendingState({
                                sale: posActiveSale,
                                pollCold,
                                allowCounterTap: posProof.allowCounterTap,
                                headline: `⏳ PAYMENT SEEN ON BITCOIN TIMECHAIN (WAITING FOR 1ST BLOCK${codeSuffix})`,
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(hit.amountNahBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block (<button type="button" class="zap-mini-btn" data-copy-text="${esc(hit.txid)}">📋 COPY TxID</button> ${P.timechainTxLinkHtml(hit.txid, "Verify on nahkahmotors.com ↗")}).`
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

    async function launchPosQrSession(isStaticMode = false) {
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        hidePosNotice();
        primeAudioContext();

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
        const launchUrl = activePosStationUrl;
        const launchCold = posColdAddress;

        let snap;
        let freshInfo = null;
        let coldBaseline;
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ STARTING REGISTER QR...";
            const [stateBundle, baselineRes] = await Promise.all([
                P.fetchStateAndFreshInfo({
                    stationUrl: launchUrl,
                    address: launchCold,
                    curStationInfo: posStationInfo,
                    shouldRefreshInfo: false
                }),
                K.snapshotColdAddressBaseline(launchCold)
            ]);
            snap = stateBundle.stSnap;
            freshInfo = stateBundle.freshInfo;
            coldBaseline = baselineRes;
        } catch (err) {
            showPosNotice(`⚠️ Cannot create a live Payment QR while unable to reach <strong>${esc(launchUrl)}</strong> — check your internet connection and try again.`);
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (mySaleSeq !== posSaleSeq || launchUrl !== activePosStationUrl || launchCold !== posColdAddress) return;
        if (!applyFreshPosStationInfo(freshInfo, launchUrl, launchCold, snap, true)) return;

        const livePosProof = await P.verifyPosStateProof({
            stationUrl: launchUrl,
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
            (snap.recent_transfers || []).filter((tx) => tx && K.normLower(tx.recipient_address) === posColdAddress),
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
            recentStaticTapHtmls: [],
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

        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (head) {
            head.textContent = isStaticMode
                ? (`🪧 STATIC COUNTER QR` + (memo ? ` • ${memo}` : " • Buyer enters nahs"))
                : (`💎 ${K.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : ""));
        }
        renderActivePosQrPayload();
        setPosPollStatus("txt-blue", renderPosWaitingStatusHtml(posActiveSale, posColdAddress), true);
        if (qrBox) {
            qrBox.style.display = "block";
            P.scrollElementIntoViewSmooth(qrBox, "start");
        }

        syncScreenWakeLock().catch(() => {});
        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function onMerchantTabActivated() {
        if (!bootCompleted || !K || !P) return;
        if (!posLoadedOnce && !posLoadInFlight && navigator.onLine !== false) {
            loadMerchantPosStation(activePosStationUrl, false);
        } else if (posLoadedOnce && navigator.onLine !== false && !posPollTimer) {
            pollPosCounterState(Boolean(posActiveSale));
        }
    }

    // --- 5. DEEP-LINK & HASH ROUTE INSPECTOR, EVENT DELEGATION & BOOT ---
    function bindTabNavigationSync() {
        document.addEventListener("click", (e) => {
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            const reloadBtn = targetEl.closest("[data-reload-page]");
            if (reloadBtn) {
                e.preventDefault();
                window.location.reload();
                return;
            }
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
            const dec = decodeSafeIncomingNahUri(rawCandidate);
            return { tabId: "", uri: dec.nah_uri, error: "" };
        } catch (err) {
            return { tabId: "", uri: "", error: (err && err.message) || "Invalid #nah: payment link." };
        }
    }

    function handleIncomingRoute(isInitialBoot = false) {
        const route = inspectIncomingRoute(isInitialBoot);

        if (route.tabId) {
            openPayTab(route.tabId, false);
            return route;
        }
        if (route.error) {
            setPendingDeepLinkUri("");
            clearAddressBarDeepLink(true);
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`⚠️ <strong>Invalid Zap / Payment Link:</strong> ${esc(route.error)}`, true);
            return route;
        }
        if (route.uri) {
            ingestIncomingPaymentUri(route.uri, { isInitialBoot, fromBroadcast: false });
        }
        return route;
    }

    function bindEvents() {
        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, (ev) => {
            lastRecvMemo = "";
            recvLiveActive = false;
            stopRecvPolling();
            D.closePocketDrawer(ev);
            syncScreenWakeLock().catch(() => {});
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
            ["[data-retry-deeplink]", (el) => {
                if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return;
                P.touchActivity();
                P.withButtonBusy(el, "⏳ SYNCING...", () => retryPendingDeepLinkNow(), "⚡ OPEN ZAP & SYNC NOW");
            }],
            ["[data-dismiss-deeplink]", () => {
                if (P.isPocketActionBusy()) return;
                setPendingDeepLinkUri("");
                clearAddressBarDeepLink(activeTabId === "tab-pocket");
                P.hidePocketNotice();
            }],
            ["[data-remove-shop]", (el) => {
                if (!P.isPocketActionBusy()) P.removeSavedShop(el.getAttribute("data-remove-shop"));
            }],
            ["[data-switch-station]", (el) => {
                const url = el.getAttribute("data-switch-station");
                if (url) {
                    pendingDeepLinkDeferAuto = false;
                    if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", true);
                    P.connectPocketStation(url, false, true);
                }
            }],
            ["[data-switch-pos-station]", (el) => {
                const posUrl = el.getAttribute("data-switch-pos-station");
                if (posUrl) loadMerchantPosStation(posUrl, true);
            }],
            ["[data-lookup-switch-station]", (el) => {
                const stUrl = el.getAttribute("data-lookup-switch-station");
                const qVal = el.getAttribute("data-lookup-query") || "";
                if (stUrl) {
                    P.withButtonBusy(el, "🔄 LOADING...", async () => {
                        const ok = await loadMerchantPosStation(stUrl, true);
                        if (ok && qVal) await runPosPublicLookup(qVal, true);
                    });
                }
            }],
            ["[data-inspect-query]", (el) => {
                const qVal = el.getAttribute("data-inspect-query");
                if (qVal) {
                    if (activeTabId !== "tab-merchant") openPayTab("tab-merchant", true);
                    runPosPublicLookup(qVal, true);
                }
            }],
            ["[data-open-deposit]", () => D.openDepositDrawer()],
            ["[data-open-recv]", () => openReceiveQrDrawer()],
            ["[data-zap-addr]", (el) => {
                const zapTarget = el.getAttribute("data-zap-addr");
                if (!zapTarget || P.isPocketActionBusy() || D.isDrawerGateInFlight()) return;
                if (P.getUnlockedAccount() && K.isSessionUnlocked() && !P.isColdRegisterUnlocked()) {
                    if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", true);
                    routeDecodedUriOrSend(zapTarget, true).catch(() => {});
                } else {
                    ingestIncomingPaymentUri(zapTarget, { isInitialBoot: false, fromBroadcast: false });
                }
            }],
            ["[data-name-peer]", (el) => P.prefillZapPeerForm(el.getAttribute("data-name-peer"))],
            ["[data-remove-peer]", (el) => {
                if (!P.isPocketActionBusy()) P.removeSavedZapPeer(el.getAttribute("data-remove-peer"));
            }]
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

        window.addEventListener("hashchange", () => { if (bootCompleted) handleIncomingRoute(false); });

        window.addEventListener("pageshow", (e) => {
            if (e.persisted) {
                if (P.getUnlockedAccount() && !K.isSessionUnlocked()) P.lockPocketSession(true);
                else if (!P.getUnlockedAccount()) P.clearSensitiveInputs();
            }
        });

        ["pay-import-chips", "pay-import-suggestions", "pay-import-az-pad"].forEach((id) => {
            const el = byId(id);
            if (!el) return;
            ["copy", "cut", "paste", "drop", "contextmenu"].forEach((evtName) => {
                el.addEventListener(evtName, (ev) => ev.preventDefault());
            });
        });

        window.addEventListener("online", () => {
            if (!bootCompleted) return;
            P.maskImportChips();
            if (!P.getPocketStationInfo()) {
                if (activeTabId === "tab-pocket" || P.getUnlockedAccount()) {
                    P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
                }
            } else if (P.getUnlockedAccount() && !P.isPocketActionBusy()) {
                if (isRecvDrawerAwaitingZaps()) {
                    scheduleRecvPoll(300);
                } else {
                    P.refreshPocketState(false).then((ok) => {
                        if (ok) D.syncActiveDrawer(false);
                    }).catch(() => {});
                }
            }
            if (activeTabId === "tab-merchant" && !document.hidden) {
                onMerchantTabActivated();
            }
        });

        window.addEventListener("offline", () => {
            stopRecvPolling();
            if (isPosSaleAwaitingTaps()) renderPosConnectionWarning();
        });

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                stopCameraStream();
                stopRecvPolling();
                P.maskImportChips();
                P.resetPasswordFields();
                stopPosPolling();
                releaseScreenWakeLock().catch(() => {});
                return;
            }
            if (!bootCompleted) return;
            syncScreenWakeLock().catch(() => {});
            if (posActiveSale && activeTabId === "tab-merchant") pollPosCounterState(true);
            if (activeTabId === "tab-pocket") {
                if (isRecvDrawerAwaitingZaps()) scheduleRecvPoll(300);
                else maybeBackgroundSyncUnlockedPocket(AUTO_SYNC_THROTTLE_MS);
            }
        });

        setInterval(() => {
            if (!bootCompleted || document.hidden || navigator.onLine === false) return;
            P.checkExpiredPreparedLock();
            if (activeTabId === "tab-pocket" && !isRecvDrawerAwaitingZaps()) {
                maybeBackgroundSyncUnlockedPocket(20000);
            }
        }, POCKET_BG_WATCHDOG_MS);

        P.bindPasswordToggleButtons();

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
        bindClick("btn-pocket-recv-qr", openReceiveQrDrawer);
        bindClick("btn-act-scan", openScanDrawer);
        bindClick("btn-act-send", () => D.openSendDrawer("", false, false));
        bindClick("btn-act-deposit", D.openDepositDrawer);
        bindClick("btn-act-withdraw", () => D.openWithdrawDrawer("", "", "", "", false, false));

        P.bindZapPeerFormInputs();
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

        const posLookupInp = byId("pos-lookup-input");
        const posLookupClearBtn = byId("btn-pos-lookup-clear");
        if (posLookupInp) {
            posLookupInp.oninput = () => {
                if (posLookupClearBtn) {
                    posLookupClearBtn.style.display = posLookupInp.value.trim() ? "inline-flex" : "none";
                }
            };
        }
        bindClick("btn-pos-lookup", () => runPosPublicLookup(undefined, false));
        bindClick("btn-pos-lookup-clear", () => clearPosPublicLookup(true));
        P.bindEnterKey(posLookupInp, () => runPosPublicLookup(undefined, false));

        const posAmt = byId("pos-amount-input");
        D.bindNahAmountInput(posAmt, hidePosNotice, false);
        const posMemo = byId("pos-memo-input");
        if (posMemo) posMemo.oninput = hidePosNotice;
        P.bindEnterKey(posAmt, () => launchPosQrSession(false));
        P.bindEnterKey(posMemo, () => launchPosQrSession(false));
    }

    function renderBuildMismatchFallback(detailMsg) {
        const hashKey = String(window.location.hash || "").replace(/^#+/, "").trim().toLowerCase();
        const initialTab = HASH_TO_TAB[hashKey] || "tab-pocket";
        openPayTab(initialTab, false);

        const bannerHtml = `
            <div>🔄 <strong>App Update Ready (v${esc(BUILD_ID)}):</strong> ${esc(detailMsg)}</div>
            <button type="button" data-reload-page="1" class="btn-primary mt-2">
                ↻ RELOAD LATEST VERSION (v${esc(BUILD_ID)})
            </button>
        `;
        ["pocket-status-msg", "pos-status-msg"].forEach((id) => {
            const el = byId(id);
            if (el) {
                el.classList.add("notice-error");
                el.style.display = "block";
                el.innerHTML = bannerHtml;
            }
        });
        const bootCard = byId("pocket-boot-placeholder");
        if (bootCard) bootCard.style.display = "none";
        const regCard = byId("pos-register-card");
        if (regCard) {
            regCard.innerHTML = `<span class="txt-purple fw-700">🔄 Tap RELOAD LATEST VERSION below to finish updating all nah pay v${esc(BUILD_ID)} scripts.</span>`;
        }
    }

    async function bootNahPayApp() {
        bindTabNavigationSync();

        K = window.NahPayKeys || null;
        P = window.NahPayPocket || null;
        D = window.NahPayDrawers || null;
        if (
            !K || typeof K.runSelfTest !== "function" || K.BUILD_ID !== BUILD_ID ||
            !P || P.BUILD_ID !== BUILD_ID ||
            !D || D.BUILD_ID !== BUILD_ID
        ) {
            renderBuildMismatchFallback(
                `Your browser loaded a mix of cached and updated script files — tap below (or hard-refresh with Cmd+Shift+R / Ctrl+F5) to load nah pay v${BUILD_ID} cleanly.`
            );
            return;
        }

        P.setDeepLinkController({
            hasPending: () => Boolean(pendingDeepLinkUri),
            renderNotice: renderPendingDeepLinkNotice,
            maybeConsume: maybeConsumePendingDeepLink,
            onPaymentSettled: handleLocalPaymentSettled
        });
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

        bindEvents();
        P.renderSavedShopsBar();
        P.showPocketEntryOrUnlockScreen();

        try {
            await K.runSelfTest();
        } catch (selfTestErr) {
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`🚨 <strong>Cryptographic Self-Test Halted:</strong> ${esc((selfTestErr && selfTestErr.message) || "Open nah pay over HTTPS.")}`, true);
            return;
        }

        bootCompleted = true;
        initZapHandoffChannel();
        const route = handleIncomingRoute(true);
        if (!route.tabId && !route.uri && !route.error && K.hasStoredVault()) {
            openPayTab("tab-pocket", false);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
