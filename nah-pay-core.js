// ============================================================================
// NAH-PAY-CORE.JS (v3.2): LAYER 1 TAPROOT, V80 POR & TIMECHAIN ENGINE
// Design Philosophy: Pure-nah BigInt Precision • Zero-Keyboard • Zero-String RAM
// Compatibility: BIP-86 (bc1p) & BIP-340 parity with nahkahmotors.com v27.0
//                and v80 protocol parity with frozen nah-core v8.0.
// ============================================================================

(function () {
    "use strict";

    const webBtcApi = window.crypto;

    function assertWebSubtleReady() {
        if (!webBtcApi || !webBtcApi.subtle || typeof webBtcApi.getRandomValues !== "function") {
            throw new Error("Secure Context Required: Hardware Web Cryptography API is unavailable. Open nah pay over HTTPS.");
        }
    }

    // --- 1. SECP256K1 CONSTANTS & CONSTANT-STEP 64-WINDOW GENERATOR ARITHMETIC ---
    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
    const EXP_SQRT = (P + 1n) >> 2n;

    const U128_MAX = (1n << 128n) - 1n;
    const U64_MAX = (1n << 64n) - 1n;
    const U32_MAX = (1n << 32n) - 1n;
    const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";

    // NAH•SOVEREIGN•DIAMOND & v8.0 Protocol Constants
    const PROTOCOL_TAG_V = "v80";
    const NAH_RUNE_BLOCK = 946855n;
    const NAH_RUNE_TX = 118n;
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;
    const INTERNAL_CARRIER_SATS = 330n;
    const EXTERNAL_CARRIER_SATS = 546n;
    const MIN_BTC_CHANGE_SATS = 600n;
    const MIN_WITHDRAW_FEE_COIN_SATS = 1000n;
    const MIN_WITHDRAW_FEE_SATS = 30n;
    const MAX_SAFE_MINER_FEE_SATS = 50000n;
    const MIN_L1_CONFIRMATIONS = 3;
    const MAX_MEMO_UTF8_BYTES = 64;
    const POR_MAX_PAST_AGE_SEC = 900n;
    const POR_MAX_FUTURE_SKEW_SEC = 300n;
    const POR_MAX_ENDPOINT_SEQ_SPREAD = 5000;
    const POR_SEQ_JITTER_TOLERANCE = 50;
    const HTTP_DEFAULT_TIMEOUT_MS = 12000;
    const NAH_TIP_CACHE_TTL_MS = 10000;

    const DEFAULT_WEB_PAY_URL = "https://pay.nahkahmotors.com/";
    const NAH_INDEXER_API = "https://api.nahkahmotors.com/api/v1";
    const MEMPOOL_REST_API = "https://mempool.space/api";

    const NUMS_DOMAIN_TAG = "nah/nums/v8";
    const POR_LEAF_HASH_TAG = "nah/por_leaf/v8";
    const POR_NODE_HASH_TAG = "nah/por_node/v8";
    const POR_ROOT_DOMAIN_TAG = "nah/por_root/v8";
    const VAULT_BIND_DOMAIN_TAG = "nah/vault_bind/v8";
    const STATION_AUTH_DOMAIN_TAG = "nah/station_auth/v8";
    const PAYMENT_RECEIPT_DOMAIN_TAG = "nah/payment_receipt/v8";

    const PBKDF2_ROUNDS = 600000;
    const VAULT_AAD_LABEL = "NAH-PAY-POCKET-VAULT-V80-PBKDF2-600000-TAPROOT";
    const VAULT_STORAGE_KEY = "nah_pay_pocket_aes_vault_v1";
    const GUARD_STORAGE_KEY = "nah_pay_pocket_guard_v1";
    const WORDLIST_STORAGE_KEY = "nah_bip39_verified_wordlist_v1";
    const LEGACY_POR_WATERMARK_KEY = "nah_pay_por_watermarks_v1";
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;
    const SESSION_SPENT_TTL_MS = 2 * 60 * 1000;

    const TIP_HEIGHT_KEYS = [
        "synced_height", "synced_block", "tip_height", "block_height",
        "height", "nah_tip", "btc_tip", "last_indexed_block", "sync_height", "blocks"
    ];
    const PAGINATION_FLAG_KEYS = ["has_more", "truncated", "next_cursor", "next", "next_page", "next_offset"];

    let isSigningBusy = false;
    let offlineWordlistReady = false;
    let ramUnlockFailures = 0;
    let ramLockoutUntil = 0;
    let G_WINDOWS = null;
    let DEFAULT_NUMS_COLD_ADDRESS = "";
    let DEFAULT_NUMS_COLD_SPK_HEX = "";
    let numsInitPromise = null;
    let cachedNahStatusTip = { height: 0, ts: 0 };

    const TAG_PREFIX_CACHE = new Map();
    const VERIFIED_RECEIPT_CACHE = new Map();
    const SESSION_POR_ROOTS = new Map();
    const SESSION_POR_SEQ_WATERMARK = new Map();
    const SESSION_SPENT_OUTPOINTS = new Map();

    function mod(a, m = P) {
        const r = a % m;
        return r >= 0n ? r : r + m;
    }

    function modPow(base, exp, m = P) {
        let res = 1n;
        let b = mod(base, m);
        let e = exp;
        while (e > 0n) {
            if (e & 1n) res = (res * b) % m;
            b = (b * b) % m;
            e >>= 1n;
        }
        return res;
    }

    function modInv(a, m = P) {
        let [oldR, r] = [mod(a, m), m];
        if (oldR === 0n) throw new Error("Modular inverse of zero");
        let [oldS, s] = [1n, 0n];
        while (r !== 0n) {
            const q = oldR / r;
            [oldR, r] = [r, oldR - q * r];
            [oldS, s] = [s, oldS - q * s];
        }
        return mod(oldS, m);
    }

    function jacDouble(pt) {
        if (!pt || pt[1] === 0n) return null;
        const [x1, y1, z1] = pt;
        const ysq = (y1 * y1) % P;
        const s = (4n * x1 * ysq) % P;
        const m = (3n * x1 * x1) % P;
        const x3 = mod(m * m - 2n * s);
        const ysq2 = (ysq * ysq) % P;
        const y3 = mod(m * (s - x3) - 8n * ysq2);
        const z3 = (2n * y1 * z1) % P;
        return [x3, y3, z3];
    }

    function jacAdd(p1, p2) {
        if (!p1) return p2;
        if (!p2) return p1;
        const [x1, y1, z1] = p1;
        const [x2, y2, z2] = p2;
        const z1z1 = (z1 * z1) % P;
        const z2z2 = (z2 * z2) % P;
        const u1 = (x1 * z2z2) % P;
        const u2 = (x2 * z1z1) % P;
        const s1 = (y1 * z2 * z2z2) % P;
        const s2 = (y2 * z1 * z1z1) % P;
        if (u1 === u2) {
            return s1 === s2 ? jacDouble(p1) : null;
        }
        const h = mod(u2 - u1);
        const hh = (h * h) % P;
        const i = (4n * hh) % P;
        const j = (h * i) % P;
        const r = mod(2n * (s2 - s1));
        const v = (u1 * i) % P;
        const x3 = mod(r * r - j - 2n * v);
        const y3 = mod(r * (v - x3) - 2n * s1 * j);
        const zSum = z1 + z2;
        const z3 = mod(((zSum * zSum - z1z1 - z2z2) % P) * h);
        return [x3, y3, z3];
    }

    function toAffine(pt) {
        if (!pt || pt[2] === 0n) return null;
        const zInv = modInv(pt[2], P);
        const z2 = (zInv * zInv) % P;
        return [(pt[0] * z2) % P, (pt[1] * z2 * zInv) % P];
    }

    function getGeneratorWindows() {
        if (G_WINDOWS) return G_WINDOWS;
        const windows = new Array(64);
        let base = [GX, GY, 1n];
        for (let w = 0; w < 64; w++) {
            const row = new Array(16);
            row[0] = null;
            let cur = null;
            for (let d = 1; d < 16; d++) {
                cur = jacAdd(cur, base);
                row[d] = cur;
            }
            windows[w] = row;
            for (let s = 0; s < 4; s++) {
                base = jacDouble(base);
            }
        }
        G_WINDOWS = windows;
        return G_WINDOWS;
    }

    function pointMulG(scalar) {
        let k = mod(BigInt(scalar), N);
        if (k === 0n) return null;
        const wins = getGeneratorWindows();
        let acc = null;
        let dummy = wins[0][1];
        for (let w = 0; w < 64; w++) {
            const row = wins[w];
            const nib = Number(k & 0x0Fn);
            if (nib !== 0) {
                acc = jacAdd(acc, row[nib]);
            } else {
                dummy = jacAdd(dummy, row[1]);
            }
            k >>= 4n;
        }
        if (!dummy) throw new Error("Secp256k1 generator table fault");
        return toAffine(acc);
    }

    function pointMul(scalar, affinePt = null) {
        if (affinePt === null) return pointMulG(scalar);
        let k = mod(BigInt(scalar), N);
        if (k === 0n || !affinePt) return null;
        let acc = null;
        let cur = [affinePt[0], affinePt[1], 1n];
        while (k > 0n) {
            if (k & 1n) acc = jacAdd(acc, cur);
            cur = jacDouble(cur);
            k >>= 1n;
        }
        return toAffine(acc);
    }

    function pointAdd(a1, a2) {
        if (!a1) return a2;
        if (!a2) return a1;
        return toAffine(jacAdd([a1[0], a1[1], 1n], [a2[0], a2[1], 1n]));
    }

    function liftX(xBytes32) {
        if (!(xBytes32 instanceof Uint8Array) || xBytes32.length !== 32) return null;
        const x = bytesToBigInt(xBytes32);
        if (x >= P) return null;
        const c = mod(modPow(x, 3n, P) + 7n, P);
        const y = modPow(c, EXP_SQRT, P);
        if ((y * y) % P !== c) return null;
        return [x, (y & 1n) === 0n ? y : (P - y)];
    }

    // --- 2. LOSSLESS 64-BIT JSON, UNIFIED HTTP TRANSPORT, BIGINT & BYTE UTILITIES ---
    const JSON_TOKEN_RE = /"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

    function cmpBigAsc(a, b) {
        return a < b ? -1 : (a > b ? 1 : 0);
    }

    function cmpBigDesc(a, b) {
        return b > a ? 1 : (b < a ? -1 : 0);
    }

    function preferNonZeroVoutDesc(a, b) {
        return (b.vout > 0 ? 1 : 0) - (a.vout > 0 ? 1 : 0);
    }

    function parseLosslessJson(rawText) {
        const txt = String(rawText === null || rawText === undefined ? "" : rawText);
        const safeTxt = txt.replace(JSON_TOKEN_RE, (match, numToken) => {
            if (numToken !== undefined && /^-?\d{16,}$/.test(numToken)) {
                return `"${numToken}"`;
            }
            return match;
        });
        return JSON.parse(safeTxt);
    }

    function toJsonSafeInt(val) {
        const b = typeof val === "bigint" ? val : (parseNonNegBigInt(val, U64_MAX) ?? 0n);
        return b <= MAX_SAFE_BIG ? Number(b) : b.toString();
    }

    async function fetchApiJson(url, options = {}, timeoutMs = HTTP_DEFAULT_TIMEOUT_MS) {
        const ctrl = new AbortController();
        const effTimeout = Math.max(1000, Number(timeoutMs) || HTTP_DEFAULT_TIMEOUT_MS);
        const timer = setTimeout(() => ctrl.abort(), effTimeout);
        try {
            const headers = { Accept: "application/json, text/plain;q=0.8", ...(options.headers || {}) };
            const res = await fetch(url, { ...options, headers, cache: "no-store", signal: ctrl.signal });
            const txt = (await res.text()).trim();

            if (!res.ok) {
                if (txt.startsWith("{")) {
                    let errObj = null;
                    try { errObj = parseLosslessJson(txt); } catch (e) {}
                    if (errObj && errObj.error) {
                        throw new Error(String(errObj.error));
                    }
                }
                throw new Error(`HTTP ${res.status}`);
            }

            if (!txt) return {};
            if (/^\d+$/.test(txt)) return Number(txt);
            try {
                return parseLosslessJson(txt);
            } catch (e) {
                throw new Error(`Invalid JSON response (HTTP ${res.status})`);
            }
        } catch (err) {
            if (err && err.name === "AbortError") {
                throw new Error(`Timed out after ${Math.round(effTimeout / 1000)}s`);
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function postApiJson(url, payloadObj, timeoutMs = HTTP_DEFAULT_TIMEOUT_MS) {
        return fetchApiJson(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payloadObj)
        }, timeoutMs);
    }

    function bytesToBigInt(b) {
        let h = "0x";
        for (let i = 0; i < b.length; i++) h += b[i].toString(16).padStart(2, "0");
        return h === "0x" ? 0n : BigInt(h);
    }

    function bigIntTo32Bytes(num) {
        const hex = mod(num, 1n << 256n).toString(16).padStart(64, "0");
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        return out;
    }

    function bytesToHex(b) {
        let s = "";
        for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
        return s;
    }

    function isHexStr(val, expectedLen = null) {
        if (typeof val !== "string") return false;
        const s = val.trim();
        if (expectedLen !== null && s.length !== expectedLen) return false;
        return s.length > 0 && (s.length % 2 === 0) && /^[0-9a-fA-F]+$/.test(s);
    }

    function hexToBytes(h, expectedBytes = null) {
        const clean = String(h || "").trim().replace(/^0x/i, "");
        if (!isHexStr(clean, expectedBytes !== null ? expectedBytes * 2 : null)) {
            throw new Error("Invalid hexadecimal data");
        }
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        return out;
    }

    function concatBytes(...arrays) {
        let total = 0;
        for (let i = 0; i < arrays.length; i++) total += arrays[i].length;
        const res = new Uint8Array(total);
        let off = 0;
        for (let i = 0; i < arrays.length; i++) {
            res.set(arrays[i], off);
            off += arrays[i].length;
        }
        return res;
    }

    function utf8Bytes(str) {
        return new TextEncoder().encode(String(str));
    }

    function truncateUtf8Str(rawStr, maxBytes = MAX_MEMO_UTF8_BYTES) {
        const cap = Math.max(1, Math.floor(Number(maxBytes) || MAX_MEMO_UTF8_BYTES));
        let out = "";
        let used = 0;
        for (const ch of String(rawStr === null || rawStr === undefined ? "" : rawStr)) {
            const cp = ch.codePointAt(0);
            const byteLen = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4));
            if (used + byteLen > cap) break;
            out += ch;
            used += byteLen;
        }
        return out;
    }

    // Escapes RFC 3986 sub-delims [!'()*] so #nah: links paste cleanly inside CommonMark / Stacker News [label](url) links
    function encodeUriParamSafe(str) {
        return encodeURIComponent(String(str || "")).replace(/[!'()*]/g, ch =>
            "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")
        );
    }

    function zeroize(...buffers) {
        for (const b of buffers) {
            if (b && typeof b.fill === "function") b.fill(0);
        }
    }

    function writeU32LE(val) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, val >>> 0, true);
        return b;
    }

    function writeU64LE(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const big = BigInt(valBig);
        dv.setUint32(0, Number(big & 0xFFFFFFFFn) >>> 0, true);
        dv.setUint32(4, Number((big >> 32n) & 0xFFFFFFFFn) >>> 0, true);
        return b;
    }

    function writeU64BE(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const big = BigInt(valBig);
        dv.setUint32(0, Number((big >> 32n) & 0xFFFFFFFFn) >>> 0, false);
        dv.setUint32(4, Number(big & 0xFFFFFFFFn) >>> 0, false);
        return b;
    }

    function escapeHtml(str) {
        return String(str === null || str === undefined ? "" : str)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId || "").trim().replace(/[^0-9a-fA-F]/g, "").toUpperCase();
        return clean.length >= 4 ? ("#" + clean.slice(0, 4)) : "#----";
    }

    function parseStrictNahAmount(rawInput) {
        if (typeof rawInput === "bigint") {
            return (rawInput > 0n && rawInput <= MAX_NAH_SUPPLY) ? rawInput : null;
        }
        const cleaned = String(rawInput === null || rawInput === undefined ? "" : rawInput).replace(/[\s,_]/g, "");
        if (!/^\d+$/.test(cleaned) || cleaned.length > 15) return null;
        const val = BigInt(cleaned);
        return (val > 0n && val <= MAX_NAH_SUPPLY) ? val : null;
    }

    function parseNonNegBigInt(val, maxVal = MAX_NAH_SUPPLY) {
        if (typeof val === "bigint") return (val >= 0n && val <= maxVal) ? val : null;
        if (typeof val === "number") {
            if (!Number.isSafeInteger(val) || val < 0) return null;
            const b = BigInt(val);
            return b <= maxVal ? b : null;
        }
        if (typeof val === "string") {
            const s = val.trim();
            if (!/^\d+$/.test(s)) return null;
            const b = BigInt(s);
            return b <= maxVal ? b : null;
        }
        return null;
    }

    function formatNahInt(val, includeUnit = true) {
        const b = typeof val === "bigint"
            ? (val >= 0n ? val : 0n)
            : (parseNonNegBigInt(val, U128_MAX) ?? 0n);
        const numStr = b.toLocaleString("en-US");
        return includeUnit ? (numStr + (b === 1n ? " nah" : " nahs")) : numStr;
    }

    function parseOutpointString(raw) {
        const s = String(raw || "").trim().toLowerCase();
        const sep = s.indexOf(":");
        if (sep !== 64 || s.indexOf(":", sep + 1) !== -1) return null;
        const txid = s.slice(0, 64);
        const voutStr = s.slice(65);
        if (!isHexStr(txid, 64) || !/^\d+$/.test(voutStr)) return null;
        const vout = Number(voutStr);
        if (!Number.isSafeInteger(vout) || vout < 0 || vout > 65535) return null;
        return { txid, vout, outpoint: `${txid}:${vout}` };
    }

    function matchIndexedOutput(outputsList, targetVout) {
        if (!Array.isArray(outputsList)) return null;
        const vo = Number(targetVout);
        let anyExplicit = false;
        for (let idx = 0; idx < outputsList.length; idx++) {
            const item = outputsList[idx];
            if (!item || typeof item !== "object") continue;
            const rawIdx = item.vout ?? item.output_index ?? item.n;
            if (rawIdx !== undefined && rawIdx !== null) {
                anyExplicit = true;
                if (Number(rawIdx) === vo) return item;
            }
        }
        return (!anyExplicit && vo >= 0 && vo < outputsList.length) ? outputsList[vo] : null;
    }

    // Reads only explicit indexer tip fields (never historical tx heights, preventing stale-tip misclassification)
    function extractNodeTipHeight(obj) {
        if (typeof obj === "number" && Number.isSafeInteger(obj) && obj > 0) return obj;
        if (typeof obj === "string" && /^\d+$/.test(obj.trim())) return Number(obj.trim());
        if (!obj || typeof obj !== "object") return 0;

        const scopes = [obj];
        for (const subKey of ["status", "data", "result", "indexer"]) {
            if (obj[subKey] && typeof obj[subKey] === "object") scopes.push(obj[subKey]);
        }
        let best = 0;
        for (const d of scopes) {
            for (const k of TIP_HEIGHT_KEYS) {
                const raw = d[k];
                const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number(raw);
                if (Number.isSafeInteger(n) && n > best) best = n;
            }
        }
        return best;
    }

    async function resolveNahIndexerTip(addrData = null, timeoutMs = 6000) {
        const direct = extractNodeTipHeight(addrData);
        if (direct > Number(NAH_RUNE_BLOCK)) {
            cachedNahStatusTip = { height: direct, ts: Date.now() };
            return direct;
        }
        const now = Date.now();
        if (cachedNahStatusTip.height > Number(NAH_RUNE_BLOCK) && (now - cachedNahStatusTip.ts) < NAH_TIP_CACHE_TTL_MS) {
            return cachedNahStatusTip.height;
        }
        const st = await fetchApiJson(`${NAH_INDEXER_API}/status`, {}, timeoutMs);
        const stTip = extractNodeTipHeight(st);
        if (stTip > Number(NAH_RUNE_BLOCK)) {
            cachedNahStatusTip = { height: stTip, ts: Date.now() };
        }
        return stTip;
    }

    function isPaginatedUtxoEnvelope(obj, arrLen) {
        if (!obj || typeof obj !== "object") return false;
        if (PAGINATION_FLAG_KEYS.some(k => Boolean(obj[k]))) return true;
        const tot = parseNonNegBigInt(obj.total ?? obj.total_count ?? null, U64_MAX);
        if (tot !== null && tot > BigInt(arrLen)) return true;
        const lim = parseNonNegBigInt(obj.limit ?? obj.page_size ?? null, U64_MAX);
        return Boolean(lim !== null && lim > 0n && lim <= BigInt(arrLen));
    }

    function clearSessionSpentOutpoints() {
        SESSION_SPENT_OUTPOINTS.clear();
    }

    function markSessionOutpointsSpent(outpointsList) {
        const now = Date.now();
        for (const item of (outpointsList || [])) {
            const raw = typeof item === "string" ? item : (item && item.outpoint ? item.outpoint : "");
            const parsed = parseOutpointString(raw);
            if (parsed) SESSION_SPENT_OUTPOINTS.set(parsed.outpoint, now);
        }
    }

    function isSessionOutpointSpent(outpoint) {
        const key = String(outpoint || "").trim().toLowerCase();
        const ts = SESSION_SPENT_OUTPOINTS.get(key);
        if (ts === undefined) return false;
        if ((Date.now() - ts) < SESSION_SPENT_TTL_MS) return true;
        SESSION_SPENT_OUTPOINTS.delete(key);
        return false;
    }

    // --- 3. HASHING & TAGGED HASHES ---
    async function sha256(bytes) {
        assertWebSubtleReady();
        const buf = await webBtcApi.subtle.digest("SHA-256", bytes);
        return new Uint8Array(buf);
    }

    async function sha256d(bytes) {
        return await sha256(await sha256(bytes));
    }

    async function hmacSha512(keyBytes, dataBytes) {
        assertWebSubtleReady();
        const k = await webBtcApi.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
        const sig = await webBtcApi.subtle.sign("HMAC", k, dataBytes);
        return new Uint8Array(sig);
    }

    async function taggedHash(tagStr, ...chunks) {
        let prefix = TAG_PREFIX_CACHE.get(tagStr);
        if (!prefix) {
            const th = await sha256(utf8Bytes(tagStr));
            prefix = concatBytes(th, th);
            TAG_PREFIX_CACHE.set(tagStr, prefix);
        }
        return await sha256(concatBytes(prefix, ...chunks));
    }

    // --- 4. BECH32M P2TR (bc1p), NUMS BURN GUARD, STATION URLS & NAH: URI CODEC ---
    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;

    function bech32Polymod(values) {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (let p = 0; p < values.length; p++) {
            const top = chk >> 25;
            chk = ((chk & 0x1ffffff) << 5) ^ values[p];
            for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i];
        }
        return chk;
    }

    function bech32HrpExpand(hrp) {
        const out = [];
        for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
        out.push(0);
        for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
        return out;
    }

    function convertBits(data, fromBits, toBits, pad) {
        let acc = 0, bits = 0;
        const ret = [], maxv = (1 << toBits) - 1;
        for (let p = 0; p < data.length; p++) {
            if (data[p] < 0 || (data[p] >> fromBits) !== 0) return null;
            acc = (acc << fromBits) | data[p];
            bits += fromBits;
            while (bits >= toBits) {
                bits -= toBits;
                ret.push((acc >> bits) & maxv);
            }
        }
        if (pad) {
            if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
        } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv)) {
            return null;
        }
        return ret;
    }

    function encodeBech32mP2tr(xonlyPk32, hrp = "bc") {
        if (!liftX(xonlyPk32)) throw new Error("Invalid bc1p public key");
        const words = [1, ...convertBits(xonlyPk32, 8, 5, true)];
        const modVal = bech32Polymod([...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
        const chk = [];
        for (let p = 0; p < 6; p++) chk.push((modVal >> (5 * (5 - p))) & 31);
        return hrp + "1" + [...words, ...chk].map(d => BECH32_CHARSET[d]).join("");
    }

    function decodeP2trAddress(addr, expectedHrp = "bc") {
        if (typeof addr !== "string") return null;
        const s = addr.trim();
        if (s.length < 14 || s.length > 90 || (s !== s.toLowerCase() && s !== s.toUpperCase())) return null;
        const low = s.toLowerCase();
        const pos = low.lastIndexOf("1");
        if (pos < 1 || (pos + 7) > low.length || low.slice(0, pos) !== expectedHrp) return null;
        const words = [];
        for (let i = pos + 1; i < low.length; i++) {
            const idx = BECH32_CHARSET.indexOf(low[i]);
            if (idx === -1) return null;
            words.push(idx);
        }
        if (bech32Polymod([...bech32HrpExpand(expectedHrp), ...words]) !== BECH32M_CONST) return null;
        const payload = words.slice(0, -6);
        if (!payload.length || payload[0] !== 1) return null;
        const prog = convertBits(payload.slice(1), 5, 8, false);
        if (!prog || prog.length !== 32) return null;
        const pk32 = new Uint8Array(prog);
        return liftX(pk32) ? pk32 : null;
    }

    function isValidP2trAddress(addr) {
        return decodeP2trAddress(addr) !== null;
    }

    function p2trAddressToSpk(addr) {
        const pk32 = decodeP2trAddress(addr);
        if (!pk32) throw new Error("Address must be a valid bc1p Taproot Bitcoin address");
        return concatBytes(new Uint8Array([0x51, 0x20]), pk32);
    }

    async function ensureNumsColdAddress() {
        if (DEFAULT_NUMS_COLD_ADDRESS) return DEFAULT_NUMS_COLD_ADDRESS;
        if (!numsInitPromise) {
            numsInitPromise = (async () => {
                for (let ctr = 0; ctr < 256; ctr++) {
                    const cand = await taggedHash(NUMS_DOMAIN_TAG, utf8Bytes(`NAH_STATION_DEFAULT_COLD_WALLET|${ctr}`));
                    if (liftX(cand)) {
                        DEFAULT_NUMS_COLD_SPK_HEX = "5120" + bytesToHex(cand);
                        DEFAULT_NUMS_COLD_ADDRESS = encodeBech32mP2tr(cand, "bc");
                        return DEFAULT_NUMS_COLD_ADDRESS;
                    }
                }
                throw new Error("Unspendable NUMS placeholder address derivation failed");
            })();
        }
        return await numsInitPromise;
    }

    function getDefaultNumsColdAddress() {
        return DEFAULT_NUMS_COLD_ADDRESS;
    }

    function getForbiddenRecipientReason(addr, stationInfo = null) {
        const clean = String(addr || "").trim().toLowerCase();
        if (!clean) return "";
        if (DEFAULT_NUMS_COLD_ADDRESS && clean === DEFAULT_NUMS_COLD_ADDRESS) {
            return "This address is an unspendable Station setup placeholder — payments to it would be permanently burned.";
        }
        if (stationInfo && typeof stationInfo === "object") {
            const vaultAddr = String(stationInfo.vault_address || "").trim().toLowerCase();
            const stationAddr = String(stationInfo.station_address || "").trim().toLowerCase();
            if (vaultAddr && clean === vaultAddr) {
                return "This is the Station's internal Hot Vault address — use Top Up to fund your Pocket, or enter a personal or shop bc1p address.";
            }
            if (stationAddr && clean === stationAddr) {
                return "This is the Station's internal signing key address, not a payment wallet.";
            }
        }
        return "";
    }

    function explainInvalidRecipientAddress(rawAddr, stationInfo = null) {
        const s = String(rawAddr || "").trim();
        if (!s) return "";
        const low = s.toLowerCase();
        if (low.startsWith("bc1q")) {
            return "Native SegWit (bc1q...) address detected — Station Pockets and nah Runestone carriers require a Taproot bc1p... address.";
        }
        if (/^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(s)) {
            return "Legacy Bitcoin (1... / 3...) address detected — Station Pockets and nah Runestone carriers require a Taproot bc1p... address.";
        }
        if (low.startsWith("tb1") || low.startsWith("bcrt1")) {
            return "Testnet / Regtest address detected — enter a Bitcoin mainnet Taproot bc1p... address.";
        }
        if (low.startsWith("bc1p") && s !== low && s !== s.toUpperCase()) {
            return "Taproot bc1p... address cannot mix uppercase and lowercase characters — check for a copy/paste typo.";
        }
        if (!isValidP2trAddress(s)) {
            return low.startsWith("bc1p")
                ? "Invalid Taproot bc1p... address — Bech32m checksum failed (check for a missing or mistyped character)."
                : "Enter a valid Bitcoin Taproot bc1p... address (or paste a #nah: payment link).";
        }
        return getForbiddenRecipientReason(low, stationInfo);
    }

    function isLoopbackHostname(host) {
        const h = String(host || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        return h === "localhost" || h === "127.0.0.1" || h === "::1";
    }

    function isLoopbackStationUrl(urlStr) {
        try {
            return isLoopbackHostname(new URL(urlStr).hostname);
        } catch (e) {
            return false;
        }
    }

    function normalizeStationUrl(rawUrl, allowLoopbackHttp = true) {
        const clean = String(rawUrl || "").trim().replace(/\/+$/, "");
        if (!clean || clean.length > 160) throw new Error("Enter a valid Station HTTPS URL");
        let parsed;
        try {
            parsed = new URL(clean);
        } catch (e) {
            throw new Error("Invalid Station URL format");
        }
        const scheme = parsed.protocol.replace(":", "").toLowerCase();
        const host = parsed.hostname.toLowerCase();
        if (!host || host.startsWith(".") || host.endsWith(".") || (scheme !== "https" && scheme !== "http")) {
            throw new Error("Station URL must start with https://");
        }
        if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            throw new Error("Station URL cannot include login credentials, ?query, or #hash");
        }
        const isLoop = isLoopbackHostname(host);
        if (scheme === "http" && !(isLoop && allowLoopbackHttp)) {
            throw new Error("Public Station URLs must use https://");
        }
        if (!isLoop && !host.includes(".")) {
            throw new Error("Station URL must use a valid domain name");
        }
        let cleanPath = (parsed.pathname || "").replace(/\/+$/, "");
        if (cleanPath.split("/").includes("..")) throw new Error("Invalid Station URL path");
        cleanPath = cleanPath.replace(/\/(?:station\/v1(?:\/(?:info|healthz))?|info|healthz)$/i, "");
        const defPort = scheme === "https" ? "443" : "80";
        const portPart = (parsed.port && parsed.port !== defPort) ? `:${parsed.port}` : "";
        return `${scheme}://${host}${portPart}${cleanPath}`;
    }

    function coerceStationInputUrl(rawUrl, allowLoopbackHttp = true) {
        let s = String(rawUrl || "").trim();
        if (!s) throw new Error("Enter a valid Station HTTPS URL");
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
            const firstSeg = s.split("/")[0];
            const hostCand = firstSeg.startsWith("[")
                ? firstSeg.slice(1, firstSeg.indexOf("]") > 0 ? firstSeg.indexOf("]") : undefined)
                : firstSeg.split(":")[0];
            const defScheme = (allowLoopbackHttp && isLoopbackHostname(hostCand)) ? "http://" : "https://";
            s = defScheme + s;
        }
        return normalizeStationUrl(s, allowLoopbackHttp);
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = true) {
        const s = String(rawUrl || "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function inspectStationUrlBinding(connectedUrl, reportedPublicUrl) {
        const normConn = normalizeStationUrl(connectedUrl, true);
        const rawRep = String(reportedPublicUrl || "").trim();
        if (!rawRep) {
            return {
                ok: true,
                bindUrl: "",
                urlBound: isLoopbackStationUrl(normConn),
                privateUnbound: !isLoopbackStationUrl(normConn),
                reason: ""
            };
        }
        let normRep = "";
        try {
            normRep = normalizeStationUrl(rawRep, true);
        } catch (e) {
            return {
                ok: false,
                bindUrl: normConn,
                urlBound: false,
                privateUnbound: false,
                reason: "Station advertised an invalid STATION_PUBLIC_URL"
            };
        }
        if (normRep !== normConn) {
            return {
                ok: false,
                bindUrl: normRep,
                urlBound: false,
                privateUnbound: false,
                reason: `Station URL mismatch: connected to ${normConn}, while Vault signature is bound to ${normRep}`
            };
        }
        return {
            ok: true,
            bindUrl: normConn,
            urlBound: true,
            privateUnbound: false,
            reason: ""
        };
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0n, stationUrl = "", memo = "", rail = "" }) {
        const addrErr = explainInvalidRecipientAddress(recipientAddress);
        if (addrErr) throw new Error(addrErr);
        const cleanRecip = recipientAddress.trim().toLowerCase();
        const params = [];
        const hasAmount = amountNah !== null && amountNah !== undefined && String(amountNah).trim() !== "" && String(amountNah) !== "0";
        if (hasAmount) {
            const amt = parseStrictNahAmount(amountNah);
            if (!amt) throw new Error("Enter a valid whole-number nah amount");
            params.push("amount=" + amt.toString());
        }
        if (stationUrl) {
            const normSt = normalizeStationUrl(stationUrl, true);
            params.push("station=" + encodeUriParamSafe(normSt));
        }
        if (rail) {
            params.push("rail=" + encodeUriParamSafe(String(rail).trim().toUpperCase().slice(0, 32)));
        }
        const cleanMemo = truncateUtf8Str(String(memo || "").trim(), MAX_MEMO_UTF8_BYTES);
        if (cleanMemo) {
            params.push("memo=" + encodeUriParamSafe(cleanMemo));
        }
        return "nah:" + cleanRecip + (params.length ? "?" + params.join("&") : "");
    }

    // Unwraps Markdown [label](url), <url>, quotes, https://.../#nah:..., scheme-less domain/#nah:..., or ?uri=nah:...
    function unwrapNahPaymentInput(rawInput) {
        let s = String(rawInput || "").trim();
        if (!s || s.length > 1600) return "";

        const mdMatch = s.match(/^\[[^\]]*\]\(\s*([^)\s]+)\s*\)$/);
        if (mdMatch && mdMatch[1]) {
            s = mdMatch[1].trim();
        }
        if (
            (s.startsWith("<") && s.endsWith(">")) ||
            (s.startsWith('"') && s.endsWith('"')) ||
            (s.startsWith("'") && s.endsWith("'")) ||
            (s.startsWith("`") && s.endsWith("`"))
        ) {
            s = s.slice(1, -1).trim();
        }
        if (!s || s.length > 1400) return "";

        const decodeOuterIfPercentEncoded = (val) => {
            if (/^(nah|bitcoin)%3a/i.test(val)) {
                try { return decodeURIComponent(val).trim(); } catch (e) { return val; }
            }
            return val;
        };

        const extractFromUrlObj = (parsed) => {
            const rawHash = parsed.hash ? parsed.hash.slice(1).trim() : "";
            const unHash = decodeOuterIfPercentEncoded(rawHash);
            if (/^(nah:|bitcoin:|bc1p)/i.test(unHash)) {
                return unHash;
            }
            const qp = parsed.searchParams.get("uri") || parsed.searchParams.get("qr") || parsed.searchParams.get("nah") || "";
            if (qp && /^(nah:|bitcoin:|bc1p)/i.test(qp.trim())) {
                return qp.trim();
            }
            return "";
        };

        if (/^https?:\/\//i.test(s)) {
            try {
                const hit = extractFromUrlObj(new URL(s));
                if (hit) return hit;
            } catch (e) {}
            return s;
        }

        if (/^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+|localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[/?#]/i.test(s)) {
            try {
                const hit = extractFromUrlObj(new URL("https://" + s));
                if (hit) return hit;
            } catch (e) {}
        }

        if (s.startsWith("#")) {
            s = s.slice(1).trim();
        }
        return decodeOuterIfPercentEncoded(s);
    }

    function encodeNahWebQrUrl(nahUriOrParams, baseWebUrl = "") {
        const nahUri = typeof nahUriOrParams === "string"
            ? unwrapNahPaymentInput(nahUriOrParams)
            : encodeNahPaymentUri(nahUriOrParams || {});
        if (!nahUri.toLowerCase().startsWith("nah:")) {
            throw new Error("Expected a valid nah: payment URI");
        }
        let base = String(baseWebUrl || "").trim();
        if (!base) {
            if (typeof window !== "undefined" && window.location && /^https?:$/i.test(window.location.protocol)) {
                base = `${window.location.origin}${window.location.pathname}`;
            } else {
                base = DEFAULT_WEB_PAY_URL;
            }
        }
        base = base.split("#")[0].split("?")[0].replace(/\/index\.html?$/i, "/");
        if (/^https?:\/\/[^/]+$/i.test(base)) {
            base += "/";
        }
        return `${base}#${nahUri}`;
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const s = unwrapNahPaymentInput(rawInput);
        if (!s || s.length > 1024) throw new Error("QR code is empty or too long");

        if (!s.toLowerCase().startsWith("nah:")) {
            const stripped = s.toLowerCase().startsWith("bitcoin:")
                ? s.slice(8).replace(/^\/+/, "").split("?")[0].trim()
                : s;
            const addrErr = explainInvalidRecipientAddress(stripped);
            if (addrErr) throw new Error(addrErr);
            const cleanAddr = stripped.trim().toLowerCase();
            return {
                nah_uri: "nah:" + cleanAddr,
                recipient_address: cleanAddr,
                amount_nah_big: 0n,
                station_url: "",
                preferred_rail: "",
                memo: "",
                is_local_station: true
            };
        }

        const body = s.slice(4).replace(/^\/+/, "");
        const qPos = body.indexOf("?");
        const addrPart = qPos >= 0 ? body.slice(0, qPos) : body;
        const qs = qPos >= 0 ? body.slice(qPos + 1) : "";
        const rawDecodedAddr = decodeURIComponent(addrPart).trim();
        const addrErr = explainInvalidRecipientAddress(rawDecodedAddr);
        if (addrErr) throw new Error(addrErr);
        const decodedAddr = rawDecodedAddr.toLowerCase();

        const allowedKeys = new Set(["amount", "station", "rail", "memo"]);
        const q = {};
        if (qs) {
            const parts = qs.split("&").filter(Boolean);
            if (parts.length > 8) throw new Error("Payment QR has too many options");
            for (const part of parts) {
                const eq = part.indexOf("=");
                const rawK = eq >= 0 ? part.slice(0, eq) : part;
                const rawV = eq >= 0 ? part.slice(eq + 1) : "";
                const k = decodeURIComponent(rawK.replace(/\+/g, " ")).trim().toLowerCase();
                const v = decodeURIComponent(rawV.replace(/\+/g, " ")).trim();
                if (!k || (!v && k !== "memo")) {
                    throw new Error(`Payment QR link has an empty '${k || "option"}' option`);
                }
                if (!allowedKeys.has(k)) throw new Error(`Unsupported QR option '${k.slice(0, 16)}'`);
                if (Object.prototype.hasOwnProperty.call(q, k)) throw new Error(`Duplicate QR option '${k}'`);
                q[k] = v;
            }
        }

        let amtBig = 0n;
        if (q.amount) {
            const parsedAmt = parseStrictNahAmount(q.amount);
            if (!parsedAmt) throw new Error("Invalid QR nah amount");
            amtBig = parsedAmt;
        }
        const stUrl = q.station ? normalizeStationUrl(q.station, allowLoopbackHttp) : "";
        const locUrl = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";
        const cleanRail = String(q.rail || "").trim().toUpperCase().slice(0, 32);
        const cleanMemo = truncateUtf8Str(String(q.memo || "").trim(), MAX_MEMO_UTF8_BYTES);
        const canonicalNahUri = encodeNahPaymentUri({
            recipientAddress: decodedAddr,
            amountNah: amtBig,
            stationUrl: stUrl,
            memo: cleanMemo,
            rail: cleanRail
        });

        return {
            nah_uri: canonicalNahUri,
            recipient_address: decodedAddr,
            amount_nah_big: amtBig,
            station_url: stUrl,
            preferred_rail: cleanRail,
            memo: cleanMemo,
            is_local_station: Boolean(!stUrl || (locUrl && stUrl === locUrl))
        };
    }

    // Single-call input parser for #nah: web links, Markdown links, nah:/bitcoin: URIs, and plain Bitcoin addresses
    function tryParseNahInput(rawInput, localStationUrl = "", strictUri = false) {
        const raw = String(rawInput || "").trim();
        if (!raw) {
            return { isUri: false, decoded: null, address: "", rawAddress: "" };
        }
        const unwrapped = unwrapNahPaymentInput(raw);
        const isUriLike = Boolean(unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw));
        if (!isUriLike) {
            return { isUri: false, decoded: null, address: raw.toLowerCase(), rawAddress: raw };
        }
        try {
            const decoded = decodeNahPaymentUri(unwrapped, localStationUrl, true);
            return { isUri: true, decoded, address: decoded.recipient_address, rawAddress: decoded.recipient_address };
        } catch (err) {
            if (strictUri) throw err;
            return { isUri: false, decoded: null, address: raw.toLowerCase(), rawAddress: raw, error: err.message };
        }
    }

    // --- 5. SHA-256 PINNED BIP-39 WORDLIST & ZERO-STRING BYTE ENCODER ---
    let WORDLIST = null;
    let wordlistPromise = null;
    const WORDLIST_MIRRORS = [
        "https://raw.githubusercontent.com/bitcoin/bips/master/bip-0039/english.txt",
        "https://cdn.jsdelivr.net/gh/bitcoin/bips@master/bip-0039/english.txt"
    ];

    async function ensureWordlistReady() {
        if (WORDLIST && WORDLIST.length === 2048) {
            offlineWordlistReady = true;
            return WORDLIST;
        }
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            let cached = null;
            try { cached = localStorage.getItem(WORDLIST_STORAGE_KEY); } catch (e) {}
            if (cached) {
                const norm = cached.replace(/\r\n/g, "\n").trim() + "\n";
                const digest = bytesToHex(await sha256(utf8Bytes(norm)));
                if (digest === OFFICIAL_BIP39_SHA256) {
                    WORDLIST = Object.freeze(norm.trim().split("\n"));
                    offlineWordlistReady = true;
                    return WORDLIST;
                }
            }
            for (const url of WORDLIST_MIRRORS) {
                try {
                    const res = await fetch(url);
                    if (!res.ok) continue;
                    const norm = (await res.text()).replace(/\r\n/g, "\n").trim() + "\n";
                    const digest = bytesToHex(await sha256(utf8Bytes(norm)));
                    if (digest === OFFICIAL_BIP39_SHA256) {
                        try { localStorage.setItem(WORDLIST_STORAGE_KEY, norm); } catch (e) {}
                        WORDLIST = Object.freeze(norm.trim().split("\n"));
                        offlineWordlistReady = true;
                        return WORDLIST;
                    }
                } catch (e) {}
            }
            throw new Error("Unable to load BIP-39 dictionary. Connect to Wi-Fi/5G once before turning on Airplane Mode.");
        })();

        try {
            return await wordlistPromise;
        } finally {
            wordlistPromise = null;
        }
    }

    function isOfflineReady() {
        return offlineWordlistReady && Array.isArray(WORDLIST) && WORDLIST.length === 2048;
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isOfflineReady()) return [];
        const clean = String(rawPrefix || "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return [];
        const out = [];
        for (let i = 0; i < WORDLIST.length; i++) {
            if (WORDLIST[i].startsWith(clean)) {
                out.push(WORDLIST[i]);
                if (out.length >= maxResults) break;
            }
        }
        return out;
    }

    function getValidNextBip39Letters(rawPrefix) {
        if (!isOfflineReady()) return [];
        const clean = String(rawPrefix || "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return "abcdefghijklmnopqrstuvwxyz".split("");
        const nextSet = new Set();
        const pLen = clean.length;
        for (let i = 0; i < WORDLIST.length; i++) {
            const w = WORDLIST[i];
            if (w.length > pLen && w.startsWith(clean)) nextSet.add(w[pLen]);
        }
        return Array.from(nextSet);
    }

    function normalizeWordArray(wordsOrPhrase) {
        if (Array.isArray(wordsOrPhrase)) {
            const out = [];
            for (let i = 0; i < wordsOrPhrase.length; i++) {
                const w = String(wordsOrPhrase[i] || "").toLowerCase().replace(/[^a-z]/g, "");
                if (w) out.push(w);
            }
            return out;
        }
        return String(wordsOrPhrase || "")
            .normalize("NFKD")
            .toLowerCase()
            .replace(/[^a-z\s]/g, " ")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
    }

    function encodeWordsToUtf8Buffer(wordsList) {
        let byteLen = Math.max(0, wordsList.length - 1);
        for (let i = 0; i < wordsList.length; i++) byteLen += wordsList[i].length;
        const buf = new Uint8Array(byteLen);
        let pos = 0;
        for (let i = 0; i < wordsList.length; i++) {
            if (i > 0) buf[pos++] = 0x20;
            const w = wordsList[i];
            for (let j = 0; j < w.length; j++) {
                buf[pos++] = w.charCodeAt(j) & 0x7f;
            }
        }
        return buf;
    }

    async function validateMnemonic(wordsOrPhrase) {
        const words = await ensureWordlistReady();
        const list = normalizeWordArray(wordsOrPhrase);
        if (list.length !== 12 && list.length !== 24) return false;
        let bits = "";
        for (let i = 0; i < list.length; i++) {
            const idx = words.indexOf(list[i]);
            if (idx === -1) return false;
            bits += idx.toString(2).padStart(11, "0");
        }
        const entBits = (list.length * 11 * 32) / 33;
        const csBits = list.length * 11 - entBits;
        const entBytes = new Uint8Array(entBits / 8);
        for (let i = 0; i < entBytes.length; i++) {
            entBytes[i] = parseInt(bits.slice(i * 8, (i + 1) * 8), 2);
        }
        const hash = await sha256(entBytes);
        const hashBits = hash[0].toString(2).padStart(8, "0").slice(0, csBits);
        zeroize(entBytes, hash);
        return bits.slice(entBits) === hashBits;
    }

    // --- 6. BIP-32 / BIP-86 TAPROOT DERIVATION & 600K-ROUND ENCRYPTED VAULT ---
    function compressedPubkey(priv32) {
        const [x, y] = pointMulG(bytesToBigInt(priv32));
        return concatBytes(new Uint8Array([(y & 1n) ? 0x03 : 0x02]), bigIntTo32Bytes(x));
    }

    async function deriveChild(priv, chainCode, index) {
        const idxBuf = new Uint8Array(4);
        new DataView(idxBuf.buffer).setUint32(0, index >>> 0, false);
        const data = index >= 0x80000000
            ? concatBytes(new Uint8Array([0x00]), priv, idxBuf)
            : concatBytes(compressedPubkey(priv), idxBuf);
        const I = await hmacSha512(chainCode, data);
        zeroize(data);
        const IL = bytesToBigInt(I.slice(0, 32));
        if (IL >= N) throw new Error("Invalid BIP-32 child scalar");
        const childPriv = mod(IL + bytesToBigInt(priv), N);
        if (childPriv === 0n) throw new Error("Invalid zero BIP-32 child scalar");
        const outPriv = bigIntTo32Bytes(childPriv);
        const outChain = I.slice(32);
        zeroize(I);
        return { priv: outPriv, chainCode: outChain };
    }

    async function deriveBip86LeafPriv(seed64) {
        const H = 0x80000000;
        const I = await hmacSha512(utf8Bytes("Bitcoin seed"), seed64);
        let node = { priv: I.slice(0, 32), chainCode: I.slice(32) };
        zeroize(I);
        for (const idx of [86 + H, 0 + H, 0 + H, 0, 0]) {
            const next = await deriveChild(node.priv, node.chainCode, idx);
            zeroize(node.priv, node.chainCode);
            node = next;
        }
        zeroize(node.chainCode);
        return node.priv;
    }

    async function mnemonicBytesToSeed(utf8PhraseBytes) {
        assertWebSubtleReady();
        const keyMat = await webBtcApi.subtle.importKey("raw", utf8PhraseBytes, "PBKDF2", false, ["deriveBits"]);
        const bits = await webBtcApi.subtle.deriveBits(
            { name: "PBKDF2", salt: utf8Bytes("mnemonic"), iterations: 2048, hash: "SHA-512" },
            keyMat,
            512
        );
        return new Uint8Array(bits);
    }

    async function deriveTweakedTaprootMaterial(utf8PhraseBytes, includePrivateScalar = false) {
        let seed = null, privTap = null;
        try {
            seed = await mnemonicBytesToSeed(utf8PhraseBytes);
            privTap = await deriveBip86LeafPriv(seed);
            const dTap = bytesToBigInt(privTap);
            const [px, py] = pointMulG(dTap);
            const dEven = (py & 1n) === 0n ? dTap : (N - dTap);
            const internalXOnly = bigIntTo32Bytes(px);
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak");
            const tweakedPt = pointAdd([px, (py & 1n) === 0n ? py : (P - py)], pointMulG(t));
            if (!tweakedPt) throw new Error("Invalid TapTweak point");
            const [qx, qy] = tweakedPt;
            const outputKey32 = bigIntTo32Bytes(qx);
            const address = encodeBech32mP2tr(outputKey32, "bc");
            if (!includePrivateScalar) {
                return {
                    address,
                    internalPubkeyHex: bytesToHex(internalXOnly),
                    outputPubkeyHex: bytesToHex(outputKey32)
                };
            }
            let tweakedScalar = mod(dEven + t, N);
            if ((qy & 1n) !== 0n) tweakedScalar = N - tweakedScalar;
            return {
                address,
                outputKey32,
                tweakedPriv32: bigIntTo32Bytes(tweakedScalar)
            };
        } finally {
            zeroize(seed, privTap);
        }
    }

    function evaluatePasswordStrength(rawPwd) {
        const s = String(rawPwd || "").normalize("NFC");
        if (s.length > 128) {
            return { valid: false, label: "Too Long (Max 128)", color: "#e11d48", hint: "Keep password within 128 characters." };
        }
        const edgeSpace = (s.length > 0 && s !== s.trim()) ? " (Note: starts/ends with a space)" : "";
        if (s.length < 8) {
            return { valid: false, label: "Too Short (Min 8 chars)", color: "#e11d48", hint: "Use at least 8 characters." + edgeSpace };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, label: "Too Common", color: "#e11d48", hint: "Avoid simple sequences or repeated characters." + edgeSpace };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;
        if (s.length >= 12 && variety >= 3) {
            return { valid: true, label: "Strong Password", color: "#059669", hint: "600,000-round PBKDF2-SHA256 + AES-256-GCM." + edgeSpace };
        }
        return { valid: true, label: "Valid Password", color: "#0b4594", hint: "Tip: 12+ mixed characters is even stronger." + edgeSpace };
    }

    let SESSION_AES_KEY = null;
    let SESSION_VAULT_IV = null;
    let SESSION_VAULT_CT = null;
    let SESSION_EXPIRES_AT = 0;
    let TAB_HIDDEN_AT = 0;
    let SESSION_TIMER = null;
    let AUTO_LOCK_CB = null;

    function isValidVaultObject(v) {
        return Boolean(
            v && typeof v === "object" &&
            Number(v.v) === 80 &&
            Number.isInteger(Number(v.iterations)) && Number(v.iterations) >= 100000 && Number(v.iterations) <= 10000000 &&
            isHexStr(v.salt, 64) &&
            isHexStr(v.iv, 24) &&
            typeof v.ct === "string" && v.ct.length >= 32 && isHexStr(v.ct)
        );
    }

    function hasStoredVault() {
        try {
            const raw = localStorage.getItem(VAULT_STORAGE_KEY);
            if (!raw) return false;
            const ok = isValidVaultObject(JSON.parse(raw));
            if (!ok) localStorage.removeItem(VAULT_STORAGE_KEY);
            return ok;
        } catch (e) {
            try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (err) {}
            return false;
        }
    }

    function getGuardState() {
        let sf = 0, sl = 0;
        try {
            const raw = localStorage.getItem(GUARD_STORAGE_KEY);
            if (raw) {
                const p = JSON.parse(raw);
                sf = Math.max(0, Math.floor(Number(p.failures) || 0));
                sl = Math.max(0, Math.floor(Number(p.lockoutUntil) || 0));
            }
        } catch (e) {}
        ramUnlockFailures = Math.max(ramUnlockFailures, sf);
        ramLockoutUntil = Math.max(ramLockoutUntil, sl);
        return { failures: ramUnlockFailures, lockoutUntil: ramLockoutUntil };
    }

    function setGuardState(failures, lockoutUntil) {
        ramUnlockFailures = Math.max(0, Math.floor(Number(failures) || 0));
        ramLockoutUntil = Math.max(0, Math.floor(Number(lockoutUntil) || 0));
        try {
            if (ramUnlockFailures === 0 && ramLockoutUntil === 0) {
                localStorage.removeItem(GUARD_STORAGE_KEY);
            } else {
                localStorage.setItem(GUARD_STORAGE_KEY, JSON.stringify({ failures: ramUnlockFailures, lockoutUntil: ramLockoutUntil }));
            }
        } catch (e) {}
    }

    function lockSessionRamKey() {
        SESSION_AES_KEY = null;
        zeroize(SESSION_VAULT_IV, SESSION_VAULT_CT);
        SESSION_VAULT_IV = null;
        SESSION_VAULT_CT = null;
        SESSION_EXPIRES_AT = 0;
        TAB_HIDDEN_AT = 0;
        clearSessionSpentOutpoints();
        if (SESSION_TIMER) { clearTimeout(SESSION_TIMER); SESSION_TIMER = null; }
    }

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        setGuardState(0, 0);
        SESSION_POR_ROOTS.clear();
        SESSION_POR_SEQ_WATERMARK.clear();
        try {
            localStorage.removeItem(VAULT_STORAGE_KEY);
            localStorage.removeItem(LEGACY_POR_WATERMARK_KEY);
        } catch (e) {}
    }

    function isSessionUnlocked() {
        if (!SESSION_AES_KEY || !SESSION_VAULT_IV || !SESSION_VAULT_CT) return false;
        if (Date.now() > SESSION_EXPIRES_AT) {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
            return false;
        }
        return true;
    }

    function refreshSessionTimeout(onAutoLockCallback) {
        if (typeof onAutoLockCallback === "function") AUTO_LOCK_CB = onAutoLockCallback;
        SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
        if (SESSION_TIMER) clearTimeout(SESSION_TIMER);
        SESSION_TIMER = setTimeout(() => {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
        }, SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!SESSION_AES_KEY && SESSION_EXPIRES_AT === 0) return;
        if (document.hidden) {
            TAB_HIDDEN_AT = Date.now();
        } else {
            const now = Date.now();
            if ((SESSION_EXPIRES_AT > 0 && now > SESSION_EXPIRES_AT) || (TAB_HIDDEN_AT > 0 && (now - TAB_HIDDEN_AT) > BACKGROUND_LOCK_MS)) {
                lockSessionRamKey();
                if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
            }
            TAB_HIDDEN_AT = 0;
        }
    });

    window.addEventListener("pagehide", () => {
        lockSessionRamKey();
        if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
    });

    async function importAndEncryptTaprootWallet(wordsArray, password, persistToStorage = true) {
        assertWebSubtleReady();
        if (isSigningBusy) throw new Error("Encryption in progress — wait a moment");
        const words = normalizeWordArray(wordsArray);
        try {
            if (words.length !== 12 && words.length !== 24) {
                throw new Error(`Select all 12 (or 24) words (${words.length} selected)`);
            }
            if (!(await validateMnemonic(words))) {
                throw new Error("Selected words failed the Bitcoin BIP-39 checksum — check exact word order");
            }
            const normPwd = String(password || "").normalize("NFC");
            const pwdCheck = evaluatePasswordStrength(normPwd);
            if (!pwdCheck.valid) throw new Error(pwdCheck.label + ": " + pwdCheck.hint);

            isSigningBusy = true;
            let plainBytes = null, pwdBytes = null;
            try {
                await runSelfTest();
                plainBytes = encodeWordsToUtf8Buffer(words);
                words.fill("");
                const account = await deriveTweakedTaprootMaterial(plainBytes, false);

                const salt = webBtcApi.getRandomValues(new Uint8Array(32));
                const iv = webBtcApi.getRandomValues(new Uint8Array(12));
                pwdBytes = utf8Bytes(normPwd);
                const aad = utf8Bytes(VAULT_AAD_LABEL);

                const baseKey = await webBtcApi.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
                const aesKey = await webBtcApi.subtle.deriveKey(
                    { name: "PBKDF2", salt, iterations: PBKDF2_ROUNDS, hash: "SHA-256" },
                    baseKey,
                    { name: "AES-GCM", length: 256 },
                    false,
                    ["encrypt", "decrypt"]
                );
                const ctBytes = new Uint8Array(await webBtcApi.subtle.encrypt(
                    { name: "AES-GCM", iv, additionalData: aad },
                    aesKey,
                    plainBytes
                ));

                const vaultObj = {
                    v: 80,
                    kdf: "PBKDF2-SHA256",
                    iterations: PBKDF2_ROUNDS,
                    cipher: "AES-256-GCM",
                    salt: bytesToHex(salt),
                    iv: bytesToHex(iv),
                    ct: bytesToHex(ctBytes)
                };

                let persisted = false;
                try { localStorage.removeItem(LEGACY_POR_WATERMARK_KEY); } catch (e) {}
                if (persistToStorage) {
                    try {
                        if (navigator.storage && navigator.storage.persist) {
                            await navigator.storage.persist().catch(() => {});
                        }
                        const serialized = JSON.stringify(vaultObj);
                        localStorage.setItem(VAULT_STORAGE_KEY, serialized);
                        persisted = localStorage.getItem(VAULT_STORAGE_KEY) === serialized;
                    } catch (e) {
                        persisted = false;
                    }
                } else {
                    try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
                }

                clearSessionSpentOutpoints();
                SESSION_AES_KEY = aesKey;
                SESSION_VAULT_IV = new Uint8Array(iv);
                SESSION_VAULT_CT = new Uint8Array(ctBytes);
                setGuardState(0, 0);
                refreshSessionTimeout();
                return { vaultObj, account, persisted };
            } finally {
                isSigningBusy = false;
                zeroize(plainBytes, pwdBytes);
            }
        } finally {
            words.fill("");
        }
    }

    async function unlockStoredTaprootWallet(password) {
        assertWebSubtleReady();
        if (isSigningBusy) throw new Error("Unlock in progress — wait a moment");
        const raw = localStorage.getItem(VAULT_STORAGE_KEY);
        if (!raw) throw new Error("No saved Pocket wallet found on this browser");
        let vaultObj;
        try { vaultObj = JSON.parse(raw); } catch (e) {
            localStorage.removeItem(VAULT_STORAGE_KEY);
            throw new Error("Saved vault data was corrupted and reset — re-import your seed words");
        }
        if (!isValidVaultObject(vaultObj)) {
            localStorage.removeItem(VAULT_STORAGE_KEY);
            throw new Error("Invalid saved vault format — re-import your seed words");
        }

        const normPwd = String(password || "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password");
        const guard = getGuardState();
        const now = Date.now();
        if (now < guard.lockoutUntil) {
            throw new Error(`Security cooldown active — wait ${Math.ceil((guard.lockoutUntil - now) / 1000)}s`);
        }

        isSigningBusy = true;
        let salt = null, iv = null, ct = null, pwdBytes = null, plainBytes = null;
        try {
            salt = hexToBytes(vaultObj.salt, 32);
            iv = hexToBytes(vaultObj.iv, 12);
            ct = hexToBytes(vaultObj.ct);
            pwdBytes = utf8Bytes(normPwd);
            const aad = utf8Bytes(VAULT_AAD_LABEL);

            const baseKey = await webBtcApi.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
            const aesKey = await webBtcApi.subtle.deriveKey(
                { name: "PBKDF2", salt, iterations: Number(vaultObj.iterations), hash: "SHA-256" },
                baseKey,
                { name: "AES-GCM", length: 256 },
                false,
                ["decrypt"]
            );
            plainBytes = new Uint8Array(await webBtcApi.subtle.decrypt(
                { name: "AES-GCM", iv, additionalData: aad },
                aesKey,
                ct
            ));

            const account = await deriveTweakedTaprootMaterial(plainBytes, false);
            try { localStorage.removeItem(LEGACY_POR_WATERMARK_KEY); } catch (e) {}
            clearSessionSpentOutpoints();
            SESSION_AES_KEY = aesKey;
            SESSION_VAULT_IV = new Uint8Array(iv);
            SESSION_VAULT_CT = new Uint8Array(ct);
            setGuardState(0, 0);
            refreshSessionTimeout();
            return account;
        } catch (err) {
            const nextFail = guard.failures + 1;
            const rem = MAX_UNLOCK_FAILURES - nextFail;
            if (rem <= 0) {
                wipeStoredVaultAndSession();
                const wipeErr = new Error("5 failed password tries reached — saved Pocket vault has been wiped. Re-import your 12 seed words.");
                wipeErr.vaultWiped = true;
                throw wipeErr;
            }
            const penaltyMs = nextFail >= 2 ? Math.min(60000, Math.pow(2, nextFail - 1) * 2000) : 0;
            setGuardState(nextFail, Date.now() + penaltyMs);
            throw new Error(`Incorrect password (${rem} ${rem === 1 ? "try" : "tries"} left before browser vault auto-wipes)`);
        } finally {
            isSigningBusy = false;
            zeroize(salt, iv, ct, pwdBytes, plainBytes);
        }
    }

    // --- 7. CONSTANT-STEP, CSPRNG-HEDGED BIP-340 SCHNORR SIGN / VERIFY & ~3MS BATCH SIGNING ---
    async function signSchnorrBip340(msg32, priv32) {
        assertWebSubtleReady();
        if (!(msg32 instanceof Uint8Array) || msg32.length !== 32) throw new Error("Schnorr digest must be 32 bytes");
        const d0 = bytesToBigInt(priv32);
        if (d0 <= 0n || d0 >= N) throw new Error("Invalid Schnorr private key");
        const [px, py] = pointMulG(d0);
        const evenPy = (py & 1n) === 0n ? py : (P - py);
        const d = (py & 1n) === 0n ? d0 : (N - d0);

        const aux = webBtcApi.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(d);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];
        const pBytes = bigIntTo32Bytes(px);
        const randHash = await taggedHash("BIP0340/nonce", tXor, pBytes, msg32);
        zeroize(aux, tHash, dBytes, tXor);

        const k0 = mod(bytesToBigInt(randHash), N);
        if (k0 === 0n) throw new Error("Zero Schnorr nonce");
        const [rx, ry] = pointMulG(k0);
        const evenRy = (ry & 1n) === 0n ? ry : (P - ry);
        const k = (ry & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rx);
        const eHash = await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const s = mod(k + e * d, N);

        const lhs = pointMulG(s);
        const rhs = pointAdd([rx, evenRy], pointMul(e, [px, evenPy]));
        if (!lhs || !rhs || lhs[0] !== rhs[0] || lhs[1] !== rhs[1]) {
            throw new Error("Schnorr self-verification fault");
        }
        return concatBytes(rBytes, bigIntTo32Bytes(s));
    }

    async function verifySchnorrBip340(msg32, pubkey32, sig64) {
        if (
            !(msg32 instanceof Uint8Array) || msg32.length !== 32 ||
            !(pubkey32 instanceof Uint8Array) || pubkey32.length !== 32 ||
            !(sig64 instanceof Uint8Array) || sig64.length !== 64
        ) {
            return false;
        }
        const pPt = liftX(pubkey32);
        if (!pPt) return false;
        const r = bytesToBigInt(sig64.slice(0, 32));
        const s = bytesToBigInt(sig64.slice(32, 64));
        if (r >= P || s >= N) return false;
        const eHash = await taggedHash("BIP0340/challenge", sig64.slice(0, 32), pubkey32, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const rPt = pointAdd(pointMulG(s), pointMul(e, [pPt[0], P - pPt[1]]));
        return Boolean(rPt && (rPt[1] & 1n) === 0n && rPt[0] === r);
    }

    async function signTaprootDigestsBatch(digestsList, expectedAddress = "") {
        assertWebSubtleReady();
        if (isSigningBusy) throw new Error("Signing in progress — wait a moment");
        if (!isSessionUnlocked()) throw new Error("Pocket session locked — enter your password to unlock");
        if (!Array.isArray(digestsList) || digestsList.length === 0) throw new Error("No digests provided to sign");

        isSigningBusy = true;
        let plainBytes = null, mat = null;
        try {
            plainBytes = new Uint8Array(await webBtcApi.subtle.decrypt(
                { name: "AES-GCM", iv: SESSION_VAULT_IV, additionalData: utf8Bytes(VAULT_AAD_LABEL) },
                SESSION_AES_KEY,
                SESSION_VAULT_CT
            ));
            mat = await deriveTweakedTaprootMaterial(plainBytes, true);
            zeroize(plainBytes);
            if (expectedAddress && mat.address !== expectedAddress.trim().toLowerCase()) {
                throw new Error("Unlocked wallet address mismatch");
            }
            const sigs = [];
            for (const d32 of digestsList) {
                sigs.push(await signSchnorrBip340(d32, mat.tweakedPriv32));
            }
            refreshSessionTimeout();
            return sigs;
        } finally {
            isSigningBusy = false;
            if (mat && mat.tweakedPriv32) zeroize(mat.tweakedPriv32);
            zeroize(plainBytes);
        }
    }

    // --- 8. V80 AUTH, RECEIPTS, SPARSE MERKLE-SUM POR & TIMECHAIN VAULT CHECK ---
    function formatProtocolTranscript(action, ...parts) {
        return `nah_${action}_${PROTOCOL_TAG_V}|` + parts.map(p => String(p)).join("|");
    }

    async function buildSignedStationAuth({ stationPubkeyHex, action, parts = [], serverTimeOffsetSec = 0, expectedAddress = "" }) {
        const stPk32 = hexToBytes(stationPubkeyHex, 32);
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec) || 0);
        const msgStr = formatProtocolTranscript(action, ...parts, ts);
        const digest32 = await taggedHash(STATION_AUTH_DOMAIN_TAG, stPk32, utf8Bytes("|"), utf8Bytes(msgStr));
        const [sig64] = await signTaprootDigestsBatch([digest32], expectedAddress);
        return { timestamp: ts, auth_sig_hex: bytesToHex(sig64) };
    }

    async function verifyPaymentReceipt(rcpt, stationPubkeyHex = "") {
        try {
            if (!rcpt || typeof rcpt !== "object") return false;
            const effPkHex = String(stationPubkeyHex || rcpt.station_pubkey_hex || "").trim().toLowerCase();
            if (!isHexStr(effPkHex, 64) || !isHexStr(rcpt.transfer_id, 32) || !isHexStr(rcpt.receipt_sig_hex, 128)) {
                return false;
            }
            const rail = String(rcpt.rail || "").trim().toUpperCase();
            const cacheKey = `${effPkHex}|${rcpt.transfer_id.toLowerCase()}|${rcpt.receipt_sig_hex.toLowerCase()}|${rail}|${rcpt.amount_nah}|${rcpt.operator_fee_nah || 0}|${rcpt.station_fee_sats || 0}`;
            if (VERIFIED_RECEIPT_CACHE.has(cacheKey)) return VERIFIED_RECEIPT_CACHE.get(cacheKey);

            const sAddr = String(rcpt.sender_address || "").trim().toLowerCase();
            const rAddr = String(rcpt.recipient_address || "").trim().toLowerCase();
            if (!isValidP2trAddress(sAddr) || !isValidP2trAddress(rAddr)) return false;

            const amt = parseNonNegBigInt(rcpt.amount_nah, MAX_NAH_SUPPLY);
            const opFee = parseNonNegBigInt(rcpt.operator_fee_nah ?? 0, MAX_NAH_SUPPLY);
            const stSats = parseNonNegBigInt(rcpt.station_fee_sats ?? 0, 500000n);
            const ts = parseNonNegBigInt(rcpt.created_at, 10000000000n);
            if (amt === null || opFee === null || stSats === null || !ts || !rail) return false;

            const transcript = formatProtocolTranscript(
                "receipt",
                rcpt.transfer_id.trim().toLowerCase(),
                sAddr,
                rAddr,
                amt.toString(),
                opFee.toString(),
                stSats.toString(),
                rail,
                ts.toString()
            );
            const digest32 = await taggedHash(PAYMENT_RECEIPT_DOMAIN_TAG, utf8Bytes(transcript));
            const ok = await verifySchnorrBip340(digest32, hexToBytes(effPkHex, 32), hexToBytes(rcpt.receipt_sig_hex, 64));
            if (VERIFIED_RECEIPT_CACHE.size > 1024) VERIFIED_RECEIPT_CACHE.clear();
            VERIFIED_RECEIPT_CACHE.set(cacheKey, ok);
            return ok;
        } catch (e) {
            return false;
        }
    }

    let EMPTY_POR_HASHES = null;

    async function porNodeHash(depth, leftHash32, leftSumBig, rightHash32, rightSumBig) {
        return await taggedHash(
            POR_NODE_HASH_TAG,
            new Uint8Array([depth]),
            leftHash32,
            writeU64BE(leftSumBig),
            rightHash32,
            writeU64BE(rightSumBig)
        );
    }

    async function porLeafHash(key32, liabilityBig, blind32) {
        return await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("LEAF|"), key32, writeU64BE(liabilityBig), blind32);
    }

    async function getEmptyPorSubtreeHashes() {
        if (EMPTY_POR_HASHES) return EMPTY_POR_HASHES;
        const arr = new Array(257);
        arr[256] = await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("EMPTY"));
        for (let d = 255; d >= 0; d--) {
            arr[d] = await porNodeHash(d, arr[d + 1], 0n, arr[d + 1], 0n);
        }
        EMPTY_POR_HASHES = Object.freeze(arr);
        return EMPTY_POR_HASHES;
    }

    function porKeyBit(keyInt, depth) {
        return Number((keyInt >> BigInt(255 - depth)) & 1n);
    }

    async function foldPorEmptyRange(curHash32, curSumBig, keyInt, fromDepth, toDepth, emptyHashes) {
        let h = curHash32;
        for (let d = fromDepth - 1; d >= toDepth; d--) {
            if (porKeyBit(keyInt, d) === 1) {
                h = await porNodeHash(d, emptyHashes[d + 1], 0n, h, curSumBig);
            } else {
                h = await porNodeHash(d, h, curSumBig, emptyHashes[d + 1], 0n);
            }
        }
        return h;
    }

    // Guards against per-user por_seq sharding between /info and /state plus SQLite por_seq rollback (tolerating LTE burst jitter)
    function verifyPorSeqCoherence({ stationPublicUrl = "", stationPubkeyHex = "", vaultAddress = "", infoPorSeq, statePorSeq = null }) {
        try {
            const normPubUrl = normalizeOptionalStationUrl(stationPublicUrl, true);
            const stPkHex = String(stationPubkeyHex || "").trim().toLowerCase();
            const cleanV = String(vaultAddress || "").trim().toLowerCase();
            const infoSeq = Math.floor(Number(infoPorSeq || 0));
            if (!stPkHex || !cleanV || !Number.isSafeInteger(infoSeq) || infoSeq < 1) {
                return { ok: false, equivocation: false, reason: "Invalid Station reserve sequence number" };
            }

            let lowSeq = infoSeq;
            let highSeq = infoSeq;
            if (statePorSeq !== null && statePorSeq !== undefined) {
                const stSeq = Math.floor(Number(statePorSeq || 0));
                if (!Number.isSafeInteger(stSeq) || stSeq < 1) {
                    return { ok: false, equivocation: false, reason: "Invalid Pocket reserve sequence number" };
                }
                if (Math.abs(stSeq - infoSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
                    return {
                        ok: false,
                        equivocation: true,
                        reason: `Security Alert: Station served divergent reserve sequences (#${infoSeq} on /info vs. #${stSeq} on /state)`
                    };
                }
                lowSeq = Math.min(infoSeq, stSeq);
                highSeq = Math.max(infoSeq, stSeq);
            }

            const key = `${normPubUrl}|${stPkHex}|${cleanV}`;
            const prevHigh = SESSION_POR_SEQ_WATERMARK.get(key) || 0;
            if (prevHigh > 0 && (lowSeq + POR_SEQ_JITTER_TOLERANCE) < prevHigh) {
                return {
                    ok: false,
                    equivocation: true,
                    reason: `Security Alert: Station reserve sequence rolled backward (#${lowSeq} < #${prevHigh})`
                };
            }
            if (highSeq > prevHigh) {
                if (SESSION_POR_SEQ_WATERMARK.size >= 64 && !SESSION_POR_SEQ_WATERMARK.has(key)) {
                    SESSION_POR_SEQ_WATERMARK.delete(SESSION_POR_SEQ_WATERMARK.keys().next().value);
                }
                SESSION_POR_SEQ_WATERMARK.set(key, highSeq);
            }
            return { ok: true, equivocation: false, reason: "Verified" };
        } catch (e) {
            return { ok: false, equivocation: false, reason: e.message || "Reserve sequence check failed" };
        }
    }

    // Verifies dual-signed PoR root envelope strictly against the browser's wall clock (blocks unsigned server_unix_time replay)
    async function verifyPorRootEnvelope(porObj, stationPubkeyHex, vaultAddress, stationPublicUrl = "") {
        try {
            if (!porObj || typeof porObj !== "object") return { ok: false, reason: "Missing reserve proof" };
            const stPk32 = hexToBytes(stationPubkeyHex || porObj.station_pubkey_hex, 32);
            const stPkHex = bytesToHex(stPk32);
            const cleanV = String(vaultAddress || porObj.vault_address || "").trim().toLowerCase();
            const vPk32 = decodeP2trAddress(cleanV);
            if (!vPk32) return { ok: false, reason: "Invalid Vault bc1p address" };
            if (porObj.vault_address && String(porObj.vault_address).trim().toLowerCase() !== cleanV) {
                return { ok: false, reason: "Reserve proof Vault address does not match Station Hot Vault" };
            }

            const rHex = String(porObj.por_root_hex || "").trim().toLowerCase();
            if (!isHexStr(rHex, 64)) return { ok: false, reason: "Invalid PoR root hash" };

            const totLiab = parseNonNegBigInt(porObj.por_total_liabilities_nah, MAX_NAH_SUPPLY);
            const leafCnt = parseNonNegBigInt(porObj.por_leaf_count, 50000000n);
            const rTs = parseNonNegBigInt(porObj.por_root_ts, 10000000000n);
            const porSeqBig = parseNonNegBigInt(porObj.por_seq ?? 1, 10000000000n);
            if (totLiab === null || leafCnt === null || !rTs || !porSeqBig) return { ok: false, reason: "Invalid PoR bounds" };

            const curTs = BigInt(Math.floor(Date.now() / 1000));
            if (rTs < (curTs - POR_MAX_PAST_AGE_SEC) || rTs > (curTs + POR_MAX_FUTURE_SKEW_SEC)) {
                return { ok: false, reason: "Station reserve proof timestamp is stale (check your device clock or refresh)" };
            }

            if (leafCnt === 0n) {
                const expEmptyHex = bytesToHex(await taggedHash(POR_ROOT_DOMAIN_TAG, utf8Bytes(`${PROTOCOL_TAG_V}|EMPTY|${cleanV}|${rTs.toString()}`)));
                if (totLiab !== 0n || rHex !== expEmptyHex) {
                    return { ok: false, reason: "Invalid empty Station reserve proof" };
                }
            } else if (totLiab < leafCnt) {
                return { ok: false, reason: "Reserve proof sum is below active Pocket count" };
            }

            const rootMsg = formatProtocolTranscript("por_root", cleanV, rHex, totLiab.toString(), leafCnt.toString(), rTs.toString());
            const rootDigest = await taggedHash(POR_ROOT_DOMAIN_TAG, utf8Bytes(rootMsg));
            if (!isHexStr(porObj.por_sig_hex, 128) || !(await verifySchnorrBip340(rootDigest, stPk32, hexToBytes(porObj.por_sig_hex, 64)))) {
                return { ok: false, reason: "Invalid Station PoR signature" };
            }

            const normPubUrl = normalizeOptionalStationUrl(stationPublicUrl, true);
            const bindMsg = formatProtocolTranscript("vault_bind", normPubUrl, stPkHex, cleanV, rHex, rTs.toString());
            const bindDigest = await taggedHash(VAULT_BIND_DOMAIN_TAG, utf8Bytes(bindMsg));
            if (!isHexStr(porObj.vault_bind_sig_hex, 128) || !(await verifySchnorrBip340(bindDigest, vPk32, hexToBytes(porObj.vault_bind_sig_hex, 64)))) {
                return { ok: false, reason: "Bitcoin Vault ownership signature check failed" };
            }

            const seqKey = `${normPubUrl}|${stPkHex}|${cleanV}|${porSeqBig.toString()}`;
            const prev = SESSION_POR_ROOTS.get(seqKey);
            if (prev) {
                const sameSummary = (prev.totLiab === totLiab && prev.leafCnt === leafCnt);
                const sameRoot = leafCnt === 0n ? true : (prev.rootHex === rHex);
                if (!sameSummary || !sameRoot) {
                    return {
                        ok: false,
                        equivocation: true,
                        reason: `Security Alert: Station signed conflicting reserve roots at sequence #${porSeqBig.toString()}`
                    };
                }
            } else {
                if (SESSION_POR_ROOTS.size >= 128) {
                    SESSION_POR_ROOTS.delete(SESSION_POR_ROOTS.keys().next().value);
                }
                SESSION_POR_ROOTS.set(seqKey, { rootHex: rHex, totLiab, leafCnt });
            }

            return {
                ok: true,
                reason: "Verified",
                rootHex: rHex,
                totalLiabilitiesNah: totLiab,
                leafCount: Number(leafCnt),
                rootTs: Number(rTs),
                porSeq: Number(porSeqBig)
            };
        } catch (e) {
            return { ok: false, reason: e.message || "PoR verification error" };
        }
    }

    async function verifyPorMerkleSumProof(proof, userAddress, stationPubkeyHex, vaultAddress, expectedLiabilityNah = null, stationPublicUrl = "") {
        try {
            if (!proof || typeof proof !== "object") return { ok: false, reason: "Missing Merkle-Sum proof" };
            const cleanA = String(userAddress || "").trim().toLowerCase();
            if (!isValidP2trAddress(cleanA)) return { ok: false, reason: "Invalid Pocket bc1p address" };
            if (proof.address && String(proof.address).trim().toLowerCase() !== cleanA) {
                return { ok: false, reason: "Proof address mismatch" };
            }

            const rootCheck = await verifyPorRootEnvelope(proof, stationPubkeyHex, vaultAddress, stationPublicUrl);
            if (!rootCheck.ok) return rootCheck;

            const liab = parseNonNegBigInt(proof.liability_nah, MAX_NAH_SUPPLY);
            if (liab === null) return { ok: false, reason: "Invalid proof liability" };
            if (expectedLiabilityNah !== null && expectedLiabilityNah !== undefined) {
                const expBig = parseNonNegBigInt(expectedLiabilityNah, MAX_NAH_SUPPLY);
                if (expBig === null || liab !== expBig) {
                    return { ok: false, reason: "Proof balance does not match reported Pocket balance" };
                }
            }

            const steps = proof.steps;
            if (!Array.isArray(steps) || steps.length > 256) return { ok: false, reason: "Invalid Merkle steps" };

            const k32 = await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("KEY|"), utf8Bytes(cleanA));
            if (proof.leaf_key_hex && proof.leaf_key_hex.trim().toLowerCase() !== bytesToHex(k32)) {
                return { ok: false, reason: "Leaf key hash mismatch" };
            }

            const totLiab = rootCheck.totalLiabilitiesNah;
            const leafCnt = rootCheck.leafCount;
            if (leafCnt === 0) {
                const okEmpty = liab === 0n && steps.length === 0 && !proof.leaf_blind_hex;
                return {
                    ok: okEmpty,
                    reason: okEmpty ? "Verified (0 active Pockets)" : "Non-empty proof on empty root",
                    liabilityNah: 0n,
                    totalLiabilitiesNah: 0n,
                    leafCount: 0,
                    porSeq: rootCheck.porSeq
                };
            }
            if (liab > totLiab) return { ok: false, reason: "Leaf balance exceeds root liability sum" };
            if (leafCnt === 1) {
                if ((liab > 0n && (steps.length !== 0 || liab !== totLiab)) || (liab === 0n && steps.length !== 1)) {
                    return { ok: false, reason: "Invalid single-leaf Merkle structure" };
                }
            } else if (liab > 0n && steps.length === 0) {
                return { ok: false, reason: "Missing Merkle branch steps" };
            }

            const emptyHashes = await getEmptyPorSubtreeHashes();
            let curH, curS;
            if (liab > 0n) {
                if (!isHexStr(proof.leaf_blind_hex, 64)) return { ok: false, reason: "Missing leaf privacy blind" };
                curH = await porLeafHash(k32, liab, hexToBytes(proof.leaf_blind_hex, 32));
                curS = liab;
            } else {
                if (proof.leaf_blind_hex) return { ok: false, reason: "Zero leaf cannot carry blind" };
                curH = emptyHashes[256];
                curS = 0n;
            }

            const keyInt = bytesToBigInt(k32);
            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") return { ok: false, reason: "Malformed Merkle step" };
                const d = Number(st.depth);
                if (!Number.isInteger(d) || d < 0 || d >= curDepth) return { ok: false, reason: "Non-monotonic step depth" };
                if (!isHexStr(st.sibling_hash_hex, 64)) return { ok: false, reason: "Invalid sibling hash" };
                const sibH = hexToBytes(st.sibling_hash_hex, 32);
                const sibS = parseNonNegBigInt(st.sibling_sum_nah, MAX_NAH_SUPPLY);
                if (!sibS || sibS < 1n) return { ok: false, reason: "Invalid sibling sum" };

                const foldedOwn = await foldPorEmptyRange(curH, curS, keyInt, curDepth, d + 1, emptyHashes);
                if (porKeyBit(keyInt, d) === 1) {
                    curH = await porNodeHash(d, sibH, sibS, foldedOwn, curS);
                } else {
                    curH = await porNodeHash(d, foldedOwn, curS, sibH, sibS);
                }
                curS += sibS;
                if (curS > MAX_NAH_SUPPLY) return { ok: false, reason: "Merkle sum overflow" };
                curDepth = d;
            }

            const finalRootHex = bytesToHex(await foldPorEmptyRange(curH, curS, keyInt, curDepth, 0, emptyHashes));
            const ok = (curS === totLiab && finalRootHex === rootCheck.rootHex);
            return {
                ok,
                reason: ok ? "Sparse Merkle-Sum Bitcoin Vault Proof Verified" : "Merkle root or liability sum mismatch",
                liabilityNah: liab,
                totalLiabilitiesNah: totLiab,
                leafCount: leafCnt,
                porSeq: rootCheck.porSeq,
                rootHex: rootCheck.rootHex
            };
        } catch (e) {
            return { ok: false, reason: e.message || "Merkle proof verification error" };
        }
    }

    // Fail-Closed Independent Bitcoin Timechain Vault Check
    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig = 0n) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanV)) {
            return { reachable: false, coversLiabilities: false, confirmingCovers: false, reason: "Invalid Vault bc1p address" };
        }
        const reqBig = parseNonNegBigInt(requiredLiabilitiesBig, MAX_NAH_SUPPLY) ?? 0n;
        try {
            const data = await fetchApiJson(`${NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 7000);
            if (!data || typeof data !== "object") throw new Error("Empty timechain indexer response");

            const directTip = extractNodeTipHeight(data);
            if (directTip > Number(NAH_RUNE_BLOCK)) {
                cachedNahStatusTip = { height: directTip, ts: Date.now() };
            }

            let confirmedNah = parseNonNegBigInt(data.balance ?? null, MAX_NAH_SUPPLY);
            if (confirmedNah === null && Array.isArray(data.utxos)) {
                confirmedNah = 0n;
                for (const u of data.utxos) {
                    const uH = u && (u.height ?? u.block_height ?? u.created_height);
                    const isUnconf = Boolean(u && (u.confirmed === false || (uH !== undefined && uH !== null && Number(uH) <= 0)));
                    if (!isUnconf) {
                        confirmedNah += (parseNonNegBigInt(u && (u.nah ?? u.nah_amount ?? 0), MAX_NAH_SUPPLY) ?? 0n);
                    }
                }
            }
            confirmedNah = confirmedNah ?? 0n;

            let netPendingNah = 0n;
            const hist = Array.isArray(data.history) ? data.history : [];
            for (const h of hist) {
                if (!h || typeof h !== "object") continue;
                const isUnconf = (h.confirmed === false || !h.height || Number(h.height) === 0);
                if (isUnconf) {
                    const amt = parseNonNegBigInt(h.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
                    if (h.type === "RECEIVED") netPendingNah += amt;
                    else if (h.type === "SENT") netPendingNah -= amt;
                }
            }

            const rawAdjusted = confirmedNah + netPendingNah;
            const mempoolAdjusted = rawAdjusted >= 0n ? rawAdjusted : 0n;
            const effectiveVaultNah = mempoolAdjusted < confirmedNah ? mempoolAdjusted : confirmedNah;
            const covers = (confirmedNah >= reqBig) && (mempoolAdjusted >= reqBig);
            const confirmingCovers = !covers && (mempoolAdjusted >= reqBig);

            let reason = "Bitcoin timechain Vault nah balance verified";
            if (confirmingCovers) {
                reason = `Vault funding transaction confirming on the Bitcoin timechain (${formatNahInt(confirmedNah)} confirmed, ${formatNahInt(mempoolAdjusted)} after mempool)`;
            } else if (confirmedNah < reqBig) {
                reason = `Confirmed Bitcoin timechain Vault (${formatNahInt(confirmedNah)}) is below Pocket balances (${formatNahInt(reqBig)})`;
            } else if (mempoolAdjusted < reqBig) {
                reason = `Pending mempool outflow reduces Vault (${formatNahInt(mempoolAdjusted)}) below Pocket balances (${formatNahInt(reqBig)})`;
            }

            return {
                reachable: true,
                confirmedVaultNah: confirmedNah,
                netPendingNah,
                mempoolAdjustedNah: mempoolAdjusted,
                effectiveVaultNah,
                coversLiabilities: covers,
                confirmingCovers,
                reason
            };
        } catch (err) {
            return {
                reachable: false,
                confirmedVaultNah: null,
                netPendingNah: 0n,
                mempoolAdjustedNah: null,
                effectiveVaultNah: null,
                coversLiabilities: false,
                confirmingCovers: false,
                reason: "Bitcoin timechain explorer temporarily unreachable — live on-chain Vault balance unverified"
            };
        }
    }

    async function populateColdBaseline(data, target) {
        if (!data || typeof data !== "object" || !Array.isArray(data.history)) {
            return target;
        }
        let maxHistHeight = 0;
        for (const tx of data.history) {
            if (!tx || typeof tx !== "object" || !isHexStr(tx.txid, 64)) continue;
            const txid = String(tx.txid).trim().toLowerCase();
            const h = Math.floor(Number(tx.height || 0));
            const isUnconf = (tx.confirmed === false || !tx.height || h <= 0);
            if (isUnconf) {
                target.unconfirmedTxids.add(txid);
            } else {
                target.knownTxids.add(txid);
                if (Number.isSafeInteger(h) && h > maxHistHeight) maxHistHeight = h;
            }
        }
        let syncH = extractNodeTipHeight(data);
        if (syncH <= Number(NAH_RUNE_BLOCK)) {
            try {
                syncH = await resolveNahIndexerTip(data, 4000);
            } catch (e) {}
        }
        if (syncH > Number(NAH_RUNE_BLOCK)) {
            target.syncedHeight = Math.max(syncH, maxHistHeight);
            target.ok = true;
        }
        return target;
    }

    // Locks confirmed + pre-existing mempool txids & synced block height for replay-proof POS polling
    async function snapshotColdAddressBaseline(address) {
        const target = { ok: false, syncedHeight: 0, knownTxids: new Set(), unconfirmedTxids: new Set() };
        const cleanA = String(address || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanA)) return target;
        try {
            const data = await fetchApiJson(`${NAH_INDEXER_API}/address/${encodeURIComponent(cleanA)}`, {}, 5500);
            return await populateColdBaseline(data, target);
        } catch (e) {
            return target;
        }
    }

    // Detects 0-Conf Mempool & 1-Conf Upgraded Direct Timechain Customer Payments (Filters Internal Vault COLD_SWEEP)
    async function detectColdAddressMempoolNah({
        coldAddress,
        vaultAddress = "",
        exactAmountNah = 0n,
        minAmountNah = 1n,
        baseline = null,
        watchedMempoolTxids = null,
        paidTxids = null
    }) {
        const cleanC = String(coldAddress || "").trim().toLowerCase();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanC)) return null;
        const exactBig = parseNonNegBigInt(exactAmountNah, MAX_NAH_SUPPLY) ?? 0n;
        const floorBig = parseStrictNahAmount(minAmountNah) ?? 1n;

        try {
            const data = await fetchApiJson(`${NAH_INDEXER_API}/address/${encodeURIComponent(cleanC)}`, {}, 5500);
            if (!data || typeof data !== "object" || !Array.isArray(data.history)) return null;

            if (baseline && typeof baseline === "object" && !baseline.ok) {
                await populateColdBaseline(data, baseline);
                return null;
            }

            let unconfHit = null;
            for (const tx of data.history) {
                if (!tx || typeof tx !== "object" || tx.type !== "RECEIVED") continue;
                const txid = String(tx.txid || "").trim().toLowerCase();
                if (!isHexStr(txid, 64)) continue;
                if (paidTxids instanceof Set && paidTxids.has(txid)) continue;

                const cp = String(tx.counterparty || "").trim();
                if (cleanV && cp && cp.toLowerCase() === cleanV) continue;

                const amt = parseNonNegBigInt(tx.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
                if (amt <= 0n) continue;
                if (exactBig > 0n ? (amt !== exactBig) : (amt < floorBig)) continue;

                const h = Math.floor(Number(tx.height || 0));
                const isUnconf = (tx.confirmed === false || !tx.height || h <= 0);

                if (!isUnconf) {
                    const wasWatched = (watchedMempoolTxids instanceof Set && watchedMempoolTxids.has(txid));
                    const isPostBaselineBlock = Boolean(
                        baseline &&
                        baseline.ok &&
                        baseline.syncedHeight > Number(NAH_RUNE_BLOCK) &&
                        h > baseline.syncedHeight &&
                        !(baseline.knownTxids instanceof Set && baseline.knownTxids.has(txid)) &&
                        !(baseline.unconfirmedTxids instanceof Set && baseline.unconfirmedTxids.has(txid))
                    );
                    if (wasWatched || isPostBaselineBlock) {
                        return {
                            txid,
                            amountNahBig: amt,
                            counterparty: cp,
                            confirmed: true,
                            blockHeight: h
                        };
                    }
                    continue;
                }

                const preExistingUnconf = Boolean(
                    baseline && (
                        (baseline.unconfirmedTxids instanceof Set && baseline.unconfirmedTxids.has(txid)) ||
                        (baseline.knownTxids instanceof Set && baseline.knownTxids.has(txid))
                    )
                );
                if (preExistingUnconf) continue;
                if (watchedMempoolTxids instanceof Set && watchedMempoolTxids.has(txid)) continue;

                if (!unconfHit) {
                    unconfHit = {
                        txid,
                        amountNahBig: amt,
                        counterparty: cp,
                        confirmed: false,
                        blockHeight: 0
                    };
                }
            }
            return unconfHit;
        } catch (e) {}
        return null;
    }

    // --- 9. SEGWIT V2 CODEC, RUNESTONE ENCODER, ZERO-SCAN 2-OF-2 TIMECHAIN COINS & LOCAL TAPSIGHASH ---
    function encodeVarInt(n) {
        if (n < 0xfd) return new Uint8Array([n]);
        if (n <= 0xffff) {
            const b = new Uint8Array(3);
            b[0] = 0xfd;
            new DataView(b.buffer).setUint16(1, n, true);
            return b;
        }
        const b = new Uint8Array(5);
        b[0] = 0xfe;
        new DataView(b.buffer).setUint32(1, n >>> 0, true);
        return b;
    }

    function encodeOutpointLE(txidHex, vout) {
        return concatBytes(hexToBytes(txidHex, 32).reverse(), writeU32LE(vout));
    }

    function encodeTxOutLE(valueBig, spkBytes) {
        return concatBytes(writeU64LE(valueBig), encodeVarInt(spkBytes.length), spkBytes);
    }

    function readVarInt(buf, pos) {
        if (pos >= buf.length) throw new Error("Truncated transaction varint");
        const b0 = buf[pos];
        if (b0 < 0xfd) return [b0, pos + 1];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (b0 === 0xfd) {
            if (pos + 3 > buf.length) throw new Error("Truncated 16-bit varint");
            const v = dv.getUint16(pos + 1, true);
            if (v < 0xfd) throw new Error("Non-canonical 16-bit varint");
            return [v, pos + 3];
        }
        if (b0 === 0xfe) {
            if (pos + 5 > buf.length) throw new Error("Truncated 32-bit varint");
            const v = dv.getUint32(pos + 1, true);
            if (v < 0x10000) throw new Error("Non-canonical 32-bit varint");
            return [v, pos + 5];
        }
        throw new Error("Unsupported 64-bit count varint");
    }

    function encodeLeb128(numBig) {
        let v = BigInt(numBig);
        if (v < 0n) throw new Error("Negative LEB128");
        const out = [];
        while (true) {
            let byte = Number(v & 0x7Fn);
            v >>= 7n;
            if (v !== 0n) byte |= 0x80;
            out.push(byte);
            if (v === 0n) break;
        }
        return new Uint8Array(out);
    }

    function decodeLeb128List(buf) {
        const vals = [];
        let pos = 0;
        while (pos < buf.length) {
            let n = 0n, shift = 0n;
            while (true) {
                if (pos >= buf.length || shift > 127n) return null;
                const b = buf[pos++];
                const part = BigInt(b & 0x7f) << shift;
                if ((n | part) > U128_MAX) return null;
                n |= part;
                if ((b & 0x80) === 0) {
                    vals.push(n);
                    break;
                }
                shift += 7n;
            }
        }
        return vals;
    }

    function encodeNahRunestoneSpk(edicts, totalOutputs, defaultPointerOut = null) {
        const chunks = [];
        if (defaultPointerOut !== null && defaultPointerOut !== undefined) {
            const ptr = Number(defaultPointerOut);
            if (!Number.isInteger(ptr) || ptr < 0 || ptr >= totalOutputs) {
                throw new Error("Invalid Runestone pointer target");
            }
            chunks.push(encodeLeb128(22n), encodeLeb128(BigInt(ptr)));
        }
        chunks.push(encodeLeb128(0n));
        let prevB = 0n, prevT = 0n;
        for (const ed of edicts) {
            const amt = BigInt(ed.amount);
            const vo = Number(ed.outputIndex);
            if (amt <= 0n || vo < 1 || vo >= totalOutputs) {
                throw new Error("Invalid Runestone edict target");
            }
            const dB = NAH_RUNE_BLOCK - prevB;
            const dT = dB === 0n ? (NAH_RUNE_TX - prevT) : NAH_RUNE_TX;
            prevB = NAH_RUNE_BLOCK;
            prevT = NAH_RUNE_TX;
            chunks.push(encodeLeb128(dB), encodeLeb128(dT), encodeLeb128(amt), encodeLeb128(BigInt(vo)));
        }
        const payload = concatBytes(...chunks);
        const hdr = payload.length <= 75 ? new Uint8Array([payload.length]) : new Uint8Array([0x4c, payload.length]);
        if (2 + hdr.length + payload.length > 83) throw new Error("Runestone exceeds 83-byte relay limit");
        return concatBytes(new Uint8Array([0x6a, 0x5d]), hdr, payload);
    }

    function extractRunestonePushdata(spk) {
        if (!(spk instanceof Uint8Array) || spk.length < 2 || spk[0] !== 0x6a || spk[1] !== 0x5d) return null;
        let pos = 2;
        const dv = new DataView(spk.buffer, spk.byteOffset, spk.byteLength);
        const chunks = [];
        while (pos < spk.length) {
            const op = spk[pos++];
            let len = 0;
            if (op <= 75) {
                len = op;
            } else if (op === 0x4c && pos + 1 <= spk.length) {
                len = spk[pos++];
            } else if (op === 0x4d && pos + 2 <= spk.length) {
                len = dv.getUint16(pos, true);
                pos += 2;
            } else if (op === 0x4e && pos + 4 <= spk.length) {
                len = dv.getUint32(pos, true);
                pos += 4;
            } else {
                return null;
            }
            if (pos + len > spk.length) return null;
            chunks.push(spk.slice(pos, pos + len));
            pos += len;
        }
        return concatBytes(...chunks);
    }

    function parseUnsignedBaseTx(rawHex) {
        const buf = hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Truncated transaction");
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const version = dv.getInt32(0, true);
        let pos = 4;
        if (buf[pos] === 0x00) {
            throw new Error("Expected unsigned base transaction without witness");
        }
        const [inCnt, p1] = readVarInt(buf, pos);
        pos = p1;
        if (inCnt < 1) throw new Error("Empty transaction inputs");
        const inputs = [];
        const seenOps = new Set();
        for (let i = 0; i < inCnt; i++) {
            if (pos + 36 > buf.length) throw new Error("Truncated input coin reference");
            const txid = bytesToHex(new Uint8Array(buf.slice(pos, pos + 32)).reverse());
            const vout = dv.getUint32(pos + 32, true);
            pos += 36;
            const [sLen, p2] = readVarInt(buf, pos);
            pos = p2;
            if (sLen !== 0 || pos + 4 > buf.length) {
                throw new Error("Unexpected scriptSig in Taproot transaction");
            }
            const seq = dv.getUint32(pos, true);
            pos += 4;
            const outpoint = `${txid}:${vout}`;
            if (seenOps.has(outpoint)) throw new Error("Duplicate transaction input coin");
            seenOps.add(outpoint);
            inputs.push({ txid, vout, outpoint, sequence: seq });
        }
        const [outCnt, p3] = readVarInt(buf, pos);
        pos = p3;
        if (outCnt < 1) throw new Error("Empty transaction outputs");
        const outputs = [];
        for (let i = 0; i < outCnt; i++) {
            if (pos + 8 > buf.length) throw new Error("Truncated output value");
            const lo = BigInt(dv.getUint32(pos, true));
            const hi = BigInt(dv.getUint32(pos + 4, true));
            const val = (hi << 32n) | lo;
            pos += 8;
            const [pkLen, p4] = readVarInt(buf, pos);
            pos = p4;
            if (pos + pkLen > buf.length) throw new Error("Truncated output script");
            outputs.push({ value: val, scriptPubKey: buf.slice(pos, pos + pkLen) });
            pos += pkLen;
        }
        if (pos + 4 !== buf.length) throw new Error("Unexpected trailing bytes in transaction");
        const locktime = dv.getUint32(pos, true);
        return { rawBytes: buf, version, inputs, outputs, locktime };
    }

    function estimateTaprootVsize(numInputs, outputsList) {
        const outsLen = outputsList.reduce((acc, o) => acc + 8 + encodeVarInt(o.scriptPubKey.length).length + o.scriptPubKey.length, 0);
        const baseLen = 4 + encodeVarInt(numInputs).length + (numInputs * 41) + encodeVarInt(outputsList.length).length + outsLen + 4;
        const fullLen = baseLen + 2 + (numInputs * 66);
        return Math.ceil((baseLen * 3 + fullLen) / 4);
    }

    async function computeTaprootKeypathSighashes(version, inputs, outputs, locktime = 0) {
        const verB = writeU32LE(version);
        const ltB = writeU32LE(locktime);
        const shaPrevouts = await sha256(concatBytes(...inputs.map(i => encodeOutpointLE(i.txid, i.vout))));
        const shaAmounts = await sha256(concatBytes(...inputs.map(i => writeU64LE(i.value))));
        const shaSpks = await sha256(concatBytes(...inputs.map(i => concatBytes(encodeVarInt(i.scriptPubKey.length), i.scriptPubKey))));
        const shaSeqs = await sha256(concatBytes(...inputs.map(i => writeU32LE(i.sequence ?? 0xfffffffd))));
        const shaOuts = await sha256(concatBytes(...outputs.map(o => encodeTxOutLE(o.value, o.scriptPubKey))));

        const digests = [];
        for (let idx = 0; idx < inputs.length; idx++) {
            const msg = concatBytes(
                new Uint8Array([0x00, 0x00]),
                verB,
                ltB,
                shaPrevouts,
                shaAmounts,
                shaSpks,
                shaSeqs,
                shaOuts,
                new Uint8Array([0x00]),
                writeU32LE(idx)
            );
            digests.push(await taggedHash("TapSighash", msg));
        }
        return digests;
    }

    function normalizeCoinItem(c) {
        if (!c || typeof c !== "object") return null;
        let parsedOp = null;
        if (c.txid !== undefined && c.vout !== undefined) {
            parsedOp = parseOutpointString(`${String(c.txid).trim()}:${String(c.vout).trim()}`);
        } else if (typeof c.outpoint === "string") {
            parsedOp = parseOutpointString(c.outpoint);
        }
        if (!parsedOp) return null;
        const sats = parseNonNegBigInt(c.sats ?? c.sats_value ?? c.value ?? 0, MAX_SATS_SUPPLY);
        const nah = parseNonNegBigInt(c.nah ?? c.nah_amount ?? 0, MAX_NAH_SUPPLY);
        if (sats === null || nah === null) return null;
        return {
            txid: parsedOp.txid,
            vout: parsedOp.vout,
            outpoint: parsedOp.outpoint,
            sats,
            nah,
            confirmations: Math.max(0, Math.floor(Number(c.confirmations || 0))),
            mayCarryPendingNah: Boolean(c.mayCarryPendingNah) || nah > 0n
        };
    }

    function makeEmptyWalletCoins(cleanAddr, effTip) {
        return {
            address: cleanAddr,
            synced_tip: effTip,
            nah_coins: [],
            btc_fee_coins: [],
            deposit_btc_fee_coins: [],
            confirming_coins: [],
            incoming_confirming_nah: 0n,
            locked_nah_coins_count: 0,
            locked_nah_total: 0n
        };
    }

    // Zero-Scan 2-of-2 Cross-Quorum Timechain Coin Hydration (Per-endpoint diagnostics + conditional /status lookup)
    async function fetchCrossVerifiedL1Coins(address, stationUrl) {
        const cleanAddr = String(address || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanAddr)) throw new Error("Invalid wallet bc1p address");
        const normSt = normalizeStationUrl(stationUrl, true);
        const isLoop = isLoopbackStationUrl(normSt);

        const [nahAddrSettled, btcUtxoSettled, btcTipSettled] = await Promise.allSettled([
            fetchApiJson(`${NAH_INDEXER_API}/address/${encodeURIComponent(cleanAddr)}`, {}, 9000),
            fetchApiJson(`${MEMPOOL_REST_API}/address/${encodeURIComponent(cleanAddr)}/utxo`, {}, 9000),
            fetchApiJson(`${MEMPOOL_REST_API}/blocks/tip/height`, {}, 7000)
        ]);

        const primaryOk = (
            nahAddrSettled.status === "fulfilled" &&
            btcUtxoSettled.status === "fulfilled" &&
            btcTipSettled.status === "fulfilled"
        );
        if (!primaryOk) {
            if (isLoop) {
                const loopCoins = await fetchApiJson(`${normSt}/station/v1/coins/${encodeURIComponent(cleanAddr)}`, {}, 9000);
                const normList = arr => (arr || [])
                    .map(normalizeCoinItem)
                    .filter(c => c && !isSessionOutpointSpent(c.outpoint));
                const btcList = normList(loopCoins.btc_fee_coins);
                const confList = normList(loopCoins.confirming_coins);
                return {
                    ...loopCoins,
                    nah_coins: normList(loopCoins.nah_coins),
                    btc_fee_coins: btcList,
                    deposit_btc_fee_coins: btcList,
                    confirming_coins: confList,
                    incoming_confirming_nah: confList.reduce((acc, c) => acc + c.nah, 0n),
                    locked_nah_coins_count: 0,
                    locked_nah_total: 0n
                };
            }
            const failedSources = [];
            if (nahAddrSettled.status !== "fulfilled") {
                const msg = (nahAddrSettled.reason && nahAddrSettled.reason.message) || "unreachable";
                failedSources.push(`nah-core indexer (api.nahkahmotors.com — ${msg})`);
            }
            if (btcUtxoSettled.status !== "fulfilled" || btcTipSettled.status !== "fulfilled") {
                const reasonObj = btcUtxoSettled.status !== "fulfilled" ? btcUtxoSettled.reason : btcTipSettled.reason;
                const msg = (reasonObj && reasonObj.message) || "unreachable";
                failedSources.push(`Bitcoin mempool node (mempool.space — ${msg})`);
            }
            throw new Error(`Safety Gate: Could not cross-verify timechain coins because ${failedSources.join(" and ")} did not respond. Wait a few seconds and retry.`);
        }

        const nahAddrData = nahAddrSettled.value;
        const rawBtcUtxos = btcUtxoSettled.value;
        const btcTip = btcTipSettled.value;

        if (!nahAddrData || !Array.isArray(nahAddrData.utxos) || !Array.isArray(rawBtcUtxos)) {
            throw new Error("Invalid coin response from Bitcoin timechain / nah-core indexers.");
        }

        let nahSyncedBlock = extractNodeTipHeight(nahAddrData);
        if (nahSyncedBlock <= Number(NAH_RUNE_BLOCK)) {
            try {
                nahSyncedBlock = await resolveNahIndexerTip(nahAddrData, 7000);
            } catch (stTipErr) {
                if (isLoop) {
                    nahSyncedBlock = extractNodeTipHeight(btcTip);
                } else {
                    throw new Error(`Safety Gate: nah-core indexer /status (api.nahkahmotors.com — ${(stTipErr && stTipErr.message) || "unreachable"}) did not respond. Wait a few seconds and retry.`);
                }
            }
        } else {
            cachedNahStatusTip = { height: nahSyncedBlock, ts: Date.now() };
        }

        const cleanBtcTip = extractNodeTipHeight(btcTip);
        if (nahSyncedBlock <= Number(NAH_RUNE_BLOCK) || cleanBtcTip <= Number(NAH_RUNE_BLOCK)) {
            throw new Error("Bitcoin timechain or nah-core indexer sync height is temporarily unavailable.");
        }
        const effTip = Math.min(nahSyncedBlock, cleanBtcTip);

        if (rawBtcUtxos.length === 0) {
            return makeEmptyWalletCoins(cleanAddr, effTip);
        }

        const pendingHistNahByTxid = new Map();
        if (Array.isArray(nahAddrData.history)) {
            for (const h of nahAddrData.history) {
                if (!h || typeof h !== "object" || h.type !== "RECEIVED") continue;
                const hHeight = Math.floor(Number(h.height || 0));
                const isUnconf = (h.confirmed === false || !h.height || hHeight <= 0);
                const hConfs = (!isUnconf && hHeight >= 1 && hHeight <= effTip) ? (effTip - hHeight + 1) : 0;
                if (!isUnconf && hConfs >= MIN_L1_CONFIRMATIONS) continue;
                const txid = String(h.txid || "").trim().toLowerCase();
                const amt = parseNonNegBigInt(h.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
                if (isHexStr(txid, 64) && amt > 0n) {
                    pendingHistNahByTxid.set(txid, (pendingHistNahByTxid.get(txid) || 0n) + amt);
                }
            }
        }

        const indepNahMap = new Map();
        for (const nu of nahAddrData.utxos) {
            const norm = normalizeCoinItem(nu);
            if (norm && norm.nah > 0n) indepNahMap.set(norm.outpoint, norm.nah);
        }
        const authoritativeNahList = !isPaginatedUtxoEnvelope(nahAddrData, nahAddrData.utxos.length);

        const hintCandidates = [];
        let fallbackHintOp = "";
        let hasAny3ConfCoin = false;
        for (const u of rawBtcUtxos) {
            const norm = normalizeCoinItem(u);
            if (!norm || isSessionOutpointSpent(norm.outpoint)) continue;
            const isConf = Boolean(u.status && u.status.confirmed);
            const bh = Math.floor(Number((u.status && u.status.block_height) || 0));
            const confs = (isConf && bh >= 1 && bh <= effTip) ? (effTip - bh + 1) : 0;
            if (!isConf || confs < MIN_L1_CONFIRMATIONS || bh > nahSyncedBlock) continue;
            hasAny3ConfCoin = true;
            if (!fallbackHintOp) fallbackHintOp = norm.outpoint;
            if (!indepNahMap.has(norm.outpoint) && norm.sats >= MIN_WITHDRAW_FEE_COIN_SATS) {
                hintCandidates.push({ outpoint: norm.outpoint, sats: norm.sats, vout: norm.vout });
            }
        }

        const stationNahMap = new Map();
        const stationFeeSet = new Set();
        if (hasAny3ConfCoin) {
            hintCandidates.sort((a, b) => cmpBigDesc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
            const satHints = hintCandidates.slice(0, 32).map(c => c.outpoint);
            const queryHints = satHints.length > 0 ? satHints : [fallbackHintOp];
            let stCoins;
            try {
                stCoins = await fetchApiJson(
                    `${normSt}/station/v1/coins/${encodeURIComponent(cleanAddr)}?sat_hints=${encodeURIComponent(queryHints.join(","))}`,
                    {},
                    10000
                );
            } catch (stErr) {
                throw new Error(`Station coin check (${normSt}): ${(stErr && stErr.message) || "temporarily unreachable"}`);
            }
            for (const sn of ((stCoins && stCoins.nah_coins) || [])) {
                const norm = normalizeCoinItem(sn);
                if (norm && norm.nah > 0n) stationNahMap.set(norm.outpoint, norm.nah);
            }
            for (const sf of ((stCoins && stCoins.btc_fee_coins) || [])) {
                const norm = normalizeCoinItem(sf);
                if (norm && norm.nah === 0n) stationFeeSet.add(norm.outpoint);
            }
        }

        const nahCoins = [];
        const btcFeeCoins = [];
        const depositFeeCoins = [];
        const confirmingCoins = [];
        const confirmingUtxoTxids = new Set();
        const countedConfirmingTxids = new Set();
        let confirmingUtxoNahTotal = 0n;
        let lockedNahCoinsCount = 0;
        let lockedNahTotal = 0n;

        for (const rawU of rawBtcUtxos) {
            const norm = normalizeCoinItem(rawU);
            if (!norm || isSessionOutpointSpent(norm.outpoint)) continue;
            const op = norm.outpoint;
            const isConf = Boolean(rawU.status && rawU.status.confirmed);
            const bh = Math.floor(Number((rawU.status && rawU.status.block_height) || 0));
            const confs = (isConf && bh >= 1 && bh <= effTip) ? (effTip - bh + 1) : 0;

            if (!isConf || confs < MIN_L1_CONFIRMATIONS || bh > nahSyncedBlock) {
                confirmingUtxoTxids.add(norm.txid);
                const knownNah = indepNahMap.get(op) || 0n;
                if (knownNah > 0n) {
                    confirmingUtxoNahTotal += knownNah;
                    countedConfirmingTxids.add(norm.txid);
                }
                const mayCarryPendingNah = knownNah > 0n || pendingHistNahByTxid.has(norm.txid);
                confirmingCoins.push({
                    outpoint: op,
                    txid: norm.txid,
                    vout: norm.vout,
                    sats: norm.sats,
                    sats_value: toJsonSafeInt(norm.sats),
                    nah: knownNah,
                    nah_amount: toJsonSafeInt(knownNah),
                    confirmations: Math.max(0, confs),
                    mayCarryPendingNah
                });
                continue;
            }

            if (indepNahMap.has(op)) {
                const indepNah = indepNahMap.get(op);
                if (stationFeeSet.has(op)) {
                    throw new Error(`Security Alert: Station classified nah coin ${op} as a plain BTC fee coin — signing aborted.`);
                }
                if (indepNah > 0n && norm.sats >= INTERNAL_CARRIER_SATS) {
                    const stNah = stationNahMap.get(op);
                    if (stNah !== undefined && stNah !== indepNah) {
                        throw new Error(`Security Alert: Station misreported nah balance on coin ${op} — signing aborted.`);
                    }
                    if (stNah === indepNah) {
                        nahCoins.push({
                            outpoint: op,
                            txid: norm.txid,
                            vout: norm.vout,
                            sats: norm.sats,
                            sats_value: toJsonSafeInt(norm.sats),
                            nah: indepNah,
                            nah_amount: toJsonSafeInt(indepNah),
                            block_height: bh,
                            confirmations: confs
                        });
                    } else {
                        lockedNahCoinsCount++;
                        lockedNahTotal += indepNah;
                    }
                }
            } else {
                if (stationNahMap.has(op)) continue;
                const preRuneZero = (bh >= 1 && bh < Number(NAH_RUNE_BLOCK));
                if (!authoritativeNahList && !preRuneZero) continue;

                const isStdFee = norm.sats >= MIN_WITHDRAW_FEE_COIN_SATS && stationFeeSet.has(op);
                const isSub1kDep = norm.sats >= MIN_BTC_CHANGE_SATS && norm.sats < MIN_WITHDRAW_FEE_COIN_SATS;
                if (!isStdFee && !isSub1kDep) continue;

                const coinObj = {
                    outpoint: op,
                    txid: norm.txid,
                    vout: norm.vout,
                    sats: norm.sats,
                    sats_value: toJsonSafeInt(norm.sats),
                    nah: 0n,
                    nah_amount: 0,
                    block_height: bh,
                    confirmations: confs
                };
                if (isStdFee) btcFeeCoins.push(coinObj);
                depositFeeCoins.push(coinObj);
            }
        }

        let incomingConfirmingNah = confirmingUtxoNahTotal;
        for (const [txid, amt] of pendingHistNahByTxid.entries()) {
            if (!countedConfirmingTxids.has(txid) && confirmingUtxoTxids.has(txid)) {
                incomingConfirmingNah += amt;
            }
        }

        nahCoins.sort((a, b) => cmpBigDesc(a.nah, b.nah) || cmpBigDesc(a.sats, b.sats));
        btcFeeCoins.sort((a, b) => cmpBigDesc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
        depositFeeCoins.sort((a, b) => cmpBigDesc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));

        return {
            address: cleanAddr,
            synced_tip: effTip,
            nah_coins: nahCoins,
            btc_fee_coins: btcFeeCoins,
            deposit_btc_fee_coins: depositFeeCoins,
            confirming_coins: confirmingCoins,
            incoming_confirming_nah: incomingConfirmingNah,
            locked_nah_coins_count: lockedNahCoinsCount,
            locked_nah_total: lockedNahTotal
        };
    }

    // Parallelized Prevout Verifier for 2-Round Withdrawals (Authoritative inNah strictly from nah_core-indexed blocks)
    async function fetchWithdrawalVaultPrevouts(vaultInputs, vaultAddress) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const vaultSpk = p2trAddressToSpk(cleanV);
        const vaultSpkHex = bytesToHex(vaultSpk);

        const uniqueTxids = Array.from(new Set(vaultInputs.map(v => v.txid)));
        const [addrData, ...txPairs] = await Promise.all([
            fetchApiJson(`${NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 7000).catch(() => null),
            ...uniqueTxids.map(txid => Promise.all([
                fetchApiJson(`${MEMPOOL_REST_API}/tx/${txid}`, {}, 7000).catch(() => null),
                fetchApiJson(`${NAH_INDEXER_API}/tx/${txid}`, {}, 7000).catch(() => null)
            ]))
        ]);

        let confirmedVaultNahMap = null;
        const addrSyncedHeight = extractNodeTipHeight(addrData);
        if (addrData && Array.isArray(addrData.utxos) && !isPaginatedUtxoEnvelope(addrData, addrData.utxos.length)) {
            confirmedVaultNahMap = new Map();
            for (const u of addrData.utxos) {
                const uH = u && (u.height ?? u.block_height ?? u.created_height);
                const isUnconf = Boolean(u && (u.confirmed === false || (uH !== undefined && uH !== null && Number(uH) <= 0)));
                const norm = !isUnconf ? normalizeCoinItem(u) : null;
                if (norm && norm.nah > 0n) confirmedVaultNahMap.set(norm.outpoint, norm.nah);
            }
        }

        const pairByTxid = new Map();
        for (let i = 0; i < uniqueTxids.length; i++) {
            pairByTxid.set(uniqueTxids[i], txPairs[i]);
        }

        const outMap = new Map();
        for (const vin of vaultInputs) {
            const [mpTx, nahTx] = pairByTxid.get(vin.txid) || [null, null];
            let prev = null;
            if (mpTx && Array.isArray(mpTx.vout) && vin.vout < mpTx.vout.length) {
                const o = mpTx.vout[vin.vout];
                const sats = parseNonNegBigInt(o && o.value, MAX_SATS_SUPPLY);
                if (sats !== null && o && isHexStr(o.scriptpubkey)) {
                    prev = { sats, scriptPubKey: hexToBytes(o.scriptpubkey) };
                }
            }
            if (!prev && nahTx && Array.isArray(nahTx.outputs)) {
                const o = matchIndexedOutput(nahTx.outputs, vin.vout);
                if (o) {
                    const sats = parseNonNegBigInt(o.sats ?? o.value, MAX_SATS_SUPPLY);
                    const spk = isHexStr(o.scriptpubkey) ? hexToBytes(o.scriptpubkey) : (o.address ? p2trAddressToSpk(o.address) : null);
                    if (sats !== null && spk) prev = { sats, scriptPubKey: spk };
                }
            }
            if (!prev) {
                throw new Error(`Could not independently verify Vault input coin ${vin.txid.slice(0, 10)}...:${vin.vout} on the Bitcoin timechain.`);
            }
            if (prev.sats < INTERNAL_CARRIER_SATS || bytesToHex(prev.scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Withdrawal input ${vin.outpoint} does not belong to the Station's Hot Vault address.`);
            }

            let inNah = null;
            const mpConf = Boolean(mpTx && mpTx.status && mpTx.status.confirmed);
            const mpBh = Math.floor(Number((mpTx && mpTx.status && mpTx.status.block_height) || 0));
            const nahTxHeight = Math.floor(Number((nahTx && (nahTx.height ?? nahTx.block_height)) || 0));
            const nahTxConfirmed = Boolean(nahTx && nahTx.confirmed !== false && nahTxHeight >= 1);

            if ((mpConf && mpBh >= 1 && mpBh < Number(NAH_RUNE_BLOCK)) || (nahTxConfirmed && nahTxHeight < Number(NAH_RUNE_BLOCK))) {
                inNah = 0n;
            } else if (nahTxConfirmed && Array.isArray(nahTx.outputs)) {
                const o = matchIndexedOutput(nahTx.outputs, vin.vout);
                if (o && (o.nah !== undefined || o.nah_amount !== undefined)) {
                    const parsedNah = parseNonNegBigInt(o.nah ?? o.nah_amount, MAX_NAH_SUPPLY);
                    if (parsedNah !== null) inNah = parsedNah;
                }
            } else if (confirmedVaultNahMap && confirmedVaultNahMap.has(vin.outpoint)) {
                inNah = confirmedVaultNahMap.get(vin.outpoint);
            } else if (mpConf && mpBh >= Number(NAH_RUNE_BLOCK) && confirmedVaultNahMap && addrSyncedHeight >= mpBh) {
                inNah = 0n;
            }

            outMap.set(vin.outpoint, { ...prev, nah: inNah });
        }
        return outMap;
    }

    // Unified Runestone Deposit Planner (Tag 22 = 2 on partial splits, Tag 22 = 0 on full sweeps so Vault & BTC change stay closed)
    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins = [], btcFeeCoins = [], feerateSatVb = 1.5 }) {
        const userSpk = p2trAddressToSpk(userAddress);
        const vaultSpk = p2trAddressToSpk(vaultAddress);
        const wantNah = parseStrictNahAmount(amountNah);
        if (!wantNah) throw new Error("Enter a valid whole-number nah deposit amount");

        const rate = Math.min(500, Math.max(0.1, Number(feerateSatVb) || 1.5));
        const cleanNahPool = nahCoins
            .map(normalizeCoinItem)
            .filter(c => c && !isSessionOutpointSpent(c.outpoint) && c.nah > 0n && c.sats >= INTERNAL_CARRIER_SATS);
        if (!cleanNahPool.length) {
            return { ok: false, reason: "No confirmed nah coins (3+ confirmations) found on your Bitcoin address." };
        }

        const singles = cleanNahPool
            .filter(c => c.nah >= wantNah)
            .sort((a, b) => cmpBigAsc(a.nah, b.nah) || cmpBigDesc(a.sats, b.sats));
        let pickedNah = [];
        let sumNah = 0n;
        if (singles.length > 0) {
            pickedNah = [singles[0]];
            sumNah = singles[0].nah;
        } else {
            const desc = cleanNahPool.slice().sort((a, b) => cmpBigDesc(a.nah, b.nah) || cmpBigDesc(a.sats, b.sats));
            for (const c of desc) {
                if (pickedNah.length >= 12) break;
                pickedNah.push(c);
                sumNah += c.nah;
                if (sumNah >= wantNah) break;
            }
        }
        if (sumNah < wantNah) {
            return { ok: false, reason: `Insufficient confirmed nah on the Bitcoin timechain (${formatNahInt(sumNah)} available).` };
        }

        const changeNah = sumNah - wantNah;
        const edicts = [{ amount: wantNah, outputIndex: 1 }];
        if (changeNah > 0n) edicts.push({ amount: changeNah, outputIndex: 2 });

        const noChgOutCount = 1 + edicts.length;
        const rsSpk = encodeNahRunestoneSpk(edicts, noChgOutCount, changeNah > 0n ? 2 : 0);
        const baseOutsNoChg = [
            { value: 0n, scriptPubKey: rsSpk },
            { value: EXTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }
        ];
        if (changeNah > 0n) {
            baseOutsNoChg.push({ value: EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        }
        const baseOutsWithChg = [
            ...baseOutsNoChg,
            { value: MIN_BTC_CHANGE_SATS, scriptPubKey: userSpk }
        ];

        const feeAt = (nIn, outs) => BigInt(Math.ceil(estimateTaprootVsize(nIn, outs) * rate));
        const stepInputCost = (curIn, outs) => feeAt(curIn + 1, outs) - feeAt(curIn, outs);

        const usedOps = new Set(pickedNah.map(c => c.outpoint));
        const feePool = btcFeeCoins
            .map(normalizeCoinItem)
            .filter(c => c && !isSessionOutpointSpent(c.outpoint) && c.nah === 0n && c.sats >= MIN_BTC_CHANGE_SATS && !usedOps.has(c.outpoint));

        const nahInSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n);
        const reqCarrierSats = EXTERNAL_CARRIER_SATS * BigInt(edicts.length);

        let pickedSats = [];
        let totInSats = nahInSats;
        const baseIn = pickedNah.length;

        if (!(totInSats >= reqCarrierSats + feeAt(baseIn, baseOutsWithChg) + MIN_BTC_CHANGE_SATS)) {
            const asc = feePool.slice().sort((a, b) => cmpBigAsc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
            let matchedSingle = null;
            for (const sc of asc) {
                if (sc.sats <= stepInputCost(baseIn, baseOutsWithChg)) continue;
                if (totInSats + sc.sats >= reqCarrierSats + feeAt(baseIn + 1, baseOutsWithChg) + MIN_BTC_CHANGE_SATS) {
                    matchedSingle = sc;
                    break;
                }
            }
            if (matchedSingle) {
                pickedSats = [matchedSingle];
                totInSats += matchedSingle.sats;
            } else if (!(totInSats >= reqCarrierSats + feeAt(baseIn, baseOutsNoChg))) {
                const descS = feePool.slice().sort((a, b) => cmpBigDesc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
                for (const sc of descS) {
                    if (pickedSats.length >= 4) break;
                    const curCount = baseIn + pickedSats.length;
                    if (sc.sats <= stepInputCost(curCount, baseOutsNoChg)) continue;
                    pickedSats.push(sc);
                    totInSats += sc.sats;
                    const nNow = baseIn + pickedSats.length;
                    if (totInSats >= reqCarrierSats + feeAt(nNow, baseOutsWithChg) + MIN_BTC_CHANGE_SATS) break;
                }
            }
        }

        const totalInputs = pickedNah.length + pickedSats.length;
        const vzChg = estimateTaprootVsize(totalInputs, baseOutsWithChg);
        const feeChg = BigInt(Math.ceil(vzChg * rate));
        const vzNo = estimateTaprootVsize(totalInputs, baseOutsNoChg);
        const feeNo = BigInt(Math.ceil(vzNo * rate));

        const remChg = totInSats - reqCarrierSats - feeChg;
        if (remChg >= MIN_BTC_CHANGE_SATS) {
            if (feeChg > MAX_SAFE_MINER_FEE_SATS) return { ok: false, reason: "Miner fee exceeds 50,000-sat safety cap." };
            const outs = [...baseOutsWithChg.slice(0, -1), { value: remChg, scriptPubKey: userSpk }];
            return {
                ok: true,
                wantNah,
                changeNah,
                pickedNah,
                pickedSats,
                outputs: outs,
                vsize: vzChg,
                feeSats: Number(feeChg),
                btcChangeSats: Number(remChg),
                userSpk
            };
        }

        if (totInSats >= reqCarrierSats + feeNo) {
            const effFee = totInSats - reqCarrierSats;
            if (effFee > MAX_SAFE_MINER_FEE_SATS) return { ok: false, reason: "Miner fee exceeds 50,000-sat safety cap." };
            return {
                ok: true,
                wantNah,
                changeNah,
                pickedNah,
                pickedSats,
                outputs: baseOutsNoChg,
                vsize: vzNo,
                feeSats: Number(effFee),
                btcChangeSats: 0,
                userSpk
            };
        }

        const shortfall = Number((reqCarrierSats + BigInt(Math.ceil(estimateTaprootVsize(totalInputs + 1, baseOutsNoChg) * rate))) - totInSats);
        return {
            ok: false,
            reason: `Need ~${Math.max(1000, shortfall).toLocaleString("en-US")} confirmed plain Bitcoin fee sats on your Pocket bc1p address above to cover the top-up miner fee.`
        };
    }

    async function buildSignedPocketDepositTx(params) {
        const plan = planPocketDepositTx(params);
        if (!plan.ok) throw new Error(plan.reason);

        const allCoins = [...plan.pickedNah, ...plan.pickedSats];
        const inputs = allCoins.map(c => ({
            txid: c.txid,
            vout: c.vout,
            outpoint: c.outpoint,
            value: c.sats,
            sequence: 0xfffffffd,
            scriptPubKey: plan.userSpk
        }));

        const digests = await computeTaprootKeypathSighashes(2, inputs, plan.outputs, 0);
        const sigs = await signTaprootDigestsBatch(digests, params.userAddress);

        const serIns = inputs.map(i => concatBytes(encodeOutpointLE(i.txid, i.vout), new Uint8Array([0x00]), writeU32LE(i.sequence)));
        const serOuts = plan.outputs.map(o => encodeTxOutLE(o.value, o.scriptPubKey));
        const serWits = sigs.map(s => concatBytes(new Uint8Array([0x01, s.length]), s));

        const baseRaw = concatBytes(writeU32LE(2), encodeVarInt(serIns.length), ...serIns, encodeVarInt(serOuts.length), ...serOuts, writeU32LE(0));
        const fullRaw = concatBytes(writeU32LE(2), new Uint8Array([0x00, 0x01]), encodeVarInt(serIns.length), ...serIns, encodeVarInt(serOuts.length), ...serOuts, ...serWits, writeU32LE(0));

        const txid = bytesToHex(new Uint8Array(await sha256d(baseRaw)).reverse());
        const vsize = Math.ceil((baseRaw.length * 3 + fullRaw.length) / 4);

        return {
            txid,
            vout: 1,
            amountNahBig: plan.wantNah,
            amountNahStr: plan.wantNah.toString(),
            amountNah: toJsonSafeInt(plan.wantNah),
            changeNahBig: plan.changeNah,
            feeSats: plan.feeSats,
            vsize,
            rawHex: bytesToHex(fullRaw),
            spentOutpoints: inputs.map(i => i.outpoint)
        };
    }

    // 3-Tier Withdrawal Fee Coin Selector (>= 1,000 change -> >= 600 change -> dead-zone-free absorbed fee <= 50k cap)
    function selectFeeCoinsForWithdrawal({
        recommendedFeeSats,
        stationFeeSats = 330,
        btcFeeCoins = [],
        confirmingCoins = [],
        feerateSatVb = 1.5
    }) {
        const pool = btcFeeCoins
            .map(normalizeCoinItem)
            .filter(c => c && !isSessionOutpointSpent(c.outpoint) && c.nah === 0n && c.sats >= MIN_WITHDRAW_FEE_COIN_SATS);
        if (!pool.length) {
            const pendingFeeCoins = (confirmingCoins || [])
                .map(normalizeCoinItem)
                .filter(c => c && !isSessionOutpointSpent(c.outpoint) && !c.mayCarryPendingNah && c.nah === 0n && c.sats >= MIN_WITHDRAW_FEE_COIN_SATS);
            if (pendingFeeCoins.length > 0) {
                const pendingSats = pendingFeeCoins.reduce((acc, c) => acc + c.sats, 0n);
                const bestConfs = pendingFeeCoins.reduce((mx, c) => Math.max(mx, c.confirmations), 0);
                return {
                    ok: false,
                    reason: `Incoming plain Bitcoin fee coin (${pendingSats.toLocaleString("en-US")} sats, ${bestConfs}/${MIN_L1_CONFIRMATIONS} confirmations) detected on your Pocket bc1p address — wait for ${MIN_L1_CONFIRMATIONS} confirmations (~10–30 mins), then tap ↻ SYNC.`
                };
            }
            return {
                ok: false,
                reason: "No confirmed plain Bitcoin fee coin (1,000+ sats, 3+ confirmations) found on your Pocket bc1p address — send a small BTC fee balance (e.g. 5,000–10,000 sats) to your bc1p address above, wait 3 confirmations, and tap ↻ SYNC."
            };
        }

        const rate = Math.max(0.1, Number(feerateSatVb) || 1.5);
        const baseMinerFee = BigInt(Math.max(30, Math.ceil(Number(recommendedFeeSats) || 250)));
        if (baseMinerFee > MAX_SAFE_MINER_FEE_SATS) {
            return { ok: false, reason: "Quoted Bitcoin miner fee exceeds the 50,000-sat safety cap." };
        }
        const stFee = BigInt(Math.max(0, Math.floor(Number(stationFeeSats) || 0)));
        const extraInFee = BigInt(Math.ceil(58 * rate));

        const asc = pool.slice().sort((a, b) => cmpBigAsc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
        const req1 = EXTERNAL_CARRIER_SATS + stFee + baseMinerFee;

        for (const c of asc) {
            if (c.sats >= req1 + MIN_WITHDRAW_FEE_COIN_SATS) {
                return { ok: true, selected: [c], feeSats: Number(baseMinerFee) };
            }
        }
        for (const c of asc) {
            if (c.sats >= req1 + MIN_BTC_CHANGE_SATS) {
                return { ok: true, selected: [c], feeSats: Number(baseMinerFee) };
            }
        }
        for (const c of asc) {
            if (c.sats >= req1) {
                const absorbedFee = baseMinerFee + (c.sats - req1);
                if (absorbedFee <= MAX_SAFE_MINER_FEE_SATS) {
                    return { ok: true, selected: [c], feeSats: Number(absorbedFee) };
                }
            }
        }

        const desc = pool.slice().sort((a, b) => cmpBigDesc(a.sats, b.sats) || preferNonZeroVoutDesc(a, b));
        const picked = [];
        let sumSats = 0n;
        for (const c of desc) {
            if (picked.length >= 4) break;
            if (picked.length >= 1 && c.sats <= extraInFee) continue;
            picked.push(c);
            sumSats += c.sats;
            const effMiner = baseMinerFee + BigInt(picked.length - 1) * extraInFee;
            if (effMiner > MAX_SAFE_MINER_FEE_SATS) break;
            if (sumSats >= EXTERNAL_CARRIER_SATS + stFee + effMiner + MIN_WITHDRAW_FEE_COIN_SATS) {
                return { ok: true, selected: picked, feeSats: Number(effMiner) };
            }
        }
        if (picked.length > 0) {
            const effMiner = baseMinerFee + BigInt(picked.length - 1) * extraInFee;
            const reqN = EXTERNAL_CARRIER_SATS + stFee + effMiner;
            if (sumSats >= reqN + MIN_BTC_CHANGE_SATS && effMiner <= MAX_SAFE_MINER_FEE_SATS) {
                return { ok: true, selected: picked, feeSats: Number(effMiner) };
            }
            if (sumSats >= reqN) {
                const absorbedFee = effMiner + (sumSats - reqN);
                if (absorbedFee <= MAX_SAFE_MINER_FEE_SATS) {
                    return { ok: true, selected: picked, feeSats: Number(absorbedFee) };
                }
            }
        }
        return {
            ok: false,
            reason: "Confirmed Bitcoin fee coins on your Pocket bc1p address do not have enough sats to cover the withdrawal miner fee — send a small BTC fee top-up (e.g. 5,000–10,000 sats) to your bc1p address above."
        };
    }

    // Slot-by-Slot Output, Satoshi & Tag-0 Runestone Verifier
    function verifyWithdrawalRunestoneAndOutputs({
        outputs,
        wantNahBig,
        totalVaultInputNahBig,
        totalVaultInputSatsBig,
        stationFeeSatsBig,
        expectedUserChangeSatsBig,
        recipSpkHex,
        vaultSpkHex,
        userSpkHex
    }) {
        const hasUserChange = expectedUserChangeSatsBig >= EXTERNAL_CARRIER_SATS;
        if (expectedUserChangeSatsBig < 0n || (expectedUserChangeSatsBig > 0n && expectedUserChangeSatsBig < EXTERNAL_CARRIER_SATS)) {
            throw new Error("Prepared withdrawal user fee-change remainder is invalid");
        }
        const minOutputs = hasUserChange ? 4 : 3;
        if (!Array.isArray(outputs) || outputs.length < minOutputs || outputs.length > 8) {
            throw new Error("Prepared withdrawal output count is outside protocol bounds");
        }
        if (outputs[0].value !== 0n || outputs[0].scriptPubKey.length < 3 || outputs[0].scriptPubKey[0] !== 0x6a || outputs[0].scriptPubKey[1] !== 0x5d) {
            throw new Error("Prepared withdrawal output #0 must be a 0-sat Runestone");
        }
        for (let i = 1; i < outputs.length; i++) {
            const spk = outputs[i].scriptPubKey;
            if (spk.length > 0 && spk[0] === 0x6a) {
                throw new Error("Prepared withdrawal contains unexpected extra OP_RETURN output");
            }
            if (outputs[i].value < INTERNAL_CARRIER_SATS) {
                throw new Error("Prepared withdrawal contains dust output below 330 sats");
            }
        }
        if (DEFAULT_NUMS_COLD_SPK_HEX && recipSpkHex === DEFAULT_NUMS_COLD_SPK_HEX) {
            throw new Error("Prepared withdrawal targets an unspendable placeholder address");
        }
        if (bytesToHex(outputs[1].scriptPubKey) !== recipSpkHex || outputs[1].value !== EXTERNAL_CARRIER_SATS) {
            throw new Error("Prepared withdrawal output #1 does not match recipient address or 546-sat carrier");
        }

        const vaultEnd = hasUserChange ? (outputs.length - 1) : outputs.length;
        let sumVaultOutSats = 0n;
        for (let k = 2; k < vaultEnd; k++) {
            if (bytesToHex(outputs[k].scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Non-recipient withdrawal output #${k} does not belong to Station Vault — signing aborted.`);
            }
            sumVaultOutSats += outputs[k].value;
        }
        if (sumVaultOutSats !== (totalVaultInputSatsBig + stationFeeSatsBig)) {
            throw new Error("Security Alert: Station Vault outputs do not match exact Vault inputs plus exit service fee — signing aborted.");
        }

        if (hasUserChange) {
            const lastOut = outputs[vaultEnd];
            if (bytesToHex(lastOut.scriptPubKey) !== userSpkHex || lastOut.value !== expectedUserChangeSatsBig) {
                throw new Error("Prepared withdrawal Bitcoin fee-change output does not match exact expected sats");
            }
        }

        const rsPayload = extractRunestonePushdata(outputs[0].scriptPubKey);
        const rsInts = rsPayload ? decodeLeb128List(rsPayload) : null;
        if (!rsInts || rsInts.length < 5 || rsInts[0] !== 0n || ((rsInts.length - 1) % 4 !== 0)) {
            throw new Error("Prepared withdrawal contains a malformed or Cenotaph Runestone");
        }

        const hasKnownTotalNah = (totalVaultInputNahBig !== null && totalVaultInputNahBig !== undefined);
        const alloc = new Map();
        let remNah = hasKnownTotalNah ? totalVaultInputNahBig : 0n;
        let curB = 0n, curTx = 0n;
        const vaultEndBig = BigInt(vaultEnd);

        for (let j = 1; j < rsInts.length; j += 4) {
            const bDelta = rsInts[j];
            const txDelta = rsInts[j + 1];
            const amt = rsInts[j + 2];
            const outVo = rsInts[j + 3];
            if (bDelta > U64_MAX || txDelta > U32_MAX) throw new Error("Prepared withdrawal Runestone delta overflow");
            if (bDelta === 0n) {
                curTx += txDelta;
                if (curTx > U32_MAX) throw new Error("Prepared withdrawal Runestone tx index overflow");
            } else {
                curB += bDelta;
                if (curB > U64_MAX) throw new Error("Prepared withdrawal Runestone block overflow");
                curTx = txDelta;
            }
            if (curB !== NAH_RUNE_BLOCK || curTx !== NAH_RUNE_TX) {
                throw new Error("Prepared withdrawal Runestone references an unexpected Rune ID");
            }
            if (amt <= 0n || amt > MAX_NAH_SUPPLY || outVo < 1n || outVo >= vaultEndBig) {
                throw new Error("Prepared withdrawal Runestone edict target is invalid");
            }
            if (hasKnownTotalNah) {
                if (remNah < amt) {
                    throw new Error(`Security Alert: Station Vault inputs carry ${formatNahInt(totalVaultInputNahBig)}, below Runestone total — signing aborted.`);
                }
                remNah -= amt;
            }
            const voNum = Number(outVo);
            alloc.set(voNum, (alloc.get(voNum) || 0n) + amt);
        }

        if (hasKnownTotalNah && remNah > 0n) {
            alloc.set(1, (alloc.get(1) || 0n) + remNah);
        }
        if (alloc.get(1) !== wantNahBig) {
            throw new Error("Security Alert: Runestone allocation does not deliver exact nah to recipient — signing aborted.");
        }

        let sumAllocated = 0n;
        for (const [voNum, allocAmt] of alloc.entries()) {
            sumAllocated += allocAmt;
            if (voNum !== 1 && allocAmt > 0n && (voNum < 2 || voNum >= vaultEnd || bytesToHex(outputs[voNum].scriptPubKey) !== vaultSpkHex)) {
                throw new Error("Prepared withdrawal Runestone routes change nah to an unexpected address");
            }
        }
        if (hasKnownTotalNah && sumAllocated !== totalVaultInputNahBig) {
            throw new Error("Prepared withdrawal Runestone fails nah conservation check");
        }
    }

    async function verifyAndSignPreparedWithdrawal({
        prepResp,
        userAddress,
        recipientAddress,
        amountNah,
        selectedFeeCoins,
        vaultAddress,
        expectedMinerFeeSats = null,
        expectedStationFeeSats = null,
        prevoutMap = null
    }) {
        await ensureNumsColdAddress();
        if (!prepResp || typeof prepResp !== "object") throw new Error("Missing prepared withdrawal response");
        const cleanUser = String(userAddress || "").trim().toLowerCase();
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const cleanRecip = String(recipientAddress || cleanUser).trim().toLowerCase();
        if (!isValidP2trAddress(cleanUser) || !isValidP2trAddress(cleanVault) || !isValidP2trAddress(cleanRecip)) {
            throw new Error("Missing valid user, recipient, or Station Vault bc1p address");
        }
        if (cleanUser === cleanVault || (DEFAULT_NUMS_COLD_ADDRESS && cleanRecip === DEFAULT_NUMS_COLD_ADDRESS)) {
            throw new Error("Invalid withdrawal recipient or Station Vault address");
        }
        const wantNahBig = parseStrictNahAmount(amountNah);
        if (!wantNahBig) throw new Error("Invalid withdrawal nah amount");

        const normCoins = selectedFeeCoins.map(normalizeCoinItem);
        if (normCoins.some(c => !c || c.nah !== 0n || c.sats < MIN_WITHDRAW_FEE_COIN_SATS)) {
            throw new Error("Invalid user Bitcoin fee coins");
        }

        const shUser = prepResp.sighashes_user;
        if (!Array.isArray(shUser) || shUser.length !== normCoins.length || !shUser.length) {
            throw new Error("Prepared withdrawal signature count does not match selected fee coins");
        }

        const parsed = parseUnsignedBaseTx(prepResp.unsigned_hex);
        if (parsed.version !== 2 || parsed.locktime !== 0) {
            throw new Error("Prepared withdrawal must use version 2 and locktime 0");
        }
        const calcTxid = bytesToHex(new Uint8Array(await sha256d(parsed.rawBytes)).reverse());
        if (calcTxid !== String(prepResp.txid || "").trim().toLowerCase()) {
            throw new Error("Prepared withdrawal transaction ID mismatch");
        }

        const uCnt = normCoins.length;
        const vCnt = parsed.inputs.length - uCnt;
        if (vCnt < 1 || vCnt > 12) throw new Error("Prepared withdrawal Vault input count is out of bounds");

        const vaultPart = parsed.inputs.slice(0, vCnt);
        const userPart = parsed.inputs.slice(vCnt);
        const selOps = normCoins.map(c => c.outpoint);
        const selSet = new Set(selOps);

        if (vaultPart.some(inp => selSet.has(inp.outpoint) || inp.sequence !== 0xfffffffd)) {
            throw new Error("Prepared withdrawal Vault inputs failed sequence or ownership separation check");
        }
        for (let i = 0; i < uCnt; i++) {
            if (userPart[i].outpoint !== selOps[i] || userPart[i].sequence !== 0xfffffffd) {
                throw new Error("Prepared withdrawal user input order or sequence mismatch");
            }
        }

        const userSpk = p2trAddressToSpk(cleanUser);
        const userSpkHex = bytesToHex(userSpk);
        const vaultSpk = p2trAddressToSpk(cleanVault);
        const vaultSpkHex = bytesToHex(vaultSpk);
        const recipSpkHex = bytesToHex(p2trAddressToSpk(cleanRecip));

        const totUserIn = normCoins.reduce((acc, c) => acc + c.sats, 0n);
        const stFee = parseNonNegBigInt(prepResp.station_fee_sats ?? 0, MAX_SAFE_MINER_FEE_SATS);
        const paidFee = parseNonNegBigInt(prepResp.user_paid_fee_sats ?? 0, MAX_SAFE_MINER_FEE_SATS);
        if (stFee === null || paidFee === null || paidFee < MIN_WITHDRAW_FEE_SATS) {
            throw new Error("Prepared withdrawal fee exceeds safety bounds");
        }
        if (expectedStationFeeSats !== null && expectedStationFeeSats !== undefined) {
            const expStBig = parseNonNegBigInt(expectedStationFeeSats, MAX_SAFE_MINER_FEE_SATS);
            if (expStBig === null || stFee !== expStBig) {
                throw new Error(`Security Alert: Station service fee (${stFee.toString()} sats) does not match quoted fee (${String(expectedStationFeeSats)} sats) — signing aborted.`);
            }
        }
        if (expectedMinerFeeSats !== null && expectedMinerFeeSats !== undefined) {
            const reqFeeBig = parseNonNegBigInt(expectedMinerFeeSats, MAX_SAFE_MINER_FEE_SATS);
            if (reqFeeBig === null || reqFeeBig < MIN_WITHDRAW_FEE_SATS) {
                throw new Error("Invalid requested withdrawal miner fee");
            }
            const uRem = totUserIn - EXTERNAL_CARRIER_SATS - stFee - reqFeeBig;
            if (uRem < 0n) throw new Error("Prepared withdrawal overdraws selected Bitcoin fee coins");
            const expPaidFee = uRem >= EXTERNAL_CARRIER_SATS ? reqFeeBig : (reqFeeBig + uRem);
            if (paidFee !== expPaidFee) {
                throw new Error(`Security Alert: Prepared withdrawal miner fee (${paidFee.toString()} sats) does not match approved fee (${expPaidFee.toString()} sats) — signing aborted.`);
            }
        }

        const expChange = totUserIn - EXTERNAL_CARRIER_SATS - stFee - paidFee;

        const resolvedPrevouts = (prevoutMap instanceof Map)
            ? prevoutMap
            : await fetchWithdrawalVaultPrevouts(vaultPart, cleanVault);

        const fullInputsForSighash = [];
        let totalVaultInSats = 0n;
        let totalVaultInputNah = 0n;
        let allVaultNahKnown = true;

        for (const vin of vaultPart) {
            const prev = resolvedPrevouts.get(vin.outpoint);
            if (!prev || prev.sats < INTERNAL_CARRIER_SATS || bytesToHex(prev.scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Unverified Vault input coin ${vin.outpoint}`);
            }
            if (prev.nah === null || prev.nah === undefined) {
                allVaultNahKnown = false;
            } else {
                const inNah = parseNonNegBigInt(prev.nah, MAX_NAH_SUPPLY);
                if (inNah === null) {
                    allVaultNahKnown = false;
                } else {
                    totalVaultInputNah += inNah;
                }
            }
            totalVaultInSats += prev.sats;
            fullInputsForSighash.push({
                txid: vin.txid,
                vout: vin.vout,
                value: prev.sats,
                sequence: vin.sequence,
                scriptPubKey: vaultSpk
            });
        }

        verifyWithdrawalRunestoneAndOutputs({
            outputs: parsed.outputs,
            wantNahBig,
            totalVaultInputNahBig: allVaultNahKnown ? totalVaultInputNah : null,
            totalVaultInputSatsBig: totalVaultInSats,
            stationFeeSatsBig: stFee,
            expectedUserChangeSatsBig: expChange,
            recipSpkHex,
            vaultSpkHex,
            userSpkHex
        });

        let totalTxInSats = totalVaultInSats;
        for (let i = 0; i < uCnt; i++) {
            totalTxInSats += normCoins[i].sats;
            fullInputsForSighash.push({
                txid: userPart[i].txid,
                vout: userPart[i].vout,
                value: normCoins[i].sats,
                sequence: userPart[i].sequence,
                scriptPubKey: userSpk
            });
        }

        const totalTxOutSats = parsed.outputs.reduce((acc, o) => acc + o.value, 0n);
        const totalMinerFee = totalTxInSats - totalTxOutSats;
        if (totalMinerFee !== paidFee || totalMinerFee < MIN_WITHDRAW_FEE_SATS || totalMinerFee > MAX_SAFE_MINER_FEE_SATS) {
            throw new Error("Security Alert: Bitcoin timechain miner fee does not match user_paid_fee_sats — signing aborted.");
        }

        const recomputedAll = await computeTaprootKeypathSighashes(
            parsed.version,
            fullInputsForSighash,
            parsed.outputs,
            parsed.locktime
        );
        const localUserDigests = recomputedAll.slice(vCnt);
        for (let i = 0; i < uCnt; i++) {
            const expectedHex = String(shUser[i] || "").trim().toLowerCase();
            if (bytesToHex(localUserDigests[i]) !== expectedHex) {
                throw new Error("Security Alert: Station sighash does not match unsigned withdrawal transaction — signing aborted.");
            }
        }

        const sigs = await signTaprootDigestsBatch(localUserDigests, cleanUser);
        return {
            withdrawal_id: String(prepResp.withdrawal_id),
            txid: calcTxid,
            user_sat_sigs_hex: sigs.map(bytesToHex),
            spent_user_outpoints: selOps
        };
    }

    // --- 10. STARTUP MATHEMATICAL, NUMS BURN GUARD, POR COHERENCE, URI & RUNESTONE SELF-TEST ---
    let selfTestPassed = false;

    async function runSelfTest() {
        if (selfTestPassed) return true;
        assertWebSubtleReady();

        const numsAddr = await ensureNumsColdAddress();
        if (!isValidP2trAddress(numsAddr) || !getForbiddenRecipientReason(numsAddr)) {
            throw new Error("NUMS placeholder address derivation self-test failed");
        }
        let blockedNumsUri = false;
        try {
            decodeNahPaymentUri(`nah:${numsAddr}`);
        } catch (e) {
            blockedNumsUri = true;
        }
        if (!blockedNumsUri) {
            throw new Error("NUMS burn guard URI rejection self-test failed");
        }

        if (
            extractNodeTipHeight({ balance: 0, history: [{ height: 947000 }] }) !== 0 ||
            extractNodeTipHeight({ synced_block: 952100, history: [{ height: 947000 }] }) !== 952100
        ) {
            throw new Error("Explicit-only tip height extractor self-test failed");
        }

        if (
            !explainInvalidRecipientAddress("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu").includes("bc1q") ||
            !explainInvalidRecipientAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa").includes("Legacy") ||
            !explainInvalidRecipientAddress("bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcx").includes("checksum") ||
            explainInvalidRecipientAddress("") !== ""
        ) {
            throw new Error("Recipient address diagnostic self-test failed");
        }

        const jsonProbe = parseLosslessJson('{"big":90071992547409993,"memo":"Order: 111111111111111111","hash":"00000000000000000002a7"}');
        if (jsonProbe.big !== "90071992547409993" || jsonProbe.memo !== "Order: 111111111111111111" || jsonProbe.hash !== "00000000000000000002a7") {
            throw new Error("Lossless 64-bit JSON parser self-test failed");
        }
        if (
            coerceStationInputUrl("station.nahkahmotors.com") !== "https://station.nahkahmotors.com" ||
            coerceStationInputUrl("https://station.nahkahmotors.com/station/v1/info") !== "https://station.nahkahmotors.com" ||
            coerceStationInputUrl("127.0.0.1:8090/info") !== "http://127.0.0.1:8090"
        ) {
            throw new Error("Station URL input coercion self-test failed");
        }

        const vecWords = ["abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "about"];
        const vecBytes = encodeWordsToUtf8Buffer(vecWords);
        const mat = await deriveTweakedTaprootMaterial(vecBytes, true);
        let vaultPriv = null;
        try {
            if (mat.address !== "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr" || explainInvalidRecipientAddress(mat.address) !== "") {
                throw new Error("BIP-86 Taproot vector check failed");
            }
            const msg32 = await sha256(utf8Bytes("nah_pay_v80_v32_selftest"));
            const sig64 = await signSchnorrBip340(msg32, mat.tweakedPriv32);
            if (!(await verifySchnorrBip340(msg32, mat.outputKey32, sig64))) {
                throw new Error("BIP-340 Schnorr verify self-test failed");
            }
            const badMsg = new Uint8Array(msg32);
            badMsg[0] ^= 0xff;
            if (await verifySchnorrBip340(badMsg, mat.outputKey32, sig64)) {
                throw new Error("BIP-340 Schnorr negative self-test failed");
            }

            vaultPriv = bigIntTo32Bytes(7n);
            const [vx] = pointMulG(7n);
            const vaultAddr = encodeBech32mP2tr(bigIntTo32Bytes(vx), "bc");
            const vaultSpk = p2trAddressToSpk(vaultAddr);
            const userSpk = p2trAddressToSpk(mat.address);
            const stPkHex = bytesToHex(mat.outputKey32);
            const nowSec = Math.floor(Date.now() / 1000);
            const testStUrl = "https://selftest.station.example";

            const freshEmptyHex = bytesToHex(await taggedHash(POR_ROOT_DOMAIN_TAG, utf8Bytes(`${PROTOCOL_TAG_V}|EMPTY|${vaultAddr}|${nowSec}`)));
            const freshRootDigest = await taggedHash(POR_ROOT_DOMAIN_TAG, utf8Bytes(formatProtocolTranscript("por_root", vaultAddr, freshEmptyHex, "0", "0", String(nowSec))));
            const freshBindDigest = await taggedHash(VAULT_BIND_DOMAIN_TAG, utf8Bytes(formatProtocolTranscript("vault_bind", testStUrl, stPkHex, vaultAddr, freshEmptyHex, String(nowSec))));
            const freshPor = {
                por_seq: 120,
                vault_address: vaultAddr,
                por_root_hex: freshEmptyHex,
                por_total_liabilities_nah: 0,
                por_leaf_count: 0,
                por_root_ts: nowSec,
                por_sig_hex: bytesToHex(await signSchnorrBip340(freshRootDigest, mat.tweakedPriv32)),
                vault_bind_sig_hex: bytesToHex(await signSchnorrBip340(freshBindDigest, vaultPriv))
            };
            const porOk = await verifyPorRootEnvelope(freshPor, stPkHex, vaultAddr, testStUrl);
            const staleTs = nowSec - 1800;
            const staleEmptyHex = bytesToHex(await taggedHash(POR_ROOT_DOMAIN_TAG, utf8Bytes(`${PROTOCOL_TAG_V}|EMPTY|${vaultAddr}|${staleTs}`)));
            const staleCheck = await verifyPorRootEnvelope({ ...freshPor, por_root_hex: staleEmptyHex, por_root_ts: staleTs }, stPkHex, vaultAddr, testStUrl);

            const seqCoherent = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 120, statePorSeq: 121 });
            const seqJitterOk = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 115, statePorSeq: 116 });
            const seqShard = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 120, statePorSeq: 10120 });
            const seqRollback = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 20, statePorSeq: 20 });

            SESSION_POR_ROOTS.delete(`${testStUrl}|${stPkHex}|${vaultAddr}|120`);
            SESSION_POR_SEQ_WATERMARK.delete(`${testStUrl}|${stPkHex}|${vaultAddr}`);
            if (!porOk.ok || staleCheck.ok || !seqCoherent.ok || !seqJitterOk.ok || seqShard.ok || seqRollback.ok) {
                throw new Error("Wall-clock PoR freshness & sequence coherence self-test failed");
            }

            const webQr = encodeNahWebQrUrl({
                recipientAddress: mat.address,
                amountNah: 250000n,
                stationUrl: "https://station.nahkahmotors.com",
                memo: "Tea & Cake (Iced) = #1!"
            }, "https://pay.nahkahmotors.com/index.html");
            const hashPart = webQr.split("#")[1] || "";
            if (!webQr.startsWith("https://pay.nahkahmotors.com/#nah:") || /[!'()*]/.test(hashPart)) {
                throw new Error("CommonMark-safe & clean root URL QR encoding self-test failed");
            }
            const parsedLink = tryParseNahInput(webQr, "https://station.nahkahmotors.com", true);
            const parsedAngle = tryParseNahInput(`<${webQr}>`, "https://station.nahkahmotors.com", true);
            const parsedMd = tryParseNahInput(`[Zap Me](${webQr})`, "https://station.nahkahmotors.com", true);
            const decSchemeless = decodeNahPaymentUri(webQr.replace(/^https:\/\//i, ""), "https://station.nahkahmotors.com", true);
            const decBtcSlash = decodeNahPaymentUri(`bitcoin://${mat.address}?amount=0.01`, "https://station.nahkahmotors.com", true);
            const plainAddrParse = tryParseNahInput(mat.address.toUpperCase(), "https://station.nahkahmotors.com", true);
            if (
                !parsedLink.isUri ||
                !parsedLink.decoded ||
                parsedLink.decoded.memo !== "Tea & Cake (Iced) = #1!" ||
                parsedLink.decoded.amount_nah_big !== 250000n ||
                !parsedLink.decoded.is_local_station ||
                !parsedAngle.isUri ||
                parsedAngle.decoded.amount_nah_big !== 250000n ||
                !parsedMd.isUri ||
                parsedMd.decoded.amount_nah_big !== 250000n ||
                decSchemeless.amount_nah_big !== 250000n ||
                decBtcSlash.recipient_address !== mat.address ||
                plainAddrParse.isUri ||
                plainAddrParse.address !== mat.address
            ) {
                throw new Error("Universal Web-Camera, Markdown & scheme-less URI codec self-test failed");
            }

            const tierPick = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 250,
                stationFeeSats: 330,
                btcFeeCoins: [
                    { outpoint: "11".repeat(32) + ":0", sats: 1800, nah: 0 },
                    { outpoint: "22".repeat(32) + ":0", sats: 3000, nah: 0 },
                    { outpoint: "23".repeat(32) + ":2", sats: 3000, nah: 0 }
                ]
            });
            const absorbPick = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 250,
                stationFeeSats: 330,
                btcFeeCoins: [{ outpoint: "33".repeat(32) + ":0", sats: 1700, nah: 0 }]
            });
            const pendingFeePick = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 250,
                stationFeeSats: 330,
                btcFeeCoins: [],
                confirmingCoins: [{ outpoint: "66".repeat(32) + ":0", sats: 5000, nah: 0, confirmations: 1 }]
            });
            const pendingNahCarrierPick = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 250,
                stationFeeSats: 330,
                btcFeeCoins: [],
                confirmingCoins: [{ outpoint: "77".repeat(32) + ":1", sats: 1500, nah: 0, confirmations: 0, mayCarryPendingNah: true }]
            });
            if (
                !tierPick.ok ||
                tierPick.selected[0].sats !== 3000n ||
                tierPick.selected[0].vout !== 2 ||
                !absorbPick.ok ||
                absorbPick.feeSats !== 824 ||
                pendingFeePick.ok ||
                !pendingFeePick.reason.includes("1/3 confirmations") ||
                pendingNahCarrierPick.ok ||
                pendingNahCarrierPick.reason.includes("Incoming plain Bitcoin fee coin")
            ) {
                throw new Error("3-tier & confirming withdrawal fee-coin selector self-test failed");
            }

            const fullDepPlan = planPocketDepositTx({
                userAddress: mat.address,
                vaultAddress: vaultAddr,
                amountNah: 250000n,
                nahCoins: [{ outpoint: "44".repeat(32) + ":1", sats: 546, nah: 250000 }],
                btcFeeCoins: [{ outpoint: "55".repeat(32) + ":0", sats: 3000, nah: 0 }],
                feerateSatVb: 1.5
            });
            const fullInts = decodeLeb128List(extractRunestonePushdata(fullDepPlan.outputs[0].scriptPubKey));
            if (!fullDepPlan.ok || fullDepPlan.outputs.length !== 3 || !fullInts || fullInts[0] !== 22n || fullInts[1] !== 0n || fullInts[2] !== 0n) {
                throw new Error("Full-packet deposit Tag 22 = 0 closed-Runestone self-test failed");
            }

            const partDepPlan = planPocketDepositTx({
                userAddress: mat.address,
                vaultAddress: vaultAddr,
                amountNah: 150000n,
                nahCoins: [{ outpoint: "44".repeat(32) + ":1", sats: 546, nah: 250000 }],
                btcFeeCoins: [{ outpoint: "55".repeat(32) + ":0", sats: 3000, nah: 0 }],
                feerateSatVb: 1.5
            });
            const partInts = decodeLeb128List(extractRunestonePushdata(partDepPlan.outputs[0].scriptPubKey));
            if (!partDepPlan.ok || partDepPlan.outputs.length !== 4 || !partInts || partInts[0] !== 22n || partInts[1] !== 2n) {
                throw new Error("Partial-packet deposit Tag 22 pointer self-test failed");
            }

            const wdRs = encodeNahRunestoneSpk([{ amount: 250000n, outputIndex: 1 }, { amount: 50000n, outputIndex: 2 }], 4, null);
            const wdOuts = [
                { value: 0n, scriptPubKey: wdRs },
                { value: 546n, scriptPubKey: userSpk },
                { value: 660n, scriptPubKey: vaultSpk },
                { value: 1200n, scriptPubKey: userSpk }
            ];
            verifyWithdrawalRunestoneAndOutputs({
                outputs: wdOuts,
                wantNahBig: 250000n,
                totalVaultInputNahBig: 300000n,
                totalVaultInputSatsBig: 330n,
                stationFeeSatsBig: 330n,
                expectedUserChangeSatsBig: 1200n,
                recipSpkHex: bytesToHex(userSpk),
                vaultSpkHex: bytesToHex(vaultSpk),
                userSpkHex: bytesToHex(userSpk)
            });
            verifyWithdrawalRunestoneAndOutputs({
                outputs: wdOuts,
                wantNahBig: 250000n,
                totalVaultInputNahBig: null,
                totalVaultInputSatsBig: 330n,
                stationFeeSatsBig: 330n,
                expectedUserChangeSatsBig: 1200n,
                recipSpkHex: bytesToHex(userSpk),
                vaultSpkHex: bytesToHex(vaultSpk),
                userSpkHex: bytesToHex(userSpk)
            });
        } finally {
            zeroize(vecBytes, mat.tweakedPriv32, vaultPriv);
        }
        selfTestPassed = true;
        return true;
    }

    ensureNumsColdAddress().catch(() => {});
    runSelfTest().catch(err => console.error("NahPayCore self-test notice:", err));
    ensureWordlistReady().catch(() => {});

    const api = {
        MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY,
        NAH_INDEXER_API,
        MEMPOOL_REST_API,
        MIN_L1_CONFIRMATIONS,
        INTERNAL_CARRIER_SATS,
        EXTERNAL_CARRIER_SATS,
        MIN_BTC_CHANGE_SATS,
        MIN_WITHDRAW_FEE_COIN_SATS,
        HTTP_DEFAULT_TIMEOUT_MS,
        escapeHtml,
        formatReceiptMatchCode,
        truncateUtf8Str,
        parseLosslessJson,
        toJsonSafeInt,
        parseStrictNahAmount,
        parseNonNegBigInt,
        formatNahInt,
        cmpBigAsc,
        cmpBigDesc,
        fetchApiJson,
        postApiJson,
        extractNodeTipHeight,
        resolveNahIndexerTip,
        markSessionOutpointsSpent,
        clearSessionSpentOutpoints,
        isValidP2trAddress,
        decodeP2trAddress,
        p2trAddressToSpk,
        ensureNumsColdAddress,
        getDefaultNumsColdAddress,
        getForbiddenRecipientReason,
        explainInvalidRecipientAddress,
        isLoopbackStationUrl,
        normalizeStationUrl,
        coerceStationInputUrl,
        normalizeOptionalStationUrl,
        inspectStationUrlBinding,
        encodeNahPaymentUri,
        encodeNahWebQrUrl,
        unwrapNahPaymentInput,
        decodeNahPaymentUri,
        tryParseNahInput,
        isOfflineReady,
        ensureWordlistReady,
        matchBip39WordsByPrefix,
        getValidNextBip39Letters,
        validateMnemonic,
        evaluatePasswordStrength,
        hasStoredVault,
        importAndEncryptTaprootWallet,
        unlockStoredTaprootWallet,
        isSessionUnlocked,
        lockSessionRamKey,
        wipeStoredVaultAndSession,
        refreshSessionTimeout,
        buildSignedStationAuth,
        verifyPaymentReceipt,
        verifyPorRootEnvelope,
        verifyPorMerkleSumProof,
        verifyPorSeqCoherence,
        verifyIndependentVaultL1Nah,
        snapshotColdAddressBaseline,
        detectColdAddressMempoolNah,
        fetchCrossVerifiedL1Coins,
        fetchWithdrawalVaultPrevouts,
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        runSelfTest
    };

    Object.freeze(api);
    window.NahPayCore = api;
})();
