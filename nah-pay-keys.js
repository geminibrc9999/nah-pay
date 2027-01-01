// nah-pay-keys.js (v6.9.3) — Layer 1A: Secp256k1, BIP-340 Schnorr, Bech32m, URIs, Public Lookup Parser, QR SVG, PoR Verifiers, PoW Solver & AES-GCM Vault

(function () {
    "use strict";

    const BUILD_ID = "6.9.3";
    const cipherApi = window.crypto;

    function assertCipherApiReady() {
        if (!cipherApi || !cipherApi.subtle || typeof cipherApi.getRandomValues !== "function") {
            throw new Error("Secure HTTPS Context Required: Browser cryptographic API is unavailable.");
        }
    }

    function assertBuildVersion(mod, modName) {
        if (!mod || mod.BUILD_ID !== BUILD_ID) {
            const got = (mod && mod.BUILD_ID) ? `v${mod.BUILD_ID}` : "an older cached file";
            const err = new Error(
                `Browser cache mismatch on ${modName} (${got} vs. v${BUILD_ID}) — hard-refresh this page (Cmd+Shift+R or Ctrl+F5) so all nah pay v${BUILD_ID} files load together.`
            );
            err.isBuildMismatch = true;
            throw err;
        }
        return mod;
    }

    // --- 1. IMMUTABLE PROTOCOL, SECP256K1, POR & VAULT STORAGE CONSTANTS (v8.0 PARITY) ---
    const PROTOCOL_TAG_V = "v80";
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;
    const MAX_SEND_FEE_PPM = 50000;
    const MAX_SAFE_MINER_FEE_SATS = 500000n;

    const MIN_RELAY_FEERATE_SAT_VB = 0.1;
    const MAX_FEERATE_SAT_VB = 1000;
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

    const POR_PROOF_MAX_AGE_SEC = 900;
    const POR_SEQ_MAX_TRACKED = 64;
    const MONO_SEQ_ROLLBACK_GRACE_MS = 30000;
    const POR_SEQ_TS_INVERSION_MAX_SEC = 90;

    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
    const SQRT_EXP = (P + 1n) >> 2n;

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";
    const POCKET_VAULT_STORAGE_KEY = "nah_pay_aes_vault_v1";
    const POCKET_GUARD_STORAGE_KEY = "nah_pay_guard_v1";
    const EPHEMERAL_STARTER_SESSION_KEY = "nah_pay_ephemeral_starter_v1";
    const POCKET_VAULT_AAD = "NAH-PAY-POCKET-VAULT-V1-PBKDF2-600000-TAPROOT";

    const PBKDF2_ROUNDS = 600000;
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = SESSION_IDLE_MS;
    const DEFAULT_LRU_MAX = 512;

    const SHA256_K = new Uint32Array([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);
    const SHA256_W_SCRATCH = new Uint32Array(64);

    const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const BECH32M_CONST = 0x2bc830a3;
    const DECODED_URI_SYM = Symbol("NahDecodedUri");
    const ALLOWED_URI_KEYS = new Set(["amount", "station", "rail", "memo"]);
    const MARKDOWN_ZAP_LINK_RE = /^\[[\s\S]+\]\(([^()\s]+)\)[.,;:!?]*$/;
    const EMBEDDED_NAH_TOKEN_RE = /https?:\/\/[^\s<>")\]]+#(?:nah|bitcoin)(?::|%3a)[^\s<>")\]]+|#?(?:nah|bitcoin)(?::|%3a)(?:\/\/|%2f%2f)?[^\s<>")\]]+|(?:bc1|tb1|bcrt1)[a-z0-9]{11,87}/gi;
    const EMBEDDED_BECH32_SCAN_RE = /(?:^|[^a-z0-9])((?:bc1|tb1|bcrt1)[a-z0-9]{11,87})/gi;
    const SHARE_PATH_SUFFIX_RE = /\/(?:station\/v1\/)?p\/[^/]+\/?$/i;
    const STATION_ENDPOINT_SUFFIX_RE = /\/(?:station\/v1(?:\/(?:info|healthz|quote|board(?:\/post\/[^/]+)?|(?:p|state|coins|por\/proof|receipt|faucet\/challenge)(?:\/[^/]+)?))?|p\/[^/]+|info|healthz)$/i;
    const RECEIPT_URL_RE = /^(https?:\/\/[^\s?#]+?)\/(?:station\/v1\/)?receipt\/([0-9a-f]{32})\/?$/i;
    const STATE_OR_PROOF_URL_RE = /^(https?:\/\/[^\s?#]+?)\/(?:station\/v1\/)?(?:state|por\/proof)\/(bc1p[a-z0-9]{11,87})\/?$/i;
    const EXPLORER_TX_URL_RE = /\/tx\/([0-9a-f]{64})(?:[/?#]|$)/i;

    const MATCH_CODE_BODY_SRC = "(?:(?:receipt(?:\\s+code)?|match\\s+code|code)\\s*[:=-]?\\s*)?#?([0-9a-f]{3})[\\s-]?([0-9a-f]{3})";
    const SHORT_MATCH_CODE_RE = new RegExp(`^${MATCH_CODE_BODY_SRC}$`, "i");
    const ADDR_THEN_CODE_RE = new RegExp(`^([^\\s,|]+)[\\s,|]+${MATCH_CODE_BODY_SRC}$`, "i");
    const CODE_THEN_ADDR_RE = new RegExp(`^${MATCH_CODE_BODY_SRC}[\\s,|]+([^\\s,|]+)$`, "i");

    const TAG_PREFIX_CACHE = new Map();
    const P2TR_DECODE_CACHE = new Map();
    const VERIFIED_RECEIPT_CACHE = new Map();
    const POR_SEQ_TRACKER = new Map();
    const POR_SEQ_MONO_TRACKER = new Map();
    const TEXT_ENC = new TextEncoder();
    const TEXT_DEC = new TextDecoder();

    let cachedNumsColdAddress = "";
    let emptyPorSubtreePromise = null;

    // --- 2. BYTE, STRING, BIGINT, LRU & PAIRED UNIT PRIMITIVES ---
    function putBoundedLru(map, key, val, maxEntries = DEFAULT_LRU_MAX) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        while (map.size > maxEntries) map.delete(map.keys().next().value);
        return val;
    }

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    const normLower = (val) => String(val ?? "").trim().toLowerCase();
    const utf8Bytes = (str) => TEXT_ENC.encode(String(str ?? ""));

    function truncateUtf8Str(val, maxChars = 60) {
        const cleaned = Array.from(String(val ?? ""))
            .map((ch) => {
                const cp = ch.codePointAt(0) || 0;
                return ((cp >= 32 && cp < 127) || cp >= 160) ? ch : " ";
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

    const isEvenHexStr = (val) => typeof val === "string" && val.trim().length > 0 && (val.trim().length % 2 === 0) && isHexStr(val);

    function cleanHex64(val) {
        const s = normLower(val);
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

    const bytesToBigInt = (bytes) => ((!bytes || bytes.length === 0) ? 0n : BigInt("0x" + bytesToHex(bytes)));
    const bigIntTo32Bytes = (num) => hexToBytes(mod(BigInt(num), 1n << 256n).toString(16).padStart(64, "0"));

    function uint64BigEndianBytes(valBig) {
        const v = BigInt(valBig);
        if (v < 0n || v > 0xFFFFFFFFFFFFFFFFn) throw new Error("64-bit integer value out of range.");
        const out = new Uint8Array(8);
        new DataView(out.buffer).setBigUint64(0, v, false);
        return out;
    }

    function cmpBigAsc(a, b) {
        const ba = BigInt(a);
        const bb = BigInt(b);
        return ba < bb ? -1 : (ba > bb ? 1 : 0);
    }

    const cmpBigDesc = (a, b) => cmpBigAsc(b, a);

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

    const nahBig = (val) => parseNonNegBigInt(val, MAX_NAH_SUPPLY) ?? 0n;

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

    function formatUnitInt(val, singular, plural) {
        const big = parseNonNegBigInt(val) ?? 0n;
        return `${big.toLocaleString("en-US")} ${big === 1n ? singular : plural}`;
    }

    const formatNahInt = (val) => formatUnitInt(val, "nah", "nahs");
    const formatSatsInt = (val) => formatUnitInt(val, "sat", "sats");

    function formatReceiptMatchCode(transferId) {
        const clean = String(transferId ?? "").trim().toUpperCase();
        return /^[0-9A-F]{12,64}$/.test(clean) ? `#${clean.slice(0, 3)}-${clean.slice(3, 6)}` : "#------";
    }

    // --- 3. SECP256K1, HASHING, POW SOLVER, TAGGED TRANSCRIPTS & BIP-340 SCHNORR ---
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

    const pointMul = (scalar, affinePt = [GX, GY]) => (affinePt ? toAffine(jacMul(scalar, affinePt[0], affinePt[1])) : null);
    const pointAdd = (a1, a2) => (!a1 ? a2 : (!a2 ? a1 : toAffine(jacAdd([a1[0], a1[1], 1n], [a2[0], a2[1], 1n]))));

    function liftX(x32Bytes) {
        if (!(x32Bytes instanceof Uint8Array) || x32Bytes.length !== 32) return null;
        const x = bytesToBigInt(x32Bytes);
        if (x >= P) return null;
        const c = mod(mod(x * x) * x + 7n);
        const y = modPow(c, SQRT_EXP, P);
        return mod(y * y) === c ? [x, (y & 1n) === 0n ? y : (P - y)] : null;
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

    function sha256SyncTopWord(_msgBytes, msgLen, paddedBuf, paddedView) {
        const paddedLen = ((msgLen + 9) + 63) & ~63;
        paddedBuf.fill(0, msgLen, paddedLen);
        paddedBuf[msgLen] = 0x80;
        const bitLen = msgLen * 8;
        paddedView.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
        paddedView.setUint32(paddedLen - 4, bitLen >>> 0, false);

        let h0 = 0x6a09e667;
        let h1 = 0xbb67ae85;
        let h2 = 0x3c6ef372;
        let h3 = 0xa54ff53a;
        let h4 = 0x510e527f;
        let h5 = 0x9b05688c;
        let h6 = 0x1f83d9ab;
        let h7 = 0x5be0cd19;
        const W = SHA256_W_SCRATCH;

        for (let off = 0; off < paddedLen; off += 64) {
            for (let i = 0; i < 16; i++) W[i] = paddedView.getUint32(off + i * 4, false);
            for (let i = 16; i < 64; i++) {
                const x = W[i - 15];
                const y = W[i - 2];
                const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
                const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
                W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
            }

            let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
            for (let i = 0; i < 64; i++) {
                const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
                const ch = (e & f) ^ ((~e) & g);
                const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
                const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const t2 = (S0 + maj) >>> 0;
                h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
            }
            h0 = (h0 + a) >>> 0;
            h1 = (h1 + b) >>> 0;
            h2 = (h2 + c) >>> 0;
            h3 = (h3 + d) >>> 0;
            h4 = (h4 + e) >>> 0;
            h5 = (h5 + f) >>> 0;
            h6 = (h6 + g) >>> 0;
            h7 = (h7 + h) >>> 0;
        }
        return h0 >>> 0;
    }

    function hasLeadingZeroBits(digest32, diffBits) {
        if (!(digest32 instanceof Uint8Array) || digest32.length !== 32) return false;
        const diff = Math.floor(Number(diffBits || 0));
        if (diff <= 0) return true;
        if (diff > 256) return false;
        const fullBytes = diff >>> 3;
        const remBits = diff & 7;
        for (let i = 0; i < fullBytes; i++) {
            if (digest32[i] !== 0) return false;
        }
        return remBits === 0 ? true : ((digest32[fullBytes] >>> (8 - remBits)) === 0);
    }

    async function solveFaucetPowChallenge(challenge, address, difficultyBits = 18, opts = {}) {
        assertCipherApiReady();
        const cleanAddr = normLower(address);
        const chalStr = String(challenge ?? "").trim();
        const diff = Math.max(1, Math.min(32, Math.floor(Number(difficultyBits || 18))));
        if (!chalStr || !isValidP2trAddress(cleanAddr)) {
            throw new Error("Invalid faucet Proof-of-Work challenge parameters.");
        }

        const prefixBytes = utf8Bytes(`nah_faucet_pow_v80|${chalStr}|${cleanAddr}|`);
        const maxBufLen = (((prefixBytes.length + 24 + 9) + 63) & ~63);
        const scratchBuf = new Uint8Array(maxBufLen);
        scratchBuf.set(prefixBytes, 0);
        const scratchView = new DataView(scratchBuf.buffer);
        const prefixLen = prefixBytes.length;

        const batchSize = Math.max(1024, Math.min(32768, Math.floor(Number(opts.batchSize || 8192))));
        const maxIterations = Math.max(batchSize, Math.floor(Number(opts.maxIterations || 25000000)));
        const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
        const shouldAbort = typeof opts.shouldAbort === "function" ? opts.shouldAbort : null;

        let nonce = 0;
        while (nonce < maxIterations) {
            if (shouldAbort && shouldAbort()) throw new Error("Proof-of-Work cancelled.");
            const limit = Math.min(maxIterations, nonce + batchSize);
            for (; nonce < limit; nonce++) {
                const nonceStr = String(nonce);
                const nLen = nonceStr.length;
                for (let j = 0; j < nLen; j++) scratchBuf[prefixLen + j] = nonceStr.charCodeAt(j);
                const topWord = sha256SyncTopWord(scratchBuf, prefixLen + nLen, scratchBuf, scratchView);
                const hit = diff === 32 ? (topWord === 0) : ((topWord >>> (32 - diff)) === 0);
                if (hit) {
                    const exactMsg = scratchBuf.slice(0, prefixLen + nLen);
                    const verifiedDigest = await sha256(exactMsg);
                    if (hasLeadingZeroBits(verifiedDigest, diff)) {
                        return { powNonce: nonce, hashesTried: nonce + 1, digestHex: bytesToHex(verifiedDigest) };
                    }
                }
            }
            if (onProgress) onProgress(nonce);
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        throw new Error("Proof-of-Work search timed out — tap Claim to try a fresh challenge.");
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

    const taggedProtocolDigest = async (domainTag, action, ...parts) =>
        await taggedHash(domainTag, utf8Bytes(formatProtocolTranscript(action, ...parts)));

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

    // --- 4. BECH32M P2TR ADDRESSES, SSRF GUARD, NAH: URIS, PUBLIC LOOKUP PARSER & POR VERIFIERS ---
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

    const isValidP2trAddress = (addr) => decodeP2trAddress(addr) !== null;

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

    const getNumsColdAddress = () => cachedNumsColdAddress;

    function getForbiddenRecipientReason(addr, stationInfo = null) {
        const clean = normLower(addr);
        if (!clean) return "";
        if (cachedNumsColdAddress && clean === cachedNumsColdAddress) {
            return "Address matches the unspendable default Station placeholder address.";
        }
        if (stationInfo && typeof stationInfo === "object") {
            const vAddr = normLower(stationInfo.vault_address);
            const stAddr = normLower(stationInfo.station_address);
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
        let h = normLower(rawHost).replace(/^\[|\]$/g, "");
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

        const parseGroups = (part) => {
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
            const words = parseGroups(halves[0]);
            return (words && words.length === 8) ? words : null;
        }
        const left = parseGroups(halves[0]);
        const right = parseGroups(halves[1]);
        if (!left || !right) return null;
        const missing = 8 - (left.length + right.length);
        return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
    }

    function classifyIpv4Octets(v4) {
        const [a, b, c] = v4;
        if (a === 127) return "loopback";
        if (
            a === 0 || a === 10 || a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168)) ||
            (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
            (a === 203 && b === 0 && c === 113)
        ) {
            return "restricted";
        }
        return "public";
    }

    function classifyHostIp(rawHost) {
        const h = normLower(rawHost).replace(/^\[|\]$/g, "");
        if (!h) return "empty";
        if (h === "localhost") return "loopback";
        if (h.endsWith(".localhost")) return "restricted";
        const v4 = parseIpv4Octets(h);
        if (v4) return classifyIpv4Octets(v4);
        if (!h.includes(":")) return "domain";

        const v6 = parseIpv6Words(h);
        if (!v6) return "restricted";
        const zero5 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
        if (zero5 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) return "loopback";
        if (zero5 && v6[5] === 0xffff) {
            return classifyIpv4Octets([(v6[6] >> 8) & 0xff, v6[6] & 0xff, (v6[7] >> 8) & 0xff, v6[7] & 0xff]);
        }
        if ((v6[0] & 0xe000) !== 0x2000 || v6[0] === 0x2002 || (v6[0] === 0x3fff && (v6[1] & 0xf000) === 0)) {
            return "restricted";
        }
        if (v6[0] === 0x2001 && (
            v6[1] === 0x0000 || v6[1] === 0x0db8 ||
            (v6[1] === 0x0002 && v6[2] === 0x0000) ||
            (v6[1] & 0xfff0) === 0x0010
        )) {
            return "restricted";
        }
        return "public";
    }

    const isLoopbackHost = (rawHost) => classifyHostIp(rawHost) === "loopback";

    function isRestrictedNonPublicHost(rawHost, allowLoopback = false) {
        const kind = classifyHostIp(rawHost);
        return kind === "empty" || kind === "restricted" || (kind === "loopback" && !allowLoopback);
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

    const normalizeOptionalStationUrl = (rawUrl, allowLoopbackHttp = false) => {
        const s = String(rawUrl ?? "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    };

    function tryNormalizeStationUrl(rawUrl, allowLoopbackHttp = true) {
        try {
            return normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp);
        } catch (e) {
            return "";
        }
    }

    function coerceStationInputUrl(rawUrl, allowLoopbackHttp = true) {
        let s = stripUriWrappersAndPunct(rawUrl);
        if (!s) throw new Error("Enter a Station web address (https://...).");

        const mdMatch = MARKDOWN_ZAP_LINK_RE.exec(s);
        if (mdMatch && mdMatch[1]) s = stripUriWrappersAndPunct(mdMatch[1]);

        if (/^#?nah(?::|%3a)/i.test(s) || /#(?:nah|bitcoin)(?::|%3a)/i.test(s)) {
            const dec = decodeNahPaymentUri(s, "", allowLoopbackHttp);
            if (!dec.station_url) {
                throw new Error("That payment link does not specify a Station web address — enter the Station https://... URL directly.");
            }
            return dec.station_url;
        }

        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
            const hostPart = s.split("/")[0];
            const hostCand = (hostPart.startsWith("[") && hostPart.includes("]"))
                ? hostPart.slice(0, hostPart.indexOf("]") + 1)
                : hostPart.split(":")[0];
            s = ((allowLoopbackHttp && isLoopbackHost(hostCand)) ? "http://" : "https://") + s;
        }

        const schemeEnd = s.indexOf("://");
        const pathStart = schemeEnd >= 0 ? s.indexOf("/", schemeEnd + 3) : -1;
        if (pathStart >= 0 && !s.includes("#")) {
            const qPos = s.indexOf("?", pathStart);
            const rawPath = (qPos >= 0 ? s.slice(pathStart, qPos) : s.slice(pathStart)).replace(/\/+$/, "");
            if (!rawPath.split("/").includes("..") && (qPos < 0 || STATION_ENDPOINT_SUFFIX_RE.test(rawPath))) {
                s = s.slice(0, pathStart) + rawPath.replace(STATION_ENDPOINT_SUFFIX_RE, "");
            }
        }
        return normalizeStationUrl(s, allowLoopbackHttp);
    }

    function isLoopbackStationUrl(rawUrl) {
        try { return isLoopbackHost(new URL(String(rawUrl ?? "").trim()).hostname); } catch (e) { return false; }
    }

    function canSwitchToStationUrl(targetUrl, currentUrl = "") {
        try {
            const normTarget = normalizeStationUrl(targetUrl, true);
            return !isLoopbackStationUrl(normTarget) || isLoopbackStationUrl(currentUrl);
        } catch (e) {
            return false;
        }
    }

    function canUseStationFromPage(targetUrl, ...refUrls) {
        const normTarget = tryNormalizeStationUrl(targetUrl, true);
        if (!normTarget) return false;
        if (!isLoopbackStationUrl(normTarget)) return true;
        let pageOrigin = "";
        try { pageOrigin = String(window.location.origin || ""); } catch (e) {}
        if (pageOrigin && isLoopbackStationUrl(pageOrigin)) return true;
        return refUrls.some((u) => Boolean(u && isLoopbackStationUrl(u)));
    }

    function inspectStationUrlBinding(connectedUrl, reportedPublicUrl) {
        const normConn = normalizeStationUrl(connectedUrl, true);
        const rawPub = String(reportedPublicUrl ?? "").trim();
        if (!rawPub) return { ok: true, bindUrl: "", privateUnbound: true, reason: "" };
        const bindUrl = tryNormalizeStationUrl(rawPub, true);
        if (!bindUrl) {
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

    function cleanAppPathname(rawPathname = undefined, stripIndexHtml = false) {
        let rawPath = rawPathname;
        if (rawPath === undefined) {
            try { rawPath = String(window.location.pathname || "/"); } catch (e) { rawPath = "/"; }
        }
        let out = String(rawPath || "/").replace(SHARE_PATH_SUFFIX_RE, "/");
        if (stripIndexHtml) {
            out = out.replace(/\/index\.html?$/i, "/");
        }
        out = out.startsWith("/") ? out : ("/" + out);
        if (stripIndexHtml && !out.endsWith("/")) out += "/";
        return out;
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0n, stationUrl = "", preferredRail = "", memo = "" }) {
        const cleanR = normLower(recipientAddress);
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

    const tryDecodePercentOnce = (s) => {
        try { return decodeURIComponent(s); } catch (e) { return s; }
    };

    function normalizePercentEncodedScheme(rawStr) {
        const s = String(rawStr ?? "").trim();
        if (!/^(?:nah|bitcoin)%3a/i.test(s)) return s;
        return s.includes("?") ? s.replace(/^(nah|bitcoin)%3a(?:%2f%2f)?/i, "$1:") : tryDecodePercentOnce(s);
    }

    function resolvePublicWebAppBaseUrl(targetStationUrl = "", loc = undefined) {
        const defaultBase = "https://pay.nahkahmotors.com/";
        let effLoc = loc;
        if (effLoc === undefined) {
            try { effLoc = window.location; } catch (e) { effLoc = null; }
        }
        if (!effLoc || (effLoc.protocol !== "https:" && effLoc.protocol !== "http:")) return defaultBase;
        if (isLoopbackHost(effLoc.hostname || "")) {
            if (!targetStationUrl || !isLoopbackStationUrl(targetStationUrl)) return defaultBase;
        }
        return `${effLoc.origin}${cleanAppPathname(effLoc.pathname || "/", true)}`;
    }

    function resolveWebQrBaseUrl(loc, cleanUri) {
        const stMatch = /[?&]station=([^&#]+)/i.exec(String(cleanUri ?? ""));
        const targetSt = (stMatch && stMatch[1]) ? tryDecodePercentOnce(stMatch[1]) : "";
        return resolvePublicWebAppBaseUrl(targetSt, loc === undefined ? null : loc);
    }

    function encodeNahWebQrUrl(rawNahUri) {
        const cleanUri = String(rawNahUri ?? "").trim();
        let base = "https://pay.nahkahmotors.com/";
        try { base = resolveWebQrBaseUrl(window.location, cleanUri); } catch (e) {}
        return `${base}#${cleanUri}`;
    }

    function extractEmbeddedBech32Set(rawStr) {
        const raw = String(rawStr ?? "");
        let dec = tryDecodePercentOnce(raw);
        if (dec === raw && raw.includes("%")) {
            dec = raw.replace(/%[0-7][0-9a-f]/gi, (m) => String.fromCharCode(parseInt(m.slice(1), 16)));
        }
        const out = new Set();
        EMBEDDED_BECH32_SCAN_RE.lastIndex = 0;
        let m;
        while ((m = EMBEDDED_BECH32_SCAN_RE.exec(dec)) !== null) {
            if (m[1]) out.add(m[1].toLowerCase());
        }
        return out;
    }

    function stripOuterUriWrappers(rawStr) {
        let s = String(rawStr ?? "").trim();
        const PAIRS = [["<", ">"], ["\"", "\""], ["'", "'"], ["(", ")"]];
        let changed = true;
        while (changed && s.length > 2) {
            changed = false;
            s = s.replace(/^([<"'(\[][\s\S]+?[>"')\]])[.,;:!?]+$/, "$1");
            for (const [o, c] of PAIRS) {
                if (s.startsWith(o) && s.endsWith(c)) {
                    const inner = s.slice(1, -1).trim();
                    if (o === "(" && (inner.includes("(") || inner.includes(")"))) continue;
                    s = inner;
                    changed = true;
                    break;
                }
            }
        }
        return s;
    }

    function stripTrailingUriPunctuation(rawStr) {
        let out = String(rawStr ?? "").trim();
        while (out.length > 0) {
            const last = out[out.length - 1];
            if (
                (last === ">" && !out.includes("<")) ||
                (last === ")" && out.split(")").length > out.split("(").length) ||
                (last === "]" && out.split("]").length > out.split("[").length) ||
                ((last === "\"" || last === "'") && out.indexOf(last) === out.length - 1)
            ) {
                out = out.slice(0, -1);
                continue;
            }
            break;
        }
        if (!/[.,;:!?]$/.test(out)) return out;
        const qIdx = out.indexOf("?");
        if (qIdx < 0) return out.replace(/[.,;:!?]+$/g, "");
        const qs = out.slice(qIdx + 1);
        const lastPair = qs.slice(qs.lastIndexOf("&") + 1);
        const eqIdx = lastPair.indexOf("=");
        const lastKey = (eqIdx >= 0 ? lastPair.slice(0, eqIdx) : lastPair).trim().toLowerCase();
        return lastKey === "memo" ? out : out.replace(/[.,;:!?]+$/g, "");
    }

    function stripUriWrappersAndPunct(rawStr) {
        return stripTrailingUriPunctuation(stripOuterUriWrappers(rawStr));
    }

    function unwrapNahPaymentInput(rawInput) {
        let s = stripOuterUriWrappers(rawInput);
        if (!s) return "";

        const mdMatch = MARKDOWN_ZAP_LINK_RE.exec(s);
        if (mdMatch && mdMatch[1]) {
            s = stripOuterUriWrappers(mdMatch[1]);
        } else if (!/^(?:https?:\/\/|#?(?:nah|bitcoin)(?::|%3a)|bc1|tb1|bcrt1|[13][a-km-zA-HJ-NP-Z1-9]{24,35})/i.test(s) || /\s/.test(s)) {
            if (extractEmbeddedBech32Set(s).size === 1) {
                const tokens = (s.match(EMBEDDED_NAH_TOKEN_RE) || []).map(stripTrailingUriPunctuation).filter(Boolean);
                const bestTok = tokens.find((t) => /^https?:\/\//i.test(t) || t.includes("?"))
                    || tokens.find((t) => /^#?(?:nah|bitcoin)/i.test(t))
                    || tokens[0];
                if (bestTok) s = bestTok;
            }
        }

        s = stripTrailingUriPunctuation(s);
        if (/^https?:\/\//i.test(s)) {
            try {
                const u = new URL(s);
                if (u.hash && u.hash.length > 1) {
                    const decH = normalizePercentEncodedScheme(u.hash.slice(1));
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
        return stripTrailingUriPunctuation(normalizePercentEncodedScheme(s));
    }

    function makeDecodedNahUri(recipientAddr, { amountBig = 0n, stationUrl = "", preferredRail = "", memo = "", isLocal = true, nahUri = "" } = {}) {
        const obj = {
            recipient_address: recipientAddr,
            amount_nah: toJsonSafeInt(amountBig),
            amount_nah_big: amountBig,
            station_url: stationUrl,
            preferred_rail: preferredRail,
            memo,
            is_local_station: Boolean(isLocal),
            nah_uri: nahUri || `nah:${recipientAddr}`
        };
        Object.defineProperty(obj, DECODED_URI_SYM, { value: true });
        return Object.freeze(obj);
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        if (rawInput && typeof rawInput === "object" && rawInput[DECODED_URI_SYM]) {
            const stUrl = rawInput.station_url ? normalizeOptionalStationUrl(rawInput.station_url, allowLoopbackHttp) : "";
            const locUrl = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";
            const isLocal = Boolean(!stUrl || (locUrl && stUrl === locUrl));
            return isLocal === rawInput.is_local_station ? rawInput : makeDecodedNahUri(rawInput.recipient_address, {
                amountBig: rawInput.amount_nah_big,
                stationUrl: stUrl,
                preferredRail: rawInput.preferred_rail,
                memo: rawInput.memo,
                isLocal,
                nahUri: rawInput.nah_uri
            });
        }

        if (extractEmbeddedBech32Set(rawInput).size > 1) {
            throw new Error("Multiple Bitcoin addresses detected in pasted text — paste a single #nah: link or bc1p address.");
        }
        const unwrapped = unwrapNahPaymentInput(rawInput);
        if (!unwrapped || unwrapped.length > 1024) {
            throw new Error("Enter a valid #nah: link, nah: link, or bc1p... Bitcoin address.");
        }

        if (/^bitcoin:/i.test(unwrapped)) {
            const [bAddr, bQs = ""] = unwrapped.slice(8).replace(/^\/+/, "").split("?");
            if (bQs && /(?:^|&)amount=/i.test(bQs)) {
                throw new Error("That is a BTC-priced bitcoin: QR — scan a nah: QR or paste the bc1p address and enter whole-number nahs.");
            }
            const addrErr = explainInvalidRecipientAddress(bAddr);
            if (addrErr) throw new Error(addrErr);
            return makeDecodedNahUri(normLower(bAddr));
        }

        if (!/^nah:/i.test(unwrapped)) {
            if (/^[a-z][a-z0-9+.-]*:/i.test(unwrapped)) {
                throw new Error("Payment link must start with nah: (or a #nah: web link) followed by a bc1p... address.");
            }
            const addrPartOnly = unwrapped.split("?")[0].trim();
            const addrErr = explainInvalidRecipientAddress(addrPartOnly);
            if (addrErr) throw new Error(addrErr);
            if (!unwrapped.includes("?")) return makeDecodedNahUri(addrPartOnly.toLowerCase());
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

        return makeDecodedNahUri(cleanR, {
            amountBig: amtBig,
            stationUrl: stUrl,
            preferredRail: prefRail,
            memo,
            isLocal: !stUrl || (locUrl && stUrl === locUrl),
            nahUri: encodeNahPaymentUri({
                recipientAddress: cleanR,
                amountNah: amtBig,
                stationUrl: stUrl,
                preferredRail: prefRail,
                memo
            })
        });
    }

    function makeMatchCodeQuery(p1, p2, hintAddress = "", stationUrl = "") {
        const u1 = String(p1 || "").toUpperCase();
        const u2 = String(p2 || "").toUpperCase();
        return {
            kind: "match_code",
            matchCode: `#${u1}-${u2}`,
            prefixHex: (u1 + u2).toLowerCase(),
            hintAddress,
            stationUrl
        };
    }

    function parsePublicLookupQuery(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const cleaned = stripUriWrappersAndPunct(rawInput);
        if (!cleaned) {
            throw new Error("Paste a bc1p... address, #nah: link, #XXX-XXX Receipt Code, or 32-character Receipt ID to inspect.");
        }

        const tryMakePairedCodeQuery = (rawAddr, p1, p2) => {
            try {
                const dec = decodeNahPaymentUri(rawAddr, localStationUrl, allowLoopbackHttp);
                return makeMatchCodeQuery(p1, p2, dec.recipient_address, dec.station_url || "");
            } catch (e) {
                return null;
            }
        };

        const rcptUrlMatch = RECEIPT_URL_RE.exec(cleaned);
        if (rcptUrlMatch) {
            return { kind: "receipt", transferId: rcptUrlMatch[2].toLowerCase(), stationUrl: tryNormalizeStationUrl(rcptUrlMatch[1], allowLoopbackHttp) };
        }

        const stateUrlMatch = STATE_OR_PROOF_URL_RE.exec(cleaned);
        if (stateUrlMatch && isValidP2trAddress(stateUrlMatch[2])) {
            return { kind: "address", address: stateUrlMatch[2].toLowerCase(), stationUrl: tryNormalizeStationUrl(stateUrlMatch[1], allowLoopbackHttp) };
        }

        const hexCand = cleaned
            .replace(/^(?:(?:transfer|receipt|tx|transaction)(?:\s+id)?\s*[:=#-]?\s*)/i, "")
            .replace(/^0x/i, "")
            .trim();
        if (isHexStr(hexCand, 32)) return { kind: "receipt", transferId: hexCand.toLowerCase(), stationUrl: "" };
        if (isHexStr(hexCand, 64)) return { kind: "txid", txid: hexCand.toLowerCase() };

        const txUrlMatch = EXPLORER_TX_URL_RE.exec(cleaned);
        if (txUrlMatch) return { kind: "txid", txid: txUrlMatch[1].toLowerCase() };

        const shortCodeMatch = SHORT_MATCH_CODE_RE.exec(cleaned);
        if (shortCodeMatch) return makeMatchCodeQuery(shortCodeMatch[1], shortCodeMatch[2]);

        for (const [re, addrIdx, p1Idx, p2Idx] of [
            [ADDR_THEN_CODE_RE, 1, 2, 3],
            [CODE_THEN_ADDR_RE, 3, 1, 2]
        ]) {
            const m = re.exec(cleaned);
            if (m) {
                const paired = tryMakePairedCodeQuery(m[addrIdx], m[p1Idx], m[p2Idx]);
                if (paired) return paired;
            }
        }

        if (/^bc1q[a-z0-9]{11,87}$/i.test(cleaned) || /^[13][a-km-zA-HJ-NP-Z1-9]{24,35}$/.test(cleaned)) {
            return { kind: "l1_address", address: /^bc1/i.test(cleaned) ? cleaned.toLowerCase() : cleaned };
        }

        const dec = decodeNahPaymentUri(cleaned, localStationUrl, allowLoopbackHttp);
        return { kind: "address", address: dec.recipient_address, stationUrl: dec.station_url || "" };
    }

    function tryParseNahInput(rawInput, localStationUrl = "", strictUri = false) {
        if (rawInput && typeof rawInput === "object" && rawInput[DECODED_URI_SYM]) {
            const dec = decodeNahPaymentUri(rawInput, localStationUrl, true);
            return { isUri: true, decoded: dec, address: dec.recipient_address, rawAddress: dec.recipient_address };
        }
        const trimmed = String(rawInput ?? "").trim();
        if (!trimmed) return { isUri: false, decoded: null, address: "", rawAddress: "" };
        const unwrapped = unwrapNahPaymentInput(trimmed);
        const looksLikeUri = Boolean(
            trimmed.startsWith("#") ||
            MARKDOWN_ZAP_LINK_RE.test(trimmed) ||
            /(?:^|[\s(\[<])(?:https?:|#?(?:nah|bitcoin)(?::|%3a))/i.test(trimmed) ||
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

    const createBoundUriTracker = ({ boundAddr = "", destStation = "", memo = "" } = {}) => ({ boundAddr, destStation, memo });

    function syncBoundUriTracker(tracker, parsed, recipInp, {
        keepLocalStation = false,
        shouldAdoptUri = null,
        onAdoptUri = null,
        onClearBound = null
    } = {}) {
        if (parsed && parsed.isUri && parsed.decoded) {
            const dec = parsed.decoded;
            if (typeof shouldAdoptUri === "function" && !shouldAdoptUri(dec)) return false;
            if (recipInp) recipInp.value = dec.recipient_address;
            tracker.boundAddr = dec.recipient_address;
            tracker.memo = dec.memo || "";
            tracker.destStation = (keepLocalStation || !dec.is_local_station) ? (dec.station_url || "") : "";
            if (typeof onAdoptUri === "function") onAdoptUri(dec, tracker);
            return true;
        }
        const curClean = (parsed && parsed.address) || normLower(recipInp && recipInp.value);
        if (tracker.boundAddr && curClean !== tracker.boundAddr) {
            tracker.boundAddr = "";
            tracker.destStation = "";
            tracker.memo = "";
            if (typeof onClearBound === "function") onClearBound(tracker);
        }
        return false;
    }

    const makePorResult = (ok, reason = "Verified", totalLiabilitiesNah = 0n, porSeq = 0, equivocation = false) => ({
        ok: Boolean(ok),
        equivocation: Boolean(equivocation),
        totalLiabilitiesNah,
        porSeq,
        reason
    });

    const porErrResult = (err, fallbackMsg) => makePorResult(
        false,
        (err && err.message) || fallbackMsg,
        0n,
        0,
        Boolean(err && err.isEquivocation)
    );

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
            const cleanStPk = cleanHex64(stationPubkeyHex);
            if (!cleanStPk || !receipt || typeof receipt !== "object" || !isHexStr(receipt.transfer_id, 32)) {
                return false;
            }
            const tid = normLower(receipt.transfer_id);
            const sender = normLower(receipt.sender_address);
            const recipient = normLower(receipt.recipient_address);
            const sigHex = normLower(receipt.receipt_sig_hex);
            if (!isHexStr(sigHex, 128) || !isValidP2trAddress(sender) || !isValidP2trAddress(recipient)) {
                return false;
            }

            const amtBig = parseNonNegBigInt(receipt.amount_nah, MAX_NAH_SUPPLY);
            const feeBig = parseNonNegBigInt(receipt.operator_fee_nah ?? 0, MAX_NAH_SUPPLY);
            const stSatsBig = parseNonNegBigInt(receipt.station_fee_sats ?? 0, MAX_SAFE_MINER_FEE_SATS);
            const tsBig = parseNonNegBigInt(receipt.created_at, 10000000000n);
            const rail = String(receipt.rail ?? "").trim().toUpperCase();
            if (amtBig === null || feeBig === null || stSatsBig === null || !tsBig || !rail) return false;

            const cacheKey = `${cleanStPk}|${tid}|${sender}|${recipient}|${amtBig}|${feeBig}|${stSatsBig}|${rail}|${tsBig}|${sigHex}`;
            if (VERIFIED_RECEIPT_CACHE.has(cacheKey)) {
                putBoundedLru(VERIFIED_RECEIPT_CACHE, cacheKey, true, DEFAULT_LRU_MAX);
                return true;
            }

            const digest32 = await taggedProtocolDigest(
                PAYMENT_RECEIPT_DOMAIN_TAG,
                "receipt",
                tid, sender, recipient,
                amtBig.toString(), feeBig.toString(), stSatsBig.toString(),
                rail, tsBig.toString()
            );
            const ok = await verifySchnorrHex(sigHex, digest32, cleanStPk);
            if (ok) putBoundedLru(VERIFIED_RECEIPT_CACHE, cacheKey, true, DEFAULT_LRU_MAX);
            return ok;
        } catch (e) {
            return false;
        }
    }

    async function computePorEmptyRootHash(vaultAddress, rootTs) {
        return bytesToHex(await taggedHash(
            POR_ROOT_DOMAIN_TAG,
            utf8Bytes(`${PROTOCOL_TAG_V}|EMPTY|${normLower(vaultAddress)}|${Number(rootTs)}`)
        ));
    }

    function recordAndCheckPorSeq(stationPubkeyHex, vaultAddress, bindUrl, porMeta, leafCnt, totLiabBig, rHex, rTs, reqStartMs = Date.now()) {
        const seqBig = parseNonNegBigInt(porMeta && porMeta.por_seq, BigInt(Number.MAX_SAFE_INTEGER));
        if (seqBig === null || seqBig < 1n) {
            return makePorResult(false, "Invalid or missing reserve proof sequence number.");
        }
        const seq = Number(seqBig);
        const rootTs = Number(rTs || 0);

        const cleanV = normLower(vaultAddress || (porMeta && porMeta.vault_address));
        const canonicalCommit = leafCnt === 0 ? "EMPTY:0:0" : `${rHex}:${totLiabBig.toString()}:${leafCnt}`;
        const viewKey = `${cleanV}#${seq}`;
        const prevView = POR_SEQ_TRACKER.get(viewKey);
        if (prevView && prevView !== canonicalCommit) {
            return makePorResult(false, `Reserve mismatch at proof #${seq}: Station showed two different signed reserve totals.`, 0n, 0, true);
        }
        putBoundedLru(POR_SEQ_TRACKER, viewKey, canonicalCommit, POR_SEQ_MAX_TRACKED);

        const monoKey = `${normLower(stationPubkeyHex)}|${cleanV}|${normalizeOptionalStationUrl(bindUrl, true)}`;
        const prevMono = POR_SEQ_MONO_TRACKER.get(monoKey);
        if (prevMono) {
            if (seq < prevMono.maxSeq) {
                const graceExpired = reqStartMs > (prevMono.recordedAtMs + MONO_SEQ_ROLLBACK_GRACE_MS);
                const tsInverted = rootTs > 0 && prevMono.maxSeqTs > 0 && rootTs > (prevMono.maxSeqTs + POR_SEQ_TS_INVERSION_MAX_SEC);
                if (graceExpired || tsInverted) {
                    return makePorResult(false, `Station reserve proof number went backward (#${seq} vs. #${prevMono.maxSeq}).`, 0n, 0, true);
                }
            } else if (
                seq > prevMono.maxSeq &&
                rootTs > 0 &&
                prevMono.maxSeqTs > 0 &&
                (rootTs + POR_SEQ_TS_INVERSION_MAX_SEC) < prevMono.maxSeqTs
            ) {
                return makePorResult(false, `Station reserve proof timestamp went backward at proof #${seq}.`, 0n, 0, true);
            }
        }
        if (!prevMono || seq > prevMono.maxSeq || (seq === prevMono.maxSeq && rootTs > prevMono.maxSeqTs)) {
            putBoundedLru(POR_SEQ_MONO_TRACKER, monoKey, { maxSeq: seq, maxSeqTs: rootTs, recordedAtMs: Date.now() }, 32);
        }
        return makePorResult(true, "Verified", totLiabBig, seq, false);
    }

    async function verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, opts = {}) {
        if (!porMeta || typeof porMeta !== "object") throw new Error("Station reserve proof is missing.");
        const cleanStPk = cleanHex64(stationPubkeyHex);
        if (!cleanStPk) throw new Error("Invalid Station signing public key.");

        const cleanV = normLower(vaultAddress || porMeta.vault_address);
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
        if (rTs > (nowSec + 60)) {
            throw new Error("Device clock is out of sync with Station time — check your device's date & time settings and retry.");
        }
        if (rTs < (nowSec - maxAge)) {
            throw new Error("Station reserve proof is out of date — check your device clock or refresh your Pocket.");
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
            cleanStPk, cleanV, opts.publicUrl || "", porMeta, leafCnt, totLiabBig, rHex, rTs, opts.requestStartedAtMs || Date.now()
        );
        if (!seqCheck.ok) {
            const eqErr = new Error(seqCheck.reason);
            eqErr.isEquivocation = Boolean(seqCheck.equivocation);
            throw eqErr;
        }
        return { rootHex: rHex, totalLiabilitiesBig: totLiabBig, leafCount: leafCnt, rootTs: rTs, porSeq: seqCheck.porSeq };
    }

    async function verifyPorRootDetailed(porMeta, stationPubkeyHex, vaultAddress, opts = {}) {
        try {
            const env = await verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, opts);
            return makePorResult(true, "Verified", env.totalLiabilitiesBig, env.porSeq, false);
        } catch (err) {
            return porErrResult(err, "Station reserve proof check failed.");
        }
    }

    async function verifyPorLeafProofDetailed(proof, address, stationPubkeyHex, vaultAddress = "", opts = {}) {
        const fail = (reason, equiv = false) => makePorResult(false, reason, 0n, 0, equiv);
        try {
            if (!proof || typeof proof !== "object") return fail("Pocket 1-for-1 reserve proof is missing.");
            const cleanA = normLower(address);
            if (!isValidP2trAddress(cleanA)) return fail("Invalid Pocket address.");
            if (proof.address && normLower(proof.address) !== cleanA) {
                return fail("Reserve proof address does not match this bc1p address.");
            }

            const liabBig = parseNonNegBigInt(proof.liability_nah, MAX_NAH_SUPPLY);
            if (liabBig === null) return fail("Invalid Pocket balance in reserve proof.");
            if (opts.expectedLiabilityBig !== undefined && opts.expectedLiabilityBig !== null && liabBig !== BigInt(opts.expectedLiabilityBig)) {
                return fail(
                    `Reported Pocket balance (${formatNahInt(opts.expectedLiabilityBig)}) does not match the signed reserve proof (${formatNahInt(liabBig)}).`,
                    true
                );
            }

            const cleanV = normLower(vaultAddress || proof.vault_address);
            const env = await verifyPorRootEnvelope(proof, stationPubkeyHex, cleanV, opts);

            const steps = Array.isArray(proof.steps) ? proof.steps : [];
            if (steps.length > 256) return fail("Reserve proof branch is invalid.", true);

            const key32 = await taggedHash(POR_LEAF_HASH_TAG, utf8Bytes("KEY|"), utf8Bytes(cleanA));
            if (proof.leaf_key_hex && cleanHex64(proof.leaf_key_hex) !== bytesToHex(key32)) {
                return fail("Reserve proof key does not match this bc1p address.", true);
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

            const foldMismatch = () => fail("Balance proof did not add up to the Station's signed reserve total.", true);
            if (env.leafCount === 0) {
                return (liabBig === 0n && steps.length === 0 && !proof.leaf_blind_hex)
                    ? makePorResult(true, "Verified", env.totalLiabilitiesBig, env.porSeq, false)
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
            return makePorResult(true, "Verified", env.totalLiabilitiesBig, env.porSeq, false);
        } catch (err) {
            return porErrResult(err, "Reserve proof check failed.");
        }
    }

    // --- 5. ISO/IEC 18004 QR CODE SVG GENERATOR (VERSIONS 1-20 LEVEL-L) ---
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

    const gfMul = (a, b) => ((a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

    function rsComputeEc(data, ecLen) {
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
        const ecc = new Array(ecLen).fill(0);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ ecc[0];
            ecc.shift();
            ecc.push(0);
            for (let j = 0; j < ecLen; j++) ecc[j] ^= gfMul(poly[j + 1], factor);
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

    function buildQrMatrix(text) {
        const bytes = utf8Bytes(String(text ?? ""));
        let ver = 1;
        while (ver <= 20 && Math.floor((QR_LEVEL_L_SPECS[ver][0] * 8 - (4 + (ver <= 9 ? 8 : 16))) / 8) < bytes.length) ver++;
        if (ver > 20) throw new Error("Payment link is too long for a QR code.");

        const [totalDataCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = QR_LEVEL_L_SPECS[ver];
        const size = ver * 4 + 17;

        const bits = [];
        const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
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
        for (const [cnt, cwLen] of [[g1Blocks, g1DataCw], [g2Blocks, g2DataCw]]) {
            for (let b = 0; b < cnt; b++) {
                const blk = dataCw.slice(off, off + cwLen);
                off += cwLen;
                dataBlocks.push(blk);
                ecBlocks.push(rsComputeEc(blk, ecPerBlock));
            }
        }

        const interleaved = [];
        const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
        for (let i = 0; i < maxDataLen; i++) for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
        for (let i = 0; i < ecPerBlock; i++) for (const eb of ecBlocks) interleaved.push(eb[i]);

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

        for (const r of (QR_ALIGN_CENTERS[ver] || [])) {
            for (const c of (QR_ALIGN_CENTERS[ver] || [])) {
                if (reserved[r][c]) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        grid[r + dr][c + dc] = (Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0)) ? 1 : 0;
                        reserved[r + dr][c + dc] = 1;
                    }
                }
            }
        }

        for (let i = 0; i < 9; i++) { reserved[8][i] = 1; reserved[i][8] = 1; }
        for (let i = 0; i < 8; i++) { reserved[8][size - 1 - i] = 1; reserved[size - 1 - i][8] = 1; }

        if (ver >= 7) {
            let vRem = ver << 12;
            for (let i = 17; i >= 12; i--) if ((vRem >> i) & 1) vRem ^= 0x1f25 << (i - 12);
            const verBits = (ver << 12) | vRem;
            for (let i = 0; i < 18; i++) {
                const b = (verBits >> i) & 1;
                const r = Math.floor(i / 3);
                const c = (size - 11) + (i % 3);
                grid[r][c] = b; reserved[r][c] = 1;
                grid[c][r] = b; reserved[c][r] = 1;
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
                    grid[r][c] = bitIdx < totalBits ? ((interleaved[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) : 0;
                    bitIdx++;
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
            for (let axis = 0; axis < 2; axis++) {
                for (let major = 0; major < size; major++) {
                    let run = 1;
                    for (let minor = 1; minor < size; minor++) {
                        const cur = axis === 0 ? valAt(major, minor) : valAt(minor, major);
                        const prev = axis === 0 ? valAt(major, minor - 1) : valAt(minor - 1, major);
                        if (cur === prev) run++;
                        else { if (run >= 5) penalty += run - 2; run = 1; }
                    }
                    if (run >= 5) penalty += run - 2;
                }
            }
            if (penalty < bestPenalty) { bestPenalty = penalty; bestMask = mask; }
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
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Payment QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#000000">${rects.join("")}</g></svg>`;
    }

    // --- 6. TIMEOUT TRANSPORT, VERIFIED BIP-39 WORDLIST, NON-EXPIRING TAB STARTER WALLET & BIP-86 AES-GCM VAULT ---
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

    const fetchJsonWithTimeout = async (url, opts = {}, timeoutMs = 10000) => await (await fetchOkResponse(url, opts, timeoutMs)).json();
    const fetchTextWithTimeout = async (url, opts = {}, timeoutMs = 10000) => await (await fetchOkResponse(url, opts, timeoutMs)).text();

    let WORDLIST = null;
    let WORDLIST_INDEX = null;
    let wordlistPromise = null;
    const WORDLIST_MIRRORS = [
        "https://raw.githubusercontent.com/bitcoin/bips/master/bip-0039/english.txt",
        "https://cdn.jsdelivr.net/gh/bitcoin/bips@master/bip-0039/english.txt"
    ];

    const isWordlistReady = () => Array.isArray(WORDLIST) && WORDLIST.length === 2048;
    const cleanAlphaPrefix = (rawPrefix) => String(rawPrefix ?? "").toLowerCase().replace(/[^a-z]/g, "");

    function getWordlistSources() {
        const sources = [];
        try {
            const loc = window.location;
            if (loc && (loc.protocol === "https:" || loc.protocol === "http:") && loc.origin && loc.origin !== "null") {
                sources.push({
                    url: `${loc.origin}${cleanAppPathname(loc.pathname || "/", true)}bip39-english.txt`,
                    timeoutMs: 3000
                });
            }
        } catch (e) {}
        for (const u of WORDLIST_MIRRORS) {
            sources.push({ url: u, timeoutMs: 8000 });
        }
        return sources;
    }

    async function ensureWordlistReady() {
        if (isWordlistReady()) return WORDLIST;
        if (wordlistPromise) return await wordlistPromise;

        wordlistPromise = (async () => {
            for (const { url, timeoutMs } of getWordlistSources()) {
                try {
                    const txt = await fetchTextWithTimeout(url, {}, timeoutMs);
                    const norm = txt.replace(/\r\n/g, "\n").trim() + "\n";
                    if (bytesToHex(await sha256(utf8Bytes(norm))) === OFFICIAL_BIP39_SHA256) {
                        const list = Object.freeze(norm.trim().split("\n"));
                        const idxMap = new Map();
                        for (let i = 0; i < list.length; i++) idxMap.set(list[i], i);
                        WORDLIST = list;
                        WORDLIST_INDEX = idxMap;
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
        if (!isWordlistReady()) return "abcdefghijklmnopqrstuvwxyz".split("");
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

    function sanitizeSeedWords(wordsOrPhrase) {
        const raw = Array.isArray(wordsOrPhrase) ? wordsOrPhrase.join(" ") : String(wordsOrPhrase ?? "");
        return raw.normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
    }

    async function validateMnemonic(wordsOrPhrase) {
        await ensureWordlistReady();
        const list = sanitizeSeedWords(wordsOrPhrase);
        if (list.length !== 12 && list.length !== 24) return false;
        let bits = "";
        for (const w of list) {
            const idx = WORDLIST_INDEX.get(w);
            if (idx === undefined) return false;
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

    async function generateRandomBip39Words(wordCount = 12) {
        assertCipherApiReady();
        await ensureWordlistReady();
        const count = Number(wordCount) === 24 ? 24 : 12;
        const entBytes = cipherApi.getRandomValues(new Uint8Array(count === 24 ? 32 : 16));
        let hash = null;
        try {
            hash = await sha256(entBytes);
            const csBits = count === 24 ? 8 : 4;
            let bits = "";
            for (let i = 0; i < entBytes.length; i++) bits += entBytes[i].toString(2).padStart(8, "0");
            bits += hash[0].toString(2).padStart(8, "0").slice(0, csBits);
            const words = [];
            for (let i = 0; i < count; i++) {
                words.push(WORDLIST[parseInt(bits.slice(i * 11, (i + 1) * 11), 2)]);
            }
            if (!(await validateMnemonic(words))) {
                throw new Error("Generated seed phrase checksum self-test failed.");
            }
            return words;
        } finally {
            zeroize(entBytes, hash);
        }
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
        const variety = (/[a-z]/.test(s) ? 1 : 0) + (/[A-Z]/.test(s) ? 1 : 0) + (/[0-9]/.test(s) ? 1 : 0) + (/[^a-zA-Z0-9]/.test(s) ? 1 : 0);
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

    async function decryptVaultPlainBytes(aesKey, ivBytes, ctBytes) {
        return new Uint8Array(
            await cipherApi.subtle.decrypt(
                { name: "AES-GCM", iv: ivBytes, additionalData: utf8Bytes(POCKET_VAULT_AAD) },
                aesKey,
                ctBytes
            )
        );
    }

    async function decryptVaultAndDerive(aesKey, ivBytes, ctBytes, includePrivateScalar = false) {
        let plainBytes = null;
        try {
            plainBytes = await decryptVaultPlainBytes(aesKey, ivBytes, ctBytes);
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
    let tabHiddenAt = document.hidden ? Date.now() : 0;
    let autoLockCallback = null;
    let ramFailures = 0;
    let ramLockoutUntil = 0;
    let isVaultBusy = false;
    let ephemeralGeneratedSession = false;

    async function withVaultLock(busyMsg, asyncFn) {
        assertCipherApiReady();
        if (isVaultBusy) throw new Error(busyMsg);
        isVaultBusy = true;
        try {
            return await asyncFn();
        } finally {
            isVaultBusy = false;
        }
    }

    function isValidVaultEnvelope(v) {
        if (!v || typeof v !== "object" || Number(v.v) !== 1) return false;
        const iters = Number(v.iterations);
        return Boolean(
            Number.isInteger(iters) &&
            iters >= 100000 && iters <= 10000000 &&
            isHexStr(v.salt, 64) &&
            isHexStr(v.iv, 24) &&
            typeof v.ct === "string" && v.ct.length >= 32 && isEvenHexStr(v.ct)
        );
    }

    function isValidEphemeralStarterEnvelope(v) {
        return Boolean(
            v && typeof v === "object" && Number(v.v) === 1 &&
            isHexStr(v.k, 64) &&
            isHexStr(v.iv, 24) &&
            typeof v.ct === "string" && v.ct.length >= 32 && isEvenHexStr(v.ct) &&
            (v.exp === undefined || v.exp === null || (Number.isFinite(Number(v.exp)) && Number(v.exp) >= 0))
        );
    }

    function wipeEphemeralStarterSessionStorage() {
        try { sessionStorage.removeItem(EPHEMERAL_STARTER_SESSION_KEY); } catch (e) {}
    }

    function readEphemeralStarterEnvelope() {
        try {
            const raw = sessionStorage.getItem(EPHEMERAL_STARTER_SESSION_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (isValidEphemeralStarterEnvelope(parsed)) return parsed;
        } catch (e) {}
        wipeEphemeralStarterSessionStorage();
        return null;
    }

    function readStoredVaultEnvelope() {
        try {
            const raw = localStorage.getItem(POCKET_VAULT_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (isValidVaultEnvelope(parsed)) return parsed;
        } catch (e) {}
        try { localStorage.removeItem(POCKET_VAULT_STORAGE_KEY); } catch (err) {}
        return null;
    }

    const hasStoredVault = () => readStoredVaultEnvelope() !== null;
    const hasEphemeralStarterSession = () => readEphemeralStarterEnvelope() !== null;
    const isEphemeralGeneratedSession = () => Boolean(ephemeralGeneratedSession && sessionAesKey);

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

    function activateVaultSessionRam(aesKey, ivBytes, ctBytes, isEphemeralStarter = false) {
        const nowMs = Date.now();
        setGuardState(0, 0);
        zeroize(sessionVaultIv, sessionVaultCt);
        sessionAesKey = aesKey;
        sessionVaultIv = ivBytes.slice();
        sessionVaultCt = ctBytes.slice();
        ephemeralGeneratedSession = Boolean(isEphemeralStarter);
        if (sessionTimer) {
            clearTimeout(sessionTimer);
            sessionTimer = null;
        }
        if (ephemeralGeneratedSession) {
            sessionExpiresAt = Number.MAX_SAFE_INTEGER;
            tabHiddenAt = 0;
        } else {
            sessionExpiresAt = nowMs + SESSION_IDLE_MS;
            tabHiddenAt = document.hidden ? nowMs : 0;
            sessionTimer = setTimeout(() => triggerSessionAutoLock(false), SESSION_IDLE_MS);
        }
    }

    function lockSessionRamKey(preserveEphemeralReload = false) {
        if (!preserveEphemeralReload) {
            wipeEphemeralStarterSessionStorage();
        }
        ephemeralGeneratedSession = false;
        sessionAesKey = null;
        zeroize(sessionVaultIv, sessionVaultCt);
        sessionVaultIv = null;
        sessionVaultCt = null;
        sessionExpiresAt = 0;
        tabHiddenAt = document.hidden ? Date.now() : 0;
        if (sessionTimer) {
            clearTimeout(sessionTimer);
            sessionTimer = null;
        }
    }

    function triggerSessionAutoLock(preserveEphemeralReload = false) {
        if (!preserveEphemeralReload && ephemeralGeneratedSession) {
            return;
        }
        const hadSession = Boolean(sessionAesKey);
        lockSessionRamKey(preserveEphemeralReload);
        if (hadSession && !preserveEphemeralReload && typeof autoLockCallback === "function") autoLockCallback();
    }

    function isSessionUnlocked() {
        if (!sessionAesKey || !sessionVaultIv || !sessionVaultCt) return false;
        if (!ephemeralGeneratedSession && Date.now() > sessionExpiresAt) {
            triggerSessionAutoLock(false);
            return false;
        }
        return true;
    }

    function isSessionReadyForBackgroundHandoff(marginMs = 15000) {
        if (!isSessionUnlocked()) return false;
        if (ephemeralGeneratedSession) return true;
        const now = Date.now();
        const safeMargin = Math.max(0, Number(marginMs) || 0);
        if ((now + safeMargin) > sessionExpiresAt) return false;
        return !(document.hidden && tabHiddenAt > 0 && (now - tabHiddenAt + safeMargin) > BACKGROUND_LOCK_MS);
    }

    function refreshSessionTimeout(onAutoLock) {
        if (typeof onAutoLock === "function") autoLockCallback = onAutoLock;
        if (sessionTimer) {
            clearTimeout(sessionTimer);
            sessionTimer = null;
        }
        if (ephemeralGeneratedSession) {
            sessionExpiresAt = Number.MAX_SAFE_INTEGER;
            tabHiddenAt = 0;
            return;
        }
        const now = Date.now();
        sessionExpiresAt = now + SESSION_IDLE_MS;
        tabHiddenAt = document.hidden ? now : 0;
        sessionTimer = setTimeout(() => triggerSessionAutoLock(false), SESSION_IDLE_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (!sessionAesKey || ephemeralGeneratedSession) {
            tabHiddenAt = 0;
            return;
        }
        if (document.hidden) {
            tabHiddenAt = Date.now();
        } else {
            const now = Date.now();
            const expired = (sessionExpiresAt > 0 && now > sessionExpiresAt) || (tabHiddenAt > 0 && (now - tabHiddenAt) > BACKGROUND_LOCK_MS);
            tabHiddenAt = 0;
            if (expired) triggerSessionAutoLock(false);
        }
    });

    // Browsers fire pagehide on F5 / pull-to-refresh as well as tab close: clear RAM buffers while preserving sessionStorage for reload recovery.
    window.addEventListener("pagehide", () => {
        if (sessionAesKey) lockSessionRamKey(Boolean(ephemeralGeneratedSession));
    });

    function wipeStoredVaultAndSession() {
        lockSessionRamKey(false);
        setGuardState(0, 0);
        try { localStorage.removeItem(POCKET_VAULT_STORAGE_KEY); } catch (e) {}
    }

    function makeVaultExistsConflictError() {
        const conflictErr = new Error(
            "Another saved password-locked Pocket already exists in this browser — confirm overwrite only after backing up both 12-word wallets offline."
        );
        conflictErr.vaultExistsConflict = true;
        return conflictErr;
    }

    async function importAndEncryptTaprootWallet(wordsOrPhrase, password, persistToStorage = true, allowOverwrite = false) {
        return await withVaultLock("Pocket locking is already in progress — please wait.", async () => {
            if (persistToStorage && !allowOverwrite && hasStoredVault()) {
                throw makeVaultExistsConflictError();
            }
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

                if (persistToStorage && !allowOverwrite && hasStoredVault()) {
                    throw makeVaultExistsConflictError();
                }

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

                wipeEphemeralStarterSessionStorage();
                activateVaultSessionRam(aesKey, iv, ctBytes, false);
                return { account, persisted };
            } finally {
                zeroize(plainBytes, pwdBytes);
            }
        });
    }

    async function createEphemeralTaprootSession() {
        return await withVaultLock("Pocket creation is already in progress — please wait.", async () => {
            if (hasStoredVault()) {
                throw new Error("You already have a saved password-locked Pocket in this browser — unlock it with your password instead.");
            }
            const words = await generateRandomBip39Words(12);
            let plainBytes = null;
            let rawKey32 = null;
            try {
                plainBytes = utf8Bytes(words.join(" "));
                words.fill("");
                const { account } = await deriveTweakedTaprootKeyMaterial(plainBytes, false);

                rawKey32 = cipherApi.getRandomValues(new Uint8Array(32));
                const iv = cipherApi.getRandomValues(new Uint8Array(12));
                const aesKey = await cipherApi.subtle.importKey(
                    "raw", rawKey32, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
                );
                const ctBytes = new Uint8Array(
                    await cipherApi.subtle.encrypt(
                        { name: "AES-GCM", iv, additionalData: utf8Bytes(POCKET_VAULT_AAD) },
                        aesKey,
                        plainBytes
                    )
                );

                wipeEphemeralStarterSessionStorage();
                activateVaultSessionRam(aesKey, iv, ctBytes, true);
                try {
                    sessionStorage.setItem(EPHEMERAL_STARTER_SESSION_KEY, JSON.stringify({
                        v: 1,
                        k: bytesToHex(rawKey32),
                        iv: bytesToHex(iv),
                        ct: bytesToHex(ctBytes)
                    }));
                } catch (e) {}
                return { account };
            } finally {
                words.fill("");
                zeroize(plainBytes, rawKey32);
            }
        });
    }

    async function restoreEphemeralTaprootSession() {
        return await withVaultLock("Pocket session restore is in progress — please wait.", async () => {
            const env = readEphemeralStarterEnvelope();
            if (!env) return null;

            let rawKey32 = null;
            let iv = null;
            let ct = null;
            try {
                rawKey32 = hexToBytes(env.k);
                iv = hexToBytes(env.iv);
                ct = hexToBytes(env.ct);
                const aesKey = await cipherApi.subtle.importKey(
                    "raw", rawKey32, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
                );
                const { account } = await decryptVaultAndDerive(aesKey, iv, ct, false);
                activateVaultSessionRam(aesKey, iv, ct, true);
                return { account };
            } catch (e) {
                lockSessionRamKey(false);
                return null;
            } finally {
                zeroize(rawKey32, iv, ct);
            }
        });
    }

    async function revealEphemeralSessionWords(expectedAddress = "") {
        return await withVaultLock("Pocket key operation in progress — please wait.", async () => {
            if (!ephemeralGeneratedSession || !isSessionUnlocked()) {
                throw new Error("Seed word backup is only available for newly generated starter Pockets while unlocked.");
            }
            let plainBytes = null;
            try {
                plainBytes = await decryptVaultPlainBytes(sessionAesKey, sessionVaultIv, sessionVaultCt);
                const { account } = await deriveTweakedTaprootKeyMaterial(plainBytes, false);
                const wantAddr = normLower(expectedAddress);
                if (wantAddr && account.address !== wantAddr) {
                    throw new Error("Unlocked starter Pocket address mismatch.");
                }
                return TEXT_DEC.decode(plainBytes).trim().split(/\s+/);
            } finally {
                zeroize(plainBytes);
            }
        });
    }

    async function persistEphemeralSessionWithPassword(password, expectedAddress = "", allowOverwrite = false) {
        if (!allowOverwrite && hasStoredVault()) {
            throw makeVaultExistsConflictError();
        }
        try {
            const probeKey = "__nah_pay_ls_probe__";
            localStorage.setItem(probeKey, "1");
            localStorage.removeItem(probeKey);
        } catch (e) {
            throw new Error("Browser storage is blocked (Private Browsing mode) — copy your 12 seed words to physical paper instead.");
        }
        let prevStarterRaw = "";
        try { prevStarterRaw = sessionStorage.getItem(EPHEMERAL_STARTER_SESSION_KEY) || ""; } catch (e) {}
        const words = await revealEphemeralSessionWords(expectedAddress);
        try {
            const res = await importAndEncryptTaprootWallet(words, password, true, allowOverwrite);
            if (!res.persisted) {
                if (prevStarterRaw) {
                    try { sessionStorage.setItem(EPHEMERAL_STARTER_SESSION_KEY, prevStarterRaw); } catch (e) {}
                }
                if (sessionAesKey && sessionVaultIv && sessionVaultCt) {
                    activateVaultSessionRam(sessionAesKey, sessionVaultIv, sessionVaultCt, true);
                }
                throw new Error("Browser storage is blocked (Private Browsing mode) — copy your 12 seed words to physical paper instead.");
            }
            return res;
        } finally {
            words.fill("");
        }
    }

    async function verifyStoredVaultPasswordAndDecrypt(password) {
        const normPwd = String(password ?? "").normalize("NFC");
        if (!normPwd) throw new Error("Enter your Pocket password.");
        if (normPwd.length > 128) throw new Error("Password cannot exceed 128 characters.");

        const vaultObj = readStoredVaultEnvelope();
        if (!vaultObj) {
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
            const plainBytes = await decryptVaultPlainBytes(aesKey, iv, ct);
            let account;
            try {
                ({ account } = await deriveTweakedTaprootKeyMaterial(plainBytes, false));
            } catch (deriveErr) {
                zeroize(plainBytes);
                throw deriveErr;
            }
            setGuardState(0, 0);
            return {
                aesKey,
                ivCopy: iv.slice(),
                ctCopy: ct.slice(),
                plainBytes,
                account
            };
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
            zeroize(salt, iv, ct, pwdBytes);
        }
    }

    async function unlockStoredTaprootWallet(password) {
        return await withVaultLock("Unlock is already in progress — please wait.", async () => {
            let res = null;
            try {
                res = await verifyStoredVaultPasswordAndDecrypt(password);
                wipeEphemeralStarterSessionStorage();
                activateVaultSessionRam(res.aesKey, res.ivCopy, res.ctCopy, false);
                return res.account;
            } finally {
                if (res) zeroize(res.plainBytes, res.ivCopy, res.ctCopy);
            }
        });
    }

    async function revealStoredVaultWords(password, expectedAddress = "") {
        return await withVaultLock("Pocket key operation in progress — please wait.", async () => {
            let res = null;
            try {
                res = await verifyStoredVaultPasswordAndDecrypt(password);
                const wantAddr = normLower(expectedAddress);
                if (wantAddr && res.account.address !== wantAddr) {
                    throw new Error("Saved Pocket address does not match the active wallet session.");
                }
                return TEXT_DEC.decode(res.plainBytes).trim().split(/\s+/);
            } finally {
                if (res) zeroize(res.plainBytes, res.ivCopy, res.ctCopy);
            }
        });
    }

    async function signTaprootDigestsWithSession(digestsArray, expectedAddress = "") {
        return await withVaultLock("Signing is already in progress — please wait.", async () => {
            if (!isSessionUnlocked()) throw new Error("Pocket locked due to inactivity — unlock with your password.");
            if (!Array.isArray(digestsArray) || digestsArray.length === 0) throw new Error("Nothing to sign.");

            let tweakedPriv32 = null;
            try {
                const derived = await decryptVaultAndDerive(sessionAesKey, sessionVaultIv, sessionVaultCt, true);
                tweakedPriv32 = derived.tweakedPriv32;

                const wantAddr = normLower(expectedAddress);
                if (wantAddr && derived.account.address !== wantAddr) {
                    throw new Error("Unlocked Pocket key does not match the active wallet address — lock and unlock your Pocket.");
                }

                const sigs = [];
                for (const d32 of digestsArray) sigs.push(await signSchnorrBip340(d32, tweakedPriv32));
                return sigs;
            } finally {
                zeroize(tweakedPriv32);
            }
        });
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

    async function runKeysSelfTest() {
        assertCipherApiReady();
        await ensureNumsColdAddress();
        await getEmptyPorSubtreeHashes();

        let mismatchCaught = false;
        try { assertBuildVersion({ BUILD_ID: "0.0" }, "selftest"); } catch (e) { mismatchCaught = Boolean(e && e.isBuildMismatch); }
        const conflictSample = makeVaultExistsConflictError();
        if (
            !mismatchCaught ||
            assertBuildVersion({ BUILD_ID }, "selftest").BUILD_ID !== BUILD_ID ||
            typeof POCKET_VAULT_STORAGE_KEY !== "string" ||
            !POCKET_VAULT_STORAGE_KEY ||
            !conflictSample || !conflictSample.vaultExistsConflict
        ) {
            throw new Error("Build version & conflict guard self-test failed.");
        }

        const DEF_ST = "https://station.nahkahmotors.com";
        const VEC_ADDR = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
        const safeUri = encodeNahPaymentUri({ recipientAddress: VEC_ADDR, stationUrl: DEF_ST, memo: "SN (v6.9.3)" });
        if (buildQrMatrix(`https://pay.nahkahmotors.com/#${safeUri}`).length < 45) {
            throw new Error("QR Version 7+ matrix self-test failed.");
        }

        for (const probeStr of ["", "abc", "a".repeat(56), "b".repeat(64), "nah_faucet_pow_v80|" + "c".repeat(120)]) {
            const msgB = utf8Bytes(probeStr);
            const padLen = ((msgB.length + 9) + 63) & ~63;
            const padBuf = new Uint8Array(padLen);
            padBuf.set(msgB, 0);
            const syncTop = sha256SyncTopWord(padBuf, msgB.length, padBuf, new DataView(padBuf.buffer));
            const webDigest = await sha256(msgB);
            const webTop = new DataView(webDigest.buffer).getUint32(0, false);
            if (syncTop !== webTop) throw new Error("SHA-256 PoW sync/WebCrypto parity self-test failed.");
        }
        const powRes = await solveFaucetPowChallenge("1700000000.8.aa.bb", VEC_ADDR, 8);
        const powCheck = await sha256(utf8Bytes(`nah_faucet_pow_v80|1700000000.8.aa.bb|${VEC_ADDR}|${powRes.powNonce}`));
        if (!hasLeadingZeroBits(powCheck, 8) || (bytesToBigInt(powCheck) >> 248n) !== 0n) {
            throw new Error("Faucet PoW solver self-test failed.");
        }

        if (
            formatNahInt(1n) !== "1 nah" || formatNahInt(2n) !== "2 nahs" ||
            formatSatsInt(1n) !== "1 sat" || formatSatsInt(2n) !== "2 sats" ||
            normLower("  BC1PABC  ") !== "bc1pabc" || cleanHex64("AA".repeat(32)) !== "aa".repeat(32) ||
            !["64:ff9b::a9fe:a9fe", "::ffff:7f00:1", "2002:0a00:0001::1"].every((ip) => isRestrictedNonPublicHost(ip, false)) ||
            !isRestrictedNonPublicHost("shop.localhost", true) || !isLoopbackHost("localhost") ||
            isRestrictedNonPublicHost("2606:4700:4700::1111", false) ||
            coerceStationInputUrl("[::1]:8090", true) !== "http://[::1]:8090" ||
            coerceStationInputUrl("https://station.nahkahmotors.com/station/v1/info", true) !== DEF_ST ||
            coerceStationInputUrl("https://station.nahkahmotors.com/station/v1/board", true) !== DEF_ST ||
            coerceStationInputUrl("https://station.nahkahmotors.com/p/ep0-timechain-micro-zaps?c=cmt-1", true) !== DEF_ST ||
            coerceStationInputUrl("station.nahkahmotors.com/healthz/", true) !== DEF_ST ||
            coerceStationInputUrl(`https://station.nahkahmotors.com/station/v1/state/${VEC_ADDR}`, true) !== DEF_ST ||
            coerceStationInputUrl(`https://pay.nahkahmotors.com/#${safeUri}`, true) !== DEF_ST ||
            coerceStationInputUrl("[Genesis](https://station.nahkahmotors.com/station/v1/info)", true) !== DEF_ST ||
            tryNormalizeStationUrl("javascript:alert(1)", true) !== "" ||
            canSwitchToStationUrl("http://127.0.0.1:8090", DEF_ST) || !canSwitchToStationUrl(DEF_ST, DEF_ST) ||
            !canUseStationFromPage(DEF_ST) || !canUseStationFromPage("http://127.0.0.1:8090", "http://localhost:8090") ||
            cleanAppPathname("/p/ep0-timechain-micro-zaps", false) !== "/" ||
            cleanAppPathname("/index.html", true) !== "/" ||
            cleanAppPathname("/index.html", false) !== "/index.html" ||
            !isValidEphemeralStarterEnvelope({ v: 1, k: "aa".repeat(32), iv: "bb".repeat(12), ct: "cc".repeat(32) }) ||
            !isValidEphemeralStarterEnvelope({ v: 1, k: "aa".repeat(32), iv: "bb".repeat(12), ct: "cc".repeat(32), exp: Date.now() + 5000 }) ||
            isValidEphemeralStarterEnvelope({ v: 1, k: "aa".repeat(31), iv: "bb".repeat(12), ct: "cc".repeat(32) })
        ) {
            throw new Error("Formatter, IPv6/SSRF, starter envelope & URL guard self-test failed.");
        }

        const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
        let tweakedPriv32 = null;
        try {
            const { account, tweakedPriv32: priv } = await deriveTweakedTaprootKeyMaterial(vecBytes, true);
            tweakedPriv32 = priv;
            if (account.address !== VEC_ADDR) throw new Error("BIP-86 Taproot derivation vector self-test failed.");

            const loopUri = encodeNahPaymentUri({ recipientAddress: VEC_ADDR, stationUrl: "http://127.0.0.1:8090" });
            if (
                resolveWebQrBaseUrl({ protocol: "https:", hostname: "pay.nahkahmotors.com", origin: "https://pay.nahkahmotors.com", pathname: "/index.html" }, safeUri) !== "https://pay.nahkahmotors.com/" ||
                resolvePublicWebAppBaseUrl(DEF_ST, { protocol: "https:", hostname: "pay.nahkahmotors.com", origin: "https://pay.nahkahmotors.com", pathname: "/p/ep0-timechain-micro-zaps" }) !== "https://pay.nahkahmotors.com/" ||
                resolveWebQrBaseUrl({ protocol: "http:", hostname: "localhost", origin: "http://localhost:8080", pathname: "/index.html" }, safeUri) !== "https://pay.nahkahmotors.com/" ||
                resolveWebQrBaseUrl({ protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:8080", pathname: "/index.html" }, loopUri) !== "http://127.0.0.1:8080/"
            ) {
                throw new Error("Web QR & public app base URL normalization self-test failed.");
            }

            const decProse = decodeNahPaymentUri(`Zap me on Stacker News: [⚡ Zap [100k] nahs](https://pay.nahkahmotors.com/#${safeUri}).`, DEF_ST, true);
            const decAngle = decodeNahPaymentUri(`<https://pay.nahkahmotors.com/#nah:${VEC_ADDR}?station=https%3A%2F%2Fstation.nahkahmotors.com>.`, DEF_ST, true);
            const decBarePunct = decodeNahPaymentUri(`${VEC_ADDR}.`, DEF_ST, true);
            const decSameLocal = decodeNahPaymentUri(decProse, DEF_ST, true);
            const decPassthrough = decodeNahPaymentUri(decProse, "https://other.example.com", true);
            const decColon = decodeNahPaymentUri(`100% backed: https://pay.nahkahmotors.com/#nah%3A${VEC_ADDR}?station=https%3A%2F%2Fstation.nahkahmotors.com&memo=Coffee%20%26%20Tea!`, DEF_ST, true);
            const trTest = createBoundUriTracker();
            syncBoundUriTracker(trTest, tryParseNahInput(safeUri, DEF_ST, true), null, { keepLocalStation: true });
            const keptLocalSt = trTest.destStation;
            syncBoundUriTracker(trTest, { isUri: false, address: cachedNumsColdAddress }, null);
            if (
                safeUri.includes("(") || safeUri.includes(")") ||
                decProse.memo !== "SN (v6.9.3)" || !decProse.is_local_station || decSameLocal !== decProse ||
                decAngle.station_url !== DEF_ST || decBarePunct.recipient_address !== VEC_ADDR ||
                decPassthrough.is_local_station || decPassthrough.station_url !== DEF_ST ||
                decColon.memo !== "Coffee & Tea!" || decColon.station_url !== DEF_ST ||
                keptLocalSt !== DEF_ST || trTest.boundAddr !== "" || trTest.destStation !== ""
            ) {
                throw new Error("URI decoding & bound tracker self-test failed.");
            }

            const sampleTid = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
            const sampleTxid = "99".repeat(32);
            const lookupCases = [
                [`Receipt ID: ${sampleTid.toUpperCase()}`, (r) => r.kind === "receipt" && r.transferId === sampleTid],
                [`<${DEF_ST}/station/v1/receipt/${sampleTid}>.`, (r) => r.kind === "receipt" && r.transferId === sampleTid && r.stationUrl === DEF_ST],
                ["#a1b-2c3", (r) => r.kind === "match_code" && r.matchCode === "#A1B-2C3" && r.prefixHex === "a1b2c3" && !r.hintAddress],
                ["A1B2C3", (r) => r.kind === "match_code" && r.matchCode === "#A1B-2C3" && r.prefixHex === "a1b2c3"],
                ["RECEIPT CODE #A1B-2C3", (r) => r.kind === "match_code" && r.matchCode === "#A1B-2C3"],
                [`${VEC_ADDR} a1b2c3`, (r) => r.kind === "match_code" && r.hintAddress === VEC_ADDR && r.prefixHex === "a1b2c3"],
                [`#a1b-2c3 https://pay.nahkahmotors.com/#nah:${VEC_ADDR}?station=https%3A%2F%2Fstation.nahkahmotors.com`, (r) => r.kind === "match_code" && r.stationUrl === DEF_ST && r.hintAddress === VEC_ADDR],
                [sampleTxid, (r) => r.kind === "txid" && r.txid === sampleTxid],
                [safeUri, (r) => r.kind === "address" && r.address === VEC_ADDR && r.stationUrl === DEF_ST],
                ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", (r) => r.kind === "l1_address" && r.address === "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"]
            ];
            for (const [qStr, checkFn] of lookupCases) {
                if (!checkFn(parsePublicLookupQuery(qStr, DEF_ST))) {
                    throw new Error("Public lookup query parser self-test failed.");
                }
            }

            let multiRejected = false;
            try { decodeNahPaymentUri(`${VEC_ADDR} ${cachedNumsColdAddress}`, DEF_ST, true); } catch (e) { multiRejected = true; }
            if (!multiRejected) throw new Error("Multi-address ambiguity guard self-test failed.");

            const testDigest = await sha256(utf8Bytes("nah_pay_v693_selftest"));
            const sig64 = await signSchnorrBip340(testDigest, tweakedPriv32);
            if (!(await verifySchnorrHex(bytesToHex(sig64), testDigest, account.outputPubkeyHex))) {
                throw new Error("BIP-340 Schnorr signature self-test failed.");
            }

            const rcptDigest = await taggedProtocolDigest(
                PAYMENT_RECEIPT_DOMAIN_TAG, "receipt",
                sampleTid, VEC_ADDR, cachedNumsColdAddress,
                "100000", "1", "0", "POCKET_TO_POCKET", "1700001000"
            );
            const sampleRcpt = {
                transfer_id: sampleTid, sender_address: VEC_ADDR, recipient_address: cachedNumsColdAddress,
                amount_nah: 100000, operator_fee_nah: 1, station_fee_sats: 0,
                rail: "POCKET_TO_POCKET", created_at: 1700001000,
                receipt_sig_hex: bytesToHex(await signSchnorrBip340(rcptDigest, tweakedPriv32))
            };
            const rcptOk1 = await verifyPaymentReceipt(sampleRcpt, account.outputPubkeyHex);
            const rcptOk2 = await verifyPaymentReceipt(sampleRcpt, account.outputPubkeyHex);
            const rcptBadAmt = await verifyPaymentReceipt({ ...sampleRcpt, amount_nah: 100001 }, account.outputPubkeyHex);
            const rcptBadSats = await verifyPaymentReceipt({ ...sampleRcpt, station_fee_sats: 330 }, account.outputPubkeyHex);
            VERIFIED_RECEIPT_CACHE.clear();
            if (!rcptOk1 || !rcptOk2 || rcptBadAmt || rcptBadSats) {
                throw new Error("Receipt verification & memoization self-test failed.");
            }

            const r1 = recordAndCheckPorSeq(account.outputPubkeyHex, VEC_ADDR, "", { por_seq: 1 }, 0, 0n, "aa".repeat(32), 1700001000);
            const r2 = recordAndCheckPorSeq(account.outputPubkeyHex, VEC_ADDR, "", { por_seq: 1 }, 0, 0n, "bb".repeat(32), 1700001060);
            const r3 = recordAndCheckPorSeq(account.outputPubkeyHex, VEC_ADDR, "", { por_seq: 2 }, 0, 0n, "cc".repeat(32), 1700001100);
            const rMissing = recordAndCheckPorSeq(account.outputPubkeyHex, VEC_ADDR, "", {}, 0, 0n, "dd".repeat(32), 1700001110);
            const rInvert = recordAndCheckPorSeq(account.outputPubkeyHex, VEC_ADDR, "", { por_seq: 1 }, 0, 0n, "ee".repeat(32), 1700001300);
            POR_SEQ_TRACKER.delete(`${VEC_ADDR}#1`);
            POR_SEQ_TRACKER.delete(`${VEC_ADDR}#2`);
            POR_SEQ_MONO_TRACKER.delete(`${account.outputPubkeyHex}|${VEC_ADDR}|`);
            if (!r1.ok || !r2.ok || !r3.ok || rMissing.ok || rInvert.ok || !rInvert.equivocation) {
                throw new Error("PoR sequence & timestamp-inversion tracker self-test failed.");
            }
            return account;
        } finally {
            zeroize(vecBytes, tweakedPriv32);
        }
    }

    window.NahPayKeys = Object.freeze({
        BUILD_ID, assertBuildVersion, SESSION_IDLE_MS, POCKET_VAULT_STORAGE_KEY,
        MAX_NAH_SUPPLY, MAX_SATS_SUPPLY, MIN_RELAY_FEERATE_SAT_VB, MAX_FEERATE_SAT_VB,
        MAX_DEPOSIT_PACKETS_PER_TX, MAX_USER_SAT_INPUTS_PER_WITHDRAW, HTTP_CEREMONY_TIMEOUT_MS,
        putBoundedLru, escapeHtml, normLower, truncateUtf8Str, isHexStr, cleanHex64,
        cmpBigAsc, cmpBigDesc, parseNonNegBigInt, nahBig, parseStrictNahAmount, computeOperatorFeeNah,
        toJsonSafeInt, formatNahInt, formatSatsInt, formatReceiptMatchCode,
        isValidP2trAddress, getNumsColdAddress, getForbiddenRecipientReason, explainInvalidRecipientAddress,
        normalizeStationUrl, normalizeOptionalStationUrl, tryNormalizeStationUrl, coerceStationInputUrl,
        isLoopbackStationUrl, canSwitchToStationUrl, canUseStationFromPage, inspectStationUrlBinding,
        cleanAppPathname, resolvePublicWebAppBaseUrl, encodeNahPaymentUri, encodeNahWebQrUrl,
        unwrapNahPaymentInput, decodeNahPaymentUri,
        parsePublicLookupQuery, tryParseNahInput, createBoundUriTracker, syncBoundUriTracker,
        verifyPaymentReceipt, verifyPorRootDetailed, verifyPorLeafProofDetailed,
        hasLeadingZeroBits, solveFaucetPowChallenge,
        buildQrSvgHtml, requestRawWithTimeout,
        ensureWordlistReady, isWordlistReady, matchBip39WordsByPrefix, getValidNextBip39Letters,
        validateMnemonic, generateRandomBip39Words, evaluatePasswordStrength, hasStoredVault,
        isEphemeralGeneratedSession, hasEphemeralStarterSession,
        createEphemeralTaprootSession, restoreEphemeralTaprootSession,
        revealEphemeralSessionWords, revealStoredVaultWords, persistEphemeralSessionWithPassword,
        isSessionUnlocked, isSessionReadyForBackgroundHandoff, refreshSessionTimeout,
        lockSessionRamKey, wipeStoredVaultAndSession, importAndEncryptTaprootWallet, unlockStoredTaprootWallet,
        buildSignedStationAuth
    });

    // Ephemeral Layer-1 internal handoff consumed and deleted immediately by nah-pay-core.js
    window.__NahPayL1 = Object.freeze({
        BUILD_ID, MAX_SAFE_MINER_FEE_SATS,
        isEvenHexStr, bytesToHex, hexToBytes, concatBytes,
        sha256, taggedHash,
        addressToP2trSpk, spkToP2trAddress,
        ensureNumsColdAddress, getNumsColdAddress,
        fetchJsonWithTimeout, fetchTextWithTimeout,
        signTaprootDigestsWithSession, runKeysSelfTest
    });
})();
