// nah-pay-pos.js (v6.9.0) — Layer 3C: Keyless Shop Counter Register, Live QR Stage & Public bc1p / Receipt Inspector

(function () {
    "use strict";

    const BUILD_ID = "6.8";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    const D = window.NahPayDrawers;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P || !D) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js, nah-pay-pocket.js & nah-pay-drawers.js) must load before nah-pay-pos.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");
    K.assertBuildVersion(D, "nah-pay-drawers.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-pos.js");

    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const POS_UNSYNCED_INFO_REFRESH_MS = 10000;
    const POS_TIMECHAIN_POLL_STRIDE = 5;
    const POS_MAX_TIMECHAIN_HITS_PER_POLL = 3;
    const FORUM_ITEM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;

    const byId = P.byId;
    const esc = P.esc;

    let appBridge = null;

    // --- 1. KEYLESS SHOP REGISTER & PUBLIC INSPECTOR STATE (0 WALLET KEYS ON COUNTER TABLET) ---
    let activePosStationUrl = P.DEFAULT_STATION_URL;
    let posStationInfo = null;
    let posUrlBinding = null;
    let posReserveHealth = null;
    let posColdAddress = "";
    let lastPosInfoFetchedAt = 0;
    let posQrFormat = "web"; // "web" | "raw"
    let posActiveSale = null;
    let posPollTimer = null;
    let posPollInFlight = false;
    let posLoadInFlight = false;
    let posConnectSeq = 0;
    let posSaleSeq = 0;
    let posRecentRenderSeq = 0;
    let posLookupSeq = 0;
    let lookupReturnOrigin = null; // { tabId: "tab-pocket" | "tab-zaps", scrollY: number, hash: string }
    let posLoadedOnce = false;

    const posKnownReceiptsByStation = new Map();
    const posKnownForumRefsByStation = new Map();
    const posCommentQuoteCache = new Map();

    const getActiveTabId = () => (appBridge && typeof appBridge.getActiveTabId === "function")
        ? appBridge.getActiveTabId()
        : "tab-merchant";

    const switchTab = (tabId, updateHash = true, skipAutoLoad = false) => {
        if (appBridge && typeof appBridge.openPayTab === "function") {
            appBridge.openPayTab(tabId, updateHash, skipAutoLoad);
        }
    };

    const isPersonalUnlocked = () => Boolean(
        appBridge && typeof appBridge.isPersonalPocketUnlocked === "function"
            ? appBridge.isPersonalPocketUnlocked()
            : (P.getUnlockedAccount() && K.isSessionUnlocked() && !P.isColdRegisterUnlocked() && !P.getUnlockedInternalAddressReason())
    );

    const primeAudio = () => {
        if (appBridge && typeof appBridge.primeAudioContext === "function") appBridge.primeAudioContext();
    };

    const playChime = () => {
        if (appBridge && typeof appBridge.playSuccessChime === "function") appBridge.playSuccessChime();
    };

    const syncWakeLock = () => {
        if (appBridge && typeof appBridge.syncScreenWakeLock === "function") {
            appBridge.syncScreenWakeLock();
        }
    };

    const isPosSaleAwaitingTaps = (sale = posActiveSale) => Boolean(sale && (sale.isStatic || !sale.paid));

    function isLoopbackPageOrSession() {
        let pageOrigin = "";
        try { pageOrigin = String(window.location.origin || ""); } catch (e) {}
        return Boolean(
            K.isLoopbackStationUrl(pageOrigin) ||
            K.isLoopbackStationUrl(activePosStationUrl) ||
            K.isLoopbackStationUrl(P.getActivePocketStationUrl())
        );
    }

    function canSwitchPosStation(targetUrl) {
        const norm = K.tryNormalizeStationUrl(targetUrl, true);
        if (!norm) return false;
        return !K.isLoopbackStationUrl(norm) || isLoopbackPageOrSession();
    }

    function assertAllowedPosStationUrl(normUrl) {
        if (K.isLoopbackStationUrl(normUrl) && !isLoopbackPageOrSession()) {
            throw new Error("Localhost Station addresses are disabled on the public web app.");
        }
        return normUrl;
    }

    // --- 2. FORUM REFERENCE LINKS, COMMENT QUOTE RESOLVER, RECEIPT CACHE & PAYER ACTION BUTTONS ---
    function sanitizeForumRef(rawRef) {
        if (!rawRef || typeof rawRef !== "object") return null;
        const pid = K.normLower(rawRef.post_id);
        if (!FORUM_ITEM_ID_RE.test(pid)) return null;
        const rawCid = K.normLower(rawRef.comment_id);
        const cid = (rawCid && FORUM_ITEM_ID_RE.test(rawCid)) ? rawCid : "";
        const postTitle = K.truncateUtf8Str(rawRef.post_title || pid, 48);
        return { post_id: pid, comment_id: cid, post_title: postTitle };
    }

    function buildForumRefAttrs(ref, stationUrl = activePosStationUrl) {
        const normSt = K.tryNormalizeStationUrl(stationUrl, true);
        const stSuffix = (normSt && normSt !== P.DEFAULT_STATION_URL) ? `@${encodeURIComponent(normSt)}` : "";
        const hrefHash = `#post:${ref.post_id}${ref.comment_id ? ":" + ref.comment_id : ""}${stSuffix}`;
        const cmtAttr = ref.comment_id ? ` data-signal-focus-comment="${esc(ref.comment_id)}"` : "";
        const stAttr = normSt ? ` data-signal-station="${esc(normSt)}"` : "";
        return { hrefHash, cmtAttr, stAttr };
    }

    function renderForumRefLinkHtml(rawRef, stationUrl = activePosStationUrl) {
        const ref = sanitizeForumRef(rawRef);
        if (!ref) return "";
        const { hrefHash, cmtAttr, stAttr } = buildForumRefAttrs(ref, stationUrl);
        return `<a href="${esc(hrefHash)}" class="signal-rich-link" data-signal-open-thread="${esc(ref.post_id)}"${cmtAttr}${stAttr} title="Open in Forum">${esc(ref.post_title)}</a>`;
    }

    function renderForumJumpBtnHtml(rawRef, stationUrl = activePosStationUrl) {
        const ref = sanitizeForumRef(rawRef);
        if (!ref) return "";
        const { hrefHash, cmtAttr, stAttr } = buildForumRefAttrs(ref, stationUrl);
        const label = ref.comment_id ? "💬 View" : "⚡ View";
        const title = ref.comment_id ? "Open comment in Forum" : "Open topic in Forum";
        return `<a href="${esc(hrefHash)}" class="zap-mini-btn" data-signal-open-thread="${esc(ref.post_id)}"${cmtAttr}${stAttr} title="${esc(title)}">${esc(label)}</a>`;
    }

    async function resolveInspectedForumComment(stationUrl, forumRef) {
        const ref = sanitizeForumRef(forumRef);
        if (!ref || !ref.comment_id) return null;

        const F = window.NahPayForum;
        if (F && typeof F.findCachedComment === "function") {
            const cached = F.findCachedComment(stationUrl, ref.post_id, ref.comment_id);
            if (cached && cached.body_md) {
                return {
                    author_tag: K.truncateUtf8Str(cached.author_tag || "@anon", 28) || "@anon",
                    body_md: String(cached.body_md || ""),
                    postTitle: ""
                };
            }
        }

        const normSt = K.tryNormalizeStationUrl(stationUrl, true);
        if (!normSt) return null;
        const cacheKey = `${normSt}|${ref.post_id}|${ref.comment_id}`;
        if (posCommentQuoteCache.has(cacheKey)) {
            return posCommentQuoteCache.get(cacheKey) || null;
        }

        const data = await P.fetchStationJson(
            normSt,
            `/station/v1/board/post/${encodeURIComponent(ref.post_id)}?limit=500&comment_offset=0`,
            5000
        ).catch(() => null);
        const comments = (data && Array.isArray(data.comments)) ? data.comments : [];
        const fetchedPostTitle = (data && data.post && data.post.title)
            ? K.truncateUtf8Str(data.post.title, 48)
            : "";
        if (comments.length > 0 && F && typeof F.cacheThreadComments === "function") {
            F.cacheThreadComments(normSt, ref.post_id, comments);
        }

        let hit = null;
        for (const c of comments) {
            const cid = K.normLower(c && c.comment_id);
            if (!FORUM_ITEM_ID_RE.test(cid)) continue;
            const entry = {
                author_tag: K.truncateUtf8Str((c && c.author_tag) || "@anon", 28) || "@anon",
                body_md: String((c && c.body_md) || ""),
                postTitle: fetchedPostTitle
            };
            K.putBoundedLru(posCommentQuoteCache, `${normSt}|${ref.post_id}|${cid}`, entry, 256);
            if (cid === ref.comment_id) hit = entry;
        }
        return hit;
    }

    function canZapCustomerFromRegister(cleanCustomerAddr = "", stationInfoObj = posStationInfo) {
        if (cleanCustomerAddr && K.getForbiddenRecipientReason(cleanCustomerAddr, stationInfoObj)) {
            return false;
        }
        const acc = P.getUnlockedAccount();
        if (acc && K.isSessionUnlocked()) {
            return isPersonalUnlocked() && (!cleanCustomerAddr || acc.address !== cleanCustomerAddr);
        }
        return Boolean(K.hasStoredVault());
    }

    function renderPayerActionButtonsHtml(
        rawAddr,
        stationUrl = activePosStationUrl,
        { allowZap = true, allowInspect = false, onDarkBg = false, stationInfoObj = posStationInfo } = {}
    ) {
        const clean = K.normLower(rawAddr);
        if (!K.isValidP2trAddress(clean)) return "";
        const stAttr = stationUrl ? ` data-inspect-station="${esc(stationUrl)}"` : "";
        const inspectHtml = allowInspect
            ? `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(clean)}"${stAttr} title="Inspect this wallet on this Station">🔎 Inspect</button>`
            : "";
        const copyHtml = `<button type="button" class="zap-mini-btn" data-copy-text="${esc(clean)}" title="Copy wallet address">📋 Copy</button>`;
        const parts = [];
        if (allowZap && clean !== posColdAddress && canZapCustomerFromRegister(clean, stationInfoObj)) {
            const zapUri = K.encodeNahPaymentUri({
                recipientAddress: clean,
                stationUrl: stationUrl || activePosStationUrl,
                memo: P.findSavedPeerHandle(clean)
            });
            const zapCls = onDarkBg ? "zap-mini-btn" : "zap-inline-btn";
            parts.push(`<button type="button" class="${zapCls}" data-zap-addr="${esc(zapUri)}" title="Zap this wallet">⚡ ZAP</button>`);
        }
        if (inspectHtml) parts.push(inspectHtml);
        parts.push(copyHtml);
        return parts.join(" ");
    }

    function rememberKnownStationReceipts(stationUrl, txList, forumRefs = null) {
        if (!stationUrl) return;
        if (Array.isArray(txList) && txList.length > 0) {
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
        if (forumRefs && typeof forumRefs === "object") {
            let refBucket = posKnownForumRefsByStation.get(stationUrl);
            if (!refBucket) {
                refBucket = new Map();
                K.putBoundedLru(posKnownForumRefsByStation, stationUrl, refBucket, 8);
            }
            for (const [rawTid, rawRef] of Object.entries(forumRefs)) {
                const tid = K.normLower(rawTid);
                const cleanRef = sanitizeForumRef(rawRef);
                if (K.isHexStr(tid, 32) && cleanRef) {
                    K.putBoundedLru(refBucket, tid, cleanRef, 256);
                }
            }
        }
    }

    function findKnownForumRef(stationUrl, transferId) {
        const cleanTid = K.normLower(transferId);
        if (!stationUrl || !K.isHexStr(cleanTid, 32)) return null;
        const refBucket = posKnownForumRefsByStation.get(stationUrl);
        if (refBucket && refBucket.has(cleanTid)) {
            return refBucket.get(cleanTid) || null;
        }
        if (P.getActivePocketStationUrl() === stationUrl) {
            const snap = P.getWalletStateSnap();
            const rawRef = snap && snap.forum_refs && snap.forum_refs[cleanTid];
            const cleanRef = sanitizeForumRef(rawRef);
            if (cleanRef) return cleanRef;
        }
        return null;
    }

    function findKnownReceiptIdsByPrefix(stationUrl, prefixHex, filterAddress = "") {
        const cleanPrefix = K.normLower(prefixHex);
        const cleanFilter = K.normLower(filterAddress);
        if (!cleanPrefix) return [];

        const matchesTx = (tx) => {
            const tid = K.normLower(tx && tx.transfer_id);
            if (!K.isHexStr(tid, 32) || !tid.startsWith(cleanPrefix)) return "";
            if (cleanFilter) {
                const s = K.normLower(tx.sender_address);
                const r = K.normLower(tx.recipient_address);
                if (s !== cleanFilter && r !== cleanFilter) return "";
            }
            return tid;
        };

        const hits = new Set();
        const bucket = posKnownReceiptsByStation.get(stationUrl);
        if (bucket) {
            for (const tx of bucket.values()) {
                const hitTid = matchesTx(tx);
                if (hitTid) hits.add(hitTid);
            }
        }
        if (P.getActivePocketStationUrl() === stationUrl) {
            const snap = P.getWalletStateSnap();
            for (const tx of ((snap && snap.recent_transfers) || [])) {
                const hitTid = matchesTx(tx);
                if (hitTid) hits.add(hitTid);
            }
        }
        return Array.from(hits);
    }

    // --- 3. POS REGISTER CONNECTION, COUNTER POLLING & QR SESSION ---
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

    function setPosPollStatus(toneClass, textContent) {
        const pollSt = byId("pos-poll-status");
        if (!pollSt) return;
        pollSt.className = `pos-hide-print fs-sm fw-700 ${toneClass || "txt-blue"} mt-2 mb-2`;
        pollSt.textContent = textContent;
    }

    function renderPosWaitingStatusText(sale) {
        if (sale && !sale.isStatic && (sale.mempoolSeenTxid || sale.verifiedExitCounts.size > 0)) {
            return "⏳ Payment seen on the Bitcoin timechain (waiting for 1st block confirmation)...";
        }
        return (sale && sale.isStatic)
            ? "🟢 Static Counter QR live — waiting for taps..."
            : "⏳ Waiting for customer tap...";
    }

    function showPosMempoolPendingState({
        sale,
        allowCounterTap = true,
        headline,
        bodyHtml,
        preserveExistingSingleBanner = false
    }) {
        const memBanner = byId("pos-mempool-banner");
        if (memBanner && (sale.isStatic || !preserveExistingSingleBanner || !sale.mempoolSeenTxid)) {
            memBanner.style.display = "block";
            P.setHtmlIfChanged(memBanner, `<div class="mono fs-xs fw-700 txt-gold mb-1">${esc(headline)}</div><div class="fs-xs txt-white">${bodyHtml}</div>`);
        }
        if (!sale.isStatic && allowCounterTap) {
            setPosPollStatus("txt-gold", renderPosWaitingStatusText(sale));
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

    function renderPosRegisterCard() {
        const card = byId("pos-register-card");
        const amtInp = byId("pos-amount-input");
        if (!card || !posStationInfo || !posColdAddress) return;

        const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const feePpm = Number((posStationInfo.fee_schedule && posStationInfo.fee_schedule.send_fee_ppm) ?? posStationInfo.send_fee_ppm ?? 1);
        if (amtInp) amtInp.placeholder = `e.g. 250,000 (min ${K.formatNahInt(minTr)})`;

        const desc = P.describeStationStatus({
            currentUrl: activePosStationUrl,
            stationInfo: posStationInfo,
            urlBind: posUrlBinding,
            health: posReserveHealth,
            switchAttr: "data-switch-pos-station",
            switchLabel: "LOAD VERIFIED STATION ADDRESS"
        });

        const vaultAddr = K.normLower(posStationInfo.vault_address);
        const vaultLineHtml = vaultAddr
            ? `
                <div class="inspect-row">
                    <span class="inspect-key">Hot Vault</span>
                    <span class="inspect-val mono fs-xs break-all">${P.formatAddressHighlight(vaultAddr)}</span>
                    <span class="inspect-actions">
                        <button type="button" class="zap-mini-btn" data-inspect-query="${esc(vaultAddr)}" data-inspect-station="${esc(activePosStationUrl)}">🔎 Inspect</button>
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(vaultAddr)}">📋 Copy</button>
                    </span>
                </div>
            `
            : "";

        P.setHtmlIfChanged(card, `
            <div class="mb-1">${desc.posHeadHtml}</div>
            ${desc.fixBtnHtml}
            <div class="inspect-table">
                <div class="inspect-row">
                    <span class="inspect-key">Cold Wallet</span>
                    <span class="inspect-val mono fs-xs break-all">${P.formatAddressHighlight(posColdAddress)}</span>
                    <span class="inspect-actions">
                        <button type="button" class="zap-mini-btn" data-inspect-query="${esc(posColdAddress)}" data-inspect-station="${esc(activePosStationUrl)}">🔎 Inspect</button>
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(posColdAddress)}">📋 Copy</button>
                    </span>
                </div>
                ${vaultLineHtml}
                <div class="inspect-row">
                    <span class="inspect-key">Counter Policy</span>
                    <span class="inspect-val fs-xs">Min sale: <strong>${K.formatNahInt(minTr)}</strong></span>
                    <span class="inspect-actions mono fs-xs txt-muted">Fee: ${esc(P.formatFeeRatePlain(feePpm))}</span>
                </div>
            </div>
        `);
    }

    function teardownActivePosSaleDom({ clearInputs = false } = {}) {
        posSaleSeq++;
        stopPosPolling();
        posActiveSale = null;
        syncWakeLock();
        P.hideAndClearElements("pos-paid-banner", "pos-mempool-banner");
        const qrBox = byId("pos-qr-display-box");
        if (qrBox) qrBox.style.display = "none";
        if (clearInputs) {
            ["pos-amount-input", "pos-memo-input"].forEach((id) => {
                const el = byId(id);
                if (el) el.value = "";
            });
        }
    }

    function clearPosSale() {
        hidePosNotice();
        teardownActivePosSaleDom({ clearInputs: true });
    }

    function clearPosPublicLookup(clearInput = true) {
        posLookupSeq++;
        lookupReturnOrigin = null;
        P.resetReceiptListExpansion("pos-lookup-tx-list");
        const inp = byId("pos-lookup-input");
        const clearBtn = byId("btn-pos-lookup-clear");
        if (clearInput && inp) inp.value = "";
        if (clearBtn) clearBtn.style.display = (inp && inp.value.trim()) ? "inline-flex" : "none";
        P.hideAndClearElements("pos-lookup-result");
    }

    function resetPosOnIdentityChange(cardMsgHtml, noticeHtml) {
        teardownActivePosSaleDom({ clearInputs: false });
        clearPosPublicLookup(false);
        clearPosStationState();
        P.setHtmlIfChanged("pos-register-card", cardMsgHtml);
        showPosNotice(noticeHtml);
    }

    function applyFreshPosStationInfo(
        freshInfo,
        freshUrlBind,
        stationUrl,
        expectedColdAddr,
        stateSnap = null,
        expectColdRegisterSnap = false
    ) {
        if (P.hasStationIdentityChanged(posStationInfo, freshInfo) || P.hasStationIdentityChanged(posStationInfo, stateSnap)) {
            resetPosOnIdentityChange(
                `<span class="txt-purple fw-700">🚨 Station signing key or Vault address changed — tap LOAD REGISTER above to verify.</span>`,
                "🚨 <strong>Security Alert:</strong> This Station's signing key or Hot Vault address changed — tap <strong>LOAD REGISTER</strong> above and re-check your Cold Wallet address before ringing up sales."
            );
            return false;
        }
        const coldChangedMsg = [
            `<span class="txt-purple fw-700">⚠️ Station Cold Wallet address changed — tap LOAD REGISTER above to refresh.</span>`,
            "⚠️ This Station's Cold Wallet address was updated on the server — tap <strong>LOAD REGISTER</strong> above before ringing up the next sale."
        ];
        if (freshInfo) {
            if (expectedColdAddr && P.getStationColdAddress(freshInfo) !== expectedColdAddr) {
                resetPosOnIdentityChange(coldChangedMsg[0], coldChangedMsg[1]);
                return false;
            }
            posStationInfo = freshInfo;
            posUrlBinding = freshUrlBind || K.inspectStationUrlBinding(stationUrl, freshInfo.public_url);
            lastPosInfoFetchedAt = Date.now();
        }
        if (expectColdRegisterSnap && stateSnap && stateSnap.is_cold_register === false) {
            resetPosOnIdentityChange(coldChangedMsg[0], coldChangedMsg[1]);
            return false;
        }
        return true;
    }

    async function fetchAndApplyPosAddressState({
        address,
        expectColdRegister = true,
        shouldRefreshInfo = false,
        nonBlockingVaultRefresh = true,
        updatePosHealth = false,
        isStaleFn = null
    }) {
        const stationUrl = activePosStationUrl;
        const expectedCold = posColdAddress;
        const reqStartMs = Date.now();
        const isStale = () => (
            !posStationInfo ||
            stationUrl !== activePosStationUrl ||
            expectedCold !== posColdAddress ||
            (typeof isStaleFn === "function" && isStaleFn())
        );

        const { stSnap, freshInfo, freshUrlBind, infoRootCheck } = await P.fetchStateAndFreshInfo({
            stationUrl,
            address,
            curStationInfo: posStationInfo,
            shouldRefreshInfo,
            requestStartedAtMs: reqStartMs
        });
        if (isStale()) return null;
        if (!applyFreshPosStationInfo(freshInfo, freshUrlBind, stationUrl, expectedCold, stSnap, expectColdRegister)) {
            return null;
        }

        const isColdReg = Boolean(stSnap.is_cold_register === true || address === posColdAddress);
        const balBig = (expectColdRegister || isColdReg) ? 0n : P.getPocketBalanceBig(stSnap);
        const verRes = await P.verifyWalletStateSnapshot({
            stationUrl,
            stationInfo: posStationInfo,
            urlBind: posUrlBinding,
            address,
            stateSnap: stSnap,
            expectedLiabilityBig: balBig,
            infoRootCheck,
            requestStartedAtMs: reqStartMs,
            forceVaultRefresh: false,
            nonBlockingVaultRefresh
        });
        if (isStale()) return null;

        if (updatePosHealth) {
            posReserveHealth = verRes.health;
            renderPosRegisterCard();
        }
        const allowCounterTap = Boolean(
            (!posUrlBinding || posUrlBinding.ok) &&
            verRes.health.proofsOk &&
            !verRes.health.confirmedDeficit &&
            posStationInfo.indexer_synced !== false
        );
        return {
            stSnap,
            isColdReg,
            balBig,
            vaultStatus: verRes.vaultStatus,
            health: verRes.health,
            allowCounterTap,
            reason: verRes.health.reason
        };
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
        playChime();

        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");

        if (sale.isStatic) {
            if (clearStaticMempool) {
                sale.mempoolSeenTxid = "";
                if (memBanner) memBanner.style.display = "none";
            }
            if (!Array.isArray(sale.recentStaticTapHtmls)) sale.recentStaticTapHtmls = [];
            P.prependPaidBannerTap(sale.recentStaticTapHtmls, banner, {
                headline: `✅ TAP #${sale.tapCount}: +${amtStr} ${verb}${headlineSuffix}!`,
                matchCode,
                detailHtml
            });
            setPosPollStatus("txt-blue", "🟢 Static Counter QR live — ready for next tap...");
            return;
        }

        sale.paid = true;
        syncWakeLock();
        if (memBanner) memBanner.style.display = "none";
        if (banner) {
            banner.style.display = "block";
            banner.innerHTML = P.renderPaidBannerItemHtml({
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

    function resumePosPollIfSaleActive() {
        if (posActiveSale && getActiveTabId() === "tab-merchant" && !document.hidden) {
            posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
        }
    }

    async function loadMerchantPosStation(rawUrl, forceVaultRefresh = false, preserveLookup = false) {
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const loadBtn = byId("btn-pos-connect");
        const prevUrl = activePosStationUrl;
        const hadExistingRegister = Boolean(posStationInfo && posColdAddress);
        stopPosPolling();
        hidePosNotice();

        let normUrl;
        try {
            normUrl = assertAllowedPosStationUrl(
                K.coerceStationInputUrl(rawUrl || (inp && inp.value) || P.DEFAULT_STATION_URL, true)
            );
        } catch (err) {
            if (hadExistingRegister) {
                if (inp) inp.value = prevUrl;
                renderPosRegisterCard();
                showPosNotice(`⚠️ ${esc(err.message)}`);
                resumePosPollIfSaleActive();
            } else {
                P.setHtmlIfChanged(card, `<span class="txt-purple fw-700">⚠️ ${esc(err.message)}</span>`);
            }
            return false;
        }

        const myPosConnSeq = ++posConnectSeq;
        const reqStartedAtMs = Date.now();
        const stationChanged = normUrl !== prevUrl;
        posLoadInFlight = true;
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading shop register & checking live 1-for-1 reserve backing...";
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

            if (stationChanged) {
                if (posActiveSale) clearPosSale();
                P.resetReceiptListExpansion("pos-recent-list");
                if (!preserveLookup) clearPosPublicLookup(false);
            }

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posUrlBinding = bundle.urlBind;
            posReserveHealth = health;
            posColdAddress = coldAddr;
            lastPosInfoFetchedAt = Date.now();
            posLoadedOnce = true;
            P.maybePersistVerifiedStation(P.POS_STATION_KEY, normUrl, bundle.urlBind, health);

            renderPosRegisterCard();
            await pollPosCounterState(Boolean(posActiveSale));
            return true;
        } catch (err) {
            if (myPosConnSeq !== posConnectSeq) return false;
            const errMsg = (err && err.message) || "Could not load shop register";
            if (hadExistingRegister && stationChanged) {
                if (inp) inp.value = prevUrl;
                renderPosRegisterCard();
                showPosNotice(`❌ Could not load <strong>${esc(P.formatShopChipLabel(normUrl))}</strong> (${esc(errMsg)}) — kept <strong>${esc(P.formatShopChipLabel(prevUrl))}</strong> loaded.`);
                resumePosPollIfSaleActive();
            } else {
                clearPosStationState();
                P.setHtmlIfChanged(card, `<span class="txt-purple fw-700">❌ ${esc(errMsg)}</span>`);
            }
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

    async function renderPosRecentReceipts(
        incomingList,
        stationPubkeyHex,
        stationUrl = activePosStationUrl,
        coldAddr = posColdAddress,
        forumRefs = null
    ) {
        const topSlice = Array.isArray(incomingList) ? incomingList.slice(0, 50) : [];
        rememberKnownStationReceipts(stationUrl, topSlice, forumRefs);
        const myRenderSeq = ++posRecentRenderSeq;
        await P.renderVerifiedReceiptList({
            containerEl: byId("pos-recent-list"),
            txList: topSlice,
            limit: 12,
            maxLimit: 50,
            stationPubkeyHex,
            stationUrl,
            emptyHtml: `No payments recorded yet for ${P.shortAddress(coldAddr)}.`,
            includeSeconds: true,
            isStaleFn: () => (myRenderSeq !== posRecentRenderSeq || stationUrl !== activePosStationUrl),
            describeTxFn: (tx) => {
                const railUpper = String(tx.rail || "").trim().toUpperCase();
                const isInstantPocket = railUpper === "POCKET_TO_POCKET";
                const senderClean = K.normLower(tx && tx.sender_address);
                const savedName = P.findSavedPeerHandle(senderClean);
                const senderLabel = savedName
                    ? `${esc(savedName)} (${P.shortAddress(senderClean)})`
                    : P.shortAddress(senderClean);
                const payerBtns = renderPayerActionButtonsHtml(senderClean, stationUrl, { allowZap: true, allowInspect: true, onDarkBg: false });
                const tidLow = K.normLower(tx && tx.transfer_id);
                const fRef = sanitizeForumRef((forumRefs && tidLow && forumRefs[tidLow]) || findKnownForumRef(stationUrl, tidLow));
                const forumAnchorHtml = fRef ? renderForumRefLinkHtml(fRef, stationUrl) : "";
                const opFeeBig = K.nahBig(tx && tx.operator_fee_nah);
                const stSatsBig = K.nahBig(tx && tx.station_fee_sats);
                const feeColHtml = opFeeBig > 0n
                    ? esc(K.formatNahInt(opFeeBig))
                    : (stSatsBig > 0n ? esc(`${K.formatSatsInt(stSatsBig)} exit`) : "0 nahs");
                const badgeHtml = isInstantPocket
                    ? (fRef
                        ? ` <span class="txt-blue fs-xs fw-700">${fRef.comment_id ? "💬 FORUM COMMENT" : "⚡ FORUM POST"}</span>`
                        : ` <span class="txt-blue fs-xs fw-700">⚡ INSTANT</span>`)
                    : `<span class="rail-badge-tc">⛓️ TIMECHAIN</span>`;
                const forumSubLine = forumAnchorHtml
                    ? `<div class="fs-xs mt-1">⚡ "${forumAnchorHtml}"</div>`
                    : "";
                return {
                    sign: "+",
                    amountClass: isInstantPocket ? "txt-blue" : "txt-gold",
                    badgeHtml,
                    subHtml: `<span class="txt-muted">From: ${senderLabel}</span>${forumSubLine}${payerBtns ? `<div class="btn-row mt-1">${payerBtns}</div>` : ""}`,
                    feeColHtml,
                    extraActionsHtml: isInstantPocket ? "" : P.timechainAddrLinkHtml(coldAddr, "⛓️ Explorer ↗", "zap-mini-btn")
                };
            }
        });
    }

    // --- 4. PUBLIC bc1p & RECEIPT INSPECTOR (WITH RESOLVED COMMENT QUOTE & BACK-TO-FORUM RESTORE) ---
    function describeRailLabel(rawRail, isColdTarget = false, forumRef = null) {
        const rail = String(rawRail || "").trim().toUpperCase();
        if (rail === "POCKET_FAUCET") return "🎁 Free Starter Gift (1-for-1 Backed)";
        if (rail === "POCKET_DEPOSIT") return "📥 Top-Up Added from Bitcoin Timechain (3+ Blocks)";
        if (rail === "POCKET_WITHDRAW") return "📤 Withdrawn to Bitcoin Timechain (Fee Paid in sats)";
        if (rail === "SPONSORED_WITHDRAW") return "⚡ Withdrawn to Bitcoin Timechain (Fee Paid in nahs)";
        if (rail === "POCKET_TO_POCKET") {
            if (forumRef) {
                const isComment = typeof forumRef === "object" && Boolean(forumRef.comment_id);
                return isColdTarget
                    ? (isComment ? "💬 Forum Comment" : "⚡ Forum Post")
                    : "⚡ Forum Zap";
            }
            return isColdTarget
                ? "🏪 Instant Counter Checkout"
                : "⚡ Instant Pocket-to-Pocket Zap";
        }
        return rail || "UNKNOWN";
    }

    function renderInspectRowsHtml(rows) {
        return `<div class="inspect-table">${(rows || []).filter(Boolean).map((r) => `
            <div class="inspect-row">
                <span class="inspect-key">${esc(r.key)}</span>
                <div class="inspect-val">${r.valHtml}</div>
                <div class="inspect-actions">${r.actionsHtml || ""}</div>
            </div>
        `).join("")}</div>`;
    }

    async function ensurePosStationLoadedForLookup(preferredStationUrl = "", forceVaultRefresh = false) {
        const stInp = byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        if (preferredStationUrl) {
            wantUrl = assertAllowedPosStationUrl(K.coerceStationInputUrl(preferredStationUrl, true));
        } else if (stInp && stInp.value.trim()) {
            wantUrl = assertAllowedPosStationUrl(K.coerceStationInputUrl(stInp.value, true));
        }
        if (forceVaultRefresh || !posStationInfo || !posColdAddress || wantUrl !== activePosStationUrl) {
            const ok = await loadMerchantPosStation(wantUrl, Boolean(forceVaultRefresh), true);
            if (!ok || !posStationInfo) {
                throw new Error(`Could not load Station ${P.formatShopChipLabel(wantUrl)} — check the Station web address above and retry.`);
            }
        }
        return { stationUrl: activePosStationUrl, stationInfo: posStationInfo };
    }

    function renderLookupRemoteStationBannerHtml(remoteStationUrl, rawQuery) {
        if (!remoteStationUrl || remoteStationUrl === activePosStationUrl) return "";
        if (!canSwitchPosStation(remoteStationUrl)) return "";
        const hostLbl = P.formatShopChipLabel(remoteStationUrl);
        return `
            <div class="notice-box mt-2 mb-2 fs-xs">
                🌐 Pasted link references Station <strong>${esc(hostLbl)}</strong> (currently inspecting <strong>${esc(P.formatShopChipLabel(activePosStationUrl))}</strong>).
                <div class="chip-row">
                    <button type="button" class="zap-inline-btn" data-lookup-switch-station="${esc(remoteStationUrl)}" data-lookup-query="${esc(rawQuery)}">
                        🔄 LOAD ${esc(hostLbl)} &amp; INSPECT
                    </button>
                </div>
            </div>
        `;
    }

    function renderLookupDarkCard({ prefixHtml = "", title, monoSubHtml, bodyHtml, copyText, copyLabel, extraActionsHtml = "" }) {
        return `
            ${prefixHtml}
            <div class="card-dark mt-2 mb-0 fs-xs">
                <div class="txt-gold fw-700 mb-1">${esc(title)}</div>
                <div class="mono break-all txt-white mb-2">${monoSubHtml}</div>
                ${bodyHtml}
                <div class="btn-row mt-2">
                    <button type="button" class="zap-mini-btn" data-copy-text="${esc(copyText)}">${esc(copyLabel)}</button>
                    ${extraActionsHtml}
                </div>
            </div>
        `;
    }

    async function primeStationReceiptsForAddress(stationUrl, address) {
        const cleanA = K.normLower(address);
        if (!cleanA || !K.isValidP2trAddress(cleanA)) return;
        const snap = await P.fetchStationJson(stationUrl, `/station/v1/state/${encodeURIComponent(cleanA)}`, 9500).catch(() => null);
        if (snap && typeof snap === "object") {
            rememberKnownStationReceipts(stationUrl, snap.recent_transfers, snap.forum_refs || null);
        }
    }

    function openInspectFromTab(queryVal, stationHint = "") {
        const q = String(queryVal || "").trim();
        if (!q) return;
        const curTab = getActiveTabId();
        let origin = null;
        if (curTab === "tab-pocket" || curTab === "tab-zaps") {
            const F = window.NahPayForum;
            const forumHash = (curTab === "tab-zaps" && F && typeof F.getDesiredForumHash === "function")
                ? F.getDesiredForumHash()
                : "";
            origin = {
                tabId: curTab,
                scrollY: window.scrollY,
                hash: forumHash || String(window.location.hash || "")
            };
        }
        if (curTab !== "tab-merchant") {
            switchTab("tab-merchant", true, true);
        }
        runPosPublicLookup(q, {
            scrollResult: true,
            preferredStationUrl: stationHint,
            returnOrigin: origin,
            keepReturnOrigin: curTab === "tab-merchant"
        });
    }

    function handleReturnToInspectOrigin() {
        const saved = lookupReturnOrigin;
        lookupReturnOrigin = null;
        if (!saved || !saved.tabId) return;

        if (saved.tabId === "tab-zaps") {
            const F = window.NahPayForum;
            const restoreHash = (saved.hash && /^#(?:post:|forum|zaps|board|signal)/i.test(saved.hash))
                ? saved.hash
                : ((F && typeof F.getDesiredForumHash === "function") ? F.getDesiredForumHash() : "#forum");
            const route = (F && typeof F.parseForumHashRoute === "function")
                ? F.parseForumHashRoute(restoreHash, P.getActivePocketStationUrl())
                : null;
            const activeThreadPid = (F && typeof F.getActiveThreadPostId === "function")
                ? F.getActiveThreadPostId()
                : "";
            if (route && !route.stationBlocked && F && typeof F.openForumThread === "function" && activeThreadPid !== route.postId) {
                switchTab("tab-zaps", false, true);
                F.openForumThread(route.postId, route.commentId, true, route.stationUrl).then(() => {
                    if (!route.commentId && Number.isFinite(saved.scrollY)) {
                        window.scrollTo(0, Math.max(0, saved.scrollY));
                    }
                }).catch(() => {});
                return;
            }
            switchTab("tab-zaps", false);
            try {
                if (window.history && typeof window.history.replaceState === "function") {
                    const cleanPath = String(window.location.pathname || "/").replace(/\/(?:station\/v1\/)?p\/[^/]+\/?$/i, "/");
                    const normPath = cleanPath.startsWith("/") ? cleanPath : ("/" + cleanPath);
                    window.history.replaceState(null, "", `${normPath}${restoreHash}`);
                }
            } catch (e) {}
        } else {
            switchTab(saved.tabId, true);
        }

        if (Number.isFinite(saved.scrollY)) {
            window.scrollTo(0, Math.max(0, saved.scrollY));
        }
    }

    async function runPosPublicLookup(overrideRawQuery = undefined, {
        scrollResult = false,
        preferredStationUrl = "",
        forceVaultRefresh = false,
        returnOrigin = null,
        keepReturnOrigin = false
    } = {}) {
        const inp = byId("pos-lookup-input");
        const btn = byId("btn-pos-lookup");
        const clearBtn = byId("btn-pos-lookup-clear");
        const resEl = byId("pos-lookup-result");
        if (!resEl) return;

        if (returnOrigin && returnOrigin.tabId) {
            lookupReturnOrigin = returnOrigin;
        } else if (!keepReturnOrigin) {
            lookupReturnOrigin = null;
        }

        const renderBackOriginHtml = () => {
            if (!lookupReturnOrigin || !lookupReturnOrigin.tabId) return "";
            const backLabel = lookupReturnOrigin.tabId === "tab-zaps"
                ? "⬅ BACK TO FORUM"
                : "⬅ BACK TO POCKET";
            return `<div class="mt-2 mb-1"><button type="button" class="btn-cream btn-compact" data-pos-back-origin="1">${esc(backLabel)}</button></div>`;
        };
        const setLookupResultHtml = (innerHtml) => {
            P.setHtmlIfChanged(resEl, renderBackOriginHtml() + innerHtml);
        };

        if (overrideRawQuery !== undefined && inp) {
            inp.value = String(overrideRawQuery || "").trim();
        }
        const rawQuery = String((inp && inp.value) || "").trim();
        if (clearBtn) clearBtn.style.display = rawQuery ? "inline-flex" : "none";

        if (!rawQuery) {
            resEl.style.display = "block";
            setLookupResultHtml(P.renderErrorNoticeHtml("Paste a bc1p... address, #nah: link, #XXX-XXX Receipt Code, or 32-character Receipt ID to inspect."));
            if (inp) inp.focus();
            return;
        }

        const myLookupSeq = ++posLookupSeq;
        P.resetReceiptListExpansion("pos-lookup-tx-list");
        resEl.style.display = "block";
        setLookupResultHtml(`<div class="fs-xs fw-700 txt-blue mt-2">🔎 Checking Station receipt &amp; 1-for-1 reserve backing...</div>`);
        if (scrollResult) P.scrollElementIntoViewSmooth(resEl, "nearest");

        await P.withButtonBusy(btn, "CHECKING...", async () => {
            try {
                let parsed = K.parsePublicLookupQuery(rawQuery, activePosStationUrl, true);

                if (parsed.kind === "txid") {
                    if (myLookupSeq !== posLookupSeq) return;
                    setLookupResultHtml(renderLookupDarkCard({
                        title: "⛓️ 64-Character Bitcoin Timechain Transaction ID",
                        monoSubHtml: esc(parsed.txid),
                        bodyHtml: `<div>Station Receipt IDs are 32 hexadecimal characters — copy this 64-character Bitcoin timechain TxID to check it on the explorer below.</div>`,
                        copyText: parsed.txid,
                        copyLabel: "📋 COPY TxID",
                        extraActionsHtml: P.timechainTxLinkHtml(parsed.txid, "⛓️ Verify on nahkahmotors.com ↗", "zap-mini-btn")
                    }));
                    return;
                }

                if (parsed.kind === "l1_address") {
                    if (myLookupSeq !== posLookupSeq) return;
                    setLookupResultHtml(renderLookupDarkCard({
                        title: "⛓️ Bitcoin Timechain Wallet Address",
                        monoSubHtml: esc(parsed.address),
                        bodyHtml: `<div>Station Pockets use Bitcoin (<span class="inline-code">bc1p...</span>) addresses — copy this <span class="inline-code">bc1q</span>, <span class="inline-code">1...</span>, or <span class="inline-code">3...</span> address to check direct Bitcoin timechain holdings on the explorer below.</div>`,
                        copyText: parsed.address,
                        copyLabel: "📋 COPY ADDRESS",
                        extraActionsHtml: P.timechainAddrLinkHtml(parsed.address, "⛓️ Verify on nahkahmotors.com ↗", "zap-mini-btn")
                    }));
                    return;
                }

                const lookupStationHint = preferredStationUrl || (parsed.kind === "receipt" ? parsed.stationUrl : "");
                const { stationUrl, stationInfo } = await ensurePosStationLoadedForLookup(lookupStationHint, forceVaultRefresh);
                if (myLookupSeq !== posLookupSeq) return;

                if (parsed.kind === "match_code") {
                    const origRemoteStationUrl = parsed.stationUrl || "";
                    const hintAddr = parsed.hintAddress || "";
                    const remoteCodeBanner = renderLookupRemoteStationBannerHtml(origRemoteStationUrl, rawQuery);
                    const unlockedAcc = P.getUnlockedAccount();
                    const primeTargets = hintAddr
                        ? (!K.getForbiddenRecipientReason(hintAddr, stationInfo) ? [hintAddr] : [])
                        : [posColdAddress, (unlockedAcc && unlockedAcc.address !== posColdAddress) ? unlockedAcc.address : ""].filter(Boolean);

                    let matchedTids = findKnownReceiptIdsByPrefix(stationUrl, parsed.prefixHex, hintAddr);
                    for (const targetAddr of primeTargets) {
                        if (matchedTids.length > 0) break;
                        await primeStationReceiptsForAddress(stationUrl, targetAddr);
                        if (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl) return;
                        matchedTids = findKnownReceiptIdsByPrefix(stationUrl, parsed.prefixHex, hintAddr);
                    }

                    if (matchedTids.length === 1) {
                        parsed = { kind: "receipt", transferId: matchedTids[0], stationUrl: origRemoteStationUrl };
                    } else if (matchedTids.length > 1) {
                        const chipsHtml = matchedTids.map((tid) =>
                            `<button type="button" class="zap-inline-btn" data-inspect-query="${esc(tid)}" data-inspect-station="${esc(stationUrl)}">🔎 ${esc(parsed.matchCode)} (${esc(tid.slice(0, 12))}...)</button>`
                        ).join("");
                        setLookupResultHtml(`
                            ${remoteCodeBanner}
                            <div class="notice-box notice-tight mt-2 fs-xs">
                                Multiple recent receipts match code <strong>${esc(parsed.matchCode)}</strong> — choose one to inspect:
                                <div class="chip-row">${chipsHtml}</div>
                            </div>
                        `);
                        return;
                    } else {
                        const missDetail = hintAddr
                            ? `Receipt code <strong>${esc(parsed.matchCode)}</strong> was not found in the latest 50 payments for <strong>${P.shortAddress(hintAddr)}</strong> — paste the full 32-character Receipt ID.`
                            : `Receipt code <strong>${esc(parsed.matchCode)}</strong> was not found in this register's latest 50 counter payments — if it was a zap between two members, paste <span class="inline-code">bc1p... ${esc(parsed.matchCode)}</span> (or either member's <span class="inline-code">bc1p</span> address) or the full 32-character Receipt ID.`;
                        setLookupResultHtml(`${remoteCodeBanner}<div class="notice-box notice-error notice-tight mt-2 fs-xs">⚠️ ${missDetail}</div>`);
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
                        setLookupResultHtml(`${remoteBannerHtml}${P.renderErrorNoticeHtml((fetchErr && fetchErr.message) || "Receipt not found on this Station.")}`);
                        return;
                    }
                    if (myLookupSeq !== posLookupSeq) return;

                    rememberKnownStationReceipts(stationUrl, [rcpt]);
                    const stPkHex = stationInfo.station_pubkey_hex;
                    const reportedPk = K.cleanHex64(rcpt && rcpt.station_pubkey_hex);
                    const sigOk = (!reportedPk || reportedPk === K.normLower(stPkHex)) && (await K.verifyPaymentReceipt(rcpt, stPkHex));
                    if (myLookupSeq !== posLookupSeq) return;

                    const senderClean = K.normLower(rcpt.sender_address);
                    const recipClean = K.normLower(rcpt.recipient_address);
                    const railUpper = String(rcpt.rail || "").trim().toUpperCase();
                    const isTimechainReceipt = railUpper === "POCKET_DEPOSIT" || railUpper === "POCKET_WITHDRAW" || railUpper === "SPONSORED_WITHDRAW";
                    const isColdRecip = recipClean === posColdAddress;
                    const isStationSignSender = senderClean === K.normLower(stationInfo.station_address);
                    const amtBig = K.nahBig(rcpt.amount_nah);
                    const opFeeBig = K.nahBig(rcpt.operator_fee_nah ?? 0);
                    const stSatsBig = K.nahBig(rcpt.station_fee_sats ?? 0);
                    const senderName = isStationSignSender
                        ? "Station Free Starter Gift"
                        : P.findSavedPeerHandle(senderClean);
                    const recipName = isColdRecip ? "Shop Cold Wallet Register" : P.findSavedPeerHandle(recipClean);
                    const vaultTargetAddr = K.normLower(stationInfo.vault_address);
                    const explorerTargetAddr = railUpper === "POCKET_DEPOSIT" ? (vaultTargetAddr || recipClean) : recipClean;
                    const feeValText = stSatsBig > 0n
                        ? `${K.formatNahInt(opFeeBig)} + ${K.formatSatsInt(stSatsBig)} exit fee`
                        : K.formatNahInt(opFeeBig);

                    let effForumRef = sanitizeForumRef((rcpt && rcpt.forum_ref) || findKnownForumRef(stationUrl, tid));
                    let forumValHtml = "";
                    if (effForumRef) {
                        if (effForumRef.comment_id) {
                            const resolvedCmt = await resolveInspectedForumComment(stationUrl, effForumRef);
                            if (myLookupSeq !== posLookupSeq) return;
                            if (resolvedCmt && resolvedCmt.postTitle && K.normLower(effForumRef.post_title) === effForumRef.post_id) {
                                effForumRef = { ...effForumRef, post_title: resolvedCmt.postTitle };
                            }
                            const topicLinkHtml = renderForumRefLinkHtml(effForumRef, stationUrl);
                            const flatBody = resolvedCmt
                                ? String(resolvedCmt.body_md || "").replace(/\s+/g, " ").trim()
                                : "";
                            if (flatBody) {
                                const isLong = Array.from(flatBody).length > 180;
                                const excerpt = K.truncateUtf8Str(flatBody, 180) + (isLong ? "…" : "");
                                const authorLbl = K.truncateUtf8Str(resolvedCmt.author_tag || "@anon", 28) || "@anon";
                                forumValHtml = `<div class="inspect-comment-quote"><strong>${esc(authorLbl)}:</strong> "${esc(excerpt)}"</div><div class="fs-xs txt-muted">Topic: "${topicLinkHtml}"</div>`;
                            } else {
                                forumValHtml = `<span class="fs-xs txt-muted">On topic</span> "${topicLinkHtml}"`;
                            }
                        } else {
                            const topicLinkHtml = renderForumRefLinkHtml(effForumRef, stationUrl);
                            forumValHtml = topicLinkHtml ? `"${topicLinkHtml}"` : "";
                        }
                    }

                    setLookupResultHtml(`
                        ${remoteBannerHtml}
                        <div class="quote-box mt-2 mb-0">
                            <div class="flex-between mb-1">
                                <span class="mono fw-700 ${sigOk ? "txt-blue" : "txt-purple"}">
                                    ${sigOk ? "✓ SIGNED STATION RECEIPT VERIFIED" : "🚨 RECEIPT SIGNATURE VERIFICATION FAILED"}
                                </span>
                                <span class="receipt-code-tag">${esc(K.formatReceiptMatchCode(tid))}</span>
                            </div>
                            ${renderInspectRowsHtml([
                                {
                                    key: "Amount",
                                    valHtml: `<strong class="mono txt-blue">${esc(K.formatNahInt(amtBig))}</strong>`
                                },
                                {
                                    key: "Fee",
                                    valHtml: `<span class="mono">${esc(feeValText)}</span>`
                                },
                                {
                                    key: "Method",
                                    valHtml: esc(describeRailLabel(railUpper, isColdRecip, effForumRef)),
                                    actionsHtml: isTimechainReceipt
                                        ? P.timechainAddrLinkHtml(explorerTargetAddr, "⛓️ Explorer ↗", "zap-mini-btn")
                                        : ""
                                },
                                (effForumRef && forumValHtml) ? {
                                    key: effForumRef.comment_id ? "Forum Comment" : "Forum Topic",
                                    valHtml: forumValHtml,
                                    actionsHtml: renderForumJumpBtnHtml(effForumRef, stationUrl)
                                } : null,
                                {
                                    key: "Timestamp",
                                    valHtml: `<span class="mono">${esc(P.formatLocalTime(rcpt.created_at, true))}</span>`
                                },
                                {
                                    key: "Receipt ID",
                                    valHtml: `<span class="mono fs-xs break-all">${esc(tid)}</span>`,
                                    actionsHtml: `<button type="button" class="zap-mini-btn" data-copy-text="${esc(tid)}">📋 Copy ID</button>`
                                },
                                {
                                    key: "From",
                                    valHtml: `${senderName ? `<div class="fs-xs txt-muted">${esc(senderName)}</div>` : ""}<span class="mono fs-xs break-all">${P.formatAddressHighlight(senderClean)}</span>`,
                                    actionsHtml: renderPayerActionButtonsHtml(senderClean, stationUrl, {
                                        allowZap: !isStationSignSender && railUpper !== "POCKET_FAUCET",
                                        allowInspect: true,
                                        onDarkBg: false,
                                        stationInfoObj: stationInfo
                                    })
                                },
                                {
                                    key: "To",
                                    valHtml: `${recipName ? `<div class="fs-xs txt-muted">${esc(recipName)}</div>` : ""}<span class="mono fs-xs break-all">${P.formatAddressHighlight(recipClean)}</span>`,
                                    actionsHtml: renderPayerActionButtonsHtml(recipClean, stationUrl, {
                                        allowZap: !isColdRecip,
                                        allowInspect: true,
                                        onDarkBg: false,
                                        stationInfoObj: stationInfo
                                    })
                                }
                            ])}
                        </div>
                    `);
                    return;
                }

                // parsed.kind === "address"
                const cleanAddr = parsed.address;
                const shouldRefreshLookupInfo = P.shouldRefreshStationInfo(
                    posStationInfo,
                    lastPosInfoFetchedAt,
                    false,
                    POS_UNSYNCED_INFO_REFRESH_MS
                );
                if (
                    shouldRefreshLookupInfo &&
                    (cleanAddr === K.normLower(stationInfo.vault_address) || cleanAddr === K.normLower(stationInfo.station_address))
                ) {
                    const freshBundle = await P.fetchAndVerifyStationBundle(stationUrl, false, Date.now()).catch(() => null);
                    if (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl) return;
                    if (freshBundle && freshBundle.info) {
                        if (!applyFreshPosStationInfo(freshBundle.info, freshBundle.urlBind, stationUrl, posColdAddress)) {
                            return;
                        }
                        posReserveHealth = freshBundle.health;
                        renderPosRegisterCard();
                    }
                }
                const liveStationInfo = posStationInfo || stationInfo;
                const vaultAddr = K.normLower(liveStationInfo.vault_address);
                const stSignAddr = K.normLower(liveStationInfo.station_address);

                if (cleanAddr === vaultAddr) {
                    const porRoot = liveStationInfo.por_root || {};
                    const vaultBig = K.nahBig(liveStationInfo.vault_nahs);
                    const liabBig = K.nahBig(porRoot.por_total_liabilities_nah ?? liveStationInfo.pocket_liabilities_nahs);
                    const surplusBig = K.nahBig(liveStationInfo.free_unallocated_nahs);
                    const usableSats = K.nahBig(liveStationInfo.usable_sats);
                    const memSats = K.nahBig(liveStationInfo.trusted_mempool_sats);
                    const sweptNah = K.nahBig(liveStationInfo.total_cold_swept_nahs);
                    const sweptSats = K.nahBig(liveStationInfo.total_cold_swept_sats);
                    const activePockets = Number(liveStationInfo.active_pockets ?? porRoot.por_leaf_count ?? 0);
                    const porSeq = Number(porRoot.por_seq || 1);

                    setLookupResultHtml(renderLookupDarkCard({
                        prefixHtml: remoteBannerHtml,
                        title: "🏛️ Station Vault (1-for-1 Reserve Backing)",
                        monoSubHtml: P.formatAddressHighlight(vaultAddr),
                        bodyHtml: `
                            <div>• In Station Vault: <strong class="txt-blue">${esc(K.formatNahInt(vaultBig))}</strong></div>
                            <div>• Total Held for Active Pockets (${activePockets.toLocaleString("en-US")}): <strong class="txt-white">${esc(K.formatNahInt(liabBig))}</strong></div>
                            <div>• Station Surplus (Above 1-for-1 Backing): <strong class="txt-gold">${esc(K.formatNahInt(surplusBig))}</strong></div>
                            <div>• Plain sats Fee Reserve: <strong class="txt-white">${esc(K.formatSatsInt(usableSats))}</strong>${memSats > 0n ? ` (+ ${esc(K.formatSatsInt(memSats))} confirming)` : ""}</div>
                            <div>• Total Swept to Cold Wallet: <strong class="txt-blue">${esc(K.formatNahInt(sweptNah))}</strong> + <strong>${esc(K.formatSatsInt(sweptSats))}</strong></div>
                            <div>• Signed Reserve Check #${esc(porSeq)}: <strong>${esc(P.formatLocalTime(porRoot.por_root_ts, true))}</strong></div>
                        `,
                        copyText: vaultAddr,
                        copyLabel: "📋 COPY VAULT ADDRESS",
                        extraActionsHtml: P.timechainAddrLinkHtml(vaultAddr, "⛓️ Verify on nahkahmotors.com ↗", "zap-mini-btn")
                    }));
                    return;
                }

                if (cleanAddr === stSignAddr) {
                    setLookupResultHtml(renderLookupDarkCard({
                        prefixHtml: remoteBannerHtml,
                        title: "🔑 Station Receipt Signing Key",
                        monoSubHtml: P.formatAddressHighlight(stSignAddr),
                        bodyHtml: `
                            <div>
                                This internal signing key (<span class="mono break-all">${esc(liveStationInfo.station_pubkey_hex)}</span>) signs payment receipts, starter gifts, and 1-for-1 reserve checks. User reserves are held in the Station's Vault (<button type="button" class="zap-mini-btn" data-inspect-query="${esc(vaultAddr)}" data-inspect-station="${esc(stationUrl)}">🔎 INSPECT VAULT</button>).
                            </div>
                        `,
                        copyText: stSignAddr,
                        copyLabel: "📋 COPY ADDRESS"
                    }));
                    return;
                }

                const forbiddenReason = K.getForbiddenRecipientReason(cleanAddr, liveStationInfo);
                if (forbiddenReason) {
                    setLookupResultHtml(`${remoteBannerHtml}${P.renderErrorNoticeHtml(forbiddenReason)}`);
                    return;
                }

                const stateRes = await fetchAndApplyPosAddressState({
                    address: cleanAddr,
                    expectColdRegister: false,
                    shouldRefreshInfo: shouldRefreshLookupInfo,
                    nonBlockingVaultRefresh: true,
                    updatePosHealth: true,
                    isStaleFn: () => myLookupSeq !== posLookupSeq
                });
                if (!stateRes) return;

                const { stSnap, isColdReg, balBig, vaultStatus: vTc, health: h } = stateRes;
                const porProof = stSnap.por_proof || {};
                const porSeq = Number(porProof.por_seq || 1);
                const totLiabBig = K.nahBig(porProof.por_total_liabilities_nah);
                const nextNonce = Number((stSnap.pocket_sync && stSnap.pocket_sync.next_auth_nonce) || 1);
                const unlockedAcc = P.getUnlockedAccount();
                const isMyPocket = Boolean(unlockedAcc && unlockedAcc.address === cleanAddr);
                const savedPeerName = P.findSavedPeerHandle(cleanAddr);

                let roleHeadline = isColdReg ? "❄️ STATION COLD WALLET REGISTER" : "🔐 PUBLIC POCKET 1-FOR-1 CHECK";
                if (isMyPocket) roleHeadline += " (YOUR POCKET)";
                else if (savedPeerName) roleHeadline += ` (${savedPeerName})`;

                let proofVerdictHtml;
                if (posUrlBinding && !posUrlBinding.ok) {
                    proofVerdictHtml = `<span class="txt-purple fw-700">🛡️ ${esc(posUrlBinding.reason)}</span>`;
                } else if (!h.proofsOk || h.confirmedDeficit) {
                    proofVerdictHtml = `<span class="txt-purple fw-700">🚨 ${esc(h.reason || "Reserve check failed")}</span>`;
                } else if (posStationInfo.indexer_synced === false) {
                    proofVerdictHtml = `<span class="txt-gold fw-700">⏳ Signed Check #${esc(porSeq)} OK (Catching Up With Bitcoin Timechain)</span>`;
                } else if (h.explorerOfflineOnly) {
                    proofVerdictHtml = `<span class="txt-gold fw-700">⏳ Signed Check #${esc(porSeq)} OK (Bitcoin Timechain Check Pending)</span>`;
                } else {
                    proofVerdictHtml = `<span class="txt-blue fw-700">✓ Check #${esc(porSeq)} Backed 1-for-1 on Bitcoin Timechain</span>`;
                }

                const vaultBackedTxt = (vTc && vTc.reachable)
                    ? `${K.formatNahInt(vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n)} verified on Bitcoin timechain`
                    : `${K.formatNahInt(posStationInfo.vault_nahs)} reported`;

                const settlementsHtml = P.renderPendingSettlementsHtml({
                    pendingDeposits: stSnap.pending_deposits,
                    pendingWithdrawals: stSnap.pending_withdrawals,
                    allowCancelPrep: false,
                    showExplorerLinks: true,
                    includeSeconds: true,
                    cardExtraClass: "mt-2"
                });

                const recentList = Array.isArray(stSnap.recent_transfers) ? stSnap.recent_transfers.slice(0, 50) : [];
                const walletForumRefs = (stSnap && stSnap.forum_refs && typeof stSnap.forum_refs === "object")
                    ? stSnap.forum_refs
                    : null;
                rememberKnownStationReceipts(stationUrl, recentList, walletForumRefs);

                setLookupResultHtml(`
                    ${remoteBannerHtml}
                    <div class="quote-box mt-2 mb-2">
                        <div class="mb-1">
                            <span class="mono fw-700 txt-ink">${esc(roleHeadline)}</span>
                        </div>
                        ${renderInspectRowsHtml([
                            {
                                key: "Wallet Address",
                                valHtml: `<span class="mono fs-xs break-all">${P.formatAddressHighlight(cleanAddr)}</span>`,
                                actionsHtml: `${renderPayerActionButtonsHtml(cleanAddr, stationUrl, { allowZap: !isColdReg, allowInspect: false, onDarkBg: false })} ${P.timechainAddrLinkHtml(cleanAddr, "⛓️ Explorer ↗", "zap-mini-btn")}`
                            },
                            {
                                key: "Pocket Balance",
                                valHtml: `<strong class="mono txt-blue">${isColdReg ? "0 nahs (Shop Cold Wallet — Sales Sweep Automatically)" : esc(K.formatNahInt(balBig))}</strong>`,
                                actionsHtml: !isColdReg ? `<span class="mono fs-xs txt-muted">Step #${esc(nextNonce)}</span>` : ""
                            },
                            {
                                key: "1-for-1 Backing",
                                valHtml: proofVerdictHtml,
                                actionsHtml: `<span class="mono fs-xs txt-muted">${esc(P.formatLocalTime(porProof.por_root_ts, true))}</span>`
                            },
                            {
                                key: "Station Vault",
                                valHtml: `<span class="mono fs-xs">${esc(vaultBackedTxt)} &ge; ${esc(K.formatNahInt(totLiabBig))} user balances</span>`,
                                actionsHtml: `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(vaultAddr)}" data-inspect-station="${esc(stationUrl)}">🔎 Vault</button>`
                            }
                        ])}
                        ${settlementsHtml}
                    </div>
                    <div class="sub-heading mb-1">📜 PAYMENT HISTORY FOR THIS WALLET (${recentList.length})</div>
                    <div id="pos-lookup-tx-list" class="fs-sm"></div>
                `);

                await P.renderVerifiedReceiptList({
                    containerEl: byId("pos-lookup-tx-list"),
                    txList: recentList,
                    limit: 12,
                    maxLimit: 50,
                    stationPubkeyHex: posStationInfo.station_pubkey_hex,
                    stationUrl,
                    emptyHtml: "No payments recorded yet for this wallet on this Station.",
                    includeSeconds: true,
                    isStaleFn: () => (myLookupSeq !== posLookupSeq || stationUrl !== activePosStationUrl),
                    describeTxFn: (tx) => P.describeWalletTransferRow(tx, cleanAddr, {
                        coldAddress: posColdAddress,
                        forumRefs: walletForumRefs,
                        stationUrl,
                        renderPeerActionsFn: (peerAddr, isPeerCold) =>
                            renderPayerActionButtonsHtml(peerAddr, stationUrl, { allowZap: !isPeerCold, allowInspect: true, onDarkBg: false })
                    })
                });
            } catch (err) {
                if (myLookupSeq !== posLookupSeq) return;
                setLookupResultHtml(P.renderErrorNoticeHtml((err && err.message) || "Could not inspect wallet or Receipt ID."));
            }
        }, "INSPECT");
    }

    // --- 5. LIVE COUNTER PAYMENT DETECTION LOOP & QR SESSION LAUNCHER ---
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
        const saleSeqAtStart = posActiveSale ? posActiveSale.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const shouldRefreshPosInfo = P.shouldRefreshStationInfo(
                posStationInfo,
                lastPosInfoFetchedAt,
                false,
                POS_UNSYNCED_INFO_REFRESH_MS
            );
            const stateRes = await fetchAndApplyPosAddressState({
                address: pollCold,
                expectColdRegister: true,
                shouldRefreshInfo: shouldRefreshPosInfo,
                nonBlockingVaultRefresh: true,
                updatePosHealth: true
            });
            if (!stateRes) return;

            const { stSnap: st, allowCounterTap, reason: posReason } = stateRes;
            const pollPubkey = posStationInfo.station_pubkey_hex;
            const forumRefs = (st && st.forum_refs && typeof st.forum_refs === "object") ? st.forum_refs : null;

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart) {
                if (!allowCounterTap) {
                    showPosNotice(`🚨 <strong>Reserve Safety Alert:</strong> ${esc(posReason)} — local Pocket taps are paused until 1-for-1 Vault backing is restored.`);
                    if (isPosSaleAwaitingTaps()) {
                        setPosPollStatus("txt-purple", "🚨 Reserve shortfall alert — local Pocket taps paused.");
                    }
                    posActiveSale.hadReserveAlert = true;
                } else if (posActiveSale.pollFailures > 0 || posActiveSale.hadReserveAlert) {
                    posActiveSale.pollFailures = 0;
                    if (posActiveSale.hadReserveAlert) {
                        posActiveSale.hadReserveAlert = false;
                        hidePosNotice();
                    }
                    if (isPosSaleAwaitingTaps()) {
                        const hasMempoolWait = !posActiveSale.isStatic && (posActiveSale.mempoolSeenTxid || posActiveSale.verifiedExitCounts.size > 0);
                        setPosPollStatus(hasMempoolWait ? "txt-gold" : "txt-blue", renderPosWaitingStatusText(posActiveSale));
                    }
                }
            }

            const allRecent = Array.isArray(st.recent_transfers) ? st.recent_transfers : [];
            const incoming = allRecent.filter((tx) => tx && K.normLower(tx.recipient_address) === pollCold);

            await renderPosRecentReceipts(incoming, pollPubkey, pollUrl, pollCold, forumRefs);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && isPosSaleAwaitingTaps()) {
                posActiveSale.pollCount = (posActiveSale.pollCount || 0) + 1;
                const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
                let sawNewExitReceipt = false;

                if (allowCounterTap) {
                    const orderedNew = incoming.slice().reverse();
                    for (const tx of orderedNew) {
                        const tidLow = K.normLower(tx && tx.transfer_id);
                        if (!tidLow || posActiveSale.baselineIds.has(tidLow)) continue;
                        if (forumRefs && forumRefs[tidLow]) {
                            posActiveSale.baselineIds.add(tidLow);
                            continue;
                        }
                        const txTs = Number(tx.created_at || 0);
                        if (posActiveSale.serverFloorTs > 0 && txTs > 0 && txTs < posActiveSale.serverFloorTs) {
                            posActiveSale.baselineIds.add(tidLow);
                            continue;
                        }
                        const txAmtBig = K.nahBig(tx.amount_nah);
                        const amtMatches = posActiveSale.isStatic ? (txAmtBig >= minTr) : (txAmtBig === posActiveSale.amountBig);
                        if (!amtMatches) {
                            posActiveSale.baselineIds.add(tidLow);
                            continue;
                        }

                        const sigOk = await K.verifyPaymentReceipt(tx, pollPubkey);
                        if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                            continue;
                        }

                        const rail = String(tx.rail || "").trim().toUpperCase();
                        const matchCode = K.formatReceiptMatchCode(tidLow);
                        const proofLink = P.renderReceiptProofAnchorHtml(pollUrl, tidLow, true);

                        if (rail === "POCKET_TO_POCKET") {
                            posActiveSale.baselineIds.add(tidLow);
                            const senderClean = K.normLower(tx.sender_address);
                            const payerHtml = `${P.shortAddress(senderClean)} ${renderPayerActionButtonsHtml(senderClean, pollUrl, { allowZap: true, allowInspect: true, onDarkBg: true })}`;
                            recordPosSalePayment({
                                sale: posActiveSale,
                                amountBig: txAmtBig,
                                verb: "PAID",
                                matchCode,
                                detailHtml: `Signed Receipt Verified • Payer: ${payerHtml} • ${esc(P.formatLocalTime(tx.created_at, true))}${proofLink}`,
                                singlePaidStatusText: "✓ Instant Pocket payment settled & queued for Cold Wallet sweep."
                            });
                            if (!posActiveSale.isStatic) break;
                        } else if (rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") {
                            posActiveSale.baselineIds.add(tidLow);
                            const amtKey = txAmtBig.toString();
                            posActiveSale.verifiedExitCounts.set(amtKey, (posActiveSale.verifiedExitCounts.get(amtKey) || 0) + 1);
                            const codeQueue = posActiveSale.exitMatchCodesByAmt.get(amtKey) || [];
                            codeQueue.push(matchCode);
                            posActiveSale.exitMatchCodesByAmt.set(amtKey, codeQueue);
                            sawNewExitReceipt = true;

                            showPosMempoolPendingState({
                                sale: posActiveSale,
                                allowCounterTap: true,
                                headline: `⏳ PAYMENT SENT ON BITCOIN TIMECHAIN (WAITING FOR 1ST BLOCK • ${matchCode})`,
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block.`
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
                            const rTid = K.normLower(r && r.transfer_id);
                            if (rTid) keep.add(rTid);
                        }
                        posActiveSale.baselineIds = keep;
                    }
                }

                if (isPosSaleAwaitingTaps() &&
                    (sawNewExitReceipt || posActiveSale.pollCount === 1 || posActiveSale.pollCount % POS_TIMECHAIN_POLL_STRIDE === 0)) {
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
                                    : ` • Payer: ${P.shortAddress(cpLow)} ${renderPayerActionButtonsHtml(cpLow, pollUrl, { allowZap: true, allowInspect: true, onDarkBg: true })}`)
                                : "";
                            const blkTxt = Number(hit.blockHeight || 0) > 0 ? `Block #${Number(hit.blockHeight).toLocaleString("en-US")}` : "Confirmed";

                            recordPosSalePayment({
                                sale: posActiveSale,
                                amountBig: hit.amountNahBig,
                                verb: "CONFIRMED",
                                headlineSuffix: " ON BITCOIN TIMECHAIN",
                                matchCode: confirmedCode,
                                detailHtml: `${esc(blkTxt)}${payerTxt} • <button type="button" class="zap-mini-btn" data-copy-text="${esc(hit.txid)}">📋 COPY TxID</button> ${P.timechainTxLinkHtml(hit.txid, "nahkahmotors.com ↗", "zap-mini-btn")}`,
                                singlePaidStatusText: `✓ Direct Bitcoin timechain payment confirmed (${blkTxt}).`,
                                clearStaticMempool: Boolean(posActiveSale.verifiedExitCounts.size === 0 && posActiveSale.watchedMempoolTxids.size === 0)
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
                                allowCounterTap,
                                headline: `⏳ PAYMENT SEEN ON BITCOIN TIMECHAIN (WAITING FOR 1ST BLOCK${codeSuffix})`,
                                bodyHtml: `Buyer sent <strong>${K.formatNahInt(hit.amountNahBig)}</strong> on the Bitcoin timechain — turns green automatically once confirmed in a block (<button type="button" class="zap-mini-btn" data-copy-text="${esc(hit.txid)}">📋 COPY TxID</button> ${P.timechainTxLinkHtml(hit.txid, "nahkahmotors.com ↗", "zap-mini-btn")}).`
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
            if (getActiveTabId() === "tab-merchant") {
                posPollTimer = setTimeout(() => pollPosCounterState(true), nextDelay);
            }
        }
    }

    async function launchPosQrSession(isStaticMode = false) {
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "📲 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        hidePosNotice();
        primeAudio();

        const stInp = byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        if (stInp && stInp.value.trim()) {
            try {
                wantUrl = assertAllowedPosStationUrl(K.coerceStationInputUrl(stInp.value, true));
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
        const launchUrl = activePosStationUrl;
        const launchCold = posColdAddress;

        let stateRes;
        let coldBaseline;
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ STARTING REGISTER QR...";
            [stateRes, coldBaseline] = await Promise.all([
                fetchAndApplyPosAddressState({
                    address: launchCold,
                    expectColdRegister: true,
                    shouldRefreshInfo: false,
                    nonBlockingVaultRefresh: false,
                    updatePosHealth: true,
                    isStaleFn: () => mySaleSeq !== posSaleSeq
                }),
                K.snapshotColdAddressBaseline(launchCold)
            ]);
        } catch (err) {
            showPosNotice(`⚠️ Cannot create a live Payment QR while unable to reach <strong>${esc(launchUrl)}</strong> — check your internet connection and try again.`);
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (!stateRes || mySaleSeq !== posSaleSeq || launchUrl !== activePosStationUrl || launchCold !== posColdAddress) return;
        if (!stateRes.allowCounterTap) {
            showPosNotice(`🚨 <strong>Reserve Safety Gate:</strong> ${esc(stateRes.reason)} — restore 1-for-1 Vault backing before displaying a counter QR.`);
            return;
        }

        const snap = stateRes.stSnap;
        const baselineIds = new Set();
        (snap.recent_transfers || []).forEach((tx) => {
            const tidLow = K.normLower(tx && tx.transfer_id);
            if (tidLow) baselineIds.add(tidLow);
        });
        const serverFloorTs = Math.max(0, Number(snap.server_unix_time || 0) - 1);

        await renderPosRecentReceipts(
            (snap.recent_transfers || []).filter((tx) => tx && K.normLower(tx.recipient_address) === posColdAddress),
            posStationInfo.station_pubkey_hex,
            activePosStationUrl,
            posColdAddress,
            (snap && snap.forum_refs && typeof snap.forum_refs === "object") ? snap.forum_refs : null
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

        P.hideAndClearElements("pos-paid-banner", "pos-mempool-banner");
        const head = byId("pos-sale-headline");
        if (head) {
            head.textContent = isStaticMode
                ? (`🪧 STATIC COUNTER QR` + (memo ? ` • ${memo}` : " • Buyer enters nahs"))
                : (`💎 ${K.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : ""));
        }
        renderActivePosQrPayload();
        setPosPollStatus("txt-blue", renderPosWaitingStatusText(posActiveSale));
        const qrBox = byId("pos-qr-display-box");
        if (qrBox) {
            qrBox.style.display = "block";
            P.scrollElementIntoViewSmooth(qrBox, "start");
        }

        syncWakeLock();
        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    // --- 6. TAB ACTIVATION, DELEGATED CLICKS & DOM BINDING ---
    function onMerchantTabActivated(skipInitialLoad = false) {
        if (!posLoadedOnce) {
            if (!skipInitialLoad && !posLoadInFlight && navigator.onLine !== false) {
                loadMerchantPosStation(activePosStationUrl, false);
            }
        } else if (!skipInitialLoad && navigator.onLine !== false && !posPollTimer) {
            pollPosCounterState(Boolean(posActiveSale));
        } else if (skipInitialLoad && posActiveSale && navigator.onLine !== false && !posPollTimer) {
            resumePosPollIfSaleActive();
        }
    }

    function handleDelegatedClick(targetEl) {
        if (!targetEl || typeof targetEl.closest !== "function") return false;

        const backHit = targetEl.closest("[data-pos-back-origin]");
        if (backHit) {
            handleReturnToInspectOrigin();
            return true;
        }

        const switchPosHit = targetEl.closest("[data-switch-pos-station]");
        if (switchPosHit) {
            const posUrl = switchPosHit.getAttribute("data-switch-pos-station");
            if (posUrl) loadMerchantPosStation(posUrl, true);
            return true;
        }

        const lookupSwitchHit = targetEl.closest("[data-lookup-switch-station]");
        if (lookupSwitchHit) {
            const stUrl = lookupSwitchHit.getAttribute("data-lookup-switch-station");
            const qVal = lookupSwitchHit.getAttribute("data-lookup-query") || "";
            if (stUrl && qVal) {
                P.withButtonBusy(lookupSwitchHit, "🔄 LOADING...", () =>
                    runPosPublicLookup(qVal, {
                        scrollResult: true,
                        preferredStationUrl: stUrl,
                        forceVaultRefresh: true,
                        keepReturnOrigin: true
                    })
                );
            }
            return true;
        }

        const inspectHit = targetEl.closest("[data-inspect-query]");
        if (inspectHit) {
            const qVal = inspectHit.getAttribute("data-inspect-query");
            const stHint = inspectHit.getAttribute("data-inspect-station") || "";
            if (qVal) openInspectFromTab(qVal, stHint);
            return true;
        }

        return false;
    }

    function init(bridge) {
        appBridge = (bridge && typeof bridge === "object") ? bridge : null;
        activePosStationUrl = P.DEFAULT_STATION_URL;

        const savedPosSt = P.readStorageStr(P.POS_STATION_KEY);
        if (savedPosSt) {
            try {
                const cand = K.coerceStationInputUrl(savedPosSt, true);
                if (canSwitchPosStation(cand)) activePosStationUrl = cand;
            } catch (e) {}
        }
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        P.bindEnterKey("pos-station-input", () => loadMerchantPosStation((byId("pos-station-input") || {}).value, true));
        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value, true));
        bindClick("btn-pos-make-qr", () => launchPosQrSession(false));
        bindClick("btn-pos-static-qr", () => launchPosQrSession(true));
        bindClick("btn-pos-clear-qr", clearPosSale);

        P.bindQrStageControls({
            webBtnId: "btn-pos-mode-web",
            rawBtnId: "btn-pos-mode-raw",
            copyBtnId: "btn-pos-copy-uri",
            printBtnId: "btn-pos-print-qr",
            setFormat: (fmt) => { posQrFormat = fmt; renderActivePosQrPayload(); },
            getFormat: () => posQrFormat,
            getPayload: getActivePosQrPayload,
            rawCopiedLabel: "✓ nah: LINK COPIED!",
            webCopiedLabel: "✓ QR LINK COPIED!"
        });

        const posLookupInp = byId("pos-lookup-input");
        const posLookupClearBtn = byId("btn-pos-lookup-clear");
        if (posLookupInp) {
            posLookupInp.oninput = () => {
                if (posLookupClearBtn) {
                    posLookupClearBtn.style.display = posLookupInp.value.trim() ? "inline-flex" : "none";
                }
            };
        }
        bindClick("btn-pos-lookup", () => runPosPublicLookup());
        bindClick("btn-pos-lookup-clear", () => clearPosPublicLookup(true));
        P.bindEnterKey(posLookupInp, () => runPosPublicLookup());

        const posAmt = byId("pos-amount-input");
        D.bindNahAmountInput(posAmt, hidePosNotice, false);
        const posMemo = byId("pos-memo-input");
        if (posMemo) posMemo.oninput = hidePosNotice;
        P.bindEnterKey(posAmt, () => launchPosQrSession(false));
        P.bindEnterKey(posMemo, () => launchPosQrSession(false));
    }

    window.NahPayPos = Object.freeze({
        BUILD_ID,
        init,
        bindQrStageControls: P.bindQrStageControls,
        prependPaidBannerTap: P.prependPaidBannerTap,
        renderPayerActionButtonsHtml,
        isPosSaleAwaitingTaps,
        hasActivePosSale: () => Boolean(posActiveSale),
        stopPosPolling,
        renderPosConnectionWarning,
        pollPosCounterState,
        loadMerchantPosStation,
        onMerchantTabActivated,
        openInspectFromTab,
        handleDelegatedClick
    });
})();
