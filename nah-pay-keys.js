// ============================================================================
// NAH-PAY-KEYS.JS (v3.6): LAYER 1A SECP256K1, BIP-86/340, URI & AES-GCM VAULT
// Design Philosophy: Pure-nah BigInt Precision • Zero-Keyboard • Zero-String RAM
// Load Order: nah-pay-keys.js (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const webBtcApi = window.crypto;
    const TEXT_ENCODER = new TextEncoder();

    function assertWebSubtleReady() {
        if (!webBtcApi || !webBtcApi.subtle || typeof webBtcApi.getRandomValues !== "function") {
            throw new Error("Secure HTTPS Connection Required: Browser encryption is unavailable on insecure pages. Open nah pay over https://.");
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
    const MIN_RELAY_FEERATE_SAT_VB = 0.1;
    const MAX_FEERATE_SAT_VB = 500;
    const MIN_L1_CONFIRMATIONS = 3;
    const MAX_VAULT_MEMPOOL_DEPTH = 4;
    const MAX_DEPOSIT_PACKETS_PER_TX = 12;
    const MAX_MEMO_UTF8_BYTES = 64;
    const HTTP_DEFAULT_TIMEOUT_MS = 12000;
    const HTTP_CEREMONY_TIMEOUT_MS = 25000;

    const DEFAULT_WEB_PAY_URL = "https://pay.nahkahmotors.com/";
    const NAH_INDEXER_API = "https://api.nahkahmotors.com/api/v1";
    const MEMPOOL_REST_API = "https://mempool.space/api";
    const NUMS_DOMAIN_TAG = "nah/nums/v8";
    const MULTIPLE_LINKS_SENTINEL = "nah:__multiple_links__";

    const PBKDF2_ROUNDS = 600000;
    const VAULT_AAD_BYTES = TEXT_ENCODER.encode("NAH-PAY-POCKET-VAULT-V80-PBKDF2-600000-TAPROOT");
    const VAULT_STORAGE_KEY = "nah_pay_pocket_aes_vault_v1";
    const GUARD_STORAGE_KEY = "nah_pay_pocket_guard_v1";
    const WORDLIST_STORAGE_KEY = "nah_bip39_verified_wordlist_v1";
    const LEGACY_POR_WATERMARK_KEY = "nah_pay_por_watermarks_v1";
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;
    const SESSION_SPENT_TTL_MS = 2 * 60 * 1000;

    let isSigningBusy = false;
    let offlineWordlistReady = false;
    let ramUnlockFailures = 0;
    let ramLockoutUntil = 0;
    let G_WINDOWS = null;
    let DEFAULT_NUMS_COLD_ADDRESS = "";
    let DEFAULT_NUMS_COLD_SPK_HEX = "";
    let numsInitPromise = null;
    let coreSelfTestHook = null;
    let sessionWipeHook = null;

    const TAG_PREFIX_CACHE = new Map();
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

    function evenYKeyPoint(scalarBig, errMsg = "Invalid secp256k1 scalar") {
        const d0 = BigInt(scalarBig);
        if (d0 <= 0n || d0 >= N) throw new Error(errMsg);
        const [x, y] = pointMulG(d0);
        const isEven = (y & 1n) === 0n;
        return {
            scalar: isEven ? d0 : (N - d0),
            point: [x, isEven ? y : (P - y)],
            xBytes: bigIntTo32Bytes(x)
        };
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
        const txt = String(rawText ?? "");
        const safeTxt = txt.replace(JSON_TOKEN_RE, (match, numToken) =>
            (numToken !== undefined && /^-?\d{16,}$/.test(numToken)) ? `"${numToken}"` : match
        );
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
                let errMsg = `HTTP ${res.status}`;
                if (txt.startsWith("{")) {
                    let errObj = null;
                    try { errObj = parseLosslessJson(txt); } catch (e) {}
                    if (errObj && errObj.error) errMsg = String(errObj.error);
                }
                const httpErr = new Error(errMsg);
                httpErr.httpStatus = res.status;
                httpErr.isClientReject = (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429);
                throw httpErr;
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
                const timeoutErr = new Error(`Timed out after ${Math.round(effTimeout / 1000)}s`);
                timeoutErr.isTransient = true;
                throw timeoutErr;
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
        let v = mod(BigInt(num), 1n << 256n);
        const out = new Uint8Array(32);
        for (let i = 31; i >= 0; i--) {
            out[i] = Number(v & 0xffn);
            v >>= 8n;
        }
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
        return TEXT_ENCODER.encode(String(str));
    }

    function truncateUtf8Str(rawStr, maxBytes = MAX_MEMO_UTF8_BYTES) {
        const cap = Math.max(1, Math.floor(Number(maxBytes) || MAX_MEMO_UTF8_BYTES));
        let out = "";
        let used = 0;
        for (const ch of String(rawStr ?? "")) {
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
        return String(str ?? "")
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
        const cleaned = String(rawInput ?? "").replace(/[\s,_]/g, "");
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
        return new Uint8Array(await webBtcApi.subtle.digest("SHA-256", bytes));
    }

    async function sha256d(bytes) {
        return await sha256(await sha256(bytes));
    }

    async function hmacSha512(keyBytes, dataBytes) {
        assertWebSubtleReady();
        const k = await webBtcApi.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
        return new Uint8Array(await webBtcApi.subtle.sign("HMAC", k, dataBytes));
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
    const EMBEDDED_PAY_TOKEN_RE = /(?:https?:\/\/[^\s<>()[\]"'`]+|(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+|localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/[^\s<>()[\]"'`]*#(?:nah|bitcoin)(?::|%3a)[^\s<>()[\]"'`]+|#?(?:nah|bitcoin):[a-zA-Z0-9][^\s<>()[\]"'`]*)/gi;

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

    function getDefaultNumsColdSpkHex() {
        return DEFAULT_NUMS_COLD_SPK_HEX;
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
            return "SegWit (bc1q...) address detected — nah pay Pockets require a Taproot bc1p... Bitcoin address (switch to Taproot bc1p at nahkahmotors.com).";
        }
        if (/^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(s)) {
            return "Legacy Bitcoin (1... / 3...) address detected — nah pay Pockets require a Taproot bc1p... Bitcoin address.";
        }
        if (low.startsWith("tb1") || low.startsWith("bcrt1")) {
            return "Testnet / Regtest address detected — enter a main-network Bitcoin Taproot bc1p... address.";
        }
        if (low.startsWith("bc1p") && s !== low && s !== s.toUpperCase()) {
            return "Taproot bc1p... address cannot mix uppercase and lowercase letters — check for a copy/paste typo.";
        }
        if (!isValidP2trAddress(s)) {
            return low.startsWith("bc1p")
                ? "Invalid Taproot bc1p... address — address checksum failed (check for a missing or mistyped character)."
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
            params.push("station=" + encodeUriParamSafe(normalizeStationUrl(stationUrl, true)));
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

    // Unwraps Markdown [label](url), <url>, quotes, embedded chat/forum pastes, https://.../#nah:..., scheme-less domain/#nah:..., or ?uri=nah:...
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

        if (/\s/.test(s)) {
            const hasSecondLink = /\s(?:#?(?:nah|bitcoin):|https?:\/\/[^\s]*#(?:nah|bitcoin)(?::|%3a))/i.test(s);
            if (/^(?:nah|bitcoin):[^\s?]+\?/i.test(s)) {
                if (hasSecondLink) return MULTIPLE_LINKS_SENTINEL;
            } else {
                const tokens = s.match(EMBEDDED_PAY_TOKEN_RE) || [];
                const payHits = tokens
                    .map(tok => tok.replace(/[.,;:!?]+$/, ""))
                    .filter(tok => /(?:#|[?&](?:uri|qr|nah)=|^#?)(?:nah|bitcoin)(?::|%3a)/i.test(tok));
                if (payHits.length > 1) return MULTIPLE_LINKS_SENTINEL;
                if (payHits.length === 1) s = payHits[0];
            }
        }

        const decodeOuterIfPercentEncoded = (val) => {
            if (/^(nah|bitcoin)%3a/i.test(val)) {
                try { return decodeURIComponent(val).trim(); } catch (e) { return val; }
            }
            return val;
        };

        const extractFromUrlObj = (parsed) => {
            const unHash = decodeOuterIfPercentEncoded(parsed.hash ? parsed.hash.slice(1).trim() : "");
            if (/^(nah:|bitcoin:|bc1p)/i.test(unHash)) return unHash;
            const qp = (parsed.searchParams.get("uri") || parsed.searchParams.get("qr") || parsed.searchParams.get("nah") || "").trim();
            return /^(nah:|bitcoin:|bc1p)/i.test(qp) ? qp : "";
        };

        const hasWhitespace = /\s/.test(s);
        const isHttpUrl = !hasWhitespace && /^https?:\/\//i.test(s);
        const isSchemelessHostUrl = !hasWhitespace && !isHttpUrl &&
            /^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+|localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[/?#]/i.test(s);
        if (isHttpUrl || isSchemelessHostUrl) {
            try {
                const hit = extractFromUrlObj(new URL(isHttpUrl ? s : ("https://" + s)));
                if (hit) return hit;
            } catch (e) {}
            if (isHttpUrl) return s;
        }

        if (s.startsWith("#")) s = s.slice(1).trim();
        return decodeOuterIfPercentEncoded(s);
    }

    function encodeNahWebQrUrl(nahUriOrParams, baseWebUrl = "") {
        const nahUri = typeof nahUriOrParams === "string"
            ? unwrapNahPaymentInput(nahUriOrParams)
            : encodeNahPaymentUri(nahUriOrParams || {});
        if (!nahUri.toLowerCase().startsWith("nah:") || nahUri === MULTIPLE_LINKS_SENTINEL) {
            throw new Error("Expected a valid nah: payment URI");
        }
        let base = String(baseWebUrl || "").trim();
        if (!base) {
            base = (typeof window !== "undefined" && window.location && /^https?:$/i.test(window.location.protocol))
                ? `${window.location.origin}${window.location.pathname}`
                : DEFAULT_WEB_PAY_URL;
        }
        base = base.split("#")[0].split("?")[0].replace(/\/index\.html?$/i, "/");
        if (/^https?:\/\/[^/]+$/i.test(base)) base += "/";
        return `${base}#${nahUri}`;
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const s = unwrapNahPaymentInput(rawInput);
        if (s === MULTIPLE_LINKS_SENTINEL) {
            throw new Error("Multiple payment links found in pasted text — paste one link at a time.");
        }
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
                const k = decodeURIComponent((eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, " ")).trim().toLowerCase();
                const v = decodeURIComponent((eq >= 0 ? part.slice(eq + 1) : "").replace(/\+/g, " ")).trim();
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

    function tryParseNahInput(rawInput, localStationUrl = "", strictUri = false) {
        const raw = String(rawInput || "").trim();
        if (!raw) return { isUri: false, decoded: null, address: "", rawAddress: "" };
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

    async function tryActivateWordlistText(rawText, persistToCache = false) {
        if (!rawText) return null;
        const norm = String(rawText).replace(/\r\n/g, "\n").trim() + "\n";
        if (bytesToHex(await sha256(utf8Bytes(norm))) !== OFFICIAL_BIP39_SHA256) return null;
        if (persistToCache) {
            try { localStorage.setItem(WORDLIST_STORAGE_KEY, norm); } catch (e) {}
        }
        WORDLIST = Object.freeze(norm.trim().split("\n"));
        offlineWordlistReady = true;
        return WORDLIST;
    }

    async function ensureWordlistReady() {
        if (WORDLIST && WORDLIST.length === 2048) {
            offlineWordlistReady = true;
            return WORDLIST;
        }
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            let cached = null;
            try { cached = localStorage.getItem(WORDLIST_STORAGE_KEY); } catch (e) {}
            const hitCached = await tryActivateWordlistText(cached, false);
            if (hitCached) return hitCached;

            for (const url of WORDLIST_MIRRORS) {
                try {
                    const res = await fetch(url);
                    if (!res.ok) continue;
                    const hitNet = await tryActivateWordlistText(await res.text(), true);
                    if (hitNet) return hitNet;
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

    function cleanAlphaPrefix(rawPrefix) {
        return String(rawPrefix || "").toLowerCase().replace(/[^a-z]/g, "");
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isOfflineReady()) return [];
        const clean = cleanAlphaPrefix(rawPrefix);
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
        const clean = cleanAlphaPrefix(rawPrefix);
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
                const w = cleanAlphaPrefix(wordsOrPhrase[i]);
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
            for (let j = 0; j < w.length; j++) buf[pos++] = w.charCodeAt(j) & 0x7f;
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
            const internal = evenYKeyPoint(bytesToBigInt(privTap), "Invalid BIP-86 private key");
            const tweakBytes = await taggedHash("TapTweak", internal.xBytes);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak");
            const tweakedPt = pointAdd(internal.point, pointMulG(t));
            if (!tweakedPt) throw new Error("Invalid TapTweak point");
            const [qx, qy] = tweakedPt;
            const outputKey32 = bigIntTo32Bytes(qx);
            const address = encodeBech32mP2tr(outputKey32, "bc");
            if (!includePrivateScalar) {
                return {
                    address,
                    internalPubkeyHex: bytesToHex(internal.xBytes),
                    outputPubkeyHex: bytesToHex(outputKey32)
                };
            }
            let tweakedScalar = mod(internal.scalar + t, N);
            if (tweakedScalar === 0n) throw new Error("Invalid zero tweaked Taproot key");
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

    async function deriveVaultAesKey(pwdBytes, salt, iterations, usages) {
        const baseKey = await webBtcApi.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
        return await webBtcApi.subtle.deriveKey(
            { name: "PBKDF2", salt, iterations: Number(iterations), hash: "SHA-256" },
            baseKey,
            { name: "AES-GCM", length: 256 },
            false,
            usages
        );
    }

    function activateUnlockedSession(aesKey, ivBytes, ctBytes) {
        try { localStorage.removeItem(LEGACY_POR_WATERMARK_KEY); } catch (e) {}
        clearSessionSpentOutpoints();
        zeroize(SESSION_VAULT_IV, SESSION_VAULT_CT);
        SESSION_AES_KEY = aesKey;
        SESSION_VAULT_IV = new Uint8Array(ivBytes);
        SESSION_VAULT_CT = new Uint8Array(ctBytes);
        setGuardState(0, 0);
        refreshSessionTimeout();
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

    function registerSessionWipeHook(fn) {
        if (sessionWipeHook) throw new Error("Session wipe hook is write-once");
        if (typeof fn === "function") sessionWipeHook = fn;
    }

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        setGuardState(0, 0);
        if (typeof sessionWipeHook === "function") {
            try { sessionWipeHook(); } catch (e) {}
        }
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
                await runFullSelfTest();
                plainBytes = encodeWordsToUtf8Buffer(words);
                words.fill("");
                const account = await deriveTweakedTaprootMaterial(plainBytes, false);

                const salt = webBtcApi.getRandomValues(new Uint8Array(32));
                const iv = webBtcApi.getRandomValues(new Uint8Array(12));
                pwdBytes = utf8Bytes(normPwd);

                const aesKey = await deriveVaultAesKey(pwdBytes, salt, PBKDF2_ROUNDS, ["encrypt", "decrypt"]);
                const ctBytes = new Uint8Array(await webBtcApi.subtle.encrypt(
                    { name: "AES-GCM", iv, additionalData: VAULT_AAD_BYTES },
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

                activateUnlockedSession(aesKey, iv, ctBytes);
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
            // Fail-closed cryptographic self-test runs before password check so WebCrypto faults never burn a password try
            await runFullSelfTest();

            salt = hexToBytes(vaultObj.salt, 32);
            iv = hexToBytes(vaultObj.iv, 12);
            ct = hexToBytes(vaultObj.ct);
            pwdBytes = utf8Bytes(normPwd);

            let aesKey;
            try {
                aesKey = await deriveVaultAesKey(pwdBytes, salt, vaultObj.iterations, ["decrypt"]);
                plainBytes = new Uint8Array(await webBtcApi.subtle.decrypt(
                    { name: "AES-GCM", iv, additionalData: VAULT_AAD_BYTES },
                    aesKey,
                    ct
                ));
            } catch (decryptErr) {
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
            }

            const account = await deriveTweakedTaprootMaterial(plainBytes, false);
            activateUnlockedSession(aesKey, iv, ct);
            return account;
        } finally {
            isSigningBusy = false;
            zeroize(salt, iv, ct, pwdBytes, plainBytes);
        }
    }

    // --- 7. CONSTANT-STEP, CSPRNG-HEDGED BIP-340 SCHNORR SIGN / VERIFY & ~3MS BATCH SIGNING ---
    async function signSchnorrBip340(msg32, priv32) {
        assertWebSubtleReady();
        if (!(msg32 instanceof Uint8Array) || msg32.length !== 32) throw new Error("Schnorr digest must be 32 bytes");
        const kp = evenYKeyPoint(bytesToBigInt(priv32), "Invalid Schnorr private key");

        const aux = webBtcApi.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(kp.scalar);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];
        const randHash = await taggedHash("BIP0340/nonce", tXor, kp.xBytes, msg32);
        zeroize(aux, tHash, dBytes, tXor);

        const nonce = evenYKeyPoint(mod(bytesToBigInt(randHash), N), "Zero Schnorr nonce");
        const eHash = await taggedHash("BIP0340/challenge", nonce.xBytes, kp.xBytes, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const s = mod(nonce.scalar + e * kp.scalar, N);

        const lhs = pointMulG(s);
        const rhs = pointAdd(nonce.point, pointMul(e, kp.point));
        if (!lhs || !rhs || lhs[0] !== rhs[0] || lhs[1] !== rhs[1]) {
            throw new Error("Schnorr self-verification fault");
        }
        return concatBytes(nonce.xBytes, bigIntTo32Bytes(s));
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
                { name: "AES-GCM", iv: SESSION_VAULT_IV, additionalData: VAULT_AAD_BYTES },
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

    // --- 8. MEMOIZED LAYER 1A SELF-TEST & WRITE-ONCE LAYER 1B HOOK ---
    let keysSelfTestPassed = false;
    let keysSelfTestPromise = null;

    async function runKeysSelfTest() {
        if (keysSelfTestPassed) return true;
        if (keysSelfTestPromise) return await keysSelfTestPromise;

        keysSelfTestPromise = (async () => {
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
                coerceStationInputUrl("127.0.0.1:8090/info") !== "http://127.0.0.1:8090" ||
                coerceStationInputUrl("[::1]:8090/info") !== "http://[::1]:8090"
            ) {
                throw new Error("Station URL input coercion self-test failed");
            }

            const vecWords = ["abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "abandon", "about"];
            const vecBytes = encodeWordsToUtf8Buffer(vecWords);
            const mat = await deriveTweakedTaprootMaterial(vecBytes, true);
            try {
                if (mat.address !== "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr" || explainInvalidRecipientAddress(mat.address) !== "") {
                    throw new Error("BIP-86 Taproot vector check failed");
                }
                const msg32 = await sha256(utf8Bytes("nah_pay_v80_v36_keys_selftest"));
                const sig64 = await signSchnorrBip340(msg32, mat.tweakedPriv32);
                if (!(await verifySchnorrBip340(msg32, mat.outputKey32, sig64))) {
                    throw new Error("BIP-340 Schnorr verify self-test failed");
                }
                const badMsg = new Uint8Array(msg32);
                badMsg[0] ^= 0xff;
                if (await verifySchnorrBip340(badMsg, mat.outputKey32, sig64)) {
                    throw new Error("BIP-340 Schnorr negative self-test failed");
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
                const parsedMdChat = tryParseNahInput(`Check [Zap Me](${webQr}) on SN!`, "https://station.nahkahmotors.com", true);
                const parsedChat = tryParseNahInput(`Read https://nahkahmotors.com and zap me: ${webQr}!`, "https://station.nahkahmotors.com", true);
                const parsedRawTrail = tryParseNahInput(`nah:${mat.address} thanks!`, "https://station.nahkahmotors.com", true);
                const parsedRawMemoSpace = decodeNahPaymentUri(`nah:${mat.address}?amount=100&memo=Iced Latte`, "https://station.nahkahmotors.com", true);
                const decSchemeless = decodeNahPaymentUri(webQr.replace(/^https:\/\//i, ""), "https://station.nahkahmotors.com", true);
                const decBtcSlash = decodeNahPaymentUri(`bitcoin://${mat.address}?amount=0.01`, "https://station.nahkahmotors.com", true);
                const plainAddrParse = tryParseNahInput(mat.address.toUpperCase(), "https://station.nahkahmotors.com", true);
                let blockedMultiLinks = false;
                try {
                    decodeNahPaymentUri(`Alice ${webQr} or Bob ${webQr}`, "https://station.nahkahmotors.com", true);
                } catch (e) {
                    blockedMultiLinks = String((e && e.message) || "").includes("Multiple payment links");
                }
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
                    !parsedMdChat.isUri ||
                    parsedMdChat.decoded.amount_nah_big !== 250000n ||
                    !parsedChat.isUri ||
                    parsedChat.decoded.memo !== "Tea & Cake (Iced) = #1!" ||
                    parsedChat.decoded.amount_nah_big !== 250000n ||
                    !parsedRawTrail.isUri ||
                    parsedRawTrail.address !== mat.address ||
                    parsedRawMemoSpace.memo !== "Iced Latte" ||
                    !blockedMultiLinks ||
                    decSchemeless.amount_nah_big !== 250000n ||
                    decBtcSlash.recipient_address !== mat.address ||
                    plainAddrParse.isUri ||
                    plainAddrParse.address !== mat.address
                ) {
                    throw new Error("Universal Web-Camera, Markdown, chat-paste & scheme-less URI codec self-test failed");
                }
            } finally {
                zeroize(vecBytes, mat.tweakedPriv32);
            }

            keysSelfTestPassed = true;
            return true;
        })();

        try {
            return await keysSelfTestPromise;
        } catch (err) {
            keysSelfTestPromise = null;
            throw err;
        }
    }

    function registerCoreSelfTestHook(fn) {
        if (coreSelfTestHook) throw new Error("Core self-test hook is write-once");
        if (typeof fn === "function") coreSelfTestHook = fn;
    }

    async function runFullSelfTest() {
        await runKeysSelfTest();
        if (typeof coreSelfTestHook === "function") {
            await coreSelfTestHook();
        }
        return true;
    }

    ensureNumsColdAddress().catch(() => {});
    runKeysSelfTest().catch(err => console.error("NahPayKeys self-test notice:", err));
    ensureWordlistReady().catch(() => {});

    const keysApi = {
        U128_MAX,
        U64_MAX,
        U32_MAX,
        PROTOCOL_TAG_V,
        NAH_RUNE_BLOCK,
        NAH_RUNE_TX,
        MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY,
        INTERNAL_CARRIER_SATS,
        EXTERNAL_CARRIER_SATS,
        MIN_BTC_CHANGE_SATS,
        MIN_WITHDRAW_FEE_COIN_SATS,
        MIN_WITHDRAW_FEE_SATS,
        MAX_SAFE_MINER_FEE_SATS,
        MIN_RELAY_FEERATE_SAT_VB,
        MAX_FEERATE_SAT_VB,
        MIN_L1_CONFIRMATIONS,
        MAX_VAULT_MEMPOOL_DEPTH,
        MAX_DEPOSIT_PACKETS_PER_TX,
        MAX_MEMO_UTF8_BYTES,
        HTTP_DEFAULT_TIMEOUT_MS,
        HTTP_CEREMONY_TIMEOUT_MS,
        NAH_INDEXER_API,
        MEMPOOL_REST_API,
        pointMulG,
        cmpBigAsc,
        cmpBigDesc,
        preferNonZeroVoutDesc,
        parseLosslessJson,
        toJsonSafeInt,
        fetchApiJson,
        postApiJson,
        bytesToBigInt,
        bigIntTo32Bytes,
        bytesToHex,
        isHexStr,
        hexToBytes,
        concatBytes,
        utf8Bytes,
        truncateUtf8Str,
        zeroize,
        writeU32LE,
        writeU64LE,
        writeU64BE,
        escapeHtml,
        formatReceiptMatchCode,
        parseStrictNahAmount,
        parseNonNegBigInt,
        formatNahInt,
        parseOutpointString,
        markSessionOutpointsSpent,
        isSessionOutpointSpent,
        clearSessionSpentOutpoints,
        sha256,
        sha256d,
        taggedHash,
        encodeBech32mP2tr,
        decodeP2trAddress,
        isValidP2trAddress,
        p2trAddressToSpk,
        ensureNumsColdAddress,
        getDefaultNumsColdAddress,
        getDefaultNumsColdSpkHex,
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
        signSchnorrBip340,
        verifySchnorrBip340,
        signTaprootDigestsBatch,
        registerCoreSelfTestHook,
        registerSessionWipeHook,
        runKeysSelfTest,
        runFullSelfTest
    };

    Object.freeze(keysApi);
    window.NahPayKeys = keysApi;
})();
