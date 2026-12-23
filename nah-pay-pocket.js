// ============================================================================
// NAH-PAY-POCKET.JS (v4.5): LAYER 2 — STATION POR GATE, IMPORT PAD & POCKET UI
// Design Philosophy: Pure Whole-Number nahs • Verify On-Chain • Strict 1-Way DAG
// Includes: Single-Pass /info + /state Sparse Merkle-Sum PoR Gate, Shared
//           Station Status Formatter, Touch + Laptop-Key Seed Pad & Zap Hub
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const POCKET_STATION_KEY = "nah_pay_pocket_station_url_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_url_v1";
    const SAVED_SHOPS_KEY = "nah_pay_saved_shops_v1";
    const SAVED_PEERS_KEY = "nah_pay_zap_peers_v1";

    const HIGH_MINER_FEE_WARN_SATS = 10000;
    const SPONSORED_MIN_USABLE_SATS = 576n; // 546 external carrier + 30 min withdrawal fee
    const SPONSORED_VAULT_FLOOR_SATS = 50576n; // 50,000 VAULT_EMERGENCY_SATS + 546 carrier + 30 min fee
    const MAX_CLOCK_OFFSET_SEC = 300;
    const VAULT_TIMECHAIN_CACHE_TTL_MS = 25000;
    const INFO_POR_REFRESH_TTL_MS = 45000;
    const IMPORT_IDLE_MS = 15 * 60 * 1000;
    const IMPORT_BG_WIPE_MS = 3 * 60 * 1000;

    const EVT_TEARDOWN_DRAWERS = "nahpay:teardown-drawers";
    const EVT_UNLOCK_DEEPLINK = "nahpay:unlock-deeplink";
    const EVT_WITHDRAW_LOCK_CLEARED = "nahpay:withdraw-lock-cleared";

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core verification module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    const byId = (id) => document.getElementById(id);
    const esc = (v) => (window.NahPayCore ? window.NahPayCore.escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, ""));

    // --- 1. RUNTIME STATE (STATION, SESSION, DEEP-LINKS, SHOPS, PEERS & BOARD) ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketUrlBinding = null;
    let pocketStationHealth = null;
    let lastStationInfoVerifiedAt = 0;
    let serverClockOffsetSec = 0;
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
    let pendingDeepLinkUri = "";
    let expiredPrepSyncTriggeredForWid = "";

    let importWords = [];
    let currentTouchPrefix = "";
    let importCheckSeq = 0;
    let importChipsMasked = false;
    let importDictLoadError = "";
    let importIdleTimer = null;
    let importHiddenAtMs = 0;
    let importKeyListenerBound = false;

    let savedShops = [DEFAULT_STATION_URL];
    let savedZapPeers = [];

    const VAULT_TIMECHAIN_CACHE = new Map();

    // --- 2. SHARED DOM, QR STAGE, STORAGE, CLIPBOARD & FORMATTER PRIMITIVES ---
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
        const C = core();
        const useWeb = format !== "raw";
        const activePayload = useWeb ? webUri : rawNahUri;
        if (webBtn) webBtn.classList.toggle("active", useWeb);
        if (rawBtn) rawBtn.classList.toggle("active", !useWeb);
        if (svgSlot) {
            try {
                svgSlot.innerHTML = C.buildQrSvgHtml(activePayload);
            } catch (err) {
                svgSlot.innerHTML = `<div style="padding:18px 10px; font-size:11.5px; color:#be123c; font-weight:700;">${esc(err.message || "Could not render QR code")}</div>`;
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

    function scrollElementIntoViewSmooth(elOrId) {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return;
        setTimeout(() => {
            try { el.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch (e) {}
        }, 40);
    }

    function readStorageStr(key) {
        try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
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

    function canPersistPrivatePrefs() {
        return !(unlockedAccount && isStatelessSession);
    }

    function canPersistPosStation() {
        return canPersistPrivatePrefs();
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

    function shortAddress(addr) {
        const clean = String(addr ?? "").trim();
        if (!clean) return "";
        return esc(clean.length > 18 ? `${clean.slice(0, 8)}...${clean.slice(-6)}` : clean);
    }

    function formatLocalTime(unixSec) {
        const ts = Number(unixSec || 0);
        if (!ts) return "Just now";
        try { return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; }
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
        return `<a href="https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700;">Satflow ↗</a> or <a href="https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700;">UniSat ↗</a>`;
    }

    function buildReceiptProofUrl(stationUrl, transferId) {
        const C = core();
        const tid = String(transferId || "").trim().toLowerCase();
        if (!C.isHexStr(tid, 32)) return "";
        try {
            return `${C.normalizeStationUrl(stationUrl || activePocketStationUrl, true)}/station/v1/receipt/${tid}`;
        } catch (e) {
            return "";
        }
    }

    function renderReceiptCodeAndProofHtml(tx, stationUrl, sigOk) {
        const C = core();
        const matchCode = C.formatReceiptMatchCode(tx && tx.transfer_id);
        const proofUrl = buildReceiptProofUrl(stationUrl, tx && tx.transfer_id);
        const sigHtml = sigOk
            ? `<span style="color:#059669; font-size:11px; font-weight:700;"> ✓</span>`
            : `<span style="color:#be123c; font-weight:700;"> ⚠️</span>`;
        const linkHtml = proofUrl
            ? `<a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" class="receipt-proof-link" title="Open signed Station receipt JSON">Receipt ↗</a>`
            : "";
        return `<span class="receipt-code-tag" style="margin-left:4px;">${esc(matchCode)}</span>${sigHtml}${linkHtml}`;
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
        if (scrollPolicy === "always") scrollElementIntoViewSmooth(el);
    }

    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box notice-error" style="margin:0;">❌ ${esc(msg || "Operation failed")}</div>`;
    }

    function showPocketNotice(htmlMsg, isError = false, scrollIntoView = false) {
        setNoticeBox("pocket-status-msg", htmlMsg, isError, scrollIntoView ? "always" : "none");
    }

    function hidePocketNotice() {
        setNoticeBox("pocket-status-msg", "");
    }

    function clearTransientPocketNotice() {
        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
        else hidePocketNotice();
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

    // --- 3. DEEP-LINK QUEUE & SAVED STATIONS ---
    function getPendingDeepLinkUri() {
        return pendingDeepLinkUri;
    }

    function setPendingDeepLinkUri(uri) {
        pendingDeepLinkUri = String(uri || "").trim();
    }

    function clearAddressBarDeepLink(keepPocketHash = false) {
        try {
            if (window.history && typeof window.history.replaceState === "function") {
                const hash = keepPocketHash ? "#pocket" : "";
                window.history.replaceState(null, "", `${window.location.pathname || "/"}${hash}`);
            }
        } catch (e) {}
    }

    function renderPendingDeepLinkNotice(scrollIntoView = false) {
        if (!pendingDeepLinkUri) return;
        const C = core();
        let dec;
        try {
            dec = C.decodeNahPaymentUri(pendingDeepLinkUri, activePocketStationUrl, true);
        } catch (e) {
            pendingDeepLinkUri = "";
            return;
        }
        const amtTxt = dec.amount_nah_big > 0n ? ` for <strong>${C.formatNahInt(dec.amount_nah_big)}</strong>` : "";
        const memoTxt = dec.memo ? ` (<em>${esc(dec.memo)}</em>)` : "";
        const addrFullHtml = `<div style="font-family:var(--font-mono); font-size:11px; font-weight:700; word-break:break-all; margin-top:3px;">${formatAddressHighlight(dec.recipient_address)}</div>`;

        const isRemoteStation = Boolean(!dec.is_local_station && dec.station_url);
        const canSwitchRemote = isRemoteStation && (
            !C.isLoopbackStationUrl(dec.station_url) || C.isLoopbackStationUrl(activePocketStationUrl)
        );
        const remoteStationNote = isRemoteStation
            ? `<div style="margin-top:4px; font-size:11px; color:#0b4594;">🌐 Target Station: <strong>${esc(formatShopChipLabel(dec.station_url))}</strong></div>`
            : "";
        const switchStationBtn = canSwitchRemote
            ? `<button type="button" class="zap-inline-btn" data-switch-station="${esc(dec.station_url)}">🔄 CONNECT TO ${esc(formatShopChipLabel(dec.station_url))}</button>`
            : "";
        const copyAddrBtn = `<button type="button" class="zap-mini-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY bc1p ADDRESS</button>`;
        const dismissBtn = `<button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>`;

        if (isColdRegisterUnlocked()) {
            setNoticeBox(
                "pocket-status-msg",
                `❄️ <strong>Cold Register Address Active:</strong> Queued zap link${amtTxt}${memoTxt} cannot be paid from this Station's own Cold Wallet address — switch to a personal daily Pocket wallet or copy their <span class="inline-code">bc1p</span> address below:${addrFullHtml}${remoteStationNote}<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                true,
                scrollIntoView ? "always" : "none"
            );
            return;
        }

        if (unlockedAccount && C.isSessionUnlocked()) {
            setNoticeBox(
                "pocket-status-msg",
                `⚡ <strong>Zap Link Ready:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;"><button type="button" class="zap-inline-btn" data-retry-deeplink="1">⚡ OPEN ZAP &amp; SYNC NOW</button>${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                false,
                scrollIntoView ? "always" : "none"
            );
            return;
        }

        setNoticeBox(
            "pocket-status-msg",
            `⚡ <strong>Zap / Payment Link Detected:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}<div style="margin-top:4px; font-size:11.5px; color:#334155;">Unlock or import your daily Pocket below for a 0.1s zap, or copy this <span class="inline-code">bc1p</span> address to send <strong>nahs</strong> directly on the Bitcoin timechain:</div><div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
            false,
            scrollIntoView ? "always" : "none"
        );
    }

    async function retryPendingDeepLinkNow() {
        const C = core();
        if (!pendingDeepLinkUri || !unlockedAccount || !C.isSessionUnlocked() || isColdRegisterUnlocked()) {
            renderPendingDeepLinkNotice(true);
            return false;
        }
        if (!walletStateSnap) {
            const ok = await refreshPocketState(true);
            if (!ok || !walletStateSnap) return false;
        }
        return maybeConsumePendingDeepLink();
    }

    function maybeConsumePendingDeepLink(keepPocketHash = true) {
        const C = core();
        if (
            !pendingDeepLinkUri ||
            !unlockedAccount ||
            !C.isSessionUnlocked() ||
            !walletStateSnap ||
            isColdRegisterUnlocked() ||
            isPocketActionBusy()
        ) {
            return false;
        }
        const uri = pendingDeepLinkUri;
        pendingDeepLinkUri = "";
        clearAddressBarDeepLink(keepPocketHash);
        hidePocketNotice();
        window.dispatchEvent(new CustomEvent(EVT_UNLOCK_DEEPLINK, { detail: { uri } }));
        return true;
    }

    function loadSavedShopsFromStorage() {
        const C = core();
        const raw = readStorageStr(SAVED_SHOPS_KEY);
        const out = [DEFAULT_STATION_URL];
        if (raw) {
            try {
                const arr = JSON.parse(raw);
                if (Array.isArray(arr)) {
                    for (const u of arr) {
                        try {
                            const norm = C.normalizeStationUrl(u, true);
                            if (!out.includes(norm)) out.push(norm);
                            if (out.length >= 8) break;
                        } catch (e) {}
                    }
                }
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
        try { norm = core().normalizeStationUrl(norm, true); } catch (e) {}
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

    // --- 4. STATION HTTP TRANSPORT, ZAP FLOOR BOUNDS, SINGLE-PASS POR GATE & SWITCHER ---
    function getActivePocketStationUrl() {
        return activePocketStationUrl;
    }

    function setActivePocketStationUrl(normUrl) {
        activePocketStationUrl = normUrl;
    }

    function getPocketStationInfo() {
        return pocketStationInfo;
    }

    function getStationColdAddress(infoObj = pocketStationInfo) {
        return String((infoObj && infoObj.cold_address) || "").trim().toLowerCase();
    }

    function getPolicyBound(infoObj, key, fallbackBig) {
        const C = core();
        const raw = infoObj && infoObj.treasury_policy && infoObj.treasury_policy[key];
        const parsed = C.parseNonNegBigInt(raw, C.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed > 0n) ? parsed : BigInt(fallbackBig);
    }

    function getEffectiveOpenFloor(infoObj = pocketStationInfo) {
        const C = core();
        const baseFloor = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const effParsed = C.parseNonNegBigInt(infoObj && infoObj.effective_new_pocket_floor_nah, C.MAX_NAH_SUPPLY);
        return (effParsed !== null && effParsed > baseFloor) ? effParsed : baseFloor;
    }

    function getPocketZapFloorBounds(infoObj = pocketStationInfo) {
        const C = core();
        const baseFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const openFloorBig = getEffectiveOpenFloor(infoObj);
        const minTapBig = getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const maxPayBig = getPolicyBound(infoObj, "max_payment_nahs", C.MAX_NAH_SUPPLY);
        const sendFeePpm = Number((infoObj && infoObj.fee_schedule && infoObj.fee_schedule.send_fee_ppm) ?? 1);
        const minTapFeeBig = C.computeOperatorFeeNah(minTapBig, sendFeePpm);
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
        const C = core();
        if (!infoObj || typeof infoObj !== "object" || infoObj.sponsored_withdraw_available === false) return false;
        const fs = infoObj.fee_schedule || {};
        const perKsat = C.parseNonNegBigInt(fs.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n;
        if (perKsat <= 0n || String(infoObj.status || "").toUpperCase() === "LOW_FEE_SATS") return false;
        const maxRate = Number(fs.sponsored_max_feerate || 0);
        const curHalfHour = Number((infoObj.feerates_sat_vb && infoObj.feerates_sat_vb.half_hour_sat_vb) || 0);
        if (maxRate > 0 && curHalfHour > maxRate) return false;
        if (infoObj.usable_sats !== undefined && infoObj.usable_sats !== null) {
            const usableSats = C.parseNonNegBigInt(infoObj.usable_sats, C.MAX_SATS_SUPPLY) ?? 0n;
            const trustedMemSats = C.parseNonNegBigInt(infoObj.trusted_mempool_sats ?? 0, C.MAX_SATS_SUPPLY) ?? 0n;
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

    function updateServerClockOffset(srvUnixSec) {
        const srv = Number(srvUnixSec || 0);
        if (!Number.isFinite(srv) || srv <= 1700000000) return;
        const rawDelta = Math.round(srv - (Date.now() / 1000));
        serverClockOffsetSec = Math.max(-MAX_CLOCK_OFFSET_SEC, Math.min(MAX_CLOCK_OFFSET_SEC, rawDelta));
    }

    function serverTsToLocalMs(serverUnixSec, fallbackDurationSec = 120) {
        const nowMs = Date.now();
        const srvSec = Number(serverUnixSec || 0);
        if (!Number.isFinite(srvSec) || srvSec <= 1700000000) {
            return nowMs + Math.max(5, Number(fallbackDurationSec) || 120) * 1000;
        }
        const rawLocalMs = (srvSec - serverClockOffsetSec) * 1000;
        if (rawLocalMs <= (nowMs - 5000)) return nowMs;
        return nowMs + Math.max(2000, Math.min(3600000, rawLocalMs - nowMs));
    }

    async function requestStationJson(url, options = {}, timeoutMs = 10000) {
        const C = core();
        let res;
        try {
            res = await C.requestRawWithTimeout(url, { cache: "no-store", ...options }, timeoutMs);
        } catch (err) {
            if (err && err.isTimeout) throw new Error("Station request timed out — check your connection and retry.");
            throw err;
        }
        const trimmed = (await res.text()).trim();
        const ct = String(res.headers.get("content-type") || "").toLowerCase();
        const looksJson = ct.includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[");

        let parsed = trimmed;
        if (looksJson && trimmed) {
            try { parsed = JSON.parse(trimmed); } catch (parseErr) {
                if (res.ok) throw new Error("Received malformed JSON from Station.");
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
        if (parsed && typeof parsed === "object" && parsed.server_unix_time) updateServerClockOffset(parsed.server_unix_time);
        return parsed;
    }

    async function fetchStationJson(stationUrl, path, timeoutMs = 10000) {
        const norm = core().normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const rel = path.startsWith("/") ? path : `/${path}`;
        return await requestStationJson(`${norm}${rel}`, { method: "GET", headers: { "Accept": "application/json" } }, timeoutMs);
    }

    async function postStationJson(stationUrl, path, payload, timeoutMs = 12000) {
        const norm = core().normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const rel = path.startsWith("/") ? path : `/${path}`;
        return await requestStationJson(`${norm}${rel}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify(payload || {})
        }, timeoutMs);
    }

    async function postSignedPocketAction({ path, action, parts, payload, stationUrl = activePocketStationUrl, stationPubkeyHex = "", expectedAddress = "" }) {
        const C = core();
        const pkHex = stationPubkeyHex || (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || "";
        const auth = await C.buildSignedStationAuth({
            stationPubkeyHex: pkHex, action, parts, serverTimeOffsetSec: serverClockOffsetSec, expectedAddress
        });
        return await postStationJson(stationUrl, path, { ...payload, ...auth }, C.HTTP_CEREMONY_TIMEOUT_MS);
    }

    function buildSafeBoundSwitchBtn(currentUrl, urlBind, dataAttr, btnLabel) {
        const C = core();
        if (!urlBind || urlBind.ok || !urlBind.bindUrl) return "";
        if (C.isLoopbackStationUrl(urlBind.bindUrl) && !C.isLoopbackStationUrl(currentUrl)) return "";
        return `<div style="margin-top:6px;"><button type="button" class="zap-inline-btn" ${dataAttr}="${esc(urlBind.bindUrl)}">🔄 ${esc(btnLabel)} (${esc(formatShopChipLabel(urlBind.bindUrl))})</button></div>`;
    }

    // Shared 5-way Station status formatter for Tab 3 (Pocket) and Tab 4 (Merchant POS)
    function describeStationStatus({
        currentUrl,
        stationInfo,
        urlBind,
        health,
        switchAttr = "data-switch-station",
        switchLabel = "SWITCH TO BOUND STATION URL"
    }) {
        const h = health || {};
        const fixBtnHtml = buildSafeBoundSwitchBtn(currentUrl, urlBind, switchAttr, switchLabel);
        const pocketPriv = (urlBind && urlBind.privateUnbound) ? " • Unbound URL" : "";
        const posPriv = (urlBind && urlBind.privateUnbound) ? " • Private/Unbound URL" : "";

        if (urlBind && !urlBind.ok) {
            return {
                color: "#be123c",
                fixBtnHtml,
                pocketHtml: `<span style="color:#be123c; font-weight:700;">🛡️ URL Mismatch:</span> ${esc(urlBind.reason)}${fixBtnHtml}`,
                posHeadHtml: `🛡️ URL Mismatch: ${esc(urlBind.reason)}`,
                statusKey: `URL:${urlBind.reason}`
            };
        }
        if (!h.proofsOk || h.confirmedDeficit) {
            const alertTxt = h.reason || "Station reserve proof check failed.";
            return {
                color: "#be123c",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:#be123c; font-weight:700;">🚨 Reserve Alert:</span> ${esc(alertTxt)}`,
                posHeadHtml: `🚨 Reserve Alert: ${esc(alertTxt)}`,
                statusKey: `ALERT:${alertTxt}`
            };
        }
        if (stationInfo && stationInfo.indexer_synced === false) {
            const syncNote = stationInfo.status_note || "Catching up with latest Bitcoin timechain block";
            return {
                color: "#b45309",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:#b45309; font-weight:700;">⏳ ${esc(syncNote)}</span>`,
                posHeadHtml: `⏳ Register Syncing • ${esc(syncNote)}${esc(posPriv)}`,
                statusKey: `SYNC:${syncNote}`
            };
        }
        if (h.explorerOfflineOnly) {
            const offTxt = h.reason || "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
            return {
                color: "#b45309",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:#b45309; font-weight:700;">⏳ ${esc(offTxt)}</span>`,
                posHeadHtml: `⏳ Register Ready • Signed Proof OK (Bitcoin Timechain Explorer Unreachable)${esc(posPriv)}`,
                statusKey: "EXP_OFFLINE"
            };
        }
        return {
            color: "#059669",
            fixBtnHtml: "",
            pocketHtml: `<span style="color:#059669; font-weight:700;">✓ 1-for-1 Bitcoin Timechain Vault Verified</span>${esc(pocketPriv)}`,
            posHeadHtml: `✓ Register Ready • 1-for-1 Verified${esc(posPriv)}`,
            statusKey: `OK:${posPriv}`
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

    async function verifyRootEnvelopeDetailed(porMeta, stationPubkeyHex, vaultAddress, bindUrl, reqStartMs = Date.now()) {
        const C = core();
        try {
            const env = await C.verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, {
                requireVaultBind: true,
                publicUrl: bindUrl,
                serverTimeOffsetSec: serverClockOffsetSec,
                requestStartedAtMs: reqStartMs
            });
            return { ok: true, equivocation: false, totalLiabilitiesNah: env.totalLiabilitiesBig, porSeq: env.porSeq, reason: "Verified" };
        } catch (err) {
            return { ok: false, equivocation: Boolean(err && err.isEquivocation), totalLiabilitiesNah: 0n, reason: (err && err.message) || "Station reserve proof verification failed." };
        }
    }

    async function verifyLeafProofDetailed(proofObj, address, stationPubkeyHex, vaultAddress, expectedLiabilityBig, bindUrl, reqStartMs = Date.now()) {
        return await core().verifyPorLeafProofDetailed(proofObj, address, stationPubkeyHex, vaultAddress, {
            expectedLiabilityBig,
            requireVaultBind: true,
            publicUrl: bindUrl,
            serverTimeOffsetSec: serverClockOffsetSec,
            requestStartedAtMs: reqStartMs
        });
    }

    async function getCachedOrFreshVaultTimechainStatus(vaultAddress, reqLiabBig, forceRefresh = false, nonBlocking = false) {
        const C = core();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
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
                    ? "2-source Bitcoin timechain Vault nahs balance verified."
                    : `Verified Bitcoin timechain Vault (${C.formatNahInt(totalBacked)}) is below Pocket balances (${C.formatNahInt(reqLiabBig)}).`);
            return { ...rawTc, totalBackedVaultNah: totalBacked, reachable, coversLiabilities, deficitNah, reason };
        };

        if (!forceRefresh && cached && (now - cached.ts) < VAULT_TIMECHAIN_CACHE_TTL_MS) return evaluate(cached.val);

        if (nonBlocking && cached) {
            if (!cached.refreshInFlight) {
                cached.refreshInFlight = true;
                C.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig).then((fresh) => {
                    VAULT_TIMECHAIN_CACHE.set(cleanV, { ts: Date.now(), val: fresh, refreshInFlight: false });
                }).catch(() => { cached.refreshInFlight = false; });
            }
            return evaluate(cached.val);
        }

        const fresh = await C.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig);
        VAULT_TIMECHAIN_CACHE.set(cleanV, { ts: Date.now(), val: fresh, refreshInFlight: false });
        return evaluate(fresh);
    }

    function buildCombinedReserveHealth(info, urlBind, porCheck, vaultStatus, porMetaOverride = null) {
        const C = core();
        const base = C.synthesizeReserveHealth(info, porMetaOverride || (info && info.por_root), vaultStatus);
        const proofsOk = Boolean(porCheck && porCheck.ok);
        const equivocation = Boolean(porCheck && porCheck.equivocation);
        const urlOk = Boolean(!urlBind || urlBind.ok);
        const confirmedDeficit = Boolean(base.confirmedDeficit || (info && info.proof_of_reserves_solvent === false));
        const explorerOfflineOnly = Boolean(proofsOk && !confirmedDeficit && base.explorerOfflineOnly);
        const reserveHealthy = Boolean(urlOk && proofsOk && base.reserveHealthy && !explorerOfflineOnly && !confirmedDeficit);

        let reason = base.reason || "1-for-1 Bitcoin Timechain Vault Verified";
        if (urlBind && !urlBind.ok) reason = urlBind.reason;
        else if (!proofsOk) reason = (porCheck && porCheck.reason) || "Station reserve proof check failed.";
        else if (confirmedDeficit) reason = (vaultStatus && vaultStatus.reachable) ? vaultStatus.reason : (base.reason || "Station Vault reserve deficit detected.");

        return { proofsOk, equivocation, confirmedDeficit, explorerOfflineOnly, reserveHealthy, reason };
    }

    async function fetchAndVerifyStationBundle(stationUrl, forceVaultRefresh = false, requestStartedAtMs = Date.now()) {
        const C = core();
        const normUrl = C.normalizeStationUrl(stationUrl, true);
        const info = await fetchStationJson(normUrl, "/station/v1/info", 10000);
        if (!info || typeof info !== "object" || !info.vault_address || !info.station_pubkey_hex) {
            throw new Error("Endpoint did not return a valid nah_back v8.0 /station/v1/info JSON payload.");
        }

        const urlBind = C.inspectStationUrlBinding(normUrl, info.public_url);
        const bindUrlForSig = urlBind.bindUrl || String(info.public_url || "").trim();
        const rootProof = await verifyRootEnvelopeDetailed(info.por_root, info.station_pubkey_hex, info.vault_address, bindUrlForSig, requestStartedAtMs);
        const reqLiab = rootProof.ok ? rootProof.totalLiabilitiesNah : (C.parseNonNegBigInt(info.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? 0n);
        const vaultStatus = await getCachedOrFreshVaultTimechainStatus(info.vault_address, reqLiab, forceVaultRefresh, false);
        const health = buildCombinedReserveHealth(info, urlBind, rootProof, vaultStatus, info.por_root);
        return { info, urlBind, rootProof, vaultStatus, health };
    }

    async function verifyPosStateProof({ stationInfo, urlBind, coldAddress, stateSnap, requestStartedAtMs = Date.now(), nonBlockingVaultRefresh = true }) {
        const bindUrl = (urlBind && urlBind.bindUrl) || String((stationInfo && stationInfo.public_url) || "").trim();
        const porProof = stateSnap && stateSnap.por_proof;
        const leafCheck = await verifyLeafProofDetailed(porProof, coldAddress, stationInfo.station_pubkey_hex, stationInfo.vault_address, 0n, bindUrl, requestStartedAtMs);
        const reqLiab = leafCheck.ok ? leafCheck.totalLiabilitiesNah : (core().parseNonNegBigInt(stationInfo.pocket_liabilities_nahs, core().MAX_NAH_SUPPLY) ?? 0n);
        const vaultStatus = await getCachedOrFreshVaultTimechainStatus(stationInfo.vault_address, reqLiab, false, Boolean(nonBlockingVaultRefresh));
        const health = buildCombinedReserveHealth(stationInfo, urlBind, leafCheck, vaultStatus, porProof);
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
                    : "Station is not connected yet — verify the HTTPS URL above and tap SWITCH STATION.",
                switchBtnHtml: ""
            };
        }

        const urlOk = Boolean(!pocketUrlBinding || pocketUrlBinding.ok);
        const switchBtnHtml = buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO BOUND STATION URL");
        if (!urlOk) {
            return { urlOk: false, reserveHealthy: false, severeAlert: true, allowSend: false, allowDeposit: false, allowWithdraw: false, reason: pocketUrlBinding.reason, switchBtnHtml };
        }
        if (isColdRegisterUnlocked()) {
            return {
                urlOk: true, reserveHealthy: Boolean(pocketStationHealth && pocketStationHealth.reserveHealthy), severeAlert: false,
                allowSend: false, allowDeposit: false, allowWithdraw: false,
                reason: "This bc1p address is this Station's Cold Wallet register (STATION_COLD_ADDRESS) — use 🏪 MERCHANT for counter QRs, or unlock a separate personal daily Pocket wallet to zap.",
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
        const C = core();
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
            : (C.parseNonNegBigInt(pocketStationInfo.vault_nahs, C.MAX_NAH_SUPPLY) ?? 0n);
        const newestPor = getNewestVerifiedPorMeta();
        const owedBig = C.parseNonNegBigInt((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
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
            switchLabel: "SWITCH TO BOUND STATION URL"
        }).pocketHtml;
    }

    async function connectPocketStation(rawUrl, isBootAuto = false, isManualSwitch = false) {
        const C = core();
        const inp = byId("pocket-station-input");
        const subEl = byId("pocket-station-sub");
        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePocketStationUrl, true);
        } catch (err) {
            if (inp && pocketStationInfo) inp.value = activePocketStationUrl;
            if (!pocketStationInfo && subEl) subEl.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${esc(err.message)}</span>`;
            if (isManualSwitch) showPocketNotice("⚠️ " + esc(err.message), true);
            return false;
        }

        if (inFlightConnect && inFlightConnect.url === normUrl && !isManualSwitch) return await inFlightConnect.promise;

        const mySeq = ++pocketConnectSeq;
        const reqStartMs = Date.now();
        const prevUrl = activePocketStationUrl;
        const hadExistingStation = Boolean(pocketStationInfo);
        const stationChanged = normUrl !== prevUrl;

        if (!hadExistingStation) {
            activePocketStationUrl = normUrl;
            if (inp) inp.value = normUrl;
            renderSavedShopsBar();
        }
        if (subEl) subEl.textContent = `Connecting to ${formatShopChipLabel(normUrl)} & verifying 1-for-1 Bitcoin timechain Vault proof...`;

        const taskPromise = (async () => {
            try {
                const bundle = await withButtonBusy(
                    isBootAuto ? null : "btn-pocket-connect",
                    "VERIFYING...",
                    () => fetchAndVerifyStationBundle(normUrl, isManualSwitch, reqStartMs),
                    "SWITCH STATION"
                );
                if (!bundle || mySeq !== pocketConnectSeq) return false;

                if (stationChanged) {
                    dashboardRenderSeq++;
                    window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
                    walletStateSnap = null;
                    walletProofStatus = null;
                    lastPocketSyncAt = 0;
                    expiredPrepSyncTriggeredForWid = "";
                }

                activePocketStationUrl = normUrl;
                if (inp) inp.value = normUrl;
                pocketStationInfo = bundle.info;
                pocketUrlBinding = bundle.urlBind;
                pocketStationHealth = { ...bundle.health, vaultTimechain: bundle.vaultStatus };
                lastStationInfoVerifiedAt = Date.now();

                if (bundle.urlBind.ok && bundle.health.proofsOk && !bundle.health.confirmedDeficit) {
                    if (canPersistPrivatePrefs()) writeStorageStr(POCKET_STATION_KEY, normUrl);
                    rememberVerifiedShop(normUrl);
                } else {
                    renderSavedShopsBar();
                }
                renderStationTelemetryUi();
                if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
                else if (isManualSwitch) hidePocketNotice();

                if (unlockedAccount && C.isSessionUnlocked()) {
                    if (stationChanged || isManualSwitch || !walletStateSnap || lastPocketSyncAt < reqStartMs) {
                        await refreshPocketState(isManualSwitch);
                    }
                    refreshZapBoard(false).catch(() => {});
                }
                return true;
            } catch (err) {
                if (mySeq !== pocketConnectSeq) return false;
                const errTxt = (err && err.message) || "Could not connect to Station";
                if (hadExistingStation && stationChanged) {
                    if (inp) inp.value = prevUrl;
                    renderSavedShopsBar();
                    renderStationTelemetryUi();
                    showPocketNotice(`❌ Could not switch to <strong>${esc(formatShopChipLabel(normUrl))}</strong> (${esc(errTxt)}) — stayed connected to <strong>${esc(formatShopChipLabel(prevUrl))}</strong>.`, true);
                } else {
                    renderStationTelemetryUi();
                    if (subEl) subEl.innerHTML = `<span style="color:#be123c; font-weight:700;">❌ ${esc(errTxt)}</span>`;
                    if (isManualSwitch) showPocketNotice("❌ " + esc(errTxt), true);
                }
                return false;
            } finally {
                if (inFlightConnect && inFlightConnect.seq === mySeq) inFlightConnect = null;
            }
        })();

        inFlightConnect = { seq: mySeq, url: normUrl, promise: taskPromise };
        return await taskPromise;
    }

    async function ensurePocketStationReady(actionMode = "send") {
        if (!pocketStationInfo && navigator.onLine !== false) {
            await connectPocketStation(activePocketStationUrl, true, false);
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

    // --- 5. TOUCH + LAPTOP-KEY IMPORT PAD (15M IDLE / 3M BACKGROUND RAM GUARD) & UNLOCK ---
    function stopImportIdleTimer() {
        if (importIdleTimer) { clearTimeout(importIdleTimer); importIdleTimer = null; }
        importHiddenAtMs = 0;
    }

    function isImportScreenVisible() {
        const impScreen = byId("pocket-import-screen");
        return Boolean(impScreen && impScreen.style.display === "block");
    }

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
            if (hasActiveImportSecrets()) wipeTimedOutImportSession("🔒 Seed import pad automatically cleared from RAM after 15 minutes of inactivity.");
        }, IMPORT_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            if (hasActiveImportSecrets()) { importHiddenAtMs = Date.now(); maskImportChips(); }
        } else if (importHiddenAtMs > 0) {
            const elapsed = Date.now() - importHiddenAtMs;
            importHiddenAtMs = 0;
            if (elapsed > IMPORT_BG_WIPE_MS && hasActiveImportSecrets()) {
                wipeTimedOutImportSession("🔒 Seed import pad automatically cleared from RAM after 3 minutes in the background.");
            }
        }
    });

    window.addEventListener("pagehide", () => { if (hasActiveImportSecrets()) clearImportPadState(); });

    function touchActivity() {
        const C = core();
        if (unlockedAccount && C.isSessionUnlocked()) C.refreshSessionTimeout(() => lockPocketSession(true));
        else if (hasActiveImportSecrets()) touchImportPadActivity();
    }

    function resetPasswordFields() {
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach((id) => { const el = byId(id); if (el) el.type = "password"; });
        ["btn-show-unlock-pwd", "btn-show-import-pwd"].forEach((id) => { const btn = byId(id); if (btn) btn.textContent = "SHOW"; });
    }

    function clearImportPadState() {
        stopImportIdleTimer();
        importCheckSeq++;
        importChipsMasked = false;
        importDictLoadError = "";
        currentTouchPrefix = "";
        if (Array.isArray(importWords)) importWords.fill("");
        importWords = [];
        ["pay-import-pwd1", "pay-import-pwd2"].forEach((id) => { const el = byId(id); if (el) el.value = ""; });
        ["pay-import-chips", "pay-import-suggestions", "pay-import-pwd-meter"].forEach((id) => { const el = byId(id); if (el) el.innerHTML = ""; });
        resetPasswordFields();
    }

    function clearSensitiveInputs() {
        clearImportPadState();
        const uPwd = byId("pay-unlock-pwd");
        if (uPwd) uPwd.value = "";
    }

    function clearUnlockedPocketDom() {
        dashboardRenderSeq++;
        const addrEl = byId("pocket-addr-display");
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const badgeEl = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");
        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");

        if (addrEl) addrEl.textContent = "...";
        if (balEl) balEl.textContent = "0 nahs";
        if (subEl) subEl.textContent = "Ready to receive or top up nahs";
        if (badgeEl) { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = "🛡️ 1-FOR-1 PROOF: CHECKING..."; }
        if (porBox) { porBox.style.display = "none"; porBox.innerHTML = ""; }
        if (pendBox) { pendBox.style.display = "none"; pendBox.innerHTML = ""; }
        if (histEl) histEl.textContent = "No Pocket transfers yet on this Station.";
        if (peerAddrInp) { peerAddrInp.value = ""; peerAddrInp.dataset.stationUrl = ""; peerAddrInp.dataset.stationBoundAddr = ""; }
        if (peerNameInp) peerNameInp.value = "";
    }

    function resetUnlockedSessionState() {
        pocketRefreshSeq++;
        clearUnlockedPocketDom();
        window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        walletProofStatus = null;
        lastPocketSyncAt = 0;
        expiredPrepSyncTriggeredForWid = "";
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
        const C = core();
        clearSensitiveInputs();
        if (C.hasStoredVault()) { setActivePocketScreen("pocket-unlock-screen"); focusUnlockPasswordOnDesktop(); }
        else setActivePocketScreen("pocket-entry-screen");
        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
    }

    function ensureImportWordlistLoaded() {
        const C = core();
        importDictLoadError = "";
        renderImportSuggestions();
        if (C.isWordlistReady()) return;
        C.ensureWordlistReady().then(() => { importDictLoadError = ""; renderImportSuggestions(); }).catch((err) => {
            importDictLoadError = (err && err.message) || "Could not load BIP-39 dictionary.";
            renderImportSuggestions();
            showPocketNotice("⚠️ " + esc(importDictLoadError), true);
        });
    }

    function appendImportPrefixLetter(ch) {
        const C = core();
        if (!C.isWordlistReady() || importWords.length >= 24) return false;
        const allowed = C.getValidNextBip39Letters(currentTouchPrefix);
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

    function ensureImportKeyboardBound() {
        if (importKeyListenerBound) return;
        importKeyListenerBound = true;

        document.addEventListener("keydown", (e) => {
            if (!isImportScreenVisible() || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
            const activeEl = document.activeElement;
            const tag = activeEl && activeEl.tagName ? activeEl.tagName.toUpperCase() : "";
            if (
                tag === "TEXTAREA" ||
                tag === "SELECT" ||
                (tag === "INPUT" && activeEl.type !== "radio" && activeEl.type !== "checkbox")
            ) {
                return;
            }

            const C = core();
            if (!C.isWordlistReady()) return;
            const rawKey = String(e.key || "");
            const lowKey = rawKey.length === 1 ? rawKey.toLowerCase() : "";

            if (lowKey >= "a" && lowKey <= "z") {
                if (importWords.length < 24) {
                    e.preventDefault();
                    appendImportPrefixLetter(lowKey);
                }
                return;
            }

            if (rawKey === "Backspace") {
                if (currentTouchPrefix.length > 0) {
                    e.preventDefault();
                    deleteImportPrefixLetter();
                } else if (importWords.length > 0) {
                    e.preventDefault();
                    undoImportWord();
                }
                return;
            }

            if ((rawKey === " " || rawKey === "Enter") && currentTouchPrefix.length > 0) {
                e.preventDefault();
                const matches = C.matchBip39WordsByPrefix(currentTouchPrefix, 10);
                const chosen = matches.length === 1
                    ? matches[0]
                    : (matches.includes(currentTouchPrefix) ? currentTouchPrefix : "");
                if (chosen) commitImportWord(chosen);
            }
        });
    }

    function openImportScreen() {
        ensureImportKeyboardBound();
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
        delBtn.className = "az-key-btn";
        delBtn.style.cssText = "grid-column:span 2; background:#fdf6d8; color:#be123c;";
        delBtn.textContent = "⌫ DEL";
        delBtn.onclick = () => deleteImportPrefixLetter();
        pad.appendChild(delBtn);
        syncAzPadDeadKeys();
    }

    function syncAzPadDeadKeys() {
        const C = core();
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        const dictReady = C.isWordlistReady();
        const isFull = importWords.length >= 24;
        const allowed = new Set((!dictReady || isFull) ? [] : C.getValidNextBip39Letters(currentTouchPrefix));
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
        unBtn.style.margin = "auto";
        unBtn.textContent = `🔒 ${importWords.length} words hidden — Tap to view`;
        unBtn.onclick = () => { importChipsMasked = false; touchImportPadActivity(); renderImportChips(); };
        box.appendChild(unBtn);
    }

    function renderImportChips() {
        const C = core();
        const box = byId("pay-import-chips");
        const cntEl = byId("pay-import-counter");
        const len = importWords.length;
        const target = len <= 12 ? 12 : 24;
        const mySeq = ++importCheckSeq;

        if (cntEl) { cntEl.textContent = `${len} / ${target} WORDS SELECTED`; cntEl.style.color = "#0b4594"; }
        if (len === 12 || len === 24) {
            const snap = importWords.slice();
            C.validateMnemonic(snap).then((ok) => {
                snap.fill("");
                if (mySeq !== importCheckSeq || !cntEl) return;
                cntEl.textContent = ok ? `✓ ${len} / ${len} WORDS — BIP-39 CHECKSUM VERIFIED` : `⚠️ ${len} / ${len} WORDS — CHECKSUM MISMATCH (CHECK ORDER)`;
                cntEl.style.color = ok ? "#059669" : "#be123c";
            }).catch(() => { snap.fill(""); });
        }

        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span style="color:#94a3b8; font-size:11px; text-align:center; width:100%;">Tap letters below (or type A–Z + Space on laptop) to add each seed word...</span>`;
            return;
        }
        if (importChipsMasked) { maskImportChips(); return; }
        box.innerHTML = importWords.map((w, idx) => `<span class="seed-word-chip"><span style="color:#94a3b8; font-size:9.5px;">#${idx + 1}</span>${esc(w)}</span>`).join("");
    }

    function renderImportSuggestions() {
        const C = core();
        const strip = byId("pay-import-suggestions");
        syncAzPadDeadKeys();
        if (!strip) return;
        if (!C.isWordlistReady()) {
            if (importDictLoadError) {
                strip.innerHTML = `<span style="color:#be123c; font-size:11px; font-weight:700;">⚠️ Dictionary load failed</span> <button type="button" id="btn-retry-import-dict" class="zap-mini-btn">↻ RETRY</button>`;
                const retryBtn = byId("btn-retry-import-dict");
                if (retryBtn) retryBtn.onclick = () => ensureImportWordlistLoaded();
            } else {
                strip.innerHTML = `<span style="color:#b45309; font-size:11px; font-weight:700;">⏳ Loading SHA-256 verified BIP-39 dictionary...</span>`;
            }
            return;
        }
        if (importWords.length >= 24) { strip.innerHTML = `<span style="color:#059669; font-size:11px; font-weight:700;">✓ 24 words selected — create your Pocket password below.</span>`; return; }
        if (!currentTouchPrefix) { strip.innerHTML = `<span style="color:#64748b; font-size:11px;">Tap or type 1–4 letters to filter official BIP-39 words...</span>`; return; }
        const matches = C.matchBip39WordsByPrefix(currentTouchPrefix, 10);
        if (matches.length === 0) { strip.innerHTML = `<span style="color:#be123c; font-size:11px;">No BIP-39 word starts with "${esc(currentTouchPrefix.toUpperCase())}"</span>`; return; }

        strip.innerHTML = "";
        const lbl = document.createElement("span");
        lbl.style.cssText = "font-family:var(--font-mono); font-size:10.5px; font-weight:700; color:#0b4594; margin-right:3px;";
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
        importCheckSeq++;
        importChipsMasked = false;
        currentTouchPrefix = "";
        importWords.fill("");
        importWords = [];
        touchImportPadActivity();
        renderImportChips();
        renderImportSuggestions();
    }

    function updatePasswordMeter() {
        touchImportPadActivity();
        const C = core();
        const p1El = byId("pay-import-pwd1");
        const p2El = byId("pay-import-pwd2");
        const meterEl = byId("pay-import-pwd-meter");
        if (!p1El || !meterEl) return;
        const p1 = String(p1El.value || "").normalize("NFC");
        const p2 = p2El ? String(p2El.value || "").normalize("NFC") : "";
        if (!p1) { meterEl.innerHTML = ""; return; }
        const ev = C.evaluatePasswordStrength(p1);
        const matchHtml = p2.length > 0
            ? (p1 === p2 ? ` <span style="color:#059669;">• ✓ Passwords match</span>` : ` <span style="color:#be123c;">• ⏳ Confirm password does not match yet</span>`)
            : "";
        meterEl.innerHTML = `<span style="color:${ev.color};">${esc(ev.label)}:</span> <span style="color:#475569;">${esc(ev.hint)}</span>${matchHtml}`;
    }

    function wipeAllPocketLocalData() {
        const C = core();
        C.wipeStoredVaultAndSession();
        C.clearSessionOutpointsSpent();
        writeStorageStr(SAVED_PEERS_KEY, "");
        writeStorageStr(SAVED_SHOPS_KEY, "");
        writeStorageStr(POCKET_STATION_KEY, "");
        savedZapPeers = [];
        savedShops = [DEFAULT_STATION_URL];
        renderSavedShopsBar();
        renderZapCircleList();
    }

    async function activateUnlockedPocketSession(account, statelessMode, storageBlockedNotice = false) {
        const C = core();
        clearUnlockedPocketDom();
        unlockedAccount = account;
        isStatelessSession = Boolean(statelessMode);
        walletStateSnap = null;
        walletProofStatus = null;
        lastPocketSyncAt = 0;
        expiredPrepSyncTriggeredForWid = "";

        C.refreshSessionTimeout(() => lockPocketSession(true));
        clearSensitiveInputs();
        setActivePocketScreen("pocket-vault-panel");

        const badge = byId("pocket-storage-badge");
        if (badge) {
            badge.textContent = isStatelessSession
                ? "🔥 TEMPORARY RAM SESSION (WIPES ON LOCK OR TAB CLOSE)"
                : "🔒 SAVED PASSWORD-LOCKED POCKET (15M IDLE / 3M SCREEN-LOCK GUARD)";
            badge.style.color = isStatelessSession ? "#be123c" : "#059669";
        }

        const addrEl = byId("pocket-addr-display");
        if (addrEl) addrEl.innerHTML = formatAddressHighlight(account.address);
        renderZapCircleList();

        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
        else if (storageBlockedNotice) showPocketNotice("⚠️ Browser storage is blocked (Private Browsing detected). Your Pocket is open in Temporary RAM Mode for this tab.", false);
        else hidePocketNotice();

        if (!pocketStationInfo) await connectPocketStation(activePocketStationUrl, true, false);
        else {
            await refreshPocketState(false);
            refreshZapBoard(false).catch(() => {});
        }
    }

    async function handleFinalizeImport() {
        const C = core();
        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Select 12 or 24 seed words on the pad above (${importWords.length} selected).`, true);
            return;
        }
        const p1 = String((byId("pay-import-pwd1") || {}).value || "").normalize("NFC");
        const p2 = String((byId("pay-import-pwd2") || {}).value || "").normalize("NFC");
        const ev = C.evaluatePasswordStrength(p1);
        if (!ev.valid) { showPocketNotice(`⚠️ ${esc(ev.label)}: ${esc(ev.hint)}`, true); return; }
        if (p1 !== p2) { showPocketNotice("⚠️ Passwords do not match — type the same password in both boxes.", true); return; }

        const wantRamOnly = Boolean((byId("pay-mode-ram") || {}).checked);
        await withButtonBusy("btn-pay-finalize-import", "🔐 ENCRYPTING (600,000 ROUNDS)...", async () => {
            try {
                const wordsCopy = importWords.slice();
                const { account, persisted } = await C.importAndEncryptTaprootWallet(wordsCopy, p1, !wantRamOnly);
                wordsCopy.fill("");
                clearImportPadState();
                await activateUnlockedPocketSession(account, wantRamOnly || !persisted, !wantRamOnly && !persisted);
            } catch (err) {
                showPocketNotice("❌ " + esc((err && err.message) || "Could not import wallet"), true);
            }
        }, "🔐 LOCK & OPEN POCKET (bc1p)");
    }

    async function handleUnlockPocket() {
        const C = core();
        const pwdEl = byId("pay-unlock-pwd");
        const pwd = String((pwdEl && pwdEl.value) || "").normalize("NFC");
        if (!pwd) { showPocketNotice("⚠️ Enter your Pocket password.", true); if (pwdEl) pwdEl.focus(); return; }
        await withButtonBusy("btn-pay-unlock", "🔐 UNLOCKING...", async () => {
            try {
                const account = await C.unlockStoredTaprootWallet(pwd);
                if (pwdEl) pwdEl.value = "";
                await activateUnlockedPocketSession(account, false, false);
            } catch (err) {
                if (pwdEl) pwdEl.value = "";
                if (err && err.vaultWiped) { wipeAllPocketLocalData(); showPocketEntryOrUnlockScreen(); }
                else if (pwdEl) pwdEl.focus();
                showPocketNotice("❌ " + esc((err && err.message) || "Incorrect password"), true);
            }
        }, "🔓 UNLOCK POCKET");
    }

    function lockPocketSession(isAutoTimeout = false) {
        const wasStateless = Boolean(unlockedAccount && isStatelessSession);
        if (!isAutoTimeout && wasStateless && !confirm("You are in Temporary RAM Session mode. Locking erases this session from memory. Continue?")) {
            return;
        }
        const C = core();
        C.lockSessionRamKey();
        if (wasStateless) C.clearSessionOutpointsSpent();
        resetUnlockedSessionState();

        loadSavedShopsFromStorage();
        loadSavedZapPeersFromStorage();
        renderSavedShopsBar();
        renderZapCircleList();
        renderStationTelemetryUi();

        showPocketEntryOrUnlockScreen();
        if (isAutoTimeout) showPocketNotice("🔒 Pocket automatically locked for your safety due to inactivity or screen lock.", false);
        else clearTransientPocketNotice();
    }

    function wipePocketPrompt() {
        if (!confirm("Remove this saved daily Pocket (and saved Zap Circle peers) from your browser? Make sure you have your 12 paper backup words saved first.")) return;
        resetUnlockedSessionState();
        wipeAllPocketLocalData();
        renderStationTelemetryUi();
        showPocketEntryOrUnlockScreen();
        clearTransientPocketNotice();
    }

    // --- 6. POCKET STATE SYNC, SINGLE-PASS POR CHECK, COOLDOWNS & RECEIPTS ---
    function getUnlockedAccount() { return unlockedAccount; }
    function isUnlockedFor(addr) { return Boolean(unlockedAccount && core().isSessionUnlocked() && unlockedAccount.address === String(addr || "").toLowerCase()); }
    function isPocketActionBusy() { return pocketActionBusyCount > 0; }

    async function withPocketActionBusy(asyncFn) {
        pocketActionBusyCount++;
        try { return await asyncFn(); } finally { pocketActionBusyCount = Math.max(0, pocketActionBusyCount - 1); }
    }

    function getWalletStateSnap() { return walletStateSnap; }
    function getLastPocketSyncAt() { return lastPocketSyncAt; }

    function getPocketBalanceBig(snapOverride = walletStateSnap) {
        const C = core();
        return C.parseNonNegBigInt(
            (snapOverride && snapOverride.pocket_sync && snapOverride.pocket_sync.pocket_nahs) ??
            (snapOverride && snapOverride.pocket_bounds && snapOverride.pocket_bounds.pocket_nahs) ?? 0,
            C.MAX_NAH_SUPPLY
        ) ?? 0n;
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const C = core();
        const qBal = C.parseNonNegBigInt(quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs, C.MAX_NAH_SUPPLY);
        return qBal !== null ? qBal : getPocketBalanceBig();
    }

    function checkPocketDebitFeasibility(curBalBig, totalDebitBig, infoObj = pocketStationInfo, debitLabel = "total deducted") {
        const C = core();
        const minFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        if (curBalBig < totalDebitBig) {
            return {
                ok: false, enough: false, floorOk: true, minFloorBig,
                balWarnHtml: `<div style="color:#be123c; margin-top:4px;">⚠️ Insufficient Pocket balance — need <strong>${C.formatNahInt(totalDebitBig - curBalBig)}</strong> more to cover ${esc(debitLabel)} (${C.formatNahInt(curBalBig)} available).</div>`,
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
                : `<div style="color:#be123c; margin-top:4px;">⚠️ Remaining Pocket balance (${C.formatNahInt(remBig)}) cannot sit between 1 and ${C.formatNahInt(minFloorBig - 1n)} — keep at least <strong>${C.formatNahInt(minFloorBig)}</strong> or sweep your full balance.</div>`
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

    async function cancelPreparedWithdrawal(withdrawalId, btnEl = null) {
        const C = core();
        const wid = String(withdrawalId || "").trim().toLowerCase();
        if (!C.isHexStr(wid, 32) || !unlockedAccount || !pocketStationInfo) return false;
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
                showPocketNotice("⚠️ " + esc((err && err.message) || "Could not cancel prepared withdrawal lock"), true);
            }
            await refreshPocketState(false);
            window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
        });
        return ok;
    }

    async function fetchPocketTimechainCoins(forceTipRefresh = false) {
        const C = core();
        if (!unlockedAccount) throw new Error("Unlock your Pocket first.");
        const myAddr = unlockedAccount.address;

        if (forceTipRefresh) {
            await Promise.all([C.fetchMempoolTipHeight(true).catch(() => 0), C.fetchNahIndexerTipHeight(true).catch(() => 0)]);
        }

        const base = await C.fetchCrossVerifiedTimechainCoins(myAddr);
        const rawNah = base.nahCoins || [];
        const rawFee = base.btcFeeCoins || [];

        if (rawNah.length === 0 && rawFee.length === 0) {
            return {
                synced_tip: base.tipHeight, nah_coins: [], deposit_btc_fee_coins: [], btc_fee_coins: [],
                confirming_coins: base.confirmingCoins || [], incoming_confirming_nah: base.incomingConfirmingNah || 0n,
                locked_nah_coins_count: 0, locked_nah_total: 0n,
                locked_btc_fee_coins_count: 0, locked_btc_fee_sats: 0n,
                cloud_unverified_fee_coins_count: 0, cloud_unverified_fee_sats: 0n
            };
        }

        let availNah = rawNah;
        let availWithdrawFee = rawFee;
        let availDepositFee = rawFee;
        let lockedNahCnt = 0;
        let lockedNahTot = 0n;
        let lockedFeeCnt = 0;
        let lockedFeeSats = 0n;
        let cloudUnverifiedCnt = 0;
        let cloudUnverifiedSats = 0n;

        if (activePocketStationUrl) {
            const orderedHints = [];
            const seenHints = new Set();
            const pushHint = (op) => {
                if (op && !seenHints.has(op) && orderedHints.length < 32) { seenHints.add(op); orderedHints.push(op); }
            };

            const ascFee = rawFee.slice().sort((a, b) => C.cmpBigAsc(a.sats, b.sats));
            const maxMulti = C.MAX_USER_SAT_INPUTS_PER_WITHDRAW;
            ascFee.slice(0, 24).forEach((c) => pushHint(c.outpoint));
            ascFee.slice().reverse().slice(0, maxMulti).forEach((c) => pushHint(c.outpoint));
            ascFee.slice(24).forEach((c) => pushHint(c.outpoint));
            rawNah.forEach((c) => pushHint(c.outpoint));

            const stCoins = await fetchStationJson(
                activePocketStationUrl,
                `/station/v1/coins/${encodeURIComponent(myAddr)}?sat_hints=${encodeURIComponent(orderedHints.join(","))}`,
                10000
            ).catch(() => null);

            if (stCoins && typeof stCoins === "object") {
                const stNahSet = new Set((stCoins.nah_coins || []).map((c) => String((c && c.outpoint) || "").toLowerCase()));
                const stFeeSet = new Set((stCoins.btc_fee_coins || []).map((c) => String((c && c.outpoint) || "").toLowerCase()));
                const syncMode = String((pocketStationInfo && pocketStationInfo.sync_mode) || "").toUpperCase();
                const isExplorerBacked = syncMode !== "SOVEREIGN_NODE";
                const pendDeps = (walletStateSnap && Array.isArray(walletStateSnap.pending_deposits)) ? walletStateSnap.pending_deposits : [];
                const hasPendingDeposits = pendDeps.length > 0;

                if (!isExplorerBacked || stNahSet.size > 0 || (hasPendingDeposits && rawNah.length <= pendDeps.length)) {
                    availNah = [];
                    for (const nc of rawNah) {
                        if (stNahSet.has(nc.outpoint)) availNah.push(nc);
                        else { lockedNahCnt++; lockedNahTot += nc.nah; }
                    }
                }

                availWithdrawFee = [];
                const lockedFeeOps = new Set();
                for (const fc of rawFee) {
                    if (stFeeSet.has(fc.outpoint)) {
                        availWithdrawFee.push(fc);
                    } else if (!seenHints.has(fc.outpoint)) {
                        continue;
                    } else if (isExplorerBacked && (await C.isOpenRunestoneOutpoint(fc.txid, fc.vout, fc.blockHeight))) {
                        cloudUnverifiedCnt++;
                        cloudUnverifiedSats += fc.sats;
                    } else {
                        lockedFeeOps.add(fc.outpoint);
                        lockedFeeCnt++;
                        lockedFeeSats += fc.sats;
                    }
                }
                availDepositFee = rawFee.filter((fc) => !lockedFeeOps.has(fc.outpoint));
            }
        }

        return {
            synced_tip: base.tipHeight, nah_coins: availNah, deposit_btc_fee_coins: availDepositFee,
            btc_fee_coins: availWithdrawFee, confirming_coins: base.confirmingCoins || [],
            incoming_confirming_nah: base.incomingConfirmingNah || 0n,
            locked_nah_coins_count: lockedNahCnt, locked_nah_total: lockedNahTot,
            locked_btc_fee_coins_count: lockedFeeCnt, locked_btc_fee_sats: lockedFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedCnt, cloud_unverified_fee_sats: cloudUnverifiedSats
        };
    }

    async function refreshPocketState(isManual = false) {
        const C = core();
        if (!unlockedAccount || !C.isSessionUnlocked()) return false;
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
        const shouldRefreshInfo = Boolean(isManual || (reqStartMs - lastStationInfoVerifiedAt) >= INFO_POR_REFRESH_TTL_MS);

        try {
            const [stSnap, freshInfo] = await Promise.all([
                fetchStationJson(myStUrl, `/station/v1/state/${encodeURIComponent(myAddr)}`, 10000),
                shouldRefreshInfo ? fetchStationJson(myStUrl, "/station/v1/info", 10000).catch(() => null) : Promise.resolve(null)
            ]);
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            let infoRootCheck = null;
            if (freshInfo && typeof freshInfo === "object" && freshInfo.vault_address && freshInfo.station_pubkey_hex) {
                const prevPk = String(pocketStationInfo.station_pubkey_hex || "").toLowerCase();
                const prevVault = String(pocketStationInfo.vault_address || "").toLowerCase();
                const nextPk = String(freshInfo.station_pubkey_hex || "").toLowerCase();
                const nextVault = String(freshInfo.vault_address || "").toLowerCase();

                if ((prevPk && nextPk !== prevPk) || (prevVault && nextVault !== prevVault)) {
                    walletProofStatus = { ok: false, equivocation: true, reason: "Station changed its signing public key or Bitcoin timechain Vault address mid-session." };
                    pocketStationHealth = { proofsOk: false, equivocation: true, confirmedDeficit: false, explorerOfflineOnly: false, reserveHealthy: false, reason: walletProofStatus.reason };
                    renderStationTelemetryUi();
                    await renderPocketDashboardUi();
                    showPocketNotice(`🚨 <strong>Security Alert:</strong> ${esc(walletProofStatus.reason)}`, true);
                    return false;
                }

                const freshBind = C.inspectStationUrlBinding(myStUrl, freshInfo.public_url);
                const freshBindUrl = freshBind.bindUrl || String(freshInfo.public_url || "").trim();
                if (!isSameSignedPorRootEnvelope(freshInfo.por_root, stSnap && stSnap.por_proof)) {
                    infoRootCheck = await verifyRootEnvelopeDetailed(freshInfo.por_root, freshInfo.station_pubkey_hex, freshInfo.vault_address, freshBindUrl, reqStartMs);
                }
                pocketStationInfo = freshInfo;
                pocketUrlBinding = freshBind;
                lastStationInfoVerifiedAt = Date.now();
            }

            const bindUrl = (pocketUrlBinding && pocketUrlBinding.bindUrl) || String(pocketStationInfo.public_url || "").trim();
            const expBalBig = getPocketBalanceBig(stSnap);
            const leafProof = await verifyLeafProofDetailed(stSnap && stSnap.por_proof, myAddr, pocketStationInfo.station_pubkey_hex, pocketStationInfo.vault_address, expBalBig, bindUrl, reqStartMs);

            const combinedProof = (infoRootCheck && !infoRootCheck.ok) ? infoRootCheck : leafProof;
            const reqLiab = leafProof.ok ? leafProof.totalLiabilitiesNah : (C.parseNonNegBigInt(pocketStationInfo.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? expBalBig);
            const vaultTc = await getCachedOrFreshVaultTimechainStatus(pocketStationInfo.vault_address, reqLiab, Boolean(isManual), !isManual);
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            walletStateSnap = stSnap;
            walletProofStatus = combinedProof;
            lastPocketSyncAt = Date.now();
            pocketStationHealth = {
                ...buildCombinedReserveHealth(pocketStationInfo, pocketUrlBinding, combinedProof, vaultTc, (stSnap && stSnap.por_proof) || pocketStationInfo.por_root),
                vaultTimechain: vaultTc
            };

            if (stSnap && Array.isArray(stSnap.recent_transfers)) harvestPeersFromTransfers(stSnap.recent_transfers, myAddr);

            renderStationTelemetryUi();
            await renderPocketDashboardUi();

            if (isManual && !pendingDeepLinkUri) hidePocketNotice();
            if (pendingDeepLinkUri && !maybeConsumePendingDeepLink()) renderPendingDeepLinkNotice(false);
            return true;
        } catch (err) {
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr)) return false;
            if (isManual) showPocketNotice("❌ " + esc((err && err.message) || "Could not sync Pocket state"), true);
            else if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
            await renderPocketDashboardUi();
            return false;
        }
    }

    async function renderPocketDashboardUi() {
        const C = core();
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
        if (balEl) balEl.textContent = C.formatNahInt(balBig);

        const gate = getPocketStationGate();
        const h = pocketStationHealth || {};
        const vTc = h.vaultTimechain || null;

        if (badgeEl) {
            if (!walletStateSnap) { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = navigator.onLine === false ? "⚠️ CONNECTION LOST" : "🛡️ 1-FOR-1 PROOF: SYNCING..."; }
            else if (gate.severeAlert || !gate.urlOk) { badgeEl.className = "pill-badge pill-orange"; badgeEl.textContent = "🚨 RESERVE PROOF ALERT"; }
            else if (gate.reserveHealthy) { badgeEl.className = "pill-badge pill-green"; badgeEl.textContent = "✓ 1-FOR-1 BITCOIN TIMECHAIN VERIFIED"; }
            else if (pocketStationInfo && pocketStationInfo.indexer_synced === false) { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = "⏳ STATION SYNCING TIMECHAIN"; }
            else { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = "⏳ PROOF SIGNED • RETRYING TIMECHAIN"; }
        }

        if (porBox && pocketStationInfo) {
            const newestPor = getNewestVerifiedPorMeta();
            const totLiab = C.parseNonNegBigInt((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
            const porSeq = (newestPor && newestPor.por_seq) || 1;
            const vAddr = pocketStationInfo.vault_address;

            let timechainVaultLine = `<strong style="color:#fde68a;">Timechain explorer check pending</strong>`;
            if (vTc && vTc.reachable) {
                const totV = vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n;
                const memV = vTc.mempoolVaultNah ?? 0n;
                timechainVaultLine = memV > 0n
                    ? `<strong style="color:#00f0ff;">${C.formatNahInt(totV)}</strong> verified on Bitcoin timechain (${C.formatNahInt(vTc.confirmedVaultNah)} 3+ conf + ${C.formatNahInt(memV)} Vault change confirming)`
                    : `<strong style="color:#00f0ff;">${C.formatNahInt(vTc.confirmedVaultNah)}</strong> confirmed on Bitcoin timechain`;
            }

            porBox.innerHTML = `
                <div style="color:#fada5e; font-weight:700; margin-bottom:3px;">🛡️ Sparse Merkle-Sum Proof #${esc(porSeq)}</div>
                <div>• Your Verified Leaf: <strong style="color:#00f0ff;">${C.formatNahInt(balBig)}</strong></div>
                <div>• Total Station Owed: <strong>${C.formatNahInt(totLiab)}</strong></div>
                <div>• Bitcoin Timechain Vault: ${timechainVaultLine}</div>
                <div style="margin-top:4px; word-break:break-all;">
                    • Vault Address: <a href="https://mempool.space/address/${esc(vAddr)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${shortAddress(vAddr)} ↗</a>
                </div>
                <div style="margin-top:3px; color:${gate.severeAlert ? "#fda4af" : "#6ee7b7"}; font-weight:700;">
                    ${esc(gate.reason || h.reason || "1-for-1 backed on the Bitcoin timechain")}
                </div>
            `;
        }

        if (subEl) {
            if (isColdRegisterUnlocked()) {
                subEl.innerHTML = `<span style="color:#fada5e;">❄️ Station Cold Register Address — open 🏪 MERCHANT for live counter POS.</span>`;
            } else if (!walletStateSnap) {
                subEl.textContent = navigator.onLine === false ? "Reconnect to sync Pocket balance with your Station." : "Syncing Pocket state with Station...";
            } else {
                const { baseFloorBig, openFloorBig, minTapBig, minKeepOpenZapBig, minFirstZapReadyBig } = getPocketZapFloorBounds(pocketStationInfo);
                const maxPartial = C.parseNonNegBigInt(walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_partial_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                const maxSpend = C.parseNonNegBigInt(walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;

                if (balBig === 0n) {
                    subEl.textContent = minFirstZapReadyBig > openFloorBig
                        ? `0-Balance Pocket • Min ${C.formatNahInt(openFloorBig)} to open (${minFirstZapReadyBig.toLocaleString("en-US")}+ nahs to zap & stay open)`
                        : `0-Balance Pocket • Min ${C.formatNahInt(openFloorBig)} first zap or top-up to open`;
                } else if (balBig < minKeepOpenZapBig || maxPartial === 0n) {
                    const shortfall = minKeepOpenZapBig > balBig ? (minKeepOpenZapBig - balBig) : 1n;
                    subEl.textContent = maxSpend >= minTapBig
                        ? `Keep-Open Zap Floor: ${C.formatNahInt(minKeepOpenZapBig)} (+${C.formatNahInt(shortfall)} more) • Full Sweep: ${C.formatNahInt(maxSpend)}`
                        : `Below ${C.formatNahInt(minKeepOpenZapBig)} zap floor • Top up +${C.formatNahInt(shortfall)} more to zap`;
                } else if (maxSpend > maxPartial) {
                    subEl.textContent = `Zap Budget (Keep Open): ${C.formatNahInt(maxPartial)} • Full Sweep: ${C.formatNahInt(maxSpend)}`;
                } else {
                    subEl.textContent = `1-Tap Zap Budget: ${C.formatNahInt(maxPartial)} • Min Open Balance: ${C.formatNahInt(baseFloorBig)}`;
                }
            }
        }

        if (pendBox) {
            const deps = (walletStateSnap && Array.isArray(walletStateSnap.pending_deposits)) ? walletStateSnap.pending_deposits : [];
            const wds = (walletStateSnap && Array.isArray(walletStateSnap.pending_withdrawals)) ? walletStateSnap.pending_withdrawals : [];
            if (deps.length === 0 && wds.length === 0) {
                pendBox.style.display = "none"; pendBox.innerHTML = "";
            } else {
                const cards = deps.map((d) => `
                    <div class="pending-card pending-topup flex-between">
                        <div>
                            <strong style="color:#065f46;">📥 Top-Up Confirming (+${C.formatNahInt(d.amount_nah)})</strong>
                            <div style="font-size:10.5px; color:#047857;">Credits automatically after 3 Bitcoin timechain confirmations.</div>
                        </div>
                        <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn" style="text-decoration:none;">Tx ↗</a>
                    </div>
                `);
                const cd = getLivePocketCooldowns();
                for (const w of wds) {
                    if (w.status === "PREPARED") {
                        const remLbl = cd.prepExpiresInSec > 0 ? `${cd.prepExpiresInSec}s left` : "expiring...";
                        cards.push(`
                            <div class="pending-card flex-between" style="background:#fff1f2; border-color:#fb7185;">
                                <div>
                                    <strong style="color:#881337;">⏳ Prepared Withdrawal Lock (-${C.formatNahInt(w.amount_nah)} • ${esc(remLbl)})</strong>
                                    <div style="font-size:10.5px; color:#9f1239;">Finish confirming in Withdraw or cancel to release your fee coin.</div>
                                </div>
                                <button type="button" class="zap-mini-btn" data-cancel-prep-wid="${esc(w.withdrawal_id)}" style="color:#be123c; border-color:#fb7185;">✕ CANCEL</button>
                            </div>
                        `);
                    } else {
                        cards.push(`
                            <div class="pending-card flex-between">
                                <div>
                                    <strong style="color:#0b4594;">📤 Bitcoin Timechain Withdrawal Confirming (-${C.formatNahInt(w.amount_nah)})</strong>
                                    <div style="font-size:10.5px; color:#475569;">To ${shortAddress(w.recipient_address)} • 3-conf finality tracking</div>
                                </div>
                                <a href="https://mempool.space/tx/${esc(w.txid)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn" style="text-decoration:none;">Tx ↗</a>
                            </div>
                        `);
                    }
                }
                pendBox.style.display = "block";
                pendBox.innerHTML = `<div class="sub-heading">⏳ ACTIVE BITCOIN TIMECHAIN SETTLEMENTS</div>${cards.join("")}`;
                pendBox.querySelectorAll("button[data-cancel-prep-wid]").forEach((btn) => {
                    btn.onclick = () => { touchActivity(); cancelPreparedWithdrawal(btn.getAttribute("data-cancel-prep-wid"), btn); };
                });
            }
        }

        renderZapCircleList();

        if (histEl) {
            const txs = (walletStateSnap && Array.isArray(walletStateSnap.recent_transfers)) ? walletStateSnap.recent_transfers : [];
            if (!txs.length || !pocketStationInfo) { histEl.textContent = "No Pocket transfers recorded yet on this Station."; return; }
            const stPkHex = pocketStationInfo.station_pubkey_hex;
            const rows = [];
            for (const tx of txs.slice(0, 16)) {
                const sigOk = await C.verifyPaymentReceipt(tx, stPkHex);
                if (myRenderSeq !== dashboardRenderSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return;
                const rail = String(tx.rail || "").toUpperCase();
                const isDep = rail === "POCKET_DEPOSIT";
                const isWd = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
                const isSent = !isDep && String(tx.sender_address || "").toLowerCase() === myAddr;
                const isIncomingOnChainWd = isWd && !isSent;

                const peerAddr = isSent ? tx.recipient_address : tx.sender_address;
                const peerHandle = findSavedPeerHandle(peerAddr);
                const peerDisplay = peerHandle ? `${esc(peerHandle)} (${shortAddress(peerAddr)})` : shortAddress(peerAddr);

                let sign = isSent ? "-" : "+";
                let color = isSent ? "#be123c" : "#059669";
                let actionDesc;

                if (isDep) actionDesc = "📥 Bitcoin Timechain Top-Up Credited";
                else if (isIncomingOnChainWd) { sign = "💎 "; color = "#0b4594"; actionDesc = `⛓️ Bitcoin Timechain Payout from ${peerDisplay} (to your bc1p wallet)`; }
                else if (isWd) actionDesc = `📤 Bitcoin Timechain Payout to ${String(peerAddr || "").toLowerCase() === myAddr ? "Self" : peerDisplay}`;
                else if (isSent) actionDesc = `⚡ Zapped ${peerDisplay}`;
                else actionDesc = `⚡ Received from ${peerDisplay}`;

                const feeBig = C.parseNonNegBigInt(tx.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                const feeNote = (isSent && feeBig > 0n) ? ` • Fee: ${C.formatNahInt(feeBig)}` : "";

                rows.push(`
                    <div class="receipt-row flex-between">
                        <div style="min-width:0; flex:1;">
                            <strong style="font-family:var(--font-mono); color:${color};">${sign}${C.formatNahInt(tx.amount_nah)}</strong>
                            ${renderReceiptCodeAndProofHtml(tx, myStUrl, sigOk)}
                            <div style="font-size:11px; color:#475569; margin-top:2px;">${actionDesc}${esc(feeNote)}</div>
                        </div>
                        <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${esc(formatLocalTime(tx.created_at))}</span>
                    </div>
                `);
            }
            if (myRenderSeq === dashboardRenderSeq && isUnlockedFor(myAddr)) histEl.innerHTML = rows.join("");
        }
    }

    // --- 7. ZAP CIRCLE (SAVED + RECENT PEERS) & ACTIVE STATION POCKETS BOARD ---
    function loadSavedZapPeersFromStorage() {
        const C = core();
        const raw = readStorageStr(SAVED_PEERS_KEY);
        const out = [];
        if (raw) {
            try {
                const arr = JSON.parse(raw);
                if (Array.isArray(arr)) {
                    for (const p of arr) {
                        if (!p || typeof p !== "object") continue;
                        const addr = String(p.address || "").trim().toLowerCase();
                        if (!C.isValidP2trAddress(addr) || out.some((x) => x.address === addr)) continue;
                        out.push({ address: addr, handle: C.truncateUtf8Str(p.handle || "", 28), stationUrl: C.normalizeOptionalStationUrl(p.stationUrl || "", true) });
                        if (out.length >= 32) break;
                    }
                }
            } catch (e) {}
        }
        savedZapPeers = out;
    }

    function saveZapPeersToStorage() {
        if (!canPersistPrivatePrefs()) return;
        writeStorageStr(SAVED_PEERS_KEY, JSON.stringify(savedZapPeers.slice(0, 32)));
    }

    function findSavedPeer(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        return savedZapPeers.find((p) => p.address === clean) || null;
    }

    function findSavedPeerHandle(addr) {
        const p = findSavedPeer(addr);
        return (p && p.handle) ? p.handle : "";
    }

    function harvestPeersFromTransfers(txList, myAddr) {
        const C = core();
        const coldAddr = getStationColdAddress(pocketStationInfo);
        let changed = false;
        for (const tx of (txList || [])) {
            if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
            const s = String(tx.sender_address || "").toLowerCase();
            const r = String(tx.recipient_address || "").toLowerCase();
            const peer = s === myAddr ? r : (r === myAddr ? s : "");
            if (!peer || peer === myAddr || peer === coldAddr || !C.isValidP2trAddress(peer)) continue;
            if (C.getForbiddenRecipientReason(peer, pocketStationInfo)) continue;
            if (!savedZapPeers.some((x) => x.address === peer) && savedZapPeers.length < 32) {
                savedZapPeers.push({ address: peer, handle: "", stationUrl: "" });
                changed = true;
            }
        }
        if (changed) saveZapPeersToStorage();
    }

    function handleAddZapPeerForm() {
        const C = core();
        touchActivity();
        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        if (!addrInp) return;

        let cleanAddr = "";
        let stUrl = String(addrInp.dataset.stationUrl || "").trim();
        let memoName = "";
        try {
            const parsed = C.tryParseNahInput(addrInp.value, activePocketStationUrl, true);
            cleanAddr = parsed.address;
            if (parsed.isUri && parsed.decoded) { stUrl = parsed.decoded.station_url || stUrl; memoName = parsed.decoded.memo || ""; }
        } catch (err) { showPocketNotice("⚠️ " + esc(err.message), true, true); return; }

        const addrErr = C.explainInvalidRecipientAddress(cleanAddr, pocketStationInfo);
        if (addrErr) { showPocketNotice("⚠️ " + esc(addrErr), true, true); return; }
        if (unlockedAccount && cleanAddr === unlockedAccount.address) { showPocketNotice("⚠️ That is your own Pocket bc1p address.", true, true); return; }

        const handle = C.truncateUtf8Str((nameInp && nameInp.value) || memoName || "", 28);
        const normSt = C.normalizeOptionalStationUrl(stUrl, true);
        const existing = findSavedPeer(cleanAddr);
        if (existing) { existing.handle = handle; if (normSt) existing.stationUrl = normSt; }
        else { savedZapPeers.unshift({ address: cleanAddr, handle, stationUrl: normSt }); if (savedZapPeers.length > 32) savedZapPeers.length = 32; }
        saveZapPeersToStorage();

        addrInp.value = ""; addrInp.dataset.stationUrl = ""; addrInp.dataset.stationBoundAddr = "";
        if (nameInp) nameInp.value = "";
        clearTransientPocketNotice();
        renderZapCircleList();
    }

    function removeSavedZapPeer(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        savedZapPeers = savedZapPeers.filter((p) => p.address !== clean);
        saveZapPeersToStorage();
        renderZapCircleList();
    }

    function buildPeerZapTargetUri(peerObj) {
        return core().encodeNahPaymentUri({ recipientAddress: peerObj.address, stationUrl: peerObj.stationUrl || activePocketStationUrl, memo: peerObj.handle || "" });
    }

    function renderZapCircleList() {
        const el = byId("pocket-zap-circle-list");
        if (!el) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const visible = savedZapPeers.filter((p) => p.address !== myAddr);
        if (visible.length === 0) { el.textContent = "Peers you zap or save appear here for 1-tap zapping."; return; }
        el.innerHTML = visible.slice(0, 14).map((p) => {
            const title = p.handle ? esc(p.handle) : shortAddress(p.address);
            const sub = p.handle ? `<div class="zap-peer-addr">${shortAddress(p.address)}</div>` : "";
            return `
                <div class="zap-peer-row">
                    <div class="zap-peer-meta"><div class="zap-peer-handle">${title}</div>${sub}</div>
                    <div class="zap-peer-actions">
                        <button type="button" class="zap-inline-btn" data-zap-addr="${esc(buildPeerZapTargetUri(p))}">⚡ ZAP</button>
                        <button type="button" class="zap-mini-btn" data-name-peer="${esc(p.address)}" title="Label peer">🏷️</button>
                        <button type="button" class="zap-mini-btn" data-remove-peer="${esc(p.address)}" title="Remove peer" style="color:#be123c; border-color:#fb7185;">✕</button>
                    </div>
                </div>
            `;
        }).join("");
    }

    async function refreshZapBoard(isManual = false) {
        const C = core();
        const el = byId("pocket-zap-board-list");
        if (!el) return;
        if (navigator.onLine === false) { el.textContent = "Reconnect to view verified Station check-ins."; return; }
        if (!pocketStationInfo) { el.textContent = "Connect to a Station to load active Pockets."; return; }
        const coldAddr = getStationColdAddress(pocketStationInfo);
        if (!C.isValidP2trAddress(coldAddr) || C.getForbiddenRecipientReason(coldAddr, pocketStationInfo)) {
            el.textContent = "This Station has not configured a public check-in register address yet.";
            return;
        }

        const mySeq = ++boardRefreshSeq;
        const stUrl = activePocketStationUrl;
        const stPkHex = pocketStationInfo.station_pubkey_hex;
        if (isManual) el.textContent = "Verifying Schnorr-signed Station check-ins...";

        try {
            const st = await fetchStationJson(stUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 9500);
            if (mySeq !== boardRefreshSeq || stUrl !== activePocketStationUrl) return;

            const txs = Array.isArray(st && st.recent_transfers) ? st.recent_transfers : [];
            const members = [];
            const seen = new Set();

            for (const tx of txs) {
                if (!tx || String(tx.rail || "").trim().toUpperCase() !== "POCKET_TO_POCKET") continue;
                if (String(tx.recipient_address || "").toLowerCase() !== coldAddr) continue;
                const sender = String(tx.sender_address || "").toLowerCase();
                if (!sender || sender === coldAddr || seen.has(sender) || !C.isValidP2trAddress(sender)) continue;
                if (C.getForbiddenRecipientReason(sender, pocketStationInfo)) continue;
                if (!(await C.verifyPaymentReceipt(tx, stPkHex))) continue;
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
                const label = isMe ? `${savedName ? esc(savedName) + " " : ""}<span style="color:#059669;">(YOU)</span>` : (savedName ? esc(savedName) : shortAddress(m.address));
                const subAddr = (isMe || savedName) ? `${shortAddress(m.address)} • ` : "";
                const zapUri = C.encodeNahPaymentUri({ recipientAddress: m.address, stationUrl: stUrl, memo: savedName || "" });
                const zapBtn = isMe
                    ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(m.address)}">📋 COPY</button>`
                    : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP</button><button type="button" class="zap-mini-btn" data-name-peer="${esc(m.address)}" title="Save to Zap Circle">🏷️</button>`;

                return `<div class="zap-peer-row"><div class="zap-peer-meta"><div class="zap-peer-handle">${label}</div><div class="zap-peer-addr">${subAddr}Checked in ${esc(formatLocalTime(m.lastSeen))}</div></div><div class="zap-peer-actions">${zapBtn}</div></div>`;
            }).join("");
        } catch (err) {
            if (mySeq === boardRefreshSeq) el.textContent = "Could not load Station check-in board right now.";
        }
    }

    async function prepareBoardCheckInUri() {
        const C = core();
        touchActivity();
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return "";
        const coldAddr = getStationColdAddress(pocketStationInfo);
        if (!C.isValidP2trAddress(coldAddr) || C.getForbiddenRecipientReason(coldAddr, pocketStationInfo)) {
            showPocketNotice("⚠️ This Station has not configured a check-in register address yet.", true, true);
            return "";
        }
        if (!walletStateSnap && navigator.onLine !== false) await refreshPocketState(false);

        const { baseFloorBig, openFloorBig, minTapBig, minTapFeeBig, minTapTotalDebitBig, minKeepOpenZapBig, minFirstZapReadyBig } = getPocketZapFloorBounds(pocketStationInfo);
        const curBal = getPocketBalanceBig();
        const canCheckIn = curBal === minTapTotalDebitBig || curBal >= minKeepOpenZapBig;

        if (walletStateSnap && !canCheckIn) {
            const feeBreakdown = minTapFeeBig > 0n ? ` + ${C.formatNahInt(minTapFeeBig)} fee` : "";
            if (curBal === 0n) {
                showPocketNotice(`⚠️ <strong>Need ${C.formatNahInt(minFirstZapReadyBig)} to Check In:</strong> Your Pocket balance is <strong>0 nahs</strong>. Top up or receive at least <strong>${C.formatNahInt(minFirstZapReadyBig)}</strong> (${C.formatNahInt(openFloorBig)} open minimum + ${C.formatNahInt(minTapBig)} check-in zap${feeBreakdown}) to check in while keeping your Pocket open.`, true, true);
            } else {
                const needMore = minKeepOpenZapBig > curBal ? (minKeepOpenZapBig - curBal) : 1n;
                showPocketNotice(`⚠️ <strong>Need ${C.formatNahInt(minKeepOpenZapBig)} to Check In:</strong> Your Pocket holds <strong>${C.formatNahInt(curBal)}</strong>, so a ${C.formatNahInt(minTapBig)} check-in zap${feeBreakdown} would drop your balance below the <strong>${C.formatNahInt(baseFloorBig)}</strong> open minimum. Receive or top up at least <strong>+${C.formatNahInt(needMore)}</strong> more first.`, true, true);
            }
            return "";
        }
        return C.encodeNahPaymentUri({ recipientAddress: coldAddr, amountNah: minTapBig, stationUrl: activePocketStationUrl, memo: "Board Check-In" });
    }

    const pocketApi = {
        DEFAULT_STATION_URL, POCKET_STATION_KEY, POS_STATION_KEY, HIGH_MINER_FEE_WARN_SATS,
        EVT_TEARDOWN_DRAWERS, EVT_UNLOCK_DEEPLINK, EVT_WITHDRAW_LOCK_CLEARED,
        byId, esc, initTactilePressEngine, bindEnterKey, scrollElementIntoViewSmooth,
        readStorageStr, writeStorageStr, canPersistPosStation, copyTextWithFeedback,
        formatInputDigitsAsNah, formatAddressHighlight, shortAddress, formatLocalTime,
        formatFeeRatePlain, formatShopChipLabel, buildAcquireNahLinksHtml, buildReceiptProofUrl,
        renderReceiptCodeAndProofHtml, renderQrModeStage, setNoticeBox, renderErrorNoticeHtml,
        showPocketNotice, hidePocketNotice, withButtonBusy,
        getPendingDeepLinkUri, setPendingDeepLinkUri, clearAddressBarDeepLink,
        renderPendingDeepLinkNotice, retryPendingDeepLinkNow, maybeConsumePendingDeepLink,
        loadSavedShopsFromStorage, renderSavedShopsBar, removeSavedShop,
        getActivePocketStationUrl, setActivePocketStationUrl, getPocketStationInfo,
        getPocketStationGate, getStationColdAddress, getPolicyBound, getEffectiveOpenFloor,
        getPocketZapFloorBounds, isSponsoredWithdrawReadyOnStation, isTimechainRailPreference,
        serverTsToLocalMs, buildSafeBoundSwitchBtn, describeStationStatus,
        fetchStationJson, postStationJson, postSignedPocketAction,
        fetchAndVerifyStationBundle, verifyPosStateProof, connectPocketStation, ensurePocketStationReady,
        touchActivity, resetPasswordFields, clearImportPadState, clearSensitiveInputs,
        showPocketEntryOrUnlockScreen, openImportScreen, maskImportChips, undoImportWord,
        clearAllImportWords, updatePasswordMeter, handleFinalizeImport, handleUnlockPocket,
        lockPocketSession, wipePocketPrompt, getUnlockedAccount, isUnlockedFor,
        isColdRegisterUnlocked, isPocketActionBusy, withPocketActionBusy, getWalletStateSnap,
        getLastPocketSyncAt, getPocketBalanceBig, resolveQuotedPocketBalance,
        checkPocketDebitFeasibility, getLivePocketCooldowns, checkExpiredPreparedLock,
        cancelPreparedWithdrawal, fetchPocketTimechainCoins, refreshPocketState,
        loadSavedZapPeersFromStorage, findSavedPeer, findSavedPeerHandle, handleAddZapPeerForm,
        removeSavedZapPeer, refreshZapBoard, prepareBoardCheckInUri
    };

    Object.freeze(pocketApi);
    window.NahPayPocket = pocketApi;
})();
