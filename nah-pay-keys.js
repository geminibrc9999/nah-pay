// ============================================================================
// NAH-PAY-KEYS.JS (v3.9): LAYER 1A CRYPTOGRAPHY, URL SSRF GUARD & VAULT ENCLAVE
// Design Philosophy: Zero Dependencies • Zero-String RAM • Strict 1-Way DAG
// Standards: secp256k1 (64-Window), BIP-39 (SHA-256 Pinned), BIP-32, BIP-86,
//            BIP-340 (Self-Verified Hedged Schnorr), Bech32m, 600k AES-256-GCM
// Load Order: nah-pay-keys.js (1A) -> core (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const webCrypto = window.crypto;

    function assertWebCryptoReady() {
        if (!webCrypto || !webCrypto.subtle || typeof webCrypto.getRandomValues !== "function") {
            throw new Error("Secure HTTPS context required: browser WebCrypto API is unavailable.");
        }
    }

    // --- 1. IMMUTABLE PROTOCOL, TIMECHAIN & VAULT CONSTANTS (PARITY WITH nah_back v8.0) ---
    const PROTOCOL_TAG_V = "v80";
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
    const MIN_WITHDRAW_FEE_SATS = 30;
    const MAX_SAFE_MINER_FEE_SATS = 50000n;

    const MIN_RELAY_FEERATE_SAT_VB = 0.1;
    const MAX_FEERATE_SAT_VB = 500;
    const MIN_L1_CONFIRMATIONS = 3;
    const MAX_VAULT_MEMPOOL_DEPTH = 4;
    const MAX_DEPOSIT_PACKETS_PER_TX = 12;
    const HTTP_CEREMONY_TIMEOUT_MS = 22000;

    const MEMPOOL_REST_API = "https://mempool.space/api";
    const NAH_INDEXER_API = "https://api.nahkahmotors.com/api/v1";

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";
    const WORDLIST_STORAGE_KEY = "nah_bip39_verified_wordlist_v1";
    const VAULT_STORAGE_KEY = "nah_pay_taproot_aes_vault_v1";
    const GUARD_STORAGE_KEY = "nah_pay_unlock_guard_v1";
    const PBKDF2_ROUNDS = 600000;
    const VAULT_AAD_LABEL = "NAH-PAY-TAPROOT-VAULT-V1-PBKDF2-600000";
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;
    const NUMS_DOMAIN_TAG = "nah/nums/v8";

    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;
    const ALLOWED_URI_KEYS = new Set(["amount", "station", "rail", "memo"]);

    const SESSION_SPENT_OUTPOINTS = new Set();
    const TAG_HASH_CACHE = new Map();

    let coreSelfTestHook = null;

    // --- 2. SANITIZERS, BYTE / BIGINT CODECS & FORMATTERS ---
    const textEnc = new TextEncoder();

    function utf8Bytes(str) {
        return textEnc.encode(String(str ?? ""));
    }

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function truncateUtf8Str(rawStr, maxChars = 60) {
        const cleaned = String(rawStr ?? "")
            .replace(/[\u0000-\u001F\u007F]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        const chars = Array.from(cleaned);
        return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join("").trim();
    }

    function isHexStr(val, expectedHexLen = null) {
        if (typeof val !== "string") return false;
        const s = val.trim();
        if (!s || (s.length & 1) !== 0) return false;
        if (expectedHexLen !== null && s.length !== expectedHexLen) return false;
        return /^[0-9a-f]+$/i.test(s);
    }

    function hexToBytes(hexStr, expectedByteLen = null) {
        const clean = String(hexStr ?? "").trim();
        const expHex = expectedByteLen !== null ? expectedByteLen * 2 : null;
        if (!isHexStr(clean, expHex)) {
            throw new Error(expectedByteLen ? `Expected ${expectedByteLen}-byte hex value` : "Invalid hexadecimal string");
        }
        const out = new Uint8Array(clean.length >> 1);
        for (let i = 0; i < out.length; i++) {
            out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    function bytesToHex(bytes) {
        let out = "";
        for (let i = 0; i < bytes.length; i++) {
            out += bytes[i].toString(16).padStart(2, "0");
        }
        return out;
    }

    function concatBytes(...arrays) {
        let total = 0;
        for (const a of arrays) total += a.length;
        const out = new Uint8Array(total);
        let pos = 0;
        for (const a of arrays) {
            out.set(a, pos);
            pos += a.length;
        }
        return out;
    }

    function zeroize(...buffers) {
        for (const b of buffers) {
            if (b && typeof b.fill === "function") b.fill(0);
        }
    }

    function bytesToBigInt(bytes) {
        if (!bytes || bytes.length === 0) return 0n;
        return BigInt("0x" + bytesToHex(bytes));
    }

    function bigIntTo32Bytes(num) {
        const hex = mod(num, 1n << 256n).toString(16).padStart(64, "0");
        return hexToBytes(hex, 32);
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
        dv.setUint32(0, Number(v & 0xFFFFFFFFn) >>> 0, true);
        dv.setUint32(4, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, true);
        return b;
    }

    function writeU64BE(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const v = BigInt(valBig);
        dv.setUint32(0, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, false);
        dv.setUint32(4, Number(v & 0xFFFFFFFFn) >>> 0, false);
        return b;
    }

    function parseNonNegBigInt(val, maxBig = null) {
        if (val === null || val === undefined || typeof val === "boolean") return null;
        let out = null;
        if (typeof val === "bigint") {
            out = val;
        } else if (typeof val === "number") {
            if (!Number.isSafeInteger(val) || val < 0) return null;
            out = BigInt(val);
        } else if (typeof val === "string") {
            const s = val.trim();
            if (!/^\d+$/.test(s)) return null;
            out = BigInt(s);
        } else {
            return null;
        }
        if (out < 0n) return null;
        if (maxBig !== null && out > BigInt(maxBig)) return null;
        return out;
    }

    function parseStrictNahAmount(rawInput) {
        if (typeof rawInput === "bigint") {
            return (rawInput > 0n && rawInput <= MAX_NAH_SUPPLY) ? rawInput : null;
        }
        const cleaned = String(rawInput ?? "").replace(/[\s,_]/g, "");
        if (!/^\d+$/.test(cleaned) || cleaned.length > 14) return null;
        const val = BigInt(cleaned);
        return (val > 0n && val <= MAX_NAH_SUPPLY) ? val : null;
    }

    function toJsonSafeInt(bigVal) {
        const b = BigInt(bigVal);
        if (b < 0n || b > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Integer exceeds safe JSON number bounds");
        }
        return Number(b);
    }

    function formatNahInt(val) {
        const b = parseNonNegBigInt(val) ?? 0n;
        return b === 1n ? "1 nah" : `${b.toLocaleString("en-US")} nahs`;
    }

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId ?? "").trim().toUpperCase();
        if (!/^[0-9A-F]{16,64}$/.test(clean)) return "#RECEIPT";
        return `#${clean.slice(0, 3)}-${clean.slice(-3)}`;
    }

    function parseOutpointString(rawOp) {
        const s = String(rawOp ?? "").trim();
        const parts = s.split(":");
        if (parts.length !== 2) return null;
        const txid = parts[0].trim().toLowerCase();
        if (!isHexStr(txid, 64) || !/^\d+$/.test(parts[1].trim())) return null;
        const vout = Number(parts[1].trim());
        if (!Number.isInteger(vout) || vout < 0 || vout > 65535) return null;
        return { txid, vout, outpoint: `${txid}:${vout}` };
    }

    function cmpBigAsc(a, b) {
        const ba = BigInt(a), bb = BigInt(b);
        return ba < bb ? -1 : (ba > bb ? 1 : 0);
    }

    function cmpBigDesc(a, b) {
        return cmpBigAsc(b, a);
    }

    function preferNonZeroVoutDesc(coinA, coinB) {
        return (coinB.vout > 0 ? 1 : 0) - (coinA.vout > 0 ? 1 : 0);
    }

    function isSessionOutpointSpent(outpoint) {
        return SESSION_SPENT_OUTPOINTS.has(String(outpoint || "").trim().toLowerCase());
    }

    function markSessionOutpointsSpent(outpointsArr) {
        for (const op of (outpointsArr || [])) {
            const p = parseOutpointString(op);
            if (p) SESSION_SPENT_OUTPOINTS.add(p.outpoint);
        }
    }

    // --- 3. WEBCRYPTO HASHING & CONSTANT-STEP 64-WINDOW SECP256K1 / BIP-340 SCHNORR ---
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
        let prefix = TAG_HASH_CACHE.get(tag);
        if (!prefix) {
            const th = await sha256(utf8Bytes(tag));
            prefix = concatBytes(th, th);
            TAG_HASH_CACHE.set(tag, prefix);
        }
        return await sha256(concatBytes(prefix, ...chunks));
    }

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
        if (u1 === u2) {
            return s1 === s2 ? jacDouble(p1) : null;
        }
        const h = mod(u2 - u1);
        const i = (4n * h * h) % P;
        const j = (h * i) % P;
        const r = mod(2n * (s2 - s1));
        const v = (u1 * i) % P;
        const x3 = mod(r * r - j - 2n * v);
        const y3 = mod(r * (v - x3) - 2n * s1 * j);
        const z3 = mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
        return [x3, y3, z3];
    }

    function toAffine(pt) {
        if (!pt || pt[2] === 0n) return null;
        const zInv = modPow(pt[2], P - 2n, P);
        const z2 = (zInv * zInv) % P;
        return [(pt[0] * z2) % P, (pt[1] * z2 * zInv) % P];
    }

    let G_WINDOWS = null;
    function getGWindows() {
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
            for (let s = 0; s < 4; s++) base = jacDouble(base);
        }
        G_WINDOWS = windows;
        return windows;
    }

    function gMulAffine(scalar) {
        let k = mod(scalar, N);
        if (k === 0n) return null;
        const wins = getGWindows();
        let acc = null;
        let dummy = wins[0][1];
        for (let w = 0; w < 64; w++) {
            const nib = Number(k & 0xfn);
            if (nib !== 0) acc = jacAdd(acc, wins[w][nib]);
            else dummy = jacAdd(dummy, wins[w][1]);
            k >>= 4n;
        }
        if (!dummy) return null;
        return toAffine(acc);
    }

    function pointMulJac(ax, ay, scalar) {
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

    function liftX(xBytes32) {
        if (!(xBytes32 instanceof Uint8Array) || xBytes32.length !== 32) return null;
        const x = bytesToBigInt(xBytes32);
        if (x >= P) return null;
        const c = mod(modPow(x, 3n, P) + 7n, P);
        const y = modPow(c, (P + 1n) >> 2n, P);
        if (mod(y * y, P) !== c) return null;
        return [x, (y & 1n) === 0n ? y : (P - y)];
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
        const rBytes = sig64.subarray(0, 32);
        const r = bytesToBigInt(rBytes);
        const s = bytesToBigInt(sig64.subarray(32, 64));
        if (r >= P || s >= N) return false;

        const eHash = await taggedHash("BIP0340/challenge", rBytes, pubkey32, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const sG = s === 0n ? null : (() => {
            const af = gMulAffine(s);
            return af ? [af[0], af[1], 1n] : null;
        })();
        const negEP = pointMulJac(pPt[0], P - pPt[1], e);
        const rPt = toAffine(jacAdd(sG, negEP));
        return Boolean(rPt && (rPt[1] & 1n) === 0n && rPt[0] === r);
    }

    async function signSchnorrBip340(msg32, priv32) {
        assertWebCryptoReady();
        const d0 = bytesToBigInt(priv32);
        if (d0 === 0n || d0 >= N) throw new Error("Invalid Schnorr private scalar");
        const pt = gMulAffine(d0);
        const d = (pt[1] & 1n) === 0n ? d0 : (N - d0);
        const pBytes = bigIntTo32Bytes(pt[0]);

        const aux = webCrypto.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(d);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];

        const randHash = await taggedHash("BIP0340/nonce", tXor, pBytes, msg32);
        zeroize(aux, tHash, dBytes, tXor);

        const k0 = mod(bytesToBigInt(randHash), N);
        if (k0 === 0n) throw new Error("Invalid zero BIP-340 nonce");
        const rPt = gMulAffine(k0);
        const k = (rPt[1] & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rPt[0]);

        const eHash = await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const sig64 = concatBytes(rBytes, bigIntTo32Bytes(mod(k + e * d, N)));

        if (!(await verifySchnorrBip340(msg32, pBytes, sig64))) {
            throw new Error("Hardware fault detected: Schnorr self-verification failed");
        }
        return sig64;
    }

    // --- 4. BECH32M TAPROOT (bc1p) CODEC & NUMS PLACEHOLDER ADDRESS ---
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

    function hrpExpand(hrp) {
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
            const val = data[p];
            if (val < 0 || (val >> fromBits) !== 0) return null;
            acc = (acc << fromBits) | val;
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
        if (!liftX(xonlyPk32)) throw new Error("Invalid Taproot x-only public key");
        const words = [1, ...convertBits(xonlyPk32, 8, 5, true)];
        const modVal = bech32Polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
        const chk = [];
        for (let p = 0; p < 6; p++) chk.push((modVal >> (5 * (5 - p))) & 31);
        return hrp + "1" + [...words, ...chk].map(d => BECH32_CHARSET[d]).join("");
    }

    function decodeP2trAddress(addr, expectedHrp = "bc") {
        if (typeof addr !== "string") return null;
        const s = addr.trim();
        if (s.length < 14 || s.length > 90 || !/^[\x21-\x7E]+$/.test(s)) return null;
        if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
        const low = s.toLowerCase();
        const pos = low.lastIndexOf("1");
        if (pos < 1 || (pos + 7) > low.length || low.slice(0, pos) !== expectedHrp) return null;

        const data = [];
        for (let i = pos + 1; i < low.length; i++) {
            const idx = BECH32_CHARSET.indexOf(low[i]);
            if (idx === -1) return null;
            data.push(idx);
        }
        if (bech32Polymod([...hrpExpand(expectedHrp), ...data]) !== BECH32M_CONST) return null;
        const words = data.slice(0, -6);
        if (!words.length || words[0] !== 1) return null;
        const prog = convertBits(words.slice(1), 5, 8, false);
        if (!prog || prog.length !== 32) return null;
        const pk32 = new Uint8Array(prog);
        return liftX(pk32) ? pk32 : null;
    }

    function isValidP2trAddress(addr) {
        return decodeP2trAddress(addr) !== null;
    }

    function p2trAddressToSpk(addr) {
        const pk32 = decodeP2trAddress(addr);
        if (!pk32) throw new Error("Invalid Taproot (bc1p...) Bitcoin address");
        return concatBytes(new Uint8Array([0x51, 0x20]), pk32);
    }

    let defaultNumsColdAddress = "";
    let defaultNumsColdSpkHex = "";

    async function ensureNumsColdAddress() {
        if (defaultNumsColdAddress && defaultNumsColdSpkHex) return defaultNumsColdAddress;
        for (let ctr = 0; ctr < 256; ctr++) {
            const cand = await taggedHash(NUMS_DOMAIN_TAG, utf8Bytes(`NAH_STATION_DEFAULT_COLD_WALLET|${ctr}`));
            if (liftX(cand)) {
                defaultNumsColdAddress = encodeBech32mP2tr(cand, "bc");
                defaultNumsColdSpkHex = "5120" + bytesToHex(cand);
                return defaultNumsColdAddress;
            }
        }
        throw new Error("Failed to derive NUMS placeholder address");
    }

    function getDefaultNumsColdSpkHex() {
        return defaultNumsColdSpkHex;
    }

    function getForbiddenRecipientReason(addr, stationInfoObj = null) {
        const clean = String(addr ?? "").trim().toLowerCase();
        if (!clean) return "";
        if (defaultNumsColdAddress && clean === defaultNumsColdAddress) {
            return "the unspendable protocol placeholder address";
        }
        if (stationInfoObj && typeof stationInfoObj === "object") {
            const vAddr = String(stationInfoObj.vault_address || "").trim().toLowerCase();
            const sAddr = String(stationInfoObj.station_address || "").trim().toLowerCase();
            if (vAddr && clean === vAddr) {
                return "the Station's internal Hot Vault address (use 📥 TOP UP instead)";
            }
            if (sAddr && clean === sAddr) {
                return "the Station's internal signing key address";
            }
        }
        return "";
    }

    function explainInvalidRecipientAddress(rawAddr, stationInfoObj = null) {
        const s = String(rawAddr ?? "").trim();
        if (!s) return "Enter a valid Taproot (bc1p...) Bitcoin address.";
        const low = s.toLowerCase();
        if (low.startsWith("bc1q") || /^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(s)) {
            return "Station Pockets use Taproot (bc1p...) addresses — paste a bc1p... address (or send to bc1q... directly from Cool Wallet at nahkahmotors.com).";
        }
        if (!isValidP2trAddress(s)) {
            return "Invalid Taproot (bc1p...) address or Bech32m checksum mismatch — check every character.";
        }
        const forbidden = getForbiddenRecipientReason(low, stationInfoObj);
        if (forbidden) {
            return `Recipient cannot be ${forbidden}.`;
        }
        return "";
    }

    // --- 5. STATION URL SSRF / IPv6-TUNNEL GUARD, URL BINDING & #nah: URI CODEC ---
    function isPrivateOrRestrictedIpv4(host) {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
        if (!m) return false;
        const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
        if (a > 255 || b > 255 || c > 255 || d > 255) return true;
        if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168)) return true;
        if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
        if (a === 203 && b === 0 && c === 113) return true;
        return false;
    }

    function isLoopbackHost(rawHost) {
        const h = String(rawHost ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (h === "localhost" || h === "::1") return true;
        return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
    }

    function isRestrictedIpv6Literal(rawHost) {
        const h = String(rawHost ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (!h.includes(":")) return false;
        if (h === "::" || h === "::1" || h.startsWith("::ffff:")) return true;
        if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
        if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
        if (/^ff[0-9a-f]{2}:/.test(h)) return true;
        if (h.startsWith("64:ff9b:")) return true;
        if (h.startsWith("2002:")) return true;
        if (h.startsWith("2001:0:") || h.startsWith("2001:0000:") || h.startsWith("2001::")) return true;
        if (h.startsWith("2001:db8:") || h.startsWith("2001:0db8:")) return true;
        if (/^0?100::/.test(h)) return true;
        return false;
    }

    function normalizeStationUrl(rawUrl, allowLoopbackHttp = false) {
        const clean = String(rawUrl ?? "").trim().replace(/\/+$/, "");
        if (!clean || clean.length > 160 || /[^\x21-\x7E]/.test(clean)) {
            throw new Error("Enter a valid Station HTTPS URL (e.g. https://station.nahkahmotors.com).");
        }
        let u;
        try {
            u = new URL(clean);
        } catch (e) {
            throw new Error("Invalid Station URL format.");
        }
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && scheme !== "http:") {
            throw new Error("Station URL must start with https://.");
        }
        if (u.username || u.password || u.search || u.hash) {
            throw new Error("Station URL cannot contain login credentials, ?query, or #hash.");
        }
        const rawHost = u.hostname.toLowerCase();
        const bareHost = rawHost.replace(/^\[|\]$/g, "");
        if (!bareHost || bareHost.startsWith(".") || bareHost.endsWith(".") || bareHost.includes("..") || bareHost.includes("%")) {
            throw new Error("Invalid Station hostname.");
        }

        const isLoop = isLoopbackHost(bareHost);
        if (isLoop) {
            if (!allowLoopbackHttp) throw new Error("Localhost Station URLs are disabled.");
        } else {
            if (scheme !== "https:") throw new Error("Public Station URLs must use https://.");
            if (isPrivateOrRestrictedIpv4(bareHost) || isRestrictedIpv6Literal(bareHost)) {
                throw new Error("Station URL cannot target a private, loopback, or restricted IP address.");
            }
            if (!bareHost.includes(":")) {
                if (/^\d+$/.test(bareHost) || !bareHost.includes(".")) {
                    throw new Error("Public Station URL must use a valid domain name.");
                }
            }
        }

        let cleanPath = (u.pathname || "").replace(/\/+$/, "");
        if (cleanPath.split("/").includes("..")) {
            throw new Error("Invalid Station URL path.");
        }
        if (cleanPath.endsWith("/station/v1")) {
            cleanPath = cleanPath.slice(0, -11);
        }
        const portNum = u.port ? Number(u.port) : 0;
        if (u.port && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
            throw new Error("Invalid Station URL port.");
        }
        const defPort = scheme === "https:" ? 443 : 80;
        const portPart = (portNum && portNum !== defPort) ? `:${portNum}` : "";
        const hostOut = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
        return `${scheme}//${hostOut}${portPart}${cleanPath}`;
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = false) {
        const s = String(rawUrl ?? "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function coerceStationInputUrl(rawInput, allowLoopbackHttp = true) {
        let s = String(rawInput ?? "").trim();
        if (!s) throw new Error("Enter a Station HTTPS URL.");
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
            const hostHead = s.split(/[/:?#]/)[0].toLowerCase();
            const isLocal = hostHead === "localhost" || hostHead.startsWith("127.") || hostHead === "[::1]";
            s = `${isLocal ? "http" : "https"}://${s}`;
        }
        return normalizeStationUrl(s, allowLoopbackHttp);
    }

    function isLoopbackStationUrl(rawUrl) {
        try {
            const u = new URL(String(rawUrl ?? "").trim());
            return isLoopbackHost(u.hostname);
        } catch (e) {
            return false;
        }
    }

    function inspectStationUrlBinding(connectedNormUrl, reportedPublicUrl) {
        let conn;
        try {
            conn = normalizeStationUrl(connectedNormUrl, true);
        } catch (err) {
            return { ok: false, bindUrl: "", privateUnbound: false, reason: err.message };
        }
        const rawRep = String(reportedPublicUrl ?? "").trim();
        if (!rawRep) {
            return { ok: true, bindUrl: "", privateUnbound: true, reason: "Private/unbound Station URL" };
        }
        let rep;
        try {
            rep = normalizeStationUrl(rawRep, true);
        } catch (e) {
            return { ok: false, bindUrl: "", privateUnbound: false, reason: "Station reported an invalid public_url." };
        }
        if (rep !== conn) {
            return {
                ok: false,
                bindUrl: rep,
                privateUnbound: false,
                reason: `Connected URL (${conn}) does not match Station's signed public_url (${rep})`
            };
        }
        return { ok: true, bindUrl: rep, privateUnbound: false, reason: "Verified" };
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0n, stationUrl = "", rail = "", memo = "" }) {
        const cleanR = String(recipientAddress ?? "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanR)) {
            throw new Error("Recipient must be a valid bc1p Bitcoin address.");
        }
        const params = [];
        const amtBig = parseNonNegBigInt(amountNah, MAX_NAH_SUPPLY) ?? 0n;
        if (amtBig > 0n) params.push(`amount=${amtBig.toString()}`);
        const normSt = normalizeOptionalStationUrl(stationUrl, true);
        if (normSt) params.push(`station=${encodeURIComponent(normSt)}`);
        const cleanRail = String(rail ?? "").trim().toUpperCase();
        if (cleanRail) params.push(`rail=${encodeURIComponent(cleanRail)}`);
        const cleanMemo = truncateUtf8Str(memo, 60);
        if (cleanMemo) params.push(`memo=${encodeURIComponent(cleanMemo)}`);
        return `nah:${cleanR}${params.length ? "?" + params.join("&") : ""}`;
    }

    function encodeNahWebQrUrl(rawNahUri) {
        const cleanNah = String(rawNahUri ?? "").trim();
        const base = (typeof window !== "undefined" && window.location && /^https?:$/i.test(window.location.protocol))
            ? `${window.location.origin}${window.location.pathname || "/"}`
            : "https://pay.nahkahmotors.com/";
        return `${base}#${cleanNah}`;
    }

    function unwrapNahPaymentInput(rawInput) {
        let s = String(rawInput ?? "").trim();
        if (!s) return "";
        if (s.startsWith("#")) s = s.slice(1).trim();

        if (/^https?:\/\//i.test(s)) {
            try {
                const u = new URL(s);
                if (u.hash && u.hash.length > 1) {
                    s = u.hash.slice(1).trim();
                } else {
                    for (const k of ["uri", "qr", "nah"]) {
                        if (u.searchParams.has(k)) {
                            s = String(u.searchParams.get(k) || "").trim();
                            break;
                        }
                    }
                }
            } catch (e) {}
        }

        if (/^(?:nah|bitcoin)%3a/i.test(s)) {
            try { s = decodeURIComponent(s).trim(); } catch (e) {}
        }
        return s;
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const s = unwrapNahPaymentInput(rawInput);
        if (!s || s.length > 1024) {
            throw new Error("Invalid or empty nah payment link.");
        }

        let body = s;
        let isBitcoinScheme = false;
        if (/^nah:/i.test(body)) {
            body = body.slice(4).replace(/^\/+/, "");
        } else if (/^bitcoin:/i.test(body)) {
            body = body.slice(8).replace(/^\/+/, "");
            isBitcoinScheme = true;
        } else if (!/^(?:bc1|tb1|bcrt1|[13])/i.test(body)) {
            throw new Error("Payment link must contain a nah:bc1p... URI or bc1p... Taproot address.");
        }

        const qIdx = body.indexOf("?");
        const rawAddrPart = qIdx >= 0 ? body.slice(0, qIdx) : body;
        const qsPart = qIdx >= 0 ? body.slice(qIdx + 1) : "";

        let unquotedAddr = rawAddrPart;
        try { unquotedAddr = decodeURIComponent(rawAddrPart).trim(); } catch (e) {}
        const addrErr = explainInvalidRecipientAddress(unquotedAddr, null);
        if (addrErr) throw new Error(addrErr);
        const cleanR = unquotedAddr.toLowerCase();

        let amtBig = 0n;
        let stUrl = "";
        let prefRail = "";
        let memo = "";

        if (qsPart) {
            const sp = new URLSearchParams(qsPart);
            const seen = new Set();
            let pairCount = 0;
            for (const [rawK, rawV] of sp.entries()) {
                pairCount++;
                if (pairCount > 8) throw new Error("Payment link has too many query parameters.");
                const kl = rawK.trim().toLowerCase();
                const vs = rawV.trim();
                if (isBitcoinScheme && !ALLOWED_URI_KEYS.has(kl)) {
                    if (kl === "label" || kl === "message") {
                        if (!memo && vs) memo = truncateUtf8Str(vs, 60);
                    }
                    continue;
                }
                if (!ALLOWED_URI_KEYS.has(kl)) {
                    throw new Error(`Unsupported payment link option "${kl}".`);
                }
                if (seen.has(kl)) {
                    throw new Error(`Duplicate payment link option "${kl}".`);
                }
                seen.add(kl);

                if (kl === "amount" && !isBitcoinScheme) {
                    const parsedAmt = parseStrictNahAmount(vs);
                    if (!parsedAmt) throw new Error("Payment link amount must be a valid whole-number nah amount.");
                    amtBig = parsedAmt;
                } else if (kl === "station") {
                    stUrl = normalizeOptionalStationUrl(vs, allowLoopbackHttp);
                } else if (kl === "rail") {
                    prefRail = truncateUtf8Str(vs, 32).toUpperCase();
                } else if (kl === "memo") {
                    memo = truncateUtf8Str(vs, 60);
                }
            }
        }

        const locNorm = normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp);
        const isLocal = Boolean(!stUrl || (locNorm && stUrl === locNorm));
        const canonicalUri = encodeNahPaymentUri({
            recipientAddress: cleanR,
            amountNah: amtBig,
            stationUrl: stUrl,
            rail: prefRail,
            memo
        });

        return {
            recipient_address: cleanR,
            amount_nah_big: amtBig,
            amount_nah: toJsonSafeInt(amtBig),
            station_url: stUrl,
            preferred_rail: prefRail,
            memo,
            is_local_station: isLocal,
            nah_uri: canonicalUri
        };
    }

    function tryParseNahInput(rawVal, localStationUrl = "", throwOnBadUri = true) {
        const s = String(rawVal ?? "").trim();
        if (!s) {
            return { isUri: false, rawAddress: "", address: "", decoded: null };
        }
        const looksLikeUri = /^(?:#|https?:\/\/|nah:|bitcoin:|(?:nah|bitcoin)%3a)/i.test(s) || s.includes("?") || s.includes("#");
        if (looksLikeUri) {
            try {
                const dec = decodeNahPaymentUri(s, localStationUrl, true);
                return {
                    isUri: true,
                    rawAddress: dec.recipient_address,
                    address: dec.recipient_address,
                    decoded: dec
                };
            } catch (err) {
                if (throwOnBadUri) throw err;
                return { isUri: false, rawAddress: s, address: s.toLowerCase(), decoded: null };
            }
        }
        return { isUri: false, rawAddress: s, address: s.toLowerCase(), decoded: null };
    }

    // --- 6. TIMEOUT-BOUNDED HTTP JSON / TEXT TRANSPORT ---
    async function fetchApiJson(url, options = {}, timeoutMs = 10000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(1500, Number(timeoutMs) || 10000));
        try {
            const res = await fetch(url, {
                cache: "no-store",
                ...options,
                signal: ctrl.signal
            });
            const rawTxt = await res.text();
            const trimmed = rawTxt.trim();
            const ct = String(res.headers.get("content-type") || "").toLowerCase();
            const isJsonPayload = ct.includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[");

            let parsed = trimmed;
            if (isJsonPayload && trimmed) {
                try {
                    parsed = JSON.parse(trimmed);
                } catch (parseErr) {
                    if (res.ok) throw new Error("Received malformed JSON from server.");
                }
            }

            if (!res.ok) {
                const errMsg = (parsed && typeof parsed === "object" && parsed.error)
                    ? String(parsed.error)
                    : (trimmed ? trimmed.slice(0, 140) : `HTTP ${res.status}`);
                const httpErr = new Error(errMsg);
                httpErr.status = res.status;
                httpErr.isClientReject = (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429);
                throw httpErr;
            }
            return parsed;
        } catch (err) {
            if (err && err.name === "AbortError") {
                throw new Error("Network request timed out — check your connection and retry.");
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    async function postApiJson(url, payloadObj, timeoutMs = 12000) {
        return await fetchApiJson(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Accept": "application/json"
            },
            body: JSON.stringify(payloadObj || {})
        }, timeoutMs);
    }

    // --- 7. SHA-256 PINNED BIP-39 DICTIONARY, BIP-86 TAPROOT HD & 600K AES-256-GCM VAULT ---
    let WORDLIST = null;
    let wordlistPromise = null;
    let offlineWordlistReady = false;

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
            let cachedTxt = "";
            try { cachedTxt = localStorage.getItem(WORDLIST_STORAGE_KEY) || ""; } catch (e) {}
            if (cachedTxt) {
                const norm = cachedTxt.replace(/\r\n/g, "\n").trim() + "\n";
                if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                    WORDLIST = Object.freeze(norm.trim().split("\n"));
                    offlineWordlistReady = true;
                    return WORDLIST;
                }
            }

            for (const url of WORDLIST_MIRRORS) {
                try {
                    const txt = await fetchApiJson(url, {}, 8000);
                    if (typeof txt !== "string" || !txt) continue;
                    const norm = txt.replace(/\r\n/g, "\n").trim() + "\n";
                    if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                        try { localStorage.setItem(WORDLIST_STORAGE_KEY, norm); } catch (e) {}
                        WORDLIST = Object.freeze(norm.trim().split("\n"));
                        offlineWordlistReady = true;
                        return WORDLIST;
                    }
                } catch (e) {}
            }
            throw new Error("Could not load official BIP-39 dictionary — connect to Wi-Fi/5G once first.");
        })();

        try {
            return await wordlistPromise;
        } finally {
            wordlistPromise = null;
        }
    }

    function isOfflineReady() {
        return Boolean(offlineWordlistReady && Array.isArray(WORDLIST) && WORDLIST.length === 2048);
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isOfflineReady()) return [];
        const clean = String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return [];
        const out = [];
        for (let i = 0; i < 2048; i++) {
            if (WORDLIST[i].startsWith(clean)) {
                out.push(WORDLIST[i]);
                if (out.length >= maxResults) break;
            }
        }
        return out;
    }

    function getValidNextBip39Letters(rawPrefix) {
        if (!isOfflineReady()) return "abcdefghijklmnopqrstuvwxyz".split("");
        const clean = String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return "abcdefghijklmnopqrstuvwxyz".split("");
        const nextSet = new Set();
        const pLen = clean.length;
        for (let i = 0; i < 2048; i++) {
            const w = WORDLIST[i];
            if (w.length > pLen && w.startsWith(clean)) nextSet.add(w[pLen]);
        }
        return Array.from(nextSet);
    }

    function sanitizeSeedWords(wordsOrPhrase) {
        const raw = Array.isArray(wordsOrPhrase) ? wordsOrPhrase.join(" ") : String(wordsOrPhrase ?? "");
        return raw
            .normalize("NFKD")
            .toLowerCase()
            .replace(/[^a-z\s]/g, " ")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
    }

    async function validateMnemonic(wordsOrPhrase) {
        const words = await ensureWordlistReady();
        const list = sanitizeSeedWords(wordsOrPhrase);
        if (list.length !== 12 && list.length !== 24) return false;
        let bits = "";
        for (const w of list) {
            const idx = words.indexOf(w);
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
        const [x, y] = gMulAffine(bytesToBigInt(privBytes));
        return concatBytes(new Uint8Array([(y & 1n) ? 0x03 : 0x02]), bigIntTo32Bytes(x));
    }

    async function deriveChild(priv, chainCode, index) {
        const idxBuf = new Uint8Array(4);
        new DataView(idxBuf.buffer).setUint32(0, index >>> 0, false);
        const data = (index >= 0x80000000)
            ? concatBytes(new Uint8Array([0x00]), priv, idxBuf)
            : concatBytes(compressedPubkey(priv), idxBuf);
        const I = await hmacSha512(chainCode, data);
        zeroize(data);
        const IL = bytesToBigInt(I.subarray(0, 32));
        if (IL >= N) throw new Error("Invalid BIP-32 child scalar >= N");
        const childScalar = mod(IL + bytesToBigInt(priv), N);
        if (childScalar === 0n) throw new Error("Invalid zero BIP-32 child scalar");
        const outPriv = bigIntTo32Bytes(childScalar);
        const outChain = new Uint8Array(I.subarray(32, 64));
        zeroize(I);
        return { priv: outPriv, chainCode: outChain };
    }

    async function deriveBip86TaprootKeyMaterial(utf8PhraseBytes) {
        const H = 0x80000000;
        const seed = await mnemonicBytesToSeed(utf8PhraseBytes);
        let node = null;
        let privTap = null;
        try {
            const rootI = await hmacSha512(utf8Bytes("Bitcoin seed"), seed);
            node = { priv: new Uint8Array(rootI.subarray(0, 32)), chainCode: new Uint8Array(rootI.subarray(32, 64)) };
            zeroize(rootI);
            for (const idx of [86 + H, 0 + H, 0 + H, 0, 0]) {
                const next = await deriveChild(node.priv, node.chainCode, idx);
                zeroize(node.priv, node.chainCode);
                node = next;
            }
            privTap = node.priv;
            zeroize(node.chainCode);

            const dTap = bytesToBigInt(privTap);
            const [px, py] = gMulAffine(dTap);
            const dEven = (py & 1n) === 0n ? dTap : (N - dTap);
            const internalXOnly = bigIntTo32Bytes(px);
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak >= N");

            const tPt = gMulAffine(t);
            const tweakedPt = toAffine(jacAdd([px, (py & 1n) === 0n ? py : (P - py), 1n], [tPt[0], tPt[1], 1n]));
            if (!tweakedPt) throw new Error("Invalid TapTweak point at infinity");

            let tweakedScalar = mod(dEven + t, N);
            if ((tweakedPt[1] & 1n) !== 0n) tweakedScalar = N - tweakedScalar;

            const outputXOnly = bigIntTo32Bytes(tweakedPt[0]);
            const address = encodeBech32mP2tr(outputXOnly, "bc");
            const tweakedPriv32 = bigIntTo32Bytes(tweakedScalar);

            return {
                account: {
                    address,
                    pubkeyHex: bytesToHex(internalXOnly),
                    outputPubkeyHex: bytesToHex(outputXOnly)
                },
                tweakedPriv32
            };
        } finally {
            zeroize(seed, privTap);
        }
    }

    function evaluatePasswordStrength(rawPwd) {
        const s = String(rawPwd ?? "").normalize("NFC");
        if (s.length > 128) {
            return { valid: false, score: 1, label: "Too Long (Max 128 chars)", color: "#be123c", hint: "Password cannot exceed 128 characters." };
        }
        const spaceNote = (s.length > 0 && s !== s.trim()) ? " (Note: starts or ends with a space)" : "";
        if (s.length < 8) {
            return { valid: false, score: 1, label: "Too Short (Min 8 chars)", color: "#be123c", hint: "Use at least 8 characters to lock your Pocket." + spaceNote };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, score: 1, label: "Too Common", color: "#be123c", hint: "Avoid simple sequences or repeated characters." + spaceNote };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;
        if (s.length >= 12 && variety >= 3) {
            return { valid: true, score: 3, label: "🛡️ Strong Password", color: "#059669", hint: "Locked with 600,000-round PBKDF2-SHA256 + AES-256-GCM." + spaceNote };
        }
        return { valid: true, score: 2, label: "✓ Valid Password", color: "#b45309", hint: "Tip: 12+ characters with numbers/symbols is even stronger." + spaceNote };
    }

    // --- SESSION ENCLAVE, 5-TRY SELF-DESTRUCT GUARD & ~3ms BATCH SIGNING ---
    let SESSION_AES_KEY = null;
    let SESSION_VAULT_IV = null;
    let SESSION_VAULT_CT = null;
    let SESSION_EXPIRES_AT = 0;
    let SESSION_TIMER = null;
    let TAB_HIDDEN_AT = 0;
    let AUTO_LOCK_CB = null;
    let cryptoBusy = false;
    let ramFailures = 0;
    let ramLockoutUntil = 0;

    function isValidVaultObject(v) {
        return Boolean(
            v && typeof v === "object" &&
            Number(v.v) === 1 &&
            Number.isInteger(v.iterations) && v.iterations >= 100000 && v.iterations <= 10000000 &&
            isHexStr(v.salt, 64) &&
            isHexStr(v.iv, 24) &&
            isHexStr(v.ct) && v.ct.length >= 48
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
            try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e2) {}
            return false;
        }
    }

    function readGuardState() {
        let sf = 0, sl = 0;
        try {
            const raw = localStorage.getItem(GUARD_STORAGE_KEY);
            if (raw) {
                const p = JSON.parse(raw);
                sf = Math.max(0, Math.floor(Number(p.failures) || 0));
                sl = Math.max(0, Math.floor(Number(p.lockoutUntil) || 0));
            }
        } catch (e) {}
        ramFailures = Math.max(ramFailures, sf);
        ramLockoutUntil = Math.max(ramLockoutUntil, sl);
        return { failures: ramFailures, lockoutUntil: ramLockoutUntil };
    }

    function writeGuardState(failures, lockoutUntil) {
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
        if (SESSION_TIMER) {
            clearTimeout(SESSION_TIMER);
            SESSION_TIMER = null;
        }
    }

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        SESSION_SPENT_OUTPOINTS.clear();
        writeGuardState(0, 0);
        try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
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

    function refreshSessionTimeout(onAutoLockCallback = null) {
        if (typeof onAutoLockCallback === "function") AUTO_LOCK_CB = onAutoLockCallback;
        SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
        if (SESSION_TIMER) clearTimeout(SESSION_TIMER);
        SESSION_TIMER = setTimeout(() => {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
        }, SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!SESSION_AES_KEY) return;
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
        if (SESSION_AES_KEY) {
            lockSessionRamKey();
            if (typeof AUTO_LOCK_CB === "function") AUTO_LOCK_CB();
        }
    });

    async function importAndEncryptTaprootWallet(wordsArr, rawPassword, persistToStorage = true) {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Encryption already in progress — wait a moment.");
        const cleanWords = sanitizeSeedWords(wordsArr);
        if (cleanWords.length !== 12 && cleanWords.length !== 24) {
            throw new Error(`Select 12 or 24 seed words (${cleanWords.length} selected).`);
        }
        if (!(await validateMnemonic(cleanWords))) {
            throw new Error("Selected words do not match the Bitcoin BIP-39 security checksum — check word order on your paper.");
        }
        const normPwd = String(rawPassword ?? "").normalize("NFC");
        const pwdCheck = evaluatePasswordStrength(normPwd);
        if (!pwdCheck.valid) throw new Error(`${pwdCheck.label}: ${pwdCheck.hint}`);

        await runKeysSelfTest();
        if (typeof coreSelfTestHook === "function") await coreSelfTestHook();

        cryptoBusy = true;
        let plainBytes = null, pwdBytes = null, salt = null, iv = null, derivedPriv = null;
        try {
            plainBytes = utf8Bytes(cleanWords.join(" "));
            const derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            derivedPriv = derived.tweakedPriv32;
            zeroize(derivedPriv);

            salt = webCrypto.getRandomValues(new Uint8Array(32));
            iv = webCrypto.getRandomValues(new Uint8Array(12));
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
            const ctBytes = new Uint8Array(await webCrypto.subtle.encrypt(
                { name: "AES-GCM", iv, additionalData: aadBytes },
                aesKey,
                plainBytes
            ));

            SESSION_SPENT_OUTPOINTS.clear();
            SESSION_AES_KEY = aesKey;
            SESSION_VAULT_IV = new Uint8Array(iv);
            SESSION_VAULT_CT = new Uint8Array(ctBytes);
            SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
            writeGuardState(0, 0);

            let persisted = false;
            if (persistToStorage) {
                const vaultObj = {
                    v: 1,
                    kdf: "PBKDF2-SHA256",
                    iterations: PBKDF2_ROUNDS,
                    cipher: "AES-256-GCM",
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
            cryptoBusy = false;
            cleanWords.fill("");
            zeroize(plainBytes, pwdBytes, derivedPriv);
        }
    }

    async function unlockStoredTaprootWallet(rawPassword) {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Unlock already in progress — wait a moment.");
        let vaultObj = null;
        try {
            const raw = localStorage.getItem(VAULT_STORAGE_KEY);
            if (raw) vaultObj = JSON.parse(raw);
        } catch (e) {}
        if (!isValidVaultObject(vaultObj)) {
            wipeStoredVaultAndSession();
            const badErr = new Error("Saved Pocket data was missing or corrupted — re-import your 12 paper backup words.");
            badErr.vaultWiped = true;
            throw badErr;
        }

        const normPwd = String(rawPassword ?? "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password.");
        if (normPwd.length > 128) throw new Error("Password cannot exceed 128 characters.");

        const guard = readGuardState();
        const now = Date.now();
        if (now < guard.lockoutUntil) {
            throw new Error(`Security cooldown active — wait ${Math.ceil((guard.lockoutUntil - now) / 1000)}s before retrying.`);
        }

        await runKeysSelfTest();
        if (typeof coreSelfTestHook === "function") await coreSelfTestHook();

        cryptoBusy = true;
        let salt = null, iv = null, ct = null, pwdBytes = null, plainBytes = null, derivedPriv = null;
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
            plainBytes = new Uint8Array(await webCrypto.subtle.decrypt(
                { name: "AES-GCM", iv, additionalData: aadBytes },
                aesKey,
                ct
            ));

            const derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            derivedPriv = derived.tweakedPriv32;
            zeroize(derivedPriv);

            writeGuardState(0, 0);
            SESSION_AES_KEY = aesKey;
            SESSION_VAULT_IV = new Uint8Array(iv);
            SESSION_VAULT_CT = new Uint8Array(ct);
            SESSION_EXPIRES_AT = Date.now() + SESSION_IDLE_MS;
            return derived.account;
        } catch (err) {
            const nextFailures = guard.failures + 1;
            const rem = MAX_UNLOCK_FAILURES - nextFailures;
            if (rem <= 0) {
                wipeStoredVaultAndSession();
                const wipeErr = new Error("🚨 5 wrong password tries reached — saved Pocket self-destructed for your safety. Re-import using your 12 paper words.");
                wipeErr.vaultWiped = true;
                throw wipeErr;
            }
            const penaltyMs = nextFailures >= 2 ? Math.min(60000, Math.pow(2, nextFailures - 1) * 2000) : 0;
            writeGuardState(nextFailures, Date.now() + penaltyMs);
            throw new Error(`Incorrect password (${rem} ${rem === 1 ? "attempt" : "attempts"} left before saved Pocket auto-wipes).`);
        } finally {
            cryptoBusy = false;
            zeroize(salt, iv, ct, pwdBytes, plainBytes, derivedPriv);
        }
    }

    async function signTaprootDigestsBatch(digestsArr, expectedAddress = "") {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Signing operation already in progress.");
        if (!isSessionUnlocked()) {
            throw new Error("Pocket session expired or locked — unlock with your password.");
        }
        if (!Array.isArray(digestsArr) || digestsArr.length === 0 || digestsArr.length > 64) {
            throw new Error("Invalid digest batch size for Taproot signing.");
        }
        for (const d of digestsArr) {
            if (!(d instanceof Uint8Array) || d.length !== 32) {
                throw new Error("Each Taproot digest must be 32 bytes.");
            }
        }

        cryptoBusy = true;
        let plainBytes = null, tweakedPriv32 = null;
        try {
            plainBytes = new Uint8Array(await webCrypto.subtle.decrypt(
                { name: "AES-GCM", iv: SESSION_VAULT_IV, additionalData: utf8Bytes(VAULT_AAD_LABEL) },
                SESSION_AES_KEY,
                SESSION_VAULT_CT
            ));
            const derived = await deriveBip86TaprootKeyMaterial(plainBytes);
            zeroize(plainBytes);
            tweakedPriv32 = derived.tweakedPriv32;

            const expClean = String(expectedAddress ?? "").trim().toLowerCase();
            if (expClean && derived.account.address !== expClean) {
                throw new Error("Security Halt: active session address mismatch.");
            }

            const sigs = [];
            for (const d32 of digestsArr) {
                sigs.push(await signSchnorrBip340(d32, tweakedPriv32));
            }
            return sigs;
        } finally {
            cryptoBusy = false;
            zeroize(plainBytes, tweakedPriv32);
        }
    }

    // --- 8. LAYER 1A SELF-TEST (BIP-86 VECTOR, BIP-340 SCHNORR & IPv4-MAPPED IPv6 SSRF GUARD) ---
    let keysSelfTestPassed = false;

    async function runKeysSelfTest() {
        if (keysSelfTestPassed) return true;
        assertWebCryptoReady();
        await ensureNumsColdAddress();

        const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
        let priv = null;
        try {
            const derived = await deriveBip86TaprootKeyMaterial(vecBytes);
            priv = derived.tweakedPriv32;
            const expectedBip86 = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
            if (derived.account.address !== expectedBip86) {
                throw new Error("BIP-86 Taproot derivation vector self-test failed");
            }
            const msg = await sha256(utf8Bytes("nah_pay_v39_selftest"));
            const sig = await signSchnorrBip340(msg, priv);
            const pk32 = decodeP2trAddress(expectedBip86);
            if (!pk32 || !(await verifySchnorrBip340(msg, pk32, sig))) {
                throw new Error("BIP-340 Schnorr signature self-test failed");
            }
        } finally {
            zeroize(vecBytes, priv);
        }

        let blockedMappedIpv6 = false;
        try {
            normalizeStationUrl("https://[::ffff:192.168.1.1]", false);
        } catch (e) {
            blockedMappedIpv6 = true;
        }
        if (!blockedMappedIpv6) {
            throw new Error("IPv4-mapped IPv6 URL guard self-test failed");
        }

        keysSelfTestPassed = true;
        return true;
    }

    function registerCoreSelfTestHook(fn) {
        if (typeof fn === "function") coreSelfTestHook = fn;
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
        HTTP_CEREMONY_TIMEOUT_MS,
        MEMPOOL_REST_API,
        NAH_INDEXER_API,
        utf8Bytes,
        escapeHtml,
        truncateUtf8Str,
        isHexStr,
        hexToBytes,
        bytesToHex,
        concatBytes,
        writeU32LE,
        writeU64LE,
        writeU64BE,
        parseNonNegBigInt,
        parseStrictNahAmount,
        toJsonSafeInt,
        formatNahInt,
        formatReceiptMatchCode,
        parseOutpointString,
        cmpBigAsc,
        cmpBigDesc,
        preferNonZeroVoutDesc,
        isSessionOutpointSpent,
        markSessionOutpointsSpent,
        sha256,
        sha256d,
        taggedHash,
        verifySchnorrBip340,
        encodeBech32mP2tr,
        decodeP2trAddress,
        isValidP2trAddress,
        p2trAddressToSpk,
        ensureNumsColdAddress,
        getDefaultNumsColdSpkHex,
        getForbiddenRecipientReason,
        explainInvalidRecipientAddress,
        normalizeStationUrl,
        normalizeOptionalStationUrl,
        coerceStationInputUrl,
        isLoopbackStationUrl,
        inspectStationUrlBinding,
        encodeNahPaymentUri,
        encodeNahWebQrUrl,
        unwrapNahPaymentInput,
        decodeNahPaymentUri,
        tryParseNahInput,
        fetchApiJson,
        postApiJson,
        ensureWordlistReady,
        isOfflineReady,
        matchBip39WordsByPrefix,
        getValidNextBip39Letters,
        validateMnemonic,
        evaluatePasswordStrength,
        hasStoredVault,
        isSessionUnlocked,
        refreshSessionTimeout,
        lockSessionRamKey,
        wipeStoredVaultAndSession,
        importAndEncryptTaprootWallet,
        unlockStoredTaprootWallet,
        signTaprootDigestsBatch,
        registerCoreSelfTestHook
    };

    Object.freeze(keysApi);
    window.NahPayKeys = keysApi;
})();
