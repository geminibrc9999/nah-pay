// ============================================================================
// NAH-PAY-CORE.JS (v4.2): LAYER 1B — RUNESTONES, POR, L1 VERIFIERS & QR SVG
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict 1-Way DAG
// Load Order: keys (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    function K() {
        if (!window.NahPayKeys) {
            throw new Error("Keys module (nah-pay-keys.js) has not finished loading — refresh the page.");
        }
        return window.NahPayKeys;
    }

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

    const TX_CACHE_TTL_MS = 20000;
    const ADDR_CACHE_TTL_MS = 8000;
    const STATUS_CACHE_TTL_MS = 5000;
    const TIP_CACHE_TTL_MS = 6000;
    const TX_CACHE_MAX = 512;

    const MEMPOOL_TX_CACHE = new Map();
    const MEMPOOL_HEX_CACHE = new Map();
    const MEMPOOL_STATUS_CACHE = new Map();
    const MEMPOOL_OUTSPEND_CACHE = new Map();
    const NAH_TX_CACHE = new Map();
    const NAH_ADDR_CACHE = new Map();
    const POR_SEQ_TRACKER = new Map();

    let cachedMempoolTip = { value: 0, fetchedAt: 0 };
    let cachedNahIndexerTip = { value: 0, fetchedAt: 0 };
    let emptyPorSubtreePromise = null;
    let spentSessionOutpoints = new Set();

    // --- 1. BOUNDED CACHES, NETWORK HELPERS & SPENT-OUTPOINT TRACKING ---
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
        if (map.has(key)) map.delete(key);
        map.set(key, { val, at: Date.now() });
        while (map.size > maxEntries) {
            map.delete(map.keys().next().value);
        }
    }

    function normalizeExplorerAddress(addr) {
        const s = String(addr ?? "").trim();
        return /^(?:bc1|tb1|bcrt1)/i.test(s) ? s.toLowerCase() : s;
    }

    function markSessionOutpointsSpent(outpoints) {
        for (const op of (outpoints || [])) {
            const clean = String(op ?? "").trim().toLowerCase();
            if (/^[0-9a-f]{64}:\d+$/.test(clean)) spentSessionOutpoints.add(clean);
        }
    }

    function clearSessionOutpointsSpent() {
        spentSessionOutpoints = new Set();
    }

    function isSessionOutpointSpent(op) {
        return spentSessionOutpoints.has(String(op ?? "").trim().toLowerCase());
    }

    function encodeMarkdownSafeNahUri(opts) {
        return K().encodeNahPaymentUri(opts)
            .replace(/\(/g, "%28")
            .replace(/\)/g, "%29");
    }

    async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 10000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(url, { ...opts, signal: ctrl.signal });
            if (!res.ok) {
                const err = new Error(`HTTP ${res.status}`);
                err.status = res.status;
                throw err;
            }
            return await res.json();
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchTextWithTimeout(url, opts = {}, timeoutMs = 10000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(url, { ...opts, signal: ctrl.signal });
            if (!res.ok) {
                const err = new Error(`HTTP ${res.status}`);
                err.status = res.status;
                throw err;
            }
            return await res.text();
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchMempoolTipHeight(force = false) {
        const keys = K();
        if (!force && cachedMempoolTip.value > 0 && (Date.now() - cachedMempoolTip.fetchedAt) < TIP_CACHE_TTL_MS) {
            return cachedMempoolTip.value;
        }
        const txt = (await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/blocks/tip/height`, {}, 10000)).trim();
        const h = Number(txt);
        if (!Number.isSafeInteger(h) || h < Number(keys.NAH_RUNE_BLOCK)) {
            throw new Error("Bitcoin timechain tip height unavailable.");
        }
        cachedMempoolTip = { value: h, fetchedAt: Date.now() };
        return h;
    }

    async function fetchNahIndexerTipHeight(force = false) {
        const keys = K();
        if (!force && cachedNahIndexerTip.value > 0 && (Date.now() - cachedNahIndexerTip.fetchedAt) < TIP_CACHE_TTL_MS) {
            return cachedNahIndexerTip.value;
        }
        const data = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/status`, {}, 10000);
        const h = Math.floor(Number(
            (data && (data.synced_block || data.block_height || data.height || data.tip_height || data.synced_height)) || 0
        ));
        if (!Number.isSafeInteger(h) || h < Number(keys.NAH_RUNE_BLOCK)) {
            throw new Error("nah-core indexer tip height unavailable.");
        }
        cachedNahIndexerTip = { value: h, fetchedAt: Date.now() };
        return h;
    }

    function extractEffectiveNahSyncedTip(nahData, fallbackStatusTip = 0) {
        const minBlock = Number(K().NAH_RUNE_BLOCK);
        const direct = Math.floor(Number(
            (nahData && (nahData.synced_block || nahData.block_height || nahData.height || nahData.tip_height || nahData.synced_height)) ||
            fallbackStatusTip || 0
        ));
        if (Number.isSafeInteger(direct) && direct >= minBlock) {
            if (direct > cachedNahIndexerTip.value) {
                cachedNahIndexerTip = { value: direct, fetchedAt: Date.now() };
            }
            return direct;
        }
        if (nahData && Array.isArray(nahData.history)) {
            let maxHist = 0;
            for (const item of nahData.history) {
                const hh = Math.floor(Number((item && item.height) || 0));
                if (hh > maxHist) maxHist = hh;
            }
            if (Number.isSafeInteger(maxHist) && maxHist >= minBlock) return maxHist;
        }
        return 0;
    }

    async function fetchMempoolTx(txid) {
        const clean = String(txid ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(clean)) return null;
        const cached = readTimedCache(MEMPOOL_TX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const data = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}`, {}, 9000);
            if (data && typeof data === "object") {
                writeTimedCache(MEMPOOL_TX_CACHE, clean, data);
                return data;
            }
        } catch (e) {}
        return null;
    }

    async function fetchMempoolTxHex(txid) {
        const keys = K();
        const clean = String(txid ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(clean)) return "";
        const cached = readTimedCache(MEMPOOL_HEX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const hex = (await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/hex`, {}, 9000)).trim().toLowerCase();
            if (keys.isEvenHexStr(hex)) {
                writeTimedCache(MEMPOOL_HEX_CACHE, clean, hex);
                return hex;
            }
        } catch (e) {}
        return "";
    }

    async function fetchMempoolTxStatus(txid) {
        const clean = String(txid ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(clean)) return null;
        const cached = readTimedCache(MEMPOOL_STATUS_CACHE, clean, STATUS_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const st = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/status`, {}, 8000);
            if (st && typeof st === "object") {
                writeTimedCache(MEMPOOL_STATUS_CACHE, clean, st);
                return st;
            }
        } catch (e) {}
        return null;
    }

    async function fetchMempoolOutspend(txid, vout) {
        const clean = String(txid ?? "").trim().toLowerCase();
        const vo = Number(vout);
        if (!/^[0-9a-f]{64}$/.test(clean) || !Number.isInteger(vo) || vo < 0) return null;
        const key = `${clean}:${vo}`;
        const cached = readTimedCache(MEMPOOL_OUTSPEND_CACHE, key, STATUS_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const sp = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/outspend/${vo}`, {}, 8000);
            if (sp && typeof sp === "object" && typeof sp.spent === "boolean") {
                writeTimedCache(MEMPOOL_OUTSPEND_CACHE, key, sp);
                return sp;
            }
        } catch (e) {}
        return null;
    }

    async function fetchNahIndexerTx(txid) {
        const clean = String(txid ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(clean)) return null;
        const cached = readTimedCache(NAH_TX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const data = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/tx/${clean}`, {}, 8500);
            if (data && typeof data === "object" && !data.error) {
                writeTimedCache(NAH_TX_CACHE, clean, data);
                return data;
            }
        } catch (e) {}
        return null;
    }

    async function fetchNahAddressCached(address, forceFresh = false) {
        const normAddr = normalizeExplorerAddress(address);
        if (!normAddr) return null;
        if (!forceFresh) {
            const cached = readTimedCache(NAH_ADDR_CACHE, normAddr, ADDR_CACHE_TTL_MS);
            if (cached) return cached;
        }
        try {
            const data = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(normAddr)}`, {}, 10000);
            if (data && typeof data === "object" && Array.isArray(data.utxos)) {
                writeTimedCache(NAH_ADDR_CACHE, normAddr, data, 128);
                return data;
            }
        } catch (e) {}
        return null;
    }

    async function fetchMempoolAddressTxs(address) {
        const clean = normalizeExplorerAddress(address);
        const data = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(clean)}/txs`, {}, 10000);
        return Array.isArray(data) ? data : [];
    }

    // --- 2. SHARED WIRE CODEC, VSIZE CALCULATOR & ORD 0x6a5d RUNESTONE ENGINE ---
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

    function encodeLeb128(numBig) {
        let v = BigInt(numBig);
        if (v < 0n) throw new Error("Runestone LEB128 cannot encode negative integer.");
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

    function encodeNahRunestoneSpk(edictsList, totalOutputs) {
        const keys = K();
        const chunks = [encodeLeb128(0n)];
        let isFirst = true;
        for (const ed of (edictsList || [])) {
            const amtBig = BigInt(ed.amount);
            const vo = Number(ed.outputIndex);
            if (amtBig <= 0n) continue;
            if (!Number.isInteger(vo) || vo <= 0 || vo >= totalOutputs) {
                throw new Error("Anti-Cenotaph Guard: Runestone edict targets invalid or OP_RETURN output.");
            }
            chunks.push(
                encodeLeb128(isFirst ? keys.NAH_RUNE_BLOCK : 0n),
                encodeLeb128(isFirst ? keys.NAH_RUNE_TX : 0n),
                encodeLeb128(amtBig),
                encodeLeb128(BigInt(vo))
            );
            isFirst = false;
        }
        const payload = keys.concatBytes(...chunks);
        const pushPrefix = payload.length < 76
            ? new Uint8Array([payload.length])
            : new Uint8Array([0x4c, payload.length]);
        const spk = keys.concatBytes(new Uint8Array([0x6a, 0x5d]), pushPrefix, payload);
        if (payload.length > 80 || spk.length > MAX_OP_RETURN_RELAY_BYTES) {
            throw new Error("Runestone payload exceeds standard Bitcoin OP_RETURN relay limit.");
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
        if (off >= buf.length) throw new Error("Truncated Bitcoin varint.");
        const first = buf[off];
        if (first < 0xfd) return { val: first, next: off + 1 };
        if (first === 0xfd) {
            if (off + 3 > buf.length) throw new Error("Truncated uint16 varint.");
            return { val: buf[off + 1] | (buf[off + 2] << 8), next: off + 3 };
        }
        if (first === 0xfe) {
            if (off + 5 > buf.length) throw new Error("Truncated uint32 varint.");
            const v = new DataView(buf.buffer, buf.byteOffset + off + 1, 4).getUint32(0, true);
            return { val: v, next: off + 5 };
        }
        throw new Error("Unsupported 64-bit varint in transaction.");
    }

    function readUint64LE(buf, off) {
        const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
        const lo = BigInt(dv.getUint32(0, true));
        const hi = BigInt(dv.getUint32(4, true));
        return (hi << 32n) | lo;
    }

    function parseRawBitcoinTx(rawHex) {
        const keys = K();
        const buf = keys.hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Raw Bitcoin transaction too short.");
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
            if (off + 36 > buf.length) throw new Error("Truncated transaction input.");
            const prevTxid = keys.bytesToHex(buf.subarray(off, off + 32).slice().reverse());
            const prevVout = new DataView(buf.buffer, buf.byteOffset + off + 32, 4).getUint32(0, true);
            off += 36;
            const scriptLen = readVarInt(buf, off);
            off = scriptLen.next + scriptLen.val;
            if (off + 4 > buf.length) throw new Error("Truncated input sequence.");
            const sequence = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, true);
            off += 4;
            inputs.push({ txid: prevTxid, vout: prevVout, sequence });
        }

        const voutCountInfo = readVarInt(buf, off);
        off = voutCountInfo.next;
        const outputs = [];
        for (let i = 0; i < voutCountInfo.val; i++) {
            if (off + 8 > buf.length) throw new Error("Truncated transaction output.");
            const value = readUint64LE(buf, off);
            off += 8;
            const spkLen = readVarInt(buf, off);
            off = spkLen.next;
            if (off + spkLen.val > buf.length) throw new Error("Truncated output scriptPubKey.");
            const scriptPubKey = buf.slice(off, off + spkLen.val);
            off += spkLen.val;
            outputs.push({ value, scriptPubKey });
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
                    if (off + itemLen.val > buf.length) throw new Error("Truncated witness item.");
                    stack.push(buf.slice(off, off + itemLen.val));
                    off += itemLen.val;
                }
                witnesses.push(stack);
            }
        }
        if (off + 4 > buf.length) throw new Error("Truncated transaction locktime.");
        const locktimeBytes = buf.slice(off, off + 4);
        const locktime = new DataView(locktimeBytes.buffer, locktimeBytes.byteOffset, 4).getUint32(0, true);
        off += 4;
        if (off !== buf.length) throw new Error("Unexpected trailing bytes in raw transaction.");

        const verBytes = buf.slice(0, 4);
        const baseTxBytes = isSegwit
            ? keys.concatBytes(verBytes, buf.subarray(vinStart, voutEnd), locktimeBytes)
            : buf.subarray(0, off);
        return { version, inputs, outputs, witnesses, locktime, baseTxBytes, fullTxBytes: buf };
    }

    async function computeRawTxid(rawHex) {
        const keys = K();
        const parsed = parseRawBitcoinTx(rawHex);
        const h = await keys.sha256d(parsed.baseTxBytes);
        return keys.bytesToHex(h.slice().reverse());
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
        const keys = K();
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
            return keys.concatBytes(...chunks);
        }
        return null;
    }

    function allocateRunestoneNahOutputs(outputs, inputNahBig = null) {
        const keys = K();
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
        if (payload === "CENOTAPH") {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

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
        if ((edictsFlat.length % 4) !== 0) {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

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
            if (premine + (cap * amt) > MAX_U128) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
        }
        for (const k of fields.keys()) {
            if ((k & 1n) === 0n) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

        const alloc = new Map();
        const openVouts = new Set();
        let remOpen = true;
        let curBlock = 0n;
        let curTx = 0n;
        const addAlloc = (vo, val) => {
            alloc.set(vo, (alloc.get(vo) || 0n) + val);
        };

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
            if (!(curBlock === keys.NAH_RUNE_BLOCK && curTx === keys.NAH_RUNE_TX)) continue;
            if (!known && !remOpen) continue;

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
        const openVouts = exactInputNah ? new Set() : allocateRunestoneNahOutputs(outputs, null).openVouts;
        const multiOpen = openVouts.size > 1;
        const alloc = new Map();
        if (capN > 0n && rsKnown.status !== "CENOTAPH") {
            for (const [vo, amt] of rsKnown.alloc.entries()) {
                if (!exactInputNah && multiOpen && openVouts.has(vo)) continue;
                if (amt > 0n) alloc.set(vo, amt);
            }
        }
        return { status: rsKnown.status, alloc };
    }

    // Aligned with nah_back_node.py resolve_confirmed_outpoint_nah (exempts pre-946,855 blocks)
    async function isOpenRunestoneOutpoint(txid, vout, blockHeight = 0) {
        try {
            const bh = Math.floor(Number(blockHeight || 0));
            if (bh > 0 && bh < Number(K().NAH_RUNE_BLOCK)) return false;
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

    // --- 3. RECEIPT & 256-BIT SPARSE MERKLE-SUM POR VERIFICATION (PRECOMPUTED EMPTY TREE) ---
    async function getEmptyPorSubtreeHashes() {
        if (emptyPorSubtreePromise) return await emptyPorSubtreePromise;
        emptyPorSubtreePromise = (async () => {
            const keys = K();
            const arr = new Array(257);
            arr[256] = await keys.taggedHash(keys.POR_LEAF_HASH_TAG, keys.utf8Bytes("EMPTY"));
            const z8 = keys.uint64BigEndianBytes(0n);
            for (let d = 255; d >= 0; d--) {
                arr[d] = await keys.taggedHash(
                    keys.POR_NODE_HASH_TAG,
                    new Uint8Array([d]),
                    arr[d + 1], z8,
                    arr[d + 1], z8
                );
            }
            return Object.freeze(arr);
        })();
        try {
            return await emptyPorSubtreePromise;
        } catch (err) {
            emptyPorSubtreePromise = null;
            throw err;
        }
    }

    async function verifyPaymentReceipt(receipt, stationPubkeyHex) {
        const keys = K();
        try {
            if (!receipt || typeof receipt !== "object") return false;
            if (!keys.isHexStr(receipt.transfer_id, 32)) return false;
            if (!keys.isHexStr(stationPubkeyHex, 64)) return false;
            const stPk32 = keys.hexToBytes(stationPubkeyHex);
            if (!keys.liftX(stPk32)) return false;

            const tid = String(receipt.transfer_id).trim().toLowerCase();
            const sender = String(receipt.sender_address ?? "").trim().toLowerCase();
            const recipient = String(receipt.recipient_address ?? "").trim().toLowerCase();
            if (!keys.isValidP2trAddress(sender) || !keys.isValidP2trAddress(recipient)) return false;

            const amtBig = keys.parseNonNegBigInt(receipt.amount_nah, keys.MAX_NAH_SUPPLY);
            const feeBig = keys.parseNonNegBigInt(receipt.operator_fee_nah ?? 0, keys.MAX_NAH_SUPPLY);
            const stSatsBig = keys.parseNonNegBigInt(receipt.station_fee_sats ?? 0, keys.MAX_SAFE_MINER_FEE_SATS);
            const tsBig = keys.parseNonNegBigInt(receipt.created_at, 10000000000n);
            const rail = String(receipt.rail ?? "").trim().toUpperCase();
            if (amtBig === null || feeBig === null || stSatsBig === null || !tsBig || !rail) return false;
            if (!keys.isHexStr(receipt.receipt_sig_hex, 128)) return false;

            const digest32 = await keys.taggedProtocolDigest(
                keys.PAYMENT_RECEIPT_DOMAIN_TAG,
                "receipt",
                tid, sender, recipient,
                amtBig.toString(), feeBig.toString(), stSatsBig.toString(),
                rail, tsBig.toString()
            );
            return await keys.schnorrVerify(digest32, stPk32, keys.hexToBytes(receipt.receipt_sig_hex));
        } catch (e) {
            return false;
        }
    }

    async function computePorEmptyRootHash(vaultAddress, rootTs) {
        const keys = K();
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        return keys.bytesToHex(await keys.taggedHash(
            keys.POR_ROOT_DOMAIN_TAG,
            keys.utf8Bytes(`${keys.PROTOCOL_TAG_V}|EMPTY|${cleanV}|${Number(rootTs)}`)
        ));
    }

    function recordAndCheckPorSeqEquivocation(porMeta, vaultAddress) {
        const keys = K();
        if (!porMeta || typeof porMeta !== "object") return { equivocated: false, detail: "" };
        const seq = Number(porMeta.por_seq);
        if (!Number.isSafeInteger(seq) || seq < 1) return { equivocated: false, detail: "" };

        const cleanV = String(vaultAddress || porMeta.vault_address || "").trim().toLowerCase();
        const rootHex = String(porMeta.por_root_hex || "").trim().toLowerCase();
        const liabBig = keys.parseNonNegBigInt(porMeta.por_total_liabilities_nah, keys.MAX_NAH_SUPPLY);
        const leafCnt = Number(porMeta.por_leaf_count);
        if (!rootHex || liabBig === null || !Number.isInteger(leafCnt) || leafCnt < 0) {
            return { equivocated: false, detail: "" };
        }

        const key = `${cleanV}#${seq}`;
        const sig = `${rootHex}:${liabBig.toString()}:${leafCnt}`;
        const prev = POR_SEQ_TRACKER.get(key);
        if (prev && prev !== sig) {
            return {
                equivocated: true,
                detail: `Split-view equivocation at proof #${seq}: Station presented two different signed reserve roots.`
            };
        }
        if (POR_SEQ_TRACKER.has(key)) POR_SEQ_TRACKER.delete(key);
        POR_SEQ_TRACKER.set(key, sig);
        while (POR_SEQ_TRACKER.size > POR_SEQ_MAX_TRACKED) {
            POR_SEQ_TRACKER.delete(POR_SEQ_TRACKER.keys().next().value);
        }
        return { equivocated: false, detail: "" };
    }

    async function verifyPorRootEnvelope(porMeta, stationPubkeyHex, vaultAddress, opts = {}) {
        const keys = K();
        if (!porMeta || typeof porMeta !== "object") {
            throw new Error("Station reserve proof is missing.");
        }
        if (!keys.isHexStr(stationPubkeyHex, 64)) {
            throw new Error("Invalid Station signing public key.");
        }
        const stPk32 = keys.hexToBytes(stationPubkeyHex);
        if (!keys.liftX(stPk32)) {
            throw new Error("Invalid Station signing public key point.");
        }

        const cleanV = String(vaultAddress || porMeta.vault_address || "").trim().toLowerCase();
        if (!keys.isValidP2trAddress(cleanV)) {
            throw new Error("Invalid Bitcoin timechain Vault address.");
        }
        if (!keys.isHexStr(porMeta.por_root_hex, 64)) {
            throw new Error("Invalid reserve proof root hash.");
        }
        const rHex = String(porMeta.por_root_hex).trim().toLowerCase();
        const totLiabBig = keys.parseNonNegBigInt(porMeta.por_total_liabilities_nah, keys.MAX_NAH_SUPPLY);
        const leafCnt = Number(porMeta.por_leaf_count);
        const rTs = Number(porMeta.por_root_ts);
        if (totLiabBig === null || !Number.isInteger(leafCnt) || leafCnt < 0 || leafCnt > 50000000) {
            throw new Error("Reserve proof totals are out of bounds.");
        }
        if (!Number.isSafeInteger(rTs) || rTs <= 0) {
            throw new Error("Reserve proof timestamp is missing.");
        }

        const offsetSec = Number(opts.serverTimeOffsetSec || 0);
        const nowSec = Math.floor(Date.now() / 1000) + Math.round(offsetSec);
        const maxAge = Number(opts.maxAgeSec || POR_PROOF_MAX_AGE_SEC);
        if (rTs < (nowSec - maxAge) || rTs > (nowSec + 60)) {
            throw new Error("Station reserve proof is stale — refresh your Pocket.");
        }

        if (leafCnt === 0) {
            const expectedEmpty = await computePorEmptyRootHash(cleanV, rTs);
            if (totLiabBig !== 0n || rHex !== expectedEmpty) {
                throw new Error("Empty reserve proof root failed verification.");
            }
        } else if (totLiabBig < BigInt(leafCnt)) {
            throw new Error("Reserve proof liabilities are below active Pocket count.");
        }

        if (!keys.isHexStr(porMeta.por_sig_hex, 128)) {
            throw new Error("Reserve proof signature is missing.");
        }
        const rootDigest = await keys.taggedProtocolDigest(
            keys.POR_ROOT_DOMAIN_TAG,
            "por_root",
            cleanV, rHex, totLiabBig.toString(), String(leafCnt), String(rTs)
        );
        const rootSigOk = await keys.schnorrVerify(rootDigest, stPk32, keys.hexToBytes(porMeta.por_sig_hex));
        if (!rootSigOk) {
            throw new Error("Station reserve proof signature is invalid.");
        }

        if (opts.requireVaultBind) {
            const bindSigHex = String(porMeta.vault_bind_sig_hex ?? "").trim().toLowerCase();
            if (!keys.isHexStr(bindSigHex, 128)) {
                throw new Error("Station reserve proof is missing Vault ownership signature.");
            }
            const normPub = opts.publicUrl ? keys.normalizeOptionalStationUrl(opts.publicUrl, true) : "";
            const vaultPk32 = keys.decodeP2trAddress(cleanV);
            const bindDigest = await keys.taggedProtocolDigest(
                keys.VAULT_BIND_DOMAIN_TAG,
                "vault_bind",
                normPub, keys.bytesToHex(stPk32), cleanV, rHex, String(rTs)
            );
            const bindOk = await keys.schnorrVerify(bindDigest, vaultPk32, keys.hexToBytes(bindSigHex));
            if (!bindOk) {
                throw new Error("Station could not prove cryptographic ownership of its Bitcoin timechain Vault address.");
            }
        }

        const eq = recordAndCheckPorSeqEquivocation(porMeta, cleanV);
        if (eq.equivocated) {
            const eqErr = new Error(eq.detail);
            eqErr.isEquivocation = true;
            throw eqErr;
        }
        return { rootHex: rHex, totalLiabilitiesBig: totLiabBig, leafCount: leafCnt, rootTs: rTs };
    }

    async function verifyPorMerkleSumProof(proof, address, stationPubkeyHex, vaultAddress = "", opts = {}) {
        const keys = K();
        try {
            if (!proof || typeof proof !== "object") return false;
            const cleanA = String(address ?? "").trim().toLowerCase();
            if (!keys.isValidP2trAddress(cleanA)) return false;
            if (proof.address && String(proof.address).trim().toLowerCase() !== cleanA) return false;

            const cleanV = String(vaultAddress || proof.vault_address || "").trim().toLowerCase();
            const env = await verifyPorRootEnvelope(proof, stationPubkeyHex, cleanV, opts);

            const liabBig = keys.parseNonNegBigInt(proof.liability_nah, keys.MAX_NAH_SUPPLY);
            if (liabBig === null) return false;
            if (opts.expectedLiabilityBig !== undefined && opts.expectedLiabilityBig !== null) {
                if (liabBig !== BigInt(opts.expectedLiabilityBig)) return false;
            }

            const steps = Array.isArray(proof.steps) ? proof.steps : [];
            if (steps.length > 256) return false;

            const key32 = await keys.taggedHash(keys.POR_LEAF_HASH_TAG, keys.utf8Bytes("KEY|"), keys.utf8Bytes(cleanA));
            if (proof.leaf_key_hex && String(proof.leaf_key_hex).trim().toLowerCase() !== keys.bytesToHex(key32)) {
                return false;
            }
            const keyInt = keys.bytesToBigInt(key32);
            const emptyTree = await getEmptyPorSubtreeHashes();
            const z8 = keys.uint64BigEndianBytes(0n);

            const foldEmpty = async (hash32, sumBig, fromDepth, toDepth) => {
                let curH = hash32;
                const s8 = keys.uint64BigEndianBytes(sumBig);
                for (let d = fromDepth - 1; d >= toDepth; d--) {
                    const bit = (keyInt >> BigInt(255 - d)) & 1n;
                    const sibH = emptyTree[d + 1];
                    curH = bit === 1n
                        ? await keys.taggedHash(keys.POR_NODE_HASH_TAG, new Uint8Array([d]), sibH, z8, curH, s8)
                        : await keys.taggedHash(keys.POR_NODE_HASH_TAG, new Uint8Array([d]), curH, s8, sibH, z8);
                }
                return curH;
            };

            if (env.leafCount === 0) {
                return liabBig === 0n && steps.length === 0 && !proof.leaf_blind_hex;
            }
            if (liabBig > env.totalLiabilitiesBig) return false;
            if (env.leafCount === 1) {
                if (liabBig > 0n && (steps.length !== 0 || liabBig !== env.totalLiabilitiesBig)) return false;
                if (liabBig === 0n && steps.length !== 1) return false;
            } else if (liabBig > 0n && steps.length === 0) {
                return false;
            }

            let curH;
            let curS = liabBig;
            if (liabBig > 0n) {
                if (!keys.isHexStr(proof.leaf_blind_hex, 64)) return false;
                const blind32 = keys.hexToBytes(proof.leaf_blind_hex);
                curH = await keys.taggedHash(
                    keys.POR_LEAF_HASH_TAG,
                    keys.utf8Bytes("LEAF|"),
                    key32,
                    keys.uint64BigEndianBytes(liabBig),
                    blind32
                );
            } else {
                if (proof.leaf_blind_hex) return false;
                curH = emptyTree[256];
            }

            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") return false;
                const d = Number(st.depth);
                if (!Number.isInteger(d) || d < 0 || d > 255 || d >= curDepth) return false;
                if (!keys.isHexStr(st.sibling_hash_hex, 64)) return false;
                const sibS = keys.parseNonNegBigInt(st.sibling_sum_nah, keys.MAX_NAH_SUPPLY);
                if (sibS === null || sibS <= 0n) return false;
                const sibH = keys.hexToBytes(st.sibling_hash_hex);

                const folded = await foldEmpty(curH, curS, curDepth, d + 1);
                const bit = (keyInt >> BigInt(255 - d)) & 1n;
                curH = bit === 1n
                    ? await keys.taggedHash(keys.POR_NODE_HASH_TAG, new Uint8Array([d]), sibH, keys.uint64BigEndianBytes(sibS), folded, keys.uint64BigEndianBytes(curS))
                    : await keys.taggedHash(keys.POR_NODE_HASH_TAG, new Uint8Array([d]), folded, keys.uint64BigEndianBytes(curS), sibH, keys.uint64BigEndianBytes(sibS));
                curS += sibS;
                if (curS > keys.MAX_NAH_SUPPLY) return false;
                curDepth = d;
            }

            if (curS !== env.totalLiabilitiesBig) return false;
            const finalRoot = await foldEmpty(curH, curS, curDepth, 0);
            return keys.bytesToHex(finalRoot) === env.rootHex;
        } catch (e) {
            return false;
        }
    }

    // --- 4. PRUNED-AWARE VAULT-ANCESTOR RUNESTONE TRACER & SHARED DUAL-SOURCE SNAPSHOT ---
    function parseNahIndexerUtxo(u, fallbackAddress = "") {
        const keys = K();
        if (!u || typeof u !== "object") return null;
        let txid = String(u.txid ?? "").trim().toLowerCase();
        let vout = Number(u.vout);
        if ((!txid || !Number.isInteger(vout)) && typeof u.outpoint === "string") {
            const parts = u.outpoint.trim().split(":");
            if (parts.length === 2) {
                txid = parts[0].toLowerCase();
                vout = Number(parts[1]);
            }
        }
        if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0) return null;
        const nahBig = keys.parseNonNegBigInt(u.nah ?? u.nah_amount ?? u.amount ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
        const satsBig = keys.parseNonNegBigInt(u.sats ?? u.sats_value ?? u.value ?? 0, keys.MAX_SATS_SUPPLY) ?? 0n;
        const bh = Math.floor(Number(u.height ?? u.block_height ?? u.created_height ?? 0));
        const confirmed = u.confirmed !== false && Number.isInteger(bh) && bh >= Number(keys.NAH_RUNE_BLOCK);
        return {
            outpoint: `${txid}:${vout}`,
            txid,
            vout,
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
        if (hasExplicitIndex) return null;
        return vo < outputsList.length ? outputsList[vo] : null;
    }

    function createTxTracer(effNahTip = 0, vaultAddress = "", preloadedConfirmedVaultOps = null) {
        const keys = K();
        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const minConfirmations = keys.MIN_L1_CONFIRMATIONS;
        const runeBlockNum = Number(keys.NAH_RUNE_BLOCK);

        const txMemo = new Map();
        const parsedTxMemo = new Map();
        const mpTxMemo = new Map();
        const nahTxMemo = new Map();
        const nahAddrMemo = new Map();
        const statusMemo = new Map();
        const outspendMemo = new Map();
        let fetchBudget = MAX_DEPOSIT_ANCESTOR_FETCHES;

        const isHeight3Conf = (bh) => Boolean(
            Number.isInteger(bh) &&
            bh >= runeBlockNum &&
            effNahTip >= runeBlockNum &&
            bh <= effNahTip &&
            (effNahTip - bh + 1) >= minConfirmations
        );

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

        const getMpTx = async (txid) => {
            if (mpTxMemo.has(txid)) return mpTxMemo.get(txid);
            const data = await fetchMempoolTx(txid);
            mpTxMemo.set(txid, data);
            return data;
        };

        const getNahTx = async (txid) => {
            if (nahTxMemo.has(txid)) return nahTxMemo.get(txid);
            const data = await fetchNahIndexerTx(txid);
            nahTxMemo.set(txid, data);
            return data;
        };

        const getNahAddr = async (addr) => {
            const norm = normalizeExplorerAddress(addr);
            if (!norm) return null;
            if (nahAddrMemo.has(norm)) return nahAddrMemo.get(norm);
            const data = await fetchNahAddressCached(norm, false);
            nahAddrMemo.set(norm, data);
            return data;
        };

        const getTxStatusCached = async (txid) => {
            if (statusMemo.has(txid)) return statusMemo.get(txid);
            const st = await fetchMempoolTxStatus(txid);
            statusMemo.set(txid, st);
            return st;
        };

        const getOutspendCached = async (txid, vo) => {
            const key = `${txid}:${vo}`;
            if (outspendMemo.has(key)) return outspendMemo.get(key);
            const sp = await fetchMempoolOutspend(txid, vo);
            outspendMemo.set(key, sp);
            return sp;
        };

        const resolveInputFromIndexedChildTx = async (childTxid, parentTxid, parentVo, childParsed = null) => {
            const childNahTx = await getNahTx(childTxid);
            if (!childNahTx || !Array.isArray(childNahTx.inputs)) return null;
            const parsedChild = childParsed || (await getParsedTx(childTxid));
            if (!parsedChild || childNahTx.inputs.length !== parsedChild.inputs.length) return null;
            const inIdx = parsedChild.inputs.findIndex(
                (inp) => inp.txid.toLowerCase() === parentTxid && inp.vout === parentVo
            );
            if (inIdx < 0) return null;
            const inObj = childNahTx.inputs[inIdx];
            const inNah = keys.parseNonNegBigInt(
                inObj && (inObj.nah ?? inObj.nah_amount ?? inObj.amount ?? 0),
                keys.MAX_NAH_SUPPLY
            ) ?? 0n;
            const inAddr = String((inObj && inObj.address) || "").trim().toLowerCase();
            const isVaultOwned = Boolean(cleanVault && inNah > 0n && inAddr === cleanVault);
            return { nah: inNah, vaultBackedNah: isVaultOwned ? inNah : 0n };
        };

        const traceTxOutputs = async (txid, depthLeft) => {
            const clean = String(txid ?? "").trim().toLowerCase();
            const empty = { alloc: new Map(), openVouts: new Set(), exact: false, vaultBackedByVout: new Map() };
            if (!/^[0-9a-f]{64}$/.test(clean) || depthLeft <= 0) return empty;

            const memoKey = `${clean}:${depthLeft}`;
            if (txMemo.has(memoKey)) return txMemo.get(memoKey);

            const parsed = await getParsedTx(clean);
            if (!parsed) {
                txMemo.set(memoKey, empty);
                return empty;
            }

            let totalInNah = 0n;
            let totalVaultBackedInNah = 0n;
            let exactInputs = true;

            for (const inp of parsed.inputs) {
                const pTxid = inp.txid.toLowerCase();
                const pVout = inp.vout;
                let pRes = await traceOutpointNah(pTxid, pVout, depthLeft - 1);

                // Fallback for 3+-conf pruned parents when child tx is already indexed by nah-core (144-block undo window)
                if (!pRes.ok) {
                    const pSt = await getTxStatusCached(pTxid);
                    const pBh = (pSt && pSt.confirmed) ? Math.floor(Number(pSt.block_height || 0)) : 0;
                    if (isHeight3Conf(pBh)) {
                        const viaChild = await resolveInputFromIndexedChildTx(clean, pTxid, pVout, parsed);
                        if (viaChild) {
                            pRes = {
                                nah: viaChild.nah,
                                ok: true,
                                vaultBackedNah: viaChild.vaultBackedNah,
                                confirmed3: true,
                                blockHeight: pBh
                            };
                        }
                    }
                }

                if (pRes.ok) {
                    totalInNah += pRes.nah;
                    totalVaultBackedInNah += pRes.vaultBackedNah;
                } else {
                    exactInputs = false;
                }
            }

            const rs = allocateCappedRunestoneOutputs(parsed.outputs, totalInNah, exactInputs);
            const openVouts = allocateRunestoneNahOutputs(parsed.outputs, null).openVouts;
            const vaultBackedByVout = new Map();

            if (cleanVault && exactInputs && totalVaultBackedInNah > 0n && rs.status !== "CENOTAPH") {
                let nonVaultOutNah = 0n;
                let sumVaultAddrOuts = 0n;
                const vaultAddrEntries = [];

                for (const [vo, amt] of rs.alloc.entries()) {
                    if (amt <= 0n) continue;
                    const outObj = parsed.outputs[vo];
                    const outAddr = outObj ? keys.spkToP2trAddress(outObj.scriptPubKey) : "";
                    if (outAddr === cleanVault && outAddr !== keys.getNumsColdAddress()) {
                        vaultAddrEntries.push({ vo, amt });
                        sumVaultAddrOuts += amt;
                    } else {
                        nonVaultOutNah += amt;
                    }
                }

                // External / non-Vault payouts consume Vault inputs conservatively;
                // remaining Vault backing is distributed per-vout so spent siblings do not inflate coverage
                const remAfterNonVault = totalVaultBackedInNah > nonVaultOutNah
                    ? (totalVaultBackedInNah - nonVaultOutNah)
                    : 0n;
                const vaultCapTotal = sumVaultAddrOuts < remAfterNonVault ? sumVaultAddrOuts : remAfterNonVault;

                if (vaultCapTotal > 0n && sumVaultAddrOuts > 0n) {
                    for (const item of vaultAddrEntries) {
                        const backedAmt = sumVaultAddrOuts <= vaultCapTotal
                            ? item.amt
                            : ((item.amt * vaultCapTotal) / sumVaultAddrOuts);
                        if (backedAmt > 0n) vaultBackedByVout.set(item.vo, backedAmt);
                    }
                }
            }

            const result = {
                alloc: rs.alloc,
                openVouts,
                exact: Boolean(exactInputs && rs.status !== "CENOTAPH"),
                vaultBackedByVout
            };
            txMemo.set(memoKey, result);
            return result;
        };

        const traceOutpointNah = async (txid, vout, depthLeft = MAX_VAULT_MEMPOOL_DEPTH) => {
            const clean = String(txid ?? "").trim().toLowerCase();
            const vo = Number(vout);
            if (!/^[0-9a-f]{64}$/.test(clean) || !Number.isInteger(vo) || vo < 0) {
                return { nah: 0n, ok: false, vaultBackedNah: 0n, confirmed3: false, blockHeight: 0 };
            }

            const op = `${clean}:${vo}`;
            if (preloadedConfirmedVaultOps && preloadedConfirmedVaultOps.has(op)) {
                const vNah = preloadedConfirmedVaultOps.get(op) ?? 0n;
                return { nah: vNah, ok: true, vaultBackedNah: vNah, confirmed3: true, blockHeight: 0 };
            }

            const nahTx = await getNahTx(clean);
            const nahHeight = nahTx ? Math.floor(Number(nahTx.height ?? nahTx.block_height ?? 0)) : 0;

            // Pre-Runes Bitcoin timechain blocks (1 <= height < 946,855) carry 0 nah
            if (nahTx && nahHeight > 0 && nahHeight < runeBlockNum) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: nahHeight };
            }

            // Authoritative 3-conf anchor within the synced nah-core tip window
            if (nahTx && isHeight3Conf(nahHeight) && Array.isArray(nahTx.outputs)) {
                const hit = matchNahIndexerTxOutput(nahTx.outputs, vo);
                if (hit) {
                    if (hit.is_op_return) {
                        return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: nahHeight };
                    }
                    const nahVal = keys.parseNonNegBigInt(hit.nah ?? hit.nah_amount ?? hit.amount ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
                    const outAddr = String(hit.address ?? "").trim().toLowerCase();
                    const isVaultOwned = Boolean(cleanVault && nahVal > 0n && outAddr === cleanVault);
                    return {
                        nah: nahVal,
                        ok: true,
                        vaultBackedNah: isVaultOwned ? nahVal : 0n,
                        confirmed3: true,
                        blockHeight: nahHeight
                    };
                }
            }

            const st = await getTxStatusCached(clean);
            const stBh = (st && st.confirmed) ? Math.floor(Number(st.block_height || 0)) : 0;
            if (stBh > 0 && stBh < runeBlockNum) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
            }

            // Resolve 3+ conf plain-BTC fee coins (including vout 0) & >3-week pruned nah txs via nah_core SQLite state
            const stIs3Conf = isHeight3Conf(stBh);
            if (stIs3Conf && !nahTx) {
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

                let ownerAddr = (parsed3 && parsed3.outputs[vo])
                    ? keys.spkToP2trAddress(parsed3.outputs[vo].scriptPubKey)
                    : "";
                if (!ownerAddr) {
                    const mpTx = await getMpTx(clean);
                    const voObj = (mpTx && Array.isArray(mpTx.vout)) ? mpTx.vout[vo] : null;
                    ownerAddr = normalizeExplorerAddress(voObj && voObj.scriptpubkey_address);
                }

                if (ownerAddr) {
                    const [ownerNahData, outspend] = await Promise.all([
                        getNahAddr(ownerAddr),
                        getOutspendCached(clean, vo)
                    ]);
                    if (ownerNahData && Array.isArray(ownerNahData.utxos)) {
                        for (const rawNu of ownerNahData.utxos) {
                            const p = parseNahIndexerUtxo(rawNu, ownerAddr);
                            if (p && p.outpoint === op && p.nah > 0n) {
                                const isVaultOwned = Boolean(cleanVault && ownerAddr.toLowerCase() === cleanVault);
                                return {
                                    nah: p.nah,
                                    ok: true,
                                    vaultBackedNah: isVaultOwned ? p.nah : 0n,
                                    confirmed3: true,
                                    blockHeight: stBh
                                };
                            }
                        }

                        if (outspend) {
                            const ownerSyncedTip = extractEffectiveNahSyncedTip(ownerNahData, effNahTip) || effNahTip;
                            if (!outspend.spent) {
                                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                            }
                            const spTxid = String(outspend.txid ?? "").trim().toLowerCase();
                            const spConf = Boolean(outspend.status && outspend.status.confirmed);
                            const spBh = spConf ? Math.floor(Number(outspend.status.block_height || 0)) : 0;

                            if (spConf && spBh > ownerSyncedTip) {
                                // Spent in a newly mined block ahead of nah_core's 10s poll loop -> still unspent in ownerNahData.utxos
                                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                            }
                            if (spTxid && (!spConf || (spBh >= runeBlockNum && (ownerSyncedTip - spBh) <= NAH_CORE_UNDO_WINDOW_SAFE_BLOCKS))) {
                                const spNahTx = await getNahTx(spTxid);
                                if (!spNahTx) {
                                    return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: true, blockHeight: stBh };
                                }
                                const viaSpender = await resolveInputFromIndexedChildTx(spTxid, clean, vo);
                                if (viaSpender) {
                                    return {
                                        nah: viaSpender.nah,
                                        ok: true,
                                        vaultBackedNah: viaSpender.vaultBackedNah,
                                        confirmed3: true,
                                        blockHeight: stBh
                                    };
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
            const isOpen = txTrace.openVouts.has(vo);
            const vBacked = txTrace.vaultBackedByVout.get(vo) ?? 0n;

            if (rawAlloc > 0n) {
                return {
                    nah: rawAlloc,
                    ok: txTrace.exact,
                    vaultBackedNah: vBacked,
                    confirmed3: false,
                    blockHeight: stBh
                };
            }
            if (!isOpen && txTrace.exact) {
                return { nah: 0n, ok: true, vaultBackedNah: 0n, confirmed3: false, blockHeight: stBh };
            }
            return { nah: 0n, ok: false, vaultBackedNah: 0n, confirmed3: false, blockHeight: stBh };
        };

        return { traceOutpointNah, traceTxOutputs };
    }

    // Shared 2-source Bitcoin timechain snapshot (samples statusNahTip before /address/ so nahData is never behind statusNahTip)
    async function fetchDualSourceAddressSnapshot(address) {
        const keys = K();
        const cleanA = String(address ?? "").trim().toLowerCase();

        const mpUtxosPromise = fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(cleanA)}/utxo`, {}, 10000);
        const tipHeightPromise = fetchMempoolTipHeight();
        mpUtxosPromise.catch(() => {});
        tipHeightPromise.catch(() => {});

        const statusNahTip = await fetchNahIndexerTipHeight().catch(() => 0);
        const [nahData, mpUtxos, tipHeight] = await Promise.all([
            fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(cleanA)}`, {}, 10000),
            mpUtxosPromise,
            tipHeightPromise
        ]);

        if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos) || !tipHeight) {
            throw new Error("Dual-source Bitcoin timechain check requires both nah-core indexer and mempool explorer to respond cleanly.");
        }
        writeTimedCache(NAH_ADDR_CACHE, cleanA, nahData, 128);

        const nahSyncedTip = extractEffectiveNahSyncedTip(nahData, statusNahTip);
        if (nahSyncedTip < Number(keys.NAH_RUNE_BLOCK)) {
            throw new Error("nah-core indexer block height could not be verified — retry in a few seconds.");
        }
        const effNahTip = Math.min(nahSyncedTip, tipHeight);

        const mpMap = new Map();
        const confirmingCoins = [];
        for (const mu of mpUtxos) {
            const txid = String(mu.txid ?? "").trim().toLowerCase();
            const vout = Number(mu.vout);
            if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0) continue;
            const op = `${txid}:${vout}`;
            const rawConf = Boolean(mu.status && mu.status.confirmed);
            const bh = Math.floor(Number((mu.status && mu.status.block_height) || 0));
            const valBig = keys.parseNonNegBigInt(mu.value ?? 0, keys.MAX_SATS_SUPPLY) ?? 0n;
            const conf3 = Boolean(
                rawConf &&
                bh >= 1 &&
                bh <= effNahTip &&
                (effNahTip - bh + 1) >= keys.MIN_L1_CONFIRMATIONS
            );
            mpMap.set(op, { outpoint: op, txid, vout, confirmed: conf3, rawConfirmed: rawConf, blockHeight: bh, sats: valBig });
            if (!conf3 && !isSessionOutpointSpent(op)) {
                confirmingCoins.push({
                    outpoint: op,
                    txid,
                    vout,
                    sats: valBig,
                    confirmations: (rawConf && bh > 0 && tipHeight >= bh) ? (tipHeight - bh + 1) : 0
                });
            }
        }

        const confirmedNahCoins = [];
        const confirmedNahByOp = new Map();
        const allIndexedNahOutpoints = new Set();
        let confirmedNahTotal = 0n;
        let confirmingIndexedNah = 0n;

        for (const nu of nahData.utxos) {
            const p = parseNahIndexerUtxo(nu, cleanA);
            if (!p || p.nah <= 0n) continue;
            allIndexedNahOutpoints.add(p.outpoint);
            if (isSessionOutpointSpent(p.outpoint)) continue;
            const mpEntry = mpMap.get(p.outpoint);
            if (!mpEntry) continue;
            if (mpEntry.confirmed) {
                const coinObj = {
                    ...p,
                    sats: mpEntry.sats > 0n ? mpEntry.sats : p.sats,
                    blockHeight: mpEntry.blockHeight || p.blockHeight,
                    confirmed: true
                };
                confirmedNahCoins.push(coinObj);
                confirmedNahByOp.set(p.outpoint, p.nah);
                confirmedNahTotal += p.nah;
            } else {
                confirmingIndexedNah += p.nah;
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
            confirmedNahTotal,
            confirmingIndexedNah
        };
    }

    // Fail-closed 2-source Bitcoin timechain coin verifier (matches Cool Wallet Dual-Vault Safety Gate)
    async function fetchCrossVerifiedL1Coins(address) {
        const keys = K();
        const snap = await fetchDualSourceAddressSnapshot(address);

        const feeCoins = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed || isSessionOutpointSpent(op) || snap.allIndexedNahOutpoints.has(op)) continue;
            if (mpEntry.sats < keys.MIN_USER_SAT_UTXO) continue;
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
                unconfirmedHistNah += keys.parseNonNegBigInt(h.amount ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
            }
        }

        let incomingConfirmingNah = snap.confirmingIndexedNah + unconfirmedHistNah;

        // Trace 0-conf unindexed UTXOs (e.g. fresh Cool Wallet packet splits) when no 3-conf nah coins are ready yet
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

    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig) {
        const keys = K();
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        const reqBig = keys.parseNonNegBigInt(requiredLiabilitiesBig ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
        if (!keys.isValidP2trAddress(cleanV)) {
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

        // Trace unspent < 3-conf Vault outputs (0, 1, and 2 confirmations) per-vout back to 3-conf Vault ancestors;
        // external RBF deposits contribute 0n because their 3-conf parents do not belong to cleanV
        let mempoolVaultNah = 0n;
        const pendingVaultEntries = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed && !snap.confirmedNahByOp.has(op) && !isSessionOutpointSpent(op)) {
                pendingVaultEntries.push(mpEntry);
            }
        }
        if (pendingVaultEntries.length > 0) {
            const tracer = createTxTracer(snap.effNahTip, cleanV, snap.confirmedNahByOp);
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
                : `Vault holds ${keys.formatNahInt(totalBackedVaultNah)} verified on the Bitcoin timechain vs. ${keys.formatNahInt(reqBig)} Pocket liabilities.`
        };
    }

    function synthesizeReserveHealth(stationInfo, porMeta, l1Check) {
        const keys = K();
        const stCode = String((stationInfo && stationInfo.status) || "HEALTHY").toUpperCase();
        const stNote = String((stationInfo && stationInfo.status_note) || "");
        const porSolvent = Boolean(stationInfo && stationInfo.proof_of_reserves_solvent !== false);
        const indexerSynced = Boolean(stationInfo && stationInfo.indexer_synced !== false);
        const liabBig = keys.parseNonNegBigInt((porMeta && porMeta.por_total_liabilities_nah) ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;

        const explorerOfflineOnly = Boolean(l1Check && l1Check.explorerOffline && porSolvent && stCode !== "RESERVE_DEFICIT");
        const confirmedDeficit = Boolean(l1Check && !l1Check.explorerOffline && !l1Check.coversLiabilities);
        const reserveHealthy = Boolean(
            porSolvent &&
            indexerSynced &&
            stCode !== "RESERVE_DEFICIT" &&
            !confirmedDeficit &&
            (!l1Check || l1Check.coversLiabilities || l1Check.explorerOffline)
        );

        let reason = "";
        let severeAlert = false;
        if (stCode === "RESERVE_DEFICIT" || !porSolvent) {
            severeAlert = true;
            reason = stNote || "Station reserve proof reports a 1-for-1 deficit.";
        } else if (confirmedDeficit) {
            severeAlert = true;
            reason = l1Check.reason || `Verified Vault nah is below ${keys.formatNahInt(liabBig)} Pocket liabilities.`;
        } else if (!indexerSynced) {
            reason = stNote || "Station is syncing with the latest Bitcoin timechain block.";
        } else if (explorerOfflineOnly) {
            reason = "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
        } else if (stCode === "LOW_FEE_SATS" || stCode === "LOW_FREE_NAH") {
            reason = stNote;
        }

        return {
            reserveHealthy,
            severeAlert,
            explorerOfflineOnly,
            confirmedDeficit,
            reason
        };
    }

    // --- 5. COST-OPTIMAL FEE-COIN SELECTOR, UNSIGNED_HEX VERIFIER & DEPOSIT TX BUILDER ---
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
        const keys = K();
        const recMiner = Math.max(30, Math.floor(Number(recommendedFeeSats || 0)));
        const stFee = Math.max(0, Math.floor(Number(stationFeeSats || 0)));
        const rate = Math.max(keys.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb || 1.5));
        const maxSafeFeeNum = Number(keys.MAX_SAFE_MINER_FEE_SATS);

        const usable = (btcFeeCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && (keys.parseNonNegBigInt(c.sats, keys.MAX_SATS_SUPPLY) ?? 0n) >= keys.MIN_USER_SAT_UTXO)
            .map((c) => ({
                outpoint: String(c.outpoint).toLowerCase(),
                txid: String(c.txid).toLowerCase(),
                vout: Number(c.vout),
                sats: keys.parseNonNegBigInt(c.sats, keys.MAX_SATS_SUPPLY) ?? 0n
            }))
            .sort((a, b) => keys.cmpBigAsc(a.sats, b.sats));

        if (!usable.length) {
            if (lockedBtcFeeCoinsCount > 0) {
                return { ok: false, reason: `Your ${lockedBtcFeeCoinsCount} Bitcoin fee coin(s) (${Number(lockedBtcFeeSats).toLocaleString("en-US")} sats) are temporarily reserved by a Station lock.` };
            }
            if (confirmingCoins && confirmingCoins.length > 0) {
                return { ok: false, reason: "Your Bitcoin fee coin is still waiting for 3 confirmations on the Bitcoin timechain." };
            }
            const alt = sponsoredAvailable ? " Or switch to ⚡ PAY FEE IN nah above." : "";
            return { ok: false, reason: `No confirmed plain Bitcoin fee coin (>= 1,000 sats) found on your bc1p address.${alt}` };
        }

        const feeForCount = (cnt) => {
            const extraInputs = Math.max(0, cnt - 1);
            return recMiner + Math.ceil(extraInputs * 58 * rate);
        };

        const evaluateCandidate = (cand) => {
            const cnt = cand.length;
            const baseFee = feeForCount(cnt);
            const sumSats = cand.reduce((acc, c) => acc + c.sats, 0n);
            const needBig = BigInt(baseFee + stFee) + keys.EXTERNAL_CARRIER_SATS;
            if (sumSats < needBig) return null;

            const uRemBig = sumSats - needBig;
            let feeSats = baseFee;
            let userPaidFeeSats = baseFee;
            let tier = 1;

            if (uRemBig >= keys.MIN_USER_SAT_UTXO || uRemBig === 0n) {
                tier = 1;
            } else if (uRemBig >= keys.MIN_BTC_CHANGE_SATS) {
                tier = 2;
            } else {
                // Fold 1..599 sat sub-600 remainder into miner fee (bumping fee_sats by 1..54 sats if 546..599 so no unspendable dust UTXO is created)
                tier = 3;
                userPaidFeeSats = baseFee + Number(uRemBig);
                if (uRemBig >= keys.EXTERNAL_CARRIER_SATS) {
                    feeSats = baseFee + Number(uRemBig - (keys.EXTERNAL_CARRIER_SATS - 1n));
                }
            }
            if (feeSats > maxSafeFeeNum || userPaidFeeSats > maxSafeFeeNum) return null;
            return { selected: cand, feeSats, userPaidFeeSats, tier };
        };

        const candidates = [];
        for (const coin of usable) candidates.push([coin]);
        if (usable.length >= 2) candidates.push([usable[0], usable[1]]);
        const desc = usable.slice().reverse().slice(0, keys.MAX_USER_SAT_INPUTS_PER_WITHDRAW);
        for (let k = 2; k <= desc.length; k++) {
            candidates.push(desc.slice(0, k));
        }

        let best = null;
        for (const cand of candidates) {
            const ev = evaluateCandidate(cand);
            if (!ev) continue;
            if (
                !best ||
                ev.userPaidFeeSats < best.userPaidFeeSats ||
                (ev.userPaidFeeSats === best.userPaidFeeSats && (
                    ev.tier < best.tier ||
                    (ev.tier === best.tier && ev.selected.length < best.selected.length)
                ))
            ) {
                best = ev;
            }
        }

        if (best) {
            return {
                ok: true,
                selected: best.selected,
                feeSats: best.feeSats,
                userPaidFeeSats: best.userPaidFeeSats
            };
        }
        const maxSum = desc.reduce((acc, c) => acc + c.sats, 0n);
        return { ok: false, reason: `Combined Bitcoin fee coins (${maxSum.toLocaleString("en-US")} sats) are below the required withdrawal fee.` };
    }

    async function computeTaprootKeypathSighash(version, locktime, inputs, outputs, inputIndex) {
        const keys = K();
        const prevouts = [];
        const amounts = [];
        const spks = [];
        const seqs = [];
        for (const inp of inputs) {
            prevouts.push(keys.hexToBytes(inp.txid).slice().reverse(), u32le(inp.vout));
            amounts.push(u64le(inp.value));
            spks.push(encodeVarInt(inp.scriptPubKey.length), inp.scriptPubKey);
            seqs.push(u32le(inp.sequence ?? 0xfffffffd));
        }
        const outBytes = [];
        for (const out of outputs) {
            outBytes.push(u64le(out.value), encodeVarInt(out.scriptPubKey.length), out.scriptPubKey);
        }

        const [shaPrevouts, shaAmounts, shaSpks, shaSeqs, shaOutputs] = await Promise.all([
            keys.sha256(keys.concatBytes(...prevouts)),
            keys.sha256(keys.concatBytes(...amounts)),
            keys.sha256(keys.concatBytes(...spks)),
            keys.sha256(keys.concatBytes(...seqs)),
            keys.sha256(keys.concatBytes(...outBytes))
        ]);

        const msg = keys.concatBytes(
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
        return await keys.taggedHash("TapSighash", msg);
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
        const keys = K();
        if (!prepResp || typeof prepResp !== "object") {
            throw new Error("Invalid prepared withdrawal response.");
        }
        const wid = String(prepResp.withdrawal_id ?? "").trim().toLowerCase();
        const txid = String(prepResp.txid ?? "").trim().toLowerCase();
        const unsignedHex = String(prepResp.unsigned_hex ?? "").trim().toLowerCase();
        const shUserHex = Array.isArray(prepResp.sighashes_user) ? prepResp.sighashes_user : [];

        if (!keys.isHexStr(wid, 32) || !keys.isHexStr(txid, 64) || !keys.isEvenHexStr(unsignedHex) || !shUserHex.length) {
            throw new Error("Prepared withdrawal payload is incomplete.");
        }

        const parsedRaw = parseRawBitcoinTx(unsignedHex);
        if (parsedRaw.version !== 2 || parsedRaw.locktime !== 0) {
            throw new Error("Prepared withdrawal uses non-standard transaction version or locktime.");
        }
        if ((await computeRawTxid(unsignedHex)) !== txid) {
            throw new Error("Prepared withdrawal transaction ID does not match unsigned transaction bytes.");
        }

        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const userSpk = keys.addressToP2trSpk(userAddress);
        const recipSpk = keys.addressToP2trSpk(recipientAddress);
        const vaultSpk = keys.addressToP2trSpk(cleanVault);
        const userSpkHex = keys.bytesToHex(userSpk);
        const recipSpkHex = keys.bytesToHex(recipSpk);
        const vaultSpkHex = keys.bytesToHex(vaultSpk);
        const amtBig = BigInt(amountNah);

        if (userSpkHex === vaultSpkHex || recipSpkHex === vaultSpkHex) {
            throw new Error("Withdrawal user or recipient address cannot match the Station Hot Vault address.");
        }

        const vaultSnap = await fetchDualSourceAddressSnapshot(cleanVault).catch(() => null);
        let effNahTip = vaultSnap ? vaultSnap.effNahTip : 0;
        if (!effNahTip) {
            const [tipHeight, statusNahTip] = await Promise.all([
                fetchMempoolTipHeight(),
                fetchNahIndexerTipHeight().catch(() => 0)
            ]);
            effNahTip = statusNahTip > 0 ? Math.min(tipHeight, statusNahTip) : tipHeight;
        }
        const tracer = createTxTracer(effNahTip, cleanVault, vaultSnap ? vaultSnap.confirmedNahByOp : null);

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
                if (seenUserOps.has(op)) {
                    throw new Error(`Prepared withdrawal spends duplicate fee coin ${op}.`);
                }
                seenUserOps.add(op);
                const fc = feeMap.get(op);
                const satsVal = BigInt(fc.sats);
                parsedInputs.push({
                    txid: rawIn.txid.toLowerCase(),
                    vout: rawIn.vout,
                    value: satsVal,
                    scriptPubKey: userSpk,
                    sequence: rawIn.sequence
                });
                userIndices.push(i);
                userInSats += satsVal;
            } else {
                // Non-user input must belong to the Station's Hot Vault address on the Bitcoin timechain
                const mpPrev = await fetchMempoolTx(rawIn.txid);
                const voObj = (mpPrev && Array.isArray(mpPrev.vout)) ? mpPrev.vout[rawIn.vout] : null;
                if (!voObj) {
                    throw new Error(`Could not verify Station Vault input ${op} on the Bitcoin timechain.`);
                }
                if (String(voObj.scriptpubkey ?? "").trim().toLowerCase() !== vaultSpkHex) {
                    throw new Error(`Prepared withdrawal spends an unauthorized input coin (${op}).`);
                }
                const vSats = keys.parseNonNegBigInt(voObj.value ?? 0, keys.MAX_SATS_SUPPLY) ?? 0n;
                if (vSats < keys.INTERNAL_CARRIER_SATS) {
                    throw new Error("Station Vault input coin carries invalid satoshi value.");
                }
                const tr = await tracer.traceOutpointNah(rawIn.txid, rawIn.vout, MAX_VAULT_MEMPOOL_DEPTH);
                if (!tr.ok) {
                    throw new Error(`Could not verify nah backing on Station Vault input ${op} — retry shortly.`);
                }
                totalVaultInNah += tr.nah;
                vaultInputCount++;
                parsedInputs.push({
                    txid: rawIn.txid.toLowerCase(),
                    vout: rawIn.vout,
                    value: vSats,
                    scriptPubKey: vaultSpk,
                    sequence: rawIn.sequence
                });
            }
        }

        if (vaultInputCount === 0 || userIndices.length !== feeMap.size || userIndices.length !== shUserHex.length) {
            throw new Error("Prepared withdrawal wallet coin signature count mismatch.");
        }
        if (totalVaultInNah < amtBig) {
            throw new Error("Station Vault inputs do not hold enough nah to cover your withdrawal.");
        }

        // Strict vout 1 Runestone conservation & Dual-Vault plain-BTC change isolation (matches build_vault_withdraw_tx)
        const parsedOutputs = parsedRaw.outputs;
        if (parsedOutputs.length < 2) {
            throw new Error("Prepared withdrawal has invalid output count.");
        }
        const opRetSpk = parsedOutputs[0].scriptPubKey;
        if (parsedOutputs[0].value !== 0n || !opRetSpk || opRetSpk.length < 2 || opRetSpk[0] !== 0x6a || opRetSpk[1] !== 0x5d) {
            throw new Error("Prepared withdrawal is missing its output #0 Runestone.");
        }
        if (
            keys.bytesToHex(parsedOutputs[1].scriptPubKey) !== recipSpkHex ||
            parsedOutputs[1].value !== keys.EXTERNAL_CARRIER_SATS
        ) {
            throw new Error("Prepared withdrawal output #1 does not match the 546-sat recipient carrier.");
        }

        const rs = allocateRunestoneNahOutputs(parsedOutputs, totalVaultInNah);
        if (rs.status === "CENOTAPH") {
            throw new Error("Prepared withdrawal contains an invalid Cenotaph Runestone — aborted.");
        }
        if ((rs.alloc.get(1) ?? 0n) !== amtBig) {
            throw new Error("Prepared withdrawal Runestone does not deliver the exact requested nah amount on output #1.");
        }

        let conservedNah = 0n;
        let actualUserPlainChange = 0n;
        let userPlainChangeCount = 0;

        for (let vo = 0; vo < parsedOutputs.length; vo++) {
            const outObj = parsedOutputs[vo];
            const spkHex = keys.bytesToHex(outObj.scriptPubKey);
            const outNah = rs.alloc.get(vo) ?? 0n;
            conservedNah += outNah;

            if (vo === 0 || vo === 1) continue;
            if (outNah > 0n && spkHex !== vaultSpkHex) {
                throw new Error("Prepared withdrawal routes extra nah outside the Station Vault change outputs.");
            }
            if (spkHex === userSpkHex) {
                userPlainChangeCount++;
                actualUserPlainChange += outObj.value;
            } else if (spkHex !== vaultSpkHex) {
                throw new Error("Prepared withdrawal includes an unexpected external output script.");
            }
        }
        if (conservedNah !== totalVaultInNah) {
            throw new Error("Prepared withdrawal Runestone fails nah conservation.");
        }

        // Verify exact satoshi fee & single user plain-BTC change output conservation
        const reqMinerFeeBig = BigInt(Math.max(30, Math.floor(Number(expectedMinerFeeSats || 0))));
        const quotedStFeeBig = BigInt(Math.max(0, Math.floor(Number(expectedStationFeeSats || 0))));
        const respStFeeBig = BigInt(Math.max(0, Math.floor(Number(prepResp.station_fee_sats ?? expectedStationFeeSats ?? 0))));
        if (respStFeeBig > quotedStFeeBig) {
            throw new Error("Station service fee exceeded quoted exit fee.");
        }

        const totalInSats = parsedInputs.reduce((acc, x) => acc + x.value, 0n);
        const totalOutSats = parsedOutputs.reduce((acc, x) => acc + x.value, 0n);
        if (totalInSats <= totalOutSats) {
            throw new Error("Prepared withdrawal outputs exceed total input sats.");
        }
        const onChainMinerFee = totalInSats - totalOutSats;
        if (onChainMinerFee < reqMinerFeeBig || onChainMinerFee > keys.MAX_SAFE_MINER_FEE_SATS) {
            throw new Error("Prepared withdrawal network fee is outside safe bounds.");
        }

        const uRemSats = userInSats - keys.EXTERNAL_CARRIER_SATS - respStFeeBig - reqMinerFeeBig;
        if (uRemSats < 0n) {
            throw new Error("Selected Bitcoin fee coins do not cover withdrawal fees.");
        }
        const expectedUserPlainChange = uRemSats >= keys.EXTERNAL_CARRIER_SATS ? uRemSats : 0n;
        const expectedChangeCount = expectedUserPlainChange > 0n ? 1 : 0;

        if (userPlainChangeCount !== expectedChangeCount || actualUserPlainChange !== expectedUserPlainChange) {
            throw new Error("Prepared withdrawal BTC change output does not match exact fee calculation.");
        }

        const digests = [];
        for (let kIdx = 0; kIdx < userIndices.length; kIdx++) {
            const inIdx = userIndices[kIdx];
            const sh32 = await computeTaprootKeypathSighash(2, 0, parsedInputs, parsedOutputs, inIdx);
            if (keys.bytesToHex(sh32) !== String(shUserHex[kIdx]).trim().toLowerCase()) {
                throw new Error("Prepared withdrawal signature digest mismatch — aborting.");
            }
            digests.push(sh32);
        }

        const sigs = await keys.signTaprootDigestsWithSession(digests, userAddress);
        return {
            withdrawal_id: wid,
            txid,
            amountNahBig: amtBig,
            user_sat_sigs_hex: sigs.map((s) => keys.bytesToHex(s)),
            spent_user_outpoints: Array.from(feeMap.keys())
        };
    }

    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb }) {
        const keys = K();
        const wantNah = keys.parseStrictNahAmount(amountNah);
        if (!wantNah) return { ok: false, reason: "Enter a valid whole-number nah amount." };
        if (!keys.isValidP2trAddress(userAddress) || !keys.isValidP2trAddress(vaultAddress)) {
            return { ok: false, reason: "Invalid Taproot wallet or Vault address." };
        }

        const sortedNah = (nahCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && c.nah > 0n)
            .slice()
            .sort((a, b) => keys.cmpBigDesc(a.nah, b.nah));
        if (!sortedNah.length) {
            return { ok: false, reason: "No confirmed nah coins available on your bc1p address." };
        }

        const pickedNah = [];
        let sumNah = 0n;
        for (const c of sortedNah) {
            pickedNah.push(c);
            sumNah += c.nah;
            if (sumNah >= wantNah || pickedNah.length >= keys.MAX_DEPOSIT_PACKETS_PER_TX) break;
        }
        if (sumNah < wantNah) {
            return { ok: false, reason: `Selected nah coins (${keys.formatNahInt(sumNah)}) are below ${keys.formatNahInt(wantNah)}.` };
        }

        const changeNah = sumNah - wantNah;
        const rate = Math.min(keys.MAX_FEERATE_SAT_VB, Math.max(keys.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb || 1.5)));
        const userSpk = keys.addressToP2trSpk(userAddress);
        const vaultSpk = keys.addressToP2trSpk(vaultAddress);

        const edicts = [{ amount: wantNah, outputIndex: 1 }];
        if (changeNah > 0n) edicts.push({ amount: changeNah, outputIndex: 2 });

        // Vault vout 1 uses 330 sats; user's own nah change vout 2 uses 546 sats & BTC change >= 600 sats (Cool Wallet parity)
        const baseNahOuts = [{ value: keys.INTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }];
        if (changeNah > 0n) {
            baseNahOuts.push({ value: keys.EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        }
        const fixedOutSats = baseNahOuts.reduce((acc, o) => acc + o.value, 0n);

        const outsNoBtc = [
            { value: 0n, scriptPubKey: encodeNahRunestoneSpk(edicts, 1 + baseNahOuts.length) },
            ...baseNahOuts
        ];
        const outsWithBtcProbe = [
            { value: 0n, scriptPubKey: encodeNahRunestoneSpk(edicts, 2 + baseNahOuts.length) },
            ...baseNahOuts,
            { value: keys.MIN_BTC_CHANGE_SATS, scriptPubKey: userSpk }
        ];

        const nahBaseSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n);
        const ascFee = (btcFeeCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && c.sats >= keys.MIN_USER_SAT_UTXO)
            .slice()
            .sort((a, b) => keys.cmpBigAsc(a.sats, b.sats));
        const descFee = ascFee.slice().reverse();

        const evaluateCandidate = (feeSelection) => {
            const numIns = pickedNah.length + feeSelection.length;
            const totalInSats = nahBaseSats + feeSelection.reduce((acc, c) => acc + c.sats, 0n);

            const vbWith = computeExactTaprootVsize(numIns, outsWithBtcProbe);
            const feeWith = BigInt(Math.ceil(vbWith * rate));
            const remWith = totalInSats - fixedOutSats - feeWith;
            if (remWith >= keys.MIN_BTC_CHANGE_SATS) {
                if (feeWith > keys.MAX_DEPOSIT_MINER_FEE_SATS) {
                    return { feeCapExceeded: true, feeSats: feeWith };
                }
                const outputs = outsWithBtcProbe.map((o, idx) => (
                    idx === outsWithBtcProbe.length - 1 ? { value: remWith, scriptPubKey: userSpk } : o
                ));
                const tier = remWith >= keys.MIN_USER_SAT_UTXO ? 1 : 2;
                return { ok: true, pickedFee: feeSelection, outputs, feeSats: feeWith, vsize: vbWith, tier };
            }

            const vbNo = computeExactTaprootVsize(numIns, outsNoBtc);
            const feeNo = BigInt(Math.ceil(vbNo * rate));
            if (totalInSats >= fixedOutSats + feeNo) {
                const effFee = totalInSats - fixedOutSats;
                if (effFee > keys.MAX_DEPOSIT_MINER_FEE_SATS) {
                    return { feeCapExceeded: true, feeSats: effFee };
                }
                const tier = effFee === feeNo ? 1 : 3;
                return { ok: true, pickedFee: feeSelection, outputs: outsNoBtc, feeSats: effFee, vsize: vbNo, tier };
            }
            return null;
        };

        const candidates = [[]];
        for (const single of ascFee) candidates.push([single]);
        if (ascFee.length >= 2) candidates.push([ascFee[0], ascFee[1]]);
        for (let k = 2; k <= Math.min(descFee.length, keys.MAX_USER_SAT_INPUTS_PER_WITHDRAW); k++) {
            candidates.push(descFee.slice(0, k));
        }

        let sawFeeCapExceeded = false;
        let best = null;
        for (const cand of candidates) {
            const res = evaluateCandidate(cand);
            if (!res) continue;
            if (res.feeCapExceeded) {
                sawFeeCapExceeded = true;
                continue;
            }
            if (
                !best ||
                res.feeSats < best.feeSats ||
                (res.feeSats === best.feeSats && (
                    res.tier < best.tier ||
                    (res.tier === best.tier && res.pickedFee.length < best.pickedFee.length)
                ))
            ) {
                best = res;
            }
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
            return { ok: false, reason: "Miner fee exceeds the 50,000-sat safety cap — lower your sats/vB fee rate." };
        }
        return { ok: false, reason: "Not enough confirmed plain Bitcoin fee sats to cover the top-up network fee." };
    }

    async function buildSignedPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb }) {
        const keys = K();
        const plan = planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb });
        if (!plan.ok) throw new Error(plan.reason);

        const userSpk = keys.addressToP2trSpk(userAddress);
        const allIns = [...plan.pickedNah, ...plan.pickedFee];
        const inputs = allIns.map((c) => ({
            txid: c.txid,
            vout: c.vout,
            value: c.sats,
            scriptPubKey: userSpk,
            sequence: 0xfffffffd
        }));
        const outputs = plan.outputs;

        const digests = [];
        for (let i = 0; i < inputs.length; i++) {
            digests.push(await computeTaprootKeypathSighash(2, 0, inputs, outputs, i));
        }
        const sigs = await keys.signTaprootDigestsWithSession(digests, userAddress);

        const inBytes = keys.concatBytes(
            encodeVarInt(inputs.length),
            ...inputs.map((inp) => keys.concatBytes(
                keys.hexToBytes(inp.txid).slice().reverse(),
                u32le(inp.vout),
                new Uint8Array([0x00]),
                u32le(inp.sequence)
            ))
        );
        const outBytes = keys.concatBytes(
            encodeVarInt(outputs.length),
            ...outputs.map((out) => keys.concatBytes(
                u64le(out.value),
                encodeVarInt(out.scriptPubKey.length),
                out.scriptPubKey
            ))
        );
        const baseTx = keys.concatBytes(u32le(2), inBytes, outBytes, u32le(0));
        const witBytes = keys.concatBytes(...sigs.map((s) => keys.concatBytes(new Uint8Array([0x01, 0x40]), s)));
        const fullTx = keys.concatBytes(u32le(2), new Uint8Array([0x00, 0x01]), inBytes, outBytes, witBytes, u32le(0));

        const txid = keys.bytesToHex((await keys.sha256d(baseTx)).slice().reverse());
        return {
            txid,
            vout: 1,
            amountNah: keys.toJsonSafeInt(plan.wantNah),
            amountNahStr: plan.wantNah.toString(),
            amountNahBig: plan.wantNah,
            feeSats: Number(plan.feeSats),
            vsize: plan.vsize,
            rawHex: keys.bytesToHex(fullTx),
            spentOutpoints: allIns.map((c) => c.outpoint)
        };
    }

    // --- 6. COLD-ADDRESS MEMPOOL & TIMECHAIN DETECTOR (BLOCK-HEIGHT BASELINE SAFE) ---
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
        try {
            txs = await fetchMempoolAddressTxs(cleanCold);
        } catch (e) {
            return null;
        }

        const [tipHeight, statusNahTip] = await Promise.all([
            fetchMempoolTipHeight().catch(() => 0),
            fetchNahIndexerTipHeight().catch(() => 0)
        ]);

        // If initial baseline snapshot timed out, baseline historical blocks via timechain height (avoids BIP-113 block_time skew)
        if (isBaselineObj && !baseline.ok) {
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

        const effNahTip = (tipHeight > 0 && statusNahTip > 0) ? Math.min(tipHeight, statusNahTip) : (statusNahTip || tipHeight);
        const tracer = createTxTracer(effNahTip, cleanVault);
        const exactBig = BigInt(exactAmountNah || 0n);
        const minBig = BigInt(minAmountNah || 1n);

        for (const tx of txs) {
            if (!tx || !tx.txid) continue;
            const txid = String(tx.txid).toLowerCase();
            if (baseSet.has(txid) || paidSet.has(txid)) continue;

            const isConf = Boolean(tx.status && tx.status.confirmed);
            if (!isConf && watchedSet.has(txid)) continue;

            const vouts = Array.isArray(tx.vout) ? tx.vout : [];
            const coldVoutIndices = [];
            for (let voIdx = 0; voIdx < vouts.length; voIdx++) {
                const outAddr = String((vouts[voIdx] && vouts[voIdx].scriptpubkey_address) || "").toLowerCase();
                if (outAddr === cleanCold) coldVoutIndices.push(voIdx);
            }
            if (!coldVoutIndices.length) continue;

            let customerCounterparty = "";
            let fallbackCounterparty = "";
            let fromVault = false;
            for (const vin of (tx.vin || [])) {
                const prevAddr = String((vin && vin.prevout && vin.prevout.scriptpubkey_address) || "").toLowerCase();
                if (!prevAddr || prevAddr === cleanCold) continue;
                if (!fallbackCounterparty) fallbackCounterparty = prevAddr;
                if (cleanVault && prevAddr === cleanVault) {
                    fromVault = true;
                } else if (!customerCounterparty) {
                    customerCounterparty = prevAddr;
                }
            }

            const tr = await tracer.traceTxOutputs(txid, MAX_VAULT_MEMPOOL_DEPTH);
            let coldOutNah = 0n;
            for (const voIdx of coldVoutIndices) {
                coldOutNah += tr.alloc.get(voIdx) ?? 0n;
            }
            if (coldOutNah <= 0n) continue;

            const matches = exactBig > 0n ? (coldOutNah === exactBig) : (coldOutNah >= minBig);
            if (!matches) continue;
            if (fromVault && !exitAmtSet.has(coldOutNah.toString())) continue;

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

    // --- 7. ISO/IEC 18004 QR CODE SVG GENERATOR (VERSIONS 1-20 LEVEL-L + GOLAY VERSION INFO) ---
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

    function gfMul(a, b) {
        return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    function rsGeneratorPoly(ecLen) {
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
        return poly;
    }

    function rsComputeEc(data, ecLen) {
        const gen = rsGeneratorPoly(ecLen);
        const ecc = new Array(ecLen).fill(0);
        for (let i = 0; i < data.length; i++) {
            const factor = data[i] ^ ecc[0];
            ecc.shift();
            ecc.push(0);
            for (let j = 0; j < ecLen; j++) ecc[j] ^= gfMul(gen[j + 1], factor);
        }
        return ecc;
    }

    // Exact ISO/IEC 18004 Table 9 Error Correction Level L specs (Versions 1..20):
    // [totalDataCodewords, ecCodewordsPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw]
    const QR_LEVEL_L_SPECS = [
        null,
        [19, 7, 1, 19, 0, 0],
        [34, 10, 1, 34, 0, 0],
        [55, 15, 1, 55, 0, 0],
        [80, 20, 1, 80, 0, 0],
        [108, 26, 1, 108, 0, 0],
        [136, 18, 2, 68, 0, 0],
        [156, 20, 2, 78, 0, 0],
        [194, 24, 2, 97, 0, 0],
        [232, 30, 2, 116, 0, 0],
        [274, 18, 2, 68, 2, 69],
        [324, 20, 4, 81, 0, 0],
        [370, 24, 2, 92, 2, 93],
        [428, 26, 4, 107, 0, 0],
        [461, 30, 3, 115, 1, 116],
        [523, 22, 5, 87, 1, 88],
        [589, 24, 5, 98, 1, 99],
        [647, 28, 1, 107, 5, 108],
        [721, 30, 5, 120, 1, 121],
        [795, 28, 3, 113, 4, 114],
        [861, 28, 3, 107, 5, 108]
    ];

    const QR_ALIGN_CENTERS = [
        [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
        [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
        [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90]
    ];

    function maxByteCapacityForVersion(ver) {
        const totalDataCw = QR_LEVEL_L_SPECS[ver][0];
        const headerBits = 4 + (ver <= 9 ? 8 : 16);
        return Math.floor((totalDataCw * 8 - headerBits) / 8);
    }

    function buildQrMatrix(text) {
        const bytes = K().utf8Bytes(String(text ?? ""));
        let ver = 1;
        while (ver <= 20 && maxByteCapacityForVersion(ver) < bytes.length) ver++;
        if (ver > 20) throw new Error("QR payload too long for offline encoder.");

        const [totalDataCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = QR_LEVEL_L_SPECS[ver];
        const size = ver * 4 + 17;

        const bits = [];
        const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(bytes.length, ver <= 9 ? 8 : 16);
        for (const b of bytes) pushBits(b, 8);
        const termLen = Math.min(4, totalDataCodewords * 8 - bits.length);
        pushBits(0, termLen);
        while (bits.length % 8 !== 0) bits.push(0);

        const dataCw = [];
        for (let i = 0; i < bits.length; i += 8) {
            let v = 0;
            for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
            dataCw.push(v);
        }
        const padBytes = [0xec, 0x11];
        let pIdx = 0;
        while (dataCw.length < totalDataCodewords) {
            dataCw.push(padBytes[pIdx++ & 1]);
        }

        const dataBlocks = [];
        const ecBlocks = [];
        let off = 0;
        for (let b = 0; b < g1Blocks; b++) {
            const blk = dataCw.slice(off, off + g1DataCw);
            off += g1DataCw;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEc(blk, ecPerBlock));
        }
        for (let b = 0; b < g2Blocks; b++) {
            const blk = dataCw.slice(off, off + g2DataCw);
            off += g2DataCw;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEc(blk, ecPerBlock));
        }

        const interleaved = [];
        const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
        for (let i = 0; i < maxDataLen; i++) {
            for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
        }
        for (let i = 0; i < ecPerBlock; i++) {
            for (const eb of ecBlocks) interleaved.push(eb[i]);
        }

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

        const centers = QR_ALIGN_CENTERS[ver] || [];
        for (const r of centers) {
            for (const c of centers) {
                if (reserved[r][c]) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const dark = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
                        grid[r + dr][c + dc] = dark ? 1 : 0;
                        reserved[r + dr][c + dc] = 1;
                    }
                }
            }
        }

        // Reserve 15-bit Format Information zones
        for (let i = 0; i < 9; i++) {
            reserved[8][i] = 1;
            reserved[i][8] = 1;
        }
        for (let i = 0; i < 8; i++) {
            reserved[8][size - 1 - i] = 1;
            reserved[size - 1 - i][8] = 1;
        }

        // Reserve & write 18-bit (18, 6) Golay Version Information blocks for Versions 7+
        if (ver >= 7) {
            let vRem = ver << 12;
            for (let i = 17; i >= 12; i--) {
                if ((vRem >> i) & 1) vRem ^= 0x1f25 << (i - 12);
            }
            const verBits = (ver << 12) | vRem;
            for (let i = 0; i < 18; i++) {
                const b = (verBits >> i) & 1;
                const r = Math.floor(i / 3);
                const c = (size - 11) + (i % 3);
                grid[r][c] = b;
                reserved[r][c] = 1;
                grid[c][r] = b;
                reserved[c][r] = 1;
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
                    const bit = bitIdx < totalBits ? ((interleaved[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) : 0;
                    bitIdx++;
                    grid[r][c] = bit;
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
            for (let r = 0; r < size; r++) {
                let run = 1;
                for (let c = 1; c < size; c++) {
                    if (valAt(r, c) === valAt(r, c - 1)) run++;
                    else { if (run >= 5) penalty += run - 2; run = 1; }
                }
                if (run >= 5) penalty += run - 2;
            }
            for (let c = 0; c < size; c++) {
                let run = 1;
                for (let r = 1; r < size; r++) {
                    if (valAt(r, c) === valAt(r - 1, c)) run++;
                    else { if (run >= 5) penalty += run - 2; run = 1; }
                }
                if (run >= 5) penalty += run - 2;
            }
            if (penalty < bestPenalty) {
                bestPenalty = penalty;
                bestMask = mask;
            }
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
        for (let i = 14; i >= 10; i--) {
            if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
        }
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
        const quiet = 4; // ISO/IEC 18004 standard 4-module quiet zone
        const total = n + quiet * 2;
        const rects = [];
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (grid[r][c]) {
                    rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
                }
            }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Payment QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#050d1e">${rects.join("")}</g></svg>`;
    }

    async function runCoreSelfTest() {
        const keys = K();
        await keys.runKeysSelfTest();
        await getEmptyPorSubtreeHashes();
        const sampleAddr = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
        const sampleSpk = keys.addressToP2trSpk(sampleAddr);
        const alloc = allocateRunestoneNahOutputs([{ value: 330n, scriptPubKey: sampleSpk }], 5000n);
        if (alloc.status !== "NONE" || alloc.alloc.get(0) !== 5000n) {
            throw new Error("Runestone allocation self-test failed.");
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

        const v7Uri = encodeMarkdownSafeNahUri({
            recipientAddress: sampleAddr,
            stationUrl: "https://station.nahkahmotors.com",
            memo: "SN (v4.2)"
        });
        if (v7Uri.includes("(") || v7Uri.includes(")")) {
            throw new Error("Markdown-safe URI parenthesis encoding self-test failed.");
        }
        const qrV7 = buildQrMatrix(`https://pay.nahkahmotors.com/#${v7Uri}`);
        if (qrV7.length < 45) {
            throw new Error("QR Version 7+ matrix self-test failed.");
        }
        return true;
    }

    const coreApi = {
        EXPLORER_API_BASE,
        MEMPOOL_API_BASE,
        MAX_NAH_SUPPLY: K().MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY: K().MAX_SATS_SUPPLY,
        MAX_SEND_FEE_PPM: K().MAX_SEND_FEE_PPM,
        INTERNAL_CARRIER_SATS: K().INTERNAL_CARRIER_SATS,
        EXTERNAL_CARRIER_SATS: K().EXTERNAL_CARRIER_SATS,
        MIN_BTC_CHANGE_SATS: K().MIN_BTC_CHANGE_SATS,
        MIN_USER_SAT_UTXO: K().MIN_USER_SAT_UTXO,
        MAX_SAFE_MINER_FEE_SATS: K().MAX_SAFE_MINER_FEE_SATS,
        MAX_DEPOSIT_MINER_FEE_SATS: K().MAX_DEPOSIT_MINER_FEE_SATS,
        MIN_RELAY_FEERATE_SAT_VB: K().MIN_RELAY_FEERATE_SAT_VB,
        MAX_FEERATE_SAT_VB: K().MAX_FEERATE_SAT_VB,
        MIN_L1_CONFIRMATIONS: K().MIN_L1_CONFIRMATIONS,
        MAX_DEPOSIT_PACKETS_PER_TX: K().MAX_DEPOSIT_PACKETS_PER_TX,
        MAX_USER_SAT_INPUTS_PER_WITHDRAW: K().MAX_USER_SAT_INPUTS_PER_WITHDRAW,
        HTTP_CEREMONY_TIMEOUT_MS: K().HTTP_CEREMONY_TIMEOUT_MS,
        POR_PROOF_MAX_AGE_SEC,
        escapeHtml: K().escapeHtml,
        utf8Bytes: K().utf8Bytes,
        truncateUtf8Str: K().truncateUtf8Str,
        isHexStr: K().isHexStr,
        isEvenHexStr: K().isEvenHexStr,
        bytesToHex: K().bytesToHex,
        hexToBytes: K().hexToBytes,
        zeroize: K().zeroize,
        cmpBigAsc: K().cmpBigAsc,
        cmpBigDesc: K().cmpBigDesc,
        parseNonNegBigInt: K().parseNonNegBigInt,
        parseStrictNahAmount: K().parseStrictNahAmount,
        computeOperatorFeeNah: K().computeOperatorFeeNah,
        toJsonSafeInt: K().toJsonSafeInt,
        formatNahInt: K().formatNahInt,
        formatReceiptMatchCode: K().formatReceiptMatchCode,
        isValidP2trAddress: K().isValidP2trAddress,
        ensureNumsColdAddress: K().ensureNumsColdAddress,
        getNumsColdAddress: K().getNumsColdAddress,
        getForbiddenRecipientReason: K().getForbiddenRecipientReason,
        explainInvalidRecipientAddress: K().explainInvalidRecipientAddress,
        normalizeStationUrl: K().normalizeStationUrl,
        normalizeOptionalStationUrl: K().normalizeOptionalStationUrl,
        coerceStationInputUrl: K().normalizeStationInputUrl ? K().normalizeStationInputUrl : K().coerceStationInputUrl,
        isLoopbackStationUrl: K().isLoopbackStationUrl,
        inspectStationUrlBinding: K().inspectStationUrlBinding,
        encodeNahPaymentUri: encodeMarkdownSafeNahUri,
        encodeNahWebQrUrl: K().encodeNahWebQrUrl,
        unwrapNahPaymentInput: K().unwrapNahPaymentInput,
        decodeNahPaymentUri: K().decodeNahPaymentUri,
        tryParseNahInput: K().tryParseNahInput,
        ensureWordlistReady: K().ensureWordlistReady,
        isOfflineReady: K().isOfflineReady,
        matchBip39WordsByPrefix: K().matchBip39WordsByPrefix,
        getValidNextBip39Letters: K().getValidNextBip39Letters,
        validateMnemonic: K().validateMnemonic,
        evaluatePasswordStrength: K().evaluatePasswordStrength,
        hasStoredVault: K().hasStoredVault,
        isSessionUnlocked: K().isSessionUnlocked,
        refreshSessionTimeout: K().refreshSessionTimeout,
        lockSessionRamKey: K().lockSessionRamKey,
        wipeStoredVaultAndSession: K().wipeStoredVaultAndSession,
        importAndEncryptTaprootWallet: K().importAndEncryptTaprootWallet,
        unlockStoredTaprootWallet: K().unlockStoredTaprootWallet,
        buildSignedStationAuth: K().buildSignedStationAuth,
        markSessionOutpointsSpent,
        clearSessionOutpointsSpent,
        isSessionOutpointSpent,
        fetchJsonWithTimeout,
        fetchMempoolTipHeight,
        fetchNahIndexerTipHeight,
        fetchMempoolTxHex,
        parseRawBitcoinTx,
        computeRawTxid,
        allocateRunestoneNahOutputs,
        isOpenRunestoneOutpoint,
        verifyPaymentReceipt,
        verifyPorRootEnvelope,
        verifyPorMerkleSumProof,
        fetchCrossVerifiedL1Coins,
        verifyIndependentVaultL1Nah,
        synthesizeReserveHealth,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        snapshotColdAddressBaseline,
        detectColdAddressMempoolNah,
        buildQrSvgHtml,
        runCoreSelfTest
    };

    Object.freeze(coreApi);
    window.NahPayCore = coreApi;
})();
