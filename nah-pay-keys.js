// ============================================================================
// NAH-PAY-KEYS.JS (v3.8): LAYER 1A TAPROOT ENCLAVE, BIP-340, BIP-39 & URI CODEC
// Design Philosophy: Zero Dependencies • Zero-String RAM • ~3ms Batch Signing
// Load Order: nah-pay-keys.js (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const webCrypto = window.crypto;

    function assertWebCryptoReady() {
        if (!webCrypto || !webCrypto.subtle || typeof webCrypto.getRandomValues !== "function") {
            throw new Error("Secure HTTPS connection required: WebCrypto is unavailable in this browser context.");
        }
    }

    // --- 1. PROTOCOL CONSTANTS & SECP256K1 PARAMETERS ---
    const PROTOCOL_TAG_V = "v80";
    const NUMS_DOMAIN_TAG = "nah/nums/v8";
    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";

    const NAH_RUNE_BLOCK = 946855n;
    const NAH_RUNE_TX = 118n;
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;

    const U128_MAX = (1n << 128n) - 1n;
    const U64_MAX = (1n << 64n) - 1n;
    const U32_MAX = (1n << 32n) - 1n;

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
    const MAX_MEMO_UTF8_BYTES = 80;

    const HTTP_DEFAULT_TIMEOUT_MS = 12000;
    const HTTP_CEREMONY_TIMEOUT_MS = 25000;

    const NAH_INDEXER_API = "https://api.nahkahmotors.com/api/v1";
    const MEMPOOL_REST_API = "https://mempool.space/api";

    const PBKDF2_ROUNDS = 600000;
    const VAULT_AAD_LABEL = "NAH-PAY-TAPROOT-VAULT-V1-PBKDF2-600000";
    const VAULT_STORAGE_KEY = "nah_pay_taproot_aes_vault_v1";
    const GUARD_STORAGE_KEY = "nah_pay_unlock_guard_v1";
    const WORDLIST_STORAGE_KEY = "nah_bip39_verified_wordlist_v1";

    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;

    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;
    const ALLOWED_URI_KEYS = new Set(["amount", "station", "rail", "memo"]);

    const WORDLIST_MIRRORS = [
        "https://raw.githubusercontent.com/bitcoin/bips/master/bip-0039/english.txt",
        "https://cdn.jsdelivr.net/gh/bitcoin/bips@master/bip-0039/english.txt"
    ];

    const TAG_PREFIX_CACHE = new Map();
    const SESSION_SPENT_OUTPOINTS = new Set();
    let coreSelfTestHook = null;

    // --- 2. BYTE, INTEGER, STRING & HTTP TRANSPORT HELPERS ---
    const TEXT_ENCODER = new TextEncoder();

    function utf8Bytes(str) {
        return TEXT_ENCODER.encode(String(str ?? ""));
    }

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function truncateUtf8Str(str, maxBytes = MAX_MEMO_UTF8_BYTES) {
        const clean = String(str ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
        if (!clean) return "";
        const cap = Math.max(1, Math.floor(Number(maxBytes) || MAX_MEMO_UTF8_BYTES));
        if (utf8Bytes(clean).length <= cap) return clean;
        let out = "";
        let used = 0;
        for (const ch of clean) {
            const bLen = utf8Bytes(ch).length;
            if (used + bLen > cap) break;
            out += ch;
            used += bLen;
        }
        return out.trim();
    }

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId || "").trim().replace(/[^0-9a-fA-F]/g, "").toUpperCase();
        return clean.length >= 4 ? `#${clean.slice(0, 4)}` : "#----";
    }

    function isHexStr(val, expectedHexLen = null) {
        if (typeof val !== "string") return false;
        const s = val.trim();
        if (!s || (s.length & 1) !== 0) return false;
        if (expectedHexLen !== null && s.length !== Number(expectedHexLen)) return false;
        return /^[0-9a-fA-F]+$/.test(s);
    }

    function hexToBytes(hexStr, expectedByteLen = null) {
        const reqHexLen = expectedByteLen !== null ? Number(expectedByteLen) * 2 : null;
        if (!isHexStr(hexStr, reqHexLen)) {
            throw new Error(expectedByteLen !== null ? `Expected ${expectedByteLen}-byte hex value` : "Invalid hex value");
        }
        const clean = hexStr.trim();
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < out.length; i++) {
            out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    function bytesToHex(bytes) {
        const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
        let out = "";
        for (let i = 0; i < arr.length; i++) {
            out += arr[i].toString(16).padStart(2, "0");
        }
        return out;
    }

    function bytesToBigInt(bytes) {
        if (!bytes || bytes.length === 0) return 0n;
        return BigInt("0x" + bytesToHex(bytes));
    }

    function mod(a, m = P) {
        const r = a % m;
        return r >= 0n ? r : r + m;
    }

    function bigIntTo32Bytes(num) {
        const hex = mod(BigInt(num), 1n << 256n).toString(16).padStart(64, "0");
        return hexToBytes(hex, 32);
    }

    function concatBytes(...arrays) {
        let total = 0;
        for (const a of arrays) total += a.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const a of arrays) {
            out.set(a, off);
            off += a.length;
        }
        return out;
    }

    function writeU32LE(val) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, Number(val) >>> 0, true);
        return b;
    }

    function writeU64LE(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const v = BigInt(valBig);
        if (v < 0n || v > U64_MAX) throw new Error("64-bit integer out of bounds");
        dv.setUint32(0, Number(v & 0xFFFFFFFFn) >>> 0, true);
        dv.setUint32(4, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, true);
        return b;
    }

    function writeU64BE(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const v = BigInt(valBig);
        if (v < 0n || v > U64_MAX) throw new Error("64-bit integer out of bounds");
        dv.setUint32(0, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, false);
        dv.setUint32(4, Number(v & 0xFFFFFFFFn) >>> 0, false);
        return b;
    }

    function zeroize(...buffers) {
        for (const b of buffers) {
            if (b && typeof b.fill === "function") b.fill(0);
        }
    }

    function cmpBigAsc(a, b) {
        return a < b ? -1 : (a > b ? 1 : 0);
    }

    function cmpBigDesc(a, b) {
        return a > b ? -1 : (a < b ? 1 : 0);
    }

    function preferNonZeroVoutDesc(a, b) {
        return (b.vout > 0 ? 1 : 0) - (a.vout > 0 ? 1 : 0);
    }

    function parseNonNegBigInt(raw, maxBig = U64_MAX) {
        if (raw === null || raw === undefined || typeof raw === "boolean") return null;
        let v;
        if (typeof raw === "bigint") {
            v = raw;
        } else if (typeof raw === "number") {
            if (!Number.isSafeInteger(raw) || raw < 0) return null;
            v = BigInt(raw);
        } else if (typeof raw === "string") {
            const s = raw.trim();
            if (!/^\d+$/.test(s) || s.length > 39) return null;
            v = BigInt(s);
        } else {
            return null;
        }
        return (v >= 0n && v <= BigInt(maxBig)) ? v : null;
    }

    function parseStrictNahAmount(raw) {
        if (typeof raw === "bigint") {
            return (raw >= 1n && raw <= MAX_NAH_SUPPLY) ? raw : null;
        }
        if (typeof raw === "number") {
            if (!Number.isSafeInteger(raw) || raw < 1) return null;
            const b = BigInt(raw);
            return b <= MAX_NAH_SUPPLY ? b : null;
        }
        if (typeof raw !== "string") return null;
        const cleaned = raw.replace(/[\s,_]/g, "");
        if (!/^\d+$/.test(cleaned)) return null;
        const stripped = cleaned.replace(/^0+/, "");
        if (!stripped || stripped.length > 15) return null;
        const val = BigInt(stripped);
        return (val >= 1n && val <= MAX_NAH_SUPPLY) ? val : null;
    }

    function toJsonSafeInt(bigVal) {
        const b = typeof bigVal === "bigint" ? bigVal : parseNonNegBigInt(bigVal, BigInt(Number.MAX_SAFE_INTEGER));
        if (b === null || b < 0n || b > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Amount exceeds JSON safe integer bounds");
        }
        return Number(b);
    }

    function formatNahInt(val) {
        const b = parseNonNegBigInt(val, U128_MAX) ?? 0n;
        return `${b.toLocaleString("en-US")} ${b === 1n ? "nah" : "nahs"}`;
    }

    function parseOutpointString(raw) {
        if (typeof raw !== "string") return null;
        const parts = raw.trim().split(":");
        if (parts.length !== 2 || !isHexStr(parts[0], 64) || !/^\d+$/.test(parts[1])) return null;
        const vout = Number(parts[1]);
        if (!Number.isInteger(vout) || vout < 0 || vout > 65535) return null;
        const txid = parts[0].toLowerCase();
        return { txid, vout, outpoint: `${txid}:${vout}` };
    }

    function markSessionOutpointsSpent(outpoints) {
        for (const item of (outpoints || [])) {
            const p = parseOutpointString(typeof item === "string" ? item : (item && item.outpoint));
            if (p) SESSION_SPENT_OUTPOINTS.add(p.outpoint);
        }
    }

    function isSessionOutpointSpent(outpoint) {
        const p = parseOutpointString(outpoint);
        return Boolean(p && SESSION_SPENT_OUTPOINTS.has(p.outpoint));
    }

    async function fetchApiJson(url, options = {}, timeoutMs = HTTP_DEFAULT_TIMEOUT_MS) {
        const ctrl = new AbortController();
        const effTimeout = Math.max(1500, Math.floor(Number(timeoutMs) || HTTP_DEFAULT_TIMEOUT_MS));
        const timer = setTimeout(() => ctrl.abort(), effTimeout);
        try {
            const res = await fetch(url, {
                cache: "no-store",
                ...options,
                signal: ctrl.signal
            });
            const rawTxt = await res.text();
            let parsed = null;
            const trimmed = rawTxt.trim();
            if (trimmed) {
                try { parsed = JSON.parse(trimmed); } catch (e) { parsed = null; }
            }
            if (!res.ok) {
                const msg = (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error.trim())
                    ? parsed.error.trim()
                    : (trimmed ? trimmed.slice(0, 160) : `HTTP ${res.status}`);
                const err = new Error(msg);
                err.httpStatus = res.status;
                err.isClientReject = (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429);
                throw err;
            }
            if (parsed !== null) return parsed;
            if (/^\d+$/.test(trimmed)) return Number(trimmed);
            return trimmed;
        } catch (err) {
            if (err && err.name === "AbortError") {
                const toErr = new Error(`Request timed out (${Math.round(effTimeout / 1000)}s) — check your connection and retry.`);
                toErr.isTimeout = true;
                toErr.isClientReject = false;
                throw toErr;
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function postApiJson(url, payloadObj, timeoutMs = HTTP_DEFAULT_TIMEOUT_MS) {
        return fetchApiJson(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify(payloadObj || {})
        }, timeoutMs);
    }

    // --- 3. HASHING, CONSTANT-STEP 64-WINDOW SECP256K1, BECH32M & BIP-340 SCHNORR ---
    async function sha256(bytes) {
        assertWebCryptoReady();
        return new Uint8Array(await webCrypto.subtle.digest("SHA-256", bytes));
    }

    async function sha256d(bytes) {
        return await sha256(await sha256(bytes));
    }

    async function hmacSha512(keyBytes, dataBytes) {
        assertWebCryptoReady();
        const k = await webCrypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
        return new Uint8Array(await webCrypto.subtle.sign("HMAC", k, dataBytes));
    }

    async function taggedHash(tag, ...chunks) {
        let prefix = TAG_PREFIX_CACHE.get(tag);
        if (!prefix) {
            const th = await sha256(utf8Bytes(tag));
            prefix = concatBytes(th, th);
            TAG_PREFIX_CACHE.set(tag, prefix);
        }
        return await sha256(concatBytes(prefix, ...chunks));
    }

    function modPow(base, exp, modulus = P) {
        let res = 1n;
        let b = mod(base, modulus);
        let e = exp;
        while (e > 0n) {
            if (e & 1n) res = (res * b) % modulus;
            b = (b * b) % modulus;
            e >>= 1n;
        }
        return res;
    }

    function modInv(a, modulus = P) {
        let [oldR, r] = [mod(a, modulus), modulus];
        if (oldR === 0n) throw new Error("Modular inverse of zero");
        let [oldS, s] = [1n, 0n];
        while (r !== 0n) {
            const q = oldR / r;
            [oldR, r] = [r, oldR - q * r];
            [oldS, s] = [s, oldS - q * s];
        }
        return mod(oldS, modulus);
    }

    function jacDouble(pt) {
        if (!pt || pt[1] === 0n) return null;
        const [x1, y1, z1] = pt;
        const ysq = (y1 * y1) % P;
        const s = (4n * x1 * ysq) % P;
        const m = (3n * x1 * x1) % P;
        const x3 = mod(m * m - 2n * s);
        const y3 = mod(m * (s - x3) - 8n * ysq * ysq);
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
        if (u1 === u2) return s1 === s2 ? jacDouble(p1) : null;
        const h = mod(u2 - u1);
        const i = (4n * h * h) % P;
        const j = (h * i) % P;
        const r = (2n * mod(s2 - s1)) % P;
        const v = (u1 * i) % P;
        const x3 = mod(r * r - j - 2n * v);
        const y3 = mod(r * (v - x3) - 2n * s1 * j);
        const z3 = mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
        return [x3, y3, z3];
    }

    function jacToAffine(pt) {
        if (!pt || pt[2] === 0n) return null;
        const zInv = modInv(pt[2], P);
        const z2 = (zInv * zInv) % P;
        return [(pt[0] * z2) % P, (pt[1] * z2 * zInv) % P];
    }

    function jacMulPoint(ax, ay, scalar) {
        let k = mod(scalar, N);
        if (k === 0n) return null;
        let acc = null;
        let cur = [ax, ay, 1n];
        while (k > 0n) {
            if (k & 1n) acc = jacAdd(acc, cur);
            cur = jacDouble(cur);
            k >>= 1n;
        }
        return acc;
    }

    let G_WINDOWS = null;
    function getGWindows() {
        if (G_WINDOWS) return G_WINDOWS;
        const windows = new Array(64);
        let base = [GX, GY, 1n];
        for (let w = 0; w < 64; w++) {
            const row = new Array(16).fill(null);
            let cur = null;
            for (let d = 1; d < 16; d++) {
                cur = jacAdd(cur, base);
                row[d] = cur;
            }
            windows[w] = row;
            for (let s = 0; s < 4; s++) base = jacDouble(base);
        }
        G_WINDOWS = windows;
        return windows;
    }

    function pointMulGJac(scalar) {
        let k = mod(BigInt(scalar), N);
        if (k === 0n) return null;
        const wins = getGWindows();
        let acc = null;
        let dummy = wins[0][1];
        for (let w = 0; w < 64; w++) {
            const nib = Number(k & 0x0Fn);
            if (nib !== 0) acc = jacAdd(acc, wins[w][nib]);
            else dummy = jacAdd(dummy, wins[w][1]);
            k >>= 4n;
        }
        if (!dummy) throw new Error("G-window fault");
        return acc;
    }

    function pointMulG(scalar) {
        return jacToAffine(pointMulGJac(scalar));
    }

    function liftX(x32) {
        if (!(x32 instanceof Uint8Array) || x32.length !== 32) return null;
        const x = bytesToBigInt(x32);
        if (x >= P) return null;
        const c = mod(x * x * x + 7n, P);
        const y = modPow(c, (P + 1n) >> 2n, P);
        if ((y * y) % P !== c) return null;
        return [x, (y & 1n) === 0n ? y : (P - y)];
    }

    function bech32Polymod(values) {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (let p = 0; p < values.length; p++) {
            const top = chk >> 25;
            chk = ((chk & 0x1ffffff) << 5) ^ values[p];
            for (let i = 0; i < 5; i++) {
                if ((top >> i) & 1) chk ^= GEN[i];
            }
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
            const v = data[p];
            if (v < 0 || (v >> fromBits) !== 0) return null;
            acc = (acc << fromBits) | v;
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

    function encodeBech32mP2tr(xonlyPub32, hrp = "bc") {
        if (!liftX(xonlyPub32)) throw new Error("Invalid Taproot public key");
        const words = [1, ...convertBits(xonlyPub32, 8, 5, true)];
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
        if (pos < 1 || pos + 7 > low.length || low.slice(0, pos) !== expectedHrp) return null;
        const words = [];
        for (let i = pos + 1; i < low.length; i++) {
            const idx = BECH32_CHARSET.indexOf(low[i]);
            if (idx === -1) return null;
            words.push(idx);
        }
        if (bech32Polymod([...bech32HrpExpand(expectedHrp), ...words]) !== BECH32M_CONST) return null;
        const dataWords = words.slice(0, -6);
        if (!dataWords.length || dataWords[0] !== 1) return null;
        const prog = convertBits(dataWords.slice(1), 5, 8, false);
        if (!prog || prog.length !== 32) return null;
        const pk32 = new Uint8Array(prog);
        return liftX(pk32) ? pk32 : null;
    }

    function isValidP2trAddress(addr) {
        return decodeP2trAddress(addr, "bc") !== null;
    }

    function p2trAddressToSpk(addr) {
        const pk32 = decodeP2trAddress(addr, "bc");
        if (!pk32) throw new Error("Invalid Taproot bc1p address");
        return concatBytes(new Uint8Array([0x51, 0x20]), pk32);
    }

    async function signSchnorrBip340(msg32, priv32) {
        assertWebCryptoReady();
        if (!(msg32 instanceof Uint8Array) || msg32.length !== 32) throw new Error("Schnorr digest must be 32 bytes");
        const d0 = bytesToBigInt(priv32);
        if (d0 <= 0n || d0 >= N) throw new Error("Invalid Schnorr private key");
        const [px, py] = pointMulG(d0);
        const evenPy = (py & 1n) === 0n ? py : (P - py);
        const d = (py & 1n) === 0n ? d0 : (N - d0);

        const aux = webCrypto.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(d);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];
        const pBytes = bigIntTo32Bytes(px);

        let randHash = null;
        try {
            randHash = await taggedHash("BIP0340/nonce", tXor, pBytes, msg32);
        } finally {
            zeroize(aux, tHash, dBytes, tXor);
        }

        const k0 = mod(bytesToBigInt(randHash), N);
        if (k0 === 0n) throw new Error("Invalid zero Schnorr nonce");
        const [rx, ry] = pointMulG(k0);
        const evenRy = (ry & 1n) === 0n ? ry : (P - ry);
        const k = (ry & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rx);

        const eHash = await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const s = mod(k + e * d, N);

        const lhs = pointMulG(s);
        const rhs = jacToAffine(jacAdd([rx, evenRy, 1n], jacMulPoint(px, evenPy, e)));
        if (!lhs || !rhs || lhs[0] !== rhs[0] || lhs[1] !== rhs[1]) {
            throw new Error("Hardware fault: Schnorr signature self-verification failed");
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
        const r = bytesToBigInt(sig64.subarray(0, 32));
        const s = bytesToBigInt(sig64.subarray(32, 64));
        if (r >= P || s >= N) return false;
        const eHash = await taggedHash("BIP0340/challenge", sig64.subarray(0, 32), pubkey32, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const rPt = jacToAffine(jacAdd(pointMulGJac(s), jacMulPoint(pPt[0], P - pPt[1], e)));
        return Boolean(rPt && (rPt[1] & 1n) === 0n && rPt[0] === r);
    }

    // --- 4. NUMS DEFAULT COLD PLACEHOLDER, STATION URLS & PAYMENT URI CODEC ---
    let DEFAULT_NUMS_COLD_ADDR = "";
    let DEFAULT_NUMS_COLD_SPK_HEX = "";
    let numsInitPromise = null;

    async function ensureNumsColdAddress() {
        if (DEFAULT_NUMS_COLD_ADDR) return DEFAULT_NUMS_COLD_ADDR;
        if (numsInitPromise) return await numsInitPromise;
        numsInitPromise = (async () => {
            for (let ctr = 0; ctr < 256; ctr++) {
                const cand = await taggedHash(NUMS_DOMAIN_TAG, utf8Bytes(`NAH_STATION_DEFAULT_COLD_WALLET|${ctr}`));
                if (liftX(cand)) {
                    DEFAULT_NUMS_COLD_ADDR = encodeBech32mP2tr(cand, "bc");
                    DEFAULT_NUMS_COLD_SPK_HEX = "5120" + bytesToHex(cand);
                    return DEFAULT_NUMS_COLD_ADDR;
                }
            }
            throw new Error("NUMS placeholder derivation failed");
        })();
        try {
            return await numsInitPromise;
        } finally {
            numsInitPromise = null;
        }
    }

    function getDefaultNumsColdAddress() {
        return DEFAULT_NUMS_COLD_ADDR;
    }

    function getDefaultNumsColdSpkHex() {
        return DEFAULT_NUMS_COLD_SPK_HEX;
    }

    function getForbiddenRecipientReason(addr, stationInfo = null) {
        const clean = String(addr || "").trim().toLowerCase();
        if (!clean) return "";
        if (DEFAULT_NUMS_COLD_ADDR && clean === DEFAULT_NUMS_COLD_ADDR) {
            return "That address is an unspendable Station placeholder address.";
        }
        if (stationInfo && typeof stationInfo === "object") {
            const vAddr = String(stationInfo.vault_address || "").trim().toLowerCase();
            const sAddr = String(stationInfo.station_address || "").trim().toLowerCase();
            if (vAddr && clean === vAddr) {
                return "That is this Station's internal Hot Vault address — use 📥 TOP UP to fund your Pocket.";
            }
            if (sAddr && clean === sAddr) {
                return "That is this Station's internal signing key address, not a wallet address.";
            }
        }
        return "";
    }

    function explainInvalidRecipientAddress(rawAddr, stationInfo = null) {
        const trimmed = String(rawAddr || "").trim();
        if (!trimmed) return "Enter a recipient bc1p Bitcoin address.";
        const low = trimmed.toLowerCase();
        if (low.startsWith("bc1q") || /^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(trimmed)) {
            return "nah pay Stations use Taproot (bc1p...) addresses — paste a bc1p address, or send to bc1q from Cool Wallet at nahkahmotors.com.";
        }
        if (low.startsWith("tb1") || low.startsWith("bcrt1")) {
            return "Testnet addresses are not accepted on Bitcoin mainnet.";
        }
        if (!isValidP2trAddress(trimmed)) {
            return "Invalid bc1p address — check for typos in the first or last 6 characters.";
        }
        return getForbiddenRecipientReason(low, stationInfo);
    }

    function isLoopbackHost(hostname) {
        const h = String(hostname || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.");
    }

    function isPrivateOrRestrictedIpv4(hostname) {
        const h = String(hostname || "").trim();
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
        if (!m) return false;
        const oct = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (oct.some(n => n > 255)) return true;
        if (oct[0] === 0 || oct[0] === 10 || oct[0] >= 224) return true;
        if (oct[0] === 172 && oct[1] >= 16 && oct[1] <= 31) return true;
        if (oct[0] === 192 && oct[1] === 168) return true;
        if (oct[0] === 169 && oct[1] === 254) return true;
        if (oct[0] === 100 && oct[1] >= 64 && oct[1] <= 127) return true;
        if (oct[0] === 198 && (oct[1] === 18 || oct[1] === 19)) return true;
        return false;
    }

    function isRestrictedIpv6Literal(hostname) {
        const h = String(hostname || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (!h.includes(":")) return false;
        if (h === "::" || h === "::1") return h === "::";
        if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
        if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("ff")) return true;
        if (h.startsWith("64:ff9b:") || h.startsWith("2001:0:") || h.startsWith("2001:0000:") || h.startsWith("2002:")) return true;
        if (h.startsWith("::ffff:")) {
            return isPrivateOrRestrictedIpv4(h.slice(7));
        }
        return false;
    }

    function isLoopbackStationUrl(urlStr) {
        try {
            const u = new URL(String(urlStr || "").trim());
            return isLoopbackHost(u.hostname);
        } catch (e) {
            return false;
        }
    }

    function normalizeStationUrl(rawUrl, allowLoopbackHttp = true) {
        const clean = String(rawUrl || "").trim().replace(/\/+$/, "");
        if (!clean || clean.length > 160 || /[\u0000-\u0020\u007F]/.test(clean)) {
            throw new Error("Invalid Station URL");
        }
        let u;
        try { u = new URL(clean); } catch (e) { throw new Error("Invalid Station URL"); }
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && scheme !== "http:") {
            throw new Error("Station URL must start with https://");
        }
        if (u.username || u.password || u.search || u.hash) {
            throw new Error("Station URL cannot include login credentials, ?query, or #hash");
        }
        const host = u.hostname.toLowerCase();
        const bareHost = host.replace(/^\[|\]$/g, "");
        if (!bareHost || bareHost.startsWith(".") || bareHost.endsWith(".") || bareHost.includes("..")) {
            throw new Error("Invalid Station hostname");
        }
        const isLoop = isLoopbackHost(bareHost);
        if (isLoop && !allowLoopbackHttp) {
            throw new Error("Localhost Station URLs are not enabled");
        }
        if (scheme === "http:" && !(isLoop && allowLoopbackHttp)) {
            throw new Error("Public Station URLs must use https://");
        }
        if (!isLoop && (isPrivateOrRestrictedIpv4(bareHost) || isRestrictedIpv6Literal(bareHost))) {
            throw new Error("Station URL cannot target a private or restricted IP address");
        }
        if (!isLoop && !bareHost.includes(".") && !bareHost.includes(":")) {
            throw new Error("Public Station URL must use a valid domain name");
        }
        let cleanPath = (u.pathname || "").replace(/\/+$/, "");
        if (cleanPath.split("/").includes("..")) {
            throw new Error("Invalid Station URL path");
        }
        if (cleanPath.endsWith("/station/v1")) {
            cleanPath = cleanPath.slice(0, -11);
        }
        const defPort = scheme === "https:" ? "443" : "80";
        const portPart = (u.port && u.port !== defPort) ? `:${u.port}` : "";
        const fmtHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
        return `${scheme}//${fmtHost}${portPart}${cleanPath}`;
    }

    function coerceStationInputUrl(rawUrl, allowLoopbackHttp = true) {
        let s = String(rawUrl || "").trim();
        if (!s) throw new Error("Enter a Station HTTPS URL");
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
            const hostPart = s.split("/")[0].split(":")[0];
            const prefix = (allowLoopbackHttp && isLoopbackHost(hostPart)) ? "http://" : "https://";
            s = prefix + s;
        }
        s = s.replace(/\/+$/, "").replace(/\/(?:station\/v1\/(?:info|healthz)|info|healthz)$/i, "");
        return normalizeStationUrl(s, allowLoopbackHttp);
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = true) {
        const s = String(rawUrl || "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function inspectStationUrlBinding(connectedStationUrl, reportedPublicUrl) {
        const normConn = normalizeStationUrl(connectedStationUrl, true);
        const rawRep = String(reportedPublicUrl || "").trim();
        if (!rawRep) {
            return {
                ok: true,
                bindUrl: "",
                privateUnbound: true,
                reason: "Private / unbound Station URL"
            };
        }
        let normRep;
        try {
            normRep = normalizeStationUrl(rawRep, true);
        } catch (e) {
            return {
                ok: false,
                bindUrl: "",
                privateUnbound: false,
                reason: "Station reported an invalid public_url"
            };
        }
        if (normConn === normRep) {
            return {
                ok: true,
                bindUrl: normRep,
                privateUnbound: false,
                reason: "Verified"
            };
        }
        return {
            ok: false,
            bindUrl: normRep,
            privateUnbound: false,
            reason: `Connected URL (${normConn}) does not match this Station's signed URL (${normRep})`
        };
    }

    function encodeUriComponentStrict(str) {
        return encodeURIComponent(str)
            .replace(/[!'()*~]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
            .replace(/\.$/, "%2E");
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0n, stationUrl = "", preferredRail = "", memo = "" }) {
        const cleanR = String(recipientAddress || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanR) || (DEFAULT_NUMS_COLD_ADDR && cleanR === DEFAULT_NUMS_COLD_ADDR)) {
            throw new Error("Invalid recipient bc1p address for payment QR");
        }
        const params = [];
        const amtBig = amountNah ? parseStrictNahAmount(amountNah) : null;
        if (amtBig && amtBig > 0n) {
            params.push(`amount=${amtBig.toString()}`);
        }
        const normSt = normalizeOptionalStationUrl(stationUrl, true);
        if (normSt) {
            params.push(`station=${encodeURIComponent(normSt)}`);
        }
        const cleanRail = String(preferredRail || "").trim().toUpperCase();
        if (cleanRail) {
            params.push(`rail=${encodeURIComponent(cleanRail)}`);
        }
        const cleanMemo = truncateUtf8Str(memo, MAX_MEMO_UTF8_BYTES);
        if (cleanMemo) {
            params.push(`memo=${encodeUriComponentStrict(cleanMemo)}`);
        }
        return `nah:${cleanR}${params.length ? "?" + params.join("&") : ""}`;
    }

    function encodeNahWebQrUrl(rawNahUri) {
        const cleanUri = String(rawNahUri || "").trim();
        let base = "https://pay.nahkahmotors.com/";
        try {
            if (window.location && (window.location.protocol === "https:" || window.location.protocol === "http:")) {
                base = `${window.location.origin}${window.location.pathname || "/"}`;
            }
        } catch (e) {}
        return `${base}#${cleanUri}`;
    }

    function countChar(str, targetCh) {
        let n = 0;
        for (let i = 0; i < str.length; i++) {
            if (str[i] === targetCh) n++;
        }
        return n;
    }

    function stripOuterWrappersAndPunct(token) {
        let s = String(token || "").trim();
        if (!s) return "";
        const mdMatch = /^\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(((?:[^()\s]|\([^()\s]*\))+)\)[.,;:!?]*$/.exec(s);
        if (mdMatch && mdMatch[1]) s = mdMatch[1].trim();
        s = s.replace(/^[<("'`\[]+/, "");
        while (s.length > 0) {
            const last = s[s.length - 1];
            if (/[.,;:!?>"'\`\]]/.test(last)) {
                s = s.slice(0, -1);
            } else if (last === ")" && countChar(s, ")") > countChar(s, "(")) {
                s = s.slice(0, -1);
            } else {
                break;
            }
        }
        return s.trim();
    }

    function extractNahUriFromWebUrl(urlStr) {
        try {
            const u = new URL(urlStr);
            if (u.hash && u.hash.length > 1) {
                const hBody = u.hash.slice(1).trim();
                let decHash = hBody;
                if (/^nah%3a/i.test(hBody) || /^bitcoin%3a/i.test(hBody)) {
                    try { decHash = decodeURIComponent(hBody); } catch (e) {}
                }
                if (/^(?:nah:|bitcoin:|bc1p)/i.test(decHash)) {
                    return stripOuterWrappersAndPunct(decHash);
                }
            }
            for (const key of ["uri", "qr", "nah"]) {
                if (u.searchParams.has(key)) {
                    const v = String(u.searchParams.get(key) || "").trim();
                    if (v) return stripOuterWrappersAndPunct(v);
                }
            }
        } catch (e) {}
        return "";
    }

    function convertBip21ToNahCandidate(bip21Str) {
        const body = bip21Str.slice(8).replace(/^\/+/, "");
        const qIdx = body.indexOf("?");
        const addrPart = (qIdx >= 0 ? body.slice(0, qIdx) : body).trim();
        if (!addrPart) return bip21Str;
        let memo = "";
        if (qIdx >= 0) {
            try {
                const sp = new URLSearchParams(body.slice(qIdx + 1));
                memo = truncateUtf8Str(sp.get("message") || sp.get("label") || "", MAX_MEMO_UTF8_BYTES);
            } catch (e) {}
        }
        return memo ? `nah:${addrPart}?memo=${encodeUriComponentStrict(memo)}` : `nah:${addrPart}`;
    }

    function resolveSinglePaymentToken(rawToken) {
        let cand = stripOuterWrappersAndPunct(rawToken);
        if (!cand) return { candidate: "", isResolvedPayment: false };
        if (cand.startsWith("#")) cand = cand.slice(1).trim();
        if (/^(?:nah|bitcoin)%3a/i.test(cand)) {
            try { cand = decodeURIComponent(cand); } catch (e) {}
        }
        if (/^https?:\/\//i.test(cand)) {
            const fromUrl = extractNahUriFromWebUrl(cand);
            if (fromUrl) cand = fromUrl;
        }
        if (cand.startsWith("#")) cand = cand.slice(1).trim();
        cand = stripOuterWrappersAndPunct(cand);
        if (/^bitcoin:/i.test(cand)) {
            cand = convertBip21ToNahCandidate(cand);
        }
        const isResolvedPayment = /^nah:/i.test(cand) || isValidP2trAddress(cand);
        return { candidate: cand, isResolvedPayment };
    }

    // Extracts clean nah: URI or bc1p address even from multi-link Stacker News comments, Markdown buttons & parenthesized text
    function unwrapNahPaymentInput(rawInput) {
        const raw = String(rawInput || "").trim();
        if (!raw || raw.length > 4096) return "";

        const direct = resolveSinglePaymentToken(raw);
        if (direct.isResolvedPayment) return direct.candidate;

        const mdRe = /\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;
        let m;
        while ((m = mdRe.exec(raw)) !== null) {
            const res = resolveSinglePaymentToken(m[1]);
            if (res.isResolvedPayment) return res.candidate;
        }

        const tokRe = /(https?:\/\/[^\s<>[\]"']+|#?nah:[^\s<>[\]"']+|bitcoin:[^\s<>[\]"']+|\bbc1p[ac-hj-np-z02-9]{20,86}\b)/gi;
        let firstFallback = "";
        while ((m = tokRe.exec(raw)) !== null) {
            const res = resolveSinglePaymentToken(m[1]);
            if (res.isResolvedPayment) return res.candidate;
            if (!firstFallback && res.candidate) firstFallback = res.candidate;
        }

        return firstFallback || direct.candidate;
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const unwrapped = unwrapNahPaymentInput(rawInput);
        if (!unwrapped) throw new Error("Paste a valid #nah: link or bc1p Bitcoin address.");
        if (unwrapped.length > 1024) throw new Error("Payment link is too long.");

        let uriStr = unwrapped;
        if (!/^nah:/i.test(uriStr)) {
            if (/^https?:\/\//i.test(uriStr)) {
                throw new Error("That web link does not contain a #nah: payment payload.");
            }
            const addrReason = explainInvalidRecipientAddress(uriStr);
            if (addrReason) throw new Error(addrReason);
            uriStr = `nah:${uriStr.toLowerCase()}`;
        }

        const body = uriStr.slice(4).replace(/^\/+/, "");
        const qIdx = body.indexOf("?");
        const rawAddrPart = qIdx >= 0 ? body.slice(0, qIdx) : body;
        const qs = qIdx >= 0 ? body.slice(qIdx + 1) : "";

        let decAddr;
        try { decAddr = decodeURIComponent(rawAddrPart).trim(); } catch (e) { throw new Error("Malformed address in payment link."); }
        const addrErr = explainInvalidRecipientAddress(decAddr);
        if (addrErr) throw new Error(addrErr);
        const cleanR = decAddr.toLowerCase();

        const q = new Map();
        if (qs) {
            const parts = qs.split("&").filter(Boolean);
            if (parts.length > 8) throw new Error("Payment link has too many options.");
            for (const part of parts) {
                const eqIdx = part.indexOf("=");
                const rawK = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
                const rawV = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
                let k, v;
                try {
                    k = decodeURIComponent(rawK.replace(/\+/g, " ")).trim().toLowerCase();
                    v = decodeURIComponent(rawV.replace(/\+/g, " ")).trim();
                } catch (e) {
                    throw new Error("Malformed option in payment link.");
                }
                if (!k || (!v && k !== "memo")) throw new Error("Payment link contains an empty option.");
                if (!ALLOWED_URI_KEYS.has(k)) throw new Error(`Unsupported payment link option '${k}'.`);
                if (q.has(k)) throw new Error(`Duplicate payment link option '${k}'.`);
                q.set(k, v);
            }
        }

        let amtBig = 0n;
        if (q.has("amount")) {
            const rawAmt = q.get("amount");
            if (!/^\d+$/.test(rawAmt)) {
                throw new Error("Payment link amount must be a whole number of nahs (0 decimals).");
            }
            const parsedAmt = parseStrictNahAmount(rawAmt);
            if (!parsedAmt) {
                throw new Error("Payment link amount is outside valid nah supply bounds.");
            }
            amtBig = parsedAmt;
        }

        const stUrl = q.has("station") ? normalizeOptionalStationUrl(q.get("station"), allowLoopbackHttp) : "";
        const locUrl = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";
        const prefRail = q.has("rail") ? truncateUtf8Str(q.get("rail"), 32).toUpperCase() : "";
        const memo = q.has("memo") ? truncateUtf8Str(q.get("memo"), MAX_MEMO_UTF8_BYTES) : "";
        const canonicalUri = encodeNahPaymentUri({
            recipientAddress: cleanR,
            amountNah: amtBig,
            stationUrl: stUrl,
            preferredRail: prefRail,
            memo
        });

        return {
            nah_uri: canonicalUri,
            recipient_address: cleanR,
            amount_nah_big: amtBig,
            amount_nah: toJsonSafeInt(amtBig),
            station_url: stUrl,
            preferred_rail: prefRail,
            memo,
            is_local_station: Boolean(!stUrl || (locUrl && stUrl === locUrl))
        };
    }

    function tryParseNahInput(rawInput, localStationUrl = "", throwOnInvalidUri = true) {
        const trimmed = String(rawInput || "").trim();
        if (!trimmed) {
            return { isUri: false, decoded: null, address: "", rawAddress: "" };
        }
        const unwrapped = unwrapNahPaymentInput(trimmed);
        const looksLikeUri = /^(?:https?:\/\/|#?nah:|bitcoin:)/i.test(trimmed) || /^(?:https?:\/\/|nah:)/i.test(unwrapped);
        if (looksLikeUri) {
            try {
                const dec = decodeNahPaymentUri(trimmed, localStationUrl, true);
                return {
                    isUri: true,
                    decoded: dec,
                    address: dec.recipient_address,
                    rawAddress: dec.recipient_address
                };
            } catch (err) {
                if (throwOnInvalidUri) throw err;
                return { isUri: false, decoded: null, address: trimmed.toLowerCase(), rawAddress: trimmed };
            }
        }
        const cleanCandidate = unwrapped || trimmed;
        return {
            isUri: false,
            decoded: null,
            address: cleanCandidate.toLowerCase(),
            rawAddress: cleanCandidate
        };
    }

    // --- 5. PINNED BIP-39 WORDLIST, ZERO-KEYBOARD MATCHER & BIP-86 TAPROOT ENCLAVE ---
    let WORDLIST = null;
    let wordlistPromise = null;
    let offlineReady = false;

    async function tryExtractVerifiedWordlist(rawText) {
        if (!rawText || typeof rawText !== "string") return null;
        const norm = rawText.replace(/\r\n/g, "\n").trim() + "\n";
        const digestHex = bytesToHex(await sha256(utf8Bytes(norm)));
        if (digestHex !== OFFICIAL_BIP39_SHA256) return null;
        const arr = Object.freeze(norm.trim().split("\n"));
        return arr.length === 2048 ? { norm, arr } : null;
    }

    async function ensureWordlistReady() {
        if (WORDLIST && WORDLIST.length === 2048) {
            offlineReady = true;
            return WORDLIST;
        }
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            try {
                const cached = localStorage.getItem(WORDLIST_STORAGE_KEY);
                const verifiedCached = await tryExtractVerifiedWordlist(cached);
                if (verifiedCached) {
                    WORDLIST = verifiedCached.arr;
                    offlineReady = true;
                    return WORDLIST;
                }
            } catch (e) {}

            for (const url of WORDLIST_MIRRORS) {
                try {
                    const ctrl = new AbortController();
                    const t = setTimeout(() => ctrl.abort(), 8000);
                    let txt = "";
                    try {
                        const res = await fetch(url, { signal: ctrl.signal });
                        if (res.ok) txt = await res.text();
                    } finally {
                        clearTimeout(t);
                    }
                    const verified = await tryExtractVerifiedWordlist(txt);
                    if (verified) {
                        try { localStorage.setItem(WORDLIST_STORAGE_KEY, verified.norm); } catch (e) {}
                        WORDLIST = verified.arr;
                        offlineReady = true;
                        return WORDLIST;
                    }
                } catch (e) {}
            }
            throw new Error("Could not load seed word dictionary — connect to the internet once before turning on Airplane Mode.");
        })();

        try {
            return await wordlistPromise;
        } finally {
            wordlistPromise = null;
        }
    }

    function isOfflineReady() {
        return offlineReady && Array.isArray(WORDLIST) && WORDLIST.length === 2048;
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isOfflineReady()) return [];
        const clean = String(rawPrefix || "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return [];
        const cap = Math.max(1, Math.floor(Number(maxResults) || 10));
        const out = [];
        for (let i = 0; i < WORDLIST.length; i++) {
            if (WORDLIST[i].startsWith(clean)) {
                out.push(WORDLIST[i]);
                if (out.length >= cap) break;
            }
        }
        return out;
    }

    function getValidNextBip39Letters(rawPrefix) {
        if (!isOfflineReady()) return "abcdefghijklmnopqrstuvwxyz".split("");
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

    function wordsToNormalizedUtf8Bytes(wordsArray) {
        if (!Array.isArray(wordsArray) || (wordsArray.length !== 12 && wordsArray.length !== 24)) {
            return null;
        }
        const chunks = [];
        for (let i = 0; i < wordsArray.length; i++) {
            const w = String(wordsArray[i] || "").normalize("NFKD").trim().toLowerCase();
            if (!/^[a-z]{3,8}$/.test(w)) return null;
            if (i > 0) chunks.push(new Uint8Array([0x20]));
            chunks.push(utf8Bytes(w));
        }
        return concatBytes(...chunks);
    }

    async function validateMnemonic(wordsOrPhrase) {
        const dict = await ensureWordlistReady();
        const list = Array.isArray(wordsOrPhrase)
            ? wordsOrPhrase.map(w => String(w || "").normalize("NFKD").trim().toLowerCase())
            : String(wordsOrPhrase || "").normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/);
        if (list.length !== 12 && list.length !== 24) return false;
        let bits = "";
        for (const w of list) {
            const idx = dict.indexOf(w);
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

    async function mnemonicBytesToSeed(utf8PhraseBytes) {
        assertWebCryptoReady();
        const keyMat = await webCrypto.subtle.importKey("raw", utf8PhraseBytes, "PBKDF2", false, ["deriveBits"]);
        const bits = await webCrypto.subtle.deriveBits(
            { name: "PBKDF2", salt: utf8Bytes("mnemonic"), iterations: 2048, hash: "SHA-512" },
            keyMat,
            512
        );
        return new Uint8Array(bits);
    }

    function compressedPubkey(privBytes) {
        const [x, y] = pointMulG(bytesToBigInt(privBytes));
        return concatBytes(new Uint8Array([(y & 1n) ? 0x03 : 0x02]), bigIntTo32Bytes(x));
    }

    async function deriveBip32Child(priv, chainCode, index) {
        const idxBuf = new Uint8Array(4);
        new DataView(idxBuf.buffer).setUint32(0, index >>> 0, false);
        const data = index >= 0x80000000
            ? concatBytes(new Uint8Array([0x00]), priv, idxBuf)
            : concatBytes(compressedPubkey(priv), idxBuf);
        const I = await hmacSha512(chainCode, data);
        zeroize(data);
        const il = bytesToBigInt(I.subarray(0, 32));
        if (il >= N) { zeroize(I); throw new Error("Invalid BIP-32 child scalar"); }
        const childScalar = mod(il + bytesToBigInt(priv), N);
        if (childScalar === 0n) { zeroize(I); throw new Error("Invalid zero BIP-32 child scalar"); }
        const outPriv = bigIntTo32Bytes(childScalar);
        const outChain = new Uint8Array(I.subarray(32, 64));
        zeroize(I);
        return { priv: outPriv, chainCode: outChain };
    }

    async function deriveBip86TaprootKeyMaterial(utf8PhraseBytes) {
        let seed = null;
        let node = null;
        try {
            seed = await mnemonicBytesToSeed(utf8PhraseBytes);
            const I = await hmacSha512(utf8Bytes("Bitcoin seed"), seed);
            node = { priv: new Uint8Array(I.subarray(0, 32)), chainCode: new Uint8Array(I.subarray(32, 64)) };
            zeroize(I);

            const H = 0x80000000;
            for (const idx of [86 + H, 0 + H, 0 + H, 0, 0]) {
                const next = await deriveBip32Child(node.priv, node.chainCode, idx);
                zeroize(node.priv, node.chainCode);
                node = next;
            }

            const dTap = bytesToBigInt(node.priv);
            const [px, py] = pointMulG(dTap);
            const dEven = (py & 1n) === 0n ? dTap : (N - dTap);
            const internalXOnly = bigIntTo32Bytes(px);
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak >= N");
            const evenPy = (py & 1n) === 0n ? py : (P - py);
            const tweakedPt = jacToAffine(jacAdd([px, evenPy, 1n], pointMulGJac(t)));
            if (!tweakedPt) throw new Error("Invalid TapTweak point");
            const [qx, qy] = tweakedPt;
            let tweakedScalar = mod(dEven + t, N);
            if ((qy & 1n) !== 0n) tweakedScalar = N - tweakedScalar;

            const outputPub32 = bigIntTo32Bytes(qx);
            return {
                tweakedPriv32: bigIntTo32Bytes(tweakedScalar),
                account: {
                    address: encodeBech32mP2tr(outputPub32, "bc"),
                    internalPubkeyHex: bytesToHex(internalXOnly),
                    outputPubkeyHex: bytesToHex(outputPub32)
                }
            };
        } finally {
            zeroize(seed, node && node.priv, node && node.chainCode);
        }
    }

    // --- 6. 600K-ROUND PBKDF2 AES-256-GCM VAULT, 5-TRY WIPE GUARD & ~3MS BATCH SIGNING ---
    let SESSION_AES_KEY = null;
    let SESSION_VAULT_IV = null;
    let SESSION_VAULT_CT = null;
    let SESSION_EXPIRES_AT = 0;
    let SESSION_TIMER = null;
    let TAB_HIDDEN_AT = 0;
    let AUTO_LOCK_CALLBACK = null;
    let isCryptoBusy = false;
    let ramFailures = 0;
    let ramLockoutUntil = 0;

    function evaluatePasswordStrength(rawPwd) {
        const s = String(rawPwd || "").normalize("NFC");
        if (s.length > 128) {
            return { valid: false, score: 1, label: "Too Long (Max 128 chars)", color: "#be123c", hint: "Use 128 characters or fewer." };
        }
        const spaceWarn = (s.length > 0 && s !== s.trim()) ? " (Note: starts or ends with a space)" : "";
        if (s.length < 8) {
            return { valid: false, score: 1, label: "Too Short (Min 8 chars)", color: "#be123c", hint: "Use at least 8 characters to protect your Pocket." + spaceWarn };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, score: 1, label: "Too Common", color: "#be123c", hint: "Avoid simple sequences or repeated characters." + spaceWarn };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;

        if (s.length >= 12 && variety >= 3) {
            return { valid: true, score: 3, label: "🛡️ Strong Password", color: "#059669", hint: "Locks your Pocket in this browser (auto-erases after 5 wrong tries)." + spaceWarn };
        }
        return { valid: true, score: 2, label: "✓ Good Password", color: "#b45309", hint: "Valid password (12+ characters with numbers or symbols is even stronger)." + spaceWarn };
    }

    function isValidVaultObject(v) {
        return Boolean(
            v && typeof v === "object" &&
            Number(v.v) === 1 &&
            Number.isInteger(v.iterations) && v.iterations >= 100000 && v.iterations <= 10000000 &&
            isHexStr(v.salt, 64) &&
            isHexStr(v.iv, 24) &&
            typeof v.ct === "string" && v.ct.length >= 32 && isHexStr(v.ct)
        );
    }

    function hasStoredVault() {
        try {
            const raw = localStorage.getItem(VAULT_STORAGE_KEY);
            if (!raw) return false;
            const parsed = JSON.parse(raw);
            if (!isValidVaultObject(parsed)) {
                localStorage.removeItem(VAULT_STORAGE_KEY);
                return false;
            }
            return true;
        } catch (e) {
            try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (err) {}
            return false;
        }
    }

    function getBruteForceGuard() {
        let storF = 0, storL = 0;
        try {
            const raw = localStorage.getItem(GUARD_STORAGE_KEY);
            if (raw) {
                const p = JSON.parse(raw);
                storF = Math.max(0, Math.floor(Number(p.failures) || 0));
                storL = Math.max(0, Math.floor(Number(p.lockoutUntil) || 0));
            }
        } catch (e) {}
        ramFailures = Math.max(ramFailures, storF);
        ramLockoutUntil = Math.max(ramLockoutUntil, storL);
        return { failures: ramFailures, lockoutUntil: ramLockoutUntil };
    }

    function setBruteForceGuard(failures, lockoutUntil) {
        ramFailures = Math.max(0, Math.floor(Number(failures) || 0));
        ramLockoutUntil = Math.max(0, Math.floor(Number(lockoutUntil) || 0));
        try {
            if (ramFailures === 0 && ramLockoutUntil === 0) {
                localStorage.removeItem(GUARD_STORAGE_KEY);
            } else {
                localStorage.setItem(GUARD_STORAGE_KEY, JSON.stringify({ failures: ramFailures, lockoutUntil: ramLockoutUntil }));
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
        SESSION_SPENT_OUTPOINTS.clear();
        if (SESSION_TIMER) {
            clearTimeout(SESSION_TIMER);
            SESSION_TIMER = null;
        }
    }

    function wipeStoredVaultAndSession() {
        try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
        setBruteForceGuard(0, 0);
        lockSessionRamKey();
    }

    function isSessionUnlocked() {
        if (!SESSION_AES_KEY || !SESSION_VAULT_IV || !SESSION_VAULT_CT) return false;
        if (Date.now() > SESSION_EXPIRES_AT) {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CALLBACK === "function") AUTO_LOCK_CALLBACK();
            return false;
        }
        return true;
    }

    function refreshSessionTimeout(onAutoLockCallback) {
        if (typeof onAutoLockCallback === "function") {
            AUTO_LOCK_CALLBACK = onAutoLockCallback;
        }
        SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
        if (SESSION_TIMER) clearTimeout(SESSION_TIMER);
        SESSION_TIMER = setTimeout(() => {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CALLBACK === "function") AUTO_LOCK_CALLBACK();
        }, SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!SESSION_AES_KEY && SESSION_EXPIRES_AT === 0) return;
        if (document.hidden) {
            TAB_HIDDEN_AT = Date.now();
        } else {
            const now = Date.now();
            const expired = (SESSION_EXPIRES_AT > 0 && now > SESSION_EXPIRES_AT) ||
                (TAB_HIDDEN_AT > 0 && (now - TAB_HIDDEN_AT) > BACKGROUND_LOCK_MS);
            TAB_HIDDEN_AT = 0;
            if (expired) {
                lockSessionRamKey();
                if (typeof AUTO_LOCK_CALLBACK === "function") AUTO_LOCK_CALLBACK();
            }
        }
    });

    window.addEventListener("pagehide", () => {
        if (SESSION_AES_KEY) {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CALLBACK === "function") AUTO_LOCK_CALLBACK();
        }
    });

    async function importAndEncryptTaprootWallet(wordsArray, rawPassword, persistToStorage = true) {
        assertWebCryptoReady();
        if (isCryptoBusy) throw new Error("Wallet lock operation already in progress...");
        const normPwd = String(rawPassword || "").normalize("NFC");
        const pwdCheck = evaluatePasswordStrength(normPwd);
        if (!pwdCheck.valid) throw new Error(`${pwdCheck.label}: ${pwdCheck.hint}`);

        const isValid = await validateMnemonic(wordsArray);
        if (!isValid) {
            throw new Error("The selected words do not match the Bitcoin security check — verify the exact word order on your paper backup.");
        }

        await runFullSelfTest();
        isCryptoBusy = true;
        let plainBytes = null;
        let pwdBytes = null;
        let derived = null;
        try {
            plainBytes = wordsToNormalizedUtf8Bytes(wordsArray);
            if (!plainBytes) throw new Error("Select 12 or 24 valid seed words.");

            derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            zeroize(derived.tweakedPriv32);

            const salt = webCrypto.getRandomValues(new Uint8Array(32));
            const iv = webCrypto.getRandomValues(new Uint8Array(12));
            pwdBytes = utf8Bytes(normPwd);
            const aadBytes = utf8Bytes(VAULT_AAD_LABEL);

            const baseKey = await webCrypto.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
            const aesKey = await webCrypto.subtle.deriveKey(
                { name: "PBKDF2", salt, iterations: PBKDF2_ROUNDS, hash: "SHA-256" },
                baseKey,
                { name: "AES-GCM", length: 256 },
                false,
                ["encrypt", "decrypt"]
            );
            const ctBytes = new Uint8Array(
                await webCrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadBytes }, aesKey, plainBytes)
            );

            lockSessionRamKey();
            SESSION_AES_KEY = aesKey;
            SESSION_VAULT_IV = new Uint8Array(iv);
            SESSION_VAULT_CT = new Uint8Array(ctBytes);
            SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
            setBruteForceGuard(0, 0);

            let persisted = false;
            if (persistToStorage) {
                const vaultObj = {
                    v: 1,
                    iterations: PBKDF2_ROUNDS,
                    salt: bytesToHex(salt),
                    iv: bytesToHex(iv),
                    ct: bytesToHex(ctBytes)
                };
                try {
                    if (navigator.storage && navigator.storage.persist) {
                        await navigator.storage.persist().catch(() => {});
                    }
                    const ser = JSON.stringify(vaultObj);
                    localStorage.setItem(VAULT_STORAGE_KEY, ser);
                    persisted = localStorage.getItem(VAULT_STORAGE_KEY) === ser;
                } catch (e) {
                    persisted = false;
                }
            } else {
                try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
            }

            return { account: derived.account, persisted };
        } finally {
            isCryptoBusy = false;
            zeroize(plainBytes, pwdBytes, derived && derived.tweakedPriv32);
        }
    }

    async function unlockStoredTaprootWallet(rawPassword) {
        assertWebCryptoReady();
        if (isCryptoBusy) throw new Error("Unlock already in progress...");
        const normPwd = String(rawPassword || "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password.");
        if (normPwd.length > 128) throw new Error("Password cannot exceed 128 characters.");

        const guard = getBruteForceGuard();
        const now = Date.now();
        if (now < guard.lockoutUntil) {
            const waitSec = Math.ceil((guard.lockoutUntil - now) / 1000);
            throw new Error(`Security cooldown active — wait ${waitSec}s before trying again.`);
        }

        let vaultObj = null;
        try {
            const raw = localStorage.getItem(VAULT_STORAGE_KEY);
            if (raw) vaultObj = JSON.parse(raw);
        } catch (e) {}
        if (!isValidVaultObject(vaultObj)) {
            try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
            throw new Error("Saved Pocket data is missing or corrupted — re-import your 12 seed words.");
        }

        await runFullSelfTest();
        isCryptoBusy = true;
        let salt = null, iv = null, ct = null, pwdBytes = null, plainBytes = null, derived = null;
        try {
            salt = hexToBytes(vaultObj.salt, 32);
            iv = hexToBytes(vaultObj.iv, 12);
            ct = hexToBytes(vaultObj.ct);
            pwdBytes = utf8Bytes(normPwd);
            const aadBytes = utf8Bytes(VAULT_AAD_LABEL);

            const baseKey = await webCrypto.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
            const aesKey = await webCrypto.subtle.deriveKey(
                { name: "PBKDF2", salt, iterations: Number(vaultObj.iterations), hash: "SHA-256" },
                baseKey,
                { name: "AES-GCM", length: 256 },
                false,
                ["decrypt"]
            );
            plainBytes = new Uint8Array(
                await webCrypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadBytes }, aesKey, ct)
            );

            derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            zeroize(derived.tweakedPriv32);

            lockSessionRamKey();
            setBruteForceGuard(0, 0);
            SESSION_AES_KEY = aesKey;
            SESSION_VAULT_IV = new Uint8Array(iv);
            SESSION_VAULT_CT = new Uint8Array(ct);
            SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
            return derived.account;
        } catch (err) {
            if (plainBytes === null) {
                const nextFailures = guard.failures + 1;
                const remaining = MAX_UNLOCK_FAILURES - nextFailures;
                if (remaining <= 0) {
                    wipeStoredVaultAndSession();
                    const wipeErr = new Error("5 wrong password tries reached — saved Pocket erased from this browser for your protection. Re-import using your 12 paper backup words.");
                    wipeErr.vaultWiped = true;
                    throw wipeErr;
                }
                const penaltyMs = nextFailures >= 2 ? Math.min(60000, Math.pow(2, nextFailures - 1) * 2000) : 0;
                setBruteForceGuard(nextFailures, Date.now() + penaltyMs);
                throw new Error(`Incorrect password (${remaining} ${remaining === 1 ? "try" : "tries"} left before saved Pocket erases from this browser).`);
            }
            throw err;
        } finally {
            isCryptoBusy = false;
            zeroize(salt, iv, ct, pwdBytes, plainBytes, derived && derived.tweakedPriv32);
        }
    }

    async function signTaprootDigestsBatch(digests32List, expectedAddress = "") {
        assertWebCryptoReady();
        if (!Array.isArray(digests32List) || digests32List.length === 0) {
            throw new Error("No digests provided for signing");
        }
        if (isCryptoBusy) throw new Error("Signing operation already in progress — wait a moment and retry.");
        if (!isSessionUnlocked()) {
            throw new Error("Pocket session is locked — unlock with your password first.");
        }

        isCryptoBusy = true;
        let plainBytes = null;
        let derived = null;
        try {
            plainBytes = new Uint8Array(
                await webCrypto.subtle.decrypt(
                    { name: "AES-GCM", iv: SESSION_VAULT_IV, additionalData: utf8Bytes(VAULT_AAD_LABEL) },
                    SESSION_AES_KEY,
                    SESSION_VAULT_CT
                )
            );
            derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            zeroize(plainBytes);

            const cleanExpected = String(expectedAddress || "").trim().toLowerCase();
            if (cleanExpected && derived.account.address !== cleanExpected) {
                throw new Error("Pocket address mismatch during signing — lock and re-open your Pocket.");
            }

            const sigs = [];
            for (const d32 of digests32List) {
                sigs.push(await signSchnorrBip340(d32, derived.tweakedPriv32));
            }
            return sigs;
        } finally {
            isCryptoBusy = false;
            zeroize(plainBytes, derived && derived.tweakedPriv32);
        }
    }

    // --- 7. MEMOIZED LAYER 1A CRYPTOGRAPHIC & URI SELF-TEST ---
    let keysSelfTestPassed = false;
    let keysSelfTestPromise = null;

    function registerCoreSelfTestHook(fn) {
        if (typeof fn === "function") coreSelfTestHook = fn;
    }

    async function runKeysSelfTest() {
        if (keysSelfTestPassed) return true;
        if (keysSelfTestPromise) return await keysSelfTestPromise;

        keysSelfTestPromise = (async () => {
            assertWebCryptoReady();
            await ensureNumsColdAddress();

            const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
            let vecMat = null;
            try {
                vecMat = await deriveBip86TaprootKeyMaterial(vecBytes);
                const expAddr = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
                if (vecMat.account.address !== expAddr) {
                    throw new Error("BIP-86 Taproot derivation vector self-test failed");
                }
                const msg32 = await sha256(utf8Bytes("nah_pay_v38_selftest"));
                const sig64 = await signSchnorrBip340(msg32, vecMat.tweakedPriv32);
                const pub32 = decodeP2trAddress(expAddr);
                if (!pub32 || !(await verifySchnorrBip340(msg32, pub32, sig64))) {
                    throw new Error("BIP-340 Schnorr verify self-test failed");
                }

                const encodedMemoUri = encodeNahPaymentUri({
                    recipientAddress: expAddr,
                    amountNah: 250000n,
                    stationUrl: "https://station.nahkahmotors.com",
                    memo: "Table 4 (Patio)!"
                });
                const multiLinkComment = `Read https://stacker.news/items/1622422 — [⚡ Zap [nah]](${encodeNahWebQrUrl(encodedMemoUri)}).`;
                const wrappedParens = `(https://pay.nahkahmotors.com/#nah:${expAddr}?amount=100&memo=Table(4))`;
                const bip21Sample = `bitcoin:${expAddr.toUpperCase()}?amount=0.01&label=Latte`;
                const coercedInfoUrl = coerceStationInputUrl("https://station.nahkahmotors.com/station/v1/info", true);

                const decMd = decodeNahPaymentUri(multiLinkComment, "https://station.nahkahmotors.com", true);
                const decPar = decodeNahPaymentUri(wrappedParens, "https://station.nahkahmotors.com", true);
                const decBip21 = decodeNahPaymentUri(bip21Sample, "https://station.nahkahmotors.com", true);
                if (
                    coercedInfoUrl !== "https://station.nahkahmotors.com" ||
                    encodedMemoUri.includes("(") ||
                    encodedMemoUri.includes(")") ||
                    decMd.recipient_address !== expAddr ||
                    decMd.amount_nah_big !== 250000n ||
                    decMd.memo !== "Table 4 (Patio)!" ||
                    !decMd.is_local_station ||
                    decPar.amount_nah_big !== 100n ||
                    decPar.memo !== "Table(4)" ||
                    decBip21.amount_nah_big !== 0n ||
                    decBip21.memo !== "Latte" ||
                    parseStrictNahAmount("0000000000000250") !== 250n
                ) {
                    throw new Error("Payment URI, multi-link comment & parenthesized memo self-test failed");
                }
            } finally {
                zeroize(vecBytes, vecMat && vecMat.tweakedPriv32);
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

    async function runFullSelfTest() {
        await runKeysSelfTest();
        if (typeof coreSelfTestHook === "function") {
            await coreSelfTestHook();
        }
        return true;
    }

    const keysApi = {
        PROTOCOL_TAG_V,
        NAH_RUNE_BLOCK,
        NAH_RUNE_TX,
        MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY,
        U128_MAX,
        U64_MAX,
        U32_MAX,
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
        utf8Bytes,
        escapeHtml,
        truncateUtf8Str,
        formatReceiptMatchCode,
        isHexStr,
        hexToBytes,
        bytesToHex,
        bytesToBigInt,
        bigIntTo32Bytes,
        concatBytes,
        writeU32LE,
        writeU64LE,
        writeU64BE,
        zeroize,
        cmpBigAsc,
        cmpBigDesc,
        preferNonZeroVoutDesc,
        parseNonNegBigInt,
        parseStrictNahAmount,
        toJsonSafeInt,
        formatNahInt,
        parseOutpointString,
        markSessionOutpointsSpent,
        isSessionOutpointSpent,
        fetchApiJson,
        postApiJson,
        sha256,
        sha256d,
        taggedHash,
        pointMulG,
        encodeBech32mP2tr,
        decodeP2trAddress,
        isValidP2trAddress,
        p2trAddressToSpk,
        signSchnorrBip340,
        verifySchnorrBip340,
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
        signTaprootDigestsBatch,
        isSessionUnlocked,
        lockSessionRamKey,
        wipeStoredVaultAndSession,
        refreshSessionTimeout,
        registerCoreSelfTestHook,
        runKeysSelfTest,
        runFullSelfTest
    };

    Object.freeze(keysApi);
    window.NahPayKeys = keysApi;
})();
