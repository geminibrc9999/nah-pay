// ============================================================================
// NAH-PAY-CORE.JS: ZERO-DEPENDENCY TAPROOT, V80 POR & SVG QR ENGINE (v1.0)
// Design Philosophy: Pure-nah Pricing • Zero-Keyboard • ~3ms Zero-String RAM
// Compatibility: Exact BIP-86 (bc1p) & BIP-340 parity with nahkahmotors.com
//                and byte-exact v80 protocol parity with nah-core v8.0.
// ============================================================================

(function () {
    "use strict";

    const webBtcApi = window.crypto;

    function assertWebSubtleReady() {
        if (!webBtcApi || !webBtcApi.subtle || typeof webBtcApi.getRandomValues !== "function") {
            throw new Error("Secure Context Required: Hardware Web Cryptography API is unavailable. Open nah pay over HTTPS.");
        }
    }

    // --- 1. SECP256K1 CONSTANTS & FAST JACOBIAN PROJECTIVE ARITHMETIC ---
    const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
    const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
    const GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
    const EXP_SQRT = (P + 1n) >> 2n;

    const OFFICIAL_BIP39_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";

    // NAH•SOVEREIGN•DIAMOND (946855:118) & v8.0 Protocol Constants
    const PROTOCOL_TAG_V = "v80";
    const NAH_RUNE_BLOCK = 946855n;
    const NAH_RUNE_TX = 118n;
    const MAX_NAH_SUPPLY = 85300000000000n;
    const MAX_SATS_SUPPLY = 2100000000000000n;
    const EXTERNAL_CARRIER_SATS = 546n;
    const MIN_BTC_CHANGE_SATS = 600n;
    const MAX_SAFE_MINER_FEE_SATS = 50000n;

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
    const MAX_UNLOCK_FAILURES = 5;
    const SESSION_IDLE_MS = 15 * 60 * 1000;
    const BACKGROUND_LOCK_MS = 3 * 60 * 1000;

    let isSigningBusy = false;
    let offlineWordlistReady = false;
    let ramUnlockFailures = 0;
    let ramLockoutUntil = 0;

    const TAG_PREFIX_CACHE = new Map();
    const VERIFIED_RECEIPT_CACHE = new Map();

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

    function pointMul(scalar, affinePt = [GX, GY]) {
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

    // --- 2. BYTE, HEX, INTEGER & SANITIZER UTILITIES ---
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

    function shortAddress(addr) {
        const s = String(addr || "").trim();
        if (s.length <= 20) return escapeHtml(s);
        return escapeHtml(s.slice(0, 8) + "..." + s.slice(-6));
    }

    function formatAddressHighlight(addr) {
        const clean = escapeHtml(String(addr || "").trim());
        if (clean.length < 14) return clean || "...";
        return `<span style="color:#e76f51; text-decoration:underline;">${clean.slice(0, 6)}</span>${clean.slice(6, -6)}<span style="color:#e76f51; text-decoration:underline;">${clean.slice(-6)}</span>`;
    }

    function parseStrictNahAmount(rawInput) {
        const cleaned = String(rawInput === null || rawInput === undefined ? "" : rawInput).replace(/[\s,_]/g, "");
        if (!/^\d+$/.test(cleaned) || cleaned.length > 14) return null;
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
        const b = typeof val === "bigint" ? val : BigInt(Math.max(0, Math.floor(Number(val) || 0)));
        const numStr = b.toLocaleString("en-US");
        if (!includeUnit) return numStr;
        return numStr + (b === 1n ? " nah" : " nahs");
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

    // --- 4. BECH32M P2TR (bc1p) CODEC, STATION URL & NAH: QR URI PARSER ---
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
        const hrpExp = [];
        for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) >> 5);
        hrpExp.push(0);
        for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) & 31);
        const modVal = bech32Polymod([...hrpExp, ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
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
        const hrpExp = [];
        for (let i = 0; i < expectedHrp.length; i++) hrpExp.push(expectedHrp.charCodeAt(i) >> 5);
        hrpExp.push(0);
        for (let i = 0; i < expectedHrp.length; i++) hrpExp.push(expectedHrp.charCodeAt(i) & 31);
        if (bech32Polymod([...hrpExp, ...words]) !== BECH32M_CONST) return null;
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

    function spkToP2trAddress(spkBytes) {
        if (spkBytes instanceof Uint8Array && spkBytes.length === 34 && spkBytes[0] === 0x51 && spkBytes[1] === 0x20) {
            try { return encodeBech32mP2tr(spkBytes.slice(2)); } catch (e) {}
        }
        return "";
    }

    function isLoopbackHostname(host) {
        const h = String(host || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
        return h === "localhost" || h === "127.0.0.1" || h === "::1";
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
        if (!host || (scheme !== "https" && scheme !== "http")) {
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
        if (cleanPath.endsWith("/station/v1")) cleanPath = cleanPath.slice(0, -11);
        const defPort = scheme === "https" ? "443" : "80";
        const portPart = (parsed.port && parsed.port !== defPort) ? `:${parsed.port}` : "";
        return `${scheme}://${host}${portPart}${cleanPath}`;
    }

    function normalizeOptionalStationUrl(rawUrl, allowLoopbackHttp = true) {
        const s = String(rawUrl || "").trim();
        return s ? normalizeStationUrl(s, allowLoopbackHttp) : "";
    }

    function encodeNahPaymentUri({ recipientAddress, amountNah = 0, stationUrl = "", memo = "", rail = "" }) {
        if (!isValidP2trAddress(recipientAddress)) {
            throw new Error("Recipient must be a valid bc1p Taproot address");
        }
        const cleanRecip = recipientAddress.trim().toLowerCase();
        const params = [];
        if (amountNah !== null && amountNah !== undefined && String(amountNah).trim() !== "" && String(amountNah) !== "0") {
            const amt = parseStrictNahAmount(amountNah);
            if (!amt) throw new Error("Enter a valid whole-number nah amount");
            params.push("amount=" + amt.toString());
        }
        if (stationUrl) {
            const normSt = normalizeStationUrl(stationUrl, true);
            params.push("station=" + encodeURIComponent(normSt));
        }
        if (rail) {
            params.push("rail=" + encodeURIComponent(String(rail).trim().toUpperCase()));
        }
        const cleanMemo = String(memo || "").trim().slice(0, 80);
        if (cleanMemo) {
            params.push("memo=" + encodeURIComponent(cleanMemo));
        }
        return "nah:" + cleanRecip + (params.length ? "?" + params.join("&") : "");
    }

    function decodeNahPaymentUri(rawInput, localStationUrl = "", allowLoopbackHttp = true) {
        const s = String(rawInput || "").trim();
        if (!s || s.length > 1024) throw new Error("QR code is empty or too long");

        // Also accept a plain bc1p Taproot address QR
        if (!s.toLowerCase().startsWith("nah:")) {
            const stripped = s.toLowerCase().startsWith("bitcoin:") ? s.slice(8).split("?")[0] : s;
            if (!isValidP2trAddress(stripped)) {
                throw new Error("QR code must be a nah: payment link or a bc1p Taproot address");
            }
            return {
                recipient_address: stripped.trim().toLowerCase(),
                amount_nah: 0,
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
        const decodedAddr = decodeURIComponent(addrPart).trim().toLowerCase();
        if (!isValidP2trAddress(decodedAddr)) {
            throw new Error("QR recipient must be a valid bc1p Taproot address");
        }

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
                if (!k || (!v && k !== "memo")) continue;
                if (!allowedKeys.has(k)) throw new Error(`Unsupported QR option '${k.slice(0, 16)}'`);
                if (Object.prototype.hasOwnProperty.call(q, k)) throw new Error(`Duplicate QR option '${k}'`);
                q[k] = v;
            }
        }

        let amtNum = 0;
        if (q.amount) {
            const amtBig = parseStrictNahAmount(q.amount);
            if (!amtBig) throw new Error("Invalid QR nah amount");
            amtNum = Number(amtBig);
        }
        const stUrl = q.station ? normalizeStationUrl(q.station, allowLoopbackHttp) : "";
        const locUrl = localStationUrl ? normalizeOptionalStationUrl(localStationUrl, allowLoopbackHttp) : "";
        return {
            recipient_address: decodedAddr,
            amount_nah: amtNum,
            station_url: stUrl,
            preferred_rail: String(q.rail || "").trim().toUpperCase().slice(0, 32),
            memo: String(q.memo || "").trim().slice(0, 80),
            is_local_station: Boolean(!stUrl || (locUrl && stUrl === locUrl))
        };
    }

    // --- 5. SHA-256 PINNED BIP-39 WORDLIST & ZERO-KEYBOARD TOUCH MATCHERS ---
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

    function sanitizeSeedPhrase(wordsOrPhrase) {
        const raw = Array.isArray(wordsOrPhrase) ? wordsOrPhrase.join(" ") : String(wordsOrPhrase || "");
        return raw.normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
    }

    async function validateMnemonic(wordsOrPhrase) {
        const words = await ensureWordlistReady();
        const list = sanitizeSeedPhrase(wordsOrPhrase);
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

    // --- 6. BIP-32 / BIP-86 TAPROOT DERIVATION & 600K-ROUND ENCRYPTED VAULT ---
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
            const [px, py] = pointMul(dTap);
            const dEven = (py & 1n) === 0n ? dTap : (N - dTap);
            const internalXOnly = bigIntTo32Bytes(px);
            const tweakBytes = await taggedHash("TapTweak", internalXOnly);
            const t = bytesToBigInt(tweakBytes);
            if (t >= N) throw new Error("Invalid TapTweak");
            const tweakedPt = pointAdd([px, (py & 1n) === 0n ? py : (P - py)], pointMul(t));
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
            return { valid: false, label: "Too Long (Max 128)", color: "#e76f51", hint: "Keep password within 128 characters." };
        }
        const edgeSpace = (s.length > 0 && s !== s.trim()) ? " (Note: starts/ends with a space)" : "";
        if (s.length < 8) {
            return { valid: false, label: "Too Short (Min 8 chars)", color: "#e76f51", hint: "Use at least 8 characters." + edgeSpace };
        }
        if (/^(.)\1+$/.test(s) || /^(01234567|12345678|123456789|87654321|password|qwertyui|bitcoin1)/i.test(s)) {
            return { valid: false, label: "Too Common", color: "#e76f51", hint: "Avoid simple sequences or repeated characters." + edgeSpace };
        }
        let variety = 0;
        if (/[a-z]/.test(s)) variety++;
        if (/[A-Z]/.test(s)) variety++;
        if (/[0-9]/.test(s)) variety++;
        if (/[^a-zA-Z0-9]/.test(s)) variety++;
        if (s.length >= 12 && variety >= 3) {
            return { valid: true, label: "Strong Password", color: "#2a9d8f", hint: "600,000-round PBKDF2-SHA256 + AES-256-GCM." + edgeSpace };
        }
        return { valid: true, label: "Valid Password", color: "#f4a261", hint: "Tip: 12+ mixed characters is even stronger." + edgeSpace };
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
        if (SESSION_TIMER) { clearTimeout(SESSION_TIMER); SESSION_TIMER = null; }
    }

    function wipeStoredVaultAndSession() {
        lockSessionRamKey();
        setGuardState(0, 0);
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

    async function importAndEncryptTaprootWallet(wordsOrPhrase, password, persistToStorage = true) {
        assertWebSubtleReady();
        if (isSigningBusy) throw new Error("Encryption in progress — wait a moment");
        const words = sanitizeSeedPhrase(wordsOrPhrase);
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
            plainBytes = utf8Bytes(words.join(" "));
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
            if (persistToStorage) {
                try {
                    const serialized = JSON.stringify(vaultObj);
                    localStorage.setItem(VAULT_STORAGE_KEY, serialized);
                    persisted = localStorage.getItem(VAULT_STORAGE_KEY) === serialized;
                } catch (e) {
                    persisted = false;
                }
            } else {
                try { localStorage.removeItem(VAULT_STORAGE_KEY); } catch (e) {}
            }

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
    }

    async function unlockStoredTaprootWallet(password) {
        assertWebSubtleReady();
        if (isSigningBusy) throw new Error("Unlock in progress — wait a moment");
        const raw = localStorage.getItem(VAULT_STORAGE_KEY);
        if (!raw) throw new Error("No saved Pocket wallet found on this browser");
        let vaultObj;
        try { vaultObj = JSON.parse(raw); } catch (e) {
            localStorage.removeItem(VAULT_STORAGE_KEY);
            throw new Error("Saved vault data was corrupted and reset — re-import your spending words");
        }
        if (!isValidVaultObject(vaultObj)) {
            localStorage.removeItem(VAULT_STORAGE_KEY);
            throw new Error("Invalid saved vault format — re-import your spending words");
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
                const wipeErr = new Error("5 failed password tries reached — saved Pocket vault has been wiped. Re-import your 12 spending words.");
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

    // --- 7. BIP-340 SCHNORR SIGN / VERIFY & ~3MS ZERO-STRING BATCH SIGNING ---
    async function signSchnorrBip340(msg32, priv32) {
        assertWebSubtleReady();
        if (!(msg32 instanceof Uint8Array) || msg32.length !== 32) throw new Error("Schnorr digest must be 32 bytes");
        const d0 = bytesToBigInt(priv32);
        if (d0 <= 0n || d0 >= N) throw new Error("Invalid Schnorr private key");
        const [px, py] = pointMul(d0);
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
        const [rx, ry] = pointMul(k0);
        const evenRy = (ry & 1n) === 0n ? ry : (P - ry);
        const k = (ry & 1n) === 0n ? k0 : (N - k0);
        const rBytes = bigIntTo32Bytes(rx);
        const eHash = await taggedHash("BIP0340/challenge", rBytes, pBytes, msg32);
        const e = mod(bytesToBigInt(eHash), N);
        const s = mod(k + e * d, N);

        const lhs = pointMul(s);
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
        const rPt = pointAdd(pointMul(s), pointMul(e, [pPt[0], P - pPt[1]]));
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

    // --- 8. V80 STATION AUTH, RECEIPT VERIFIER & 256-BIT SPARSE MERKLE-SUM POR ---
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
            const cacheKey = `${effPkHex}|${rcpt.transfer_id.toLowerCase()}|${rcpt.receipt_sig_hex.toLowerCase()}|${rcpt.amount_nah}|${rcpt.operator_fee_nah || 0}|${rcpt.station_fee_sats || 0}`;
            if (VERIFIED_RECEIPT_CACHE.has(cacheKey)) return VERIFIED_RECEIPT_CACHE.get(cacheKey);

            const sAddr = String(rcpt.sender_address || "").trim().toLowerCase();
            const rAddr = String(rcpt.recipient_address || "").trim().toLowerCase();
            if (!isValidP2trAddress(sAddr) || !isValidP2trAddress(rAddr)) return false;

            const amt = parseNonNegBigInt(rcpt.amount_nah, MAX_NAH_SUPPLY);
            const opFee = parseNonNegBigInt(rcpt.operator_fee_nah ?? 0, MAX_NAH_SUPPLY);
            const stSats = parseNonNegBigInt(rcpt.station_fee_sats ?? 0, 500000n);
            const ts = parseNonNegBigInt(rcpt.created_at, 10000000000n);
            const rail = String(rcpt.rail || "").trim().toUpperCase();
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

    async function verifyPorRootEnvelope(porObj, stationPubkeyHex, vaultAddress, stationPublicUrl = "", nowUnixSec = null) {
        try {
            if (!porObj || typeof porObj !== "object") return { ok: false, reason: "Missing reserve proof" };
            const stPk32 = hexToBytes(stationPubkeyHex || porObj.station_pubkey_hex, 32);
            const cleanV = String(vaultAddress || porObj.vault_address || "").trim().toLowerCase();
            const vPk32 = decodeP2trAddress(cleanV);
            if (!vPk32) return { ok: false, reason: "Invalid Vault bc1p address" };

            const rHex = String(porObj.por_root_hex || "").trim().toLowerCase();
            if (!isHexStr(rHex, 64)) return { ok: false, reason: "Invalid PoR root hash" };

            const totLiab = parseNonNegBigInt(porObj.por_total_liabilities_nah, MAX_NAH_SUPPLY);
            const leafCnt = parseNonNegBigInt(porObj.por_leaf_count, 50000000n);
            const rTs = parseNonNegBigInt(porObj.por_root_ts, 10000000000n);
            if (totLiab === null || leafCnt === null || !rTs) return { ok: false, reason: "Invalid PoR bounds" };

            const curTs = BigInt(nowUnixSec !== null ? Math.floor(Number(nowUnixSec)) : Math.floor(Date.now() / 1000));
            if (rTs < (curTs - 900n) || rTs > (curTs + 300n)) {
                return { ok: false, reason: "Station reserve proof timestamp is stale" };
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
            const bindMsg = formatProtocolTranscript("vault_bind", normPubUrl, bytesToHex(stPk32), cleanV, rHex, rTs.toString());
            const bindDigest = await taggedHash(VAULT_BIND_DOMAIN_TAG, utf8Bytes(bindMsg));
            if (!isHexStr(porObj.vault_bind_sig_hex, 128) || !(await verifySchnorrBip340(bindDigest, vPk32, hexToBytes(porObj.vault_bind_sig_hex, 64)))) {
                return { ok: false, reason: "Vault L1 ownership signature check failed" };
            }

            return {
                ok: true,
                reason: "Verified",
                rootHex: rHex,
                totalLiabilitiesNah: totLiab,
                leafCount: Number(leafCnt),
                rootTs: Number(rTs)
            };
        } catch (e) {
            return { ok: false, reason: e.message || "PoR verification error" };
        }
    }

    async function verifyPorMerkleSumProof(proof, userAddress, stationPubkeyHex, vaultAddress, expectedLiabilityNah = null, stationPublicUrl = "", nowUnixSec = null) {
        try {
            if (!proof || typeof proof !== "object") return { ok: false, reason: "Missing Merkle-Sum proof" };
            const cleanA = String(userAddress || "").trim().toLowerCase();
            if (!isValidP2trAddress(cleanA)) return { ok: false, reason: "Invalid Pocket bc1p address" };
            if (proof.address && String(proof.address).trim().toLowerCase() !== cleanA) {
                return { ok: false, reason: "Proof address mismatch" };
            }

            const rootCheck = await verifyPorRootEnvelope(proof, stationPubkeyHex, vaultAddress, stationPublicUrl, nowUnixSec);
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
                return { ok: okEmpty, reason: okEmpty ? "Verified (0 active Pockets)" : "Non-empty proof on empty root", liabilityNah: 0n, totalLiabilitiesNah: 0n, leafCount: 0, porSeq: Number(proof.por_seq || 1) };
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
                reason: ok ? "1-for-1 Sparse Merkle-Sum Proof Verified" : "Merkle root or liability sum mismatch",
                liabilityNah: liab,
                totalLiabilitiesNah: totLiab,
                leafCount: leafCnt,
                porSeq: Number(proof.por_seq || 1)
            };
        } catch (e) {
            return { ok: false, reason: e.message || "Merkle proof verification error" };
        }
    }

    // --- 9. SEGWIT V2 WIRE CODEC, RUNESTONE (0x6a5d), L1 DEPOSITS & WITHDRAWAL GUARD ---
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

    function readVarInt(buf, pos) {
        if (pos >= buf.length) throw new Error("Truncated transaction varint");
        const b0 = buf[pos];
        if (b0 < 0xfd) return [b0, pos + 1];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (b0 === 0xfd) {
            if (pos + 3 > buf.length) throw new Error("Truncated 16-bit varint");
            return [dv.getUint16(pos + 1, true), pos + 3];
        }
        if (b0 === 0xfe) {
            if (pos + 5 > buf.length) throw new Error("Truncated 32-bit varint");
            return [dv.getUint32(pos + 1, true), pos + 5];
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
                n |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) {
                    vals.push(n);
                    break;
                }
                shift += 7n;
            }
        }
        return vals;
    }

    function encodeNahRunestoneSpk(edicts, totalOutputs) {
        const chunks = [encodeLeb128(0n)];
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
        const chunks = [];
        while (pos < spk.length) {
            const op = spk[pos++];
            let len = 0;
            if (op <= 75) {
                len = op;
            } else if (op === 0x4c && pos < spk.length) {
                len = spk[pos++];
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
        if (buf.length < 10) throw new Error("Truncated unsigned transaction");
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const version = dv.getInt32(0, true);
        let pos = 4;
        if (buf[pos] === 0x00) throw new Error("Expected unsigned base transaction without witness");
        const [inCnt, p1] = readVarInt(buf, pos);
        pos = p1;
        if (inCnt < 1) throw new Error("Empty transaction inputs");
        const inputs = [];
        for (let i = 0; i < inCnt; i++) {
            if (pos + 36 > buf.length) throw new Error("Truncated input outpoint");
            const txid = bytesToHex(new Uint8Array(buf.slice(pos, pos + 32)).reverse());
            const vout = dv.getUint32(pos + 32, true);
            pos += 36;
            const [sLen, p2] = readVarInt(buf, pos);
            pos = p2;
            if (sLen !== 0 || pos + 4 > buf.length) throw new Error("Unexpected scriptSig in Taproot transaction");
            const seq = dv.getUint32(pos, true);
            pos += 4;
            inputs.push({ txid, vout, outpoint: `${txid}:${vout}`, sequence: seq });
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
        const shaPrevouts = await sha256(concatBytes(...inputs.map(i => concatBytes(hexToBytes(i.txid, 32).reverse(), writeU32LE(i.vout)))));
        const shaAmounts = await sha256(concatBytes(...inputs.map(i => writeU64LE(i.value))));
        const shaSpks = await sha256(concatBytes(...inputs.map(i => concatBytes(encodeVarInt(i.scriptPubKey.length), i.scriptPubKey))));
        const shaSeqs = await sha256(concatBytes(...inputs.map(i => writeU32LE(i.sequence ?? 0xfffffffd))));
        const shaOuts = await sha256(concatBytes(...outputs.map(o => concatBytes(writeU64LE(o.value), encodeVarInt(o.scriptPubKey.length), o.scriptPubKey))));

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
        let txid = c.txid;
        let vout = c.vout;
        if ((!txid || vout === undefined) && typeof c.outpoint === "string" && c.outpoint.includes(":")) {
            const parts = c.outpoint.split(":");
            txid = parts[0];
            vout = Number(parts[1]);
        }
        const cleanTx = String(txid || "").trim().toLowerCase();
        const vo = Number(vout);
        if (!isHexStr(cleanTx, 64) || !Number.isInteger(vo) || vo < 0) return null;
        const sats = BigInt(Math.max(0, Math.floor(Number(c.sats_value ?? c.value ?? 0))));
        const nah = BigInt(Math.max(0, Math.floor(Number(c.nah_amount ?? c.nah ?? 0))));
        return { txid: cleanTx, vout: vo, outpoint: `${cleanTx}:${vo}`, sats, nah };
    }

    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins = [], btcFeeCoins = [], feerateSatVb = 1.5 }) {
        const userSpk = p2trAddressToSpk(userAddress);
        const vaultSpk = p2trAddressToSpk(vaultAddress);
        const wantNah = parseStrictNahAmount(amountNah);
        if (!wantNah) throw new Error("Enter a valid whole-number nah deposit amount");

        const rate = Math.min(500, Math.max(0.1, Number(feerateSatVb) || 1.5));
        const cleanNahPool = nahCoins.map(normalizeCoinItem).filter(c => c && c.nah > 0n && c.sats >= 330n);
        if (!cleanNahPool.length) {
            return { ok: false, reason: "No confirmed nah coins (3+ confirmations) found on your L1 address." };
        }

        const singles = cleanNahPool.filter(c => c.nah >= wantNah).sort((a, b) => (a.nah < b.nah ? -1 : (a.nah > b.nah ? 1 : Number(b.sats - a.sats))));
        let pickedNah = [];
        let sumNah = 0n;
        if (singles.length > 0) {
            pickedNah = [singles[0]];
            sumNah = singles[0].nah;
        } else {
            const desc = cleanNahPool.slice().sort((a, b) => (b.nah > a.nah ? 1 : (b.nah < a.nah ? -1 : Number(b.sats - a.sats))));
            for (const c of desc) {
                if (pickedNah.length >= 12) break;
                pickedNah.push(c);
                sumNah += c.nah;
                if (sumNah >= wantNah) break;
            }
        }
        if (sumNah < wantNah) {
            return { ok: false, reason: `Insufficient confirmed L1 nah (${formatNahInt(sumNah)} available).` };
        }

        const changeNah = sumNah - wantNah;
        const edicts = [{ amount: wantNah, outputIndex: 1 }];
        if (changeNah > 0n) edicts.push({ amount: changeNah, outputIndex: 2 });

        const rsSpk = encodeNahRunestoneSpk(edicts, 1 + edicts.length);
        const baseOutsNoChg = [
            { value: 0n, scriptPubKey: rsSpk },
            { value: EXTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }
        ];
        if (changeNah > 0n) {
            baseOutsNoChg.push({ value: EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        }
        const baseOutsWithChg = [...baseOutsNoChg, { value: MIN_BTC_CHANGE_SATS, scriptPubKey: userSpk }];

        const usedOps = new Set(pickedNah.map(c => c.outpoint));
        const feePool = btcFeeCoins
            .map(normalizeCoinItem)
            .filter(c => c && c.nah === 0n && c.sats >= 600n && !usedOps.has(c.outpoint));

        const nahInSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n);
        const reqCarrierSats = EXTERNAL_CARRIER_SATS * BigInt(edicts.length);
        const feeAt = (nIn, outs) => BigInt(Math.ceil(estimateTaprootVsize(nIn, outs) * rate));

        let pickedSats = [];
        let totInSats = nahInSats;
        const baseIn = pickedNah.length;

        if (!(totInSats >= reqCarrierSats + feeAt(baseIn, baseOutsWithChg) + MIN_BTC_CHANGE_SATS)) {
            const asc = feePool.slice().sort((a, b) => Number(a.sats - b.sats));
            let matchedSingle = null;
            for (const sc of asc) {
                if (totInSats + sc.sats >= reqCarrierSats + feeAt(baseIn + 1, baseOutsWithChg) + MIN_BTC_CHANGE_SATS) {
                    matchedSingle = sc;
                    break;
                }
            }
            if (matchedSingle) {
                pickedSats = [matchedSingle];
                totInSats += matchedSingle.sats;
            } else if (!(totInSats >= reqCarrierSats + feeAt(baseIn, baseOutsNoChg))) {
                const descS = feePool.slice().sort((a, b) => Number(b.sats - a.sats));
                for (const sc of descS) {
                    if (pickedSats.length >= 4) break;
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
            const outs = [...baseOutsNoChg, { value: remChg, scriptPubKey: userSpk }];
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
            reason: `Need ~${Math.max(1000, shortfall).toLocaleString("en-US")} confirmed plain Bitcoin fee sats on your L1 address to pay the deposit miner fee.`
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

        const serIns = inputs.map(i => concatBytes(hexToBytes(i.txid, 32).reverse(), writeU32LE(i.vout), new Uint8Array([0x00]), writeU32LE(i.sequence)));
        const serOuts = plan.outputs.map(o => concatBytes(writeU64LE(o.value), encodeVarInt(o.scriptPubKey.length), o.scriptPubKey));
        const serWits = sigs.map(s => concatBytes(new Uint8Array([0x01, s.length]), s));

        const baseRaw = concatBytes(writeU32LE(2), encodeVarInt(serIns.length), ...serIns, encodeVarInt(serOuts.length), ...serOuts, writeU32LE(0));
        const fullRaw = concatBytes(writeU32LE(2), new Uint8Array([0x00, 0x01]), encodeVarInt(serIns.length), ...serIns, encodeVarInt(serOuts.length), ...serOuts, ...serWits, writeU32LE(0));

        const txid = bytesToHex(new Uint8Array(await sha256d(baseRaw)).reverse());
        const vsize = Math.ceil((baseRaw.length * 3 + fullRaw.length) / 4);

        return {
            txid,
            vout: 1,
            amountNah: Number(plan.wantNah),
            changeNah: Number(plan.changeNah),
            feeSats: plan.feeSats,
            vsize,
            rawHex: bytesToHex(fullRaw),
            spentOutpoints: inputs.map(i => i.outpoint)
        };
    }

    function selectFeeCoinsForWithdrawal({ recommendedFeeSats, stationFeeSats = 330, btcFeeCoins = [], feerateSatVb = 1.5 }) {
        const pool = btcFeeCoins
            .map(normalizeCoinItem)
            .filter(c => c && c.nah === 0n && c.sats >= 1000n);
        if (!pool.length) return { ok: false, reason: "No confirmed plain Bitcoin fee coins (1,000+ sats, 3+ confirmations) found." };

        const baseMinerFee = BigInt(Math.max(30, Math.ceil(Number(recommendedFeeSats) || 250)));
        const stFee = BigInt(Math.max(0, Math.floor(Number(stationFeeSats) || 0)));
        const extraInFee = BigInt(Math.ceil(58 * Math.max(0.1, Number(feerateSatVb) || 1.5)));

        const asc = pool.slice().sort((a, b) => Number(a.sats - b.sats));
        const req1 = EXTERNAL_CARRIER_SATS + stFee + baseMinerFee;
        for (const c of asc) {
            if (c.sats >= req1 + EXTERNAL_CARRIER_SATS) {
                return { ok: true, selected: [c], feeSats: Number(baseMinerFee) };
            }
        }
        for (const c of asc) {
            if (c.sats >= req1) {
                return { ok: true, selected: [c], feeSats: Number(baseMinerFee) };
            }
        }

        const desc = pool.slice().sort((a, b) => Number(b.sats - a.sats));
        const picked = [];
        let sumSats = 0n;
        for (const c of desc) {
            if (picked.length >= 4) break;
            picked.push(c);
            sumSats += c.sats;
            const effMiner = baseMinerFee + BigInt(picked.length - 1) * extraInFee;
            if (sumSats >= EXTERNAL_CARRIER_SATS + stFee + effMiner) {
                return { ok: true, selected: picked, feeSats: Number(effMiner) };
            }
        }
        return { ok: false, reason: "Confirmed Bitcoin fee coins do not have enough sats to cover the L1 withdrawal fee." };
    }

    async function verifyAndSignPreparedWithdrawal({ prepResp, userAddress, recipientAddress, amountNah, selectedFeeCoins }) {
        if (!prepResp || typeof prepResp !== "object") throw new Error("Missing prepared withdrawal response");
        const shUser = prepResp.sighashes_user;
        if (!Array.isArray(shUser) || shUser.length !== selectedFeeCoins.length || !shUser.length) {
            throw new Error("Prepared withdrawal signature count does not match selected fee coins");
        }

        const parsed = parseUnsignedBaseTx(prepResp.unsigned_hex);
        const calcTxid = bytesToHex(new Uint8Array(await sha256d(parsed.rawBytes)).reverse());
        if (calcTxid !== String(prepResp.txid || "").trim().toLowerCase()) {
            throw new Error("Prepared withdrawal txid mismatch");
        }

        const uCnt = selectedFeeCoins.length;
        if (parsed.inputs.length <= uCnt) throw new Error("Prepared withdrawal missing Station Vault inputs");
        const vaultPart = parsed.inputs.slice(0, parsed.inputs.length - uCnt);
        const userPart = parsed.inputs.slice(parsed.inputs.length - uCnt);
        const selOps = selectedFeeCoins.map(c => c.outpoint);
        const selSet = new Set(selOps);

        if (vaultPart.some(inp => selSet.has(inp.outpoint))) {
            throw new Error("Prepared withdrawal duplicated user input in Vault slot");
        }
        for (let i = 0; i < uCnt; i++) {
            if (userPart[i].outpoint !== selOps[i]) {
                throw new Error("Prepared withdrawal input order does not match selected fee coins");
            }
        }

        if (parsed.outputs.length < 2) throw new Error("Prepared withdrawal outputs incomplete");
        const recipSpkHex = bytesToHex(p2trAddressToSpk(recipientAddress || userAddress));
        if (bytesToHex(parsed.outputs[1].scriptPubKey) !== recipSpkHex || parsed.outputs[1].value < EXTERNAL_CARRIER_SATS) {
            throw new Error("Prepared withdrawal output #1 does not pay the expected recipient address");
        }

        const rsPayload = extractRunestonePushdata(parsed.outputs[0].scriptPubKey);
        const rsInts = rsPayload ? decodeLeb128List(rsPayload) : null;
        if (!rsInts || rsInts.length < 5 || rsInts[0] !== 0n || rsInts[1] !== NAH_RUNE_BLOCK || rsInts[2] !== NAH_RUNE_TX || rsInts[3] !== BigInt(amountNah) || rsInts[4] !== 1n) {
            throw new Error("Prepared withdrawal Runestone does not allocate exact nah to recipient");
        }

        const totUserIn = selectedFeeCoins.reduce((acc, c) => acc + BigInt(c.sats), 0n);
        const stFee = BigInt(prepResp.station_fee_sats || 0);
        const paidFee = BigInt(prepResp.user_paid_fee_sats || 0);
        if (paidFee > MAX_SAFE_MINER_FEE_SATS) throw new Error("Withdrawal miner fee exceeds 50,000-sat safety cap");
        const expChange = totUserIn - EXTERNAL_CARRIER_SATS - stFee - paidFee;
        if (expChange < 0n) throw new Error("Prepared withdrawal overdraws selected Bitcoin fee coins");
        if (expChange >= EXTERNAL_CARRIER_SATS) {
            const lastOut = parsed.outputs[parsed.outputs.length - 1];
            const userSpkHex = bytesToHex(p2trAddressToSpk(userAddress));
            if (bytesToHex(lastOut.scriptPubKey) !== userSpkHex || lastOut.value < expChange) {
                throw new Error("Prepared withdrawal missing expected Bitcoin fee change output");
            }
        }

        const digestBytes = shUser.map(h => hexToBytes(h, 32));
        const sigs = await signTaprootDigestsBatch(digestBytes, userAddress);
        return {
            withdrawal_id: String(prepResp.withdrawal_id),
            txid: calcTxid,
            user_sat_sigs_hex: sigs.map(bytesToHex)
        };
    }

    // --- 10. ZERO-DEPENDENCY ISO/IEC 18004 SVG QR CODE GENERATOR (V1..V14, LEVEL L) ---
    // [totalCw, ecCwPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw]
    const QR_V_SPECS_L = [
        null,
        [26, 7, 1, 19, 0, 0],
        [44, 10, 1, 34, 0, 0],
        [70, 15, 1, 55, 0, 0],
        [100, 20, 1, 80, 0, 0],
        [134, 26, 1, 108, 0, 0],
        [172, 18, 2, 68, 0, 0],
        [196, 20, 2, 78, 0, 0],
        [242, 24, 2, 97, 0, 0],
        [292, 30, 2, 116, 0, 0],
        [346, 18, 2, 68, 2, 69],
        [404, 20, 4, 81, 0, 0],
        [466, 24, 2, 92, 2, 93],
        [532, 26, 4, 107, 0, 0],
        [581, 30, 3, 115, 1, 116]
    ];

    const QR_ALIGN_POS = [
        null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
        [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
        [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66]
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

    function qrPenaltyScore(grid, size) {
        let score = 0;
        for (let r = 0; r < size; r++) {
            let runColor = grid[r][0], runLen = 1;
            for (let c = 1; c < size; c++) {
                if (grid[r][c] === runColor) {
                    runLen++;
                    if (runLen === 5) score += 3;
                    else if (runLen > 5) score += 1;
                } else {
                    runColor = grid[r][c];
                    runLen = 1;
                }
            }
        }
        for (let c = 0; c < size; c++) {
            let runColor = grid[0][c], runLen = 1;
            for (let r = 1; r < size; r++) {
                if (grid[r][c] === runColor) {
                    runLen++;
                    if (runLen === 5) score += 3;
                    else if (runLen > 5) score += 1;
                } else {
                    runColor = grid[r][c];
                    runLen = 1;
                }
            }
        }
        let dark = 0;
        for (let r = 0; r < size - 1; r++) {
            for (let c = 0; c < size - 1; c++) {
                const v = grid[r][c];
                if (v) dark++;
                if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
            }
        }
        const total = size * size;
        const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        if (k > 0) score += k * 10;
        return score;
    }

    function writeQrFormatBits(grid, isFunc, size, mask) {
        const d = (0b01 << 3) | mask; // Level L = 01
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
        const payload = utf8Bytes(String(text || ""));
        let ver = 0;
        for (let v = 1; v < QR_V_SPECS_L.length; v++) {
            const sp = QR_V_SPECS_L[v];
            const dataCap = sp[2] * sp[3] + sp[4] * sp[5];
            const hdrBits = 4 + (v <= 9 ? 8 : 16);
            if (hdrBits + payload.length * 8 <= dataCap * 8) {
                ver = v;
                break;
            }
        }
        if (!ver) throw new Error("QR payload exceeds maximum length");

        const [totalCw, ecLen, g1Cnt, g1Data, g2Cnt, g2Data] = QR_V_SPECS_L[ver];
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

    function generateQrSvg(text, quietModules = 3) {
        const { size, grid } = encodeQrMatrix(text);
        const q = Math.max(2, Math.floor(Number(quietModules) || 3));
        const view = size + q * 2;
        const paths = [];
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (grid[r][c]) paths.push(`M${c + q},${r + q}h1v1h-1z`);
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges" role="img" aria-label="nah payment QR"><rect width="100%" height="100%" fill="#ffffff"/><path d="${paths.join("")}" fill="#0b4594"/></svg>`;
    }

    // --- 11. STARTUP MATHEMATICAL VECTOR SELF-TEST ---
    let selfTestPassed = false;

    async function runSelfTest() {
        if (selfTestPassed) return true;
        assertWebSubtleReady();

        const vecBytes = utf8Bytes("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
        const mat = await deriveTweakedTaprootMaterial(vecBytes, true);
        try {
            if (mat.address !== "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr") {
                throw new Error("BIP-86 Taproot vector check failed");
            }
            const msg32 = await sha256(utf8Bytes("nah_pay_v80_selftest"));
            const sig64 = await signSchnorrBip340(msg32, mat.tweakedPriv32);
            if (!(await verifySchnorrBip340(msg32, mat.outputKey32, sig64))) {
                throw new Error("BIP-340 Schnorr verify self-test failed");
            }
            const badMsg = new Uint8Array(msg32);
            badMsg[0] ^= 0xff;
            if (await verifySchnorrBip340(badMsg, mat.outputKey32, sig64)) {
                throw new Error("BIP-340 Schnorr negative self-test failed");
            }
            const qr = encodeQrMatrix("nah:" + mat.address + "?amount=100");
            if (!qr || qr.size < 21) throw new Error("QR matrix self-test failed");
        } finally {
            zeroize(vecBytes, mat.tweakedPriv32);
        }
        selfTestPassed = true;
        return true;
    }

    runSelfTest().catch(err => console.error("NahPayCore self-test notice:", err));
    ensureWordlistReady().catch(() => {});

    const api = {
        escapeHtml,
        shortAddress,
        formatAddressHighlight,
        parseStrictNahAmount,
        formatNahInt,
        isValidP2trAddress,
        decodeP2trAddress,
        p2trAddressToSpk,
        spkToP2trAddress,
        normalizeStationUrl,
        normalizeOptionalStationUrl,
        encodeNahPaymentUri,
        decodeNahPaymentUri,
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
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        generateQrSvg,
        runSelfTest
    };

    Object.freeze(api);
    window.NahPayCore = api;
})();
