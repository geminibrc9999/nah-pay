// ============================================================================
// NAH-PAY-APP.JS: PURE-NAH POCKET CONTROLLER & KEYLESS MERCHANT POS (v1.0)
// Design Philosophy: Zero Dependencies • Pure Whole-Number nah • Verify All
// ============================================================================

(function () {
    "use strict";

    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const POCKET_STATION_KEY = "nah_pay_pocket_station_url_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_url_v1";
    const MEMPOOL_REST_API = "https://mempool.space/api";
    const HTTP_TIMEOUT_MS = 12000;
    const POS_POLL_MS = 2200;

    // --- APPLICATION STATE ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketServerOffsetSec = 0;

    let unlockedAccount = null;      // { address, internalPubkeyHex, outputPubkeyHex }
    let isStatelessSession = false;
    let walletStateSnap = null;
    let lastPorCheck = null;
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let pendingDeepLinkUri = "";

    // Zero-Keyboard A-Z Import State
    let importWords = [];
    let touchPrefix = "";
    let importChipsMasked = false;
    let importValidateSeq = 0;

    // Camera QR Scanner State
    let activeMediaStream = null;
    let scanLoopTimer = null;

    // Deposit / Withdrawal Cached L1 Coins
    let cachedL1Coins = null;
    let quoteDebounceTimer = null;

    // Merchant Keyless POS State
    let activePosStationUrl = DEFAULT_STATION_URL;
    let posStationInfo = null;
    let posColdAddress = "";
    let posActiveSale = null;        // { amountBig, memo, uri, baselineIds }
    let posPollTimer = null;
    let posLoadedOnce = false;

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function esc(v) {
        return window.NahPayCore ? window.NahPayCore.escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, "");
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function toJsonSafeInt(bigOrNum) {
        const b = typeof bigOrNum === "bigint" ? bigOrNum : BigInt(Math.max(0, Math.floor(Number(bigOrNum) || 0)));
        return b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b.toString();
    }

    function formatInputDigitsAsNah(inpEl) {
        if (!inpEl) return;
        const digits = String(inpEl.value || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 14);
        inpEl.value = digits ? BigInt(digits).toLocaleString("en-US") : "";
    }

    function formatLocalTime(unixSec) {
        if (!unixSec) return "Just now";
        try {
            return new Date(Number(unixSec) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        } catch (e) {
            return "";
        }
    }

    function isLocalLoopbackUrl(urlStr) {
        try {
            const h = new URL(urlStr).hostname.toLowerCase().replace(/^\[|\]$/g, "");
            return h === "localhost" || h === "127.0.0.1" || h === "::1";
        } catch (e) {
            return false;
        }
    }

    function expectedVaultBindUrl(connectedUrl, reportedPublicUrl) {
        if (!reportedPublicUrl && isLocalLoopbackUrl(connectedUrl)) return "";
        return connectedUrl;
    }

    function computeClockOffset(serverUnixTime) {
        const s = Number(serverUnixTime || 0);
        if (!Number.isFinite(s) || s <= 1700000000) return 0;
        const diff = Math.round(s - Math.floor(Date.now() / 1000));
        return Math.max(-300, Math.min(300, diff));
    }

    function copyTextWithFeedback(txt, btnEl, copiedLabel = "✓ COPIED!") {
        const done = () => {
            if (!btnEl) return;
            const orig = btnEl.innerText;
            btnEl.innerText = copiedLabel;
            setTimeout(() => { btnEl.innerText = orig; }, 2000);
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
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const hdrs = { Accept: "application/json", ...(options.headers || {}) };
            const res = await fetch(url, { ...options, headers: hdrs, cache: "no-store", signal: ctrl.signal });
            const raw = await res.text();
            let data = null;
            if (raw) {
                try { data = JSON.parse(raw); } catch (e) {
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
                throw new Error("Station connection timed out (12s) — check your network or Station URL.");
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function postStationJson(stationUrl, path, payloadObj) {
        const bodyStr = JSON.stringify(payloadObj);
        return fetchJson(`${stationUrl}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: bodyStr
        });
    }

    // --- 1. NETWORK / AIRGAP BANNER & SESSION TIMEOUT GUARD ---
    function updateAirgapBar() {
        const netEl = byId("pocket-net-indicator");
        const dictEl = byId("pocket-dict-badge");
        const barEl = byId("pocket-airgap-bar");
        if (!netEl || !dictEl || !barEl) return;

        if (navigator.onLine) {
            netEl.textContent = "📡 INTERNET: CONNECTED";
            netEl.style.color = "#00ccff";
            barEl.style.borderColor = "#0b4594";
        } else {
            netEl.textContent = "✈️ AIRPLANE MODE: ON (OFFLINE)";
            netEl.style.color = "#fceea7";
            barEl.style.borderColor = "#2a9d8f";
        }

        if (window.NahPayCore && window.NahPayCore.isOfflineReady()) {
            dictEl.textContent = "✓ DICTIONARY READY";
            dictEl.style.color = "#2a9d8f";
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
        box.style.borderColor = isError ? "#e76f51" : "#2a9d8f";
        box.innerHTML = htmlMsg;
    }

    function hidePocketNotice() {
        const box = byId("pocket-status-msg");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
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
            box.innerHTML = `<div id="btn-unmask-chips" style="cursor:pointer; color:#f4a261; width:100%; text-align:center; padding:6px; font-size:10px; font-weight:900;">🔒 ${importWords.length} selected words hidden while in background — Tap here to view</div>`;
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

    // --- 2. STATION CONNECTION & RESERVE HEADER CHECK (POCKET TAB) ---
    async function connectPocketStation(rawUrl, silent = false) {
        const C = core();
        const pill = byId("pocket-station-pill");
        const sub = byId("pocket-station-sub");
        const inp = byId("pocket-station-input");

        let normUrl;
        try {
            normUrl = C.normalizeStationUrl(rawUrl || (inp && inp.value) || DEFAULT_STATION_URL, true);
        } catch (e) {
            if (!silent) showPocketNotice("⚠️ " + esc(e.message), true);
            return false;
        }

        if (inp) inp.value = normUrl;
        if (pill) {
            pill.className = "pill-badge pill-amber";
            pill.textContent = "CHECKING...";
        }

        try {
            const info = await fetchJson(`${normUrl}/station/v1/info`);
            const bindUrl = expectedVaultBindUrl(normUrl, info.public_url);
            const porRes = await C.verifyPorRootEnvelope(
                info.por_root,
                info.station_pubkey_hex,
                info.vault_address,
                bindUrl,
                info.server_unix_time
            );

            const vaultNah = BigInt(info.vault_nahs || 0);
            const liabNah = BigInt(info.pocket_liabilities_nahs || 0);
            const isSolvent = porRes.ok && vaultNah >= liabNah && Boolean(info.proof_of_reserves_solvent);

            activePocketStationUrl = normUrl;
            pocketStationInfo = { ...info, _porRootVerified: isSolvent, _porReason: porRes.reason };
            pocketServerOffsetSec = computeClockOffset(info.server_unix_time);
            try { localStorage.setItem(POCKET_STATION_KEY, normUrl); } catch (e) {}

            if (pill) {
                pill.className = "pill-badge " + (isSolvent ? "pill-green" : "pill-amber");
                pill.textContent = isSolvent ? `✓ 1:1 VERIFIED (#${Number(info.synced_tip || 0).toLocaleString("en-US")})` : "⚠️ CHECK RESERVES";
            }
            if (sub) {
                const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
                const feeText = feePpm === 0 ? "0 nah (Free local taps)" : `${feePpm} ppm`;
                const sponsActive = Number((info.fee_schedule && info.fee_schedule.sponsored_nah_per_ksat) || 0) > 0;
                sub.innerHTML = isSolvent
                    ? `Vault: <strong>${C.formatNahInt(vaultNah)}</strong> backing <strong>${C.formatNahInt(liabNah)}</strong> Pockets • Tap fee: <strong>${esc(feeText)}</strong>${sponsActive ? " • 0-sat L1 exit active" : ""}`
                    : `⚠️ Reserve proof warning: ${esc(porRes.reason || info.status_note || "Unverified")}`;
            }

            if (unlockedAccount) {
                await refreshPocketState();
            }
            return true;
        } catch (err) {
            if (pill) {
                pill.className = "pill-badge pill-amber";
                pill.textContent = "OFFLINE / ERROR";
            }
            if (sub) {
                sub.textContent = "Could not reach Station: " + (err.message || "Network error");
            }
            if (!silent) showPocketNotice("⚠️ " + esc(err.message || "Unable to connect to Station"), true);
            return false;
        }
    }

    // --- 3. POCKET WALLET SCREENS & ZERO-KEYBOARD A-Z IMPORT ---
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
        delBtn.style.background = "#fdf6d8";
        delBtn.style.color = "#e76f51";
        delBtn.textContent = "⌫ DEL LETTER";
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
                cnt.style.color = ok ? "#2a9d8f" : "#e76f51";
            }).catch(() => {});
        }
        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span style="color:#888; font-size:10px; width:100%; text-align:center;">Tap letters below then tap the matching BIP-39 word chip (OS keyboard stays closed)...</span>`;
            return;
        }
        if (importChipsMasked) {
            maskImportChips();
            return;
        }
        box.innerHTML = importWords.map((w, idx) =>
            `<span class="seed-word-chip"><span style="color:#888; font-size:8.5px;">#${idx + 1}</span> ${esc(w)}</span>`
        ).join(" ");
    }

    function renderImportSuggestions() {
        const C = core();
        const strip = byId("pay-import-suggestions");
        syncAzDeadKeys();
        if (!strip) return;
        if (!C.isOfflineReady()) {
            strip.innerHTML = `<span style="color:#f4a261; font-size:10px; font-weight:900;">⏳ Loading SHA-256 verified BIP-39 dictionary...</span>`;
            return;
        }
        if (importWords.length >= 24) {
            strip.innerHTML = `<span style="color:#2a9d8f; font-size:10px; font-weight:900;">✓ 24 words selected — create your Pocket password below.</span>`;
            return;
        }
        if (!touchPrefix) {
            strip.innerHTML = `<span style="color:#666; font-size:9.5px;">Tap 1–4 letters below to filter official BIP-39 words...</span>`;
            return;
        }
        const matches = C.matchBip39WordsByPrefix(touchPrefix, 10);
        if (!matches.length) {
            strip.innerHTML = `<span style="color:#e76f51; font-size:10px;">No word starts with "${esc(touchPrefix.toUpperCase())}"</span>`;
            return;
        }
        strip.innerHTML = "";
        const lbl = document.createElement("span");
        lbl.style.cssText = "color:#0b4594; font-size:9.5px; font-weight:900; margin-right:3px;";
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
            ? (p1 === p2 ? ` <span style="color:#2a9d8f;">• ✓ Match</span>` : ` <span style="color:#e76f51;">• ⏳ Confirm does not match yet</span>`)
            : "";
        meter.innerHTML = `<span style="color:${res.color};">${esc(res.label)}:</span> <span style="color:#555; font-weight:700;">${esc(res.hint)}</span>${matchTxt}`;
    }

    async function handleFinalizeImport() {
        const C = core();
        const btn = byId("btn-pay-finalize-import");
        if (btn && btn.disabled) return;
        hidePocketNotice();

        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Select 12 (or 24) words using the touch pad above (${importWords.length} selected).`, true);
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
            await openUnlockedPocketPanel();
            if (wantSave && !res.persisted) {
                showPocketNotice("⚠️ Private Browsing blocked browser storage — open in One-Time Session Mode.");
            } else if (!navigator.onLine) {
                showPocketNotice("✈️ Pocket locked with AES-256-GCM! Turn OFF Airplane Mode to sync your Station balance.");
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
            await openUnlockedPocketPanel();
        } catch (err) {
            inp.value = "";
            if (err && err.vaultWiped) {
                showPocketEntryOrUnlockScreen();
            }
            showPocketNotice("❌ " + esc(err.message || "Incorrect password"), true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = "🔓 UNLOCK POCKET"; }
        }
    }

    function lockPocketSession(isAuto = false) {
        if (!isAuto && isStatelessSession) {
            if (!confirm("One-Time Session Mode is active. Locking wipes this wallet from memory and requires your 12 spending words next time. Lock now?")) {
                return;
            }
        }
        stopCameraStream();
        core().lockSessionRamKey();
        unlockedAccount = null;
        walletStateSnap = null;
        cachedL1Coins = null;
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
        stopCameraStream();
        core().wipeStoredVaultAndSession();
        unlockedAccount = null;
        walletStateSnap = null;
        cachedL1Coins = null;
        activeDrawerMode = "";
        showPocketEntryOrUnlockScreen();
    }

    // --- 4. ACTIVE POCKET DASHBOARD, 1-FOR-1 POR VERIFICATION & RECEIPTS ---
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
            badge.style.color = isStatelessSession ? "#e76f51" : "#2a9d8f";
        }
        const addrEl = byId("pocket-addr-display");
        if (addrEl && unlockedAccount) {
            addrEl.innerHTML = C.formatAddressHighlight(unlockedAccount.address);
        }

        if (navigator.onLine) {
            if (!pocketStationInfo) {
                await connectPocketStation(activePocketStationUrl, true);
            } else {
                await refreshPocketState();
            }
        } else {
            const balEl = byId("pocket-nah-bal");
            if (balEl) balEl.textContent = "✈️ OFFLINE";
        }

        if (pendingDeepLinkUri) {
            const uriToOpen = pendingDeepLinkUri;
            pendingDeepLinkUri = "";
            openSendDrawer(uriToOpen);
        }
    }

    async function refreshPocketState() {
        if (!unlockedAccount || !navigator.onLine) return;
        const C = core();
        const addr = unlockedAccount.address;
        try {
            if (!pocketStationInfo) {
                const ok = await connectPocketStation(activePocketStationUrl, true);
                if (!ok) return;
            }
            const st = await fetchJson(`${activePocketStationUrl}/station/v1/state/${encodeURIComponent(addr)}`);
            walletStateSnap = st;
            pocketServerOffsetSec = computeClockOffset(st.server_unix_time);

            const balBig = BigInt((st.pocket_sync && st.pocket_sync.pocket_nahs) || 0);
            const maxSendBig = BigInt((st.pocket_bounds && st.pocket_bounds.max_spendable_send_nah) || 0);
            const balEl = byId("pocket-nah-bal");
            const subEl = byId("pocket-bounds-sub");
            if (balEl) balEl.textContent = C.formatNahInt(balBig);
            if (subEl) {
                const cd = Math.max(Number(st.cooldown_remaining_sec || 0), Number(st.withdraw_cooldown_remaining_sec || 0));
                subEl.textContent = cd > 0
                    ? `Max tap: ${C.formatNahInt(maxSendBig)} • Cooldown: ${cd}s`
                    : `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} (Step #${(st.pocket_sync && st.pocket_sync.next_auth_nonce) || 1})`;
            }

            const bindUrl = expectedVaultBindUrl(activePocketStationUrl, pocketStationInfo ? pocketStationInfo.public_url : activePocketStationUrl);
            const porCheck = await C.verifyPorMerkleSumProof(
                st.por_proof,
                addr,
                st.station_pubkey_hex,
                st.vault_address,
                balBig,
                bindUrl,
                st.server_unix_time
            );
            lastPorCheck = porCheck;
            renderPorVerificationStatus(porCheck, st.por_proof);
            renderPendingActivity(st.pending_deposits || [], st.pending_withdrawals || []);
            await renderVerifiedTransferHistory(st.recent_transfers || [], st.station_pubkey_hex, addr);
        } catch (err) {
            showPocketNotice("⚠️ Sync error: " + esc(err.message || "Could not load Pocket state"), true);
        }
    }

    function renderPorVerificationStatus(porCheck, rawProof) {
        const C = core();
        const badge = byId("pocket-por-badge");
        const box = byId("pocket-por-box");
        if (!badge) return;

        const vaultTotalBig = BigInt((pocketStationInfo && pocketStationInfo.vault_nahs) || 0);
        const liabTotalBig = porCheck && porCheck.totalLiabilitiesNah !== undefined
            ? porCheck.totalLiabilitiesNah
            : BigInt((rawProof && rawProof.por_total_liabilities_nah) || 0);
        const backedOk = Boolean(porCheck && porCheck.ok && vaultTotalBig >= liabTotalBig);

        badge.className = "pill-badge " + (backedOk ? "pill-green" : "pill-amber");
        badge.textContent = backedOk
            ? "🛡️ 1-FOR-1 RESERVE PROOF: VERIFIED"
            : "⚠️ RESERVE PROOF: TAP TO INSPECT";

        if (box) {
            const rootHex = (rawProof && rawProof.por_root_hex) || "";
            const vAddr = (rawProof && rawProof.vault_address) || (pocketStationInfo && pocketStationInfo.vault_address) || "";
            box.innerHTML = `
                <div style="color:${backedOk ? "#2a9d8f" : "#f4a261"}; font-weight:900; margin-bottom:4px;">
                    ${backedOk ? "✓ BIP-340 Sparse Merkle-Sum & L1 Vault Ownership Verified" : "⚠️ " + esc((porCheck && porCheck.reason) || "Reserve check warning")}
                </div>
                <div>• Your Verified Leaf Balance: <strong style="color:#00ccff;">${C.formatNahInt((porCheck && porCheck.liabilityNah) || 0n)}</strong></div>
                <div>• Total Station Pocket Liabilities: <strong>${C.formatNahInt(liabTotalBig)}</strong> (${Number((porCheck && porCheck.leafCount) || 0).toLocaleString("en-US")} active Pockets)</div>
                <div>• Confirmed On-Chain Hot Vault: <strong style="color:#fceea7;">${C.formatNahInt(vaultTotalBig)}</strong></div>
                <div>• Hot Vault L1 Address: <a href="https://mempool.space/address/${esc(vAddr)}" target="_blank" rel="noopener noreferrer" style="color:#00ccff; text-decoration:underline;">${esc(vAddr)} ↗</a></div>
                <div>• Merkle-Sum Root (#${Number((porCheck && porCheck.porSeq) || 1)}): <span style="color:#aaa;">${esc(rootHex)}</span></div>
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
            <div style="padding:7px; margin-bottom:6px; background:#ffffff; border:1.5px dashed #2a9d8f; border-radius:7px; font-size:10.5px;">
                <div style="display:flex; justify-content:space-between; font-weight:900;">
                    <span style="color:#2a9d8f;">⏳ L1 DEPOSIT CONFIRMING (3 CONFS)</span>
                    <span style="color:#0b4594;">+${C.formatNahInt(d.amount_nah)}</span>
                </div>
                <div style="font-size:9.5px; color:#555; margin-top:2px;">
                    Outpoint: <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(d.txid || "").slice(0, 10))}...:${Number(d.vout || 0)} ↗</a>
                </div>
            </div>
        `).join("");

        const wdHtml = wds.map(w => {
            const isPrep = w.status === "PREPARED";
            const cancelBtn = isPrep
                ? `<button type="button" data-cancel-wid="${esc(w.withdrawal_id)}" class="btn-coral" style="width:auto; padding:3px 8px; font-size:9px; margin-top:4px;">✕ CANCEL PREPARED LOCK</button>`
                : "";
            return `
                <div style="padding:7px; margin-bottom:6px; background:#ffffff; border:1.5px dashed #f4a261; border-radius:7px; font-size:10.5px;">
                    <div style="display:flex; justify-content:space-between; font-weight:900;">
                        <span style="color:#e76f51;">⏳ L1 WITHDRAWAL (${esc(w.status)})</span>
                        <span style="color:#0b4594;">-${C.formatNahInt(w.amount_nah)}</span>
                    </div>
                    <div style="font-size:9.5px; color:#555; margin-top:2px;">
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
            await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/cancel", {
                withdrawal_id: wid,
                ...auth
            });
            await refreshPocketState();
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
            const col = isIncoming ? "#2a9d8f" : "#e76f51";
            const peer = isIncoming ? tx.sender_address : tx.recipient_address;
            const feeNote = Number(tx.operator_fee_nah || 0) > 0 ? ` (fee: ${C.formatNahInt(tx.operator_fee_nah)})` : "";
            rows.push(`
                <div style="padding:7px 0; border-bottom:1px dotted #e9c46a; font-size:10.5px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; font-weight:900;">
                        <span style="color:#0b4594;">${esc(tx.rail)} ${sigOk ? '<span style="color:#2a9d8f;">✓</span>' : '<span style="color:#e76f51;">⚠️</span>'}</span>
                        <span style="color:${col};">${sign}${C.formatNahInt(tx.amount_nah)}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; color:#555; font-size:9.5px; margin-top:2px;">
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
        activeDrawerMode = "";
        const box = byId("pocket-drawer-box");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function openDrawerShell(mode, titleText) {
        stopCameraStream();
        if (activeDrawerMode === mode && byId("pocket-drawer-box") && byId("pocket-drawer-box").style.display === "block") {
            closePocketDrawer();
            return null;
        }
        activeDrawerMode = mode;
        const box = byId("pocket-drawer-box");
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1.5px dashed #0b4594; padding-bottom:6px; margin-bottom:8px;">
                <span style="font-size:12px; font-weight:900; color:#0b4594;">${esc(titleText)}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream" style="width:auto; padding:2px 8px; font-size:10px;">✕</button>
            </div>
            <div id="pocket-drawer-body"></div>
        `;
        const closeBtn = byId("btn-close-pocket-drawer");
        if (closeBtn) closeBtn.onclick = closePocketDrawer;
        return byId("pocket-drawer-body");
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
        const body = openDrawerShell("scan", "📷 SCAN SHOP COUNTER QR");
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        body.innerHTML = `
            ${hasDetector ? `
                <div id="scan-video-wrap" style="background:#111; border:2px solid #0b4594; border-radius:10px; overflow:hidden; margin-bottom:8px; position:relative;">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:10.5px; font-weight:900; color:#2a9d8f; text-align:center; margin-bottom:8px;">
                    📷 Point camera at shop counter QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 Your browser keeps in-tab QR decoding turned off — scan with your phone's Camera app (or copy the shop's <span class="inline-code">nah:</span> link), then tap <strong>PASTE</strong> below.
                </div>
            `}
            <div style="display:flex; gap:6px; margin-bottom:6px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste nah:... QR link or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1; font-size:11.5px;">
                <button type="button" id="btn-scan-paste" class="btn-cream" style="width:auto; padding:0 11px; white-space:nowrap;">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-primary">⚡ REVIEW PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const go = (rawVal) => {
            const val = String(rawVal || (inp && inp.value) || "").trim();
            if (!val) return;
            try {
                core().decodeNahPaymentUri(val, activePocketStationUrl, true);
                stopCameraStream();
                activeDrawerMode = "";
                openSendDrawer(val);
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
                    stEl.style.color = "#e76f51";
                    stEl.textContent = "Camera permission declined — paste nah: link below.";
                }
            }
        }
    }

    // --- DRAWER B: SEND / PAY PURE NAH (< 100 MS LOCAL OR CROSS-SHOP L1) ---
    function openSendDrawer(prefillRaw = "") {
        touchActivity();
        const C = core();
        if (activeDrawerMode === "send" && prefillRaw) activeDrawerMode = "";
        const body = openDrawerShell("send", "⚡ PAY / SEND PURE nah");
        if (!body) return;

        let initAddr = "";
        let initAmt = "";
        let initMemo = "";
        let initRemoteStation = "";

        if (prefillRaw) {
            try {
                const dec = C.decodeNahPaymentUri(prefillRaw, activePocketStationUrl, true);
                initAddr = dec.recipient_address;
                if (dec.amount_nah > 0) initAmt = BigInt(dec.amount_nah).toLocaleString("en-US");
                initMemo = dec.memo || "";
                if (!dec.is_local_station && dec.station_url) {
                    initRemoteStation = dec.station_url;
                }
            } catch (e) {
                initAddr = prefillRaw;
            }
        }

        body.innerHTML = `
            <div style="font-size:10.5px; font-weight:900; color:#0b4594; margin-bottom:3px;">
                RECIPIENT bc1p ADDRESS OR nah: QR LINK:
            </div>
            <div style="display:flex; gap:5px; margin-bottom:6px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste nah:... or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1; font-size:11.5px;">
                <button type="button" id="btn-send-max" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px; white-space:nowrap;">MAX</button>
            </div>
            <div id="send-recip-badge" style="display:none; background:#ffffff; border:1px dashed #0b4594; border-radius:6px; padding:5px 7px; margin-bottom:7px; font-size:10px; font-weight:900; word-break:break-all;"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:8px;"></div>

            <div style="font-size:10.5px; font-weight:900; color:#0b4594; margin-bottom:3px;">
                AMOUNT IN WHOLE-NUMBER nah:
            </div>
            <input type="text" inputmode="numeric" maxlength="21" id="send-amt-input" class="sovereign-input" value="${esc(initAmt)}" placeholder="e.g. 250,000" style="font-size:16px; font-weight:900; text-align:right; margin-bottom:8px;">

            <div id="send-quote-box" style="background:#ffffff; border:1.5px solid #0b4594; border-radius:7px; padding:8px; margin-bottom:8px; font-size:10.5px; font-weight:700; line-height:1.45;">
                Enter recipient and whole-number <strong>nah</strong> amount to quote fee.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-primary" disabled>
                ⚡ CONFIRM &amp; PAY nah
            </button>
            <div id="send-result-box" style="display:none; margin-top:8px;"></div>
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

        const parseRecipientField = () => {
            const raw = String(recipInp.value || "").trim();
            if (raw.toLowerCase().startsWith("nah:")) {
                const dec = C.decodeNahPaymentUri(raw, activePocketStationUrl, true);
                recipInp.value = dec.recipient_address;
                if (dec.amount_nah > 0 && !amtInp.value.trim()) {
                    amtInp.value = BigInt(dec.amount_nah).toLocaleString("en-US");
                }
                activeMemo = dec.memo || "";
                activeDestStation = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
            }
            return String(recipInp.value || "").trim().toLowerCase();
        };

        const triggerQuote = () => {
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;
            let cleanR = "";
            try {
                cleanR = parseRecipientField();
            } catch (err) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#e76f51;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR)) {
                    const isColdReg = pocketStationInfo && cleanR === String(pocketStationInfo.cold_address || "").toLowerCase();
                    const memoLine = activeMemo ? `<div style="color:#2a9d8f; margin-top:2px;">📝 Order Note: ${esc(activeMemo)}</div>` : "";
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${isColdReg ? "🏪 Shop Counter Cold Register: " : "✓ Recipient Checksum: "}${C.formatAddressHighlight(cleanR)}${memoLine}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== activePocketStationUrl) {
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box" style="margin:0;">
                            🌐 This QR belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="cta-grid-2" style="margin-top:6px;">
                                <button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:7px; font-size:10px;">🔄 SWITCH TO THIS SHOP</button>
                                <button type="button" id="btn-pay-cross-l1" class="btn-dark" style="padding:7px; font-size:10px;">⛓️ 1-HOP L1 PAYOUT</button>
                            </div>
                        </div>
                    `;
                    const swBtn = byId("btn-switch-to-qr-station");
                    if (swBtn) {
                        swBtn.onclick = async () => {
                            const targetSt = activeDestStation;
                            activeDestStation = "";
                            await connectPocketStation(targetSt, false);
                            triggerQuote();
                        };
                    }
                    const l1Btn = byId("btn-pay-cross-l1");
                    if (l1Btn) {
                        l1Btn.onclick = () => {
                            const rawAmt = amtInp.value;
                            activeDrawerMode = "";
                            openWithdrawDrawer(cleanR, rawAmt, activeDestStation);
                        };
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH TO THIS SHOP</strong> (if your Pocket is at this shop) or <strong>1-HOP L1 PAYOUT</strong> (to settle directly on Bitcoin Layer 1).`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Enter a valid <span class='inline-code'>bc1p</span> recipient and whole-number <strong>nah</strong> amount.";
                return;
            }

            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: "POCKET_TO_POCKET",
                        sender_address: unlockedAccount ? unlockedAccount.address : "",
                        recipient_address: cleanR,
                        amount_nah: toJsonSafeInt(amtBig)
                    });
                    latestQuote = q;
                    const feeBig = BigInt(q.operator_fee_nah || 0);
                    const totBig = BigInt(q.total_debit_nah || 0);
                    const curBal = BigInt((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs) || 0);
                    const enough = curBal >= totBig;
                    const rem = curBal - totBig;
                    const minFl = BigInt((pocketStationInfo && pocketStationInfo.treasury_policy && pocketStationInfo.treasury_policy.min_pocket_balance_nah) || 100000);
                    const floorErr = enough && rem > 0n && rem < minFl;

                    let warnLine = "";
                    if (!q.recipient_eligible) {
                        warnLine = `<div style="color:#e76f51; margin-top:3px;">⚠️ ${esc(q.recipient_note || "Recipient cannot accept this transfer size.")}</div>`;
                    } else if (!enough) {
                        warnLine = `<div style="color:#e76f51; margin-top:3px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                    } else if (floorErr) {
                        warnLine = `<div style="color:#e76f51; margin-top:3px;">⚠️ Remaining Pocket balance (${C.formatNahInt(rem)}) would fall below ${C.formatNahInt(minFl)} floor — keep at least ${C.formatNahInt(minFl)} or tap MAX.</div>`;
                    }

                    quoteEl.innerHTML = `
                        <div style="display:flex; justify-content:space-between;"><span>• Rail:</span><strong style="color:#2a9d8f;">${q.direct_to_cold_register ? "KEYLESS COUNTER COLD REGISTER (<100ms)" : "LOCAL POCKET-TO-POCKET (<100ms)"}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Amount:</span><strong>${C.formatNahInt(amtBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Station Fee:</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between; border-top:1px dotted #ccc; margin-top:3px; padding-top:3px;"><span>• Total Pocket Debit:</span><strong style="color:#0b4594;">${C.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;
                    if (sendBtn) sendBtn.disabled = !(q.recipient_eligible && enough && !floorErr);
                } catch (err) {
                    quoteEl.innerHTML = `<span style="color:#e76f51;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 180);
        };

        recipInp.oninput = () => { touchActivity(); triggerQuote(); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); triggerQuote(); };

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = () => {
                touchActivity();
                const mx = BigInt((walletStateSnap && walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah) || 0);
                if (mx > 0n) {
                    amtInp.value = mx.toLocaleString("en-US");
                    triggerQuote();
                }
            };
        }

        sendBtn.onclick = async () => {
            if (!latestQuote || !unlockedAccount || !pocketStationInfo) return;
            touchActivity();
            const resBox = byId("send-result-box");
            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = BigInt(latestQuote.amount_nah);
            const feeBig = BigInt(latestQuote.operator_fee_nah);
            const nonce = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.next_auth_nonce) || 1);

            try {
                sendBtn.disabled = true;
                sendBtn.textContent = "🔐 SIGNING IN ~3MS RAM...";
                const auth = await C.buildSignedStationAuth({
                    stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                    action: "pocket_send",
                    parts: [unlockedAccount.address, cleanR, amtBig.toString(), feeBig.toString(), String(nonce)],
                    serverTimeOffsetSec: pocketServerOffsetSec,
                    expectedAddress: unlockedAccount.address
                });
                const resp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/send", {
                    sender_address: unlockedAccount.address,
                    recipient_address: cleanR,
                    amount_nah: toJsonSafeInt(amtBig),
                    signed_fee_nah: toJsonSafeInt(feeBig),
                    auth_nonce: nonce,
                    ...auth
                });
                const rcptOk = await C.verifyPaymentReceipt(resp.receipt, pocketStationInfo.station_pubkey_hex);
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#2a9d8f;">
                            <div style="color:#2a9d8f; font-weight:900; font-size:12px; margin-bottom:4px;">
                                ✅ PAID ${C.formatNahInt(amtBig)} ${rcptOk ? "(SCHNORR RECEIPT VERIFIED)" : ""}
                            </div>
                            <div style="font-size:10px; color:#ddd; word-break:break-all;">
                                Receipt ID: <span style="color:#fceea7;">${esc(resp.receipt && resp.receipt.transfer_id)}</span><br>
                                Remaining Pocket: <strong style="color:#00ccff;">${C.formatNahInt(resp.sender_balance_nah)}</strong>
                            </div>
                        </div>
                    `;
                }
                sendBtn.textContent = "✓ PAYMENT SENT";
                await refreshPocketState();
            } catch (err) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `<div class="notice-box" style="margin:0; color:#e76f51;">❌ ${esc(err.message)}</div>`;
                }
                sendBtn.disabled = false;
                sendBtn.textContent = "⚡ CONFIRM & PAY nah";
                await refreshPocketState();
            }
        };

        triggerQuote();
    }

    // --- DRAWER C: MY RECEIVE QR (PURE NAH) ---
    function openReceiveQrDrawer() {
        touchActivity();
        if (!unlockedAccount) return;
        const C = core();
        const body = openDrawerShell("recv", "📲 MY POCKET RECEIVE QR");
        if (!body) return;

        const floorNah = (pocketStationInfo && pocketStationInfo.effective_new_pocket_floor_nah) || 100000;
        const curBal = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs) || 0);

        body.innerHTML = `
            ${curBal === 0 ? `<div style="font-size:10px; font-weight:700; color:#0b4594; margin-bottom:6px;">New Pocket opening minimum on this Station: <strong>${C.formatNahInt(floorNah)}</strong>.</div>` : ""}
            <div style="display:flex; gap:6px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="21" id="recv-amt-input" class="sovereign-input" placeholder="Optional nah amount" style="flex:1; font-size:12px; text-align:right;">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note" style="flex:1; font-size:12px;">
            </div>
            <div style="text-align:center;">
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10px; text-align:left;"></div>
                <button type="button" id="btn-copy-recv-uri" class="btn-primary">📋 COPY RECEIVE QR LINK</button>
            </div>
        `;

        let curUri = "";
        const render = () => {
            const rawA = (byId("recv-amt-input") || {}).value || "";
            const rawM = (byId("recv-memo-input") || {}).value || "";
            const amtBig = C.parseStrictNahAmount(rawA);
            curUri = C.encodeNahPaymentUri({
                recipientAddress: unlockedAccount.address,
                amountNah: amtBig ? amtBig.toString() : 0,
                stationUrl: activePocketStationUrl,
                memo: rawM
            });
            const slot = byId("recv-qr-slot");
            const uBox = byId("recv-uri-box");
            if (slot) slot.innerHTML = C.generateQrSvg(curUri);
            if (uBox) uBox.textContent = curUri;
        };

        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");
        if (aInp) aInp.oninput = () => { formatInputDigitsAsNah(aInp); render(); };
        if (mInp) mInp.oninput = render;
        const cpBtn = byId("btn-copy-recv-uri");
        if (cpBtn) cpBtn.onclick = () => copyTextWithFeedback(curUri, cpBtn, "✓ LINK COPIED!");
        render();
    }

    // --- HELPER: FETCH VERIFIED L1 WALLET COINS (WITH OPTIONAL 0-SCAN SAT_HINTS FALLBACK) ---
    async function loadVerifiedL1Coins(address) {
        let coins = null;
        try {
            coins = await fetchJson(`${activePocketStationUrl}/station/v1/coins/${encodeURIComponent(address)}`);
        } catch (firstErr) {
            if (!String(firstErr.message || "").includes("busy")) throw firstErr;
        }
        if (!coins || (!coins.btc_fee_coins || coins.btc_fee_coins.length === 0)) {
            try {
                const mpUtxos = await fetchJson(`${MEMPOOL_REST_API}/address/${encodeURIComponent(address)}/utxo`, {}, 6000);
                if (Array.isArray(mpUtxos) && mpUtxos.length > 0) {
                    const hints = mpUtxos
                        .filter(u => u && u.txid && Number.isInteger(u.vout) && Number(u.value || 0) >= 600)
                        .slice(0, 24)
                        .map(u => `${u.txid}:${u.vout}`);
                    if (hints.length > 0) {
                        coins = await fetchJson(`${activePocketStationUrl}/station/v1/coins/${encodeURIComponent(address)}?sat_hints=${encodeURIComponent(hints.join(","))}`);
                    }
                }
            } catch (e) {}
        }
        if (!coins) throw new Error("Station is busy scanning Bitcoin coins — try again in a few seconds.");
        cachedL1Coins = coins;
        return coins;
    }

    // --- DRAWER D: TOP UP POCKET FROM BITCOIN L1 ---
    async function openDepositDrawer() {
        touchActivity();
        if (!unlockedAccount || !pocketStationInfo) return;
        const C = core();
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN L1");
        if (!body) return;

        body.innerHTML = `<div style="font-size:11px; font-weight:700; text-align:center; padding:10px;">Scanning 3-confirmation L1 coins on your <span class="inline-code">bc1p</span> address...</div>`;

        try {
            const coins = await loadVerifiedL1Coins(unlockedAccount.address);
            if (activeDrawerMode !== "deposit") return;

            const nahCoins = coins.nah_coins || [];
            const feeCoins = coins.btc_fee_coins || [];
            const confCoins = coins.confirming_coins || [];
            const totL1Nah = nahCoins.reduce((acc, c) => acc + BigInt(c.nah_amount || 0), 0n);
            const totL1Sats = feeCoins.reduce((acc, c) => acc + BigInt(c.sats_value || 0), 0n);
            const defRate = Number((pocketStationInfo.feerates_sat_vb && pocketStationInfo.feerates_sat_vb.half_hour_sat_vb) || 1.5);

            body.innerHTML = `
                <div style="background:#111; color:#fff; border-radius:8px; padding:9px 10px; margin-bottom:8px; font-size:10.5px; line-height:1.5;">
                    <div>• Confirmed L1 <strong>nah</strong> (3+ confs): <strong style="color:#00ccff;">${C.formatNahInt(totL1Nah)}</strong> (${nahCoins.length} coins)</div>
                    <div>• Plain BTC Fee Balance (3+ confs): <strong style="color:#fceea7;">${totL1Sats.toLocaleString("en-US")} sats</strong> (${feeCoins.length} coins)</div>
                    ${confCoins.length ? `<div style="color:#f4a261;">• Waiting for 3 confirmations: ${confCoins.length} coin(s)</div>` : ""}
                </div>
                <div style="font-size:10.5px; font-weight:900; color:#0b4594; margin-bottom:3px;">
                    DEPOSIT AMOUNT IN WHOLE-NUMBER nah:
                </div>
                <div style="display:flex; gap:5px; margin-bottom:6px;">
                    <input type="text" inputmode="numeric" maxlength="21" id="dep-amt-input" class="sovereign-input" value="${totL1Nah > 0n ? totL1Nah.toLocaleString("en-US") : ""}" placeholder="Enter nah amount" style="flex:1; font-size:14px; font-weight:900; text-align:right;">
                    <button type="button" id="btn-dep-max" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px;">MAX</button>
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; font-size:10.5px; font-weight:900;">
                    <span>Bitcoin Miner Feerate (sat/vB):</span>
                    <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:80px; text-align:right; padding:6px;">
                </div>
                <div id="dep-preview-box" style="background:#ffffff; border:1.5px solid #0b4594; border-radius:7px; padding:8px; margin-bottom:8px; font-size:10.5px; font-weight:700; line-height:1.45;"></div>
                <button type="button" id="btn-exec-deposit" class="btn-green" disabled>📥 SIGN &amp; SUBMIT L1 DEPOSIT</button>
                <div id="dep-result-box" style="display:none; margin-top:8px;"></div>
            `;

            const amtInp = byId("dep-amt-input");
            const rateInp = byId("dep-rate-input");
            const prevBox = byId("dep-preview-box");
            const depBtn = byId("btn-exec-deposit");

            const updatePreview = () => {
                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                if (!amtBig || !Number.isFinite(rate) || rate < 0.1 || rate > 500) {
                    prevBox.innerHTML = `<span style="color:#e76f51;">Enter a valid whole-number <strong>nah</strong> amount and sat/vB feerate.</span>`;
                    depBtn.disabled = true;
                    return;
                }
                const plan = C.planPocketDepositTx({
                    userAddress: unlockedAccount.address,
                    vaultAddress: pocketStationInfo.vault_address,
                    amountNah: amtBig,
                    nahCoins,
                    btcFeeCoins: feeCoins,
                    feerateSatVb: rate
                });
                if (!plan.ok) {
                    prevBox.innerHTML = `<span style="color:#e76f51;">⚠️ ${esc(plan.reason)}</span>`;
                    depBtn.disabled = true;
                    return;
                }
                prevBox.innerHTML = `
                    <div style="display:flex; justify-content:space-between;"><span>• Credited to Pocket (after 3 confs):</span><strong style="color:#2a9d8f;">${C.formatNahInt(plan.wantNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between;"><span>• L1 nah Change Returned:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between; border-top:1px dotted #ccc; margin-top:3px; padding-top:3px;"><span>• Bitcoin Miner Fee (${plan.vsize} vB):</span><strong>${plan.feeSats.toLocaleString("en-US")} sats</strong></div>
                `;
                depBtn.disabled = false;
            };

            amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); updatePreview(); };
            rateInp.oninput = () => { touchActivity(); updatePreview(); };
            const maxB = byId("btn-dep-max");
            if (maxB) {
                maxB.onclick = () => {
                    if (totL1Nah > 0n) {
                        amtInp.value = totL1Nah.toLocaleString("en-US");
                        updatePreview();
                    }
                };
            }

            depBtn.onclick = async () => {
                touchActivity();
                const resBox = byId("dep-result-box");
                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                try {
                    depBtn.disabled = true;
                    depBtn.textContent = "🔐 SIGNING & BROADCASTING...";
                    const signed = await C.buildSignedPocketDepositTx({
                        userAddress: unlockedAccount.address,
                        vaultAddress: pocketStationInfo.vault_address,
                        amountNah: amtBig,
                        nahCoins,
                        btcFeeCoins: feeCoins,
                        feerateSatVb: rate
                    });
                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "pocket_deposit",
                        parts: [unlockedAccount.address, `${signed.txid}:${signed.vout}`, String(signed.amountNah)],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: unlockedAccount.address
                    });
                    await postStationJson(activePocketStationUrl, "/station/v1/pocket/deposit", {
                        depositor_address: unlockedAccount.address,
                        txid: signed.txid,
                        vout: signed.vout,
                        amount_nah: signed.amountNah,
                        raw_tx_hex: signed.rawHex,
                        ...auth
                    });
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = `
                            <div class="card-dark" style="margin:0; border-color:#2a9d8f;">
                                <div style="color:#2a9d8f; font-weight:900; margin-bottom:4px;">✅ L1 DEPOSIT BROADCASTED!</div>
                                <div style="font-size:10px; color:#ddd; word-break:break-all;">
                                    Credits automatically after 3 Bitcoin confirmations.<br>
                                    TxID: <a href="https://mempool.space/tx/${esc(signed.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fceea7; text-decoration:underline;">${esc(signed.txid)} ↗</a>
                                </div>
                            </div>
                        `;
                    }
                    depBtn.textContent = "✓ DEPOSIT SUBMITTED";
                    await refreshPocketState();
                } catch (err) {
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = `<div class="notice-box" style="margin:0; color:#e76f51;">❌ ${esc(err.message)}</div>`;
                    }
                    depBtn.disabled = false;
                    depBtn.textContent = "📥 SIGN & SUBMIT L1 DEPOSIT";
                }
            };

            updatePreview();
        } catch (err) {
            body.innerHTML = `<div class="notice-box" style="margin:0; color:#e76f51;">⚠️ ${esc(err.message)}</div>`;
        }
    }

    // --- DRAWER E: WITHDRAW TO BITCOIN L1 / 1-HOP CROSS-SHOP PAYOUT ---
    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "") {
        touchActivity();
        if (!unlockedAccount || !pocketStationInfo) return;
        const C = core();
        const body = openDrawerShell("withdraw", prefillDestStation ? "⛓️ 1-HOP CROSS-SHOP BITCOIN L1 PAYOUT" : "📤 WITHDRAW TO BITCOIN L1");
        if (!body) return;

        const sponsConfigured = Number((pocketStationInfo.fee_schedule && pocketStationInfo.fee_schedule.sponsored_nah_per_ksat) || 0) > 0;
        let selectedRail = sponsConfigured ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW";
        let activeQuote = null;

        body.innerHTML = `
            <div class="cta-grid-2" style="margin-top:0; margin-bottom:8px;">
                <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:8px; font-size:10px;">
                    ⛓️ MY BTC FEE COIN
                </button>
                <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:8px; font-size:10px;">
                    ⚡ 0-SAT (PAY FEE IN nah)
                </button>
            </div>
            <div style="font-size:10.5px; font-weight:900; color:#0b4594; margin-bottom:3px;">
                DESTINATION BITCOIN L1 ADDRESS (bc1p...):
            </div>
            <div style="display:flex; gap:5px; margin-bottom:6px;">
                <input type="text" id="wd-recip-input" class="sovereign-input" value="${esc(prefillRecip || unlockedAccount.address)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1; font-size:11px;">
                <button type="button" id="btn-wd-self" class="btn-cream" style="width:auto; padding:0 9px; font-size:9.5px;">SELF</button>
            </div>
            <div style="font-size:10.5px; font-weight:900; color:#0b4594; margin-bottom:3px;">
                AMOUNT IN WHOLE-NUMBER nah:
            </div>
            <div style="display:flex; gap:5px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="21" id="wd-amt-input" class="sovereign-input" value="${esc(prefillAmt)}" placeholder="Min 100,000 nah" style="flex:1; font-size:15px; font-weight:900; text-align:right;">
                <button type="button" id="btn-wd-max" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px;">MAX</button>
            </div>
            <div id="wd-quote-box" style="background:#ffffff; border:1.5px solid #0b4594; border-radius:7px; padding:8px; margin-bottom:8px; font-size:10.5px; font-weight:700; line-height:1.45;">
                Enter withdrawal amount to calculate L1 settlement details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                📤 SIGN &amp; BROADCAST ON BITCOIN L1
            </button>
            <div id="wd-result-box" style="display:none; margin-top:8px;"></div>
        `;

        const btnStd = byId("btn-wd-rail-std");
        const btnSp = byId("btn-wd-rail-spons");
        const recipInp = byId("wd-recip-input");
        const amtInp = byId("wd-amt-input");
        const qBox = byId("wd-quote-box");
        const execBtn = byId("btn-exec-withdraw");

        const setRail = (r) => {
            selectedRail = r;
            btnStd.className = r === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream";
            btnSp.className = r === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
            refreshWdQuote();
        };
        btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");

        byId("btn-wd-self").onclick = () => {
            recipInp.value = unlockedAccount.address;
            refreshWdQuote();
        };

        const refreshWdQuote = () => {
            activeQuote = null;
            execBtn.disabled = true;
            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                qBox.innerHTML = "Enter a valid <span class='inline-code'>bc1p</span> destination and whole-number <strong>nah</strong> amount.";
                return;
            }
            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: selectedRail,
                        sender_address: unlockedAccount.address,
                        recipient_address: cleanR,
                        amount_nah: toJsonSafeInt(amtBig),
                        ...(prefillDestStation ? { dest_station_url: prefillDestStation } : {})
                    });
                    activeQuote = q;
                    const curBal = BigInt((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs) || 0);

                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const sq = q.sponsored_withdraw || {};
                        if (!sq.available) {
                            qBox.innerHTML = `<span style="color:#e76f51;">⚠️ 0-sat sponsored withdrawals are not active on this Station right now — switch to <strong>MY BTC FEE COIN</strong> above.</span>`;
                            return;
                        }
                        const feeNah = (amtBig === BigInt(sq.max_withdraw_nah || 0) && sq.max_withdraw_fee_nah)
                            ? BigInt(sq.max_withdraw_fee_nah)
                            : BigInt(sq.sponsored_fee_nah || 0);
                        const totDebit = amtBig + feeNah;
                        const okBal = curBal >= totDebit;
                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• L1 Payout to Recipient:</span><strong style="color:#2a9d8f;">${C.formatNahInt(amtBig)}</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• 0-sat Sponsored Fee:</span><strong>${C.formatNahInt(feeNah)}</strong></div>
                            <div style="display:flex; justify-content:space-between; border-top:1px dotted #ccc; margin-top:3px; padding-top:3px;"><span>• Total Pocket Debit:</span><strong>${C.formatNahInt(totDebit)} (0 BTC needed)</strong></div>
                            ${!okBal ? `<div style="color:#e76f51; margin-top:3px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>` : ""}
                        `;
                        execBtn.disabled = !okBal;
                    } else {
                        const std = q.standard_withdraw || {};
                        const netSats = Number(std.recommended_fee_sats || 0);
                        const stSats = Number(std.station_fee_sats || 0);
                        const okBal = curBal >= amtBig;
                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• L1 Payout to Recipient:</span><strong style="color:#2a9d8f;">${C.formatNahInt(amtBig)} (0 nah fee)</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Bitcoin Miner + Exit Fee:</span><strong>${(netSats + stSats).toLocaleString("en-US")} sats (from your L1 BTC coin)</strong></div>
                            ${!okBal ? `<div style="color:#e76f51; margin-top:3px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below withdrawal amount.</div>` : ""}
                        `;
                        execBtn.disabled = !okBal;
                    }
                } catch (err) {
                    qBox.innerHTML = `<span style="color:#e76f51;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 180);
        };

        recipInp.oninput = () => { touchActivity(); refreshWdQuote(); };
        amtInp.oninput = () => { touchActivity(); formatInputDigitsAsNah(amtInp); refreshWdQuote(); };

        byId("btn-wd-max").onclick = async () => {
            touchActivity();
            const curBal = BigInt((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.pocket_nahs) || 0);
            if (curBal <= 0n) return;
            if (selectedRail === "POCKET_WITHDRAW") {
                amtInp.value = curBal.toLocaleString("en-US");
                refreshWdQuote();
            } else {
                try {
                    const q = await postStationJson(activePocketStationUrl, "/station/v1/quote", {
                        rail: "SPONSORED_WITHDRAW",
                        sender_address: unlockedAccount.address
                    });
                    const mx = BigInt((q.sponsored_withdraw && q.sponsored_withdraw.max_withdraw_nah) || 0);
                    if (mx > 0n) {
                        amtInp.value = mx.toLocaleString("en-US");
                        refreshWdQuote();
                    }
                } catch (e) {}
            }
        };

        execBtn.onclick = async () => {
            if (!activeQuote || !unlockedAccount || !pocketStationInfo) return;
            touchActivity();
            const resBox = byId("wd-result-box");
            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount(amtInp.value);
            const nonce = Number((walletStateSnap && walletStateSnap.pocket_sync && walletStateSnap.pocket_sync.next_auth_nonce) || 1);

            try {
                execBtn.disabled = true;
                execBtn.textContent = "🔐 SIGNING L1 WITHDRAWAL...";

                let finalResp;
                if (selectedRail === "SPONSORED_WITHDRAW") {
                    const sq = activeQuote.sponsored_withdraw || {};
                    const maxFeeBig = (amtBig === BigInt(sq.max_withdraw_nah || 0) && sq.max_withdraw_fee_nah)
                        ? BigInt(sq.max_withdraw_fee_nah)
                        : BigInt(sq.sponsored_fee_nah || 0);
                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "withdraw_spons",
                        parts: [unlockedAccount.address, cleanR, amtBig.toString(), maxFeeBig.toString(), String(nonce)],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: unlockedAccount.address
                    });
                    finalResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/sponsored", {
                        user_address: unlockedAccount.address,
                        recipient_address: cleanR,
                        amount_nah: toJsonSafeInt(amtBig),
                        max_sponsored_fee_nah: toJsonSafeInt(maxFeeBig),
                        auth_nonce: nonce,
                        ...auth
                    });
                } else {
                    const coins = await loadVerifiedL1Coins(unlockedAccount.address);
                    const std = activeQuote.standard_withdraw || {};
                    const pick = C.selectFeeCoinsForWithdrawal({
                        recommendedFeeSats: std.recommended_fee_sats,
                        stationFeeSats: std.station_fee_sats,
                        btcFeeCoins: coins.btc_fee_coins || [],
                        feerateSatVb: std.feerate_sat_vb || 1.5
                    });
                    if (!pick.ok) throw new Error(pick.reason);

                    const reqOps = pick.selected.map(c => c.outpoint);
                    const authPrep = await C.buildSignedStationAuth({
                        stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                        action: "withdraw_prep",
                        parts: [unlockedAccount.address, cleanR, amtBig.toString(), String(pick.feeSats), reqOps.join(","), String(nonce)],
                        serverTimeOffsetSec: pocketServerOffsetSec,
                        expectedAddress: unlockedAccount.address
                    });
                    const prepResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/prepare", {
                        user_address: unlockedAccount.address,
                        recipient_address: cleanR,
                        amount_nah: toJsonSafeInt(amtBig),
                        fee_sats: pick.feeSats,
                        user_sat_outpoints: reqOps,
                        auth_nonce: nonce,
                        ...authPrep
                    });

                    let signedConf;
                    try {
                        signedConf = await C.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: unlockedAccount.address,
                            recipientAddress: cleanR,
                            amountNah: amtBig,
                            selectedFeeCoins: pick.selected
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
                        expectedAddress: unlockedAccount.address
                    });
                    finalResp = await postStationJson(activePocketStationUrl, "/station/v1/pocket/withdraw/confirm", {
                        withdrawal_id: signedConf.withdrawal_id,
                        user_sat_sigs_hex: signedConf.user_sat_sigs_hex,
                        ...authConf
                    });
                }

                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#2a9d8f;">
                            <div style="color:#2a9d8f; font-weight:900; margin-bottom:4px;">✅ BITCOIN L1 PAYOUT BROADCASTED!</div>
                            <div style="font-size:10px; color:#ddd; word-break:break-all;">
                                Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}<br>
                                TxID: <a href="https://mempool.space/tx/${esc(finalResp.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fceea7; text-decoration:underline;">${esc(finalResp.txid)} ↗</a>
                            </div>
                        </div>
                    `;
                }
                execBtn.textContent = "✓ BROADCASTED ON BITCOIN";
                await refreshPocketState();
            } catch (err) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `<div class="notice-box" style="margin:0; color:#e76f51;">❌ ${esc(err.message)}</div>`;
                }
                execBtn.disabled = false;
                execBtn.textContent = "📤 SIGN & BROADCAST ON BITCOIN L1";
                await refreshPocketState();
            }
        };

        refreshWdQuote();
    }

    // --- 6. TAB 3: KEYLESS MERCHANT COUNTER POS REGISTER ---
    function stopPosPolling() {
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
    }

    function playPosSuccessTone() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, ctx.currentTime);
            osc.frequency.setValueAtTime(880, ctx.currentTime + 0.09);
            gain.gain.setValueAtTime(0.08, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.29);
            setTimeout(() => { try { ctx.close(); } catch (e) {} }, 400);
        } catch (e) {}
    }

    async function loadMerchantPosStation(rawUrl) {
        const C = core();
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        stopPosPolling();

        let normUrl;
        try {
            normUrl = C.normalizeStationUrl(rawUrl || (inp && inp.value) || DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#e76f51;">⚠️ ${esc(err.message)}</span>`;
            return false;
        }
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading Station register & verifying 1-for-1 reserve proof...";

        try {
            const info = await fetchJson(`${normUrl}/station/v1/info`);
            const coldAddr = String(info.cold_address || "").trim().toLowerCase();
            if (!C.isValidP2trAddress(coldAddr)) {
                throw new Error("Station has not configured a valid bc1p STATION_COLD_ADDRESS yet.");
            }
            const bindUrl = expectedVaultBindUrl(normUrl, info.public_url);
            const porRes = await C.verifyPorRootEnvelope(
                info.por_root,
                info.station_pubkey_hex,
                info.vault_address,
                bindUrl,
                info.server_unix_time
            );

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posColdAddress = coldAddr;
            posLoadedOnce = true;
            try { localStorage.setItem(POS_STATION_KEY, normUrl); } catch (e) {}

            const minTr = BigInt((info.treasury_policy && info.treasury_policy.min_transfer_nah) || 100);
            const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);

            if (card) {
                card.innerHTML = `
                    <div style="color:${porRes.ok ? "#2a9d8f" : "#e76f51"}; font-weight:900; margin-bottom:3px;">
                        ${porRes.ok ? `✓ Station Ready (Block #${Number(info.synced_tip || 0).toLocaleString("en-US")} • 1-for-1 PoR Verified)` : `⚠️ ${esc(porRes.reason)}`}
                    </div>
                    <div style="word-break:break-all;">
                        ❄️ Counter Cold Wallet Target: <strong>${C.formatAddressHighlight(coldAddr)}</strong>
                    </div>
                    <div style="font-size:10px; color:#555; margin-top:2px;">
                        Min counter sale: <strong>${C.formatNahInt(minTr)}</strong> • Local tap fee: <strong>${feePpm === 0 ? "Free (0 ppm)" : feePpm + " ppm"}</strong>
                    </div>
                `;
            }

            await pollPosCounterState(false);
            return true;
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#e76f51;">❌ ${esc(err.message || "Could not load Station POS")}</span>`;
            return false;
        }
    }

    async function pollPosCounterState(scheduleNext = true) {
        if (!posStationInfo || !posColdAddress) return;
        const C = core();
        try {
            const st = await fetchJson(`${activePosStationUrl}/station/v1/state/${encodeURIComponent(posColdAddress)}`);
            const incoming = (st.recent_transfers || []).filter(
                tx => String(tx.recipient_address || "").toLowerCase() === posColdAddress
            );

            await renderPosRecentReceipts(incoming, posStationInfo.station_pubkey_hex);

            if (posActiveSale && !posActiveSale.paid) {
                for (const tx of incoming) {
                    if (posActiveSale.baselineIds.has(tx.transfer_id)) continue;
                    if (BigInt(tx.amount_nah || 0) >= posActiveSale.amountBig) {
                        const sigOk = await C.verifyPaymentReceipt(tx, posStationInfo.station_pubkey_hex);
                        if (sigOk) {
                            posActiveSale.paid = true;
                            stopPosPolling();
                            playPosSuccessTone();
                            const banner = byId("pos-paid-banner");
                            const pollSt = byId("pos-poll-status");
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-size:15px; margin-bottom:3px;">✅ PAID ${C.formatNahInt(tx.amount_nah)}!</div>
                                    <div style="font-size:10.5px; font-weight:700;">
                                        BIP-340 Schnorr Receipt Verified • From ${C.shortAddress(tx.sender_address)}<br>
                                        Receipt: ${esc(tx.transfer_id)}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#2a9d8f";
                                pollSt.textContent = "✓ Counter payment confirmed & swept to Cold surplus queue.";
                            }
                            return;
                        }
                    }
                }
            }
        } catch (e) {}

        if (scheduleNext && posActiveSale && !posActiveSale.paid && !document.hidden) {
            const merchPane = byId("tab-merchant");
            if (merchPane && merchPane.classList.contains("active")) {
                posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
            }
        }
    }

    async function renderPosRecentReceipts(incomingList, stationPubkeyHex) {
        const C = core();
        const el = byId("pos-recent-list");
        if (!el) return;
        if (!incomingList.length) {
            el.innerHTML = `No counter payments recorded yet for ${C.shortAddress(posColdAddress)}.`;
            return;
        }
        const rows = [];
        for (const tx of incomingList.slice(0, 12)) {
            const ok = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            rows.push(`
                <div style="padding:7px 0; border-bottom:1px dotted #e9c46a; display:flex; justify-content:space-between; align-items:center; gap:6px;">
                    <div>
                        <strong style="color:#2a9d8f;">+${C.formatNahInt(tx.amount_nah)}</strong>
                        ${ok ? '<span style="color:#2a9d8f; font-size:10px; font-weight:900;"> ✓ VERIFIED</span>' : '<span style="color:#e76f51;"> ⚠️</span>'}
                        <div style="font-size:9.5px; color:#555;">From: ${C.shortAddress(tx.sender_address)} • #${esc(String(tx.transfer_id || "").slice(0, 10))}</div>
                    </div>
                    <span style="font-size:9.5px; color:#666; white-space:nowrap;">${esc(formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        el.innerHTML = rows.join("");
    }

    async function handleGeneratePosQr() {
        const C = core();
        if (!posStationInfo || !posColdAddress) {
            const ok = await loadMerchantPosStation();
            if (!ok) return;
        }
        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const amtBig = C.parseStrictNahAmount(amtInp ? amtInp.value : "");
        const minTr = BigInt((posStationInfo.treasury_policy && posStationInfo.treasury_policy.min_transfer_nah) || 100);
        const maxPay = BigInt((posStationInfo.treasury_policy && posStationInfo.treasury_policy.max_payment_nahs) || 100000000000);

        if (!amtBig || amtBig < minTr) {
            alert(`Enter a whole-number sale amount of at least ${C.formatNahInt(minTr)}.`);
            return;
        }
        if (amtBig > maxPay) {
            alert(`Amount exceeds this Station's single-tap limit (${C.formatNahInt(maxPay)}).`);
            return;
        }

        stopPosPolling();
        const memo = String((memoInp && memoInp.value) || "").trim().slice(0, 60);
        const baselineIds = new Set();
        try {
            const snap = await fetchJson(`${activePosStationUrl}/station/v1/state/${encodeURIComponent(posColdAddress)}`);
            (snap.recent_transfers || []).forEach(tx => { if (tx && tx.transfer_id) baselineIds.add(tx.transfer_id); });
            await renderPosRecentReceipts(
                (snap.recent_transfers || []).filter(tx => String(tx.recipient_address || "").toLowerCase() === posColdAddress),
                posStationInfo.station_pubkey_hex
            );
        } catch (e) {}

        const uri = C.encodeNahPaymentUri({
            recipientAddress: posColdAddress,
            amountNah: amtBig.toString(),
            stationUrl: activePosStationUrl,
            memo
        });

        posActiveSale = { amountBig: amtBig, memo, uri, baselineIds, paid: false };

        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const head = byId("pos-sale-headline");
        const slot = byId("pos-qr-svg-slot");
        const pollSt = byId("pos-poll-status");
        const uriEl = byId("pos-uri-text");

        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (head) head.textContent = `💎 ${C.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : "");
        if (slot) slot.innerHTML = C.generateQrSvg(uri);
        if (pollSt) {
            pollSt.style.color = "#e76f51";
            pollSt.innerHTML = `⏳ Waiting for customer tap... (<a href="https://mempool.space/address/${esc(posColdAddress)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">Check L1 Mempool ↗</a>)`;
        }
        if (uriEl) uriEl.textContent = uri;
        if (qrBox) qrBox.style.display = "block";

        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        stopPosPolling();
        posActiveSale = null;
        const qrBox = byId("pos-qr-display-box");
        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        if (qrBox) qrBox.style.display = "none";
        if (amtInp) amtInp.value = "";
        if (memoInp) memoInp.value = "";
    }

    // --- 7. TAB HOOK, DEEP-LINK DETECTION & INITIALIZATION ---
    function extractDeepLinkNahUri() {
        try {
            const sp = new URLSearchParams(window.location.search || "");
            const cand = sp.get("uri") || sp.get("qr") || sp.get("nah") || "";
            if (cand && (cand.toLowerCase().startsWith("nah:") || cand.toLowerCase().startsWith("bc1p"))) {
                return cand.trim();
            }
            const h = decodeURIComponent(String(window.location.hash || "").replace(/^#/, "")).trim();
            if (h.toLowerCase().startsWith("nah:")) return h;
        } catch (e) {}
        return "";
    }

    window.onNahPayTabActivated = function (tabId) {
        if (tabId !== "tab-pocket") {
            stopCameraStream();
            maskImportChips();
            resetPasswordFields();
        }
        if (tabId === "tab-merchant") {
            if (!posLoadedOnce && navigator.onLine) {
                loadMerchantPosStation(activePosStationUrl);
            } else if (posActiveSale && !posActiveSale.paid && !posPollTimer) {
                pollPosCounterState(true);
            }
        } else {
            stopPosPolling();
        }
    };

    function bindEvents() {
        window.addEventListener("online", () => {
            updateAirgapBar();
            if (!pocketStationInfo) connectPocketStation(activePocketStationUrl, true);
            else if (unlockedAccount) refreshPocketState();
        });
        window.addEventListener("offline", updateAirgapBar);

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                stopCameraStream();
                maskImportChips();
                resetPasswordFields();
                stopPosPolling();
            } else if (posActiveSale && !posActiveSale.paid) {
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

        bindClick("btn-pocket-connect", () => connectPocketStation((byId("pocket-station-input") || {}).value, false));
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

        const unlInp = byId("pay-unlock-pwd");
        if (unlInp) {
            unlInp.onkeydown = (e) => {
                if (e.key === "Enter" && !e.isComposing && !e.repeat) handleUnlockPocket();
            };
        }
        const p1Inp = byId("pay-import-pwd1");
        const p2Inp = byId("pay-import-pwd2");
        if (p1Inp) p1Inp.oninput = updatePasswordMeter;
        if (p2Inp) {
            p2Inp.oninput = updatePasswordMeter;
            p2Inp.onkeydown = (e) => {
                if (e.key === "Enter" && !e.isComposing && !e.repeat) handleFinalizeImport();
            };
        }

        bindClick("btn-pocket-refresh", () => { touchActivity(); refreshPocketState(); });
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
        bindClick("btn-act-send", () => openSendDrawer(""));
        bindClick("btn-act-deposit", openDepositDrawer);
        bindClick("btn-act-withdraw", () => openWithdrawDrawer("", "", ""));

        // Merchant POS Events
        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value));
        bindClick("btn-pos-make-qr", handleGeneratePosQr);
        bindClick("btn-pos-clear-qr", clearPosSale);
        const posAmt = byId("pos-amount-input");
        if (posAmt) {
            posAmt.oninput = () => formatInputDigitsAsNah(posAmt);
            posAmt.onkeydown = (e) => {
                if (e.key === "Enter" && !e.isComposing && !e.repeat) handleGeneratePosQr();
            };
        }
    }

    function bootNahPayApp() {
        const C = core();
        try {
            const savedPocketSt = localStorage.getItem(POCKET_STATION_KEY);
            if (savedPocketSt) activePocketStationUrl = C.normalizeStationUrl(savedPocketSt, true);
        } catch (e) {}
        try {
            const savedPosSt = localStorage.getItem(POS_STATION_KEY);
            if (savedPosSt) activePosStationUrl = C.normalizeStationUrl(savedPosSt, true);
        } catch (e) {}

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = activePocketStationUrl;
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        bindEvents();
        updateAirgapBar();
        C.ensureWordlistReady().then(updateAirgapBar).catch(() => {});

        showPocketEntryOrUnlockScreen();

        pendingDeepLinkUri = extractDeepLinkNahUri();
        if (pendingDeepLinkUri || C.hasStoredVault()) {
            if (typeof window.openPayTab === "function") window.openPayTab("tab-pocket");
        }

        if (navigator.onLine) {
            connectPocketStation(activePocketStationUrl, true);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
