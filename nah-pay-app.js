// ============================================================================
// NAH-PAY-APP.JS (v2.7): POCKET ZAP CONTROLLER & KEYLESS MERCHANT POS
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict CSP
// ============================================================================

(function () {
    "use strict";

    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const SATFLOW_NAH_URL = "https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND";
    const UNISAT_NAH_URL = "https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND";

    const POCKET_STATION_KEY = "nah_pay_pocket_station_url_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_url_v1";
    const SAVED_SHOPS_KEY = "nah_pay_saved_shops_v1";
    const ZAP_PEERS_KEY = "nah_pay_zap_peers_v1";

    const MAX_SAVED_SHOPS = 5;
    const MAX_SAVED_ZAP_PEERS = 24;
    const HTTP_TIMEOUT_MS = 12000;
    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;
    const VAULT_CACHE_TTL_MS = 15000;
    const ZAP_BOARD_TTL_MS = 15000;
    const HIGH_MINER_FEE_WARN_SATS = 5000;

    const TACTILE_SELECTOR = [
        ".tab-btn", ".btn-primary", ".btn-orange", ".btn-dark", ".btn-green",
        ".btn-coral", ".btn-cream", ".btn-zap", ".az-key-btn",
        ".bip39-suggest-btn", ".zap-chip", ".zap-inline-btn"
    ].join(", ");

    // --- APPLICATION STATE ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketInfoPorCheck = null;
    let pocketUrlBinding = null;
    let pocketVaultStatus = null;
    let pocketServerOffsetSec = 0;
    let sessionSavedShops = [DEFAULT_STATION_URL];
    let savedZapPeers = [];          // [{ address, handle, addedAt }]

    let unlockedAccount = null;      // { address, internalPubkeyHex, outputPubkeyHex }
    let isStatelessSession = false;
    let walletStateSnap = null;
    let lastPorCheck = null;
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let pendingDeepLinkUri = "";
    let recvQrFormat = "web";        // "web" | "raw"

    // Community Zap Board Cache
    let zapBoardSeq = 0;
    let zapBoardCache = { stationUrl: "", coldAddr: "", ts: 0, peers: [] };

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

    // Cached Timechain Vault Lookups (vaultAddress -> { ts, res })
    const VAULT_STATUS_CACHE = new Map();

    // Merchant Keyless POS State
    let activePosStationUrl = DEFAULT_STATION_URL;
    let posStationInfo = null;
    let posUrlBinding = null;
    let posColdAddress = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;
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

    function scrollElementIntoViewSmooth(elOrId) {
        const el = typeof elOrId === "string" ? byId(elOrId) : elOrId;
        if (!el) return;
        setTimeout(() => {
            try {
                el.scrollIntoView({ behavior: "smooth", block: "nearest" });
            } catch (e) {}
        }, 45);
    }

    // --- 1. ANALOG 3D MECHANICAL SWITCH TACTILE ENGINE ---
    function initTactilePressEngine() {
        let activeEl = null;
        let pressStartMs = 0;
        let releaseTimer = null;

        const releaseActive = () => {
            if (!activeEl) return;
            const elToClear = activeEl;
            const elapsed = Date.now() - pressStartMs;
            activeEl = null;
            const waitMs = Math.max(0, 85 - elapsed);
            if (releaseTimer) clearTimeout(releaseTimer);
            releaseTimer = setTimeout(() => {
                elToClear.classList.remove("is-pressed");
            }, waitMs);
        };

        document.addEventListener("pointerdown", (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            if (!e.target || typeof e.target.closest !== "function") return;
            const btn = e.target.closest(TACTILE_SELECTOR);
            if (!btn || btn.disabled || btn.classList.contains("dead-key")) return;
            if (activeEl && activeEl !== btn) {
                activeEl.classList.remove("is-pressed");
            }
            activeEl = btn;
            pressStartMs = Date.now();
            btn.classList.add("is-pressed");
            if (e.pointerType === "touch" && navigator.vibrate) {
                try { navigator.vibrate(5); } catch (err) {}
            }
        }, { passive: true });

        ["pointerup", "pointercancel", "lostpointercapture"].forEach(evt => {
            document.addEventListener(evt, releaseActive, { passive: true });
        });
    }

    // --- 2. FORMATTING, CLIPBOARD, SAVED STATIONS & ZAP CIRCLE STORAGE ---
    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box" style="margin:0; background:#fff1f2; border-color:#fb7185; color:#be123c;">❌ ${esc(msg)}</div>`;
    }

    function buildAcquireNahLinksHtml() {
        return `<a href="${SATFLOW_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">Satflow ↗</a> or <a href="${UNISAT_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">UniSat ↗</a>`;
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

    function formatFeeRatePlain(ppmVal) {
        const ppm = Math.max(0, Math.floor(Number(ppmVal ?? 1)));
        if (ppm === 0) return "FREE (0 nah)";
        const pct = (ppm / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        return `${pct}% (${ppm.toLocaleString("en-US")} / 1M)`;
    }

    function computeLocalSendFeeBig(amountBig, infoObj) {
        const ppmNum = Math.max(0, Math.min(50000, Math.floor(Number((infoObj && infoObj.fee_schedule && infoObj.fee_schedule.send_fee_ppm) ?? 1))));
        if (amountBig <= 0n || ppmNum <= 0) return 0n;
        return (amountBig * BigInt(ppmNum) + 999999n) / 1000000n;
    }

    function formatRailLabel(railRaw, isColdTarget = false) {
        const r = String(railRaw || "").trim().toUpperCase();
        if (r === "POCKET_TO_POCKET") return isColdTarget ? "🏪 COUNTER / POOL TAP" : "⚡ POCKET ZAP";
        if (r === "POCKET_DEPOSIT") return "📥 TIMECHAIN TOP-UP";
        if (r === "SPONSORED_WITHDRAW") return "⚡ nah-PAID TIMECHAIN EXIT";
        if (r === "POCKET_WITHDRAW") return "📤 TIMECHAIN EXIT";
        return r || "TRANSFER";
    }

    function getPolicyBound(infoObj, key, fallbackBig = 1n) {
        const C = core();
        const raw = infoObj && infoObj.treasury_policy && infoObj.treasury_policy[key];
        const parsed = C.parseNonNegBigInt(raw, C.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed >= 1n) ? parsed : fallbackBig;
    }

    function getEffectiveOpenFloor(infoObj) {
        const C = core();
        const baseFl = getPolicyBound(infoObj, "min_pocket_balance_nah", 1n);
        const dyn = C.parseNonNegBigInt(infoObj && infoObj.effective_new_pocket_floor_nah, C.MAX_NAH_SUPPLY);
        return (dyn !== null && dyn >= baseFl) ? dyn : baseFl;
    }

    function isTimechainRailPreference(railStr) {
        const r = String(railStr || "").trim().toUpperCase();
        return r === "L1" || r === "TIMECHAIN" || r === "WITHDRAW" || r === "POCKET_WITHDRAW" || r === "SPONSORED_WITHDRAW";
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

    function buildSafeBoundSwitchBtn(activeUrl, urlBind, dataAttr, btnPrefix) {
        const C = core();
        if (!urlBind || urlBind.ok || !urlBind.bindUrl || urlBind.bindUrl === activeUrl) {
            return "";
        }
        if (C.isLoopbackStationUrl(urlBind.bindUrl) && !C.isLoopbackStationUrl(activeUrl)) {
            return "";
        }
        return `<div style="margin-top:7px;"><button type="button" class="btn-primary" ${dataAttr}="${esc(urlBind.bindUrl)}" style="width:auto; padding:7px 12px; font-size:11px;">🔄 ${esc(btnPrefix)} (${esc(formatShopChipLabel(urlBind.bindUrl))})</button></div>`;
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

    function loadSavedZapPeersFromStorage() {
        const C = core();
        savedZapPeers = [];
        if (!C.hasStoredVault()) return;
        try {
            const raw = localStorage.getItem(ZAP_PEERS_KEY);
            if (!raw) return;
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return;
            const seen = new Set();
            for (const item of arr) {
                const addr = String((item && item.address) || "").trim().toLowerCase();
                if (!C.isValidP2trAddress(addr) || C.getForbiddenRecipientReason(addr) || seen.has(addr)) continue;
                seen.add(addr);
                savedZapPeers.push({
                    address: addr,
                    handle: C.truncateUtf8Str(String((item && item.handle) || "").trim(), 28),
                    addedAt: Number((item && item.addedAt) || Date.now())
                });
                if (savedZapPeers.length >= MAX_SAVED_ZAP_PEERS) break;
            }
        } catch (e) {}
    }

    function persistZapPeersIfAllowed() {
        if (!canPersistBrowserPrefs()) return;
        try {
            localStorage.setItem(ZAP_PEERS_KEY, JSON.stringify(savedZapPeers.slice(0, MAX_SAVED_ZAP_PEERS)));
        } catch (e) {}
    }

    function findSavedPeerHandle(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        const hit = savedZapPeers.find(p => p.address === clean);
        return (hit && hit.handle) ? hit.handle : "";
    }

    function saveOrUpdateZapPeer(rawAddrInput, rawHandleInput) {
        const C = core();
        const raw = String(rawAddrInput || "").trim();
        if (!raw) throw new Error("Paste a friend's #nah: zap link or bc1p address first.");

        let cleanAddr = "";
        let memoFallbackHandle = "";
        const unwrapped = C.unwrapNahPaymentInput(raw);
        if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
            const dec = C.decodeNahPaymentUri(unwrapped, activePocketStationUrl, true);
            cleanAddr = dec.recipient_address;
            memoFallbackHandle = dec.memo || "";
        } else {
            cleanAddr = raw.toLowerCase();
        }
        if (!C.isValidP2trAddress(cleanAddr)) {
            throw new Error("Peer address must be a valid bc1p Taproot address or #nah: zap link.");
        }
        const forbidden = C.getForbiddenRecipientReason(cleanAddr, pocketStationInfo);
        if (forbidden) throw new Error(forbidden);
        if (unlockedAccount && cleanAddr === unlockedAccount.address) {
            throw new Error("That is your own Pocket bc1p address — paste another member's address.");
        }

        const explicitHandle = C.truncateUtf8Str(String(rawHandleInput || "").trim(), 28);
        const existing = savedZapPeers.find(p => p.address === cleanAddr);
        const finalHandle = explicitHandle || C.truncateUtf8Str(memoFallbackHandle, 28) || (existing ? existing.handle : "");
        savedZapPeers = [
            { address: cleanAddr, handle: finalHandle, addedAt: Date.now() },
            ...savedZapPeers.filter(p => p.address !== cleanAddr)
        ].slice(0, MAX_SAVED_ZAP_PEERS);
        persistZapPeersIfAllowed();
    }

    function removeSavedZapPeer(addrToRemove) {
        const clean = String(addrToRemove || "").trim().toLowerCase();
        savedZapPeers = savedZapPeers.filter(p => p.address !== clean);
        persistZapPeersIfAllowed();
        renderCommunityZapCircle();
        renderZapBoardList(zapBoardCache.peers);
        if (walletStateSnap && unlockedAccount) {
            renderVerifiedTransferHistory(
                walletStateSnap.recent_transfers || [],
                walletStateSnap.station_pubkey_hex,
                unlockedAccount.address
            ).catch(() => {});
        }
    }

    function clearBrowserStationPrefs() {
        sessionSavedShops = [DEFAULT_STATION_URL];
        savedZapPeers = [];
        try {
            localStorage.removeItem(SAVED_SHOPS_KEY);
            localStorage.removeItem(POCKET_STATION_KEY);
            localStorage.removeItem(ZAP_PEERS_KEY);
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
                ? `<button type="button" class="shop-chip-del" data-remove-shop="${esc(u)}" title="Remove saved Station">✕</button>`
                : "";
            return `<span class="shop-chip-wrap${isActive ? " active" : ""}"><button type="button" class="shop-chip-btn" data-switch-station="${esc(u)}">${esc(formatShopChipLabel(u))}</button>${delBtn}</span>`;
        }).join("");
        bar.innerHTML = `<span class="saved-shops-label">STATIONS:</span>${chipsHtml}`;
    }

    function copyTextWithFeedback(txt, btnEl, copiedLabel = "✓ COPIED!") {
        if (!txt) return;
        const done = () => {
            if (!btnEl) return;
            const orig = btnEl.dataset.origLabel || btnEl.textContent;
            btnEl.dataset.origLabel = orig;
            btnEl.textContent = copiedLabel;
            setTimeout(() => {
                btnEl.textContent = orig;
            }, 2100);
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

    // --- 3. HTTP CLIENT, SHARED STATION VERIFIER & SAFETY GATE ---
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

    async function getVerifiedVaultStatus(vaultAddress, requiredLiabilitiesBig, forceRefresh = false) {
        const C = core();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = C.parseNonNegBigInt(requiredLiabilitiesBig, C.MAX_NAH_SUPPLY) ?? 0n;
        const now = Date.now();
        const cached = VAULT_STATUS_CACHE.get(cleanV);

        if (!forceRefresh && cached && (now - cached.ts) < VAULT_CACHE_TTL_MS && cached.res.reachable) {
            const conf = cached.res.confirmedVaultNah ?? 0n;
            const rawAdj = conf + (cached.res.netPendingNah ?? 0n);
            const adj = rawAdj >= 0n ? rawAdj : 0n;
            if (conf >= reqBig && adj >= reqBig) {
                return { ...cached.res, coversLiabilities: true, confirmingCovers: false };
            }
        }

        const fresh = await C.verifyIndependentVaultL1Nah(cleanV, reqBig);
        VAULT_STATUS_CACHE.set(cleanV, { ts: Date.now(), res: fresh });
        return fresh;
    }

    async function fetchAndVerifyStationBundle(normUrl, forceRefresh = false) {
        const C = core();
        await C.ensureNumsColdAddress();
        const info = await fetchJson(`${normUrl}/station/v1/info`);
        const urlBind = C.inspectStationUrlBinding(normUrl, info.public_url);
        const porRes = urlBind.ok
            ? await C.verifyPorRootEnvelope(
                info.por_root,
                info.station_pubkey_hex,
                info.vault_address,
                urlBind.bindUrl
            )
            : { ok: false, reason: urlBind.reason };

        const reqLiabBig = porRes.ok
            ? porRes.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
        const vaultStatus = await getVerifiedVaultStatus(info.vault_address, reqLiabBig, forceRefresh);
        const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const reportedSolvent = reportedVaultBig >= reqLiabBig && Boolean(info.proof_of_reserves_solvent);
        const reserveHealthy = Boolean(urlBind.ok && porRes.ok && vaultStatus.coversLiabilities && reportedSolvent);

        return {
            info,
            urlBind,
            porRes,
            vaultStatus,
            reqLiabBig,
            reportedVaultBig,
            reportedSolvent,
            reserveHealthy
        };
    }

    // Station Gate: blocks actions on URL spoofing and pauses new timechain Top-Ups on reserve issues,
    // while keeping local Zap/Pay and Timechain Withdraw available for existing Pocket balances.
    function getPocketStationGate() {
        const C = core();
        if (!pocketStationInfo) {
            return {
                urlOk: false,
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reserveHealthy: false,
                reason: "Station is not connected yet — tap SWITCH STATION or check your internet connection.",
                switchBtnHtml: ""
            };
        }

        const urlOk = pocketUrlBinding ? Boolean(pocketUrlBinding.ok) : true;
        if (!urlOk) {
            return {
                urlOk: false,
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reserveHealthy: false,
                reason: (pocketUrlBinding && pocketUrlBinding.reason) || "Station URL does not match its Vault ownership signature.",
                switchBtnHtml: buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO BOUND URL")
            };
        }

        const infoPorOk = pocketInfoPorCheck ? Boolean(pocketInfoPorCheck.ok) : true;
        const leafPorOk = lastPorCheck ? Boolean(lastPorCheck.ok) : true;
        const hasEquivocation = Boolean(
            (pocketInfoPorCheck && pocketInfoPorCheck.equivocation) ||
            (lastPorCheck && lastPorCheck.equivocation)
        );

        const reportedVaultBig = C.parseNonNegBigInt(pocketStationInfo.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const owedBig = (lastPorCheck && lastPorCheck.ok)
            ? lastPorCheck.totalLiabilitiesNah
            : ((pocketInfoPorCheck && pocketInfoPorCheck.ok)
                ? pocketInfoPorCheck.totalLiabilitiesNah
                : (C.parseNonNegBigInt(pocketStationInfo.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n));
        const reportedSolvent = reportedVaultBig >= owedBig && Boolean(pocketStationInfo.proof_of_reserves_solvent);
        const vaultCovers = pocketVaultStatus ? Boolean(pocketVaultStatus.coversLiabilities) : true;
        const confirmingOnly = Boolean(
            infoPorOk && leafPorOk && !hasEquivocation && reportedSolvent &&
            pocketVaultStatus && pocketVaultStatus.confirmingCovers
        );

        const reserveHealthy = Boolean(infoPorOk && leafPorOk && !hasEquivocation && reportedSolvent && vaultCovers);
        let reason = "";
        if (!reserveHealthy) {
            if (!leafPorOk && lastPorCheck) reason = lastPorCheck.reason;
            else if (!infoPorOk && pocketInfoPorCheck) reason = pocketInfoPorCheck.reason;
            else if (!vaultCovers && pocketVaultStatus) reason = pocketVaultStatus.reason;
            else reason = pocketStationInfo.status_note || "Station Bitcoin Vault reserve check warning.";
        }

        return {
            urlOk: true,
            allowDeposit: reserveHealthy,
            allowSend: true,
            allowWithdraw: true,
            reserveHealthy,
            confirmingOnly,
            reason,
            switchBtnHtml: ""
        };
    }

    async function ensurePocketStationReady(mode) {
        if (!navigator.onLine) {
            showPocketNotice("✈️ <strong>Offline / Airplane Mode:</strong> Connect to Wi-Fi or 5G to sync with the Station.", true);
            return false;
        }
        if (!pocketStationInfo) {
            showPocketNotice("⏳ Connecting to Station &amp; checking Bitcoin timechain Vault reserves...");
            const ok = await connectPocketStation(activePocketStationUrl, false, false);
            if (!ok) return false;
            hidePocketNotice();
        } else if (unlockedAccount && !walletStateSnap) {
            await refreshPocketState(false);
        }

        const gate = getPocketStationGate();
        if (mode === "deposit" && !gate.allowDeposit) {
            closePocketDrawer();
            showPocketNotice(`🛡️ <strong>Timechain Top-Up Paused for Your Safety:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if ((mode === "send" || mode === "withdraw") && !gate.urlOk) {
            closePocketDrawer();
            showPocketNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        return true;
    }

    // --- 4. 4-TAB NAVIGATION, NETWORK BANNER, DEEP-LINK BANNER & SESSION GUARD ---
    function openPayTab(tabId) {
        const ids = ["tab-intro", "tab-zaps", "tab-pocket", "tab-merchant"];
        const btnMap = {
            "tab-intro": "tab-btn-intro",
            "tab-zaps": "tab-btn-zaps",
            "tab-pocket": "tab-btn-pocket",
            "tab-merchant": "tab-btn-merchant"
        };
        if (!btnMap[tabId]) return;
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

    function clearAddressBarDeepLink() {
        try {
            if (window.history && typeof window.history.replaceState === "function" && (window.location.hash || window.location.search)) {
                window.history.replaceState(null, "", window.location.pathname);
            }
        } catch (e) {}
    }

    function renderPendingDeepLinkNotice(scrollBanner = false) {
        if (!pendingDeepLinkUri || unlockedAccount) return;
        try {
            const C = core();
            const dec = C.decodeNahPaymentUri(pendingDeepLinkUri, activePocketStationUrl, true);
            const amtTxt = dec.amount_nah_big > 0n
                ? ` for <strong style="color:#05224d;">${C.formatNahInt(dec.amount_nah_big)}</strong>`
                : "";
            const memoTxt = dec.memo ? ` <span style="color:#059669;">(${esc(dec.memo)})</span>` : "";
            const canOfferSwitch = Boolean(
                !dec.is_local_station &&
                dec.station_url &&
                (!C.isLoopbackStationUrl(dec.station_url) || C.isLoopbackStationUrl(activePocketStationUrl))
            );
            const switchBtn = canOfferSwitch
                ? `<button type="button" class="zap-mini-btn" data-switch-station="${esc(dec.station_url)}">🔄 SWITCH TO ${esc(formatShopChipLabel(dec.station_url))}</button>`
                : "";

            showPocketNotice(`
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:5px;">
                    <span>⚡ <strong>Zap / Payment Link Ready</strong>${amtTxt}${memoTxt}</span>
                    <button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>
                </div>
                <div style="background:#ffffff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; font-family:var(--font-mono); font-size:11px; font-weight:700; word-break:break-all; margin-bottom:6px;">
                    ${C.formatAddressHighlight(dec.recipient_address)}
                </div>
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-bottom:4px;">
                    <button type="button" class="zap-inline-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY bc1p ADDRESS</button>
                    ${switchBtn}
                </div>
                <div style="font-size:11px; color:#475569;">
                    Unlock or import your Pocket below to zap in 1 tap, or copy the <span class="inline-code">bc1p</span> address above to send directly on the Bitcoin timechain.
                </div>
            `);
            if (scrollBanner) {
                scrollElementIntoViewSmooth("pocket-status-msg");
            }
        } catch (e) {
            pendingDeepLinkUri = "";
            clearAddressBarDeepLink();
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

    // --- 5. STATION CONNECTION & 3-TILE TELEMETRY HUD ---
    function resetPocketDisplayForStationSwitch() {
        walletStateSnap = null;
        lastPorCheck = null;
        zapBoardCache = { stationUrl: "", coldAddr: "", ts: 0, peers: [] };
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const porBadge = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");
        const boardEl = byId("pocket-zap-board-list");

        if (balEl) balEl.textContent = "SYNCING...";
        if (subEl) subEl.textContent = "Syncing Pocket state on this Station...";
        if (porBadge) {
            porBadge.className = "pill-badge pill-amber";
            porBadge.textContent = "🛡️ BITCOIN VAULT PROOF: VERIFYING...";
        }
        if (porBox) { porBox.style.display = "none"; porBox.innerHTML = ""; }
        if (pendBox) { pendBox.style.display = "none"; pendBox.innerHTML = ""; }
        if (histEl) histEl.innerHTML = "Syncing verified receipts...";
        if (boardEl) boardEl.innerHTML = "Loading verified Station check-ins...";
    }

    function applyStationHudUI(info, porRes, vaultStatus, urlBind) {
        const C = core();
        const sub = byId("pocket-station-sub");
        const mVault = byId("st-metric-vault");
        const mOwed = byId("st-metric-owed");
        const mFee = byId("st-metric-fee");

        const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const owedBig = (porRes && porRes.ok)
            ? porRes.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);

        const displayVaultBig = (vaultStatus && vaultStatus.reachable && vaultStatus.effectiveVaultNah !== null)
            ? (vaultStatus.confirmingCovers ? vaultStatus.mempoolAdjustedNah : vaultStatus.effectiveVaultNah)
            : reportedVaultBig;

        const isReportedSolvent = reportedVaultBig >= owedBig && Boolean(info.proof_of_reserves_solvent);
        const timechainCovers = vaultStatus ? Boolean(vaultStatus.coversLiabilities) : true;
        const confirmingCovers = Boolean(vaultStatus && vaultStatus.confirmingCovers);
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const porOk = Boolean(porRes && porRes.ok);
        const allVerified = Boolean(urlOk && porOk && isReportedSolvent && timechainCovers);
        const confirmingHealthy = Boolean(urlOk && porOk && isReportedSolvent && confirmingCovers);

        const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        const feePlain = formatFeeRatePlain(feePpm);

        if (mVault) {
            mVault.textContent = C.formatNahInt(displayVaultBig);
            mVault.style.color = (allVerified || confirmingHealthy) ? "#00f0ff" : "#fda4af";
        }
        if (mOwed) {
            mOwed.textContent = C.formatNahInt(owedBig);
            mOwed.style.color = "#fada5e";
        }
        if (mFee) {
            mFee.textContent = feePlain;
            mFee.style.color = feePpm === 0 ? "#34d399" : "#00f0ff";
        }

        if (sub) {
            const minTapBig = getPolicyBound(info, "min_transfer_nah", 1n);
            const openFlBig = getEffectiveOpenFloor(info);
            const sponsActive = (C.parseNonNegBigInt(info.fee_schedule && info.fee_schedule.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n) > 0n;
            const urlTag = (urlBind && urlBind.privateUnbound) ? " • Private/Unbound URL" : "";

            if (allVerified && vaultStatus && vaultStatus.reachable) {
                sub.innerHTML = `<strong style="color:#059669;">🛡️ Bitcoin Timechain Reserve Check:</strong> Confirmed Vault balance is <strong>${C.formatNahInt(displayVaultBig)}</strong>, backing <strong>${C.formatNahInt(owedBig)}</strong> across ${Number(info.active_pockets || 0).toLocaleString("en-US")} active Pockets. Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong> (new Pocket: <strong>${C.formatNahInt(openFlBig)}</strong>)${sponsActive ? " • nah-paid exit active" : ""}${esc(urlTag)}.`;
            } else if (confirmingHealthy) {
                sub.innerHTML = `<strong style="color:#0b4594;">⏳ Vault Funding Confirming:</strong> ${esc(vaultStatus.reason)}. Local zaps &amp; timechain withdrawals remain active.`;
            } else if (allVerified) {
                sub.innerHTML = `<strong style="color:#0b4594;">✓ Station Schnorr Proof Verified:</strong> Dual-signed Vault proof backs <strong>${C.formatNahInt(owedBig)}</strong> across active Pockets (timechain explorer temporarily offline). Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong>${esc(urlTag)}.`;
            } else {
                const warnReason = !urlOk
                    ? urlBind.reason
                    : (!porOk ? (porRes ? porRes.reason : "Missing PoR signature") : (!timechainCovers && vaultStatus ? vaultStatus.reason : (info.status_note || "Reserve mismatch detected")));
                const fixUrlBtn = buildSafeBoundSwitchBtn(activePocketStationUrl, urlBind, "data-switch-station", "SWITCH TO BOUND URL");
                sub.innerHTML = `<span style="color:#be123c;">⚠️ <strong>Reserve Warning:</strong> ${esc(warnReason)}</span>${fixUrlBtn}`;
            }
        }
    }

    async function connectPocketStation(rawUrl, silent = false, forceVaultRefresh = false) {
        const C = core();
        const sub = byId("pocket-station-sub");
        const inp = byId("pocket-station-input");
        const connectBtn = byId("btn-pocket-connect");

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || DEFAULT_STATION_URL, true);
        } catch (e) {
            if (!silent) showPocketNotice("⚠️ " + esc(e.message), true);
            return false;
        }

        const isStationSwitch = normUrl !== activePocketStationUrl;
        if (inp) inp.value = normUrl;
        if (connectBtn) {
            connectBtn.disabled = true;
            connectBtn.textContent = "SWITCHING...";
        }
        if (sub && (!silent || !pocketStationInfo || isStationSwitch)) {
            sub.textContent = "Checking live Bitcoin Vault reserves...";
        }

        try {
            const bundle = await fetchAndVerifyStationBundle(normUrl, forceVaultRefresh);
            if (isStationSwitch) {
                if (activeDrawerMode) closePocketDrawer();
                resetPocketDisplayForStationSwitch();
            }

            activePocketStationUrl = normUrl;
            pocketStationInfo = bundle.info;
            pocketInfoPorCheck = bundle.porRes;
            pocketUrlBinding = bundle.urlBind;
            pocketVaultStatus = bundle.vaultStatus;
            pocketServerOffsetSec = computeClockOffset(bundle.info.server_unix_time);

            if (canPersistBrowserPrefs()) {
                try { localStorage.setItem(POCKET_STATION_KEY, normUrl); } catch (e) {}
            }

            if (bundle.reserveHealthy) {
                rememberVerifiedShop(normUrl);
            } else {
                renderSavedShopsBar();
            }

            applyStationHudUI(bundle.info, bundle.porRes, bundle.vaultStatus, bundle.urlBind);

            if (unlockedAccount && C.isSessionUnlocked()) {
                await refreshPocketState(false);
            } else if (pendingDeepLinkUri) {
                renderPendingDeepLinkNotice();
            }
            return true;
        } catch (err) {
            if (isStationSwitch && pocketStationInfo) {
                if (inp) inp.value = activePocketStationUrl;
                applyStationHudUI(pocketStationInfo, pocketInfoPorCheck, pocketVaultStatus, pocketUrlBinding);
                renderSavedShopsBar();
            } else {
                if (!pocketStationInfo) {
                    ["st-metric-vault", "st-metric-owed", "st-metric-fee"].forEach(id => {
                        const mEl = byId(id);
                        if (mEl) mEl.textContent = "—";
                    });
                }
                if (sub) {
                    sub.textContent = "Could not reach Station: " + (err.message || "Network error");
                }
            }
            if (!silent) {
                showPocketNotice(`⚠️ Could not reach <strong>${esc(normUrl)}</strong>: ${esc(err.message || "Network error")}`, true);
            }
            return false;
        } finally {
            if (connectBtn) {
                connectBtn.disabled = false;
                connectBtn.textContent = "SWITCH STATION";
            }
        }
    }

    // --- 6. POCKET ONBOARDING, UNLOCK & ZERO-KEYBOARD 3D A-Z SEED IMPORT ---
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
        clearSensitiveInputs();
        clearImportPadState();
        const saveRadio = byId("pay-mode-save");
        if (saveRadio) saveRadio.checked = true;
        const scr = byId("pocket-import-screen");
        if (scr) scr.style.display = "block";

        buildAzPadDom();
        renderImportChips();
        renderImportSuggestions();
        renderPendingDeepLinkNotice();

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
                if (!pendingDeepLinkUri) hidePocketNotice();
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
            if (!pendingDeepLinkUri) hidePocketNotice();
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
                if (!pendingDeepLinkUri) hidePocketNotice();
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
            showPocketNotice(`⚠️ Select 12 (or 24) seed words using the 3D touch pad above (${importWords.length} selected).`, true);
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
                persistZapPeersIfAllowed();
            }
            await openUnlockedPocketPanel();
            if (wantSave && !res.persisted) {
                showPocketNotice("⚠️ Browser storage is unavailable in Private Browsing — opened in One-Time RAM Session Mode. Use a <strong>normal Safari / browser tab</strong> to keep your encrypted Pocket saved.");
            } else if (!navigator.onLine) {
                showPocketNotice("✈️ Pocket encrypted with AES-256-GCM! Turn OFF Airplane Mode to sync your Station balance.");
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
            loadSavedZapPeersFromStorage();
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
            if (!confirm("One-Time RAM Session Mode is active. Locking wipes this wallet from memory and requires your 12 seed words next time. Lock now?")) {
                return;
            }
        }
        pocketSyncSeq++;
        zapBoardSeq++;
        sendQuoteSeq++;
        withdrawQuoteSeq++;
        stopCameraStream();
        core().lockSessionRamKey();
        if (isStatelessSession) {
            savedZapPeers = [];
        }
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
        if (!confirm("Remove this Pocket wallet from your browser? Make sure you have your 12 seed words written on physical paper before continuing.")) {
            return;
        }
        pocketSyncSeq++;
        zapBoardSeq++;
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

    // --- 7. UNLOCKED POCKET DASHBOARD, COMMUNITY ZAP HUB & VERIFIED RECEIPTS ---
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

        renderCommunityZapCircle();

        if (navigator.onLine) {
            await refreshPocketState(false);
        } else {
            const balEl = byId("pocket-nah-bal");
            if (balEl) balEl.textContent = "✈️ OFFLINE";
        }

        if (pendingDeepLinkUri && isUnlockedFor(unlockedAccount && unlockedAccount.address)) {
            const uriToOpen = pendingDeepLinkUri;
            pendingDeepLinkUri = "";
            clearAddressBarDeepLink();
            routeDecodedUriOrSend(uriToOpen, true);
        }
    }

    async function refreshPocketState(forceVaultRefresh = false) {
        if (!unlockedAccount || !navigator.onLine) return;
        const C = core();
        const addr = unlockedAccount.address;
        const stUrl = activePocketStationUrl;
        const mySeq = ++pocketSyncSeq;

        try {
            await C.ensureNumsColdAddress();
            const [info, st] = await Promise.all([
                fetchJson(`${stUrl}/station/v1/info`),
                fetchJson(`${stUrl}/station/v1/state/${encodeURIComponent(addr)}`)
            ]);
            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return;

            const urlBind = C.inspectStationUrlBinding(stUrl, info.public_url);
            const balBig = C.parseNonNegBigInt(st.pocket_sync && st.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
            const maxSendBig = C.parseNonNegBigInt(st.pocket_bounds && st.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;

            const infoVault = String(info.vault_address || "").trim().toLowerCase();
            const stateVault = String(st.vault_address || "").trim().toLowerCase();
            const infoPk = String(info.station_pubkey_hex || "").trim().toLowerCase();
            const statePk = String(st.station_pubkey_hex || "").trim().toLowerCase();
            const crossConsistent = Boolean(
                (!stateVault || stateVault === infoVault) &&
                (!statePk || statePk === infoPk)
            );

            let infoPorCheck, leafPorCheck;
            if (!urlBind.ok) {
                infoPorCheck = { ok: false, reason: urlBind.reason };
                leafPorCheck = {
                    ok: false,
                    reason: urlBind.reason,
                    liabilityNah: balBig,
                    totalLiabilitiesNah: C.parseNonNegBigInt(st.por_proof && st.por_proof.por_total_liabilities_nah, C.MAX_NAH_SUPPLY) ?? 0n,
                    leafCount: Number((st.por_proof && st.por_proof.por_leaf_count) || 0),
                    porSeq: Number((st.por_proof && st.por_proof.por_seq) || 1)
                };
            } else if (!crossConsistent) {
                const mismatchReason = "Station /state reserve proof Vault or signing key does not match /info";
                infoPorCheck = { ok: false, reason: mismatchReason };
                leafPorCheck = {
                    ok: false,
                    reason: mismatchReason,
                    liabilityNah: balBig,
                    totalLiabilitiesNah: C.parseNonNegBigInt(st.por_proof && st.por_proof.por_total_liabilities_nah, C.MAX_NAH_SUPPLY) ?? 0n,
                    leafCount: Number((st.por_proof && st.por_proof.por_leaf_count) || 0),
                    porSeq: Number((st.por_proof && st.por_proof.por_seq) || 1)
                };
            } else {
                [infoPorCheck, leafPorCheck] = await Promise.all([
                    C.verifyPorRootEnvelope(
                        info.por_root,
                        info.station_pubkey_hex,
                        info.vault_address,
                        urlBind.bindUrl
                    ),
                    C.verifyPorMerkleSumProof(
                        st.por_proof,
                        addr,
                        info.station_pubkey_hex,
                        info.vault_address,
                        balBig,
                        urlBind.bindUrl
                    )
                ]);
            }

            const infoLiabBig = infoPorCheck.ok
                ? infoPorCheck.totalLiabilitiesNah
                : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
            const leafLiabBig = leafPorCheck.ok ? leafPorCheck.totalLiabilitiesNah : 0n;
            const reqLiabBig = infoLiabBig > leafLiabBig ? infoLiabBig : leafLiabBig;
            const vaultStatus = await getVerifiedVaultStatus(info.vault_address, reqLiabBig, forceVaultRefresh);

            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return;

            pocketStationInfo = info;
            pocketInfoPorCheck = infoPorCheck;
            pocketUrlBinding = urlBind;
            pocketVaultStatus = vaultStatus;
            walletStateSnap = st;
            lastPorCheck = leafPorCheck;
            pocketServerOffsetSec = computeClockOffset(st.server_unix_time);

            const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            if (urlBind.ok && crossConsistent && infoPorCheck.ok && leafPorCheck.ok && vaultStatus.coversLiabilities && reportedVaultBig >= reqLiabBig && Boolean(info.proof_of_reserves_solvent)) {
                rememberVerifiedShop(stUrl);
            }

            applyStationHudUI(info, infoPorCheck.ok ? infoPorCheck : leafPorCheck, vaultStatus, urlBind);

            const balEl = byId("pocket-nah-bal");
            const subEl = byId("pocket-bounds-sub");
            if (balEl) balEl.textContent = C.formatNahInt(balBig);
            if (subEl) {
                const cd = Math.max(Number(st.cooldown_remaining_sec || 0), Number(st.withdraw_cooldown_remaining_sec || 0));
                subEl.textContent = cd > 0
                    ? `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} • Cooldown: ${cd}s`
                    : `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} • Step #${(st.pocket_sync && st.pocket_sync.next_auth_nonce) || 1}`;
            }

            renderPorVerificationStatus(leafPorCheck, infoPorCheck, vaultStatus, urlBind, st.por_proof);
            renderPendingActivity(st.pending_deposits || [], st.pending_withdrawals || []);
            await renderVerifiedTransferHistory(st.recent_transfers || [], info.station_pubkey_hex || st.station_pubkey_hex, addr);
            renderCommunityZapCircle();
            refreshZapBoard(forceVaultRefresh).catch(() => {});
        } catch (err) {
            if (mySeq === pocketSyncSeq && isUnlockedFor(addr)) {
                showPocketNotice("⚠️ Sync error: " + esc(err.message || "Could not load Pocket state"), true);
            }
        }
    }

    function renderPorVerificationStatus(porCheck, infoPorCheck, vaultStatus, urlBind, rawProof) {
        const C = core();
        const badge = byId("pocket-por-badge");
        const box = byId("pocket-por-box");
        if (!badge) return;

        const reportedVaultBig = C.parseNonNegBigInt((pocketStationInfo && pocketStationInfo.vault_nahs) ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const liabTotalBig = (porCheck && porCheck.totalLiabilitiesNah !== undefined)
            ? porCheck.totalLiabilitiesNah
            : (C.parseNonNegBigInt((rawProof && rawProof.por_total_liabilities_nah) ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);

        const timechainOk = vaultStatus ? Boolean(vaultStatus.coversLiabilities) : true;
        const confirmingCovers = Boolean(vaultStatus && vaultStatus.confirmingCovers);
        const infoOk = infoPorCheck ? Boolean(infoPorCheck.ok) : true;
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const proofsValid = Boolean(urlOk && porCheck && porCheck.ok && infoOk && reportedVaultBig >= liabTotalBig && Boolean(pocketStationInfo && pocketStationInfo.proof_of_reserves_solvent));
        const backedOk = Boolean(proofsValid && timechainOk);
        const confirmingOk = Boolean(proofsValid && confirmingCovers);

        badge.className = "pill-badge " + (backedOk ? "pill-green" : (confirmingOk ? "pill-cyan" : "pill-amber"));
        badge.textContent = backedOk
            ? (vaultStatus && vaultStatus.reachable ? "🛡️ BITCOIN VAULT PROOF: VERIFIED" : "✓ SCHNORR PROOF OK (TAP FOR DETAILS)")
            : (confirmingOk ? "⏳ VAULT TX CONFIRMING (TAP FOR DETAILS)" : "⚠️ RESERVE PROOF: TAP TO INSPECT");

        if (box) {
            const rootHex = (rawProof && rawProof.por_root_hex) || "";
            const vAddr = (pocketStationInfo && pocketStationInfo.vault_address) || (rawProof && rawProof.vault_address) || "";
            const timechainLine = (vaultStatus && vaultStatus.reachable && vaultStatus.confirmedVaultNah !== null)
                ? `<div>• Direct Bitcoin Timechain Vault Check: <strong style="color:#34d399;">${C.formatNahInt(vaultStatus.confirmedVaultNah)} confirmed</strong>${vaultStatus.netPendingNah !== 0n ? ` (mempool net: ${vaultStatus.netPendingNah > 0n ? "+" : "-"}${C.formatNahInt(vaultStatus.netPendingNah < 0n ? -vaultStatus.netPendingNah : vaultStatus.netPendingNah)})` : ""}</div>`
                : `<div>• Direct Bitcoin Timechain Vault Check: <span style="color:#f4a261;">Explorer offline — Station Reported ${C.formatNahInt(reportedVaultBig)}</span></div>`;

            const urlLine = (urlBind && urlBind.privateUnbound)
                ? `<div>• URL Binding: <span style="color:#f4a261;">Private / Unbound URL (Vault key verified)</span></div>`
                : `<div>• URL Binding: <strong style="color:${urlOk ? "#34d399" : "#fda4af"};">${urlOk ? "Verified (" + esc(activePocketStationUrl) + ")" : esc(urlBind.reason)}</strong></div>`;

            const reasonText = !urlOk
                ? urlBind.reason
                : (!porCheck.ok
                    ? porCheck.reason
                    : (!infoOk ? infoPorCheck.reason : (!timechainOk && vaultStatus ? vaultStatus.reason : (backedOk ? "256-Bit Sparse Merkle-Sum & Bitcoin Vault Ownership Verified" : (pocketStationInfo && pocketStationInfo.status_note) || "Reserve deficit detected"))));

            box.innerHTML = `
                <div style="color:${(backedOk || confirmingOk) ? "#34d399" : "#fda4af"}; font-weight:700; margin-bottom:5px;">
                    ${backedOk ? "✓ " : (confirmingOk ? "⏳ " : "⚠️ ")}${esc(reasonText)}
                </div>
                <div>• Your Included Pocket Balance: <strong style="color:#00f0ff;">${C.formatNahInt((porCheck && porCheck.liabilityNah) || 0n)}</strong></div>
                <div>• Total Owed Across All Pockets: <strong>${C.formatNahInt(liabTotalBig)}</strong> (${Number((porCheck && porCheck.leafCount) || 0).toLocaleString("en-US")} active Pockets)</div>
                ${timechainLine}
                ${urlLine}
                <div>• Station Vault Bitcoin Address: <a href="https://mempool.space/address/${esc(vAddr)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">${esc(vAddr)} ↗</a></div>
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
                <div style="display:flex; justify-content:space-between; font-weight:700;">
                    <span style="color:#059669;">⏳ TIMECHAIN TOP-UP CONFIRMING (3 CONFS)</span>
                    <span style="font-family:var(--font-mono); color:#05224d;">+${C.formatNahInt(d.amount_nah)}</span>
                </div>
                <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                    Coin: <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(d.txid || "").slice(0, 10))}...:${Number(d.vout || 0)} ↗</a>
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
                    <div style="display:flex; justify-content:space-between; font-weight:700;">
                        <span style="color:#0b4594;">⏳ TIMECHAIN WITHDRAWAL (${esc(w.status)})</span>
                        <span style="font-family:var(--font-mono); color:#be123c;">-${C.formatNahInt(w.amount_nah)}</span>
                    </div>
                    <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                        To: ${C.shortAddress(w.recipient_address)} • Tx: <a href="https://mempool.space/tx/${esc(w.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(w.txid || "").slice(0, 12))}... ↗</a>
                    </div>
                    ${cancelBtn}
                </div>
            `;
        }).join("");

        box.innerHTML = `<div class="sub-heading" style="margin-bottom:6px;">⏳ PENDING BITCOIN TIMECHAIN ACTIVITY</div>${depHtml}${wdHtml}`;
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

    // Community Zap Hub: My Zap Circle (saved peers + recent verified POCKET_TO_POCKET peers)
    function renderCommunityZapCircle() {
        const C = core();
        const box = byId("pocket-zap-circle-list");
        if (!box) return;

        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const coldAddr = String((pocketStationInfo && pocketStationInfo.cold_address) || "").trim().toLowerCase();
        const merged = [];
        const seen = new Set();

        for (const sp of savedZapPeers) {
            if (!sp || sp.address === myAddr || C.getForbiddenRecipientReason(sp.address, pocketStationInfo)) continue;
            seen.add(sp.address);
            merged.push({
                address: sp.address,
                handle: sp.handle || "Saved Peer",
                isSaved: true,
                subNote: sp.address === coldAddr ? "Station Register" : "Saved in Zap Circle"
            });
        }

        const txs = (walletStateSnap && Array.isArray(walletStateSnap.recent_transfers)) ? walletStateSnap.recent_transfers : [];
        for (const tx of txs) {
            if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
            const sAddr = String(tx.sender_address || "").trim().toLowerCase();
            const rAddr = String(tx.recipient_address || "").trim().toLowerCase();
            const peer = sAddr === myAddr ? rAddr : sAddr;
            if (!peer || peer === myAddr || peer === coldAddr || seen.has(peer)) continue;
            if (!C.isValidP2trAddress(peer) || C.getForbiddenRecipientReason(peer, pocketStationInfo)) continue;
            seen.add(peer);
            const isIncoming = rAddr === myAddr;
            merged.push({
                address: peer,
                handle: "Recent Zap Peer",
                isSaved: false,
                subNote: `${isIncoming ? "Zapped you" : "You zapped"} ${C.formatNahInt(tx.amount_nah)}`
            });
            if (merged.length >= 12) break;
        }

        if (!merged.length) {
            box.innerHTML = `<div style="padding:4px 0; color:#64748b;">Peers you zap or save appear here for 1-tap zapping.</div>`;
            return;
        }

        box.innerHTML = merged.slice(0, 12).map(item => {
            const auxBtn = item.isSaved
                ? `<button type="button" class="zap-mini-btn" data-name-peer="${esc(item.address)}" title="Rename peer">✎</button><button type="button" class="zap-mini-btn" data-remove-peer="${esc(item.address)}" title="Remove saved peer">✕</button>`
                : `<button type="button" class="zap-mini-btn" data-name-peer="${esc(item.address)}" title="Save nickname">+ NAME</button>`;
            return `
                <div class="zap-peer-row">
                    <div class="zap-peer-meta">
                        <div class="zap-peer-handle">${esc(item.handle)}</div>
                        <div class="zap-peer-addr">${C.shortAddress(item.address)} • ${esc(item.subNote)}</div>
                    </div>
                    <div class="zap-peer-actions">
                        <button type="button" class="zap-inline-btn" data-zap-addr="${esc(item.address)}">⚡ ZAP</button>
                        ${auxBtn}
                    </div>
                </div>
            `;
        }).join("");
    }

    function renderZapBoardList(peersList) {
        const C = core();
        const box = byId("pocket-zap-board-list");
        if (!box) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";

        if (!peersList || !peersList.length) {
            box.innerHTML = `<div style="padding:4px 0; color:#64748b;">No public check-ins yet on this Station — tap <strong>📣 CHECK IN ON BOARD</strong> above to list your Pocket.</div>`;
            return;
        }

        box.innerHTML = peersList.slice(0, 10).map(item => {
            const isMe = myAddr && item.address === myAddr;
            const handle = isMe
                ? "You (Checked In on Board)"
                : (findSavedPeerHandle(item.address) || "Active Station Member");
            const actionHtml = isMe
                ? `<span class="pill-badge pill-green" style="margin:0; font-size:9px; padding:3px 8px;">✓ ON BOARD</span>`
                : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(item.address)}">⚡ ZAP</button>`;
            return `
                <div class="zap-peer-row">
                    <div class="zap-peer-meta">
                        <div class="zap-peer-handle">${esc(handle)}</div>
                        <div class="zap-peer-addr">${C.shortAddress(item.address)} • Checked in ${esc(formatLocalTime(item.lastTs))}</div>
                    </div>
                    <div class="zap-peer-actions">
                        ${actionHtml}
                    </div>
                </div>
            `;
        }).join("");
    }

    async function refreshZapBoard(forceRefresh = false) {
        const C = core();
        const box = byId("pocket-zap-board-list");
        if (!box || !pocketStationInfo || !navigator.onLine) return;

        const stUrl = activePocketStationUrl;
        const stPubkey = String(pocketStationInfo.station_pubkey_hex || "").trim();
        const coldAddr = String(pocketStationInfo.cold_address || "").trim().toLowerCase();

        if (!C.isValidP2trAddress(coldAddr) || C.getForbiddenRecipientReason(coldAddr, pocketStationInfo)) {
            box.innerHTML = `<div style="padding:4px 0; color:#64748b;">This Station has not configured a public register address yet.</div>`;
            return;
        }

        const now = Date.now();
        if (
            !forceRefresh &&
            zapBoardCache.stationUrl === stUrl &&
            zapBoardCache.coldAddr === coldAddr &&
            (now - zapBoardCache.ts) < ZAP_BOARD_TTL_MS
        ) {
            renderZapBoardList(zapBoardCache.peers);
            return;
        }

        const myBoardSeq = ++zapBoardSeq;
        try {
            const st = await fetchJson(`${stUrl}/station/v1/state/${encodeURIComponent(coldAddr)}`);
            if (myBoardSeq !== zapBoardSeq || stUrl !== activePocketStationUrl) return;

            const seen = new Set();
            const peers = [];
            for (const tx of (st.recent_transfers || [])) {
                if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
                if (String(tx.recipient_address || "").trim().toLowerCase() !== coldAddr) continue;
                const sender = String(tx.sender_address || "").trim().toLowerCase();
                if (!sender || sender === coldAddr || seen.has(sender)) continue;
                if (!C.isValidP2trAddress(sender) || C.getForbiddenRecipientReason(sender, pocketStationInfo)) continue;
                const sigOk = await C.verifyPaymentReceipt(tx, stPubkey);
                if (!sigOk) continue;
                seen.add(sender);
                peers.push({
                    address: sender,
                    lastTs: Number(tx.created_at || 0),
                    amountNah: tx.amount_nah
                });
                if (peers.length >= 10) break;
            }
            if (myBoardSeq !== zapBoardSeq || stUrl !== activePocketStationUrl) return;
            zapBoardCache = { stationUrl: stUrl, coldAddr, ts: Date.now(), peers };
            renderZapBoardList(peers);
        } catch (e) {
            if (myBoardSeq === zapBoardSeq) {
                box.innerHTML = `<div style="padding:4px 0; color:#64748b;">Could not load Station board right now — tap ↻ REFRESH to retry.</div>`;
            }
        }
    }

    async function handleBoardCheckIn() {
        touchActivity();
        if (!unlockedAccount) return;
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return;
        const C = core();

        const coldAddr = String(pocketStationInfo.cold_address || "").trim().toLowerCase();
        if (!C.isValidP2trAddress(coldAddr) || C.getForbiddenRecipientReason(coldAddr, pocketStationInfo)) {
            showPocketNotice("⚠️ This Station has not configured a personal <span class='inline-code'>STATION_COLD_ADDRESS</span> for its register board yet.", true);
            return;
        }

        const minTapBig = getPolicyBound(pocketStationInfo, "min_transfer_nah", 1n);
        const minFlBig = getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n);
        const checkInFeeBig = computeLocalSendFeeBig(minTapBig, pocketStationInfo);
        const reqOpenCheckInBig = minFlBig + minTapBig + checkInFeeBig;
        const maxPartialBig = C.parseNonNegBigInt(
            walletStateSnap && walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_partial_send_nah,
            C.MAX_NAH_SUPPLY
        ) ?? 0n;

        if (maxPartialBig < minTapBig) {
            const feePartTxt = checkInFeeBig > 0n ? ` + ${C.formatNahInt(checkInFeeBig)} fee` : "";
            showPocketNotice(
                `💡 <strong>Keep Your Pocket Open When Checking In:</strong> Hold at least <strong>${C.formatNahInt(reqOpenCheckInBig)}</strong> in your Pocket before checking in (${C.formatNahInt(minTapBig)} check-in tap${feePartTxt} + ${C.formatNahInt(minFlBig)} open-Pocket floor) so members on this Station can zap you back.`,
                true
            );
            return;
        }

        const checkInUri = C.encodeNahPaymentUri({
            recipientAddress: coldAddr,
            amountNah: minTapBig,
            stationUrl: activePocketStationUrl,
            memo: "Zap Board Check-In"
        });
        await openSendDrawer(checkInUri, true, true);
    }

    async function renderVerifiedTransferHistory(txs, stationPubkeyHex, myAddress) {
        const C = core();
        const listEl = byId("pocket-history-list");
        if (!listEl) return;
        if (!txs.length) {
            listEl.innerHTML = "No Pocket transfers yet on this Station.";
            return;
        }
        const coldAddr = String((pocketStationInfo && pocketStationInfo.cold_address) || "").trim().toLowerCase();
        const rows = [];

        for (const tx of txs.slice(0, 20)) {
            const sigOk = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            const railUpper = String(tx.rail || "").trim().toUpperCase();
            const isDeposit = railUpper === "POCKET_DEPOSIT";
            const sAddr = String(tx.sender_address || "").trim().toLowerCase();
            const rAddr = String(tx.recipient_address || "").trim().toLowerCase();
            const isIncoming = isDeposit || (rAddr === myAddress && sAddr !== myAddress);
            const sign = isIncoming ? "+" : "-";
            const col = isIncoming ? "#059669" : "#be123c";
            const peer = isIncoming ? sAddr : rAddr;
            const isColdPeer = Boolean(coldAddr && peer === coldAddr);
            const savedHandle = !isDeposit && !isColdPeer ? findSavedPeerHandle(peer) : "";
            const peerLabel = isDeposit
                ? "Bitcoin Timechain Top-Up"
                : (isIncoming ? "From: " : "To: ") + (savedHandle ? `${esc(savedHandle)} (${C.shortAddress(peer)})` : (isColdPeer ? `Station Register (${C.shortAddress(peer)})` : C.shortAddress(peer)));

            const opFeeBig = C.parseNonNegBigInt(tx.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const feeNote = opFeeBig > 0n ? ` (fee: ${C.formatNahInt(opFeeBig)})` : "";
            const matchCode = C.formatReceiptMatchCode(tx.transfer_id);

            const canZapPeer = railUpper === "POCKET_TO_POCKET" &&
                peer && peer !== myAddress && !isColdPeer &&
                C.isValidP2trAddress(peer) && !C.getForbiddenRecipientReason(peer, pocketStationInfo);
            const zapBtnHtml = canZapPeer
                ? `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(peer)}" style="padding:2px 8px; font-size:9.5px;">${isIncoming ? "⚡ ZAP BACK" : "⚡ ZAP"}</button>`
                : "";

            rows.push(`
                <div style="padding:8px 0; border-bottom:1px solid #e2e8f0; font-size:11.5px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; font-weight:700;">
                        <span style="color:#05224d;">${esc(formatRailLabel(railUpper, isColdPeer))} <span style="font-family:var(--font-mono); color:#0b4594; background:#eef5ff; border:1px solid #bfd6f6; border-radius:4px; padding:0 5px; font-size:10px;">${esc(matchCode)}</span> ${sigOk ? '<span style="color:#059669;">✓</span>' : '<span style="color:#be123c;">⚠️</span>'}</span>
                        <span style="font-family:var(--font-mono); color:${col}; white-space:nowrap;">${sign}${C.formatNahInt(tx.amount_nah)}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; color:#64748b; font-size:10.5px; margin-top:3px; flex-wrap:wrap;">
                        <span>${peerLabel}${esc(feeNote)}</span>
                        <span style="display:inline-flex; align-items:center; gap:6px;">${zapBtnHtml}<span>${esc(formatLocalTime(tx.created_at))}</span></span>
                    </div>
                </div>
            `);
        }
        listEl.innerHTML = rows.join("");
    }

    // --- 8. POCKET ACTION DRAWERS (SCAN / ZAP & PAY / ZAP LINK & QR / TOP UP / WITHDRAW) ---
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

    function routeDecodedUriOrSend(rawVal, scrollToDrawer = false) {
        const C = core();
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = C.decodeNahPaymentUri(val, activePocketStationUrl, true);
            if (isTimechainRailPreference(dec.preferred_rail)) {
                const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer);
                return;
            }
            openSendDrawer(dec.nah_uri, true, scrollToDrawer);
            return;
        } catch (e) {}
        openSendDrawer(val, true, scrollToDrawer);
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
        const body = openDrawerShell("scan", "📷 SCAN PAYMENT OR ZAP QR");
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        body.innerHTML = `
            ${hasDetector ? `
                <div id="scan-video-wrap" style="background:#050a14; border:2px solid #00f0ff; border-radius:13px; overflow:hidden; margin-bottom:9px; position:relative;">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:11.5px; font-weight:700; color:#059669; text-align:center; margin-bottom:9px;">
                    📷 Point camera at shop or member QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Camera Link QR</strong> directly from your phone's Camera app to open it automatically, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste #nah: link, nah:... or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-scan-paste" class="btn-cream" style="width:auto; padding:0 12px; white-space:nowrap;">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ REVIEW ZAP / PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const go = (rawVal) => {
            const val = String(rawVal || (inp && inp.value) || "").trim();
            if (!val) return;
            try {
                const dec = core().decodeNahPaymentUri(val, activePocketStationUrl, true);
                stopCameraStream();
                routeDecodedUriOrSend(dec.nah_uri, true);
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

    function computeQuickZapPresets(infoObj) {
        const minTap = getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const openFl = getEffectiveOpenFloor(infoObj);
        const maxPay = getPolicyBound(infoObj, "max_payment_nahs", core().MAX_NAH_SUPPLY);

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
            if (v >= minTap && v <= maxPay && !unique.includes(v)) {
                unique.push(v);
            }
        }
        while (unique.length < 4) {
            const last = unique.length ? unique[unique.length - 1] : minTap;
            const next = last * 10n;
            if (next > maxPay || unique.includes(next)) break;
            unique.push(next);
        }
        unique.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        return unique.slice(0, 4);
    }

    function formatCompactZapChip(valBig) {
        return "⚡ " + valBig.toLocaleString("en-US");
    }

    // --- DRAWER B: ZAP / PAY PURE NAH (QUICK-ZAP CHIPS + 0-NAH & OPEN-POCKET HELPERS) ---
    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        touchActivity();
        const C = core();
        const isToggleClose = !forceOpen && !prefillRaw && activeDrawerMode === "send" && byId("pocket-drawer-box") && byId("pocket-drawer-box").style.display === "block";
        if (isToggleClose) {
            closePocketDrawer();
            return;
        }
        if (!(await ensurePocketStationReady("send"))) return;

        const body = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nah", Boolean(forceOpen || prefillRaw));
        if (!body) return;

        let initAddr = "";
        let initAmt = "";
        let initMemo = "";
        let initRemoteStation = "";
        let boundUriAddr = "";

        if (prefillRaw) {
            try {
                const dec = C.decodeNahPaymentUri(prefillRaw, activePocketStationUrl, true);
                if (isTimechainRailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer);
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
        const presets = computeQuickZapPresets(pocketStationInfo);
        const gateInit = getPocketStationGate();
        const curPocketBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;

        const reserveNoticeHtml = (!gateInit.reserveHealthy && gateInit.reason)
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11px;">⚠️ <strong>Station Reserve Notice:</strong> ${esc(gateInit.reason)}</div>`
            : "";

        const zeroPocketHintHtml = (curPocketBal === 0n)
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                   💡 <strong>Your Pocket Balance Is 0 nahs:</strong> Tap <button type="button" class="zap-mini-btn" data-open-deposit="1">📥 TOP UP</button> if you already hold <strong>nah</strong> on your <span class="inline-code">bc1p</span> address (or get <strong>nah</strong> on ${buildAcquireNahLinksHtml()}), or tap <button type="button" class="zap-mini-btn" data-open-recv="1">📲 MY ZAP LINK</button> to receive a zap.
               </div>`
            : "";

        body.innerHTML = `
            ${reserveNoticeHtml}
            ${zeroPocketHintHtml}
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT bc1p ADDRESS OR #nah: ZAP LINK</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste #nah: link, nah:... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-send-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px; white-space:nowrap;">MAX</button>
            </div>
            <div id="send-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:5px;">QUICK-ZAP PRESETS OR ENTER AMOUNT (MIN ${C.formatNahInt(minTapBig)})</div>
            <div id="send-zap-chips" class="zap-chip-row">
                ${presets.map(v => `<button type="button" class="zap-chip" data-zap-preset="${v.toString()}">${esc(formatCompactZapChip(v))}</button>`).join("")}
            </div>
            <input type="text" inputmode="numeric" maxlength="21" id="send-amt-input" class="sovereign-input" value="${esc(initAmt)}" placeholder="e.g. 100,000" style="font-family:var(--font-mono); font-size:17px; font-weight:700; text-align:right; margin-bottom:9px;">

            <div id="send-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;">
                Enter recipient and whole-number <strong>nah</strong> amount to quote fee.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ⚡ CONFIRM &amp; ZAP nah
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
        const chipBtns = body.querySelectorAll("button[data-zap-preset]");

        const syncActivePresetChip = () => {
            const curAmt = C.parseStrictNahAmount(amtInp.value);
            chipBtns.forEach(b => {
                b.classList.toggle("active", Boolean(curAmt && b.getAttribute("data-zap-preset") === curAmt.toString()));
            });
        };

        const resetPostTxBanner = () => {
            if (resBox && resBox.style.display !== "none") {
                resBox.style.display = "none";
                resBox.innerHTML = "";
            }
            if (sendBtn) sendBtn.textContent = "⚡ CONFIRM & ZAP nah";
        };

        const parseRecipientField = () => {
            const raw = String(recipInp.value || "").trim();
            const unwrapped = C.unwrapNahPaymentInput(raw);
            if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
                const dec = C.decodeNahPaymentUri(unwrapped, activePocketStationUrl, true);
                if (isTimechainRailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : amtInp.value;
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, true);
                    return "__ROUTED_TIMECHAIN__";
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
            syncActivePresetChip();
            const myQuoteSeq = ++sendQuoteSeq;
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;

            let cleanR = "";
            try {
                cleanR = parseRecipientField();
                if (cleanR === "__ROUTED_TIMECHAIN__") return;
            } catch (err) {
                if (badgeEl) badgeEl.style.display = "none";
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            const forbiddenReason = C.isValidP2trAddress(cleanR)
                ? C.getForbiddenRecipientReason(cleanR, pocketStationInfo)
                : "";

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR) && !forbiddenReason) {
                    const isColdReg = pocketStationInfo && cleanR === String(pocketStationInfo.cold_address || "").toLowerCase();
                    const savedName = !isColdReg ? findSavedPeerHandle(cleanR) : "";
                    const prefixTxt = isColdReg
                        ? "🏪 Station Register / Pool: "
                        : (savedName ? `⚡ ${esc(savedName)}: ` : "✓ Recipient Checksum: ");
                    const memoLine = activeMemo ? `<div style="color:#059669; font-family:var(--font-ui); margin-top:3px;">📝 Note: ${esc(activeMemo)}</div>` : "";
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${prefixTxt}${C.formatAddressHighlight(cleanR)}${memoLine}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (forbiddenReason) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(forbiddenReason)}</span>`;
                return;
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== activePocketStationUrl) {
                    const gateForCross = getPocketStationGate();
                    const canSwitchRemote = !C.isLoopbackStationUrl(activeDestStation) || C.isLoopbackStationUrl(activePocketStationUrl);
                    const switchBtnHtml = canSwitchRemote
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:8px; font-size:10.5px;">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark" style="padding:8px; font-size:10.5px;">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box" style="margin:0;">
                            🌐 This link belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : ""}" style="margin-top:7px;">
                                ${switchBtnHtml}
                                ${tcCrossBtn}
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
                                }), true, true);
                            }
                        };
                    }
                    const tcBtn = byId("btn-pay-cross-tc");
                    if (tcBtn) {
                        tcBtn.onclick = () => {
                            openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true, true);
                        };
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to settle directly to their <span class="inline-code">bc1p</span> address).`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const gate = getPocketStationGate();
            if (!gate.urlOk) {
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                }
                return;
            }

            if (unlockedAccount && cleanR === unlockedAccount.address) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Recipient matches your own Pocket address — enter another member or shop <span class="inline-code">bc1p</span> address.</span>`;
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Tap a quick-zap preset or enter a valid <span class='inline-code'>bc1p</span> recipient and whole-number <strong>nah</strong> amount.";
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
                    const openFl = getEffectiveOpenFloor(pocketStationInfo);
                    const floorErr = enough && rem > 0n && rem < minFl;

                    latestQuote = { raw: q, qAmtBig, feeBig, totBig };

                    let warnLine = "";
                    if (!q.recipient_eligible) {
                        const rNote = String(q.recipient_note || "Recipient cannot accept this transfer size.");
                        const needsOpenFloor = /open a new Pocket/i.test(rNote) && qAmtBig < openFl;
                        const openBtnHtml = needsOpenFloor
                            ? `<div style="margin-top:6px;"><button type="button" id="btn-set-open-floor" class="zap-inline-btn">⚡ SET ${C.formatNahInt(openFl)} TO OPEN THEIR POCKET</button></div>`
                            : "";
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ ${esc(rNote)}${openBtnHtml}</div>`;
                    } else if (!enough) {
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                    } else if (floorErr) {
                        warnLine = formatPocketFloorWarning(rem, minFl);
                    }

                    quoteEl.innerHTML = `
                        <div style="display:flex; justify-content:space-between;"><span>• Rail:</span><strong style="color:#059669;">${q.direct_to_cold_register ? "KEYLESS COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)"}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Amount:</span><strong>${C.formatNahInt(qAmtBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Fee:</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong style="color:#05224d;">${C.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;

                    const setOpenBtn = byId("btn-set-open-floor");
                    if (setOpenBtn) {
                        setOpenBtn.onclick = () => {
                            touchActivity();
                            amtInp.value = openFl.toLocaleString("en-US");
                            triggerQuote(true);
                        };
                    }
                    if (sendBtn) sendBtn.disabled = !(getPocketStationGate().urlOk && q.recipient_eligible && enough && !floorErr);
                } catch (err) {
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 160);
        };

        chipBtns.forEach(btn => {
            btn.onclick = () => {
                touchActivity();
                const val = C.parseStrictNahAmount(btn.getAttribute("data-zap-preset"));
                if (val) {
                    amtInp.value = val.toLocaleString("en-US");
                    triggerQuote(true);
                }
            };
        });

        recipInp.oninput = () => { touchActivity(); triggerQuote(true); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); triggerQuote(true); };

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = async () => {
                touchActivity();
                if (!walletStateSnap && navigator.onLine) {
                    await refreshPocketState(false);
                }
                const mx = C.parseNonNegBigInt(
                    (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds && latestQuote.raw.pocket_bounds.max_spendable_send_nah) ??
                    (walletStateSnap && walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah),
                    C.MAX_NAH_SUPPLY
                ) ?? 0n;
                if (mx > 0n) {
                    amtInp.value = mx.toLocaleString("en-US");
                    triggerQuote(true);
                } else if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ No 1-tap spendable balance right now (your Pocket balance is <strong>0 nahs</strong>).</span>`;
                }
            };
        }

        sendBtn.onclick = async () => {
            if (!latestQuote || !unlockedAccount || !pocketStationInfo) return;
            touchActivity();
            const gate = getPocketStationGate();
            if (!gate.urlOk) {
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
            const isColdTarget = cleanR === String(pocketStationInfo.cold_address || "").trim().toLowerCase();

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
                            <div style="color:#fada5e; font-family:var(--font-mono); font-weight:700; font-size:15px; margin-bottom:5px;">
                                ⚡ ZAPPED ${C.formatNahInt(amtBig)}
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
                sendBtn.textContent = "✓ ZAP CONFIRMED";
                await refreshPocketState(false);
                if (isColdTarget) {
                    refreshZapBoard(true).catch(() => {});
                }
            } catch (err) {
                if (!isUnlockedFor(senderAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = renderErrorNoticeHtml(err.message);
                }
                sendBtn.disabled = false;
                sendBtn.textContent = "⚡ CONFIRM & ZAP nah";
                await refreshPocketState(false);
            }
        };

        triggerQuote(false);

        if (scrollToDrawer) {
            scrollElementIntoViewSmooth("pocket-drawer-box");
        }
        if (C.isValidP2trAddress(initAddr) && !initAmt && !initRemoteStation && amtInp) {
            setTimeout(() => {
                if (activeDrawerMode === "send") {
                    try { amtInp.focus({ preventScroll: true }); } catch (e) { amtInp.focus(); }
                }
            }, 90);
        }
    }

    // --- DRAWER C: MY FORUM ZAP LINK & RECEIVE QR ---
    function openReceiveQrDrawer() {
        touchActivity();
        if (!unlockedAccount) return;
        const C = core();
        const body = openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR");
        if (!body) return;

        const floorBig = getEffectiveOpenFloor(pocketStationInfo);
        const minTapBig = getPolicyBound(pocketStationInfo, "min_transfer_nah", 1n);
        const curBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;

        const zeroBalHint = (curBal === 0n && floorBig > 1n)
            ? `
                <div class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 <strong>New Pocket Note:</strong> Your Pocket balance on this Station is currently <strong>0 nahs</strong>, so the first zap or top-up that opens it must be at least <strong>${C.formatNahInt(floorBig)}</strong> (once open, zaps start at <strong>${C.formatNahInt(minTapBig)}</strong>; keeping extra above ${C.formatNahInt(floorBig)} lets senders zap partial amounts without sweeping back to 0).
                    <div style="margin-top:5px;">
                        <button type="button" id="btn-prefill-open-recv" class="zap-mini-btn">⚡ PREFILL ${C.formatNahInt(floorBig)} OPENING AMOUNT</button>
                    </div>
                </div>
            `
            : "";

        body.innerHTML = `
            ${zeroBalHint}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="21" id="recv-amt-input" class="sovereign-input" placeholder="Optional nah amount" style="flex:1; text-align:right; font-family:var(--font-mono);">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note / handle" style="flex:1;">
            </div>
            <div style="text-align:center;">
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 FORUM &amp; CAMERA LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ RAW nah: URI</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10.5px; text-align:left;"></div>
                <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
            </div>
        `;

        let curDisplayedUri = "";
        const btnWeb = byId("btn-recv-mode-web");
        const btnRaw = byId("btn-recv-mode-raw");
        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");

        const render = () => {
            if (!unlockedAccount) return;
            const rawA = (aInp && aInp.value) || "";
            const rawM = (mInp && mInp.value) || "";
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

        const prefillBtn = byId("btn-prefill-open-recv");
        if (prefillBtn && aInp) {
            prefillBtn.onclick = () => {
                aInp.value = floorBig.toLocaleString("en-US");
                render();
            };
        }
        if (btnWeb) btnWeb.onclick = () => { recvQrFormat = "web"; render(); };
        if (btnRaw) btnRaw.onclick = () => { recvQrFormat = "raw"; render(); };
        if (aInp) aInp.oninput = () => { formatInputDigitsAsNah(aInp); render(); };
        if (mInp) mInp.oninput = render;
        const cpBtn = byId("btn-copy-recv-uri");
        if (cpBtn) cpBtn.onclick = () => copyTextWithFeedback(curDisplayedUri, cpBtn, "✓ ZAP LINK COPIED!");
        render();
    }

    // --- DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN (FAIL-CLOSED GATE) ---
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
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN TIMECHAIN", true);
        if (!body) return;

        body.innerHTML = `<div style="font-size:12px; font-weight:600; text-align:center; padding:12px;">Cross-verifying 3-confirmation coins across the Bitcoin timechain &amp; nah-core indexers...</div>`;

        try {
            const coins = await C.fetchCrossVerifiedL1Coins(myAddr, activePocketStationUrl);
            if (activeDrawerMode !== "deposit" || !isUnlockedFor(myAddr)) return;

            let availNahCoins = (coins.nah_coins || []).slice();
            let availDepFeeCoins = (coins.deposit_btc_fee_coins || coins.btc_fee_coins || []).slice();
            const confCoins = coins.confirming_coins || [];
            const incomingConfNah = C.parseNonNegBigInt(coins.incoming_confirming_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const lockedCnt = Number(coins.locked_nah_coins_count || 0);
            const lockedTot = coins.locked_nah_total || 0n;

            const defRate = Number((pocketStationInfo.feerates_sat_vb && pocketStationInfo.feerates_sat_vb.half_hour_sat_vb) || 1.5);
            const curBal = C.parseNonNegBigInt(walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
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
                <div style="font-size:11px; font-weight:500; color:#334155; background:#fff9ef; border:1px solid #f4a261; border-radius:9px; padding:7px 10px; margin-bottom:9px; line-height:1.45;">
                    💡 <strong>At a shop counter right now?</strong> You can pay their QR directly on the Bitcoin timechain today, and top up this Pocket (3 confirmations) for instant taps next visit.
                </div>
                <div id="dep-summary-card" class="card-dark" style="margin:0 0 10px 0; padding:11px 12px; font-size:11px; line-height:1.52;"></div>
                <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nah</div>
                <div style="display:flex; gap:6px; margin-bottom:8px;">
                    <input type="text" inputmode="numeric" maxlength="21" id="dep-amt-input" class="sovereign-input" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nah amount" style="flex:1; font-family:var(--font-mono); font-size:15px; font-weight:700; text-align:right;">
                    <button type="button" id="btn-dep-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:11.5px; font-weight:600;">
                    <span>Bitcoin Miner Feerate (sat/vB):</span>
                    <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:88px; text-align:right; padding:7px; font-family:var(--font-mono);">
                </div>
                <div id="dep-preview-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;"></div>
                <button type="button" id="btn-exec-deposit" class="btn-green" disabled>📥 SIGN &amp; SUBMIT TIMECHAIN TOP-UP</button>
                <div id="dep-result-box" style="display:none; margin-top:9px;"></div>
            `;

            const summaryCard = byId("dep-summary-card");
            const amtInp = byId("dep-amt-input");
            const rateInp = byId("dep-rate-input");
            const prevBox = byId("dep-preview-box");
            const depBtn = byId("btn-exec-deposit");
            const resBox = byId("dep-result-box");

            const renderSummaryCard = () => {
                if (!summaryCard) return;
                let confLineHtml = "";
                if (incomingConfNah > 0n) {
                    confLineHtml = `<div style="color:#fceea7;">• Incoming Timechain <strong>nah</strong> (&lt; 3 confs): <strong>${C.formatNahInt(incomingConfNah)}</strong> confirming</div>`;
                } else if (confCoins.length > 0) {
                    confLineHtml = `<div style="color:#fceea7;">• Confirming (&lt; 3 confs): ${confCoins.length} coin(s)</div>`;
                }
                summaryCard.innerHTML = `
                    <div>• Verified Timechain <strong>nah</strong> (3+ confs): <strong style="color:#00f0ff;">${C.formatNahInt(sumAvailNah())}</strong> (${availNahCoins.length} coins)</div>
                    <div>• Plain BTC Fee Balance (3+ confs): <strong style="color:#fada5e;">${sumAvailSats().toLocaleString("en-US")} sats</strong> (${availDepFeeCoins.length} coins)</div>
                    ${confLineHtml}
                    ${lockedCnt > 0 ? `<div style="color:#fda4af;">• Temporarily Station-Locked (15m): ${lockedCnt} coin(s) (${C.formatNahInt(lockedTot)})</div>` : ""}
                `;
            };

            const resetDepBanner = () => {
                if (resBox && resBox.style.display !== "none") {
                    resBox.style.display = "none";
                    resBox.innerHTML = "";
                }
                if (depBtn) depBtn.textContent = "📥 SIGN & SUBMIT TIMECHAIN TOP-UP";
            };

            const updatePreview = (clearBanner = false) => {
                if (clearBanner) resetDepBanner();
                const gate = getPocketStationGate();
                if (!gate.allowDeposit) {
                    prevBox.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                    depBtn.disabled = true;
                    return;
                }

                if (availNahCoins.length === 0) {
                    if (incomingConfNah > 0n) {
                        prevBox.innerHTML = `
                            <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                                ⏳ Incoming <strong>${C.formatNahInt(incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                            </div>
                            <div style="font-size:11px; color:#475569;">
                                Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain BTC fee balance (e.g. 5,000–10,000 sats) to cover the top-up miner fee.
                            </div>
                        `;
                    } else if (confCoins.length > 0) {
                        prevBox.innerHTML = `
                            <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                                ⏳ You have ${confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                            </div>
                            <div style="font-size:11px; color:#475569;">
                                Need <strong>NAH•SOVEREIGN•DIAMOND</strong>? Acquire <strong>nah</strong> on ${buildAcquireNahLinksHtml()} (plus a small plain BTC fee balance, e.g. 5,000–10,000 sats) and send to your <span class="inline-code">bc1p</span> address above.
                            </div>
                        `;
                    } else {
                        prevBox.innerHTML = `
                            <div style="color:#05224d;">
                                💎 <strong>No confirmed nah coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>
                                Acquire <strong>NAH•SOVEREIGN•DIAMOND</strong> on ${buildAcquireNahLinksHtml()} (plus a small plain BTC fee balance, e.g. 5,000–10,000 sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.
                            </div>
                        `;
                    }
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
                    const openFloor = getEffectiveOpenFloor(pocketStationInfo);
                    if (amtBig < openFloor) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ New Pocket opening minimum on this Station is <strong>${C.formatNahInt(openFloor)}</strong>.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                }
                if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                    prevBox.innerHTML = `<span style="color:#be123c;">⚠️ Top-up would exceed this Station's Pocket limit (<strong>${C.formatNahInt(maxPocketBig)}</strong>) — keep larger savings offline at nahkahmotors.com.</span>`;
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
                    <div style="display:flex; justify-content:space-between;"><span>• Timechain nah Change Returned:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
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
                    } else if (prevBox) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ No confirmed <strong>nah</strong> coins (3+ confs) available to top up from your <span class="inline-code">bc1p</span> address.</span>`;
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
                                <div style="color:#34d399; font-weight:700; margin-bottom:4px;">✅ TIMECHAIN TOP-UP BROADCASTED!</div>
                                <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                    Credits automatically after 3 Bitcoin confirmations.<br>
                                    TxID: <a href="https://mempool.space/tx/${esc(signed.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${esc(signed.txid)} ↗</a>
                                </div>
                            </div>
                        `;
                    }
                    depBtn.textContent = "✓ TOP-UP SUBMITTED";
                    await refreshPocketState(false);
                } catch (err) {
                    if (!isUnlockedFor(myAddr)) return;
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = renderErrorNoticeHtml(err.message);
                    }
                    depBtn.disabled = false;
                    depBtn.textContent = "📥 SIGN & SUBMIT TIMECHAIN TOP-UP";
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

    // --- DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN ---
    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "", preferredRail = "", forceOpen = false, scrollToDrawer = false) {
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
        const drawerTitle = prefillDestStation
            ? "⛓️ CROSS-STATION BITCOIN TIMECHAIN PAYOUT"
            : "📤 WITHDRAW TO BITCOIN TIMECHAIN";
        const body = openDrawerShell("withdraw", drawerTitle, true);
        if (!body) return;

        const gate = getPocketStationGate();
        const reserveWarnHtml = (!gate.reserveHealthy && gate.reason)
            ? `<div class="notice-box" style="margin:0 0 9px 0; background:#fff1f2; border-color:#fb7185; color:#be123c; font-size:11px;">⚠️ <strong>Station Reserve Alert:</strong> ${esc(gate.reason)} — Bitcoin timechain exit verification remains active.</div>`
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

        const railToggleHtml = sponsConfigured
            ? `
                <div class="cta-grid-2" style="margin-top:0; margin-bottom:8px;">
                    <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⛓️ MY BTC FEE COIN
                    </button>
                    <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⚡ PAY FEE IN nah
                    </button>
                </div>
            `
            : "";

        body.innerHTML = `
            ${reserveWarnHtml}
            ${railToggleHtml}
            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION BITCOIN ADDRESS (bc1p...)</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="wd-recip-input" class="sovereign-input" value="${esc(prefillRecip || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-wd-self" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px;">SELF</button>
            </div>
            <div id="wd-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah (${esc(amtLabelHint)})</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="21" id="wd-amt-input" class="sovereign-input" value="${esc(prefillAmt)}" placeholder="Enter whole-number nah" style="flex:1; font-family:var(--font-mono); font-size:16px; font-weight:700; text-align:right;">
                <button type="button" id="btn-wd-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
            </div>
            <div id="wd-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;">
                Enter withdrawal amount to calculate Bitcoin timechain settlement details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                📤 VERIFY &amp; BROADCAST ON BITCOIN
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
            if (execBtn) execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN";
        };

        const syncRailButtons = () => {
            if (btnStd) btnStd.className = selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream";
            if (btnSp && sponsConfigured) {
                btnSp.className = selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
            }
        };

        const setRail = (r) => {
            if (r === "SPONSORED_WITHDRAW" && !sponsConfigured) return;
            selectedRail = r;
            syncRailButtons();
            refreshWdQuote(true);
        };
        if (btnStd) btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        if (btnSp && sponsConfigured) {
            btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");
        }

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
            const forbiddenReason = C.isValidP2trAddress(cleanR)
                ? C.getForbiddenRecipientReason(cleanR, pocketStationInfo)
                : "";

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR) && !forbiddenReason) {
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${cleanR === myAddr ? "✓ Your Bitcoin Wallet Checksum: " : "✓ Destination Checksum: "}${C.formatAddressHighlight(cleanR)}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (forbiddenReason) {
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(forbiddenReason)}</span>`;
                return;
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
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;

                    activeQuote = q;
                    const curBal = resolveQuotedPocketBalance(q);
                    const minFl = getPolicyBound(pocketStationInfo, "min_pocket_balance_nah", 1n);

                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const sq = q.sponsored_withdraw || {};
                        if (!sq.available) {
                            qBox.innerHTML = `<span style="color:#be123c;">⚠️ nah-paid withdrawals are temporarily paused on this Station — switch to <strong>MY BTC FEE COIN</strong> above.</span>`;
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
                            <div style="display:flex; justify-content:space-between;"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)}</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Station Exit Fee (paid in nah):</span><strong>${C.formatNahInt(feeNah)}</strong></div>
                            <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong>${C.formatNahInt(totDebit)}</strong></div>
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
                        const highFeeNote = totSats > HIGH_MINER_FEE_WARN_SATS
                            ? `<div style="color:#b45309; margin-top:4px;">⚠️ High Bitcoin fee notice: Miner + exit fee is ${totSats.toLocaleString("en-US")} sats.</div>`
                            : "";

                        let warnHtml = "";
                        if (!okBal) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below withdrawal amount.</div>`;
                        } else if (tooSmallNonSweep) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum withdrawal is ${C.formatNahInt(minWdBig)} (or tap MAX to sweep your full ${C.formatNahInt(curBal)} balance).</div>`;
                        } else if (floorErr) {
                            warnHtml = formatPocketFloorWarning(rem, minFl);
                        }

                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)} (0 nah fee)</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Bitcoin Miner + Exit Fee:</span><strong>${totSats.toLocaleString("en-US")} sats (from your BTC fee coin)</strong></div>
                            <div style="font-size:10.5px; color:#64748b; margin-top:4px;">🛡️ Browser verifies Vault inputs on the Bitcoin timechain, pins exact sat outputs &amp; recomputes BIP-341 TapSighash locally.</div>
                            ${highFeeNote}
                            ${warnHtml}
                        `;
                        execBtn.disabled = !(okBal && !tooSmallNonSweep && !floorErr);
                    }
                } catch (err) {
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 160);
        };

        recipInp.oninput = () => { touchActivity(); refreshWdQuote(true); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); refreshWdQuote(true); };

        byId("btn-wd-max").onclick = async () => {
            touchActivity();
            if (!walletStateSnap && navigator.onLine) {
                await refreshPocketState(false);
            }
            const curBal = C.parseNonNegBigInt(
                (activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs) ??
                (walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs),
                C.MAX_NAH_SUPPLY
            ) ?? 0n;
            if (curBal <= 0n) {
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ Your Pocket balance on this Station is currently 0 nahs.</span>`;
                return;
            }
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
                    } else {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Balance (${C.formatNahInt(curBal)}) is below the nah-paid withdrawal minimum (${C.formatNahInt(minWdBig)}) — tap <strong>⛓️ MY BTC FEE COIN</strong> above to sweep your full balance.</span>`;
                    }
                } catch (err) {
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message || "Could not calculate max withdrawal")}</span>`;
                }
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
                execBtn.textContent = "🔐 VERIFYING & SIGNING BITCOIN TX...";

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
                            <div style="color:#34d399; font-weight:700; margin-bottom:4px;">✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!</div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}<br>
                                TxID: <a href="https://mempool.space/tx/${esc(finalResp.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${esc(finalResp.txid)} ↗</a>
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
                execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN";
                await refreshPocketState(false);
            }
        };

        refreshWdQuote(false);

        if (scrollToDrawer) {
            scrollElementIntoViewSmooth("pocket-drawer-box");
        }
    }

    // --- 9. TAB 4: KEYLESS MERCHANT & COMMUNITY REGISTER POS ---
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
        const loadBtn = byId("btn-pos-connect");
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
        if (card) card.textContent = "Loading Station register & checking Bitcoin Vault proof...";
        if (loadBtn) {
            loadBtn.disabled = true;
            loadBtn.textContent = "LOADING...";
        }

        try {
            const bundle = await fetchAndVerifyStationBundle(normUrl, false);
            const info = bundle.info;
            const coldAddr = String(info.cold_address || "").trim().toLowerCase();
            if (!C.isValidP2trAddress(coldAddr)) {
                throw new Error("Station has not configured a valid bc1p STATION_COLD_ADDRESS yet.");
            }
            const forbiddenCold = C.getForbiddenRecipientReason(coldAddr, info);
            if (forbiddenCold) {
                throw new Error(`Station has not configured a personal STATION_COLD_ADDRESS yet (${forbiddenCold})`);
            }

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posUrlBinding = bundle.urlBind;
            posColdAddress = coldAddr;
            posLoadedOnce = true;
            try { localStorage.setItem(POS_STATION_KEY, normUrl); } catch (e) {}

            const minTr = getPolicyBound(info, "min_transfer_nah", 1n);
            const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
            if (amtInp) {
                amtInp.placeholder = `e.g. 250,000 (min ${C.formatNahInt(minTr)})`;
            }

            const privateNote = bundle.urlBind.privateUnbound ? " • Private/Unbound URL" : "";
            const posFixBtn = buildSafeBoundSwitchBtn(normUrl, bundle.urlBind, "data-switch-pos-station", "LOAD BOUND POS URL");
            const errReason = !bundle.urlBind.ok
                ? bundle.urlBind.reason
                : (!bundle.porRes.ok ? bundle.porRes.reason : (!bundle.vaultStatus.coversLiabilities ? bundle.vaultStatus.reason : (info.status_note || "Reserve deficit detected")));

            if (card) {
                card.innerHTML = `
                    <div style="color:${bundle.reserveHealthy ? "#059669" : "#be123c"}; font-weight:700; margin-bottom:4px;">
                        ${bundle.reserveHealthy ? `✓ Register Ready • Bitcoin Vault Verified${esc(privateNote)}` : `⚠️ ${esc(errReason)}`}
                    </div>
                    ${posFixBtn}
                    <div style="word-break:break-all; font-family:var(--font-mono); font-size:11px;">
                        ❄️ Cold Wallet Target: <strong>${C.formatAddressHighlight(coldAddr)}</strong>
                    </div>
                    <div style="font-size:11px; color:#64748b; margin-top:3px;">
                        Min counter sale / check-in: <strong>${C.formatNahInt(minTr)}</strong> • Fee: <strong>${esc(formatFeeRatePlain(feePpm))}</strong>
                    </div>
                `;
            }

            await pollPosCounterState(false);
            return true;
        } catch (err) {
            posStationInfo = null;
            posUrlBinding = null;
            posColdAddress = "";
            if (card) card.innerHTML = `<span style="color:#be123c;">❌ ${esc(err.message || "Could not load Station POS")}</span>`;
            return false;
        } finally {
            if (loadBtn) {
                loadBtn.disabled = false;
                loadBtn.textContent = "LOAD POS";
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

        const C = core();
        const pollUrl = activePosStationUrl;
        const pollCold = posColdAddress;
        const pollPubkey = posStationInfo.station_pubkey_hex;
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const st = await fetchJson(`${pollUrl}/station/v1/state/${encodeURIComponent(pollCold)}`);
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) {
                return;
            }
            const incoming = (st.recent_transfers || []).filter(
                tx => String(tx.recipient_address || "").toLowerCase() === pollCold
            );

            await renderPosRecentReceipts(incoming, pollPubkey);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                posActiveSale.pollCount = (posActiveSale.pollCount || 0) + 1;
                const minTr = getPolicyBound(posStationInfo, "min_transfer_nah", 1n);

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

                    const sigOk = await C.verifyPaymentReceipt(tx, pollPubkey);
                    if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                        continue;
                    }

                    const rail = String(tx.rail || "").trim().toUpperCase();
                    const matchCode = C.formatReceiptMatchCode(tx.transfer_id);

                    if (rail === "POCKET_TO_POCKET") {
                        posActiveSale.baselineIds.add(tx.transfer_id);
                        posActiveSale.tapCount = (posActiveSale.tapCount || 0) + 1;
                        playPosSuccessTone();

                        const banner = byId("pos-paid-banner");
                        const memBanner = byId("pos-mempool-banner");
                        const pollSt = byId("pos-poll-status");

                        if (posActiveSale.isStatic) {
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-mono); font-size:16px; margin-bottom:5px;">
                                        ✅ TAP #${posActiveSale.tapCount}: +${C.formatNahInt(txAmtBig)} PAID!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:500;">
                                        BIP-340 Schnorr Verified • Payer: ${C.shortAddress(tx.sender_address)} • ${esc(formatLocalTime(tx.created_at))}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#059669";
                                pollSt.textContent = "🟢 Static Counter QR live — ready for next tap...";
                            }
                        } else {
                            posActiveSale.paid = true;
                            if (memBanner) memBanner.style.display = "none";
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-mono); font-size:16.5px; margin-bottom:5px;">
                                        ✅ PAID ${C.formatNahInt(txAmtBig)}!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:500;">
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
                        const memBanner = byId("pos-mempool-banner");
                        if (memBanner && (posActiveSale.isStatic || !posActiveSale.mempoolSeenTxid)) {
                            memBanner.style.display = "block";
                            memBanner.innerHTML = `
                                <div style="color:#fada5e; font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                                    ⏳ BITCOIN TIMECHAIN PAYOUT BROADCAST (0 CONFS • ${esc(matchCode)})
                                </div>
                                <div style="font-weight:500; color:#fceea7;">
                                    Buyer broadcast <strong>${C.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain. Wait for Bitcoin confirmation on larger orders (<a href="https://mempool.space/address/${esc(pollCold)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>).
                                </div>
                            `;
                        }
                    }
                }

                if ((posActiveSale.isStatic || (!posActiveSale.paid && !posActiveSale.mempoolSeenTxid)) &&
                    (posActiveSale.pollCount === 1 || posActiveSale.pollCount % 3 === 0)) {
                    const hit = await C.detectColdAddressMempoolNah({
                        coldAddress: pollCold,
                        vaultAddress: posStationInfo.vault_address || "",
                        exactAmountNah: posActiveSale.isStatic ? 0n : posActiveSale.amountBig,
                        minAmountNah: posActiveSale.isStatic ? minTr : posActiveSale.amountBig,
                        baselineTxids: posActiveSale.baselineMempoolTxids
                    });
                    if (hit && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && pollUrl === activePosStationUrl && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        posActiveSale.mempoolSeenTxid = hit.txid;
                        posActiveSale.baselineMempoolTxids.add(hit.txid);
                        const memBanner = byId("pos-mempool-banner");
                        if (memBanner) {
                            memBanner.style.display = "block";
                            memBanner.innerHTML = `
                                <div style="color:#fada5e; font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                                    ⏳ BITCOIN TIMECHAIN MEMPOOL DETECTED (0 CONFS)
                                </div>
                                <div style="font-weight:500; color:#fceea7;">
                                    Buyer broadcast <strong>${C.formatNahInt(hit.amountNahBig)}</strong> directly on the Bitcoin timechain. Wait for Bitcoin confirmation on larger orders (<a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Mempool Tx ↗</a>).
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
                ? `<span style="color:#059669; font-size:10.5px; font-weight:700; margin-left:4px;">⚡ INSTANT</span>`
                : `<span style="background:#fff7ed; color:#9a3412; border:1px solid #f4a261; border-radius:4px; padding:1px 5px; font-size:9.5px; font-weight:700; margin-left:4px;">⛓️ TIMECHAIN (CHECK CONFS)</span>`;

            rows.push(`
                <div style="padding:8px 0; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between; align-items:center; gap:8px;">
                    <div>
                        <strong style="font-family:var(--font-mono); color:${isInstantPocket ? "#059669" : "#9a3412"};">+${C.formatNahInt(tx.amount_nah)}</strong>
                        <span style="background:#060d1c; color:#fada5e; border-radius:4px; padding:1px 6px; font-family:var(--font-mono); font-size:10px; font-weight:700; margin-left:4px;">${esc(matchCode)}</span>
                        ${railBadge}
                        ${ok ? '<span style="color:#059669; font-size:11px; font-weight:700;"> ✓</span>' : '<span style="color:#be123c;"> ⚠️</span>'}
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
        if (posUrlBinding && !posUrlBinding.ok) {
            alert(`Station URL mismatch: ${posUrlBinding.reason}. Load the bound Station HTTPS URL before displaying a live payment QR.`);
            return;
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
            alert("Cannot generate live Payment QR while offline or unable to reach your Station — check Wi-Fi/5G and try again.");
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
        const memBanner = byId("pos-mempool-banner");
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
                ? "🟢 Static Counter QR live — waiting for taps..."
                : "⏳ Waiting for customer tap...";
            pollSt.innerHTML = `${waitLabel} (<a href="https://mempool.space/address/${esc(posColdAddress)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>)`;
        }
        if (qrBox) {
            qrBox.style.display = "block";
            scrollElementIntoViewSmooth(qrBox);
        }

        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        posSaleSeq++;
        stopPosPolling();
        posActiveSale = null;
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

    // --- 10. NON-WIPING DEEP-LINK PEEK, STRICT-CSP EVENT DELEGATION & BOOT ---
    function peekIncomingDeepLinkNahUri() {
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
            return dec.nah_uri;
        } catch (e) {
            return "";
        }
    }

    function handleIncomingDeepLink() {
        const foundUri = peekIncomingDeepLinkNahUri();
        if (!foundUri) return;
        const C = core();
        openPayTab("tab-pocket");
        if (unlockedAccount && C.isSessionUnlocked()) {
            pendingDeepLinkUri = "";
            clearAddressBarDeepLink();
            hidePocketNotice();
            routeDecodedUriOrSend(foundUri, true);
        } else {
            pendingDeepLinkUri = foundUri;
            renderPendingDeepLinkNotice(true);
        }
    }

    function handleAddZapPeerForm() {
        touchActivity();
        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        try {
            saveOrUpdateZapPeer(addrInp ? addrInp.value : "", nameInp ? nameInp.value : "");
            if (addrInp) addrInp.value = "";
            if (nameInp) nameInp.value = "";
            hidePocketNotice();
            renderCommunityZapCircle();
            renderZapBoardList(zapBoardCache.peers);
            if (walletStateSnap && unlockedAccount) {
                renderVerifiedTransferHistory(
                    walletStateSnap.recent_transfers || [],
                    walletStateSnap.station_pubkey_hex,
                    unlockedAccount.address
                ).catch(() => {});
            }
        } catch (err) {
            showPocketNotice("⚠️ " + esc(err.message || "Could not save peer"), true);
        }
    }

    function bindEvents() {
        // Delegated CSP-safe click handlers across static & dynamic UI elements
        document.addEventListener("click", (e) => {
            if (!e.target || typeof e.target.closest !== "function") return;

            const tabBtn = e.target.closest("[data-open-tab]");
            if (tabBtn) {
                e.preventDefault();
                const target = tabBtn.getAttribute("data-open-tab");
                if (!target) return;
                if (tabBtn.classList.contains("tab-btn")) {
                    openPayTab(target);
                } else {
                    setTimeout(() => openPayTab(target), 75);
                }
                return;
            }

            const copyBtn = e.target.closest("[data-copy-text]");
            if (copyBtn) {
                e.preventDefault();
                copyTextWithFeedback(copyBtn.getAttribute("data-copy-text") || "", copyBtn, "✓ COPIED!");
                return;
            }

            const dismissDl = e.target.closest("[data-dismiss-deeplink]");
            if (dismissDl) {
                e.preventDefault();
                pendingDeepLinkUri = "";
                clearAddressBarDeepLink();
                hidePocketNotice();
                return;
            }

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

            const openDepBtn = e.target.closest("[data-open-deposit]");
            if (openDepBtn) {
                e.preventDefault();
                openDepositDrawer();
                return;
            }

            const openRecvBtn = e.target.closest("[data-open-recv]");
            if (openRecvBtn) {
                e.preventDefault();
                openReceiveQrDrawer();
                return;
            }

            const wdBtn = e.target.closest("[data-open-withdraw]");
            if (wdBtn) {
                e.preventDefault();
                openWithdrawDrawer("", "", "", "", true, true);
                return;
            }

            const zapPeerBtn = e.target.closest("[data-zap-addr]");
            if (zapPeerBtn) {
                e.preventDefault();
                const zapAddr = zapPeerBtn.getAttribute("data-zap-addr");
                if (zapAddr && unlockedAccount) {
                    openSendDrawer(zapAddr, true, true);
                }
                return;
            }

            const namePeerBtn = e.target.closest("[data-name-peer]");
            if (namePeerBtn) {
                e.preventDefault();
                const peerAddr = namePeerBtn.getAttribute("data-name-peer") || "";
                const addrInp = byId("zap-peer-addr-input");
                const nameInp = byId("zap-peer-name-input");
                if (addrInp) addrInp.value = peerAddr;
                if (nameInp) {
                    nameInp.value = findSavedPeerHandle(peerAddr);
                    nameInp.focus();
                }
                return;
            }

            const rmPeerBtn = e.target.closest("[data-remove-peer]");
            if (rmPeerBtn) {
                e.preventDefault();
                removeSavedZapPeer(rmPeerBtn.getAttribute("data-remove-peer"));
            }
        });

        window.addEventListener("hashchange", handleIncomingDeepLink);

        window.addEventListener("pageshow", (e) => {
            if (e.persisted && unlockedAccount && !core().isSessionUnlocked()) {
                lockPocketSession(true);
            }
        });

        const bindCopyBox = (btnId, boxId, copiedMsg) => {
            const btn = byId(btnId);
            if (!btn) return;
            btn.onclick = () => {
                const box = byId(boxId);
                if (box) copyTextWithFeedback(box.textContent || "", btn, copiedMsg);
            };
        };
        bindCopyBox("btn-copy-llm-prompt", "llm-copilot-prompt", "✓ PROMPT COPIED!");
        bindCopyBox("btn-copy-env-community", "env-preset-community", "✓ ZAP HUB PRESET COPIED!");
        bindCopyBox("btn-copy-env-retail", "env-preset-retail", "✓ RETAIL PRESET COPIED!");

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
            if (!pendingDeepLinkUri) hidePocketNotice();
            importChipsMasked = false;
            touchPrefix = "";
            if (importWords.length > 0) importWords.pop();
            touchActivity();
            renderImportChips();
            renderImportSuggestions();
        });
        bindClick("btn-pay-clear-words", () => {
            if (!pendingDeepLinkUri) hidePocketNotice();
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
        bindClick("btn-act-send", () => openSendDrawer("", false, false));
        bindClick("btn-act-deposit", openDepositDrawer);
        bindClick("btn-act-withdraw", () => openWithdrawDrawer("", "", "", "", false, false));

        // Community Zap Hub Events
        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                touchActivity();
                const raw = String(peerAddrInp.value || "").trim();
                if (!raw) return;
                const C = core();
                const unwrapped = C.unwrapNahPaymentInput(raw);
                if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
                    try {
                        const dec = C.decodeNahPaymentUri(unwrapped, activePocketStationUrl, true);
                        peerAddrInp.value = dec.recipient_address;
                        if (peerNameInp && !peerNameInp.value.trim() && dec.memo) {
                            peerNameInp.value = C.truncateUtf8Str(dec.memo, 28);
                        }
                    } catch (e) {}
                }
            };
        }
        bindClick("btn-add-zap-peer", handleAddZapPeerForm);
        bindEnterKey("zap-peer-addr-input", handleAddZapPeerForm);
        bindEnterKey("zap-peer-name-input", handleAddZapPeerForm);
        bindClick("btn-refresh-zap-board", () => { touchActivity(); refreshZapBoard(true); });
        bindClick("btn-board-checkin", handleBoardCheckIn);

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

    async function bootNahPayApp() {
        const C = core();
        initTactilePressEngine();
        await C.ensureNumsColdAddress().catch(() => {});

        try {
            const savedPocketSt = localStorage.getItem(POCKET_STATION_KEY);
            if (savedPocketSt) activePocketStationUrl = C.coerceStationInputUrl(savedPocketSt, true);
        } catch (e) {}
        try {
            const savedPosSt = localStorage.getItem(POS_STATION_KEY);
            if (savedPosSt) activePosStationUrl = C.coerceStationInputUrl(savedPosSt, true);
        } catch (e) {}

        loadSavedShopsFromStorage();
        loadSavedZapPeersFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = activePocketStationUrl;
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        pendingDeepLinkUri = peekIncomingDeepLinkNahUri();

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
