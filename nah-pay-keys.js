// ============================================================================
// NAH-PAY-KEYS.JS (v4.8): LAYER 1 — CRYPTOGRAPHY, VAULT, RUNESTONES & TIMECHAIN
// Design Philosophy: Pure Whole-Number nahs • Zero-String RAM • Strict 1-Way DAG
// Load Order: keys (1) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    const cipherApi = window.crypto;

    function assertCipherApiReady() {
        if (!cipherApi || !cipherApi.subtle || typeof cipherApi.getRandomValues !== "function") {
            throw new Error("Secure HTTPS Context Required: Browser cryptographic API is unavailable.");
        }
    }

    // --- 1. IMMUTABLE PROTOCOL, SECP256K1, STORAGE & EXPLORER CONSTANTS (v8.0 PARITY) ---
    const PROTOCOL_TAG_V = "v80";
    const NAH_RUNE_BLOCK = 946855n;
    const NAH_RUNE_TX = 118n;
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;
    const MAX_SEND_FEE_PPM = 50000;

    const INTERNAL_CARRIER_SATS = 330n;
    const EXTERNAL_CARRIER_SATS = 546n;
    const MIN_BTC_CHANGE_SATS = 600n; // Synchronized with Cool Wallet v27.0 MIN_EXTERNAL_SAT_SATS
    const MIN_USER_SAT_UTXO = 1000n;
    const MAX_SAFE_MINER_FEE_SATS = 500000n;
    const MAX_DEPOSIT_MINER_FEE_SATS = 50000n;

    const MIN_RELAY_FEERATE_SAT_VB = 0.1;
    const MAX_FEERATE_SAT_VB = 500;
    const MIN_TIMECHAIN_CONFIRMATIONS = 3;
    const MAX_EXPLORER_TIP_DELTA_BLOCKS = 4;
    const MAX_DEPOSIT_PACKETS_PER_TX = 12;
    const MAX_USER_SAT_INPUTS_PER_WITHDRAW = 4;
    const HTTP_CEREMONY_TIMEOUT_MS = 25000;

    const POR_LEAF_HASH_TAG = "nah/por_leaf/v8";
    const POR_NODE_HASH_TAG = "nah/por_node/v8";
    const POR_ROOT_DOMAIN_TAG = "nah/por_root/v8";
    const VAULT_BIND_DOMAIN_TAG = "nah/vault_bind/v8";
    const STATION_AUTH_DOMAIN_TAG = "nah/station_auth/v8";
    const PAYMENT_RECEIPT_DOMAIN_TAG = "nah/payment_receipt/v8";
    const NUMS_DOMAIN_TAG = "nah/nums/v8";

    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
    const SQRT_EXP = (P + 1n) >> 2n;

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";
    const POCKET_VAULT_STORAGE_KEY = "nah_pay_aes_vault_v1";
    const POCKET_GUARD_STORAGE_KEY = "nah_pay_guard_v1";
    const POCKET_VAULT_AAD = "NAH-PAY-POCKET-VAULT-V1-PBKDF2-600000-TAPROOT";

    const PBKDF2_ROUNDS = 600000;
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;

    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;
    const ALLOWED_URI_KEYS = new Set(["amount", "station", "rail", "memo"]);
    const MARKDOWN_ZAP_LINK_RE = /^\[[\s\S]+\]\(([^()\s]+)\)$/;
    const PAGINATION_FLAG_KEYS = ["has_more", "truncated", "next_cursor", "next", "next_page", "next_offset"];

    const EXPLORER_API_BASE = "https://api.nahkahmotors.com/api/v1";
    const MEMPOOL_API_BASE = "https://mempool.space/api";

    const MAX_U128 = (1n << 128n) - 1n;
    const MAX_U64 = (1n << 64n) - 1n;
    const MAX_U32 = (1n << 32n) - 1n;
    const MAX_OP_RETURN_RELAY_BYTES = 83;
    const MAX_VAULT_MEMPOOL_DEPTH = 4;
    const MAX_DEPOSIT_ANCESTOR_FETCHES = 64;
    const NAH_CORE_UNDO_WINDOW_SAFE_BLOCKS = 140;
    const POR_PROOF_MAX_AGE_SEC = 900;
    const POR_SEQ_MAX_TRACKED = 64;
    const MONO_SEQ_ROLLBACK_GRACE_MS = 30000;

    const TX_CACHE_TTL_MS = 20000;
    const ADDR_CACHE_TTL_MS = 8000;
    const STATUS_CACHE_TTL_MS = 5000;
    const TIP_CACHE_TTL_MS = 6000;
    const TX_CACHE_MAX = 512;

    const TAG_PREFIX_CACHE = new Map();
    const P2TR_DECODE_CACHE = new Map();
    const MEMPOOL_TX_CACHE = new Map();
    const MEMPOOL_HEX_CACHE = new Map();
    const MEMPOOL_STATUS_CACHE = new Map();
    const MEMPOOL_OUTSPEND_CACHE = new Map();
    const NAH_TX_CACHE = new Map();
    const NAH_ADDR_CACHE = new Map();
    const POR_SEQ_TRACKER = new Map();
    const POR_SEQ_MONO_TRACKER = new Map();
    const TEXT_ENC = new TextEncoder();

    let cachedNumsColdAddress = "";
    let cachedMempoolTip = { value: 0, fetchedAt: 0 };
    let cachedNahIndexerTip = { value: 0, fetchedAt: 0 };
    let emptyPorSubtreePromise = null;
    let spentSessionOutpoints = new Set();

    // --- 2. BYTE, STRING, BIGINT, LRU & PAIRED UNIT PRIMITIVES ---
    function putBoundedLru(map, key, val, maxEntries = TX_CACHE_MAX) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        while (map.size > maxEntries) map.delete(map.keys().next().value);
        return val;
    }

    function readTimedCache(map, key, ttlMs) {
        const entry = map.get(key);
        if (!entry) return null;
        if ((Date.now() - entry.at) > ttlMs) {
            map.delete(key);
            return null;
        }
        return entry.val;
    }

    function writeTimedCache(map, key, val, maxEntries = TX_CACHE_MAX) {
        putBoundedLru(map, key, { val, at: Date.now() }, maxEntries);
    }

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function utf8Bytes(str) {
        return TEXT_ENC.encode(String(str ?? ""));
    }

    function truncateUtf8Str(val, maxChars = 60) {
        const cleaned = Array.from(String(val ?? ""))
            .map((ch) => {
                const cp = ch.codePointAt(0) || 0;
                return (cp >= 32 && cp !== 127) ? ch : " ";
            })
            .join("")
            .replace(/\s+/g, " ")
            .trim();
        const chars = Array.from(cleaned);
        return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join("").trim();
    }

    function isHexStr(val, expectedLen = null) {
        if (typeof val !== "string") return false;
        const s = val.trim();
        if (!s || (expectedLen !== null && s.length !== Number(expectedLen))) return false;
        return /^[0-9a-f]+$/i.test(s);
    }

    function isEvenHexStr(val) {
        return typeof val === "string" && val.trim().length > 0 && (val.trim().length % 2 === 0) && isHexStr(val);
    }

    function cleanHex64(val) {
        const s = String(val ?? "").trim().toLowerCase();
        return isHexStr(s, 64) ? s : "";
    }

    function bytesToHex(bytes) {
        let out = "";
        for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
        return out;
    }

    function hexToBytes(hex) {
        const clean = String(hex ?? "").trim().replace(/^0x/i, "");
        if (!clean || (clean.length % 2 !== 0) || !/^[0-9a-f]+$/i.test(clean)) {
            throw new Error("Invalid hexadecimal string.");
        }
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        return out;
    }

    function concatBytes(...arrays) {
        let total = 0;
        for (const a of arrays) total += a.length;
        const res = new Uint8Array(total);
        let off = 0;
        for (const a of arrays) {
            res.set(a, off);
            off += a.length;
        }
        return res;
    }

    function zeroize(...buffers) {
        for (const b of buffers) {
            if (b && typeof b.fill === "function") b.fill(0);
        }
    }

    function bytesToBigInt(bytes) {
        return (!bytes || bytes.length === 0) ? 0n : BigInt("0x" + bytesToHex(bytes));
    }

    function bigIntTo32Bytes(num) {
        return hexToBytes(mod(BigInt(num), 1n << 256n).toString(16).padStart(64, "0"));
    }

    function uint64BigEndianBytes(valBig) {
        const v = BigInt(valBig);
        if (v < 0n || v > 0xFFFFFFFFFFFFFFFFn) throw new Error("64-bit integer value out of range.");
        const out = new Uint8Array(8);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, false);
        dv.setUint32(4, Number(v & 0xFFFFFFFFn) >>> 0, false);
        return out;
    }

    function cmpBigAsc(a, b) {
        const ba = BigInt(a);
        const bb = BigInt(b);
        return ba < bb ? -1 : (ba > bb ? 1 : 0);
    }

    function cmpBigDesc(a, b) {
        return cmpBigAsc(b, a);
    }

    function parseNonNegBigInt(val, maxBig = null) {
        if (val === null || val === undefined || typeof val === "boolean") return null;
        let out;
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
        if (out < 0n || (maxBig !== null && maxBig !== undefined && out > BigInt(maxBig))) return null;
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

    function computeOperatorFeeNah(amountNahBig, feePpm) {
        const amt = parseNonNegBigInt(amountNahBig) ?? 0n;
        const rawPpm = Math.floor(Number(feePpm ?? 0));
        const clampedPpm = BigInt(Math.max(0, Math.min(MAX_SEND_FEE_PPM, Number.isFinite(rawPpm) ? rawPpm : 0)));
        return (amt > 0n && clampedPpm > 0n) ? ((amt * clampedPpm + 999999n) / 1000000n) : 0n;
    }

    function toJsonSafeInt(valBig) {
        const big = BigInt(valBig);
        if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Amount exceeds safe numeric range.");
        }
        return Number(big);
    }

    function formatNahInt(val) {
        const big = parseNonNegBigInt(val) ?? 0n;
        return `${big.toLocaleString("en-US")} ${big === 1n ? "nah" : "nahs"}`;
    }

    function formatSatsInt(val) {
        const big = parseNonNegBigInt(val) ?? 0n;
        return `${big.toLocaleString("en-US")} ${big === 1n ? "sat" : "sats"}`;
    }

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId ?? "").trim().toUpperCase();
        return /^[0-9A-F]{12,64}$/.test(clean) ? `#${clean.slice(0, 3)}-${clean.slice(3, 6)}` : "#------";
    }

    function hasMinTimechainConfs(bh, effTip, minBlock = 1) {
        const b = Math.floor(Number(bh || 0));
        const t = Math.floor(Number(effTip || 0));
        return Boolean(Number.isInteger(b) && b >= Number(minBlock) && t >= Number(minBlock) && b <= t && (t - b + 1) >= MIN_TIMECHAIN_CONFIRMATIONS);
    }

    function parseOutpointFields(item) {
        if (!item) return null;
        if (typeof item === "string") {
            const idx = item.indexOf(":");
            if (idx < 0) return null;
            const txid = cleanHex64(item.slice(0, idx));
            const voPart = item.slice(idx + 1).trim();
            if (!txid || !/^\d+$/.test(voPart)) return null;
            const vout = Number(voPart);
            return (Number.isInteger(vout) && vout >= 0 && vout <= 65535)
                ? { outpoint: `${txid}:${vout}`, txid, vout }
                : null;
        }
        if (typeof item !== "object") return null;
        if (typeof item.outpoint === "string") {
            const fromOp = parseOutpointFields(item.outpoint);
            if (fromOp) return fromOp;
        }
        const txid = cleanHex64(item.txid);
        const rawVo = item.vout ?? item.output_index ?? item.n;
        if (!txid || rawVo === null || rawVo === undefined || typeof rawVo === "boolean") return null;
        const voStr = String(rawVo).trim();
        if (!/^\d+$/.test(voStr)) return null;
        const vout = Number(voStr);
        return (Number.isInteger(vout) && vout >= 0 && vout <= 65535)
            ? { outpoint: `${txid}:${vout}`, txid, vout }
            : null;
    }

    // --- 3. SECP256K1, HASHING, TAGGED TRANSCRIPTS & BIP-340 SCHNORR ---
    function mod(a, m = P) {
        const r = a % m;
        return r >= 0n ? r : r + m;
    }

    function modInv(a, m = P) {
        let [oldR, r] = [mod(a, m), m];
        if (oldR === 0n) throw new Error("Modular inverse of zero does not exist.");
        let [oldS, s] = [1n, 0n];
        while (r !== 0n) {
            const q = oldR / r;
            [oldR, r] = [r, oldR - q * r];
            [oldS, s] = [s, oldS - q * s];
        }
        return mod(oldS, m);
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
        const ysq = mod(y1 * y1);
        const s = mod(4n * x1 * ysq);
        const m = mod(3n * x1 * x1);
        const x3 = mod(m * m - 2n * s);
        const y3 = mod(m * (s - x3) - 8n * ysq * ysq);
        return [x3, y3, mod(2n * y1 * z1)];
    }

    function jacAdd(p1, p2) {
        if (!p1) return p2;
        if (!p2) return p1;
        const [x1, y1, z1] = p1;
        const [x2, y2, z2] = p2;
        const z1z1 = mod(z1 * z1);
        const z2z2 = mod(z2 * z2);
        const u1 = mod(x1 * z2z2);
        const u2 = mod(x2 * z1z1);
        const s1 = mod(y1 * z2 * z2z2);
        const s2 = mod(y2 * z1 * z1z1);
        if (u1 === u2) return s1 === s2 ? jacDouble(p1) : null;
        const h = mod(u2 - u1);
        const i = mod(4n * h * h);
        const j = mod(h * i);
        const r = mod(2n * (s2 - s1));
        const v = mod(u1 * i);
        const x3 = mod(r * r - j - 2n * v);
        const y3 = mod(r * (v - x3) - 2n * s1 * j);
        const z3 = mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
        return [x3, y3, z3];
    }

    function toAffine(pt) {
        if (!pt || pt[2] === 0n) return null;
        const zInv = modInv(pt[2], P);
        const z2 = mod(zInv * zInv);
        return [mod(pt[0] * z2), mod(pt[1] * z2 * zInv)];
    }

    function jacMul(scalar, ax, ay) {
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

    function pointMul(scalar, affinePt = [GX, GY]) {
        return affinePt ? toAffine(jacMul(scalar, affinePt[0], affinePt[1])) : null;
    }

    function pointAdd(a1, a2) {
        if (!a1) return a2;
        if (!a2) return a1;
        return toAffine(jacAdd([a1[0], a1[1], 1n], [a2[0], a2[1], 1n]));
    }

    function liftX(x32Bytes) {
        if (!(x32Bytes instanceof Uint8Array) || x32Bytes.length !== 32) return null;
        const x = bytesToBigInt(x32Bytes);
        if (x >= P) return null;
        const c = mod(mod(x * x) * x + 7n);
        const y = modPow(c, SQRT_EXP, P);
        if (mod(y * y) !== c) return null;
        return [x, (y & 1n) === 0n ? y : (P - y)];
    }

    function evenYKeypair(priv32, errMsg = "Invalid signing key.") {
        if (!(priv32 instanceof Uint8Array) || priv32.length !== 32) throw new Error(errMsg);
        const d0 = bytesToBigInt(priv32);
        if (d0 === 0n || d0 >= N) throw new Error(errMsg);
        const [px, py] = pointMul(d0);
        const isEvenY = (py & 1n) === 0n;
        return {
            d: isEvenY ? d0 : (N - d0),
            px,
            evenPy: isEvenY ? py : (P - py),
            xOnlyBytes: bigIntTo32Bytes(px)
        };
    }

    async function sha256(bytes) {
        assertCipherApiReady();
        return new Uint8Array(await cipherApi.subtle.digest("SHA-256", bytes));
    }

    async function sha256d(bytes) {
        return await sha256(await sha256(bytes));
    }

    async function hmacSha512(keyBytes, dataBytes) {
        assertCipherApiReady();
        const k = await cipherApi.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
        return new Uint8Array(await cipherApi.subtle.sign("HMAC", k, dataBytes));
    }

    async function taggedHash(tag, ...chunks) {
        const tagStr = String(tag);
        let prefix = TAG_PREFIX_CACHE.get(tagStr);
        if (!prefix) {
            const th = await sha256(utf8Bytes(tagStr));
            prefix = concatBytes(th, th);
            TAG_PREFIX_CACHE.set(tagStr, prefix);
        }
        return await sha256(concatBytes(prefix, ...chunks));
    }

    function formatProtocolTranscript(action, ...parts) {
        const body = parts.map((v) => (v instanceof Uint8Array ? bytesToHex(v) : String(v))).join("|");
        return `nah_${action}_${PROTOCOL_TAG_V}|${body}`;
    }

    async function taggedProtocolDigest(domainTag, action, ...parts) {
        return await taggedHash(domainTag, utf8Bytes(formatProtocolTranscript(action, ...parts)));
    }

    async function schnorrVerify(msg32, pubkey32, sig64) {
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
        const e = mod(bytesToBigInt(await taggedHash("BIP0340/challenge", rBytes, pubkey32, msg32)), N);
        const rPt = toAffine(jacAdd(jacMul(s, GX, GY), jacMul(e, pPt[0], P - pPt[1])));
        return Boolean(rPt && (rPt[1] & 1n) === 0n && rPt[0] === r);
    }

    async function verifySchnorrHex(sigHex, digest32, pubkeyHexOrBytes) {
        if (!isHexStr(sigHex, 128)) return false;
        const pk32 = pubkeyHexOrBytes instanceof Uint8Array
            ? pubkeyHexOrBytes
            : (isHexStr(pubkeyHexOrBytes, 64) ? hexToBytes(pubkeyHexOrBytes) : null);
        if (!pk32 || pk32.length !== 32 || !liftX(pk32)) return false;
        return await schnorrVerify(digest32, pk32, hexToBytes(sigHex));
    }

    async function signSchnorrBip340(msg32, priv32) {
        assertCipherApiReady();
        if (!(msg32 instanceof Uint8Array) || msg32.length !== 32) {
            throw new Error("Signature message must be 32 bytes.");
        }
        const { d, xOnlyBytes: pBytes } = evenYKeypair(priv32, "Invalid private signing key.");

        const aux = cipherApi.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(d);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];
        const randHash = await taggedHash("BIP0340/nonce", tXor, pBytes, msg32);
        zeroize(aux, tHash, dBytes, tXor);

        const k0 = mod(bytesToBigInt(randHash), N);
        if (k0 === 0n) throw new Error("Invalid zero signing nonce.");
        const [rx, ry] = pointMul(k0);
        const k = (ry & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rx);
        const e = mod(bytesToBigInt(await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32)), N);
        const sig64 = concatBytes(rBytes, bigIntTo32Bytes(mod(k + e * d, N)));

        if (!(await schnorrVerify(msg32, pBytes, sig64))) {
            throw new Error("Device fault detected: signature self-check failed.");
        }
        return sig64;
    }

    // --- 4. BECH32M P2TR ADDRESSES, URL/SSRF GUARD & NAH: PAYMENT URIS ---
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

    function convertBits(data, fromBits, toBits, pad) {
        let acc = 0;
        let bits = 0;
        const ret = [];
        const maxv = (1 << toBits) - 1;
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

    function bech32HrpExpand(hrp) {
        const out = [];
        for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
        out.push(0);
        for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
        return out;
    }

    function encodeBech32mP2tr(xonlyPk32, hrp = "bc") {
        if (!liftX(xonlyPk32)) throw new Error("Invalid bc1p wallet public key.");
        const words = [1, ...convertBits(xonlyPk32, 8, 5, true)];
        const modVal = bech32Polymod([...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
        const chk = [];
        for (let p = 0; p < 6; p++) chk.push((modVal >> (5 * (5 - p))) & 31);
        return hrp + "1" + [...words, ...chk].map((d) => BECH32_CHARSET[d]).join("");
    }

    function decodeP2trAddress(addr, expectedHrp = "bc") {
        if (typeof addr !== "string") return null;
        const s = addr.trim();
        if (s.length < 14 || s.length > 90 || (s !== s.toLowerCase() && s !== s.toUpperCase())) return null;
        const low = s.toLowerCase();
        const cacheKey = `${expectedHrp}|${low}`;
        if (P2TR_DECODE_CACHE.has(cacheKey)) {
            const cached = P2TR_DECODE_CACHE.get(cacheKey);
            return cached ? cached.slice() : null;
        }

        const pos = low.lastIndexOf("1");
        if (pos < 1 || (pos + 7) > low.length || low.slice(0, pos) !== expectedHrp) return null;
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
        const valid = liftX(pk32) !== null;
        putBoundedLru(P2TR_DECODE_CACHE, cacheKey, valid ? pk32.slice() : null, 1024);
        return valid ? pk32 : null;
    }

    function isValidP2trAddress(addr) {
        return decodeP2trAddress(addr) !== null;
    }

    function addressToP2trSpk(addr) {
        const pk32 = decodeP2trAddress(addr);
        if (!pk32) throw new Error("Invalid Bitcoin (bc1p...) address.");
        return concatBytes(new Uint8Array([0x51, 0x20]), pk32);
    }

    function spkToP2trAddress(spkBytes) {
        if (!spkBytes || spkBytes.length !== 34 || spkBytes[0] !== 0x51 || spkBytes[1] !== 0x20) return "";
        try { return encodeBech32mP2tr(spkBytes.subarray(2, 34)); } catch (e) { return ""; }
    }

    async function ensureNumsColdAddress() {
        if (cachedNumsColdAddress) return cachedNumsColdAddress;
        for (let ctr = 0; ctr < 256; ctr++) {
            const cand = await taggedHash(NUMS_DOMAIN_TAG, utf8Bytes(`NAH_STATION_DEFAULT_COLD_WALLET|${ctr}`));
            if (liftX(cand)) {
                cachedNumsColdAddress = encodeBech32mP2tr(cand);
                return cachedNumsColdAddress;
            }
        }
        throw new Error("Could not derive default placeholder address.");
    }

    function getForbiddenRecipientReason(addr, stationInfo = null) {
        const clean = String(addr ?? "").trim().toLowerCase();
        if (!clean) return "";
        if (cachedNumsColdAddress && clean === cachedNumsColdAddress) {
            return "Address matches the unspendable default Station placeholder address.";
        }
        if (stationInfo && typeof stationInfo === "object") {
            const vAddr = String(stationInfo.vault_address ?? "").trim().toLowerCase();
            const stAddr = String(stationInfo.station_address ?? "").trim().toLowerCase();
            if (vAddr && clean === vAddr) {
                return "Recipient cannot be the Station's internal Hot Vault address (use 📥 TOP UP instead).";
            }
            if (stAddr && clean === stAddr) {
                return "Recipient cannot be the Station's internal signing key address.";
            }
        }
        return "";
    }

    function explainInvalidRecipientAddress(addr, stationInfo = null) {
        const raw = String(addr ?? "").trim();
        if (!raw) return "Enter a Bitcoin (bc1p...) address.";
        const low = raw.toLowerCase();
        if (low.startsWith("bc1q")) {
            return "That is a bc1q... address — nah pay Pockets and shop registers use bc1p... Bitcoin addresses.";
        }
        if (/^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(raw)) {
            return "Older 1... or 3... addresses are not supported — enter a bc1p... Bitcoin address.";
        }
        if (low.startsWith("tb1") || low.startsWith("bcrt1")) {
            return "Testnet addresses are not supported on the Bitcoin timechain — enter a bc1p... address.";
        }
        if (!isValidP2trAddress(raw)) {
            return "Invalid Bitcoin (bc1p...) address or typo detected — check every character.";
        }
        return getForbiddenRecipientReason(low, stationInfo);
    }

    function parseIpv4Octets(host) {
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
        const parts = host.split(".").map(Number);
        return parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
    }

    function parseIpv6Words(rawHost) {
        let h = String(rawHost ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (!h || !h.includes(":") || !/^[0-9a-f:.]+$/.test(h)) return null;

        if (h.includes(".")) {
            const lastColon = h.lastIndexOf(":");
            if (lastColon < 0) return null;
            const v4Tail = parseIpv4Octets(h.slice(lastColon + 1));
            if (!v4Tail) return null;
            const w6 = ((v4Tail[0] << 8) | v4Tail[1]).toString(16);
            const w7 = ((v4Tail[2] << 8) | v4Tail[3]).toString(16);
            h = `${h.slice(0, lastColon)}:${w6}:${w7}`;
        }

        if (h.includes(":::") || (h.startsWith(":") && !h.startsWith("::")) || (h.endsWith(":") && !h.endsWith("::"))) {
            return null;
        }

        const parseGroupList = (part) => {
            if (part === "") return [];
            const nums = [];
            for (const g of part.split(":")) {
                if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
                nums.push(parseInt(g, 16));
            }
            return nums;
        };

        const halves = h.split("::");
        if (halves.length > 2) return null;
        if (halves.length === 1) {
            const words = parseGroupList(halves[0]);
            return (words && words.length === 8) ? words : null;
        }
        const left = parseGroupList(halves[0]);
        const right = parseGroupList(halves[1]);
        if (!left || !right) return null;
        const missing = 8 - (left.length + right.length);
        return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
    }

    function extractIpv4FromMappedIpv6(words) {
        if (
            Array.isArray(words) && words.length === 8 &&
            words[0] === 0 && words[1] === 0 && words[2] === 0 &&
            words[3] === 0 && words[4] === 0 && words[5] === 0xffff
        ) {
            return [(words[6] >> 8) & 0xff, words[6] & 0xff, (words[7] >> 8) & 0xff, words[7] & 0xff];
        }
        return null;
    }

    function isRestrictedIpv4Octets(v4, allowLoopback = false) {
        const [a, b, c] = v4;
        if (a === 127) return !allowLoopback;
        if (a === 0 || a === 10 || a >= 224) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
        if (a === 192 && b === 88 && c === 99) return true;
        if (a === 192 && b === 168) return true;
        if (a === 198 && (b === 18 || b === 19)) return true;
        if (a === 198 && b === 51 && c === 100) return true;
        if (a === 203 && b === 0 && c === 113) return true;
        return false;
    }

    function isRestrictedIpv6Words(v6, allowLoopback = false) {
        const isZeroPrefix6 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
        if (isZeroPrefix6 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) return !allowLoopback;
        const mapped4 = extractIpv4FromMappedIpv6(v6);
        if (mapped4) return isRestrictedIpv4Octets(mapped4, allowLoopback);
        if ((v6[0] & 0xe000) !== 0x2000) return true;
        if (v6[0] === 0x2001) {
            if (v6[1] === 0x0000 || v6[1] === 0x0db8) return true;
            if (v6[1] === 0x0002 && v6[2] === 0x0000) return true;
            if ((v6[1] & 0xfff0) === 0x0010) return true;
        }
        if (v6[0] === 0x2002) return true;
        if (v6[0] === 0x3fff && (v6[1] & 0xf000) === 0x0000) return true;
        return false;
    }

    function isLoopbackHost(rawHost) {
        const h = String(rawHost ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (!h) return false;
        if (h === "localhost" || h.endsWith(".localhost")) return true;
        const v4 = parseIpv4Octets(h);
        if (v4) return v4[0] === 127;
        const v6 = parseIpv6Words(h);
        if (v6) {
            if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) {
                return true;
            }
            const mapped4 = extractIpv4FromMappedIpv6(v6);
            return Boolean(mapped4 && mapped4[0] === 127);
        }
        return false;
    }

    function isRestrictedNonPublicHost(rawHost, allowLoopback = false) {
        const h = String(rawHost ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        if (!h) return true;
        if (isLoopbackHost(h)) return !allowLoopback;
        const v4 = parseIpv4Octets(h);
        if (v4) return isRestrictedIpv4Octets(v4, allowLoopback);
        if (h.includes(":")) {
            const v6 = parseIpv6Words(h);
            return v6 ? isRestrictedIpv6Words(v6, allowLoopback) : true;
        }
        return false;
    }

    function normalizeStationUrl(rawUrl, allowLoopbackHttp = false) {
        const clean = String(rawUrl ?? "").trim().replace(/\/+$/, "");
        if (!clean || clean.length > 160) throw new Error("Enter a valid Station web address (https://...).");
        for (let i = 0; i < clean.length; i++) {
            const code = clean.charCodeAt(i);
            if (code <= 32 || code >= 127) throw new Error("Station web address contains invalid characters.");
        }
        let u;
        try { u = new URL(clean); } catch (e) {
            throw new Error("Invalid Station web address (e.g. https://station.nahkahmotors.com).");
        }
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && scheme !== "http:") throw new Error("Station web address must start with https://.");
        if (u.username || u.password || u.search || u.hash) {
            throw new Error("Station web address cannot include login details, ?query, or #fragment.");
        }
        const bareHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (!bareHost || bareHost.startsWith(".") || bareHost.endsWith(".") || bareHost.includes("..") || bareHost.includes("%")) {
            throw new Error("Invalid Station domain name.");
        }
        if (bareHost.includes(":") && !parseIpv6Words(bareHost)) throw new Error("Invalid Station IPv6 address.");
        const isLoop = isLoopbackHost(bareHost);
        if (isLoop && !allowLoopbackHttp) throw new Error("Localhost Station addresses are disabled.");
        if (scheme === "http:" && !(isLoop && allowLoopbackHttp)) throw new Error("Public Station addresses must use https://.");
        if (isRestrictedNonPublicHost(bareHost, allowLoopbackHttp)) {
            throw new Error("Station address cannot target a private network IP.");
        }
        if (!isLoop && !bareHost.includes(".") && !bareHost.includes(":")) {
            throw new Error("Public Station address must use a valid domain name.");
        }
        let basePath = (u.pathname || "").replace(/\/+$/, "");
        if (basePath.split("/").includes("..")) throw new Error("Station path cannot contain '..'.");
        if (basePath.endsWith("/station/v1")) basePath = basePath.slice(0, -11);
        const defPort = scheme === "https:" ? "443" : "80";
        const portPart = (u.port && u.port !== defPort) ? `:${u.port}` : "";
        const fmtHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
        return `${scheme}//${fmtHost}${portPart}${basePath}`;
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = false) {
        const s = String(rawUrl ?? "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function coerceStationInputUrl(rawUrl, allowLoopbackHttp = true) {
        let s = String(rawUrl ?? "").trim();
        if (!s) throw new Error("Enter a Station web address (https://...).");
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
            const hostPart = s.split("/")[0];
            const hostCand = (hostPart.startsWith("[") && hostPart.includes("]"))
                ? hostPart.slice(0, hostPart.indexOf("]") + 1)
                : hostPart.split(":")[0];
            s = ((allowLoopbackHttp && isLoopbackHost(hostCand)) ? "http://" : "https://") + s;
        }
        return normalizeStationUrl(s, allowLoopbackHttp);
    }

    function isLoopbackStationUrl(rawUrl) {
        try { return isLoopbackHost(new URL(String(rawUrl ?? "").trim()).hostname); } catch (e) { return false; }
    }

    function inspectStationUrlBinding(connectedUrl, reportedPublicUrl) {
        const normConn = normalizeStationUrl(connectedUrl, true);
        const rawPub = String(reportedPublicUrl ?? "").trim();
        if (!rawPub) return { ok: true, bindUrl: "", privateUnbound: true, reason: "" };
        let bindUrl = "";
        try {
            bindUrl = normalizeStationUrl(rawPub, true);
        } catch (err) {
            return { ok: false, bindUrl: "", privateUnbound: false, reason: "Station reported an invalid public web address." };
        }
        if (normConn === bindUrl) return { ok: true, bindUrl, privateUnbound: false, reason: "" };
        return {
            ok: false,
            bindUrl,
            privateUnbound: false,
            reason: `Connected address (${normConn}) does not match this Station's Vault-signed address (${bindUrl}).`
        };
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0n, stationUrl = "", preferredRail = "", memo = "" }) {
        const cleanR = String(recipientAddress ?? "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanR)) {
            throw new Error("Payment link requires a valid Bitcoin (bc1p...) recipient address.");
        }
        const amtBig = amountNah ? (parseStrictNahAmount(amountNah) ?? 0n) : 0n;
        const normSt = stationUrl ? normalizeStationUrl(stationUrl, true) : "";
        const rail = truncateUtf8Str(preferredRail, 32).toUpperCase();
        const cleanMemo = truncateUtf8Str(memo, 80);

        const qParts = [];
        if (amtBig > 0n) qParts.push(`amount=${amtBig.toString()}`);
        if (normSt) qParts.push(`station=${encodeURIComponent(normSt)}`);
        if (rail) qParts.push(`rail=${encodeURIComponent(rail)}`);
        if (cleanMemo) qParts.push(`memo=${encodeURIComponent(cleanMemo)}`);
        const rawUri = `nah:${cleanR}` + (qParts.length ? `?${qParts.join("&")}` : "");
        return rawUri.replace(/\(/g, "%28").replace(/\)/g, "%29");
    }

    function encodeNahWebQrUrl(rawNahUri) {
        const cleanUri = String(rawNahUri ?? "").trim();
        let base = "https://pay.nahkahmotors.com/";
        try {
            if (window.location && (window.location.protocol === "https:" || window.location.protocol === "http:")) {
                base = `${window.location.origin}${window.location.pathname || "/"}`;
            }
        } catch (e) {}
        return `${base}#${cleanUri}`;
    }

    function tryDecodePercentOnce(s) {
        try { return decodeURIComponent(s); } catch (e) { return s; }
    }

    function unwrapNahPaymentInput(rawInput) {
        let s = String(rawInput ?? "").trim();
        if (!s) return "";

        const mdMatch = MARKDOWN_ZAP_LINK_RE.exec(s);
        if (mdMatch && mdMatch[1]) s = mdMatch[1].trim();

        if (/^https?:\/\//i.test(s)) {
            try {
                const u = new URL(s);
                if (u.hash && u.hash.length > 1) {
                    const h = u.hash.slice(1).trim();
                    const decH = /^nah%3a/i.test(h) ? tryDecodePercentOnce(h) : h;
                    if (/^(?:nah:|bitcoin:|bc1|tb1|bcrt1|[13])/i.test(decH)) s = decH;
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

        if (s.startsWith("#")) s = s.slice(1).trim();
        if (/^(?:nah|bitcoin)%3a/i.test(s)) s = tryDecodePercentOnce(s);
        return s.trim();
    }

    function makeBareAddressDecodedUri(cleanAddr) {
        return {
            recipient_address: cleanAddr,
            amount_nah: 0,
            amount_nah_big: 0n,
            station_url: "",
            preferred_rail: "",
            memo: "",
            is_local_station: true,
            nah_uri: `nah:${cleanAddr}`
        };
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const unwrapped = unwrapNahPaymentInput(rawInput);
        if (!unwrapped || unwrapped.length > 1024) {
            throw new Error("Enter a valid #nah: link, nah: link, or bc1p... Bitcoin address.");
        }

        if (/^bitcoin:/i.test(unwrapped)) {
            const body = unwrapped.slice(8).replace(/^\/+/, "");
            const [bAddr, bQs = ""] = body.split("?");
            if (bQs && /(?:^|&)amount=/i.test(bQs)) {
                throw new Error("That is a BTC-priced bitcoin: QR — scan a nah: QR or paste the bc1p address and enter whole-number nahs.");
            }
            const addrErr = explainInvalidRecipientAddress(bAddr);
            if (addrErr) throw new Error(addrErr);
            return makeBareAddressDecodedUri(bAddr.trim().toLowerCase());
        }

        if (!/^nah:/i.test(unwrapped)) {
            if (/^[a-z][a-z0-9+.-]*:/i.test(unwrapped)) {
                throw new Error("Payment link must start with nah: (or a #nah: web link) followed by a bc1p... address.");
            }
            const addrPartOnly = unwrapped.split("?")[0].trim();
            const addrErr = explainInvalidRecipientAddress(addrPartOnly);
            if (addrErr) throw new Error(addrErr);
            if (!unwrapped.includes("?")) return makeBareAddressDecodedUri(addrPartOnly.toLowerCase());
        }

        const withoutScheme = /^nah:/i.test(unwrapped) ? unwrapped.slice(4).replace(/^\/+/, "") : unwrapped;
        const qIdx = withoutScheme.indexOf("?");
        const rawAddrPart = tryDecodePercentOnce(qIdx >= 0 ? withoutScheme.slice(0, qIdx) : withoutScheme).trim();
        const qs = qIdx >= 0 ? withoutScheme.slice(qIdx + 1) : "";

        const addrErr = explainInvalidRecipientAddress(rawAddrPart);
        if (addrErr) throw new Error(addrErr);
        const cleanR = rawAddrPart.toLowerCase();

        const qMap = new Map();
        if (qs) {
            const rawPairs = qs.split("&").filter(Boolean);
            if (rawPairs.length > 8) throw new Error("Payment QR link has too many options.");
            for (const pair of rawPairs) {
                const eqIdx = pair.indexOf("=");
                const rawK = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
                const rawV = eqIdx >= 0 ? pair.slice(eqIdx + 1) : "";
                let k;
                let v;
                try {
                    k = decodeURIComponent(rawK.replace(/\+/g, " ")).trim().toLowerCase();
                    v = decodeURIComponent(rawV.replace(/\+/g, " ")).trim();
                } catch (e) {
                    throw new Error("Payment QR link could not be read.");
                }
                if (!k || (!v && k !== "memo")) throw new Error("Payment QR link contains an empty option.");
                if (!ALLOWED_URI_KEYS.has(k)) throw new Error(`Unsupported payment QR option '${truncateUtf8Str(k, 16)}'.`);
                if (qMap.has(k)) throw new Error(`Duplicate payment QR option '${truncateUtf8Str(k, 16)}'.`);
                qMap.set(k, v);
            }
        }

        let amtBig = 0n;
        if (qMap.has("amount")) {
            const parsedAmt = parseStrictNahAmount(qMap.get("amount"));
            if (!parsedAmt) {
                throw new Error("Payment QR amount must be a whole number between 1 and 85,300,000,000,000 nahs.");
            }
            amtBig = parsedAmt;
        }
        const stUrl = qMap.has("station") ? normalizeOptionalStationUrl(qMap.get("station"), allowLoopbackHttp) : "";
        const locUrl = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";
        const prefRail = qMap.has("rail") ? truncateUtf8Str(qMap.get("rail"), 32).toUpperCase() : "";
        const memo = qMap.has("memo") ? truncateUtf8Str(qMap.get("memo"), 80) : "";

        return {
            recipient_address: cleanR,
            amount_nah: toJsonSafeInt(amtBig),
            amount_nah_big: amtBig,
            station_url: stUrl,
            preferred_rail: prefRail,
            memo,
            is_local_station: Boolean(!stUrl || (locUrl && stUrl === locUrl)),
            nah_uri: encodeNahPaymentUri({
                recipientAddress: cleanR,
                amountNah: amtBig,
                stationUrl: stUrl,
                preferredRail: prefRail,
                memo
            })
        };
    }

    function tryParseNahInput(rawInput, localStationUrl = "", strictUri = false) {
        const trimmed = String(rawInput ?? "").trim();
        if (!trimmed) return { isUri: false, decoded: null, address: "", rawAddress: "" };
        const unwrapped = unwrapNahPaymentInput(trimmed);
        const looksLikeUri = Boolean(
            trimmed.startsWith("#") ||
            MARKDOWN_ZAP_LINK_RE.test(trimmed) ||
            /^(?:nah|bitcoin|https?):/i.test(trimmed) ||
            /^(?:nah|bitcoin):/i.test(unwrapped) ||
            unwrapped.includes("?")
        );

        if (looksLikeUri) {
            try {
                const dec = decodeNahPaymentUri(trimmed, localStationUrl, true);
                return { isUri: true, decoded: dec, address: dec.recipient_address, rawAddress: dec.recipient_address };
            } catch (err) {
                if (strictUri) throw err;
                return { isUri: false, decoded: null, address: "", rawAddress: unwrapped.toLowerCase() };
            }
        }
        const candLow = unwrapped.toLowerCase();
        return { isUri: false, decoded: null, address: candLow, rawAddress: candLow };
    }

    // --- 5. NETWORK TRANSPORT, EXPLORER CLIENTS, SEED WORDLIST & BIP-86 VAULT ---
    function normalizeExplorerAddress(addr) {
        const s = String(addr ?? "").trim();
        return /^(?:bc1|tb1|bcrt1)/i.test(s) ? s.toLowerCase() : s;
    }

    function isPaginatedExplorerEnvelope(obj, arrLen) {
        if (!obj || typeof obj !== "object") return false;
        for (const k of PAGINATION_FLAG_KEYS) if (obj[k]) return true;
        const tot = Number(obj.total ?? obj.total_count ?? -1);
        if (Number.isFinite(tot) && tot > arrLen) return true;
        const lim = Number(obj.limit ?? obj.page_size ?? -1);
        return Boolean(Number.isFinite(lim) && lim > 0 && lim <= arrLen);
    }

    function markSessionOutpointsSpent(outpoints) {
        for (const rawOp of (outpoints || [])) {
            const parsed = parseOutpointFields(rawOp);
            if (parsed) spentSessionOutpoints.add(parsed.outpoint);
        }
    }

    function clearSessionOutpointsSpent() {
        spentSessionOutpoints = new Set();
    }

    function isSessionOutpointSpent(op) {
        return spentSessionOutpoints.has(String(op ?? "").trim().toLowerCase());
    }

    async function requestRawWithTimeout(url, opts = {}, timeoutMs = 10000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(1500, Number(timeoutMs) || 10000));
        try {
            return await fetch(url, { ...opts, signal: ctrl.signal });
        } catch (err) {
            if (err && err.name === "AbortError") {
                const tErr = new Error("Network request timed out — check your connection and retry.");
                tErr.isTimeout = true;
                throw tErr;
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchOkResponse(url, opts = {}, timeoutMs = 10000) {
        const res = await requestRawWithTimeout(url, opts, timeoutMs);
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return res;
    }

    async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 10000) {
        return await (await fetchOkResponse(url, opts, timeoutMs)).json();
    }

    async function fetchTextWithTimeout(url, opts = {}, timeoutMs = 10000) {
        return await (await fetchOkResponse(url, opts, timeoutMs)).text();
    }

    async function fetchCachedJson(cacheMap, cacheKey, ttlMs, url, timeoutMs = 8500, isValid = null, maxEntries = TX_CACHE_MAX) {
        const cached = readTimedCache(cacheMap, cacheKey, ttlMs);
        if (cached) return cached;
        try {
            const data = await fetchJsonWithTimeout(url, {}, timeoutMs);
            if (data && typeof data === "object" && (!isValid || isValid(data))) {
                writeTimedCache(cacheMap, cacheKey, data, maxEntries);
                return data;
            }
        } catch (e) {}
        return null;
    }

    function readIndexerHeightField(obj) {
        return Math.floor(Number(
            (obj && (obj.synced_block || obj.block_height || obj.height || obj.tip_height || obj.synced_height)) || 0
        ));
    }

    async function fetchMempoolTipHeight(force = false) {
        if (!force && cachedMempoolTip.value > 0 && (Date.now() - cachedMempoolTip.fetchedAt) < TIP_CACHE_TTL_MS) {
            return cachedMempoolTip.value;
        }
        const h = Number((await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/blocks/tip/height`, {}, 9000)).trim());
        if (!Number.isSafeInteger(h) || h < Number(NAH_RUNE_BLOCK)) {
            throw new Error("Bitcoin timechain block height is temporarily unavailable.");
        }
        cachedMempoolTip = { value: h, fetchedAt: Date.now() };
        return h;
    }

    async function fetchNahIndexerTipHeight(force = false) {
        if (!force && cachedNahIndexerTip.value > 0 && (Date.now() - cachedNahIndexerTip.fetchedAt) < TIP_CACHE_TTL_MS) {
            return cachedNahIndexerTip.value;
        }
        const h = readIndexerHeightField(await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/status`, {}, 9000));
        if (!Number.isSafeInteger(h) || h < Number(NAH_RUNE_BLOCK)) {
            throw new Error("nah-core block height is temporarily unavailable.");
        }
        cachedNahIndexerTip = { value: h, fetchedAt: Date.now() };
        return h;
    }

    async function resolveConsensusTipHeight() {
        const [tipHeight, statusNahTip] = await Promise.all([
            fetchMempoolTipHeight().catch(() => 0),
            fetchNahIndexerTipHeight().catch(() => 0)
        ]);
        return (tipHeight > 0 && statusNahTip > 0) ? Math.min(tipHeight, statusNahTip) : (statusNahTip || tipHeight);
    }

    async function fetchMempoolTx(txid) {
        const clean = cleanHex64(txid);
        return clean
            ? await fetchCachedJson(MEMPOOL_TX_CACHE, clean, TX_CACHE_TTL_MS, `${MEMPOOL_API_BASE}/tx/${clean}`, 9000)
            : null;
    }

    async function fetchMempoolTxHex(txid) {
        const clean = cleanHex64(txid);
        if (!clean) return "";
        const cached = readTimedCache(MEMPOOL_HEX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const hex = (await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/hex`, {}, 9000)).trim().toLowerCase();
            if (isEvenHexStr(hex)) {
                writeTimedCache(MEMPOOL_HEX_CACHE, clean, hex);
                return hex;
            }
        } catch (e) {}
        return "";
    }

    async function fetchMempoolTxStatus(txid) {
        const clean = cleanHex64(txid);
        return clean
            ? await fetchCachedJson(MEMPOOL_STATUS_CACHE, clean, STATUS_CACHE_TTL_MS, `${MEMPOOL_API_BASE}/tx/${clean}/status`, 8000)
            : null;
    }

    async function fetchMempoolOutspend(txid, vout) {
        const clean = cleanHex64(txid);
        const vo = Number(vout);
        if (!clean || !Number.isInteger(vo) || vo < 0) return null;
        return await fetchCachedJson(
            MEMPOOL_OUTSPEND_CACHE,
            `${clean}:${vo}`,
            STATUS_CACHE_TTL_MS,
            `${MEMPOOL_API_BASE}/tx/${clean}/outspend/${vo}`,
            8000,
            (sp) => typeof sp.spent === "boolean"
        );
    }

    async function fetchNahIndexerTx(txid) {
        const clean = cleanHex64(txid);
        if (!clean) return null;
        const cached = readTimedCache(NAH_TX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) {
            if (!cached.notFound) return cached;
            const nfEntry = NAH_TX_CACHE.get(clean);
            if (nfEntry && (Date.now() - nfEntry.at) <= STATUS_CACHE_TTL_MS) return cached;
            NAH_TX_CACHE.delete(clean);
        }
        try {
            const res = await requestRawWithTimeout(`${EXPLORER_API_BASE}/tx/${clean}`, {}, 8500);
            if (res.status === 404) {
                const nf = { notFound: true };
                writeTimedCache(NAH_TX_CACHE, clean, nf);
                return nf;
            }
            if (!res.ok) return null;
            const data = await res.json();
            if (data && typeof data === "object") {
                if (data.error) {
                    if (/not\s*found/i.test(String(data.error))) {
                        const nf = { notFound: true };
                        writeTimedCache(NAH_TX_CACHE, clean, nf);
                        return nf;
                    }
                    return null;
                }
                writeTimedCache(NAH_TX_CACHE, clean, data);
                return data;
            }
        } catch (e) {}
        return null;
    }

    async function fetchNahAddressCached(address) {
        const normAddr = normalizeExplorerAddress(address);
        if (!normAddr) return null;
        return await fetchCachedJson(
            NAH_ADDR_CACHE,
            normAddr,
            ADDR_CACHE_TTL_MS,
            `${EXPLORER_API_BASE}/address/${encodeURIComponent(normAddr)}`,
            10000,
            (d) => Array.isArray(d.utxos),
            128
        );
    }

    async function fetchMempoolAddressTxs(address) {
        const clean = normalizeExplorerAddress(address);
        const data = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(clean)}/txs`, {}, 10000);
        return Array.isArray(data) ? data : [];
    }

    let WORDLIST = null;
    let wordlistPromise = null;
    const WORDLIST_MIRRORS = [
        "https://raw.githubusercontent.com/bitcoin/bips/master/bip-0039/english.txt",
        "https://cdn.jsdelivr.net/gh/bitcoin/bips@master/bip-0039/english.txt"
    ];

    function isWordlistReady() {
        return Array.isArray(WORDLIST) && WORDLIST.length === 2048;
    }

    async function ensureWordlistReady() {
        if (isWordlistReady()) return WORDLIST;
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            for (const url of WORDLIST_MIRRORS) {
                try {
                    const txt = await fetchTextWithTimeout(url, {}, 8000);
                    const norm = txt.replace(/\r\n/g, "\n").trim() + "\n";
                    if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                        WORDLIST = Object.freeze(norm.trim().split("\n"));
                        return WORDLIST;
                    }
                } catch (e) {}
            }
            throw new Error("Could not load the verified Bitcoin word list — check your internet connection and retry.");
        })();

        try { return await wordlistPromise; } finally { wordlistPromise = null; }
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isWordlistReady()) return [];
        const clean = String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");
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
        if (!isWordlistReady()) return "abcdefghijklmnopqrstuvwxyz".split("");
        const clean = String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return "abcdefghijklmnopqrstuvwxyz".split("");
        const nextSet = new Set();
        const pLen = clean.length;
        for (let i = 0; i < WORDLIST.length; i++) {
            const w = WORDLIST[i];
            if (w.length > pLen && w.startsWith(clean)) nextSet.add(w[pLen]);
        }
        return Array.from(nextSet);
    }

    function sanitizeSeedWords(wordsOrPhrase) {
        const raw = Array.isArray(wordsOrPhrase) ? wordsOrPhrase.join(" ") : String(wordsOrPhrase ?? "");
        return raw.normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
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
        for (let i = 0; i < entBytes.length; i++) entBytes[i] = parseInt(bits.slice(i * 8, (i + 1) * 8), 2);
        const hash = await sha256(entBytes);
        const hashBits = hash[0].toString(2).padStart(8, "0").slice(0, csBits);
        zeroize(entBytes, hash);
        return bits.slice(entBits) === hashBits;
    }

    async function mnemonicBytesToSeed(utf8PhraseBytes) {
        assertCipherApiReady();
        const keyMat = await cipherApi.subtle.importKey("raw", utf8PhraseBytes, "PBKDF2", false, ["deriveBits"]);
        const bits = await cipherApi.subtle.deriveBits(
            { name: "PBKDF2", salt: utf8Bytes("mnemonic"), iterations: 2048, hash: "SHA-512" },
            keyMat,
            512
        );
        return new Uint8Array(bits);
    }

    function compressedPubkey(privBytes) {
        const [x, y] = pointMul(bytesToBigInt(privBytes));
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
        const il = bytesToBigInt(I.subarray(0, 32));
        if (il >= N) { zeroize(I); throw new Error("Invalid wallet child key >= N."); }
        const childScalar = mod(il + bytesToBigInt(priv), N);
        if (childScalar === 0n) { zeroize(I); throw new Error("Invalid zero wallet child key."); }
        const outPriv = bigIntTo32Bytes(childScalar);
        const outChain = I.slice(32, 64);
        zeroize(I);
        return { priv: outPriv, chainCode: outChain };
    }

    async function deriveBip86LeafPriv(seed64) {
        const H = 0x80000000;
        const I = await hmacSha512(utf8Bytes("Bitcoin seed"), seed64);
        let node = { priv: I.slice(0, 32), chainCode: I.slice(32, 64) };
        zeroize(I);
        for (const idx of [86 + H, 0 + H, 0 + H, 0, 0]) {
            const next = await deriveChild(node.priv, node.chainCode, idx);
            zeroize(node.priv, node.chainCode);
            node = next;
        }
        zeroize(node.chainCode);
        return node.priv;
    }

    async function deriveTweakedTaprootKeyMaterial(utf8PhraseBytes, includePrivateScalar = false) {
        const seed = await mnemonicBytesToSeed(utf8PhraseBytes);
        let leafPriv = null;
        try {
            leafPriv = await deriveBip86LeafPriv(seed);
            const { d: dEven, px, evenPy, xOnlyBytes: internalXOnly } = evenYKeypair(leafPriv, "Invalid derived wallet key.");
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak >= N.");

            const tweakedPt = pointAdd([px, evenPy], pointMul(t));
            if (!tweakedPt) throw new Error("Invalid TapTweak point.");
            const [qx, qy] = tweakedPt;
            const outputXOnly = bigIntTo32Bytes(qx);
            const account = {
                type: "TAPROOT (BIP-86)",
                address: encodeBech32mP2tr(outputXOnly),
                internalPubkeyHex: bytesToHex(internalXOnly),
                outputPubkeyHex: bytesToHex(outputXOnly)
            };
            if (!includePrivateScalar) return { account, tweakedPriv32: null };
            let tweakedScalar = mod(dEven + t, N);
            if ((qy & 1n) !== 0n) tweakedScalar = N - tweakedScalar;
            return { account, tweakedPriv32: bigIntTo32Bytes(tweakedScalar) };
        } finally {
            zeroize(seed, leafPriv);
        }
    }

    function evaluatePasswordStrength(pwd) {
        const s = String(pwd ?? "").normalize("NFC");
        if (s.length > 128) {
            return { valid: false, score: 1, label: "Too Long (Max 128 chars)", tone: "err", hint: "Password cannot exceed 128 characters." };
        }
        const spaceWarn = (s.length > 0 && s !== s.trim()) ? " ⚠️ Starts or ends with a space!" : "";
        if (s.length < 8) {
            return { valid: false, score: 1, label: "Too Short (Min 8 chars)", tone: "err", hint: "Use at least 8 characters to protect your Pocket." + spaceWarn };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, score: 1, label: "Too Common / Unsafe", tone: "err", hint: "Avoid simple sequences or repeated characters." + spaceWarn };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;
        if (s.length >= 12 && variety >= 3) {
            return { valid: true, score: 3, label: "🛡️ Strong Pocket Password", tone: "ok", hint: "Password-locked on this device." + spaceWarn };
        }
        return { valid: true, score: 2, label: "✓ Good Password", tone: "warn", hint: "Valid password (12+ chars with numbers/symbols is even stronger)." + spaceWarn };
    }

    async function deriveVaultAesKey(pwdBytes, salt, iterations, usages) {
        const baseKey = await cipherApi.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
        return await cipherApi.subtle.deriveKey(
            { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
            baseKey,
            { name: "AES-GCM", length: 256 },
            false,
            usages
        );
    }

    async function decryptVaultAndDerive(aesKey, ivBytes, ctBytes, includePrivateScalar = false) {
        let plainBytes = null;
        try {
            plainBytes = new Uint8Array(
                await cipherApi.subtle.decrypt(
                    { name: "AES-GCM", iv: ivBytes, additionalData: utf8Bytes(POCKET_VAULT_AAD) },
                    aesKey,
                    ctBytes
                )
            );
            return await deriveTweakedTaprootKeyMaterial(plainBytes, includePrivateScalar);
        } finally {
            zeroize(plainBytes);
        }
    }

    let sessionAesKey = null;
    let sessionVaultIv = null;
    let sessionVaultCt = null;
    let sessionExpiresAt = 0;
    let sessionTimer = null;
    let tabHiddenAt = 0;
    let autoLockCallback = null;
    let ramFailures = 0;
    let ramLockoutUntil = 0;
    let isVaultBusy = false;

    function isValidVaultEnvelope(v) {
        return Boolean(
            v && typeof v === "object" &&
            Number(v.v) === 1 &&
            Number.isInteger(Number(v.iterations)) &&
            Number(v.iterations) >= 100000 && Number(v.iterations) <= 10000000 &&
            isHexStr(v.salt, 64) &&
            isHexStr(v.iv, 24) &&
            typeof v.ct === "string" && v.ct.length >= 32 && isEvenHexStr(v.ct)
        );
    }

    function hasStoredVault() {
        try {
            const raw = localStorage.getItem(POCKET_VAULT_STORAGE_KEY);
            if (!raw) return false;
            if (!isValidVaultEnvelope(JSON.parse(raw))) {
                localStorage.removeItem(POCKET_VAULT_STORAGE_KEY);
                return false;
            }
            return true;
        } catch (e) {
            try { localStorage.removeItem(POCKET_VAULT_STORAGE_KEY); } catch (err) {}
            return false;
        }
    }

    function getGuardState() {
        let sf = 0;
        let sl = 0;
        try {
            const raw = localStorage.getItem(POCKET_GUARD_STORAGE_KEY);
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

    function setGuardState(failures, lockoutUntil) {
        ramFailures = Math.max(0, Math.floor(Number(failures) || 0));
        ramLockoutUntil = Math.max(0, Math.floor(Number(lockoutUntil) || 0));
        try {
            if (ramFailures === 0 && ramLockoutUntil === 0) {
                localStorage.removeItem(POCKET_GUARD_STORAGE_KEY);
            } else {
                localStorage.setItem(POCKET_GUARD_STORAGE_KEY, JSON.stringify({ failures: ramFailures, lockoutUntil: ramLockoutUntil }));
            }
        } catch (e) {}
    }

    function lockSessionRamKey() {
        sessionAesKey = null;
        zeroize(sessionVaultIv, sessionVaultCt);
        sessionVaultIv = null;
        sessionVaultCt = null;
        sessionExpiresAt = 0;
        tabHiddenAt = 0;
        if (sessionTimer) {
            clearTimeout(sessionTimer);
            sessionTimer = null;
        }
    }

    function triggerSessionAutoLock() {
        const hadSession = Boolean(sessionAesKey);
        lockSessionRamKey();
        if (hadSession && typeof autoLockCallback === "function") autoLockCallback();
    }

    function isSessionUnlocked() {
        if (!sessionAesKey || !sessionVaultIv || !sessionVaultCt) return false;
        if (Date.now() > sessionExpiresAt) {
            triggerSessionAutoLock();
            return false;
        }
        return true;
    }

    function refreshSessionTimeout(onAutoLock) {
        if (typeof onAutoLock === "function") autoLockCallback = onAutoLock;
        sessionExpiresAt = Date.now() + SESSION_IDLE_MS;
        if (sessionTimer) clearTimeout(sessionTimer);
        sessionTimer = setTimeout(triggerSessionAutoLock, SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!sessionAesKey && sessionExpiresAt === 0) return;
        if (document.hidden) {
            tabHiddenAt = Date.now();
        } else {
            const now = Date.now();
            const expired = (sessionExpiresAt > 0 && now > sessionExpiresAt) || (tabHiddenAt > 0 && (now - tabHiddenAt) > BACKGROUND_LOCK_MS);
            tabHiddenAt = 0;
            if (expired) triggerSessionAutoLock();
        }
    });

    window.addEventListener("pagehide", () => {
        if (sessionAesKey) triggerSessionAutoLock();
    });

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        setGuardState(0, 0);
        try { localStorage.removeItem(POCKET_VAULT_STORAGE_KEY); } catch (e) {}
    }

    async function importAndEncryptTaprootWallet(wordsOrPhrase, password, persistToStorage = true) {
        assertCipherApiReady();
        if (isVaultBusy) throw new Error("Pocket locking is already in progress — please wait.");
        const normPwd = String(password ?? "").normalize("NFC");
        const pwdCheck = evaluatePasswordStrength(normPwd);
        if (!pwdCheck.valid) throw new Error(`${pwdCheck.label}: ${pwdCheck.hint}`);

        const words = sanitizeSeedWords(wordsOrPhrase);
        if (words.length !== 12 && words.length !== 24) {
            throw new Error(`Select 12 or 24 seed words (${words.length} selected).`);
        }
        if (!(await validateMnemonic(words))) {
            throw new Error("Those seed words have a typo or wrong word order — check your paper backup carefully.");
        }

        isVaultBusy = true;
        let plainBytes = null;
        let pwdBytes = null;
        try {
            plainBytes = utf8Bytes(words.join(" "));
            words.fill("");
            const { account } = await deriveTweakedTaprootKeyMaterial(plainBytes, false);

            const salt = cipherApi.getRandomValues(new Uint8Array(32));
            const iv = cipherApi.getRandomValues(new Uint8Array(12));
            pwdBytes = utf8Bytes(normPwd);
            const aesKey = await deriveVaultAesKey(pwdBytes, salt, PBKDF2_ROUNDS, ["encrypt", "decrypt"]);
            const ctBytes = new Uint8Array(
                await cipherApi.subtle.encrypt(
                    { name: "AES-GCM", iv, additionalData: utf8Bytes(POCKET_VAULT_AAD) },
                    aesKey,
                    plainBytes
                )
            );

            sessionAesKey = aesKey;
            sessionVaultIv = new Uint8Array(iv);
            sessionVaultCt = new Uint8Array(ctBytes);
            sessionExpiresAt = Date.now() + SESSION_IDLE_MS;
            setGuardState(0, 0);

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
                    const serialized = JSON.stringify(vaultObj);
                    localStorage.setItem(POCKET_VAULT_STORAGE_KEY, serialized);
                    persisted = localStorage.getItem(POCKET_VAULT_STORAGE_KEY) === serialized;
                } catch (e) {
                    persisted = false;
                }
            } else {
                try { localStorage.removeItem(POCKET_VAULT_STORAGE_KEY); } catch (e) {}
            }
            return { account, persisted };
        } finally {
            isVaultBusy = false;
            zeroize(plainBytes, pwdBytes);
        }
    }

    async function unlockStoredTaprootWallet(password) {
        assertCipherApiReady();
        if (isVaultBusy) throw new Error("Unlock is already in progress — please wait.");
        const normPwd = String(password ?? "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password.");
        if (normPwd.length > 128) throw new Error("Password cannot exceed 128 characters.");

        let vaultObj = null;
        try {
            const raw = localStorage.getItem(POCKET_VAULT_STORAGE_KEY);
            if (raw) vaultObj = JSON.parse(raw);
        } catch (e) {
            vaultObj = null;
        }
        if (!isValidVaultEnvelope(vaultObj)) {
            wipeStoredVaultAndSession();
            const corruptErr = new Error("Saved Pocket data was missing or damaged and has been reset — re-import your 12 paper backup words.");
            corruptErr.vaultWiped = true;
            throw corruptErr;
        }

        const guard = getGuardState();
        const now = Date.now();
        if (now < guard.lockoutUntil) {
            throw new Error(`Security pause active — wait ${Math.ceil((guard.lockoutUntil - now) / 1000)}s before trying again.`);
        }

        isVaultBusy = true;
        let salt = null;
        let iv = null;
        let ct = null;
        let pwdBytes = null;
        try {
            salt = hexToBytes(vaultObj.salt);
            iv = hexToBytes(vaultObj.iv);
            ct = hexToBytes(vaultObj.ct);
            pwdBytes = utf8Bytes(normPwd);

            const aesKey = await deriveVaultAesKey(pwdBytes, salt, Number(vaultObj.iterations), ["decrypt"]);
            const { account } = await decryptVaultAndDerive(aesKey, iv, ct, false);

            setGuardState(0, 0);
            sessionAesKey = aesKey;
            sessionVaultIv = new Uint8Array(iv);
            sessionVaultCt = new Uint8Array(ct);
            sessionExpiresAt = Date.now() + SESSION_IDLE_MS;
            return account;
        } catch (err) {
            const nextFailures = guard.failures + 1;
            const rem = MAX_UNLOCK_FAILURES - nextFailures;
            if (rem <= 0) {
                wipeStoredVaultAndSession();
                const wipeErr = new Error("🚨 5 wrong password tries reached! For your safety, the saved Pocket on this browser has been erased. Re-import using your 12 paper backup words.");
                wipeErr.vaultWiped = true;
                throw wipeErr;
            }
            const penaltyMs = nextFailures >= 2 ? Math.min(60000, Math.pow(2, nextFailures - 1) * 2000) : 0;
            setGuardState(nextFailures, Date.now() + penaltyMs);
            throw new Error(`Wrong password (${rem} ${rem === 1 ? "try" : "tries"} left before browser Pocket auto-erases).`);
        } finally {
            isVaultBusy = false;
            zeroize(salt, iv, ct, pwdBytes);
        }
    }

    async function signTaprootDigestsWithSession(digestsArray, expectedAddress = "") {
        assertCipherApiReady();
        if (isVaultBusy) throw new Error("Signing is already in progress — please wait.");
        if (!isSessionUnlocked()) throw new Error("Pocket locked due to inactivity — unlock with your password.");
        if (!Array.isArray(digestsArray) || digestsArray.length === 0) throw new Error("Nothing to sign.");

        isVaultBusy = true;
        let tweakedPriv32 = null;
        try {
            const derived = await decryptVaultAndDerive(sessionAesKey, sessionVaultIv, sessionVaultCt, true);
            tweakedPriv32 = derived.tweakedPriv32;

            const wantAddr = String(expectedAddress ?? "").trim().toLowerCase();
            if (wantAddr && derived.account.address !== wantAddr) {
                throw new Error("Unlocked Pocket key does not match the active wallet address — lock and unlock your Pocket.");
            }

            const sigs = [];
            for (const d32 of digestsArray) sigs.push(await signSchnorrBip340(d32, tweakedPriv32));
            return sigs;
        } finally {
            isVaultBusy = false;
            zeroize(tweakedPriv32);
        }
    }

    async function buildSignedStationAuth({ stationPubkeyHex, action, parts, serverTimeOffsetSec = 0, expectedAddress = "" }) {
        if (!isHexStr(stationPubkeyHex, 64)) throw new Error("Invalid Station signing public key.");
        const stPk32 = hexToBytes(stationPubkeyHex);
        if (!liftX(stPk32)) throw new Error("Invalid Station signing public key.");
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec || 0));
        const transcript = formatProtocolTranscript(action, ...(parts || []), String(ts));
        const digest32 = await taggedHash(STATION_AUTH_DOMAIN_TAG, stPk32, utf8Bytes("|"), utf8Bytes(transcript));
        const [sig64] = await signTaprootDigestsWithSession([digest32], expectedAddress);
        return { timestamp: ts, auth_sig_hex: bytesToHex(sig64) };
    }

    // --- 6. WIRE CODEC, TAG-22 RUNESTONE ENGINE & SINGLE-PASS POR VERIFIER ---
    function u32le(n) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, n >>> 0, true);
        return b;
    }

    function u64le(valBig) {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        const big = BigInt(valBig);
        dv.setUint32(0, Number(big & 0xffffffffn) >>> 0, true);
        dv.setUint32(4, Number((big >> 32n) & 0xffffffffn) >>> 0, true);
        return b;
    }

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
        return concatBytes(hexToBytes(txidHex).reverse(), u32le(vout));
    }

    function encodeTxOutBytes(valueBig, spkBytes) {
        return concatBytes(u64le(valueBig), encodeVarInt(spkBytes.length), spkBytes);
    }

    function encodeLeb128(numBig) {
        let v = BigInt(numBig);
        if (v < 0n) throw new Error("Transfer amount cannot be negative.");
        const out = [];
        while (true) {
            let b = Number(v & 0x7fn);
            v >>= 7n;
            if (v !== 0n) b |= 0x80;
            out.push(b);
            if (v === 0n) break;
        }
        return new Uint8Array(out);
    }

    function encodeNahRunestoneSpk(edictsList, totalOutputs, pointerOutputIndex = null) {
        const chunks = [];
        if (pointerOutputIndex !== null && pointerOutputIndex !== undefined) {
            const ptrVo = Number(pointerOutputIndex);
            if (!Number.isInteger(ptrVo) || ptrVo < 0 || ptrVo >= totalOutputs) {
                throw new Error("Invalid nah transfer pointer output.");
            }
            chunks.push(encodeLeb128(22n), encodeLeb128(BigInt(ptrVo)));
        }
        chunks.push(encodeLeb128(0n));
        let isFirst = true;
        for (const ed of (edictsList || [])) {
            const amtBig = BigInt(ed.amount);
            const vo = Number(ed.outputIndex);
            if (amtBig <= 0n) continue;
            if (!Number.isInteger(vo) || vo <= 0 || vo >= totalOutputs) {
                throw new Error("Safety Guard: nah transfer instruction targets an invalid output.");
            }
            chunks.push(
                encodeLeb128(isFirst ? NAH_RUNE_BLOCK : 0n),
                encodeLeb128(isFirst ? NAH_RUNE_TX : 0n),
                encodeLeb128(amtBig),
                encodeLeb128(BigInt(vo))
            );
            isFirst = false;
        }
        const payload = concatBytes(...chunks);
        const pushPrefix = payload.length < 76 ? new Uint8Array([payload.length]) : new Uint8Array([0x4c, payload.length]);
        const spk = concatBytes(new Uint8Array([0x6a, 0x5d]), pushPrefix, payload);
        if (payload.length > 80 || spk.length > MAX_OP_RETURN_RELAY_BYTES) {
            throw new Error("Transaction splits nahs into too many outputs for one standard Bitcoin timechain transaction.");
        }
        return spk;
    }

    function computeExactTaprootVsize(numInputs, outputsList) {
        let outsBytesLen = 0;
        for (const o of outputsList) {
            const spkLen = o.scriptPubKey.length;
            outsBytesLen += 8 + encodeVarInt(spkLen).length + spkLen;
        }
        const baseLen = 4 + encodeVarInt(numInputs).length + (numInputs * 41) + encodeVarInt(outputsList.length).length + outsBytesLen + 4;
        const witnessLen = baseLen + 2 + (numInputs * 66);
        return Math.ceil((baseLen * 3 + witnessLen) / 4);
    }

    function readVarInt(buf, off) {
        if (off >= buf.length) throw new Error("Incomplete Bitcoin transaction data.");
        const first = buf[off];
        if (first < 0xfd) return { val: first, next: off + 1 };
        if (first === 0xfd) {
            if (off + 3 > buf.length) throw new Error("Incomplete transaction length.");
            return { val: buf[off + 1] | (buf[off + 2] << 8), next: off + 3 };
        }
        if (first === 0xfe) {
            if (off + 5 > buf.length) throw new Error("Incomplete transaction length.");
            return { val: new DataView(buf.buffer, buf.byteOffset + off + 1, 4).getUint32(0, true), next: off + 5 };
        }
        throw new Error("Unsupported 64-bit count in transaction.");
    }

    function readUint64LE(buf, off) {
        const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
        return (BigInt(dv.getUint32(4, true)) << 32n) | BigInt(dv.getUint32(0, true));
    }

    function parseRawBitcoinTx(rawHex) {
        const buf = hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Bitcoin transaction data is too short.");
        let off = 0;
        const version = new DataView(buf.buffer, buf.byteOffset + off, 4).getInt32(0, true);
        off += 4;

        let isSegwit = false;
        if (buf[off] === 0x00 && buf[off + 1] === 0x01) {
            isSegwit = true;
            off += 2;
        }
        const vinStart = off;
        const vinCountInfo = readVarInt(buf, off);
        off = vinCountInfo.next;
        const inputs = [];
        for (let i = 0; i < vinCountInfo.val; i++) {
            if (off + 36 > buf.length) throw new Error("Incomplete transaction input.");
            const prevTxid = bytesToHex(buf.subarray(off, off + 32).slice().reverse());
            const prevVout = new DataView(buf.buffer, buf.byteOffset + off + 32, 4).getUint32(0, true);
            off += 36;
            const scriptLen = readVarInt(buf, off);
            off = scriptLen.next + scriptLen.val;
            if (off + 4 > buf.length) throw new Error("Incomplete input sequence.");
            const sequence = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, true);
            off += 4;
            inputs.push({ txid: prevTxid, vout: prevVout, sequence });
        }

        const voutCountInfo = readVarInt(buf, off);
        off = voutCountInfo.next;
        const outputs = [];
        for (let i = 0; i < voutCountInfo.val; i++) {
            if (off + 8 > buf.length) throw new Error("Incomplete transaction output.");
            const value = readUint64LE(buf, off);
            off += 8;
            const spkLen = readVarInt(buf, off);
            off = spkLen.next;
            if (off + spkLen.val > buf.length) throw new Error("Incomplete output address script.");
            outputs.push({ value, scriptPubKey: buf.slice(off, off + spkLen.val) });
            off += spkLen.val;
        }
        const voutEnd = off;

        const witnesses = [];
        if (isSegwit) {
            for (let i = 0; i < inputs.length; i++) {
                const wCnt = readVarInt(buf, off);
                off = wCnt.next;
                const stack = [];
                for (let j = 0; j < wCnt.val; j++) {
                    const itemLen = readVarInt(buf, off);
                    off = itemLen.next;
                    if (off + itemLen.val > buf.length) throw new Error("Incomplete transaction signature.");
                    stack.push(buf.slice(off, off + itemLen.val));
                    off += itemLen.val;
                }
                witnesses.push(stack);
            }
        }
        if (off + 4 > buf.length) throw new Error("Incomplete transaction locktime.");
        const locktimeBytes = buf.slice(off, off + 4);
        const locktime = new DataView(locktimeBytes.buffer, locktimeBytes.byteOffset, 4).getUint32(0, true);
        off += 4;
        if (off !== buf.length) throw new Error("Unexpected extra bytes in transaction.");

        const baseTxBytes = isSegwit
            ? concatBytes(buf.slice(0, 4), buf.subarray(vinStart, voutEnd), locktimeBytes)
            : buf.subarray(0, off);
        return { version, inputs, outputs, witnesses, locktime, baseTxBytes, fullTxBytes: buf };
    }

    async function computeRawTxid(rawHex) {
        return bytesToHex((await sha256d(parseRawBitcoinTx(rawHex).baseTxBytes)).reverse());
    }

    function decodeLeb128Stream(payload) {
        const vals = [];
        let pos = 0;
        while (pos < payload.length) {
            let n = 0n;
            let shift = 0n;
            while (true) {
                if (pos >= payload.length || shift > 127n) return null;
                const b = payload[pos++];
                const part = BigInt(b & 0x7f) << shift;
                if ((n | part) > MAX_U128) return null;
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

    function extractRunestonePayload(outputs) {
        for (const out of (outputs || [])) {
            const spk = out.scriptPubKey;
            if (!spk || spk.length < 2 || spk[0] !== 0x6a || spk[1] !== 0x5d) continue;
            const chunks = [];
            let pos = 2;
            while (pos < spk.length) {
                const op = spk[pos++];
                let dlen = 0;
                if (op <= 75) {
                    dlen = op;
                } else if (op === 0x4c || op === 0x4d || op === 0x4e) {
                    const nBytes = 1 << (op - 0x4c);
                    if (pos + nBytes > spk.length) return "CENOTAPH";
                    let v = 0;
                    for (let k = 0; k < nBytes; k++) v |= spk[pos + k] << (8 * k);
                    dlen = v >>> 0;
                    pos += nBytes;
                } else {
                    return "CENOTAPH";
                }
                if (pos + dlen > spk.length) return "CENOTAPH";
                chunks.push(spk.subarray(pos, pos + dlen));
                pos += dlen;
            }
            return concatBytes(...chunks);
        }
        return null;
    }

    function allocateRunestoneNahOutputs(outputs, inputNahBig = null) {
        const outs = Array.isArray(outputs) ? outputs : [];
        const nonOpret = [];
        for (let i = 0; i < outs.length; i++) {
            const spk = outs[i].scriptPubKey;
            if (!spk || spk[0] !== 0x6a) nonOpret.push(i);
        }
        const nonOpretSet = new Set(nonOpret);
        const firstNonOpret = nonOpret.length ? nonOpret[0] : null;
        const payload = extractRunestonePayload(outs);

        const known = inputNahBig !== null && inputNahBig !== undefined;
        let remNah = known ? (BigInt(inputNahBig) > 0n ? BigInt(inputNahBig) : 0n) : 0n;

        if (payload === null) {
            const alloc = new Map();
            const openVouts = new Set();
            if (firstNonOpret !== null) {
                if (known) {
                    if (remNah > 0n) alloc.set(firstNonOpret, remNah);
                } else {
                    openVouts.add(firstNonOpret);
                }
            }
            return { status: "NONE", alloc, openVouts };
        }
        if (payload === "CENOTAPH") return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };

        const ints = decodeLeb128Stream(payload);
        if (!ints) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };

        const fields = new Map();
        let bodyStart = -1;
        let i = 0;
        while (i < ints.length) {
            const tag = ints[i];
            if (tag === 0n) {
                bodyStart = i + 1;
                break;
            }
            if (i + 1 >= ints.length) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            const arr = fields.get(tag) || [];
            arr.push(ints[i + 1]);
            fields.set(tag, arr);
            i += 2;
        }
        const edictsFlat = bodyStart >= 0 ? ints.slice(bodyStart) : [];
        if ((edictsFlat.length % 4) !== 0) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };

        const takeTag = (tagNum, count, validator = null) => {
            const arr = fields.get(tagNum);
            if (!arr || arr.length < count) return null;
            const vals = arr.slice(0, count);
            if (validator && !validator(vals)) return null;
            if (arr.length === count) fields.delete(tagNum);
            else fields.set(tagNum, arr.slice(count));
            return vals;
        };

        const flagVals = takeTag(2n, 1);
        let flags = flagVals ? flagVals[0] : 0n;
        const etching = (flags & 0b001n) !== 0n;
        const terms = etching && ((flags & 0b010n) !== 0n);
        flags &= etching ? ~0b111n : ~0b001n;
        if (flags !== 0n) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };

        takeTag(4n, 1);
        const pmVals = takeTag(6n, 1);
        const capVals = takeTag(8n, 1);
        const amtVals = takeTag(10n, 1);
        for (const t of [12n, 14n, 16n, 18n]) takeTag(t, 1, (v) => v[0] <= MAX_U64);
        takeTag(20n, 2, (v) => v[0] <= MAX_U64 && v[1] <= MAX_U32 && !(v[0] === 0n && v[1] > 0n));
        const ptrVals = takeTag(22n, 1, (v) => v[0] < BigInt(outs.length));
        const pointerVo = ptrVals ? Number(ptrVals[0]) : null;

        if (etching) {
            const premine = pmVals ? pmVals[0] : 0n;
            const cap = (terms && capVals) ? capVals[0] : 0n;
            const amt = (terms && amtVals) ? amtVals[0] : 0n;
            if (premine + (cap * amt) > MAX_U128) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }
        for (const k of fields.keys()) {
            if ((k & 1n) === 0n) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

        const alloc = new Map();
        const openVouts = new Set();
        let remOpen = true;
        let curBlock = 0n;
        let curTx = 0n;
        const addAlloc = (vo, val) => alloc.set(vo, (alloc.get(vo) || 0n) + val);

        for (let j = 0; j < edictsFlat.length; j += 4) {
            const bDelta = edictsFlat[j];
            const txDelta = edictsFlat[j + 1];
            const amt = edictsFlat[j + 2];
            const outVo = edictsFlat[j + 3];
            if (bDelta > MAX_U64 || txDelta > MAX_U32 || outVo > BigInt(outs.length)) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
            if (bDelta === 0n) {
                curTx += txDelta;
                if (curTx > MAX_U32) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            } else {
                curBlock += bDelta;
                if (curBlock > MAX_U64) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
                curTx = txDelta;
            }
            if (curBlock === 0n && curTx > 0n) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            if (!(curBlock === NAH_RUNE_BLOCK && curTx === NAH_RUNE_TX) || (!known && !remOpen)) continue;

            if (outVo === BigInt(outs.length)) {
                if (!nonOpret.length) continue;
                if (known) {
                    if (amt === 0n) {
                        const nDest = BigInt(nonOpret.length);
                        const baseQ = remNah / nDest;
                        const remQ = remNah % nDest;
                        for (let dIdx = 0; dIdx < nonOpret.length; dIdx++) {
                            const give = baseQ + (BigInt(dIdx) < remQ ? 1n : 0n);
                            if (give > 0n) addAlloc(nonOpret[dIdx], give);
                        }
                        remNah = 0n;
                    } else {
                        for (const tvo of nonOpret) {
                            if (remNah === 0n) break;
                            const give = remNah < amt ? remNah : amt;
                            addAlloc(tvo, give);
                            remNah -= give;
                        }
                    }
                } else if (amt === 0n) {
                    for (const tvo of nonOpret) openVouts.add(tvo);
                    remOpen = false;
                } else {
                    for (const tvo of nonOpret) addAlloc(tvo, amt);
                }
            } else {
                const tvo = Number(outVo);
                const canCredit = nonOpretSet.has(tvo);
                if (known) {
                    const give = (amt === 0n || remNah < amt) ? remNah : amt;
                    remNah -= give;
                    if (give > 0n && canCredit) addAlloc(tvo, give);
                } else if (amt === 0n) {
                    if (canCredit) openVouts.add(tvo);
                    remOpen = false;
                } else if (canCredit) {
                    addAlloc(tvo, amt);
                }
            }
        }

        const defVo = pointerVo !== null ? pointerVo : firstNonOpret;
        if (defVo !== null && nonOpretSet.has(defVo)) {
            if (known) {
                if (remNah > 0n) addAlloc(defVo, remNah);
            } else if (remOpen) {
                openVouts.add(defVo);
            }
        }
        return { status: "OK", alloc, openVouts };
    }

    function allocateCappedRunestoneOutputs(outputs, knownInputNahBig, exactInputNah = true) {
        const capN = knownInputNahBig > 0n ? knownInputNahBig : 0n;
        const rsKnown = allocateRunestoneNahOutputs(outputs, capN);
        if (exactInputNah) return { status: rsKnown.status, alloc: rsKnown.alloc, possibleVouts: new Set() };

        const rsOpen = allocateRunestoneNahOutputs(outputs, null);
        const possibleVouts = new Set(rsOpen.openVouts);
        for (const [vo, amt] of rsOpen.alloc.entries()) if (amt > 0n) possibleVouts.add(vo);

        const multiOpen = rsOpen.openVouts.size > 1;
        const alloc = new Map();
        if (capN > 0n && rsKnown.status !== "CENOTAPH") {
            for (const [vo, amt] of rsKnown.alloc.entries()) {
                if (multiOpen && rsOpen.openVouts.has(vo)) continue;
                if (amt > 0n) alloc.set(vo, amt);
            }
        }
        return { status: rsKnown.status, alloc, possibleVouts };
    }

    async function isOpenRunestoneOutpoint(txid, vout, blockHeight = 0) {
        try {
            const bh = Math.floor(Number(blockHeight || 0));
            if (bh > 0 && bh < Number(NAH_RUNE_BLOCK)) return false;
            const rawHex = await fetchMempoolTxHex(txid);
            if (!rawHex) return false;
            const parsed = parseRawBitcoinTx(rawHex);
            const vo = Number(vout);
            const rsOpen = allocateRunestoneNahOutputs(parsed.outputs, null);
            return rsOpen.status !== "CENOTAPH" && (rsOpen.openVouts.has(vo) || (rsOpen.alloc.get(vo) ?? 0n) > 0n);
        } catch (e) {
            return false;
        }
    }

    async function porNodeHash(depth, leftHash32, leftSumBig, rightHash32, rightSumBig) {
        return await taggedHash(
            POR_NODE_HASH_TAG,
            new Uint8Array([depth]),
            leftHash32,
            uint64BigEndianBytes(leftSumBig),
            rightHash32,
            uint64BigEndianBytes(rightSumBig)
        );
    }

    async function combinePorPair(depth, keyInt, ownHash32, ownSumBig, sibHash32, sibSumBig) {
        return ((keyInt >> BigInt(255 - depth)) & 1n) === 1n
            ? await porNodeHash(depth, sibHash32, sibSumBig, ownHash32, ownSumBig)
            : await porNodeHash(depth, ownHash32, ownSumBig, sibHash32, sibSumBig);
    }

    async function getEmptyPorSubtreeHashes() {
        if (emptyPorSubtreePromise) return await emptyPorSubtreePromise;
        emptyPorSubtreePromise = (async () => {
            const arr = new Array(257);
            arr[256] = await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("EMPTY"));
            for (let d = 255; d >= 0; d--) arr[d] = await porNodeHash(d, arr[d + 1], 0n, arr[d + 1], 0n);
            return Object.freeze(arr);
        })();
        try { return await emptyPorSubtreePromise; } catch (err) { emptyPorSubtreePromise = null; throw err; }
    }

    async function verifyPaymentReceipt(receipt, stationPubkeyHex) {
        try {
            if (!receipt || typeof receipt !== "object" || !isHexStr(receipt.transfer_id, 32)) return false;
            const tid = String(receipt.transfer_id).trim().toLowerCase();
            const sender = String(receipt.sender_address ?? "").trim().toLowerCase();
            const recipient = String(receipt.recipient_address ?? "").trim().toLowerCase();
            if (!isValidP2trAddress(sender) || !isValidP2trAddress(recipient)) return false;

            const amtBig = parseNonNegBigInt(receipt.amount_nah, MAX_NAH_SUPPLY);
            const feeBig = parseNonNegBigInt(receipt.operator_fee_nah ?? 0, MAX_NAH_SUPPLY);
            const stSatsBig = parseNonNegBigInt(receipt.station_fee_sats ?? 0, MAX_SAFE_MINER_FEE_SATS);
            const tsBig = parseNonNegBigInt(receipt.created_at, 10000000000n);
            const rail = String(receipt.rail ?? "").trim().toUpperCase();
            if (amtBig === null || feeBig === null || stSatsBig === null || !tsBig || !rail) return false;

            const digest32 = await taggedProtocolDigest(
                PAYMENT_RECEIPT_DOMAIN_TAG,
                "receipt",
                tid, sender, recipient,
                amtBig.toString(), feeBig.toString(), stSatsBig.toString(),
                rail, tsBig.toString()
            );
            return await verifySchnorrHex(receipt.receipt_sig_hex, digest32, stationPubkeyHex);
        } catch (e) {
            return false;
        }
    }

    async function computePorEmptyRootHash(vaultAddress, rootTs) {
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        return bytesToHex(await taggedHash(
            POR_ROOT_DOMAIN_TAG,
            utf8Bytes(`${PROTOCOL_TAG_V}|EMPTY|${cleanV}|${Number(rootTs)}`)
        ));
    }

    function recordAndCheckPorSeq(stationPubkeyHex, vaultAddress, bindUrl, porMeta, leafCnt, totLiabBig, rHex, reqStartMs = Date.now()) {
        const rawSeq = porMeta && porMeta.por_seq;
        if (rawSeq === null || rawSeq === undefined) return { ok: true, equivocation: false, reason: "Verified" };
        const seq = Number(rawSeq);
        if (!Number.isSafeInteger(seq) || seq < 1) {
            return { ok: false, equivocation: false, reason: "Invalid reserve proof number." };
        }

        const cleanV = String(vaultAddress || (porMeta && porMeta.vault_address) || "").trim().toLowerCase();
        const canonicalCommit = leafCnt === 0 ? "EMPTY:0:0" : `${rHex}:${totLiabBig.toString()}:${leafCnt}`;
        const viewKey = `${cleanV}#${seq}`;
        const prevView = POR_SEQ_TRACKER.get(viewKey);
        if (prevView && prevView !== canonicalCommit) {
            return {
                ok: false,
                equivocation: true,
                reason: `Reserve mismatch at proof #${seq}: Station showed two different signed reserve totals.`
            };
        }
        putBoundedLru(POR_SEQ_TRACKER, viewKey, canonicalCommit, POR_SEQ_MAX_TRACKED);

        const monoKey = `${String(stationPubkeyHex || "").toLowerCase()}|${cleanV}|${normalizeOptionalStationUrl(bindUrl, true)}`;
        const prevMono = POR_SEQ_MONO_TRACKER.get(monoKey);
        if (prevMono && seq < prevMono.maxSeq && reqStartMs > (prevMono.recordedAtMs + MONO_SEQ_ROLLBACK_GRACE_MS)) {
            return {
                ok: false,
                equivocation: true,
                reason: `Station reserve proof number went backward (#${seq} vs. #${prevMono.maxSeq}).`
            };
        }
        if (!prevMono || seq > prevMono.maxSeq) {
            putBoundedLru(POR_SEQ_MONO_TRACKER, monoKey, { maxSeq: seq, recordedAtMs: Date.now() }, 32);
        }
        return { ok: true, equivocation: false, reason: "Verified" };
    }

    async function verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, opts = {}) {
        if (!porMeta || typeof porMeta !== "object") throw new Error("Station reserve proof is missing.");
        const cleanStPk = cleanHex64(stationPubkeyHex);
        if (!cleanStPk) throw new Error("Invalid Station signing public key.");

        const cleanV = String(vaultAddress || porMeta.vault_address || "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanV)) throw new Error("Invalid Bitcoin timechain Vault address.");
        const rHex = cleanHex64(porMeta.por_root_hex);
        if (!rHex) throw new Error("Invalid reserve proof total hash.");
        const totLiabBig = parseNonNegBigInt(porMeta.por_total_liabilities_nah, MAX_NAH_SUPPLY);
        const leafCnt = Number(porMeta.por_leaf_count);
        const rTs = Number(porMeta.por_root_ts);
        if (totLiabBig === null || !Number.isInteger(leafCnt) || leafCnt < 0 || leafCnt > 50000000) {
            throw new Error("Reserve proof totals are out of bounds.");
        }
        if (!Number.isSafeInteger(rTs) || rTs <= 0) throw new Error("Reserve proof timestamp is missing.");

        const nowSec = Math.floor(Date.now() / 1000) + Math.round(Number(opts.serverTimeOffsetSec || 0));
        const maxAge = Number(opts.maxAgeSec || POR_PROOF_MAX_AGE_SEC);
        if (rTs < (nowSec - maxAge) || rTs > (nowSec + 60)) {
            throw new Error("Station reserve proof is out of date — refresh your Pocket.");
        }

        if (leafCnt === 0) {
            if (totLiabBig !== 0n || rHex !== (await computePorEmptyRootHash(cleanV, rTs))) {
                throw new Error("Empty Station reserve proof is invalid.");
            }
        } else if (totLiabBig < BigInt(leafCnt)) {
            throw new Error("Reserve proof total is below active Pocket count.");
        }

        const rootDigest = await taggedProtocolDigest(
            POR_ROOT_DOMAIN_TAG, "por_root", cleanV, rHex, totLiabBig.toString(), String(leafCnt), String(rTs)
        );
        if (!(await verifySchnorrHex(porMeta.por_sig_hex, rootDigest, cleanStPk))) {
            throw new Error("Station reserve proof signature is invalid.");
        }

        if (opts.requireVaultBind) {
            const normPub = opts.publicUrl ? normalizeOptionalStationUrl(opts.publicUrl, true) : "";
            const bindDigest = await taggedProtocolDigest(
                VAULT_BIND_DOMAIN_TAG, "vault_bind", normPub, cleanStPk, cleanV, rHex, String(rTs)
            );
            if (!(await verifySchnorrHex(porMeta.vault_bind_sig_hex, bindDigest, decodeP2trAddress(cleanV)))) {
                throw new Error("Station could not prove cryptographic ownership of its Bitcoin timechain Vault address.");
            }
        }

        const seqCheck = recordAndCheckPorSeq(
            cleanStPk, cleanV, opts.publicUrl || "", porMeta, leafCnt, totLiabBig, rHex, opts.requestStartedAtMs || Date.now()
        );
        if (!seqCheck.ok) {
            const eqErr = new Error(seqCheck.reason);
            eqErr.isEquivocation = Boolean(seqCheck.equivocation);
            throw eqErr;
        }
        return { rootHex: rHex, totalLiabilitiesBig: totLiabBig, leafCount: leafCnt, rootTs: rTs, porSeq: Number(porMeta.por_seq || 1) };
    }

    async function verifyPorRootDetailed(porMeta, stationPubkeyHex, vaultAddress, opts = {}) {
        try {
            const env = await verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, opts);
            return { ok: true, equivocation: false, totalLiabilitiesNah: env.totalLiabilitiesBig, porSeq: env.porSeq, reason: "Verified" };
        } catch (err) {
            return {
                ok: false,
                equivocation: Boolean(err && err.isEquivocation),
                totalLiabilitiesNah: 0n,
                porSeq: 0,
                reason: (err && err.message) || "Station reserve proof check failed."
            };
        }
    }

    async function verifyPorLeafProofDetailed(proof, address, stationPubkeyHex, vaultAddress = "", opts = {}) {
        const fail = (reason, equivocation = false) => ({ ok: false, equivocation, totalLiabilitiesNah: 0n, porSeq: 0, reason });
        try {
            if (!proof || typeof proof !== "object") return fail("Pocket 1-for-1 reserve proof is missing.");
            const cleanA = String(address ?? "").trim().toLowerCase();
            if (!isValidP2trAddress(cleanA)) return fail("Invalid Pocket address.");
            if (proof.address && String(proof.address).trim().toLowerCase() !== cleanA) {
                return fail("Reserve proof address does not match your Pocket.");
            }

            const liabBig = parseNonNegBigInt(proof.liability_nah, MAX_NAH_SUPPLY);
            if (liabBig === null) return fail("Invalid Pocket balance in reserve proof.");
            if (opts.expectedLiabilityBig !== undefined && opts.expectedLiabilityBig !== null && liabBig !== BigInt(opts.expectedLiabilityBig)) {
                return fail(
                    `Reported Pocket balance (${formatNahInt(opts.expectedLiabilityBig)}) does not match your signed reserve proof (${formatNahInt(liabBig)}).`,
                    true
                );
            }

            const cleanV = String(vaultAddress || proof.vault_address || "").trim().toLowerCase();
            const env = await verifyPorRootEnvelope(proof, stationPubkeyHex, cleanV, opts);

            const steps = Array.isArray(proof.steps) ? proof.steps : [];
            if (steps.length > 256) return fail("Reserve proof branch is invalid.", true);

            const key32 = await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("KEY|"), utf8Bytes(cleanA));
            if (proof.leaf_key_hex && cleanHex64(proof.leaf_key_hex) !== bytesToHex(key32)) {
                return fail("Reserve proof key does not match your Pocket.", true);
            }
            const keyInt = bytesToBigInt(key32);
            const emptyTree = await getEmptyPorSubtreeHashes();

            const foldEmpty = async (hash32, sumBig, fromDepth, toDepth) => {
                let curH = hash32;
                for (let d = fromDepth - 1; d >= toDepth; d--) {
                    curH = await combinePorPair(d, keyInt, curH, sumBig, emptyTree[d + 1], 0n);
                }
                return curH;
            };

            const foldMismatch = () => fail("Your balance proof did not add up to the Station's signed reserve total.", true);
            if (env.leafCount === 0) {
                return (liabBig === 0n && steps.length === 0 && !proof.leaf_blind_hex)
                    ? { ok: true, equivocation: false, totalLiabilitiesNah: env.totalLiabilitiesBig, porSeq: env.porSeq, reason: "Verified" }
                    : foldMismatch();
            }
            if (liabBig > env.totalLiabilitiesBig) return foldMismatch();
            if (env.leafCount === 1) {
                if ((liabBig > 0n && (steps.length !== 0 || liabBig !== env.totalLiabilitiesBig)) || (liabBig === 0n && steps.length !== 1)) {
                    return foldMismatch();
                }
            } else if (liabBig > 0n && steps.length === 0) {
                return foldMismatch();
            }

            let curH;
            let curS = liabBig;
            if (liabBig > 0n) {
                if (!isHexStr(proof.leaf_blind_hex, 64)) return foldMismatch();
                curH = await taggedHash(
                    POR_LEAF_HASH_TAG, utf8Bytes("LEAF|"), key32, uint64BigEndianBytes(liabBig), hexToBytes(proof.leaf_blind_hex)
                );
            } else {
                if (proof.leaf_blind_hex) return foldMismatch();
                curH = emptyTree[256];
            }

            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") return foldMismatch();
                const d = Number(st.depth);
                if (!Number.isInteger(d) || d < 0 || d > 255 || d >= curDepth || !isHexStr(st.sibling_hash_hex, 64)) {
                    return foldMismatch();
                }
                const sibS = parseNonNegBigInt(st.sibling_sum_nah, MAX_NAH_SUPPLY);
                if (sibS === null || sibS <= 0n) return foldMismatch();

                const folded = await foldEmpty(curH, curS, curDepth, d + 1);
                curH = await combinePorPair(d, keyInt, folded, curS, hexToBytes(st.sibling_hash_hex), sibS);
                curS += sibS;
                if (curS > MAX_NAH_SUPPLY) return foldMismatch();
                curDepth = d;
            }

            if (curS !== env.totalLiabilitiesBig || bytesToHex(await foldEmpty(curH, curS, curDepth, 0)) !== env.rootHex) {
                return foldMismatch();
            }
            return { ok: true, equivocation: false, totalLiabilitiesNah: env.totalLiabilitiesBig, porSeq: env.porSeq, reason: "Verified" };
        } catch (err) {
            return fail((err && err.message) || "Reserve proof check failed.", Boolean(err && err.isEquivocation));
        }
    }

    // --- 7. TIMECHAIN TRACER, 2-SOURCE SNAPSHOT, TX BUILDERS & STARTUP SELF-TEST ---
    function parseNahIndexerUtxo(u, fallbackAddress = "") {
        const opInfo = parseOutpointFields(u);
        if (!opInfo) return null;
        const nahBig = parseNonNegBigInt(u.nah ?? u.nah_amount ?? u.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
        const satsBig = parseNonNegBigInt(u.sats ?? u.sats_value ?? u.value ?? 0, MAX_SATS_SUPPLY) ?? 0n;
        const bh = Math.floor(Number(u.height ?? u.block_height ?? u.created_height ?? 0));
        const confirmed = u.confirmed !== false && Number.isInteger(bh) && bh >= Number(NAH_RUNE_BLOCK);
        return {
            ...opInfo,
            address: normalizeExplorerAddress(u.address ?? fallbackAddress ?? ""),
            nah: nahBig,
            sats: satsBig,
            blockHeight: bh,
            confirmed
        };
    }

    function matchNahIndexerTxOutput(outputsList, vo) {
        if (!Array.isArray(outputsList) || vo < 0) return null;
        let hasExplicitIndex = false;
        for (const o of outputsList) {
            if (!o || typeof o !== "object") continue;
            const rawIdx = o.vout ?? o.output_index ?? o.n;
            if (rawIdx !== undefined && rawIdx !== null) {
                hasExplicitIndex = true;
                if (Number(rawIdx) === vo) return o;
            }
        }
        return hasExplicitIndex ? null : (vo < outputsList.length ? outputsList[vo] : null);
    }

    function createTxTracer(effNahTip = 0, vaultAddress = "", preloadedVaultOps = null) {
        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const runeBlockNum = Number(NAH_RUNE_BLOCK);

        const txMemo = new Map();
        const parsedTxMemo = new Map();
        let fetchBudget = MAX_DEPOSIT_ANCESTOR_FETCHES;

        const getParsedTx = async (txid) => {
            if (parsedTxMemo.has(txid)) return parsedTxMemo.get(txid);
            if (fetchBudget <= 0) {
                parsedTxMemo.set(txid, null);
                return null;
            }
            fetchBudget--;
            const hex = await fetchMempoolTxHex(txid);
            if (!hex) {
                parsedTxMemo.set(txid, null);
                return null;
            }
            try {
                const parsed = parseRawBitcoinTx(hex);
                parsedTxMemo.set(txid, parsed);
                return parsed;
            } catch (e) {
                parsedTxMemo.set(txid, null);
                return null;
            }
        };

        const resolveInputFromIndexedChildTx = async (childTxid, parentTxid, parentVo, childParsed = null, preloadedChildNahTx = undefined) => {
            const childNahTx = preloadedChildNahTx !== undefined ? preloadedChildNahTx : (await fetchNahIndexerTx(childTxid));
            if (!childNahTx || childNahTx.notFound || !Array.isArray(childNahTx.inputs)) return null;

            const wantOp = `${parentTxid}:${parentVo}`;
            let inObj = null;
            let sawExplicitInputOp = false;
            for (const cand of childNahTx.inputs) {
                const opInfo = parseOutpointFields(cand);
                if (opInfo) {
                    sawExplicitInputOp = true;
                    if (opInfo.outpoint === wantOp) {
                        inObj = cand;
                        break;
                    }
                }
            }
            if (!inObj && !sawExplicitInputOp) {
                const parsedChild = childParsed || (await getParsedTx(childTxid));
                if (parsedChild && childNahTx.inputs.length === parsedChild.inputs.length) {
                    const inIdx = parsedChild.inputs.findIndex((inp) => inp.txid.toLowerCase() === parentTxid && inp.vout === parentVo);
                    if (inIdx >= 0) inObj = childNahTx.inputs[inIdx];
                }
            }
            if (!inObj) return null;

            const inNah = parseNonNegBigInt(inObj.nah ?? inObj.nah_amount ?? inObj.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
            const inAddr = String(inObj.address ?? "").trim().toLowerCase();
            return { nah: inNah, vaultBackedNah: (cleanVault && inNah > 0n && inAddr === cleanVault) ? inNah : 0n };
        };

        const resolveTxInput = async (pTxid, pVout, depthLeft, childTxid, childParsed, childNahTx) => {
            const pOp = `${pTxid}:${pVout}`;
            if (preloadedVaultOps && preloadedVaultOps.has(pOp)) {
                const vNah = preloadedVaultOps.get(pOp) ?? 0n;
                return { nah: vNah, ok: true, vaultBackedNah: vNah };
            }
            if (childNahTx && !childNahTx.notFound) {
                const pSt = await fetchMempoolTxStatus(pTxid);
                const pBh = (pSt && pSt.confirmed) ? Math.floor(Number(pSt.block_height || 0)) : 0;
                if (hasMinTimechainConfs(pBh, effNahTip, runeBlockNum)) {
                    const viaChild = await resolveInputFromIndexedChildTx(childTxid, pTxid, pVout, childParsed, childNahTx);
                    if (viaChild) return { nah: viaChild.nah, ok: true, vaultBackedNah: viaChild.vaultBackedNah };
                }
            }
            return await traceOutpointNah(pTxid, pVout, depthLeft - 1);
        };

        const traceTxOutputs = async (txid, depthLeft) => {
            const clean = cleanHex64(txid);
            const empty = { alloc: new Map(), possibleVouts: new Set(), exact: false, isCenotaph: false, vaultBackedByVout: new Map() };
            if (!clean || depthLeft <= 0) return empty;

            const memoKey = `${clean}:${depthLeft}`;
            if (txMemo.has(memoKey)) return txMemo.get(memoKey);

            const parsed = await getParsedTx(clean);
            if (!parsed) {
                txMemo.set(memoKey, empty);
                return empty;
            }

            const cleanSt = await fetchMempoolTxStatus(clean);
            const cleanBh = (cleanSt && cleanSt.confirmed) ? Math.floor(Number(cleanSt.block_height || 0)) : 0;
            const cleanNahTx = (cleanBh >= runeBlockNum && cleanBh <= effNahTip) ? (await fetchNahIndexerTx(clean)) : undefined;

            let totalInNah = 0n;
            let totalVaultBackedInNah = 0n;
            let exactInputs = true;

            for (const inp of parsed.inputs) {
                const pRes = await resolveTxInput(inp.txid.toLowerCase(), inp.vout, depthLeft, clean, parsed, cleanNahTx);
                if (pRes.ok) {
                    totalInNah += pRes.nah;
                    totalVaultBackedInNah += pRes.vaultBackedNah;
                } else {
                    exactInputs = false;
                }
            }

            const rs = allocateCappedRunestoneOutputs(parsed.outputs, totalInNah, exactInputs);
            const isCenotaph = rs.status === "CENOTAPH";
            const vaultBackedByVout = new Map();

            if (cleanVault && exactInputs && totalVaultBackedInNah > 0n && !isCenotaph) {
                let nonVaultOutNah = 0n;
                let sumVaultAddrOuts = 0n;
                const vaultAddrEntries = [];

                for (const [vo, amt] of rs.alloc.entries()) {
                    if (amt <= 0n) continue;
                    const outObj = parsed.outputs[vo];
                    const outAddr = outObj ? spkToP2trAddress(outObj.scriptPubKey) : "";
                    if (outAddr === cleanVault && outAddr !== cachedNumsColdAddress) {
                        vaultAddrEntries.push({ vo, amt });
                        sumVaultAddrOuts += amt;
                    } else {
                        nonVaultOutNah += amt;
                    }
                }

                const remAfterNonVault = totalVaultBackedInNah > nonVaultOutNah ? (totalVaultBackedInNah - nonVaultOutNah) : 0n;
                const vaultCapTotal = sumVaultAddrOuts < remAfterNonVault ? sumVaultAddrOuts : remAfterNonVault;

                if (vaultCapTotal > 0n && sumVaultAddrOuts > 0n) {
                    for (const item of vaultAddrEntries) {
                        const backedAmt = sumVaultAddrOuts <= vaultCapTotal ? item.amt : ((item.amt * vaultCapTotal) / sumVaultAddrOuts);
                        if (backedAmt > 0n) vaultBackedByVout.set(item.vo, backedAmt);
                    }
                }
            }

            const result = {
                alloc: rs.alloc,
                possibleVouts: rs.possibleVouts,
                exact: Boolean(exactInputs && !isCenotaph),
                isCenotaph,
                vaultBackedByVout
            };
            txMemo.set(memoKey, result);
            return result;
        };

        const traceOutpointNah = async (txid, vout, depthLeft = MAX_VAULT_MEMPOOL_DEPTH) => {
            const clean = cleanHex64(txid);
            const vo = Number(vout);
            if (!clean || !Number.isInteger(vo) || vo < 0) {
                return { nah: 0n, ok: false, vaultBackedNah: 0n, confirmed3: false, blockHeight: 0 };
            }

            const op = `${clean}:${vo}`;
            if (preloadedVaultOps && preloadedVaultOps.has(op)) {
                const vNah = preloadedVaultOps.get(op) ?? 0n;
                return { nah: vNah, ok: true, vaultBackedNah: vNah, confirmed3: true, blockHeight: 0 };
            }

            const nahTx = await fetchNahIndexerTx(clean);
            const nahHeight = (nahTx && !nahTx.notFound) ? Math.floor(Number(nahTx.height ?? nahTx.block_height ?? 0)) : 0;

            if (nahTx && !nahTx.notFound && nahHeight > 0 && nahHeight < runeBlockNum) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: nahHeight };
            }

            if (nahTx && !nahTx.notFound && hasMinTimechainConfs(nahHeight, effNahTip, runeBlockNum) && Array.isArray(nahTx.outputs)) {
                const hit = matchNahIndexerTxOutput(nahTx.outputs, vo);
                if (hit) {
                    if (hit.is_op_return) return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: nahHeight };
                    const nahVal = parseNonNegBigInt(hit.nah ?? hit.nah_amount ?? hit.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
                    const outAddr = String(hit.address ?? "").trim().toLowerCase();
                    const isVaultOwned = Boolean(cleanVault && nahVal > 0n && outAddr === cleanVault);
                    return { nah: nahVal, ok: true, vaultBackedNah: isVaultOwned ? nahVal : 0n, confirmed3: true, blockHeight: nahHeight };
                }
            }

            const st = await fetchMempoolTxStatus(clean);
            const stBh = (st && st.confirmed) ? Math.floor(Number(st.block_height || 0)) : 0;
            if (stBh > 0 && stBh < runeBlockNum) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
            }

            if (hasMinTimechainConfs(stBh, effNahTip, runeBlockNum) && (!nahTx || nahTx.notFound)) {
                const parsed3 = await getParsedTx(clean);
                if (parsed3) {
                    if (vo >= parsed3.outputs.length || parsed3.outputs[vo].scriptPubKey[0] === 0x6a) {
                        return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                    }
                    const rsOpen = allocateRunestoneNahOutputs(parsed3.outputs, null);
                    if (rsOpen.status === "CENOTAPH" || (!rsOpen.openVouts.has(vo) && (rsOpen.alloc.get(vo) ?? 0n) === 0n)) {
                        return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                    }
                }

                if (nahTx && nahTx.notFound) {
                    let ownerAddr = (parsed3 && parsed3.outputs[vo]) ? spkToP2trAddress(parsed3.outputs[vo].scriptPubKey) : "";
                    if (!ownerAddr) {
                        const mpTx = await fetchMempoolTx(clean);
                        const voObj = (mpTx && Array.isArray(mpTx.vout)) ? mpTx.vout[vo] : null;
                        ownerAddr = normalizeExplorerAddress(voObj && voObj.scriptpubkey_address);
                    }

                    if (ownerAddr) {
                        const [ownerNahData, outspend] = await Promise.all([
                            fetchNahAddressCached(ownerAddr),
                            fetchMempoolOutspend(clean, vo)
                        ]);
                        if (ownerNahData && Array.isArray(ownerNahData.utxos) && outspend) {
                            for (const rawNu of ownerNahData.utxos) {
                                const p = parseNahIndexerUtxo(rawNu, ownerAddr);
                                if (p && p.outpoint === op && p.nah > 0n) {
                                    const isVaultOwned = Boolean(cleanVault && ownerAddr.toLowerCase() === cleanVault);
                                    return { nah: p.nah, ok: true, vaultBackedNah: isVaultOwned ? p.nah : 0n, confirmed3: true, blockHeight: stBh };
                                }
                            }

                            const ownerSyncedTip = readIndexerHeightField(ownerNahData) || effNahTip;
                            const authoritativeList = stBh <= ownerSyncedTip && !isPaginatedExplorerEnvelope(ownerNahData, ownerNahData.utxos.length);
                            const spTxid = cleanHex64(outspend.txid);
                            const spConf = Boolean(outspend.spent && outspend.status && outspend.status.confirmed);
                            const spBh = spConf ? Math.floor(Number(outspend.status.block_height || 0)) : 0;

                            // nah_core keeps spent_height NULL until a spending block is mined; unspent or mempool-only spends absent from an unpaginated utxos list carry 0 nahs
                            if (authoritativeList && (!outspend.spent || !spConf || spBh > ownerSyncedTip)) {
                                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                            }
                            if (spConf && spTxid && spBh >= runeBlockNum && (ownerSyncedTip - spBh) <= NAH_CORE_UNDO_WINDOW_SAFE_BLOCKS) {
                                const spNahTx = await fetchNahIndexerTx(spTxid);
                                if (spNahTx && !spNahTx.notFound) {
                                    const viaSpender = await resolveInputFromIndexedChildTx(spTxid, clean, vo, null, spNahTx);
                                    if (viaSpender) {
                                        return { nah: viaSpender.nah, ok: true, vaultBackedNah: viaSpender.vaultBackedNah, confirmed3: true, blockHeight: stBh };
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (depthLeft <= 0) {
                return { nah: 0n, ok: false, vaultBackedNah: 0n, confirmed3: false, blockHeight: stBh };
            }

            const txTrace = await traceTxOutputs(clean, depthLeft);
            const rawAlloc = txTrace.alloc.get(vo) ?? 0n;
            const vBacked = txTrace.vaultBackedByVout.get(vo) ?? 0n;

            if (txTrace.exact) return { nah: rawAlloc, ok: true, vaultBackedNah: vBacked, confirmed3: false, blockHeight: stBh };
            if (!txTrace.isCenotaph && rawAlloc === 0n && !txTrace.possibleVouts.has(vo)) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: false, blockHeight: stBh };
            }
            return { nah: rawAlloc, ok: false, vaultBackedNah: 0n, confirmed3: false, blockHeight: stBh };
        };

        return { traceOutpointNah, traceTxOutputs };
    }

    async function fetchDualSourceAddressSnapshot(address) {
        const cleanA = String(address ?? "").trim().toLowerCase();
        const runeBlockNum = Number(NAH_RUNE_BLOCK);

        const [nahData, statusObj, mpUtxos, tipHeight] = await Promise.all([
            fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(cleanA)}`, {}, 10000),
            fetchJsonWithTimeout(`${EXPLORER_API_BASE}/status`, {}, 9000).catch(() => null),
            fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(cleanA)}/utxo`, {}, 10000),
            fetchMempoolTipHeight()
        ]);

        if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos) || !tipHeight) {
            throw new Error("Live Bitcoin timechain check requires both the nah-core verifier and mempool explorer to respond cleanly.");
        }
        writeTimedCache(NAH_ADDR_CACHE, cleanA, nahData, 128);

        const statusTip = readIndexerHeightField(statusObj);
        const addrTip = readIndexerHeightField(nahData);
        const nahSyncedTip = (statusTip >= runeBlockNum && addrTip >= runeBlockNum)
            ? Math.min(statusTip, addrTip)
            : (statusTip || addrTip);

        if (nahSyncedTip < runeBlockNum) {
            throw new Error("nah-core block height could not be verified — retry in a few seconds.");
        }
        if (Math.abs(tipHeight - nahSyncedTip) > MAX_EXPLORER_TIP_DELTA_BLOCKS) {
            throw new Error(`nah-core indexer (${nahSyncedTip}) is out of sync with Bitcoin tip (${tipHeight}).`);
        }
        cachedNahIndexerTip = { value: nahSyncedTip, fetchedAt: Date.now() };
        const effNahTip = Math.min(nahSyncedTip, tipHeight);

        const mpMap = new Map();
        const confirmingCoins = [];
        for (const mu of mpUtxos) {
            const opInfo = parseOutpointFields(mu);
            if (!opInfo) continue;
            const rawConf = Boolean(mu.status && mu.status.confirmed);
            const bh = Math.floor(Number((mu.status && mu.status.block_height) || 0));
            const valBig = parseNonNegBigInt(mu.value ?? 0, MAX_SATS_SUPPLY) ?? 0n;
            const conf3 = rawConf && hasMinTimechainConfs(bh, effNahTip, 1);
            mpMap.set(opInfo.outpoint, { ...opInfo, confirmed: conf3, rawConfirmed: rawConf, blockHeight: bh, sats: valBig });
            if (!conf3 && !isSessionOutpointSpent(opInfo.outpoint)) {
                confirmingCoins.push({
                    ...opInfo,
                    sats: valBig,
                    confirmations: (rawConf && bh > 0 && tipHeight >= bh) ? (tipHeight - bh + 1) : 0
                });
            }
        }

        const confirmedNahCoins = [];
        const confirmedNahByOp = new Map();
        const indexed3ConfNahByOp = new Map();
        const indexed1to2ConfCoins = [];
        const allIndexedNahOutpoints = new Set();
        let confirmedNahTotal = 0n;
        let confirmingIndexedNah = 0n;

        for (const nu of nahData.utxos) {
            const p = parseNahIndexerUtxo(nu, cleanA);
            if (!p || p.nah <= 0n) continue;
            allIndexedNahOutpoints.add(p.outpoint);
            if (isSessionOutpointSpent(p.outpoint)) continue;
            const mpEntry = mpMap.get(p.outpoint);
            const idx3Conf = hasMinTimechainConfs(p.blockHeight, effNahTip, runeBlockNum);
            if ((mpEntry && mpEntry.confirmed) || (!mpEntry && idx3Conf)) {
                indexed3ConfNahByOp.set(p.outpoint, p.nah);
            }
            if (mpEntry && mpEntry.confirmed) {
                confirmedNahCoins.push({
                    ...p,
                    sats: mpEntry.sats > 0n ? mpEntry.sats : p.sats,
                    blockHeight: mpEntry.blockHeight || p.blockHeight,
                    confirmed: true
                });
                confirmedNahByOp.set(p.outpoint, p.nah);
                confirmedNahTotal += p.nah;
            } else {
                confirmingIndexedNah += p.nah;
                const effBh = (mpEntry && mpEntry.rawConfirmed ? mpEntry.blockHeight : 0) || p.blockHeight;
                if (!idx3Conf && effBh >= runeBlockNum && effBh <= effNahTip) {
                    indexed1to2ConfCoins.push({ ...p, blockHeight: effBh, unspentInMempool: Boolean(mpEntry && mpEntry.rawConfirmed) });
                }
            }
        }

        return {
            cleanAddress: cleanA,
            tipHeight,
            nahSyncedTip,
            effNahTip,
            nahData,
            mpMap,
            confirmingCoins,
            allIndexedNahOutpoints,
            confirmedNahCoins,
            confirmedNahByOp,
            indexed3ConfNahByOp,
            indexed1to2ConfCoins,
            confirmedNahTotal,
            confirmingIndexedNah
        };
    }

    async function fetchCrossVerifiedTimechainCoins(address) {
        const snap = await fetchDualSourceAddressSnapshot(address);

        const feeCoins = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed || isSessionOutpointSpent(op) || snap.allIndexedNahOutpoints.has(op)) continue;
            if (mpEntry.sats < MIN_USER_SAT_UTXO) continue;
            feeCoins.push({
                outpoint: op,
                txid: mpEntry.txid,
                vout: mpEntry.vout,
                sats: mpEntry.sats,
                blockHeight: mpEntry.blockHeight,
                confirmed: true
            });
        }

        let unconfirmedHistNah = 0n;
        for (const h of (snap.nahData.history || [])) {
            if (h && (h.confirmed === false || !h.height) && String(h.type || "").toUpperCase() === "RECEIVED") {
                unconfirmedHistNah += parseNonNegBigInt(h.amount ?? 0, MAX_NAH_SUPPLY) ?? 0n;
            }
        }

        let incomingConfirmingNah = snap.confirmingIndexedNah + unconfirmedHistNah;

        if (snap.confirmedNahCoins.length === 0 && unconfirmedHistNah === 0n) {
            const unindexedZeroConf = snap.confirmingCoins.filter((c) => !snap.allIndexedNahOutpoints.has(c.outpoint));
            if (unindexedZeroConf.length > 0) {
                const tracer = createTxTracer(snap.effNahTip);
                for (const cc of unindexedZeroConf.slice(0, 4)) {
                    const tr = await tracer.traceOutpointNah(cc.txid, cc.vout, MAX_VAULT_MEMPOOL_DEPTH);
                    if (tr.ok && tr.nah > 0n) incomingConfirmingNah += tr.nah;
                }
            }
        }

        return {
            address: snap.cleanAddress,
            tipHeight: snap.effNahTip,
            nahCoins: snap.confirmedNahCoins,
            btcFeeCoins: feeCoins,
            confirmingCoins: snap.confirmingCoins,
            incomingConfirmingNah
        };
    }

    async function verifyIndependentVaultTimechainNah(vaultAddress, requiredLiabilitiesBig) {
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        const reqBig = parseNonNegBigInt(requiredLiabilitiesBig ?? 0, MAX_NAH_SUPPLY) ?? 0n;
        if (!isValidP2trAddress(cleanV)) {
            return { ok: false, confirmedVaultNah: 0n, mempoolVaultNah: 0n, totalBackedVaultNah: 0n, reason: "Invalid Vault address." };
        }

        let snap;
        try {
            snap = await fetchDualSourceAddressSnapshot(cleanV);
        } catch (err) {
            return {
                ok: false,
                explorerOffline: true,
                confirmedVaultNah: 0n,
                mempoolVaultNah: 0n,
                totalBackedVaultNah: 0n,
                coversLiabilities: false,
                reason: (err && err.message) || "Bitcoin timechain explorer temporarily unreachable."
            };
        }

        const runeBlockNum = Number(NAH_RUNE_BLOCK);
        const preloadedVaultOps = new Map(snap.indexed3ConfNahByOp);
        const proven1to2Ops = new Set();
        const provenVaultTxids = new Map();
        const txInputsMemo = new Map();
        let mempoolVaultNah = 0n;

        const isProvenVaultOriginTx = async (txid, depthLeft = MAX_VAULT_MEMPOOL_DEPTH) => {
            const cleanTx = cleanHex64(txid);
            if (!cleanTx) return false;
            if (provenVaultTxids.has(cleanTx)) return provenVaultTxids.get(cleanTx);
            if (depthLeft <= 0) return false;

            let vaultInputRefs = txInputsMemo.get(cleanTx);
            if (!vaultInputRefs) {
                const mpTx = await fetchMempoolTx(cleanTx);
                const vins = (mpTx && Array.isArray(mpTx.vin)) ? mpTx.vin : [];
                vaultInputRefs = [];
                for (const vin of vins) {
                    const pAddr = String((vin && vin.prevout && vin.prevout.scriptpubkey_address) || "").toLowerCase();
                    if (pAddr === cleanV) {
                        const opInfo = parseOutpointFields(vin);
                        vaultInputRefs.push(opInfo ? opInfo.outpoint : "");
                    }
                }
                txInputsMemo.set(cleanTx, vaultInputRefs);
            }
            if (!vaultInputRefs.length) {
                provenVaultTxids.set(cleanTx, false);
                return false;
            }

            for (const pOp of vaultInputRefs) {
                if (!pOp || snap.indexed3ConfNahByOp.has(pOp)) continue;
                const [pTx, pVoStr] = pOp.split(":");
                const pSt = await fetchMempoolTxStatus(pTx);
                const pBh = (pSt && pSt.confirmed) ? Math.floor(Number(pSt.block_height || 0)) : 0;
                if (hasMinTimechainConfs(pBh, snap.effNahTip, runeBlockNum)) continue;
                if (!(await isProvenVaultOriginTx(pTx, depthLeft - 1))) {
                    return false;
                }
                const pVo = Number(pVoStr);
                if (Number.isInteger(pVo) && pVo >= 0) proven1to2Ops.add(pOp);
            }
            provenVaultTxids.set(cleanTx, true);
            return true;
        };

        // Process 1-2 conf Vault outputs oldest-block-first so uncredited customer deposits cannot wash-back a deficit
        const ordered12 = snap.indexed1to2ConfCoins.slice().sort((a, b) => (a.blockHeight || 0) - (b.blockHeight || 0));
        for (const c12 of ordered12) {
            if (!(await isProvenVaultOriginTx(c12.txid, MAX_VAULT_MEMPOOL_DEPTH))) continue;
            if (c12.unspentInMempool) {
                mempoolVaultNah += c12.nah;
                proven1to2Ops.add(c12.outpoint);
            } else {
                preloadedVaultOps.set(c12.outpoint, c12.nah);
            }
        }

        const pendingVaultEntries = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed && !snap.confirmedNahByOp.has(op) && !proven1to2Ops.has(op) && !isSessionOutpointSpent(op)) {
                pendingVaultEntries.push(mpEntry);
            }
        }
        if (pendingVaultEntries.length > 0) {
            const tracer = createTxTracer(snap.effNahTip, cleanV, preloadedVaultOps);
            for (const item of pendingVaultEntries) {
                const tr = await tracer.traceTxOutputs(item.txid, MAX_VAULT_MEMPOOL_DEPTH);
                mempoolVaultNah += tr.vaultBackedByVout.get(item.vout) ?? 0n;
            }
        }

        const confirmedVaultNah = snap.confirmedNahTotal;
        const totalBackedVaultNah = confirmedVaultNah + mempoolVaultNah;
        const coversLiabilities = totalBackedVaultNah >= reqBig;
        return {
            ok: true,
            explorerOffline: false,
            tipHeight: snap.tipHeight,
            nahSyncedBlock: snap.nahSyncedTip,
            confirmedVaultNah,
            mempoolVaultNah,
            totalBackedVaultNah,
            confirmedNahByOp: snap.confirmedNahByOp,
            coversLiabilities,
            deficitNah: coversLiabilities ? 0n : (reqBig - totalBackedVaultNah),
            reason: coversLiabilities
                ? ""
                : `Vault holds ${formatNahInt(totalBackedVaultNah)} verified on the Bitcoin timechain vs. ${formatNahInt(reqBig)} owed to Pockets.`
        };
    }

    function synthesizeReserveHealth(stationInfo, porMeta, tcCheck) {
        const stCode = String((stationInfo && stationInfo.status) || "HEALTHY").toUpperCase();
        const stNote = String((stationInfo && stationInfo.status_note) || "");
        const porSolvent = Boolean(stationInfo && stationInfo.proof_of_reserves_solvent !== false);
        const indexerSynced = Boolean(stationInfo && stationInfo.indexer_synced !== false);
        const liabBig = parseNonNegBigInt((porMeta && porMeta.por_total_liabilities_nah) ?? 0, MAX_NAH_SUPPLY) ?? 0n;

        const explorerOfflineOnly = Boolean(tcCheck && tcCheck.explorerOffline && porSolvent && stCode !== "RESERVE_DEFICIT");
        const confirmedDeficit = Boolean(tcCheck && !tcCheck.explorerOffline && !tcCheck.coversLiabilities);
        const reserveHealthy = Boolean(
            porSolvent && indexerSynced && stCode !== "RESERVE_DEFICIT" && !confirmedDeficit &&
            (!tcCheck || tcCheck.coversLiabilities || tcCheck.explorerOffline)
        );

        let reason = "";
        let severeAlert = false;
        if (stCode === "RESERVE_DEFICIT" || !porSolvent) {
            severeAlert = true;
            reason = stNote || "Station reserve proof reports a 1-for-1 shortfall.";
        } else if (confirmedDeficit) {
            severeAlert = true;
            reason = tcCheck.reason || `Verified Vault nahs balance is below ${formatNahInt(liabBig)} owed to Pockets.`;
        } else if (!indexerSynced) {
            reason = stNote || "Station is catching up with the latest Bitcoin timechain block.";
        } else if (explorerOfflineOnly) {
            reason = "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
        } else if (stCode !== "HEALTHY" || (stationInfo && stationInfo.workers_healthy === false)) {
            reason = stNote || "Station maintenance service is refreshing.";
        }

        return { reserveHealthy, severeAlert, explorerOfflineOnly, confirmedDeficit, reason };
    }

    function isBetterFeePlan(cand, best) {
        if (!best) return true;
        if (cand.paidSats !== best.paidSats) return cand.paidSats < best.paidSats;
        if (cand.tier !== best.tier) return cand.tier < best.tier;
        return cand.inputCount < best.inputCount;
    }

    function buildFeeCoinCandidates(btcFeeCoins, includeEmpty = false) {
        const asc = (btcFeeCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && (parseNonNegBigInt(c.sats, MAX_SATS_SUPPLY) ?? 0n) >= MIN_USER_SAT_UTXO)
            .map((c) => ({
                outpoint: String(c.outpoint).toLowerCase(),
                txid: String(c.txid).toLowerCase(),
                vout: Number(c.vout),
                sats: parseNonNegBigInt(c.sats, MAX_SATS_SUPPLY) ?? 0n
            }))
            .sort((a, b) => cmpBigAsc(a.sats, b.sats));

        const desc = asc.slice().reverse();
        const candidates = [];
        const seenKeys = new Set();

        const pushCandidate = (arr) => {
            const sig = arr.map((c) => c.outpoint).sort().join(",");
            if (!seenKeys.has(sig)) {
                seenKeys.add(sig);
                candidates.push(arr);
            }
        };

        if (includeEmpty) pushCandidate([]);
        for (const coin of asc) pushCandidate([coin]);
        if (asc.length >= 2) pushCandidate([asc[0], asc[1]]);
        for (let k = 2; k <= Math.min(desc.length, MAX_USER_SAT_INPUTS_PER_WITHDRAW); k++) {
            pushCandidate(desc.slice(0, k));
        }
        return { asc, desc, candidates };
    }

    function selectFeeCoinsForWithdrawal({
        recommendedFeeSats,
        stationFeeSats = 0,
        btcFeeCoins = [],
        confirmingCoins = [],
        lockedBtcFeeCoinsCount = 0,
        lockedBtcFeeSats = 0n,
        feerateSatVb = 1.5,
        sponsoredAvailable = false
    }) {
        const recMiner = Math.max(30, Math.floor(Number(recommendedFeeSats || 0)));
        const stFee = Math.max(0, Math.floor(Number(stationFeeSats || 0)));
        const rate = Math.max(MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb || 1.5));
        const maxSafeFeeNum = Number(MAX_SAFE_MINER_FEE_SATS);

        const { asc, desc, candidates } = buildFeeCoinCandidates(btcFeeCoins, false);
        if (!asc.length) {
            if (lockedBtcFeeCoinsCount > 0) {
                return { ok: false, reason: `Your ${lockedBtcFeeCoinsCount} Bitcoin timechain fee coin(s) (${formatSatsInt(lockedBtcFeeSats)}) are temporarily reserved by a Station lock.` };
            }
            if (confirmingCoins && confirmingCoins.length > 0) {
                return { ok: false, reason: "Your plain sats fee coin is still waiting for 3 confirmations on the Bitcoin timechain." };
            }
            const alt = sponsoredAvailable ? " Or switch to ⚡ PAY FEE IN nahs above." : "";
            return { ok: false, reason: `No confirmed plain sats fee coin (at least 1,000 sats) found on your bc1p address.${alt}` };
        }

        let best = null;
        for (const cand of candidates) {
            const baseFee = recMiner + Math.ceil(Math.max(0, cand.length - 1) * 58 * rate);
            const sumSats = cand.reduce((acc, c) => acc + c.sats, 0n);
            const needBig = BigInt(baseFee + stFee) + EXTERNAL_CARRIER_SATS;
            if (sumSats < needBig) continue;

            const uRemBig = sumSats - needBig;
            let feeSats = baseFee;
            let userPaidFeeSats = baseFee;
            let tier = 1;

            if (uRemBig >= MIN_USER_SAT_UTXO || uRemBig === 0n) {
                tier = 1;
            } else if (uRemBig >= MIN_BTC_CHANGE_SATS) {
                tier = 2;
            } else {
                tier = 3;
                userPaidFeeSats = baseFee + Number(uRemBig);
                if (uRemBig >= EXTERNAL_CARRIER_SATS) {
                    feeSats = baseFee + Number(uRemBig - (EXTERNAL_CARRIER_SATS - 1n));
                }
            }
            if (feeSats > maxSafeFeeNum || userPaidFeeSats > maxSafeFeeNum) continue;

            const entry = { selected: cand, feeSats, userPaidFeeSats, paidSats: BigInt(userPaidFeeSats), tier, inputCount: cand.length };
            if (isBetterFeePlan(entry, best)) best = entry;
        }

        if (best) {
            return { ok: true, selected: best.selected, feeSats: best.feeSats, userPaidFeeSats: best.userPaidFeeSats };
        }
        const maxSum = desc.slice(0, MAX_USER_SAT_INPUTS_PER_WITHDRAW).reduce((acc, c) => acc + c.sats, 0n);
        return { ok: false, reason: `Combined Bitcoin timechain fee coins (${formatSatsInt(maxSum)}) are below the required withdrawal fee.` };
    }

    async function computeTaprootKeypathSighash(version, locktime, inputs, outputs, inputIndex) {
        const prevouts = [];
        const amounts = [];
        const spks = [];
        const seqs = [];
        for (const inp of inputs) {
            prevouts.push(encodeOutpointLE(inp.txid, inp.vout));
            amounts.push(u64le(inp.value));
            spks.push(encodeVarInt(inp.scriptPubKey.length), inp.scriptPubKey);
            seqs.push(u32le(inp.sequence ?? 0xfffffffd));
        }
        const outBytes = outputs.map((out) => encodeTxOutBytes(out.value, out.scriptPubKey));

        const [shaPrevouts, shaAmounts, shaSpks, shaSeqs, shaOutputs] = await Promise.all([
            sha256(concatBytes(...prevouts)),
            sha256(concatBytes(...amounts)),
            sha256(concatBytes(...spks)),
            sha256(concatBytes(...seqs)),
            sha256(concatBytes(...outBytes))
        ]);

        const msg = concatBytes(
            new Uint8Array([0x00, 0x00]),
            u32le(version),
            u32le(locktime),
            shaPrevouts,
            shaAmounts,
            shaSpks,
            shaSeqs,
            shaOutputs,
            new Uint8Array([0x00]),
            u32le(inputIndex)
        );
        return await taggedHash("TapSighash", msg);
    }

    async function verifyAndSignPreparedWithdrawal({
        prepResp,
        userAddress,
        recipientAddress,
        amountNah,
        selectedFeeCoins,
        vaultAddress,
        expectedMinerFeeSats,
        expectedStationFeeSats
    }) {
        if (!prepResp || typeof prepResp !== "object") throw new Error("Invalid prepared withdrawal response.");
        const wid = String(prepResp.withdrawal_id ?? "").trim().toLowerCase();
        const txid = cleanHex64(prepResp.txid);
        const unsignedHex = String(prepResp.unsigned_hex ?? "").trim().toLowerCase();
        const shUserHex = Array.isArray(prepResp.sighashes_user) ? prepResp.sighashes_user : [];

        if (!isHexStr(wid, 32) || !txid || !isEvenHexStr(unsignedHex) || !shUserHex.length) {
            throw new Error("Prepared withdrawal details are incomplete.");
        }

        const parsedRaw = parseRawBitcoinTx(unsignedHex);
        if (parsedRaw.version !== 2 || parsedRaw.locktime !== 0) {
            throw new Error("Prepared withdrawal uses an unsupported transaction format.");
        }
        if ((await computeRawTxid(unsignedHex)) !== txid) {
            throw new Error("Prepared withdrawal transaction ID does not match the unsigned transaction.");
        }

        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const userSpk = addressToP2trSpk(userAddress);
        const recipSpk = addressToP2trSpk(recipientAddress);
        const vaultSpk = addressToP2trSpk(cleanVault);
        const userSpkHex = bytesToHex(userSpk);
        const recipSpkHex = bytesToHex(recipSpk);
        const vaultSpkHex = bytesToHex(vaultSpk);
        const amtBig = BigInt(amountNah);

        if (userSpkHex === vaultSpkHex || recipSpkHex === vaultSpkHex) {
            throw new Error("Withdrawal user or recipient address cannot match the Station Hot Vault address.");
        }

        const vaultSnap = await fetchDualSourceAddressSnapshot(cleanVault).catch(() => null);
        const effNahTip = vaultSnap ? vaultSnap.effNahTip : (await resolveConsensusTipHeight());
        const tracer = createTxTracer(effNahTip, cleanVault, vaultSnap ? vaultSnap.indexed3ConfNahByOp : null);

        const feeMap = new Map((selectedFeeCoins || []).map((c) => [`${c.txid}:${c.vout}`, c]));
        const seenUserOps = new Set();
        const userIndices = [];
        const parsedInputs = [];
        let userInSats = 0n;
        let totalVaultInNah = 0n;
        let vaultInputCount = 0;

        for (let i = 0; i < parsedRaw.inputs.length; i++) {
            const rawIn = parsedRaw.inputs[i];
            const op = `${rawIn.txid.toLowerCase()}:${rawIn.vout}`;
            if (feeMap.has(op)) {
                if (seenUserOps.has(op)) throw new Error(`Prepared withdrawal spends duplicate fee coin ${op}.`);
                seenUserOps.add(op);
                const satsVal = BigInt(feeMap.get(op).sats);
                parsedInputs.push({ txid: rawIn.txid.toLowerCase(), vout: rawIn.vout, value: satsVal, scriptPubKey: userSpk, sequence: rawIn.sequence });
                userIndices.push(i);
                userInSats += satsVal;
            } else {
                const mpPrev = await fetchMempoolTx(rawIn.txid);
                const voObj = (mpPrev && Array.isArray(mpPrev.vout)) ? mpPrev.vout[rawIn.vout] : null;
                if (!voObj) throw new Error(`Could not verify Station Vault coin ${op} on the Bitcoin timechain.`);
                if (String(voObj.scriptpubkey ?? "").trim().toLowerCase() !== vaultSpkHex) {
                    throw new Error(`Prepared withdrawal spends an unauthorized coin (${op}).`);
                }
                const vSats = parseNonNegBigInt(voObj.value ?? 0, MAX_SATS_SUPPLY) ?? 0n;
                if (vSats < INTERNAL_CARRIER_SATS) throw new Error("Station Vault coin carries an invalid sats amount.");
                const tr = await tracer.traceOutpointNah(rawIn.txid, rawIn.vout, MAX_VAULT_MEMPOOL_DEPTH);
                if (!tr.ok) throw new Error(`Could not verify nahs backing on Station Vault coin ${op} — retry shortly.`);
                totalVaultInNah += tr.nah;
                vaultInputCount++;
                parsedInputs.push({ txid: rawIn.txid.toLowerCase(), vout: rawIn.vout, value: vSats, scriptPubKey: vaultSpk, sequence: rawIn.sequence });
            }
        }

        if (vaultInputCount === 0 || userIndices.length !== feeMap.size || userIndices.length !== shUserHex.length) {
            throw new Error("Prepared withdrawal fee-coin signature count mismatch.");
        }
        if (totalVaultInNah < amtBig) throw new Error("Station Vault coins do not hold enough nahs to cover your withdrawal.");

        const parsedOutputs = parsedRaw.outputs;
        if (parsedOutputs.length < 2) throw new Error("Prepared withdrawal has an invalid output list.");
        const opRetSpk = parsedOutputs[0].scriptPubKey;
        if (parsedOutputs[0].value !== 0n || !opRetSpk || opRetSpk.length < 2 || opRetSpk[0] !== 0x6a || opRetSpk[1] !== 0x5d) {
            throw new Error("Prepared withdrawal is missing its nah transfer instruction.");
        }
        if (bytesToHex(parsedOutputs[1].scriptPubKey) !== recipSpkHex || parsedOutputs[1].value !== EXTERNAL_CARRIER_SATS) {
            throw new Error("Prepared withdrawal recipient output does not match your destination address.");
        }

        const rs = allocateRunestoneNahOutputs(parsedOutputs, totalVaultInNah);
        if (rs.status === "CENOTAPH") {
            throw new Error("Prepared withdrawal contains an invalid nah transfer instruction that would burn funds — aborted.");
        }
        if ((rs.alloc.get(1) ?? 0n) !== amtBig) {
            throw new Error("Prepared withdrawal does not deliver the exact requested nahs amount to the recipient.");
        }

        let conservedNah = 0n;
        let actualUserPlainChange = 0n;
        let userPlainChangeCount = 0;

        for (let vo = 0; vo < parsedOutputs.length; vo++) {
            const outObj = parsedOutputs[vo];
            const spkHex = bytesToHex(outObj.scriptPubKey);
            const outNah = rs.alloc.get(vo) ?? 0n;
            conservedNah += outNah;

            if (vo === 0 || vo === 1) continue;
            if (outNah > 0n && spkHex !== vaultSpkHex) {
                throw new Error("Prepared withdrawal routes extra nahs outside the Station Vault change outputs.");
            }
            if (spkHex === userSpkHex) {
                userPlainChangeCount++;
                actualUserPlainChange += outObj.value;
            } else if (spkHex !== vaultSpkHex) {
                throw new Error("Prepared withdrawal includes an unexpected external output address.");
            }
        }
        if (conservedNah !== totalVaultInNah) {
            throw new Error("Prepared withdrawal nahs outputs do not add up to the Station Vault inputs.");
        }

        const reqMinerFeeBig = BigInt(Math.max(30, Math.floor(Number(expectedMinerFeeSats || 0))));
        const quotedStFeeBig = BigInt(Math.max(0, Math.floor(Number(expectedStationFeeSats || 0))));
        const respStFeeBig = BigInt(Math.max(0, Math.floor(Number(prepResp.station_fee_sats ?? expectedStationFeeSats ?? 0))));
        if (respStFeeBig > quotedStFeeBig) throw new Error("Station exit fee exceeded the quoted fee.");

        const totalInSats = parsedInputs.reduce((acc, x) => acc + x.value, 0n);
        const totalOutSats = parsedOutputs.reduce((acc, x) => acc + x.value, 0n);
        if (totalInSats <= totalOutSats) throw new Error("Prepared withdrawal outputs exceed total input sats.");
        const onChainMinerFee = totalInSats - totalOutSats;
        if (onChainMinerFee < reqMinerFeeBig || onChainMinerFee > MAX_SAFE_MINER_FEE_SATS) {
            throw new Error("Prepared withdrawal network fee is outside safe bounds.");
        }

        const uRemSats = userInSats - EXTERNAL_CARRIER_SATS - respStFeeBig - reqMinerFeeBig;
        if (uRemSats < 0n) throw new Error("Selected Bitcoin timechain fee coins do not cover withdrawal fees.");
        const expectedUserPlainChange = uRemSats >= EXTERNAL_CARRIER_SATS ? uRemSats : 0n;
        const expectedChangeCount = expectedUserPlainChange > 0n ? 1 : 0;

        if (userPlainChangeCount !== expectedChangeCount || actualUserPlainChange !== expectedUserPlainChange) {
            throw new Error("Prepared withdrawal plain sats change output does not match exact fee math.");
        }

        const digests = [];
        for (let kIdx = 0; kIdx < userIndices.length; kIdx++) {
            const sh32 = await computeTaprootKeypathSighash(2, 0, parsedInputs, parsedOutputs, userIndices[kIdx]);
            if (bytesToHex(sh32) !== cleanHex64(shUserHex[kIdx])) {
                throw new Error("Prepared withdrawal signature check failed — aborting.");
            }
            digests.push(sh32);
        }

        const sigs = await signTaprootDigestsWithSession(digests, userAddress);
        return {
            withdrawal_id: wid,
            txid,
            amountNahBig: amtBig,
            user_sat_sigs_hex: sigs.map(bytesToHex),
            spent_user_outpoints: Array.from(feeMap.keys())
        };
    }

    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb }) {
        const wantNah = parseStrictNahAmount(amountNah);
        if (!wantNah) return { ok: false, reason: "Enter a valid whole-number nahs amount." };
        if (!isValidP2trAddress(userAddress) || !isValidP2trAddress(vaultAddress)) {
            return { ok: false, reason: "Invalid bc1p wallet or Vault address." };
        }

        const sortedNah = (nahCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && c.nah > 0n)
            .slice()
            .sort((a, b) => cmpBigDesc(a.nah, b.nah));
        if (!sortedNah.length) return { ok: false, reason: "No confirmed nahs coins available on your bc1p address." };

        const pickedNah = [];
        let sumNah = 0n;
        for (const c of sortedNah) {
            pickedNah.push(c);
            sumNah += c.nah;
            if (sumNah >= wantNah || pickedNah.length >= MAX_DEPOSIT_PACKETS_PER_TX) break;
        }
        if (sumNah < wantNah) {
            return { ok: false, reason: `Selected nahs coins (${formatNahInt(sumNah)}) are below ${formatNahInt(wantNah)}.` };
        }

        const changeNah = sumNah - wantNah;
        const rate = Math.min(MAX_FEERATE_SAT_VB, Math.max(MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb || 1.5)));
        const userSpk = addressToP2trSpk(userAddress);
        const vaultSpk = addressToP2trSpk(vaultAddress);

        const edicts = [{ amount: wantNah, outputIndex: 1 }];
        if (changeNah > 0n) edicts.push({ amount: changeNah, outputIndex: 2 });
        const ptrOutIdx = changeNah > 0n ? 2 : 0;

        const baseNahOuts = [{ value: INTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }];
        if (changeNah > 0n) baseNahOuts.push({ value: EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        const fixedOutSats = baseNahOuts.reduce((acc, o) => acc + o.value, 0n);

        const outsNoBtc = [
            { value: 0n, scriptPubKey: encodeNahRunestoneSpk(edicts, 1 + baseNahOuts.length, ptrOutIdx) },
            ...baseNahOuts
        ];
        const outsWithBtcProbe = [
            { value: 0n, scriptPubKey: encodeNahRunestoneSpk(edicts, 2 + baseNahOuts.length, ptrOutIdx) },
            ...baseNahOuts,
            { value: MIN_BTC_CHANGE_SATS, scriptPubKey: userSpk }
        ];

        const nahBaseSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n);
        const { candidates } = buildFeeCoinCandidates(btcFeeCoins, true);

        let sawFeeCapExceeded = false;
        let best = null;

        for (const feeSelection of candidates) {
            const numIns = pickedNah.length + feeSelection.length;
            const totalInSats = nahBaseSats + feeSelection.reduce((acc, c) => acc + c.sats, 0n);

            let res = null;
            const vbWith = computeExactTaprootVsize(numIns, outsWithBtcProbe);
            const feeWith = BigInt(Math.ceil(vbWith * rate));
            const remWith = totalInSats - fixedOutSats - feeWith;

            if (remWith >= MIN_BTC_CHANGE_SATS) {
                if (feeWith > MAX_DEPOSIT_MINER_FEE_SATS) {
                    sawFeeCapExceeded = true;
                    continue;
                }
                const outputs = outsWithBtcProbe.map((o, idx) => (
                    idx === outsWithBtcProbe.length - 1 ? { value: remWith, scriptPubKey: userSpk } : o
                ));
                res = {
                    pickedFee: feeSelection,
                    outputs,
                    feeSats: feeWith,
                    paidSats: feeWith,
                    vsize: vbWith,
                    tier: remWith >= MIN_USER_SAT_UTXO ? 1 : 2,
                    inputCount: feeSelection.length
                };
            } else {
                const vbNo = computeExactTaprootVsize(numIns, outsNoBtc);
                const feeNo = BigInt(Math.ceil(vbNo * rate));
                if (totalInSats >= fixedOutSats + feeNo) {
                    const effFee = totalInSats - fixedOutSats;
                    if (effFee > MAX_DEPOSIT_MINER_FEE_SATS) {
                        sawFeeCapExceeded = true;
                        continue;
                    }
                    res = {
                        pickedFee: feeSelection,
                        outputs: outsNoBtc,
                        feeSats: effFee,
                        paidSats: effFee,
                        vsize: vbNo,
                        tier: effFee === feeNo ? 1 : 3,
                        inputCount: feeSelection.length
                    };
                }
            }

            if (res && isBetterFeePlan(res, best)) best = res;
        }

        if (best) {
            return {
                ok: true,
                wantNah,
                changeNah,
                pickedNah,
                pickedFee: best.pickedFee,
                outputs: best.outputs,
                feeSats: best.feeSats,
                vsize: best.vsize
            };
        }
        if (sawFeeCapExceeded) {
            return { ok: false, reason: "Network fee exceeds the 50,000-sat safety limit — lower your sats/vB fee speed." };
        }
        return { ok: false, reason: "Not enough confirmed plain sats to cover the top-up network fee." };
    }

    async function buildSignedPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb }) {
        const plan = planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb });
        if (!plan.ok) throw new Error(plan.reason);

        const userSpk = addressToP2trSpk(userAddress);
        const allIns = [...plan.pickedNah, ...plan.pickedFee];
        const inputs = allIns.map((c) => ({ txid: c.txid, vout: c.vout, value: c.sats, scriptPubKey: userSpk, sequence: 0xfffffffd }));
        const outputs = plan.outputs;

        const digests = [];
        for (let i = 0; i < inputs.length; i++) digests.push(await computeTaprootKeypathSighash(2, 0, inputs, outputs, i));
        const sigs = await signTaprootDigestsWithSession(digests, userAddress);

        const inBytes = concatBytes(
            encodeVarInt(inputs.length),
            ...inputs.map((inp) => concatBytes(encodeOutpointLE(inp.txid, inp.vout), new Uint8Array([0x00]), u32le(inp.sequence)))
        );
        const outBytes = concatBytes(
            encodeVarInt(outputs.length),
            ...outputs.map((out) => encodeTxOutBytes(out.value, out.scriptPubKey))
        );
        const baseTx = concatBytes(u32le(2), inBytes, outBytes, u32le(0));
        const witBytes = concatBytes(...sigs.map((s) => concatBytes(new Uint8Array([0x01, 0x40]), s)));
        const fullTx = concatBytes(u32le(2), new Uint8Array([0x00, 0x01]), inBytes, outBytes, witBytes, u32le(0));

        const txid = bytesToHex((await sha256d(baseTx)).reverse());
        return {
            txid,
            vout: 1,
            amountNah: toJsonSafeInt(plan.wantNah),
            amountNahStr: plan.wantNah.toString(),
            amountNahBig: plan.wantNah,
            feeSats: Number(plan.feeSats),
            vsize: plan.vsize,
            rawHex: bytesToHex(fullTx),
            spentOutpoints: allIns.map((c) => c.outpoint)
        };
    }

    async function snapshotColdAddressBaseline(coldAddress) {
        const clean = String(coldAddress ?? "").trim().toLowerCase();
        const startedAtSec = Math.floor(Date.now() / 1000);
        const txids = new Set();

        const [txsRes, tipRes] = await Promise.allSettled([
            fetchMempoolAddressTxs(clean),
            fetchMempoolTipHeight()
        ]);
        let startTipHeight = tipRes.status === "fulfilled" ? Number(tipRes.value || 0) : (cachedMempoolTip.value || 0);

        if (txsRes.status === "fulfilled") {
            for (const tx of txsRes.value) {
                if (!tx || !tx.txid) continue;
                txids.add(String(tx.txid).toLowerCase());
                const bh = Math.floor(Number((tx.status && tx.status.confirmed && tx.status.block_height) || 0));
                if (bh > startTipHeight) startTipHeight = bh;
            }
            return { ok: true, txids, startedAtSec, startTipHeight };
        }
        return { ok: false, txids, startedAtSec, startTipHeight };
    }

    async function detectColdAddressMempoolNah({
        coldAddress,
        vaultAddress = "",
        exactAmountNah = 0n,
        minAmountNah = 1n,
        baseline = null,
        watchedMempoolTxids = null,
        paidTxids = null,
        verifiedVaultExitAmounts = []
    }) {
        const cleanCold = String(coldAddress ?? "").trim().toLowerCase();
        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();

        const isBaselineObj = Boolean(baseline && typeof baseline === "object" && !(baseline instanceof Set));
        const baseSet = isBaselineObj ? baseline.txids : (baseline || new Set());
        const startedAtSec = isBaselineObj ? Number(baseline.startedAtSec || 0) : 0;
        const startTipHeight = isBaselineObj ? Number(baseline.startTipHeight || 0) : 0;
        const watchedSet = watchedMempoolTxids || new Set();
        const paidSet = paidTxids || new Set();
        const exitAmtSet = new Set((verifiedVaultExitAmounts || []).map((a) => String(a)));

        let txs;
        try { txs = await fetchMempoolAddressTxs(cleanCold); } catch (e) { return null; }

        if (isBaselineObj && !baseline.ok) {
            const tipHeight = cachedMempoolTip.value || (await fetchMempoolTipHeight().catch(() => 0));
            const anchorHeight = startTipHeight > 0 ? startTipHeight : (tipHeight > 1 ? (tipHeight - 1) : 0);
            for (const tx of txs) {
                if (!tx || !tx.txid) continue;
                const txid = String(tx.txid).toLowerCase();
                if (watchedSet.has(txid) || paidSet.has(txid)) continue;
                const isConf = Boolean(tx.status && tx.status.confirmed);
                if (!isConf) continue;
                const bh = Math.floor(Number((tx.status && tx.status.block_height) || 0));
                const blkTime = Number((tx.status && tx.status.block_time) || 0);
                if (anchorHeight > 0 ? (bh > 0 && bh <= anchorHeight) : (startedAtSec === 0 || (blkTime > 0 && blkTime < (startedAtSec - 1800)))) {
                    baseSet.add(txid);
                }
            }
            baseline.ok = true;
        }

        // Pre-filter candidate txs synchronously so idle shop tablets issue zero extra tip/indexer requests
        const candidates = [];
        for (const tx of txs) {
            if (!tx || !tx.txid) continue;
            const txid = String(tx.txid).toLowerCase();
            if (baseSet.has(txid) || paidSet.has(txid)) continue;
            const isConf = Boolean(tx.status && tx.status.confirmed);
            if (!isConf && watchedSet.has(txid)) continue;

            const vouts = Array.isArray(tx.vout) ? tx.vout : [];
            const coldVoutIndices = [];
            for (let voIdx = 0; voIdx < vouts.length; voIdx++) {
                if (String((vouts[voIdx] && vouts[voIdx].scriptpubkey_address) || "").toLowerCase() === cleanCold) {
                    coldVoutIndices.push(voIdx);
                }
            }
            if (coldVoutIndices.length > 0) candidates.push({ tx, txid, isConf, coldVoutIndices });
        }
        if (!candidates.length) return null;

        const [effNahTip, coldNahData] = await Promise.all([
            resolveConsensusTipHeight(),
            fetchNahAddressCached(cleanCold).catch(() => null)
        ]);

        const coldIndexedNahByTx = new Map();
        if (coldNahData && Array.isArray(coldNahData.utxos)) {
            for (const rawNu of coldNahData.utxos) {
                const p = parseNahIndexerUtxo(rawNu, cleanCold);
                if (p && p.nah > 0n) {
                    coldIndexedNahByTx.set(p.txid, (coldIndexedNahByTx.get(p.txid) || 0n) + p.nah);
                }
            }
        }

        const tracer = createTxTracer(effNahTip, cleanVault);
        const exactBig = BigInt(exactAmountNah || 0n);
        const minBig = BigInt(minAmountNah || 1n);

        for (const { tx, txid, isConf, coldVoutIndices } of candidates) {
            let customerCounterparty = "";
            let fallbackCounterparty = "";
            let fromVault = false;
            for (const vin of (tx.vin || [])) {
                const prevAddr = String((vin && vin.prevout && vin.prevout.scriptpubkey_address) || "").toLowerCase();
                if (!prevAddr || prevAddr === cleanCold) continue;
                if (!fallbackCounterparty) fallbackCounterparty = prevAddr;
                if (cleanVault && prevAddr === cleanVault) fromVault = true;
                else if (!customerCounterparty) customerCounterparty = prevAddr;
            }

            const indexedHit = isConf && coldIndexedNahByTx.has(txid);
            let coldOutNah = indexedHit ? coldIndexedNahByTx.get(txid) : 0n;
            let traceDefinitive = indexedHit;
            if (!indexedHit) {
                const tr = await tracer.traceTxOutputs(txid, MAX_VAULT_MEMPOOL_DEPTH);
                for (const voIdx of coldVoutIndices) coldOutNah += tr.alloc.get(voIdx) ?? 0n;
                const hasPossibleColdVout = coldVoutIndices.some((voIdx) => tr.possibleVouts.has(voIdx));
                traceDefinitive = Boolean(tr.exact || (!tr.isCenotaph && !hasPossibleColdVout));
            }
            if (coldOutNah <= 0n) {
                if (traceDefinitive && isConf) baseSet.add(txid);
                continue;
            }

            const matches = exactBig > 0n ? (coldOutNah === exactBig) : (coldOutNah >= minBig);
            if (!matches || (fromVault && !exitAmtSet.has(coldOutNah.toString()))) {
                if (traceDefinitive && isConf) baseSet.add(txid);
                continue;
            }

            return {
                txid,
                amountNahBig: coldOutNah,
                confirmed: isConf,
                blockHeight: isConf ? Number((tx.status && tx.status.block_height) || 0) : 0,
                counterparty: customerCounterparty || fallbackCounterparty,
                fromVault
            };
        }
        return null;
    }

    let selfTestDonePromise = null;

    async function runSelfTest() {
        if (selfTestDonePromise) return await selfTestDonePromise;
        selfTestDonePromise = (async () => {
            assertCipherApiReady();
            await ensureNumsColdAddress();
            await getEmptyPorSubtreeHashes();

            if (formatNahInt(1n) !== "1 nah" || formatNahInt(2n) !== "2 nahs" || formatSatsInt(1n) !== "1 sat" || formatSatsInt(2n) !== "2 sats") {
                throw new Error("Unit formatter self-test failed.");
            }
            if (
                !hasMinTimechainConfs(950000, 950002, 946855) ||
                hasMinTimechainConfs(950001, 950002, 946855) ||
                !isPaginatedExplorerEnvelope({ total: 50 }, 25) ||
                isPaginatedExplorerEnvelope({ utxos: [] }, 0) ||
                !isRestrictedNonPublicHost("::ffff:7f00:1", false) ||
                !isRestrictedNonPublicHost("64:ff9b::a9fe:a9fe", false) ||
                !isRestrictedNonPublicHost("2002:0a00:0001::1", false) ||
                !isLoopbackHost("shop.localhost") ||
                isRestrictedNonPublicHost("2606:4700:4700::1111", false) ||
                coerceStationInputUrl("[::1]:8090", true) !== "http://[::1]:8090"
            ) {
                throw new Error("IPv6/SSRF, conf & pagination guard self-test failed.");
            }

            const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
            let tweakedPriv32 = null;
            try {
                const { account, tweakedPriv32: priv } = await deriveTweakedTaprootKeyMaterial(vecBytes, true);
                tweakedPriv32 = priv;
                if (account.address !== "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr") {
                    throw new Error("BIP-86 Taproot derivation vector self-test failed.");
                }
                const safeUri = encodeNahPaymentUri({
                    recipientAddress: account.address,
                    stationUrl: "https://station.nahkahmotors.com",
                    memo: "SN (v4.8)"
                });
                const decMd = decodeNahPaymentUri(`[⚡ Zap [100k] nahs](https://pay.nahkahmotors.com/#${safeUri})`, "https://station.nahkahmotors.com", true);
                if (safeUri.includes("(") || safeUri.includes(")") || decMd.memo !== "SN (v4.8)") {
                    throw new Error("Markdown-safe URI codec self-test failed.");
                }
                const testDigest = await sha256(utf8Bytes("nah_pay_v48_selftest"));
                const sig64 = await signSchnorrBip340(testDigest, tweakedPriv32);
                if (!(await verifySchnorrHex(bytesToHex(sig64), testDigest, account.outputPubkeyHex))) {
                    throw new Error("BIP-340 Schnorr signature self-test failed.");
                }

                // Verify Tag 22 pointer keeps Vault vout 1 and plain-sats BTC change closed on deposits
                const sampleSpk = addressToP2trSpk(account.address);
                const rsExact = allocateRunestoneNahOutputs([
                    { value: 0n, scriptPubKey: encodeNahRunestoneSpk([{ amount: 100000n, outputIndex: 1 }], 3, 0) },
                    { value: 330n, scriptPubKey: sampleSpk },
                    { value: 1200n, scriptPubKey: sampleSpk }
                ], null);
                if (rsExact.openVouts.size !== 0 || rsExact.alloc.get(1) !== 100000n) {
                    throw new Error("Runestone Tag 22 pointer self-test failed.");
                }

                // Verify consecutive 60s empty-tree PoR root rotations at por_seq #1 pass cleanly
                const r1 = recordAndCheckPorSeq(account.outputPubkeyHex, account.address, "", { por_seq: 1 }, 0, 0n, "aa".repeat(32));
                const r2 = recordAndCheckPorSeq(account.outputPubkeyHex, account.address, "", { por_seq: 1 }, 0, 0n, "bb".repeat(32));
                POR_SEQ_TRACKER.delete(`${account.address}#1`);
                POR_SEQ_MONO_TRACKER.delete(`${account.outputPubkeyHex}|${account.address}|`);
                if (!r1.ok || !r2.ok) {
                    throw new Error("Empty-tree PoR sequence tracker self-test failed.");
                }
            } finally {
                zeroize(vecBytes, tweakedPriv32);
            }

            const pickClean = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 350,
                stationFeeSats: 330,
                btcFeeCoins: [
                    { outpoint: `${"aa".repeat(32)}:0`, txid: "aa".repeat(32), vout: 0, sats: 1500n },
                    { outpoint: `${"bb".repeat(32)}:1`, txid: "bb".repeat(32), vout: 1, sats: 10000n }
                ],
                feerateSatVb: 1.5
            });
            if (!pickClean.ok || pickClean.selected.length !== 1 || pickClean.selected[0].sats !== 10000n || pickClean.userPaidFeeSats !== 350) {
                throw new Error("Clean-change fee-coin selector self-test failed.");
            }

            const pickFold = selectFeeCoinsForWithdrawal({
                recommendedFeeSats: 350,
                stationFeeSats: 330,
                btcFeeCoins: [{ outpoint: `${"cc".repeat(32)}:0`, txid: "cc".repeat(32), vout: 0, sats: 1800n }],
                feerateSatVb: 1.5
            });
            if (!pickFold.ok || pickFold.feeSats !== 379 || pickFold.userPaidFeeSats !== 924) {
                throw new Error("Sub-600 remainder fold self-test failed.");
            }
            return true;
        })();

        try { return await selfTestDonePromise; } catch (err) { selfTestDonePromise = null; throw err; }
    }

    const keysApi = {
        MAX_NAH_SUPPLY, MAX_SATS_SUPPLY, MIN_RELAY_FEERATE_SAT_VB, MAX_FEERATE_SAT_VB,
        MAX_DEPOSIT_PACKETS_PER_TX, MAX_USER_SAT_INPUTS_PER_WITHDRAW, HTTP_CEREMONY_TIMEOUT_MS,
        putBoundedLru, escapeHtml, utf8Bytes, truncateUtf8Str, isHexStr,
        cmpBigAsc, cmpBigDesc, parseNonNegBigInt, parseStrictNahAmount, computeOperatorFeeNah,
        toJsonSafeInt, formatNahInt, formatSatsInt, formatReceiptMatchCode,
        isValidP2trAddress, getForbiddenRecipientReason, explainInvalidRecipientAddress,
        normalizeStationUrl, normalizeOptionalStationUrl, coerceStationInputUrl, isLoopbackStationUrl, inspectStationUrlBinding,
        encodeNahPaymentUri, encodeNahWebQrUrl, unwrapNahPaymentInput, decodeNahPaymentUri, tryParseNahInput,
        markSessionOutpointsSpent, clearSessionOutpointsSpent,
        requestRawWithTimeout, fetchMempoolTipHeight, fetchNahIndexerTipHeight,
        ensureWordlistReady, isWordlistReady, matchBip39WordsByPrefix, getValidNextBip39Letters,
        validateMnemonic, evaluatePasswordStrength, hasStoredVault, isSessionUnlocked, refreshSessionTimeout,
        lockSessionRamKey, wipeStoredVaultAndSession, importAndEncryptTaprootWallet, unlockStoredTaprootWallet,
        buildSignedStationAuth, isOpenRunestoneOutpoint,
        verifyPaymentReceipt, verifyPorRootDetailed, verifyPorLeafProofDetailed,
        fetchCrossVerifiedTimechainCoins, verifyIndependentVaultTimechainNah,
        synthesizeReserveHealth, selectFeeCoinsForWithdrawal, verifyAndSignPreparedWithdrawal,
        planPocketDepositTx, buildSignedPocketDepositTx, snapshotColdAddressBaseline, detectColdAddressMempoolNah,
        runSelfTest
    };

    Object.freeze(keysApi);
    window.NahPayKeys = keysApi;
})();
