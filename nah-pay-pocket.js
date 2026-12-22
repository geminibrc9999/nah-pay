// ============================================================================
// NAH-PAY-POCKET.JS (v3.8): LAYER 2 POCKET STATE, QR ENGINE, POR GATE & ZAP HUB
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict 1-Way DAG
// Load Order: keys (1A) -> core (1B) -> nah-pay-pocket.js (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const DEFAULT_STATION_URL = "https://station.nahkahmotors.com";
    const POCKET_STATION_KEY = "nah_pay_active_station_v1";
    const POS_STATION_KEY = "nah_pay_pos_station_v1";
    const SAVED_SHOPS_KEY = "nah_pay_saved_stations_v1";
    const SAVED_PEERS_KEY = "nah_pay_zap_peers_v1";

    const EVT_TEARDOWN_DRAWERS = "nahpay:teardown-drawers";
    const EVT_UNLOCK_DEEPLINK = "nahpay:unlock-deeplink";
    const EVT_WITHDRAW_LOCK_CLEARED = "nahpay:withdraw-lock-cleared";

    const HIGH_MINER_FEE_WARN_SATS = 5000;
    const VAULT_L1_CACHE_TTL_MS = 15000;
    const VAULT_L1_NEG_CACHE_TTL_MS = 2500;
    const POS_VAULT_BG_TTL_MS = 30000;
    const ZAP_BOARD_CACHE_TTL_MS = 18000;
    const MAX_CLOCK_OFFSET_SEC = 600;
    const MAX_SAVED_SHOPS = 8;
    const MAX_SAVED_PEERS = 24;

    const SATFLOW_NAH_URL = "https://www.satflow.com/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND";
    const UNISAT_NAH_URL = "https://unisat.io/market/v2/runes/NAH%E2%80%A2SOVEREIGN%E2%80%A2DIAMOND";
    const COOL_WALLET_URL = "https://nahkahmotors.com";

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core verification module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    const byId = (id) => document.getElementById(id);
    const esc = (v) => core().escapeHtml(v);

    // --- 1. MODULE STATE (STATION, RESERVE HEALTH, SESSION & ZAP HUB) ---
    let activePocketStationUrl = DEFAULT_STATION_URL;
    let pocketStationInfo = null;
    let pocketUrlBinding = null;
    let pocketReserveHealth = null;
    let serverClockOffsetSec = 0;
    let stationConnectSeq = 0;

    let unlockedAccount = null;
    let isStatelessSession = false;
    let walletStateSnap = null;
    let walletSnapClientMs = 0;
    let walletPorLeafCheck = null;
    let lastPocketSyncAt = 0;
    let pocketSyncSeq = 0;
    let pocketActionBusy = false;
    let autoExpirySyncInFlight = false;

    let pendingDeepLinkUri = "";
    let savedShops = [];
    let savedZapPeers = [];
    let cachedBoardTransfers = { key: "", ts: 0, rows: [] };

    let importWords = [];
    let importTouchPrefix = "";
    let importChipsAreMasked = false;
    let importValidationSeq = 0;

    const VAULT_STATUS_CACHE = new Map();

    // --- 2. TACTILE PRESS ENGINE, STORAGE, FORMATTING & CLIPBOARD HELPERS ---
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
            if (!e.target || typeof e.target.closest !== "function") return;
            const btn = e.target.closest(PRESS_SEL);
            if (btn && !btn.disabled) {
                pressedEl = btn;
                btn.classList.add("is-pressed");
            }
        }, { passive: true });
        ["pointerup", "pointercancel", "pointerleave", "scroll"].forEach((evt) => {
            window.addEventListener(evt, clearPressed, { passive: true });
        });
    }

    function readStorageStr(key) {
        try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
    }

    function writeStorageStr(key, val) {
        try {
            if (val === "" || val === null || val === undefined) localStorage.removeItem(key);
            else localStorage.setItem(key, String(val));
            return true;
        } catch (e) {
            return false;
        }
    }

    function canPersistPosStation() {
        return !isStatelessSession;
    }

    function resolveEl(elOrId) {
        return typeof elOrId === "string" ? byId(elOrId) : elOrId;
    }

    function scrollElementIntoViewSmooth(elOrId) {
        const el = resolveEl(elOrId);
        if (!el) return;
        setTimeout(() => {
            try {
                const rect = el.getBoundingClientRect();
                if (rect.top < 12 || rect.bottom > window.innerHeight - 12) {
                    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
                }
            } catch (e) {}
        }, 40);
    }

    function setNoticeBox(elOrId, htmlMsg, isError = false, scrollMode = "none") {
        const el = resolveEl(elOrId);
        if (!el) return;
        const clean = String(htmlMsg || "").trim();
        if (!clean) {
            el.style.display = "none";
            el.innerHTML = "";
            el.classList.remove("notice-error");
            return;
        }
        el.classList.toggle("notice-error", Boolean(isError));
        el.innerHTML = clean;
        el.style.display = "block";
        if (scrollMode === "always") {
            scrollElementIntoViewSmooth(el);
        }
    }

    function renderErrorNoticeHtml(msg) {
        return `<div class="notice-box notice-error notice-tight">❌ ${esc(msg || "Operation failed")}</div>`;
    }

    function showPocketNotice(htmlMsg, isError = false) {
        setNoticeBox("pocket-status-msg", htmlMsg, isError, isError ? "always" : "none");
    }

    function hidePocketNotice() {
        if (pendingDeepLinkUri) {
            renderPendingDeepLinkNotice(false);
            return;
        }
        setNoticeBox("pocket-status-msg", "");
    }

    function bindEnterKey(elOrId, handler) {
        const el = resolveEl(elOrId);
        if (!el || typeof handler !== "function") return;
        el.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.isComposing && !e.repeat) {
                e.preventDefault();
                handler();
            }
        });
    }

    async function withButtonBusy(btnOrId, busyLabel, asyncFn, restoreLabel = null) {
        const btn = resolveEl(btnOrId);
        if (btn && btn.disabled) return;
        const prevText = btn ? (restoreLabel !== null ? restoreLabel : btn.textContent) : "";
        try {
            if (btn) {
                btn.disabled = true;
                if (busyLabel) btn.textContent = busyLabel;
            }
            return await asyncFn();
        } finally {
            if (btn) {
                btn.disabled = false;
                if (prevText) btn.textContent = prevText;
            }
        }
    }

    function copyTextWithFeedback(textToCopy, btnOrId = null, copiedLabel = "✓ COPIED!") {
        const str = String(textToCopy ?? "");
        if (!str) return;
        const btn = resolveEl(btnOrId);
        const flashDone = () => {
            if (!btn) return;
            const orig = btn.dataset.origCopyLabel || btn.textContent;
            btn.dataset.origCopyLabel = orig;
            btn.textContent = copiedLabel;
            if (btn._copyTimer) clearTimeout(btn._copyTimer);
            btn._copyTimer = setTimeout(() => {
                btn.textContent = orig;
                delete btn.dataset.origCopyLabel;
            }, 2100);
        };
        const fallbackCopy = () => {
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
                flashDone();
            } catch (e) {}
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(str).then(flashDone).catch(fallbackCopy);
        } else {
            fallbackCopy();
        }
    }

    function formatInputDigitsAsNah(inpEl) {
        if (!inpEl) return;
        const digits = String(inpEl.value || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 14);
        inpEl.value = digits ? BigInt(digits).toLocaleString("en-US") : "";
    }

    function formatAddressHighlight(addr) {
        const raw = String(addr || "").trim();
        if (!raw || raw.length < 16) return esc(raw || "...");
        return `<span class="addr-edge">${esc(raw.slice(0, 6))}</span>${esc(raw.slice(6, -6))}<span class="addr-edge">${esc(raw.slice(-6))}</span>`;
    }

    function shortAddress(addr) {
        const raw = String(addr || "").trim();
        if (!raw) return "";
        const s = raw.length > 18 ? `${raw.slice(0, 8)}...${raw.slice(-6)}` : raw;
        return esc(s);
    }

    function formatShopChipLabel(stationUrl) {
        try {
            const u = new URL(String(stationUrl || "").trim());
            const path = (u.pathname && u.pathname !== "/") ? u.pathname.replace(/\/+$/, "") : "";
            const port = u.port ? `:${u.port}` : "";
            return `${u.hostname}${port}${path}`;
        } catch (e) {
            return String(stationUrl || "").replace(/^https?:\/\//i, "");
        }
    }

    function formatFeeRatePlain(feePpm) {
        const ppm = Math.max(0, Math.floor(Number(feePpm) || 0));
        if (ppm === 0) return "0 nah (Free)";
        const pct = (ppm / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        return `${pct}% (${ppm.toLocaleString("en-US")} / 1M, min 1 nah)`;
    }

    function formatLocalTime(unixSec) {
        const n = Number(unixSec || 0);
        if (!Number.isFinite(n) || n <= 0) return "Just now";
        try {
            return new Date(n * 1000).toLocaleString([], {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit"
            });
        } catch (e) {
            return "Confirmed";
        }
    }

    function buildAcquireNahLinksHtml() {
        return `<a href="${SATFLOW_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">Satflow ↗</a> or <a href="${UNISAT_NAH_URL}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">UniSat ↗</a>`;
    }

    function buildReceiptProofUrl(stationUrl, transferId) {
        const C = core();
        const cleanTid = String(transferId || "").trim().toLowerCase();
        if (!/^[0-9a-f]{32}$/.test(cleanTid)) return "";
        try {
            const base = C.normalizeStationUrl(stationUrl || activePocketStationUrl, true);
            return `${base}/station/v1/receipt/${cleanTid}`;
        } catch (e) {
            return "";
        }
    }

    function isTimechainRailPreference(prefRail) {
        const r = String(prefRail || "").trim().toUpperCase();
        return r === "POCKET_WITHDRAW" || r === "SPONSORED_WITHDRAW" || r === "WITHDRAW" || r === "L1";
    }

    // --- 3. ZERO-DEPENDENCY ISO/IEC 18004 QR CODE SVG ENGINE (V1–V16, ECC M/L) ---
    const QR_ALIGN_COORDS = [
        [],
        [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
        [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
        [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66],
        [6, 26, 48, 70], [6, 26, 50, 74]
    ];
    // [ecCodewordsPerBlock, totalBlocks] for Versions 1..16
    const QR_ECC_L_SPECS = [
        null,
        [7, 1], [10, 1], [15, 1], [20, 1], [26, 1], [18, 2], [20, 2], [24, 2],
        [30, 2], [18, 4], [20, 4], [24, 4], [26, 4], [30, 4], [22, 6], [24, 6]
    ];
    const QR_ECC_M_SPECS = [
        null,
        [10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4],
        [22, 5], [26, 5]
    ];

    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    (function initGaloisTables() {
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

    function rsComputeRemainder(dataBytes, degree) {
        const gen = new Uint8Array(degree);
        gen[degree - 1] = 1;
        let root = 1;
        for (let i = 0; i < degree; i++) {
            for (let j = 0; j < degree; j++) {
                gen[j] = gfMul(gen[j], root) ^ (j + 1 < degree ? gen[j + 1] : 0);
            }
            root = gfMul(root, 0x02);
        }
        const rem = new Uint8Array(degree);
        for (let i = 0; i < dataBytes.length; i++) {
            const factor = dataBytes[i] ^ rem[0];
            rem.copyWithin(0, 1);
            rem[degree - 1] = 0;
            if (factor !== 0) {
                for (let j = 0; j < degree; j++) rem[j] ^= gfMul(gen[j], factor);
            }
        }
        return rem;
    }

    function buildQrFunctionTemplate(ver) {
        const size = ver * 4 + 17;
        const modules = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
        const setFunc = (r, c, dark) => {
            if (r >= 0 && r < size && c >= 0 && c < size) {
                modules[r][c] = dark ? 1 : 0;
                isFunc[r][c] = 1;
            }
        };

        const placeFinder = (topR, leftC) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
                    setFunc(topR + dr, leftC + dc, dist !== 2 && dist !== 4);
                }
            }
        };
        placeFinder(0, 0);
        placeFinder(0, size - 7);
        placeFinder(size - 7, 0);

        for (let i = 8; i < size - 8; i++) {
            setFunc(6, i, (i & 1) === 0);
            setFunc(i, 6, (i & 1) === 0);
        }

        const coords = QR_ALIGN_COORDS[ver] || [];
        for (let i = 0; i < coords.length; i++) {
            for (let j = 0; j < coords.length; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0)) {
                    continue;
                }
                const cr = coords[i], cc = coords[j];
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
                    }
                }
            }
        }

        for (let i = 0; i <= 8; i++) {
            if (i !== 6) {
                setFunc(i, 8, false);
                setFunc(8, i, false);
            }
        }
        for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false);
        for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, false);
        setFunc(size - 8, 8, true);

        if (ver >= 7) {
            let rem = ver;
            for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
            const verBits = (ver << 12) | rem;
            for (let i = 0; i < 18; i++) {
                const bit = ((verBits >>> i) & 1) !== 0;
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                setFunc(b, a, bit);
                setFunc(a, b, bit);
            }
        }

        let freeModules = 0;
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (!isFunc[r][c]) freeModules++;
            }
        }
        return { size, modules, isFunc, totalCodewords: freeModules >> 3 };
    }

    function writeQrFormatBits(modules, size, eclFormatBits, mask) {
        const data = (eclFormatBits << 3) | mask;
        let rem = data;
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
        const bits = ((data << 10) | rem) ^ 0x5412;

        for (let i = 0; i <= 5; i++) modules[i][8] = (bits >>> i) & 1;
        modules[7][8] = (bits >>> 6) & 1;
        modules[8][8] = (bits >>> 7) & 1;
        modules[8][7] = (bits >>> 8) & 1;
        for (let i = 9; i < 15; i++) modules[8][14 - i] = (bits >>> i) & 1;

        for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1;
        for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = (bits >>> i) & 1;
        modules[size - 8][8] = 1;
    }

    function qrMaskBit(mask, r, c) {
        switch (mask) {
            case 0: return ((r + c) & 1) === 0;
            case 1: return (r & 1) === 0;
            case 2: return (c % 3) === 0;
            case 3: return ((r + c) % 3) === 0;
            case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0;
            case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
            case 6: return (((r * c) % 2 + (r * c) % 3) & 1) === 0;
            default: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
        }
    }

    function scoreQrMaskPenalty(m, size) {
        let penalty = 0;
        let darkCount = 0;

        const scoreFinderLikeLine = (getBit) => {
            let runColor = getBit(0);
            let runLen = 1;
            const hist = [0, 0, 0, 0, 0, 0, 0];
            if (runColor === 0) hist[0] = size;
            const pushRun = (len) => {
                hist.copyWithin(0, 1);
                hist[6] = len;
            };
            for (let i = 1; i < size; i++) {
                const bit = getBit(i);
                if (bit === runColor) {
                    runLen++;
                } else {
                    pushRun(runLen);
                    if (!runColor) {
                        const n = hist[5];
                        if (n > 0 && hist[2] === n && hist[3] === 3 * n && hist[4] === n && hist[6] >= 4 * n) penalty += 40;
                        const n2 = hist[1];
                        if (n2 > 0 && hist[2] === n2 && hist[3] === 3 * n2 && hist[4] === n2 && hist[5] === n2 && hist[0] >= 4 * n2) penalty += 40;
                    }
                    if (runLen >= 5) penalty += 3 + (runLen - 5);
                    runColor = bit;
                    runLen = 1;
                }
            }
            if (runLen >= 5) penalty += 3 + (runLen - 5);
            pushRun(runLen);
            if (runColor === 0) {
                const n = hist[5];
                if (n > 0 && hist[2] === n && hist[3] === 3 * n && hist[4] === n && hist[6] >= 4 * n) penalty += 40;
            } else {
                pushRun(size);
                const n2 = hist[1];
                if (n2 > 0 && hist[2] === n2 && hist[3] === 3 * n2 && hist[4] === n2 && hist[5] === n2 && hist[0] >= 4 * n2) penalty += 40;
            }
        };

        for (let r = 0; r < size; r++) {
            scoreFinderLikeLine(c => m[r][c]);
            for (let c = 0; c < size; c++) {
                if (m[r][c]) darkCount++;
                if (r < size - 1 && c < size - 1) {
                    const v = m[r][c];
                    if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) penalty += 3;
                }
            }
        }
        for (let c = 0; c < size; c++) scoreFinderLikeLine(r => m[r][c]);

        const total = size * size;
        const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
        if (k > 0) penalty += k * 10;
        return penalty;
    }

    function generateQrSvg(rawText) {
        const bytes = new TextEncoder().encode(String(rawText || ""));
        if (!bytes.length) return "";

        let chosen = null;
        const tryLevel = (specTable, eclFormatBits, maxVer) => {
            for (let v = 1; v <= maxVer; v++) {
                const tpl = buildQrFunctionTemplate(v);
                const [ecPerBlock, numBlocks] = specTable[v];
                const totalDataCw = tpl.totalCodewords - ecPerBlock * numBlocks;
                const ccBits = v <= 9 ? 8 : 16;
                if (4 + ccBits + bytes.length * 8 <= totalDataCw * 8) {
                    return { ver: v, tpl, ecPerBlock, numBlocks, totalDataCw, ccBits, eclFormatBits };
                }
            }
            return null;
        };

        chosen = tryLevel(QR_ECC_M_SPECS, 0, 9) || tryLevel(QR_ECC_L_SPECS, 1, 16);
        if (!chosen) {
            throw new Error("QR payload exceeds maximum QR capacity — shorten the optional note.");
        }

        const { tpl, ecPerBlock, numBlocks, totalDataCw, ccBits, eclFormatBits } = chosen;
        const { size, modules: baseModules, isFunc } = tpl;

        const bitStream = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bitStream.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(bytes.length, ccBits);
        for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

        const capBits = totalDataCw * 8;
        pushBits(0, Math.min(4, capBits - bitStream.length));
        while ((bitStream.length & 7) !== 0) bitStream.push(0);

        const dataCw = new Uint8Array(totalDataCw);
        const filledBytes = bitStream.length >> 3;
        for (let i = 0; i < filledBytes; i++) {
            let b = 0;
            for (let j = 0; j < 8; j++) b = (b << 1) | bitStream[i * 8 + j];
            dataCw[i] = b;
        }
        for (let i = filledBytes; i < totalDataCw; i++) {
            dataCw[i] = ((i - filledBytes) & 1) === 0 ? 0xec : 0x11;
        }

        const shortBlockLen = Math.floor(totalDataCw / numBlocks);
        const numLongBlocks = totalDataCw % numBlocks;
        const numShortBlocks = numBlocks - numLongBlocks;

        const dataBlocks = [];
        const ecBlocks = [];
        let offset = 0;
        for (let b = 0; b < numBlocks; b++) {
            const bLen = shortBlockLen + (b >= numShortBlocks ? 1 : 0);
            const slice = dataCw.subarray(offset, offset + bLen);
            offset += bLen;
            dataBlocks.push(slice);
            ecBlocks.push(rsComputeRemainder(slice, ecPerBlock));
        }

        const allCodewords = new Uint8Array(tpl.totalCodewords);
        let outIdx = 0;
        const maxBlockDataLen = shortBlockLen + (numLongBlocks > 0 ? 1 : 0);
        for (let i = 0; i < maxBlockDataLen; i++) {
            for (let b = 0; b < numBlocks; b++) {
                if (i < dataBlocks[b].length) allCodewords[outIdx++] = dataBlocks[b][i];
            }
        }
        for (let i = 0; i < ecPerBlock; i++) {
            for (let b = 0; b < numBlocks; b++) {
                allCodewords[outIdx++] = ecBlocks[b][i];
            }
        }

        let bitIdx = 0;
        const totalBits = allCodewords.length * 8;
        let upward = true;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let vert = 0; vert < size; vert++) {
                const r = upward ? (size - 1 - vert) : vert;
                for (let j = 0; j < 2; j++) {
                    const c = right - j;
                    if (!isFunc[r][c]) {
                        let dark = 0;
                        if (bitIdx < totalBits) {
                            dark = (allCodewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
                            bitIdx++;
                        }
                        baseModules[r][c] = dark;
                    }
                }
            }
            upward = !upward;
        }

        let bestMask = 0;
        let bestPenalty = Infinity;
        let bestGrid = null;
        for (let mask = 0; mask < 8; mask++) {
            const cand = baseModules.map(row => new Uint8Array(row));
            for (let r = 0; r < size; r++) {
                for (let c = 0; c < size; c++) {
                    if (!isFunc[r][c] && qrMaskBit(mask, r, c)) cand[r][c] ^= 1;
                }
            }
            writeQrFormatBits(cand, size, eclFormatBits, mask);
            const pen = scoreQrMaskPenalty(cand, size);
            if (pen < bestPenalty) {
                bestPenalty = pen;
                bestMask = mask;
                bestGrid = cand;
            }
        }
        if (!bestGrid) {
            bestGrid = baseModules;
            writeQrFormatBits(bestGrid, size, eclFormatBits, bestMask);
        }

        const margin = 3;
        const vbSize = size + margin * 2;
        const pathParts = [];
        for (let r = 0; r < size; r++) {
            let c = 0;
            while (c < size) {
                if (bestGrid[r][c]) {
                    let run = 1;
                    while (c + run < size && bestGrid[r][c + run]) run++;
                    pathParts.push(`M${c + margin} ${r + margin}h${run}v1h-${run}z`);
                    c += run;
                } else {
                    c++;
                }
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vbSize} ${vbSize}" shape-rendering="crispEdges" role="img" aria-label="nah payment QR code"><rect width="${vbSize}" height="${vbSize}" fill="#ffffff"/><path d="${pathParts.join("")}" fill="#050d1e"/></svg>`;
    }

    function renderQrModeStage({ format, webBtn, rawBtn, svgSlot, uriEl, rawNahUri, webUri = "" }) {
        const C = core();
        const isWeb = format !== "raw";
        const effWebUri = webUri || C.encodeNahWebQrUrl(rawNahUri);
        const targetUri = isWeb ? effWebUri : rawNahUri;
        if (webBtn) webBtn.classList.toggle("active", isWeb);
        if (rawBtn) rawBtn.classList.toggle("active", !isWeb);
        if (uriEl) uriEl.textContent = targetUri;
        if (svgSlot) {
            try {
                svgSlot.innerHTML = generateQrSvg(targetUri);
            } catch (err) {
                svgSlot.innerHTML = `<div style="padding:18px 10px; font-size:11.5px; font-weight:700; color:#be123c; text-align:center;">${esc(err.message || "Could not render QR")}</div>`;
            }
        }
        return targetUri;
    }

    // --- 4. STATION TRANSPORT, 2-SOURCE BITCOIN VAULT POR & LIVE POS PROOF GATE ---
    function getActivePocketStationUrl() {
        return activePocketStationUrl;
    }

    function setActivePocketStationUrl(normUrl) {
        activePocketStationUrl = core().normalizeStationUrl(normUrl, true);
    }

    function getPocketStationInfo() {
        return pocketStationInfo;
    }

    function getStationColdAddress(infoObj) {
        const C = core();
        if (!infoObj || typeof infoObj !== "object") return "";
        const raw = String(infoObj.cold_address || "").trim().toLowerCase();
        if (!C.isValidP2trAddress(raw)) return "";
        if (C.getForbiddenRecipientReason(raw, infoObj)) return "";
        return raw;
    }

    function getPolicyBound(infoObj, key, fallbackBig) {
        const C = core();
        const raw = infoObj && infoObj.treasury_policy ? infoObj.treasury_policy[key] : null;
        const parsed = C.parseNonNegBigInt(raw, C.MAX_NAH_SUPPLY);
        return (parsed !== null && parsed > 0n) ? parsed : BigInt(fallbackBig);
    }

    function getEffectiveOpenFloor(infoObj) {
        const C = core();
        const baseFloor = getPolicyBound(infoObj, "min_pocket_balance_nah", 100000n);
        const rawDyn = infoObj ? infoObj.effective_new_pocket_floor_nah : undefined;
        if (rawDyn === null || rawDyn === undefined) return baseFloor;
        const dynBig = C.parseNonNegBigInt(rawDyn, C.MAX_NAH_SUPPLY);
        return (dynBig !== null && dynBig > baseFloor) ? dynBig : baseFloor;
    }

    function updateServerClockOffset(respObj) {
        if (!respObj || typeof respObj !== "object") return;
        const srvTs = Number(respObj.server_unix_time || 0);
        if (Number.isFinite(srvTs) && srvTs > 1700000000) {
            const rawDiff = Math.round(srvTs - (Date.now() / 1000));
            serverClockOffsetSec = Math.max(-MAX_CLOCK_OFFSET_SEC, Math.min(MAX_CLOCK_OFFSET_SEC, rawDiff));
        }
    }

    async function fetchStationJson(stationUrl, path, timeoutMs = 10000) {
        const C = core();
        const base = C.normalizeStationUrl(stationUrl, true);
        const rel = String(path || "").startsWith("/") ? path : `/${path}`;
        const res = await C.fetchApiJson(`${base}${rel}`, {}, timeoutMs);
        updateServerClockOffset(res);
        return res;
    }

    async function postStationJson(stationUrl, path, payloadObj, timeoutMs = 12000) {
        const C = core();
        const base = C.normalizeStationUrl(stationUrl, true);
        const rel = String(path || "").startsWith("/") ? path : `/${path}`;
        const res = await C.postApiJson(`${base}${rel}`, payloadObj, timeoutMs);
        updateServerClockOffset(res);
        return res;
    }

    async function getVerifiedVaultStatus(vaultAddress, requiredLiabBig, reportedTip = 0, forceRefresh = false, { allowStaleBackground = false } = {}) {
        const C = core();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = C.parseNonNegBigInt(requiredLiabBig, C.MAX_NAH_SUPPLY) ?? 0n;
        const now = Date.now();
        const cached = VAULT_STATUS_CACHE.get(cleanV);

        const recomputeFromCached = (snap) => {
            if (!snap.reachable) return snap;
            const covers = snap.confirmedVaultNah >= reqBig;
            const confirmingCovers = !covers && (snap.mempoolAdjustedNah >= reqBig);
            let reason = "2-source Bitcoin timechain Vault nah balance verified";
            if (confirmingCovers) {
                reason = `Vault funding transaction confirming on the Bitcoin timechain (${C.formatNahInt(snap.confirmedVaultNah)} confirmed-backed, ${C.formatNahInt(snap.mempoolAdjustedNah)} after mempool)`;
            } else if (!covers) {
                reason = `Confirmed Bitcoin timechain Vault (${C.formatNahInt(snap.confirmedVaultNah)}) is below Pocket balances (${C.formatNahInt(reqBig)})`;
            }
            return { ...snap, coversLiabilities: covers, confirmingCovers, reason };
        };

        if (!forceRefresh && cached) {
            const ageMs = now - cached.fetchedAtMs;
            const isReachable = Boolean(cached.status && cached.status.reachable);
            const cachedEnough = !isReachable || cached.status.mempoolAdjustedNah >= reqBig;
            const fgTtlMs = isReachable ? VAULT_L1_CACHE_TTL_MS : VAULT_L1_NEG_CACHE_TTL_MS;
            if (ageMs < fgTtlMs && cachedEnough) {
                return recomputeFromCached(cached.status);
            }
            if (allowStaleBackground && cachedEnough) {
                const bgRefreshDue = ageMs >= (isReachable ? POS_VAULT_BG_TTL_MS : VAULT_L1_NEG_CACHE_TTL_MS);
                if (!cached.bgInFlight && bgRefreshDue) {
                    cached.bgInFlight = true;
                    C.verifyIndependentVaultL1Nah(cleanV, reqBig, reportedTip, false)
                        .then((fresh) => {
                            VAULT_STATUS_CACHE.set(cleanV, { status: fresh, fetchedAtMs: Date.now(), bgInFlight: false });
                        })
                        .catch(() => { cached.bgInFlight = false; });
                }
                return recomputeFromCached(cached.status);
            }
        }

        const fresh = await C.verifyIndependentVaultL1Nah(cleanV, reqBig, reportedTip, Boolean(forceRefresh));
        if (VAULT_STATUS_CACHE.size > 24 && !VAULT_STATUS_CACHE.has(cleanV)) {
            VAULT_STATUS_CACHE.delete(VAULT_STATUS_CACHE.keys().next().value);
        }
        VAULT_STATUS_CACHE.set(cleanV, { status: fresh, fetchedAtMs: Date.now(), bgInFlight: false });
        return fresh;
    }

    function evaluateStationReserveHealth({ info, porRootCheck, seqCheck, vaultStatus }) {
        if (!porRootCheck || !porRootCheck.ok) {
            return {
                proofsOk: false,
                reserveHealthy: false,
                confirmingOnly: false,
                explorerOfflineOnly: false,
                confirmedDeficit: false,
                equivocation: Boolean(porRootCheck && porRootCheck.equivocation),
                reason: (porRootCheck && porRootCheck.reason) || "Reserve proof signature check failed"
            };
        }
        if (!seqCheck || !seqCheck.ok) {
            return {
                proofsOk: false,
                reserveHealthy: false,
                confirmingOnly: false,
                explorerOfflineOnly: false,
                confirmedDeficit: false,
                equivocation: Boolean(seqCheck && seqCheck.equivocation),
                reason: (seqCheck && seqCheck.reason) || "Reserve sequence check failed"
            };
        }
        if (info && (info.proof_of_reserves_solvent === false || String(info.status || "").toUpperCase() === "RESERVE_DEFICIT")) {
            return {
                proofsOk: true,
                reserveHealthy: false,
                confirmingOnly: false,
                explorerOfflineOnly: false,
                confirmedDeficit: true,
                equivocation: false,
                reason: String(info.status_note || "Station reported a 1-for-1 Vault reserve deficit")
            };
        }
        if (!vaultStatus || !vaultStatus.reachable) {
            return {
                proofsOk: true,
                reserveHealthy: false,
                confirmingOnly: false,
                explorerOfflineOnly: true,
                confirmedDeficit: false,
                equivocation: false,
                reason: (vaultStatus && vaultStatus.reason) || "Bitcoin timechain explorer temporarily unreachable"
            };
        }
        if (vaultStatus.coversLiabilities) {
            return {
                proofsOk: true,
                reserveHealthy: true,
                confirmingOnly: false,
                explorerOfflineOnly: false,
                confirmedDeficit: false,
                equivocation: false,
                reason: "Live 1-for-1 reserve proof verified"
            };
        }
        if (vaultStatus.confirmingCovers) {
            return {
                proofsOk: true,
                reserveHealthy: false,
                confirmingOnly: true,
                explorerOfflineOnly: false,
                confirmedDeficit: false,
                equivocation: false,
                reason: vaultStatus.reason
            };
        }
        return {
            proofsOk: true,
            reserveHealthy: false,
            confirmingOnly: false,
            explorerOfflineOnly: false,
            confirmedDeficit: true,
            equivocation: false,
            reason: vaultStatus.reason
        };
    }

    async function fetchAndVerifyStationBundle(stationUrl, forceVaultRefresh = false, requestStartedAtMs = Date.now()) {
        const C = core();
        const normUrl = C.normalizeStationUrl(stationUrl, true);
        const info = await fetchStationJson(normUrl, "/station/v1/info", 10000);
        if (!info || typeof info !== "object" || !C.isValidP2trAddress(info.vault_address)) {
            throw new Error("Station /info did not return a valid Taproot Vault address.");
        }
        const urlBind = C.inspectStationUrlBinding(normUrl, info.public_url);
        const porRootCheck = await C.verifyPorRootEnvelope(
            info.por_root,
            info.station_pubkey_hex,
            info.vault_address,
            urlBind.bindUrl
        );
        const seqCheck = porRootCheck.ok
            ? C.verifyPorSeqCoherence({
                stationPublicUrl: urlBind.bindUrl,
                stationPubkeyHex: info.station_pubkey_hex,
                vaultAddress: info.vault_address,
                infoPorSeq: porRootCheck.porSeq,
                statePorSeq: null,
                requestStartedAtMs
            })
            : { ok: false, equivocation: Boolean(porRootCheck.equivocation), reason: porRootCheck.reason };

        const reqLiabBig = porRootCheck.ok
            ? porRootCheck.totalLiabilitiesNah
            : (C.parseNonNegBigInt(info.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? 0n);

        const vaultStatus = await getVerifiedVaultStatus(
            info.vault_address,
            reqLiabBig,
            info.synced_tip || 0,
            forceVaultRefresh
        );
        const health = evaluateStationReserveHealth({ info, porRootCheck, seqCheck, vaultStatus });
        return { normUrl, info, urlBind, porRootCheck, seqCheck, vaultStatus, health };
    }

    // Live Solvency & PoR Verifier for Tab 4 Merchant POS (evaluates live stateSnap.por_proof + L1 Vault without stale LOAD POS flags)
    async function verifyPosStateProof({
        stationInfo,
        urlBind,
        coldAddress,
        stateSnap,
        requestStartedAtMs = Date.now(),
        nonBlockingVaultRefresh = true
    }) {
        const C = core();
        if (!stationInfo || !urlBind || !urlBind.ok) {
            return {
                allowCounterTap: false,
                health: null,
                reason: (urlBind && urlBind.reason) || "Station URL binding mismatch"
            };
        }
        const leafCheck = await C.verifyPorMerkleSumProof(
            stateSnap && stateSnap.por_proof,
            coldAddress,
            stationInfo.station_pubkey_hex,
            stationInfo.vault_address,
            0n,
            urlBind.bindUrl
        );
        const seqCheck = leafCheck.ok
            ? C.verifyPorSeqCoherence({
                stationPublicUrl: urlBind.bindUrl,
                stationPubkeyHex: stationInfo.station_pubkey_hex,
                vaultAddress: stationInfo.vault_address,
                infoPorSeq: null,
                statePorSeq: leafCheck.porSeq,
                stateRequestStartedAtMs: requestStartedAtMs
            })
            : { ok: false, equivocation: Boolean(leafCheck.equivocation), reason: leafCheck.reason };

        const reqLiab = leafCheck.ok
            ? leafCheck.totalLiabilitiesNah
            : (C.parseNonNegBigInt(stationInfo.pocket_liabilities_nahs, C.MAX_NAH_SUPPLY) ?? 0n);

        const vaultStatus = await getVerifiedVaultStatus(
            stationInfo.vault_address,
            reqLiab,
            stationInfo.synced_tip || 0,
            false,
            { allowStaleBackground: Boolean(nonBlockingVaultRefresh) }
        );
        const health = evaluateStationReserveHealth({
            info: null,
            porRootCheck: leafCheck,
            seqCheck,
            vaultStatus
        });
        const allowCounterTap = Boolean(urlBind.ok && health.proofsOk && !health.confirmedDeficit);
        return { allowCounterTap, health, vaultStatus, leafCheck, reason: health.reason };
    }

    function buildSafeBoundSwitchBtn(connectedUrl, urlBind, dataAttr, btnLabel = "SWITCH TO BOUND STATION URL") {
        const C = core();
        if (!urlBind || urlBind.ok || !urlBind.bindUrl) return "";
        if (C.isLoopbackStationUrl(urlBind.bindUrl) && !C.isLoopbackStationUrl(connectedUrl)) return "";
        return `<div style="margin-top:6px;"><button type="button" class="zap-inline-btn" ${dataAttr}="${esc(urlBind.bindUrl)}">🔄 ${esc(btnLabel)} (${esc(urlBind.bindUrl)})</button></div>`;
    }

    function getPocketStationGate() {
        const urlOk = Boolean(pocketStationInfo && pocketUrlBinding && pocketUrlBinding.ok);
        const proofsOk = Boolean(pocketReserveHealth && pocketReserveHealth.proofsOk);
        const confirmedDeficit = Boolean(pocketReserveHealth && pocketReserveHealth.confirmedDeficit);
        const reserveHealthy = Boolean(urlOk && proofsOk && pocketReserveHealth.reserveHealthy);
        const syncedOk = Boolean(pocketStationInfo && pocketStationInfo.indexer_synced !== false);

        let reason = "";
        if (!pocketStationInfo) {
            reason = "Not connected to a Station yet — check the Station HTTPS URL above and tap SWITCH STATION.";
        } else if (!urlOk) {
            reason = pocketUrlBinding ? pocketUrlBinding.reason : "Station URL mismatch.";
        } else if (!proofsOk || confirmedDeficit) {
            reason = pocketReserveHealth.reason;
        } else if (!syncedOk) {
            reason = String(pocketStationInfo.status_note || "Station is catching up with the latest Bitcoin block.");
        } else if (!reserveHealthy) {
            reason = pocketReserveHealth.reason;
        }

        const switchBtnHtml = (!urlOk && pocketUrlBinding)
            ? buildSafeBoundSwitchBtn(activePocketStationUrl, pocketUrlBinding, "data-switch-station", "SWITCH TO SIGNED STATION URL")
            : "";

        return {
            urlOk,
            proofsOk,
            confirmedDeficit,
            reserveHealthy,
            severeAlert: Boolean(!urlOk || !proofsOk || confirmedDeficit),
            allowSend: Boolean(urlOk && proofsOk && !confirmedDeficit),
            allowDeposit: Boolean(reserveHealthy && syncedOk),
            allowWithdraw: Boolean(urlOk),
            reason,
            switchBtnHtml
        };
    }

    function renderStationTelemetryHud(bundle) {
        const C = core();
        const vEl = byId("st-metric-vault");
        const oEl = byId("st-metric-owed");
        const fEl = byId("st-metric-fee");
        const subEl = byId("pocket-station-sub");

        if (!bundle || !bundle.info) {
            if (vEl) vEl.textContent = "—";
            if (oEl) oEl.textContent = "—";
            if (fEl) fEl.textContent = "—";
            return;
        }

        const { info, urlBind, porRootCheck, vaultStatus, health } = bundle;
        if (vEl) {
            vEl.textContent = vaultStatus && vaultStatus.reachable
                ? C.formatNahInt(vaultStatus.confirmedVaultNah)
                : `${C.formatNahInt(info.vault_nahs)} (unverified)`;
        }
        if (oEl) {
            const liab = porRootCheck && porRootCheck.ok ? porRootCheck.totalLiabilitiesNah : info.pocket_liabilities_nahs;
            oEl.textContent = C.formatNahInt(liab);
        }
        if (fEl) {
            const ppm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
            fEl.textContent = ppm === 0 ? "0 nah (Free)" : `${(ppm / 10000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}%`;
        }

        if (subEl) {
            const minTap = getPolicyBound(info, "min_transfer_nah", 100n);
            const openFl = getEffectiveOpenFloor(info);
            const privateTag = urlBind && urlBind.privateUnbound ? " • Private/Unbound URL" : "";
            const fixBtn = buildSafeBoundSwitchBtn(activePocketStationUrl, urlBind, "data-switch-station", "SWITCH TO SIGNED URL");

            if (!urlBind.ok) {
                subEl.innerHTML = `<span style="color:#be123c; font-weight:700;">🛡️ URL Mismatch: ${esc(urlBind.reason)}</span>${fixBtn}`;
            } else if (health.reserveHealthy) {
                subEl.innerHTML = `<span style="color:#059669; font-weight:700;">✓ 1-for-1 Verified${esc(privateTag)}</span> • Min zap: <strong>${C.formatNahInt(minTap)}</strong> (open: <strong>${C.formatNahInt(openFl)}</strong>)`;
            } else if (health.confirmingOnly) {
                subEl.innerHTML = `<span style="color:#0b4594; font-weight:700;">⏳ ${esc(health.reason)}</span>`;
            } else if (health.explorerOfflineOnly) {
                subEl.innerHTML = `<span style="color:#b45309; font-weight:700;">⏳ Signed Proof OK • ${esc(health.reason)}</span>`;
            } else {
                subEl.innerHTML = `<span style="color:#be123c; font-weight:700;">🚨 Reserve Alert: ${esc(health.reason)}</span>`;
            }
        }
    }

    // --- 5. SAVED STATIONS BAR & COMMUNITY ZAP HUB (ZAP CIRCLE + BOARD) ---
    function loadSavedShopsFromStorage() {
        const C = core();
        savedShops = [DEFAULT_STATION_URL];
        const raw = readStorageStr(SAVED_SHOPS_KEY);
        if (raw) {
            try {
                const arr = JSON.parse(raw);
                if (Array.isArray(arr)) {
                    for (const item of arr) {
                        try {
                            const norm = C.normalizeStationUrl(item, true);
                            if (!savedShops.includes(norm) && savedShops.length < MAX_SAVED_SHOPS) {
                                savedShops.push(norm);
                            }
                        } catch (e) {}
                    }
                }
            } catch (e) {}
        }
    }

    function saveShopsToStorage() {
        if (isStatelessSession) return;
        writeStorageStr(SAVED_SHOPS_KEY, JSON.stringify(savedShops.slice(0, MAX_SAVED_SHOPS)));
    }

    function rememberConnectedShop(normUrl) {
        if (!savedShops.includes(normUrl)) {
            if (savedShops.length >= MAX_SAVED_SHOPS) {
                savedShops.splice(1, 1);
            }
            savedShops.push(normUrl);
            saveShopsToStorage();
        }
        renderSavedShopsBar();
    }

    function removeSavedShop(rawUrl) {
        const C = core();
        let norm = "";
        try { norm = C.normalizeStationUrl(rawUrl, true); } catch (e) { return; }
        if (norm === DEFAULT_STATION_URL) return;
        savedShops = savedShops.filter(u => u !== norm);
        saveShopsToStorage();
        renderSavedShopsBar();
    }

    function renderSavedShopsBar() {
        const bar = byId("pocket-saved-shops");
        if (!bar) return;
        const list = savedShops.slice();
        if (!list.includes(activePocketStationUrl)) list.push(activePocketStationUrl);
        if (list.length <= 1 && list[0] === DEFAULT_STATION_URL && activePocketStationUrl === DEFAULT_STATION_URL) {
            bar.style.display = "none";
            bar.innerHTML = "";
            return;
        }
        bar.style.display = "flex";
        bar.innerHTML = `<span class="saved-shops-label">Stations:</span>` + list.map((url) => {
            const isActive = url === activePocketStationUrl;
            const canDel = url !== DEFAULT_STATION_URL;
            const delBtn = canDel
                ? `<button type="button" class="shop-chip-del" data-remove-shop="${esc(url)}" title="Remove saved Station">✕</button>`
                : "";
            return `<span class="shop-chip-wrap${isActive ? " active" : ""}"><button type="button" class="shop-chip-btn" data-switch-station="${esc(url)}">${esc(formatShopChipLabel(url))}</button>${delBtn}</span>`;
        }).join("");
    }

    async function connectPocketStation(rawUrl, isSilentBoot = false, userInitiated = false) {
        const C = core();
        const inp = byId("pocket-station-input");
        const subEl = byId("pocket-station-sub");

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePocketStationUrl, true);
        } catch (err) {
            if (!isSilentBoot) showPocketNotice("⚠️ " + esc(err.message), true);
            return false;
        }

        const switchingStations = normUrl !== activePocketStationUrl;
        if (switchingStations) {
            window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        }

        const mySeq = ++stationConnectSeq;
        const reqStartMs = Date.now();
        if (inp) inp.value = normUrl;
        if (subEl && !isSilentBoot) {
            subEl.textContent = `Connecting to ${formatShopChipLabel(normUrl)} & checking live 1-for-1 backing...`;
        }

        const runFetch = async () => {
            try {
                const bundle = await fetchAndVerifyStationBundle(normUrl, Boolean(userInitiated), reqStartMs);
                if (mySeq !== stationConnectSeq) return false;

                if (switchingStations) {
                    walletStateSnap = null;
                    walletPorLeafCheck = null;
                    cachedBoardTransfers = { key: "", ts: 0, rows: [] };
                }

                activePocketStationUrl = normUrl;
                pocketStationInfo = bundle.info;
                pocketUrlBinding = bundle.urlBind;
                pocketReserveHealth = bundle.health;

                if (!isStatelessSession) writeStorageStr(POCKET_STATION_KEY, normUrl);
                rememberConnectedShop(normUrl);
                renderStationTelemetryHud(bundle);

                if (userInitiated && !pendingDeepLinkUri) hidePocketNotice();

                if (unlockedAccount && C.isSessionUnlocked()) {
                    await refreshPocketState(false);
                } else if (pendingDeepLinkUri) {
                    renderPendingDeepLinkNotice(false);
                }
                return true;
            } catch (err) {
                if (mySeq !== stationConnectSeq) return false;
                if (switchingStations || !pocketStationInfo) {
                    activePocketStationUrl = normUrl;
                    pocketStationInfo = null;
                    pocketUrlBinding = null;
                    pocketReserveHealth = null;
                    renderStationTelemetryHud(null);
                }
                if (subEl) {
                    subEl.innerHTML = `<span style="color:#be123c; font-weight:700;">❌ ${esc(err.message || "Could not reach Station")}</span>`;
                }
                if (!isSilentBoot) {
                    showPocketNotice(`⚠️ Could not reach <strong>${esc(normUrl)}</strong>: ${esc(err.message || "check connection")}`, true);
                }
                return false;
            }
        };

        if (userInitiated) {
            let ok = false;
            await withButtonBusy("btn-pocket-connect", "CONNECTING...", async () => {
                ok = await runFetch();
            }, "SWITCH STATION");
            return ok;
        }
        return await runFetch();
    }

    function isColdRegisterUnlocked() {
        if (!unlockedAccount) return false;
        if (walletStateSnap && walletStateSnap.is_cold_register) return true;
        const coldAddr = getStationColdAddress(pocketStationInfo);
        return Boolean(coldAddr && unlockedAccount.address === coldAddr);
    }

    async function ensurePocketStationReady(intentMode) {
        const C = core();
        if (!unlockedAccount || !C.isSessionUnlocked()) {
            showPocketNotice("🔒 Unlock your Pocket with your password first.", true);
            return false;
        }
        if (!pocketStationInfo && navigator.onLine) {
            await connectPocketStation(activePocketStationUrl, false, false);
        }
        if (!pocketStationInfo) {
            showPocketNotice("⚠️ Connect to a reachable Station HTTPS URL above first.", true);
            return false;
        }
        if (isColdRegisterUnlocked()) {
            showPocketNotice(
                "❄️ <strong>Station Cold Wallet Address Loaded:</strong> This address is configured as this Station's offline Cold Wallet (<span class='inline-code'>STATION_COLD_ADDRESS</span>), which receives counter checkouts and automatic Cold sweeps rather than holding a hot spending Pocket. Use <strong>📲 MY ZAP LINK &amp; QR</strong> or <strong>🏪 MERCHANT</strong> to accept payments, or import a separate daily Cool Wallet to spend.",
                true
            );
            return false;
        }

        const gate = getPocketStationGate();
        if (intentMode === "deposit" && !gate.allowDeposit) {
            showPocketNotice(`🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if (intentMode === "send" && !gate.allowSend) {
            showPocketNotice(`🛡️ <strong>Zap Paused:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        if (intentMode === "withdraw" && !gate.allowWithdraw) {
            showPocketNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}${gate.switchBtnHtml}`, true);
            return false;
        }
        return true;
    }

    // --- 6. POCKET STATE SYNC, COOLDOWNS, RECEIPTS & ZAP HUB RENDERING ---
    function getUnlockedAccount() {
        return unlockedAccount;
    }

    function isUnlockedFor(addr) {
        return Boolean(
            unlockedAccount &&
            core().isSessionUnlocked() &&
            unlockedAccount.address === String(addr || "").trim().toLowerCase()
        );
    }

    function isPocketActionBusy() {
        return pocketActionBusy;
    }

    async function withPocketActionBusy(asyncFn) {
        if (pocketActionBusy) throw new Error("Another Pocket transaction is already in progress.");
        pocketActionBusy = true;
        try {
            return await asyncFn();
        } finally {
            pocketActionBusy = false;
        }
    }

    function getLastPocketSyncAt() {
        return lastPocketSyncAt;
    }

    function getWalletStateSnap() {
        return walletStateSnap;
    }

    function getPocketBalanceBig(snapOverride = null) {
        const C = core();
        const s = snapOverride || walletStateSnap;
        if (!s || typeof s !== "object") return 0n;
        const raw = (s.pocket_sync && s.pocket_sync.pocket_nahs !== undefined)
            ? s.pocket_sync.pocket_nahs
            : (s.pocket_bounds && s.pocket_bounds.pocket_nahs);
        return C.parseNonNegBigInt(raw, C.MAX_NAH_SUPPLY) ?? 0n;
    }

    function resolveQuotedPocketBalance(quoteObj) {
        const C = core();
        if (quoteObj && quoteObj.pocket_bounds && quoteObj.pocket_bounds.pocket_nahs !== undefined) {
            const qBal = C.parseNonNegBigInt(quoteObj.pocket_bounds.pocket_nahs, C.MAX_NAH_SUPPLY);
            if (qBal !== null) return qBal;
        }
        return getPocketBalanceBig();
    }

    function checkPocketDebitFeasibility(curBalBig, totalDebitBig, infoObj, label = "total deducted") {
        const C = core();
        const curBal = BigInt(curBalBig || 0n);
        const tot = BigInt(totalDebitBig || 0n);
        const minFl = getPolicyBound(infoObj, "min_pocket_balance_nah", 1n);
        const enough = curBal >= tot;
        const rem = enough ? (curBal - tot) : 0n;
        const floorOk = enough && (rem === 0n || rem >= minFl);
        const ok = Boolean(enough && floorOk);

        const balWarnHtml = !enough
            ? `<div style="color:#be123c; margin-top:4px;">⚠️ Insufficient Pocket balance (have ${C.formatNahInt(curBal)}, ${esc(label)} is ${C.formatNahInt(tot)}).</div>`
            : "";
        const floorWarnHtml = (enough && !floorOk)
            ? `<div style="color:#be123c; margin-top:4px;">⚠️ Remaining balance (${C.formatNahInt(rem)}) would fall below this Station's <strong>${C.formatNahInt(minFl)}</strong> minimum open balance — keep at least ${C.formatNahInt(minFl)} in your Pocket or empty your full balance.</div>`
            : "";

        return {
            ok,
            enough,
            floorOk,
            remBig: rem,
            minFloorBig: minFl,
            balWarnHtml,
            floorWarnHtml
        };
    }

    function getLivePocketCooldowns() {
        const elapsedSec = walletSnapClientMs > 0
            ? Math.max(0, Math.floor((Date.now() - walletSnapClientMs) / 1000))
            : 0;
        const snap = walletStateSnap;
        const sendCdSec = snap ? Math.max(0, Math.floor(Number(snap.cooldown_remaining_sec || 0)) - elapsedSec) : 0;
        const withdrawCdSec = snap ? Math.max(0, Math.floor(Number(snap.withdraw_cooldown_remaining_sec || 0)) - elapsedSec) : 0;

        let prepWithdrawal = null;
        let prepExpiresInSec = 0;
        let prepExpiredNeedsSync = false;
        let inflightWithdrawal = null;

        for (const w of ((snap && snap.pending_withdrawals) || [])) {
            if (!w) continue;
            if (w.status === "PREPARED") {
                const rem = Math.max(0, Math.floor(Number(w.expires_in_seconds || 0)) - elapsedSec);
                prepWithdrawal = w;
                prepExpiresInSec = rem;
                if (rem <= 0) prepExpiredNeedsSync = true;
            } else if (!inflightWithdrawal && (w.status === "BROADCASTING" || (w.status === "COMPLETED" && !w.is_sponsored))) {
                inflightWithdrawal = w;
            }
        }

        return {
            sendCdSec,
            withdrawCdSec: Math.max(sendCdSec, withdrawCdSec),
            hasPreparedLock: Boolean(prepWithdrawal && prepExpiresInSec > 0),
            prepWithdrawal,
            prepExpiresInSec,
            prepExpiredNeedsSync,
            hasInflightStandardWd: Boolean(inflightWithdrawal),
            inflightWithdrawal
        };
    }

    function checkExpiredPreparedLock() {
        const cd = getLivePocketCooldowns();
        if (cd.prepExpiredNeedsSync && navigator.onLine && !pocketActionBusy && !autoExpirySyncInFlight) {
            autoExpirySyncInFlight = true;
            refreshPocketState(false)
                .then(() => {
                    window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
                })
                .catch(() => {})
                .finally(() => { autoExpirySyncInFlight = false; });
        }
        return cd;
    }

    function touchActivity() {
        const C = core();
        if (unlockedAccount && C.isSessionUnlocked()) {
            C.refreshSessionTimeout(() => lockPocketSession(true));
        }
    }

    async function postSignedPocketAction({ path, action, parts = [], payload = {}, stationUrl = "", stationPubkeyHex = "", expectedAddress = "" }) {
        const C = core();
        const effUrl = stationUrl || activePocketStationUrl;
        const effPk = stationPubkeyHex || (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || "";
        const effAddr = expectedAddress || (unlockedAccount && unlockedAccount.address) || "";
        if (!effPk) throw new Error("Station signing public key is unavailable — reconnect to the Station.");

        const attemptSend = async () => {
            const auth = await C.buildSignedStationAuth({
                stationPubkeyHex: effPk,
                action,
                parts,
                serverTimeOffsetSec: serverClockOffsetSec,
                expectedAddress: effAddr
            });
            return await postStationJson(
                effUrl,
                path,
                { ...payload, ...auth },
                C.HTTP_CEREMONY_TIMEOUT_MS
            );
        };

        try {
            return await attemptSend();
        } catch (err) {
            if (err && /clock is out of sync/i.test(String(err.message || ""))) {
                await fetchStationJson(effUrl, "/station/v1/info", 7000).catch(() => {});
                return await attemptSend();
            }
            throw err;
        }
    }

    async function fetchPocketL1Coins(forceTipRefresh = false) {
        const C = core();
        if (!unlockedAccount) throw new Error("Pocket is locked.");
        return await C.fetchCrossVerifiedL1Coins(unlockedAccount.address, activePocketStationUrl, {
            forceTipRefresh: Boolean(forceTipRefresh),
            stationSyncMode: (pocketStationInfo && pocketStationInfo.sync_mode) || ""
        });
    }

    async function cancelPreparedWithdrawal(withdrawalId, btnEl = null) {
        if (!unlockedAccount || !pocketStationInfo) return false;
        const myAddr = unlockedAccount.address;
        const wid = String(withdrawalId || "").trim().toLowerCase();
        if (!wid) return false;

        let ok = false;
        const runCancel = async () => {
            try {
                await postSignedPocketAction({
                    path: "/station/v1/pocket/withdraw/cancel",
                    action: "withdraw_cancel",
                    parts: [wid],
                    payload: { withdrawal_id: wid },
                    stationUrl: activePocketStationUrl,
                    stationPubkeyHex: pocketStationInfo.station_pubkey_hex,
                    expectedAddress: myAddr
                });
                ok = true;
            } catch (err) {
                showPocketNotice("⚠️ " + esc(err.message || "Could not cancel prepared withdrawal lock"), true);
            }
            await refreshPocketState(false);
            window.dispatchEvent(new CustomEvent(EVT_WITHDRAW_LOCK_CLEARED));
        };

        if (btnEl) {
            await withButtonBusy(btnEl, "CANCELLING...", runCancel, "✕ CANCEL PREPARED LOCK");
        } else {
            await runCancel();
        }
        return ok;
    }

    function renderPocketHeroAndPorBadge() {
        const C = core();
        const balEl = byId("pocket-nah-bal");
        const subEl = byId("pocket-bounds-sub");
        const badgeEl = byId("pocket-por-badge");
        const boxEl = byId("pocket-por-box");
        if (!unlockedAccount) return;

        const balBig = getPocketBalanceBig();
        if (balEl) balEl.textContent = C.formatNahInt(balBig);

        if (subEl) {
            if (isColdRegisterUnlocked()) {
                subEl.textContent = "Station Cold Wallet Register Address (auto-sweeps counter sales to Cold Storage)";
            } else if (!pocketStationInfo) {
                subEl.textContent = navigator.onLine ? "Connect to a Station above to sync balance" : "Offline — connect Wi-Fi/5G to sync balance";
            } else if (balBig === 0n) {
                const openFl = getEffectiveOpenFloor(pocketStationInfo);
                subEl.textContent = `Min ${C.formatNahInt(openFl)} to open • Tap 📥 TOP UP or 📲 MY ZAP LINK`;
            } else {
                const maxSend = C.parseNonNegBigInt(
                    walletStateSnap && walletStateSnap.pocket_bounds && walletStateSnap.pocket_bounds.max_spendable_send_nah,
                    C.MAX_NAH_SUPPLY
                ) ?? balBig;
                const ppm = Number((pocketStationInfo.fee_schedule && pocketStationInfo.fee_schedule.send_fee_ppm) ?? 1);
                subEl.textContent = `1-tap zap limit: ${C.formatNahInt(maxSend)} • Fee: ${formatFeeRatePlain(ppm)}`;
            }
        }

        if (!badgeEl || !boxEl) return;
        const gate = getPocketStationGate();
        const leaf = walletPorLeafCheck;

        if (!pocketStationInfo || !leaf) {
            badgeEl.className = "pill-badge pill-amber";
            badgeEl.style.background = "";
            badgeEl.textContent = navigator.onLine ? "🛡️ 1-FOR-1 PROOF: SYNCING..." : "✈️ OFFLINE";
            boxEl.innerHTML = "Connect to the Station and tap ↻ SYNC to verify your 1-for-1 reserve proof.";
            return;
        }

        if (!gate.urlOk || !leaf.ok || !gate.proofsOk || gate.confirmedDeficit) {
            badgeEl.className = "pill-badge pill-orange";
            badgeEl.style.background = "#e11d48";
            badgeEl.textContent = "🚨 RESERVE PROOF ALERT (TAP DETAILS)";
        } else if (gate.reserveHealthy) {
            badgeEl.className = "pill-badge pill-green";
            badgeEl.style.background = "";
            badgeEl.textContent = "✓ 1-FOR-1 VERIFIED";
        } else {
            badgeEl.className = "pill-badge pill-amber";
            badgeEl.style.background = "";
            badgeEl.textContent = "⏳ 1-FOR-1 PROOF SIGNED (CHECKING L1)";
        }

        const cachedV = VAULT_STATUS_CACHE.get(String(pocketStationInfo.vault_address || "").toLowerCase());
        const vStat = cachedV ? cachedV.status : null;
        const onChainLine = (vStat && vStat.reachable)
            ? `<strong style="color:#34d399;">${C.formatNahInt(vStat.confirmedVaultNah)}</strong> confirmed on Bitcoin`
            : `<span style="color:#fada5e;">Timechain explorer offline — dual signatures verified</span>`;

        boxEl.innerHTML = `
            <div style="color:#00f0ff; font-weight:700; margin-bottom:4px;">🛡️ Live 1-for-1 Reserve Proof Breakdown</div>
            <div>• Your Verified Pocket Leaf: <strong style="color:#fada5e;">${C.formatNahInt(leaf.liabilityNah ?? balBig)}</strong></div>
            <div>• Total Owed to All ${Number(leaf.leafCount || 0).toLocaleString("en-US")} Pockets: <strong>${C.formatNahInt(leaf.totalLiabilitiesNah ?? 0n)}</strong></div>
            <div>• Station Bitcoin Vault (<a href="https://mempool.space/address/${esc(pocketStationInfo.vault_address)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">${shortAddress(pocketStationInfo.vault_address)} ↗</a>): ${onChainLine}</div>
            <div style="color:#94a3b8; font-size:10px; margin-top:4px;">Status: ${esc(pocketReserveHealth ? pocketReserveHealth.reason : "Verified")}</div>
        `;
    }

    function renderPendingActivityBox() {
        const C = core();
        const box = byId("pocket-pending-box");
        if (!box || !walletStateSnap) {
            if (box) { box.style.display = "none"; box.innerHTML = ""; }
            return;
        }
        const deps = Array.isArray(walletStateSnap.pending_deposits) ? walletStateSnap.pending_deposits : [];
        const wds = Array.isArray(walletStateSnap.pending_withdrawals) ? walletStateSnap.pending_withdrawals : [];
        if (!deps.length && !wds.length) {
            box.style.display = "none";
            box.innerHTML = "";
            return;
        }

        const cd = getLivePocketCooldowns();
        const cards = [];

        for (const d of deps) {
            if (!d) continue;
            cards.push(`
                <div class="pending-card pending-topup">
                    <div class="flex-between">
                        <strong style="color:#059669;">📥 Top-Up Confirming (+${C.formatNahInt(d.amount_nah)})</strong>
                        <a href="https://mempool.space/tx/${esc(d.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; font-size:10.5px; text-decoration:underline;">View Tx ↗</a>
                    </div>
                    <div style="color:#475569; font-size:11px; margin-top:2px;">Credits automatically after ${C.MIN_L1_CONFIRMATIONS} Bitcoin confirmations.</div>
                </div>
            `);
        }

        for (const w of wds) {
            if (!w) continue;
            if (w.status === "PREPARED") {
                const remSec = (cd.prepWithdrawal && cd.prepWithdrawal.withdrawal_id === w.withdrawal_id)
                    ? cd.prepExpiresInSec
                    : Math.max(0, Number(w.expires_in_seconds || 0));
                cards.push(`
                    <div class="pending-card" style="border-color:#e11d48; background:#fff1f2;">
                        <div class="flex-between" style="margin-bottom:5px;">
                            <strong style="color:#be123c;">⏳ Prepared Withdrawal Lock (-${C.formatNahInt(w.amount_nah)} • ${remSec}s)</strong>
                            <button type="button" class="zap-mini-btn" data-cancel-wd="${esc(w.withdrawal_id)}" style="border-color:#fb7185; color:#be123c;">✕ CANCEL LOCK</button>
                        </div>
                        <div style="font-size:11px; color:#881337;">Open <strong>📤 WITHDRAW</strong> to finish confirming, or cancel now to avoid a 5-minute expiry pause.</div>
                    </div>
                `);
            } else {
                cards.push(`
                    <div class="pending-card">
                        <div class="flex-between">
                            <strong style="color:#0b4594;">📤 Timechain Payout Confirming (-${C.formatNahInt(w.amount_nah)})</strong>
                            <a href="https://mempool.space/tx/${esc(w.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; font-size:10.5px; text-decoration:underline;">View Tx ↗</a>
                        </div>
                        <div style="color:#475569; font-size:11px; margin-top:2px;">To: ${shortAddress(w.recipient_address)} • Waiting for ${C.MIN_L1_CONFIRMATIONS} confirmations</div>
                    </div>
                `);
            }
        }

        box.style.display = "block";
        box.innerHTML = `<div class="sub-heading" style="margin-bottom:6px;">⏳ PENDING BITCOIN TIMECHAIN ACTIVITY</div>` + cards.join("");
        box.querySelectorAll("button[data-cancel-wd]").forEach((btn) => {
            btn.onclick = () => {
                touchActivity();
                cancelPreparedWithdrawal(btn.getAttribute("data-cancel-wd"), btn);
            };
        });
    }

    async function renderPocketReceiptsHistory() {
        const C = core();
        const el = byId("pocket-history-list");
        if (!el || !unlockedAccount) return;
        const txs = (walletStateSnap && Array.isArray(walletStateSnap.recent_transfers))
            ? walletStateSnap.recent_transfers
            : [];
        if (!txs.length) {
            el.textContent = "No Pocket transfers yet on this Station.";
            return;
        }

        const myAddr = unlockedAccount.address;
        const stPk = (pocketStationInfo && pocketStationInfo.station_pubkey_hex) || (walletStateSnap && walletStateSnap.station_pubkey_hex) || "";
        const rows = [];

        for (const tx of txs.slice(0, 20)) {
            if (!tx) continue;
            const sigOk = await C.verifyPaymentReceipt(tx, stPk);
            const code = C.formatReceiptMatchCode(tx.transfer_id);
            const proofUrl = buildReceiptProofUrl(activePocketStationUrl, tx.transfer_id);
            const proofLinkHtml = proofUrl
                ? ` <a href="${esc(proofUrl)}" target="_blank" rel="noopener noreferrer" class="receipt-proof-link" title="Open signed Station receipt proof">Receipt ↗</a>`
                : "";
            const rail = String(tx.rail || "").trim().toUpperCase();
            const isDep = rail === "POCKET_DEPOSIT";
            const isWd = rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW";
            const isSent = !isDep && (String(tx.sender_address || "").toLowerCase() === myAddr);

            const sign = (isDep || !isSent) ? "+" : "-";
            const color = (isDep || !isSent) ? "#059669" : "#05224d";
            const peerAddr = isSent ? tx.recipient_address : tx.sender_address;
            const peerName = findSavedPeerHandle(peerAddr);
            const peerDisp = peerName ? `${esc(peerName)} (${shortAddress(peerAddr)})` : shortAddress(peerAddr);

            let kindLabel;
            if (isDep) {
                kindLabel = "📥 Timechain Top-Up";
            } else if (isWd) {
                kindLabel = peerAddr === myAddr ? "📤 Timechain Withdraw (Self)" : `⛓️ Timechain Payout &rarr; ${peerDisp}`;
            } else if (isSent) {
                const isCold = peerAddr === getStationColdAddress(pocketStationInfo);
                kindLabel = isCold ? `🏪 Counter / Board Tap &rarr; ${peerDisp}` : `⚡ Zapped &rarr; ${peerDisp}`;
            } else {
                kindLabel = `⚡ Received from ${peerDisp}`;
            }

            const feeBig = C.parseNonNegBigInt(tx.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const stSats = Number(tx.station_fee_sats || 0);
            const feeParts = [];
            if (isSent && feeBig > 0n) feeParts.push(`fee: ${C.formatNahInt(feeBig)}`);
            if (isSent && stSats > 0) feeParts.push(`+${stSats.toLocaleString("en-US")} sats exit`);
            const feeTxt = feeParts.length ? ` • ${feeParts.join(" ")}` : "";

            const canQuickZap = !isDep && peerAddr && peerAddr !== myAddr && C.isValidP2trAddress(peerAddr) && !C.getForbiddenRecipientReason(peerAddr, pocketStationInfo);
            const zapAgainBtn = canQuickZap
                ? `<button type="button" class="zap-mini-btn" data-zap-addr="${esc(peerAddr)}" style="margin-left:5px;">⚡ ZAP</button>`
                : "";

            rows.push(`
                <div class="receipt-row flex-between" style="gap:8px;">
                    <div style="min-width:0; flex:1;">
                        <div>
                            <strong style="font-family:var(--font-mono); color:${color};">${sign}${C.formatNahInt(tx.amount_nah)}</strong>
                            <span class="receipt-code-tag" style="margin-left:4px;">${esc(code)}</span>
                            ${sigOk ? '<span style="color:#059669; font-weight:700;" title="Signed Station Receipt Verified"> ✓</span>' : '<span style="color:#be123c;" title="Receipt signature warning"> ⚠️</span>'}
                            ${proofLinkHtml}
                            ${zapAgainBtn}
                        </div>
                        <div style="font-size:11px; color:#64748b; margin-top:2px; overflow-wrap:anywhere;">
                            ${kindLabel}${esc(feeTxt)}
                        </div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${esc(formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        el.innerHTML = rows.join("");
    }

    // --- COMMUNITY ZAP CIRCLE & ACTIVE STATION POCKETS ---
    function loadSavedZapPeersFromStorage() {
        const C = core();
        savedZapPeers = [];
        const raw = readStorageStr(SAVED_PEERS_KEY);
        if (!raw) return;
        try {
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return;
            for (const p of arr) {
                if (!p || typeof p !== "object") continue;
                const addr = String(p.address || "").trim().toLowerCase();
                if (!C.isValidP2trAddress(addr)) continue;
                const handle = C.truncateUtf8Str(p.handle || "", 28);
                let stUrl = "";
                try { stUrl = C.normalizeOptionalStationUrl(p.stationUrl || "", true); } catch (e) {}
                if (!savedZapPeers.some(x => x.address === addr) && savedZapPeers.length < MAX_SAVED_PEERS) {
                    savedZapPeers.push({ address: addr, handle, stationUrl: stUrl });
                }
            }
        } catch (e) {}
    }

    function persistSavedZapPeers() {
        if (isStatelessSession) return;
        writeStorageStr(SAVED_PEERS_KEY, JSON.stringify(savedZapPeers.slice(0, MAX_SAVED_PEERS)));
    }

    function findSavedPeer(addr) {
        const clean = String(addr || "").trim().toLowerCase();
        return savedZapPeers.find(p => p.address === clean) || null;
    }

    function findSavedPeerHandle(addr) {
        const hit = findSavedPeer(addr);
        return (hit && hit.handle) ? hit.handle : "";
    }

    function buildPeerZapTarget(peerObj) {
        const C = core();
        if (peerObj.stationUrl && peerObj.stationUrl !== activePocketStationUrl) {
            try {
                return C.encodeNahPaymentUri({
                    recipientAddress: peerObj.address,
                    stationUrl: peerObj.stationUrl,
                    memo: peerObj.handle || ""
                });
            } catch (e) {}
        }
        return peerObj.address;
    }

    function handleAddZapPeerForm() {
        const C = core();
        touchActivity();
        const addrInp = byId("zap-peer-addr-input");
        const nameInp = byId("zap-peer-name-input");
        if (!addrInp) return;

        let parsed;
        try {
            parsed = C.tryParseNahInput(addrInp.value, activePocketStationUrl, true);
        } catch (err) {
            showPocketNotice("⚠️ " + esc(err.message), true);
            addrInp.focus();
            return;
        }
        const cleanAddr = parsed.address;
        const addrErr = C.explainInvalidRecipientAddress(cleanAddr, pocketStationInfo);
        if (addrErr) {
            showPocketNotice("⚠️ " + esc(addrErr), true);
            addrInp.focus();
            return;
        }
        if (unlockedAccount && cleanAddr === unlockedAccount.address) {
            showPocketNotice("⚠️ That is your own Pocket bc1p address — paste a friend or creator's address.", true);
            return;
        }

        let peerStation = (parsed.isUri && parsed.decoded && parsed.decoded.station_url)
            ? parsed.decoded.station_url
            : "";
        if (!peerStation && addrInp.dataset.stationBoundAddr === cleanAddr && addrInp.dataset.stationUrl) {
            try { peerStation = C.normalizeOptionalStationUrl(addrInp.dataset.stationUrl, true); } catch (e) {}
        }
        const rawHandle = (nameInp && nameInp.value.trim()) || (parsed.isUri && parsed.decoded && parsed.decoded.memo) || "";
        const handle = C.truncateUtf8Str(rawHandle, 28);

        const existingIdx = savedZapPeers.findIndex(p => p.address === cleanAddr);
        const entry = { address: cleanAddr, handle, stationUrl: peerStation };
        if (existingIdx >= 0) {
            savedZapPeers.splice(existingIdx, 1);
        } else if (savedZapPeers.length >= MAX_SAVED_PEERS) {
            savedZapPeers.pop();
        }
        savedZapPeers.unshift(entry);
        persistSavedZapPeers();

        addrInp.value = "";
        addrInp.dataset.stationUrl = "";
        addrInp.dataset.stationBoundAddr = "";
        if (nameInp) nameInp.value = "";
        hidePocketNotice();
        renderZapCircleList();
        renderZapBoardRows(cachedBoardTransfers.rows);
        renderPocketReceiptsHistory().catch(() => {});
    }

    function removeSavedZapPeer(addr) {
        touchActivity();
        const clean = String(addr || "").trim().toLowerCase();
        savedZapPeers = savedZapPeers.filter(p => p.address !== clean);
        persistSavedZapPeers();
        renderZapCircleList();
        renderZapBoardRows(cachedBoardTransfers.rows);
        renderPocketReceiptsHistory().catch(() => {});
    }

    function renderZapCircleList() {
        const C = core();
        const el = byId("pocket-zap-circle-list");
        if (!el) return;
        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        const coldAddr = getStationColdAddress(pocketStationInfo);

        const merged = [];
        const seen = new Set();
        for (const p of savedZapPeers) {
            if (p.address === myAddr || C.getForbiddenRecipientReason(p.address, pocketStationInfo)) continue;
            seen.add(p.address);
            merged.push({ ...p, isSaved: true });
        }

        const recentTxs = (walletStateSnap && Array.isArray(walletStateSnap.recent_transfers))
            ? walletStateSnap.recent_transfers
            : [];
        for (const tx of recentTxs) {
            if (!tx || String(tx.rail || "").toUpperCase() !== "POCKET_TO_POCKET") continue;
            const sAddr = String(tx.sender_address || "").toLowerCase();
            const rAddr = String(tx.recipient_address || "").toLowerCase();
            const peerAddr = sAddr === myAddr ? rAddr : sAddr;
            if (!peerAddr || peerAddr === myAddr || peerAddr === coldAddr || seen.has(peerAddr)) continue;
            if (!C.isValidP2trAddress(peerAddr) || C.getForbiddenRecipientReason(peerAddr, pocketStationInfo)) continue;
            seen.add(peerAddr);
            merged.push({ address: peerAddr, handle: "", stationUrl: "", isSaved: false });
            if (merged.length >= 12) break;
        }

        if (!merged.length) {
            el.textContent = "Peers you zap or save appear here for 1-tap zapping.";
            return;
        }

        el.innerHTML = merged.map((p) => {
            const zapTarget = buildPeerZapTarget(p);
            const stTag = (p.stationUrl && p.stationUrl !== activePocketStationUrl)
                ? ` <span style="color:#0b4594; font-size:10px;">(${esc(formatShopChipLabel(p.stationUrl))})</span>`
                : "";
            const titleHtml = p.handle
                ? `<div class="zap-peer-handle">⚡ ${esc(p.handle)}${stTag}</div><div class="zap-peer-addr">${shortAddress(p.address)}</div>`
                : `<div class="zap-peer-handle" style="font-family:var(--font-mono);">${shortAddress(p.address)}${stTag}</div>`;
            const nameBtnLabel = p.handle ? "✎" : "+ NAME";
            const delBtn = p.isSaved
                ? `<button type="button" class="zap-mini-btn" data-remove-peer="${esc(p.address)}" title="Remove saved peer">✕</button>`
                : "";
            return `
                <div class="zap-peer-row">
                    <div class="zap-peer-meta">${titleHtml}</div>
                    <div class="zap-peer-actions">
                        <button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapTarget)}">⚡ ZAP</button>
                        <button type="button" class="zap-mini-btn" data-name-peer="${esc(p.address)}" title="Save or rename peer">${nameBtnLabel}</button>
                        ${delBtn}
                    </div>
                </div>
            `;
        }).join("");
    }

    function renderZapBoardRows(verifiedSenders) {
        const el = byId("pocket-zap-board-list");
        if (!el) return;
        const coldAddr = getStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            el.textContent = "Connect to a Station with a configured register address to view member check-ins.";
            return;
        }
        if (!Array.isArray(verifiedSenders) || verifiedSenders.length === 0) {
            el.textContent = "No member check-ins on this Station yet — tap 📣 CHECK IN ON BOARD above to be first!";
            return;
        }

        const myAddr = unlockedAccount ? unlockedAccount.address : "";
        el.innerHTML = verifiedSenders.slice(0, 12).map((item) => {
            const isMe = item.address === myAddr;
            const handle = findSavedPeerHandle(item.address);
            const label = isMe
                ? `⭐ You (${shortAddress(item.address)})`
                : (handle ? `⚡ ${esc(handle)} (${shortAddress(item.address)})` : shortAddress(item.address));
            const actionBtns = isMe
                ? `<span style="font-family:var(--font-mono); font-size:10px; color:#059669; font-weight:700;">✓ ON BOARD</span>`
                : `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(item.address)}">⚡ ZAP</button><button type="button" class="zap-mini-btn" data-name-peer="${esc(item.address)}">${handle ? "✎" : "+ SAVE"}</button>`;

            return `
                <div class="zap-peer-row">
                    <div class="zap-peer-meta">
                        <div class="zap-peer-handle">${label}</div>
                        <div class="zap-peer-addr">Last check-in / tap: ${esc(formatLocalTime(item.lastTs))}</div>
                    </div>
                    <div class="zap-peer-actions">${actionBtns}</div>
                </div>
            `;
        }).join("");
    }

    async function refreshZapBoard(force = false) {
        const C = core();
        const el = byId("pocket-zap-board-list");
        if (!el) return;
        if (!navigator.onLine || !pocketStationInfo) {
            el.textContent = navigator.onLine ? "Connect to a Station above to load active Pockets." : "Offline — reconnect to load active Pockets.";
            return;
        }
        const coldAddr = getStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            renderZapBoardRows([]);
            return;
        }

        const cacheKey = `${activePocketStationUrl}|${coldAddr}`;
        if (!force && cachedBoardTransfers.key === cacheKey && (Date.now() - cachedBoardTransfers.ts) < ZAP_BOARD_CACHE_TTL_MS) {
            renderZapBoardRows(cachedBoardTransfers.rows);
            return;
        }

        try {
            const st = await fetchStationJson(activePocketStationUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 8500);
            const txs = Array.isArray(st && st.recent_transfers) ? st.recent_transfers : [];
            const stPk = pocketStationInfo.station_pubkey_hex;
            const seen = new Set();
            const senders = [];

            for (const tx of txs) {
                if (!tx || String(tx.recipient_address || "").toLowerCase() !== coldAddr) continue;
                if (String(tx.rail || "").trim().toUpperCase() !== "POCKET_TO_POCKET") continue;
                const sAddr = String(tx.sender_address || "").trim().toLowerCase();
                if (!sAddr || sAddr === coldAddr || seen.has(sAddr) || !C.isValidP2trAddress(sAddr)) continue;
                if (C.getForbiddenRecipientReason(sAddr, pocketStationInfo)) continue;
                if (!(await C.verifyPaymentReceipt(tx, stPk))) continue;
                seen.add(sAddr);
                senders.push({ address: sAddr, lastTs: Number(tx.created_at || 0) });
                if (senders.length >= 16) break;
            }
            cachedBoardTransfers = { key: cacheKey, ts: Date.now(), rows: senders };
            renderZapBoardRows(senders);
        } catch (e) {
            if (cachedBoardTransfers.key === cacheKey) {
                renderZapBoardRows(cachedBoardTransfers.rows);
            } else {
                el.textContent = "Could not load active Station check-ins right now.";
            }
        }
    }

    async function prepareBoardCheckInUri() {
        const C = core();
        touchActivity();
        if (!(await ensurePocketStationReady("send"))) return "";
        const coldAddr = getStationColdAddress(pocketStationInfo);
        if (!coldAddr) {
            showPocketNotice("⚠️ This Station has not configured a public register address yet.", true);
            return "";
        }
        const minTap = getPolicyBound(pocketStationInfo, "min_transfer_nah", 100n);
        return C.encodeNahPaymentUri({
            recipientAddress: coldAddr,
            amountNah: minTap,
            stationUrl: activePocketStationUrl,
            memo: "Board check-in"
        });
    }

    async function refreshPocketState(isManual = false) {
        const C = core();
        if (!unlockedAccount || !C.isSessionUnlocked()) return false;
        if (!navigator.onLine) {
            renderPocketHeroAndPorBadge();
            if (isManual) showPocketNotice("✈️ Device is offline — reconnect Wi-Fi/5G and tap <strong>↻ SYNC</strong>.", false);
            return false;
        }

        const myAddr = unlockedAccount.address;
        const mySyncSeq = ++pocketSyncSeq;
        const reqStartMs = Date.now();

        try {
            const [bundle, st] = await Promise.all([
                fetchAndVerifyStationBundle(activePocketStationUrl, Boolean(isManual), reqStartMs),
                fetchStationJson(activePocketStationUrl, `/station/v1/state/${encodeURIComponent(myAddr)}`, 10000)
            ]);
            if (mySyncSeq !== pocketSyncSeq || !isUnlockedFor(myAddr)) return false;

            pocketStationInfo = bundle.info;
            pocketUrlBinding = bundle.urlBind;

            const repBalBig = getPocketBalanceBig(st);
            const leafCheck = await C.verifyPorMerkleSumProof(
                st && st.por_proof,
                myAddr,
                bundle.info.station_pubkey_hex,
                bundle.info.vault_address,
                repBalBig,
                bundle.urlBind.bindUrl
            );

            const pairedSeqCheck = (bundle.porRootCheck.ok && leafCheck.ok)
                ? C.verifyPorSeqCoherence({
                    stationPublicUrl: bundle.urlBind.bindUrl,
                    stationPubkeyHex: bundle.info.station_pubkey_hex,
                    vaultAddress: bundle.info.vault_address,
                    infoPorSeq: bundle.porRootCheck.porSeq,
                    statePorSeq: leafCheck.porSeq,
                    requestStartedAtMs: reqStartMs,
                    stateRequestStartedAtMs: reqStartMs
                })
                : (!bundle.porRootCheck.ok ? bundle.porRootCheck : leafCheck);

            const maxLiabBig = (leafCheck.ok && leafCheck.totalLiabilitiesNah > (bundle.porRootCheck.totalLiabilitiesNah || 0n))
                ? leafCheck.totalLiabilitiesNah
                : (bundle.porRootCheck.totalLiabilitiesNah || repBalBig);

            let effVaultStatus = bundle.vaultStatus;
            if (effVaultStatus.reachable && effVaultStatus.confirmedVaultNah < maxLiabBig) {
                effVaultStatus = await getVerifiedVaultStatus(bundle.info.vault_address, maxLiabBig, bundle.info.synced_tip || 0, true);
            }

            pocketReserveHealth = evaluateStationReserveHealth({
                info: bundle.info,
                porRootCheck: leafCheck.ok ? bundle.porRootCheck : leafCheck,
                seqCheck: pairedSeqCheck,
                vaultStatus: effVaultStatus
            });

            walletStateSnap = st;
            walletSnapClientMs = Date.now();
            walletPorLeafCheck = leafCheck;
            lastPocketSyncAt = Date.now();

            renderStationTelemetryHud({ ...bundle, vaultStatus: effVaultStatus, health: pocketReserveHealth });
            renderPocketHeroAndPorBadge();
            renderPendingActivityBox();
            renderZapCircleList();
            await Promise.all([
                renderPocketReceiptsHistory(),
                refreshZapBoard(Boolean(isManual))
            ]);

            if (isManual && !pendingDeepLinkUri) hidePocketNotice();
            maybeConsumePendingDeepLink();
            return true;
        } catch (err) {
            if (mySyncSeq !== pocketSyncSeq || !isUnlockedFor(myAddr)) return false;
            renderPocketHeroAndPorBadge();
            if (isManual) {
                showPocketNotice("⚠️ Sync notice: " + esc(err.message || "Could not refresh Pocket state"), true);
            }
            return false;
        }
    }

    // --- 7. ZERO-KEYBOARD A-Z IMPORT PAD, PASSWORD UNLOCK & DEEP-LINK QUEUE ---
    function updateAirgapBar() {
        const C = core();
        const netEl = byId("pocket-net-indicator");
        const dictEl = byId("pocket-dict-badge");
        const barEl = byId("pocket-airgap-bar");
        if (netEl && barEl) {
            if (navigator.onLine) {
                netEl.textContent = "📡 NETWORK: CONNECTED";
                netEl.style.color = "#00f0ff";
                barEl.style.borderColor = "#1e4282";
            } else {
                netEl.textContent = "✈️ AIRPLANE MODE: OFFLINE";
                netEl.style.color = "#fceea7";
                barEl.style.borderColor = "#10b981";
            }
        }
        if (dictEl) {
            if (C.isOfflineReady()) {
                dictEl.textContent = "✓ DICTIONARY READY";
                dictEl.style.color = "#34d399";
            } else {
                dictEl.textContent = "⏳ DICTIONARY: LOADING...";
                dictEl.style.color = "#f4a261";
            }
        }
        const impScreen = byId("pocket-import-screen");
        if (impScreen && impScreen.style.display === "block") {
            renderImportSuggestionsAndKeys();
        }
    }

    function showOnlyPocketScreen(screenId) {
        [
            "pocket-boot-placeholder",
            "pocket-entry-screen",
            "pocket-unlock-screen",
            "pocket-import-screen",
            "pocket-vault-panel"
        ].forEach((id) => {
            const el = byId(id);
            if (el) el.style.display = (id === screenId) ? "block" : "none";
        });
    }

    function resetPasswordFields() {
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach((id) => {
            const el = byId(id);
            if (el) el.type = "password";
        });
        ["btn-show-unlock-pwd", "btn-show-import-pwd"].forEach((id) => {
            const btn = byId(id);
            if (btn) btn.textContent = "SHOW";
        });
    }

    function clearSensitiveInputs() {
        resetPasswordFields();
        ["pay-unlock-pwd", "pay-import-pwd1", "pay-import-pwd2"].forEach((id) => {
            const el = byId(id);
            if (el) el.value = "";
        });
        const meter = byId("pay-import-pwd-meter");
        if (meter) meter.innerHTML = "";
        clearImportPadState();
    }

    function focusUnlockPasswordOnDesktop() {
        try {
            if (!window.matchMedia || !window.matchMedia("(pointer: fine)").matches) return;
            setTimeout(() => {
                const unlockScreen = byId("pocket-unlock-screen");
                const pwdEl = byId("pay-unlock-pwd");
                if (unlockScreen && unlockScreen.style.display === "block" && pwdEl) {
                    pwdEl.focus({ preventScroll: true });
                }
            }, 60);
        } catch (e) {}
    }

    function showPocketEntryOrUnlockScreen() {
        const C = core();
        clearSensitiveInputs();
        if (unlockedAccount && C.isSessionUnlocked()) {
            showOnlyPocketScreen("pocket-vault-panel");
            return;
        }
        unlockedAccount = null;
        if (C.hasStoredVault()) {
            showOnlyPocketScreen("pocket-unlock-screen");
            if (pendingDeepLinkUri) focusUnlockPasswordOnDesktop();
        } else {
            showOnlyPocketScreen("pocket-entry-screen");
        }
        if (pendingDeepLinkUri) renderPendingDeepLinkNotice(false);
    }

    function openImportScreen() {
        const C = core();
        clearSensitiveInputs();
        const saveRadio = byId("pay-mode-save");
        if (saveRadio) saveRadio.checked = true;
        renderAzPadButtons();
        renderImportChips();
        renderImportSuggestionsAndKeys();
        showOnlyPocketScreen("pocket-import-screen");
        if (!pendingDeepLinkUri) hidePocketNotice();

        if (!C.isOfflineReady()) {
            C.ensureWordlistReady().then(() => {
                updateAirgapBar();
                renderImportSuggestionsAndKeys();
            }).catch((err) => {
                showPocketNotice("⚠️ " + esc(err.message || "Could not load seed word dictionary"), true);
            });
        }
    }

    function renderAzPadButtons() {
        const pad = byId("pay-import-az-pad");
        if (!pad) return;
        const letters = "abcdefghijklmnopqrstuvwxyz".split("");
        pad.innerHTML = letters.map(ch =>
            `<button type="button" data-az-letter="${ch}" class="az-key-btn">${ch.toUpperCase()}</button>`
        ).join("") + `<button type="button" id="btn-pay-az-del" class="az-key-btn" style="grid-column:span 2; color:#be123c;">⌫ DEL</button>`;

        pad.querySelectorAll("button[data-az-letter]").forEach((btn) => {
            btn.onclick = () => {
                if (!core().isOfflineReady() || importWords.length >= 24) return;
                if (importTouchPrefix.length < 8) {
                    importTouchPrefix += btn.getAttribute("data-az-letter");
                    renderImportSuggestionsAndKeys();
                }
            };
        });
        const delBtn = byId("btn-pay-az-del");
        if (delBtn) {
            delBtn.onclick = () => {
                if (importTouchPrefix.length > 0) {
                    importTouchPrefix = importTouchPrefix.slice(0, -1);
                    renderImportSuggestionsAndKeys();
                }
            };
        }
    }

    function renderImportSuggestionsAndKeys() {
        const C = core();
        const pad = byId("pay-import-az-pad");
        const strip = byId("pay-import-suggestions");
        const ready = C.isOfflineReady();
        const isFull = importWords.length >= 24;
        const allowed = (!ready || isFull) ? new Set() : new Set(C.getValidNextBip39Letters(importTouchPrefix));

        if (pad) {
            pad.querySelectorAll("button[data-az-letter]").forEach((btn) => {
                const ok = ready && !isFull && allowed.has(btn.getAttribute("data-az-letter"));
                btn.disabled = !ok;
                btn.classList.toggle("dead-key", !ok);
            });
            const delBtn = byId("btn-pay-az-del");
            if (delBtn) {
                const canDel = ready && importTouchPrefix.length > 0;
                delBtn.disabled = !canDel;
                delBtn.classList.toggle("dead-key", !canDel);
            }
        }

        if (!strip) return;
        if (!ready) {
            strip.innerHTML = `<span style="font-size:11px; font-weight:700; color:#b45309;">⏳ Loading seed dictionary...</span>`;
            return;
        }
        if (isFull) {
            strip.innerHTML = `<span style="font-size:11px; font-weight:700; color:#059669;">✓ All 24 words selected — enter a Pocket password below.</span>`;
            return;
        }
        if (!importTouchPrefix) {
            strip.innerHTML = `<span style="font-size:11px; color:#64748b;">Tap 1–4 letters below (invalid next letters lock automatically)...</span>`;
            return;
        }

        const matches = C.matchBip39WordsByPrefix(importTouchPrefix, 10);
        if (!matches.length) {
            strip.innerHTML = `<span style="font-size:11px; color:#be123c;">No seed word starts with "${esc(importTouchPrefix.toUpperCase())}" — tap ⌫ DEL</span>`;
            return;
        }
        const single = matches.length === 1;
        strip.innerHTML = matches.map((w) => {
            const cls = single ? "single-match" : (w === importTouchPrefix ? "exact-match" : "");
            return `<button type="button" data-pick-word="${esc(w)}" class="bip39-suggest-btn ${cls}">+ ${esc(w)}</button>`;
        }).join("");
        strip.querySelectorAll("button[data-pick-word]").forEach((btn) => {
            btn.onclick = () => {
                if (importWords.length >= 24) return;
                importChipsAreMasked = false;
                importWords.push(btn.getAttribute("data-pick-word"));
                importTouchPrefix = "";
                renderImportChips();
                renderImportSuggestionsAndKeys();
            };
        });
    }

    function renderImportChips() {
        const C = core();
        const box = byId("pay-import-chips");
        const cntEl = byId("pay-import-counter");
        const len = importWords.length;
        const target = len <= 12 ? 12 : 24;
        const mySeq = ++importValidationSeq;

        if (cntEl) {
            cntEl.textContent = `${len} / ${target} WORDS SELECTED`;
            cntEl.style.color = "#0b4594";
        }
        if (len === 12 || len === 24) {
            const snap = importWords.slice();
            C.validateMnemonic(snap).then((ok) => {
                snap.fill("");
                if (mySeq !== importValidationSeq || !cntEl) return;
                cntEl.textContent = ok
                    ? `✓ ${len} / ${len} WORDS — BITCOIN SECURITY CHECK PASSED`
                    : `⚠️ ${len} / ${len} WORDS — ORDER MISMATCH (CHECK PAPER)`;
                cntEl.style.color = ok ? "#059669" : "#be123c";
            }).catch(() => { snap.fill(""); });
        }

        if (!box) return;
        if (len === 0) {
            box.innerHTML = `<span style="color:#94a3b8; font-size:11px; width:100%; text-align:center;">Tap letters below to add your 12 or 24 seed words without opening your phone keyboard...</span>`;
            return;
        }
        if (importChipsAreMasked) {
            box.innerHTML = `<button type="button" id="btn-unmask-import-chips" style="background:transparent; border:none; color:#fada5e; width:100%; padding:6px; font-family:var(--font-ui); font-size:11.5px; font-weight:700; cursor:pointer;">🔒 ${len} words hidden while in background — Tap to view</button>`;
            const unmaskBtn = byId("btn-unmask-import-chips");
            if (unmaskBtn) {
                unmaskBtn.onclick = () => {
                    importChipsAreMasked = false;
                    renderImportChips();
                };
            }
            return;
        }
        box.innerHTML = importWords.map((w, i) =>
            `<span class="seed-word-chip"><span style="color:#94a3b8; font-size:9.5px;">#${i + 1}</span> ${esc(w)}</span>`
        ).join("");
    }

    function maskImportChips() {
        const impScreen = byId("pocket-import-screen");
        if (impScreen && impScreen.style.display === "block" && importWords.length > 0) {
            importChipsAreMasked = true;
            renderImportChips();
        }
    }

    function undoImportWord() {
        importChipsAreMasked = false;
        importTouchPrefix = "";
        if (importWords.length > 0) importWords.pop();
        renderImportChips();
        renderImportSuggestionsAndKeys();
    }

    function clearImportPadState() {
        importValidationSeq++;
        importChipsAreMasked = false;
        importTouchPrefix = "";
        if (Array.isArray(importWords)) importWords.fill("");
        importWords = [];
    }

    function clearAllImportWords() {
        clearImportPadState();
        renderImportChips();
        renderImportSuggestionsAndKeys();
    }

    function updatePasswordMeter() {
        const C = core();
        const p1El = byId("pay-import-pwd1");
        const p2El = byId("pay-import-pwd2");
        const meter = byId("pay-import-pwd-meter");
        if (!p1El || !meter) return;
        const p1 = String(p1El.value || "").normalize("NFC");
        const p2 = p2El ? String(p2El.value || "").normalize("NFC") : "";
        if (!p1) {
            meter.innerHTML = "";
            return;
        }
        const check = C.evaluatePasswordStrength(p1);
        let matchHtml = "";
        if (p2.length > 0) {
            matchHtml = p1 === p2
                ? ` <span style="color:#059669;">• ✓ Passwords match</span>`
                : ` <span style="color:#be123c;">• ⏳ Confirm password does not match yet</span>`;
        }
        meter.innerHTML = `<span style="color:${check.color};">${esc(check.label)}:</span> <span style="color:#475569; font-weight:500;">${esc(check.hint)}</span>${matchHtml}`;
    }

    async function activateUnlockedPocketUi(accountObj, stateless, storageBlockedNotice = false) {
        const C = core();
        unlockedAccount = accountObj;
        isStatelessSession = Boolean(stateless);
        walletStateSnap = null;
        walletPorLeafCheck = null;
        C.refreshSessionTimeout(() => lockPocketSession(true));

        const badge = byId("pocket-storage-badge");
        if (badge) {
            badge.textContent = isStatelessSession
                ? "🔥 TEMPORARY SESSION ONLY (ERASES ON LOCK OR TAB CLOSE)"
                : "🔒 SAVED PASSWORD-LOCKED POCKET (15M IDLE / 3M LOCK GUARD)";
            badge.style.color = isStatelessSession ? "#be123c" : "#059669";
        }
        const addrEl = byId("pocket-addr-display");
        if (addrEl) addrEl.innerHTML = formatAddressHighlight(accountObj.address);

        showOnlyPocketScreen("pocket-vault-panel");
        renderPocketHeroAndPorBadge();
        renderZapCircleList();

        if (storageBlockedNotice) {
            showPocketNotice("⚠️ Private Browsing detected (browser storage is blocked). Your Pocket is open in Temporary Session Mode — use a normal Safari / browser tab if you want it saved!", false);
        } else if (!pendingDeepLinkUri) {
            hidePocketNotice();
        }

        if (navigator.onLine) {
            await refreshPocketState(false);
        } else if (!storageBlockedNotice) {
            showPocketNotice("✈️ Pocket locked safely offline! Turn OFF Airplane Mode to sync your balance.", false);
        }
    }

    async function handleFinalizeImport() {
        const C = core();
        if (importWords.length !== 12 && importWords.length !== 24) {
            showPocketNotice(`⚠️ Select 12 (or 24) seed words on the touch pad above (${importWords.length} selected).`, true);
            return;
        }
        const p1El = byId("pay-import-pwd1");
        const p2El = byId("pay-import-pwd2");
        const p1 = String((p1El && p1El.value) || "").normalize("NFC");
        const p2 = String((p2El && p2El.value) || "").normalize("NFC");
        const pwdCheck = C.evaluatePasswordStrength(p1);
        if (!pwdCheck.valid) {
            showPocketNotice(`⚠️ ${esc(pwdCheck.label)}: ${esc(pwdCheck.hint)}`, true);
            if (p1El) p1El.focus();
            return;
        }
        if (p1 !== p2) {
            showPocketNotice("⚠️ Passwords do not match — type the same password in both boxes.", true);
            if (p2El) p2El.focus();
            return;
        }
        const wantRamOnly = Boolean((byId("pay-mode-ram") || {}).checked);

        await withButtonBusy("btn-pay-finalize-import", "🔐 LOCKING POCKET...", async () => {
            const wordsSnap = importWords.slice();
            try {
                const { account, persisted } = await C.importAndEncryptTaprootWallet(wordsSnap, p1, !wantRamOnly);
                clearSensitiveInputs();
                const storageBlocked = !wantRamOnly && !persisted;
                await activateUnlockedPocketUi(account, wantRamOnly || storageBlocked, storageBlocked);
            } catch (err) {
                showPocketNotice("❌ " + esc(err.message || "Could not import seed words"), true);
            } finally {
                wordsSnap.fill("");
            }
        }, "🔐 LOCK & OPEN POCKET (bc1p)");
    }

    async function handleUnlockPocket() {
        const C = core();
        const pwdEl = byId("pay-unlock-pwd");
        const pwd = String((pwdEl && pwdEl.value) || "").normalize("NFC");
        if (!pwd) {
            showPocketNotice("⚠️ Enter your Pocket password.", true);
            if (pwdEl) pwdEl.focus();
            return;
        }

        await withButtonBusy("btn-pay-unlock", "🔐 UNLOCKING...", async () => {
            try {
                const account = await C.unlockStoredTaprootWallet(pwd);
                clearSensitiveInputs();
                await activateUnlockedPocketUi(account, false, false);
            } catch (err) {
                if (pwdEl) pwdEl.value = "";
                if (err && err.vaultWiped) {
                    showPocketEntryOrUnlockScreen();
                } else if (pwdEl) {
                    pwdEl.focus();
                }
                showPocketNotice("❌ " + esc(err.message || "Incorrect password"), true);
            }
        }, "🔓 UNLOCK POCKET");
    }

    function lockPocketSession(isAutoTimeout = false) {
        if (!isAutoTimeout && isStatelessSession && unlockedAccount) {
            if (!confirm("Temporary Session Mode is active: locking erases this session from memory and you will need your 12 paper words to re-open. Continue?")) {
                return;
            }
        }
        pocketSyncSeq++;
        window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        core().lockSessionRamKey();
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        walletPorLeafCheck = null;
        showPocketEntryOrUnlockScreen();
        if (isAutoTimeout) {
            showPocketNotice("🔒 Pocket automatically locked due to inactivity or screen lock.", false);
        }
    }

    function wipePocketPrompt() {
        if (!confirm("Erase this saved Pocket from your browser? Make sure your 12 seed words are written safely on physical paper before continuing!")) {
            return;
        }
        pocketSyncSeq++;
        window.dispatchEvent(new CustomEvent(EVT_TEARDOWN_DRAWERS));
        core().wipeStoredVaultAndSession();
        unlockedAccount = null;
        isStatelessSession = false;
        walletStateSnap = null;
        walletPorLeafCheck = null;
        showPocketEntryOrUnlockScreen();
        showPocketNotice("✓ Saved Pocket erased from this browser.", false);
    }

    // --- DEEP-LINK ARRIVAL BANNER & SELF-CUSTODY COPY HELPERS ---
    function getPendingDeepLinkUri() {
        return pendingDeepLinkUri;
    }

    function setPendingDeepLinkUri(uri) {
        pendingDeepLinkUri = String(uri || "").trim();
    }

    function clearAddressBarDeepLink() {
        try {
            if (window.history && window.history.replaceState && (window.location.hash || window.location.search)) {
                window.history.replaceState(null, "", window.location.pathname || "/");
            }
        } catch (e) {}
    }

    function renderPendingDeepLinkNotice(scrollIntoView = false) {
        const C = core();
        if (!pendingDeepLinkUri) return;
        let dec;
        try {
            dec = C.decodeNahPaymentUri(pendingDeepLinkUri, activePocketStationUrl, true);
        } catch (e) {
            pendingDeepLinkUri = "";
            return;
        }

        const amtBig = dec.amount_nah_big;
        const amtBadge = amtBig > 0n
            ? `<strong style="color:#05224d; font-family:var(--font-mono);">${C.formatNahInt(amtBig)}</strong> to `
            : "";
        const memoLine = dec.memo
            ? `<div style="color:#059669; font-weight:600; margin-top:3px;">📝 Note: ${esc(dec.memo)}</div>`
            : "";
        const stationLine = dec.station_url
            ? `<div style="font-size:11px; color:#475569; margin-top:2px;">Station: <strong>${esc(formatShopChipLabel(dec.station_url))}</strong></div>`
            : "";
        const copyAmtBtn = amtBig > 0n
            ? `<button type="button" class="zap-inline-btn" data-copy-text="${esc(amtBig.toString())}">📋 COPY ${esc(C.formatNahInt(amtBig))}</button>`
            : "";
        const unlockPrompt = (unlockedAccount && isColdRegisterUnlocked())
            ? "Your unlocked wallet is this Station's Cold Register address — import a daily Cool Wallet below to zap in 0.1s, or send on Bitcoin from Cool Wallet:"
            : "Unlock or import your Pocket below to zap in 0.1s — or send directly on Bitcoin from your Cool Wallet:";

        const html = `
            <div class="flex-between" style="align-items:flex-start; margin-bottom:5px;">
                <strong style="color:#05224d;">⚡ Payment / Zap Link Ready</strong>
                <button type="button" class="zap-mini-btn" data-dismiss-deeplink="1">✕ DISMISS</button>
            </div>
            <div style="word-break:break-all; font-size:11.5px;">
                Pay ${amtBadge}<span style="font-family:var(--font-mono); font-weight:700;">${formatAddressHighlight(dec.recipient_address)}</span>
            </div>
            ${memoLine}
            ${stationLine}
            <div style="font-size:11.5px; color:#334155; margin-top:6px;">
                ${esc(unlockPrompt)}
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;">
                <button type="button" class="zap-inline-btn" data-copy-text="${esc(dec.recipient_address)}">📋 COPY bc1p ADDRESS</button>
                ${copyAmtBtn}
                <a href="${COOL_WALLET_URL}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn" style="text-decoration:none;">⚡ COOL WALLET ↗</a>
            </div>
        `;
        setNoticeBox("pocket-status-msg", html, false, scrollIntoView ? "always" : "none");
        if (!unlockedAccount && C.hasStoredVault()) {
            focusUnlockPasswordOnDesktop();
        }
    }

    function maybeConsumePendingDeepLink() {
        const C = core();
        if (!pendingDeepLinkUri || !unlockedAccount || !C.isSessionUnlocked() || pocketActionBusy || !walletStateSnap) {
            return;
        }
        if (isColdRegisterUnlocked()) {
            renderPendingDeepLinkNotice(false);
            return;
        }
        const uri = pendingDeepLinkUri;
        pendingDeepLinkUri = "";
        clearAddressBarDeepLink();
        hidePocketNotice();
        window.dispatchEvent(new CustomEvent(EVT_UNLOCK_DEEPLINK, { detail: { uri } }));
    }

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
        initTactilePressEngine,
        readStorageStr,
        writeStorageStr,
        canPersistPosStation,
        scrollElementIntoViewSmooth,
        setNoticeBox,
        renderErrorNoticeHtml,
        showPocketNotice,
        hidePocketNotice,
        bindEnterKey,
        withButtonBusy,
        copyTextWithFeedback,
        formatInputDigitsAsNah,
        formatAddressHighlight,
        shortAddress,
        formatShopChipLabel,
        formatFeeRatePlain,
        formatLocalTime,
        buildAcquireNahLinksHtml,
        buildReceiptProofUrl,
        isTimechainRailPreference,
        generateQrSvg,
        renderQrModeStage,
        getActivePocketStationUrl,
        setActivePocketStationUrl,
        getPocketStationInfo,
        getStationColdAddress,
        getPolicyBound,
        getEffectiveOpenFloor,
        fetchStationJson,
        postStationJson,
        fetchAndVerifyStationBundle,
        verifyPosStateProof,
        buildSafeBoundSwitchBtn,
        getPocketStationGate,
        loadSavedShopsFromStorage,
        renderSavedShopsBar,
        removeSavedShop,
        connectPocketStation,
        ensurePocketStationReady,
        getUnlockedAccount,
        isUnlockedFor,
        isColdRegisterUnlocked,
        isPocketActionBusy,
        withPocketActionBusy,
        getLastPocketSyncAt,
        getWalletStateSnap,
        getPocketBalanceBig,
        resolveQuotedPocketBalance,
        checkPocketDebitFeasibility,
        getLivePocketCooldowns,
        checkExpiredPreparedLock,
        touchActivity,
        postSignedPocketAction,
        fetchPocketL1Coins,
        cancelPreparedWithdrawal,
        refreshPocketState,
        loadSavedZapPeersFromStorage,
        findSavedPeer,
        findSavedPeerHandle,
        handleAddZapPeerForm,
        removeSavedZapPeer,
        refreshZapBoard,
        prepareBoardCheckInUri,
        updateAirgapBar,
        showPocketEntryOrUnlockScreen,
        openImportScreen,
        clearImportPadState,
        undoImportWord,
        clearAllImportWords,
        maskImportChips,
        resetPasswordFields,
        clearSensitiveInputs,
        updatePasswordMeter,
        handleFinalizeImport,
        handleUnlockPocket,
        lockPocketSession,
        wipePocketPrompt,
        getPendingDeepLinkUri,
        setPendingDeepLinkUri,
        clearAddressBarDeepLink,
        renderPendingDeepLinkNotice
    };

    Object.freeze(pocketApi);
    window.NahPayPocket = pocketApi;
})();
