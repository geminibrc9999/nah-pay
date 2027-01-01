// nah-pay-app.js (v6.9.2) — Layer 3D: 4-Tab Router, /p/<id> & #post: Permalink Router, Forum Unlock Return, #nah: Deep-Link Controller, Multi-Tab Sync, Live QR Drawers & Boot Orchestrator

(function () {
    "use strict";

    const BUILD_ID = "6.9.2";
    const APP_VERSION_LABEL = "v6.9.2";
    const RECV_POLL_MS = 2800;
    const RECV_UNSYNCED_INFO_REFRESH_MS = 10000;
    const AUTO_SYNC_THROTTLE_MS = 10000;
    const POCKET_BG_WATCHDOG_MS = 6000;
    const ZAP_ACK_SAFETY_MARGIN_MS = 15000;

    const ZAP_HANDOFF_CHANNEL = "nah_pay_zap_v1";
    const SAVED_SHOPS_STORAGE_KEY = "nah_pay_saved_shops_v1";
    const SAVED_PEERS_STORAGE_KEY = "nah_pay_zap_peers_v1";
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
        "tab-zaps": "#forum",
        "tab-pocket": "#pocket",
        "tab-merchant": "#merchant"
    });

    const HASH_TO_TAB = Object.freeze({
        "why": "tab-intro",
        "intro": "tab-intro",
        "tab-intro": "tab-intro",
        "zaps": "tab-zaps",
        "zap": "tab-zaps",
        "board": "tab-zaps",
        "forum": "tab-zaps",
        "signal": "tab-zaps",
        "tab-zaps": "tab-zaps",
        "pocket": "tab-pocket",
        "wallet": "tab-pocket",
        "faucet": "tab-pocket",
        "tab-pocket": "tab-pocket",
        "merchant": "tab-merchant",
        "pos": "tab-merchant",
        "register": "tab-merchant",
        "inspect": "tab-merchant",
        "tab-merchant": "tab-merchant"
    });

    let K = window.NahPayKeys || null;
    let P = window.NahPayPocket || null;
    let D = window.NahPayDrawers || null;
    let F = window.NahPayForum || null;
    let M = window.NahPayPos || null;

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

    // --- 1. DEEP-LINK, FORUM UNLOCK RETURN, MULTI-TAB HANDOFF, AUDIO/WAKELOCK & QR DRAWER STATE ---
    let pendingDeepLinkUri = "";
    let pendingDeepLinkAcked = false;
    let pendingDeepLinkDeferAuto = false;
    let pendingForumUnlockReturn = null;
    let zapHandoffChannel = null;
    let lastZapHandoffReqId = "";

    let recvQrFormat = "web"; // "web" | "raw"
    let lastRecvMemo = "";
    let recvLiveActive = false;
    let recvPollTimer = null;
    let recvPollInFlight = false;
    let activeMediaStream = null;
    let scanLoopTimer = null;
    let scanSessionSeq = 0;

    let sharedAudioCtx = null;
    let screenWakeLockSentinel = null;

    const isPersonalPocketUnlocked = () => Boolean(
        P && P.getUnlockedAccount() &&
        K && K.isSessionUnlocked() &&
        !P.isColdRegisterUnlocked() &&
        !P.getUnlockedInternalAddressReason()
    );

    const isRecvDrawerAwaitingZaps = () => Boolean(
        recvLiveActive &&
        activeTabId === "tab-pocket" &&
        D && D.getActiveDrawerMode() === "recv" &&
        P && P.getUnlockedAccount() &&
        !P.getUnlockedInternalAddressReason() &&
        K && K.isSessionUnlocked()
    );

    function replaceAppLocationHash(hashStr = "") {
        if (P && typeof P.replaceCleanLocationHash === "function") {
            P.replaceCleanLocationHash(hashStr);
            return;
        }
        try {
            if (window.history && typeof window.history.replaceState === "function") {
                const cleanPath = (K && typeof K.cleanAppPathname === "function")
                    ? K.cleanAppPathname(window.location.pathname || "/", false)
                    : "/";
                window.history.replaceState(null, "", `${cleanPath}${hashStr}`);
            }
        } catch (e) {}
    }

    function requestUnlockFromForum(origin = null) {
        const cleanOrigin = (origin && typeof origin === "object")
            ? {
                hash: String(origin.hash || "#forum"),
                postId: K.normLower(origin.postId),
                commentId: K.normLower(origin.commentId),
                stationUrl: K.tryNormalizeStationUrl(origin.stationUrl || P.getActivePocketStationUrl(), true),
                scrollY: Number.isFinite(origin.scrollY) ? origin.scrollY : 0,
                createdAtMs: Date.now()
            }
            : {
                hash: (F && typeof F.getDesiredForumHash === "function") ? F.getDesiredForumHash() : "#forum",
                postId: "",
                commentId: "",
                stationUrl: P.getActivePocketStationUrl(),
                scrollY: window.scrollY,
                createdAtMs: Date.now()
            };
        pendingForumUnlockReturn = cleanOrigin;
        openPayTab("tab-pocket", true);
        if (window.scrollY > 120) {
            try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (e) { window.scrollTo(0, 0); }
        }
        P.showPocketNotice(
            `🔒 <strong>Unlock Your Saved Pocket:</strong> Enter your password below to return directly to your Forum view <button type="button" class="zap-mini-btn" data-cancel-forum-unlock="1">⬅ BACK TO FORUM</button>`,
            false,
            false
        );
        const pwdInp = byId("pay-unlock-pwd");
        if (pwdInp) {
            setTimeout(() => { try { pwdInp.focus({ preventScroll: true }); } catch (e) {} }, 75);
        }
    }

    function returnToForumOrigin(saved, didUnlock = false) {
        if (!saved || typeof saved !== "object") return;
        P.hidePocketNotice();

        const restoreHash = (saved.hash && /^#(?:post:|forum|zaps|board|signal)/i.test(saved.hash))
            ? saved.hash
            : ((F && typeof F.getDesiredForumHash === "function") ? F.getDesiredForumHash() : "#forum");
        const wantPid = K.normLower(saved.postId);
        const wantCid = K.normLower(saved.commentId);
        const wantSt = K.tryNormalizeStationUrl(saved.stationUrl || P.getActivePocketStationUrl(), true) || P.getActivePocketStationUrl();
        const activeThreadPid = (F && typeof F.getActiveThreadPostId === "function") ? F.getActiveThreadPostId() : "";
        const activeForumSt = (F && typeof F.getEffectiveForumStationUrl === "function")
            ? F.getEffectiveForumStationUrl()
            : P.getActivePocketStationUrl();

        if (wantPid && F && typeof F.openForumThread === "function") {
            if (activeThreadPid !== wantPid || activeForumSt !== wantSt) {
                openPayTab("tab-zaps", false, true);
                if (didUnlock && typeof F.notifyPocketUnlockedReturn === "function") {
                    F.notifyPocketUnlockedReturn();
                }
                F.openForumThread(wantPid, wantCid, true, wantSt).then(() => {
                    if (!wantCid && Number.isFinite(saved.scrollY)) {
                        window.scrollTo(0, Math.max(0, saved.scrollY));
                    }
                }).catch(() => {});
                return;
            }

            openPayTab("tab-zaps", false, true);
            replaceAppLocationHash(restoreHash);
            if (didUnlock && typeof F.notifyPocketUnlockedReturn === "function") {
                F.notifyPocketUnlockedReturn();
            } else if (typeof F.syncFaucetButton === "function") {
                F.syncFaucetButton();
            }
            if (Number.isFinite(saved.scrollY)) {
                window.scrollTo(0, Math.max(0, saved.scrollY));
            }
            return;
        }

        openPayTab("tab-zaps", false, true);
        replaceAppLocationHash(restoreHash);
        if (F && typeof F.onZapsTabActivated === "function") {
            F.onZapsTabActivated();
        }
        if (didUnlock && F && typeof F.notifyPocketUnlockedReturn === "function") {
            F.notifyPocketUnlockedReturn();
        }
        if (Number.isFinite(saved.scrollY)) {
            window.scrollTo(0, Math.max(0, saved.scrollY));
        }
    }

    // --- 2. SHARED AUDIO CHIME & SCREEN WAKELOCK ---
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

    async function releaseScreenWakeLock() {
        const cur = screenWakeLockSentinel;
        screenWakeLockSentinel = null;
        if (cur && typeof cur.release === "function") {
            try { await cur.release(); } catch (e) {}
        }
    }

    const shouldHoldScreenWakeLock = () => Boolean(
        !document.hidden && (
            (activeTabId === "tab-merchant" && M && M.isPosSaleAwaitingTaps()) ||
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

    // --- 3. UNIFIED #nah: DEEP-LINK CONTROLLER, MULTI-TAB HANDOFF & 4-TAB ROUTER ---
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
        replaceAppLocationHash(keepPocketHash ? "#pocket" : "");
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
        return !(
            info.rail === "POCKET_TO_POCKET" &&
            dec.station_url &&
            info.stationUrl &&
            dec.station_url !== info.stationUrl
        );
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
        if (!dec || P.isPocketActionBusy() || D.isDrawerGateInFlight() || !isPersonalPocketUnlocked()) return false;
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
        const scrollPolicy = scrollIntoView ? "always" : "none";
        if (forbiddenErr) {
            setPendingDeepLinkUri("");
            clearAddressBarDeepLink(true);
            P.setNoticeBox("pocket-status-msg", `⚠️ <strong>Invalid Payment Link:</strong> ${esc(forbiddenErr)}`, true, scrollPolicy);
            return;
        }

        const amtTxt = dec.amount_nah_big > 0n ? ` <strong>${K.formatNahInt(dec.amount_nah_big)}</strong>` : "";
        const memoTxt = dec.memo ? ` (<em>${esc(dec.memo)}</em>)` : "";
        const addrFullHtml = `<div class="mono fs-xs fw-700 break-all mt-2">${P.formatAddressHighlight(dec.recipient_address)}</div>`;

        const isRemoteStation = Boolean(!dec.is_local_station && dec.station_url);
        const canSwitchRemote = isRemoteStation && K.canUseStationFromPage(dec.station_url, activeStationUrl);
        const remoteStationNote = isRemoteStation
            ? `<div class="fs-xs txt-blue mt-2">🌐 Station: <strong>${esc(P.formatShopChipLabel(dec.station_url))}</strong></div>`
            : "";
        const switchStationBtn = canSwitchRemote
            ? `<button type="button" class="zap-inline-btn" data-switch-station="${esc(dec.station_url)}">🔄 CONNECT TO ${esc(P.formatShopChipLabel(dec.station_url))}</button>`
            : "";
        const copyAddrBtn = `<button type="button" class="zap-mini-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY WALLET ADDRESS</button>`;
        const dismissBtn = `<button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>`;

        const internalReason = P.getUnlockedInternalAddressReason();
        if (internalReason) {
            P.setNoticeBox(
                "pocket-status-msg",
                `🔑 <strong>Station Key Open:</strong> ${esc(internalReason)}${addrFullHtml}${remoteStationNote}<div class="chip-row">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                true,
                scrollPolicy
            );
            return;
        }

        if (P.isColdRegisterUnlocked()) {
            P.setNoticeBox(
                "pocket-status-msg",
                `❄️ <strong>Shop Register Open:</strong> This payment link${amtTxt}${memoTxt} cannot be paid from the shop's own register address — unlock a personal wallet or copy their address below:${addrFullHtml}${remoteStationNote}<div class="chip-row">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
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
                `⚡ <strong>Payment Link Ready:</strong> Send${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}${gatePauseNote}<div class="chip-row"><button type="button" class="zap-inline-btn" data-retry-deeplink="1">⚡ OPEN PAYMENT</button>${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                false,
                scrollPolicy
            );
            return;
        }

        const crossTabAckHtml = pendingDeepLinkAcked
            ? `<div class="pending-card pending-topup mt-2 mb-0 fw-700 txt-blue">✓ Also loaded in your other open Pocket tab — switch to that tab to pay in 1 tap, or unlock below.</div>`
            : "";

        P.setNoticeBox(
            "pocket-status-msg",
            `⚡ <strong>Payment Link Detected:</strong> Send${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}${crossTabAckHtml}<div class="fs-xs mt-2">Unlock your Pocket (or claim 150,000 free nahs below) to pay in 0.1 second, or copy this wallet address to send <strong>nahs</strong> directly on the Bitcoin timechain:</div><div class="chip-row">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
            false,
            scrollPolicy
        );
    }

    function maybeConsumePendingDeepLink(keepPocketHash = true, forceManual = false) {
        if (!pendingDeepLinkUri) return false;
        if (!forceManual && (pendingDeepLinkDeferAuto || !D.canAutoRouteIncomingZap())) return false;
        if (!isPersonalPocketUnlocked()) return false;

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
        if ((!P.getWalletStateSnap() && !isRemoteCrossStation) || !canOpenDrawerForDecodedUri(dec)) {
            return false;
        }

        const savedUri = pendingDeepLinkUri;
        setPendingDeepLinkUri("");
        P.hidePocketNotice();
        if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", false);

        const restoreOnFail = () => {
            if (!pendingDeepLinkUri) {
                setPendingDeepLinkUri(savedUri, true);
                renderPendingDeepLinkNotice(false);
            }
        };
        routeDecodedUriOrSend(dec, true).then((opened) => {
            if (opened) clearAddressBarDeepLink(keepPocketHash);
            else restoreOnFail();
        }).catch(restoreOnFail);
        return true;
    }

    async function retryPendingDeepLinkNow() {
        if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return false;
        if (!pendingDeepLinkUri || !isPersonalPocketUnlocked()) {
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
        if (!consumed && pendingDeepLinkUri) renderPendingDeepLinkNotice(true);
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
        pendingForumUnlockReturn = null;
        const deferBroadcastAuto = Boolean(fromBroadcast && D.isDrawerActivelyInUse());
        if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", false);

        const canAutoRoute = D.canAutoRouteIncomingZap() && !deferBroadcastAuto;
        const isBusy = P.isPocketActionBusy();
        const hasLocalUnlockedPersonalSession = isPersonalPocketUnlocked();

        setPendingDeepLinkUri(nahUri, deferBroadcastAuto || (!isBusy && !canAutoRoute));
        if (!fromBroadcast && !hasLocalUnlockedPersonalSession) {
            broadcastLockedTabZapUri(nahUri);
        }
        if (navigator.onLine !== false && canAutoRoute && maybeConsumePendingDeepLink(true, false)) {
            return;
        }
        if (hasLocalUnlockedPersonalSession && isBusy && !fromBroadcast) {
            P.showPocketNotice("⏳ Payment link queued — opening automatically once your current payment finishes...", false);
            return;
        }
        renderPendingDeepLinkNotice(!isInitialBoot && !fromBroadcast);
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
                            `✓ <strong>Paid in Your Other Open Tab:</strong> Sent ${amtTxt} to ${P.shortAddress(cleanRecip)}.`,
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
                    !isPersonalPocketUnlocked() ||
                    !K.isSessionReadyForBackgroundHandoff(ZAP_ACK_SAFETY_MARGIN_MS) ||
                    (activeTabId === "tab-merchant" && M && M.isPosSaleAwaitingTaps())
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
        scanSessionSeq++;
        if (scanLoopTimer) { clearTimeout(scanLoopTimer); scanLoopTimer = null; }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

    function closeActiveScanDrawerIfOpen() {
        stopCameraStream();
        if (D && D.getActiveDrawerMode() === "scan" && (!P || !P.isPocketActionBusy())) {
            D.closePocketDrawer(true);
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
            if (ok && isRecvDrawerAwaitingZaps()) await D.syncActiveDrawer(false);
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
            if (ok) {
                D.syncActiveDrawer(false);
                if (activeTabId === "tab-zaps" && F) F.syncFaucetButton();
            }
        }).catch(() => {});
    }

    async function handleManualPocketSync() {
        if (P.isPocketActionBusy()) return;
        P.touchActivity();
        await P.withButtonBusy("btn-pocket-refresh", "↻ SYNCING...", async () => {
            const ok = await P.refreshPocketState(true);
            if (ok) await D.syncActiveDrawer(true);
            await P.refreshZapBoard(false);
            if (F) F.syncFaucetButton();
        }, "↻ SYNC");
    }

    function openPayTab(tabId, updateUrlHash = false, skipAutoLoad = false) {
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
            const desiredHash = (tabId === "tab-zaps" && F && typeof F.getDesiredForumHash === "function")
                ? F.getDesiredForumHash()
                : (TAB_TO_HASH[tabId] || "");
            if (desiredHash) {
                replaceAppLocationHash(desiredHash);
            }
        }

        if (tabId !== "tab-pocket") {
            closeActiveScanDrawerIfOpen();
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

        if (tabId === "tab-zaps" && bootCompleted && F && !skipAutoLoad) {
            F.onZapsTabActivated();
        }

        if (tabId === "tab-merchant") {
            if (bootCompleted && M) M.onMerchantTabActivated(Boolean(skipAutoLoad));
        } else if (M) {
            M.stopPosPolling();
        }
        syncScreenWakeLock().catch(() => {});
    }

    // --- 4. POCKET QR DRAWERS (SCAN QR WITH TAB-SWITCH CAMERA GUARD & LIVE MY ZAP LINK / RECEIVE QR) ---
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
            gateMode: (P.isColdRegisterUnlocked() || P.getUnlockedInternalAddressReason()) ? "send" : ""
        });
        if (!acc) return;

        const body = D.openDrawerShell("scan", "📷 SCAN QR CODE", {
            forceOpen: true,
            onClose: stopCameraStream
        });
        if (!body) return;

        const myScanSeq = ++scanSessionSeq;
        const isScanSessionLive = () => Boolean(
            myScanSeq === scanSessionSeq &&
            D.getActiveDrawerMode() === "scan" &&
            activeTabId === "tab-pocket" &&
            !document.hidden
        );

        const hasDetector = await canUseNativeQrDetector();
        if (!isScanSessionLive()) {
            closeActiveScanDrawerIfOpen();
            return;
        }

        body.innerHTML = `
            ${hasDetector ? `
                <div class="scan-viewport">
                    <video id="scan-video-el" playsinline muted autoplay></video>
                </div>
                <div id="scan-cam-status" class="fs-xs fw-700 txt-blue text-center mb-2">
                    📷 Point camera at a shop or friend's QR code...
                </div>
            ` : `
                <div class="notice-box mt-0">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Phone Camera QR</strong> straight from your phone's Camera app, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div class="input-row">
                <input type="text" id="scan-manual-input" class="sovereign-input flex-1" placeholder="Paste #nah: link or bc1p... wallet address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
                <button type="button" id="btn-scan-paste" class="btn-cream btn-auto">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ CONTINUE &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const stEl = byId("scan-cam-status");

        const go = (rawVal, fromCamera = false) => {
            if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return false;
            const val = String(rawVal !== undefined ? rawVal : ((inp && inp.value) || "")).trim();
            if (!val) {
                if (!fromCamera) {
                    P.showPocketNotice("⚠️ Paste a <span class='inline-code'>#nah:</span> link or <span class='inline-code'>bc1p...</span> wallet address first.", true);
                    if (inp) inp.focus();
                }
                return false;
            }
            try {
                const dec = decodeSafeIncomingNahUri(val);
                stopCameraStream();
                P.hidePocketNotice();
                routeDecodedUriOrSend(dec, true).then((opened) => {
                    if (!opened && D.getActiveDrawerMode() === "scan") D.closePocketDrawer(false);
                }).catch(() => {});
                return true;
            } catch (err) {
                if (fromCamera) {
                    if (stEl) {
                        stEl.className = "fs-xs fw-700 txt-gold text-center mb-2";
                        stEl.textContent = "⚠️ Unrecognized QR code — point camera at a nah pay QR...";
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
                if (!isScanSessionLive()) {
                    stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
                    closeActiveScanDrawerIfOpen();
                    return;
                }
                activeMediaStream = stream;
                const videoEl = byId("scan-video-el");
                if (videoEl) {
                    videoEl.srcObject = stream;
                    await videoEl.play().catch(() => {});
                }
                if (!isScanSessionLive()) {
                    closeActiveScanDrawerIfOpen();
                    return;
                }
                const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
                let lastIgnoredQr = "";
                const tick = async () => {
                    if (!isScanSessionLive() || !activeMediaStream || !videoEl) {
                        stopCameraStream();
                        return;
                    }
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
                    if (isScanSessionLive() && activeMediaStream) scanLoopTimer = setTimeout(tick, 140);
                };
                tick();
            } catch (err) {
                if (isScanSessionLive() && stEl) {
                    stEl.className = "fs-xs fw-700 txt-purple text-center mb-2";
                    stEl.textContent = "Camera permission declined — paste your link below.";
                }
            }
        }
    }

    function openReceiveQrDrawer() {
        if (!P.getUnlockedAccount()) return;
        const internalReason = P.getUnlockedInternalAddressReason();
        if (internalReason) {
            P.showPocketNotice(`🛡️ <strong>Action Paused:</strong> ${esc(internalReason)}`, true, true);
            return;
        }
        const body = D.openDrawerShell("recv", "📲 MY ZAP LINK & QR", {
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
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input flex-1" value="${esc(lastRecvMemo)}" placeholder="Optional note / name">
            </div>
            <div id="recv-amt-warn" class="notice-box notice-error no-print mt-0 mb-2 fs-xs" style="display:none;"></div>
            <div class="text-center">
                <div id="recv-paid-banner" class="pos-banner-paid no-print" style="display:none;"></div>
                <div id="recv-print-headline" class="mono fw-700 mb-1" style="display:none;"></div>
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 PHONE CAMERA &amp; WEB LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ WALLET-ONLY LINK</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner text-left"></div>
                <div class="cta-grid-2">
                    <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
                    <button type="button" id="btn-copy-recv-md" class="btn-cream">📋 COPY 1-TAP ZAP BUTTON</button>
                </div>
                <button type="button" id="btn-print-recv-qr" class="btn-cream mt-2">
                    🖨️ PRINT MY QR CODE
                </button>
            </div>
        `;

        let curDisplayedUri = "";
        let curMarkdownSnippet = "";
        const seenRecvIds = new Set();
        const recentRecvTapHtmls = [];
        const drawerOpenLocalSec = Math.floor(Date.now() / 1000);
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
        }
        const initSnapFresh = Boolean(
            initSnap &&
            initSnap.server_unix_time &&
            P.getLastPocketSyncAt() > 0 &&
            (Date.now() - P.getLastPocketSyncAt()) <= 5000
        );
        const fixedInitFloorTs = initSnapFresh ? Math.max(0, Number(initSnap.server_unix_time) - 1) : -1;

        const checkIncomingRecvTransfers = async () => {
            const curAcc = P.getUnlockedAccount();
            const stInfo = P.getPocketStationInfo();
            const snap = P.getWalletStateSnap();
            if (!curAcc || !stInfo || !snap || !isRecvDrawerAwaitingZaps()) return;

            const myAddr = curAcc.address;
            const stUrl = P.getActivePocketStationUrl();
            const stPkHex = stInfo.station_pubkey_hex;
            const recvServerFloorTs = fixedInitFloorTs >= 0
                ? fixedInitFloorTs
                : Math.max(0, drawerOpenLocalSec + Math.round(Number(P.getServerClockOffsetSec(stUrl) || 0)) - 3);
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
                if (rail === "POCKET_DEPOSIT" || rail === "POCKET_FAUCET" || recipClean !== myAddr || senderClean === myAddr) {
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
                const peerName = P.findSavedPeerHandle(senderClean);
                const senderLabel = peerName
                    ? `${esc(peerName)} (${P.shortAddress(senderClean)})`
                    : P.shortAddress(senderClean);
                const senderActionsHtml = M
                    ? ` ${M.renderPayerActionButtonsHtml(senderClean, stUrl, { allowZap: false, allowInspect: true, onDarkBg: true, stationInfoObj: stInfo })}`
                    : "";
                const isOnChain = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";

                P.prependPaidBannerTap(recentRecvTapHtmls, paidBannerEl, {
                    headline: recvTapCount > 1
                        ? `✅ ZAP #${recvTapCount}: +${K.formatNahInt(amtBig)} RECEIVED!`
                        : `✅ +${K.formatNahInt(amtBig)} RECEIVED!`,
                    matchCode: K.formatReceiptMatchCode(tid),
                    detailHtml: `${isOnChain ? "Bitcoin Timechain Payout" : "Receipt Verified"} • From: ${senderLabel}${senderActionsHtml} • ${esc(P.formatLocalTime(tx.created_at, true))}${P.renderReceiptProofAnchorHtml(stUrl, tid, true)}`
                });
            }
        };

        const computeRecvBounds = () => {
            const stInfo = P.getPocketStationInfo();
            const isColdReg = P.isColdRegisterUnlocked();
            const hasSnap = P.getWalletStateSnap() !== null;
            const bounds = P.getPocketZapFloorBounds(stInfo);
            const curBal = P.getPocketBalanceBig();
            const atCapacity = Boolean(!isColdReg && hasSnap && curBal === 0n && P.isStationAtPocketCapacity(stInfo));
            const minWdBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 1n);
            const minAllowedBig = atCapacity
                ? minWdBig
                : ((!isColdReg && hasSnap && curBal === 0n) ? bounds.openFloorBig : bounds.minTapBig);
            const maxAllowedBig = atCapacity ? K.MAX_NAH_SUPPLY : bounds.maxPayBig;
            return {
                isColdReg, hasSnap, curBal, atCapacity,
                floorBig: bounds.openFloorBig,
                minTapBig: bounds.minTapBig,
                maxPayBig: bounds.maxPayBig,
                minKeepOpenZapBig: bounds.minKeepOpenZapBig,
                minFirstZapReadyBig: bounds.minFirstZapReadyBig,
                minAllowedBig,
                maxAllowedBig
            };
        };

        const render = () => {
            const curAcc = P.getUnlockedAccount();
            if (!curAcc) return;
            const rawAmtStr = String((aInp && aInp.value) || "").trim();
            const cleanMemo = K.truncateUtf8Str((mInp && mInp.value) || "", 40);
            const amtBig = rawAmtStr ? K.parseStrictNahAmount(rawAmtStr) : 0n;
            const { isColdReg, hasSnap, curBal, atCapacity, minAllowedBig, maxAllowedBig } = computeRecvBounds();

            if (rawAmtStr && (!amtBig || amtBig < minAllowedBig || amtBig > maxAllowedBig)) {
                const isBelowMin = !amtBig || amtBig < minAllowedBig;
                const chipHtml = minAllowedBig <= maxAllowedBig
                    ? D.renderSetAmountChipHtml(isBelowMin ? minAllowedBig : maxAllowedBig)
                    : "";
                const reasonTxt = isBelowMin
                    ? (atCapacity
                        ? `This Station has reached its Pocket limit, so a Bitcoin timechain link needs at least <strong>${K.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`
                        : ((!isColdReg && hasSnap && curBal === 0n)
                            ? `Your Pocket balance is 0 nahs right now, so a first incoming zap needs at least <strong>${K.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`
                            : `Minimum zap on this Station is <strong>${K.formatNahInt(minAllowedBig)}</strong> (or leave the amount blank).`))
                    : (atCapacity
                        ? `Amount cannot exceed total supply (<strong>${K.formatNahInt(maxAllowedBig)}</strong>).`
                        : `Maximum single zap on this Station is <strong>${K.formatNahInt(maxAllowedBig)}</strong>.`);

                P.setNoticeBox(warnEl, `⚠️ ${reasonTxt}${chipHtml}`, true);
                D.bindSetAmountChips(warnEl, aInp, render);
                curDisplayedUri = "";
                curMarkdownSnippet = "";
                P.hideAndClearElements(headEl);
                [cpBtn, mdBtn, prBtn].forEach((b) => { if (b) b.disabled = true; });
                if (qrSlot) {
                    delete qrSlot.dataset.qrPayload;
                    qrSlot.innerHTML = `<div class="fs-xs fw-700 txt-purple text-center">Enter at least ${K.formatNahInt(minAllowedBig)} (or leave the amount blank) to show your QR.</div>`;
                }
                if (uriBox) uriBox.textContent = "Adjust the optional nahs amount above to create your link...";
                return;
            }

            P.setNoticeBox(warnEl, "");
            [cpBtn, mdBtn, prBtn].forEach((b) => { if (b) b.disabled = false; });

            if (headEl) {
                if ((amtBig && amtBig > 0n) || cleanMemo) {
                    const amtLabel = (amtBig && amtBig > 0n) ? `⚡ ZAP ${K.formatNahInt(amtBig)}` : "⚡ ZAP nahs";
                    headEl.style.display = "block";
                    headEl.textContent = cleanMemo ? `${amtLabel} • ${cleanMemo}` : amtLabel;
                } else {
                    P.hideAndClearElements(headEl);
                }
            }

            const rawNahUri = K.encodeNahPaymentUri({
                recipientAddress: curAcc.address,
                amountNah: amtBig ? amtBig : 0n,
                stationUrl: P.getActivePocketStationUrl(),
                preferredRail: atCapacity ? "TIMECHAIN" : "",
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
                rawCopyLabel: "⚡ COPY WALLET LINK"
            });
        };

        const syncRecvZeroHint = () => {
            if (!hintEl) return;
            const { isColdReg, hasSnap, curBal, atCapacity, floorBig, minTapBig, maxPayBig, minKeepOpenZapBig, minFirstZapReadyBig } = computeRecvBounds();

            if (isColdReg) {
                P.setNoticeBox(
                    hintEl,
                    `❄️ <strong>Shop Register QR:</strong> This address is this Station's shop register — incoming taps start at <strong>${K.formatNahInt(minTapBig)}</strong> (open <strong>🏪 MERCHANT</strong> for live counter sound &amp; receipt tracking).`,
                    false
                );
                return;
            }

            if (atCapacity) {
                P.setNoticeBox(
                    hintEl,
                    `⚠️ <strong>Station Pocket Limit Reached:</strong> This Station cannot open new Pockets right now — your link below routes payments straight to your wallet on the Bitcoin timechain.`,
                    true
                );
                return;
            }

            if (hasSnap && curBal === 0n && floorBig > 1n) {
                const rawRoomBig = floorBig >= 100000n
                    ? ((floorBig * 5n) / 2n)
                    : (floorBig + (minTapBig * 100n > floorBig ? minTapBig * 100n : floorBig));
                const chips = D.buildZeroPocketOpenChips({
                    openFloorBig: floorBig,
                    zapReadyBig: minFirstZapReadyBig,
                    maxCapBig: maxPayBig,
                    roomBig: rawRoomBig <= maxPayBig ? rawRoomBig : minFirstZapReadyBig,
                    zapReadyLabel: "READY TO ZAP",
                    useShortPrefix: true
                });

                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>First Incoming Zap:</strong> Because your Pocket balance is <strong>0 nahs</strong>, your first incoming zap needs to be at least <strong>${K.formatNahInt(floorBig)}</strong> to open this Pocket (or <strong>${K.formatNahInt(minFirstZapReadyBig)}+</strong> so you can send zaps right away):${D.renderSetAmountChipsRowHtml(chips)}`,
                    false
                );
                D.bindSetAmountChips(hintEl, aInp, render);
                return;
            }

            if (hasSnap && curBal > 0n && curBal < minKeepOpenZapBig) {
                const shortfall = minKeepOpenZapBig - curBal;
                const reqPreset = shortfall > minTapBig ? shortfall : minTapBig;
                P.setNoticeBox(
                    hintEl,
                    `💡 <strong>Minimum Balance to Send Zaps:</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong> — receive at least <strong>+${K.formatNahInt(reqPreset)}</strong> more to reach <strong>${K.formatNahInt(minKeepOpenZapBig)}</strong> so you can send zaps:${D.renderSetAmountChipsRowHtml([{ amtBig: reqPreset, customLabel: `⚡ REQUEST +${K.formatNahInt(reqPreset)}` }])}`,
                    false
                );
                D.bindSetAmountChips(hintEl, aInp, render);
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

        P.bindQrStageControls({
            webBtnId: "btn-recv-mode-web",
            rawBtnId: "btn-recv-mode-raw",
            copyBtnId: "btn-copy-recv-uri",
            printBtnId: "btn-print-recv-qr",
            setFormat: (fmt) => { recvQrFormat = fmt; render(); },
            getFormat: () => recvQrFormat,
            getPayload: () => curDisplayedUri,
            rawCopiedLabel: "✓ WALLET LINK COPIED!",
            webCopiedLabel: "✓ ZAP LINK COPIED!",
            touchOnPrint: true
        });
        D.bindNahAmountInput(aInp, render);
        if (mInp) {
            mInp.oninput = () => {
                P.touchActivity();
                lastRecvMemo = K.truncateUtf8Str(mInp.value || "", 40);
                render();
            };
        }
        if (mdBtn) {
            mdBtn.onclick = () => {
                if (curMarkdownSnippet) P.copyTextWithFeedback(curMarkdownSnippet, mdBtn, "✓ ZAP BUTTON COPIED!");
            };
        }

        syncRecvZeroHint();
        render();
        syncScreenWakeLock().catch(() => {});
        scheduleRecvPoll(initSnapFresh ? RECV_POLL_MS : 400);
    }

    // --- 5. /p/<id> & #post: PERMALINK ROUTER, #nah: DEEP-LINK INSPECTOR, GLOBAL DELEGATION & BOOT ---
    function bindTabNavigationSync() {
        document.addEventListener("click", (e) => {
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            if (targetEl.closest("[data-reload-page]")) {
                e.preventDefault();
                window.location.reload();
                return;
            }
            const tabTrigger = targetEl.closest("[data-open-tab]");
            if (!tabTrigger) return;
            e.preventDefault();
            const targetTab = tabTrigger.getAttribute("data-open-tab");
            if (!targetTab) return;
            pendingForumUnlockReturn = null;
            if (tabTrigger.classList.contains("tab-btn")) {
                if (
                    bootCompleted &&
                    targetTab === "tab-zaps" &&
                    activeTabId === "tab-zaps" &&
                    F &&
                    typeof F.onActiveForumTabRetapped === "function"
                ) {
                    F.onActiveForumTabRetapped();
                    if (!pendingDeepLinkUri) {
                        const desiredHash = typeof F.getDesiredForumHash === "function" ? F.getDesiredForumHash() : "#forum";
                        replaceAppLocationHash(desiredHash);
                    }
                    return;
                }
                openPayTab(targetTab, true);
            } else {
                const changingTab = targetTab !== activeTabId;
                setTimeout(() => {
                    openPayTab(targetTab, true);
                    if (changingTab && window.scrollY > 120) {
                        try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (err) { window.scrollTo(0, 0); }
                    }
                }, 65);
            }
        });
    }

    function inspectIncomingRoute(allowQueryFallback = false) {
        let rawCandidate = "";
        let isExplicitPayment = false;
        const curStation = P ? P.getActivePocketStationUrl() : "";

        try {
            const rawHash = String(window.location.hash || "");
            if (rawHash.length > 1) {
                const forumRoute = F ? F.parseForumHashRoute(rawHash, curStation) : null;
                if (forumRoute) {
                    return { tabId: "tab-zaps", forumRoute, fromPathRoute: false, uri: "", error: "" };
                }
                const hashBody = rawHash.replace(/^#+/, "").trim();
                const tabMatch = HASH_TO_TAB[hashBody.toLowerCase()];
                if (tabMatch) return { tabId: tabMatch, forumRoute: null, fromPathRoute: false, uri: "", error: "" };
                if (PAYMENT_HASH_PREFIX_RE.test(hashBody)) {
                    rawCandidate = K.unwrapNahPaymentInput(rawHash) || hashBody;
                    isExplicitPayment = true;
                }
            }
            if (!isExplicitPayment && allowQueryFallback) {
                if (F && typeof F.parseForumPathRoute === "function") {
                    const pathRoute = F.parseForumPathRoute(window.location.pathname || "/", window.location.search || "", "");
                    if (pathRoute) {
                        let resolvedRoute = pathRoute;
                        const sp = new URLSearchParams(window.location.search || "");
                        const rawStParam = String(sp.get("station") || "").trim();
                        if (rawStParam && typeof F.parseForumHashRoute === "function") {
                            const synthHash = `#post:${pathRoute.postId}${pathRoute.commentId ? ":" + pathRoute.commentId : ""}@${encodeURIComponent(rawStParam)}`;
                            const checked = F.parseForumHashRoute(synthHash, curStation);
                            if (checked) resolvedRoute = checked;
                        }
                        return { tabId: "tab-zaps", forumRoute: resolvedRoute, fromPathRoute: true, uri: "", error: "" };
                    }
                }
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
            return { tabId: "", forumRoute: null, fromPathRoute: false, uri: "", error: "" };
        }

        if (!isExplicitPayment) return { tabId: "", forumRoute: null, fromPathRoute: false, uri: "", error: "" };
        if (!rawCandidate) {
            return { tabId: "", forumRoute: null, fromPathRoute: false, uri: "", error: "Payment link is empty — ask the sender for a valid #nah: link." };
        }
        try {
            return { tabId: "", forumRoute: null, fromPathRoute: false, uri: decodeSafeIncomingNahUri(rawCandidate).nah_uri, error: "" };
        } catch (err) {
            return { tabId: "", forumRoute: null, fromPathRoute: false, uri: "", error: (err && err.message) || "Invalid #nah: payment link." };
        }
    }

    function handleIncomingRoute(isInitialBoot = false) {
        const route = inspectIncomingRoute(isInitialBoot);
        if (route.forumRoute && F) {
            pendingForumUnlockReturn = null;
            const fr = route.forumRoute;
            if (fr.stationBlocked) {
                replaceAppLocationHash("#forum");
                openPayTab("tab-zaps", false, false);
                if (P) {
                    P.setNoticeBox(
                        "signal-board-notice",
                        "⚠️ <strong>Blocked Unsafe Forum Link:</strong> That link pointed to an invalid or private/localhost Station address.",
                        true,
                        "always"
                    );
                }
                return route;
            }
            if (route.fromPathRoute && typeof F.buildForumHash === "function") {
                replaceAppLocationHash(F.buildForumHash(fr.postId, fr.commentId, fr.stationUrl));
            }
            openPayTab("tab-zaps", false, true);
            F.openForumThread(fr.postId, fr.commentId, Boolean(route.fromPathRoute), fr.stationUrl);
            return route;
        }
        if (route.tabId) {
            if (!isInitialBoot && route.tabId === "tab-zaps" && F && F.getActiveThreadPostId()) {
                F.closeForumThread(false);
            }
            openPayTab(route.tabId, false);
            return route;
        }
        if (route.error) {
            pendingForumUnlockReturn = null;
            setPendingDeepLinkUri("");
            clearAddressBarDeepLink(true);
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`⚠️ <strong>Invalid Payment Link:</strong> ${esc(route.error)}`, true);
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
        window.addEventListener(P.EVT_POCKET_UNLOCKED, (ev) => {
            const saved = pendingForumUnlockReturn;
            pendingForumUnlockReturn = null;
            if (!saved) return;
            if (pendingDeepLinkUri || (ev && ev.detail && ev.detail.hasPendingDeepLink)) return;
            if ((Date.now() - Number(saved.createdAtMs || 0)) > K.SESSION_IDLE_MS) return;
            if (!isPersonalPocketUnlocked()) return;
            returnToForumOrigin(saved, true);
        });

        window.addEventListener("storage", (e) => {
            if (!bootCompleted || !K || !P) return;
            if (e && e.storageArea && e.storageArea !== window.localStorage) return;
            const changedKey = e ? e.key : null;
            if (!changedKey || changedKey === K.POCKET_VAULT_STORAGE_KEY) {
                P.syncExternalVaultStorageChange();
            }
            if (!changedKey || changedKey === SAVED_SHOPS_STORAGE_KEY) {
                P.loadSavedShopsFromStorage();
                P.renderSavedShopsBar();
            }
            if (!changedKey || changedKey === SAVED_PEERS_STORAGE_KEY) {
                P.loadSavedZapPeersFromStorage();
            }
        });

        const DATA_ACTION_HANDLERS = [
            ["[data-copy-text]", (el) => P.copyTextWithFeedback(el.getAttribute("data-copy-text") || "", el, "✓ COPIED!")],
            ["[data-copy-box]", (el) => {
                const box = byId(el.getAttribute("data-copy-box") || "");
                if (box) P.copyTextWithFeedback(box.textContent || "", el, el.getAttribute("data-copied-label") || "✓ COPIED!");
            }],
            ["[data-cancel-forum-unlock]", () => {
                const saved = pendingForumUnlockReturn;
                pendingForumUnlockReturn = null;
                if (saved) returnToForumOrigin(saved, false);
                else openPayTab("tab-zaps", true);
            }],
            ["[data-open-ephemeral-save]", () => {
                if (P.isPocketActionBusy()) return;
                P.touchActivity();
                pendingForumUnlockReturn = null;
                if (activeTabId !== "tab-pocket") openPayTab("tab-pocket", true);
                P.openEphemeralSaveForm();
            }],
            ["[data-retry-deeplink]", (el) => {
                if (P.isPocketActionBusy() || D.isDrawerGateInFlight()) return;
                P.touchActivity();
                P.withButtonBusy(el, "⏳ OPENING...", () => retryPendingDeepLinkNow(), "⚡ OPEN PAYMENT");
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
            ["[data-open-deposit]", () => D.openDepositDrawer()],
            ["[data-open-recv]", () => openReceiveQrDrawer()],
            ["[data-zap-addr]", (el) => {
                const zapTarget = el.getAttribute("data-zap-addr");
                if (!zapTarget || P.isPocketActionBusy() || D.isDrawerGateInFlight()) return;
                pendingForumUnlockReturn = null;
                if (isPersonalPocketUnlocked()) {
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
            if (F && F.handleDelegatedClick(targetEl)) {
                e.preventDefault();
                return;
            }
            if (M && M.handleDelegatedClick(targetEl)) {
                e.preventDefault();
                return;
            }
            for (const [selector, handler] of DATA_ACTION_HANDLERS) {
                const hit = targetEl.closest(selector);
                if (hit) {
                    e.preventDefault();
                    handler(hit);
                    return;
                }
            }
        });

        ["pointerdown", "keydown"].forEach((evType) => {
            document.addEventListener(evType, () => {
                if (activeTabId !== "tab-pocket" && activeTabId !== "tab-zaps") return;
                const now = Date.now();
                if ((now - lastGestureTouchMs) > 5000) {
                    lastGestureTouchMs = now;
                    P.touchActivity();
                }
            }, { passive: true });
        });

        window.addEventListener("hashchange", () => { if (bootCompleted) handleIncomingRoute(false); });

        window.addEventListener("pageshow", (e) => {
            if (!e.persisted) return;
            if (
                !K.isSessionUnlocked() &&
                !K.hasStoredVault() &&
                typeof K.hasEphemeralStarterSession === "function" &&
                K.hasEphemeralStarterSession()
            ) {
                K.restoreEphemeralTaprootSession().then((restored) => {
                    if (restored && restored.account && restored.account.address) {
                        P.restoreUnlockedEphemeralPocket(restored.account);
                        if (F) F.syncFaucetButton();
                    } else if (P.getUnlockedAccount()) {
                        P.lockPocketSession(true);
                    }
                }).catch(() => {
                    if (P.getUnlockedAccount()) P.lockPocketSession(true);
                });
                return;
            }
            if (P.getUnlockedAccount() && !K.isSessionUnlocked()) P.lockPocketSession(true);
            else if (!P.getUnlockedAccount()) P.clearSensitiveInputs();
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
            if (activeTabId === "tab-zaps" && !document.hidden && F) F.onZapsTabActivated();
            if (activeTabId === "tab-merchant" && !document.hidden && M) M.onMerchantTabActivated();
        });

        window.addEventListener("offline", () => {
            stopRecvPolling();
            if (M && M.isPosSaleAwaitingTaps()) M.renderPosConnectionWarning();
        });

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                closeActiveScanDrawerIfOpen();
                stopRecvPolling();
                P.maskImportChips();
                P.resetPasswordFields();
                if (M) M.stopPosPolling();
                releaseScreenWakeLock().catch(() => {});
                return;
            }
            if (!bootCompleted) return;
            if (P.getUnlockedAccount() && !K.isSessionUnlocked()) {
                P.lockPocketSession(true);
            }
            syncScreenWakeLock().catch(() => {});
            if (activeTabId === "tab-merchant" && M && M.hasActivePosSale()) M.pollPosCounterState(true);
            if (activeTabId === "tab-zaps" && F) F.onZapsTabActivated();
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

        P.ensureImportSecurityGuardsBound();
        P.bindPasswordToggleButtons();

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        bindClick("btn-instant-test-pocket", () => P.handleInstantTestPocketAndClaim("btn-instant-test-pocket"));
        bindClick("btn-pocket-claim-faucet", () => P.handleClaimStarterFaucet("btn-pocket-claim-faucet"));
        bindClick("btn-pocket-connect", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        bindClick("btn-open-pocket-import", P.openImportScreen);
        bindClick("btn-cancel-pocket-import", () => { P.clearImportPadState(); P.showPocketEntryOrUnlockScreen(); });
        bindClick("btn-pay-undo-word", P.undoImportWord);
        bindClick("btn-pay-clear-words", P.clearAllImportWords);
        bindClick("btn-pay-finalize-import", P.handleFinalizeImport);
        bindClick("btn-pay-unlock", P.handleUnlockPocket);
        bindClick("btn-pay-reset-vault", () => {
            pendingForumUnlockReturn = null;
            P.wipePocketPrompt();
        });

        P.bindEnterKey("pocket-station-input", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        P.bindEnterKey("pay-unlock-pwd", P.handleUnlockPocket);

        ["pay-import-pwd1", "pay-import-pwd2"].forEach((id) => {
            const inp = byId(id);
            if (inp) {
                inp.onfocus = P.maskImportChips;
                inp.oninput = P.updatePasswordMeter;
            }
        });
        P.bindEnterKey("pay-import-pwd2", P.handleFinalizeImport);

        bindClick("btn-pocket-backup-words", P.toggleSavedVaultBackupBar);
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
        bindClick("btn-board-checkin", D.handleBoardCheckIn);
    }

    function renderBuildMismatchFallback(detailMsg) {
        const hashKey = String(window.location.hash || "").replace(/^#+/, "").trim().toLowerCase();
        const fallbackTab = /^post:/i.test(hashKey) ? "tab-zaps" : (HASH_TO_TAB[hashKey] || "tab-pocket");
        openPayTab(fallbackTab, false);

        const bannerHtml = `
            <div>🔄 <strong>App Update Ready (${esc(APP_VERSION_LABEL)}):</strong> ${esc(detailMsg)}</div>
            <button type="button" data-reload-page="1" class="btn-primary mt-2">
                ↻ RELOAD LATEST VERSION (${esc(APP_VERSION_LABEL)})
            </button>
        `;
        ["pocket-status-msg", "pos-status-msg", "signal-board-notice"].forEach((id) => {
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
            regCard.innerHTML = `<span class="txt-purple fw-700">🔄 Tap RELOAD LATEST VERSION below to finish updating all nah pay ${esc(APP_VERSION_LABEL)} scripts.</span>`;
        }
    }

    async function bootNahPayApp() {
        bindTabNavigationSync();

        K = window.NahPayKeys || null;
        P = window.NahPayPocket || null;
        D = window.NahPayDrawers || null;
        F = window.NahPayForum || null;
        M = window.NahPayPos || null;
        if (
            !K || typeof K.runSelfTest !== "function" || K.BUILD_ID !== BUILD_ID || K.CORE_BUILD_ID !== BUILD_ID ||
            !P || P.BUILD_ID !== BUILD_ID ||
            !D || D.BUILD_ID !== BUILD_ID ||
            !F || F.BUILD_ID !== BUILD_ID ||
            !M || M.BUILD_ID !== BUILD_ID
        ) {
            renderBuildMismatchFallback(
                `Your browser loaded a mix of cached and updated files — tap below (or hard-refresh with Cmd+Shift+R / Ctrl+F5) to load nah pay ${APP_VERSION_LABEL} cleanly.`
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

        const savedPocketSt = P.readStorageStr(P.POCKET_STATION_KEY);
        if (savedPocketSt) {
            try {
                const candSt = K.coerceStationInputUrl(savedPocketSt, true);
                if (K.canUseStationFromPage(candSt)) {
                    P.setActivePocketStationUrl(candSt);
                }
            } catch (e) {}
        }

        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = P.getActivePocketStationUrl();

        const appBridge = Object.freeze({
            getActiveTabId: () => activeTabId,
            openPayTab: (tabId, updateHash = false, skipAutoLoad = false) => openPayTab(tabId, updateHash, skipAutoLoad),
            requestUnlockFromForum: (origin = null) => requestUnlockFromForum(origin),
            isPersonalPocketUnlocked,
            primeAudioContext,
            playSuccessChime,
            syncScreenWakeLock: () => { syncScreenWakeLock().catch(() => {}); }
        });

        F.init(appBridge);
        M.init(appBridge);
        bindEvents();
        P.renderSavedShopsBar();

        try {
            await K.runSelfTest();
        } catch (selfTestErr) {
            P.showPocketEntryOrUnlockScreen();
            openPayTab("tab-pocket", false);
            P.showPocketNotice(`🚨 <strong>Wallet Security Check Failed:</strong> ${esc((selfTestErr && selfTestErr.message) || "Open nah pay over HTTPS.")}`, true);
            return;
        }

        let restoredStarter = false;
        if (!K.hasStoredVault() && typeof K.hasEphemeralStarterSession === "function" && K.hasEphemeralStarterSession()) {
            try {
                const restored = await K.restoreEphemeralTaprootSession();
                if (restored && restored.account && restored.account.address) {
                    restoredStarter = Boolean(P.restoreUnlockedEphemeralPocket(restored.account));
                    if (restoredStarter) F.syncFaucetButton();
                }
            } catch (e) {
                restoredStarter = false;
            }
        }
        if (!restoredStarter) {
            P.showPocketEntryOrUnlockScreen();
        }

        bootCompleted = true;
        initZapHandoffChannel();
        const route = handleIncomingRoute(true);
        if (!route.tabId && !route.forumRoute && !route.uri && !route.error && (K.hasStoredVault() || P.getUnlockedAccount())) {
            openPayTab("tab-pocket", false);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
