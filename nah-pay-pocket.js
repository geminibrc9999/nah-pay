// ============================================================================
// NAH-PAY-POCKET.JS (v2.8): STATION VERIFIER, POCKET VAULT & COMMUNITY ZAP HUB
// Design Philosophy: Pure Whole-Number nah • Fail-Closed PoR • Strict CSP
// Load Order: nah-pay-core.js -> nah-pay-pocket.js -> nah-pay-app.js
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
    const VAULT_CACHE_TTL_MS = 15000;
    const ZAP_BOARD_TTL_MS = 15000;
    const HIGH_MINER_FEE_WARN_SATS = 5000;

    const TACTILE_SELECTOR = [
        ".tab-btn", ".btn-primary", ".btn-orange", ".btn-dark", ".btn-green",
        ".btn-coral", ".btn-cream", ".btn-zap", ".az-key-btn",
        ".bip39-suggest-btn", ".zap-chip", ".zap-inline-btn"
    ].join(", ");

    // --- POCKET & STATION STATE ---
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
    let pendingDeepLinkUri = "";

    // Community Zap Board Cache
    let zapBoardSeq = 0;
    let zapBoardCache = { stationUrl: "", coldAddr: "", ts: 0, peers: [] };

    // Zero-Keyboard A-Z Import State
    let importWords = [];
    let touchPrefix = "";
    let importChipsMasked = false;
    let importValidateSeq = 0;

    // Async Sync Sequence Guard & Cached Timechain Vault Lookups
    let pocketSyncSeq = 0;
    const VAULT_STATUS_CACHE = new Map();

    // Hooks registered by nah-pay-app.js (Drawers & Merchant POS)
    let APP_HOOKS = {
        stopCameraStream: () => {},
        closePocketDrawer: () => {},
        hasActiveDrawer: () => false,
        openSendDrawer: () => {},
        routeDecodedUriOrSend: () => {},
        onMerchantTabActivated: () => {},
        stopPosPolling: () => {}
    };

    function registerAppHooks(hooksObj) {
        if (hooksObj && typeof hooksObj === "object") {
            APP_HOOKS = { ...APP_HOOKS, ...hooksObj };
        }
    }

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

    // --- 3. HTTP CLIENT, SHARED STATION VERIFIER & FAIL-CLOSED SAFETY GATE ---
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
        let porRes = urlBind.ok
            ? await C.verifyPorRootEnvelope(
                info.por_root,
                info.station_pubkey_hex,
                info.vault_address,
                urlBind.bindUrl
            )
            : { ok: false, reason: urlBind.reason };

        if (urlBind.ok && porRes.ok) {
            const seqCheck = C.verifyPorSeqCoherence({
                stationPublicUrl: urlBind.bindUrl,
                stationPubkeyHex: info.station_pubkey_hex,
                vaultAddress: info.vault_address,
                infoPorSeq: porRes.porSeq
            });
            if (!seqCheck.ok) {
                porRes = {
                    ...porRes,
                    ok: false,
                    equivocation: Boolean(porRes.equivocation || seqCheck.equivocation),
                    reason: seqCheck.reason
                };
            }
        }

        const reqLiabBig = porRes.ok
            ? porRes.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
        const vaultStatus = await getVerifiedVaultStatus(info.vault_address, reqLiabBig, forceRefresh);
        const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const reportedSolvent = reportedVaultBig >= reqLiabBig && Boolean(info.proof_of_reserves_solvent);
        const proofsHealthy = Boolean(urlBind.ok && porRes.ok && reportedSolvent);
        const explorerOfflineOnly = Boolean(proofsHealthy && !vaultStatus.reachable);
        const confirmingOnly = Boolean(proofsHealthy && vaultStatus.reachable && vaultStatus.confirmingCovers);
        const reserveHealthy = Boolean(proofsHealthy && vaultStatus.reachable && vaultStatus.coversLiabilities);

        return {
            info,
            urlBind,
            porRes,
            vaultStatus,
            reqLiabBig,
            reportedVaultBig,
            reportedSolvent,
            proofsHealthy,
            explorerOfflineOnly,
            confirmingOnly,
            reserveHealthy
        };
    }

    // Station Gate: blocks actions on URL spoofing and pauses public timechain Top-Ups when on-chain Vault
    // reserves are unverified or under-backed, while keeping local Zap/Pay and Withdraw open for existing balances.
    function getPocketStationGate() {
        const C = core();
        if (!pocketStationInfo) {
            return {
                urlOk: false,
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reserveHealthy: false,
                confirmingOnly: false,
                explorerOfflineOnly: false,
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
                confirmingOnly: false,
                explorerOfflineOnly: false,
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
        const infoLiab = (pocketInfoPorCheck && pocketInfoPorCheck.ok)
            ? pocketInfoPorCheck.totalLiabilitiesNah
            : (C.parseNonNegBigInt(pocketStationInfo.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
        const leafLiab = (lastPorCheck && lastPorCheck.ok) ? lastPorCheck.totalLiabilitiesNah : 0n;
        const owedBig = infoLiab > leafLiab ? infoLiab : leafLiab;
        const reportedSolvent = reportedVaultBig >= owedBig && Boolean(pocketStationInfo.proof_of_reserves_solvent);
        const proofsOk = Boolean(infoPorOk && leafPorOk && !hasEquivocation && reportedSolvent);

        const vaultReachable = Boolean(pocketVaultStatus && pocketVaultStatus.reachable);
        const vaultCovers = Boolean(vaultReachable && pocketVaultStatus.coversLiabilities);
        const explorerOfflineOnly = Boolean(proofsOk && pocketVaultStatus && !pocketVaultStatus.reachable);
        const confirmingOnly = Boolean(proofsOk && vaultReachable && pocketVaultStatus.confirmingCovers);
        const reserveHealthy = Boolean(proofsOk && vaultCovers);
        const isLoopback = C.isLoopbackStationUrl(activePocketStationUrl);

        let reason = "";
        if (!reserveHealthy) {
            if (!leafPorOk && lastPorCheck) reason = lastPorCheck.reason;
            else if (!infoPorOk && pocketInfoPorCheck) reason = pocketInfoPorCheck.reason;
            else if (explorerOfflineOnly) reason = "Bitcoin timechain explorer is temporarily unreachable — dual Schnorr proofs verified locally, and new timechain Top-Ups resume once live on-chain Vault balance is confirmed.";
            else if (confirmingOnly && pocketVaultStatus) reason = pocketVaultStatus.reason;
            else if (!vaultCovers && pocketVaultStatus) reason = pocketVaultStatus.reason;
            else reason = pocketStationInfo.status_note || "Station Bitcoin Vault reserve check warning.";
        }

        return {
            urlOk: true,
            allowDeposit: Boolean(reserveHealthy || (isLoopback && explorerOfflineOnly)),
            allowSend: true,
            allowWithdraw: true,
            reserveHealthy,
            confirmingOnly,
            explorerOfflineOnly,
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
            APP_HOOKS.closePocketDrawer();
            showPocketNotice(`🛡️ <strong>Timechain Top-Up Paused for Your Safety:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if ((mode === "send" || mode === "withdraw") && !gate.urlOk) {
            APP_HOOKS.closePocketDrawer();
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
            APP_HOOKS.stopCameraStream();
            maskImportChips();
            resetPasswordFields();
        }
        if (tabId === "tab-merchant") {
            APP_HOOKS.onMerchantTabActivated();
        } else {
            APP_HOOKS.stopPosPolling();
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
        APP_HOOKS.stopCameraStream();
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
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const porOk = Boolean(porRes && porRes.ok);
        const proofsOk = Boolean(urlOk && porOk && isReportedSolvent);

        const vaultReachable = Boolean(vaultStatus && vaultStatus.reachable);
        const timechainCovers = Boolean(vaultReachable && vaultStatus.coversLiabilities);
        const confirmingHealthy = Boolean(proofsOk && vaultReachable && vaultStatus.confirmingCovers);
        const explorerOfflineOnly = Boolean(proofsOk && vaultStatus && !vaultStatus.reachable);
        const allVerified = Boolean(proofsOk && timechainCovers);

        const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        const feePlain = formatFeeRatePlain(feePpm);

        if (mVault) {
            mVault.textContent = C.formatNahInt(displayVaultBig);
            mVault.style.color = (allVerified || confirmingHealthy)
                ? "#00f0ff"
                : (explorerOfflineOnly ? "#fada5e" : "#fda4af");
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

            if (allVerified) {
                sub.innerHTML = `<strong style="color:#059669;">🛡️ Bitcoin Timechain Reserve Check:</strong> Confirmed Vault balance is <strong>${C.formatNahInt(displayVaultBig)}</strong>, backing <strong>${C.formatNahInt(owedBig)}</strong> across ${Number(info.active_pockets || 0).toLocaleString("en-US")} active Pockets. Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong> (new Pocket: <strong>${C.formatNahInt(openFlBig)}</strong>)${sponsActive ? " • nah-paid exit active" : ""}${esc(urlTag)}.`;
            } else if (confirmingHealthy) {
                sub.innerHTML = `<strong style="color:#0b4594;">⏳ Vault Funding Confirming:</strong> ${esc(vaultStatus.reason)}. Local zaps &amp; timechain withdrawals remain active.`;
            } else if (explorerOfflineOnly) {
                sub.innerHTML = `<strong style="color:#b45309;">⏳ Schnorr Proof OK • Timechain Check Offline:</strong> Dual-signed Vault proof verified locally for <strong>${C.formatNahInt(owedBig)}</strong> across active Pockets (timechain explorer unreachable — new Top-Ups paused until on-chain Vault balance is confirmed). Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong>${esc(urlTag)}.`;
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
                if (APP_HOOKS.hasActiveDrawer()) APP_HOOKS.closePocketDrawer();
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
        APP_HOOKS.stopCameraStream();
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
        APP_HOOKS.closePocketDrawer();
        core().lockSessionRamKey();
        if (isStatelessSession) {
            savedZapPeers = [];
        }
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        lastPorCheck = null;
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
        APP_HOOKS.closePocketDrawer();
        core().wipeStoredVaultAndSession();
        clearBrowserStationPrefs();
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        lastPorCheck = null;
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
            APP_HOOKS.routeDecodedUriOrSend(uriToOpen, true);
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

                if (infoPorCheck.ok && leafPorCheck.ok) {
                    const seqCheck = C.verifyPorSeqCoherence({
                        stationPublicUrl: urlBind.bindUrl,
                        stationPubkeyHex: info.station_pubkey_hex,
                        vaultAddress: info.vault_address,
                        infoPorSeq: infoPorCheck.porSeq,
                        statePorSeq: leafPorCheck.porSeq
                    });
                    if (!seqCheck.ok) {
                        infoPorCheck = {
                            ...infoPorCheck,
                            ok: false,
                            equivocation: Boolean(infoPorCheck.equivocation || seqCheck.equivocation),
                            reason: seqCheck.reason
                        };
                        leafPorCheck = {
                            ...leafPorCheck,
                            ok: false,
                            equivocation: Boolean(leafPorCheck.equivocation || seqCheck.equivocation),
                            reason: seqCheck.reason
                        };
                    }
                }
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
            if (
                urlBind.ok &&
                crossConsistent &&
                infoPorCheck.ok &&
                leafPorCheck.ok &&
                vaultStatus.reachable &&
                vaultStatus.coversLiabilities &&
                reportedVaultBig >= reqLiabBig &&
                Boolean(info.proof_of_reserves_solvent)
            ) {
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

        const vaultReachable = Boolean(vaultStatus && vaultStatus.reachable);
        const timechainOk = Boolean(vaultReachable && vaultStatus.coversLiabilities);
        const confirmingCovers = Boolean(vaultReachable && vaultStatus.confirmingCovers);
        const infoOk = infoPorCheck ? Boolean(infoPorCheck.ok) : true;
        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const proofsValid = Boolean(
            urlOk &&
            porCheck &&
            porCheck.ok &&
            infoOk &&
            reportedVaultBig >= liabTotalBig &&
            Boolean(pocketStationInfo && pocketStationInfo.proof_of_reserves_solvent)
        );
        const backedOk = Boolean(proofsValid && timechainOk);
        const confirmingOk = Boolean(proofsValid && confirmingCovers);
        const offlineSchnorrOk = Boolean(proofsValid && vaultStatus && !vaultStatus.reachable);

        badge.className = "pill-badge " + (backedOk ? "pill-green" : (confirmingOk ? "pill-cyan" : "pill-amber"));
        badge.textContent = backedOk
            ? "🛡️ BITCOIN VAULT PROOF: VERIFIED"
            : (confirmingOk
                ? "⏳ VAULT TX CONFIRMING (TAP FOR DETAILS)"
                : (offlineSchnorrOk
                    ? "⏳ SCHNORR OK • TIMECHAIN OFFLINE"
                    : "⚠️ RESERVE PROOF: TAP TO INSPECT"));

        if (box) {
            const rootHex = (rawProof && rawProof.por_root_hex) || "";
            const vAddr = (pocketStationInfo && pocketStationInfo.vault_address) || (rawProof && rawProof.vault_address) || "";
            const timechainLine = (vaultReachable && vaultStatus.confirmedVaultNah !== null)
                ? `<div>• Direct Bitcoin Timechain Vault Check: <strong style="color:${timechainOk ? "#34d399" : "#fda4af"};">${C.formatNahInt(vaultStatus.confirmedVaultNah)} confirmed</strong>${vaultStatus.netPendingNah !== 0n ? ` (mempool net: ${vaultStatus.netPendingNah > 0n ? "+" : "-"}${C.formatNahInt(vaultStatus.netPendingNah < 0n ? -vaultStatus.netPendingNah : vaultStatus.netPendingNah)})` : ""}</div>`
                : `<div>• Direct Bitcoin Timechain Vault Check: <span style="color:#fada5e;">Explorer unreachable — live on-chain balance unverified (Station reported ${C.formatNahInt(reportedVaultBig)})</span></div>`;

            const urlLine = (urlBind && urlBind.privateUnbound)
                ? `<div>• URL Binding: <span style="color:#f4a261;">Private / Unbound URL (Vault key verified)</span></div>`
                : `<div>• URL Binding: <strong style="color:${urlOk ? "#34d399" : "#fda4af"};">${urlOk ? "Verified (" + esc(activePocketStationUrl) + ")" : esc(urlBind.reason)}</strong></div>`;

            const reasonText = !urlOk
                ? urlBind.reason
                : (!porCheck.ok
                    ? porCheck.reason
                    : (!infoOk
                        ? infoPorCheck.reason
                        : (offlineSchnorrOk
                            ? "Dual Schnorr Reserve Proof Verified Locally (Timechain Explorer Unreachable)"
                            : (!timechainOk && vaultStatus
                                ? vaultStatus.reason
                                : (backedOk
                                    ? "256-Bit Sparse Merkle-Sum & Live Bitcoin Timechain Vault Verified"
                                    : (pocketStationInfo && pocketStationInfo.status_note) || "Reserve deficit detected")))));

            const headColor = backedOk
                ? "#34d399"
                : ((confirmingOk || offlineSchnorrOk) ? "#fada5e" : "#fda4af");

            box.innerHTML = `
                <div style="color:${headColor}; font-weight:700; margin-bottom:5px;">
                    ${backedOk ? "✓ " : ((confirmingOk || offlineSchnorrOk) ? "⏳ " : "⚠️ ")}${esc(reasonText)}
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
        if (!wid || !unlockedAccount || !pocketStationInfo) return false;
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
            return true;
        } catch (err) {
            showPocketNotice("⚠️ " + esc(err.message || "Could not cancel withdrawal"), true);
            if (btnEl) { btnEl.disabled = false; btnEl.textContent = "✕ CANCEL PREPARED LOCK"; }
            return false;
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
        await APP_HOOKS.openSendDrawer(checkInUri, true, true);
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

    function undoImportWord() {
        if (!pendingDeepLinkUri) hidePocketNotice();
        importChipsMasked = false;
        touchPrefix = "";
        if (importWords.length > 0) importWords.pop();
        touchActivity();
        renderImportChips();
        renderImportSuggestions();
    }

    function clearAllImportWords() {
        if (!pendingDeepLinkUri) hidePocketNotice();
        clearImportPadState();
        renderImportChips();
        renderImportSuggestions();
    }

    const pocketApi = {
        DEFAULT_STATION_URL,
        POCKET_STATION_KEY,
        POS_STATION_KEY,
        HIGH_MINER_FEE_WARN_SATS,
        registerAppHooks,
        core,
        esc,
        byId,
        bindEnterKey,
        scrollElementIntoViewSmooth,
        initTactilePressEngine,
        renderErrorNoticeHtml,
        buildAcquireNahLinksHtml,
        renderSafeQrSvg,
        formatInputDigitsAsNah,
        formatLocalTime,
        formatFeeRatePlain,
        computeLocalSendFeeBig,
        getPolicyBound,
        getEffectiveOpenFloor,
        isTimechainRailPreference,
        applyImmediatePocketSync,
        resolveQuotedPocketBalance,
        formatPocketFloorWarning,
        formatShopChipLabel,
        buildSafeBoundSwitchBtn,
        copyTextWithFeedback,
        fetchJson,
        postStationJson,
        fetchAndVerifyStationBundle,
        getPocketStationGate,
        ensurePocketStationReady,
        connectPocketStation,
        openPayTab,
        updateAirgapBar,
        showPocketNotice,
        hidePocketNotice,
        clearAddressBarDeepLink,
        renderPendingDeepLinkNotice,
        touchActivity,
        maskImportChips,
        resetPasswordFields,
        clearImportPadState,
        showPocketEntryOrUnlockScreen,
        openImportScreen,
        undoImportWord,
        clearAllImportWords,
        updatePasswordMeter,
        handleFinalizeImport,
        handleUnlockPocket,
        lockPocketSession,
        wipePocketPrompt,
        refreshPocketState,
        cancelPreparedWithdrawal,
        refreshZapBoard,
        handleBoardCheckIn,
        handleAddZapPeerForm,
        removeSavedShop,
        removeSavedZapPeer,
        loadSavedShopsFromStorage,
        loadSavedZapPeersFromStorage,
        renderSavedShopsBar,
        findSavedPeerHandle,
        isUnlockedFor,
        getActivePocketStationUrl: () => activePocketStationUrl,
        setActivePocketStationUrl: (u) => { activePocketStationUrl = u; },
        getPocketStationInfo: () => pocketStationInfo,
        getPocketServerOffsetSec: () => pocketServerOffsetSec,
        getUnlockedAccount: () => unlockedAccount,
        getWalletStateSnap: () => walletStateSnap,
        getPendingDeepLinkUri: () => pendingDeepLinkUri,
        setPendingDeepLinkUri: (u) => { pendingDeepLinkUri = String(u || ""); }
    };

    Object.freeze(pocketApi);
    window.NahPayPocket = pocketApi;
})();
