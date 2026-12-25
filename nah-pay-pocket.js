// nah-pay-pocket.js (v6.1) — Layer 2: Station Transport, Unified PoR Gate, Keyless-Pad Seed Import, Dashboard & Zap Hub

(function () {
    "use strict";

    const BUILD_ID = "6.1";
    const K = window.NahPayKeys;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function") {
        throw new Error("Wallet modules (nah-pay-keys.js & nah-pay-core.js) must load before nah-pay-pocket.js.");
    }
    K.assertBuildVersion(K, "nah-pay-keys.js / nah-pay-core.js");

    const NAHKAH_EXPLORER_URL = "https://nahkahmotors.com";
    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const POCKET_STATION_KEY = "nah_pay_pocket_station_url_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_url_v1";
    const SAVED_SHOPS_KEY = "nah_pay_saved_shops_v1";
    const SAVED_PEERS_KEY = "nah_pay_zap_peers_v1";

    const HIGH_MINER_FEE_WARN_SATS = 10000;
    const SPONSORED_MIN_USABLE_SATS = 576n;
    const SPONSORED_VAULT_FLOOR_SATS = 50576n;
    const MAX_CLOCK_OFFSET_SEC = 300;
    const VAULT_TIMECHAIN_CACHE_TTL_MS = 25000;
    const VAULT_OFFLINE_CACHE_TTL_MS = 10000;
    const INFO_POR_REFRESH_TTL_MS = 45000;
    const IMPORT_IDLE_MS = 15 * 60 * 1000;
    const IMPORT_BG_WIPE_MS = 3 * 60 * 1000;

    const EVT_TEARDOWN_DRAWERS = "nahpay:teardown-drawers";
    const EVT_WITHDRAW_LOCK_CLEARED = "nahpay:withdraw-lock-cleared";

    const PASSWORD_TOGGLE_GROUPS = Object.freeze([
        ["btn-show-unlock-pwd", ["pay-unlock-pwd"]],
        ["btn-show-import-pwd", ["pay-import-pwd1", "pay-import-pwd2"]]
    ]);

    const byId = (id) => document.getElementById(id);
    const esc = (v) => K.escapeHtml(v);

    // --- 1. RUNTIME STATE (STATION, SESSION, DEEP-LINK HOOK, SHOPS, PEERS & BOARD) ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketUrlBinding = null;
    let pocketStationHealth = null;
    let lastStationInfoVerifiedAt = 0;
    let pocketConnectSeq = 0;
    let inFlightConnect = null;
    let pocketRefreshSeq = 0;
    let dashboardRenderSeq = 0;
    let boardRefreshSeq = 0;

    let unlockedAccount = null;
    let isStatelessSession = false;
    let walletStateSnap = null;
    let walletProofStatus = null;
    let lastPocketSyncAt = 0;
    let pocketActionBusyCount = 0;
    let expiredPrepSyncTriggeredForWid = "";
    let deepLinkCtrl = null;

    let importWords = [];
    let currentTouchPrefix = "";
    let importCheckSeq = 0;
    let importChipsMasked = false;
    let importDictLoadError = "";
    let importIdleTimer = null;
    let importHiddenAtMs = 0;
    let importSecurityGuardsBound = false;

    let savedShops = [DEFAULT_STATION_URL];
    let savedZapPeers = [];
    const zapPeerTracker = K.createBoundUriTracker();
    let zapPeerAutoMemo = false;

    const VAULT_TIMECHAIN_CACHE = new Map();
    const STATION_CLOCK_OFFSETS = new Map();
    const RECEIPT_LIST_EXPANDED = new Map();
    const RECEIPT_LIST_RENDER_SEQ = new WeakMap();

    function resetReceiptListExpansion(listId = "") {
        if (listId) RECEIPT_LIST_EXPANDED.delete(listId);
        else RECEIPT_LIST_EXPANDED.clear();
    }

    function clearSyncedPocketSnapshot() {
        walletStateSnap = null;
        walletProofStatus = null;
        lastPocketSyncAt = 0;
        expiredPrepSyncTriggeredForWid = "";
    }

    function setDeepLinkController(ctrl) {
        deepLinkCtrl = (ctrl && typeof ctrl === "object") ? ctrl : null;
    }

    const hasPendingDeepLink = () => Boolean(
        deepLinkCtrl && typeof deepLinkCtrl.hasPending === "function" && deepLinkCtrl.hasPending()
    );

    function syncPendingDeepLinkNotice(scrollIntoView = false) {
        if (!hasPendingDeepLink()) return false;
        if (typeof deepLinkCtrl.renderNotice === "function") {
            deepLinkCtrl.renderNotice(Boolean(scrollIntoView));
        }
        return true;
    }

    function tryConsumePendingDeepLink(keepPocketHash = true, forceManual = false) {
        if (!hasPendingDeepLink() || typeof deepLinkCtrl.maybeConsume !== "function") return false;
        return Boolean(deepLinkCtrl.maybeConsume(Boolean(keepPocketHash), Boolean(forceManual)));
    }

    function notifyPaymentSettled(settlementInfo) {
        if (deepLinkCtrl && typeof deepLinkCtrl.onPaymentSettled === "function") {
            try { deepLinkCtrl.onPaymentSettled(settlementInfo || {}); } catch (e) {}
        }
    }

    // --- 2. SHARED DOM, QR STAGE, STORAGE, CLIPBOARD, NAHKAHMOTORS.COM LINKS & RECEIPT/SETTLEMENT PRIMITIVES ---
    function renderQrModeStage({
        format,
        webBtn,
        rawBtn,
        svgSlot,
        uriEl,
        rawNahUri,
        webUri,
        copyBtn = null,
        webCopyLabel = "",
        rawCopyLabel = ""
    }) {
        const useWeb = format !== "raw";
        const activePayload = useWeb ? webUri : rawNahUri;
        if (webBtn) webBtn.classList.toggle("active", useWeb);
        if (rawBtn) rawBtn.classList.toggle("active", !useWeb);
        if (svgSlot) {
            try {
                svgSlot.innerHTML = K.buildQrSvgHtml(activePayload);
            } catch (err) {
                svgSlot.innerHTML = `<div class="fs-xs fw-700 txt-purple">${esc(err.message || "Could not create QR code")}</div>`;
            }
        }
        if (uriEl) uriEl.textContent = activePayload;
        const desiredLabel = useWeb ? webCopyLabel : rawCopyLabel;
        if (copyBtn && desiredLabel) {
            const modeChanged = Boolean(copyBtn.dataset.modeLabel && copyBtn.dataset.modeLabel !== desiredLabel);
            copyBtn.dataset.modeLabel = desiredLabel;
            if (modeChanged) {
                copyBtn.dataset.copySeq = String(Number(copyBtn.dataset.copySeq || 0) + 1);
                delete copyBtn.dataset.origLabel;
                copyBtn.textContent = desiredLabel;
            } else if (copyBtn.dataset.origLabel) {
                copyBtn.dataset.origLabel = desiredLabel;
            } else {
                copyBtn.textContent = desiredLabel;
            }
        }
        return activePayload;
    }

    function initTactilePressEngine() {
        const PRESS_SEL = ".tab-btn, .btn-primary, .btn-orange, .btn-dark, .btn-green, .btn-coral, .btn-cream, .btn-zap, .az-key-btn, .bip39-suggest-btn, .zap-chip, .zap-inline-btn, .zap-mini-btn";
        let pressedEl = null;
        const clearPressed = () => {
            if (pressedEl) {
                pressedEl.classList.remove("is-pressed");
                pressedEl = null;
            }
        };
        document.addEventListener("pointerdown", (e) => {
            clearPressed();
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            const hit = targetEl.closest(PRESS_SEL);
            if (hit && !hit.disabled) {
                pressedEl = hit;
                hit.classList.add("is-pressed");
            }
        }, { passive: true });
        ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => {
            document.addEventListener(ev, clearPressed, { passive: true });
        });
    }

    function bindEnterKey(elOrId, handler) {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el || typeof handler !== "function") return;
        el.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.isComposing && !e.repeat) {
                e.preventDefault();
                handler();
            }
        });
    }

    function scrollElementIntoViewSmooth(elOrId, blockMode = "start") {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return;
        setTimeout(() => {
            try { el.scrollIntoView({ behavior: "smooth", block: blockMode }); } catch (e) {}
        }, 40);
    }

    function readStorageStr(key) {
        try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
    }

    function readStorageJsonArray(key) {
        const raw = readStorageStr(key);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }

    function writeStorageStr(key, val) {
        try {
            if (!val) localStorage.removeItem(key);
            else localStorage.setItem(key, String(val));
            return true;
        } catch (e) {
            return false;
        }
    }

    const canPersistPrivatePrefs = () => !(unlockedAccount && isStatelessSession);

    function maybePersistVerifiedStation(storageKey, normUrl, urlBind, health) {
        const verifiedOk = Boolean(
            normUrl && (!urlBind || urlBind.ok) && health && health.proofsOk && !health.confirmedDeficit
        );
        if (verifiedOk && canPersistPrivatePrefs() && storageKey) {
            writeStorageStr(storageKey, normUrl);
        }
        return verifiedOk;
    }

    function shouldRefreshStationInfo(infoObj, lastFetchedAtMs, isManual = false, unsyncedTtlMs = 0, nowMs = Date.now()) {
        if (isManual || !infoObj) return true;
        const ageMs = nowMs - Number(lastFetchedAtMs || 0);
        if (infoObj.indexer_synced === false) {
            return unsyncedTtlMs > 0 ? ageMs >= unsyncedTtlMs : true;
        }
        return ageMs >= INFO_POR_REFRESH_TTL_MS;
    }

    function copyTextWithFeedback(text, btnEl = null, copiedLabel = "✓ COPIED!") {
        const str = String(text ?? "");
        if (!str) return;
        const flash = () => {
            if (!btnEl) return;
            const seq = String(Number(btnEl.dataset.copySeq || 0) + 1);
            btnEl.dataset.copySeq = seq;
            const prev = btnEl.dataset.origLabel || btnEl.textContent;
            btnEl.dataset.origLabel = prev;
            btnEl.textContent = copiedLabel;
            setTimeout(() => {
                if (btnEl.dataset.copySeq !== seq) return;
                btnEl.textContent = btnEl.dataset.origLabel || prev;
                delete btnEl.dataset.origLabel;
            }, 2000);
        };
        const fallback = () => {
            try {
                const ta = document.createElement("textarea");
                ta.value = str;
                ta.setAttribute("readonly", "");
                ta.style.position = "fixed";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, str.length);
                document.execCommand("copy");
                document.body.removeChild(ta);
                flash();
            } catch (e) {}
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(str).then(flash).catch(fallback);
        } else {
            fallback();
        }
    }

    function formatInputDigitsAsNah(inpEl) {
        if (!inpEl) return;
        const digits = String(inpEl.value || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 14);
        inpEl.value = digits ? BigInt(digits).toLocaleString("en-US") : "";
    }

    function formatAddressHighlight(addr) {
        const clean = String(addr ?? "").trim();
        if (clean.length < 16) return esc(clean);
        return `<span class="addr-edge">${esc(clean.slice(0, 6))}</span>${esc(clean.slice(6, -6))}<span class="addr-edge">${esc(clean.slice(-6))}</span>`;
    }

    function shortAddrText(addr) {
        const clean = String(addr ?? "").trim();
        if (!clean) return "";
        return clean.length > 18 ? `${clean.slice(0, 8)}...${clean.slice(-6)}` : clean;
    }

    const shortAddress = (addr) => esc(shortAddrText(addr));

    function timechainTxLinkHtml(txid, labelText = "nahkahmotors.com ↗", className = "txt-blue fw-700") {
        const cleanTx = K.cleanHex64(txid) || String(txid ?? "").trim();
        const clsAttr = className ? ` class="${esc(className)}"` : "";
        const titleAttr = cleanTx
            ? ` title="Verify TxID ${esc(cleanTx)} on Bitcoin Sat Nah Sovereign Explorer (nahkahmotors.com)"`
            : ` title="Open Bitcoin Sat Nah Sovereign Explorer (nahkahmotors.com)"`;
        return `<a href="${NAHKAH_EXPLORER_URL}" target="_blank" rel="noopener noreferrer"${clsAttr}${titleAttr}>${esc(labelText)}</a>`;
    }

    function timechainAddrLinkHtml(addr, labelText = "", className = "txt-blue fw-700") {
        const rawAddr = String(addr ?? "").trim();
        const cleanAddr = /^(?:bc1|tb1|bcrt1)/i.test(rawAddr) ? rawAddr.toLowerCase() : rawAddr;
        const text = labelText || `${shortAddrText(cleanAddr)} (nahkahmotors.com ↗)`;
        const clsAttr = className ? ` class="${esc(className)}"` : "";
        const titleAttr = cleanAddr
            ? ` title="Verify ${esc(cleanAddr)} on Bitcoin Sat Nah Sovereign Explorer (nahkahmotors.com)"`
            : ` title="Open Bitcoin Sat Nah Sovereign Explorer (nahkahmotors.com)"`;
        return `<a href="${NAHKAH_EXPLORER_URL}" target="_blank" rel="noopener noreferrer"${clsAttr}${titleAttr}>${esc(text)}</a>`;
    }

    function formatLocalTime(unixSec, includeSeconds = false) {
        const ts = Number(unixSec || 0);
        if (!ts || !Number.isFinite(ts)) return "Just now";
        try {
            const d = new Date(ts * 1000);
            if (Number.isNaN(d.getTime())) return "";
            const now = new Date();
            const sameYear = d.getFullYear() === now.getFullYear();
            const dateOpts = sameYear
                ? { month: "short", day: "numeric" }
                : { month: "short", day: "numeric", year: "numeric" };
            const timeOpts = includeSeconds
                ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
                : { hour: "2-digit", minute: "2-digit" };
            return `${d.toLocaleDateString([], dateOpts)}, ${d.toLocaleTimeString([], timeOpts)}`;
        } catch (e) {
            return "";
        }
    }

    function formatFeeRatePlain(ppm) {
        const n = Number(ppm ?? 0);
        if (!Number.isFinite(n) || n <= 0) return "0% (FREE)";
        const pct = (n / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        return `${pct}%`;
    }

    function formatShopChipLabel(stationUrl) {
        try {
            const u = new URL(stationUrl);
            return `${u.host}${(u.pathname || "").replace(/\/+$/, "")}`;
        } catch (e) {
            return String(stationUrl || "").replace(/^https?:\/\//i, "");
        }
    }

    function buildAcquireNahLinksHtml() {
        return `<a href="https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700">Satflow ↗</a> or <a href="https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700">UniSat ↗</a>`;
    }

    function stationEndpointUrl(stationUrl, path) {
        const norm = K.normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        return `${norm}${path.startsWith("/") ? path : "/" + path}`;
    }

    function buildReceiptProofUrl(stationUrl, transferId) {
        const tid = K.normLower(transferId);
        if (!K.isHexStr(tid, 32)) return "";
        try {
            return stationEndpointUrl(stationUrl, `/station/v1/receipt/${tid}`);
        } catch (e) {
            return "";
        }
    }

    function renderReceiptProofAnchorHtml(stationUrl, transferId, onDarkBg = false) {
        const proofUrl = buildReceiptProofUrl(stationUrl, transferId);
        if (!proofUrl) return "";
        if (onDarkBg) {
            return ` • <a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" class="txt-white fw-700">Receipt ↗</a>`;
        }
        return `<a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" class="receipt-proof-link" title="Open signed Station receipt">Receipt ↗</a>`;
    }

    function renderReceiptCodeAndProofHtml(tx, stationUrl, sigOk, inspectableCodes = false) {
        const tid = K.normLower(tx && tx.transfer_id);
        const matchCode = K.formatReceiptMatchCode(tid);
        const codeTagHtml = (inspectableCodes && K.isHexStr(tid, 32))
            ? `<button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}" title="Inspect Receipt ${esc(tid)}">${esc(matchCode)}</button>`
            : `<span class="receipt-code-tag">${esc(matchCode)}</span>`;
        const sigHtml = sigOk
            ? `<span class="txt-blue fs-xs fw-700"> ✓</span>`
            : `<span class="txt-purple fs-xs fw-700"> 🚨 UNVERIFIED SIGNATURE</span>`;
        const linkHtml = renderReceiptProofAnchorHtml(stationUrl, tid, false);
        return ` ${codeTagHtml}${sigHtml}${linkHtml}`;
    }

    function renderPendingSettlementsHtml({
        pendingDeposits = [],
        pendingWithdrawals = [],
        prepExpiresInSec = null,
        allowCancelPrep = false,
        showExplorerLinks = true,
        includeSeconds = false,
        cardExtraClass = ""
    } = {}) {
        const deps = Array.isArray(pendingDeposits) ? pendingDeposits : [];
        const wds = Array.isArray(pendingWithdrawals) ? pendingWithdrawals : [];
        if (!deps.length && !wds.length) return "";

        const extraCls = cardExtraClass ? ` ${cardExtraClass}` : "";
        const explorerBtn = (txid) => (showExplorerLinks ? ` ${timechainTxLinkHtml(txid, "Explorer ↗", "zap-mini-btn")}` : "");
        const cards = [];

        for (const d of deps) {
            if (!d) continue;
            const subLine = includeSeconds
                ? `${esc(formatLocalTime(d.created_at, true))} • Waiting for 3 confirmations`
                : "Credits automatically after 3 Bitcoin timechain confirmations.";
            cards.push(`
                <div class="pending-card pending-topup flex-between${extraCls}">
                    <div>
                        <strong class="txt-blue">📥 Top-Up Confirming (+${K.formatNahInt(d.amount_nah)})</strong>
                        <div class="fs-xs">${subLine}</div>
                    </div>
                    <div class="btn-row">
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(d.txid)}">📋 COPY TxID</button>${explorerBtn(d.txid)}
                    </div>
                </div>
            `);
        }

        for (const w of wds) {
            if (!w) continue;
            if (w.status === "PREPARED") {
                if (allowCancelPrep) {
                    const remLbl = (prepExpiresInSec !== null && prepExpiresInSec > 0) ? `${prepExpiresInSec}s left` : "expiring...";
                    cards.push(`
                        <div class="pending-card pending-lock flex-between${extraCls}">
                            <div>
                                <strong class="txt-purple">⏳ Prepared Withdrawal Lock (-${K.formatNahInt(w.amount_nah)} • ${esc(remLbl)})</strong>
                                <div class="fs-xs">Finish confirming in Withdraw or cancel to release your fee coin.</div>
                            </div>
                            <button type="button" class="zap-mini-btn txt-purple" data-cancel-prep-wid="${esc(w.withdrawal_id)}">✕ CANCEL</button>
                        </div>
                    `);
                } else {
                    cards.push(`
                        <div class="pending-card pending-lock flex-between${extraCls}">
                            <div>
                                <strong class="txt-purple">⏳ Prepared Withdrawal Lock (-${K.formatNahInt(w.amount_nah)})</strong>
                                <div class="fs-xs">To ${shortAddress(w.recipient_address)} • ${esc(formatLocalTime(w.created_at, includeSeconds))}</div>
                            </div>
                            <div class="btn-row">
                                <button type="button" class="zap-mini-btn" data-copy-text="${esc(w.txid)}">📋 COPY TxID</button>${explorerBtn(w.txid)}
                            </div>
                        </div>
                    `);
                }
            } else {
                const subLine = includeSeconds
                    ? `To ${shortAddress(w.recipient_address)} • ${esc(formatLocalTime(w.created_at, true))}`
                    : `To ${shortAddress(w.recipient_address)} • Confirming (3 blocks)`;
                cards.push(`
                    <div class="pending-card flex-between${extraCls}">
                        <div>
                            <strong>📤 Bitcoin Timechain Withdrawal Confirming (-${K.formatNahInt(w.amount_nah)})</strong>
                            <div class="fs-xs">${subLine}</div>
                        </div>
                        <div class="btn-row">
                            <button type="button" class="zap-mini-btn" data-copy-text="${esc(w.txid)}">📋 COPY TxID</button>${explorerBtn(w.txid)}
                        </div>
                    </div>
                `);
            }
        }
        return cards.join("");
    }

    function describeWalletTransferRow(tx, perspectiveAddr, {
        coldAddress = "",
        renderPeerActionsFn = null
    } = {}) {
        const cleanSelf = K.normLower(perspectiveAddr);
        const cleanCold = K.normLower(coldAddress);
        const rail = String((tx && tx.rail) || "").trim().toUpperCase();
        const isDep = rail === "POCKET_DEPOSIT";
        const isWd = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
        const senderClean = K.normLower(tx && tx.sender_address);
        const recipClean = K.normLower(tx && tx.recipient_address);
        const isSent = !isDep && senderClean === cleanSelf;
        const isIncomingOnChainWd = isWd && !isSent;

        const peerAddr = isSent ? recipClean : senderClean;
        const isPeerCold = Boolean(cleanCold && peerAddr === cleanCold);
        const peerHandle = isPeerCold ? "Shop Cold Register" : findSavedPeerHandle(peerAddr);
        const peerDisplay = peerHandle ? `${esc(peerHandle)} (${shortAddress(peerAddr)})` : shortAddress(peerAddr);
        const hasActionHook = typeof renderPeerActionsFn === "function";
        const peerActionsHtml = (hasActionHook && !isDep && peerAddr !== cleanSelf)
            ? renderPeerActionsFn(peerAddr, isPeerCold)
            : "";

        let sign = isSent ? "-" : "+";
        let amountClass = isSent ? "txt-gold" : "txt-blue";
        let actionHtml;

        if (isDep) {
            actionHtml = "📥 Bitcoin Timechain Top-Up Credited";
        } else if (isIncomingOnChainWd) {
            sign = "💎 ";
            amountClass = "txt-blue";
            actionHtml = hasActionHook
                ? `⛓️ Bitcoin Timechain Payout from ${peerDisplay}${peerActionsHtml}`
                : `⛓️ Bitcoin Timechain Payout from ${peerDisplay} (to your bc1p wallet)`;
        } else if (isWd) {
            const targetLabel = peerAddr === cleanSelf ? (hasActionHook ? "Self (bc1p)" : "Self") : peerDisplay;
            actionHtml = `📤 Bitcoin Timechain Payout to ${targetLabel}${peerActionsHtml}`;
        } else if (isSent) {
            actionHtml = `${hasActionHook ? "⚡ Sent to" : "⚡ Zapped"} ${peerDisplay}${peerActionsHtml}`;
        } else {
            actionHtml = `⚡ Received from ${peerDisplay}${peerActionsHtml}`;
        }

        const feeBig = K.nahBig(tx && tx.operator_fee_nah);
        const feeHtml = (isSent && feeBig > 0n)
            ? (hasActionHook ? ` <span class="txt-muted">• Fee: ${esc(K.formatNahInt(feeBig))}</span>` : esc(` • Fee: ${K.formatNahInt(feeBig)}`))
            : "";
        return { sign, amountClass, badgeHtml: "", subHtml: `${actionHtml}${feeHtml}` };
    }

    async function renderVerifiedReceiptList({
        containerEl,
        txList,
        limit = 16,
        maxLimit = 50,
        stationPubkeyHex,
        stationUrl,
        emptyHtml,
        includeSeconds = false,
        inspectableCodes = false,
        isStaleFn,
        describeTxFn
    }) {
        if (!containerEl) return;
        const myListSeq = (RECEIPT_LIST_RENDER_SEQ.get(containerEl) || 0) + 1;
        RECEIPT_LIST_RENDER_SEQ.set(containerEl, myListSeq);
        const isRenderStale = () => (
            RECEIPT_LIST_RENDER_SEQ.get(containerEl) !== myListSeq ||
            (typeof isStaleFn === "function" && isStaleFn())
        );

        const hardCap = Math.max(1, Math.min(50, Number(maxLimit) || 50));
        const compactCap = Math.max(1, Math.min(hardCap, Number(limit) || 16));
        const cappedList = Array.isArray(txList) ? txList.slice(0, hardCap) : [];
        if (!cappedList.length || !stationPubkeyHex) {
            containerEl.innerHTML = emptyHtml;
            return;
        }

        const listKey = containerEl.id || "receipt-list-default";
        const canExpand = cappedList.length > compactCap;
        const isExpanded = canExpand && Boolean(RECEIPT_LIST_EXPANDED.get(listKey));
        const visibleList = isExpanded ? cappedList : cappedList.slice(0, compactCap);

        const rows = [];
        for (const tx of visibleList) {
            const sigOk = await K.verifyPaymentReceipt(tx, stationPubkeyHex);
            if (isRenderStale()) return;
            const meta = describeTxFn(tx);
            const amtCls = sigOk ? (meta.amountClass || "txt-blue") : "txt-purple";
            rows.push(`
                <div class="receipt-row flex-between">
                    <div class="flex-1">
                        <strong class="mono ${esc(amtCls)}">${esc(meta.sign || "+")}${K.formatNahInt(tx.amount_nah)}</strong>${renderReceiptCodeAndProofHtml(tx, stationUrl, sigOk, inspectableCodes)}${meta.badgeHtml || ""}
                        <div class="fs-xs">${meta.subHtml || ""}</div>
                    </div>
                    <span class="fs-xs txt-muted nowrap">${esc(formatLocalTime(tx.created_at, includeSeconds))}</span>
                </div>
            `);
        }

        if (canExpand) {
            const toggleLabel = isExpanded
                ? `▲ SHOW COMPACT VIEW (LATEST ${compactCap})`
                : `▼ SHOW LATEST ${cappedList.length} TRANSACTIONS`;
            rows.push(`
                <div class="mt-2">
                    <button type="button" class="btn-cream btn-compact" style="width: 100%;" data-toggle-receipt-list="${esc(listKey)}">
                        ${esc(toggleLabel)}
                    </button>
                </div>
            `);
        }

        if (isRenderStale()) return;
        containerEl.innerHTML = rows.join("");

        const toggleBtn = containerEl.querySelector("button[data-toggle-receipt-list]");
        if (toggleBtn) {
            toggleBtn.onclick = () => {
                touchActivity();
                RECEIPT_LIST_EXPANDED.set(listKey, !isExpanded);
                renderVerifiedReceiptList({
                    containerEl,
                    txList: cappedList,
                    limit: compactCap,
                    maxLimit: hardCap,
                    stationPubkeyHex,
                    stationUrl,
                    emptyHtml,
                    includeSeconds,
                    inspectableCodes,
                    isStaleFn,
                    describeTxFn
                }).catch(() => {});
            };
        }
    }

    function setNoticeBox(elOrId, htmlMsg, isError = false, scrollPolicy = "none") {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return;
        const msg = String(htmlMsg ?? "").trim();
        if (!msg) {
            el.style.display = "none";
            el.innerHTML = "";
            return;
        }
        el.classList.toggle("notice-error", Boolean(isError));
        el.style.display = "block";
        el.innerHTML = msg;
        if (scrollPolicy === "always") scrollElementIntoViewSmooth(el, "nearest");
    }

    const renderErrorNoticeHtml = (msg) => `<div class="notice-box notice-error notice-tight">❌ ${esc(msg || "Action failed")}</div>`;
    const showPocketNotice = (htmlMsg, isError = false, scrollIntoView = false) => setNoticeBox("pocket-status-msg", htmlMsg, isError, scrollIntoView ? "always" : "none");
    const hidePocketNotice = () => setNoticeBox("pocket-status-msg", "");

    function clearTransientPocketNotice() {
        if (!syncPendingDeepLinkNotice(false)) hidePocketNotice();
    }

    async function withButtonBusy(btnOrId, busyText, asyncFn, restoreText = "") {
        const btn = typeof btnOrId === "string" ? byId(btnOrId) : btnOrId;
        if (btn && btn.disabled) return;
        const origLabel = btn ? (restoreText || btn.textContent) : "";
        try {
            if (btn) {
                btn.disabled = true;
                if (busyText) btn.textContent = busyText;
            }
            return await asyncFn();
        } finally {
            if (btn) {
                btn.disabled = false;
                if (origLabel) btn.textContent = origLabel;
            }
        }
    }

    // --- 3. SAVED STATIONS BAR ---
    function loadSavedShopsFromStorage() {
        const out = [DEFAULT_STATION_URL];
        for (const u of readStorageJsonArray(SAVED_SHOPS_KEY)) {
            try {
                const norm = K.normalizeStationUrl(u, true);
                if (!out.includes(norm)) out.push(norm);
                if (out.length >= 8) break;
            } catch (e) {}
        }
        savedShops = out;
    }

    function saveShopsToStorage() {
        if (!canPersistPrivatePrefs()) return;
        writeStorageStr(SAVED_SHOPS_KEY, JSON.stringify(savedShops.slice(0, 8)));
    }

    function rememberVerifiedShop(normUrl) {
        if (!normUrl) return;
        if (!savedShops.includes(normUrl)) {
            savedShops.push(normUrl);
            if (savedShops.length > 8) {
                savedShops = [DEFAULT_STATION_URL, ...savedShops.filter((u) => u !== DEFAULT_STATION_URL).slice(-7)];
            }
            saveShopsToStorage();
        }
        renderSavedShopsBar();
    }

    function removeSavedShop(rawUrl) {
        let norm = String(rawUrl || "").trim();
        try { norm = K.normalizeStationUrl(norm, true); } catch (e) {}
        if (!norm || norm === DEFAULT_STATION_URL) return;
        savedShops = savedShops.filter((u) => u !== norm);
        saveShopsToStorage();
        renderSavedShopsBar();
    }

    function renderSavedShopsBar() {
        const bar = byId("pocket-saved-shops");
        if (!bar) return;
        if (savedShops.length <= 1 && activePocketStationUrl === DEFAULT_STATION_URL) {
            bar.style.display = "none";
            bar.innerHTML = "";
            return;
        }
        const list = savedShops.includes(activePocketStationUrl) ? savedShops : [...savedShops, activePocketStationUrl];
        bar.style.display = "flex";
        bar.innerHTML = `<span class="saved-shops-label">STATIONS:</span>` + list.map((u) => {
            const isAct = u === activePocketStationUrl;
            const delBtn = u !== DEFAULT_STATION_URL
                ? `<button type="button" class="shop-chip-del" data-remove-shop="${esc(u)}" title="Remove saved Station">✕</button>`
                : "";
            return `<span class="shop-chip-wrap${isAct ? " active" : ""}"><button type="button" class="shop-chip-btn" data-switch-station="${esc(u)}">${esc(formatShopChipLabel(u))}</button>${delBtn}</span>`;
        }).join("");
    }

    // --- 4. STATION TRANSPORT (GET QUOTES + POST ACTIONS), UNIFIED POR GATE & SWITCHER ---
    const getActivePocketStationUrl = () => activePocketStationUrl;
    const setActivePocketStationUrl = (normUrl) => { activePocketStationUrl = normUrl; };
    const getPocketStationInfo = () => pocketStationInfo;
    const getStationColdAddress = (infoObj = pocketStationInfo) => K.normLower(infoObj && infoObj.cold_address);

    function getValidStationColdAddress(infoObj = pocketStationInfo) {
        const coldAddr = getStationColdAddress(infoObj);
        return (K.isValidP2trAddress(coldAddr) && !K.getForbiddenRecipientReason(coldAddr, infoObj)) ? coldAddr : "";
    }

    function hasStationIdentityChanged(prevInfo, nextInfo) {
        if (!prevInfo || !nextInfo) return false;
        const prevPk = K.normLower(prevInfo.station_pubkey_hex);
        const prevV = K.normLower(prevInfo.vault_address);
        return Boolean((prevPk && K.normLower(nextInfo.station_pubkey_hex) !== prevPk) || (prevV && K.normLower(nextInfo.vault_address) !== prevV));
    }

    function getPolicyBound(infoObj, key, fallbackBig) {
        const raw = infoObj && infoObj.treasury_policy && infoObj.treasury_policy[key];
        const parsed = K.parseNonNegBigInt(raw, K.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed > 0n) ? parsed : BigInt(fallbackBig);
    }

    function getEffectiveOpenFloor(infoObj = pocketStationInfo) {
        const baseFloor = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const effParsed = K.parseNonNegBigInt(infoObj && infoObj.effective_new_pocket_floor_nah, K.MAX_NAH_SUPPLY);
        return (effParsed !== null && effParsed > baseFloor) ? effParsed : baseFloor;
    }

    function getPocketZapFloorBounds(infoObj = pocketStationInfo) {
        const baseFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const openFloorBig = getEffectiveOpenFloor(infoObj);
        const minTapBig = getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const maxPayBig = getPolicyBound(infoObj, "max_payment_nahs", K.MAX_NAH_SUPPLY);
        const sendFeePpm = Number((infoObj && infoObj.fee_schedule && infoObj.fee_schedule.send_fee_ppm) ?? 1);
        const minTapFeeBig = K.computeOperatorFeeNah(minTapBig, sendFeePpm);
        const minTapTotalDebitBig = minTapBig + minTapFeeBig;
        const minKeepOpenZapBig = baseFloorBig + minTapTotalDebitBig;
        const minFirstZapReadyBig = openFloorBig > minKeepOpenZapBig ? openFloorBig : minKeepOpenZapBig;
        return {
            baseFloorBig, openFloorBig, minTapBig, minTapFeeBig,
            minTapTotalDebitBig, maxPayBig, sendFeePpm,
            minKeepOpenZapBig, minFirstZapReadyBig
        };
    }

    function isSponsoredWithdrawReadyOnStation(infoObj = pocketStationInfo) {
        if (!infoObj || typeof infoObj !== "object" || infoObj.sponsored_withdraw_available === false) return false;
        const fs = infoObj.fee_schedule || {};
        if (K.nahBig(fs.sponsored_nah_per_ksat) <= 0n || String(infoObj.status || "").toUpperCase() === "LOW_FEE_SATS") return false;
        const maxRate = Number(fs.sponsored_max_feerate || 0);
        const curHalfHour = Number((infoObj.feerates_sat_vb && infoObj.feerates_sat_vb.half_hour_sat_vb) || 0);
        if (maxRate > 0 && curHalfHour > maxRate) return false;
        if (infoObj.usable_sats !== undefined && infoObj.usable_sats !== null) {
            const usableSats = K.parseNonNegBigInt(infoObj.usable_sats, K.MAX_SATS_SUPPLY) ?? 0n;
            const trustedMemSats = K.parseNonNegBigInt(infoObj.trusted_mempool_sats ?? 0, K.MAX_SATS_SUPPLY) ?? 0n;
            if (usableSats < SPONSORED_MIN_USABLE_SATS || (usableSats + trustedMemSats) < SPONSORED_VAULT_FLOOR_SATS) {
                return false;
            }
        }
        return true;
    }

    function isTimechainRailPreference(railStr) {
        const r = String(railStr || "").trim().toUpperCase();
        return r === "POCKET_WITHDRAW" || r === "SPONSORED_WITHDRAW" || r === "WITHDRAW" || r === "TIMECHAIN" || r === "L1";
    }

    function getNewestVerifiedPorMeta() {
        const infoRoot = pocketStationInfo && pocketStationInfo.por_root;
        const stateProof = (walletProofStatus && walletProofStatus.ok && walletStateSnap && walletStateSnap.por_proof)
            ? walletStateSnap.por_proof
            : null;
        const infoSeq = Number((infoRoot && infoRoot.por_seq) || 0);
        const stateSeq = Number((stateProof && stateProof.por_seq) || 0);
        return (stateProof && stateSeq >= infoSeq) ? stateProof : infoRoot;
    }

    function normalizeClockKey(stationUrl) {
        const raw = String(stationUrl || activePocketStationUrl || "").trim();
        if (!raw) return "";
        try { return K.normalizeStationUrl(raw, true); } catch (e) { return raw; }
    }

    function getServerClockOffsetSec(stationUrl = activePocketStationUrl) {
        const key = normalizeClockKey(stationUrl);
        return key ? (STATION_CLOCK_OFFSETS.get(key) || 0) : 0;
    }

    function updateServerClockOffset(stationUrl, srvUnixSec) {
        const srv = Number(srvUnixSec || 0);
        if (!Number.isFinite(srv) || srv <= 1700000000) return;
        const key = normalizeClockKey(stationUrl);
        if (!key) return;
        const rawDelta = Math.round(srv - (Date.now() / 1000));
        const clamped = Math.max(-MAX_CLOCK_OFFSET_SEC, Math.min(MAX_CLOCK_OFFSET_SEC, rawDelta));
        K.putBoundedLru(STATION_CLOCK_OFFSETS, key, clamped, 32);
    }

    function serverTsToLocalMs(serverUnixSec, fallbackDurationSec = 120, stationUrl = activePocketStationUrl) {
        const nowMs = Date.now();
        const srvSec = Number(serverUnixSec || 0);
        if (!Number.isFinite(srvSec) || srvSec <= 1700000000) {
            return nowMs + Math.max(5, Number(fallbackDurationSec) || 120) * 1000;
        }
        const rawLocalMs = (srvSec - getServerClockOffsetSec(stationUrl)) * 1000;
        if (rawLocalMs <= (nowMs - 5000)) return nowMs;
        return nowMs + Math.max(2000, Math.min(3600000, rawLocalMs - nowMs));
    }

    async function requestStationJson(stationUrl, path, options = {}, timeoutMs = 10000) {
        const normSt = K.normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const url = `${normSt}${path.startsWith("/") ? path : "/" + path}`;
        let res;
        try {
            res = await K.requestRawWithTimeout(url, { cache: "no-store", ...options }, timeoutMs);
        } catch (err) {
            if (err && err.isTimeout) throw new Error("Station request timed out — check your connection and retry.");
            throw err;
        }
        const trimmed = (await res.text()).trim();
        const ct = K.normLower(res.headers.get("content-type"));
        const looksJson = ct.includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[");

        let parsed = trimmed;
        if (looksJson && trimmed) {
            try { parsed = JSON.parse(trimmed); } catch (parseErr) {
                if (res.ok) throw new Error("Received an unreadable response from the Station.");
            }
        }
        if (!res.ok) {
            const errMsg = (parsed && typeof parsed === "object" && parsed.error)
                ? String(parsed.error)
                : (trimmed ? trimmed.slice(0, 140) : `HTTP ${res.status}`);
            const httpErr = new Error(errMsg);
            httpErr.status = res.status;
            httpErr.isClientReject = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
            throw httpErr;
        }
        if (parsed && typeof parsed === "object" && parsed.server_unix_time) {
            updateServerClockOffset(normSt, parsed.server_unix_time);
        }
        return parsed;
    }

    const fetchStationJson = async (stationUrl, path, timeoutMs = 10000) =>
        await requestStationJson(stationUrl, path, { method: "GET", headers: { "Accept": "application/json" } }, timeoutMs);

    async function fetchStateAndFreshInfo({
        stationUrl,
        address,
        curStationInfo,
        shouldRefreshInfo = false,
        requestStartedAtMs = Date.now()
    }) {
        let [stSnap, freshInfo] = await Promise.all([
            fetchStationJson(stationUrl, `/station/v1/state/${encodeURIComponent(address)}`, 10000),
            shouldRefreshInfo ? fetchStationJson(stationUrl, "/station/v1/info", 10000).catch(() => null) : Promise.resolve(null)
        ]);
        if (!stSnap || typeof stSnap !== "object" || !stSnap.por_proof || typeof stSnap.por_proof !== "object") {
            throw new Error("Station returned an incomplete wallet state response.");
        }
        const prevInfoLiab = K.nahBig(
            (curStationInfo && curStationInfo.por_root && curStationInfo.por_root.por_total_liabilities_nah) ??
            (curStationInfo && curStationInfo.pocket_liabilities_nahs)
        );
        const snapLiab = K.nahBig(stSnap.por_proof.por_total_liabilities_nah);
        if (!freshInfo && curStationInfo && snapLiab > prevInfoLiab) {
            freshInfo = await fetchStationJson(stationUrl, "/station/v1/info", 10000).catch(() => null);
        }
        const validFreshInfo = (freshInfo && typeof freshInfo === "object" && freshInfo.vault_address && freshInfo.station_pubkey_hex)
            ? freshInfo
            : null;

        let freshUrlBind = null;
        let infoRootCheck = null;
        if (validFreshInfo && !hasStationIdentityChanged(curStationInfo, validFreshInfo)) {
            const ver = await verifyStationInfoRoot(stationUrl, validFreshInfo, requestStartedAtMs, stSnap.por_proof);
            freshUrlBind = ver.urlBind;
            infoRootCheck = ver.rootProof;
        }
        return { stSnap, freshInfo: validFreshInfo, freshUrlBind, infoRootCheck };
    }

    // Read-only quotes use GET /station/v1/quote (zero CORS preflight; uses 360/min GET bucket instead of 180/min POST payment bucket)
    async function fetchStationQuote(stationUrl, params = {}, timeoutMs = 10000) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params || {})) {
            if (v !== null && v !== undefined && String(v).trim() !== "") {
                qs.set(k, String(v).trim());
            }
        }
        const suffix = qs.toString();
        return await fetchStationJson(stationUrl, `/station/v1/quote${suffix ? "?" + suffix : ""}`, timeoutMs);
    }

    const postStationJson = async (stationUrl, path, payload, timeoutMs = 12000) =>
        await requestStationJson(stationUrl, path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify(payload || {})
        }, timeoutMs);

    async function postSignedPocketAction({ path, action, parts, payload, stationUrl = activePocketStationUrl, stationPubkeyHex = "", expectedAddress = "" }) {
        const pkHex = stationPubkeyHex || (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || "";
        const auth = await K.buildSignedStationAuth({
            stationPubkeyHex: pkHex,
            action,
            parts,
            serverTimeOffsetSec: getServerClockOffsetSec(stationUrl),
            expectedAddress
        });
        return await postStationJson(stationUrl, path, { ...payload, ...auth }, K.HTTP_CEREMONY_TIMEOUT_MS);
    }

    function buildSafeBoundSwitchBtn(currentUrl, urlBind, dataAttr, btnLabel) {
        if (!urlBind || urlBind.ok || !urlBind.bindUrl || !K.canSwitchToStationUrl(urlBind.bindUrl, currentUrl)) return "";
        return `<div class="chip-row"><button type="button" class="zap-inline-btn" ${dataAttr}="${esc(urlBind.bindUrl)}">🔄 ${esc(btnLabel)} (${esc(formatShopChipLabel(urlBind.bindUrl))})</button></div>`;
    }

    function describeStationStatus({
        currentUrl,
        stationInfo,
        urlBind,
        health,
        switchAttr = "data-switch-station",
        switchLabel = "SWITCH TO VERIFIED STATION ADDRESS"
    }) {
        const h = health || {};
        const fixBtnHtml = buildSafeBoundSwitchBtn(currentUrl, urlBind, switchAttr, switchLabel);
        const privTag = (urlBind && urlBind.privateUnbound) ? " • Private Station" : "";

        if (urlBind && !urlBind.ok) {
            return {
                toneClass: "txt-purple",
                fixBtnHtml,
                pocketHtml: `<span class="txt-purple fw-700">🛡️ Address Mismatch:</span> ${esc(urlBind.reason)}${fixBtnHtml}`,
                posHeadHtml: `<span class="txt-purple fw-700">🛡️ Address Mismatch: ${esc(urlBind.reason)}</span>`,
                statusKey: `URL:${urlBind.reason}`
            };
        }
        if (!h.proofsOk || h.confirmedDeficit) {
            const alertTxt = h.reason || "Station reserve proof check failed.";
            return {
                toneClass: "txt-purple",
                fixBtnHtml: "",
                pocketHtml: `<span class="txt-purple fw-700">🚨 Reserve Alert:</span> ${esc(alertTxt)}`,
                posHeadHtml: `<span class="txt-purple fw-700">🚨 Reserve Alert: ${esc(alertTxt)}</span>`,
                statusKey: `ALERT:${alertTxt}`
            };
        }
        if (stationInfo && stationInfo.indexer_synced === false) {
            const syncNote = stationInfo.status_note || "Catching up with the latest Bitcoin timechain block";
            return {
                toneClass: "txt-gold",
                fixBtnHtml: "",
                pocketHtml: `<span class="txt-gold fw-700">⏳ ${esc(syncNote)}</span>`,
                posHeadHtml: `<span class="txt-gold fw-700">⏳ Register Syncing • ${esc(syncNote)}${esc(privTag)}</span>`,
                statusKey: `SYNC:${syncNote}`
            };
        }
        if (h.explorerOfflineOnly) {
            const offTxt = h.reason || "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
            return {
                toneClass: "txt-gold",
                fixBtnHtml: "",
                pocketHtml: `<span class="txt-gold fw-700">⏳ ${esc(offTxt)}</span>`,
                posHeadHtml: `<span class="txt-gold fw-700">⏳ Register Ready • Signed Proof OK (Bitcoin Timechain Check Pending)${esc(privTag)}</span>`,
                statusKey: "EXP_OFFLINE"
            };
        }

        const stCode = String((stationInfo && stationInfo.status) || "HEALTHY").toUpperCase();
        if (stationInfo && (stCode !== "HEALTHY" || stationInfo.workers_healthy === false)) {
            const opNote = String(stationInfo.status_note || h.reason || "Station maintenance notice.").trim();
            return {
                toneClass: "txt-blue",
                fixBtnHtml: "",
                pocketHtml: `<span class="txt-blue fw-700">✓ 1-for-1 Bitcoin Timechain Vault Verified</span>${esc(privTag)}<div class="mt-2"><span class="txt-gold fw-700">⚠️ ${esc(opNote)}</span></div>`,
                posHeadHtml: `<span class="txt-blue fw-700">✓ Register Ready • 1-for-1 Verified${esc(privTag)}</span><div class="fs-xs mt-2"><span class="txt-gold fw-700">⚠️ ${esc(opNote)}</span></div>`,
                statusKey: `WARN:${privTag}:${opNote}`
            };
        }

        return {
            toneClass: "txt-blue",
            fixBtnHtml: "",
            pocketHtml: `<span class="txt-blue fw-700">✓ 1-for-1 Bitcoin Timechain Vault Verified</span>${esc(privTag)}`,
            posHeadHtml: `<span class="txt-blue fw-700">✓ Register Ready • 1-for-1 Verified${esc(privTag)}</span>`,
            statusKey: `OK:${privTag}`
        };
    }

    function isSameSignedPorRootEnvelope(a, b) {
        return Boolean(
            a && b &&
            a.por_seq === b.por_seq &&
            a.por_root_hex === b.por_root_hex &&
            a.por_total_liabilities_nah === b.por_total_liabilities_nah &&
            a.por_leaf_count === b.por_leaf_count &&
            a.por_root_ts === b.por_root_ts &&
            a.por_sig_hex === b.por_sig_hex &&
            a.vault_bind_sig_hex === b.vault_bind_sig_hex
        );
    }

    const resolveStationBindUrl = (stationInfo, urlBind) => (urlBind && urlBind.bindUrl) || String((stationInfo && stationInfo.public_url) || "").trim();

    function porVerifyOpts(bindUrl, reqStartMs = Date.now(), expectedLiabilityBig = undefined, stationUrl = activePocketStationUrl) {
        return {
            expectedLiabilityBig,
            requireVaultBind: true,
            publicUrl: bindUrl,
            serverTimeOffsetSec: getServerClockOffsetSec(stationUrl),
            requestStartedAtMs: reqStartMs
        };
    }

    async function verifyStationInfoRoot(stationUrl, infoObj, reqStartMs = Date.now(), skipIfSameAsProof = null) {
        const urlBind = K.inspectStationUrlBinding(stationUrl, infoObj.public_url);
        if (skipIfSameAsProof && isSameSignedPorRootEnvelope(infoObj.por_root, skipIfSameAsProof)) {
            return { urlBind, rootProof: null };
        }
        const rootProof = await K.verifyPorRootDetailed(
            infoObj.por_root,
            infoObj.station_pubkey_hex,
            infoObj.vault_address,
            porVerifyOpts(resolveStationBindUrl(infoObj, urlBind), reqStartMs, undefined, stationUrl)
        );
        return { urlBind, rootProof };
    }

    async function getCachedOrFreshVaultTimechainStatus(vaultAddress, reqLiabBig, stationSyncedTip = 0, forceRefresh = false, nonBlocking = false) {
        const cleanV = K.normLower(vaultAddress);
        const stTip = Math.max(0, Math.floor(Number(stationSyncedTip || 0)));
        const now = Date.now();
        const cached = VAULT_TIMECHAIN_CACHE.get(cleanV);

        const evaluate = (rawTc) => {
            const reachable = !rawTc.explorerOffline;
            const totalBacked = rawTc.totalBackedVaultNah !== undefined ? rawTc.totalBackedVaultNah : (rawTc.confirmedVaultNah ?? 0n);
            const coversLiabilities = reachable && (totalBacked >= reqLiabBig);
            const deficitNah = coversLiabilities ? 0n : (reachable ? (reqLiabBig - totalBacked) : 0n);
            const reason = !reachable
                ? (rawTc.reason || "Bitcoin timechain explorer temporarily unreachable.")
                : (coversLiabilities
                    ? "Live Bitcoin timechain Vault nahs balance verified."
                    : `Verified Bitcoin timechain Vault (${K.formatNahInt(totalBacked)}) is below Pocket balances (${K.formatNahInt(reqLiabBig)}).`);
            return { ...rawTc, totalBackedVaultNah: totalBacked, reachable, coversLiabilities, deficitNah, reason };
        };

        // Never declare a false deficit from a stale or confirmed-only fast-path cache when Pocket liabilities or Station tip advanced
        const cachedStaleForDeficit = Boolean(
            cached &&
            !cached.val.explorerOffline &&
            (cached.val.totalBackedVaultNah ?? cached.val.confirmedVaultNah ?? 0n) < reqLiabBig &&
            (reqLiabBig > (cached.checkedLiabBig ?? 0n) || stTip > (cached.checkedStationTip || 0) || cached.val.confirmedOnlyFastPath)
        );

        if (!forceRefresh && cached && !cachedStaleForDeficit) {
            const ttlMs = cached.val.explorerOffline ? VAULT_OFFLINE_CACHE_TTL_MS : VAULT_TIMECHAIN_CACHE_TTL_MS;
            if ((now - cached.ts) < ttlMs) return evaluate(cached.val);

            if (nonBlocking) {
                if (!cached.refreshInFlight) {
                    cached.refreshInFlight = true;
                    K.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig, stTip).then((fresh) => {
                        K.putBoundedLru(VAULT_TIMECHAIN_CACHE, cleanV, {
                            ts: Date.now(), val: fresh, checkedLiabBig: reqLiabBig, checkedStationTip: stTip, refreshInFlight: false
                        }, 32);
                    }).catch(() => { cached.refreshInFlight = false; });
                }
                return evaluate(cached.val);
            }
        }

        const fresh = await K.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig, stTip);
        K.putBoundedLru(VAULT_TIMECHAIN_CACHE, cleanV, {
            ts: Date.now(), val: fresh, checkedLiabBig: reqLiabBig, checkedStationTip: stTip, refreshInFlight: false
        }, 32);
        return evaluate(fresh);
    }

    function buildCombinedReserveHealth(info, urlBind, porCheck, vaultStatus, porMetaOverride = null) {
        const base = K.synthesizeReserveHealth(info, porMetaOverride || (info && info.por_root), vaultStatus);
        const proofsOk = Boolean(porCheck && porCheck.ok);
        const equivocation = Boolean(porCheck && porCheck.equivocation);
        const urlOk = Boolean(!urlBind || urlBind.ok);
        const confirmedDeficit = Boolean(base.confirmedDeficit || (info && info.proof_of_reserves_solvent === false));
        const explorerOfflineOnly = Boolean(proofsOk && !confirmedDeficit && base.explorerOfflineOnly);
        const reserveHealthy = Boolean(urlOk && proofsOk && base.reserveHealthy && !explorerOfflineOnly && !confirmedDeficit);

        let reason = base.reason || "1-for-1 Bitcoin Timechain Vault Verified";
        if (urlBind && !urlBind.ok) reason = urlBind.reason;
        else if (!proofsOk) reason = (porCheck && porCheck.reason) || "Station reserve proof check failed.";
        else if (confirmedDeficit) reason = (vaultStatus && vaultStatus.reachable) ? vaultStatus.reason : (base.reason || "Station Vault reserve shortfall detected.");

        return { proofsOk, equivocation, confirmedDeficit, explorerOfflineOnly, reserveHealthy, reason };
    }

    async function evaluateVerifiedStationHealth({
        stationInfo,
        urlBind,
        porCheck,
        liabCheck = porCheck,
        fallbackLiabBig = 0n,
        porMetaOverride = null,
        forceVaultRefresh = false,
        nonBlockingVaultRefresh = false
    }) {
        const infoLiab = K.parseNonNegBigInt(stationInfo && stationInfo.pocket_liabilities_nahs, K.MAX_NAH_SUPPLY);
        const reqLiab = (liabCheck && liabCheck.ok)
            ? liabCheck.totalLiabilitiesNah
            : (infoLiab !== null ? infoLiab : fallbackLiabBig);
        const stTip = Number((stationInfo && stationInfo.synced_tip) || 0);
        const vaultStatus = await getCachedOrFreshVaultTimechainStatus(
            stationInfo.vault_address,
            reqLiab,
            stTip,
            Boolean(forceVaultRefresh),
            Boolean(nonBlockingVaultRefresh)
        );
        const health = buildCombinedReserveHealth(
            stationInfo,
            urlBind,
            porCheck,
            vaultStatus,
            porMetaOverride || (stationInfo && stationInfo.por_root)
        );
        return { vaultStatus, health };
    }

    async function verifyWalletStateSnapshot({
        stationUrl = activePocketStationUrl,
        stationInfo,
        urlBind,
        address,
        stateSnap,
        expectedLiabilityBig,
        infoRootCheck = null,
        requestStartedAtMs = Date.now(),
        forceVaultRefresh = false,
        nonBlockingVaultRefresh = true
    }) {
        const porProof = stateSnap && stateSnap.por_proof;
        const bindUrl = resolveStationBindUrl(stationInfo, urlBind);
        const leafProof = await K.verifyPorLeafProofDetailed(
            porProof,
            address,
            stationInfo.station_pubkey_hex,
            stationInfo.vault_address,
            porVerifyOpts(bindUrl, requestStartedAtMs, expectedLiabilityBig, stationUrl || bindUrl)
        );
        const combinedProof = (infoRootCheck && !infoRootCheck.ok) ? infoRootCheck : leafProof;
        const { vaultStatus, health } = await evaluateVerifiedStationHealth({
            stationInfo,
            urlBind,
            porCheck: combinedProof,
            liabCheck: leafProof,
            fallbackLiabBig: expectedLiabilityBig,
            porMetaOverride: porProof || stationInfo.por_root,
            forceVaultRefresh,
            nonBlockingVaultRefresh
        });
        return { leafProof, combinedProof, vaultStatus, health };
    }

    async function fetchAndVerifyStationBundle(stationUrl, forceVaultRefresh = false, requestStartedAtMs = Date.now()) {
        const normUrl = K.normalizeStationUrl(stationUrl, true);
        const info = await fetchStationJson(normUrl, "/station/v1/info", 10000);
        if (!info || typeof info !== "object" || !info.vault_address || !info.station_pubkey_hex) {
            throw new Error("That web address did not return a valid nah pay Station response.");
        }

        const { urlBind, rootProof } = await verifyStationInfoRoot(normUrl, info, requestStartedAtMs);
        const { vaultStatus, health } = await evaluateVerifiedStationHealth({
            stationInfo: info,
            urlBind,
            porCheck: rootProof,
            porMetaOverride: info.por_root,
            forceVaultRefresh,
            nonBlockingVaultRefresh: false
        });
        return { info, urlBind, rootProof, vaultStatus, health };
    }

    async function verifyPosStateProof({
        stationUrl = "",
        stationInfo,
        urlBind,
        coldAddress,
        stateSnap,
        infoRootCheck = null,
        requestStartedAtMs = Date.now(),
        nonBlockingVaultRefresh = true
    }) {
        const effUrl = stationUrl || resolveStationBindUrl(stationInfo, urlBind);
        const { health } = await verifyWalletStateSnapshot({
            stationUrl: effUrl,
            stationInfo,
            urlBind,
            address: coldAddress,
            stateSnap,
            expectedLiabilityBig: 0n,
            infoRootCheck,
            requestStartedAtMs,
            forceVaultRefresh: false,
            nonBlockingVaultRefresh
        });
        const allowCounterTap = Boolean((!urlBind || urlBind.ok) && health.proofsOk && !health.confirmedDeficit && stationInfo.indexer_synced !== false);
        return { health, allowCounterTap, reason: health.reason };
    }

    function isColdRegisterUnlocked() {
        if (!unlockedAccount || !pocketStationInfo) return false;
        if (walletStateSnap && walletStateSnap.is_cold_register === true) return true;
        const coldAddr = getStationColdAddress(pocketStationInfo);
        return Boolean(coldAddr && unlockedAccount.address === coldAddr);
    }

    function getPocketStationGate() {
        if (!pocketStationInfo) {
            return {
                urlOk: false, reserveHealthy: false, severeAlert: false,
                allowSend: false, allowDeposit: false, allowWithdraw: false,
                reason: navigator.onLine === false
                    ? "No internet connection — reconnect to reach your Station."
                    : "Station is not connected yet — check the Station web address above and tap SWITCH STATION.",
                switchBtnHtml: ""
            };
        }

        const urlOk = Boolean(!pocketUrlBinding || pocketUrlBinding.ok);
        const switchBtnHtml = buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO VERIFIED STATION ADDRESS");
        if (!urlOk) {
            return { urlOk: false, reserveHealthy: false, severeAlert: true, allowSend: false, allowDeposit: false, allowWithdraw: false, reason: pocketUrlBinding.reason, switchBtnHtml };
        }
        if (isColdRegisterUnlocked()) {
            return {
                urlOk: true, reserveHealthy: Boolean(pocketStationHealth && pocketStationHealth.reserveHealthy), severeAlert: false,
                allowSend: false, allowDeposit: false, allowWithdraw: false,
                reason: "This bc1p address is this Station's Cold Wallet register — open 🏪 MERCHANT for counter QRs, or unlock a separate personal daily Pocket wallet to zap.",
                switchBtnHtml: ""
            };
        }

        const h = pocketStationHealth || {};
        const syncedOk = pocketStationInfo.indexer_synced !== false;
        const leafOk = !walletProofStatus || walletProofStatus.ok;
        const leafEquiv = Boolean(walletProofStatus && walletProofStatus.equivocation);
        const proofsOk = Boolean(h.proofsOk && leafOk);
        const severeAlert = Boolean(!proofsOk || h.confirmedDeficit || h.equivocation || leafEquiv);
        const reserveHealthy = Boolean(h.reserveHealthy && leafOk && syncedOk);

        let reason = h.reason || "";
        if (!leafOk && walletProofStatus && walletProofStatus.reason) reason = walletProofStatus.reason;
        else if (!syncedOk) reason = String(pocketStationInfo.status_note || "Station is catching up with the latest Bitcoin timechain block — retry in a few seconds.");

        return {
            urlOk: true, reserveHealthy, severeAlert,
            allowSend: Boolean(proofsOk && !h.confirmedDeficit && syncedOk),
            allowDeposit: Boolean(proofsOk && !h.confirmedDeficit && !h.explorerOfflineOnly && syncedOk),
            allowWithdraw: true,
            reason,
            switchBtnHtml: ""
        };
    }

    function renderStationTelemetryUi() {
        const subEl = byId("pocket-station-sub");
        const vEl = byId("st-metric-vault");
        const oEl = byId("st-metric-owed");
        const fEl = byId("st-metric-fee");

        if (!pocketStationInfo) {
            if (vEl) vEl.textContent = "—";
            if (oEl) oEl.textContent = "—";
            if (fEl) fEl.textContent = "—";
            return;
        }

        const vTc = pocketStationHealth && pocketStationHealth.vaultTimechain;
        const vaultBig = (vTc && vTc.reachable)
            ? (vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n)
            : K.nahBig(pocketStationInfo.vault_nahs);
        const newestPor = getNewestVerifiedPorMeta();
        const owedBig = K.nahBig((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs);
        const ppm = Number((pocketStationInfo.fee_schedule && pocketStationInfo.fee_schedule.send_fee_ppm) ?? 1);

        if (vEl) vEl.textContent = vaultBig.toLocaleString("en-US");
        if (oEl) oEl.textContent = owedBig.toLocaleString("en-US");
        if (fEl) fEl.textContent = formatFeeRatePlain(ppm);

        if (!subEl) return;
        subEl.innerHTML = describeStationStatus({
            currentUrl: activePocketStationUrl,
            stationInfo: pocketStationInfo,
            urlBind: pocketUrlBinding,
            health: pocketStationHealth,
            switchAttr: "data-switch-station",
            switchLabel: "SWITCH TO VERIFIED STATION ADDRESS"
        }).pocketHtml;
    }

    async function connectPocketStation(rawUrl, isBootAuto = false, isManualSwitch = false) {
        const inp = byId("pocket-station-input");
        const subEl = byId("pocket-station-sub");
        const connectBtn = byId("btn-pocket-connect");
        if (isPocketActionBusy()) {
            if (inp) inp.value = activePocketStationUrl;
            if (isManualSwitch) {
                showPocketNotice("⏳ Wait a moment for your active payment or withdrawal to finish before switching Stations.", true, true);
            }
            return false;
        }

        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePocketStationUrl, true);
        } catch (err) {
            if (inp) inp.value = activePocketStationUrl;
            if (!pocketStationInfo && subEl) subEl.innerHTML = `<span class="txt-purple fw-700">⚠️ ${esc(err.message)}</span>`;
            if (isManualSwitch) showPocketNotice("⚠️ " + esc(err.message), true);
            return false;
        }

        if (inFlightConnect && inFlightConnect.url === normUrl && (!isManualSwitch || inFlightConnect.isManual)) {
            return await inFlightConnect.promise;
        }

        const mySeq = ++pocketConnectSeq;
        const reqStartMs = Date.now();
        const prevUrl = activePocketStationUrl;
        const hadExistingStation = Boolean(pocketStationInfo);
        const stationChanged = normUrl !== prevUrl;

        if (inp) inp.value = normUrl;
        if (subEl) subEl.textContent = `Connecting to ${formatShopChipLabel(normUrl)} & checking live 1-for-1 Bitcoin timechain Vault proof...`;
        if (!isBootAuto && connectBtn) {
            connectBtn.disabled = true;
            connectBtn.textContent = "CHECKING...";
        }

        const taskPromise = (async () => {
            try {
                const bundle = await fetchAndVerifyStationBundle(normUrl, Boolean(isManualSwitch), reqStartMs);
                if (!bundle || mySeq !== pocketConnectSeq || isPocketActionBusy()) {
                    if (mySeq === pocketConnectSeq) {
                        if (inp) inp.value = activePocketStationUrl;
                        renderStationTelemetryUi();
                    }
                    return false;
                }

                if (stationChanged) {
                    dashboardRenderSeq++;
                    resetReceiptListExpansion("pocket-history-list");
                    window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
                    clearSyncedPocketSnapshot();
                }

                activePocketStationUrl = normUrl;
                if (inp) inp.value = normUrl;
                pocketStationInfo = bundle.info;
                pocketUrlBinding = bundle.urlBind;
                pocketStationHealth = { ...bundle.health, vaultTimechain: bundle.vaultStatus };
                lastStationInfoVerifiedAt = Date.now();

                if (maybePersistVerifiedStation(POCKET_STATION_KEY, normUrl, bundle.urlBind, bundle.health)) {
                    rememberVerifiedShop(normUrl);
                } else {
                    renderSavedShopsBar();
                }
                renderStationTelemetryUi();
                if (!syncPendingDeepLinkNotice(false) && isManualSwitch) hidePocketNotice();

                if (unlockedAccount && K.isSessionUnlocked()) {
                    if (stationChanged || isManualSwitch || !walletStateSnap || lastPocketSyncAt < reqStartMs) {
                        await refreshPocketState(isManualSwitch);
                    }
                    refreshZapBoard(false).catch(() => {});
                }
                return true;
            } catch (err) {
                if (mySeq !== pocketConnectSeq) return false;
                const errTxt = (err && err.message) || "Could not connect to Station";
                if (inp) inp.value = prevUrl;
                renderSavedShopsBar();
                renderStationTelemetryUi();
                if (hadExistingStation && stationChanged) {
                    showPocketNotice(`❌ Could not switch to <strong>${esc(formatShopChipLabel(normUrl))}</strong> (${esc(errTxt)}) — stayed connected to <strong>${esc(formatShopChipLabel(prevUrl))}</strong>.`, true);
                } else {
                    if (subEl) subEl.innerHTML = `<span class="txt-purple fw-700">❌ ${esc(errTxt)}</span>`;
                    if (isManualSwitch) showPocketNotice("❌ " + esc(errTxt), true);
                }
                return false;
            } finally {
                if (mySeq === pocketConnectSeq && connectBtn) {
                    connectBtn.disabled = false;
                    connectBtn.textContent = "SWITCH STATION";
                }
                if (inFlightConnect && inFlightConnect.seq === mySeq) inFlightConnect = null;
            }
        })();

        inFlightConnect = { seq: mySeq, url: normUrl, isManual: Boolean(isManualSwitch), promise: taskPromise };
        return await taskPromise;
    }

    async function ensurePocketStationReady(actionMode = "send") {
        // Fast-path cross-Station links before probing the local Station so users can switch away from an offline Station immediately
        if (actionMode === "cross_station") {
            if (navigator.onLine === false) {
                showPocketNotice("🛡️ <strong>Action Paused:</strong> No internet connection — reconnect to reach your Station.", true, true);
                return false;
            }
            if (isColdRegisterUnlocked()) {
                const coldGate = getPocketStationGate();
                showPocketNotice(`🛡️ <strong>Action Paused:</strong> ${esc(coldGate.reason)}`, true, true);
                return false;
            }
            clearTransientPocketNotice();
            return true;
        }
        if (!pocketStationInfo && navigator.onLine !== false) {
            await connectPocketStation(activePocketStationUrl, true, false);
        }
        const needsLiveDepositSync = Boolean(
            actionMode === "deposit" &&
            navigator.onLine !== false &&
            pocketStationInfo &&
            !isColdRegisterUnlocked() &&
            (!pocketUrlBinding || pocketUrlBinding.ok) &&
            pocketStationInfo.indexer_synced !== false &&
            (!walletStateSnap || (pocketStationHealth && pocketStationHealth.explorerOfflineOnly))
        );
        if (needsLiveDepositSync) {
            if (unlockedAccount && K.isSessionUnlocked()) {
                await refreshPocketState(false, true);
            } else {
                await connectPocketStation(activePocketStationUrl, true, true);
            }
        }
        const gate = getPocketStationGate();
        const allowed = actionMode === "withdraw" ? gate.allowWithdraw : (actionMode === "deposit" ? gate.allowDeposit : gate.allowSend);
        if (!allowed) {
            showPocketNotice(`🛡️ <strong>Action Paused:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true, true);
            return false;
        }
        clearTransientPocketNotice();
        return true;
    }

    // --- 5. STRICT ON-SCREEN-ONLY SEED PAD (NO KEYBOARD, NO CLIPBOARD) & UNLOCK ---
    function stopImportIdleTimer() {
        if (importIdleTimer) { clearTimeout(importIdleTimer); importIdleTimer = null; }
        importHiddenAtMs = 0;
    }

    const isImportScreenVisible = () => {
        const impScreen = byId("pocket-import-screen");
        return Boolean(impScreen && impScreen.style.display === "block");
    };

    function hasActiveImportSecrets() {
        if (!isImportScreenVisible()) return false;
        const p1 = byId("pay-import-pwd1");
        const p2 = byId("pay-import-pwd2");
        return Boolean(importWords.length > 0 || currentTouchPrefix.length > 0 || (p1 && p1.value.length > 0) || (p2 && p2.value.length > 0));
    }

    function wipeTimedOutImportSession(reasonMsg) {
        clearImportPadState();
        showPocketEntryOrUnlockScreen();
        showPocketNotice(reasonMsg, false);
    }

    function touchImportPadActivity() {
        if (!hasActiveImportSecrets()) { stopImportIdleTimer(); return; }
        if (importIdleTimer) clearTimeout(importIdleTimer);
        importIdleTimer = setTimeout(() => {
            if (hasActiveImportSecrets()) wipeTimedOutImportSession("🔒 Seed import pad automatically cleared after 15 minutes of inactivity.");
        }, IMPORT_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            if (hasActiveImportSecrets()) { importHiddenAtMs = Date.now(); maskImportChips(); }
        } else if (importHiddenAtMs > 0) {
            const elapsed = Date.now() - importHiddenAtMs;
            importHiddenAtMs = 0;
            if (elapsed > IMPORT_BG_WIPE_MS && hasActiveImportSecrets()) {
                wipeTimedOutImportSession("🔒 Seed import pad automatically cleared after 3 minutes in the background.");
            }
        }
    });

    window.addEventListener("pagehide", () => { if (hasActiveImportSecrets()) clearImportPadState(); });

    function touchActivity() {
        if (unlockedAccount && K.isSessionUnlocked()) K.refreshSessionTimeout(() => lockPocketSession(true));
        else if (hasActiveImportSecrets()) touchImportPadActivity();
    }

    function resetPasswordFields() {
        for (const [btnId, inputIds] of PASSWORD_TOGGLE_GROUPS) {
            for (const id of inputIds) {
                const el = byId(id);
                if (el) el.type = "password";
            }
            const btn = byId(btnId);
            if (btn) btn.textContent = "SHOW";
        }
    }

    function bindPasswordToggleButtons() {
        for (const [btnId, inputIds] of PASSWORD_TOGGLE_GROUPS) {
            const btn = byId(btnId);
            if (!btn) continue;
            btn.onclick = () => {
                const primary = byId(inputIds[0]);
                if (!primary) return;
                const nextType = primary.type === "password" ? "text" : "password";
                for (const id of inputIds) {
                    const el = byId(id);
                    if (el) el.type = nextType;
                }
                btn.textContent = nextType === "text" ? "HIDE" : "SHOW";
            };
        }
    }

    function resetImportWordsArray() {
        importCheckSeq++;
        importChipsMasked = false;
        currentTouchPrefix = "";
        if (Array.isArray(importWords)) importWords.fill("");
        importWords = [];
    }

    function clearImportPadState() {
        stopImportIdleTimer();
        importDictLoadError = "";
        resetImportWordsArray();
        ["pay-import-pwd1", "pay-import-pwd2"].forEach((id) => { const el = byId(id); if (el) el.value = ""; });
        ["pay-import-chips", "pay-import-suggestions", "pay-import-pwd-meter"].forEach((id) => { const el = byId(id); if (el) el.innerHTML = ""; });
        resetPasswordFields();
    }

    function clearSensitiveInputs() {
        clearImportPadState();
        const uPwd = byId("pay-unlock-pwd");
        if (uPwd) uPwd.value = "";
    }

    function resetZapPeerFormInputs() {
        zapPeerTracker.boundAddr = "";
        zapPeerTracker.destStation = "";
        zapPeerTracker.memo = "";
        zapPeerAutoMemo = false;
        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        if (peerAddrInp) peerAddrInp.value = "";
        if (peerNameInp) peerNameInp.value = "";
    }

    function clearUnlockedPocketDom() {
        dashboardRenderSeq++;
        resetReceiptListExpansion("pocket-history-list");
        const addrEl = byId("pocket-addr-display");
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const badgeEl = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");

        if (addrEl) addrEl.textContent = "...";
        if (balEl) balEl.textContent = "0 nahs";
        if (subEl) subEl.textContent = "Ready to receive or top up nahs";
        if (badgeEl) { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = "🛡️ 1-FOR-1 PROOF: CHECKING..."; }
        if (porBox) { porBox.style.display = "none"; porBox.innerHTML = ""; }
        if (pendBox) { pendBox.style.display = "none"; pendBox.innerHTML = ""; }
        if (histEl) histEl.textContent = "No Pocket payments yet on this Station.";
        resetZapPeerFormInputs();
    }

    function resetUnlockedSessionState() {
        pocketRefreshSeq++;
        clearUnlockedPocketDom();
        window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        unlockedAccount = null;
        isStatelessSession = false;
        clearSyncedPocketSnapshot();
    }

    function teardownPocketSessionUi(wipeStorage = false) {
        const wasStateless = Boolean(unlockedAccount && isStatelessSession);
        resetUnlockedSessionState();
        if (wipeStorage) {
            K.wipeStoredVaultAndSession();
            K.clearSessionOutpointsSpent();
            writeStorageStr(SAVED_PEERS_KEY, "");
            writeStorageStr(SAVED_SHOPS_KEY, "");
            writeStorageStr(POCKET_STATION_KEY, "");
            savedZapPeers = [];
            savedShops = [DEFAULT_STATION_URL];
        } else {
            K.lockSessionRamKey();
            if (wasStateless) K.clearSessionOutpointsSpent();
            loadSavedShopsFromStorage();
            loadSavedZapPeersFromStorage();
        }
        renderSavedShopsBar();
        renderZapCircleList();
        renderStationTelemetryUi();
        showPocketEntryOrUnlockScreen();
    }

    function setActivePocketScreen(screenId) {
        ["pocket-boot-placeholder", "pocket-entry-screen", "pocket-unlock-screen", "pocket-import-screen", "pocket-vault-panel"].forEach((id) => {
            const el = byId(id);
            if (el) el.style.display = id === screenId ? "block" : "none";
        });
    }

    function focusUnlockPasswordOnDesktop() {
        try {
            if (window.matchMedia && window.matchMedia("(pointer: fine)").matches) {
                const inp = byId("pay-unlock-pwd");
                if (inp) setTimeout(() => { try { inp.focus({ preventScroll: true }); } catch (e) {} }, 60);
            }
        } catch (e) {}
    }

    function showPocketEntryOrUnlockScreen() {
        clearSensitiveInputs();
        if (K.hasStoredVault()) { setActivePocketScreen("pocket-unlock-screen"); focusUnlockPasswordOnDesktop(); }
        else setActivePocketScreen("pocket-entry-screen");
        syncPendingDeepLinkNotice(false);
    }

    function ensureImportWordlistLoaded() {
        importDictLoadError = "";
        renderImportSuggestions();
        if (K.isWordlistReady()) return;
        K.ensureWordlistReady().then(() => { importDictLoadError = ""; renderImportSuggestions(); }).catch((err) => {
            importDictLoadError = (err && err.message) || "Could not load verified Bitcoin word list.";
            renderImportSuggestions();
            showPocketNotice("⚠️ " + esc(importDictLoadError), true);
        });
    }

    function appendImportPrefixLetter(ch) {
        if (!K.isWordlistReady() || importWords.length >= 24) return false;
        const allowed = K.getValidNextBip39Letters(currentTouchPrefix);
        if (!allowed.includes(ch) || currentTouchPrefix.length >= 8) return false;
        clearTransientPocketNotice();
        if (importChipsMasked) { importChipsMasked = false; renderImportChips(); }
        currentTouchPrefix += ch;
        touchImportPadActivity();
        renderImportSuggestions();
        return true;
    }

    function deleteImportPrefixLetter() {
        if (currentTouchPrefix.length === 0) return false;
        clearTransientPocketNotice();
        currentTouchPrefix = currentTouchPrefix.slice(0, -1);
        touchImportPadActivity();
        renderImportSuggestions();
        return true;
    }

    function commitImportWord(word) {
        if (!word || importWords.length >= 24) return false;
        clearTransientPocketNotice();
        importChipsMasked = false;
        importWords.push(word);
        currentTouchPrefix = "";
        touchImportPadActivity();
        renderImportChips();
        renderImportSuggestions();
        return true;
    }

    function isTextEntryElementFocused() {
        const activeEl = document.activeElement;
        const tag = activeEl && activeEl.tagName ? activeEl.tagName.toUpperCase() : "";
        return (
            tag === "TEXTAREA" ||
            tag === "SELECT" ||
            (tag === "INPUT" && activeEl.type !== "radio" && activeEl.type !== "checkbox")
        );
    }

    function showNoKeyboardSeedPadReminder() {
        const strip = byId("pay-import-suggestions");
        if (strip && !currentTouchPrefix && importWords.length < 24) {
            strip.innerHTML = `<span class="fs-xs fw-700 txt-purple">🛡️ Keyboard &amp; clipboard paste are disabled for seed safety — tap letters on the on-screen A–Z pad below.</span>`;
        }
    }

    function ensureImportSecurityGuardsBound() {
        if (importSecurityGuardsBound) return;
        importSecurityGuardsBound = true;

        ["pay-import-chips", "pay-import-suggestions", "pay-import-az-pad"].forEach((id) => {
            const el = byId(id);
            if (!el) return;
            ["copy", "cut", "paste", "drop", "contextmenu"].forEach((evtName) => {
                el.addEventListener(evtName, (ev) => ev.preventDefault());
            });
        });

        // Strict nahkahmotors.com No-Keyboard & No-Clipboard Seed Rule: block hardware typing & paste of seed words
        document.addEventListener("keydown", (e) => {
            if (!isImportScreenVisible() || isTextEntryElementFocused()) return;
            const rawKey = String(e.key || "");
            const lowKey = rawKey.length === 1 ? rawKey.toLowerCase() : "";
            const isPasteCombo = (e.ctrlKey || e.metaKey) && lowKey === "v";
            const isAlphaOrEdit = !e.ctrlKey && !e.metaKey && !e.altKey && (
                (lowKey >= "a" && lowKey <= "z") || rawKey === "Backspace"
            );
            if (isPasteCombo || isAlphaOrEdit) {
                e.preventDefault();
                showNoKeyboardSeedPadReminder();
            }
        });

        document.addEventListener("paste", (e) => {
            if (!isImportScreenVisible() || isTextEntryElementFocused()) return;
            e.preventDefault();
            showNoKeyboardSeedPadReminder();
        });

        document.addEventListener("drop", (e) => {
            if (!isImportScreenVisible() || isTextEntryElementFocused()) return;
            e.preventDefault();
            showNoKeyboardSeedPadReminder();
        });
    }

    function openImportScreen() {
        ensureImportSecurityGuardsBound();
        clearImportPadState();
        clearTransientPocketNotice();
        const saveRad = byId("pay-mode-save");
        if (saveRad) saveRad.checked = true;
        setActivePocketScreen("pocket-import-screen");
        renderAzTouchPad();
        renderImportChips();
        ensureImportWordlistLoaded();
    }

    function renderAzTouchPad() {
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        pad.innerHTML = "";
        for (const ch of "abcdefghijklmnopqrstuvwxyz") {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "az-key-btn";
            btn.dataset.letter = ch;
            btn.textContent = ch.toUpperCase();
            btn.onclick = () => appendImportPrefixLetter(ch);
            pad.appendChild(btn);
        }
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.id = "pay-az-del";
        delBtn.className = "az-key-btn az-key-del";
        delBtn.textContent = "⌫ DEL";
        delBtn.onclick = () => deleteImportPrefixLetter();
        pad.appendChild(delBtn);
        syncAzPadDeadKeys();
    }

    function syncAzPadDeadKeys() {
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        const dictReady = K.isWordlistReady();
        const isFull = importWords.length >= 24;
        const allowed = new Set((!dictReady || isFull) ? [] : K.getValidNextBip39Letters(currentTouchPrefix));
        pad.querySelectorAll("button[data-letter]").forEach((btn) => {
            const ok = dictReady && !isFull && allowed.has(btn.dataset.letter);
            btn.disabled = !ok;
            btn.classList.toggle("dead-key", !ok);
        });
        const delBtn = byId("pay-az-del");
        if (delBtn) {
            const canDel = dictReady && currentTouchPrefix.length > 0;
            delBtn.disabled = !canDel;
            delBtn.classList.toggle("dead-key", !canDel);
        }
    }

    function maskImportChips() {
        const box = byId("pay-import-chips");
        if (!isImportScreenVisible() || !box || importWords.length === 0) return;
        importChipsMasked = true;
        box.innerHTML = "";
        const unBtn = document.createElement("button");
        unBtn.type = "button";
        unBtn.className = "zap-mini-btn";
        unBtn.textContent = `🔒 ${importWords.length} words hidden — Tap to view`;
        unBtn.onclick = () => { importChipsMasked = false; touchImportPadActivity(); renderImportChips(); };
        box.appendChild(unBtn);
    }

    function renderImportChips() {
        const box = byId("pay-import-chips");
        const cntEl = byId("pay-import-counter");
        const len = importWords.length;
        const target = len <= 12 ? 12 : 24;
        const mySeq = ++importCheckSeq;

        if (cntEl) {
            cntEl.textContent = `${len} / ${target} WORDS SELECTED`;
            cntEl.className = "mono fs-xs fw-700 txt-blue";
        }
        if (len === 12 || len === 24) {
            const snap = importWords.slice();
            K.validateMnemonic(snap).then((ok) => {
                snap.fill("");
                if (mySeq !== importCheckSeq || !cntEl) return;
                cntEl.textContent = ok
                    ? `✓ ${len} / ${len} SEED WORDS VERIFIED`
                    : `⚠️ ${len} / ${len} SEED WORDS — TYPO OR WRONG ORDER`;
                cntEl.className = "mono fs-xs fw-700 " + (ok ? "txt-blue" : "txt-purple");
            }).catch(() => { snap.fill(""); });
        }

        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span class="fs-xs txt-white text-center flex-1">Tap letters on the on-screen A–Z pad below to add each seed word...</span>`;
            return;
        }
        if (importChipsMasked) { maskImportChips(); return; }
        box.innerHTML = importWords.map((w, idx) => `<span class="seed-word-chip"><span class="txt-gold-raw">#${idx + 1}</span>${esc(w)}</span>`).join("");
    }

    function renderImportSuggestions() {
        const strip = byId("pay-import-suggestions");
        syncAzPadDeadKeys();
        if (!strip) return;
        if (!K.isWordlistReady()) {
            if (importDictLoadError) {
                strip.innerHTML = `<span class="fs-xs fw-700 txt-purple">⚠️ Word list failed to load</span> <button type="button" id="btn-retry-import-dict" class="zap-mini-btn">↻ RETRY</button>`;
                const retryBtn = byId("btn-retry-import-dict");
                if (retryBtn) retryBtn.onclick = () => ensureImportWordlistLoaded();
            } else {
                strip.innerHTML = `<span class="fs-xs fw-700 txt-gold">⏳ Loading verified Bitcoin word list...</span>`;
            }
            return;
        }
        if (importWords.length >= 24) { strip.innerHTML = `<span class="fs-xs fw-700 txt-blue">✓ 24 words selected — create your Pocket password below.</span>`; return; }
        if (!currentTouchPrefix) { strip.innerHTML = `<span class="fs-xs txt-muted">Tap 1–4 letters on the A–Z pad below to see matching seed words...</span>`; return; }
        const matches = K.matchBip39WordsByPrefix(currentTouchPrefix, 10);
        if (matches.length === 0) { strip.innerHTML = `<span class="fs-xs fw-700 txt-purple">No Bitcoin seed word starts with "${esc(currentTouchPrefix.toUpperCase())}"</span>`; return; }

        strip.innerHTML = "";
        const lbl = document.createElement("span");
        lbl.className = "mono fs-xs fw-700 txt-blue";
        lbl.textContent = `"${currentTouchPrefix.toUpperCase()}":`;
        strip.appendChild(lbl);

        const isSingle = matches.length === 1;
        for (const w of matches) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bip39-suggest-btn" + (isSingle ? " single-match" : (w === currentTouchPrefix ? " exact-match" : ""));
            btn.textContent = `+ ${w}`;
            btn.onclick = () => commitImportWord(w);
            strip.appendChild(btn);
        }
    }

    function undoImportWord() {
        clearTransientPocketNotice();
        importChipsMasked = false;
        currentTouchPrefix = "";
        if (importWords.length > 0) importWords.pop();
        touchImportPadActivity();
        renderImportChips();
        renderImportSuggestions();
    }

    function clearAllImportWords() {
        clearTransientPocketNotice();
        resetImportWordsArray();
        touchImportPadActivity();
        renderImportChips();
        renderImportSuggestions();
    }

    function updatePasswordMeter() {
        touchImportPadActivity();
        const p1El = byId("pay-import-pwd1");
        const p2El = byId("pay-import-pwd2");
        const meterEl = byId("pay-import-pwd-meter");
        if (!p1El || !meterEl) return;
        const p1 = String(p1El.value || "").normalize("NFC");
        const p2 = p2El ? String(p2El.value || "").normalize("NFC") : "";
        if (!p1) { meterEl.innerHTML = ""; return; }
        const ev = K.evaluatePasswordStrength(p1);
        const toneCls = ev.tone === "ok" ? "txt-blue" : (ev.tone === "warn" ? "txt-gold" : "txt-purple");
        const matchHtml = p2.length > 0
            ? (p1 === p2 ? ` <span class="txt-blue">• ✓ Passwords match</span>` : ` <span class="txt-purple">• ⏳ Confirm password does not match yet</span>`)
            : "";
        meterEl.innerHTML = `<span class="${toneCls}">${esc(ev.label)}:</span> <span>${esc(ev.hint)}</span>${matchHtml}`;
    }

    async function activateUnlockedPocketSession(account, statelessMode, storageBlockedNotice = false) {
        clearUnlockedPocketDom();
        unlockedAccount = account;
        isStatelessSession = Boolean(statelessMode);
        clearSyncedPocketSnapshot();

        K.refreshSessionTimeout(() => lockPocketSession(true));
        clearSensitiveInputs();
        setActivePocketScreen("pocket-vault-panel");

        const badge = byId("pocket-storage-badge");
        if (badge) {
            badge.textContent = isStatelessSession
                ? "🔥 TEMPORARY SESSION (CLEARS ON LOCK OR TAB CLOSE)"
                : "🔒 SAVED PASSWORD-LOCKED POCKET (AUTO-LOCKS WHEN IDLE)";
            badge.className = "mono fs-xs fw-700 " + (isStatelessSession ? "txt-purple" : "txt-blue");
        }

        const addrEl = byId("pocket-addr-display");
        if (addrEl) addrEl.innerHTML = formatAddressHighlight(account.address);
        renderZapCircleList();

        if (!syncPendingDeepLinkNotice(false)) {
            if (storageBlockedNotice) {
                showPocketNotice("⚠️ Browser storage is blocked (Private Browsing detected). Your Pocket is open in Temporary Session mode for this tab.", false);
            } else {
                hidePocketNotice();
            }
        }

        if (!pocketStationInfo) await connectPocketStation(activePocketStationUrl, true, false);
        else {
            await refreshPocketState(false);
            refreshZapBoard(false).catch(() => {});
        }
    }

    async function handleFinalizeImport() {
        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Select 12 or 24 seed words on the pad above (${importWords.length} selected).`, true);
            return;
        }
        const p1 = String((byId("pay-import-pwd1") || {}).value || "").normalize("NFC");
        const p2 = String((byId("pay-import-pwd2") || {}).value || "").normalize("NFC");
        const ev = K.evaluatePasswordStrength(p1);
        if (!ev.valid) { showPocketNotice(`⚠️ ${esc(ev.label)}: ${esc(ev.hint)}`, true); return; }
        if (p1 !== p2) { showPocketNotice("⚠️ Passwords do not match — type the same password in both boxes.", true); return; }

        const wantRamOnly = Boolean((byId("pay-mode-ram") || {}).checked);
        await withButtonBusy("btn-pay-finalize-import", "🔐 LOCKING POCKET...", async () => {
            try {
                const wordsCopy = importWords.slice();
                const { account, persisted } = await K.importAndEncryptTaprootWallet(wordsCopy, p1, !wantRamOnly);
                wordsCopy.fill("");
                clearImportPadState();
                await activateUnlockedPocketSession(account, wantRamOnly || !persisted, !wantRamOnly && !persisted);
            } catch (err) {
                showPocketNotice("❌ " + esc((err && err.message) || "Could not import wallet"), true);
            }
        }, "🔐 LOCK & OPEN POCKET (bc1p)");
    }

    async function handleUnlockPocket() {
        const pwdEl = byId("pay-unlock-pwd");
        const pwd = String((pwdEl && pwdEl.value) || "").normalize("NFC");
        if (!pwd) { showPocketNotice("⚠️ Enter your Pocket password.", true); if (pwdEl) pwdEl.focus(); return; }
        await withButtonBusy("btn-pay-unlock", "🔐 UNLOCKING...", async () => {
            try {
                const account = await K.unlockStoredTaprootWallet(pwd);
                if (pwdEl) pwdEl.value = "";
                await activateUnlockedPocketSession(account, false, false);
            } catch (err) {
                if (pwdEl) pwdEl.value = "";
                if (err && err.vaultWiped) teardownPocketSessionUi(true);
                else if (pwdEl) pwdEl.focus();
                showPocketNotice("❌ " + esc((err && err.message) || "Wrong password"), true);
            }
        }, "🔓 UNLOCK POCKET");
    }

    function lockPocketSession(isAutoTimeout = false) {
        if (!isAutoTimeout && isPocketActionBusy()) {
            showPocketNotice("⏳ Wait a moment for your active payment or withdrawal to finish before locking your Pocket.", true, true);
            return;
        }
        if (!isAutoTimeout && unlockedAccount && isStatelessSession &&
            !confirm("You are in Temporary Session mode. Locking clears this Pocket from this tab. Continue?")) {
            return;
        }
        teardownPocketSessionUi(false);
        if (isAutoTimeout) showPocketNotice("🔒 Pocket automatically locked for your safety due to inactivity or screen lock.", false);
        else clearTransientPocketNotice();
    }

    function wipePocketPrompt() {
        if (isPocketActionBusy()) {
            showPocketNotice("⏳ Wait a moment for your active payment or withdrawal to finish before wiping your Pocket.", true, true);
            return;
        }
        if (!confirm("Remove this saved daily Pocket (and saved Zap Circle) from your browser? Make sure you have your 12 paper backup words saved first.")) return;
        teardownPocketSessionUi(true);
        clearTransientPocketNotice();
    }

    // --- 6. POCKET STATE SYNC, SINGLE-PASS POR CHECK, COOLDOWNS & EXPANDABLE 50-RECEIPT LIST ---
    const getUnlockedAccount = () => unlockedAccount;
    const isUnlockedFor = (addr) => Boolean(unlockedAccount && K.isSessionUnlocked() && unlockedAccount.address === K.normLower(addr));
    const isPocketActionBusy = () => pocketActionBusyCount > 0;
    const getWalletStateSnap = () => walletStateSnap;
    const getLastPocketSyncAt = () => lastPocketSyncAt;

    async function withPocketActionBusy(asyncFn) {
        pocketActionBusyCount++;
        try { return await asyncFn(); } finally { pocketActionBusyCount = Math.max(0, pocketActionBusyCount - 1); }
    }

    function getPocketBalanceBig(snapOverride = walletStateSnap) {
        return K.nahBig(
            (snapOverride && snapOverride.pocket_sync && snapOverride.pocket_sync.pocket_nahs) ??
            (snapOverride && snapOverride.pocket_bounds && snapOverride.pocket_bounds.pocket_nahs) ?? 0
        );
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const qBal = K.parseNonNegBigInt(quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs, K.MAX_NAH_SUPPLY);
        return qBal !== null ? qBal : getPocketBalanceBig();
    }

    function checkPocketDebitFeasibility(curBalBig, totalDebitBig, infoObj = pocketStationInfo, debitLabel = "total deducted") {
        const minFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        if (curBalBig < totalDebitBig) {
            return {
                ok: false, enough: false, floorOk: true, minFloorBig,
                balWarnHtml: `<div class="txt-purple mt-2">⚠️ Not enough nahs in your Pocket — need <strong>${K.formatNahInt(totalDebitBig - curBalBig)}</strong> more to cover ${esc(debitLabel)} (${K.formatNahInt(curBalBig)} available).</div>`,
                floorWarnHtml: ""
            };
        }
        const remBig = curBalBig - totalDebitBig;
        const floorOk = remBig === 0n || remBig >= minFloorBig;
        return {
            ok: floorOk, enough: true, floorOk, minFloorBig,
            balWarnHtml: "",
            floorWarnHtml: floorOk
                ? ""
                : `<div class="txt-purple mt-2">⚠️ Remaining Pocket balance (${K.formatNahInt(remBig)}) cannot sit between 1 and ${K.formatNahInt(minFloorBig - 1n)} — keep at least <strong>${K.formatNahInt(minFloorBig)}</strong> or sweep your full balance.</div>`
        };
    }

    function getLivePocketCooldowns() {
        const elapsedSec = lastPocketSyncAt > 0 ? Math.max(0, Math.floor((Date.now() - lastPocketSyncAt) / 1000)) : 0;
        const baseSendCd = Math.max(0, Math.floor(Number((walletStateSnap && walletStateSnap.cooldown_remaining_sec) || 0)));
        const baseWdCd = Math.max(0, Math.floor(Number((walletStateSnap && walletStateSnap.withdraw_cooldown_remaining_sec) || 0)));
        const sendCdSec = Math.max(0, baseSendCd - elapsedSec);
        const withdrawCdSec = Math.max(0, Math.max(sendCdSec, baseWdCd - elapsedSec));

        const pendWds = (walletStateSnap && Array.isArray(walletStateSnap.pending_withdrawals)) ? walletStateSnap.pending_withdrawals : [];
        const prepRaw = pendWds.find((w) => w && w.status === "PREPARED") || null;
        const prepExpiresInSec = prepRaw ? Math.max(0, Math.max(0, Math.floor(Number(prepRaw.expires_in_seconds || 0))) - elapsedSec) : 0;
        const hasPreparedLock = Boolean(prepRaw && prepExpiresInSec > 0);
        const prepExpiredNeedsSync = Boolean(prepRaw && prepExpiresInSec === 0);

        const broadcastingWithdrawal = pendWds.find((w) => w && w.status === "BROADCASTING") || null;
        const inflightWithdrawal = pendWds.find((w) => w && (w.status === "BROADCASTING" || (w.status === "COMPLETED" && !w.is_sponsored))) || null;

        return {
            sendCdSec, withdrawCdSec,
            prepWithdrawal: hasPreparedLock ? prepRaw : null,
            expiredPrepWid: prepExpiredNeedsSync ? String(prepRaw.withdrawal_id || "") : "",
            prepExpiresInSec, hasPreparedLock, prepExpiredNeedsSync,
            broadcastingWithdrawal, hasBroadcastingWd: Boolean(broadcastingWithdrawal),
            inflightWithdrawal, hasInflightStandardWd: Boolean(inflightWithdrawal)
        };
    }

    function checkExpiredPreparedLock() {
        const cd = getLivePocketCooldowns();
        if (cd.prepExpiredNeedsSync && cd.expiredPrepWid && expiredPrepSyncTriggeredForWid !== cd.expiredPrepWid && navigator.onLine !== false && !isPocketActionBusy()) {
            expiredPrepSyncTriggeredForWid = cd.expiredPrepWid;
            refreshPocketState(false).then(() => window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED))).catch(() => {});
        }
        return cd;
    }

    async function cancelPreparedWithdrawal(withdrawalId, btnEl = null, skipRefresh = false) {
        const wid = K.normLower(withdrawalId);
        if (!K.isHexStr(wid, 32) || !unlockedAccount || !pocketStationInfo) return false;
        const myAddr = unlockedAccount.address;
        let ok = false;
        await withButtonBusy(btnEl, "CANCELLING...", async () => {
            try {
                await postSignedPocketAction({
                    path: "/station/v1/pocket/withdraw/cancel", action: "withdraw_cancel", parts: [wid],
                    payload: { withdrawal_id: wid }, stationUrl: activePocketStationUrl,
                    stationPubkeyHex: pocketStationInfo.station_pubkey_hex, expectedAddress: myAddr
                });
                ok = true;
            } catch (err) {
                if (!skipRefresh) {
                    showPocketNotice("⚠️ " + esc((err && err.message) || "Could not cancel prepared withdrawal lock"), true);
                }
            }
            if (!skipRefresh) {
                await refreshPocketState(false);
                window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
            }
        });
        return ok;
    }

    async function fetchPocketTimechainCoins(forceTipRefresh = false) {
        if (!unlockedAccount) throw new Error("Unlock your Pocket first.");
        const myAddr = unlockedAccount.address;

        if (forceTipRefresh) {
            await Promise.all([K.fetchMempoolTipHeight(true).catch(() => 0), K.fetchNahIndexerTipHeight(true).catch(() => 0)]);
        }

        const base = await K.fetchCrossVerifiedTimechainCoins(myAddr);
        const rawNah = base.nahCoins || [];
        const rawFee = base.btcFeeCoins || [];

        if (rawNah.length === 0 && rawFee.length === 0) {
            return {
                synced_tip: base.tipHeight, nah_coins: [], deposit_btc_fee_coins: [], btc_fee_coins: [],
                confirming_coins: base.confirmingCoins || [], incoming_confirming_nah: base.incomingConfirmingNah || 0n,
                locked_nah_coins_count: 0, locked_nah_total: 0n,
                locked_btc_fee_coins_count: 0, locked_btc_fee_sats: 0n,
                cloud_unverified_fee_coins_count: 0, cloud_unverified_fee_sats: 0n,
                fee_coins_sync_uncertain: false, nah_coins_sync_uncertain: false
            };
        }

        let availNah = rawNah;
        let availWithdrawFee = rawFee;
        let availDepositFee = rawFee;
        const mergedConfirmingCoins = (base.confirmingCoins || []).slice();
        let extraConfirmingNah = 0n;
        let lockedNahCnt = 0;
        let lockedNahTot = 0n;
        let lockedFeeCnt = 0;
        let lockedFeeSats = 0n;
        let cloudUnverifiedCnt = 0;
        let cloudUnverifiedSats = 0n;
        let feeCoinsSyncUncertain = false;
        let nahCoinsSyncUncertain = false;

        if (activePocketStationUrl) {
            const orderedHints = [];
            const seenHints = new Set();
            const pushHint = (op) => {
                if (op && !seenHints.has(op) && orderedHints.length < 32) { seenHints.add(op); orderedHints.push(op); }
            };

            const ascFee = rawFee.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats));
            const maxMulti = K.MAX_USER_SAT_INPUTS_PER_WITHDRAW;
            ascFee.slice(0, 24).forEach((c) => pushHint(c.outpoint));
            ascFee.slice().reverse().slice(0, maxMulti).forEach((c) => pushHint(c.outpoint));
            ascFee.slice(24).forEach((c) => pushHint(c.outpoint));
            // Keep sat_hints non-empty when 0 separate plain-sat coins exist so Sovereign Nodes skip scantxoutset
            if (orderedHints.length === 0 && rawNah.length > 0) pushHint(rawNah[0].outpoint);

            const stCoins = await fetchStationJson(
                activePocketStationUrl,
                `/station/v1/coins/${encodeURIComponent(myAddr)}?sat_hints=${encodeURIComponent(orderedHints.join(","))}`,
                10000
            ).catch(() => null);

            if (stCoins && typeof stCoins === "object") {
                const stNahSet = new Set((stCoins.nah_coins || []).map((c) => K.normLower(c && c.outpoint)));
                const stFeeSet = new Set((stCoins.btc_fee_coins || []).map((c) => K.normLower(c && c.outpoint)));
                const stConfirmingMap = new Map();
                for (const cc of (stCoins.confirming_coins || [])) {
                    const op = K.normLower(cc && cc.outpoint);
                    if (op) stConfirmingMap.set(op, Math.max(0, Math.floor(Number(cc.confirmations || 0))));
                }
                const syncMode = String((pocketStationInfo && pocketStationInfo.sync_mode) || "").toUpperCase();
                const isExplorerBacked = syncMode !== "SOVEREIGN_NODE";
                const snapKnown = walletStateSnap !== null;
                const hasVisibleStationLocks = Boolean(
                    walletStateSnap && (
                        (Array.isArray(walletStateSnap.pending_deposits) && walletStateSnap.pending_deposits.length > 0) ||
                        (Array.isArray(walletStateSnap.pending_withdrawals) && walletStateSnap.pending_withdrawals.length > 0)
                    )
                );

                if (!isExplorerBacked || stNahSet.size > 0 || rawNah.some((nc) => stConfirmingMap.has(nc.outpoint))) {
                    availNah = [];
                    for (const nc of rawNah) {
                        if (stNahSet.has(nc.outpoint)) {
                            availNah.push(nc);
                        } else if (stConfirmingMap.has(nc.outpoint)) {
                            extraConfirmingNah += nc.nah;
                        } else if (!isExplorerBacked || stNahSet.size > 0) {
                            lockedNahCnt++;
                            lockedNahTot += nc.nah;
                        } else {
                            availNah.push(nc);
                        }
                    }
                }

                const seenConfOps = new Set(mergedConfirmingCoins.map((c) => K.normLower(c && c.outpoint)));
                availWithdrawFee = [];
                const lockedFeeOps = new Set();
                for (const fc of rawFee) {
                    if (stFeeSet.has(fc.outpoint)) {
                        availWithdrawFee.push(fc);
                    } else if (stConfirmingMap.has(fc.outpoint)) {
                        if (!seenConfOps.has(fc.outpoint)) {
                            seenConfOps.add(fc.outpoint);
                            mergedConfirmingCoins.push({
                                outpoint: fc.outpoint,
                                txid: fc.txid,
                                vout: fc.vout,
                                sats: fc.sats,
                                confirmations: stConfirmingMap.get(fc.outpoint) || 2
                            });
                        }
                    } else if (!seenHints.has(fc.outpoint)) {
                        continue;
                    } else if (isExplorerBacked && (await K.isOpenRunestoneOutpoint(fc.txid, fc.vout, fc.blockHeight))) {
                        cloudUnverifiedCnt++;
                        cloudUnverifiedSats += fc.sats;
                    } else {
                        lockedFeeOps.add(fc.outpoint);
                        lockedFeeCnt++;
                        lockedFeeSats += fc.sats;
                    }
                }
                availDepositFee = rawFee.filter(
                    (fc) => !lockedFeeOps.has(fc.outpoint) && !(base.nahPaginated && !seenHints.has(fc.outpoint))
                );
                feeCoinsSyncUncertain = Boolean(isExplorerBacked && snapKnown && !hasVisibleStationLocks && lockedFeeCnt > 0);
                nahCoinsSyncUncertain = Boolean(isExplorerBacked && snapKnown && !hasVisibleStationLocks && lockedNahCnt > 0);
            }
        }

        return {
            synced_tip: base.tipHeight, nah_coins: availNah, deposit_btc_fee_coins: availDepositFee,
            btc_fee_coins: availWithdrawFee, confirming_coins: mergedConfirmingCoins,
            incoming_confirming_nah: (base.incomingConfirmingNah || 0n) + extraConfirmingNah,
            locked_nah_coins_count: lockedNahCnt, locked_nah_total: lockedNahTot,
            locked_btc_fee_coins_count: lockedFeeCnt, locked_btc_fee_sats: lockedFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedCnt, cloud_unverified_fee_sats: cloudUnverifiedSats,
            fee_coins_sync_uncertain: feeCoinsSyncUncertain, nah_coins_sync_uncertain: nahCoinsSyncUncertain
        };
    }

    async function refreshPocketState(isManual = false, forceVaultRefresh = false, unsyncedInfoTtlMs = 0) {
        if (!unlockedAccount || !K.isSessionUnlocked()) return false;
        if (navigator.onLine === false) {
            if (isManual) showPocketNotice("⚠️ No internet connection — reconnect to sync your Pocket.", true);
            await renderPocketDashboardUi();
            return false;
        }
        if (!pocketStationInfo) {
            const okConn = await connectPocketStation(activePocketStationUrl, !isManual, isManual);
            return Boolean(okConn && walletStateSnap);
        }

        const myAddr = unlockedAccount.address;
        const myStUrl = activePocketStationUrl;
        const mySeq = ++pocketRefreshSeq;
        const reqStartMs = Date.now();
        const forceVault = Boolean(isManual || forceVaultRefresh);
        const shouldRefreshInfo = forceVault || shouldRefreshStationInfo(
            pocketStationInfo, lastStationInfoVerifiedAt, false, unsyncedInfoTtlMs, reqStartMs
        );

        try {
            const { stSnap, freshInfo, freshUrlBind, infoRootCheck } = await fetchStateAndFreshInfo({
                stationUrl: myStUrl,
                address: myAddr,
                curStationInfo: pocketStationInfo,
                shouldRefreshInfo,
                requestStartedAtMs: reqStartMs
            });
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            if (hasStationIdentityChanged(pocketStationInfo, freshInfo) || hasStationIdentityChanged(pocketStationInfo, stSnap)) {
                walletProofStatus = { ok: false, equivocation: true, reason: "Station changed its signing key or Bitcoin timechain Vault address while your Pocket was open." };
                pocketStationHealth = { proofsOk: false, equivocation: true, confirmedDeficit: false, explorerOfflineOnly: false, reserveHealthy: false, reason: walletProofStatus.reason };
                renderStationTelemetryUi();
                await renderPocketDashboardUi();
                showPocketNotice(`🚨 <strong>Security Alert:</strong> ${esc(walletProofStatus.reason)}`, true);
                return false;
            }

            if (freshInfo) {
                pocketStationInfo = freshInfo;
                pocketUrlBinding = freshUrlBind || K.inspectStationUrlBinding(myStUrl, freshInfo.public_url);
                lastStationInfoVerifiedAt = Date.now();
            }

            const expBalBig = getPocketBalanceBig(stSnap);
            const { combinedProof, vaultStatus: vaultTc, health } = await verifyWalletStateSnapshot({
                stationUrl: myStUrl,
                stationInfo: pocketStationInfo,
                urlBind: pocketUrlBinding,
                address: myAddr,
                stateSnap: stSnap,
                expectedLiabilityBig: expBalBig,
                infoRootCheck,
                requestStartedAtMs: reqStartMs,
                forceVaultRefresh: forceVault,
                nonBlockingVaultRefresh: !forceVault
            });
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            walletStateSnap = stSnap;
            walletProofStatus = combinedProof;
            lastPocketSyncAt = Date.now();
            pocketStationHealth = { ...health, vaultTimechain: vaultTc };

            if (Array.isArray(stSnap.recent_transfers) && pocketStationInfo) {
                await harvestPeersFromTransfers(
                    stSnap.recent_transfers, myAddr, myStUrl, pocketStationInfo.station_pubkey_hex
                );
                if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;
            }

            renderStationTelemetryUi();
            await renderPocketDashboardUi();

            if (hasPendingDeepLink()) {
                if (!tryConsumePendingDeepLink(true, false)) syncPendingDeepLinkNotice(false);
            } else if (isManual) {
                hidePocketNotice();
            }
            return true;
        } catch (err) {
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr)) return false;
            if (isManual) showPocketNotice("❌ " + esc((err && err.message) || "Could not sync Pocket balance"), true);
            else syncPendingDeepLinkNotice(false);
            await renderPocketDashboardUi();
            return false;
        }
    }

    async function renderPocketDashboardUi() {
        const myRenderSeq = ++dashboardRenderSeq;
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const badgeEl = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");

        if (!unlockedAccount) return;
        const myAddr = unlockedAccount.address;
        const myStUrl = activePocketStationUrl;

        const balBig = getPocketBalanceBig();
        if (balEl) balEl.textContent = K.formatNahInt(balBig);

        const gate = getPocketStationGate();
        const h = pocketStationHealth || {};
        const vTc = h.vaultTimechain || null;

        if (badgeEl) {
            if (!walletStateSnap) { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = navigator.onLine === false ? "⚠️ CONNECTION LOST" : "🛡️ 1-FOR-1 PROOF: SYNCING..."; }
            else if (gate.severeAlert || !gate.urlOk) { badgeEl.className = "pill-badge pill-orange mb-0"; badgeEl.textContent = "🚨 RESERVE PROOF ALERT"; }
            else if (gate.reserveHealthy) { badgeEl.className = "pill-badge pill-green mb-0"; badgeEl.textContent = "✓ 1-FOR-1 BITCOIN TIMECHAIN VERIFIED"; }
            else if (pocketStationInfo && pocketStationInfo.indexer_synced === false) { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = "⏳ STATION SYNCING TIMECHAIN"; }
            else { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = "⏳ PROOF SIGNED • RETRYING TIMECHAIN"; }
        }

        if (porBox && pocketStationInfo) {
            const newestPor = getNewestVerifiedPorMeta();
            const totLiab = K.nahBig((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs);
            const porSeq = (newestPor && newestPor.por_seq) || 1;
            const vAddr = pocketStationInfo.vault_address;

            let timechainVaultLine = `<strong class="txt-gold">Bitcoin timechain check pending</strong>`;
            if (vTc && vTc.reachable) {
                const totV = vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n;
                const memV = vTc.mempoolVaultNah ?? 0n;
                timechainVaultLine = memV > 0n
                    ? `<strong class="txt-blue">${K.formatNahInt(totV)}</strong> verified on Bitcoin timechain (${K.formatNahInt(vTc.confirmedVaultNah)} 3+ blocks + ${K.formatNahInt(memV)} Vault change confirming)`
                    : `<strong class="txt-blue">${K.formatNahInt(vTc.confirmedVaultNah)}</strong> confirmed on Bitcoin timechain`;
            }

            porBox.innerHTML = `
                <div class="txt-gold fw-700 mb-1">🛡️ Live 1-for-1 Reserve Proof #${esc(porSeq)}</div>
                <div>• Your Verified Balance: <strong class="txt-blue">${K.formatNahInt(balBig)}</strong></div>
                <div>• Total Owed to All Pockets: <strong class="txt-white">${K.formatNahInt(totLiab)}</strong></div>
                <div>• Bitcoin Timechain Vault: ${timechainVaultLine}</div>
                <div class="mt-2 break-all">
                    • Vault Address: ${timechainAddrLinkHtml(vAddr, `${shortAddrText(vAddr)} (nahkahmotors.com ↗)`, "txt-gold fw-700")} <button type="button" class="zap-mini-btn" data-copy-text="${esc(vAddr)}">📋 COPY</button>
                </div>
                <div class="mt-2 fw-700 ${gate.severeAlert ? "txt-purple" : "txt-blue"}">
                    ${esc(gate.reason || h.reason || "1-for-1 backed on the Bitcoin timechain")}
                </div>
            `;
        }

        if (subEl) {
            if (isColdRegisterUnlocked()) {
                subEl.innerHTML = `<span class="txt-gold">❄️ Station Cold Register Address — open 🏪 MERCHANT for live Shop Register.</span>`;
            } else if (!walletStateSnap) {
                subEl.textContent = navigator.onLine === false ? "Reconnect to sync Pocket balance with your Station." : "Syncing Pocket balance with Station...";
            } else {
                const { baseFloorBig, openFloorBig, minTapBig, minKeepOpenZapBig, minFirstZapReadyBig } = getPocketZapFloorBounds(pocketStationInfo);
                const maxPartial = K.nahBig(walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_partial_send_nah);
                const maxSpend = K.nahBig(walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah);

                if (balBig === 0n) {
                    subEl.textContent = minFirstZapReadyBig > openFloorBig
                        ? `0-Balance Pocket • Min ${K.formatNahInt(openFloorBig)} to open (${minFirstZapReadyBig.toLocaleString("en-US")}+ nahs to zap & stay open)`
                        : `0-Balance Pocket • Min ${K.formatNahInt(openFloorBig)} first zap or top-up to open`;
                } else if (balBig < minKeepOpenZapBig || maxPartial === 0n) {
                    const shortfall = minKeepOpenZapBig > balBig ? (minKeepOpenZapBig - balBig) : 1n;
                    subEl.textContent = maxSpend >= minTapBig
                        ? `Keep-Open Zap Floor: ${K.formatNahInt(minKeepOpenZapBig)} (+${K.formatNahInt(shortfall)} more) • Full Sweep: ${K.formatNahInt(maxSpend)}`
                        : `Below ${K.formatNahInt(minKeepOpenZapBig)} zap floor • Top up +${K.formatNahInt(shortfall)} more to zap`;
                } else if (maxSpend > maxPartial) {
                    subEl.textContent = `Zap Budget (Keep Open): ${K.formatNahInt(maxPartial)} • Full Sweep: ${K.formatNahInt(maxSpend)}`;
                } else {
                    subEl.textContent = `1-Tap Zap Budget: ${K.formatNahInt(maxPartial)} • Min Open Balance: ${K.formatNahInt(baseFloorBig)}`;
                }
            }
        }

        if (pendBox) {
            const cd = getLivePocketCooldowns();
            const cardsHtml = renderPendingSettlementsHtml({
                pendingDeposits: walletStateSnap && walletStateSnap.pending_deposits,
                pendingWithdrawals: walletStateSnap && walletStateSnap.pending_withdrawals,
                prepExpiresInSec: cd.prepExpiresInSec,
                allowCancelPrep: true,
                showExplorerLinks: true,
                includeSeconds: false
            });
            if (!cardsHtml) {
                pendBox.style.display = "none";
                pendBox.innerHTML = "";
            } else {
                pendBox.style.display = "block";
                pendBox.innerHTML = `<div class="sub-heading">⏳ ACTIVE BITCOIN TIMECHAIN SETTLEMENTS</div>${cardsHtml}`;
                pendBox.querySelectorAll("button[data-cancel-prep-wid]").forEach((btn) => {
                    btn.onclick = () => {
                        if (isPocketActionBusy()) return;
                        touchActivity();
                        cancelPreparedWithdrawal(btn.getAttribute("data-cancel-prep-wid"), btn);
                    };
                });
            }
        }

        renderZapCircleList();

        const curColdAddr = getStationColdAddress(pocketStationInfo);
        await renderVerifiedReceiptList({
            containerEl: histEl,
            txList: walletStateSnap && walletStateSnap.recent_transfers,
            limit: 16,
            maxLimit: 50,
            stationPubkeyHex: pocketStationInfo && pocketStationInfo.station_pubkey_hex,
            stationUrl: myStUrl,
            emptyHtml: "No Pocket payments recorded yet on this Station.",
            isStaleFn: () => (myRenderSeq !== dashboardRenderSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl),
            describeTxFn: (tx) => describeWalletTransferRow(tx, myAddr, { coldAddress: curColdAddr })
        });
    }

    // --- 7. ZAP CIRCLE (SAVED + RECENT) & ACTIVE STATION POCKETS BOARD ---
    function isEligibleZapPeerAddr(rawAddr, { infoObj = pocketStationInfo, excludeAddr = "", allowCold = false } = {}) {
        const clean = K.normLower(rawAddr);
        if (!clean || (excludeAddr && clean === K.normLower(excludeAddr))) return false;
        if (!K.isValidP2trAddress(clean) || K.getForbiddenRecipientReason(clean, infoObj)) return false;
        if (!allowCold && clean === getStationColdAddress(infoObj)) return false;
        return true;
    }

    function loadSavedZapPeersFromStorage() {
        const out = [];
        for (const p of readStorageJsonArray(SAVED_PEERS_KEY)) {
            if (!p || typeof p !== "object") continue;
            const addr = K.normLower(p.address);
            if (!K.isValidP2trAddress(addr) || out.some((x) => x.address === addr)) continue;
            out.push({ address: addr, handle: K.truncateUtf8Str(p.handle || "", 28), stationUrl: K.normalizeOptionalStationUrl(p.stationUrl || "", true) });
            if (out.length >= 32) break;
        }
        savedZapPeers = out;
    }

    function saveZapPeersToStorage() {
        if (!canPersistPrivatePrefs()) return;
        writeStorageStr(SAVED_PEERS_KEY, JSON.stringify(savedZapPeers.slice(0, 32)));
    }

    const findSavedPeer = (addr) => {
        const clean = K.normLower(addr);
        return savedZapPeers.find((p) => p.address === clean) || null;
    };

    const findSavedPeerHandle = (addr) => {
        const p = findSavedPeer(addr);
        return (p && p.handle) ? p.handle : "";
    };

    function rememberZapPeer(rawAddr, rawHandle = "", rawStationUrl = activePocketStationUrl, overwriteHandle = false) {
        const cleanAddr = K.normLower(rawAddr);
        if (!isEligibleZapPeerAddr(cleanAddr, {
            excludeAddr: unlockedAccount ? unlockedAccount.address : "",
            allowCold: Boolean(overwriteHandle)
        })) {
            return false;
        }

        const handle = K.truncateUtf8Str(rawHandle || "", 28);
        let normSt = "";
        try { normSt = K.normalizeOptionalStationUrl(rawStationUrl || "", true); } catch (e) {}

        const existing = findSavedPeer(cleanAddr);
        if (existing) {
            if (overwriteHandle || (!existing.handle && handle)) existing.handle = handle;
            if (normSt && (overwriteHandle || !existing.stationUrl)) existing.stationUrl = normSt;
        } else {
            savedZapPeers.unshift({ address: cleanAddr, handle, stationUrl: normSt });
            if (savedZapPeers.length > 32) savedZapPeers.length = 32;
        }
        saveZapPeersToStorage();
        renderZapCircleList();
        return true;
    }

    async function harvestPeersFromTransfers(txList, myAddr, stationUrl = activePocketStationUrl, stationPubkeyHex = "") {
        if (!Array.isArray(txList) || !txList.length || !stationPubkeyHex) return;
        let normSt = "";
        try { normSt = K.normalizeOptionalStationUrl(stationUrl || "", true); } catch (e) {}
        let changed = false;

        for (const tx of txList) {
            if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
            const s = K.normLower(tx.sender_address);
            const r = K.normLower(tx.recipient_address);
            const peer = s === myAddr ? r : (r === myAddr ? s : "");
            if (!isEligibleZapPeerAddr(peer, { excludeAddr: myAddr, allowCold: false })) continue;
            const existing = findSavedPeer(peer);
            if (existing && (existing.stationUrl || !normSt)) continue;
            if (!existing && savedZapPeers.length >= 32) continue;
            if (!(await K.verifyPaymentReceipt(tx, stationPubkeyHex))) continue;

            const liveExisting = findSavedPeer(peer);
            if (liveExisting) {
                if (!liveExisting.stationUrl && normSt) {
                    liveExisting.stationUrl = normSt;
                    changed = true;
                }
            } else if (savedZapPeers.length < 32) {
                savedZapPeers.push({ address: peer, handle: "", stationUrl: normSt });
                changed = true;
            }
        }
        if (changed) saveZapPeersToStorage();
    }

    function prefillZapPeerForm(rawPeerAddr) {
        if (isPocketActionBusy()) return;
        touchActivity();
        const peerAddr = K.normLower(rawPeerAddr);
        if (!peerAddr) return;
        const existingPeer = findSavedPeer(peerAddr);
        const existingSt = (existingPeer && existingPeer.stationUrl) || "";
        const existingHandle = (existingPeer && existingPeer.handle) || "";
        zapPeerTracker.boundAddr = peerAddr;
        zapPeerTracker.destStation = existingSt;
        zapPeerTracker.memo = existingHandle;
        zapPeerAutoMemo = Boolean(existingHandle);

        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        if (addrInp) addrInp.value = peerAddr;
        if (nameInp) {
            nameInp.value = existingHandle;
            scrollElementIntoViewSmooth(nameInp, "nearest");
            nameInp.focus();
        }
    }

    function bindZapPeerFormInputs() {
        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        const addBtn = byId("btn-add-zap-peer");
        if (peerNameInp) {
            peerNameInp.oninput = () => {
                touchActivity();
                zapPeerAutoMemo = false;
            };
        }
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                touchActivity();
                const parsed = K.tryParseNahInput(peerAddrInp.value, activePocketStationUrl, false);
                K.syncBoundUriTracker(zapPeerTracker, parsed, peerAddrInp, {
                    keepLocalStation: true,
                    onAdoptUri: (dec) => {
                        if (peerNameInp) {
                            const incomingMemo = K.truncateUtf8Str(dec.memo || "", 28);
                            if (!peerNameInp.value.trim() || zapPeerAutoMemo) {
                                peerNameInp.value = incomingMemo;
                                zapPeerAutoMemo = Boolean(incomingMemo);
                            }
                        }
                    },
                    onClearBound: () => {
                        if (peerNameInp && zapPeerAutoMemo) {
                            peerNameInp.value = "";
                            zapPeerAutoMemo = false;
                        }
                    }
                });
            };
        }
        if (addBtn) addBtn.onclick = handleAddZapPeerForm;
        bindEnterKey(peerAddrInp, handleAddZapPeerForm);
        bindEnterKey(peerNameInp, handleAddZapPeerForm);
    }

    function handleAddZapPeerForm() {
        touchActivity();
        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        if (!addrInp) return;

        let parsed;
        try {
            parsed = K.tryParseNahInput(addrInp.value, activePocketStationUrl, true);
        } catch (err) {
            showPocketNotice("⚠️ " + esc(err.message), true, true);
            return;
        }
        K.syncBoundUriTracker(zapPeerTracker, parsed, addrInp, { keepLocalStation: true });
        const cleanAddr = parsed.address;
        const stUrl = zapPeerTracker.boundAddr === cleanAddr ? zapPeerTracker.destStation : "";
        const memoName = zapPeerTracker.boundAddr === cleanAddr ? zapPeerTracker.memo : "";

        const addrErr = K.explainInvalidRecipientAddress(cleanAddr, pocketStationInfo);
        if (addrErr) { showPocketNotice("⚠️ " + esc(addrErr), true, true); return; }
        if (unlockedAccount && cleanAddr === unlockedAccount.address) { showPocketNotice("⚠️ That is your own Pocket bc1p address.", true, true); return; }

        const handle = K.truncateUtf8Str((nameInp && nameInp.value) || memoName || "", 28);
        rememberZapPeer(cleanAddr, handle, stUrl || activePocketStationUrl, true);

        resetZapPeerFormInputs();
        clearTransientPocketNotice();
    }

    function removeSavedZapPeer(addr) {
        const clean = K.normLower(addr);
        savedZapPeers = savedZapPeers.filter((p) => p.address !== clean);
        saveZapPeersToStorage();
        renderZapCircleList();
    }

    const renderZapPeerRowHtml = (titleHtml, subHtml, actionsHtml) =>
        `<div class="zap-peer-row"><div class="zap-peer-meta"><div class="zap-peer-handle">${titleHtml}</div>${subHtml ? `<div class="zap-peer-addr">${subHtml}</div>` : ""}</div><div class="zap-peer-actions">${actionsHtml}</div></div>`;

    function renderPeerZapActionsHtml({ address, stationUrl, handle = "", showRemove = false }) {
        const zapUri = K.encodeNahPaymentUri({ recipientAddress: address, stationUrl: stationUrl || activePocketStationUrl, memo: handle });
        const remHtml = showRemove
            ? `<button type="button" class="zap-mini-btn txt-purple" data-remove-peer="${esc(address)}" title="Remove">✕</button>`
            : "";
        return `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP</button><button type="button" class="zap-mini-btn" data-name-peer="${esc(address)}" title="Save nickname">🏷️</button>${remHtml}`;
    }

    function renderZapCircleList() {
        const el = byId("pocket-zap-circle-list");
        if (!el) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const visible = savedZapPeers.filter((p) => p.address !== myAddr);
        if (visible.length === 0) { el.textContent = "People you zap or save appear here for 1-tap zapping."; return; }
        el.innerHTML = visible.slice(0, 14).map((p) => renderZapPeerRowHtml(
            p.handle ? esc(p.handle) : shortAddress(p.address),
            p.handle ? shortAddress(p.address) : "",
            renderPeerZapActionsHtml({ address: p.address, stationUrl: p.stationUrl, handle: p.handle || "", showRemove: true })
        )).join("");
    }

    async function refreshZapBoard(isManual = false) {
        const el = byId("pocket-zap-board-list");
        if (!el) return;
        if (navigator.onLine === false) { el.textContent = "Reconnect to view verified Station check-ins."; return; }
        if (!pocketStationInfo) { el.textContent = "Connect to a Station to load active Pockets."; return; }
        const coldAddr = getValidStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            el.textContent = "This Station has not set up a public check-in address yet.";
            return;
        }

        const mySeq = ++boardRefreshSeq;
        const stUrl = activePocketStationUrl;
        const stPkHex = pocketStationInfo.station_pubkey_hex;
        if (isManual) el.textContent = "Checking signed Station check-ins...";

        try {
            const st = await fetchStationJson(stUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 9500);
            if (mySeq !== boardRefreshSeq || stUrl !== activePocketStationUrl) return;

            const txs = Array.isArray(st && st.recent_transfers) ? st.recent_transfers : [];
            const members = [];
            const seen = new Set();

            for (const tx of txs) {
                if (!tx || String(tx.rail || "").trim().toUpperCase() !== "POCKET_TO_POCKET") continue;
                if (K.normLower(tx.recipient_address) !== coldAddr) continue;
                const sender = K.normLower(tx.sender_address);
                if (seen.has(sender) || !isEligibleZapPeerAddr(sender, { allowCold: false })) continue;
                if (!(await K.verifyPaymentReceipt(tx, stPkHex))) continue;
                if (mySeq !== boardRefreshSeq || stUrl !== activePocketStationUrl) return;
                seen.add(sender);
                members.push({ address: sender, lastSeen: tx.created_at });
                if (members.length >= 12) break;
            }

            if (members.length === 0) {
                el.innerHTML = `No check-ins recorded yet — tap <strong>📣 CHECK IN ON BOARD</strong> above to be the first verified Pocket on this Station!`;
                return;
            }

            const myAddr = unlockedAccount ? unlockedAccount.address : "";
            el.innerHTML = members.map((m) => {
                const isMe = m.address === myAddr;
                const savedName = findSavedPeerHandle(m.address);
                const label = isMe ? `${savedName ? esc(savedName) + " " : ""}<span class="txt-blue">(YOU)</span>` : (savedName ? esc(savedName) : shortAddress(m.address));
                const subAddr = (isMe || savedName) ? `${shortAddress(m.address)} • ` : "";
                const actions = isMe
                    ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(m.address)}">📋 COPY</button>`
                    : renderPeerZapActionsHtml({ address: m.address, stationUrl: stUrl, handle: savedName || "", showRemove: false });

                return renderZapPeerRowHtml(label, `${subAddr}Checked in ${esc(formatLocalTime(m.lastSeen))}`, actions);
            }).join("");
        } catch (err) {
            if (mySeq === boardRefreshSeq) el.textContent = "Could not load Station check-in board right now.";
        }
    }

    async function prepareBoardCheckInUri() {
        if (isPocketActionBusy()) return "";
        touchActivity();
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return "";
        const coldAddr = getValidStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            showPocketNotice("⚠️ This Station has not set up a public check-in address yet.", true, true);
            return "";
        }
        if (!walletStateSnap && navigator.onLine !== false) await refreshPocketState(false);

        const { baseFloorBig, openFloorBig, minTapBig, minTapFeeBig, minTapTotalDebitBig, minKeepOpenZapBig, minFirstZapReadyBig } = getPocketZapFloorBounds(pocketStationInfo);
        const curBal = getPocketBalanceBig();
        const canCheckIn = curBal === minTapTotalDebitBig || curBal >= minKeepOpenZapBig;

        if (walletStateSnap && !canCheckIn) {
            const feeBreakdown = minTapFeeBig > 0n ? ` + ${K.formatNahInt(minTapFeeBig)} fee` : "";
            if (curBal === 0n) {
                showPocketNotice(`⚠️ <strong>Need ${K.formatNahInt(minFirstZapReadyBig)} to Check In:</strong> Your Pocket balance is <strong>0 nahs</strong>. Top up or receive at least <strong>${K.formatNahInt(minFirstZapReadyBig)}</strong> (${K.formatNahInt(openFloorBig)} open minimum + ${K.formatNahInt(minTapBig)} check-in zap${feeBreakdown}) to check in while keeping your Pocket open.`, true, true);
            } else {
                const needMore = minKeepOpenZapBig > curBal ? (minKeepOpenZapBig - curBal) : 1n;
                showPocketNotice(`⚠️ <strong>Need ${K.formatNahInt(minKeepOpenZapBig)} to Check In:</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong>, so a ${K.formatNahInt(minTapBig)} check-in zap${feeBreakdown} would drop your balance below the <strong>${K.formatNahInt(baseFloorBig)}</strong> open minimum. Receive or top up at least <strong>+${K.formatNahInt(needMore)}</strong> more first.`, true, true);
            }
            return "";
        }
        return K.encodeNahPaymentUri({ recipientAddress: coldAddr, amountNah: minTapBig, stationUrl: activePocketStationUrl, memo: "Board Check-In" });
    }

    window.NahPayPocket = Object.freeze({
        BUILD_ID, NAHKAH_EXPLORER_URL,
        DEFAULT_STATION_URL, POCKET_STATION_KEY, POS_STATION_KEY, HIGH_MINER_FEE_WARN_SATS,
        EVT_TEARDOWN_DRAWERS, EVT_WITHDRAW_LOCK_CLEARED,
        byId, esc, renderQrModeStage,
        initTactilePressEngine, bindEnterKey, bindPasswordToggleButtons,
        ensureImportSecurityGuardsBound, scrollElementIntoViewSmooth,
        readStorageStr, maybePersistVerifiedStation, shouldRefreshStationInfo, copyTextWithFeedback,
        formatInputDigitsAsNah, formatAddressHighlight, shortAddrText, shortAddress, formatLocalTime,
        formatFeeRatePlain, formatShopChipLabel, buildAcquireNahLinksHtml,
        timechainTxLinkHtml, timechainAddrLinkHtml,
        buildReceiptProofUrl, renderReceiptProofAnchorHtml, renderVerifiedReceiptList, resetReceiptListExpansion,
        renderPendingSettlementsHtml, describeWalletTransferRow,
        setNoticeBox, renderErrorNoticeHtml, showPocketNotice, hidePocketNotice,
        clearTransientPocketNotice, withButtonBusy,
        setDeepLinkController, tryConsumePendingDeepLink, notifyPaymentSettled,
        loadSavedShopsFromStorage, renderSavedShopsBar, removeSavedShop,
        getActivePocketStationUrl, setActivePocketStationUrl, getPocketStationInfo,
        getPocketStationGate, getStationColdAddress, getValidStationColdAddress, hasStationIdentityChanged,
        getPolicyBound, getEffectiveOpenFloor, getPocketZapFloorBounds,
        isSponsoredWithdrawReadyOnStation, isTimechainRailPreference,
        getServerClockOffsetSec, serverTsToLocalMs,
        buildSafeBoundSwitchBtn, describeStationStatus,
        fetchStationJson, fetchStateAndFreshInfo, fetchStationQuote, postSignedPocketAction,
        fetchAndVerifyStationBundle, verifyWalletStateSnapshot, verifyPosStateProof,
        connectPocketStation, ensurePocketStationReady,
        touchActivity, resetPasswordFields, clearImportPadState, clearSensitiveInputs,
        showPocketEntryOrUnlockScreen, openImportScreen, maskImportChips, undoImportWord,
        clearAllImportWords, updatePasswordMeter, handleFinalizeImport, handleUnlockPocket,
        lockPocketSession, wipePocketPrompt, getUnlockedAccount, isUnlockedFor,
        isColdRegisterUnlocked, isPocketActionBusy, withPocketActionBusy, getWalletStateSnap,
        getLastPocketSyncAt, getPocketBalanceBig, resolveQuotedPocketBalance,
        checkPocketDebitFeasibility, getLivePocketCooldowns, checkExpiredPreparedLock,
        cancelPreparedWithdrawal, fetchPocketTimechainCoins, refreshPocketState,
        loadSavedZapPeersFromStorage, findSavedPeer, findSavedPeerHandle, rememberZapPeer,
        resetZapPeerFormInputs, prefillZapPeerForm, bindZapPeerFormInputs,
        handleAddZapPeerForm, removeSavedZapPeer, refreshZapBoard, prepareBoardCheckInUri
    });
})();
