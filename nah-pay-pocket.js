// ============================================================================
// NAH-PAY-POCKET.JS (v4.9): LAYER 2 — QR SVG, STATION POR GATE & POCKET UI
// Design Philosophy: Pure Whole-Number nahs • Everyday English • 1-Way DAG
// Includes: ISO/IEC 18004 QR SVG Generator, Unified /info + /state PoR Gate,
//           Shared 5-Color Status Formatter, Touch + Key Seed Pad & Zap Hub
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

    function keys() {
        if (!window.NahPayKeys || typeof window.NahPayKeys.runSelfTest !== "function") {
            throw new Error("Wallet modules (nah-pay-keys.js & nah-pay-core.js) have not finished loading — refresh the page.");
        }
        return window.NahPayKeys;
    }

    const byId = (id) => document.getElementById(id);
    const esc = (v) => (window.NahPayKeys ? window.NahPayKeys.escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, ""));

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
    let pendingDeepLinkAcked = false;
    let pendingDeepLinkDeferAuto = false;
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

    function clearSyncedPocketSnapshot() {
        walletStateSnap = null;
        walletProofStatus = null;
        lastPocketSyncAt = 0;
        expiredPrepSyncTriggeredForWid = "";
    }

    // --- 2. ISO/IEC 18004 QR CODE SVG GENERATOR (VERSIONS 1-20 LEVEL-L) ---
    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    (() => {
        let x = 1;
        for (let i = 0; i < 255; i++) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11d;
        }
        for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
    })();

    function gfMul(a, b) {
        return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    function rsGeneratorPoly(ecLen) {
        let poly = [1];
        for (let i = 0; i < ecLen; i++) {
            const next = new Array(poly.length + 1).fill(0);
            const factor = GF_EXP[i];
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], factor);
            }
            poly = next;
        }
        return poly;
    }

    function rsComputeEc(data, ecLen) {
        const gen = rsGeneratorPoly(ecLen);
        const ecc = new Array(ecLen).fill(0);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ ecc[0];
            ecc.shift();
            ecc.push(0);
            for (let j = 0; j < ecLen; j++) ecc[j] ^= gfMul(gen[j + 1], factor);
        }
        return ecc;
    }

    const QR_LEVEL_L_SPECS = [
        null,
        [19, 7, 1, 19, 0, 0], [34, 10, 1, 34, 0, 0], [55, 15, 1, 55, 0, 0], [80, 20, 1, 80, 0, 0], [108, 26, 1, 108, 0, 0],
        [136, 18, 2, 68, 0, 0], [156, 20, 2, 78, 0, 0], [194, 24, 2, 97, 0, 0], [232, 30, 2, 116, 0, 0], [274, 18, 2, 68, 2, 69],
        [324, 20, 4, 81, 0, 0], [370, 24, 2, 92, 2, 93], [428, 26, 4, 107, 0, 0], [461, 30, 3, 115, 1, 116], [523, 22, 5, 87, 1, 88],
        [589, 24, 5, 98, 1, 99], [647, 28, 1, 107, 5, 108], [721, 30, 5, 120, 1, 121], [795, 28, 3, 113, 4, 114], [861, 28, 3, 107, 5, 108]
    ];

    const QR_ALIGN_CENTERS = [
        [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
        [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
        [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90]
    ];

    function maxByteCapacityForVersion(ver) {
        return Math.floor((QR_LEVEL_L_SPECS[ver][0] * 8 - (4 + (ver <= 9 ? 8 : 16))) / 8);
    }

    function buildQrMatrix(text) {
        const bytes = keys().utf8Bytes(String(text ?? ""));
        let ver = 1;
        while (ver <= 20 && maxByteCapacityForVersion(ver) < bytes.length) ver++;
        if (ver > 20) throw new Error("Payment link is too long for a QR code.");

        const [totalDataCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = QR_LEVEL_L_SPECS[ver];
        const size = ver * 4 + 17;

        const bits = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(bytes.length, ver <= 9 ? 8 : 16);
        for (const b of bytes) pushBits(b, 8);
        pushBits(0, Math.min(4, totalDataCodewords * 8 - bits.length));
        while (bits.length % 8 !== 0) bits.push(0);

        const dataCw = [];
        for (let i = 0; i < bits.length; i += 8) {
            let v = 0;
            for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
            dataCw.push(v);
        }
        const padBytes = [0xec, 0x11];
        let pIdx = 0;
        while (dataCw.length < totalDataCodewords) dataCw.push(padBytes[pIdx++ & 1]);

        const dataBlocks = [];
        const ecBlocks = [];
        let off = 0;
        for (let b = 0; b < g1Blocks; b++) {
            const blk = dataCw.slice(off, off + g1DataCw);
            off += g1DataCw;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEc(blk, ecPerBlock));
        }
        for (let b = 0; b < g2Blocks; b++) {
            const blk = dataCw.slice(off, off + g2DataCw);
            off += g2DataCw;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEc(blk, ecPerBlock));
        }

        const interleaved = [];
        const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
        for (let i = 0; i < maxDataLen; i++) {
            for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
        }
        for (let i = 0; i < ecPerBlock; i++) {
            for (const eb of ecBlocks) interleaved.push(eb[i]);
        }

        const grid = Array.from({ length: size }, () => new Int8Array(size));
        const reserved = Array.from({ length: size }, () => new Uint8Array(size));

        const placeFinder = (r, c) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const rr = r + dr;
                    const cc = c + dc;
                    if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
                    const dark = (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
                        (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6)) ||
                        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
                    grid[rr][cc] = dark ? 1 : 0;
                    reserved[rr][cc] = 1;
                }
            }
        };
        placeFinder(0, 0);
        placeFinder(0, size - 7);
        placeFinder(size - 7, 0);

        for (let i = 8; i < size - 8; i++) {
            const val = (i % 2 === 0) ? 1 : 0;
            if (!reserved[6][i]) { grid[6][i] = val; reserved[6][i] = 1; }
            if (!reserved[i][6]) { grid[i][6] = val; reserved[i][6] = 1; }
        }
        grid[size - 8][8] = 1;
        reserved[size - 8][8] = 1;

        const centers = QR_ALIGN_CENTERS[ver] || [];
        for (const r of centers) {
            for (const c of centers) {
                if (reserved[r][c]) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const dark = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
                        grid[r + dr][c + dc] = dark ? 1 : 0;
                        reserved[r + dr][c + dc] = 1;
                    }
                }
            }
        }

        for (let i = 0; i < 9; i++) {
            reserved[8][i] = 1;
            reserved[i][8] = 1;
        }
        for (let i = 0; i < 8; i++) {
            reserved[8][size - 1 - i] = 1;
            reserved[size - 1 - i][8] = 1;
        }

        if (ver >= 7) {
            let vRem = ver << 12;
            for (let i = 17; i >= 12; i--) if ((vRem >> i) & 1) vRem ^= 0x1f25 << (i - 12);
            const verBits = (ver << 12) | vRem;
            for (let i = 0; i < 18; i++) {
                const b = (verBits >> i) & 1;
                const r = Math.floor(i / 3);
                const c = (size - 11) + (i % 3);
                grid[r][c] = b;
                reserved[r][c] = 1;
                grid[c][r] = b;
                reserved[c][r] = 1;
            }
        }

        let bitIdx = 0;
        const totalBits = interleaved.length * 8;
        let dir = -1;
        for (let col = size - 1; col > 0; col -= 2) {
            if (col === 6) col = 5;
            for (let i = 0; i < size; i++) {
                const r = dir === -1 ? (size - 1 - i) : i;
                for (let dc = 0; dc < 2; dc++) {
                    const c = col - dc;
                    if (reserved[r][c]) continue;
                    const bit = bitIdx < totalBits ? ((interleaved[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) : 0;
                    bitIdx++;
                    grid[r][c] = bit;
                }
            }
            dir = -dir;
        }

        const maskCond = (mask, r, c) => (
            mask === 0 ? ((r + c) % 2 === 0)
                : mask === 1 ? (r % 2 === 0)
                : mask === 2 ? (c % 3 === 0)
                : mask === 3 ? ((r + c) % 3 === 0)
                : mask === 4 ? ((Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0)
                : mask === 5 ? (((r * c) % 2) + ((r * c) % 3) === 0)
                : mask === 6 ? ((((r * c) % 2) + ((r * c) % 3)) % 2 === 0)
                : ((((r + c) % 2) + ((r * c) % 3)) % 2 === 0)
        );

        let bestMask = 0;
        let bestPenalty = Infinity;
        for (let mask = 0; mask < 8; mask++) {
            let penalty = 0;
            const valAt = (r, c) => (reserved[r][c] ? grid[r][c] : (maskCond(mask, r, c) ? (grid[r][c] ^ 1) : grid[r][c]));
            for (let r = 0; r < size; r++) {
                let run = 1;
                for (let c = 1; c < size; c++) {
                    if (valAt(r, c) === valAt(r, c - 1)) run++;
                    else { if (run >= 5) penalty += run - 2; run = 1; }
                }
                if (run >= 5) penalty += run - 2;
            }
            for (let c = 0; c < size; c++) {
                let run = 1;
                for (let r = 1; r < size; r++) {
                    if (valAt(r, c) === valAt(r - 1, c)) run++;
                    else { if (run >= 5) penalty += run - 2; run = 1; }
                }
                if (run >= 5) penalty += run - 2;
            }
            if (penalty < bestPenalty) {
                bestPenalty = penalty;
                bestMask = mask;
            }
        }

        const finalGrid = Array.from({ length: size }, (_, r) => {
            const row = new Uint8Array(size);
            for (let c = 0; c < size; c++) {
                row[c] = reserved[r][c] ? grid[r][c] : (maskCond(bestMask, r, c) ? (grid[r][c] ^ 1) : grid[r][c]);
            }
            return row;
        });

        const fmtData = (0b01 << 3) | bestMask;
        let rem = fmtData << 10;
        for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
        const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;
        const bit = (k) => (fmtBits >> k) & 1;

        for (let i = 0; i <= 5; i++) finalGrid[8][i] = bit(14 - i);
        finalGrid[8][7] = bit(8);
        finalGrid[8][8] = bit(7);
        finalGrid[7][8] = bit(6);
        for (let i = 0; i <= 5; i++) finalGrid[i][8] = bit(i);
        for (let i = 0; i < 8; i++) finalGrid[8][size - 1 - i] = bit(i);
        for (let i = 0; i < 7; i++) finalGrid[size - 1 - i][8] = bit(14 - i);

        return finalGrid;
    }

    function buildQrSvgHtml(text) {
        const grid = buildQrMatrix(text);
        const n = grid.length;
        const quiet = 4;
        const total = n + quiet * 2;
        const rects = [];
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (grid[r][c]) rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Payment QR code"><rect width="${total}" height="${total}" fill="white"/><g fill="black">${rects.join("")}</g></svg>`;
    }

    function runQrSelfTest() {
        const K = keys();
        const v7Uri = K.encodeNahPaymentUri({
            recipientAddress: "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
            stationUrl: DEFAULT_STATION_URL,
            memo: "SN (v4.9)"
        });
        if (buildQrMatrix(`https://pay.nahkahmotors.com/#${v7Uri}`).length < 45) {
            throw new Error("QR Version 7+ matrix self-test failed.");
        }
        return true;
    }

    // --- 3. SHARED DOM, QR STAGE, STORAGE, CLIPBOARD & FORMATTER PRIMITIVES ---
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
                svgSlot.innerHTML = buildQrSvgHtml(activePayload);
            } catch (err) {
                svgSlot.innerHTML = `<div style="padding:18px 10px; font-size:11.5px; color:var(--tone-err); font-weight:700;">${esc(err.message || "Could not create QR code")}</div>`;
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

    function shortAddrText(addr) {
        const clean = String(addr ?? "").trim();
        if (!clean) return "";
        return clean.length > 18 ? `${clean.slice(0, 8)}...${clean.slice(-6)}` : clean;
    }

    function shortAddress(addr) {
        return esc(shortAddrText(addr));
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
        return `<a href="https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); font-weight:700;">Satflow ↗</a> or <a href="https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND" target="_blank" rel="noopener noreferrer" style="color:var(--tone-accent); font-weight:700;">UniSat ↗</a>`;
    }

    function buildReceiptProofUrl(stationUrl, transferId) {
        const K = keys();
        const tid = String(transferId || "").trim().toLowerCase();
        if (!K.isHexStr(tid, 32)) return "";
        try {
            return `${K.normalizeStationUrl(stationUrl || activePocketStationUrl, true)}/station/v1/receipt/${tid}`;
        } catch (e) {
            return "";
        }
    }

    function renderReceiptProofAnchorHtml(stationUrl, transferId, onDarkBg = false) {
        const proofUrl = buildReceiptProofUrl(stationUrl, transferId);
        if (!proofUrl) return "";
        if (onDarkBg) {
            return ` • <a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--gold-glint); text-decoration:underline;">Receipt ↗</a>`;
        }
        return `<a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" class="receipt-proof-link" title="Open signed Station receipt">Receipt ↗</a>`;
    }

    function renderReceiptCodeAndProofHtml(tx, stationUrl, sigOk) {
        const matchCode = keys().formatReceiptMatchCode(tx && tx.transfer_id);
        const sigHtml = sigOk
            ? `<span style="color:var(--tone-ok); font-size:11px; font-weight:700;"> ✓</span>`
            : `<span style="color:var(--tone-err); font-weight:700;"> ⚠️</span>`;
        const linkHtml = renderReceiptProofAnchorHtml(stationUrl, tx && tx.transfer_id, false);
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
        if (scrollPolicy === "always") scrollElementIntoViewSmooth(el, "nearest");
    }

    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box notice-error" style="margin:0;">❌ ${esc(msg || "Action failed")}</div>`;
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

    // --- 4. DEEP-LINK QUEUE, CROSS-TAB HANDOFF GUARD & SAVED STATIONS ---
    function getPendingDeepLinkUri() {
        return pendingDeepLinkUri;
    }

    function setPendingDeepLinkUri(uri, deferAutoConsume = false) {
        const next = String(uri || "").trim();
        if (next !== pendingDeepLinkUri) pendingDeepLinkAcked = false;
        pendingDeepLinkUri = next;
        pendingDeepLinkDeferAuto = Boolean(next && deferAutoConsume);
    }

    function notePendingDeepLinkAcked() {
        if (!pendingDeepLinkUri || (unlockedAccount && keys().isSessionUnlocked())) return;
        pendingDeepLinkAcked = true;
        renderPendingDeepLinkNotice(false);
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
        const K = keys();
        let dec;
        try {
            dec = K.decodeNahPaymentUri(pendingDeepLinkUri, activePocketStationUrl, true);
        } catch (e) {
            pendingDeepLinkUri = "";
            pendingDeepLinkAcked = false;
            pendingDeepLinkDeferAuto = false;
            return;
        }
        const amtTxt = dec.amount_nah_big > 0n ? ` for <strong>${K.formatNahInt(dec.amount_nah_big)}</strong>` : "";
        const memoTxt = dec.memo ? ` (<em>${esc(dec.memo)}</em>)` : "";
        const addrFullHtml = `<div style="font-family:var(--font-mono); font-size:11px; font-weight:700; word-break:break-all; margin-top:3px;">${formatAddressHighlight(dec.recipient_address)}</div>`;

        const isRemoteStation = Boolean(!dec.is_local_station && dec.station_url);
        const canSwitchRemote = isRemoteStation && (
            !K.isLoopbackStationUrl(dec.station_url) || K.isLoopbackStationUrl(activePocketStationUrl)
        );
        const remoteStationNote = isRemoteStation
            ? `<div style="margin-top:4px; font-size:11px; color:var(--tone-accent);">🌐 Target Station: <strong>${esc(formatShopChipLabel(dec.station_url))}</strong></div>`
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

        if (unlockedAccount && K.isSessionUnlocked()) {
            setNoticeBox(
                "pocket-status-msg",
                `⚡ <strong>Zap Link Ready:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;"><button type="button" class="zap-inline-btn" data-retry-deeplink="1">⚡ OPEN ZAP &amp; SYNC NOW</button>${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
                false,
                scrollIntoView ? "always" : "none"
            );
            return;
        }

        const crossTabAckHtml = pendingDeepLinkAcked
            ? `<div style="margin-top:6px; padding:6px 9px; background:var(--tone-ok-bg); border:1.5px solid var(--tone-ok); border-radius:9px; font-size:11.5px; font-weight:700; color:var(--tone-ok);">✓ Also loaded in your open unlocked Pocket tab — switch to that tab to zap in 1 tap, or unlock below.</div>`
            : "";

        setNoticeBox(
            "pocket-status-msg",
            `⚡ <strong>Zap / Payment Link Detected:</strong> Pay${amtTxt}${memoTxt}${addrFullHtml}${remoteStationNote}${crossTabAckHtml}<div style="margin-top:4px; font-size:11.5px; color:var(--tone-body);">Unlock or import your daily Pocket below for a 0.1s zap, or copy this <span class="inline-code">bc1p</span> address to send <strong>nahs</strong> directly on the Bitcoin timechain:</div><div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;">${switchStationBtn}${copyAddrBtn}${dismissBtn}</div>`,
            false,
            scrollIntoView ? "always" : "none"
        );
    }

    async function retryPendingDeepLinkNow() {
        const K = keys();
        if (!pendingDeepLinkUri || !unlockedAccount || !K.isSessionUnlocked() || isColdRegisterUnlocked()) {
            renderPendingDeepLinkNotice(true);
            return false;
        }
        pendingDeepLinkDeferAuto = false;
        if (!walletStateSnap) {
            const ok = await refreshPocketState(true);
            if (!ok || !walletStateSnap) return false;
        }
        return maybeConsumePendingDeepLink(true, true);
    }

    function maybeConsumePendingDeepLink(keepPocketHash = true, forceManual = false) {
        const K = keys();
        if (
            !pendingDeepLinkUri ||
            (!forceManual && pendingDeepLinkDeferAuto) ||
            !unlockedAccount ||
            !K.isSessionUnlocked() ||
            !walletStateSnap ||
            isColdRegisterUnlocked() ||
            isPocketActionBusy()
        ) {
            return false;
        }
        const uri = pendingDeepLinkUri;
        pendingDeepLinkUri = "";
        pendingDeepLinkAcked = false;
        pendingDeepLinkDeferAuto = false;
        clearAddressBarDeepLink(keepPocketHash);
        hidePocketNotice();
        window.dispatchEvent(new CustomEvent(EVT_UNLOCK_DEEPLINK, { detail: { uri } }));
        return true;
    }

    function loadSavedShopsFromStorage() {
        const K = keys();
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
        try { norm = keys().normalizeStationUrl(norm, true); } catch (e) {}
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

    // --- 5. STATION TRANSPORT, ZAP BOUNDS, UNIFIED POR GATE & SWITCHER ---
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

    function getValidStationColdAddress(infoObj = pocketStationInfo) {
        const K = keys();
        const coldAddr = getStationColdAddress(infoObj);
        return (K.isValidP2trAddress(coldAddr) && !K.getForbiddenRecipientReason(coldAddr, infoObj)) ? coldAddr : "";
    }

    function hasStationIdentityChanged(prevInfo, nextInfo) {
        if (!prevInfo || !nextInfo) return false;
        const prevPk = String(prevInfo.station_pubkey_hex || "").trim().toLowerCase();
        const prevV = String(prevInfo.vault_address || "").trim().toLowerCase();
        const nextPk = String(nextInfo.station_pubkey_hex || "").trim().toLowerCase();
        const nextV = String(nextInfo.vault_address || "").trim().toLowerCase();
        return Boolean((prevPk && nextPk !== prevPk) || (prevV && nextV !== prevV));
    }

    function getPolicyBound(infoObj, key, fallbackBig) {
        const K = keys();
        const raw = infoObj && infoObj.treasury_policy && infoObj.treasury_policy[key];
        const parsed = K.parseNonNegBigInt(raw, K.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed > 0n) ? parsed : BigInt(fallbackBig);
    }

    function getEffectiveOpenFloor(infoObj = pocketStationInfo) {
        const K = keys();
        const baseFloor = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const effParsed = K.parseNonNegBigInt(infoObj && infoObj.effective_new_pocket_floor_nah, K.MAX_NAH_SUPPLY);
        return (effParsed !== null && effParsed > baseFloor) ? effParsed : baseFloor;
    }

    function getPocketZapFloorBounds(infoObj = pocketStationInfo) {
        const K = keys();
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
        const K = keys();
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
        const K = keys();
        let res;
        try {
            res = await K.requestRawWithTimeout(url, { cache: "no-store", ...options }, timeoutMs);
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
        if (parsed && typeof parsed === "object" && parsed.server_unix_time) updateServerClockOffset(parsed.server_unix_time);
        return parsed;
    }

    async function fetchStationJson(stationUrl, path, timeoutMs = 10000) {
        const norm = keys().normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const rel = path.startsWith("/") ? path : `/${path}`;
        return await requestStationJson(`${norm}${rel}`, { method: "GET", headers: { "Accept": "application/json" } }, timeoutMs);
    }

    async function postStationJson(stationUrl, path, payload, timeoutMs = 12000) {
        const norm = keys().normalizeStationUrl(stationUrl || activePocketStationUrl, true);
        const rel = path.startsWith("/") ? path : `/${path}`;
        return await requestStationJson(`${norm}${rel}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify(payload || {})
        }, timeoutMs);
    }

    async function postSignedPocketAction({ path, action, parts, payload, stationUrl = activePocketStationUrl, stationPubkeyHex = "", expectedAddress = "" }) {
        const K = keys();
        const pkHex = stationPubkeyHex || (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || "";
        const auth = await K.buildSignedStationAuth({
            stationPubkeyHex: pkHex, action, parts, serverTimeOffsetSec: serverClockOffsetSec, expectedAddress
        });
        return await postStationJson(stationUrl, path, { ...payload, ...auth }, K.HTTP_CEREMONY_TIMEOUT_MS);
    }

    function buildSafeBoundSwitchBtn(currentUrl, urlBind, dataAttr, btnLabel) {
        const K = keys();
        if (!urlBind || urlBind.ok || !urlBind.bindUrl) return "";
        if (K.isLoopbackStationUrl(urlBind.bindUrl) && !K.isLoopbackStationUrl(currentUrl)) return "";
        return `<div style="margin-top:6px;"><button type="button" class="zap-inline-btn" ${dataAttr}="${esc(urlBind.bindUrl)}">🔄 ${esc(btnLabel)} (${esc(formatShopChipLabel(urlBind.bindUrl))})</button></div>`;
    }

    // Shared 5-color Station status formatter for Tab 3 (Pocket) and Tab 4 (Shop Register)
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
                color: "var(--tone-err)",
                fixBtnHtml,
                pocketHtml: `<span style="color:var(--tone-err); font-weight:700;">🛡️ Address Mismatch:</span> ${esc(urlBind.reason)}${fixBtnHtml}`,
                posHeadHtml: `🛡️ Address Mismatch: ${esc(urlBind.reason)}`,
                statusKey: `URL:${urlBind.reason}`
            };
        }
        if (!h.proofsOk || h.confirmedDeficit) {
            const alertTxt = h.reason || "Station reserve proof check failed.";
            return {
                color: "var(--tone-err)",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:var(--tone-err); font-weight:700;">🚨 Reserve Alert:</span> ${esc(alertTxt)}`,
                posHeadHtml: `🚨 Reserve Alert: ${esc(alertTxt)}`,
                statusKey: `ALERT:${alertTxt}`
            };
        }
        if (stationInfo && stationInfo.indexer_synced === false) {
            const syncNote = stationInfo.status_note || "Catching up with the latest Bitcoin timechain block";
            return {
                color: "var(--tone-warn)",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:var(--tone-warn); font-weight:700;">⏳ ${esc(syncNote)}</span>`,
                posHeadHtml: `⏳ Register Syncing • ${esc(syncNote)}${esc(privTag)}`,
                statusKey: `SYNC:${syncNote}`
            };
        }
        if (h.explorerOfflineOnly) {
            const offTxt = h.reason || "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
            return {
                color: "var(--tone-warn)",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:var(--tone-warn); font-weight:700;">⏳ ${esc(offTxt)}</span>`,
                posHeadHtml: `⏳ Register Ready • Signed Proof OK (Bitcoin Timechain Check Pending)${esc(privTag)}`,
                statusKey: "EXP_OFFLINE"
            };
        }

        const stCode = String((stationInfo && stationInfo.status) || "HEALTHY").toUpperCase();
        if (stationInfo && (stCode !== "HEALTHY" || stationInfo.workers_healthy === false)) {
            const opNote = String(stationInfo.status_note || h.reason || "Station maintenance notice.").trim();
            return {
                color: "var(--tone-ok)",
                fixBtnHtml: "",
                pocketHtml: `<span style="color:var(--tone-ok); font-weight:700;">✓ 1-for-1 Bitcoin Timechain Vault Verified</span>${esc(privTag)}<div style="color:var(--tone-warn); font-weight:700; margin-top:2px;">⚠️ ${esc(opNote)}</div>`,
                posHeadHtml: `✓ Register Ready • 1-for-1 Verified${esc(privTag)}<div style="color:var(--tone-warn); font-size:11.5px; font-weight:700; margin-top:2px;">⚠️ ${esc(opNote)}</div>`,
                statusKey: `WARN:${privTag}:${opNote}`
            };
        }

        return {
            color: "var(--tone-ok)",
            fixBtnHtml: "",
            pocketHtml: `<span style="color:var(--tone-ok); font-weight:700;">✓ 1-for-1 Bitcoin Timechain Vault Verified</span>${esc(privTag)}`,
            posHeadHtml: `✓ Register Ready • 1-for-1 Verified${esc(privTag)}`,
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

    function resolveStationBindUrl(stationInfo, urlBind) {
        return (urlBind && urlBind.bindUrl) || String((stationInfo && stationInfo.public_url) || "").trim();
    }

    function porVerifyOpts(bindUrl, reqStartMs = Date.now(), expectedLiabilityBig = undefined) {
        return {
            expectedLiabilityBig,
            requireVaultBind: true,
            publicUrl: bindUrl,
            serverTimeOffsetSec: serverClockOffsetSec,
            requestStartedAtMs: reqStartMs
        };
    }

    async function getCachedOrFreshVaultTimechainStatus(vaultAddress, reqLiabBig, forceRefresh = false, nonBlocking = false) {
        const K = keys();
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
                    ? "Live Bitcoin timechain Vault nahs balance verified."
                    : `Verified Bitcoin timechain Vault (${K.formatNahInt(totalBacked)}) is below Pocket balances (${K.formatNahInt(reqLiabBig)}).`);
            return { ...rawTc, totalBackedVaultNah: totalBacked, reachable, coversLiabilities, deficitNah, reason };
        };

        if (!forceRefresh && cached && (now - cached.ts) < VAULT_TIMECHAIN_CACHE_TTL_MS) return evaluate(cached.val);

        if (nonBlocking && cached) {
            if (!cached.refreshInFlight) {
                cached.refreshInFlight = true;
                K.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig).then((fresh) => {
                    K.putBoundedLru(VAULT_TIMECHAIN_CACHE, cleanV, { ts: Date.now(), val: fresh, refreshInFlight: false }, 32);
                }).catch(() => { cached.refreshInFlight = false; });
            }
            return evaluate(cached.val);
        }

        const fresh = await K.verifyIndependentVaultTimechainNah(cleanV, reqLiabBig);
        K.putBoundedLru(VAULT_TIMECHAIN_CACHE, cleanV, { ts: Date.now(), val: fresh, refreshInFlight: false }, 32);
        return evaluate(fresh);
    }

    function buildCombinedReserveHealth(info, urlBind, porCheck, vaultStatus, porMetaOverride = null) {
        const base = keys().synthesizeReserveHealth(info, porMetaOverride || (info && info.por_root), vaultStatus);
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
        const K = keys();
        const infoLiab = K.parseNonNegBigInt(stationInfo && stationInfo.pocket_liabilities_nahs, K.MAX_NAH_SUPPLY);
        const reqLiab = (liabCheck && liabCheck.ok)
            ? liabCheck.totalLiabilitiesNah
            : (infoLiab !== null ? infoLiab : fallbackLiabBig);
        const vaultStatus = await getCachedOrFreshVaultTimechainStatus(
            stationInfo.vault_address,
            reqLiab,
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

    async function fetchAndVerifyStationBundle(stationUrl, forceVaultRefresh = false, requestStartedAtMs = Date.now()) {
        const K = keys();
        const normUrl = K.normalizeStationUrl(stationUrl, true);
        const info = await fetchStationJson(normUrl, "/station/v1/info", 10000);
        if (!info || typeof info !== "object" || !info.vault_address || !info.station_pubkey_hex) {
            throw new Error("That web address did not return a valid nah pay Station response.");
        }

        const urlBind = K.inspectStationUrlBinding(normUrl, info.public_url);
        const rootProof = await K.verifyPorRootDetailed(
            info.por_root,
            info.station_pubkey_hex,
            info.vault_address,
            porVerifyOpts(resolveStationBindUrl(info, urlBind), requestStartedAtMs)
        );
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

    async function verifyPosStateProof({ stationInfo, urlBind, coldAddress, stateSnap, requestStartedAtMs = Date.now(), nonBlockingVaultRefresh = true }) {
        const K = keys();
        const porProof = stateSnap && stateSnap.por_proof;
        const leafCheck = await K.verifyPorLeafProofDetailed(
            porProof,
            coldAddress,
            stationInfo.station_pubkey_hex,
            stationInfo.vault_address,
            porVerifyOpts(resolveStationBindUrl(stationInfo, urlBind), requestStartedAtMs, 0n)
        );
        const { health } = await evaluateVerifiedStationHealth({
            stationInfo,
            urlBind,
            porCheck: leafCheck,
            porMetaOverride: porProof,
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
        const K = keys();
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
        const K = keys();
        const inp = byId("pocket-station-input");
        const subEl = byId("pocket-station-sub");
        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePocketStationUrl, true);
        } catch (err) {
            if (inp && pocketStationInfo) inp.value = activePocketStationUrl;
            if (!pocketStationInfo && subEl) subEl.innerHTML = `<span style="color:var(--tone-err); font-weight:700;">⚠️ ${esc(err.message)}</span>`;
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
        if (subEl) subEl.textContent = `Connecting to ${formatShopChipLabel(normUrl)} & checking live 1-for-1 Bitcoin timechain Vault proof...`;

        const taskPromise = (async () => {
            try {
                const bundle = await withButtonBusy(
                    isBootAuto ? null : "btn-pocket-connect",
                    "CHECKING...",
                    () => fetchAndVerifyStationBundle(normUrl, isManualSwitch, reqStartMs),
                    "SWITCH STATION"
                );
                if (!bundle || mySeq !== pocketConnectSeq) return false;

                if (stationChanged) {
                    dashboardRenderSeq++;
                    window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
                    clearSyncedPocketSnapshot();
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
                if (hadExistingStation && stationChanged) {
                    if (inp) inp.value = prevUrl;
                    renderSavedShopsBar();
                    renderStationTelemetryUi();
                    showPocketNotice(`❌ Could not switch to <strong>${esc(formatShopChipLabel(normUrl))}</strong> (${esc(errTxt)}) — stayed connected to <strong>${esc(formatShopChipLabel(prevUrl))}</strong>.`, true);
                } else {
                    renderStationTelemetryUi();
                    if (subEl) subEl.innerHTML = `<span style="color:var(--tone-err); font-weight:700;">❌ ${esc(errTxt)}</span>`;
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

    // --- 6. TOUCH + COMPUTER-KEY SEED PAD (15M IDLE / 3M BACKGROUND GUARD) & UNLOCK ---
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
        const K = keys();
        if (unlockedAccount && K.isSessionUnlocked()) K.refreshSessionTimeout(() => lockPocketSession(true));
        else if (hasActiveImportSecrets()) touchImportPadActivity();
    }

    function resetPasswordFields() {
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach((id) => { const el = byId(id); if (el) el.type = "password"; });
        ["btn-show-unlock-pwd", "btn-show-import-pwd"].forEach((id) => { const btn = byId(id); if (btn) btn.textContent = "SHOW"; });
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
        if (histEl) histEl.textContent = "No Pocket payments yet on this Station.";
        if (peerAddrInp) { peerAddrInp.value = ""; peerAddrInp.dataset.stationUrl = ""; peerAddrInp.dataset.stationBoundAddr = ""; }
        if (peerNameInp) peerNameInp.value = "";
    }

    function resetUnlockedSessionState() {
        pocketRefreshSeq++;
        clearUnlockedPocketDom();
        window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        unlockedAccount = null;
        isStatelessSession = false;
        clearSyncedPocketSnapshot();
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
        if (keys().hasStoredVault()) { setActivePocketScreen("pocket-unlock-screen"); focusUnlockPasswordOnDesktop(); }
        else setActivePocketScreen("pocket-entry-screen");
        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
    }

    function ensureImportWordlistLoaded() {
        const K = keys();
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
        const K = keys();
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

    function tryCommitCurrentPrefixWord() {
        const K = keys();
        if (!K.isWordlistReady() || currentTouchPrefix.length === 0) return false;
        const matches = K.matchBip39WordsByPrefix(currentTouchPrefix, 10);
        const chosen = matches.length === 1
            ? matches[0]
            : (matches.includes(currentTouchPrefix) ? currentTouchPrefix : "");
        return chosen ? commitImportWord(chosen) : false;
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
            const isActionBtnFocused = tag === "BUTTON" &&
                !activeEl.classList.contains("az-key-btn") &&
                !activeEl.classList.contains("bip39-suggest-btn");

            const K = keys();
            const rawKey = String(e.key || "");
            const lowKey = rawKey.length === 1 ? rawKey.toLowerCase() : "";

            if (lowKey >= "a" && lowKey <= "z") {
                if (K.isWordlistReady() && importWords.length < 24) {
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

            if (rawKey === " ") {
                if (isActionBtnFocused && currentTouchPrefix.length === 0) return;
                e.preventDefault();
                tryCommitCurrentPrefixWord();
                return;
            }

            if (rawKey === "Enter") {
                if (currentTouchPrefix.length > 0) {
                    e.preventDefault();
                    tryCommitCurrentPrefixWord();
                } else if (!isActionBtnFocused && (importWords.length === 12 || importWords.length === 24)) {
                    const pwd1 = byId("pay-import-pwd1");
                    if (pwd1) {
                        e.preventDefault();
                        pwd1.focus();
                    }
                }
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
        delBtn.className = "az-key-btn az-key-del";
        delBtn.textContent = "⌫ DEL";
        delBtn.onclick = () => deleteImportPrefixLetter();
        pad.appendChild(delBtn);
        syncAzPadDeadKeys();
    }

    function syncAzPadDeadKeys() {
        const K = keys();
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
        unBtn.style.margin = "auto";
        unBtn.textContent = `🔒 ${importWords.length} words hidden — Tap to view`;
        unBtn.onclick = () => { importChipsMasked = false; touchImportPadActivity(); renderImportChips(); };
        box.appendChild(unBtn);
    }

    function renderImportChips() {
        const K = keys();
        const box = byId("pay-import-chips");
        const cntEl = byId("pay-import-counter");
        const len = importWords.length;
        const target = len <= 12 ? 12 : 24;
        const mySeq = ++importCheckSeq;

        if (cntEl) { cntEl.textContent = `${len} / ${target} WORDS SELECTED`; cntEl.style.color = "var(--tone-accent)"; }
        if (len === 12 || len === 24) {
            const snap = importWords.slice();
            K.validateMnemonic(snap).then((ok) => {
                snap.fill("");
                if (mySeq !== importCheckSeq || !cntEl) return;
                cntEl.textContent = ok
                    ? `✓ ${len} / ${len} SEED WORDS VERIFIED`
                    : `⚠️ ${len} / ${len} SEED WORDS — TYPO OR WRONG ORDER`;
                cntEl.style.color = ok ? "var(--tone-ok)" : "var(--tone-err)";
            }).catch(() => { snap.fill(""); });
        }

        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span style="color:var(--tone-dark-muted); font-size:11px; text-align:center; width:100%;">Tap letters below (or type A–Z + Space on a computer keyboard) to add each seed word...</span>`;
            return;
        }
        if (importChipsMasked) { maskImportChips(); return; }
        box.innerHTML = importWords.map((w, idx) => `<span class="seed-word-chip"><span style="color:var(--tone-dark-muted); font-size:9.5px;">#${idx + 1}</span>${esc(w)}</span>`).join("");
    }

    function renderImportSuggestions() {
        const K = keys();
        const strip = byId("pay-import-suggestions");
        syncAzPadDeadKeys();
        if (!strip) return;
        if (!K.isWordlistReady()) {
            if (importDictLoadError) {
                strip.innerHTML = `<span style="color:var(--tone-err); font-size:11px; font-weight:700;">⚠️ Word list failed to load</span> <button type="button" id="btn-retry-import-dict" class="zap-mini-btn">↻ RETRY</button>`;
                const retryBtn = byId("btn-retry-import-dict");
                if (retryBtn) retryBtn.onclick = () => ensureImportWordlistLoaded();
            } else {
                strip.innerHTML = `<span style="color:var(--tone-warn); font-size:11px; font-weight:700;">⏳ Loading verified Bitcoin word list...</span>`;
            }
            return;
        }
        if (importWords.length >= 24) { strip.innerHTML = `<span style="color:var(--tone-ok); font-size:11px; font-weight:700;">✓ 24 words selected — create your Pocket password below.</span>`; return; }
        if (!currentTouchPrefix) { strip.innerHTML = `<span style="color:var(--tone-muted); font-size:11px;">Tap or type 1–4 letters to see matching seed words...</span>`; return; }
        const matches = K.matchBip39WordsByPrefix(currentTouchPrefix, 10);
        if (matches.length === 0) { strip.innerHTML = `<span style="color:var(--tone-err); font-size:11px;">No Bitcoin seed word starts with "${esc(currentTouchPrefix.toUpperCase())}"</span>`; return; }

        strip.innerHTML = "";
        const lbl = document.createElement("span");
        lbl.style.cssText = "font-family:var(--font-mono); font-size:10.5px; font-weight:700; color:var(--tone-accent); margin-right:3px;";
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
        const ev = keys().evaluatePasswordStrength(p1);
        const toneColor = ev.tone === "ok" ? "var(--tone-ok)" : (ev.tone === "warn" ? "var(--tone-warn)" : "var(--tone-err)");
        const matchHtml = p2.length > 0
            ? (p1 === p2 ? ` <span style="color:var(--tone-ok);">• ✓ Passwords match</span>` : ` <span style="color:var(--tone-err);">• ⏳ Confirm password does not match yet</span>`)
            : "";
        meterEl.innerHTML = `<span style="color:${toneColor};">${esc(ev.label)}:</span> <span style="color:var(--tone-body);">${esc(ev.hint)}</span>${matchHtml}`;
    }

    function wipeAllPocketLocalData() {
        const K = keys();
        K.wipeStoredVaultAndSession();
        K.clearSessionOutpointsSpent();
        writeStorageStr(SAVED_PEERS_KEY, "");
        writeStorageStr(SAVED_SHOPS_KEY, "");
        writeStorageStr(POCKET_STATION_KEY, "");
        savedZapPeers = [];
        savedShops = [DEFAULT_STATION_URL];
        renderSavedShopsBar();
        renderZapCircleList();
    }

    async function activateUnlockedPocketSession(account, statelessMode, storageBlockedNotice = false) {
        clearUnlockedPocketDom();
        unlockedAccount = account;
        isStatelessSession = Boolean(statelessMode);
        clearSyncedPocketSnapshot();

        keys().refreshSessionTimeout(() => lockPocketSession(true));
        clearSensitiveInputs();
        setActivePocketScreen("pocket-vault-panel");

        const badge = byId("pocket-storage-badge");
        if (badge) {
            badge.textContent = isStatelessSession
                ? "🔥 TEMPORARY SESSION (CLEARS ON LOCK OR TAB CLOSE)"
                : "🔒 SAVED PASSWORD-LOCKED POCKET (AUTO-LOCKS WHEN IDLE)";
            badge.style.color = isStatelessSession ? "var(--tone-err)" : "var(--tone-ok)";
        }

        const addrEl = byId("pocket-addr-display");
        if (addrEl) addrEl.innerHTML = formatAddressHighlight(account.address);
        renderZapCircleList();

        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
        else if (storageBlockedNotice) showPocketNotice("⚠️ Browser storage is blocked (Private Browsing detected). Your Pocket is open in Temporary Session mode for this tab.", false);
        else hidePocketNotice();

        if (!pocketStationInfo) await connectPocketStation(activePocketStationUrl, true, false);
        else {
            await refreshPocketState(false);
            refreshZapBoard(false).catch(() => {});
        }
    }

    async function handleFinalizeImport() {
        const K = keys();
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
                const account = await keys().unlockStoredTaprootWallet(pwd);
                if (pwdEl) pwdEl.value = "";
                await activateUnlockedPocketSession(account, false, false);
            } catch (err) {
                if (pwdEl) pwdEl.value = "";
                if (err && err.vaultWiped) { wipeAllPocketLocalData(); showPocketEntryOrUnlockScreen(); }
                else if (pwdEl) pwdEl.focus();
                showPocketNotice("❌ " + esc((err && err.message) || "Wrong password"), true);
            }
        }, "🔓 UNLOCK POCKET");
    }

    function lockPocketSession(isAutoTimeout = false) {
        const wasStateless = Boolean(unlockedAccount && isStatelessSession);
        if (!isAutoTimeout && wasStateless && !confirm("You are in Temporary Session mode. Locking clears this Pocket from this tab. Continue?")) {
            return;
        }
        const K = keys();
        K.lockSessionRamKey();
        if (wasStateless) K.clearSessionOutpointsSpent();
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
        if (!confirm("Remove this saved daily Pocket (and saved Zap Circle) from your browser? Make sure you have your 12 paper backup words saved first.")) return;
        resetUnlockedSessionState();
        wipeAllPocketLocalData();
        renderStationTelemetryUi();
        showPocketEntryOrUnlockScreen();
        clearTransientPocketNotice();
    }

    // --- 7. POCKET STATE SYNC, SINGLE-PASS POR CHECK, COOLDOWNS & RECEIPTS ---
    function getUnlockedAccount() { return unlockedAccount; }
    function isUnlockedFor(addr) { return Boolean(unlockedAccount && keys().isSessionUnlocked() && unlockedAccount.address === String(addr || "").toLowerCase()); }
    function isPocketActionBusy() { return pocketActionBusyCount > 0; }

    async function withPocketActionBusy(asyncFn) {
        pocketActionBusyCount++;
        try { return await asyncFn(); } finally { pocketActionBusyCount = Math.max(0, pocketActionBusyCount - 1); }
    }

    function getWalletStateSnap() { return walletStateSnap; }
    function getLastPocketSyncAt() { return lastPocketSyncAt; }

    function getPocketBalanceBig(snapOverride = walletStateSnap) {
        return keys().nahBig(
            (snapOverride && snapOverride.pocket_sync && snapOverride.pocket_sync.pocket_nahs) ??
            (snapOverride && snapOverride.pocket_bounds && snapOverride.pocket_bounds.pocket_nahs) ?? 0
        );
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const K = keys();
        const qBal = K.parseNonNegBigInt(quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs, K.MAX_NAH_SUPPLY);
        return qBal !== null ? qBal : getPocketBalanceBig();
    }

    function checkPocketDebitFeasibility(curBalBig, totalDebitBig, infoObj = pocketStationInfo, debitLabel = "total deducted") {
        const K = keys();
        const minFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        if (curBalBig < totalDebitBig) {
            return {
                ok: false, enough: false, floorOk: true, minFloorBig,
                balWarnHtml: `<div style="color:var(--tone-err); margin-top:4px;">⚠️ Not enough nahs in your Pocket — need <strong>${K.formatNahInt(totalDebitBig - curBalBig)}</strong> more to cover ${esc(debitLabel)} (${K.formatNahInt(curBalBig)} available).</div>`,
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
                : `<div style="color:var(--tone-err); margin-top:4px;">⚠️ Remaining Pocket balance (${K.formatNahInt(remBig)}) cannot sit between 1 and ${K.formatNahInt(minFloorBig - 1n)} — keep at least <strong>${K.formatNahInt(minFloorBig)}</strong> or sweep your full balance.</div>`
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
        const K = keys();
        const wid = String(withdrawalId || "").trim().toLowerCase();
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
                showPocketNotice("⚠️ " + esc((err && err.message) || "Could not cancel prepared withdrawal lock"), true);
            }
            await refreshPocketState(false);
            window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
        });
        return ok;
    }

    async function fetchPocketTimechainCoins(forceTipRefresh = false) {
        const K = keys();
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

            const ascFee = rawFee.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats));
            const maxMulti = K.MAX_USER_SAT_INPUTS_PER_WITHDRAW;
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

                if (!isExplorerBacked || stNahSet.size > 0) {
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
        const K = keys();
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
        const shouldRefreshInfo = Boolean(isManual || (reqStartMs - lastStationInfoVerifiedAt) >= INFO_POR_REFRESH_TTL_MS);

        try {
            const [stSnap, freshInfo] = await Promise.all([
                fetchStationJson(myStUrl, `/station/v1/state/${encodeURIComponent(myAddr)}`, 10000),
                shouldRefreshInfo ? fetchStationJson(myStUrl, "/station/v1/info", 10000).catch(() => null) : Promise.resolve(null)
            ]);
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            let infoRootCheck = null;
            if (freshInfo && typeof freshInfo === "object" && freshInfo.vault_address && freshInfo.station_pubkey_hex) {
                if (hasStationIdentityChanged(pocketStationInfo, freshInfo)) {
                    walletProofStatus = { ok: false, equivocation: true, reason: "Station changed its signing key or Bitcoin timechain Vault address while your Pocket was open." };
                    pocketStationHealth = { proofsOk: false, equivocation: true, confirmedDeficit: false, explorerOfflineOnly: false, reserveHealthy: false, reason: walletProofStatus.reason };
                    renderStationTelemetryUi();
                    await renderPocketDashboardUi();
                    showPocketNotice(`🚨 <strong>Security Alert:</strong> ${esc(walletProofStatus.reason)}`, true);
                    return false;
                }

                const freshBind = K.inspectStationUrlBinding(myStUrl, freshInfo.public_url);
                if (!isSameSignedPorRootEnvelope(freshInfo.por_root, stSnap && stSnap.por_proof)) {
                    infoRootCheck = await K.verifyPorRootDetailed(
                        freshInfo.por_root,
                        freshInfo.station_pubkey_hex,
                        freshInfo.vault_address,
                        porVerifyOpts(resolveStationBindUrl(freshInfo, freshBind), reqStartMs)
                    );
                }
                pocketStationInfo = freshInfo;
                pocketUrlBinding = freshBind;
                lastStationInfoVerifiedAt = Date.now();
            }

            const expBalBig = getPocketBalanceBig(stSnap);
            const leafProof = await K.verifyPorLeafProofDetailed(
                stSnap && stSnap.por_proof,
                myAddr,
                pocketStationInfo.station_pubkey_hex,
                pocketStationInfo.vault_address,
                porVerifyOpts(resolveStationBindUrl(pocketStationInfo, pocketUrlBinding), reqStartMs, expBalBig)
            );

            const combinedProof = (infoRootCheck && !infoRootCheck.ok) ? infoRootCheck : leafProof;
            const { vaultStatus: vaultTc, health } = await evaluateVerifiedStationHealth({
                stationInfo: pocketStationInfo,
                urlBind: pocketUrlBinding,
                porCheck: combinedProof,
                liabCheck: leafProof,
                fallbackLiabBig: expBalBig,
                porMetaOverride: (stSnap && stSnap.por_proof) || pocketStationInfo.por_root,
                forceVaultRefresh: Boolean(isManual),
                nonBlockingVaultRefresh: !isManual
            });
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr) || myStUrl !== activePocketStationUrl) return false;

            walletStateSnap = stSnap;
            walletProofStatus = combinedProof;
            lastPocketSyncAt = Date.now();
            pocketStationHealth = { ...health, vaultTimechain: vaultTc };

            if (stSnap && Array.isArray(stSnap.recent_transfers)) harvestPeersFromTransfers(stSnap.recent_transfers, myAddr);

            renderStationTelemetryUi();
            await renderPocketDashboardUi();

            if (isManual && !pendingDeepLinkUri) hidePocketNotice();
            if (pendingDeepLinkUri && !maybeConsumePendingDeepLink()) renderPendingDeepLinkNotice(false);
            return true;
        } catch (err) {
            if (mySeq !== pocketRefreshSeq || !isUnlockedFor(myAddr)) return false;
            if (isManual) showPocketNotice("❌ " + esc((err && err.message) || "Could not sync Pocket balance"), true);
            else if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
            await renderPocketDashboardUi();
            return false;
        }
    }

    async function renderPocketDashboardUi() {
        const K = keys();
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
            if (!walletStateSnap) { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = navigator.onLine === false ? "⚠️ CONNECTION LOST" : "🛡️ 1-FOR-1 PROOF: SYNCING..."; }
            else if (gate.severeAlert || !gate.urlOk) { badgeEl.className = "pill-badge pill-orange"; badgeEl.textContent = "🚨 RESERVE PROOF ALERT"; }
            else if (gate.reserveHealthy) { badgeEl.className = "pill-badge pill-green"; badgeEl.textContent = "✓ 1-FOR-1 BITCOIN TIMECHAIN VERIFIED"; }
            else if (pocketStationInfo && pocketStationInfo.indexer_synced === false) { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = "⏳ STATION SYNCING TIMECHAIN"; }
            else { badgeEl.className = "pill-badge pill-amber"; badgeEl.textContent = "⏳ PROOF SIGNED • RETRYING TIMECHAIN"; }
        }

        if (porBox && pocketStationInfo) {
            const newestPor = getNewestVerifiedPorMeta();
            const totLiab = K.nahBig((newestPor && newestPor.por_total_liabilities_nah) ?? pocketStationInfo.pocket_liabilities_nahs);
            const porSeq = (newestPor && newestPor.por_seq) || 1;
            const vAddr = pocketStationInfo.vault_address;

            let timechainVaultLine = `<strong style="color:var(--tone-dark-warn);">Bitcoin timechain check pending</strong>`;
            if (vTc && vTc.reachable) {
                const totV = vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n;
                const memV = vTc.mempoolVaultNah ?? 0n;
                timechainVaultLine = memV > 0n
                    ? `<strong style="color:var(--tone-dark-cyan);">${K.formatNahInt(totV)}</strong> verified on Bitcoin timechain (${K.formatNahInt(vTc.confirmedVaultNah)} 3+ blocks + ${K.formatNahInt(memV)} Vault change confirming)`
                    : `<strong style="color:var(--tone-dark-cyan);">${K.formatNahInt(vTc.confirmedVaultNah)}</strong> confirmed on Bitcoin timechain`;
            }

            porBox.innerHTML = `
                <div style="color:var(--gold-orange); font-weight:700; margin-bottom:3px;">🛡️ Live 1-for-1 Reserve Proof #${esc(porSeq)}</div>
                <div>• Your Verified Balance: <strong style="color:var(--tone-dark-cyan);">${K.formatNahInt(balBig)}</strong></div>
                <div>• Total Owed to All Pockets: <strong>${K.formatNahInt(totLiab)}</strong></div>
                <div>• Bitcoin Timechain Vault: ${timechainVaultLine}</div>
                <div style="margin-top:4px; word-break:break-all;">
                    • Vault Address: <a href="https://mempool.space/address/${esc(vAddr)}" target="_blank" rel="noopener noreferrer" style="color:var(--gold-glint); text-decoration:underline;">${shortAddress(vAddr)} ↗</a>
                </div>
                <div style="margin-top:3px; color:${gate.severeAlert ? "var(--tone-dark-err)" : "var(--tone-dark-ok)"}; font-weight:700;">
                    ${esc(gate.reason || h.reason || "1-for-1 backed on the Bitcoin timechain")}
                </div>
            `;
        }

        if (subEl) {
            if (isColdRegisterUnlocked()) {
                subEl.innerHTML = `<span style="color:var(--gold-glint);">❄️ Station Cold Register Address — open 🏪 MERCHANT for live Shop Register.</span>`;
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
            const deps = (walletStateSnap && Array.isArray(walletStateSnap.pending_deposits)) ? walletStateSnap.pending_deposits : [];
            const wds = (walletStateSnap && Array.isArray(walletStateSnap.pending_withdrawals)) ? walletStateSnap.pending_withdrawals : [];
            if (deps.length === 0 && wds.length === 0) {
                pendBox.style.display = "none"; pendBox.innerHTML = "";
            } else {
                const cards = deps.map((d) => `
                    <div class="pending-card pending-topup flex-between">
                        <div>
                            <strong style="color:var(--tone-ok);">📥 Top-Up Confirming (+${K.formatNahInt(d.amount_nah)})</strong>
                            <div style="font-size:10.5px; color:var(--tone-ok);">Credits automatically after 3 Bitcoin timechain confirmations.</div>
                        </div>
                        <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn" style="text-decoration:none;">Tx ↗</a>
                    </div>
                `);
                const cd = getLivePocketCooldowns();
                for (const w of wds) {
                    if (w.status === "PREPARED") {
                        const remLbl = cd.prepExpiresInSec > 0 ? `${cd.prepExpiresInSec}s left` : "expiring...";
                        cards.push(`
                            <div class="pending-card pending-lock flex-between">
                                <div>
                                    <strong style="color:var(--tone-err);">⏳ Prepared Withdrawal Lock (-${K.formatNahInt(w.amount_nah)} • ${esc(remLbl)})</strong>
                                    <div style="font-size:10.5px; color:var(--tone-err);">Finish confirming in Withdraw or cancel to release your fee coin.</div>
                                </div>
                                <button type="button" class="zap-mini-btn" data-cancel-prep-wid="${esc(w.withdrawal_id)}" style="color:var(--tone-err); border-color:var(--tone-err-border);">✕ CANCEL</button>
                            </div>
                        `);
                    } else {
                        cards.push(`
                            <div class="pending-card flex-between">
                                <div>
                                    <strong style="color:var(--tone-warn);">📤 Bitcoin Timechain Withdrawal Confirming (-${K.formatNahInt(w.amount_nah)})</strong>
                                    <div style="font-size:10.5px; color:var(--tone-body);">To ${shortAddress(w.recipient_address)} • Confirming (3 blocks)</div>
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
            if (!txs.length || !pocketStationInfo) { histEl.textContent = "No Pocket payments recorded yet on this Station."; return; }
            const stPkHex = pocketStationInfo.station_pubkey_hex;
            const rows = [];
            for (const tx of txs.slice(0, 16)) {
                const sigOk = await K.verifyPaymentReceipt(tx, stPkHex);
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
                let color = isSent ? "var(--tone-warn)" : "var(--tone-ok)";
                let actionDesc;

                if (isDep) actionDesc = "📥 Bitcoin Timechain Top-Up Credited";
                else if (isIncomingOnChainWd) { sign = "💎 "; color = "var(--tone-accent)"; actionDesc = `⛓️ Bitcoin Timechain Payout from ${peerDisplay} (to your bc1p wallet)`; }
                else if (isWd) actionDesc = `📤 Bitcoin Timechain Payout to ${String(peerAddr || "").toLowerCase() === myAddr ? "Self" : peerDisplay}`;
                else if (isSent) actionDesc = `⚡ Zapped ${peerDisplay}`;
                else actionDesc = `⚡ Received from ${peerDisplay}`;

                const feeBig = K.nahBig(tx.operator_fee_nah ?? 0);
                const feeNote = (isSent && feeBig > 0n) ? ` • Fee: ${K.formatNahInt(feeBig)}` : "";

                rows.push(`
                    <div class="receipt-row flex-between">
                        <div style="min-width:0; flex:1;">
                            <strong style="font-family:var(--font-mono); color:${color};">${sign}${K.formatNahInt(tx.amount_nah)}</strong>
                            ${renderReceiptCodeAndProofHtml(tx, myStUrl, sigOk)}
                            <div style="font-size:11px; color:var(--tone-body); margin-top:2px;">${actionDesc}${esc(feeNote)}</div>
                        </div>
                        <span style="font-size:10.5px; color:var(--tone-muted); white-space:nowrap;">${esc(formatLocalTime(tx.created_at))}</span>
                    </div>
                `);
            }
            if (myRenderSeq === dashboardRenderSeq && isUnlockedFor(myAddr)) histEl.innerHTML = rows.join("");
        }
    }

    // --- 8. ZAP CIRCLE (SAVED + RECENT) & ACTIVE STATION POCKETS BOARD ---
    function loadSavedZapPeersFromStorage() {
        const K = keys();
        const out = [];
        for (const p of readStorageJsonArray(SAVED_PEERS_KEY)) {
            if (!p || typeof p !== "object") continue;
            const addr = String(p.address || "").trim().toLowerCase();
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

    function findSavedPeer(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        return savedZapPeers.find((p) => p.address === clean) || null;
    }

    function findSavedPeerHandle(addr) {
        const p = findSavedPeer(addr);
        return (p && p.handle) ? p.handle : "";
    }

    function harvestPeersFromTransfers(txList, myAddr) {
        const K = keys();
        const coldAddr = getStationColdAddress(pocketStationInfo);
        let changed = false;
        for (const tx of (txList || [])) {
            if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
            const s = String(tx.sender_address || "").toLowerCase();
            const r = String(tx.recipient_address || "").toLowerCase();
            const peer = s === myAddr ? r : (r === myAddr ? s : "");
            if (!peer || peer === myAddr || peer === coldAddr || !K.isValidP2trAddress(peer)) continue;
            if (K.getForbiddenRecipientReason(peer, pocketStationInfo)) continue;
            if (!savedZapPeers.some((x) => x.address === peer) && savedZapPeers.length < 32) {
                savedZapPeers.push({ address: peer, handle: "", stationUrl: "" });
                changed = true;
            }
        }
        if (changed) saveZapPeersToStorage();
    }

    function handleAddZapPeerForm() {
        const K = keys();
        touchActivity();
        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        if (!addrInp) return;

        let cleanAddr = "";
        let stUrl = String(addrInp.dataset.stationUrl || "").trim();
        let memoName = "";
        try {
            const parsed = K.tryParseNahInput(addrInp.value, activePocketStationUrl, true);
            cleanAddr = parsed.address;
            if (parsed.isUri && parsed.decoded) { stUrl = parsed.decoded.station_url || stUrl; memoName = parsed.decoded.memo || ""; }
        } catch (err) { showPocketNotice("⚠️ " + esc(err.message), true, true); return; }

        const addrErr = K.explainInvalidRecipientAddress(cleanAddr, pocketStationInfo);
        if (addrErr) { showPocketNotice("⚠️ " + esc(addrErr), true, true); return; }
        if (unlockedAccount && cleanAddr === unlockedAccount.address) { showPocketNotice("⚠️ That is your own Pocket bc1p address.", true, true); return; }

        const handle = K.truncateUtf8Str((nameInp && nameInp.value) || memoName || "", 28);
        const normSt = K.normalizeOptionalStationUrl(stUrl, true);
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

    function renderZapPeerRowHtml(titleHtml, subHtml, actionsHtml) {
        return `<div class="zap-peer-row"><div class="zap-peer-meta"><div class="zap-peer-handle">${titleHtml}</div>${subHtml ? `<div class="zap-peer-addr">${subHtml}</div>` : ""}</div><div class="zap-peer-actions">${actionsHtml}</div></div>`;
    }

    function renderZapCircleList() {
        const K = keys();
        const el = byId("pocket-zap-circle-list");
        if (!el) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const visible = savedZapPeers.filter((p) => p.address !== myAddr);
        if (visible.length === 0) { el.textContent = "People you zap or save appear here for 1-tap zapping."; return; }
        el.innerHTML = visible.slice(0, 14).map((p) => {
            const title = p.handle ? esc(p.handle) : shortAddress(p.address);
            const sub = p.handle ? shortAddress(p.address) : "";
            const zapUri = K.encodeNahPaymentUri({ recipientAddress: p.address, stationUrl: p.stationUrl || activePocketStationUrl, memo: p.handle || "" });
            const actions = `
                <button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP</button>
                <button type="button" class="zap-mini-btn" data-name-peer="${esc(p.address)}" title="Edit nickname">🏷️</button>
                <button type="button" class="zap-mini-btn" data-remove-peer="${esc(p.address)}" title="Remove" style="color:var(--tone-err); border-color:var(--tone-err-border);">✕</button>
            `;
            return renderZapPeerRowHtml(title, sub, actions);
        }).join("");
    }

    async function refreshZapBoard(isManual = false) {
        const K = keys();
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
                if (String(tx.recipient_address || "").toLowerCase() !== coldAddr) continue;
                const sender = String(tx.sender_address || "").toLowerCase();
                if (!sender || sender === coldAddr || seen.has(sender) || !K.isValidP2trAddress(sender)) continue;
                if (K.getForbiddenRecipientReason(sender, pocketStationInfo)) continue;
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
                const label = isMe ? `${savedName ? esc(savedName) + " " : ""}<span style="color:var(--tone-ok);">(YOU)</span>` : (savedName ? esc(savedName) : shortAddress(m.address));
                const subAddr = (isMe || savedName) ? `${shortAddress(m.address)} • ` : "";
                const zapUri = K.encodeNahPaymentUri({ recipientAddress: m.address, stationUrl: stUrl, memo: savedName || "" });
                const actions = isMe
                    ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(m.address)}">📋 COPY</button>`
                    : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP</button><button type="button" class="zap-mini-btn" data-name-peer="${esc(m.address)}" title="Save to Zap Circle">🏷️</button>`;

                return renderZapPeerRowHtml(label, `${subAddr}Checked in ${esc(formatLocalTime(m.lastSeen))}`, actions);
            }).join("");
        } catch (err) {
            if (mySeq === boardRefreshSeq) el.textContent = "Could not load Station check-in board right now.";
        }
    }

    async function prepareBoardCheckInUri() {
        const K = keys();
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

    const pocketApi = {
        DEFAULT_STATION_URL, POCKET_STATION_KEY, POS_STATION_KEY, HIGH_MINER_FEE_WARN_SATS,
        EVT_TEARDOWN_DRAWERS, EVT_UNLOCK_DEEPLINK, EVT_WITHDRAW_LOCK_CLEARED,
        byId, esc, runQrSelfTest, renderQrModeStage,
        initTactilePressEngine, bindEnterKey, scrollElementIntoViewSmooth,
        readStorageStr, writeStorageStr, canPersistPosStation, copyTextWithFeedback,
        formatInputDigitsAsNah, formatAddressHighlight, shortAddrText, shortAddress, formatLocalTime,
        formatFeeRatePlain, formatShopChipLabel, buildAcquireNahLinksHtml,
        renderReceiptProofAnchorHtml, renderReceiptCodeAndProofHtml, setNoticeBox, renderErrorNoticeHtml,
        showPocketNotice, hidePocketNotice, withButtonBusy,
        getPendingDeepLinkUri, setPendingDeepLinkUri, notePendingDeepLinkAcked, clearAddressBarDeepLink,
        renderPendingDeepLinkNotice, retryPendingDeepLinkNow, maybeConsumePendingDeepLink,
        loadSavedShopsFromStorage, renderSavedShopsBar, removeSavedShop,
        getActivePocketStationUrl, setActivePocketStationUrl, getPocketStationInfo,
        getPocketStationGate, getStationColdAddress, getValidStationColdAddress, hasStationIdentityChanged,
        getPolicyBound, getEffectiveOpenFloor, getPocketZapFloorBounds,
        isSponsoredWithdrawReadyOnStation, isTimechainRailPreference, serverTsToLocalMs,
        buildSafeBoundSwitchBtn, describeStationStatus,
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
