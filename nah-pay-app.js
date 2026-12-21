// ============================================================================
// NAH-PAY-APP.JS (v2.3): 3D NEON POCKET CONTROLLER & KEYLESS MERCHANT POS
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict CSP
// ============================================================================

(function () {
    "use strict";

    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const POCKET_STATION_KEY = "nah_pay_pocket_station_url_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_url_v1";
    const SAVED_SHOPS_KEY = "nah_pay_saved_shops_v1";
    const MAX_SAVED_SHOPS = 5;
    const HTTP_TIMEOUT_MS = 12000;
    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const L1_VAULT_CACHE_TTL_MS = 15000;
    const HIGH_L1_FEE_WARN_SATS = 5000;

    // --- APPLICATION STATE ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketInfoPorCheck = null;
    let pocketUrlBinding = null;
    let pocketVaultL1Status = null;
    let pocketServerOffsetSec = 0;
    let sessionSavedShops = [DEFAULT_STATION_URL];

    let unlockedAccount = null;      // { address, internalPubkeyHex, outputPubkeyHex }
    let isStatelessSession = false;
    let walletStateSnap = null;
    let lastPorCheck = null;
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let pendingDeepLinkUri = "";
    let recvQrFormat = "web";        // "web" | "raw"

    // Zero-Keyboard A-Z Import State
    let importWords = [];
    let touchPrefix = "";
    let importChipsMasked = false;
    let importValidateSeq = 0;

    // Camera QR Scanner State
    let activeMediaStream = null;
    let scanLoopTimer = null;

    // Quote & Async Sequence Guards
    let quoteDebounceTimer = null;
    let sendQuoteSeq = 0;
    let withdrawQuoteSeq = 0;
    let pocketSyncSeq = 0;

    // Cached L1 Vault Lookups (vaultAddress -> { ts, res })
    const VAULT_L1_CACHE = new Map();

    // Merchant Keyless POS State
    let activePosStationUrl = DEFAULT_STATION_URL;
    let posStationInfo = null;
    let posColdAddress = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;        // { saleSeq, isStatic, amountBig, memo, rawUri, webUri, baselineIds, baselineMempoolTxids, serverFloorTs, paid, tapCount, mempoolSeenReceiptId, mempoolSeenTxid, pollCount }
    let posPollTimer = null;
    let posPollInFlight = false;
    let posSaleSeq = 0;
    let posLoadedOnce = false;
    let posAudioCtx = null;

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core cryptographic module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function esc(v) {
        return window.NahPayCore ? window.NahPayCore.escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, "");
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function bindEnterKey(elOrId, fn) {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return;
        el.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.isComposing && !e.repeat) {
                e.preventDefault();
                fn();
            }
        });
    }

    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box" style="margin:0; background:#fff1f2; border-color:#fb7185; color:#be123c;">❌ ${esc(msg)}</div>`;
    }

    function renderSafeQrSvg(slotEl, textPayload) {
        if (!slotEl) return false;
        try {
            slotEl.innerHTML = core().generateQrSvg(textPayload);
            return true;
        } catch (err) {
            slotEl.innerHTML = `<div style="padding:18px 10px; font-size:11.5px; font-weight:700; color:#be123c; text-align:center;">⚠️ ${esc(err.message || "Shorten note to render QR")}</div>`;
            return false;
        }
    }

    function formatInputDigitsAsNah(inpEl) {
        if (!inpEl) return;
        const maxSupply = core().MAX_NAH_SUPPLY;
        const digits = String(inpEl.value || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 15);
        if (!digits) {
            inpEl.value = "";
            return;
        }
        let val = BigInt(digits);
        if (val > maxSupply) val = maxSupply;
        inpEl.value = val.toLocaleString("en-US");
    }

    function formatLocalTime(unixSec) {
        if (!unixSec) return "Just now";
        try {
            return new Date(Number(unixSec) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        } catch (e) {
            return "";
        }
    }

    function computeClockOffset(serverUnixTime) {
        const s = Number(serverUnixTime || 0);
        if (!Number.isFinite(s) || s <= 1700000000) return 0;
        const diff = Math.round(s - Math.floor(Date.now() / 1000));
        return Math.max(-300, Math.min(300, diff));
    }

    function formatFeePpmPlain(ppmVal) {
        const ppm = Math.max(0, Math.floor(Number(ppmVal ?? 1)));
        if (ppm === 0) return "FREE (0 nah)";
        const pct = (ppm / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        return `${pct}% (${ppm} ppm)`;
    }

    function getPolicyBound(infoObj, key, fallbackBig = 1n) {
        const C = core();
        const raw = infoObj && infoObj.treasury_policy && infoObj.treasury_policy[key];
        const parsed = C.parseNonNegBigInt(raw, C.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed >= 1n) ? parsed : fallbackBig;
    }

    function isL1RailPreference(railStr) {
        const r = String(railStr || "").trim().toUpperCase();
        return r === "L1" || r === "WITHDRAW" || r === "POCKET_WITHDRAW" || r === "SPONSORED_WITHDRAW";
    }

    function applyImmediatePocketSync(respObj) {
        if (walletStateSnap && respObj && respObj.pocket_sync && typeof respObj.pocket_sync === "object") {
            walletStateSnap.pocket_sync = { ...walletStateSnap.pocket_sync, ...respObj.pocket_sync };
        }
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const C = core();
        const snapBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY);
        const liveBal = C.parseNonNegBigInt(quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs, C.MAX_NAH_SUPPLY);
        if (liveBal !== null && snapBal !== null && liveBal !== snapBal) {
            refreshPocketState(false).catch(() => {});
        }
        return liveBal !== null ? liveBal : (snapBal ?? 0n);
    }

    function formatPocketFloorWarning(remBig, minFloorBig) {
        const C = core();
        return `<div style="color:#be123c; margin-top:4px;">⚠️ Remaining Pocket balance (${C.formatNahInt(remBig)}) would fall below ${C.formatNahInt(minFloorBig)} floor — keep at least ${C.formatNahInt(minFloorBig)} or tap MAX.</div>`;
    }

    function canPersistBrowserPrefs() {
        return Boolean(window.NahPayCore && window.NahPayCore.hasStoredVault() && !isStatelessSession);
    }

    function formatShopChipLabel(urlStr) {
        const stripped = String(urlStr || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
        return stripped.length > 26 ? (stripped.slice(0, 24) + "…") : stripped;
    }

    function loadSavedShopsFromStorage() {
        const C = core();
        const list = [activePocketStationUrl];
        if (C.hasStoredVault()) {
            try {
                const raw = localStorage.getItem(SAVED_SHOPS_KEY);
                if (raw) {
                    const arr = JSON.parse(raw);
                    if (Array.isArray(arr)) {
                        for (const item of arr) {
                            try {
                                const norm = C.coerceStationInputUrl(item, true);
                                if (!list.includes(norm)) list.push(norm);
                            } catch (e) {}
                            if (list.length >= MAX_SAVED_SHOPS) break;
                        }
                    }
                }
            } catch (e) {}
        }
        sessionSavedShops = list.slice(0, MAX_SAVED_SHOPS);
    }

    function persistSavedShopsIfAllowed() {
        if (!canPersistBrowserPrefs()) return;
        try {
            localStorage.setItem(SAVED_SHOPS_KEY, JSON.stringify(sessionSavedShops.slice(0, MAX_SAVED_SHOPS)));
        } catch (e) {}
    }

    function rememberVerifiedShop(normUrl) {
        const filtered = sessionSavedShops.filter(u => u !== normUrl);
        sessionSavedShops = [normUrl, ...filtered].slice(0, MAX_SAVED_SHOPS);
        persistSavedShopsIfAllowed();
        renderSavedShopsBar();
    }

    function removeSavedShop(urlToRemove) {
        const next = sessionSavedShops.filter(u => u !== urlToRemove);
        if (!next.includes(activePocketStationUrl)) {
            next.unshift(activePocketStationUrl);
        }
        sessionSavedShops = next.slice(0, MAX_SAVED_SHOPS);
        persistSavedShopsIfAllowed();
        renderSavedShopsBar();
    }

    function clearBrowserStationPrefs() {
        sessionSavedShops = [DEFAULT_STATION_URL];
        try {
            localStorage.removeItem(SAVED_SHOPS_KEY);
            localStorage.removeItem(POCKET_STATION_KEY);
        } catch (e) {}
        renderSavedShopsBar();
    }

    function renderSavedShopsBar() {
        const bar = byId("pocket-saved-shops");
        if (!bar) return;
        const hasAlternate = sessionSavedShops.some(u => u !== activePocketStationUrl);
        if (sessionSavedShops.length < 2 && !hasAlternate) {
            bar.style.display = "none";
            bar.innerHTML = "";
            return;
        }
        bar.style.display = "flex";
        const chipsHtml = sessionSavedShops.map(u => {
            const isActive = (u === activePocketStationUrl);
            const delBtn = (!isActive && sessionSavedShops.length > 1)
                ? `<button type="button" class="shop-chip-del" data-remove-shop="${esc(u)}" title="Remove saved shop">✕</button>`
                : "";
            return `<span class="shop-chip-wrap${isActive ? " active" : ""}"><button type="button" class="shop-chip-btn" data-switch-station="${esc(u)}">${esc(formatShopChipLabel(u))}</button>${delBtn}</span>`;
        }).join("");
        bar.innerHTML = `<span class="saved-shops-label">MY SHOPS:</span>${chipsHtml}`;
    }

    function copyTextWithFeedback(txt, btnEl, copiedLabel = "✓ COPIED!") {
        if (!txt) return;
        const done = () => {
            if (!btnEl) return;
            const orig = btnEl.textContent;
            btnEl.textContent = copiedLabel;
            setTimeout(() => { btnEl.textContent = orig; }, 2100);
        };
        const fallback = () => {
            try {
                const ta = document.createElement("textarea");
                ta.value = txt;
                ta.setAttribute("readonly", "");
                ta.style.position = "fixed";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, txt.length);
                document.execCommand("copy");
                document.body.removeChild(ta);
                done();
            } catch (e) {}
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(txt).then(done).catch(fallback);
        } else {
            fallback();
        }
    }

    async function fetchJson(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS) {
        const C = core();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const hdrs = { Accept: "application/json", ...(options.headers || {}) };
            const res = await fetch(url, { ...options, headers: hdrs, cache: "no-store", signal: ctrl.signal });
            const raw = await res.text();
            let data = null;
            if (raw) {
                try {
                    data = C.parseLosslessJson(raw);
                } catch (e) {
                    throw new Error(`Invalid JSON response from Station (HTTP ${res.status})`);
                }
            }
            if (!res.ok) {
                const msg = (data && data.error) ? String(data.error) : `Station HTTP ${res.status}`;
                throw new Error(msg);
            }
            return data || {};
        } catch (err) {
            if (err && err.name === "AbortError") {
                throw new Error("Station connection timed out (12s) — check your connection or Station URL.");
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function postStationJson(stationUrl, path, payloadObj) {
        return fetchJson(`${stationUrl}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payloadObj)
        });
    }

    async function getVerifiedVaultL1Status(vaultAddress, requiredLiabilitiesBig, forceRefresh = false) {
        const C = core();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = C.parseNonNegBigInt(requiredLiabilitiesBig, C.MAX_NAH_SUPPLY) ?? 0n;
        const now = Date.now();
        const cached = VAULT_L1_CACHE.get(cleanV);

        if (!forceRefresh && cached && (now - cached.ts) < L1_VAULT_CACHE_TTL_MS && cached.res.reachable) {
            const conf = cached.res.confirmedVaultNah ?? 0n;
            const rawAdj = conf + (cached.res.netPendingNah ?? 0n);
            const adj = rawAdj >= 0n ? rawAdj : 0n;
            const stillCovers = (conf >= reqBig) && (adj >= reqBig);
            if (stillCovers) {
                return { ...cached.res, coversLiabilities: true };
            }
        }

        const fresh = await C.verifyIndependentVaultL1Nah(cleanV, reqBig);
        VAULT_L1_CACHE.set(cleanV, { ts: Date.now(), res: fresh });
        return fresh;
    }

    // Asymmetric Fail-Closed Station Gate: blocks Top-Ups & Sends on reserve/URL errors while keeping L1 Withdraw open
    function getPocketStationGate() {
        const C = core();
        if (!pocketStationInfo) {
            return {
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reason: "Shop Station is not connected yet — tap SWITCH or check your internet connection.",
                switchBtnHtml: ""
            };
        }

        const urlOk = pocketUrlBinding ? Boolean(pocketUrlBinding.ok) : true;
        if (!urlOk) {
            const boundTarget = (pocketUrlBinding && pocketUrlBinding.bindUrl && pocketUrlBinding.bindUrl !== activePocketStationUrl)
                ? pocketUrlBinding.bindUrl
                : "";
            const switchBtnHtml = boundTarget
                ? `<div style="margin-top:7px;"><button type="button" class="btn-primary" data-switch-station="${esc(boundTarget)}" style="width:auto; padding:7px 12px; font-size:10.5px;">🔄 SWITCH TO BOUND URL (${esc(formatShopChipLabel(boundTarget))})</button></div>`
                : "";
            return {
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reason: pocketUrlBinding.reason || "Station URL does not match its Vault ownership signature.",
                switchBtnHtml
            };
        }

        const infoPorOk = pocketInfoPorCheck ? Boolean(pocketInfoPorCheck.ok) : true;
        const leafPorOk = lastPorCheck ? Boolean(lastPorCheck.ok) : true;
        const hasTamperAlert = Boolean(
            (pocketInfoPorCheck && (pocketInfoPorCheck.equivocation || pocketInfoPorCheck.rollback)) ||
            (lastPorCheck && (lastPorCheck.equivocation || lastPorCheck.rollback))
        );

        const reportedVaultBig = C.parseNonNegBigInt(pocketStationInfo.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const owedBig = (lastPorCheck && lastPorCheck.ok)
            ? lastPorCheck.totalLiabilitiesNah
            : ((pocketInfoPorCheck && pocketInfoPorCheck.ok)
                ? pocketInfoPorCheck.totalLiabilitiesNah
                : (C.parseNonNegBigInt(pocketStationInfo.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n));
        const reportedSolvent = reportedVaultBig >= owedBig && Boolean(pocketStationInfo.proof_of_reserves_solvent);
        const l1Covers = pocketVaultL1Status ? Boolean(pocketVaultL1Status.coversLiabilities) : true;

        const reserveHealthy = Boolean(infoPorOk && leafPorOk && !hasTamperAlert && reportedSolvent && l1Covers);
        let reason = "";
        if (!reserveHealthy) {
            if (!leafPorOk && lastPorCheck) reason = lastPorCheck.reason;
            else if (!infoPorOk && pocketInfoPorCheck) reason = pocketInfoPorCheck.reason;
            else if (!l1Covers && pocketVaultL1Status) reason = pocketVaultL1Status.reason;
            else reason = pocketStationInfo.status_note || "Station 1-for-1 Vault reserve check failed.";
        }

        return {
            allowDeposit: reserveHealthy,
            allowSend: reserveHealthy,
            allowWithdraw: true,
            reserveHealthy,
            reason,
            switchBtnHtml: ""
        };
    }

    async function ensurePocketStationReady(mode) {
        if (!navigator.onLine) {
            showPocketNotice("✈️ <strong>Offline / Airplane Mode:</strong> Connect to Wi-Fi or 5G to sync with the Shop Station.", true);
            return false;
        }
        if (!pocketStationInfo) {
            showPocketNotice("⏳ Connecting to Shop Station &amp; verifying 1-for-1 Bitcoin Vault reserves...");
            const ok = await connectPocketStation(activePocketStationUrl, false, false);
            if (!ok) return false;
            hidePocketNotice();
        } else if (unlockedAccount && !walletStateSnap) {
            await refreshPocketState(false);
        }

        const gate = getPocketStationGate();
        if (mode === "deposit" && !gate.allowDeposit) {
            closePocketDrawer();
            showPocketNotice(`🛡️ <strong>L1 Top-Up Blocked for Your Safety:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if (mode === "withdraw" && !gate.allowWithdraw) {
            closePocketDrawer();
            showPocketNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        return true;
    }

    // --- 1. TAB NAVIGATION, NETWORK BANNER & SESSION TIMEOUT GUARD ---
    function openPayTab(tabId) {
        const ids = ["tab-intro", "tab-pocket", "tab-merchant"];
        const btnMap = {
            "tab-intro": "tab-btn-intro",
            "tab-pocket": "tab-btn-pocket",
            "tab-merchant": "tab-btn-merchant"
        };
        for (const id of ids) {
            const pane = byId(id);
            const btn = byId(btnMap[id]);
            const isTarget = (id === tabId);
            if (pane) pane.classList.toggle("active", isTarget);
            if (btn) btn.classList.toggle("active", isTarget);
        }
        onTabActivated(tabId);
    }

    function onTabActivated(tabId) {
        if (tabId !== "tab-pocket") {
            stopCameraStream();
            maskImportChips();
            resetPasswordFields();
        }
        if (tabId === "tab-merchant") {
            if (!posLoadedOnce && navigator.onLine) {
                loadMerchantPosStation(activePosStationUrl);
            } else if (posActiveSale && !posPollTimer) {
                pollPosCounterState(true);
            }
        } else {
            stopPosPolling();
        }
    }

    function updateAirgapBar() {
        const netEl = byId("pocket-net-indicator");
        const dictEl = byId("pocket-dict-badge");
        const barEl = byId("pocket-airgap-bar");
        if (!netEl || !dictEl || !barEl) return;

        if (navigator.onLine) {
            netEl.textContent = "📡 INTERNET: CONNECTED";
            netEl.style.color = "#00f0ff";
            barEl.style.borderColor = "#1e4282";
        } else {
            netEl.textContent = "✈️ AIRPLANE MODE: ON (OFFLINE)";
            netEl.style.color = "#f4a261";
            barEl.style.borderColor = "#10b981";
        }

        if (window.NahPayCore && window.NahPayCore.isOfflineReady()) {
            dictEl.textContent = "✓ DICTIONARY READY";
            dictEl.style.color = "#34d399";
        } else {
            dictEl.textContent = "⏳ LOADING DICTIONARY...";
            dictEl.style.color = "#f4a261";
        }

        const impScreen = byId("pocket-import-screen");
        if (impScreen && impScreen.style.display === "block") {
            renderImportSuggestions();
        }
    }

    function showPocketNotice(htmlMsg, isError = false) {
        const box = byId("pocket-status-msg");
        if (!box) return;
        box.style.display = "block";
        box.style.background = isError ? "#fff1f2" : "#fff9ef";
        box.style.borderColor = isError ? "#fb7185" : "#f4a261";
        box.innerHTML = htmlMsg;
    }

    function hidePocketNotice() {
        const box = byId("pocket-status-msg");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function renderPendingDeepLinkNotice() {
        if (!pendingDeepLinkUri || unlockedAccount) return;
        try {
            const C = core();
            const dec = C.decodeNahPaymentUri(pendingDeepLinkUri, activePocketStationUrl, true);
            const amtTxt = dec.amount_nah_big > 0n ? `<strong>${C.formatNahInt(dec.amount_nah_big)}</strong> to ` : "Recipient ";
            const memoTxt = dec.memo ? ` (${esc(dec.memo)})` : "";
            const shopTxt = (!dec.is_local_station && dec.station_url) ? ` at <strong>${esc(formatShopChipLabel(dec.station_url))}</strong>` : "";
            showPocketNotice(`📲 <strong>Payment QR Ready:</strong> ${amtTxt}<span class="inline-code">${C.shortAddress(dec.recipient_address)}</span>${memoTxt}${shopTxt} — unlock or import your Pocket to review.`);
        } catch (e) {
            pendingDeepLinkUri = "";
        }
    }

    function touchActivity() {
        if (!window.NahPayCore) return;
        if (window.NahPayCore.isSessionUnlocked() || importWords.length > 0) {
            window.NahPayCore.refreshSessionTimeout(handleAutoSessionTimeout);
        }
    }

    function handleAutoSessionTimeout() {
        stopCameraStream();
        if (unlockedAccount) {
            lockPocketSession(true);
            return;
        }
        if (importWords.length > 0) {
            clearImportPadState();
            showPocketEntryOrUnlockScreen();
            showPocketNotice("🔒 Seed import pad was cleared automatically due to inactivity or screen lock.");
        }
    }

    function resetPasswordFields() {
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach(id => {
            const el = byId(id);
            if (el) el.type = "password";
        });
        ["btn-show-unlock-pwd", "btn-show-import-pwd"].forEach(id => {
            const b = byId(id);
            if (b) b.textContent = "SHOW";
        });
    }

    function clearSensitiveInputs() {
        resetPasswordFields();
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach(id => {
            const el = byId(id);
            if (el) el.value = "";
        });
        const meter = byId("pay-import-pwd-meter");
        if (meter) meter.innerHTML = "";
    }

    function maskImportChips() {
        const impScreen = byId("pocket-import-screen");
        const box = byId("pay-import-chips");
        if (impScreen && impScreen.style.display === "block" && box && importWords.length > 0) {
            importChipsMasked = true;
            box.innerHTML = `<div id="btn-unmask-chips" style="cursor:pointer; color:#f4a261; width:100%; text-align:center; padding:6px; font-size:11px; font-weight:700;">🔒 ${importWords.length} selected words hidden while in background — Tap here to view</div>`;
            const btn = byId("btn-unmask-chips");
            if (btn) {
                btn.onclick = () => {
                    importChipsMasked = false;
                    touchActivity();
                    renderImportChips();
                };
            }
        }
    }

    function isUnlockedFor(expectedAddr) {
        return Boolean(
            unlockedAccount &&
            unlockedAccount.address === expectedAddr &&
            window.NahPayCore &&
            window.NahPayCore.isSessionUnlocked()
        );
    }

    // --- 2. STATION CONNECTION, DOMAIN BINDING, CLEAN SWITCH RESET & 3-TILE HUD ---
    function resetPocketDisplayForStationSwitch() {
        walletStateSnap = null;
        lastPorCheck = null;
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const porBadge = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");

        if (balEl) balEl.textContent = "SYNCING...";
        if (subEl) subEl.textContent = "Syncing Pocket state on this Station...";
        if (porBadge) {
            porBadge.className = "pill-badge pill-amber";
            porBadge.textContent = "🛡️ 1-FOR-1 BITCOIN PROOF: VERIFYING...";
        }
        if (porBox) { porBox.style.display = "none"; porBox.innerHTML = ""; }
        if (pendBox) { pendBox.style.display = "none"; pendBox.innerHTML = ""; }
        if (histEl) histEl.innerHTML = "Syncing verified receipts...";
    }

    function applyStationHudUI(info, porRes, l1Status, urlBind) {
        const C = core();
        const pill = byId("pocket-station-pill");
        const sub = byId("pocket-station-sub");
        const mVault = byId("st-metric-vault");
        const mOwed = byId("st-metric-owed");
        const mFee = byId("st-metric-fee");

        const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const owedBig = (porRes && porRes.ok)
            ? porRes.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);

        const displayVaultBig = (l1Status && l1Status.reachable && l1Status.effectiveVaultNah !== null)
            ? l1Status.effectiveVaultNah
            : reportedVaultBig;

        const isReportedSolvent = reportedVaultBig >= owedBig && Boolean(info.proof_of_reserves_solvent);
        const l1Covers = l1Status ? Boolean(l1Status.coversLiabilities) : true;
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const porOk = Boolean(porRes && porRes.ok);
        const allVerified = Boolean(urlOk && porOk && isReportedSolvent && l1Covers);

        const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        const feePlain = formatFeePpmPlain(feePpm);
        const blockHeightNum = Number(info.synced_tip || (l1Status && l1Status.syncedBlock) || 0);
        const blockStr = blockHeightNum > 0 ? `#${blockHeightNum.toLocaleString("en-US")}` : "SYNCING";

        if (mVault) {
            mVault.textContent = C.formatNahInt(displayVaultBig);
            mVault.style.color = allVerified ? "#00f0ff" : "#fda4af";
        }
        if (mOwed) {
            mOwed.textContent = C.formatNahInt(owedBig);
            mOwed.style.color = "#f4a261";
        }
        if (mFee) {
            mFee.textContent = feePlain;
            mFee.style.color = feePpm === 0 ? "#34d399" : "#00f0ff";
        }

        if (pill) {
            if (allVerified && l1Status && l1Status.reachable) {
                pill.className = "pill-badge pill-green";
                pill.textContent = `🛡️ 1-FOR-1 BACKED • BLOCK ${blockStr}`;
            } else if (allVerified) {
                pill.className = "pill-badge pill-cyan";
                pill.textContent = `✓ SCHNORR PROOF OK • BLOCK ${blockStr}`;
            } else {
                pill.className = "pill-badge pill-amber";
                pill.textContent = "⚠️ RESERVE CHECK WARNING";
            }
        }

        if (sub) {
            const minTapBig = getPolicyBound(info, "min_transfer_nah", 1n);
            const sponsActive = (C.parseNonNegBigInt(info.fee_schedule && info.fee_schedule.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n) > 0n;
            const urlTag = (urlBind && urlBind.privateUnbound) ? " • Private/Unbound URL" : "";
            if (allVerified && l1Status && l1Status.reachable) {
                sub.innerHTML = `<strong>Bitcoin Reserve Check (Block ${esc(blockStr)}):</strong> Direct Bitcoin Layer 1 check confirms this shop's Vault holds <strong>${C.formatNahInt(displayVaultBig)}</strong>, backing customer Pockets (<strong>${C.formatNahInt(owedBig)}</strong> across ${Number(info.active_pockets || 0).toLocaleString("en-US")} Pockets) at least 1-for-1. Min tap: <strong>${C.formatNahInt(minTapBig)}</strong>${sponsActive ? " • 0-sat L1 exit active" : ""}${esc(urlTag)}.`;
            } else if (allVerified) {
                sub.innerHTML = `<strong>Station Schnorr Proof Verified (Block ${esc(blockStr)}):</strong> Dual-signed Vault proof backs <strong>${C.formatNahInt(owedBig)}</strong> owed to shoppers (L1 explorer check temporarily offline). Min tap: <strong>${C.formatNahInt(minTapBig)}</strong>${esc(urlTag)}.`;
            } else {
                const warnReason = !urlOk
                    ? urlBind.reason
                    : (!porOk ? (porRes ? porRes.reason : "Missing PoR signature") : (!l1Covers && l1Status ? l1Status.reason : (info.status_note || "Reserve mismatch detected")));
                const boundTarget = (!urlOk && urlBind && urlBind.bindUrl && urlBind.bindUrl !== activePocketStationUrl)
                    ? urlBind.bindUrl
                    : "";
                const fixUrlBtn = boundTarget
                    ? `<div style="margin-top:6px;"><button type="button" class="btn-primary" data-switch-station="${esc(boundTarget)}" style="width:auto; padding:6px 11px; font-size:10px;">🔄 SWITCH TO BOUND URL (${esc(formatShopChipLabel(boundTarget))})</button></div>`
                    : "";
                sub.innerHTML = `<span style="color:#be123c;">⚠️ <strong>Reserve Warning:</strong> ${esc(warnReason)}</span>${fixUrlBtn}`;
            }
        }
    }

    async function connectPocketStation(rawUrl, silent = false, forceL1Refresh = false) {
        const C = core();
        const pill = byId("pocket-station-pill");
        const sub = byId("pocket-station-sub");
        const inp = byId("pocket-station-input");

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || DEFAULT_STATION_URL, true);
        } catch (e) {
            if (!silent) showPocketNotice("⚠️ " + esc(e.message), true);
            return false;
        }

        const isStationSwitch = normUrl !== activePocketStationUrl;
        if (inp) inp.value = normUrl;
        if (pill) {
            pill.className = "pill-badge pill-amber";
            pill.textContent = "VERIFYING BITCOIN VAULT...";
        }

        try {
            const reqStartMs = Date.now();
            const info = await fetchJson(`${normUrl}/station/v1/info`);
            const urlBind = C.inspectStationUrlBinding(normUrl, info.public_url);
            const porRes = urlBind.ok
                ? await C.verifyPorRootEnvelope(
                    info.por_root,
                    info.station_pubkey_hex,
                    info.vault_address,
                    urlBind.bindUrl,
                    info.server_unix_time,
                    reqStartMs
                )
                : { ok: false, reason: urlBind.reason };

            const reqLiabBig = porRes.ok
                ? porRes.totalLiabilitiesNah
                : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
            const l1Status = await getVerifiedVaultL1Status(info.vault_address, reqLiabBig, forceL1Refresh);

            if (isStationSwitch) {
                if (activeDrawerMode) closePocketDrawer();
                resetPocketDisplayForStationSwitch();
            }

            activePocketStationUrl = normUrl;
            pocketStationInfo = info;
            pocketInfoPorCheck = porRes;
            pocketUrlBinding = urlBind;
            pocketVaultL1Status = l1Status;
            pocketServerOffsetSec = computeClockOffset(info.server_unix_time);

            if (canPersistBrowserPrefs()) {
                try { localStorage.setItem(POCKET_STATION_KEY, normUrl); } catch (e) {}
            }

            const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const isHealthy = urlBind.ok && porRes.ok && l1Status.coversLiabilities && reportedVaultBig >= reqLiabBig && Boolean(info.proof_of_reserves_solvent);
            if (isHealthy) {
                rememberVerifiedShop(normUrl);
            } else {
                renderSavedShopsBar();
            }

            applyStationHudUI(info, porRes, l1Status, urlBind);

            if (unlockedAccount && C.isSessionUnlocked()) {
                await refreshPocketState(false);
            }
            return true;
        } catch (err) {
            if (isStationSwitch && pocketStationInfo) {
                applyStationHudUI(pocketStationInfo, pocketInfoPorCheck, pocketVaultL1Status, pocketUrlBinding);
                renderSavedShopsBar();
            } else {
                if (pill) {
                    pill.className = "pill-badge pill-amber";
                    pill.textContent = "STATION UNREACHABLE";
                }
                if (sub) {
                    sub.textContent = "Could not reach Station: " + (err.message || "Network error");
                }
            }
            if (!silent) {
                showPocketNotice(`⚠️ Could not reach <strong>${esc(normUrl)}</strong>: ${esc(err.message || "Network error")}`, true);
            }
            return false;
        }
    }

    // --- 3. POCKET WALLET SCREENS & ZERO-KEYBOARD 3D A-Z IMPORT ---
    function hideAllPocketScreens() {
        stopCameraStream();
        ["pocket-boot-placeholder", "pocket-entry-screen", "pocket-unlock-screen", "pocket-import-screen", "pocket-vault-panel"].forEach(id => {
            const el = byId(id);
            if (el) el.style.display = "none";
        });
    }

    function showPocketEntryOrUnlockScreen() {
        const C = core();
        hideAllPocketScreens();
        hidePocketNotice();
        clearSensitiveInputs();
        if (C.hasStoredVault()) {
            const unl = byId("pocket-unlock-screen");
            if (unl) unl.style.display = "block";
        } else {
            const ent = byId("pocket-entry-screen");
            if (ent) ent.style.display = "block";
        }
        renderPendingDeepLinkNotice();
    }

    function clearImportPadState() {
        importValidateSeq++;
        importChipsMasked = false;
        touchPrefix = "";
        importWords.fill("");
        importWords = [];
    }

    function openImportScreen() {
        const C = core();
        hideAllPocketScreens();
        hidePocketNotice();
        clearSensitiveInputs();
        clearImportPadState();
        const saveRadio = byId("pay-mode-save");
        if (saveRadio) saveRadio.checked = true;
        const scr = byId("pocket-import-screen");
        if (scr) scr.style.display = "block";

        buildAzPadDom();
        renderImportChips();
        renderImportSuggestions();

        if (!C.isOfflineReady()) {
            C.ensureWordlistReady().then(() => {
                updateAirgapBar();
                renderImportSuggestions();
            }).catch(err => showPocketNotice("⚠️ " + esc(err.message), true));
        }
    }

    function buildAzPadDom() {
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        pad.innerHTML = "";
        const letters = "abcdefghijklmnopqrstuvwxyz".split("");
        for (const ch of letters) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "az-key-btn";
            btn.dataset.letter = ch;
            btn.textContent = ch.toUpperCase();
            btn.onclick = () => {
                hidePocketNotice();
                touchActivity();
                if (!core().isOfflineReady() || importWords.length >= 24) return;
                if (touchPrefix.length < 8) {
                    touchPrefix += ch;
                    renderImportSuggestions();
                }
            };
            pad.appendChild(btn);
        }
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.id = "pay-az-del-btn";
        delBtn.className = "az-key-btn";
        delBtn.style.gridColumn = "span 2";
        delBtn.style.background = "#fff1f2";
        delBtn.style.color = "#be123c";
        delBtn.textContent = "⌫ DEL";
        delBtn.onclick = () => {
            hidePocketNotice();
            touchActivity();
            if (touchPrefix.length > 0) {
                touchPrefix = touchPrefix.slice(0, -1);
                renderImportSuggestions();
            }
        };
        pad.appendChild(delBtn);
        syncAzDeadKeys();
    }

    function syncAzDeadKeys() {
        const C = core();
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        const ready = C.isOfflineReady();
        const full = importWords.length >= 24;
        const allowed = (!ready || full) ? new Set() : new Set(C.getValidNextBip39Letters(touchPrefix));
        pad.querySelectorAll("button[data-letter]").forEach(btn => {
            const ok = ready && !full && allowed.has(btn.dataset.letter);
            btn.disabled = !ok;
            btn.classList.toggle("dead-key", !ok);
        });
        const delBtn = byId("pay-az-del-btn");
        if (delBtn) {
            const canDel = ready && touchPrefix.length > 0;
            delBtn.disabled = !canDel;
            delBtn.classList.toggle("dead-key", !canDel);
        }
    }

    function renderImportChips() {
        const C = core();
        const box = byId("pay-import-chips");
        const cnt = byId("pay-import-counter");
        const len = importWords.length;
        const target = len <= 12 ? 12 : 24;
        const mySeq = ++importValidateSeq;

        if (cnt) {
            cnt.textContent = `${len} / ${target} WORDS SELECTED`;
            cnt.style.color = "#0b4594";
        }
        if (len === 12 || len === 24) {
            const snap = importWords.slice();
            C.validateMnemonic(snap).then(ok => {
                snap.fill("");
                if (mySeq !== importValidateSeq || !cnt) return;
                cnt.textContent = ok
                    ? `✓ ${len} / ${len} WORDS — BITCOIN CHECKSUM VERIFIED`
                    : `⚠️ ${len} / ${len} WORDS — CHECKSUM MISMATCH (CHECK ORDER)`;
                cnt.style.color = ok ? "#059669" : "#be123c";
            }).catch(() => {});
        }
        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span style="color:#94a3b8; font-size:11px; width:100%; text-align:center;">Tap 3D keycaps below then tap the matching BIP-39 word chip (OS keyboard stays closed)...</span>`;
            return;
        }
        if (importChipsMasked) {
            maskImportChips();
            return;
        }
        box.innerHTML = importWords.map((w, idx) =>
            `<span class="seed-word-chip"><span style="color:#94a3b8; font-size:9px;">#${idx + 1}</span> ${esc(w)}</span>`
        ).join(" ");
    }

    function renderImportSuggestions() {
        const C = core();
        const strip = byId("pay-import-suggestions");
        syncAzDeadKeys();
        if (!strip) return;
        if (!C.isOfflineReady()) {
            strip.innerHTML = `<span style="color:#be123c; font-size:11px; font-weight:700;">⏳ Loading SHA-256 verified BIP-39 dictionary...</span>`;
            return;
        }
        if (importWords.length >= 24) {
            strip.innerHTML = `<span style="color:#059669; font-size:11px; font-weight:700;">✓ 24 words selected — create your Pocket password below.</span>`;
            return;
        }
        if (!touchPrefix) {
            strip.innerHTML = `<span style="color:#64748b; font-size:11px;">Tap 1–4 letters below to filter official BIP-39 words...</span>`;
            return;
        }
        const matches = C.matchBip39WordsByPrefix(touchPrefix, 10);
        if (!matches.length) {
            strip.innerHTML = `<span style="color:#be123c; font-size:11px;">No word starts with "${esc(touchPrefix.toUpperCase())}"</span>`;
            return;
        }
        strip.innerHTML = "";
        const lbl = document.createElement("span");
        lbl.style.cssText = "color:#05224d; font-family:var(--font-mono); font-size:11px; font-weight:700; margin-right:4px;";
        lbl.textContent = `"${touchPrefix.toUpperCase()}":`;
        strip.appendChild(lbl);

        const isSingle = matches.length === 1;
        for (const word of matches) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bip39-suggest-btn" + (isSingle ? " single-match" : "");
            btn.textContent = "+ " + word;
            btn.onclick = () => {
                hidePocketNotice();
                if (importWords.length >= 24) return;
                importChipsMasked = false;
                importWords.push(word);
                touchPrefix = "";
                touchActivity();
                renderImportChips();
                renderImportSuggestions();
            };
            strip.appendChild(btn);
        }
    }

    function updatePasswordMeter() {
        const C = core();
        const p1 = String((byId("pay-import-pwd1") || {}).value || "").normalize("NFC");
        const p2 = String((byId("pay-import-pwd2") || {}).value || "").normalize("NFC");
        const meter = byId("pay-import-pwd-meter");
        if (!meter) return;
        if (!p1) { meter.innerHTML = ""; return; }
        const res = C.evaluatePasswordStrength(p1);
        const matchTxt = p2.length > 0
            ? (p1 === p2 ? ` <span style="color:#059669;">• ✓ Match</span>` : ` <span style="color:#be123c;">• ⏳ Confirm does not match yet</span>`)
            : "";
        meter.innerHTML = `<span style="color:${res.color};">${esc(res.label)}:</span> <span style="color:#475569; font-weight:600;">${esc(res.hint)}</span>${matchTxt}`;
    }

    async function handleFinalizeImport() {
        const C = core();
        const btn = byId("btn-pay-finalize-import");
        if (btn && btn.disabled) return;
        hidePocketNotice();

        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Select 12 (or 24) words using the 3D touch pad above (${importWords.length} selected).`, true);
            return;
        }
        const p1 = String((byId("pay-import-pwd1") || {}).value || "").normalize("NFC");
        const p2 = String((byId("pay-import-pwd2") || {}).value || "").normalize("NFC");
        const check = C.evaluatePasswordStrength(p1);
        if (!check.valid) {
            showPocketNotice(`⚠️ ${esc(check.label)}: ${esc(check.hint)}`, true);
            return;
        }
        if (p1 !== p2) {
            showPocketNotice("⚠️ Passwords do not match.", true);
            return;
        }
        const wantSave = Boolean((byId("pay-mode-save") || {}).checked);
        try {
            if (btn) { btn.disabled = true; btn.textContent = "🔐 ENCRYPTING (600,000 ROUNDS)..."; }
            const copy = importWords.slice();
            const res = await C.importAndEncryptTaprootWallet(copy, p1, wantSave);
            copy.fill("");
            clearImportPadState();
            clearSensitiveInputs();
            unlockedAccount = res.account;
            isStatelessSession = !wantSave || !res.persisted;
            if (!isStatelessSession) {
                try { localStorage.setItem(POCKET_STATION_KEY, activePocketStationUrl); } catch (e) {}
                persistSavedShopsIfAllowed();
            }
            await openUnlockedPocketPanel();
            if (wantSave && !res.persisted) {
                showPocketNotice("⚠️ Private Browsing blocked browser storage — opened in One-Time RAM Session Mode.");
            } else if (!navigator.onLine) {
                showPocketNotice("✈️ Pocket encrypted with AES-256-GCM! Turn OFF Airplane Mode to sync your shop balance.");
            }
        } catch (err) {
            showPocketNotice("❌ " + esc(err.message || "Import failed"), true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = "🔐 ENCRYPT & OPEN POCKET (bc1p)"; }
        }
    }

    async function handleUnlockPocket() {
        const C = core();
        const btn = byId("btn-pay-unlock");
        const inp = byId("pay-unlock-pwd");
        if ((btn && btn.disabled) || !inp) return;
        hidePocketNotice();
        const pwd = String(inp.value || "").normalize("NFC");
        if (!pwd) {
            showPocketNotice("⚠️ Enter your Pocket password.", true);
            return;
        }
        try {
            if (btn) { btn.disabled = true; btn.textContent = "🔐 UNLOCKING..."; }
            const acc = await C.unlockStoredTaprootWallet(pwd);
            inp.value = "";
            unlockedAccount = acc;
            isStatelessSession = false;
            loadSavedShopsFromStorage();
            renderSavedShopsBar();
            await openUnlockedPocketPanel();
        } catch (err) {
            inp.value = "";
            if (err && err.vaultWiped) {
                clearBrowserStationPrefs();
                showPocketEntryOrUnlockScreen();
            }
            showPocketNotice("❌ " + esc(err.message || "Incorrect password"), true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = "🔓 UNLOCK POCKET"; }
        }
    }

    function lockPocketSession(isAuto = false) {
        if (!isAuto && isStatelessSession) {
            if (!confirm("One-Time RAM Session Mode is active. Locking wipes this wallet from memory and requires your 12 spending words next time. Lock now?")) {
                return;
            }
        }
        pocketSyncSeq++;
        sendQuoteSeq++;
        withdrawQuoteSeq++;
        stopCameraStream();
        core().lockSessionRamKey();
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        lastPorCheck = null;
        activeDrawerMode = "";
        const drawer = byId("pocket-drawer-box");
        if (drawer) { drawer.style.display = "none"; drawer.innerHTML = ""; }
        showPocketEntryOrUnlockScreen();
        if (isAuto) {
            showPocketNotice("🔒 Pocket locked automatically due to inactivity or screen lock.");
        }
    }

    function wipePocketPrompt() {
        if (!confirm("Remove this spending Pocket from your browser? Make sure you have your 12 paper backup words before continuing.")) {
            return;
        }
        pocketSyncSeq++;
        stopCameraStream();
        core().wipeStoredVaultAndSession();
        clearBrowserStationPrefs();
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        lastPorCheck = null;
        activeDrawerMode = "";
        showPocketEntryOrUnlockScreen();
    }

    // --- 4. ACTIVE POCKET DASHBOARD, CAUSAL POR_SEQ VERIFICATION & RECEIPTS ---
    async function openUnlockedPocketPanel() {
        const C = core();
        hideAllPocketScreens();
        hidePocketNotice();
        C.refreshSessionTimeout(handleAutoSessionTimeout);

        const panel = byId("pocket-vault-panel");
        if (panel) panel.style.display = "block";

        const badge = byId("pocket-storage-badge");
        if (badge) {
            badge.textContent = isStatelessSession
                ? "🔥 ONE-TIME RAM SESSION (WIPES ON LOCK/CLOSE)"
                : "🔒 SAVED ENCRYPTED POCKET (15M IDLE / 3M LOCK GUARD)";
            badge.style.color = isStatelessSession ? "#be123c" : "#059669";
        }
        const addrEl = byId("pocket-addr-display");
        if (addrEl && unlockedAccount) {
            addrEl.innerHTML = C.formatAddressHighlight(unlockedAccount.address);
        }

        if (navigator.onLine) {
            await refreshPocketState(false);
        } else {
            const balEl = byId("pocket-nah-bal");
            if (balEl) balEl.textContent = "✈️ OFFLINE";
        }

        if (pendingDeepLinkUri && isUnlockedFor(unlockedAccount && unlockedAccount.address)) {
            const uriToOpen = pendingDeepLinkUri;
            pendingDeepLinkUri = "";
            routeDecodedUriOrSend(uriToOpen);
        }
    }

    async function refreshPocketState(forceL1Refresh = false) {
        if (!unlockedAccount || !navigator.onLine) return;
        const C = core();
        const addr = unlockedAccount.address;
        const stUrl = activePocketStationUrl;
        const mySeq = ++pocketSyncSeq;

        try {
            const reqStartMs = Date.now();
            const [info, st] = await Promise.all([
                fetchJson(`${stUrl}/station/v1/info`),
                fetchJson(`${stUrl}/station/v1/state/${encodeURIComponent(addr)}`)
            ]);
            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return;

            const urlBind = C.inspectStationUrlBinding(stUrl, info.public_url);
            const balBig = C.parseNonNegBigInt(st.pocket_sync && st.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
            const maxSendBig = C.parseNonNegBigInt(st.pocket_bounds && st.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;

            const infoSeq = C.parseNonNegBigInt(info.por_root && info.por_root.por_seq, 10000000000n) ?? 1n;
            const stateSeq = C.parseNonNegBigInt(st.por_proof && st.por_proof.por_seq, 10000000000n) ?? 1n;

            let infoPorCheck, leafPorCheck;
            if (!urlBind.ok) {
                infoPorCheck = { ok: false, reason: urlBind.reason };
                leafPorCheck = {
                    ok: false,
                    reason: urlBind.reason,
                    liabilityNah: balBig,
                    totalLiabilitiesNah: C.parseNonNegBigInt(st.por_proof && st.por_proof.por_total_liabilities_nah, C.MAX_NAH_SUPPLY) ?? 0n,
                    leafCount: Number((st.por_proof && st.por_proof.por_leaf_count) || 0),
                    porSeq: Number(stateSeq)
                };
            } else if (infoSeq <= stateSeq) {
                infoPorCheck = await C.verifyPorRootEnvelope(
                    info.por_root,
                    info.station_pubkey_hex,
                    info.vault_address,
                    urlBind.bindUrl,
                    info.server_unix_time,
                    reqStartMs
                );
                leafPorCheck = await C.verifyPorMerkleSumProof(
                    st.por_proof,
                    addr,
                    st.station_pubkey_hex,
                    st.vault_address,
                    balBig,
                    urlBind.bindUrl,
                    st.server_unix_time,
                    reqStartMs
                );
            } else {
                leafPorCheck = await C.verifyPorMerkleSumProof(
                    st.por_proof,
                    addr,
                    st.station_pubkey_hex,
                    st.vault_address,
                    balBig,
                    urlBind.bindUrl,
                    st.server_unix_time,
                    reqStartMs
                );
                infoPorCheck = await C.verifyPorRootEnvelope(
                    info.por_root,
                    info.station_pubkey_hex,
                    info.vault_address,
                    urlBind.bindUrl,
                    info.server_unix_time,
                    reqStartMs
                );
            }

            const reqLiabBig = leafPorCheck.ok
                ? leafPorCheck.totalLiabilitiesNah
                : (infoPorCheck.ok ? infoPorCheck.totalLiabilitiesNah : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n));
            const l1Status = await getVerifiedVaultL1Status(info.vault_address, reqLiabBig, forceL1Refresh);

            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return;

            pocketStationInfo = info;
            pocketInfoPorCheck = infoPorCheck;
            pocketUrlBinding = urlBind;
            pocketVaultL1Status = l1Status;
            walletStateSnap = st;
            lastPorCheck = leafPorCheck;
            pocketServerOffsetSec = computeClockOffset(st.server_unix_time);

            const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            if (urlBind.ok && infoPorCheck.ok && leafPorCheck.ok && l1Status.coversLiabilities && reportedVaultBig >= reqLiabBig && Boolean(info.proof_of_reserves_solvent)) {
                rememberVerifiedShop(stUrl);
            }

            applyStationHudUI(info, infoPorCheck.ok ? infoPorCheck : leafPorCheck, l1Status, urlBind);

            const balEl = byId("pocket-nah-bal");
            const subEl = byId("pocket-bounds-sub");
            if (balEl) balEl.textContent = C.formatNahInt(balBig);
            if (subEl) {
                const cd = Math.max(Number(st.cooldown_remaining_sec || 0), Number(st.withdraw_cooldown_remaining_sec || 0));
                subEl.textContent = cd > 0
                    ? `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} • Cooldown: ${cd}s`
                    : `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} • Step #${(st.pocket_sync && st.pocket_sync.next_auth_nonce) || 1}`;
            }

            renderPorVerificationStatus(leafPorCheck, infoPorCheck, l1Status, urlBind, st.por_proof);
            renderPendingActivity(st.pending_deposits || [], st.pending_withdrawals || []);
            await renderVerifiedTransferHistory(st.recent_transfers || [], st.station_pubkey_hex, addr);
        } catch (err) {
            if (mySeq === pocketSyncSeq && isUnlockedFor(addr)) {
                showPocketNotice("⚠️ Sync error: " + esc(err.message || "Could not load Pocket state"), true);
            }
        }
    }

    function renderPorVerificationStatus(porCheck, infoPorCheck, l1Status, urlBind, rawProof) {
        const C = core();
        const badge = byId("pocket-por-badge");
        const box = byId("pocket-por-box");
        if (!badge) return;

        const reportedVaultBig = C.parseNonNegBigInt((pocketStationInfo && pocketStationInfo.vault_nahs) ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const liabTotalBig = (porCheck && porCheck.totalLiabilitiesNah !== undefined)
            ? porCheck.totalLiabilitiesNah
            : (C.parseNonNegBigInt((rawProof && rawProof.por_total_liabilities_nah) ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);

        const l1Ok = l1Status ? Boolean(l1Status.coversLiabilities) : true;
        const infoOk = infoPorCheck ? Boolean(infoPorCheck.ok) : true;
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const backedOk = Boolean(urlOk && porCheck && porCheck.ok && infoOk && reportedVaultBig >= liabTotalBig && Boolean(pocketStationInfo && pocketStationInfo.proof_of_reserves_solvent) && l1Ok);

        badge.className = "pill-badge " + (backedOk ? "pill-green" : "pill-amber");
        badge.textContent = backedOk
            ? (l1Status && l1Status.reachable ? "🛡️ 1-FOR-1 BITCOIN PROOF: VERIFIED" : "✓ SCHNORR PROOF OK (TAP FOR DETAILS)")
            : "⚠️ RESERVE PROOF: TAP TO INSPECT";

        if (box) {
            const rootHex = (rawProof && rawProof.por_root_hex) || "";
            const vAddr = (rawProof && rawProof.vault_address) || (pocketStationInfo && pocketStationInfo.vault_address) || "";
            const l1Line = (l1Status && l1Status.reachable && l1Status.confirmedVaultNah !== null)
                ? `<div>• Direct Bitcoin L1 Vault Check: <strong style="color:#34d399;">${C.formatNahInt(l1Status.confirmedVaultNah)} confirmed</strong>${l1Status.netPendingNah !== 0n ? ` (mempool net: ${l1Status.netPendingNah > 0n ? "+" : "-"}${C.formatNahInt(l1Status.netPendingNah < 0n ? -l1Status.netPendingNah : l1Status.netPendingNah)})` : ""}</div>`
                : `<div>• Direct Bitcoin L1 Vault Check: <span style="color:#f4a261;">Explorer offline — Station Reported ${C.formatNahInt(reportedVaultBig)}</span></div>`;

            const urlLine = (urlBind && urlBind.privateUnbound)
                ? `<div>• URL Binding: <span style="color:#f4a261;">Private / Unbound URL (Vault key verified)</span></div>`
                : `<div>• URL Binding: <strong style="color:${urlOk ? "#34d399" : "#fda4af"};">${urlOk ? "Verified (" + esc(activePocketStationUrl) + ")" : esc(urlBind.reason)}</strong></div>`;

            const reasonText = !urlOk
                ? urlBind.reason
                : (!porCheck.ok
                    ? porCheck.reason
                    : (!infoOk ? infoPorCheck.reason : (!l1Ok && l1Status ? l1Status.reason : (backedOk ? "256-Bit Sparse Merkle-Sum & L1 Vault Ownership Verified" : (pocketStationInfo && pocketStationInfo.status_note) || "Reserve deficit detected"))));

            box.innerHTML = `
                <div style="color:${backedOk ? "#34d399" : "#fda4af"}; font-weight:800; margin-bottom:5px;">
                    ${backedOk ? "✓ " : "⚠️ "}${esc(reasonText)}
                </div>
                <div>• Your Included Pocket Balance: <strong style="color:#00f0ff;">${C.formatNahInt((porCheck && porCheck.liabilityNah) || 0n)}</strong></div>
                <div>• Total Owed to All Shoppers: <strong>${C.formatNahInt(liabTotalBig)}</strong> (${Number((porCheck && porCheck.leafCount) || 0).toLocaleString("en-US")} active Pockets)</div>
                ${l1Line}
                ${urlLine}
                <div>• Shop Vault L1 Address: <a href="https://mempool.space/address/${esc(vAddr)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">${esc(vAddr)} ↗</a></div>
                <div>• Merkle-Sum Root (#${Number((porCheck && porCheck.porSeq) || 1)}): <span style="color:#94a3b8;">${esc(rootHex)}</span></div>
            `;
        }
    }

    function renderPendingActivity(deps, wds) {
        const C = core();
        const box = byId("pocket-pending-box");
        if (!box) return;
        if (!deps.length && !wds.length) {
            box.style.display = "none";
            box.innerHTML = "";
            return;
        }
        box.style.display = "block";
        const depHtml = deps.map(d => `
            <div style="padding:9px; margin-bottom:7px; background:#f8fbff; border:1.5px dashed #10b981; border-radius:9px; font-size:11.5px;">
                <div style="display:flex; justify-content:space-between; font-weight:800;">
                    <span style="color:#059669;">⏳ L1 DEPOSIT CONFIRMING (3 CONFS)</span>
                    <span style="color:#05224d;">+${C.formatNahInt(d.amount_nah)}</span>
                </div>
                <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                    Outpoint: <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(d.txid || "").slice(0, 10))}...:${Number(d.vout || 0)} ↗</a>
                </div>
            </div>
        `).join("");

        const wdHtml = wds.map(w => {
            const isPrep = w.status === "PREPARED";
            const cancelBtn = isPrep
                ? `<button type="button" data-cancel-wid="${esc(w.withdrawal_id)}" class="btn-coral" style="width:auto; padding:5px 10px; font-size:10px; margin-top:6px;">✕ CANCEL PREPARED LOCK</button>`
                : "";
            return `
                <div style="padding:9px; margin-bottom:7px; background:#f8fbff; border:1.5px dashed #0b4594; border-radius:9px; font-size:11.5px;">
                    <div style="display:flex; justify-content:space-between; font-weight:800;">
                        <span style="color:#0b4594;">⏳ L1 WITHDRAWAL (${esc(w.status)})</span>
                        <span style="color:#be123c;">-${C.formatNahInt(w.amount_nah)}</span>
                    </div>
                    <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                        To: ${C.shortAddress(w.recipient_address)} • Tx: <a href="https://mempool.space/tx/${esc(w.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(w.txid || "").slice(0, 12))}... ↗</a>
                    </div>
                    ${cancelBtn}
                </div>
            `;
        }).join("");

        box.innerHTML = `<div class="sub-heading" style="margin-bottom:6px;">⏳ IN-FLIGHT BITCOIN L1 ACTIVITY</div>${depHtml}${wdHtml}`;
        box.querySelectorAll("button[data-cancel-wid]").forEach(btn => {
            btn.onclick = () => cancelPreparedWithdrawal(btn.getAttribute("data-cancel-wid"), btn);
        });
    }

    async function cancelPreparedWithdrawal(wid, btnEl) {
        if (!wid || !unlockedAccount || !pocketStationInfo) return;
        const C = core();
        try {
            if (btnEl) { btnEl.disabled = true; btnEl.textContent = "CANCELLING..."; }
            const auth = await C.buildSignedStationAuth({
                stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                action: "withdraw_cancel",
                parts: [wid],
                serverTimeOffsetSec: pocketServerOffsetSec,
                expectedAddress: unlockedAccount.address
            });
            const resp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/cancel", {
                withdrawal_id: wid,
                ...auth
            });
            applyImmediatePocketSync(resp);
            await refreshPocketState(false);
        } catch (err) {
            showPocketNotice("⚠️ " + esc(err.message || "Could not cancel withdrawal"), true);
            if (btnEl) { btnEl.disabled = false; btnEl.textContent = "✕ CANCEL PREPARED LOCK"; }
        }
    }

    async function renderVerifiedTransferHistory(txs, stationPubkeyHex, myAddress) {
        const C = core();
        const listEl = byId("pocket-history-list");
        if (!listEl) return;
        if (!txs.length) {
            listEl.innerHTML = "No Pocket transfers yet on this Station.";
            return;
        }
        const rows = [];
        for (const tx of txs.slice(0, 20)) {
            const sigOk = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            const isDeposit = tx.rail === "POCKET_DEPOSIT";
            const isIncoming = isDeposit || (String(tx.recipient_address || "").toLowerCase() === myAddress && String(tx.sender_address || "").toLowerCase() !== myAddress);
            const sign = isIncoming ? "+" : "-";
            const col = isIncoming ? "#059669" : "#be123c";
            const peer = isIncoming ? tx.sender_address : tx.recipient_address;
            const opFeeBig = C.parseNonNegBigInt(tx.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const feeNote = opFeeBig > 0n ? ` (fee: ${C.formatNahInt(opFeeBig)})` : "";
            const matchCode = C.formatReceiptMatchCode(tx.transfer_id);
            rows.push(`
                <div style="padding:8px 0; border-bottom:1px solid #e2e8f0; font-size:11.5px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; font-weight:800;">
                        <span style="color:#05224d;">${esc(tx.rail)} <span style="font-family:var(--font-mono); color:#0b4594; background:#eef5ff; border:1px solid #bfd6f6; border-radius:4px; padding:0 5px; font-size:10px;">${esc(matchCode)}</span> ${sigOk ? '<span style="color:#059669;">✓</span>' : '<span style="color:#be123c;">⚠️</span>'}</span>
                        <span style="font-family:var(--font-mono); color:${col};">${sign}${C.formatNahInt(tx.amount_nah)}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; color:#64748b; font-size:10.5px; margin-top:2px;">
                        <span>${isDeposit ? "L1 Vault Deposit" : (isIncoming ? "From: " : "To: ") + C.shortAddress(peer)}${esc(feeNote)}</span>
                        <span>${esc(formatLocalTime(tx.created_at))}</span>
                    </div>
                </div>
            `);
        }
        listEl.innerHTML = rows.join("");
    }

    // --- 5. POCKET ACTION DRAWERS (SCAN / SEND / RECEIVE QR / TOP UP / WITHDRAW) ---
    function closePocketDrawer() {
        stopCameraStream();
        sendQuoteSeq++;
        withdrawQuoteSeq++;
        activeDrawerMode = "";
        const box = byId("pocket-drawer-box");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function openDrawerShell(mode, titleText, forceOpen = false) {
        stopCameraStream();
        const box = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === mode && box && box.style.display === "block") {
            closePocketDrawer();
            return null;
        }
        activeDrawerMode = mode;
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1.5px solid #dbeafe; padding-bottom:7px; margin-bottom:10px;">
                <span class="sub-heading" style="margin:0;">${esc(titleText)}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream" style="width:auto; padding:3px 9px; font-size:11px;">✕</button>
            </div>
            <div id="pocket-drawer-body"></div>
        `;
        const closeBtn = byId("btn-close-pocket-drawer");
        if (closeBtn) closeBtn.onclick = closePocketDrawer;
        return byId("pocket-drawer-body");
    }

    function routeDecodedUriOrSend(rawVal) {
        const C = core();
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = C.decodeNahPaymentUri(val, activePocketStationUrl, true);
            if (isL1RailPreference(dec.preferred_rail)) {
                const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true);
                return;
            }
            openSendDrawer(dec.nah_uri, true);
            return;
        } catch (e) {}
        openSendDrawer(val, true);
    }

    // --- DRAWER A: CAMERA QR SCANNER + PASTE ---
    function stopCameraStream() {
        if (scanLoopTimer) {
            clearTimeout(scanLoopTimer);
            scanLoopTimer = null;
        }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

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
        touchActivity();
        const body = openDrawerShell("scan", "📷 SCAN SHOP QR");
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        body.innerHTML = `
            ${hasDetector ? `
                <div id="scan-video-wrap" style="background:#050a14; border:2px solid #00f0ff; border-radius:13px; overflow:hidden; margin-bottom:9px; position:relative;">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:11.5px; font-weight:700; color:#059669; text-align:center; margin-bottom:9px;">
                    📷 Point camera at shop payment QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 <strong>iPhone Camera Tip:</strong> Scan the shop's <strong>🌐 Camera Link QR</strong> directly from your phone's Camera app to open it automatically, or paste any <span class="inline-code">nah:</span> link below.
                </div>
            `}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste QR link, nah:... or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-scan-paste" class="btn-cream" style="width:auto; padding:0 12px; white-space:nowrap;">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ REVIEW PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const go = (rawVal) => {
            const val = String(rawVal || (inp && inp.value) || "").trim();
            if (!val) return;
            try {
                const dec = core().decodeNahPaymentUri(val, activePocketStationUrl, true);
                stopCameraStream();
                routeDecodedUriOrSend(dec.nah_uri);
            } catch (err) {
                showPocketNotice("⚠️ " + esc(err.message), true);
            }
        };

        const pasteBtn = byId("btn-scan-paste");
        if (pasteBtn) {
            pasteBtn.onclick = async () => {
                if (navigator.clipboard && navigator.clipboard.readText) {
                    try {
                        const clip = (await navigator.clipboard.readText()).trim();
                        if (clip && inp) {
                            inp.value = clip;
                            go(clip);
                            return;
                        }
                    } catch (e) {}
                }
                if (inp) inp.focus();
            };
        }
        const contBtn = byId("btn-scan-continue");
        if (contBtn) contBtn.onclick = () => go();
        bindEnterKey(inp, () => go());

        if (hasDetector) {
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: "environment" } },
                    audio: false
                });
                if (activeDrawerMode !== "scan") {
                    stream.getTracks().forEach(t => t.stop());
                    return;
                }
                activeMediaStream = stream;
                const videoEl = byId("scan-video-el");
                if (videoEl) {
                    videoEl.srcObject = stream;
                    await videoEl.play().catch(() => {});
                }
                const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
                const tick = async () => {
                    if (activeDrawerMode !== "scan" || !activeMediaStream || !videoEl) return;
                    try {
                        if (videoEl.readyState >= 2) {
                            const hits = await detector.detect(videoEl);
                            if (hits && hits.length > 0 && hits[0].rawValue) {
                                go(hits[0].rawValue);
                                return;
                            }
                        }
                    } catch (e) {}
                    scanLoopTimer = setTimeout(tick, 140);
                };
                tick();
            } catch (err) {
                const stEl = byId("scan-cam-status");
                if (stEl) {
                    stEl.style.color = "#be123c";
                    stEl.textContent = "Camera permission declined — paste QR link below.";
                }
            }
        }
    }

    // --- DRAWER B: PAY / SEND PURE NAH (FAIL-CLOSED SAFETY GATE + UNIVERSAL LINK PASTE) ---
    async function openSendDrawer(prefillRaw = "", forceOpen = false) {
        touchActivity();
        const C = core();
        const isToggleClose = !forceOpen && !prefillRaw && activeDrawerMode === "send" && byId("pocket-drawer-box") && byId("pocket-drawer-box").style.display === "block";
        if (isToggleClose) {
            closePocketDrawer();
            return;
        }
        if (!pocketStationInfo && navigator.onLine) {
            await connectPocketStation(activePocketStationUrl, false, false);
        }

        const body = openDrawerShell("send", "⚡ PAY / SEND PURE nah", Boolean(forceOpen || prefillRaw));
        if (!body) return;

        let initAddr = "";
        let initAmt = "";
        let initMemo = "";
        let initRemoteStation = "";
        let boundUriAddr = "";

        if (prefillRaw) {
            try {
                const dec = C.decodeNahPaymentUri(prefillRaw, activePocketStationUrl, true);
                if (isL1RailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true);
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

        const minTapBig = getPolicyBound(pocketStationInfo, "min_transfer_nah", 1n);

        body.innerHTML = `
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT bc1p ADDRESS OR PAYMENT QR LINK</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste QR link, nah:... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-send-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px; white-space:nowrap;">MAX</button>
            </div>
            <div id="send-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah (MIN ${C.formatNahInt(minTapBig)})</div>
            <input type="text" inputmode="numeric" maxlength="21" id="send-amt-input" class="sovereign-input" value="${esc(initAmt)}" placeholder="e.g. 250,000" style="font-family:var(--font-mono); font-size:17px; font-weight:800; text-align:right; margin-bottom:9px;">

            <div id="send-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:600; line-height:1.5;">
                Enter recipient and whole-number <strong>nah</strong> amount to quote fee.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ⚡ CONFIRM &amp; PAY nah
            </button>
            <div id="send-result-box" style="display:none; margin-top:9px;"></div>
        `;

        let activeDestStation = initRemoteStation;
        let activeMemo = initMemo;
        let latestQuote = null;

        const recipInp = byId("send-recip-input");
        const amtInp = byId("send-amt-input");
        const badgeEl = byId("send-recip-badge");
        const crossEl = byId("send-cross-station-box");
        const quoteEl = byId("send-quote-box");
        const sendBtn = byId("btn-exec-pocket-send");
        const resBox = byId("send-result-box");

        const resetPostTxBanner = () => {
            if (resBox && resBox.style.display !== "none") {
                resBox.style.display = "none";
                resBox.innerHTML = "";
            }
            if (sendBtn) sendBtn.textContent = "⚡ CONFIRM & PAY nah";
        };

        const parseRecipientField = () => {
            const raw = String(recipInp.value || "").trim();
            const unwrapped = C.unwrapNahPaymentInput(raw);
            if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
                const dec = C.decodeNahPaymentUri(unwrapped, activePocketStationUrl, true);
                if (isL1RailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : amtInp.value;
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true);
                    return "__ROUTED_L1__";
                }
                recipInp.value = dec.recipient_address;
                boundUriAddr = dec.recipient_address;
                if (dec.amount_nah_big > 0n) {
                    amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                }
                activeMemo = dec.memo || "";
                activeDestStation = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
            }
            const cleanAddr = String(recipInp.value || "").trim().toLowerCase();
            if (boundUriAddr && cleanAddr !== boundUriAddr) {
                boundUriAddr = "";
                activeDestStation = "";
                activeMemo = "";
            }
            return cleanAddr;
        };

        const triggerQuote = (clearBanner = false) => {
            if (clearBanner) resetPostTxBanner();
            const myQuoteSeq = ++sendQuoteSeq;
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;

            let cleanR = "";
            try {
                cleanR = parseRecipientField();
                if (cleanR === "__ROUTED_L1__") return;
            } catch (err) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR)) {
                    const isColdReg = pocketStationInfo && cleanR === String(pocketStationInfo.cold_address || "").toLowerCase();
                    const memoLine = activeMemo ? `<div style="color:#059669; font-family:var(--font-ui); margin-top:3px;">📝 Order Note: ${esc(activeMemo)}</div>` : "";
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${isColdReg ? "🏪 Shop Cold Register: " : "✓ Recipient Checksum: "}${C.formatAddressHighlight(cleanR)}${memoLine}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== activePocketStationUrl) {
                    const gateForCross = getPocketStationGate();
                    const l1CrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-l1" class="btn-dark" style="padding:8px; font-size:10.5px;">⛓️ 1-HOP BITCOIN L1</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box" style="margin:0;">
                            🌐 This QR belongs to Shop Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${l1CrossBtn ? "cta-grid-2" : ""}" style="margin-top:7px;">
                                <button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:8px; font-size:10.5px;">🔄 SWITCH TO THIS SHOP</button>
                                ${l1CrossBtn}
                            </div>
                        </div>
                    `;
                    const swBtn = byId("btn-switch-to-qr-station");
                    if (swBtn) {
                        swBtn.onclick = async () => {
                            const targetSt = activeDestStation;
                            const keepRecip = cleanR;
                            const keepAmt = amtInp.value;
                            const keepMemo = activeMemo;
                            const ok = await connectPocketStation(targetSt, false, false);
                            if (ok) {
                                openSendDrawer(C.encodeNahPaymentUri({
                                    recipientAddress: keepRecip,
                                    amountNah: C.parseStrictNahAmount(keepAmt) || 0n,
                                    stationUrl: targetSt,
                                    memo: keepMemo
                                }), true);
                            }
                        };
                    }
                    const l1Btn = byId("btn-pay-cross-l1");
                    if (l1Btn) {
                        l1Btn.onclick = () => {
                            openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true);
                        };
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH TO THIS SHOP</strong> (if you hold a Pocket there)${l1CrossBtn ? " or <strong>1-HOP BITCOIN L1</strong> (to pay their Cold Wallet directly on Bitcoin)" : ""}.`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const gate = getPocketStationGate();
            if (!gate.allowSend) {
                const l1ExitBtn = gate.allowWithdraw
                    ? `<div style="margin-top:7px;"><button type="button" class="btn-cream" data-open-withdraw="1" style="width:auto; padding:6px 11px; font-size:10.5px;">📤 WITHDRAW TO BITCOIN L1</button></div>`
                    : "";
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Local Pocket Transfers Paused:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}${l1ExitBtn}`;
                }
                return;
            }

            if (unlockedAccount && cleanR === unlockedAccount.address) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Recipient matches your own Pocket address — enter another Pocket or shop Cold Wallet address.</span>`;
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Enter a valid <span class='inline-code'>bc1p</span> recipient and whole-number <strong>nah</strong> amount.";
                return;
            }

            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: "POCKET_TO_POCKET",
                        sender_address: unlockedAccount ? unlockedAccount.address : "",
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;

                    const qAmtBig = C.parseNonNegBigInt(q.amount_nah, C.MAX_NAH_SUPPLY) ?? amtBig;
                    const feeBig = C.parseNonNegBigInt(q.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const totBig = C.parseNonNegBigInt(q.total_debit_nah ?? (qAmtBig + feeBig), C.MAX_NAH_SUPPLY) ?? (qAmtBig + feeBig);

                    const curBal = resolveQuotedPocketBalance(q);
                    const enough = curBal >= totBig;
                    const rem = enough ? (curBal - totBig) : 0n;
                    const minFl = getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n);
                    const floorErr = enough && rem > 0n && rem < minFl;

                    latestQuote = { raw: q, qAmtBig, feeBig, totBig };

                    let warnLine = "";
                    if (!q.recipient_eligible) {
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ ${esc(q.recipient_note || "Recipient cannot accept this transfer size.")}</div>`;
                    } else if (!enough) {
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                    } else if (floorErr) {
                        warnLine = formatPocketFloorWarning(rem, minFl);
                    }

                    quoteEl.innerHTML = `
                        <div style="display:flex; justify-content:space-between;"><span>• Rail:</span><strong style="color:#059669;">${q.direct_to_cold_register ? "KEYLESS SHOP REGISTER (&lt; 0.1s)" : "LOCAL POCKET TRANSFER (&lt; 0.1s)"}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Amount:</span><strong>${C.formatNahInt(qAmtBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Shop Tap Fee:</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong style="color:#05224d;">${C.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;
                    if (sendBtn) sendBtn.disabled = !(getPocketStationGate().allowSend && q.recipient_eligible && enough && !floorErr);
                } catch (err) {
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 170);
        };

        recipInp.oninput = () => { touchActivity(); triggerQuote(true); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); triggerQuote(true); };

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = () => {
                touchActivity();
                const mx = C.parseNonNegBigInt(
                    (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds && latestQuote.raw.pocket_bounds.max_spendable_send_nah) ??
                    (walletStateSnap && walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah),
                    C.MAX_NAH_SUPPLY
                ) ?? 0n;
                if (mx > 0n) {
                    amtInp.value = mx.toLocaleString("en-US");
                    triggerQuote(true);
                }
            };
        }

        sendBtn.onclick = async () => {
            if (!latestQuote || !unlockedAccount || !pocketStationInfo) return;
            touchActivity();
            const gate = getPocketStationGate();
            if (!gate.allowSend) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = renderErrorNoticeHtml(gate.reason);
                }
                sendBtn.disabled = true;
                return;
            }

            const senderAddr = unlockedAccount.address;
            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = latestQuote.qAmtBig;
            const feeBig = latestQuote.feeBig;
            const nonce = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.next_auth_nonce) || 1);

            try {
                sendBtn.disabled = true;
                sendBtn.textContent = "🔐 SIGNING IN ~3MS RAM...";
                const auth = await C.buildSignedStationAuth({
                    stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                    action: "pocket_send",
                    parts: [senderAddr, cleanR, amtBig.toString(), feeBig.toString(), String(nonce)],
                    serverTimeOffsetSec: pocketServerOffsetSec,
                    expectedAddress: senderAddr
                });
                const resp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/send", {
                    sender_address: senderAddr,
                    recipient_address: cleanR,
                    amount_nah: C.toJsonSafeInt(amtBig),
                    signed_fee_nah: C.toJsonSafeInt(feeBig),
                    auth_nonce: nonce,
                    ...auth
                });
                applyImmediatePocketSync(resp);
                if (!isUnlockedFor(senderAddr)) return;

                const rcptOk = await C.verifyPaymentReceipt(resp.receipt, pocketStationInfo.station_pubkey_hex);
                const matchCode = C.formatReceiptMatchCode(resp.receipt && resp.receipt.transfer_id);
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#10b981; text-align:center;">
                            <div style="color:#34d399; font-family:var(--font-brand); font-weight:800; font-size:14px; margin-bottom:5px;">
                                ✅ PAID ${C.formatNahInt(amtBig)}
                            </div>
                            <div style="margin-bottom:6px;">
                                <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                            </div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all; line-height:1.48;">
                                ${rcptOk ? "✓ BIP-340 Schnorr Receipt Verified" : "⚠️ Receipt signature check warning"}<br>
                                Remaining Pocket: <strong style="color:#00f0ff;">${C.formatNahInt(resp.sender_balance_nah)}</strong>
                            </div>
                        </div>
                    `;
                }
                sendBtn.textContent = "✓ PAYMENT CONFIRMED";
                await refreshPocketState(false);
            } catch (err) {
                if (!isUnlockedFor(senderAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = renderErrorNoticeHtml(err.message);
                }
                sendBtn.disabled = false;
                sendBtn.textContent = "⚡ CONFIRM & PAY nah";
                await refreshPocketState(false);
            }
        };

        triggerQuote(false);
    }

    // --- DRAWER C: MY RECEIVE QR (CAMERA LINK QR DEFAULT + RAW NAH: TOGGLE) ---
    function openReceiveQrDrawer() {
        touchActivity();
        if (!unlockedAccount) return;
        const C = core();
        const body = openDrawerShell("recv", "📲 MY POCKET RECEIVE QR");
        if (!body) return;

        const floorBig = C.parseNonNegBigInt(
            (pocketStationInfo && pocketStationInfo.effective_new_pocket_floor_nah) ?? getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n),
            C.MAX_NAH_SUPPLY
        ) ?? 1n;
        const curBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;

        body.innerHTML = `
            ${curBal === 0n ? `<div style="font-size:11.5px; font-weight:600; color:#0b4594; margin-bottom:8px;">New Pocket opening minimum on this Station: <strong>${C.formatNahInt(floorBig)}</strong>.</div>` : ""}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="21" id="recv-amt-input" class="sovereign-input" placeholder="Optional nah amount" style="flex:1; text-align:right;">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note" style="flex:1;">
            </div>
            <div style="text-align:center;">
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 CAMERA LINK QR</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ RAW nah: QR</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10.5px; text-align:left;"></div>
                <button type="button" id="btn-copy-recv-uri" class="btn-primary">📋 COPY RECEIVE QR LINK</button>
            </div>
        `;

        let curDisplayedUri = "";
        const btnWeb = byId("btn-recv-mode-web");
        const btnRaw = byId("btn-recv-mode-raw");

        const render = () => {
            if (!unlockedAccount) return;
            const rawA = (byId("recv-amt-input") || {}).value || "";
            const rawM = (byId("recv-memo-input") || {}).value || "";
            const amtBig = C.parseStrictNahAmount(rawA);
            const rawNahUri = C.encodeNahPaymentUri({
                recipientAddress: unlockedAccount.address,
                amountNah: amtBig ? amtBig : 0n,
                stationUrl: activePocketStationUrl,
                memo: rawM
            });
            curDisplayedUri = recvQrFormat === "web" ? C.encodeNahWebQrUrl(rawNahUri) : rawNahUri;
            if (btnWeb) btnWeb.classList.toggle("active", recvQrFormat === "web");
            if (btnRaw) btnRaw.classList.toggle("active", recvQrFormat === "raw");
            renderSafeQrSvg(byId("recv-qr-slot"), curDisplayedUri);
            const uBox = byId("recv-uri-box");
            if (uBox) uBox.textContent = curDisplayedUri;
        };

        if (btnWeb) btnWeb.onclick = () => { recvQrFormat = "web"; render(); };
        if (btnRaw) btnRaw.onclick = () => { recvQrFormat = "raw"; render(); };
        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");
        if (aInp) aInp.oninput = () => { formatInputDigitsAsNah(aInp); render(); };
        if (mInp) mInp.oninput = render;
        const cpBtn = byId("btn-copy-recv-uri");
        if (cpBtn) cpBtn.onclick = () => copyTextWithFeedback(curDisplayedUri, cpBtn, "✓ LINK COPIED!");
        render();
    }

    // --- DRAWER D: TOP UP POCKET FROM BITCOIN L1 (FAIL-CLOSED GATE + 3-CONF COUNTER TIP) ---
    async function openDepositDrawer() {
        touchActivity();
        if (!unlockedAccount) return;
        const drawerBox = byId("pocket-drawer-box");
        if (activeDrawerMode === "deposit" && drawerBox && drawerBox.style.display === "block") {
            closePocketDrawer();
            return;
        }
        if (!(await ensurePocketStationReady("deposit")) || !pocketStationInfo) return;

        const C = core();
        const myAddr = unlockedAccount.address;
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN L1", true);
        if (!body) return;

        body.innerHTML = `<div style="font-size:12px; font-weight:600; text-align:center; padding:12px;">Cross-verifying 3-confirmation L1 coins across Bitcoin &amp; nah-core indexers...</div>`;

        try {
            const coins = await C.fetchCrossVerifiedL1Coins(myAddr, activePocketStationUrl);
            if (activeDrawerMode !== "deposit" || !isUnlockedFor(myAddr)) return;

            let availNahCoins = (coins.nah_coins || []).slice();
            let availDepFeeCoins = (coins.deposit_btc_fee_coins || coins.btc_fee_coins || []).slice();
            const confCoins = coins.confirming_coins || [];
            const lockedCnt = Number(coins.locked_nah_coins_count || 0);
            const lockedTot = coins.locked_nah_total || 0n;

            const defRate = Number((pocketStationInfo.feerates_sat_vb && pocketStationInfo.feerates_sat_vb.half_hour_sat_vb) || 1.5);
            let curBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
            let pendingDepSum = ((walletStateSnap && walletStateSnap.pending_deposits) || []).reduce(
                (acc, d) => acc + (C.parseNonNegBigInt(d && d.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n),
                0n
            );
            const maxPocketBig = getPolicyBound(pocketStationInfo, "max_pocket_nahs", C.MAX_NAH_SUPPLY);

            const sumAvailNah = () => availNahCoins.reduce((acc, c) => acc + (C.parseNonNegBigInt(c.nah ?? c.nah_amount, C.MAX_NAH_SUPPLY) ?? 0n), 0n);
            const sumAvailSats = () => availDepFeeCoins.reduce((acc, c) => acc + (C.parseNonNegBigInt(c.sats ?? c.sats_value, C.MAX_SATS_SUPPLY) ?? 0n), 0n);
            const calcAvailCap = () => maxPocketBig > (curBal + pendingDepSum) ? (maxPocketBig - curBal - pendingDepSum) : 0n;

            const initNah = sumAvailNah();
            const initCap = calcAvailCap();
            const initDepBig = initNah > initCap && initCap > 0n ? initCap : initNah;

            body.innerHTML = `
                <div style="font-size:11px; font-weight:600; color:#334155; background:#fff9ef; border:1px solid #f4a261; border-radius:9px; padding:7px 10px; margin-bottom:9px; line-height:1.45;">
                    💡 <strong>At the shop right now?</strong> You can pay their QR directly on Bitcoin L1 today, and top up this Pocket (3 confirmations) for 0.1s taps next visit.
                </div>
                <div id="dep-l1-summary-card" class="card-dark" style="margin:0 0 10px 0; padding:11px 12px; font-size:11px; line-height:1.52;"></div>
                <div class="sub-heading" style="margin-bottom:4px;">DEPOSIT AMOUNT IN WHOLE-NUMBER nah</div>
                <div style="display:flex; gap:6px; margin-bottom:8px;">
                    <input type="text" inputmode="numeric" maxlength="21" id="dep-amt-input" class="sovereign-input" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nah amount" style="flex:1; font-family:var(--font-mono); font-size:15px; font-weight:800; text-align:right;">
                    <button type="button" id="btn-dep-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:11.5px; font-weight:700;">
                    <span>Bitcoin Miner Feerate (sat/vB):</span>
                    <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:88px; text-align:right; padding:7px;">
                </div>
                <div id="dep-preview-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:600; line-height:1.5;"></div>
                <button type="button" id="btn-exec-deposit" class="btn-green" disabled>📥 SIGN &amp; SUBMIT L1 DEPOSIT</button>
                <div id="dep-result-box" style="display:none; margin-top:9px;"></div>
            `;

            const summaryCard = byId("dep-l1-summary-card");
            const amtInp = byId("dep-amt-input");
            const rateInp = byId("dep-rate-input");
            const prevBox = byId("dep-preview-box");
            const depBtn = byId("btn-exec-deposit");
            const resBox = byId("dep-result-box");

            const renderSummaryCard = () => {
                if (!summaryCard) return;
                summaryCard.innerHTML = `
                    <div>• 2-of-2 Verified L1 <strong>nah</strong> (3+ confs): <strong style="color:#00f0ff;">${C.formatNahInt(sumAvailNah())}</strong> (${availNahCoins.length} coins)</div>
                    <div>• Plain BTC Fee Balance (3+ confs): <strong style="color:#f4a261;">${sumAvailSats().toLocaleString("en-US")} sats</strong> (${availDepFeeCoins.length} coins)</div>
                    ${confCoins.length ? `<div style="color:#fceea7;">• Confirming (&lt; 3 confs): ${confCoins.length} coin(s)</div>` : ""}
                    ${lockedCnt > 0 ? `<div style="color:#fda4af;">• Temporarily Station-Locked (15m TTL): ${lockedCnt} coin(s) (${C.formatNahInt(lockedTot)})</div>` : ""}
                `;
            };

            const resetDepBanner = () => {
                if (resBox && resBox.style.display !== "none") {
                    resBox.style.display = "none";
                    resBox.innerHTML = "";
                }
                if (depBtn) depBtn.textContent = "📥 SIGN & SUBMIT L1 DEPOSIT";
            };

            const updatePreview = (clearBanner = false) => {
                if (clearBanner) resetDepBanner();
                const gate = getPocketStationGate();
                if (!gate.allowDeposit) {
                    prevBox.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Top-Up Blocked:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                    depBtn.disabled = true;
                    return;
                }

                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                if (!amtBig || !Number.isFinite(rate) || rate < 0.1 || rate > 500) {
                    prevBox.innerHTML = `<span style="color:#be123c;">Enter a valid whole-number <strong>nah</strong> amount and sat/vB feerate.</span>`;
                    depBtn.disabled = true;
                    return;
                }

                if (curBal === 0n && pendingDepSum === 0n) {
                    if (pocketStationInfo && pocketStationInfo.effective_new_pocket_floor_nah === null) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ This Station has reached its active Pocket cap — use direct Bitcoin self-custody at nahkahmotors.com.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                    const openFloor = C.parseNonNegBigInt(
                        (pocketStationInfo && pocketStationInfo.effective_new_pocket_floor_nah) ?? getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n),
                        C.MAX_NAH_SUPPLY
                    ) ?? 1n;
                    if (amtBig < openFloor) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ New Pocket opening minimum on this Station is <strong>${C.formatNahInt(openFloor)}</strong>.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                }
                if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                    prevBox.innerHTML = `<span style="color:#be123c;">⚠️ Deposit would exceed this Station's Pocket limit (<strong>${C.formatNahInt(maxPocketBig)}</strong>) — keep larger savings offline at nahkahmotors.com.</span>`;
                    depBtn.disabled = true;
                    return;
                }

                const plan = C.planPocketDepositTx({
                    userAddress: myAddr,
                    vaultAddress: pocketStationInfo.vault_address,
                    amountNah: amtBig,
                    nahCoins: availNahCoins,
                    btcFeeCoins: availDepFeeCoins,
                    feerateSatVb: rate
                });
                if (!plan.ok) {
                    prevBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(plan.reason)}</span>`;
                    depBtn.disabled = true;
                    return;
                }
                prevBox.innerHTML = `
                    <div style="display:flex; justify-content:space-between;"><span>• Credited to Pocket (after 3 confs):</span><strong style="color:#059669;">${C.formatNahInt(plan.wantNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between;"><span>• L1 nah Change Returned:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Bitcoin Miner Fee (${plan.vsize} vB):</span><strong>${plan.feeSats.toLocaleString("en-US")} sats</strong></div>
                `;
                depBtn.disabled = false;
            };

            amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); updatePreview(true); };
            rateInp.oninput = () => { touchActivity(); updatePreview(true); };
            const maxB = byId("btn-dep-max");
            if (maxB) {
                maxB.onclick = () => {
                    touchActivity();
                    const totN = sumAvailNah();
                    const capN = calcAvailCap();
                    const capFit = totN > capN && capN > 0n ? capN : totN;
                    if (capFit > 0n) {
                        amtInp.value = capFit.toLocaleString("en-US");
                        updatePreview(true);
                    }
                };
            }

            depBtn.onclick = async () => {
                if (!isUnlockedFor(myAddr)) return;
                touchActivity();
                const gate = getPocketStationGate();
                if (!gate.allowDeposit) {
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = renderErrorNoticeHtml(gate.reason);
                    }
                    depBtn.disabled = true;
                    return;
                }

                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                try {
                    depBtn.disabled = true;
                    depBtn.textContent = "🔐 SIGNING & BROADCASTING...";
                    const signed = await C.buildSignedPocketDepositTx({
                        userAddress: myAddr,
                        vaultAddress: pocketStationInfo.vault_address,
                        amountNah: amtBig,
                        nahCoins: availNahCoins,
                        btcFeeCoins: availDepFeeCoins,
                        feerateSatVb: rate
                    });
                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "pocket_deposit",
                        parts: [myAddr, `${signed.txid}:${signed.vout}`, signed.amountNahStr],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: myAddr
                    });
                    const depResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/deposit", {
                        depositor_address: myAddr,
                        txid: signed.txid,
                        vout: signed.vout,
                        amount_nah: signed.amountNah,
                        raw_tx_hex: signed.rawHex,
                        ...auth
                    });

                    C.markSessionOutpointsSpent(signed.spentOutpoints);
                    applyImmediatePocketSync(depResp);
                    const spentSet = new Set((signed.spentOutpoints || []).map(s => String(s).toLowerCase()));
                    availNahCoins = availNahCoins.filter(c => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    availDepFeeCoins = availDepFeeCoins.filter(c => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    pendingDepSum += signed.amountNahBig;
                    renderSummaryCard();

                    if (!isUnlockedFor(myAddr)) return;
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = `
                            <div class="card-dark" style="margin:0; border-color:#10b981;">
                                <div style="color:#34d399; font-weight:800; margin-bottom:4px;">✅ L1 DEPOSIT BROADCASTED!</div>
                                <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                    Credits automatically after 3 Bitcoin confirmations.<br>
                                    TxID: <a href="https://mempool.space/tx/${esc(signed.txid)}" target="_blank" rel="noopener noreferrer" style="color:#f4a261; text-decoration:underline;">${esc(signed.txid)} ↗</a>
                                </div>
                            </div>
                        `;
                    }
                    depBtn.textContent = "✓ DEPOSIT SUBMITTED";
                    await refreshPocketState(false);
                } catch (err) {
                    if (!isUnlockedFor(myAddr)) return;
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = renderErrorNoticeHtml(err.message);
                    }
                    depBtn.disabled = false;
                    depBtn.textContent = "📥 SIGN & SUBMIT L1 DEPOSIT";
                }
            };

            renderSummaryCard();
            updatePreview(false);
        } catch (err) {
            if (activeDrawerMode === "deposit") {
                body.innerHTML = renderErrorNoticeHtml(err.message);
            }
        }
    }

    // --- DRAWER E: WITHDRAW TO BITCOIN L1 (ALWAYS OPEN FOR EXITS WHEN URL BINDING IS VALID) ---
    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "", preferredRail = "", forceOpen = false) {
        touchActivity();
        if (!unlockedAccount) return;
        const drawerBox = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === "withdraw" && drawerBox && drawerBox.style.display === "block") {
            closePocketDrawer();
            return;
        }
        if (!(await ensurePocketStationReady("withdraw")) || !pocketStationInfo) return;

        const C = core();
        const myAddr = unlockedAccount.address;
        const body = openDrawerShell("withdraw", prefillDestStation ? "⛓️ 1-HOP CROSS-SHOP BITCOIN L1 PAYOUT" : "📤 WITHDRAW TO BITCOIN L1", true);
        if (!body) return;

        const gate = getPocketStationGate();
        const reserveWarnHtml = (!gate.reserveHealthy && gate.reason)
            ? `<div class="notice-box" style="margin:0 0 9px 0; background:#fff1f2; border-color:#fb7185; color:#be123c; font-size:11px;">⚠️ <strong>Station Reserve Alert:</strong> ${esc(gate.reason)} — Layer 1 exit verification remains active.</div>`
            : "";

        const sponsConfigured = (C.parseNonNegBigInt(pocketStationInfo.fee_schedule && pocketStationInfo.fee_schedule.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n) > 0n;
        const snapBalInit = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
        const minWdBig = getPolicyBound(pocketStationInfo, "min_l1_withdraw_nah", 1n);

        let selectedRail = sponsConfigured ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW";
        const prefUpper = String(preferredRail || "").trim().toUpperCase();
        if (prefUpper === "POCKET_WITHDRAW" || (snapBalInit > 0n && snapBalInit < minWdBig)) {
            selectedRail = "POCKET_WITHDRAW";
        } else if (prefUpper === "SPONSORED_WITHDRAW" && sponsConfigured) {
            selectedRail = "SPONSORED_WITHDRAW";
        }

        let activeQuote = null;
        const amtLabelHint = (snapBalInit > 0n && snapBalInit < minWdBig)
            ? `FULL BALANCE SWEEP (${C.formatNahInt(snapBalInit)})`
            : `MIN ${C.formatNahInt(minWdBig)}`;

        body.innerHTML = `
            ${reserveWarnHtml}
            <div class="cta-grid-2" style="margin-top:0; margin-bottom:9px;">
                <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                    ⛓️ MY BTC FEE COIN
                </button>
                <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                    ⚡ 0-SAT (PAY FEE IN nah)
                </button>
            </div>
            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION BITCOIN L1 ADDRESS (bc1p...)</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="wd-recip-input" class="sovereign-input" value="${esc(prefillRecip || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-wd-self" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px;">SELF</button>
            </div>
            <div id="wd-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah (${esc(amtLabelHint)})</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="21" id="wd-amt-input" class="sovereign-input" value="${esc(prefillAmt)}" placeholder="Enter whole-number nah" style="flex:1; font-family:var(--font-mono); font-size:16px; font-weight:800; text-align:right;">
                <button type="button" id="btn-wd-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
            </div>
            <div id="wd-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:600; line-height:1.5;">
                Enter withdrawal amount to calculate L1 settlement details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                📤 VERIFY &amp; BROADCAST ON BITCOIN L1
            </button>
            <div id="wd-result-box" style="display:none; margin-top:9px;"></div>
        `;

        const btnStd = byId("btn-wd-rail-std");
        const btnSp = byId("btn-wd-rail-spons");
        const recipInp = byId("wd-recip-input");
        const badgeEl = byId("wd-recip-badge");
        const amtInp = byId("wd-amt-input");
        const qBox = byId("wd-quote-box");
        const execBtn = byId("btn-exec-withdraw");
        const resBox = byId("wd-result-box");

        const resetWdBanner = () => {
            if (resBox && resBox.style.display !== "none") {
                resBox.style.display = "none";
                resBox.innerHTML = "";
            }
            if (execBtn) execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN L1";
        };

        const syncRailButtons = () => {
            btnStd.className = selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream";
            btnSp.className = selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
        };

        const setRail = (r) => {
            selectedRail = r;
            syncRailButtons();
            refreshWdQuote(true);
        };
        btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");

        byId("btn-wd-self").onclick = () => {
            recipInp.value = myAddr;
            refreshWdQuote(true);
        };

        const refreshWdQuote = (clearBanner = false) => {
            if (clearBanner) resetWdBanner();
            const myWdSeq = ++withdrawQuoteSeq;
            activeQuote = null;
            execBtn.disabled = true;

            const rawRecipVal = String(recipInp.value || "").trim();
            const unwrapped = C.unwrapNahPaymentInput(rawRecipVal);
            if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== rawRecipVal)) {
                try {
                    const dec = C.decodeNahPaymentUri(unwrapped, activePocketStationUrl, true);
                    recipInp.value = dec.recipient_address;
                    if (dec.amount_nah_big > 0n) {
                        amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                    }
                    if (dec.preferred_rail === "POCKET_WITHDRAW" || (dec.preferred_rail === "SPONSORED_WITHDRAW" && sponsConfigured)) {
                        selectedRail = dec.preferred_rail;
                        syncRailButtons();
                    }
                } catch (e) {}
            }

            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR)) {
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${cleanR === myAddr ? "✓ Your L1 Wallet Checksum: " : "✓ Destination Checksum: "}${C.formatAddressHighlight(cleanR)}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                qBox.innerHTML = "Enter a valid <span class='inline-code'>bc1p</span> destination and whole-number <strong>nah</strong> amount.";
                return;
            }
            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: selectedRail,
                        sender_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig),
                        ...(prefillDestStation ? { dest_station_url: prefillDestStation } : {})
                    });
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;

                    activeQuote = q;
                    const curBal = resolveQuotedPocketBalance(q);
                    const minFl = getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n);

                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const sq = q.sponsored_withdraw || {};
                        if (!sq.available) {
                            qBox.innerHTML = `<span style="color:#be123c;">⚠️ 0-sat sponsored withdrawals are not active on this Station right now — switch to <strong>MY BTC FEE COIN</strong> above.</span>`;
                            return;
                        }
                        const maxWdBig = C.parseNonNegBigInt(sq.max_withdraw_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const maxWdFeeBig = C.parseNonNegBigInt(sq.max_withdraw_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const sponsFeeBig = C.parseNonNegBigInt(sq.sponsored_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const feeNah = (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;
                        const totDebit = amtBig + feeNah;
                        const okBal = curBal >= totDebit;
                        const rem = okBal ? (curBal - totDebit) : 0n;
                        const floorErr = okBal && rem > 0n && rem < minFl;

                        let warnHtml = "";
                        if (!okBal) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                        } else if (floorErr) {
                            warnHtml = formatPocketFloorWarning(rem, minFl);
                        }

                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• L1 Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)}</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• 0-sat Sponsored Fee:</span><strong>${C.formatNahInt(feeNah)}</strong></div>
                            <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong>${C.formatNahInt(totDebit)} (0 BTC needed)</strong></div>
                            ${warnHtml}
                        `;
                        execBtn.disabled = !(okBal && !floorErr);
                    } else {
                        const std = q.standard_withdraw || {};
                        const netSats = Number(std.recommended_fee_sats || 0);
                        const stSats = Number(std.station_fee_sats || 0);
                        const totSats = netSats + stSats;
                        const okBal = curBal >= amtBig;
                        const tooSmallNonSweep = amtBig < minWdBig && amtBig !== curBal;
                        const rem = okBal ? (curBal - amtBig) : 0n;
                        const floorErr = okBal && rem > 0n && rem < minFl;
                        const highFeeNote = totSats > HIGH_L1_FEE_WARN_SATS
                            ? `<div style="color:#b45309; margin-top:4px;">⚠️ High Bitcoin fee notice: Network + exit fee is ${totSats.toLocaleString("en-US")} sats.</div>`
                            : "";

                        let warnHtml = "";
                        if (!okBal) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below withdrawal amount.</div>`;
                        } else if (tooSmallNonSweep) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum withdrawal is ${C.formatNahInt(minWdBig)} (or tap MAX to withdraw your full ${C.formatNahInt(curBal)} balance).</div>`;
                        } else if (floorErr) {
                            warnHtml = formatPocketFloorWarning(rem, minFl);
                        }

                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• L1 Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)} (0 nah fee)</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Bitcoin Miner + Exit Fee:</span><strong>${totSats.toLocaleString("en-US")} sats (from your L1 BTC coin)</strong></div>
                            <div style="font-size:10.5px; color:#64748b; margin-top:4px;">🛡️ Browser verifies Vault L1 nah inputs, pins exact sat outputs &amp; recomputes BIP-341 TapSighash locally.</div>
                            ${highFeeNote}
                            ${warnHtml}
                        `;
                        execBtn.disabled = !(okBal && !tooSmallNonSweep && !floorErr);
                    }
                } catch (err) {
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 170);
        };

        recipInp.oninput = () => { touchActivity(); refreshWdQuote(true); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); refreshWdQuote(true); };

        byId("btn-wd-max").onclick = async () => {
            touchActivity();
            const curBal = C.parseNonNegBigInt(
                (activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs) ??
                (walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs),
                C.MAX_NAH_SUPPLY
            ) ?? 0n;
            if (curBal <= 0n) return;
            if (selectedRail === "POCKET_WITHDRAW") {
                amtInp.value = curBal.toLocaleString("en-US");
                refreshWdQuote(true);
            } else {
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: "SPONSORED_WITHDRAW",
                        sender_address: myAddr
                    });
                    const mx = C.parseNonNegBigInt(q.sponsored_withdraw && q.sponsored_withdraw.max_withdraw_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    if (mx > 0n) {
                        amtInp.value = mx.toLocaleString("en-US");
                        refreshWdQuote(true);
                    }
                } catch (e) {}
            }
        };

        execBtn.onclick = async () => {
            if (!activeQuote || !isUnlockedFor(myAddr) || !pocketStationInfo) return;
            touchActivity();
            const gateNow = getPocketStationGate();
            if (!gateNow.allowWithdraw) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = renderErrorNoticeHtml(gateNow.reason);
                }
                execBtn.disabled = true;
                return;
            }

            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!amtBig) return;
            const nonce = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.next_auth_nonce) || 1);

            try {
                execBtn.disabled = true;
                execBtn.textContent = "🔐 VERIFYING & SIGNING L1 TX...";

                let finalResp;
                if (selectedRail === "SPONSORED_WITHDRAW") {
                    const sq = activeQuote.sponsored_withdraw || {};
                    const maxWdBig = C.parseNonNegBigInt(sq.max_withdraw_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const maxWdFeeBig = C.parseNonNegBigInt(sq.max_withdraw_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const sponsFeeBig = C.parseNonNegBigInt(sq.sponsored_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const maxFeeBig = (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;

                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "withdraw_spons",
                        parts: [myAddr, cleanR, amtBig.toString(), maxFeeBig.toString(), String(nonce)],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: myAddr
                    });
                    finalResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/sponsored", {
                        user_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig),
                        max_sponsored_fee_nah: C.toJsonSafeInt(maxFeeBig),
                        auth_nonce: nonce,
                        ...auth
                    });
                } else {
                    const coins = await C.fetchCrossVerifiedL1Coins(myAddr, activePocketStationUrl);
                    const std = activeQuote.standard_withdraw || {};
                    const quotedStationFeeSats = Math.max(0, Math.floor(Number(std.station_fee_sats || 0)));
                    const pick = C.selectFeeCoinsForWithdrawal({
                        recommendedFeeSats: std.recommended_fee_sats,
                        stationFeeSats: quotedStationFeeSats,
                        btcFeeCoins: coins.btc_fee_coins || [],
                        feerateSatVb: std.feerate_sat_vb || 1.5
                    });
                    if (!pick.ok) throw new Error(pick.reason);

                    const reqOps = pick.selected.map(c => c.outpoint);
                    const authPrep = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "withdraw_prep",
                        parts: [myAddr, cleanR, amtBig.toString(), String(pick.feeSats), reqOps.join(","), String(nonce)],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: myAddr
                    });
                    const prepResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/prepare", {
                        user_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig),
                        fee_sats: pick.feeSats,
                        user_sat_outpoints: reqOps,
                        auth_nonce: nonce,
                        ...authPrep
                    });

                    let signedConf;
                    try {
                        signedConf = await C.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: myAddr,
                            recipientAddress: cleanR,
                            amountNah: amtBig,
                            selectedFeeCoins: pick.selected,
                            vaultAddress: pocketStationInfo.vault_address,
                            expectedMinerFeeSats: pick.feeSats,
                            expectedStationFeeSats: quotedStationFeeSats
                        });
                    } catch (verifyErr) {
                        await cancelPreparedWithdrawal(prepResp.withdrawal_id, null).catch(() => {});
                        throw verifyErr;
                    }

                    const authConf = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "withdraw_conf",
                        parts: [signedConf.withdrawal_id, signedConf.txid],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: myAddr
                    });
                    finalResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/confirm", {
                        withdrawal_id: signedConf.withdrawal_id,
                        user_sat_sigs_hex: signedConf.user_sat_sigs_hex,
                        ...authConf
                    });
                    C.markSessionOutpointsSpent(signedConf.spent_user_outpoints);
                }

                applyImmediatePocketSync(finalResp);
                if (!isUnlockedFor(myAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#10b981;">
                            <div style="color:#34d399; font-weight:800; margin-bottom:4px;">✅ BITCOIN L1 PAYOUT BROADCASTED!</div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}<br>
                                TxID: <a href="https://mempool.space/tx/${esc(finalResp.txid)}" target="_blank" rel="noopener noreferrer" style="color:#f4a261; text-decoration:underline;">${esc(finalResp.txid)} ↗</a>
                            </div>
                        </div>
                    `;
                }
                execBtn.textContent = "✓ BROADCASTED ON BITCOIN";
                await refreshPocketState(false);
            } catch (err) {
                if (!isUnlockedFor(myAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = renderErrorNoticeHtml(err.message);
                }
                execBtn.disabled = false;
                execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN L1";
                await refreshPocketState(false);
            }
        };

        refreshWdQuote(false);
    }

    // --- 6. TAB 3: KEYLESS MERCHANT REGISTER POS (PRICED + STATIC COUNTER QR + CONTINUOUS REFRESH) ---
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

    function getActivePosQrPayload() {
        if (!posActiveSale) return "";
        return posQrFormat === "web" ? posActiveSale.webUri : posActiveSale.rawUri;
    }

    function renderActivePosQrPayload() {
        const btnWeb = byId("btn-pos-mode-web");
        const btnRaw = byId("btn-pos-mode-raw");
        if (btnWeb) btnWeb.classList.toggle("active", posQrFormat === "web");
        if (btnRaw) btnRaw.classList.toggle("active", posQrFormat === "raw");
        if (!posActiveSale) return;
        const payload = getActivePosQrPayload();
        renderSafeQrSvg(byId("pos-qr-svg-slot"), payload);
        const uriEl = byId("pos-uri-text");
        if (uriEl) uriEl.textContent = payload;
    }

    async function loadMerchantPosStation(rawUrl) {
        const C = core();
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const amtInp = byId("pos-amount-input");
        stopPosPolling();

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
            return false;
        }
        if (posActiveSale && normUrl !== activePosStationUrl) {
            clearPosSale();
        }
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading Station register & verifying 1-for-1 Bitcoin Vault proof...";

        try {
            const reqStartMs = Date.now();
            const info = await fetchJson(`${normUrl}/station/v1/info`);
            const coldAddr = String(info.cold_address || "").trim().toLowerCase();
            if (!C.isValidP2trAddress(coldAddr)) {
                throw new Error("Station has not configured a valid bc1p STATION_COLD_ADDRESS yet.");
            }
            const urlBind = C.inspectStationUrlBinding(normUrl, info.public_url);
            const porRes = urlBind.ok
                ? await C.verifyPorRootEnvelope(
                    info.por_root,
                    info.station_pubkey_hex,
                    info.vault_address,
                    urlBind.bindUrl,
                    info.server_unix_time,
                    reqStartMs
                )
                : { ok: false, reason: urlBind.reason };

            const reqLiab = porRes.ok
                ? porRes.totalLiabilitiesNah
                : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
            const l1Status = await getVerifiedVaultL1Status(info.vault_address, reqLiab, false);

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posColdAddress = coldAddr;
            posLoadedOnce = true;
            try { localStorage.setItem(POS_STATION_KEY, normUrl); } catch (e) {}

            const minTr = getPolicyBound(info, "min_transfer_nah", 1n);
            const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
            if (amtInp) {
                amtInp.placeholder = `e.g. 250,000 (min ${C.formatNahInt(minTr)})`;
            }

            const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const reserveOk = urlBind.ok && porRes.ok && l1Status.coversLiabilities && reportedVaultBig >= reqLiab && Boolean(info.proof_of_reserves_solvent);
            const privateNote = urlBind.privateUnbound ? " • Private/Unbound URL" : "";
            const boundPosTarget = (!urlBind.ok && urlBind.bindUrl && urlBind.bindUrl !== normUrl) ? urlBind.bindUrl : "";
            const posFixBtn = boundPosTarget
                ? `<div style="margin-top:6px;"><button type="button" class="btn-primary" data-switch-pos-station="${esc(boundPosTarget)}" style="width:auto; padding:6px 11px; font-size:10px;">🔄 LOAD BOUND POS URL (${esc(formatShopChipLabel(boundPosTarget))})</button></div>`
                : "";
            if (card) {
                card.innerHTML = `
                    <div style="color:${reserveOk ? "#059669" : "#be123c"}; font-weight:800; margin-bottom:4px;">
                        ${reserveOk ? `✓ Register Ready • Bitcoin Block #${Number(info.synced_tip || 0).toLocaleString("en-US")} • 1-for-1 Vault Verified${esc(privateNote)}` : `⚠️ ${esc(!urlBind.ok ? urlBind.reason : (!porRes.ok ? porRes.reason : (!l1Status.coversLiabilities ? l1Status.reason : (info.status_note || "Reserve deficit detected"))))}`}
                    </div>
                    ${posFixBtn}
                    <div style="word-break:break-all; font-family:var(--font-mono); font-size:11px;">
                        ❄️ Cold Wallet Target: <strong>${C.formatAddressHighlight(coldAddr)}</strong>
                    </div>
                    <div style="font-size:11px; color:#64748b; margin-top:3px;">
                        Min register sale: <strong>${C.formatNahInt(minTr)}</strong> • Local tap fee: <strong>${esc(formatFeePpmPlain(feePpm))}</strong>
                    </div>
                `;
            }

            await pollPosCounterState(false);
            return true;
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#be123c;">❌ ${esc(err.message || "Could not load Station POS")}</span>`;
            return false;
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
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const st = await fetchJson(`${activePosStationUrl}/station/v1/state/${encodeURIComponent(posColdAddress)}`);
            const incoming = (st.recent_transfers || []).filter(
                tx => String(tx.recipient_address || "").toLowerCase() === posColdAddress
            );

            await renderPosRecentReceipts(incoming, posStationInfo.station_pubkey_hex);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                posActiveSale.pollCount = (posActiveSale.pollCount || 0) + 1;
                const minTr = getPolicyBound(posStationInfo, "min_transfer_nah", 1n);

                // Iterate oldest-to-newest so back-to-back Static QR taps register in chronological order
                const orderedNew = incoming.slice().reverse();
                for (const tx of orderedNew) {
                    if (!tx || !tx.transfer_id || posActiveSale.baselineIds.has(tx.transfer_id)) continue;
                    const txTs = Number(tx.created_at || 0);
                    if (posActiveSale.serverFloorTs > 0 && txTs > 0 && txTs < posActiveSale.serverFloorTs) {
                        continue;
                    }
                    const txAmtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const amtMatches = posActiveSale.isStatic ? (txAmtBig >= minTr) : (txAmtBig === posActiveSale.amountBig);
                    if (!amtMatches) continue;

                    const sigOk = await C.verifyPaymentReceipt(tx, posStationInfo.station_pubkey_hex);
                    if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart) {
                        continue;
                    }

                    const rail = String(tx.rail || "").trim().toUpperCase();
                    const matchCode = C.formatReceiptMatchCode(tx.transfer_id);

                    if (rail === "POCKET_TO_POCKET") {
                        posActiveSale.baselineIds.add(tx.transfer_id);
                        posActiveSale.tapCount = (posActiveSale.tapCount || 0) + 1;
                        playPosSuccessTone();

                        const banner = byId("pos-paid-banner");
                        const memBanner = byId("pos-l1-mempool-banner");
                        const pollSt = byId("pos-poll-status");

                        if (posActiveSale.isStatic) {
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-brand); font-size:16.5px; margin-bottom:5px;">
                                        ✅ TAP #${posActiveSale.tapCount}: +${C.formatNahInt(txAmtBig)} PAID!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:600;">
                                        BIP-340 Schnorr Verified • Payer: ${C.shortAddress(tx.sender_address)} • ${esc(formatLocalTime(tx.created_at))}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#059669";
                                pollSt.textContent = "🟢 Static Counter QR live — ready for next customer tap...";
                            }
                        } else {
                            posActiveSale.paid = true;
                            if (memBanner) memBanner.style.display = "none";
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-brand); font-size:17px; margin-bottom:5px;">
                                        ✅ PAID ${C.formatNahInt(txAmtBig)}!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:600;">
                                        BIP-340 Schnorr Signature Verified • Payer: ${C.shortAddress(tx.sender_address)}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#059669";
                                pollSt.textContent = "✓ Instant Pocket payment settled & queued for Cold Wallet sweep.";
                            }
                            break;
                        }
                    } else if (rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") {
                        posActiveSale.baselineIds.add(tx.transfer_id);
                        posActiveSale.mempoolSeenReceiptId = String(tx.transfer_id);
                        const memBanner = byId("pos-l1-mempool-banner");
                        if (memBanner && (posActiveSale.isStatic || !posActiveSale.mempoolSeenTxid)) {
                            memBanner.style.display = "block";
                            memBanner.innerHTML = `
                                <div style="color:#f4a261; font-family:var(--font-mono); font-size:11.5px; font-weight:800; margin-bottom:4px;">
                                    ⏳ ON-CHAIN BITCOIN L1 PAYOUT BROADCAST (0 CONFS • ${esc(matchCode)})
                                </div>
                                <div style="font-weight:600; color:#fceea7;">
                                    Buyer broadcast <strong>${C.formatNahInt(txAmtBig)}</strong> via Layer 1 (${esc(rail)}). Wait for Bitcoin block confirmation on larger orders (<a href="https://mempool.space/address/${esc(posColdAddress)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>).
                                </div>
                            `;
                        }
                    }
                }

                // External 0-conf Bitcoin Layer 1 mempool broadcasts (poll #1 + every 3rd poll, ignoring internal COLD_SWEEP)
                if ((posActiveSale.isStatic || (!posActiveSale.paid && !posActiveSale.mempoolSeenTxid)) &&
                    (posActiveSale.pollCount === 1 || posActiveSale.pollCount % 3 === 0)) {
                    const hit = await C.detectColdAddressMempoolNah({
                        coldAddress: posColdAddress,
                        vaultAddress: posStationInfo.vault_address || "",
                        exactAmountNah: posActiveSale.isStatic ? 0n : posActiveSale.amountBig,
                        minAmountNah: posActiveSale.isStatic ? minTr : posActiveSale.amountBig,
                        baselineTxids: posActiveSale.baselineMempoolTxids
                    });
                    if (hit && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        posActiveSale.mempoolSeenTxid = hit.txid;
                        posActiveSale.baselineMempoolTxids.add(hit.txid);
                        const memBanner = byId("pos-l1-mempool-banner");
                        if (memBanner) {
                            memBanner.style.display = "block";
                            memBanner.innerHTML = `
                                <div style="color:#f4a261; font-family:var(--font-mono); font-size:11.5px; font-weight:800; margin-bottom:4px;">
                                    ⏳ ON-CHAIN BITCOIN MEMPOOL DETECTED (0 CONFS)
                                </div>
                                <div style="font-weight:600; color:#fceea7;">
                                    Buyer broadcast <strong>${C.formatNahInt(hit.amountNahBig)}</strong> directly on Bitcoin Layer 1. Wait for block confirmation on larger orders (<a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Mempool Tx ↗</a>).
                                </div>
                            `;
                        }
                    }
                }
            }
        } catch (e) {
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
        const el = byId("pos-recent-list");
        if (!el) return;
        if (!incomingList.length) {
            el.innerHTML = `No payments recorded yet for ${C.shortAddress(posColdAddress)}.`;
            return;
        }
        const rows = [];
        for (const tx of incomingList.slice(0, 12)) {
            const ok = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            const matchCode = C.formatReceiptMatchCode(tx.transfer_id);
            const rail = String(tx.rail || "").trim().toUpperCase();
            const isInstantPocket = rail === "POCKET_TO_POCKET";
            const railBadge = isInstantPocket
                ? `<span style="color:#059669; font-size:10.5px; font-weight:800; margin-left:4px;">⚡ INSTANT</span>`
                : `<span style="background:#fff7ed; color:#9a3412; border:1px solid #f4a261; border-radius:4px; padding:1px 5px; font-size:9.5px; font-weight:800; margin-left:4px;">⛓️ L1 (CHECK CONFS)</span>`;

            rows.push(`
                <div style="padding:8px 0; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between; align-items:center; gap:8px;">
                    <div>
                        <strong style="font-family:var(--font-mono); color:${isInstantPocket ? "#059669" : "#9a3412"};">+${C.formatNahInt(tx.amount_nah)}</strong>
                        <span style="background:#060d1c; color:#00f0ff; border-radius:4px; padding:1px 6px; font-family:var(--font-mono); font-size:10px; font-weight:700; margin-left:4px;">${esc(matchCode)}</span>
                        ${railBadge}
                        ${ok ? '<span style="color:#059669; font-size:11px; font-weight:800;"> ✓</span>' : '<span style="color:#be123c;"> ⚠️</span>'}
                        <div style="font-size:10.5px; color:#64748b; margin-top:2px;">From: ${C.shortAddress(tx.sender_address)}</div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${esc(formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        el.innerHTML = rows.join("");
    }

    async function launchPosQrSession(isStaticMode = false) {
        const C = core();
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        primePosAudioContext();

        if (!posStationInfo || !posColdAddress) {
            const ok = await loadMerchantPosStation();
            if (!ok) return;
        }

        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const minTr = getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const maxPay = getPolicyBound(posStationInfo, "max_payment_nahs", C.MAX_NAH_SUPPLY);

        let amtBig = 0n;
        if (!isStaticMode) {
            const parsed = C.parseStrictNahAmount(amtInp ? amtInp.value : "");
            if (!parsed || parsed < minTr) {
                alert(`Enter a whole-number sale price of at least ${C.formatNahInt(minTr)} (or tap STATIC COUNTER QR to let buyers enter the amount).`);
                return;
            }
            if (parsed > maxPay) {
                alert(`Sale price exceeds this Station's single-tap limit (${C.formatNahInt(maxPay)}).`);
                return;
            }
            amtBig = parsed;
        }

        stopPosPolling();
        const mySaleSeq = ++posSaleSeq;
        const memo = C.truncateUtf8Str(String((memoInp && memoInp.value) || "").trim(), 60);

        // Fail-Closed Baseline Snapshot: Refuse to open a live payment QR with an empty baseline on Wi-Fi drop
        let snap;
        let baselineMempoolTxids = new Set();
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ LOCKING BASELINE...";
            let mempoolSet;
            [snap, mempoolSet] = await Promise.all([
                fetchJson(`${activePosStationUrl}/station/v1/state/${encodeURIComponent(posColdAddress)}`),
                C.snapshotUnconfirmedAddressTxids(posColdAddress)
            ]);
            baselineMempoolTxids = mempoolSet;
        } catch (err) {
            alert("Cannot generate live Payment QR while offline or unable to reach your Station — check shop Wi-Fi/5G and try again.");
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (mySaleSeq !== posSaleSeq) return;

        const baselineIds = new Set();
        (snap.recent_transfers || []).forEach(tx => {
            if (tx && tx.transfer_id) baselineIds.add(tx.transfer_id);
        });
        const serverFloorTs = Math.max(0, Number(snap.server_unix_time || 0) - 5);

        await renderPosRecentReceipts(
            (snap.recent_transfers || []).filter(tx => String(tx.recipient_address || "").toLowerCase() === posColdAddress),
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
            baselineMempoolTxids,
            serverFloorTs,
            paid: false,
            tapCount: 0,
            mempoolSeenReceiptId: "",
            mempoolSeenTxid: "",
            pollCount: 0
        };

        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-l1-mempool-banner");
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
            const waitLabel = isStaticMode
                ? "🟢 Static Counter QR live — waiting for customer taps..."
                : "⏳ Waiting for customer tap...";
            pollSt.innerHTML = `${waitLabel} (<a href="https://mempool.space/address/${esc(posColdAddress)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>)`;
        }
        if (qrBox) qrBox.style.display = "block";

        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        posSaleSeq++;
        stopPosPolling();
        posActiveSale = null;
        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-l1-mempool-banner");
        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (qrBox) qrBox.style.display = "none";
        if (amtInp) amtInp.value = "";
        if (memoInp) memoInp.value = "";
    }

    // --- 7. DEEP-LINK / HASHCHANGE UNWRAPPING, STRICT-CSP EVENT BINDING & BOOT ---
    function extractAndClearDeepLinkNahUri() {
        const C = core();
        let cand = "";
        try {
            const rawHash = String(window.location.hash || "");
            if (rawHash.length > 1) {
                cand = C.unwrapNahPaymentInput(rawHash);
            }
            if (!cand) {
                const sp = new URLSearchParams(window.location.search || "");
                const qp = sp.get("uri") || sp.get("qr") || sp.get("nah") || "";
                if (qp) cand = C.unwrapNahPaymentInput(qp);
            }
            if (!cand) return "";
            const dec = C.decodeNahPaymentUri(cand, activePocketStationUrl, true);
            if (window.history && typeof window.history.replaceState === "function") {
                window.history.replaceState(null, "", window.location.pathname);
            }
            return dec.nah_uri;
        } catch (e) {
            return "";
        }
    }

    function handleIncomingDeepLink() {
        const foundUri = extractAndClearDeepLinkNahUri();
        if (!foundUri) return;
        const C = core();
        openPayTab("tab-pocket");
        if (unlockedAccount && C.isSessionUnlocked()) {
            hidePocketNotice();
            routeDecodedUriOrSend(foundUri);
        } else {
            pendingDeepLinkUri = foundUri;
            renderPendingDeepLinkNotice();
        }
    }

    function bindEvents() {
        document.querySelectorAll("[data-open-tab]").forEach(btn => {
            btn.addEventListener("click", () => {
                const target = btn.getAttribute("data-open-tab");
                if (target) openPayTab(target);
            });
        });

        // Delegated CSP-safe handlers for dynamic Station switchers, saved shop chips & L1 exit shortcut
        document.addEventListener("click", (e) => {
            if (!e.target || typeof e.target.closest !== "function") return;
            const rmBtn = e.target.closest("[data-remove-shop]");
            if (rmBtn) {
                e.preventDefault();
                removeSavedShop(rmBtn.getAttribute("data-remove-shop"));
                return;
            }
            const swBtn = e.target.closest("[data-switch-station]");
            if (swBtn) {
                e.preventDefault();
                const url = swBtn.getAttribute("data-switch-station");
                if (url) connectPocketStation(url, false, true);
                return;
            }
            const posSwBtn = e.target.closest("[data-switch-pos-station]");
            if (posSwBtn) {
                e.preventDefault();
                const posUrl = posSwBtn.getAttribute("data-switch-pos-station");
                if (posUrl) loadMerchantPosStation(posUrl);
                return;
            }
            const wdBtn = e.target.closest("[data-open-withdraw]");
            if (wdBtn) {
                e.preventDefault();
                openWithdrawDrawer("", "", "", "", true);
            }
        });

        window.addEventListener("hashchange", handleIncomingDeepLink);

        const llmBtn = byId("btn-copy-llm-prompt");
        if (llmBtn) {
            llmBtn.onclick = () => {
                const box = byId("llm-copilot-prompt");
                if (box) copyTextWithFeedback(box.textContent || "", llmBtn, "✓ PROMPT COPIED!");
            };
        }

        const chipsBox = byId("pay-import-chips");
        if (chipsBox) {
            ["copy", "cut", "contextmenu"].forEach(evtName => {
                chipsBox.addEventListener(evtName, e => e.preventDefault());
            });
        }

        window.addEventListener("online", () => {
            updateAirgapBar();
            if (!pocketStationInfo) connectPocketStation(activePocketStationUrl, true, false);
            else if (unlockedAccount) refreshPocketState(false);
        });
        window.addEventListener("offline", updateAirgapBar);

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                stopCameraStream();
                maskImportChips();
                resetPasswordFields();
                stopPosPolling();
            } else if (posActiveSale) {
                const merchPane = byId("tab-merchant");
                if (merchPane && merchPane.classList.contains("active")) {
                    pollPosCounterState(true);
                }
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

        bindClick("btn-pocket-connect", () => connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        bindClick("btn-open-pocket-import", openImportScreen);
        bindClick("btn-cancel-pocket-import", () => { clearImportPadState(); showPocketEntryOrUnlockScreen(); });
        bindClick("btn-pay-undo-word", () => {
            hidePocketNotice();
            importChipsMasked = false;
            touchPrefix = "";
            if (importWords.length > 0) importWords.pop();
            touchActivity();
            renderImportChips();
            renderImportSuggestions();
        });
        bindClick("btn-pay-clear-words", () => {
            hidePocketNotice();
            clearImportPadState();
            renderImportChips();
            renderImportSuggestions();
        });
        bindClick("btn-pay-finalize-import", handleFinalizeImport);
        bindClick("btn-pay-unlock", handleUnlockPocket);
        bindClick("btn-pay-reset-vault", wipePocketPrompt);

        bindEnterKey("pocket-station-input", () => connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        bindEnterKey("pos-station-input", () => loadMerchantPosStation((byId("pos-station-input") || {}).value));
        bindEnterKey("pay-unlock-pwd", handleUnlockPocket);

        const p1Inp = byId("pay-import-pwd1");
        const p2Inp = byId("pay-import-pwd2");
        if (p1Inp) p1Inp.oninput = updatePasswordMeter;
        if (p2Inp) p2Inp.oninput = updatePasswordMeter;
        bindEnterKey(p2Inp, handleFinalizeImport);

        bindClick("btn-pocket-refresh", () => { touchActivity(); refreshPocketState(true); });
        bindClick("btn-pocket-lock", () => lockPocketSession(false));
        bindClick("btn-pocket-wipe", wipePocketPrompt);
        bindClick("btn-pocket-copy-addr", () => {
            if (unlockedAccount) copyTextWithFeedback(unlockedAccount.address, byId("btn-pocket-copy-addr"), "✓ COPIED");
        });
        bindClick("pocket-por-badge", () => {
            const box = byId("pocket-por-box");
            if (box) box.style.display = box.style.display === "block" ? "none" : "block";
        });
        bindClick("btn-pocket-recv-qr", openReceiveQrDrawer);
        bindClick("btn-act-scan", openScanDrawer);
        bindClick("btn-act-send", () => openSendDrawer("", false));
        bindClick("btn-act-deposit", openDepositDrawer);
        bindClick("btn-act-withdraw", () => openWithdrawDrawer("", "", "", "", false));

        // Merchant POS Events
        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value));
        bindClick("btn-pos-make-qr", () => launchPosQrSession(false));
        bindClick("btn-pos-static-qr", () => launchPosQrSession(true));
        bindClick("btn-pos-clear-qr", clearPosSale);
        bindClick("btn-pos-mode-web", () => { posQrFormat = "web"; renderActivePosQrPayload(); });
        bindClick("btn-pos-mode-raw", () => { posQrFormat = "raw"; renderActivePosQrPayload(); });
        bindClick("btn-pos-copy-uri", () => {
            const payload = getActivePosQrPayload();
            if (payload) {
                copyTextWithFeedback(payload, byId("btn-pos-copy-uri"), "✓ QR LINK COPIED!");
            }
        });
        const posAmt = byId("pos-amount-input");
        if (posAmt) {
            posAmt.oninput = () => formatInputDigitsAsNah(posAmt);
        }
        bindEnterKey(posAmt, () => launchPosQrSession(false));
    }

    function bootNahPayApp() {
        const C = core();
        try {
            const savedPocketSt = localStorage.getItem(POCKET_STATION_KEY);
            if (savedPocketSt) activePocketStationUrl = C.coerceStationInputUrl(savedPocketSt, true);
        } catch (e) {}
        try {
            const savedPosSt = localStorage.getItem(POS_STATION_KEY);
            if (savedPosSt) activePosStationUrl = C.coerceStationInputUrl(savedPosSt, true);
        } catch (e) {}

        loadSavedShopsFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = activePocketStationUrl;
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        pendingDeepLinkUri = extractAndClearDeepLinkNahUri();

        bindEvents();
        renderSavedShopsBar();
        updateAirgapBar();
        C.ensureWordlistReady().then(updateAirgapBar).catch(() => {});

        showPocketEntryOrUnlockScreen();

        if (pendingDeepLinkUri || C.hasStoredVault()) {
            openPayTab("tab-pocket");
        }

        if (navigator.onLine) {
            connectPocketStation(activePocketStationUrl, true, false);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
