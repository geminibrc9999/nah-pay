// nah-pay-pocket.js (v6.8.7) — Layer 2: Station Transport, 1-for-1 Backing Gate, Free Starter Gift, Forum Post/Comment Engine, Secret-Word Pad, Pocket Dashboard & Friends Hub

(function () {
    "use strict";

    const BUILD_ID = "6.8";
    const K = window.NahPayKeys;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function") {
        throw new Error("Wallet modules (nah-pay-keys.js & nah-pay-core.js) must load before nah-pay-pocket.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-pocket.js");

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
    const IMPORT_IDLE_MS = K.SESSION_IDLE_MS;
    const IMPORT_BG_WIPE_MS = 3 * 60 * 1000;

    const SIGNAL_POST_MAX_BODY_CHARS = 50000;
    const SIGNAL_COMMENT_MAX_BODY_CHARS = 17000;
    const DEFAULT_SIGNAL_POST_MIN_ZAP_NAH = 100000n;
    const DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH = 1000n;
    const SIGNAL_POST_COOLDOWN_SEC = 600;
    const SIGNAL_POST_MAX_PER_HOUR = 12;
    const SIGNAL_COMMENT_COOLDOWN_SEC = 15;
    const SIGNAL_COMMENT_MAX_PER_HOUR = 180;
    const SIGNAL_THREAD_MAX_COMMENTS = 500;

    const EVT_TEARDOWN_DRAWERS = "nahpay:teardown-drawers";
    const EVT_WITHDRAW_LOCK_CLEARED = "nahpay:withdraw-lock-cleared";
    const EVT_FAUCET_CLAIMED = "nahpay:faucet-claimed";

    const PASSWORD_TOGGLE_GROUPS = Object.freeze([
        ["btn-show-unlock-pwd", ["pay-unlock-pwd"]],
        ["btn-show-import-pwd", ["pay-import-pwd1", "pay-import-pwd2"]]
    ]);

    const LAST_RENDERED_HTML = new WeakMap();

    const byId = (id) => document.getElementById(id);
    const esc = (v) => K.escapeHtml(v);

    function setHtmlIfChanged(elOrId, htmlStr) {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return false;
        const next = String(htmlStr ?? "");
        const prev = LAST_RENDERED_HTML.get(el);
        if (
            prev &&
            prev.raw === next &&
            el.firstChild === prev.firstChild &&
            el.lastChild === prev.lastChild
        ) {
            return false;
        }
        el.innerHTML = next;
        LAST_RENDERED_HTML.set(el, {
            raw: next,
            firstChild: el.firstChild,
            lastChild: el.lastChild
        });
        return true;
    }

    function hideAndClearElements(...elsOrIds) {
        for (const item of elsOrIds) {
            const el = typeof item === "string" ? byId(item) : item;
            if (el) {
                if (el.dataset && el.dataset.qrPayload) delete el.dataset.qrPayload;
                el.style.display = "none";
                if (el.firstChild) el.innerHTML = "";
                LAST_RENDERED_HTML.delete(el);
            }
        }
    }

    // --- 1. RUNTIME STATE (STATION, SESSION, UNSAVED WALLET BACKUP, DEEP-LINK HOOK, SHOPS, FRIENDS & BOARD) ---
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

    let ephemeralSeedRevealed = false;
    let ephemeralRevealedWords = [];
    let ephemeralSaveFormOpen = false;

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
    const LAST_OWN_COMMENT_AT_MS = new Map();

    function resetReceiptListExpansion(listId = "") {
        if (listId) RECEIPT_LIST_EXPANDED.delete(listId);
        else RECEIPT_LIST_EXPANDED.clear();
    }

    function clearEphemeralBackupUiState() {
        ephemeralSeedRevealed = false;
        ephemeralSaveFormOpen = false;
        if (Array.isArray(ephemeralRevealedWords)) ephemeralRevealedWords.fill("");
        ephemeralRevealedWords = [];
    }

    function hideEphemeralSeedPreview() {
        if (!ephemeralSeedRevealed && !ephemeralSaveFormOpen) return;
        clearEphemeralBackupUiState();
        renderEphemeralSeedBackupBar();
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

    // --- 2. SHARED DOM, QR STAGE, STORAGE, CLIPBOARD, EXPLORER LINKS & RECEIPT/SETTLEMENT PRIMITIVES ---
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
        if (svgSlot && (svgSlot.dataset.qrPayload !== activePayload || !svgSlot.querySelector("svg"))) {
            try {
                svgSlot.innerHTML = K.buildQrSvgHtml(activePayload);
                svgSlot.dataset.qrPayload = activePayload;
            } catch (err) {
                delete svgSlot.dataset.qrPayload;
                svgSlot.innerHTML = `<div class="fs-xs fw-700 txt-purple">${esc(err.message || "Could not create QR code")}</div>`;
            }
        }
        if (uriEl && uriEl.textContent !== activePayload) uriEl.textContent = activePayload;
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
            } else if (copyBtn.textContent !== desiredLabel) {
                copyBtn.textContent = desiredLabel;
            }
        }
        return activePayload;
    }

    function initTactilePressEngine() {
        const PRESS_SEL = ".tab-btn, .btn-primary, .btn-orange, .btn-dark, .btn-green, .btn-coral, .btn-cream, .btn-zap, button.pill-badge, .az-key-btn, .bip39-suggest-btn, .zap-chip, .zap-inline-btn, .zap-mini-btn, .signal-zap-btn, .signal-sort-btn, .signal-pinned-bar, button.receipt-code-tag, .qr-mode-btn";
        let pressedEl = null;
        let pressedAt = 0;
        let releaseTimer = null;
        const clearPressedNow = () => {
            if (releaseTimer) {
                clearTimeout(releaseTimer);
                releaseTimer = null;
            }
            if (pressedEl) {
                pressedEl.classList.remove("is-pressed");
                pressedEl = null;
            }
        };
        const clearPressed = () => {
            if (!pressedEl) return;
            const rem = 70 - (Date.now() - pressedAt);
            if (rem > 0) {
                if (!releaseTimer) releaseTimer = setTimeout(clearPressedNow, rem);
            } else {
                clearPressedNow();
            }
        };
        document.addEventListener("pointerdown", (e) => {
            clearPressedNow();
            const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!targetEl || typeof targetEl.closest !== "function") return;
            const hit = targetEl.closest(PRESS_SEL);
            if (hit && !hit.disabled) {
                pressedEl = hit;
                pressedAt = Date.now();
                hit.classList.add("is-pressed");
            }
        }, { passive: true });
        ["pointerup", "pointercancel"].forEach((ev) => {
            document.addEventListener(ev, clearPressed, { passive: true });
        });
        window.addEventListener("blur", clearPressedNow, { passive: true });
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

    function writePrivateJsonPref(key, list, maxItems) {
        if (canPersistPrivatePrefs()) writeStorageStr(key, JSON.stringify(list.slice(0, maxItems)));
    }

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

    function explorerAnchorHtml(titleDetail, labelText, className = "txt-blue fw-700 nowrap") {
        const clsAttr = className ? ` class="${esc(className)}"` : "";
        const title = titleDetail
            ? `Check ${titleDetail} on nahkahmotors.com`
            : "Open nahkahmotors.com explorer";
        return `<a href="${NAHKAH_EXPLORER_URL}" target="_blank" rel="noopener noreferrer"${clsAttr} title="${esc(title)}">${esc(labelText)}</a>`;
    }

    function timechainTxLinkHtml(txid, labelText = "nahkahmotors.com ↗", className = "txt-blue fw-700 nowrap") {
        const cleanTx = K.cleanHex64(txid) || String(txid ?? "").trim();
        return explorerAnchorHtml(cleanTx ? `Transaction ${cleanTx}` : "", labelText, className);
    }

    function timechainAddrLinkHtml(addr, labelText = "", className = "txt-blue fw-700") {
        const rawAddr = String(addr ?? "").trim();
        const cleanAddr = /^(?:bc1|tb1|bcrt1)/i.test(rawAddr) ? rawAddr.toLowerCase() : rawAddr;
        return explorerAnchorHtml(cleanAddr, labelText || `${shortAddrText(cleanAddr)} (nahkahmotors.com ↗)`, className);
    }

    function formatLocalTime(unixSec, includeSeconds = false) {
        const ts = Number(unixSec || 0);
        if (!ts || !Number.isFinite(ts)) return "Just now";
        try {
            const d = new Date(ts * 1000);
            if (Number.isNaN(d.getTime())) return "";
            const sameYear = d.getFullYear() === new Date().getFullYear();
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
        return `${(n / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}%`;
    }

    function formatShopChipLabel(stationUrl) {
        try {
            const u = new URL(stationUrl);
            return `${u.host}${(u.pathname || "").replace(/\/+$/, "")}`;
        } catch (e) {
            return String(stationUrl || "").replace(/^https?:\/\//i, "");
        }
    }

    const buildAcquireNahLinksHtml = () =>
        `<a href="https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">Satflow ↗</a> or <a href="https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">UniSat ↗</a>`;

    function buildReceiptProofUrl(stationUrl, transferId) {
        const tid = K.normLower(transferId);
        if (!K.isHexStr(tid, 32)) return "";
        const normSt = K.tryNormalizeStationUrl(stationUrl || activePocketStationUrl, true);
        return normSt ? `${normSt}/station/v1/receipt/${tid}` : "";
    }

    function renderReceiptProofAnchorHtml(stationUrl, transferId, onDarkBg = false) {
        const tid = K.normLower(transferId);
        if (!K.isHexStr(tid, 32)) return "";
        const normSt = K.tryNormalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const stAttr = normSt ? ` data-inspect-station="${esc(normSt)}"` : "";
        return onDarkBg
            ? ` • <button type="button" class="zap-mini-btn" data-inspect-query="${esc(tid)}"${stAttr} title="View receipt details">🔎 View Receipt</button>`
            : ` <button type="button" class="receipt-proof-link" data-inspect-query="${esc(tid)}"${stAttr} title="View receipt details">🔎 Receipt</button>`;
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
        const txActionsHtml = (txid) => `<div class="btn-row"><button type="button" class="zap-mini-btn" data-copy-text="${esc(txid)}">📋 COPY TxID</button>${showExplorerLinks ? ` ${timechainTxLinkHtml(txid, "nahkahmotors.com ↗", "zap-mini-btn")}` : ""}</div>`;
        const makeRow = (modCls, titleCls, titleText, subHtml, actionsHtml, txidVal = "") => {
            const cleanTx = K.cleanHex64(txidVal) || String(txidVal || "").trim();
            const txidRowHtml = cleanTx
                ? `<div class="pending-txid-row"><span class="pending-txid-label">TxID:</span>${esc(cleanTx)}</div>`
                : "";
            return `<div class="pending-card${modCls ? ` ${modCls}` : ""}${extraCls}"><div class="pending-head-grid"><div><strong${titleCls ? ` class="${titleCls}"` : ""}>${esc(titleText)}</strong><div class="fs-xs">${subHtml}</div></div>${actionsHtml}</div>${txidRowHtml}</div>`;
        };

        const cards = [];
        for (const d of deps) {
            if (!d) continue;
            const subHtml = includeSeconds
                ? `${esc(formatLocalTime(d.created_at, true))} • Waiting for 3 blocks`
                : "Adds to your Pocket automatically after 3 blocks on the Bitcoin timechain.";
            cards.push(makeRow("pending-topup", "txt-blue", `📥 Top-Up Confirming (+${K.formatNahInt(d.amount_nah)})`, subHtml, txActionsHtml(d.txid), d.txid));
        }

        for (const w of wds) {
            if (!w) continue;
            if (w.status === "PREPARED") {
                if (allowCancelPrep) {
                    const remLbl = (prepExpiresInSec !== null && prepExpiresInSec > 0) ? `${prepExpiresInSec}s left` : "expiring...";
                    cards.push(makeRow(
                        "pending-lock",
                        "txt-purple",
                        `⏳ Unfinished Withdrawal (-${K.formatNahInt(w.amount_nah)} • ${remLbl})`,
                        "Finish confirming in Withdraw or tap Cancel to unlock your balance.",
                        `<button type="button" class="zap-mini-btn txt-purple" data-cancel-prep-wid="${esc(w.withdrawal_id)}">✕ CANCEL</button>`
                    ));
                } else {
                    cards.push(makeRow(
                        "pending-lock",
                        "txt-purple",
                        `⏳ Unfinished Withdrawal (-${K.formatNahInt(w.amount_nah)})`,
                        `To ${shortAddress(w.recipient_address)} • ${esc(formatLocalTime(w.created_at, includeSeconds))}`,
                        txActionsHtml(w.txid),
                        w.txid
                    ));
                }
            } else {
                const subHtml = includeSeconds
                    ? `To ${shortAddress(w.recipient_address)} • ${esc(formatLocalTime(w.created_at, true))}`
                    : `To ${shortAddress(w.recipient_address)} • Waiting for 3 blocks`;
                cards.push(makeRow("", "", `📤 Withdrawal Confirming (-${K.formatNahInt(w.amount_nah)})`, subHtml, txActionsHtml(w.txid), w.txid));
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
        const isFaucet = rail === "POCKET_FAUCET";
        const isDep = rail === "POCKET_DEPOSIT";
        const isWd = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
        const senderClean = K.normLower(tx && tx.sender_address);
        const recipClean = K.normLower(tx && tx.recipient_address);
        const isSent = !isDep && !isFaucet && senderClean === cleanSelf;
        const isIncomingOnChainWd = isWd && !isSent;

        const peerAddr = isSent ? recipClean : senderClean;
        const isPeerCold = Boolean(cleanCold && peerAddr === cleanCold);
        const peerHandle = isPeerCold ? "Shop Register" : findSavedPeerHandle(peerAddr);
        const peerDisplay = peerHandle ? `${esc(peerHandle)} (${shortAddress(peerAddr)})` : shortAddress(peerAddr);
        const hasActionHook = typeof renderPeerActionsFn === "function";
        const rawPeerActions = (hasActionHook && !isDep && !isFaucet && peerAddr !== cleanSelf)
            ? renderPeerActionsFn(peerAddr, isPeerCold)
            : "";
        const peerActionsBlock = rawPeerActions ? `<div class="btn-row mt-1">${rawPeerActions}</div>` : "";

        const feeBig = K.nahBig(tx && tx.operator_fee_nah);
        const stSatsBig = K.nahBig(tx && tx.station_fee_sats);

        let sign = isSent ? "-" : "+";
        let amountClass = isSent ? "txt-gold" : "txt-blue";
        let actionHtml;
        let feeColHtml = "0 nahs";
        let extraActionsHtml = "";

        if (isFaucet) {
            actionHtml = "🎁 Free Starter Gift (1-for-1 Backed)";
            feeColHtml = "0 nahs";
        } else if (isDep) {
            actionHtml = "📥 Top-Up Added from Bitcoin Timechain";
            feeColHtml = "0 nahs";
            extraActionsHtml = explorerAnchorHtml(cleanSelf, "⛓️ Explorer ↗", "zap-mini-btn");
        } else if (isIncomingOnChainWd) {
            sign = "💎 ";
            amountClass = "txt-blue";
            actionHtml = `${hasActionHook ? `⛓️ Bitcoin Timechain Payout from ${peerDisplay}` : `⛓️ Bitcoin Timechain Payout from ${peerDisplay} (to your wallet)`}${peerActionsBlock}`;
            feeColHtml = "0 nahs";
            extraActionsHtml = explorerAnchorHtml(cleanSelf, "⛓️ Explorer ↗", "zap-mini-btn");
        } else if (isWd) {
            const targetLabel = peerAddr === cleanSelf ? "Your Wallet" : peerDisplay;
            actionHtml = `📤 Withdrawn to ${targetLabel}${peerActionsBlock}`;
            feeColHtml = rail === "SPONSORED_WITHDRAW"
                ? esc(K.formatNahInt(feeBig))
                : (stSatsBig > 0n ? esc(`${K.formatSatsInt(stSatsBig)} exit`) : "sats fee");
            extraActionsHtml = explorerAnchorHtml(cleanSelf, "⛓️ Explorer ↗", "zap-mini-btn");
        } else if (isSent) {
            actionHtml = `${hasActionHook ? "⚡ Sent to" : "⚡ Zapped"} ${peerDisplay}${peerActionsBlock}`;
            feeColHtml = esc(K.formatNahInt(feeBig));
        } else {
            actionHtml = `⚡ Received from ${peerDisplay}${peerActionsBlock}`;
            feeColHtml = "0 nahs";
        }

        return { sign, amountClass, badgeHtml: "", subHtml: actionHtml, feeColHtml, extraActionsHtml };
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
            setHtmlIfChanged(containerEl, emptyHtml);
            return;
        }

        const listKey = containerEl.id || "receipt-list-default";
        const canExpand = cappedList.length > compactCap;
        const isExpanded = canExpand && Boolean(RECEIPT_LIST_EXPANDED.get(listKey));
        const visibleList = isExpanded ? cappedList : cappedList.slice(0, compactCap);

        const rows = [
            `<div class="receipt-table-head"><span>Payment &amp; Time</span><span>Fee</span><span>Receipt &amp; Actions</span></div>`
        ];
        for (const tx of visibleList) {
            const sigOk = await K.verifyPaymentReceipt(tx, stationPubkeyHex);
            if (isRenderStale()) return;
            const meta = describeTxFn(tx);
            const amtCls = sigOk ? (meta.amountClass || "txt-blue") : "txt-purple";
            const tid = K.normLower(tx && tx.transfer_id);
            const matchCode = K.formatReceiptMatchCode(tid);
            const stAttr = stationUrl ? ` data-inspect-station="${esc(stationUrl)}"` : "";
            const codeTagHtml = K.isHexStr(tid, 32)
                ? `<button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}"${stAttr} title="View Receipt ${esc(tid)}">${esc(matchCode)}</button>`
                : `<span class="receipt-code-tag">${esc(matchCode)}</span>`;
            const sigHtml = sigOk
                ? `<span class="txt-blue fs-xs fw-700" title="Receipt Signature Verified">✓</span>`
                : `<span class="txt-purple fs-xs fw-700">🚨 UNVERIFIED</span>`;
            const copyIdBtnHtml = K.isHexStr(tid, 32)
                ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(tid)}" title="Copy Receipt ID">📋 Copy ID</button>`
                : "";
            const inspectBtnHtml = K.isHexStr(tid, 32)
                ? `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(tid)}"${stAttr} title="View receipt details">🔎 Inspect</button>`
                : "";
            const feeColText = meta.feeColHtml !== undefined
                ? meta.feeColHtml
                : (K.nahBig(tx && tx.operator_fee_nah) > 0n
                    ? esc(K.formatNahInt(tx.operator_fee_nah))
                    : (K.nahBig(tx && tx.station_fee_sats) > 0n ? esc(K.formatSatsInt(tx.station_fee_sats)) : "0 nahs"));

            rows.push(`
                <div class="receipt-row receipt-grid">
                    <div class="receipt-col-main">
                        <div><strong class="mono ${esc(amtCls)}">${esc(meta.sign || "+")}${K.formatNahInt(tx.amount_nah)}</strong>${meta.badgeHtml || ""}</div>
                        <div class="fs-xs">${meta.subHtml || ""}</div>
                        <div class="receipt-col-time mono">${esc(formatLocalTime(tx.created_at, includeSeconds))}</div>
                    </div>
                    <div class="receipt-col-fee">${feeColText}</div>
                    <div class="receipt-col-actions">
                        <div class="receipt-action-line">${codeTagHtml}${sigHtml}${copyIdBtnHtml}</div>
                        <div class="receipt-action-line">${inspectBtnHtml}${meta.extraActionsHtml || ""}</div>
                    </div>
                </div>
            `);
        }

        if (canExpand) {
            const toggleLabel = isExpanded
                ? `▲ SHOW COMPACT VIEW (LATEST ${compactCap})`
                : `▼ SHOW LATEST ${cappedList.length} PAYMENTS`;
            rows.push(`<div class="mt-2"><button type="button" class="btn-cream btn-compact" style="width: 100%;" data-toggle-receipt-list="${esc(listKey)}">${esc(toggleLabel)}</button></div>`);
        }

        if (isRenderStale()) return;
        setHtmlIfChanged(containerEl, rows.join(""));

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
                    isStaleFn,
                    describeTxFn
                }).catch(() => {});
            };
        }
    }

    function setNoticeBox(elOrId, htmlMsg, isError = false, scrollPolicy = "none") {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return false;
        const msg = String(htmlMsg ?? "").trim();
        if (!msg) {
            hideAndClearElements(el);
            return false;
        }
        el.classList.toggle("notice-error", Boolean(isError));
        el.style.display = "block";
        const changed = setHtmlIfChanged(el, msg);
        if (scrollPolicy === "always") scrollElementIntoViewSmooth(el, "nearest");
        return changed;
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
            const norm = K.tryNormalizeStationUrl(u, true);
            if (norm && !out.includes(norm)) {
                out.push(norm);
                if (out.length >= 8) break;
            }
        }
        savedShops = out;
    }

    const saveShopsToStorage = () => writePrivateJsonPref(SAVED_SHOPS_KEY, savedShops, 8);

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
        const norm = K.tryNormalizeStationUrl(rawUrl, true) || String(rawUrl || "").trim();
        if (!norm || norm === DEFAULT_STATION_URL) return;
        savedShops = savedShops.filter((u) => u !== norm);
        saveShopsToStorage();
        renderSavedShopsBar();
    }

    function renderSavedShopsBar() {
        const bar = byId("pocket-saved-shops");
        if (!bar) return;
        if (savedShops.length <= 1 && activePocketStationUrl === DEFAULT_STATION_URL) {
            hideAndClearElements(bar);
            return;
        }
        const list = savedShops.includes(activePocketStationUrl) ? savedShops : [...savedShops, activePocketStationUrl];
        bar.style.display = "flex";
        setHtmlIfChanged(bar, `<span class="saved-shops-label">STATIONS:</span>` + list.map((u) => {
            const isAct = u === activePocketStationUrl;
            const delBtn = u !== DEFAULT_STATION_URL
                ? `<button type="button" class="shop-chip-del" data-remove-shop="${esc(u)}" title="Remove saved Station">✕</button>`
                : "";
            return `<span class="shop-chip-wrap${isAct ? " active" : ""}"><button type="button" class="shop-chip-btn" data-switch-station="${esc(u)}">${esc(formatShopChipLabel(u))}</button>${delBtn}</span>`;
        }).join(""));
    }

    // --- 4. STATION TRANSPORT (GET QUOTES + POST ACTIONS), 1-FOR-1 BACKING GATE & SWITCHER ---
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

    const isStationAtPocketCapacity = (infoObj = pocketStationInfo) => Boolean(
        infoObj && infoObj.effective_new_pocket_floor_nah === null
    );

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
        return K.tryNormalizeStationUrl(raw, true) || raw;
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
        const clamped = Math.max(-MAX_CLOCK_OFFSET_SEC, Math.min(MAX_CLOCK_OFFSET_SEC, Math.round(srv - (Date.now() / 1000))));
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
            throw new Error("Station returned an incomplete wallet balance response.");
        }
        const prevInfoLiab = K.nahBig(
            (curStationInfo && curStationInfo.por_root && curStationInfo.por_root.por_total_liabilities_nah) ??
            (curStationInfo && curStationInfo.pocket_liabilities_nahs)
        );
        if (!freshInfo && curStationInfo && K.nahBig(stSnap.por_proof.por_total_liabilities_nah) > prevInfoLiab) {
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

    async function fetchStationQuote(stationUrl, params = {}, timeoutMs = 10000) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params || {})) {
            if (v !== null && v !== undefined && String(v).trim() !== "") qs.set(k, String(v).trim());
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
        const mkStatus = (pocketHtml, posHeadHtml, keepFix = false) => ({
            fixBtnHtml: keepFix ? fixBtnHtml : "",
            pocketHtml,
            posHeadHtml
        });

        if (urlBind && !urlBind.ok) {
            return mkStatus(
                `<span class="txt-purple fw-700">🛡️ Address Mismatch:</span> ${esc(urlBind.reason)}${fixBtnHtml}`,
                `<span class="txt-purple fw-700">🛡️ Address Mismatch: ${esc(urlBind.reason)}</span>`,
                true
            );
        }
        if (!h.proofsOk || h.confirmedDeficit) {
            const alertTxt = h.reason || "Station 1-for-1 reserve check failed.";
            return mkStatus(
                `<span class="txt-purple fw-700">🚨 Reserve Alert:</span> ${esc(alertTxt)}`,
                `<span class="txt-purple fw-700">🚨 Reserve Alert: ${esc(alertTxt)}</span>`
            );
        }
        if (stationInfo && stationInfo.indexer_synced === false) {
            const syncNote = stationInfo.status_note || "Catching up with the latest Bitcoin timechain block";
            return mkStatus(
                `<span class="txt-gold fw-700">⏳ ${esc(syncNote)}</span>`,
                `<span class="txt-gold fw-700">⏳ Register Syncing • ${esc(syncNote)}${esc(privTag)}</span>`
            );
        }
        if (h.explorerOfflineOnly) {
            const offTxt = h.reason || "Bitcoin timechain explorer is busy — Station backing signature verified.";
            return mkStatus(
                `<span class="txt-gold fw-700">⏳ ${esc(offTxt)}</span>`,
                `<span class="txt-gold fw-700">⏳ Register Ready • Signed Backing OK (Bitcoin Timechain Check Pending)${esc(privTag)}</span>`
            );
        }

        const stCode = String((stationInfo && stationInfo.status) || "HEALTHY").toUpperCase();
        if (stationInfo && (stCode !== "HEALTHY" || stationInfo.workers_healthy === false)) {
            const opNote = String(stationInfo.status_note || h.reason || "Station maintenance notice.").trim();
            return mkStatus(
                `<span class="txt-blue fw-700">✓ 1-for-1 Backed on the Bitcoin Timechain</span>${esc(privTag)}<div class="mt-2"><span class="txt-gold fw-700">⚠️ ${esc(opNote)}</span></div>`,
                `<span class="txt-blue fw-700">✓ Register Ready • 1-for-1 Backed${esc(privTag)}</span><div class="fs-xs mt-2"><span class="txt-gold fw-700">⚠️ ${esc(opNote)}</span></div>`
            );
        }

        return mkStatus(
            `<span class="txt-blue fw-700">✓ 1-for-1 Backed on the Bitcoin Timechain</span>${esc(privTag)}`,
            `<span class="txt-blue fw-700">✓ Register Ready • 1-for-1 Backed${esc(privTag)}</span>`
        );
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
                    ? "1-for-1 Vault balance verified live on the Bitcoin timechain."
                    : `Station Vault on the Bitcoin timechain (${K.formatNahInt(totalBacked)}) is below total user Pocket balances (${K.formatNahInt(reqLiabBig)}).`);
            return { ...rawTc, totalBackedVaultNah: totalBacked, reachable, coversLiabilities, deficitNah, reason };
        };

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

        let reason = base.reason || "1-for-1 Backed on the Bitcoin Timechain";
        if (urlBind && !urlBind.ok) reason = urlBind.reason;
        else if (!proofsOk) reason = (porCheck && porCheck.reason) || "Station 1-for-1 reserve check failed.";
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
        const vaultStatus = await getCachedOrFreshVaultTimechainStatus(
            stationInfo.vault_address,
            reqLiab,
            Number((stationInfo && stationInfo.synced_tip) || 0),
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

    function getUnlockedInternalAddressReason() {
        if (!unlockedAccount) return "";
        const addr = unlockedAccount.address;
        if (!K.getForbiddenRecipientReason(addr, pocketStationInfo)) return "";
        const vAddr = K.normLower(pocketStationInfo && pocketStationInfo.vault_address);
        const stAddr = K.normLower(pocketStationInfo && pocketStationInfo.station_address);
        if (vAddr && addr === vAddr) {
            return "This address belongs to this Station's Vault — unlock a separate personal wallet instead.";
        }
        if (stAddr && addr === stAddr) {
            return "This address belongs to this Station's internal key — unlock a separate personal wallet instead.";
        }
        return "This address matches the default Station placeholder — unlock a separate personal wallet instead.";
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
        const internalReason = getUnlockedInternalAddressReason();
        const isColdReg = isColdRegisterUnlocked();
        if (!urlOk || internalReason || isColdReg) {
            return {
                urlOk,
                reserveHealthy: Boolean(urlOk && pocketStationHealth && pocketStationHealth.reserveHealthy),
                severeAlert: Boolean(!urlOk || internalReason),
                allowSend: false,
                allowDeposit: false,
                allowWithdraw: Boolean(!internalReason && !isColdReg),
                reason: !urlOk
                    ? pocketUrlBinding.reason
                    : (internalReason || "This address is this Station's shop register — open 🏪 MERCHANT for counter QRs, or unlock a separate personal wallet to send zaps."),
                switchBtnHtml: urlOk ? "" : buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO VERIFIED STATION ADDRESS")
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

        setHtmlIfChanged(subEl, describeStationStatus({
            currentUrl: activePocketStationUrl,
            stationInfo: pocketStationInfo,
            urlBind: pocketUrlBinding,
            health: pocketStationHealth,
            switchAttr: "data-switch-station",
            switchLabel: "SWITCH TO VERIFIED STATION ADDRESS"
        }).pocketHtml);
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
            if (!pocketStationInfo && subEl) setHtmlIfChanged(subEl, `<span class="txt-purple fw-700">⚠️ ${esc(err.message)}</span>`);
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
        if (subEl) subEl.textContent = `Connecting to ${formatShopChipLabel(normUrl)} & checking 1-for-1 Vault reserves...`;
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
                    if (subEl) setHtmlIfChanged(subEl, `<span class="txt-purple fw-700">❌ ${esc(errTxt)}</span>`);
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
        if (actionMode === "cross_station") {
            if (navigator.onLine === false) {
                showPocketNotice("🛡️ <strong>Action Paused:</strong> No internet connection — reconnect to reach your Station.", true, true);
                return false;
            }
            if (isColdRegisterUnlocked() || getUnlockedInternalAddressReason()) {
                showPocketNotice(`🛡️ <strong>Action Paused:</strong> ${esc(getPocketStationGate().reason)}`, true, true);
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
            !getUnlockedInternalAddressReason() &&
            (!pocketUrlBinding || pocketUrlBinding.ok) &&
            pocketStationInfo.indexer_synced !== false &&
            (!walletStateSnap || (pocketStationHealth && pocketStationHealth.explorerOfflineOnly))
        );
        if (needsLiveDepositSync) {
            if (unlockedAccount && K.isSessionUnlocked()) await refreshPocketState(false, true);
            else await connectPocketStation(activePocketStationUrl, true, true);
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

    // --- 5. ON-SCREEN SECRET-WORD PAD, UNSAVED POCKET BACKUP BAR & PASSWORD UNLOCK ---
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
            if (hasActiveImportSecrets()) wipeTimedOutImportSession("🔒 Secret-word pad automatically cleared after 15 minutes of inactivity.");
        }, IMPORT_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            hideEphemeralSeedPreview();
            if (hasActiveImportSecrets()) { importHiddenAtMs = Date.now(); maskImportChips(); }
        } else if (importHiddenAtMs > 0) {
            const elapsed = Date.now() - importHiddenAtMs;
            importHiddenAtMs = 0;
            if (elapsed > IMPORT_BG_WIPE_MS && hasActiveImportSecrets()) {
                wipeTimedOutImportSession("🔒 Secret-word pad automatically cleared after 3 minutes in the background.");
            }
        }
    });

    window.addEventListener("pagehide", () => {
        clearEphemeralBackupUiState();
        if (hasActiveImportSecrets()) clearImportPadState();
    });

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
        clearEphemeralBackupUiState();
        const uPwd = byId("pay-unlock-pwd");
        if (uPwd) uPwd.value = "";
    }

    function resetZapPeerFormInputs() {
        zapPeerTracker.boundAddr = "";
        zapPeerTracker.destStation = "";
        zapPeerTracker.memo = "";
        zapPeerAutoMemo = false;
        ["zap-peer-addr-input", "zap-peer-name-input"].forEach((id) => {
            const el = byId(id);
            if (el) el.value = "";
        });
    }

    function clearUnlockedPocketDom() {
        dashboardRenderSeq++;
        resetReceiptListExpansion("pocket-history-list");
        clearEphemeralBackupUiState();
        const setText = (id, txt) => { const el = byId(id); if (el) el.textContent = txt; };
        setText("pocket-addr-display", "...");
        setText("pocket-nah-bal", "0 nahs");
        setHtmlIfChanged("pocket-bounds-sub", "Ready to receive or top up nahs");
        setHtmlIfChanged("pocket-history-list", "No payments yet on this Station.");

        const badgeEl = byId("pocket-por-badge");
        if (badgeEl) {
            badgeEl.className = "pill-badge pill-amber mb-0";
            badgeEl.textContent = "🛡️ 1-FOR-1 BACKING: CHECKING...";
        }
        hideAndClearElements("pocket-por-box", "pocket-pending-box", "pocket-seed-backup-bar");
        const faucetEl = byId("pocket-faucet-banner");
        if (faucetEl) faucetEl.style.display = "none";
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
            [SAVED_PEERS_KEY, SAVED_SHOPS_KEY, POCKET_STATION_KEY].forEach((k) => writeStorageStr(k, ""));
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

    function renderEphemeralSeedBackupBar() {
        const bar = byId("pocket-seed-backup-bar");
        if (!bar) return;
        if (!unlockedAccount || !K.isSessionUnlocked() || !K.isEphemeralGeneratedSession()) {
            clearEphemeralBackupUiState();
            hideAndClearElements(bar);
            return;
        }

        const myAddr = unlockedAccount.address;
        const wordsHtml = (ephemeralSeedRevealed && ephemeralRevealedWords.length > 0)
            ? `
                <div class="seed-chip-box mt-2 mb-2">
                    ${ephemeralRevealedWords.map((w, idx) => `<span class="seed-word-chip"><span class="txt-gold-raw">#${idx + 1}</span>${esc(w)}</span>`).join("")}
                </div>
                <div class="btn-row mb-2">
                    <button type="button" id="btn-eph-copy-words" class="zap-mini-btn">📋 COPY 12 SECRET WORDS</button>
                    <span class="fs-xs txt-muted">Save your 12 secret words somewhere safe before adding funds.</span>
                </div>
            `
            : "";

        const saveFormHtml = ephemeralSaveFormOpen
            ? `
                <div class="mt-2 pt-2" style="border-top:1px dashed rgba(0,136,255,0.28);">
                    <div class="input-row mt-2">
                        <input type="password" id="eph-save-pwd1" maxlength="128" autocomplete="off" class="sovereign-input input-compact flex-1" placeholder="Create a password (8+ characters)">
                        <input type="password" id="eph-save-pwd2" maxlength="128" autocomplete="off" class="sovereign-input input-compact flex-1" placeholder="Type password again">
                    </div>
                    <button type="button" id="btn-eph-save-confirm" class="btn-primary btn-compact">🔐 SAVE POCKET IN THIS BROWSER</button>
                </div>
            `
            : "";

        bar.style.display = "block";
        bar.innerHTML = `
            <div class="flex-between">
                <div class="flex-1">
                    🔑 <strong>Unsaved Wallet (This Tab Only):</strong> Save with a password (and write down your 12 secret words) to keep this Pocket after closing this tab.
                </div>
                <div class="btn-row">
                    <button type="button" id="btn-eph-toggle-words" class="zap-mini-btn">${ephemeralSeedRevealed ? "🙈 HIDE WORDS" : "👁️ VIEW 12 WORDS"}</button>
                    <button type="button" id="btn-eph-toggle-save" class="zap-inline-btn">${ephemeralSaveFormOpen ? "✕ CLOSE" : "🔒 SAVE WITH PASSWORD"}</button>
                </div>
            </div>
            ${wordsHtml}
            ${saveFormHtml}
        `;

        const toggleWordsBtn = byId("btn-eph-toggle-words");
        if (toggleWordsBtn) {
            toggleWordsBtn.onclick = async () => {
                touchActivity();
                if (ephemeralSeedRevealed) {
                    if (Array.isArray(ephemeralRevealedWords)) ephemeralRevealedWords.fill("");
                    ephemeralRevealedWords = [];
                    ephemeralSeedRevealed = false;
                    renderEphemeralSeedBackupBar();
                    return;
                }
                try {
                    ephemeralRevealedWords = await K.revealEphemeralSessionWords(myAddr);
                    ephemeralSeedRevealed = true;
                    renderEphemeralSeedBackupBar();
                } catch (err) {
                    showPocketNotice("⚠️ " + esc((err && err.message) || "Could not show secret words"), true);
                }
            };
        }

        const copyWordsBtn = byId("btn-eph-copy-words");
        if (copyWordsBtn) {
            copyWordsBtn.onclick = () => {
                touchActivity();
                if (ephemeralRevealedWords.length > 0) {
                    copyTextWithFeedback(ephemeralRevealedWords.join(" "), copyWordsBtn, "✓ 12 WORDS COPIED!");
                }
            };
        }

        const toggleSaveBtn = byId("btn-eph-toggle-save");
        if (toggleSaveBtn) {
            toggleSaveBtn.onclick = () => {
                touchActivity();
                ephemeralSaveFormOpen = !ephemeralSaveFormOpen;
                renderEphemeralSeedBackupBar();
            };
        }

        const saveConfirmBtn = byId("btn-eph-save-confirm");
        if (saveConfirmBtn) {
            saveConfirmBtn.onclick = () => withButtonBusy(saveConfirmBtn, "🔐 SAVING...", async () => {
                touchActivity();
                const p1 = String((byId("eph-save-pwd1") || {}).value || "").normalize("NFC");
                const p2 = String((byId("eph-save-pwd2") || {}).value || "").normalize("NFC");
                const ev = K.evaluatePasswordStrength(p1);
                if (!ev.valid) { showPocketNotice(`⚠️ ${esc(ev.label)}: ${esc(ev.hint)}`, true); return; }
                if (p1 !== p2) { showPocketNotice("⚠️ Passwords do not match — enter the same password in both boxes.", true); return; }
                try {
                    await K.persistEphemeralSessionWithPassword(p1, myAddr);
                    isStatelessSession = false;
                    clearEphemeralBackupUiState();
                    const badge = byId("pocket-storage-badge");
                    if (badge) {
                        badge.textContent = "🔒 SAVED WITH PASSWORD (AUTO-LOCKS WHEN IDLE)";
                        badge.className = "mono fs-xs fw-700 txt-blue";
                    }
                    saveShopsToStorage();
                    saveZapPeersToStorage();
                    renderEphemeralSeedBackupBar();
                    showPocketNotice("✓ Pocket saved with your password in this browser! Also keep your 12 secret words somewhere safe so you can recover your wallet anytime.", false);
                } catch (err) {
                    showPocketNotice("❌ " + esc((err && err.message) || "Could not save Pocket"), true);
                }
            }, "🔐 SAVE POCKET IN THIS BROWSER");
        }
    }

    function ensureImportWordlistLoaded() {
        importDictLoadError = "";
        renderImportSuggestions();
        if (K.isWordlistReady()) return;
        K.ensureWordlistReady().then(() => { importDictLoadError = ""; renderImportSuggestions(); }).catch((err) => {
            importDictLoadError = (err && err.message) || "Could not load wallet word list.";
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
            strip.innerHTML = `<span class="fs-xs fw-700 txt-purple">🛡️ Typing and copy-paste are turned off here to keep your secret words safe — tap letters on the A–Z pad below.</span>`;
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

        ["paste", "drop"].forEach((evtName) => {
            document.addEventListener(evtName, (e) => {
                if (!isImportScreenVisible() || isTextEntryElementFocused()) return;
                e.preventDefault();
                showNoKeyboardSeedPadReminder();
            });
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
        const makeKey = (label, cls, onClick, letter = "", id = "") => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = cls;
            if (id) btn.id = id;
            if (letter) btn.dataset.letter = letter;
            btn.textContent = label;
            btn.onclick = onClick;
            pad.appendChild(btn);
        };
        for (const ch of "abcdefghijklmnopqrstuvwxyz") {
            makeKey(ch.toUpperCase(), "az-key-btn", () => appendImportPrefixLetter(ch), ch);
        }
        makeKey("⌫ DEL", "az-key-btn az-key-del", () => deleteImportPrefixLetter(), "", "pay-az-del");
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
        hideEphemeralSeedPreview();
        const box = byId("pay-import-chips");
        if (!isImportScreenVisible() || !box || importWords.length === 0) return;
        importChipsMasked = true;
        box.innerHTML = "";
        const unBtn = document.createElement("button");
        unBtn.type = "button";
        unBtn.className = "zap-mini-btn";
        unBtn.textContent = `🔒 ${importWords.length} words hidden — Tap to show`;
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
                    ? `✓ ${len} / ${len} WORDS READY`
                    : `⚠️ ${len} / ${len} WORDS — CHECK SPELLING OR ORDER`;
                cntEl.className = "mono fs-xs fw-700 " + (ok ? "txt-blue" : "txt-purple");
            }).catch(() => { snap.fill(""); });
        }

        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span class="fs-xs txt-white text-center flex-1">Tap letters on the A–Z pad below to pick each word in order...</span>`;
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
                strip.innerHTML = `<span class="fs-xs fw-700 txt-gold">⏳ Loading word list...</span>`;
            }
            return;
        }
        if (importWords.length >= 24) { strip.innerHTML = `<span class="fs-xs fw-700 txt-blue">✓ 24 words selected — create your password below.</span>`; return; }
        if (!currentTouchPrefix) { strip.innerHTML = `<span class="fs-xs txt-muted">Tap 1–4 letters on the A–Z pad below to find each word...</span>`; return; }
        const matches = K.matchBip39WordsByPrefix(currentTouchPrefix, 10);
        if (matches.length === 0) { strip.innerHTML = `<span class="fs-xs fw-700 txt-purple">No word starts with "${esc(currentTouchPrefix.toUpperCase())}"</span>`; return; }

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
            ? (p1 === p2 ? ` <span class="txt-blue">• ✓ Passwords match</span>` : ` <span class="txt-purple">• ⏳ Second password does not match yet</span>`)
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
                ? "🔥 ONE-TIME SESSION (CLEARS WHEN TAB CLOSES)"
                : "🔒 SAVED WITH PASSWORD (AUTO-LOCKS WHEN IDLE)";
            badge.className = "mono fs-xs fw-700 " + (isStatelessSession ? "txt-purple" : "txt-blue");
        }

        const addrEl = byId("pocket-addr-display");
        if (addrEl) addrEl.innerHTML = formatAddressHighlight(account.address);
        renderEphemeralSeedBackupBar();
        renderZapCircleList();

        if (!syncPendingDeepLinkNotice(false)) {
            if (storageBlockedNotice) {
                showPocketNotice("⚠️ Private/Incognito tab detected — browser saving is blocked here, so your Pocket is open for this tab only.", false);
            } else {
                hidePocketNotice();
            }
        }

        if (!pocketStationInfo) {
            const connected = await connectPocketStation(activePocketStationUrl, true, false);
            if (!connected && isUnlockedFor(account.address)) {
                await renderPocketDashboardUi();
                if (hasPendingDeepLink() && !tryConsumePendingDeepLink(true, false)) {
                    syncPendingDeepLinkNotice(false);
                }
            }
        } else {
            await refreshPocketState(false);
            refreshZapBoard(false).catch(() => {});
        }
    }

    async function handleFinalizeImport() {
        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Pick all 12 or 24 secret words on the pad above (${importWords.length} selected).`, true);
            return;
        }
        const p1 = String((byId("pay-import-pwd1") || {}).value || "").normalize("NFC");
        const p2 = String((byId("pay-import-pwd2") || {}).value || "").normalize("NFC");
        const ev = K.evaluatePasswordStrength(p1);
        if (!ev.valid) { showPocketNotice(`⚠️ ${esc(ev.label)}: ${esc(ev.hint)}`, true); return; }
        if (p1 !== p2) { showPocketNotice("⚠️ Passwords do not match — type the same password in both boxes.", true); return; }

        const wantRamOnly = Boolean((byId("pay-mode-ram") || {}).checked);
        await withButtonBusy("btn-pay-finalize-import", "🔐 SAVING POCKET...", async () => {
            try {
                const wordsCopy = importWords.slice();
                const { account, persisted } = await K.importAndEncryptTaprootWallet(wordsCopy, p1, !wantRamOnly);
                wordsCopy.fill("");
                clearImportPadState();
                await activateUnlockedPocketSession(account, wantRamOnly || !persisted, !wantRamOnly && !persisted);
            } catch (err) {
                showPocketNotice("❌ " + esc((err && err.message) || "Could not import wallet"), true);
            }
        }, "🔐 SAVE & OPEN POCKET");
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
            !confirm("This Pocket is only open in this tab (not saved with a password yet). Locking clears it from this tab. Continue?")) {
            return;
        }
        teardownPocketSessionUi(false);
        if (isAutoTimeout) showPocketNotice("🔒 Pocket automatically locked after sitting idle.", false);
        else clearTransientPocketNotice();
    }

    function wipePocketPrompt() {
        if (isPocketActionBusy()) {
            showPocketNotice("⏳ Wait a moment for your active payment or withdrawal to finish before removing your Pocket.", true, true);
            return;
        }
        if (!confirm("Remove this saved Pocket from your browser? Make sure you have your 12 secret words saved somewhere safe first.")) return;
        teardownPocketSessionUi(true);
        clearTransientPocketNotice();
    }

    // --- 6. FREE STARTER GIFT, UNIFIED FORUM SPEND ENGINE, POST/COMMENT ZAPS & 50K/17K PUBLISHING ---
    function cleanForumItemId(rawId, label = "Forum ID", allowEmpty = false) {
        const clean = String(rawId ?? "").trim().toLowerCase();
        if (!clean) {
            if (allowEmpty) return "";
            throw new Error(`${label} is required.`);
        }
        if (clean.length > 64 || !/^[a-z0-9_-]+$/.test(clean)) {
            throw new Error(`Invalid ${label}.`);
        }
        return clean;
    }

    function cleanForumBodyText(rawVal, maxChars, label = "Post") {
        const norm = String(rawVal ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const cleaned = Array.from(norm)
            .map((ch) => {
                if (ch === "\n" || ch === "\t") return ch;
                const cp = ch.codePointAt(0) || 0;
                return ((cp >= 32 && cp < 127) || cp >= 160) ? ch : " ";
            })
            .join("")
            .trim();
        const cpLen = Array.from(cleaned).length;
        if (cpLen > maxChars) {
            throw new Error(`${label} cannot exceed ${maxChars.toLocaleString("en-US")} characters (${cpLen.toLocaleString("en-US")} entered).`);
        }
        return cleaned;
    }

    function validateBoardPostExtUrl(rawUrl, allowLoopback = false) {
        const clean = String(rawUrl ?? "").trim();
        if (!clean) return "";
        if (clean.length > 240) {
            throw new Error("Link cannot exceed 240 characters.");
        }
        for (let i = 0; i < clean.length; i++) {
            const code = clean.charCodeAt(i);
            if (code <= 32 || code >= 127) {
                throw new Error("Link contains invalid characters.");
            }
        }
        const hashIdx = clean.indexOf("#");
        const basePart = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
        let u;
        try {
            u = new URL(basePart);
        } catch (e) {
            throw new Error("Link must be a valid https:// web address.");
        }
        const isLoopStation = K.isLoopbackStationUrl(activePocketStationUrl);
        const allowLoop = Boolean(allowLoopback || isLoopStation);
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && !(allowLoop && scheme === "http:")) {
            throw new Error("Link must start with https://.");
        }
        if (u.username || u.password) {
            throw new Error("Link cannot contain login credentials.");
        }
        if ((u.pathname || "").split("/").includes("..")) {
            throw new Error("Link path cannot contain '..'.");
        }
        try {
            K.normalizeStationUrl(`${u.protocol}//${u.host}`, allowLoop);
        } catch (e) {
            throw new Error("Link must use a valid public https:// domain.");
        }
        return clean;
    }

    async function ensureForumPocketReady(actionGerund, unlockHint) {
        if (isPocketActionBusy()) throw new Error("Another payment or action is already in progress — wait a moment.");
        touchActivity();
        if (!unlockedAccount || !K.isSessionUnlocked()) {
            throw new Error(unlockHint);
        }
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) {
            throw new Error(getPocketStationGate().reason || "Station is not ready right now.");
        }
        if (!walletStateSnap && navigator.onLine !== false) {
            await refreshPocketState(false);
        }
        if (!walletStateSnap) {
            throw new Error("Pocket balance is still loading — try again in a moment.");
        }

        const cd = getLivePocketCooldowns();
        if (cd.hasPreparedLock || cd.prepExpiredNeedsSync || cd.hasBroadcastingWd || cd.sendCdSec > 0) {
            throw new Error(
                cd.sendCdSec > 0
                    ? `Brief pause active — wait ${cd.sendCdSec}s before ${actionGerund}.`
                    : "Finish or cancel your active withdrawal in 🔐 POCKET first."
            );
        }
        return {
            myAddr: unlockedAccount.address,
            myStUrl: activePocketStationUrl,
            stInfo: pocketStationInfo
        };
    }

    function computeForumSpendPlan(amtBig, stInfo, debitLabel, formatShortfallFn = null) {
        const bounds = getPocketZapFloorBounds(stInfo);
        if (!amtBig || amtBig < bounds.minTapBig) {
            throw new Error(`Minimum amount on this Station is ${K.formatNahInt(bounds.minTapBig)}.`);
        }
        if (amtBig > bounds.maxPayBig) {
            throw new Error(`Amount exceeds this Station's single-payment limit (${K.formatNahInt(bounds.maxPayBig)}).`);
        }

        const pBounds = (walletStateSnap && walletStateSnap.pocket_bounds) || {};
        const fullSweepSend = K.nahBig(pBounds.full_sweep_send_nah);
        const fullSweepFee = K.nahBig(pBounds.full_sweep_fee_nah);
        const feeBig = (fullSweepSend > 0n && amtBig === fullSweepSend)
            ? fullSweepFee
            : K.computeOperatorFeeNah(amtBig, bounds.sendFeePpm);
        const curBal = getPocketBalanceBig();
        const debitCheck = checkPocketDebitFeasibility(curBal, amtBig + feeBig, stInfo, debitLabel);
        if (!debitCheck.ok) {
            if (typeof formatShortfallFn === "function") {
                throw new Error(formatShortfallFn(curBal, amtBig, feeBig, debitCheck));
            }
            if (!debitCheck.enough) {
                throw new Error(
                    curBal === 0n
                        ? "Your Pocket balance is 0 nahs — tap 🎁 GET 150,000 FREE nahs (or 📥 TOP UP) first."
                        : `Not enough nahs in your Pocket (${K.formatNahInt(curBal)} available; ${K.formatNahInt(amtBig + feeBig)} needed).`
                );
            }
            throw new Error(
                `This action would drop your Pocket below the ${K.formatNahInt(debitCheck.minFloorBig)} minimum balance required to keep a Pocket open (${K.formatNahInt(curBal)} available).`
            );
        }
        return { bounds, feeBig, curBal, debitCheck };
    }

    async function postForumPocketSend({
        myAddr,
        cleanR,
        amtBig,
        feeBig,
        myStUrl,
        stInfo,
        boardPostId = "",
        boardCommentId = ""
    }) {
        const nonce = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.next_auth_nonce) || 1);
        return await postSignedPocketAction({
            path: "/station/v1/pocket/send",
            action: "pocket_send",
            parts: [myAddr, cleanR, amtBig.toString(), feeBig.toString(), String(nonce)],
            payload: {
                sender_address: myAddr,
                recipient_address: cleanR,
                amount_nah: K.toJsonSafeInt(amtBig),
                signed_fee_nah: K.toJsonSafeInt(feeBig),
                auth_nonce: nonce,
                ...(boardPostId ? { board_post_id: boardPostId } : {}),
                ...(boardCommentId ? { board_comment_id: boardCommentId } : {})
            },
            stationUrl: myStUrl,
            stationPubkeyHex: stInfo.station_pubkey_hex,
            expectedAddress: myAddr
        });
    }

    async function postSignedForumRecordWithRetry({ path, action, parts, payload, myStUrl, stInfo, myAddr }) {
        const sendOnce = () => postSignedPocketAction({
            path,
            action,
            parts,
            payload,
            stationUrl: myStUrl,
            stationPubkeyHex: stInfo.station_pubkey_hex,
            expectedAddress: myAddr
        });
        try {
            return await sendOnce();
        } catch (pubErr) {
            if (pubErr && pubErr.isClientReject) {
                await refreshPocketState(false);
                throw pubErr;
            }
            return await sendOnce();
        }
    }

    async function handleClaimStarterFaucet(btnOrId = "btn-pocket-claim-faucet", opts = {}) {
        if (isPocketActionBusy()) return null;
        touchActivity();
        if (!unlockedAccount || !K.isSessionUnlocked()) {
            showPocketNotice("🔒 Unlock or create a Pocket first to claim 150,000 free nahs.", true, true);
            return null;
        }
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return null;

        const btn = typeof btnOrId === "string" ? byId(btnOrId) : btnOrId;
        const myAddr = unlockedAccount.address;
        const myStUrl = activePocketStationUrl;
        const stPkHex = pocketStationInfo.station_pubkey_hex;
        const onStatus = typeof opts.onStatus === "function" ? opts.onStatus : null;
        let outResult = null;

        await withPocketActionBusy(async () => {
            await withButtonBusy(btn, "⏳ STARTING...", async () => {
                try {
                    if (onStatus) onStatus("⏳ Preparing your 150,000 free nahs...");
                    const chal = await fetchStationJson(myStUrl, `/station/v1/faucet/challenge/${encodeURIComponent(myAddr)}`, 10000);
                    if (!chal || !chal.challenge) {
                        throw new Error("Station could not start your free claim — try again in a moment.");
                    }

                    const diff = Number(chal.pow_difficulty_bits || 20);
                    if (btn) btn.textContent = "⚡ ANTI-BOT CHECK...";
                    if (onStatus) onStatus("⚡ Running a quick 2-second anti-bot check in your browser...");

                    const powRes = await K.solveFaucetPowChallenge(chal.challenge, myAddr, diff, {
                        shouldAbort: () => !isUnlockedFor(myAddr),
                        onProgress: () => {
                            if (btn) btn.textContent = "⚡ ANTI-BOT CHECK...";
                        }
                    });

                    if (btn) btn.textContent = "🎁 CLAIMING 150,000 nahs...";
                    if (onStatus) onStatus("🎁 Claiming 150,000 free nahs & checking 1-for-1 reserves...");

                    const claimResp = await postSignedPocketAction({
                        path: "/station/v1/faucet/claim",
                        action: "faucet_claim",
                        parts: [myAddr, chal.challenge, String(powRes.powNonce)],
                        payload: {
                            address: myAddr,
                            challenge: chal.challenge,
                            pow_nonce: powRes.powNonce
                        },
                        stationUrl: myStUrl,
                        stationPubkeyHex: stPkHex,
                        expectedAddress: myAddr
                    });

                    const rcpt = claimResp && claimResp.receipt;
                    const sigOk = await K.verifyPaymentReceipt(rcpt, stPkHex);
                    await refreshPocketState(false, true);

                    const amtBig = K.nahBig((claimResp && claimResp.amount_nah) ?? 150000);
                    const tid = K.normLower(rcpt && rcpt.transfer_id);
                    const matchCode = K.formatReceiptMatchCode(tid);

                    if (!opts.suppressPocketNotice && !hasPendingDeepLink()) {
                        showPocketNotice(
                            `🎁 <strong>You got ${K.formatNahInt(amtBig)}!</strong> Receipt <span class="receipt-code-tag">${esc(matchCode)}</span> ${sigOk ? "✓ verified" : ""} — backed 1-for-1 on the Bitcoin timechain. Tap <strong>🔒 SAVE WITH PASSWORD</strong> below to keep this wallet, or <button type="button" data-open-tab="tab-zaps" class="zap-inline-btn">⚡ OPEN SIGNAL FORUM &rarr;</button>`,
                            false,
                            true
                        );
                    }
                    outResult = { ok: true, amountNahBig: amtBig, receipt: rcpt, sigOk, matchCode };
                    window.dispatchEvent(new CustomEvent(EVT_FAUCET_CLAIMED, { detail: outResult }));
                } catch (err) {
                    const msg = (err && err.message) || "Could not claim free nahs";
                    if (!opts.suppressPocketNotice) showPocketNotice("❌ " + esc(msg), true, true);
                    if (opts.rethrow) throw err;
                }
            }, opts.restoreLabel || "🎁 CLAIM 150,000 FREE nahs");
        });
        return outResult;
    }

    async function handleInstantTestPocketAndClaim(btnOrId = "btn-instant-test-pocket", opts = {}) {
        if (isPocketActionBusy()) return { ok: false, busy: true };
        touchActivity();

        if (unlockedAccount && K.isSessionUnlocked()) {
            if (isColdRegisterUnlocked() || getUnlockedInternalAddressReason()) {
                const msg = getPocketStationGate().reason;
                if (!opts.suppressPocketNotice) showPocketNotice("⚠️ " + esc(msg), true, true);
                return { ok: false, error: msg };
            }
            if (!walletStateSnap && navigator.onLine !== false) await refreshPocketState(false);
            const curBal = getPocketBalanceBig();
            if (curBal > 0n) {
                return { ok: true, alreadyFunded: true, balanceBig: curBal, account: unlockedAccount };
            }
            const claimRes = await handleClaimStarterFaucet(btnOrId, opts);
            return claimRes ? { ok: true, claimed: true, claimRes, account: unlockedAccount } : { ok: false };
        }

        if (K.hasStoredVault()) {
            if (!opts.suppressPocketNotice) {
                showPocketNotice("🔒 Unlock your saved Pocket below first (or tap <strong>SWITCH / REMOVE</strong> if you want to create a brand-new Pocket).", false, true);
            }
            focusUnlockPasswordOnDesktop();
            return { ok: false, needsUnlock: true };
        }

        const btn = typeof btnOrId === "string" ? byId(btnOrId) : btnOrId;
        const origLabel = btn ? (opts.restoreLabel || btn.textContent) : "";
        try {
            if (btn) {
                btn.disabled = true;
                btn.textContent = "🔑 CREATING WALLET...";
            }
            if (typeof opts.onStatus === "function") {
                opts.onStatus("🔑 Creating your new 12-word wallet right in your browser...");
            }
            const { account } = await K.createEphemeralTaprootSession();
            await activateUnlockedPocketSession(account, true, false);
            if (btn) btn.disabled = false;
            const claimRes = await handleClaimStarterFaucet(btn, {
                ...opts,
                restoreLabel: origLabel
            });
            return claimRes
                ? { ok: true, created: true, claimed: true, claimRes, account }
                : { ok: false, created: true, account };
        } catch (err) {
            const msg = (err && err.message) || "Could not create wallet";
            if (!opts.suppressPocketNotice) showPocketNotice("❌ " + esc(msg), true, true);
            return { ok: false, error: msg };
        } finally {
            if (btn) {
                btn.disabled = false;
                if (origLabel) btn.textContent = origLabel;
            }
        }
    }

    async function sendDirectBoardZap({ postId = "", commentId = "", recipientAddress, amountNah, btnEl = null }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "your next zap",
            "Unlock your Pocket or tap 🎁 GET 150,000 FREE nahs first."
        );

        const cleanPid = cleanForumItemId(postId, "Forum post ID", true);
        const cleanCid = cleanForumItemId(commentId, "Forum comment ID", true);
        if (cleanPid && cleanCid) {
            throw new Error("Specify either a topic or a comment to zap, not both.");
        }

        const cleanR = K.normLower(recipientAddress);
        const addrErr = K.explainInvalidRecipientAddress(cleanR, stInfo);
        if (addrErr) throw new Error(addrErr);
        if (cleanR === myAddr) {
            throw new Error(
                cleanCid
                    ? "That is your own comment — other readers can zap it to tip your Pocket."
                    : "That is your own topic — other readers can zap it to tip your Pocket."
            );
        }

        const amtBig = K.parseStrictNahAmount(amountNah);
        const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "zap + fee");

        return await withPocketActionBusy(async () => {
            return await withButtonBusy(btnEl, "⚡...", async () => {
                const resp = await postForumPocketSend({
                    myAddr,
                    cleanR,
                    amtBig,
                    feeBig,
                    myStUrl,
                    stInfo,
                    boardPostId: cleanPid,
                    boardCommentId: cleanCid
                });

                const rcpt = resp && resp.receipt;
                const sigOk = await K.verifyPaymentReceipt(rcpt, stInfo.station_pubkey_hex);
                const isColdTarget = cleanR === getStationColdAddress(stInfo);
                if (sigOk && !isColdTarget) rememberZapPeer(cleanR, "", myStUrl, false);
                notifyPaymentSettled({
                    rail: "POCKET_TO_POCKET",
                    stationUrl: myStUrl,
                    senderAddress: myAddr,
                    recipientAddress: cleanR,
                    amountNah: amtBig.toString(),
                    transferId: K.normLower(rcpt && rcpt.transfer_id)
                });
                await refreshPocketState(false);
                return {
                    ok: true,
                    sigOk,
                    receipt: rcpt,
                    boardPost: (resp && resp.board_post) || null,
                    boardComment: (resp && resp.board_comment) || null,
                    senderBalanceNah: resp && resp.sender_balance_nah
                };
            });
        });
    }

    async function publishSignalBoardPost({
        title,
        summary = "",
        bodyMd = "",
        extUrl = "",
        authorTag = "@anon",
        minPostZapNah = DEFAULT_SIGNAL_POST_MIN_ZAP_NAH,
        btnEl = null
    }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "publishing",
            "Unlock your Pocket first (see the 💡 Pro Tip below to unlock topic posting almost free)."
        );
        const coldAddr = getValidStationColdAddress(stInfo);
        if (!coldAddr) throw new Error("This Station has not set up a receiving address for forum topics.");

        const cleanTitle = K.truncateUtf8Str(title || "", 124);
        if (cleanTitle.length < 6 || cleanTitle.length > 120) {
            throw new Error("Topic title must be between 6 and 120 characters.");
        }
        const cleanUrl = validateBoardPostExtUrl(extUrl);
        const cleanBody = cleanForumBodyText(bodyMd, SIGNAL_POST_MAX_BODY_CHARS, "Post");
        const cleanSummary = K.truncateUtf8Str(summary || "", 320);
        const flatBody = cleanBody.replace(/\s+/g, " ").trim();
        const fallbackSummary = cleanSummary || K.truncateUtf8Str((flatBody.slice(0, 238) || cleanUrl || cleanTitle), 244);
        if (fallbackSummary.length < 6 || (!cleanBody && !cleanUrl && fallbackSummary === cleanTitle)) {
            throw new Error("Write at least a few words or add an https:// link before publishing.");
        }

        const topupRequiredMsg = "Opening a new top-level topic requires a Pocket funded by one confirmed Top-Up from the Bitcoin timechain (3 blocks) — follow the 💡 Pro Tip below! Free starter nahs can comment on and zap any existing thread right away.";
        const snapFaucet = walletStateSnap.faucet;
        if (
            snapFaucet &&
            snapFaucet.can_publish_board_post === false &&
            (!Array.isArray(walletStateSnap.pending_deposits) || walletStateSnap.pending_deposits.length === 0) &&
            (Date.now() - lastPocketSyncAt) < 4000
        ) {
            throw new Error(topupRequiredMsg);
        }

        return await withPocketActionBusy(async () => {
            return await withButtonBusy(btnEl, "🔎 CHECKING...", async () => {
                // Pre-check live board eligibility, cooldowns, duplicate titles & exact post cost BEFORE sending any nahs
                const boardSnap = await fetchStationJson(
                    myStUrl,
                    `/station/v1/board?sort=new&limit=60&address=${encodeURIComponent(myAddr)}`,
                    10000
                );
                const liveFaucet = boardSnap && boardSnap.faucet;
                if (liveFaucet && liveFaucet.can_publish_board_post === false) {
                    throw new Error(topupRequiredMsg);
                }
                if (!liveFaucet || liveFaucet.can_publish_board_post === undefined) {
                    const hasCreditedDeposit = Array.isArray(walletStateSnap && walletStateSnap.recent_transfers) &&
                        walletStateSnap.recent_transfers.some((t) => t && String(t.rail || "").toUpperCase() === "POCKET_DEPOSIT");
                    if ((snapFaucet && snapFaucet.already_claimed) && !hasCreditedDeposit) {
                        throw new Error(topupRequiredMsg);
                    }
                }

                const maxSrvChars = Math.max(1000, Math.floor(Number((boardSnap && boardSnap.max_post_body_chars) || SIGNAL_POST_MAX_BODY_CHARS)));
                cleanForumBodyText(cleanBody, maxSrvChars, "Post");

                const pinnedList = Array.isArray(boardSnap && boardSnap.pinned_posts) ? boardSnap.pinned_posts : [];
                const communityPosts = Array.isArray(boardSnap && boardSnap.posts) ? boardSnap.posts : [];
                const allCheckedPosts = [...pinnedList, ...communityPosts];
                const srvNow = Number((boardSnap && boardSnap.server_unix_time) || Math.floor(Date.now() / 1000));
                if (allCheckedPosts.some((p) => p && K.normLower(p.title) === K.normLower(cleanTitle))) {
                    throw new Error("A forum topic with this title already exists — pick a different title.");
                }

                let latestOwnPostTs = 0;
                let hourlyCommunityPosts = 0;
                for (const p of communityPosts) {
                    if (!p || p.is_seeded) continue;
                    const createdTs = Number(p.created_at || 0);
                    if (createdTs >= (srvNow - 3600)) hourlyCommunityPosts++;
                    if (K.normLower(p.author_address) === myAddr && createdTs > latestOwnPostTs) {
                        latestOwnPostTs = createdTs;
                    }
                }
                if (latestOwnPostTs > 0 && (srvNow - latestOwnPostTs) < SIGNAL_POST_COOLDOWN_SEC) {
                    const waitSec = SIGNAL_POST_COOLDOWN_SEC - (srvNow - latestOwnPostTs);
                    throw new Error(`Please wait ${waitSec}s before publishing another forum topic.`);
                }
                if (hourlyCommunityPosts >= SIGNAL_POST_MAX_PER_HOUR) {
                    throw new Error("Forum hourly new-topic limit reached — try again shortly.");
                }

                const serverMinBig = K.parseStrictNahAmount(boardSnap && boardSnap.min_post_zap_nah) || DEFAULT_SIGNAL_POST_MIN_ZAP_NAH;
                const argMinBig = K.parseStrictNahAmount(minPostZapNah) || DEFAULT_SIGNAL_POST_MIN_ZAP_NAH;
                const amtBig = serverMinBig > argMinBig ? serverMinBig : argMinBig;

                const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "topic stamp + fee", (curBal, aBig, fBig, dc) => {
                    const keepOpenNeed = aBig + fBig + dc.minFloorBig;
                    return !dc.enough
                        ? `Publishing a topic costs ${K.formatNahInt(aBig + fBig)} (you have ${K.formatNahInt(curBal)} — see the 💡 Pro Tip below to collect ~300,000 free nahs and top up on the Bitcoin timechain).`
                        : `Publishing costs ${K.formatNahInt(aBig + fBig)} and an open Pocket must keep at least ${K.formatNahInt(dc.minFloorBig)} remaining — hold at least ${K.formatNahInt(keepOpenNeed)} (you have ${K.formatNahInt(curBal)}; see the 💡 Pro Tip below).`;
                });

                if (btnEl) btnEl.textContent = "⚡ PUBLISHING...";
                const sendResp = await postForumPocketSend({
                    myAddr,
                    cleanR: coldAddr,
                    amtBig,
                    feeBig,
                    myStUrl,
                    stInfo
                });
                const rcpt = sendResp && sendResp.receipt;
                const tid = K.normLower(rcpt && rcpt.transfer_id);
                if (!K.isHexStr(tid, 32)) {
                    throw new Error("Station did not return a valid receipt ID for your topic.");
                }

                const pubResp = await postSignedForumRecordWithRetry({
                    path: "/station/v1/board/post",
                    action: "board_post",
                    parts: [myAddr, tid],
                    payload: {
                        author_address: myAddr,
                        transfer_id: tid,
                        title: cleanTitle,
                        summary: cleanSummary,
                        body_md: cleanBody,
                        ext_url: cleanUrl,
                        author_tag: K.truncateUtf8Str(authorTag || "@anon", 28) || "@anon"
                    },
                    myStUrl,
                    stInfo,
                    myAddr
                });

                await refreshPocketState(false);
                return { ok: true, post: pubResp && pubResp.post, receipt: rcpt };
            });
        });
    }

    async function publishSignalBoardComment({
        postId,
        parentId = "",
        bodyMd = "",
        authorTag = "@anon",
        minCommentZapNah = DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH,
        btnEl = null
    }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "commenting",
            "Unlock your Pocket or tap 🎁 GET 150,000 FREE nahs first to comment."
        );
        const coldAddr = getValidStationColdAddress(stInfo);
        if (!coldAddr) throw new Error("This Station has not set up a receiving address for forum comments.");

        const cleanPid = cleanForumItemId(postId, "Forum post ID");
        const cleanParId = cleanForumItemId(parentId, "Parent comment ID", true);
        const cleanBody = cleanForumBodyText(bodyMd, SIGNAL_COMMENT_MAX_BODY_CHARS, "Comment");
        if (Array.from(cleanBody).length < 2) {
            throw new Error("Comment must be at least 2 characters.");
        }
        const cleanTag = K.truncateUtf8Str(authorTag || "@anon", 28) || "@anon";

        const lastLocalMs = LAST_OWN_COMMENT_AT_MS.get(myAddr) || 0;
        if (lastLocalMs > 0 && (Date.now() - lastLocalMs) < (SIGNAL_COMMENT_COOLDOWN_SEC * 1000)) {
            const waitSec = Math.max(1, Math.ceil(((SIGNAL_COMMENT_COOLDOWN_SEC * 1000) - (Date.now() - lastLocalMs)) / 1000));
            throw new Error(`Please wait ${waitSec}s before posting another comment.`);
        }

        return await withPocketActionBusy(async () => {
            return await withButtonBusy(btnEl, "🔎 CHECKING...", async () => {
                // Pre-check thread existence, parent comment validity, cooldown & stamp cost BEFORE spending any nahs
                const threadSnap = await fetchStationJson(
                    myStUrl,
                    `/station/v1/board/post/${encodeURIComponent(cleanPid)}?address=${encodeURIComponent(myAddr)}`,
                    10000
                );
                if (!threadSnap || !threadSnap.post) {
                    throw new Error("Forum post was not found.");
                }

                const maxSrvChars = Math.max(500, Math.floor(Number((threadSnap && threadSnap.max_comment_body_chars) || SIGNAL_COMMENT_MAX_BODY_CHARS)));
                cleanForumBodyText(cleanBody, maxSrvChars, "Comment");

                const threadComments = Array.isArray(threadSnap.comments) ? threadSnap.comments : [];
                if (cleanParId && threadComments.length < SIGNAL_THREAD_MAX_COMMENTS) {
                    const hasParent = threadComments.some((c) => c && K.normLower(c.comment_id) === cleanParId);
                    if (!hasParent) {
                        throw new Error("Parent comment was not found in this thread.");
                    }
                }

                const srvNow = Number(threadSnap.server_unix_time || Math.floor(Date.now() / 1000));
                let latestOwnCmtTs = 0;
                let hourlyThreadCmts = 0;
                for (const c of threadComments) {
                    if (!c) continue;
                    const cTs = Number(c.created_at || 0);
                    if (cTs >= (srvNow - 3600)) hourlyThreadCmts++;
                    if (K.normLower(c.author_address) === myAddr && cTs > latestOwnCmtTs) {
                        latestOwnCmtTs = cTs;
                    }
                }
                if (latestOwnCmtTs > 0 && (srvNow - latestOwnCmtTs) < SIGNAL_COMMENT_COOLDOWN_SEC) {
                    const waitSec = SIGNAL_COMMENT_COOLDOWN_SEC - (srvNow - latestOwnCmtTs);
                    throw new Error(`Please wait ${waitSec}s before posting another comment.`);
                }
                if (hourlyThreadCmts >= SIGNAL_COMMENT_MAX_PER_HOUR) {
                    throw new Error("Forum hourly comment limit reached — try again shortly.");
                }

                const serverMinBig = K.parseStrictNahAmount(threadSnap.min_comment_zap_nah) || DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH;
                const argMinBig = K.parseStrictNahAmount(minCommentZapNah) || DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH;
                const amtBig = serverMinBig > argMinBig ? serverMinBig : argMinBig;

                const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "comment stamp + fee", (curBal, aBig, fBig, dc) => {
                    if (!dc.enough) {
                        return curBal === 0n
                            ? "Your Pocket balance is 0 nahs — tap 🎁 GET 150,000 FREE nahs (or 📥 TOP UP) first to comment."
                            : `Commenting costs ${K.formatNahInt(aBig + fBig)} (you have ${K.formatNahInt(curBal)} available).`;
                    }
                    return `Commenting costs ${K.formatNahInt(aBig + fBig)} and an open Pocket must keep at least ${K.formatNahInt(dc.minFloorBig)} remaining (you have ${K.formatNahInt(curBal)} — receive a zap or top up to keep commenting).`;
                });

                if (btnEl) btnEl.textContent = "💬 POSTING...";
                const sendResp = await postForumPocketSend({
                    myAddr,
                    cleanR: coldAddr,
                    amtBig,
                    feeBig,
                    myStUrl,
                    stInfo
                });
                const rcpt = sendResp && sendResp.receipt;
                const tid = K.normLower(rcpt && rcpt.transfer_id);
                if (!K.isHexStr(tid, 32)) {
                    throw new Error("Station did not return a valid receipt ID for your comment.");
                }

                const pubResp = await postSignedForumRecordWithRetry({
                    path: "/station/v1/board/comment",
                    action: "board_comment",
                    parts: [myAddr, cleanPid, cleanParId, tid],
                    payload: {
                        author_address: myAddr,
                        post_id: cleanPid,
                        parent_id: cleanParId,
                        transfer_id: tid,
                        body_md: cleanBody,
                        author_tag: cleanTag
                    },
                    myStUrl,
                    stInfo,
                    myAddr
                });

                K.putBoundedLru(LAST_OWN_COMMENT_AT_MS, myAddr, Date.now(), 16);
                await refreshPocketState(false);
                return {
                    ok: true,
                    comment: (pubResp && pubResp.comment) || null,
                    post: (pubResp && pubResp.post) || null,
                    receipt: rcpt
                };
            });
        });
    }

    // --- 7. POCKET STATE SYNC, 1-FOR-1 CHECK, COOLDOWNS & EXPANDABLE 50-PAYMENT HISTORY ---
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
                : `<div class="txt-purple mt-2">⚠️ Remaining Pocket balance (${K.formatNahInt(remBig)}) cannot sit between 1 and ${K.formatNahInt(minFloorBig - 1n)} — keep at least <strong>${K.formatNahInt(minFloorBig)}</strong> or empty to 0.</div>`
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
                    showPocketNotice("⚠️ " + esc((err && err.message) || "Could not cancel unfinished withdrawal"), true);
                }
            }
            if (!skipRefresh) {
                await refreshPocketState(false);
                window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
            }
        });
        return ok;
    }

    function makeCoinsSnap(syncedTip, extra = {}) {
        return {
            synced_tip: syncedTip,
            nah_coins: [],
            deposit_btc_fee_coins: [],
            btc_fee_coins: [],
            confirming_coins: [],
            incoming_confirming_nah: 0n,
            locked_nah_coins_count: 0,
            locked_nah_total: 0n,
            locked_btc_fee_coins_count: 0,
            locked_btc_fee_sats: 0n,
            cloud_unverified_fee_coins_count: 0,
            cloud_unverified_fee_sats: 0n,
            fee_coins_sync_uncertain: false,
            nah_coins_sync_uncertain: false,
            ...extra
        };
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
            return makeCoinsSnap(base.tipHeight, {
                confirming_coins: base.confirmingCoins || [],
                incoming_confirming_nah: base.incomingConfirmingNah || 0n
            });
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
            ascFee.slice(0, 24).forEach((c) => pushHint(c.outpoint));
            ascFee.slice().reverse().slice(0, K.MAX_USER_SAT_INPUTS_PER_WITHDRAW).forEach((c) => pushHint(c.outpoint));
            ascFee.slice(24).forEach((c) => pushHint(c.outpoint));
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
                        if (stNahSet.has(nc.outpoint)) availNah.push(nc);
                        else if (stConfirmingMap.has(nc.outpoint)) extraConfirmingNah += nc.nah;
                        else if (!isExplorerBacked || stNahSet.size > 0) { lockedNahCnt++; lockedNahTot += nc.nah; }
                        else availNah.push(nc);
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
                feeCoinsSyncUncertain = Boolean(isExplorerBacked && snapKnown && !hasVisibleStationLocks && lockedFeeCnt > 0);
                nahCoinsSyncUncertain = Boolean(isExplorerBacked && snapKnown && !hasVisibleStationLocks && lockedNahCnt > 0);
                availDepositFee = rawFee.filter(
                    (fc) => (feeCoinsSyncUncertain || !lockedFeeOps.has(fc.outpoint)) && !(base.nahPaginated && !seenHints.has(fc.outpoint))
                );
            }
        }

        return makeCoinsSnap(base.tipHeight, {
            nah_coins: availNah,
            deposit_btc_fee_coins: availDepositFee,
            btc_fee_coins: availWithdrawFee,
            confirming_coins: mergedConfirmingCoins,
            incoming_confirming_nah: (base.incomingConfirmingNah || 0n) + extraConfirmingNah,
            locked_nah_coins_count: lockedNahCnt,
            locked_nah_total: lockedNahTot,
            locked_btc_fee_coins_count: lockedFeeCnt,
            locked_btc_fee_sats: lockedFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedCnt,
            cloud_unverified_fee_sats: cloudUnverifiedSats,
            fee_coins_sync_uncertain: feeCoinsSyncUncertain,
            nah_coins_sync_uncertain: nahCoinsSyncUncertain
        });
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

        const internalReason = getUnlockedInternalAddressReason();
        if (internalReason) {
            clearSyncedPocketSnapshot();
            renderStationTelemetryUi();
            await renderPocketDashboardUi();
            if (isManual || !hasPendingDeepLink()) {
                showPocketNotice("🔑 " + esc(internalReason), true);
            } else {
                syncPendingDeepLinkNotice(false);
            }
            return false;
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
            if (isManual || (err && err.isClientReject && !walletStateSnap && !hasPendingDeepLink())) {
                showPocketNotice("❌ " + esc((err && err.message) || "Could not sync Pocket balance"), true);
            } else if (!tryConsumePendingDeepLink(true, false)) {
                syncPendingDeepLinkNotice(false);
            }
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
        const faucetBanner = byId("pocket-faucet-banner");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");

        if (!unlockedAccount) return;
        const myAddr = unlockedAccount.address;
        const myStUrl = activePocketStationUrl;

        renderEphemeralSeedBackupBar();

        const balBig = getPocketBalanceBig();
        if (balEl) balEl.textContent = K.formatNahInt(balBig);

        const internalReason = getUnlockedInternalAddressReason();
        const gate = getPocketStationGate();
        const h = pocketStationHealth || {};
        const vTc = h.vaultTimechain || null;

        if (faucetBanner) {
            const faucetMeta = (walletStateSnap && walletStateSnap.faucet) || (pocketStationInfo && pocketStationInfo.faucet) || null;
            const showFaucet = Boolean(
                !internalReason &&
                !isColdRegisterUnlocked() &&
                gate.allowSend &&
                walletStateSnap &&
                balBig === 0n &&
                faucetMeta &&
                faucetMeta.eligible === true
            );
            faucetBanner.style.display = showFaucet ? "block" : "none";
        }

        if (badgeEl) {
            if (internalReason) { badgeEl.className = "pill-badge pill-orange mb-0"; badgeEl.textContent = "🔑 STATION KEY"; }
            else if (!walletStateSnap) { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = navigator.onLine === false ? "⚠️ OFFLINE" : "🛡️ 1-FOR-1 BACKING: CHECKING..."; }
            else if (gate.severeAlert || !gate.urlOk) { badgeEl.className = "pill-badge pill-orange mb-0"; badgeEl.textContent = "🚨 RESERVE ALERT"; }
            else if (gate.reserveHealthy) { badgeEl.className = "pill-badge pill-green mb-0"; badgeEl.textContent = "✓ 1-FOR-1 BACKED ON BITCOIN TIMECHAIN"; }
            else if (pocketStationInfo && pocketStationInfo.indexer_synced === false) { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = "⏳ CATCHING UP WITH BITCOIN TIMECHAIN"; }
            else { badgeEl.className = "pill-badge pill-amber mb-0"; badgeEl.textContent = "⏳ CHECKING BITCOIN TIMECHAIN..."; }
        }

        if (porBox && pocketStationInfo) {
            const newestPor = getNewestVerifiedPorMeta();
            const totLiab = K.nahBig((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs);
            const porSeq = (newestPor && newestPor.por_seq) || 1;
            const vAddr = pocketStationInfo.vault_address;

            let timechainVaultLine = `<strong class="txt-gold">Checking Bitcoin timechain...</strong>`;
            if (vTc && vTc.reachable) {
                const totV = vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n;
                const memV = vTc.mempoolVaultNah ?? 0n;
                timechainVaultLine = memV > 0n
                    ? `<strong class="txt-blue">${K.formatNahInt(totV)}</strong> on Bitcoin timechain (${K.formatNahInt(vTc.confirmedVaultNah)} confirmed + ${K.formatNahInt(memV)} confirming)`
                    : `<strong class="txt-blue">${K.formatNahInt(vTc.confirmedVaultNah)}</strong> confirmed on Bitcoin timechain`;
            }

            setHtmlIfChanged(porBox, `
                <div class="txt-gold fw-700 mb-1">🛡️ Live 1-for-1 Backing Check #${esc(porSeq)}</div>
                <div>• Your Pocket Balance: <strong class="txt-blue">${K.formatNahInt(balBig)}</strong></div>
                <div>• Total Held for All Users: <strong class="txt-white">${K.formatNahInt(totLiab)}</strong></div>
                <div>• In Station's Bitcoin Vault: ${timechainVaultLine}</div>
                <div class="mt-2">
                    • Vault Address: ${timechainAddrLinkHtml(vAddr, shortAddrText(vAddr), "mono txt-gold fw-700")} ${timechainAddrLinkHtml(vAddr, "(nahkahmotors.com ↗)", "txt-gold fw-700 nowrap")} <button type="button" class="zap-mini-btn" data-copy-text="${esc(vAddr)}">📋 COPY</button>
                </div>
                <div class="mt-2 fw-700 ${gate.severeAlert ? "txt-purple" : "txt-blue"}">
                    ${esc(gate.reason || h.reason || "1-for-1 backed on the Bitcoin timechain")}
                </div>
            `);
        } else if (porBox) {
            setHtmlIfChanged(porBox, `
                <div class="txt-gold fw-700 mb-1">🛡️ Live 1-for-1 Backing Check</div>
                <div class="fw-700 txt-gold">${esc(gate.reason || "Connect to your Station to verify live 1-for-1 Vault reserves.")}</div>
            `);
        }

        if (subEl) {
            if (internalReason) {
                setHtmlIfChanged(subEl, `<span class="txt-gold">🔑 ${esc(internalReason)}</span>`);
            } else if (isColdRegisterUnlocked()) {
                setHtmlIfChanged(subEl, `<span class="txt-gold">❄️ Shop Register Address — open 🏪 MERCHANT for counter QRs.</span>`);
            } else if (!walletStateSnap) {
                setHtmlIfChanged(subEl, esc(navigator.onLine === false ? "Reconnect to sync your Pocket balance." : "Syncing your Pocket balance..."));
            } else {
                const { baseFloorBig, openFloorBig, sendFeePpm, minKeepOpenZapBig } = getPocketZapFloorBounds(pocketStationInfo);
                const maxPartial = K.nahBig(walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_partial_send_nah);
                const feeLabel = sendFeePpm > 0 ? `${formatFeeRatePlain(sendFeePpm)} zap fee` : "Free local zaps";

                let subTxt;
                if (balBig === 0n) {
                    subTxt = isStationAtPocketCapacity(pocketStationInfo)
                        ? "Station Pocket limit reached (use nahkahmotors.com)"
                        : `Min ${K.formatNahInt(openFloorBig)} to open • ${feeLabel}`;
                } else if (balBig < minKeepOpenZapBig || maxPartial === 0n) {
                    const shortfall = minKeepOpenZapBig > balBig ? (minKeepOpenZapBig - balBig) : 1n;
                    subTxt = `Add +${K.formatNahInt(shortfall)} to send zaps (${K.formatNahInt(baseFloorBig)} min balance)`;
                } else {
                    subTxt = `Ready to zap • ${feeLabel}`;
                }
                setHtmlIfChanged(subEl, esc(subTxt));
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
                hideAndClearElements(pendBox);
            } else {
                pendBox.style.display = "block";
                setHtmlIfChanged(pendBox, `<div class="sub-heading">⏳ IN PROGRESS ON BITCOIN TIMECHAIN</div>${cardsHtml}`);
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
            emptyHtml: "No payments yet on this Station.",
            isStaleFn: () => (myRenderSeq !== dashboardRenderSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl),
            describeTxFn: (tx) => describeWalletTransferRow(tx, myAddr, { coldAddress: curColdAddr })
        });
    }

    // --- 8. SAVED FRIENDS & RECENTLY ACTIVE MEMBERS ---
    function isEligibleZapPeerAddr(rawAddr, { infoObj = pocketStationInfo, excludeAddr = "", allowCold = false } = {}) {
        const clean = K.normLower(rawAddr);
        if (!clean || (excludeAddr && clean === K.normLower(excludeAddr))) return false;
        if (!K.isValidP2trAddress(clean) || K.getForbiddenRecipientReason(clean, infoObj)) return false;
        return allowCold || clean !== getStationColdAddress(infoObj);
    }

    function loadSavedZapPeersFromStorage() {
        const out = [];
        for (const p of readStorageJsonArray(SAVED_PEERS_KEY)) {
            if (!p || typeof p !== "object") continue;
            const addr = K.normLower(p.address);
            if (!K.isValidP2trAddress(addr) || out.some((x) => x.address === addr)) continue;
            out.push({
                address: addr,
                handle: K.truncateUtf8Str(p.handle || "", 28),
                stationUrl: K.tryNormalizeStationUrl(p.stationUrl || "", true)
            });
            if (out.length >= 32) break;
        }
        savedZapPeers = out;
    }

    const saveZapPeersToStorage = () => writePrivateJsonPref(SAVED_PEERS_KEY, savedZapPeers, 32);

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
        const normSt = K.tryNormalizeStationUrl(rawStationUrl, true);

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
        const normSt = K.tryNormalizeStationUrl(stationUrl, true);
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
        const existingHandle = (existingPeer && existingPeer.handle) || "";
        zapPeerTracker.boundAddr = peerAddr;
        zapPeerTracker.destStation = (existingPeer && existingPeer.stationUrl) || "";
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
        if (unlockedAccount && cleanAddr === unlockedAccount.address) { showPocketNotice("⚠️ That is your own wallet address.", true, true); return; }

        const handle = K.truncateUtf8Str((nameInp && nameInp.value) || memoName || "", 28);
        rememberZapPeer(cleanAddr, handle, stUrl || activePocketStationUrl, true);

        resetZapPeerFormInputs();
        clearTransientPocketNotice();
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
        if (visible.length === 0) {
            setHtmlIfChanged(el, "People you zap or save appear here for 1-tap zapping.");
            return;
        }
        setHtmlIfChanged(el, visible.slice(0, 14).map((p) => renderZapPeerRowHtml(
            p.handle ? esc(p.handle) : shortAddress(p.address),
            p.handle ? shortAddress(p.address) : "",
            renderPeerZapActionsHtml({ address: p.address, stationUrl: p.stationUrl, handle: p.handle || "", showRemove: true })
        )).join(""));
    }

    async function refreshZapBoard(isManual = false) {
        const el = byId("pocket-zap-board-list");
        if (!el) return;
        if (navigator.onLine === false) { setHtmlIfChanged(el, "Reconnect to view active members."); return; }
        if (!pocketStationInfo) { setHtmlIfChanged(el, "Connect to a Station to load active members."); return; }
        const coldAddr = getValidStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            setHtmlIfChanged(el, "This Station has not set up a public member list yet.");
            return;
        }

        const mySeq = ++boardRefreshSeq;
        const stUrl = activePocketStationUrl;
        const stPkHex = pocketStationInfo.station_pubkey_hex;
        if (isManual) setHtmlIfChanged(el, "Loading active members...");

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
                setHtmlIfChanged(el, `No active members listed yet — tap <strong>📣 JOIN PUBLIC LIST</strong> above to add your wallet!`);
                return;
            }

            const myAddr = unlockedAccount ? unlockedAccount.address : "";
            setHtmlIfChanged(el, members.map((m) => {
                const isMe = m.address === myAddr;
                const savedName = findSavedPeerHandle(m.address);
                const label = isMe ? `${savedName ? esc(savedName) + " " : ""}<span class="txt-blue">(YOU)</span>` : (savedName ? esc(savedName) : shortAddress(m.address));
                const subAddr = (isMe || savedName) ? `${shortAddress(m.address)} • ` : "";
                const actions = isMe
                    ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(m.address)}">📋 COPY</button>`
                    : renderPeerZapActionsHtml({ address: m.address, stationUrl: stUrl, handle: savedName || "", showRemove: false });

                return renderZapPeerRowHtml(label, `${subAddr}Active ${esc(formatLocalTime(m.lastSeen))}`, actions);
            }).join(""));
        } catch (err) {
            if (mySeq === boardRefreshSeq) setHtmlIfChanged(el, "Could not load active members right now.");
        }
    }

    async function prepareBoardCheckInUri() {
        if (isPocketActionBusy()) return "";
        touchActivity();
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return "";
        const coldAddr = getValidStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            showPocketNotice("⚠️ This Station has not set up a public member list yet.", true, true);
            return "";
        }
        if (!walletStateSnap && navigator.onLine !== false) await refreshPocketState(false);

        const {
            baseFloorBig, openFloorBig, minTapBig, minTapFeeBig,
            minTapTotalDebitBig, maxPayBig, sendFeePpm,
            minKeepOpenZapBig, minFirstZapReadyBig
        } = getPocketZapFloorBounds(pocketStationInfo);
        const curBal = getPocketBalanceBig();
        const nextTapCostBig = (minTapBig + 1n) + K.computeOperatorFeeNah(minTapBig + 1n, sendFeePpm);
        const canSweepMinTap = curBal >= minTapTotalDebitBig &&
            (curBal - minTapTotalDebitBig) <= 2n &&
            ((minTapBig + 1n) > maxPayBig || nextTapCostBig > curBal);
        const canCheckIn = (curBal >= minKeepOpenZapBig || canSweepMinTap) && minTapBig <= maxPayBig;

        if (walletStateSnap && !canCheckIn) {
            if (curBal === 0n && isStationAtPocketCapacity(pocketStationInfo)) {
                showPocketNotice(`⚠️ <strong>Station Pocket Limit Reached:</strong> This Station cannot open new Pockets right now — use your wallet at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" class="txt-blue fw-700 nowrap">nahkahmotors.com ↗</a>.`, true, true);
                return "";
            }
            const feeBreakdown = minTapFeeBig > 0n ? ` + ${K.formatNahInt(minTapFeeBig)} fee` : "";
            if (curBal === 0n) {
                showPocketNotice(`⚠️ <strong>Need ${K.formatNahInt(minFirstZapReadyBig)} to Join List:</strong> Your Pocket balance is <strong>0 nahs</strong>. Claim your <strong>150,000 free nahs</strong> above or top up with at least <strong>${K.formatNahInt(minFirstZapReadyBig)}</strong> (${K.formatNahInt(openFloorBig)} min balance + ${K.formatNahInt(minTapBig)} check-in${feeBreakdown}).`, true, true);
            } else {
                const needMore = minKeepOpenZapBig > curBal ? (minKeepOpenZapBig - curBal) : 1n;
                showPocketNotice(`⚠️ <strong>Need ${K.formatNahInt(minKeepOpenZapBig)} to Join List:</strong> Your Pocket holds <strong>${K.formatNahInt(curBal)}</strong>, so a ${K.formatNahInt(minTapBig)} check-in${feeBreakdown} would drop your balance below the <strong>${K.formatNahInt(baseFloorBig)}</strong> open minimum. Receive or top up at least <strong>+${K.formatNahInt(needMore)}</strong> more first.`, true, true);
            }
            return "";
        }
        return K.encodeNahPaymentUri({ recipientAddress: coldAddr, amountNah: minTapBig, stationUrl: activePocketStationUrl, memo: "Join Public List" });
    }

    window.NahPayPocket = Object.freeze({
        BUILD_ID,
        DEFAULT_STATION_URL, POCKET_STATION_KEY, POS_STATION_KEY, HIGH_MINER_FEE_WARN_SATS,
        SIGNAL_POST_MAX_BODY_CHARS, SIGNAL_COMMENT_MAX_BODY_CHARS,
        EVT_TEARDOWN_DRAWERS, EVT_WITHDRAW_LOCK_CLEARED, EVT_FAUCET_CLAIMED,
        byId, esc, setHtmlIfChanged, hideAndClearElements, renderQrModeStage,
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
        getPolicyBound, isStationAtPocketCapacity, getEffectiveOpenFloor, getPocketZapFloorBounds,
        isSponsoredWithdrawReadyOnStation, isTimechainRailPreference,
        getServerClockOffsetSec, serverTsToLocalMs,
        buildSafeBoundSwitchBtn, describeStationStatus,
        fetchStationJson, postStationJson, fetchStateAndFreshInfo, fetchStationQuote, postSignedPocketAction,
        fetchAndVerifyStationBundle, verifyWalletStateSnapshot,
        connectPocketStation, ensurePocketStationReady,
        touchActivity, resetPasswordFields, clearImportPadState, clearSensitiveInputs, hideEphemeralSeedPreview,
        showPocketEntryOrUnlockScreen, openImportScreen, maskImportChips, undoImportWord,
        clearAllImportWords, updatePasswordMeter, handleFinalizeImport, handleUnlockPocket,
        lockPocketSession, wipePocketPrompt,
        cleanForumBodyText,
        handleClaimStarterFaucet, handleInstantTestPocketAndClaim,
        sendDirectBoardZap, publishSignalBoardPost, publishSignalBoardComment,
        getUnlockedAccount, isUnlockedFor,
        getUnlockedInternalAddressReason, isColdRegisterUnlocked,
        isPocketActionBusy, withPocketActionBusy, getWalletStateSnap,
        getLastPocketSyncAt, getPocketBalanceBig, resolveQuotedPocketBalance,
        checkPocketDebitFeasibility, getLivePocketCooldowns, checkExpiredPreparedLock,
        cancelPreparedWithdrawal, fetchPocketTimechainCoins, refreshPocketState,
        loadSavedZapPeersFromStorage, findSavedPeer, findSavedPeerHandle, rememberZapPeer,
        prefillZapPeerForm, bindZapPeerFormInputs, removeSavedZapPeer, refreshZapBoard, prepareBoardCheckInUri
    });
})();
