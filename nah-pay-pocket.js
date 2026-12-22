// ============================================================================
// NAH-PAY-POCKET.JS (v3.6): LAYER 2 UI/QR TOOLKIT, STATION VERIFIER & POCKET
// Design Philosophy: Pure Whole-Number nah • Fail-Closed PoR • Strict 1-Way DAG
// Load Order: keys (1A) -> core (1B) -> nah-pay-pocket.js (2) -> app (3)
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

    const EVT_TEARDOWN_DRAWERS = "nah:teardown-drawers";
    const EVT_UNLOCK_DEEPLINK = "nah:unlock-deeplink";
    const EVT_WITHDRAW_LOCK_CLEARED = "nah:withdraw-lock-cleared";

    const MAX_SAVED_SHOPS = 5;
    const MAX_SAVED_ZAP_PEERS = 24;
    const VAULT_CACHE_TTL_MS = 15000;
    const VAULT_TRANSIENT_CACHE_TTL_MS = 4000;
    const ZAP_BOARD_TTL_MS = 15000;
    const EXPIRED_PREP_RESYNC_THROTTLE_MS = 6500;
    const HIGH_MINER_FEE_WARN_SATS = 5000;

    const TACTILE_SELECTOR = [
        ".tab-btn", ".btn-primary", ".btn-orange", ".btn-dark", ".btn-green",
        ".btn-coral", ".btn-cream", ".btn-zap", ".az-key-btn",
        ".bip39-suggest-btn", ".zap-chip", ".zap-inline-btn", ".zap-mini-btn"
    ].join(", ");

    // --- POCKET & STATION STATE ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketInfoPorCheck = null;
    let pocketUrlBinding = null;
    let pocketVaultStatus = null;
    let pocketServerOffsetSec = 0;
    let sessionSavedShops = [DEFAULT_STATION_URL];
    let savedZapPeers = [];          // [{ address, handle, stationUrl, addedAt }]

    let unlockedAccount = null;      // { address, internalPubkeyHex, outputPubkeyHex }
    let isStatelessSession = false;
    let walletStateSnap = null;
    let lastPorCheck = null;
    let pendingDeepLinkUri = "";
    let lastPocketSyncAt = 0;
    let pocketActionBusyCount = 0;
    let expiredPrepRefreshInFlight = false;
    let lastExpiredPrepPollAt = 0;

    // Community Zap Board Cache
    let zapBoardSeq = 0;
    let zapBoardCache = { stationUrl: "", coldAddr: "", ts: 0, peers: [] };

    // Zero-Keyboard A-Z Import State
    let importWords = [];
    let touchPrefix = "";
    let importChipsMasked = false;
    let importValidateSeq = 0;

    // Async Sequence Guards & Cached Timechain Vault Lookups
    let stationConnectSeq = 0;
    let pocketSyncSeq = 0;
    const VAULT_STATUS_CACHE = new Map();

    // --- 1. CORE ACCESSORS, STORAGE, DOM HELPERS, TACTILE ENGINE & EVENTS ---
    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core Taproot module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function esc(v) {
        return core().escapeHtml(v);
    }

    function readStorageStr(key) {
        try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
    }

    function writeStorageStr(key, val) {
        try { localStorage.setItem(key, String(val)); return true; } catch (e) { return false; }
    }

    function readStorageJson(key) {
        const raw = readStorageStr(key);
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (e) { return null; }
    }

    function writeStorageJson(key, val) {
        return writeStorageStr(key, JSON.stringify(val));
    }

    function removeStorageKeys(...keys) {
        for (const k of keys) {
            try { localStorage.removeItem(k); } catch (e) {}
        }
    }

    function emitPocketEvent(name, detail = null) {
        try {
            window.dispatchEvent(new CustomEvent(name, { detail }));
        } catch (e) {}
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
            try { el.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch (e) {}
        }, 45);
    }

    async function withButtonBusy(btnOrId, busyLabel, fn, restoreLabel = "") {
        const btn = typeof btnOrId === "string" ? byId(btnOrId) : btnOrId;
        if (btn && btn.disabled) return undefined;
        const prevText = btn ? (restoreLabel || btn.textContent) : "";
        if (btn) {
            btn.disabled = true;
            if (busyLabel) btn.textContent = busyLabel;
        }
        try {
            return await fn(btn);
        } finally {
            if (btn) {
                btn.disabled = false;
                if (prevText) btn.textContent = prevText;
            }
        }
    }

    function setNoticeBox(boxOrId, htmlMsg = "", isError = false, scrollMode = "none") {
        const box = typeof boxOrId === "string" ? byId(boxOrId) : boxOrId;
        if (!box) return;
        if (!htmlMsg) {
            box.classList.remove("notice-error");
            box.style.display = "none";
            box.innerHTML = "";
            return;
        }
        box.classList.toggle("notice-error", Boolean(isError));
        box.style.display = "block";
        box.innerHTML = htmlMsg;
        if (scrollMode === "always") {
            scrollElementIntoViewSmooth(box);
        } else if (scrollMode === "ifOffscreen") {
            try {
                const rect = box.getBoundingClientRect();
                const vh = window.innerHeight || document.documentElement.clientHeight || 800;
                if (rect.top < 0 || rect.top > (vh - 40)) scrollElementIntoViewSmooth(box);
            } catch (e) {}
        }
    }

    function initTactilePressEngine() {
        let activeEl = null;
        let pressStartMs = 0;
        let releaseTimer = null;

        const releaseActive = () => {
            if (!activeEl) return;
            const elToClear = activeEl;
            const elapsed = Date.now() - pressStartMs;
            activeEl = null;
            if (releaseTimer) clearTimeout(releaseTimer);
            releaseTimer = setTimeout(() => {
                elToClear.classList.remove("is-pressed");
            }, Math.max(0, 85 - elapsed));
        };

        document.addEventListener("pointerdown", (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            if (!e.target || typeof e.target.closest !== "function") return;
            const btn = e.target.closest(TACTILE_SELECTOR);
            if (!btn || btn.disabled || btn.classList.contains("dead-key")) return;
            if (activeEl && activeEl !== btn) activeEl.classList.remove("is-pressed");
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

    // --- 2. ZERO-DEPENDENCY ISO/IEC 18004 SVG QR GENERATOR (V1..V18, ECC LEVEL M) ---
    const QR_V_SPECS_M = [
        null,
        [26, 10, 1, 16, 0, 0],
        [44, 16, 1, 28, 0, 0],
        [70, 26, 1, 44, 0, 0],
        [100, 18, 2, 32, 0, 0],
        [134, 24, 2, 43, 0, 0],
        [172, 16, 4, 27, 0, 0],
        [196, 18, 4, 31, 0, 0],
        [242, 22, 2, 38, 2, 39],
        [292, 22, 3, 36, 2, 37],
        [346, 26, 4, 43, 1, 44],
        [404, 30, 1, 50, 4, 51],
        [466, 22, 6, 36, 2, 37],
        [532, 22, 8, 37, 1, 38],
        [581, 24, 4, 40, 5, 41],
        [655, 24, 5, 41, 5, 42],
        [733, 28, 7, 45, 3, 46],
        [815, 28, 10, 46, 1, 47],
        [901, 26, 9, 43, 4, 44]
    ];

    const QR_ALIGN_POS = [
        null,
        [],
        [6, 18],
        [6, 22],
        [6, 26],
        [6, 30],
        [6, 34],
        [6, 22, 38],
        [6, 24, 42],
        [6, 26, 46],
        [6, 28, 50],
        [6, 30, 54],
        [6, 32, 58],
        [6, 34, 62],
        [6, 26, 46, 66],
        [6, 26, 48, 70],
        [6, 26, 50, 74],
        [6, 30, 54, 78],
        [6, 30, 56, 82]
    ];

    function qrGfMul(x, y) {
        let z = 0;
        for (let i = 7; i >= 0; i--) {
            z = (z << 1) ^ ((z >> 7) * 0x11d);
            z ^= ((y >> i) & 1) * x;
        }
        return z;
    }

    function qrRsDivisor(degree) {
        const res = new Uint8Array(degree);
        res[degree - 1] = 1;
        let root = 1;
        for (let i = 0; i < degree; i++) {
            for (let j = 0; j < degree; j++) {
                res[j] = qrGfMul(res[j], root);
                if (j + 1 < degree) res[j] ^= res[j + 1];
            }
            root = qrGfMul(root, 0x02);
        }
        return res;
    }

    function qrRsRemainder(data, divisor) {
        const res = new Uint8Array(divisor.length);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ res[0];
            res.copyWithin(0, 1);
            res[divisor.length - 1] = 0;
            for (let j = 0; j < divisor.length; j++) {
                res[j] ^= qrGfMul(divisor[j], factor);
            }
        }
        return res;
    }

    function qrMaskBit(mask, r, c) {
        switch (mask) {
            case 0: return ((r + c) % 2) === 0;
            case 1: return (r % 2) === 0;
            case 2: return (c % 3) === 0;
            case 3: return ((r + c) % 3) === 0;
            case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
            case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
            case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
            case 7: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
            default: return false;
        }
    }

    function scoreQrLines(size, getBit) {
        let pts = 0;
        for (let i = 0; i < size; i++) {
            let runColor = getBit(i, 0);
            let runLen = 1;
            let window11 = runColor;
            for (let j = 1; j < size; j++) {
                const bit = getBit(i, j);
                if (bit === runColor) {
                    runLen++;
                    if (runLen === 5) pts += 3;
                    else if (runLen > 5) pts += 1;
                } else {
                    runColor = bit;
                    runLen = 1;
                }
                window11 = ((window11 << 1) & 0x7ff) | bit;
                if (j >= 10 && (window11 === 0x5d0 || window11 === 0x05d)) {
                    pts += 40;
                }
            }
        }
        return pts;
    }

    function qrPenaltyScore(grid, size) {
        let score = scoreQrLines(size, (r, c) => grid[r][c] ? 1 : 0) +
            scoreQrLines(size, (c, r) => grid[r][c] ? 1 : 0);
        let dark = 0;
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                const v = grid[r][c];
                if (v) dark++;
                if (r < size - 1 && c < size - 1 && v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
                    score += 3;
                }
            }
        }
        const total = size * size;
        const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        if (k > 0) score += k * 10;
        return score;
    }

    function writeQrFormatBits(grid, isFunc, size, mask) {
        const d = (0b00 << 3) | mask;
        let rem = d << 10;
        for (let i = 14; i >= 10; i--) {
            if ((rem >> i) & 1) rem ^= (0x537 << (i - 10));
        }
        const bits = ((d << 10) | rem) ^ 0x5412;

        const setF = (r, c, bit) => { grid[r][c] = bit; isFunc[r][c] = true; };
        for (let i = 0; i <= 5; i++) setF(i, 8, (bits >>> i) & 1);
        setF(7, 8, (bits >>> 6) & 1);
        setF(8, 8, (bits >>> 7) & 1);
        setF(8, 7, (bits >>> 8) & 1);
        for (let i = 9; i < 15; i++) setF(8, 14 - i, (bits >>> i) & 1);

        for (let i = 0; i < 8; i++) setF(8, size - 1 - i, (bits >>> i) & 1);
        for (let i = 8; i < 15; i++) setF(size - 15 + i, 8, (bits >>> i) & 1);
        setF(size - 8, 8, 1);
    }

    function encodeQrMatrix(text) {
        const payload = new TextEncoder().encode(String(text || ""));
        let ver = 0;
        for (let v = 1; v < QR_V_SPECS_M.length; v++) {
            const sp = QR_V_SPECS_M[v];
            const dataCap = sp[2] * sp[3] + sp[4] * sp[5];
            const hdrBits = 4 + (v <= 9 ? 8 : 16);
            if (hdrBits + payload.length * 8 <= dataCap * 8) {
                ver = v;
                break;
            }
        }
        if (!ver) throw new Error("QR link is too long — shorten the order note");

        const [totalCw, ecLen, g1Cnt, g1Data, g2Cnt, g2Data] = QR_V_SPECS_M[ver];
        const totalDataCw = g1Cnt * g1Data + g2Cnt * g2Data;
        const ccBits = ver <= 9 ? 8 : 16;

        const bitBuf = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bitBuf.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(payload.length, ccBits);
        for (let i = 0; i < payload.length; i++) pushBits(payload[i], 8);
        const capBits = totalDataCw * 8;
        pushBits(0, Math.min(4, capBits - bitBuf.length));
        while (bitBuf.length % 8 !== 0) bitBuf.push(0);

        const dataCw = new Uint8Array(totalDataCw);
        for (let i = 0; i < bitBuf.length / 8; i++) {
            let b = 0;
            for (let j = 0; j < 8; j++) b = (b << 1) | bitBuf[i * 8 + j];
            dataCw[i] = b;
        }
        for (let i = bitBuf.length / 8, p = 0; i < totalDataCw; i++, p ^= 1) {
            dataCw[i] = p === 0 ? 0xec : 0x11;
        }

        const rsDiv = qrRsDivisor(ecLen);
        const blocksData = [];
        const blocksEc = [];
        let offset = 0;
        for (let b = 0; b < g1Cnt + g2Cnt; b++) {
            const bLen = b < g1Cnt ? g1Data : g2Data;
            const slice = dataCw.slice(offset, offset + bLen);
            offset += bLen;
            blocksData.push(slice);
            blocksEc.push(qrRsRemainder(slice, rsDiv));
        }

        const interleaved = new Uint8Array(totalCw);
        let outIdx = 0;
        const maxDataLen = Math.max(g1Data, g2Data);
        for (let i = 0; i < maxDataLen; i++) {
            for (let b = 0; b < blocksData.length; b++) {
                if (i < blocksData[b].length) interleaved[outIdx++] = blocksData[b][i];
            }
        }
        for (let i = 0; i < ecLen; i++) {
            for (let b = 0; b < blocksEc.length; b++) {
                interleaved[outIdx++] = blocksEc[b][i];
            }
        }

        const size = 17 + 4 * ver;
        const grid = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
        const setFunc = (r, c, dark) => {
            if (r >= 0 && r < size && c >= 0 && c < size) {
                grid[r][c] = dark ? 1 : 0;
                isFunc[r][c] = true;
            }
        };

        const drawFinder = (topR, leftC) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                    const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                    setFunc(topR + dr, leftC + dc, inOuter && (onRing || inCore));
                }
            }
        };
        drawFinder(0, 0);
        drawFinder(0, size - 7);
        drawFinder(size - 7, 0);

        for (let i = 8; i < size - 8; i++) {
            setFunc(6, i, (i % 2) === 0);
            setFunc(i, 6, (i % 2) === 0);
        }

        const align = QR_ALIGN_POS[ver];
        for (let i = 0; i < align.length; i++) {
            for (let j = 0; j < align.length; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
                    continue;
                }
                const cr = align[i], cc = align[j];
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
                    }
                }
            }
        }

        writeQrFormatBits(grid, isFunc, size, 0);

        if (ver >= 7) {
            let rem = ver << 12;
            for (let i = 17; i >= 12; i--) {
                if ((rem >> i) & 1) rem ^= (0x1f25 << (i - 12));
            }
            const vBits = (ver << 12) | rem;
            for (let i = 0; i < 18; i++) {
                const bit = (vBits >>> i) & 1;
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                setFunc(b, a, bit === 1);
                setFunc(a, b, bit === 1);
            }
        }

        let bitIdx = 0;
        const totalBits = interleaved.length * 8;
        let upward = true;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let step = 0; step < size; step++) {
                const r = upward ? (size - 1 - step) : step;
                for (let dc = 0; dc < 2; dc++) {
                    const c = right - dc;
                    if (!isFunc[r][c]) {
                        let dark = 0;
                        if (bitIdx < totalBits) {
                            dark = (interleaved[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
                            bitIdx++;
                        }
                        grid[r][c] = dark;
                    }
                }
            }
            upward = !upward;
        }

        let bestMask = 0, bestScore = Infinity, bestGrid = null;
        for (let m = 0; m < 8; m++) {
            const cand = grid.map(row => new Uint8Array(row));
            for (let r = 0; r < size; r++) {
                for (let c = 0; c < size; c++) {
                    if (!isFunc[r][c] && qrMaskBit(m, r, c)) cand[r][c] ^= 1;
                }
            }
            writeQrFormatBits(cand, isFunc, size, m);
            const sc = qrPenaltyScore(cand, size);
            if (sc < bestScore) {
                bestScore = sc;
                bestMask = m;
                bestGrid = cand;
            }
        }
        return { size, grid: bestGrid, version: ver, mask: bestMask };
    }

    function generateQrSvg(text, quietModules = 4) {
        const { size, grid } = encodeQrMatrix(text);
        const q = Math.max(2, Math.floor(Number(quietModules) || 4));
        const view = size + q * 2;
        const paths = [];
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (grid[r][c]) paths.push(`M${c + q},${r + q}h1v1h-1z`);
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges" role="img" aria-label="nah payment QR"><rect width="100%" height="100%" fill="#ffffff"/><path d="${paths.join("")}" fill="#050a14"/></svg>`;
    }

    function renderSafeQrSvg(slotEl, textPayload) {
        if (!slotEl) return false;
        try {
            slotEl.innerHTML = generateQrSvg(textPayload);
            return true;
        } catch (err) {
            slotEl.innerHTML = `<div style="padding:18px 10px; font-size:11.5px; font-weight:700; color:#be123c; text-align:center;">⚠️ ${esc(err.message || "Shorten note to render QR")}</div>`;
            return false;
        }
    }

    function renderQrModeStage({ format, webBtn, rawBtn, svgSlot, uriEl, rawNahUri, webUri = "" }) {
        const displayedUri = format === "web" ? (webUri || core().encodeNahWebQrUrl(rawNahUri)) : rawNahUri;
        if (webBtn) webBtn.classList.toggle("active", format === "web");
        if (rawBtn) rawBtn.classList.toggle("active", format === "raw");
        renderSafeQrSvg(svgSlot, displayedUri);
        if (uriEl) uriEl.textContent = displayedUri;
        return displayedUri;
    }

    // --- 3. ADDRESS FORMATTERS, POLICY BOUNDS, COOLDOWNS, CLIPBOARD & PREFS ---
    function shortAddress(addr) {
        const s = String(addr || "").trim();
        return s.length <= 20 ? esc(s) : esc(s.slice(0, 8) + "..." + s.slice(-6));
    }

    function formatAddressHighlight(addr) {
        const clean = esc(String(addr || "").trim());
        if (clean.length < 14) return clean || "...";
        return `<span class="addr-edge">${clean.slice(0, 6)}</span>${clean.slice(6, -6)}<span class="addr-edge">${clean.slice(-6)}</span>`;
    }

    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box notice-error notice-tight">❌ ${esc(msg)}</div>`;
    }

    function buildAcquireNahLinksHtml() {
        return `<a href="${SATFLOW_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">Satflow ↗</a> or <a href="${UNISAT_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">UniSat ↗</a>`;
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

    function getStationColdAddress(infoObj = pocketStationInfo) {
        return String((infoObj && infoObj.cold_address) || "").trim().toLowerCase();
    }

    function getPocketBalanceBig(snapObj = walletStateSnap) {
        const C = core();
        return C.parseNonNegBigInt(
            snapObj && snapObj.pocket_sync && snapObj.pocket_sync.pocket_nahs,
            C.MAX_NAH_SUPPLY
        ) ?? 0n;
    }

    function isTimechainRailPreference(railStr) {
        const r = String(railStr || "").trim().toUpperCase();
        return r === "L1" || r === "TIMECHAIN" || r === "WITHDRAW" || r === "POCKET_WITHDRAW" || r === "SPONSORED_WITHDRAW";
    }

    function isColdRegisterUnlocked() {
        if (!unlockedAccount) return false;
        if (walletStateSnap && walletStateSnap.is_cold_register) return true;
        const coldAddr = getStationColdAddress();
        return Boolean(coldAddr && unlockedAccount.address === coldAddr);
    }

    function applyImmediatePocketSync(respObj) {
        if (walletStateSnap && respObj && respObj.pocket_sync && typeof respObj.pocket_sync === "object") {
            walletStateSnap.pocket_sync = { ...walletStateSnap.pocket_sync, ...respObj.pocket_sync };
        }
    }

    function getLivePocketCooldowns() {
        if (!walletStateSnap) {
            return {
                sendCdSec: 0,
                withdrawCdSec: 0,
                hasInflightStandardWd: false,
                hasPreparedLock: false,
                prepExpiredNeedsSync: false,
                prepExpiresInSec: 0,
                prepWithdrawal: null,
                inflightWithdrawal: null
            };
        }
        const elapsedSec = lastPocketSyncAt > 0 ? Math.max(0, Math.floor((Date.now() - lastPocketSyncAt) / 1000)) : 0;
        const rawSendCd = Math.max(0, Math.ceil(Number(walletStateSnap.cooldown_remaining_sec || 0)));
        const rawWdCd = Math.max(rawSendCd, Math.ceil(Number(walletStateSnap.withdraw_cooldown_remaining_sec || 0)));
        const sendCdSec = Math.max(0, rawSendCd - elapsedSec);
        const withdrawCdSec = Math.max(0, rawWdCd - elapsedSec);

        const pendWds = Array.isArray(walletStateSnap.pending_withdrawals) ? walletStateSnap.pending_withdrawals : [];
        const prepW = pendWds.find(w => w && w.status === "PREPARED") || null;
        const inflightW = pendWds.find(w => w && (w.status === "BROADCASTING" || (w.status === "COMPLETED" && !w.is_sponsored))) || null;
        const rawPrepExp = prepW ? Math.max(0, Math.ceil(Number(prepW.expires_in_seconds || 0))) : 0;
        const prepExpiresInSec = prepW ? Math.max(0, rawPrepExp - elapsedSec) : 0;

        return {
            sendCdSec,
            withdrawCdSec,
            hasInflightStandardWd: Boolean(inflightW),
            hasPreparedLock: Boolean(prepW),
            prepExpiredNeedsSync: Boolean(prepW && prepExpiresInSec <= 0),
            prepExpiresInSec,
            prepWithdrawal: prepW,
            inflightWithdrawal: inflightW
        };
    }

    function checkExpiredPreparedLock() {
        const cd = getLivePocketCooldowns();
        const now = Date.now();
        if (
            cd.prepExpiredNeedsSync &&
            !expiredPrepRefreshInFlight &&
            navigator.onLine &&
            pocketActionBusyCount === 0 &&
            (now - lastExpiredPrepPollAt) >= EXPIRED_PREP_RESYNC_THROTTLE_MS
        ) {
            expiredPrepRefreshInFlight = true;
            lastExpiredPrepPollAt = now;
            refreshPocketState(false).finally(() => {
                expiredPrepRefreshInFlight = false;
            });
        }
        return cd;
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const C = core();
        checkExpiredPreparedLock();
        const hasSnap = Boolean(walletStateSnap && walletStateSnap.pocket_sync);
        const snapBal = getPocketBalanceBig();
        const liveBal = C.parseNonNegBigInt(quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs, C.MAX_NAH_SUPPLY);
        if (liveBal !== null && hasSnap && liveBal !== snapBal) {
            refreshPocketState(false).catch(() => {});
        }
        return liveBal !== null ? liveBal : snapBal;
    }

    function formatPocketFloorWarning(remBig, minFloorBig) {
        const C = core();
        return `<div style="color:#be123c; margin-top:4px;">⚠️ Remaining balance (${C.formatNahInt(remBig)}) would fall below this Station's ${C.formatNahInt(minFloorBig)} minimum open balance — top up more nah first, keep at least ${C.formatNahInt(minFloorBig)} left, or use MAX only if emptying your entire Pocket.</div>`;
    }

    function checkPocketDebitFeasibility(curBalBig, totalDebitBig, infoObj, shortfallLabel = "total deducted") {
        const C = core();
        const minFloorBig = getPolicyBound(infoObj, "min_pocket_balance_nah", 1n);
        const enough = curBalBig >= totalDebitBig;
        const remBig = enough ? (curBalBig - totalDebitBig) : 0n;
        const floorErr = enough && remBig > 0n && remBig < minFloorBig;
        return {
            enough,
            remBig,
            minFloorBig,
            floorErr,
            ok: Boolean(enough && !floorErr),
            balWarnHtml: enough ? "" : `<div style="color:#be123c; margin-top:4px;">⚠️ Your Pocket balance (${C.formatNahInt(curBalBig)}) is below ${esc(shortfallLabel)}.</div>`,
            floorWarnHtml: floorErr ? formatPocketFloorWarning(remBig, minFloorBig) : ""
        };
    }

    function canPersistBrowserPrefs() {
        return Boolean(window.NahPayCore && window.NahPayCore.hasStoredVault() && !isStatelessSession);
    }

    function canPersistPosStation() {
        return !isStatelessSession;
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
        return `<div style="margin-top:7px;"><button type="button" class="btn-primary btn-auto" ${dataAttr}="${esc(urlBind.bindUrl)}" style="padding:7px 12px; font-size:11px;">🔄 ${esc(btnPrefix)} (${esc(formatShopChipLabel(urlBind.bindUrl))})</button></div>`;
    }

    function loadSavedShopsFromStorage() {
        const C = core();
        const list = [activePocketStationUrl];
        if (C.hasStoredVault()) {
            const arr = readStorageJson(SAVED_SHOPS_KEY);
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
        sessionSavedShops = list.slice(0, MAX_SAVED_SHOPS);
    }

    function persistSavedShopsIfAllowed() {
        if (canPersistBrowserPrefs()) {
            writeStorageJson(SAVED_SHOPS_KEY, sessionSavedShops.slice(0, MAX_SAVED_SHOPS));
        }
    }

    function rememberVerifiedShop(normUrl) {
        sessionSavedShops = [normUrl, ...sessionSavedShops.filter(u => u !== normUrl)].slice(0, MAX_SAVED_SHOPS);
        persistSavedShopsIfAllowed();
        renderSavedShopsBar();
    }

    function removeSavedShop(urlToRemove) {
        const next = sessionSavedShops.filter(u => u !== urlToRemove);
        if (!next.includes(activePocketStationUrl)) next.unshift(activePocketStationUrl);
        sessionSavedShops = next.slice(0, MAX_SAVED_SHOPS);
        persistSavedShopsIfAllowed();
        renderSavedShopsBar();
    }

    function loadSavedZapPeersFromStorage() {
        const C = core();
        savedZapPeers = [];
        if (!C.hasStoredVault()) return;
        const arr = readStorageJson(ZAP_PEERS_KEY);
        if (!Array.isArray(arr)) return;
        const seen = new Set();
        for (const item of arr) {
            const addr = String((item && item.address) || "").trim().toLowerCase();
            if (!C.isValidP2trAddress(addr) || C.getForbiddenRecipientReason(addr) || seen.has(addr)) continue;
            seen.add(addr);
            let peerStUrl = "";
            if (item && item.stationUrl) {
                try { peerStUrl = C.normalizeOptionalStationUrl(item.stationUrl, true); } catch (e) {}
            }
            savedZapPeers.push({
                address: addr,
                handle: C.truncateUtf8Str(String((item && item.handle) || "").trim(), 28),
                stationUrl: peerStUrl,
                addedAt: Number((item && item.addedAt) || Date.now())
            });
            if (savedZapPeers.length >= MAX_SAVED_ZAP_PEERS) break;
        }
    }

    function persistZapPeersIfAllowed() {
        if (canPersistBrowserPrefs()) {
            writeStorageJson(ZAP_PEERS_KEY, savedZapPeers.slice(0, MAX_SAVED_ZAP_PEERS));
        }
    }

    function findSavedPeer(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        return savedZapPeers.find(p => p.address === clean) || null;
    }

    function findSavedPeerHandle(addr) {
        const hit = findSavedPeer(addr);
        return (hit && hit.handle) ? hit.handle : "";
    }

    function saveOrUpdateZapPeer(rawAddrInput, rawHandleInput, hintedStationUrl = "") {
        const C = core();
        const raw = String(rawAddrInput || "").trim();
        if (!raw) throw new Error("Paste a friend's #nah: zap link or bc1p address first.");

        const parsed = C.tryParseNahInput(raw, activePocketStationUrl, true);
        const addrErr = C.explainInvalidRecipientAddress(parsed.rawAddress || parsed.address, pocketStationInfo);
        if (addrErr) throw new Error(addrErr);
        const cleanAddr = parsed.address;
        const memoFallbackHandle = (parsed.decoded && parsed.decoded.memo) || "";

        if (unlockedAccount && cleanAddr === unlockedAccount.address) {
            throw new Error("That is your own Pocket bc1p address — paste another member's address.");
        }

        const existing = findSavedPeer(cleanAddr);
        let peerStationUrl = "";
        if (parsed.isUri && parsed.decoded && parsed.decoded.station_url) {
            peerStationUrl = parsed.decoded.station_url;
        } else if (hintedStationUrl) {
            try { peerStationUrl = C.normalizeOptionalStationUrl(hintedStationUrl, true); } catch (e) {}
        } else if (existing && existing.stationUrl) {
            peerStationUrl = existing.stationUrl;
        }

        const explicitHandle = C.truncateUtf8Str(String(rawHandleInput || "").trim(), 28);
        const finalHandle = explicitHandle || C.truncateUtf8Str(memoFallbackHandle, 28) || (existing ? existing.handle : "");
        savedZapPeers = [
            { address: cleanAddr, handle: finalHandle, stationUrl: peerStationUrl, addedAt: Date.now() },
            ...savedZapPeers.filter(p => p.address !== cleanAddr)
        ].slice(0, MAX_SAVED_ZAP_PEERS);
        persistZapPeersIfAllowed();
    }

    function refreshAllPeerViews() {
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

    function removeSavedZapPeer(addrToRemove) {
        const clean = String(addrToRemove || "").trim().toLowerCase();
        savedZapPeers = savedZapPeers.filter(p => p.address !== clean);
        persistZapPeersIfAllowed();
        refreshAllPeerViews();
    }

    function clearBrowserStationPrefs() {
        sessionSavedShops = [DEFAULT_STATION_URL];
        savedZapPeers = [];
        removeStorageKeys(SAVED_SHOPS_KEY, POCKET_STATION_KEY, POS_STATION_KEY, ZAP_PEERS_KEY);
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

    // --- 4. STATION TRANSPORT, SIGNED POST CEREMONY & UNIFIED POR PIPELINE ---
    function fetchStationJson(stationUrl, path, timeoutMs = 12000) {
        return core().fetchApiJson(`${stationUrl}${path}`, {}, timeoutMs);
    }

    function postStationJson(stationUrl, path, payloadObj, timeoutMs = 12000) {
        return core().postApiJson(`${stationUrl}${path}`, payloadObj, timeoutMs);
    }

    function fetchPocketL1Coins(forceTipRefresh = false) {
        if (!unlockedAccount) throw new Error("Pocket session is locked.");
        return core().fetchCrossVerifiedL1Coins(unlockedAccount.address, activePocketStationUrl, {
            forceTipRefresh: Boolean(forceTipRefresh),
            stationSyncMode: String((pocketStationInfo && pocketStationInfo.sync_mode) || "")
        });
    }

    function isL1CeremonyEndpoint(path) {
        const p = String(path || "");
        return p === "/station/v1/pocket/deposit" ||
            (p.startsWith("/station/v1/pocket/withdraw/") && !p.endsWith("/cancel"));
    }

    async function withPocketActionBusy(fn) {
        pocketActionBusyCount++;
        try {
            return await fn();
        } finally {
            pocketActionBusyCount = Math.max(0, pocketActionBusyCount - 1);
        }
    }

    async function postSignedPocketAction({
        path,
        action,
        parts = [],
        payload = {},
        stationUrl = activePocketStationUrl,
        stationPubkeyHex = "",
        expectedAddress = "",
        timeoutMs = 0
    }) {
        const C = core();
        const accAddr = expectedAddress || (unlockedAccount && unlockedAccount.address) || "";
        const pubHex = stationPubkeyHex || (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || "";
        if (!accAddr || !pubHex) {
            throw new Error("Pocket wallet or Station connection is not ready.");
        }
        const effTimeout = timeoutMs > 0
            ? timeoutMs
            : (isL1CeremonyEndpoint(path) ? C.HTTP_CEREMONY_TIMEOUT_MS : C.HTTP_DEFAULT_TIMEOUT_MS);
        return await withPocketActionBusy(async () => {
            const auth = await C.buildSignedStationAuth({
                stationPubkeyHex: pubHex,
                action,
                parts,
                serverTimeOffsetSec: pocketServerOffsetSec,
                expectedAddress: accAddr
            });
            if (stationUrl !== activePocketStationUrl || !isUnlockedFor(accAddr)) {
                throw new Error("Pocket session or Station changed before submission — review and confirm again.");
            }
            const resp = await postStationJson(stationUrl, path, { ...payload, ...auth }, effTimeout);
            if (stationUrl === activePocketStationUrl && isUnlockedFor(accAddr)) {
                applyImmediatePocketSync(resp);
            }
            return resp;
        });
    }

    async function getVerifiedVaultStatus(vaultAddress, requiredLiabilitiesBig, forceRefresh = false, stationReportedTip = 0) {
        const C = core();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = C.parseNonNegBigInt(requiredLiabilitiesBig, C.MAX_NAH_SUPPLY) ?? 0n;
        const repTip = Math.max(0, Math.floor(Number(stationReportedTip) || 0));
        const now = Date.now();
        const cached = VAULT_STATUS_CACHE.get(cleanV);

        const tipDriftTooLarge = Boolean(
            cached && repTip > 0 && cached.repTip > 0 && Math.abs(repTip - cached.repTip) > 4
        );
        if (!forceRefresh && !tipDriftTooLarge && cached) {
            const ageMs = now - cached.ts;
            if (ageMs < VAULT_CACHE_TTL_MS && cached.res.reachable) {
                const conf = cached.res.confirmedVaultNah ?? 0n;
                const adj = cached.res.mempoolAdjustedNah ?? conf;
                if (conf >= reqBig && adj >= reqBig) {
                    return { ...cached.res, coversLiabilities: true, confirmingCovers: false };
                }
            }
            if (ageMs < VAULT_TRANSIENT_CACHE_TTL_MS && (!cached.res.reachable || cached.reqBig === reqBig)) {
                return { ...cached.res };
            }
        }

        const fresh = await C.verifyIndependentVaultL1Nah(cleanV, reqBig, repTip, Boolean(forceRefresh));
        VAULT_STATUS_CACHE.set(cleanV, { ts: Date.now(), repTip, reqBig, res: fresh });
        return fresh;
    }

    function evaluateStationReserveHealth({
        stationUrl = "",
        info = null,
        urlBind = null,
        infoPor = null,
        leafPor = null,
        vaultStatus = null
    }) {
        const C = core();
        if (!info || typeof info !== "object") {
            return {
                urlOk: false,
                proofsOk: false,
                reportedSolvent: false,
                vaultReachable: false,
                vaultCovers: false,
                explorerOfflineOnly: false,
                confirmingOnly: false,
                reserveHealthy: false,
                allowDeposit: false,
                allowSend: false,
                allowWithdraw: false,
                reportedVaultBig: 0n,
                displayVaultBig: 0n,
                owedBig: 0n,
                reason: "Station is not connected yet — tap SWITCH STATION or check your internet connection."
            };
        }

        const urlOk = urlBind ? Boolean(urlBind.ok) : true;
        const infoPorOk = infoPor ? Boolean(infoPor.ok) : true;
        const leafPorOk = leafPor ? Boolean(leafPor.ok) : true;
        const hasEquivocation = Boolean(
            (infoPor && infoPor.equivocation) ||
            (leafPor && leafPor.equivocation)
        );

        const reportedVaultBig = C.parseNonNegBigInt(info.vault_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
        const infoLiabBig = (infoPor && infoPor.ok)
            ? infoPor.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
        const leafLiabBig = (leafPor && leafPor.ok) ? leafPor.totalLiabilitiesNah : 0n;
        const owedBig = infoLiabBig > leafLiabBig ? infoLiabBig : leafLiabBig;
        const reportedSolvent = reportedVaultBig >= owedBig && Boolean(info.proof_of_reserves_solvent);
        const proofsOk = Boolean(urlOk && infoPorOk && leafPorOk && !hasEquivocation && reportedSolvent);

        const vaultReachable = Boolean(vaultStatus && vaultStatus.reachable);
        const vaultCovers = Boolean(vaultReachable && vaultStatus.coversLiabilities);
        const explorerOfflineOnly = Boolean(proofsOk && vaultStatus && !vaultStatus.reachable);
        const confirmingOnly = Boolean(proofsOk && vaultReachable && vaultStatus.confirmingCovers);
        const reserveHealthy = Boolean(proofsOk && vaultCovers);
        const isLoopback = stationUrl ? C.isLoopbackStationUrl(stationUrl) : false;

        const hasVerifiedVaultNah = Boolean(
            vaultReachable &&
            vaultStatus.confirmedVaultNah !== null &&
            vaultStatus.confirmedVaultNah !== undefined
        );
        const displayVaultBig = hasVerifiedVaultNah
            ? (vaultStatus.confirmingCovers ? vaultStatus.mempoolAdjustedNah : vaultStatus.confirmedVaultNah)
            : reportedVaultBig;

        let reason = "";
        if (!reserveHealthy) {
            if (!urlOk) reason = (urlBind && urlBind.reason) || "Station URL does not match its Vault ownership signature.";
            else if (!leafPorOk && leafPor) reason = leafPor.reason;
            else if (!infoPorOk && infoPor) reason = infoPor.reason;
            else if (explorerOfflineOnly) reason = "Bitcoin timechain explorer is temporarily unreachable — signed Station & Vault reserve proof verified locally, and new timechain Top-Ups resume once live on-chain Vault balance is confirmed.";
            else if (confirmingOnly && vaultStatus) reason = vaultStatus.reason;
            else if (!vaultCovers && vaultStatus) reason = vaultStatus.reason;
            else reason = info.status_note || "Station Bitcoin Vault reserve check warning.";
        }

        return {
            urlOk,
            proofsOk,
            reportedSolvent,
            vaultReachable,
            vaultCovers,
            explorerOfflineOnly,
            confirmingOnly,
            reserveHealthy,
            allowDeposit: Boolean(urlOk && (reserveHealthy || (isLoopback && explorerOfflineOnly))),
            allowSend: urlOk,
            allowWithdraw: urlOk,
            reportedVaultBig,
            displayVaultBig,
            owedBig,
            reason
        };
    }

    function makeFailedPorLeaf(reason, st, balBig) {
        const C = core();
        return {
            ok: false,
            reason,
            liabilityNah: balBig,
            totalLiabilitiesNah: C.parseNonNegBigInt(st && st.por_proof && st.por_proof.por_total_liabilities_nah, C.MAX_NAH_SUPPLY) ?? 0n,
            leafCount: Number((st && st.por_proof && st.por_proof.por_leaf_count) || 0),
            porSeq: Number((st && st.por_proof && st.por_proof.por_seq) || 1)
        };
    }

    // Single Canonical Station + Optional Pocket Leaf PoR Verification Pipeline
    async function verifyStationSnapshot({
        stationUrl,
        info,
        state = null,
        userAddress = "",
        forceVaultRefresh = false,
        requestStartedAtMs = null,
        stateRequestStartedAtMs = null
    }) {
        const C = core();
        const infoReqStart = requestStartedAtMs || Date.now();
        const stateReqStart = stateRequestStartedAtMs || infoReqStart;
        const urlBind = C.inspectStationUrlBinding(stationUrl, info.public_url);
        const hasState = Boolean(state && userAddress);
        const balBig = hasState ? getPocketBalanceBig(state) : 0n;

        const infoVault = String(info.vault_address || "").trim().toLowerCase();
        const stateVault = hasState ? String(state.vault_address || "").trim().toLowerCase() : "";
        const infoPk = String(info.station_pubkey_hex || "").trim().toLowerCase();
        const statePk = hasState ? String(state.station_pubkey_hex || "").trim().toLowerCase() : "";
        const crossConsistent = !hasState || Boolean(
            (!stateVault || stateVault === infoVault) &&
            (!statePk || statePk === infoPk)
        );

        let infoPor, leafPor = null;
        if (!urlBind.ok) {
            infoPor = { ok: false, reason: urlBind.reason };
            if (hasState) leafPor = makeFailedPorLeaf(urlBind.reason, state, balBig);
        } else if (!crossConsistent) {
            const mismatchReason = "Station /state reserve proof Vault or signing key does not match /info";
            infoPor = { ok: false, reason: mismatchReason };
            leafPor = makeFailedPorLeaf(mismatchReason, state, balBig);
        } else {
            const tasks = [
                C.verifyPorRootEnvelope(info.por_root, info.station_pubkey_hex, info.vault_address, urlBind.bindUrl)
            ];
            if (hasState) {
                tasks.push(
                    C.verifyPorMerkleSumProof(
                        state.por_proof,
                        userAddress,
                        info.station_pubkey_hex,
                        info.vault_address,
                        balBig,
                        urlBind.bindUrl
                    )
                );
            }
            const results = await Promise.all(tasks);
            infoPor = results[0];
            leafPor = hasState ? results[1] : null;

            if (infoPor.ok && (!hasState || leafPor.ok)) {
                const seqCheck = C.verifyPorSeqCoherence({
                    stationPublicUrl: urlBind.bindUrl,
                    stationPubkeyHex: info.station_pubkey_hex,
                    vaultAddress: info.vault_address,
                    infoPorSeq: infoPor.porSeq,
                    statePorSeq: hasState ? leafPor.porSeq : null,
                    requestStartedAtMs: infoReqStart,
                    stateRequestStartedAtMs: hasState ? stateReqStart : null
                });
                if (!seqCheck.ok) {
                    infoPor = {
                        ...infoPor,
                        ok: false,
                        equivocation: Boolean(infoPor.equivocation || seqCheck.equivocation),
                        reason: seqCheck.reason
                    };
                    if (hasState) {
                        leafPor = {
                            ...leafPor,
                            ok: false,
                            equivocation: Boolean(leafPor.equivocation || seqCheck.equivocation),
                            reason: seqCheck.reason
                        };
                    }
                }
            }
        }

        const infoLiabBig = infoPor.ok
            ? infoPor.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs ?? 0, C.MAX_NAH_SUPPLY) ?? 0n);
        const leafLiabBig = (hasState && leafPor && leafPor.ok) ? leafPor.totalLiabilitiesNah : 0n;
        const reqLiabBig = infoLiabBig > leafLiabBig ? infoLiabBig : leafLiabBig;

        const vaultStatus = await getVerifiedVaultStatus(info.vault_address, reqLiabBig, forceVaultRefresh, info.synced_tip);
        const health = evaluateStationReserveHealth({
            stationUrl,
            info,
            urlBind,
            infoPor,
            leafPor,
            vaultStatus
        });

        return {
            info,
            state,
            urlBind,
            infoPor,
            leafPor,
            vaultStatus,
            health,
            balBig,
            crossConsistent
        };
    }

    async function fetchAndVerifyStationBundle(normUrl, forceRefresh = false, requestStartedAtMs = null) {
        const reqStart = requestStartedAtMs || Date.now();
        await core().ensureNumsColdAddress();
        const info = await fetchStationJson(normUrl, "/station/v1/info");
        return await verifyStationSnapshot({
            stationUrl: normUrl,
            info,
            forceVaultRefresh: forceRefresh,
            requestStartedAtMs: reqStart
        });
    }

    function getPocketStationGate() {
        const health = evaluateStationReserveHealth({
            stationUrl: activePocketStationUrl,
            info: pocketStationInfo,
            urlBind: pocketUrlBinding,
            infoPor: pocketInfoPorCheck,
            leafPor: lastPorCheck,
            vaultStatus: pocketVaultStatus
        });
        return {
            ...health,
            switchBtnHtml: (!health.urlOk && pocketStationInfo)
                ? buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO BOUND URL")
                : ""
        };
    }

    async function ensurePocketStationReady(mode) {
        if (!navigator.onLine) {
            showPocketNotice("✈️ <strong>Offline / Airplane Mode:</strong> Connect to Wi-Fi or 5G to sync with the Station.", true);
            return false;
        }
        let attemptedStateSync = false;
        if (!pocketStationInfo) {
            showPocketNotice("⏳ Connecting to Station &amp; checking Bitcoin timechain Vault reserves...");
            attemptedStateSync = Boolean(unlockedAccount);
            const ok = await connectPocketStation(activePocketStationUrl, false, false);
            if (!ok) return false;
            if (!unlockedAccount || (walletStateSnap && !isColdRegisterUnlocked())) {
                hidePocketNotice();
            }
        }
        if (unlockedAccount && !walletStateSnap) {
            if (!attemptedStateSync) {
                await refreshPocketState(false);
            }
            if (!walletStateSnap) {
                emitPocketEvent(EVT_TEARDOWN_DRAWERS);
                const msgBox = byId("pocket-status-msg");
                if (!msgBox || msgBox.style.display === "none" || !msgBox.classList.contains("notice-error")) {
                    showPocketNotice("⚠️ Could not sync your Pocket state on this Station — tap <strong>↻ SYNC</strong> and try again.", true);
                }
                return false;
            }
        }

        if ((mode === "deposit" || mode === "send" || mode === "withdraw") && isColdRegisterUnlocked()) {
            emitPocketEvent(EVT_TEARDOWN_DRAWERS);
            showPocketNotice(
                `❄️ <strong>Station Cold Register Wallet:</strong> This <span class="inline-code">bc1p</span> address is configured as <span class="inline-code">STATION_COLD_ADDRESS</span> on this Station, so it cannot open a spending Pocket here. Import a separate daily Cool Wallet to zap or top up, or manage your Cold Wallet coins at <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#be123c; font-weight:700; text-decoration:underline;">nahkahmotors.com ↗</a>.`,
                true
            );
            return false;
        }

        const gate = getPocketStationGate();
        if (mode === "deposit" && !gate.allowDeposit) {
            emitPocketEvent(EVT_TEARDOWN_DRAWERS);
            showPocketNotice(`🛡️ <strong>Timechain Top-Up Paused for Your Safety:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if ((mode === "send" || mode === "withdraw") && !gate.urlOk) {
            emitPocketEvent(EVT_TEARDOWN_DRAWERS);
            showPocketNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        return true;
    }

    // --- 5. NETWORK BANNER, DEEP-LINK PERSISTENCE, SESSION GUARD & STATION HUD ---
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
        setNoticeBox("pocket-status-msg", htmlMsg, isError, isError ? "ifOffscreen" : "none");
    }

    function hidePocketNotice() {
        setNoticeBox("pocket-status-msg", "");
    }

    function clearAddressBarDeepLink() {
        try {
            if (window.history && typeof window.history.replaceState === "function" && (window.location.hash || window.location.search)) {
                window.history.replaceState(null, "", window.location.pathname);
            }
        } catch (e) {}
    }

    // Consumes pendingDeepLinkUri strictly once online Station + Pocket state are synced (preserves links across Airplane-Mode import)
    function maybeConsumePendingDeepLink() {
        if (
            !pendingDeepLinkUri ||
            !navigator.onLine ||
            !unlockedAccount ||
            !isUnlockedFor(unlockedAccount.address) ||
            !pocketStationInfo ||
            !walletStateSnap ||
            pocketActionBusyCount > 0
        ) {
            return false;
        }
        const uriToOpen = pendingDeepLinkUri;
        pendingDeepLinkUri = "";
        clearAddressBarDeepLink();
        if (!isColdRegisterUnlocked()) hidePocketNotice();
        emitPocketEvent(EVT_UNLOCK_DEEPLINK, { uri: uriToOpen });
        return true;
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
                <div class="flex-between" style="margin-bottom:5px;">
                    <span>⚡ <strong>Zap / Payment Link Ready</strong>${amtTxt}${memoTxt}</span>
                    <button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>
                </div>
                <div style="background:#ffffff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; font-family:var(--font-mono); font-size:11px; font-weight:700; word-break:break-all; margin-bottom:6px;">
                    ${formatAddressHighlight(dec.recipient_address)}
                </div>
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-bottom:4px;">
                    <button type="button" class="zap-inline-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY bc1p ADDRESS</button>
                    ${switchBtn}
                </div>
                <div style="font-size:11px; color:#475569;">
                    Unlock or import your Pocket below to zap in 1 tap, or copy the <span class="inline-code">bc1p</span> address above to send directly on the Bitcoin timechain.
                </div>
            `);
            if (scrollBanner) scrollElementIntoViewSmooth("pocket-status-msg");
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
        emitPocketEvent(EVT_TEARDOWN_DRAWERS);
        clearSensitiveInputs();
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

    function resetUnlockedPocketDom({ isOffline = false, clearBoardCache = false } = {}) {
        walletStateSnap = null;
        lastPorCheck = null;
        lastPocketSyncAt = 0;
        lastExpiredPrepPollAt = 0;
        if (clearBoardCache) {
            zapBoardCache = { stationUrl: "", coldAddr: "", ts: 0, peers: [] };
        }
        const addrEl = byId("pocket-addr-display");
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const porBadge = byId("pocket-por-badge");
        const porBox = byId("pocket-por-box");
        const pendBox = byId("pocket-pending-box");
        const histEl = byId("pocket-history-list");
        const boardEl = byId("pocket-zap-board-list");
        const circleEl = byId("pocket-zap-circle-list");

        if (!unlockedAccount && addrEl) addrEl.textContent = "...";
        if (balEl) balEl.textContent = isOffline ? "✈️ OFFLINE" : "SYNCING...";
        if (subEl) {
            subEl.textContent = isOffline
                ? "Turn OFF Airplane Mode to sync balance & verify Bitcoin Vault proof"
                : "Syncing Pocket balance on this Station...";
        }
        if (porBadge) {
            porBadge.className = "pill-badge pill-amber";
            porBadge.textContent = isOffline
                ? "✈️ OFFLINE • CONNECT TO VERIFY"
                : "🛡️ BITCOIN VAULT PROOF: VERIFYING...";
        }
        if (porBox) { porBox.style.display = "none"; porBox.innerHTML = ""; }
        if (pendBox) { pendBox.style.display = "none"; pendBox.innerHTML = ""; }
        if (histEl) {
            histEl.innerHTML = isOffline
                ? "Connect to Wi-Fi or 5G to load verified payment receipts."
                : "Syncing verified payment receipts...";
        }
        if (boardEl && (clearBoardCache || isOffline || !unlockedAccount)) {
            boardEl.innerHTML = isOffline
                ? "Connect to Wi-Fi or 5G to load Station check-ins."
                : "Loading verified Station check-ins...";
        }
        if (!unlockedAccount && circleEl) {
            circleEl.innerHTML = "Peers you zap or save appear here for 1-tap zapping.";
        }
    }

    function resetPocketDisplayForStationSwitch() {
        if (!pendingDeepLinkUri) hidePocketNotice();
        resetUnlockedPocketDom({ isOffline: !navigator.onLine, clearBoardCache: true });
    }

    function applyStationHudUI(info, porRes, vaultStatus, urlBind) {
        const C = core();
        const sub = byId("pocket-station-sub");
        const mVault = byId("st-metric-vault");
        const mOwed = byId("st-metric-owed");
        const mFee = byId("st-metric-fee");

        const health = evaluateStationReserveHealth({
            stationUrl: activePocketStationUrl,
            info,
            urlBind,
            infoPor: porRes,
            vaultStatus
        });

        const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
        const feePlain = formatFeeRatePlain(feePpm);

        if (mVault) {
            mVault.textContent = C.formatNahInt(health.displayVaultBig);
            mVault.style.color = (health.reserveHealthy || health.confirmingOnly)
                ? "#00f0ff"
                : (health.explorerOfflineOnly ? "#fada5e" : "#fda4af");
        }
        if (mOwed) {
            mOwed.textContent = C.formatNahInt(health.owedBig);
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

            if (health.reserveHealthy) {
                sub.innerHTML = `<strong style="color:#059669;">🛡️ Live 1-for-1 Bitcoin Vault Proof:</strong> Verified Vault holds <strong>${C.formatNahInt(health.displayVaultBig)}</strong>, backing <strong>${C.formatNahInt(health.owedBig)}</strong> across ${Number(info.active_pockets || 0).toLocaleString("en-US")} active Pockets. Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong> (new Pocket: <strong>${C.formatNahInt(openFlBig)}</strong>)${sponsActive ? " • nah-paid exit active" : ""}${esc(urlTag)}.`;
            } else if (health.confirmingOnly) {
                sub.innerHTML = `<strong style="color:#0b4594;">⏳ Vault Funding Confirming:</strong> ${esc(vaultStatus.reason)}. Local zaps &amp; timechain withdrawals remain active.`;
            } else if (health.explorerOfflineOnly) {
                sub.innerHTML = `<strong style="color:#b45309;">⏳ Signed Proof OK • Bitcoin Explorer Offline:</strong> Station &amp; Vault reserve signatures verified locally for <strong>${C.formatNahInt(health.owedBig)}</strong> across active Pockets (public Bitcoin explorer unreachable — new Top-Ups pause until on-chain Vault balance is confirmed). Min zap/tap: <strong>${C.formatNahInt(minTapBig)}</strong>${esc(urlTag)}.`;
            } else {
                const fixUrlBtn = buildSafeBoundSwitchBtn(activePocketStationUrl, urlBind, "data-switch-station", "SWITCH TO BOUND URL");
                sub.innerHTML = `<span style="color:#be123c;">⚠️ <strong>Reserve Warning:</strong> ${esc(health.reason)}</span>${fixUrlBtn}`;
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

        const myConnSeq = ++stationConnectSeq;
        const reqStartedAtMs = Date.now();
        const isStationSwitch = normUrl !== activePocketStationUrl;
        if (inp) inp.value = normUrl;
        if (connectBtn) {
            connectBtn.disabled = true;
            connectBtn.textContent = "SWITCHING...";
        }
        if (sub && (!silent || !pocketStationInfo || isStationSwitch)) {
            sub.textContent = "Cross-checking live Bitcoin Vault reserves (mempool.space + nah-core)...";
        }

        try {
            const bundle = await fetchAndVerifyStationBundle(normUrl, forceVaultRefresh, reqStartedAtMs);
            if (myConnSeq !== stationConnectSeq) return false;

            if (isStationSwitch) {
                emitPocketEvent(EVT_TEARDOWN_DRAWERS);
                resetPocketDisplayForStationSwitch();
            }

            activePocketStationUrl = normUrl;
            pocketStationInfo = bundle.info;
            pocketInfoPorCheck = bundle.infoPor;
            pocketUrlBinding = bundle.urlBind;
            pocketVaultStatus = bundle.vaultStatus;
            pocketServerOffsetSec = computeClockOffset(bundle.info.server_unix_time);

            if (canPersistBrowserPrefs()) writeStorageStr(POCKET_STATION_KEY, normUrl);

            if (bundle.health.reserveHealthy) {
                rememberVerifiedShop(normUrl);
            } else {
                renderSavedShopsBar();
            }

            applyStationHudUI(bundle.info, bundle.infoPor, bundle.vaultStatus, bundle.urlBind);

            if (unlockedAccount && C.isSessionUnlocked() && (isStationSwitch || forceVaultRefresh || !walletStateSnap)) {
                await refreshPocketState(forceVaultRefresh, bundle.info, reqStartedAtMs);
            } else if (pendingDeepLinkUri) {
                if (!unlockedAccount) renderPendingDeepLinkNotice();
                else maybeConsumePendingDeepLink();
            }
            return true;
        } catch (err) {
            if (myConnSeq !== stationConnectSeq) return false;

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
                if (sub) sub.textContent = "Could not reach Station: " + (err.message || "Network error");
            }
            if (!silent) {
                showPocketNotice(`⚠️ Could not reach <strong>${esc(normUrl)}</strong>: ${esc(err.message || "Network error")}`, true);
            }
            return false;
        } finally {
            if (myConnSeq === stationConnectSeq && connectBtn) {
                connectBtn.disabled = false;
                connectBtn.textContent = "SWITCH STATION";
            }
        }
    }

    // --- 6. POCKET ONBOARDING, UNLOCK & ZERO-KEYBOARD 3D A-Z SEED IMPORT ---
    function hideAllPocketScreens() {
        emitPocketEvent(EVT_TEARDOWN_DRAWERS);
        ["pocket-boot-placeholder", "pocket-entry-screen", "pocket-unlock-screen", "pocket-import-screen", "pocket-vault-panel"].forEach(id => {
            const el = byId(id);
            if (el) el.style.display = "none";
        });
    }

    function showPocketEntryOrUnlockScreen() {
        hideAllPocketScreens();
        hidePocketNotice();
        clearSensitiveInputs();
        const targetId = core().hasStoredVault() ? "pocket-unlock-screen" : "pocket-entry-screen";
        const el = byId(targetId);
        if (el) el.style.display = "block";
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
        for (const ch of "abcdefghijklmnopqrstuvwxyz") {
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
            box.innerHTML = `<span style="color:#94a3b8; font-size:11px; width:100%; text-align:center;">Tap 3D keycaps below then tap the matching word chip (phone keyboard stays closed)...</span>`;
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
            strip.innerHTML = `<span style="color:#be123c; font-size:11px; font-weight:700;">⏳ Loading verified seed word dictionary...</span>`;
            return;
        }
        if (importWords.length >= 24) {
            strip.innerHTML = `<span style="color:#059669; font-size:11px; font-weight:700;">✓ 24 words selected — create your Pocket password below.</span>`;
            return;
        }
        if (!touchPrefix) {
            strip.innerHTML = `<span style="color:#64748b; font-size:11px;">Tap 1–4 letters below to filter official Bitcoin seed words...</span>`;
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
            const isExact = (word === touchPrefix);
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bip39-suggest-btn" + (isSingle ? " single-match" : (isExact ? " exact-match" : ""));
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
        await withButtonBusy(btn, "🔐 ENCRYPTING (600,000 ROUNDS)...", async () => {
            try {
                const copy = importWords.slice();
                const res = await C.importAndEncryptTaprootWallet(copy, p1, wantSave);
                copy.fill("");
                clearImportPadState();
                clearSensitiveInputs();
                unlockedAccount = res.account;
                isStatelessSession = !wantSave || !res.persisted;
                if (!isStatelessSession) {
                    writeStorageStr(POCKET_STATION_KEY, activePocketStationUrl);
                    persistSavedShopsIfAllowed();
                    persistZapPeersIfAllowed();
                }
                await openUnlockedPocketPanel();
                const queuedLinkSuffix = (!navigator.onLine && pendingDeepLinkUri)
                    ? " Your queued payment link will open automatically once connected."
                    : "";
                if (wantSave && !res.persisted) {
                    const offlineSuffix = !navigator.onLine
                        ? " Turn OFF Airplane Mode when ready to sync." + queuedLinkSuffix
                        : "";
                    showPocketNotice("⚠️ Browser storage is unavailable in Private Browsing — opened in One-Time RAM Session Mode. Use a <strong>normal Safari / browser tab</strong> to keep your encrypted Pocket saved." + offlineSuffix);
                } else if (!navigator.onLine) {
                    showPocketNotice("✈️ Pocket encrypted with AES-256-GCM! Turn OFF Airplane Mode to sync your Station balance." + queuedLinkSuffix);
                }
            } catch (err) {
                showPocketNotice("❌ " + esc(err.message || "Import failed"), true);
            }
        }, "🔐 ENCRYPT & OPEN POCKET (bc1p)");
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
        await withButtonBusy(btn, "🔐 UNLOCKING...", async () => {
            try {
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
            }
        }, "🔓 UNLOCK POCKET");
    }

    function finishPocketSessionTeardown({ wipeVault = false, clearBoardCache = false } = {}) {
        pocketSyncSeq++;
        zapBoardSeq++;
        emitPocketEvent(EVT_TEARDOWN_DRAWERS);
        if (wipeVault) {
            core().wipeStoredVaultAndSession();
            clearBrowserStationPrefs();
        } else {
            core().lockSessionRamKey();
            if (isStatelessSession) savedZapPeers = [];
        }
        unlockedAccount = null;
        isStatelessSession = false;
        resetUnlockedPocketDom({ isOffline: false, clearBoardCache });
        showPocketEntryOrUnlockScreen();
    }

    function lockPocketSession(isAuto = false) {
        if (!isAuto && isStatelessSession) {
            if (!confirm("One-Time RAM Session Mode is active. Locking wipes this wallet from memory and requires your 12 seed words next time. Lock now?")) {
                return;
            }
        }
        finishPocketSessionTeardown({ wipeVault: false, clearBoardCache: false });
        if (isAuto) {
            showPocketNotice("🔒 Pocket locked automatically due to inactivity or screen lock.");
        }
    }

    function wipePocketPrompt() {
        if (!confirm("Remove this Pocket wallet from your browser? Make sure you have your 12 seed words written on physical paper before continuing.")) {
            return;
        }
        finishPocketSessionTeardown({ wipeVault: true, clearBoardCache: true });
    }

    // --- 7. UNLOCKED POCKET DASHBOARD, COMMUNITY ZAP HUB & VERIFIED RECEIPTS ---
    async function openUnlockedPocketPanel() {
        const C = core();
        hideAllPocketScreens();
        hidePocketNotice();
        C.refreshSessionTimeout(handleAutoSessionTimeout);

        const onlineNow = navigator.onLine;
        resetUnlockedPocketDom({ isOffline: !onlineNow, clearBoardCache: false });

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
            addrEl.innerHTML = formatAddressHighlight(unlockedAccount.address);
        }

        renderCommunityZapCircle();

        if (onlineNow) {
            await refreshPocketState(false);
        }
        maybeConsumePendingDeepLink();
    }

    function formatPocketBoundsSubtitle({ isColdReg, balBig, maxPartialBig, maxSendBig, minFloorBig, openFloorBig, cdSec, nextNonce }) {
        const C = core();
        if (isColdReg) {
            return "❄️ Station Cold Register (net counter sales sweep to Bitcoin Cold Storage)";
        }
        if (balBig === 0n) {
            return cdSec > 0
                ? `0 nahs • Cooldown: ${cdSec}s`
                : `Open with ${C.formatNahInt(openFloorBig)}+ via Top Up or Zap Link`;
        }
        if (maxPartialBig === 0n) {
            if (cdSec > 0) return `At ${C.formatNahInt(minFloorBig)} minimum open balance • Cooldown: ${cdSec}s`;
            return maxSendBig > 0n
                ? `At minimum open balance — add nah for small zaps, or MAX sends all (${C.formatNahInt(maxSendBig)})`
                : "At minimum open balance — add more nah to send small zaps";
        }
        if (cdSec > 0) {
            return `Small zaps up to ${C.formatNahInt(maxPartialBig)} (all: ${C.formatNahInt(maxSendBig)}) • Cooldown: ${cdSec}s`;
        }
        return maxPartialBig === maxSendBig
            ? `Spendable in 1 tap: ${C.formatNahInt(maxSendBig)} • Step #${nextNonce}`
            : `Small zaps: up to ${C.formatNahInt(maxPartialBig)} • Full send: ${C.formatNahInt(maxSendBig)}`;
    }

    async function refreshPocketState(forceVaultRefresh = false, prefetchedInfo = null, prefetchedInfoStartedAtMs = null) {
        if (!unlockedAccount || !navigator.onLine) return false;
        const C = core();
        const addr = unlockedAccount.address;
        const stUrl = activePocketStationUrl;
        const mySeq = ++pocketSyncSeq;
        const stateReqStartedAtMs = Date.now();
        const infoReqStartedAtMs = (prefetchedInfo && prefetchedInfoStartedAtMs)
            ? prefetchedInfoStartedAtMs
            : stateReqStartedAtMs;

        try {
            await C.ensureNumsColdAddress();
            let info, st;
            if (prefetchedInfo) {
                info = prefetchedInfo;
                st = await fetchStationJson(stUrl, `/station/v1/state/${encodeURIComponent(addr)}`);
            } else {
                [info, st] = await Promise.all([
                    fetchStationJson(stUrl, "/station/v1/info"),
                    fetchStationJson(stUrl, `/station/v1/state/${encodeURIComponent(addr)}`)
                ]);
            }
            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return false;

            const snap = await verifyStationSnapshot({
                stationUrl: stUrl,
                info,
                state: st,
                userAddress: addr,
                forceVaultRefresh,
                requestStartedAtMs: infoReqStartedAtMs,
                stateRequestStartedAtMs: stateReqStartedAtMs
            });
            if (mySeq !== pocketSyncSeq || !isUnlockedFor(addr) || stUrl !== activePocketStationUrl) return false;

            pocketStationInfo = info;
            pocketInfoPorCheck = snap.infoPor;
            pocketUrlBinding = snap.urlBind;
            pocketVaultStatus = snap.vaultStatus;
            walletStateSnap = st;
            lastPorCheck = snap.leafPor;
            pocketServerOffsetSec = computeClockOffset(st.server_unix_time);
            lastPocketSyncAt = Date.now();

            if (snap.crossConsistent && snap.health.reserveHealthy) {
                rememberVerifiedShop(stUrl);
            }

            applyStationHudUI(info, snap.infoPor.ok ? snap.infoPor : snap.leafPor, snap.vaultStatus, snap.urlBind);

            const isColdReg = isColdRegisterUnlocked();
            const maxSendBig = C.parseNonNegBigInt(st.pocket_bounds && st.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;
            const maxPartialBig = C.parseNonNegBigInt(st.pocket_bounds && st.pocket_bounds.max_partial_send_nah, C.MAX_NAH_SUPPLY) ?? 0n;
            const minFlBig = getPolicyBound(info, "min_pocket_balance_nah", 1n);
            const openFlBig = getEffectiveOpenFloor(info);
            const cdSec = Math.max(Number(st.cooldown_remaining_sec || 0), Number(st.withdraw_cooldown_remaining_sec || 0));
            const nextNonce = (st.pocket_sync && st.pocket_sync.next_auth_nonce) || 1;

            const balEl = byId("pocket-nah-bal");
            const subEl = byId("pocket-bounds-sub");
            if (balEl) balEl.textContent = C.formatNahInt(snap.balBig);
            if (subEl) {
                subEl.textContent = formatPocketBoundsSubtitle({
                    isColdReg,
                    balBig: snap.balBig,
                    maxPartialBig,
                    maxSendBig,
                    minFloorBig: minFlBig,
                    openFloorBig: openFlBig,
                    cdSec,
                    nextNonce
                });
            }

            if (isColdReg) {
                const msgBox = byId("pocket-status-msg");
                const hasVisibleError = Boolean(msgBox && msgBox.style.display !== "none" && msgBox.classList.contains("notice-error"));
                if (!hasVisibleError) {
                    showPocketNotice(
                        `❄️ <strong>Station Cold Register Imported:</strong> This <span class="inline-code">bc1p</span> address is this Station's <span class="inline-code">STATION_COLD_ADDRESS</span>. Counter sales to it sweep automatically to Bitcoin Cold Storage — use <strong>🏪 MERCHANT</strong> for counter QRs, <a href="https://nahkahmotors.com" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700;">nahkahmotors.com ↗</a> to spend on-chain Cold coins, and a separate daily Cool Wallet for Pocket zapping.`,
                        false
                    );
                }
            }

            renderPorVerificationStatus(snap.health, snap.leafPor, snap.vaultStatus, snap.urlBind, st.por_proof);
            renderPendingActivity(st.pending_deposits || [], st.pending_withdrawals || []);
            await renderVerifiedTransferHistory(st.recent_transfers || [], info.station_pubkey_hex || st.station_pubkey_hex, addr);
            renderCommunityZapCircle();
            refreshZapBoard(forceVaultRefresh).catch(() => {});
            maybeConsumePendingDeepLink();
            return true;
        } catch (err) {
            if (mySeq === pocketSyncSeq && isUnlockedFor(addr)) {
                showPocketNotice("⚠️ Sync error: " + esc(err.message || "Could not load Pocket state"), true);
            }
            return false;
        }
    }

    function renderPorVerificationStatus(health, porCheck, vaultStatus, urlBind, rawProof) {
        const C = core();
        const badge = byId("pocket-por-badge");
        const box = byId("pocket-por-box");
        if (!badge) return;

        const backedOk = health.reserveHealthy;
        const confirmingOk = health.confirmingOnly;
        const offlineSchnorrOk = health.explorerOfflineOnly;

        badge.className = "pill-badge " + (backedOk ? "pill-green" : (confirmingOk ? "pill-cyan" : "pill-amber"));
        badge.textContent = backedOk
            ? "🛡️ BITCOIN VAULT PROOF: VERIFIED"
            : (confirmingOk
                ? "⏳ VAULT TX CONFIRMING (TAP FOR DETAILS)"
                : (offlineSchnorrOk
                    ? "⏳ PROOF SIGNED • BITCOIN CHECK OFFLINE"
                    : "⚠️ RESERVE PROOF: TAP TO INSPECT"));

        if (box) {
            const rootHex = (rawProof && rawProof.por_root_hex) || "";
            const vAddr = (pocketStationInfo && pocketStationInfo.vault_address) || (rawProof && rawProof.vault_address) || "";
            const timechainLine = (health.vaultReachable && vaultStatus && vaultStatus.confirmedVaultNah !== null)
                ? `<div>• 2-Source Timechain Check (mempool.space + nah-core): <strong style="color:${health.vaultCovers ? "#34d399" : "#fda4af"};">${C.formatNahInt(vaultStatus.confirmedVaultNah)} verified</strong>${vaultStatus.netPendingNah !== 0n ? ` (mempool delta: ${vaultStatus.netPendingNah > 0n ? "+" : "-"}${C.formatNahInt(vaultStatus.netPendingNah < 0n ? -vaultStatus.netPendingNah : vaultStatus.netPendingNah)})` : ""}</div>`
                : `<div>• 2-Source Timechain Check: <span style="color:#fada5e;">Explorer unreachable — live on-chain balance unverified (Station reported ${C.formatNahInt(health.reportedVaultBig)})</span></div>`;

            const urlLine = (urlBind && urlBind.privateUnbound)
                ? `<div>• URL Binding: <span style="color:#f4a261;">Private / Unbound URL (Vault key verified)</span></div>`
                : `<div>• URL Binding: <strong style="color:${health.urlOk ? "#34d399" : "#fda4af"};">${health.urlOk ? "Verified (" + esc(activePocketStationUrl) + ")" : esc((urlBind && urlBind.reason) || "URL mismatch")}</strong></div>`;

            const reasonText = backedOk
                ? "1-for-1 Reserve Tree & 2-Source Bitcoin Timechain Vault Verified"
                : (offlineSchnorrOk
                    ? "Signed Station & Vault Reserve Proof Verified Locally (Bitcoin Explorer Unreachable)"
                    : health.reason);

            const headColor = backedOk
                ? "#34d399"
                : ((confirmingOk || offlineSchnorrOk) ? "#fada5e" : "#fda4af");

            box.innerHTML = `
                <div style="color:${headColor}; font-weight:700; margin-bottom:5px;">
                    ${backedOk ? "✓ " : ((confirmingOk || offlineSchnorrOk) ? "⏳ " : "⚠️ ")}${esc(reasonText)}
                </div>
                <div>• Your Included Pocket Balance: <strong style="color:#00f0ff;">${C.formatNahInt((porCheck && porCheck.liabilityNah) || 0n)}</strong></div>
                <div>• Total Owed Across All Pockets: <strong>${C.formatNahInt(health.owedBig)}</strong> (${Number((porCheck && porCheck.leafCount) || 0).toLocaleString("en-US")} active Pockets)</div>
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
            <div class="pending-card pending-topup">
                <div class="flex-between" style="font-weight:700;">
                    <span style="color:#059669;">⏳ TIMECHAIN TOP-UP CONFIRMING (3 CONFS)</span>
                    <span style="font-family:var(--font-mono); color:#05224d;">+${C.formatNahInt(d.amount_nah)}</span>
                </div>
                <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                    Coin: <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(d.txid || "").slice(0, 10))}...:${Number(d.vout || 0)} ↗</a>
                </div>
            </div>
        `).join("");

        const wdHtml = wds.map(w => {
            const cancelBtn = w.status === "PREPARED"
                ? `<button type="button" data-cancel-wid="${esc(w.withdrawal_id)}" class="btn-coral btn-compact" style="font-size:10px; margin-top:6px;">✕ CANCEL PREPARED LOCK</button>`
                : "";
            return `
                <div class="pending-card">
                    <div class="flex-between" style="font-weight:700;">
                        <span style="color:#0b4594;">⏳ TIMECHAIN WITHDRAWAL (${esc(w.status)})</span>
                        <span style="font-family:var(--font-mono); color:#be123c;">-${C.formatNahInt(w.amount_nah)}</span>
                    </div>
                    <div style="font-size:10.5px; color:#475569; margin-top:2px;">
                        To: ${shortAddress(w.recipient_address)} • Tx: <a href="https://mempool.space/tx/${esc(w.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">${esc(String(w.txid || "").slice(0, 12))}... ↗</a>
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
        if (btnEl && btnEl.disabled) return false;
        let ok = false;
        await withButtonBusy(btnEl, "CANCELLING...", async () => {
            try {
                await postSignedPocketAction({
                    path: "/station/v1/pocket/withdraw/cancel",
                    action: "withdraw_cancel",
                    parts: [wid],
                    payload: { withdrawal_id: wid }
                });
                await refreshPocketState(false);
                emitPocketEvent(EVT_WITHDRAW_LOCK_CLEARED, { withdrawalId: wid });
                ok = true;
            } catch (err) {
                showPocketNotice("⚠️ " + esc(err.message || "Could not cancel withdrawal"), true);
            }
        }, "✕ CANCEL PREPARED LOCK");
        return ok;
    }

    function renderZapPeerRowHtml({ handle, subHtml, actionHtml }) {
        return `
            <div class="zap-peer-row">
                <div class="zap-peer-meta">
                    <div class="zap-peer-handle">${esc(handle)}</div>
                    <div class="zap-peer-addr">${subHtml}</div>
                </div>
                <div class="zap-peer-actions">${actionHtml}</div>
            </div>
        `;
    }

    function renderCommunityZapCircle() {
        const C = core();
        const box = byId("pocket-zap-circle-list");
        if (!box) return;

        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const coldAddr = getStationColdAddress();
        const myIsColdReg = isColdRegisterUnlocked();
        const merged = [];
        const seen = new Set();

        for (const sp of savedZapPeers) {
            if (!sp || sp.address === myAddr || C.getForbiddenRecipientReason(sp.address, pocketStationInfo)) continue;
            seen.add(sp.address);
            const isRemoteSt = Boolean(sp.stationUrl && sp.stationUrl !== activePocketStationUrl);
            let zapTarget = sp.address;
            if (isRemoteSt) {
                try {
                    zapTarget = C.encodeNahPaymentUri({ recipientAddress: sp.address, stationUrl: sp.stationUrl });
                } catch (e) {
                    zapTarget = sp.address;
                }
            }
            merged.push({
                address: sp.address,
                zapTarget,
                handle: sp.handle || "Saved Peer",
                isSaved: true,
                subNote: isRemoteSt
                    ? `🌐 ${formatShopChipLabel(sp.stationUrl)}`
                    : (sp.address === coldAddr ? "Station Register" : "Saved in Zap Circle")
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
                zapTarget: peer,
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
            const zapBtn = myIsColdReg
                ? ""
                : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(item.zapTarget)}">⚡ ZAP</button>`;
            return renderZapPeerRowHtml({
                handle: item.handle,
                subHtml: `${shortAddress(item.address)} • ${esc(item.subNote)}`,
                actionHtml: `${zapBtn}${auxBtn}`
            });
        }).join("");
    }

    function renderZapBoardList(peersList) {
        const box = byId("pocket-zap-board-list");
        if (!box) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const myIsColdReg = isColdRegisterUnlocked();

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
                : (myIsColdReg
                    ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(item.address)}">📋 COPY</button>`
                    : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(item.address)}">⚡ ZAP</button>`);
            return renderZapPeerRowHtml({
                handle,
                subHtml: `${shortAddress(item.address)} • Checked in ${esc(formatLocalTime(item.lastTs))}`,
                actionHtml
            });
        }).join("");
    }

    async function refreshZapBoard(forceRefresh = false) {
        const C = core();
        const box = byId("pocket-zap-board-list");
        if (!box || !pocketStationInfo || !navigator.onLine) return;

        const stUrl = activePocketStationUrl;
        const stPubkey = String(pocketStationInfo.station_pubkey_hex || "").trim();
        const coldAddr = getStationColdAddress();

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
            const st = await fetchStationJson(stUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`);
            if (myBoardSeq !== zapBoardSeq || stUrl !== activePocketStationUrl) return;

            const seen = new Set();
            const peers = [];
            for (const tx of (st.recent_transfers || [])) {
                if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
                if (String(tx.recipient_address || "").trim().toLowerCase() !== coldAddr) continue;
                const sender = String(tx.sender_address || "").trim().toLowerCase();
                if (!sender || sender === coldAddr || seen.has(sender)) continue;
                if (!C.isValidP2trAddress(sender) || C.getForbiddenRecipientReason(sender, pocketStationInfo)) continue;
                if (!(await C.verifyPaymentReceipt(tx, stPubkey))) continue;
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

    async function prepareBoardCheckInUri() {
        touchActivity();
        if (!unlockedAccount) return "";
        if (!(await ensurePocketStationReady("send")) || !pocketStationInfo) return "";
        const C = core();

        const coldAddr = getStationColdAddress();
        if (!C.isValidP2trAddress(coldAddr) || C.getForbiddenRecipientReason(coldAddr, pocketStationInfo)) {
            showPocketNotice("⚠️ This Station has not configured a personal <span class='inline-code'>STATION_COLD_ADDRESS</span> for its register board yet.", true);
            return "";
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
                `💡 <strong>Keep Your Pocket Open When Checking In:</strong> Hold at least <strong>${C.formatNahInt(reqOpenCheckInBig)}</strong> in your Pocket before checking in (${C.formatNahInt(minTapBig)} check-in tap${feePartTxt} + ${C.formatNahInt(minFlBig)} minimum open balance) so members on this Station can zap you back.`,
                true
            );
            return "";
        }

        return C.encodeNahPaymentUri({
            recipientAddress: coldAddr,
            amountNah: minTapBig,
            stationUrl: activePocketStationUrl,
            memo: "Zap Board Check-In"
        });
    }

    async function renderVerifiedTransferHistory(txs, stationPubkeyHex, myAddress) {
        const C = core();
        const listEl = byId("pocket-history-list");
        if (!listEl) return;
        if (!txs.length) {
            listEl.innerHTML = "No Pocket transfers yet on this Station.";
            return;
        }
        const coldAddr = getStationColdAddress();
        const myIsColdReg = Boolean(
            (walletStateSnap && walletStateSnap.is_cold_register) ||
            (coldAddr && myAddress === coldAddr)
        );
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
            const isColdCounterSale = Boolean(isColdPeer || (myIsColdReg && rAddr === myAddress));
            const savedHandle = !isDeposit ? findSavedPeerHandle(peer) : "";
            const peerLabel = isDeposit
                ? "Bitcoin Timechain Top-Up"
                : (isIncoming ? "From: " : "To: ") + (
                    savedHandle
                        ? `${esc(savedHandle)} (${shortAddress(peer)})`
                        : (isColdPeer ? `Station Register (${shortAddress(peer)})` : shortAddress(peer))
                );

            const opFeeBig = C.parseNonNegBigInt(tx.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const feeNote = opFeeBig > 0n ? ` (fee: ${C.formatNahInt(opFeeBig)})` : "";
            const matchCode = C.formatReceiptMatchCode(tx.transfer_id);

            const canZapPeer = !myIsColdReg && railUpper === "POCKET_TO_POCKET" &&
                peer && peer !== myAddress && !isColdPeer &&
                C.isValidP2trAddress(peer) && !C.getForbiddenRecipientReason(peer, pocketStationInfo);
            const zapBtnHtml = canZapPeer
                ? `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(peer)}" style="padding:2px 8px; font-size:9.5px;">${isIncoming ? "⚡ ZAP BACK" : "⚡ ZAP"}</button>`
                : "";

            rows.push(`
                <div class="receipt-row">
                    <div class="flex-between" style="font-weight:700;">
                        <span style="color:#05224d;">${esc(formatRailLabel(railUpper, isColdCounterSale))} <span class="receipt-code-tag">${esc(matchCode)}</span> ${sigOk ? '<span style="color:#059669;">✓</span>' : '<span style="color:#be123c;">⚠️</span>'}</span>
                        <span style="font-family:var(--font-mono); color:${col}; white-space:nowrap;">${sign}${C.formatNahInt(tx.amount_nah)}</span>
                    </div>
                    <div class="flex-between" style="color:#64748b; font-size:10.5px; margin-top:3px;">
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
            const rawVal = addrInp ? addrInp.value : "";
            const cleanCandidate = String(rawVal || "").trim().toLowerCase();
            const hintedSt = (addrInp && addrInp.dataset.stationBoundAddr === cleanCandidate && addrInp.dataset.stationUrl)
                ? addrInp.dataset.stationUrl
                : "";
            saveOrUpdateZapPeer(rawVal, nameInp ? nameInp.value : "", hintedSt);
            if (addrInp) {
                addrInp.value = "";
                addrInp.dataset.stationUrl = "";
                addrInp.dataset.stationBoundAddr = "";
            }
            if (nameInp) nameInp.value = "";
            hidePocketNotice();
            refreshAllPeerViews();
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

    setTimeout(() => {
        try {
            if (!generateQrSvg("https://pay.nahkahmotors.com/#nah:selftest").startsWith("<svg")) {
                throw new Error("SVG QR self-test fault");
            }
        } catch (err) {
            console.error("NahPayPocket QR self-test notice:", err);
        }
    }, 0);

    const pocketApi = {
        DEFAULT_STATION_URL,
        POCKET_STATION_KEY,
        POS_STATION_KEY,
        HIGH_MINER_FEE_WARN_SATS,
        EVT_TEARDOWN_DRAWERS,
        EVT_UNLOCK_DEEPLINK,
        EVT_WITHDRAW_LOCK_CLEARED,
        byId,
        esc,
        readStorageStr,
        writeStorageStr,
        bindEnterKey,
        scrollElementIntoViewSmooth,
        withButtonBusy,
        setNoticeBox,
        initTactilePressEngine,
        shortAddress,
        formatAddressHighlight,
        renderQrModeStage,
        renderErrorNoticeHtml,
        buildAcquireNahLinksHtml,
        formatInputDigitsAsNah,
        formatLocalTime,
        formatFeeRatePlain,
        getPolicyBound,
        getEffectiveOpenFloor,
        getStationColdAddress,
        getPocketBalanceBig,
        isTimechainRailPreference,
        isColdRegisterUnlocked,
        checkPocketDebitFeasibility,
        resolveQuotedPocketBalance,
        getLivePocketCooldowns,
        checkExpiredPreparedLock,
        formatShopChipLabel,
        buildSafeBoundSwitchBtn,
        canPersistPosStation,
        copyTextWithFeedback,
        fetchStationJson,
        postStationJson,
        fetchPocketL1Coins,
        withPocketActionBusy,
        postSignedPocketAction,
        fetchAndVerifyStationBundle,
        getPocketStationGate,
        ensurePocketStationReady,
        connectPocketStation,
        updateAirgapBar,
        showPocketNotice,
        hidePocketNotice,
        clearAddressBarDeepLink,
        renderPendingDeepLinkNotice,
        touchActivity,
        maskImportChips,
        resetPasswordFields,
        clearSensitiveInputs,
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
        prepareBoardCheckInUri,
        handleAddZapPeerForm,
        removeSavedShop,
        removeSavedZapPeer,
        loadSavedShopsFromStorage,
        loadSavedZapPeersFromStorage,
        renderSavedShopsBar,
        findSavedPeer,
        findSavedPeerHandle,
        isUnlockedFor,
        isPocketActionBusy: () => pocketActionBusyCount > 0,
        getLastPocketSyncAt: () => lastPocketSyncAt,
        getActivePocketStationUrl: () => activePocketStationUrl,
        setActivePocketStationUrl: (u) => { activePocketStationUrl = u; },
        getPocketStationInfo: () => pocketStationInfo,
        getUnlockedAccount: () => unlockedAccount,
        getWalletStateSnap: () => walletStateSnap,
        getPendingDeepLinkUri: () => pendingDeepLinkUri,
        setPendingDeepLinkUri: (u) => { pendingDeepLinkUri = String(u || ""); }
    };

    Object.freeze(pocketApi);
    window.NahPayPocket = pocketApi;
})();
