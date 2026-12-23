// ============================================================================
// NAH-PAY-KEYS.JS (v4.0): LAYER 1A — SECP256K1, BIP-86/340, VAULT & URI CODEC
// Design Philosophy: Zero Dependencies • ~3ms Zero-String RAM Signing • Verify
// Standards: BIP-39 (SHA-256 Pinned), BIP-32, BIP-86 (bc1p), BIP-340 Schnorr,
//            PBKDF2-SHA256 (600,000 rounds) + AES-256-GCM + 5-Try Self-Destruct
// Load Order: nah-pay-keys.js (1A) -> core (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const webCrypto = window.crypto;

    function assertWebCryptoReady() {
        if (!webCrypto || !webCrypto.subtle || typeof webCrypto.getRandomValues !== "function") {
            throw new Error("Secure Context Required: WebCrypto API is unavailable — open nah pay over HTTPS (or localhost).");
        }
    }

    // --- 1. PROTOCOL CONSTANTS, SUPPLY BOUNDS & TAGGED-HASH DOMAINS (v8.0 PARITY) ---
    const PROTOCOL_TAG_V = "v80";
    const NAH_RUNE_BLOCK = 946855n;
    const NAH_RUNE_TX = 118n;
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;

    const INTERNAL_CARRIER_SATS = 330n;
    const EXTERNAL_CARRIER_SATS = 546n;
    const MIN_USER_SAT_UTXO = 1000n;
    const MAX_SAFE_MINER_FEE_SATS = 500000n;

    const MIN_RELAY_FEERATE_SAT_VB = 0.1;
    const MAX_FEERATE_SAT_VB = 1000;
    const MIN_L1_CONFIRMATIONS = 3;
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

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";
    const BIP39_CACHE_KEY = "nah_bip39_verified_wordlist_v1";
    const PAY_VAULT_STORAGE_KEY = "nah_pay_aes_vault_v1";
    const PAY_GUARD_STORAGE_KEY = "nah_pay_guard_v1";
    const PAY_VAULT_AAD = "NAH-PAY-POCKET-VAULT-V1-PBKDF2-600000-TAPROOT";

    const PBKDF2_ROUNDS = 600000;
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;
    const DEFAULT_WEB_PAY_BASE = "https://pay.nahkahmotors.com/";

    // secp256k1 curve parameters
    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
    const POW_EXP_LIFT = (P + 1n) >> 2n;

    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;
    const ALLOWED_URI_KEYS = new Set(["amount", "station", "rail", "memo"]);

    const TEXT_ENC = new TextEncoder();
    const TEXT_DEC = new TextDecoder();
    const TAG_PREFIX_CACHE = new Map();

    let numsColdAddress = "";
    let numsColdPromise = null;

    // --- 2. BYTE, BIGINT, HTML SANITIZER & INTEGER FORMATTER PRIMITIVES ---
    function escapeHtml(val) {
        return String(val ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function utf8Bytes(str) {
        return TEXT_ENC.encode(String(str ?? ""));
    }

    function utf8Decode(bytes) {
        return TEXT_DEC.decode(bytes);
    }

    function sanitizeControlChars(str) {
        return String(str ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
    }

    function truncateUtf8Str(str, maxBytes = 60) {
        const clean = sanitizeControlChars(str);
        if (!clean) return "";
        const cap = Math.max(1, Math.floor(Number(maxBytes) || 60));
        if (utf8Bytes(clean).length <= cap) return clean;
        let out = "";
        for (const ch of clean) {
            const cand = out + ch;
            if (utf8Bytes(cand).length > cap) break;
            out = cand;
        }
        return out.trim();
    }

    function isHexStr(val, expectedCharLen = 0) {
        if (typeof val !== "string") return false;
        const s = val.trim();
        if (!s) return false;
        if (expectedCharLen > 0 && s.length !== expectedCharLen) return false;
        return /^[0-9a-f]+$/i.test(s);
    }

    function isEvenHexStr(val) {
        return typeof val === "string" && (val.trim().length & 1) === 0 && isHexStr(val);
    }

    function bytesToHex(bytes) {
        const out = new Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) {
            out[i] = bytes[i].toString(16).padStart(2, "0");
        }
        return out.join("");
    }

    function hexToBytes(hexStr) {
        const clean = String(hexStr ?? "").trim().replace(/^0x/i, "");
        if (!clean || (clean.length & 1) !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
            throw new Error("Invalid hexadecimal string.");
        }
        const out = new Uint8Array(clean.length >> 1);
        for (let i = 0; i < out.length; i++) {
            out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    function bytesToBigInt(bytes) {
        if (!bytes || bytes.length === 0) return 0n;
        return BigInt("0x" + bytesToHex(bytes));
    }

    function bigIntTo32Bytes(numBig) {
        const hex = mod(BigInt(numBig), 1n << 256n).toString(16).padStart(64, "0");
        return hexToBytes(hex);
    }

    function uint64BigEndianBytes(valBig) {
        const v = BigInt(valBig);
        if (v < 0n || v > 0xFFFFFFFFFFFFFFFFn) {
            throw new Error("Integer out of uint64 range.");
        }
        const out = new Uint8Array(8);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, Number((v >> 32n) & 0xFFFFFFFFn) >>> 0, false);
        dv.setUint32(4, Number(v & 0xFFFFFFFFn) >>> 0, false);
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

    function cmpBigAsc(a, b) {
        return a < b ? -1 : (a > b ? 1 : 0);
    }

    function cmpBigDesc(a, b) {
        return a > b ? -1 : (a < b ? 1 : 0);
    }

    function parseNonNegBigInt(val, maxBig = MAX_NAH_SUPPLY) {
        if (typeof val === "bigint") {
            return (val >= 0n && (maxBig === null || val <= maxBig)) ? val : null;
        }
        if (typeof val === "number") {
            if (!Number.isSafeInteger(val) || val < 0) return null;
            const b = BigInt(val);
            return (maxBig === null || b <= maxBig) ? b : null;
        }
        if (typeof val === "string") {
            const s = val.trim();
            if (!/^\d+$/.test(s) || s.length > 20) return null;
            const b = BigInt(s);
            return (maxBig === null || b <= maxBig) ? b : null;
        }
        return null;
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

    function toJsonSafeInt(valBig) {
        const b = BigInt(valBig);
        if (b < 0n || b > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Integer exceeds safe JSON number bounds.");
        }
        return Number(b);
    }

    function formatNahInt(val) {
        const b = parseNonNegBigInt(val, null) ?? 0n;
        const unit = b === 1n ? "nah" : "nahs";
        return `${b.toLocaleString("en-US")} ${unit}`;
    }

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId ?? "").trim().toUpperCase();
        if (!/^[0-9A-F]{12,64}$/.test(clean)) return "#---";
        return `#${clean.slice(0, 3)}-${clean.slice(3, 6)}`;
    }

    // --- 3. WEBCRYPTO HASHING & TAGGED PROTOCOL TRANSCRIPTS ---
    async function sha256(bytes) {
        assertWebCryptoReady();
        const buf = await webCrypto.subtle.digest("SHA-256", bytes);
        return new Uint8Array(buf);
    }

    async function sha256d(bytes) {
        return await sha256(await sha256(bytes));
    }

    async function hmacSha512(keyBytes, dataBytes) {
        assertWebCryptoReady();
        const k = await webCrypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
        const sig = await webCrypto.subtle.sign("HMAC", k, dataBytes);
        return new Uint8Array(sig);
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

    // --- 4. SECP256K1 JACOBIAN ARITHMETIC & SELF-VERIFIED BIP-340 SCHNORR ---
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
        if (oldR === 0n) throw new Error("Modular inverse of zero does not exist.");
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
        const r = (2n * mod(s2 - s1)) % P;
        const v = (u1 * i) % P;
        const x3 = mod(r * r - j - 2n * v);
        const y3 = mod(r * (v - x3) - 2n * s1 * j);
        const z1PlusZ2 = z1 + z2;
        const z3 = mod((z1PlusZ2 * z1PlusZ2 - z1z1 - z2z2) * h);
        return [x3, y3, z3];
    }

    function jacToAffine(pt) {
        if (!pt || pt[2] === 0n) return null;
        const zInv = modInv(pt[2], P);
        const z2 = (zInv * zInv) % P;
        return [(pt[0] * z2) % P, (pt[1] * z2 * zInv) % P];
    }

    function jacMul(ax, ay, scalar) {
        let k = mod(BigInt(scalar), N);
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

    function pointAdd(p1, p2) {
        if (!p1) return p2;
        if (!p2) return p1;
        return jacToAffine(jacAdd([p1[0], p1[1], 1n], [p2[0], p2[1], 1n]));
    }

    function pointMul(scalar, basePt = [GX, GY]) {
        if (!basePt) return null;
        return jacToAffine(jacMul(basePt[0], basePt[1], scalar));
    }

    function liftX(x32Bytes) {
        if (!(x32Bytes instanceof Uint8Array) || x32Bytes.length !== 32) return null;
        const x = bytesToBigInt(x32Bytes);
        if (x >= P) return null;
        const c = mod(modPow(x, 3n, P) + 7n, P);
        const y = modPow(c, POW_EXP_LIFT, P);
        if ((y * y) % P !== c) return null;
        return [x, (y & 1n) === 0n ? y : (P - y)];
    }

    function xonlyPubkeyFromPriv(priv32Bytes) {
        if (!(priv32Bytes instanceof Uint8Array) || priv32Bytes.length !== 32) {
            throw new Error("Private key must be 32 bytes.");
        }
        const d = bytesToBigInt(priv32Bytes);
        if (d <= 0n || d >= N) throw new Error("Invalid secp256k1 private key scalar.");
        const pt = pointMul(d);
        return bigIntTo32Bytes(pt[0]);
    }

    async function schnorrSign(msg32Bytes, priv32Bytes) {
        assertWebCryptoReady();
        if (!(msg32Bytes instanceof Uint8Array) || msg32Bytes.length !== 32) {
            throw new Error("Schnorr message digest must be 32 bytes.");
        }
        const d0 = bytesToBigInt(priv32Bytes);
        if (d0 <= 0n || d0 >= N) throw new Error("Invalid Schnorr private key scalar.");

        const [px, py] = pointMul(d0);
        const evenPy = (py & 1n) === 0n ? py : (P - py);
        const d = (py & 1n) === 0n ? d0 : (N - d0);

        const aux = webCrypto.getRandomValues(new Uint8Array(32));
        const tHash = await taggedHash("BIP0340/aux", aux);
        const dBytes = bigIntTo32Bytes(d);
        const tXor = new Uint8Array(32);
        for (let i = 0; i < 32; i++) tXor[i] = dBytes[i] ^ tHash[i];

        const pBytes = bigIntTo32Bytes(px);
        const randHash = await taggedHash("BIP0340/nonce", tXor, pBytes, msg32Bytes);
        zeroize(aux, tHash, dBytes, tXor);

        const k0 = mod(bytesToBigInt(randHash), N);
        if (k0 === 0n) throw new Error("Invalid zero BIP-340 nonce.");
        const [rx, ry] = pointMul(k0);
        const evenRy = (ry & 1n) === 0n ? ry : (P - ry);
        const k = (ry & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rx);

        const eHash = await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32Bytes);
        const e = mod(bytesToBigInt(eHash), N);
        const s = mod(k + e * d, N);

        // Hardware fault self-verification: s*G == R + e*P
        const lhs = jacMul(GX, GY, s);
        const rhs = jacAdd([rx, evenRy, 1n], jacMul(px, evenPy, e));
        const lhsAff = jacToAffine(lhs);
        const rhsAff = jacToAffine(rhs);
        if (!lhsAff || !rhsAff || lhsAff[0] !== rhsAff[0] || lhsAff[1] !== rhsAff[1]) {
            throw new Error("Hardware fault detected: BIP-340 Schnorr signature self-check failed.");
        }
        return concatBytes(rBytes, bigIntTo32Bytes(s));
    }

    async function schnorrVerify(msg32Bytes, pubkey32Bytes, sig64Bytes) {
        if (
            !(msg32Bytes instanceof Uint8Array) || msg32Bytes.length !== 32 ||
            !(pubkey32Bytes instanceof Uint8Array) || pubkey32Bytes.length !== 32 ||
            !(sig64Bytes instanceof Uint8Array) || sig64Bytes.length !== 64
        ) {
            return false;
        }
        const pPt = liftX(pubkey32Bytes);
        if (!pPt) return false;
        const rBytes = sig64Bytes.subarray(0, 32);
        const r = bytesToBigInt(rBytes);
        const s = bytesToBigInt(sig64Bytes.subarray(32, 64));
        if (r >= P || s >= N) return false;

        const eHash = await taggedHash("BIP0340/challenge", rBytes, pubkey32Bytes, msg32Bytes);
        const e = mod(bytesToBigInt(eHash), N);
        const rPt = jacToAffine(jacAdd(jacMul(GX, GY, s), jacMul(pPt[0], P - pPt[1], e)));
        return Boolean(rPt && (rPt[1] & 1n) === 0n && rPt[0] === r);
    }

    // --- 5. BECH32 / BECH32M (bc1p TAPROOT), NUMS & RECIPIENT SAFETY CHECKS ---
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

    function encodeBech32(hrp, witnessVer, witnessProg) {
        const isBech32m = witnessVer > 0;
        const specConst = isBech32m ? BECH32M_CONST : 1;
        const words = [witnessVer, ...convertBits(witnessProg, 8, 5, true)];
        const hrpExp = [];
        for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) >> 5);
        hrpExp.push(0);
        for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) & 31);
        const modVal = bech32Polymod([...hrpExp, ...words, 0, 0, 0, 0, 0, 0]) ^ specConst;
        const chk = [];
        for (let p = 0; p < 6; p++) chk.push((modVal >> (5 * (5 - p))) & 31);
        return hrp + "1" + [...words, ...chk].map((d) => BECH32_CHARSET[d]).join("");
    }

    function encodeBech32mP2tr(xonlyPk32) {
        if (!liftX(xonlyPk32)) throw new Error("Invalid Taproot x-only public key.");
        return encodeBech32("bc", 1, xonlyPk32);
    }

    function decodeBech32Address(addr) {
        if (typeof addr !== "string") return null;
        const clean = addr.trim();
        if (clean.length < 14 || clean.length > 90) return null;
        if (clean !== clean.toLowerCase() && clean !== clean.toUpperCase()) return null;
        const low = clean.toLowerCase();
        if (!low.startsWith("bc1")) return null;
        const dataPart = low.slice(3);
        if (dataPart.length < 6) return null;
        const words = [];
        for (let i = 0; i < dataPart.length; i++) {
            const idx = BECH32_CHARSET.indexOf(dataPart[i]);
            if (idx === -1) return null;
            words.push(idx);
        }
        const ver = words[0];
        if (ver > 16) return null;
        const expectedConst = ver === 0 ? 1 : BECH32M_CONST;
        if (bech32Polymod([3, 3, 0, 2, 3, ...words]) !== expectedConst) return null;
        const prog = convertBits(words.slice(1, -6), 5, 8, false);
        if (!prog || prog.length < 2 || prog.length > 40) return null;
        if (ver === 0 && prog.length !== 20 && prog.length !== 32) return null;
        if (ver === 1 && prog.length !== 32) return null;
        return { version: ver, program: new Uint8Array(prog) };
    }

    function decodeP2trAddress(addr) {
        const dec = decodeBech32Address(addr);
        if (!dec || dec.version !== 1 || dec.program.length !== 32) return null;
        return liftX(dec.program) ? dec.program : null;
    }

    function isValidP2trAddress(addr) {
        return decodeP2trAddress(addr) !== null;
    }

    function p2trSpkFromPubkey(xonlyPk32) {
        if (!(xonlyPk32 instanceof Uint8Array) || xonlyPk32.length !== 32 || !liftX(xonlyPk32)) {
            throw new Error("Invalid 32-byte Taproot public key.");
        }
        return concatBytes(new Uint8Array([0x51, 0x20]), xonlyPk32);
    }

    function addressToP2trSpk(addr) {
        const pk32 = decodeP2trAddress(addr);
        if (!pk32) throw new Error("Address must be a valid bc1p Bitcoin Taproot address.");
        return concatBytes(new Uint8Array([0x51, 0x20]), pk32);
    }

    function spkToP2trAddress(spkBytesOrHex) {
        let b = spkBytesOrHex;
        if (typeof b === "string") {
            if (!isHexStr(b, 68)) return "";
            b = hexToBytes(b);
        }
        if (!(b instanceof Uint8Array) || b.length !== 34 || b[0] !== 0x51 || b[1] !== 0x20) {
            return "";
        }
        const pk32 = b.subarray(2, 34);
        return liftX(pk32) ? encodeBech32("bc", 1, pk32) : "";
    }

    async function ensureNumsColdAddress() {
        if (numsColdAddress) return numsColdAddress;
        if (numsColdPromise) return await numsColdPromise;
        numsColdPromise = (async () => {
            for (let ctr = 0; ctr < 256; ctr++) {
                const cand = await taggedHash(NUMS_DOMAIN_TAG, utf8Bytes(`NAH_STATION_DEFAULT_COLD_WALLET|${ctr}`));
                if (liftX(cand)) {
                    numsColdAddress = encodeBech32("bc", 1, cand);
                    return numsColdAddress;
                }
            }
            throw new Error("Could not derive NUMS placeholder address.");
        })();
        try {
            return await numsColdPromise;
        } finally {
            numsColdPromise = null;
        }
    }

    function getNumsColdAddress() {
        return numsColdAddress;
    }

    function getForbiddenRecipientReason(addr, stationInfo = null) {
        const clean = String(addr ?? "").trim().toLowerCase();
        if (!clean) return "";
        if (numsColdAddress && clean === numsColdAddress) {
            return "Unspendable default Station placeholder address (STATION_COLD_ADDRESS not configured).";
        }
        if (stationInfo && typeof stationInfo === "object") {
            const vAddr = String(stationInfo.vault_address || "").trim().toLowerCase();
            const sAddr = String(stationInfo.station_address || "").trim().toLowerCase();
            if (vAddr && clean === vAddr) {
                return "Internal Station Hot Vault address cannot be used as a payment recipient.";
            }
            if (sAddr && clean === sAddr) {
                return "Internal Station signing key address cannot be used as a payment recipient.";
            }
        }
        return "";
    }

    function explainInvalidRecipientAddress(rawAddr, stationInfo = null) {
        const s = String(rawAddr ?? "").trim();
        if (!s) {
            return "Enter a valid bc1p Bitcoin Taproot address or #nah: link.";
        }
        if (s !== s.toLowerCase() && s !== s.toUpperCase()) {
            return "Bitcoin Bech32m address cannot mix uppercase and lowercase characters — check for a paste typo.";
        }
        const low = s.toLowerCase();
        if (low.startsWith("bc1q")) {
            return "nah Pockets use Taproot (bc1p...) addresses — paste a bc1p... address instead of SegWit (bc1q...).";
        }
        if (/^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(s)) {
            return "nah Pockets use Taproot (bc1p...) addresses — paste a bc1p... address instead of a legacy (1.../3...) address.";
        }
        if (/^(tb1|bcrt1)/.test(low)) {
            return "Testnet/regtest addresses are not accepted on Bitcoin mainnet — paste a mainnet bc1p... address.";
        }
        if (!isValidP2trAddress(low)) {
            return "Invalid bc1p Bitcoin Taproot address or Bech32m checksum — verify the first and last 6 characters.";
        }
        return getForbiddenRecipientReason(low, stationInfo);
    }

    // --- 6. STATION URL VALIDATION, BINDING & #nah: PAYMENT URI / WEB-QR CODEC ---
    function stripIpv6Brackets(host) {
        return String(host ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
    }

    function isLoopbackHost(host) {
        const h = stripIpv6Brackets(host);
        return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
    }

    function isRestrictedNonLoopbackHost(host) {
        const h = stripIpv6Brackets(host);
        if (!h || isLoopbackHost(h)) return false;

        const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
        if (v4) {
            const o = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
            if (o.some((n) => n > 255)) return true;
            if (o[0] === 0 || o[0] === 10 || o[0] >= 224) return true;
            if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
            if (o[0] === 192 && o[1] === 168) return true;
            if (o[0] === 169 && o[1] === 254) return true;
            if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
            if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true;
            return false;
        }

        if (h.includes(":")) {
            if (
                h === "::" ||
                h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") ||
                h.startsWith("fc") || h.startsWith("fd") || h.startsWith("ff") ||
                h.startsWith("64:ff9b:") || h.startsWith("2001:0:") || h.startsWith("2001:0000:") || h.startsWith("2002:")
            ) {
                return true;
            }
            if (h.startsWith("::ffff:")) {
                return isRestrictedNonLoopbackHost(h.slice(7));
            }
        }
        return false;
    }

    function normalizeStationUrl(rawUrl, allowLoopbackHttp = true) {
        const clean = String(rawUrl ?? "").trim().replace(/\/+$/, "");
        if (!clean || clean.length > 160 || /[\u0000-\u0020\u007F]/.test(clean)) {
            throw new Error("Invalid Station HTTPS URL.");
        }
        let u;
        try {
            u = new URL(clean);
        } catch (e) {
            throw new Error("Invalid Station URL — enter an https:// domain (e.g. https://station.nahkahmotors.com).");
        }
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && scheme !== "http:") {
            throw new Error("Station URL must start with https://.");
        }
        if (u.username || u.password || u.search || u.hash) {
            throw new Error("Station URL cannot contain credentials, ?query parameters, or #fragments.");
        }
        const rawHost = u.hostname.toLowerCase();
        const bareHost = stripIpv6Brackets(rawHost);
        if (!bareHost || bareHost.startsWith(".") || bareHost.endsWith(".") || bareHost.includes("..") || bareHost.includes("%")) {
            throw new Error("Invalid Station hostname.");
        }
        const isLoop = isLoopbackHost(bareHost);
        if (isLoop && !allowLoopbackHttp) {
            throw new Error("Localhost Station URLs are disabled.");
        }
        if (scheme === "http:" && !(isLoop && allowLoopbackHttp)) {
            throw new Error("Public Station URLs must use https://.");
        }
        if (!isLoop && isRestrictedNonLoopbackHost(bareHost)) {
            throw new Error("Station URL cannot target a private or local-network IP address.");
        }
        if (!isLoop && !bareHost.includes(".") && !bareHost.includes(":")) {
            throw new Error("Public Station URL must use a valid domain name.");
        }

        let basePath = (u.pathname || "").replace(/\/+$/, "");
        if (basePath.split("/").includes("..")) {
            throw new Error("Station URL path cannot contain '..'.");
        }
        if (basePath.endsWith("/station/v1")) {
            basePath = basePath.slice(0, -11);
        }

        const defPort = scheme === "https:" ? "443" : "80";
        const portPart = (u.port && u.port !== defPort) ? `:${u.port}` : "";
        const hostFmt = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
        return `${scheme}//${hostFmt}${portPart}${basePath}`;
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = true) {
        const s = String(rawUrl ?? "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function coerceStationInputUrl(rawUrl, allowLoopbackHttp = true) {
        let s = String(rawUrl ?? "").trim();
        if (!s) throw new Error("Enter a Station HTTPS URL.");
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
            const hostGuess = s.split("/")[0].split(":")[0];
            const prefix = (allowLoopbackHttp && isLoopbackHost(hostGuess)) ? "http://" : "https://";
            s = prefix + s;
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

    function inspectStationUrlBinding(connectedUrl, reportedPublicUrl) {
        let normConn;
        try {
            normConn = normalizeStationUrl(connectedUrl, true);
        } catch (err) {
            return { ok: false, bindUrl: "", privateUnbound: false, reason: err.message };
        }
        const rawPub = String(reportedPublicUrl ?? "").trim();
        if (!rawPub) {
            return { ok: true, bindUrl: "", privateUnbound: true, reason: "" };
        }
        let normPub;
        try {
            normPub = normalizeStationUrl(rawPub, true);
        } catch (err) {
            return {
                ok: false,
                bindUrl: "",
                privateUnbound: false,
                reason: "Station reported an invalid public_url in /station/v1/info."
            };
        }
        if (normConn !== normPub) {
            return {
                ok: false,
                bindUrl: normPub,
                privateUnbound: false,
                reason: `Station Vault proof is bound to ${normPub}, not ${normConn}.`
            };
        }
        return { ok: true, bindUrl: normPub, privateUnbound: false, reason: "" };
    }

    function encodeMarkdownSafeComponent(str) {
        return encodeURIComponent(String(str ?? ""))
            .replace(/\(/g, "%28")
            .replace(/\)/g, "%29");
    }

    function encodeNahPaymentUri({
        recipientAddress,
        amountNah = 0n,
        stationUrl = "",
        preferredRail = "",
        memo = ""
    }) {
        const cleanR = String(recipientAddress ?? "").trim().toLowerCase();
        if (!isValidP2trAddress(cleanR)) {
            throw new Error("Recipient must be a valid bc1p Bitcoin Taproot address.");
        }
        const amtBig = amountNah ? (parseNonNegBigInt(amountNah, MAX_NAH_SUPPLY) ?? 0n) : 0n;
        const normSt = stationUrl ? normalizeStationUrl(stationUrl, true) : "";
        const cleanRail = sanitizeControlChars(preferredRail).toUpperCase().slice(0, 32);
        const cleanMemo = truncateUtf8Str(memo, 80);

        const qParts = [];
        if (amtBig > 0n) qParts.push(`amount=${amtBig.toString()}`);
        if (normSt) qParts.push(`station=${encodeMarkdownSafeComponent(normSt)}`);
        if (cleanRail) qParts.push(`rail=${encodeMarkdownSafeComponent(cleanRail)}`);
        if (cleanMemo) qParts.push(`memo=${encodeMarkdownSafeComponent(cleanMemo)}`);
        return `nah:${cleanR}${qParts.length ? "?" + qParts.join("&") : ""}`;
    }

    function resolveWebPayBaseUrl() {
        try {
            if (typeof window !== "undefined" && window.location && /^https?:$/i.test(window.location.protocol)) {
                let path = window.location.pathname || "/";
                if (path.endsWith("/index.html")) path = path.slice(0, -10);
                if (!path.endsWith("/")) path += "/";
                return `${window.location.origin}${path}`;
            }
        } catch (e) {}
        return DEFAULT_WEB_PAY_BASE;
    }

    function encodeNahWebQrUrl(rawNahUri) {
        const uri = String(rawNahUri ?? "").trim();
        if (!uri.toLowerCase().startsWith("nah:")) {
            throw new Error("QR payload must be a canonical nah: URI.");
        }
        return `${resolveWebPayBaseUrl()}#${uri}`;
    }

    function safeDecodePercent(str) {
        try {
            return decodeURIComponent(str);
        } catch (e) {
            return str;
        }
    }

    function unwrapNahPaymentInput(rawInput) {
        let s = String(rawInput ?? "").trim();
        if (!s) return "";

        // Unwrap pasted Markdown button [label](https://...#nah:...)
        const mdMatch = /^\[[^\]]*\]\(([^)\s]+)\)$/.exec(s);
        if (mdMatch) s = mdMatch[1].trim();

        if (/^https?:\/\//i.test(s)) {
            try {
                const u = new URL(s);
                if (u.hash && u.hash.length > 1) {
                    const frag = u.hash.slice(1).trim();
                    const decFrag = /^nah%3a/i.test(frag) ? safeDecodePercent(frag) : frag;
                    if (/^(?:nah:|bitcoin:|bc1p)/i.test(decFrag)) return decFrag;
                }
                for (const key of ["uri", "qr", "nah"]) {
                    if (u.searchParams.has(key)) {
                        const qv = String(u.searchParams.get(key) || "").trim();
                        if (qv) return qv;
                    }
                }
            } catch (e) {}
        }

        if (s.startsWith("#")) {
            const body = s.slice(1).trim();
            const decBody = /^(?:nah|bitcoin)%3a/i.test(body) ? safeDecodePercent(body) : body;
            if (decBody) return decBody;
        }
        if (/^(?:nah|bitcoin)%3a/i.test(s)) {
            return safeDecodePercent(s);
        }
        return s;
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const unwrapped = unwrapNahPaymentInput(rawInput);
        if (!unwrapped) {
            throw new Error("Paste a #nah: link, nah: URI, or bc1p Bitcoin address.");
        }
        if (unwrapped.length > 1024) {
            throw new Error("Payment link exceeds maximum 1,024-character length.");
        }

        const normLocal = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";

        // Support bitcoin:bc1p... BIP-21 address QRs (guarding against BTC-denominated amounts)
        if (/^bitcoin:/i.test(unwrapped)) {
            const rest = unwrapped.slice(8).replace(/^\/+/, "");
            const qIdx = rest.indexOf("?");
            const addrRaw = safeDecodePercent(qIdx >= 0 ? rest.slice(0, qIdx) : rest).trim();
            const qs = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
            const addrErr = explainInvalidRecipientAddress(addrRaw, null);
            if (addrErr) throw new Error(addrErr);

            let memo = "";
            if (qs) {
                const sp = new URLSearchParams(qs);
                if (sp.has("amount") && String(sp.get("amount") || "").trim()) {
                    throw new Error("This is a BTC (bitcoin:) QR with a BTC amount — clear the amount or scan a nah: QR.");
                }
                memo = truncateUtf8Str(sp.get("memo") || sp.get("label") || sp.get("message") || "", 80);
            }
            const cleanR = addrRaw.toLowerCase();
            return {
                recipient_address: cleanR,
                amount_nah: 0,
                amount_nah_big: 0n,
                station_url: "",
                preferred_rail: "",
                memo,
                is_local_station: true,
                nah_uri: encodeNahPaymentUri({ recipientAddress: cleanR, memo })
            };
        }

        // Support bare bc1p... address
        if (!/^nah:/i.test(unwrapped)) {
            if (/^https?:\/\//i.test(unwrapped)) {
                throw new Error("Web URL does not contain a #nah: payment link.");
            }
            const addrErr = explainInvalidRecipientAddress(unwrapped, null);
            if (addrErr) throw new Error(addrErr);
            const cleanR = unwrapped.toLowerCase();
            return {
                recipient_address: cleanR,
                amount_nah: 0,
                amount_nah_big: 0n,
                station_url: "",
                preferred_rail: "",
                memo: "",
                is_local_station: true,
                nah_uri: encodeNahPaymentUri({ recipientAddress: cleanR })
            };
        }

        // Canonical nah:bc1p...?amount=...&station=...&rail=...&memo=...
        const afterScheme = unwrapped.slice(4).replace(/^\/+/, "");
        const qPos = afterScheme.indexOf("?");
        const addrPart = safeDecodePercent(qPos >= 0 ? afterScheme.slice(0, qPos) : afterScheme).trim();
        const qsPart = qPos >= 0 ? afterScheme.slice(qPos + 1) : "";

        const addrErr = explainInvalidRecipientAddress(addrPart, null);
        if (addrErr) throw new Error(addrErr);
        const cleanR = addrPart.toLowerCase();

        const qMap = new Map();
        if (qsPart) {
            const rawPairs = qsPart.split("&").filter(Boolean);
            if (rawPairs.length > 8) {
                throw new Error("Payment link has too many query options.");
            }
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
                    throw new Error("Payment link contains malformed percent-encoding.");
                }
                if (!k || (!v && k !== "memo")) {
                    throw new Error("Payment link contains an empty option.");
                }
                if (!ALLOWED_URI_KEYS.has(k)) {
                    throw new Error(`Unsupported payment link option '${k.slice(0, 16)}'.`);
                }
                if (qMap.has(k)) {
                    throw new Error(`Duplicate payment link option '${k}'.`);
                }
                qMap.set(k, v);
            }
        }

        let amtBig = 0n;
        if (qMap.has("amount")) {
            const rawAmt = qMap.get("amount");
            if (!/^\d+$/.test(rawAmt)) {
                throw new Error("QR amount must be a whole number of nah.");
            }
            const parsedAmt = parseStrictNahAmount(rawAmt);
            if (!parsedAmt) {
                throw new Error("QR amount is outside valid whole-number nah supply bounds.");
            }
            amtBig = parsedAmt;
        }

        const stUrl = qMap.has("station")
            ? normalizeStationUrl(qMap.get("station"), allowLoopbackHttp)
            : "";
        const rail = qMap.has("rail")
            ? sanitizeControlChars(qMap.get("rail")).toUpperCase().slice(0, 32)
            : "";
        const memo = qMap.has("memo") ? truncateUtf8Str(qMap.get("memo"), 80) : "";
        const isLocal = Boolean(!stUrl || (normLocal && stUrl === normLocal));

        return {
            recipient_address: cleanR,
            amount_nah: amtBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amtBig) : amtBig.toString(),
            amount_nah_big: amtBig,
            station_url: stUrl,
            preferred_rail: rail,
            memo,
            is_local_station: isLocal,
            nah_uri: encodeNahPaymentUri({
                recipientAddress: cleanR,
                amountNah: amtBig,
                stationUrl: stUrl,
                preferredRail: rail,
                memo
            })
        };
    }

    function looksLikePaymentUriInput(rawStr) {
        const s = String(rawStr ?? "").trim();
        if (!s) return false;
        return (
            s.startsWith("#") ||
            /^\[[^\]]*\]\(/i.test(s) ||
            /^(?:nah|bitcoin|https?):/i.test(s) ||
            /^(?:nah|bitcoin)%3a/i.test(s) ||
            s.includes("?")
        );
    }

    function tryParseNahInput(rawInput, localStationUrl = "", strictUri = true) {
        const trimmed = String(rawInput ?? "").trim();
        if (!trimmed) {
            return { isUri: false, decoded: null, address: "", rawAddress: "" };
        }
        if (looksLikePaymentUriInput(trimmed)) {
            try {
                const decoded = decodeNahPaymentUri(trimmed, localStationUrl, true);
                return {
                    isUri: true,
                    decoded,
                    address: decoded.recipient_address,
                    rawAddress: decoded.recipient_address
                };
            } catch (err) {
                if (strictUri) throw err;
                return { isUri: false, decoded: null, address: "", rawAddress: trimmed };
            }
        }
        return {
            isUri: false,
            decoded: null,
            address: trimmed.toLowerCase(),
            rawAddress: trimmed
        };
    }

    // --- 7. SHA-256 PINNED BIP-39 WORDLIST, BIP-86 TAPROOT & 600K-ROUND VAULT ---
    let WORDLIST = null;
    let wordlistPromise = null;
    const WORDLIST_MIRRORS = [
        "https://raw.githubusercontent.com/bitcoin/bips/master/bip-0039/english.txt",
        "https://cdn.jsdelivr.net/gh/bitcoin/bips@master/bip-0039/english.txt"
    ];

    async function ensureWordlistReady() {
        if (WORDLIST && WORDLIST.length === 2048) return WORDLIST;
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            let cachedTxt = "";
            try { cachedTxt = localStorage.getItem(BIP39_CACHE_KEY) || ""; } catch (e) {}
            if (cachedTxt) {
                const norm = cachedTxt.replace(/\r\n/g, "\n").trim() + "\n";
                if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                    WORDLIST = Object.freeze(norm.trim().split("\n"));
                    return WORDLIST;
                }
            }
            for (const url of WORDLIST_MIRRORS) {
                try {
                    const ctrl = new AbortController();
                    const t = setTimeout(() => ctrl.abort(), 10000);
                    let res;
                    try {
                        res = await fetch(url, { signal: ctrl.signal });
                    } finally {
                        clearTimeout(t);
                    }
                    if (!res.ok) continue;
                    const txt = await res.text();
                    const norm = txt.replace(/\r\n/g, "\n").trim() + "\n";
                    if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                        try { localStorage.setItem(BIP39_CACHE_KEY, norm); } catch (e) {}
                        WORDLIST = Object.freeze(norm.trim().split("\n"));
                        return WORDLIST;
                    }
                } catch (e) {}
            }
            throw new Error("Could not load SHA-256 verified BIP-39 dictionary — connect to Wi-Fi/5G once before going offline.");
        })();

        try {
            return await wordlistPromise;
        } finally {
            wordlistPromise = null;
        }
    }

    function isOfflineReady() {
        return Array.isArray(WORDLIST) && WORDLIST.length === 2048;
    }

    function matchBip39WordsByPrefix(rawPrefix, maxResults = 10) {
        if (!isOfflineReady()) return [];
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
        if (!isOfflineReady()) return "abcdefghijklmnopqrstuvwxyz".split("");
        const clean = String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");
        if (!clean) return "abcdefghijklmnopqrstuvwxyz".split("");
        const nextSet = new Set();
        const pLen = clean.length;
        for (let i = 0; i < WORDLIST.length; i++) {
            const w = WORDLIST[i];
            if (w.length > pLen && w.startsWith(clean)) {
                nextSet.add(w[pLen]);
            }
        }
        return Array.from(nextSet);
    }

    function normalizeSeedWordsArray(wordsOrPhrase) {
        const raw = Array.isArray(wordsOrPhrase) ? wordsOrPhrase.join(" ") : String(wordsOrPhrase ?? "");
        const cleaned = raw.normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, " ").trim();
        return cleaned ? cleaned.split(/\s+/).filter(Boolean) : [];
    }

    async function validateMnemonic(wordsOrPhrase) {
        const words = await ensureWordlistReady();
        const list = normalizeSeedWordsArray(wordsOrPhrase);
        if (list.length !== 12 && list.length !== 24) return false;
        let bits = "";
        for (const w of list) {
            const idx = words.indexOf(w);
            if (idx === -1) return false;
            bits += idx.toString(2).padStart(11, "0");
        }
        const entBits = (list.length * 11 * 32) / 33;
        const csBits = list.length * 11 - entBits;
        const entBytes = new Uint8Array(entBits >> 3);
        for (let i = 0; i < entBytes.length; i++) {
            entBytes[i] = parseInt(bits.slice(i * 8, (i + 1) * 8), 2);
        }
        const hash = await sha256(entBytes);
        const hashBits = hash[0].toString(2).padStart(8, "0").slice(0, csBits);
        zeroize(entBytes, hash);
        return bits.slice(entBits) === hashBits;
    }

    async function mnemonicBytesToSeed(utf8PhraseBytes, passphrase = "") {
        assertWebCryptoReady();
        const normPass = String(passphrase ?? "").normalize("NFKD");
        const keyMat = await webCrypto.subtle.importKey("raw", utf8PhraseBytes, "PBKDF2", false, ["deriveBits"]);
        const salt = utf8Bytes("mnemonic" + normPass);
        const bits = await webCrypto.subtle.deriveBits(
            { name: "PBKDF2", salt, iterations: 2048, hash: "SHA-512" },
            keyMat,
            512
        );
        return new Uint8Array(bits);
    }

    function compressedPubkey(priv32) {
        const [x, y] = pointMul(bytesToBigInt(priv32));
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
        const IL = bytesToBigInt(I.subarray(0, 32));
        if (IL >= N) {
            zeroize(I);
            throw new Error("Invalid BIP-32 child key IL.");
        }
        const childPriv = mod(IL + bytesToBigInt(priv), N);
        if (childPriv === 0n) {
            zeroize(I);
            throw new Error("Invalid zero BIP-32 child key.");
        }
        const outPriv = bigIntTo32Bytes(childPriv);
        const outChain = I.slice(32);
        zeroize(I);
        return { priv: outPriv, chainCode: outChain };
    }

    async function deriveBip86TaprootKeyMaterialFromBytes(utf8PhraseBytes) {
        const H = 0x80000000;
        let seed = null;
        let node = null;
        try {
            seed = await mnemonicBytesToSeed(utf8PhraseBytes);
            const I = await hmacSha512(utf8Bytes("Bitcoin seed"), seed);
            node = { priv: I.slice(0, 32), chainCode: I.slice(32) };
            zeroize(I);

            for (const idx of [86 + H, 0 + H, 0 + H, 0, 0]) {
                const nextNode = await deriveChild(node.priv, node.chainCode, idx);
                zeroize(node.priv, node.chainCode);
                node = nextNode;
            }
            zeroize(node.chainCode);

            const dTap = bytesToBigInt(node.priv);
            const [px, py] = pointMul(dTap);
            const dEven = (py & 1n) === 0n ? dTap : (N - dTap);
            const internalXOnly = bigIntTo32Bytes(px);
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak scalar.");

            const tweakedPt = pointAdd([px, (py & 1n) === 0n ? py : (P - py)], pointMul(t));
            if (!tweakedPt) throw new Error("Invalid TapTweak point at infinity.");
            const [qx, qy] = tweakedPt;
            let tweakedScalar = mod(dEven + t, N);
            if ((qy & 1n) !== 0n) tweakedScalar = N - tweakedScalar;

            const outputPubkey = bigIntTo32Bytes(qx);
            const tweakedPriv = bigIntTo32Bytes(tweakedScalar);
            const address = encodeBech32("bc", 1, outputPubkey);
            zeroize(node.priv);

            return {
                address,
                pubkeyHex: bytesToHex(outputPubkey),
                outputPubkeyHex: bytesToHex(outputPubkey),
                internalPubkeyHex: bytesToHex(internalXOnly),
                tweakedPriv
            };
        } finally {
            zeroize(seed);
            if (node) zeroize(node.priv, node.chainCode);
        }
    }

    async function derivePublicTaprootAccountFromBytes(utf8PhraseBytes) {
        const mat = await deriveBip86TaprootKeyMaterialFromBytes(utf8PhraseBytes);
        try {
            return {
                address: mat.address,
                pubkeyHex: mat.pubkeyHex,
                outputPubkeyHex: mat.outputPubkeyHex,
                internalPubkeyHex: mat.internalPubkeyHex
            };
        } finally {
            zeroize(mat.tweakedPriv);
        }
    }

    // --- 8. PASSWORD STRENGTH, BRUTE-FORCE GUARD & EPHEMERAL RAM SIGNING ---
    function evaluatePasswordStrength(rawPwd) {
        const s = String(rawPwd ?? "").normalize("NFC");
        if (s.length > 128) {
            return { valid: false, score: 1, label: "Too Long (Max 128 chars)", color: "#be123c", hint: "Password cannot exceed 128 characters." };
        }
        const spaceWarn = (s.length > 0 && s !== s.trim()) ? " (Note: starts or ends with a space)" : "";
        if (s.length < 8) {
            return { valid: false, score: 1, label: "Too Short (Min 8 chars)", color: "#be123c", hint: "Use at least 8 characters to lock your Pocket." + spaceWarn };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, score: 1, label: "Too Common / Unsafe", color: "#be123c", hint: "Avoid simple sequences or repeated characters." + spaceWarn };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;
        if (s.length >= 12 && variety >= 3) {
            return { valid: true, score: 3, label: "🛡️ Strong Pocket Password", color: "#059669", hint: "600,000-round PBKDF2-SHA256 + AES-256-GCM." + spaceWarn };
        }
        return { valid: true, score: 2, label: "✓ Good Password", color: "#b45309", hint: "Valid (12+ chars with numbers/symbols is even stronger)." + spaceWarn };
    }

    let sessionAesKey = null;
    let sessionVaultIv = null;
    let sessionVaultCt = null;
    let sessionVaultAad = null;
    let sessionExpiresAt = 0;
    let tabHiddenAt = 0;
    let sessionTimer = null;
    let autoLockCallback = null;
    let cryptoBusy = false;
    let ramFailures = 0;
    let ramLockoutUntil = 0;

    function isValidVaultObject(v) {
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
            const raw = localStorage.getItem(PAY_VAULT_STORAGE_KEY);
            if (!raw) return false;
            const parsed = JSON.parse(raw);
            if (!isValidVaultObject(parsed)) {
                localStorage.removeItem(PAY_VAULT_STORAGE_KEY);
                return false;
            }
            return true;
        } catch (e) {
            try { localStorage.removeItem(PAY_VAULT_STORAGE_KEY); } catch (err) {}
            return false;
        }
    }

    function getGuardState() {
        let storF = 0;
        let storL = 0;
        try {
            const raw = localStorage.getItem(PAY_GUARD_STORAGE_KEY);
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

    function setGuardState(failures, lockoutUntil) {
        ramFailures = Math.max(0, Math.floor(Number(failures) || 0));
        ramLockoutUntil = Math.max(0, Math.floor(Number(lockoutUntil) || 0));
        try {
            if (ramFailures === 0 && ramLockoutUntil === 0) {
                localStorage.removeItem(PAY_GUARD_STORAGE_KEY);
            } else {
                localStorage.setItem(PAY_GUARD_STORAGE_KEY, JSON.stringify({
                    failures: ramFailures,
                    lockoutUntil: ramLockoutUntil
                }));
            }
        } catch (e) {}
    }

    function lockSessionRamKey() {
        sessionAesKey = null;
        zeroize(sessionVaultIv, sessionVaultCt, sessionVaultAad);
        sessionVaultIv = null;
        sessionVaultCt = null;
        sessionVaultAad = null;
        sessionExpiresAt = 0;
        tabHiddenAt = 0;
        if (sessionTimer) {
            clearTimeout(sessionTimer);
            sessionTimer = null;
        }
    }

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        setGuardState(0, 0);
        try { localStorage.removeItem(PAY_VAULT_STORAGE_KEY); } catch (e) {}
    }

    function isSessionUnlocked() {
        if (!sessionAesKey || !sessionVaultIv || !sessionVaultCt) return false;
        if (Date.now() > sessionExpiresAt) {
            lockSessionRamKey();
            if (typeof autoLockCallback === "function") autoLockCallback();
            return false;
        }
        return true;
    }

    function refreshSessionTimeout(onAutoLock) {
        if (typeof onAutoLock === "function") autoLockCallback = onAutoLock;
        sessionExpiresAt = Date.now() + SESSION_IDLE_MS;
        if (sessionTimer) clearTimeout(sessionTimer);
        sessionTimer = setTimeout(() => {
            lockSessionRamKey();
            if (typeof autoLockCallback === "function") autoLockCallback();
        }, SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!sessionAesKey && sessionExpiresAt === 0) return;
        if (document.hidden) {
            tabHiddenAt = Date.now();
        } else {
            const now = Date.now();
            const expiredIdle = sessionExpiresAt > 0 && now > sessionExpiresAt;
            const expiredBg = tabHiddenAt > 0 && (now - tabHiddenAt) > BACKGROUND_LOCK_MS;
            tabHiddenAt = 0;
            if (expiredIdle || expiredBg) {
                lockSessionRamKey();
                if (typeof autoLockCallback === "function") autoLockCallback();
            }
        }
    });

    window.addEventListener("pagehide", () => {
        if (sessionAesKey) {
            lockSessionRamKey();
            if (typeof autoLockCallback === "function") autoLockCallback();
        }
    });

    let bip86VectorChecked = false;
    async function ensureBip86SelfTest() {
        if (bip86VectorChecked) return true;
        assertWebCryptoReady();
        const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
        try {
            const acc = await derivePublicTaprootAccountFromBytes(vecBytes);
            if (acc.address !== "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr") {
                throw new Error("Fatal cryptographic self-test failure: BIP-86 Taproot vector mismatch.");
            }
            bip86VectorChecked = true;
            return true;
        } finally {
            zeroize(vecBytes);
        }
    }

    async function importAndEncryptTaprootWallet(wordsOrPhrase, password, persistToStorage = true) {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Encryption in progress — wait a moment.");
        const normPwd = String(password ?? "").normalize("NFC");
        const ev = evaluatePasswordStrength(normPwd);
        if (!ev.valid) throw new Error(`${ev.label}: ${ev.hint}`);

        const words = normalizeSeedWordsArray(wordsOrPhrase);
        if (words.length !== 12 && words.length !== 24) {
            throw new Error(`Select 12 or 24 seed words (${words.length} selected).`);
        }
        if (!(await validateMnemonic(words))) {
            throw new Error("Selected words do not match the BIP-39 checksum — check the exact word order on your paper backup.");
        }

        cryptoBusy = true;
        let plainBytes = null;
        let pwdBytes = null;
        try {
            await ensureBip86SelfTest();
            plainBytes = utf8Bytes(words.join(" "));
            words.fill("");

            const account = await derivePublicTaprootAccountFromBytes(plainBytes);
            const salt = webCrypto.getRandomValues(new Uint8Array(32));
            const iv = webCrypto.getRandomValues(new Uint8Array(12));
            const aadBytes = utf8Bytes(PAY_VAULT_AAD);
            pwdBytes = utf8Bytes(normPwd);

            const baseKey = await webCrypto.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
            const aesKey = await webCrypto.subtle.deriveKey(
                { name: "PBKDF2", salt, iterations: PBKDF2_ROUNDS, hash: "SHA-256" },
                baseKey,
                { name: "AES-GCM", length: 256 },
                false,
                ["encrypt", "decrypt"]
            );
            const cipherBuf = await webCrypto.subtle.encrypt(
                { name: "AES-GCM", iv, additionalData: aadBytes },
                aesKey,
                plainBytes
            );
            const ctBytes = new Uint8Array(cipherBuf);

            sessionAesKey = aesKey;
            sessionVaultIv = new Uint8Array(iv);
            sessionVaultCt = new Uint8Array(ctBytes);
            sessionVaultAad = new Uint8Array(aadBytes);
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
                    const ser = JSON.stringify(vaultObj);
                    localStorage.setItem(PAY_VAULT_STORAGE_KEY, ser);
                    persisted = localStorage.getItem(PAY_VAULT_STORAGE_KEY) === ser;
                } catch (e) {
                    persisted = false;
                }
            } else {
                try { localStorage.removeItem(PAY_VAULT_STORAGE_KEY); } catch (e) {}
            }

            return { account, persisted };
        } finally {
            cryptoBusy = false;
            zeroize(plainBytes, pwdBytes);
        }
    }

    async function unlockStoredTaprootWallet(password) {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Unlock in progress — wait a moment.");
        const normPwd = String(password ?? "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password.");
        if (normPwd.length > 128) throw new Error("Password cannot exceed 128 characters.");

        let vaultObj = null;
        try {
            const raw = localStorage.getItem(PAY_VAULT_STORAGE_KEY);
            if (raw) vaultObj = JSON.parse(raw);
        } catch (e) {
            wipeStoredVaultAndSession();
            const cErr = new Error("Saved Pocket data was corrupted and reset — re-import your 12 paper backup words.");
            cErr.vaultWiped = true;
            throw cErr;
        }
        if (!isValidVaultObject(vaultObj)) {
            wipeStoredVaultAndSession();
            const mErr = new Error("Saved Pocket vault not found — import your 12 paper backup words.");
            mErr.vaultWiped = true;
            throw mErr;
        }

        const guard = getGuardState();
        const now = Date.now();
        if (now < guard.lockoutUntil) {
            const waitSec = Math.ceil((guard.lockoutUntil - now) / 1000);
            throw new Error(`Security cooldown active — wait ${waitSec}s before trying again.`);
        }

        cryptoBusy = true;
        let salt = null;
        let iv = null;
        let ct = null;
        let pwdBytes = null;
        let plainBytes = null;
        try {
            await ensureBip86SelfTest();
            salt = hexToBytes(vaultObj.salt);
            iv = hexToBytes(vaultObj.iv);
            ct = hexToBytes(vaultObj.ct);
            pwdBytes = utf8Bytes(normPwd);
            const aadBytes = utf8Bytes(PAY_VAULT_AAD);

            const baseKey = await webCrypto.subtle.importKey("raw", pwdBytes, "PBKDF2", false, ["deriveKey"]);
            const aesKey = await webCrypto.subtle.deriveKey(
                { name: "PBKDF2", salt, iterations: Number(vaultObj.iterations), hash: "SHA-256" },
                baseKey,
                { name: "AES-GCM", length: 256 },
                false,
                ["decrypt"]
            );
            const plainBuf = await webCrypto.subtle.decrypt(
                { name: "AES-GCM", iv, additionalData: aadBytes },
                aesKey,
                ct
            );
            plainBytes = new Uint8Array(plainBuf);
            const account = await derivePublicTaprootAccountFromBytes(plainBytes);

            setGuardState(0, 0);
            sessionAesKey = aesKey;
            sessionVaultIv = new Uint8Array(iv);
            sessionVaultCt = new Uint8Array(ct);
            sessionVaultAad = new Uint8Array(aadBytes);
            sessionExpiresAt = Date.now() + SESSION_IDLE_MS;
            return account;
        } catch (err) {
            if (err && err.vaultWiped) throw err;
            const nextF = guard.failures + 1;
            const rem = MAX_UNLOCK_FAILURES - nextF;
            if (rem <= 0) {
                wipeStoredVaultAndSession();
                const wErr = new Error("5 failed password attempts reached! For your safety, the saved Pocket on this browser has been erased — re-import using your 12 paper backup words.");
                wErr.vaultWiped = true;
                throw wErr;
            }
            const penaltyMs = nextF >= 2 ? Math.min(60000, Math.pow(2, nextF - 1) * 2000) : 0;
            setGuardState(nextF, Date.now() + penaltyMs);
            throw new Error(`Incorrect password (${rem} ${rem === 1 ? "attempt" : "attempts"} remaining before browser vault self-destructs).`);
        } finally {
            cryptoBusy = false;
            zeroize(salt, iv, ct, pwdBytes, plainBytes);
        }
    }

    // Ephemeral ~3ms Zero-String RAM BIP-340 Signing (supports single or batch digests in 1 decrypt)
    async function signTaprootDigestsWithSession(digestsArray, expectedAddress = "") {
        assertWebCryptoReady();
        if (cryptoBusy) throw new Error("Signing operation already in progress — wait a moment.");
        if (!isSessionUnlocked()) {
            throw new Error("Pocket session expired or locked — unlock with your password first.");
        }
        if (!Array.isArray(digestsArray) || digestsArray.length === 0) {
            throw new Error("At least one 32-byte digest is required for signing.");
        }

        cryptoBusy = true;
        let plainBytes = null;
        let mat = null;
        try {
            const plainBuf = await webCrypto.subtle.decrypt(
                { name: "AES-GCM", iv: sessionVaultIv, additionalData: sessionVaultAad },
                sessionAesKey,
                sessionVaultCt
            );
            plainBytes = new Uint8Array(plainBuf);
            mat = await deriveBip86TaprootKeyMaterialFromBytes(plainBytes);
            zeroize(plainBytes);

            if (expectedAddress && mat.address !== String(expectedAddress).trim().toLowerCase()) {
                throw new Error("Active Pocket session does not match expected wallet address — refresh and unlock again.");
            }
            const outPk32 = hexToBytes(mat.outputPubkeyHex);
            const sigs = [];
            for (const d32 of digestsArray) {
                const sig64 = await schnorrSign(d32, mat.tweakedPriv);
                if (!(await schnorrVerify(d32, outPk32, sig64))) {
                    throw new Error("Taproot BIP-340 signature verification check failed.");
                }
                sigs.push(sig64);
            }
            return sigs;
        } finally {
            cryptoBusy = false;
            zeroize(plainBytes);
            if (mat) zeroize(mat.tweakedPriv);
        }
    }

    async function signTaprootDigestWithSession(digest32Bytes, expectedAddress = "") {
        const [sig64] = await signTaprootDigestsWithSession([digest32Bytes], expectedAddress);
        return sig64;
    }

    async function buildSignedStationAuth({
        stationPubkeyHex,
        action,
        parts = [],
        serverTimeOffsetSec = 0,
        expectedAddress = ""
    }) {
        if (!isHexStr(stationPubkeyHex, 64)) {
            throw new Error("Invalid Station signing public key.");
        }
        const stPk32 = hexToBytes(stationPubkeyHex);
        if (!liftX(stPk32)) {
            throw new Error("Station signing public key is not a valid secp256k1 point.");
        }
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec) || 0);
        const msg = formatProtocolTranscript(action, ...parts, ts);
        const digest32 = await taggedHash(STATION_AUTH_DOMAIN_TAG, stPk32, utf8Bytes("|" + msg));
        const sig64 = await signTaprootDigestWithSession(digest32, expectedAddress);
        return {
            timestamp: ts,
            auth_sig_hex: bytesToHex(sig64)
        };
    }

    async function runKeysSelfTest() {
        await ensureBip86SelfTest();
        await ensureNumsColdAddress();
        const testPriv = await sha256(utf8Bytes("nah_pay_v40_schnorr_selftest"));
        const testPk = xonlyPubkeyFromPriv(testPriv);
        const testMsg = await sha256(utf8Bytes("nah_pay_v40_msg"));
        const sig = await schnorrSign(testMsg, testPriv);
        const ok = await schnorrVerify(testMsg, testPk, sig);
        zeroize(testPriv);
        if (!ok) throw new Error("Fatal BIP-340 Schnorr verification self-test failed.");
        return true;
    }

    const keysApi = {
        PROTOCOL_TAG_V,
        NAH_RUNE_BLOCK,
        NAH_RUNE_TX,
        MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY,
        INTERNAL_CARRIER_SATS,
        EXTERNAL_CARRIER_SATS,
        MIN_USER_SAT_UTXO,
        MAX_SAFE_MINER_FEE_SATS,
        MIN_RELAY_FEERATE_SAT_VB,
        MAX_FEERATE_SAT_VB,
        MIN_L1_CONFIRMATIONS,
        MAX_DEPOSIT_PACKETS_PER_TX,
        MAX_USER_SAT_INPUTS_PER_WITHDRAW,
        HTTP_CEREMONY_TIMEOUT_MS,
        POR_LEAF_HASH_TAG,
        POR_NODE_HASH_TAG,
        POR_ROOT_DOMAIN_TAG,
        VAULT_BIND_DOMAIN_TAG,
        STATION_AUTH_DOMAIN_TAG,
        PAYMENT_RECEIPT_DOMAIN_TAG,
        NUMS_DOMAIN_TAG,
        escapeHtml,
        utf8Bytes,
        utf8Decode,
        truncateUtf8Str,
        isHexStr,
        isEvenHexStr,
        bytesToHex,
        hexToBytes,
        bytesToBigInt,
        bigIntTo32Bytes,
        uint64BigEndianBytes,
        concatBytes,
        zeroize,
        cmpBigAsc,
        cmpBigDesc,
        parseNonNegBigInt,
        parseStrictNahAmount,
        toJsonSafeInt,
        formatNahInt,
        formatReceiptMatchCode,
        sha256,
        sha256d,
        hmacSha512,
        taggedHash,
        formatProtocolTranscript,
        taggedProtocolDigest,
        liftX,
        xonlyPubkeyFromPriv,
        schnorrSign,
        schnorrVerify,
        encodeBech32,
        encodeBech32mP2tr,
        decodeBech32Address,
        decodeP2trAddress,
        isValidP2trAddress,
        p2trSpkFromPubkey,
        addressToP2trSpk,
        spkToP2trAddress,
        ensureNumsColdAddress,
        getNumsColdAddress,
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
        signTaprootDigestWithSession,
        signTaprootDigestsWithSession,
        buildSignedStationAuth,
        runKeysSelfTest
    };

    Object.freeze(keysApi);
    window.NahPayKeys = keysApi;
})();
