// nah-pay-core.js (v5.6) — Layer 1B: SegWit Wire, Runestones, Sparse Merkle-Sum PoR & Timechain Builders

(function () {
    "use strict";

    const BUILD_ID = "5.6";
    const baseKeysApi = window.NahPayKeys;
    const L1 = window.__NahPayL1;
    if (!baseKeysApi || !L1) {
        throw new Error("Wallet key module (nah-pay-keys.js) must load before nah-pay-core.js.");
    }
    delete window.__NahPayL1;
    baseKeysApi.assertBuildVersion(L1, "nah-pay-core.js (L1 bridge)");

    const {
        PROTOCOL_TAG_V, NAH_RUNE_BLOCK, NAH_RUNE_TX,
        INTERNAL_CARRIER_SATS, EXTERNAL_CARRIER_SATS, MIN_BTC_CHANGE_SATS,
        MIN_USER_SAT_UTXO, MAX_SAFE_MINER_FEE_SATS, MAX_DEPOSIT_MINER_FEE_SATS,
        MAX_EXPLORER_TIP_DELTA_BLOCKS,
        POR_LEAF_HASH_TAG, POR_NODE_HASH_TAG, POR_ROOT_DOMAIN_TAG,
        VAULT_BIND_DOMAIN_TAG, PAYMENT_RECEIPT_DOMAIN_TAG,
        readTimedCache, writeTimedCache, isEvenHexStr, cleanHex64,
        bytesToHex, hexToBytes, concatBytes, bytesToBigInt, uint64BigEndianBytes,
        readNahFieldBig, hasMinTimechainConfs, parseOutpointFields,
        sha256, sha256d, taggedHash, taggedProtocolDigest, verifySchnorrHex,
        decodeP2trAddress, addressToP2trSpk, spkToP2trAddress,
        ensureNumsColdAddress, getNumsColdAddress,
        fetchJsonWithTimeout, fetchTextWithTimeout,
        signTaprootDigestsWithSession, runKeysSelfTest
    } = L1;

    const {
        MAX_NAH_SUPPLY, MAX_SATS_SUPPLY, MIN_RELAY_FEERATE_SAT_VB, MAX_FEERATE_SAT_VB,
        MAX_DEPOSIT_PACKETS_PER_TX, MAX_USER_SAT_INPUTS_PER_WITHDRAW,
        putBoundedLru, utf8Bytes, isHexStr, cmpBigAsc, cmpBigDesc,
        parseNonNegBigInt, nahBig, parseStrictNahAmount, toJsonSafeInt,
        formatNahInt, formatSatsInt, isValidP2trAddress,
        normalizeOptionalStationUrl, requestRawWithTimeout
    } = baseKeysApi;

    // --- 1. EXPLORER ENDPOINTS, PROTOCOL BOUNDS & BOUNDED CACHES ---
    const EXPLORER_API_BASE = "https://api.nahkahmotors.com/api/v1";
    const MEMPOOL_API_BASE = "https://mempool.space/api";
    const PAGINATION_FLAG_KEYS = ["has_more", "truncated", "next_cursor", "next", "next_page", "next_offset"];
    const TIP_HEIGHT_KEYS = [
        "synced_height", "synced_block", "last_synced_height", "last_synced_block",
        "tip_height", "block_height", "height", "nah_tip", "btc_tip",
        "last_indexed_block", "sync_height", "blocks"
    ];
    const RUNE_BLOCK_NUM = Number(NAH_RUNE_BLOCK);

    const MAX_U128 = (1n << 128n) - 1n;
    const MAX_U64 = (1n << 64n) - 1n;
    const MAX_U32 = (1n << 32n) - 1n;
    const MAX_OP_RETURN_RELAY_BYTES = 83;
    const MAX_VAULT_MEMPOOL_DEPTH = 4;
    const MAX_DEPOSIT_ANCESTOR_FETCHES = 64;
    const MAX_PAGINATED_FEE_PROBES = 16;
    const NAH_CORE_UNDO_WINDOW_SAFE_BLOCKS = 140;
    const POR_PROOF_MAX_AGE_SEC = 900;
    const POR_SEQ_MAX_TRACKED = 64;
    const MONO_SEQ_ROLLBACK_GRACE_MS = 30000;

    const TX_CACHE_TTL_MS = 20000;
    const ADDR_CACHE_TTL_MS = 8000;
    const DUAL_SNAP_CACHE_TTL_MS = 3000;
    const STATUS_CACHE_TTL_MS = 5000;
    const TIP_CACHE_TTL_MS = 6000;
    const POS_TRACE_CACHE_TTL_MS = 60 * 60 * 1000;
    const TX_CACHE_MAX = 512;

    const MEMPOOL_TX_CACHE = new Map();
    const MEMPOOL_HEX_CACHE = new Map();
    const MEMPOOL_STATUS_CACHE = new Map();
    const MEMPOOL_OUTSPEND_CACHE = new Map();
    const NAH_TX_CACHE = new Map();
    const NAH_ADDR_CACHE = new Map();
    const DUAL_SNAP_CACHE = new Map();
    const DUAL_SNAP_INFLIGHT = new Map();
    const POS_TX_TRACE_CACHE = new Map();
    const POR_SEQ_TRACKER = new Map();
    const POR_SEQ_MONO_TRACKER = new Map();

    const TIP_CACHES = {
        mempool: { value: 0, fetchedAt: 0 },
        nah: { value: 0, fetchedAt: 0 }
    };

    let emptyPorSubtreePromise = null;
    let spentSessionOutpoints = new Set();

    const cenotaph = () => ({ status: "CENOTAPH", alloc: new Map(), openVouts: new Set() });
    const traceRes = (nah = 0n, ok = false, vaultBackedNah = 0n, confirmed3 = false, blockHeight = 0) => ({
        nah, ok, vaultBackedNah, confirmed3, blockHeight
    });
    const makePorResult = (ok, reason = "Verified", totalLiabilitiesNah = 0n, porSeq = 0, equivocation = false) => ({
        ok: Boolean(ok),
        equivocation: Boolean(equivocation),
        totalLiabilitiesNah,
        porSeq,
        reason
    });

    function extractConfirmedBlockHeight(obj, tipHeight = 0) {
        if (!obj || typeof obj !== "object") return 0;
        const stSub = (obj.status && typeof obj.status === "object") ? obj.status : null;
        const rawConf = (stSub && "confirmed" in stSub) ? stSub.confirmed : obj.confirmed;
        if (rawConf === false) return 0;
        for (const cand of [
            stSub && stSub.block_height,
            obj.block_height,
            obj.blockHeight,
            obj.created_height,
            obj.height
        ]) {
            const parsed = parseNonNegBigInt(cand, 100000000n);
            if (parsed !== null && parsed > 0n) return Number(parsed);
        }
        const confs = parseNonNegBigInt(obj.confirmations, 100000000n);
        const tip = Math.floor(Number(tipHeight || 0));
        if (confs !== null && confs > 0n && tip >= RUNE_BLOCK_NUM) {
            return Math.max(1, tip - Number(confs) + 1);
        }
        return 0;
    }

    function normalizeFeeCoin(c) {
        const opInfo = parseOutpointFields(c);
        if (!opInfo) return null;
        return {
            ...opInfo,
            sats: parseNonNegBigInt(c.sats ?? c.sats_value ?? c.value ?? 0, MAX_SATS_SUPPLY) ?? 0n,
            blockHeight: extractConfirmedBlockHeight(c),
            confirmed: c.confirmed !== false
        };
    }

    function formatExplorerUnavailableMessage(err, forVaultProof = false) {
        const status = Number((err && err.status) || 0);
        const rawMsg = String((err && err.message) || "").trim();
        const isRateLimit = Boolean((err && err.isRateLimit) || status === 429 || /^HTTP\s+429\b/i.test(rawMsg));
        if (isRateLimit) {
            return forVaultProof
                ? "Public Bitcoin timechain explorer is busy (rate-limited) — signed 1-for-1 reserve proof verified."
                : "Public Bitcoin timechain explorer is busy (rate-limited) — wait a few seconds and retry.";
        }
        const isRawNetErr = Boolean(
            (err && (err.isRawNetErr || err.isTimeout)) ||
            status >= 400 ||
            /^HTTP\s+\d{3}\b/i.test(rawMsg) ||
            /failed to fetch|load failed|networkerror|network request failed/i.test(rawMsg)
        );
        if (isRawNetErr || !rawMsg) {
            return forVaultProof
                ? "Public Bitcoin timechain explorer temporarily unreachable — signed 1-for-1 reserve proof verified."
                : "Public Bitcoin timechain explorer is temporarily unreachable — check your connection and retry.";
        }
        return rawMsg;
    }

    // --- 2. SESSION OUTPOINT TRACKER & DUAL-EXPLORER CACHED CLIENTS ---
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
        let added = false;
        for (const rawOp of (outpoints || [])) {
            const parsed = parseOutpointFields(rawOp);
            if (parsed) {
                spentSessionOutpoints.add(parsed.outpoint);
                added = true;
            }
        }
        if (added) DUAL_SNAP_CACHE.clear();
    }

    function clearSessionOutpointsSpent() {
        spentSessionOutpoints = new Set();
        DUAL_SNAP_CACHE.clear();
    }

    const isSessionOutpointSpent = (op) => spentSessionOutpoints.has(String(op ?? "").trim().toLowerCase());

    function readPositiveHeightFromObj(d) {
        if (!d || typeof d !== "object" || Array.isArray(d)) return 0;
        for (const k of TIP_HEIGHT_KEYS) {
            const raw = d[k];
            if (raw === null || raw === undefined || typeof raw === "boolean") continue;
            const n = Math.floor(Number(raw));
            if (Number.isSafeInteger(n) && n > 0) return n;
        }
        return 0;
    }

    function readIndexerHeightField(obj) {
        if (!obj || typeof obj !== "object") return 0;
        const direct = readPositiveHeightFromObj(obj);
        if (direct > 0) return direct;
        for (const subKey of ["indexer", "status", "data", "result"]) {
            const nested = readPositiveHeightFromObj(obj[subKey]);
            if (nested > 0) return nested;
        }
        return 0;
    }

    async function fetchCachedJson(cacheMap, cacheKey, ttlMs, url, {
        timeoutMs = 8500,
        isValid = null,
        maxEntries = TX_CACHE_MAX,
        notFoundTtlMs = 0,
        isNotFoundBody = null,
        onNetError = null
    } = {}) {
        const entry = cacheMap.get(cacheKey);
        if (entry) {
            const effTtl = (entry.val && entry.val.notFound && notFoundTtlMs > 0) ? notFoundTtlMs : ttlMs;
            if ((Date.now() - entry.at) <= effTtl) return entry.val;
            cacheMap.delete(cacheKey);
        }
        try {
            const res = await requestRawWithTimeout(url, {}, timeoutMs);
            if (res.status === 404 && notFoundTtlMs > 0) {
                const nf = { notFound: true };
                writeTimedCache(cacheMap, cacheKey, nf, maxEntries);
                return nf;
            }
            if (!res.ok) {
                if (typeof onNetError === "function") onNetError();
                return null;
            }
            const data = await res.json();
            if (data && typeof data === "object") {
                if (notFoundTtlMs > 0 && isNotFoundBody && isNotFoundBody(data)) {
                    const nf = { notFound: true };
                    writeTimedCache(cacheMap, cacheKey, nf, maxEntries);
                    return nf;
                }
                if (!isValid || isValid(data)) {
                    writeTimedCache(cacheMap, cacheKey, data, maxEntries);
                    return data;
                }
            }
            if (typeof onNetError === "function") onNetError();
        } catch (e) {
            if (typeof onNetError === "function") onNetError();
        }
        return null;
    }

    async function fetchCachedTipHeight(slotKey, force, loaderFn, errMsg) {
        const slot = TIP_CACHES[slotKey];
        if (!force && slot.value > 0 && (Date.now() - slot.fetchedAt) < TIP_CACHE_TTL_MS) {
            return slot.value;
        }
        const h = await loaderFn();
        if (!Number.isSafeInteger(h) || h < RUNE_BLOCK_NUM) throw new Error(errMsg);
        slot.value = h;
        slot.fetchedAt = Date.now();
        return h;
    }

    const fetchMempoolTipHeight = (force = false) => fetchCachedTipHeight(
        "mempool",
        force,
        async () => Number((await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/blocks/tip/height`, {}, 9000)).trim()),
        "Bitcoin timechain block height is temporarily unavailable."
    );

    const fetchNahIndexerTipHeight = (force = false) => fetchCachedTipHeight(
        "nah",
        force,
        async () => readIndexerHeightField(await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/status`, {}, 9000)),
        "nah-core block height is temporarily unavailable."
    );

    async function resolveConsensusTipHeight() {
        const [tipHeight, statusNahTip] = await Promise.all([
            fetchMempoolTipHeight().catch(() => 0),
            fetchNahIndexerTipHeight().catch(() => 0)
        ]);
        return (tipHeight > 0 && statusNahTip > 0) ? Math.min(tipHeight, statusNahTip) : (statusNahTip || tipHeight);
    }

    async function fetchMempoolTx(txid, onNetError = null) {
        const clean = cleanHex64(txid);
        return clean
            ? await fetchCachedJson(MEMPOOL_TX_CACHE, clean, TX_CACHE_TTL_MS, `${MEMPOOL_API_BASE}/tx/${clean}`, { timeoutMs: 9000, onNetError })
            : null;
    }

    async function fetchMempoolTxHex(txid, onNetError = null) {
        const clean = cleanHex64(txid);
        if (!clean) return "";
        const cached = readTimedCache(MEMPOOL_HEX_CACHE, clean, TX_CACHE_TTL_MS);
        if (cached) return cached;
        try {
            const hex = (await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/hex`, {}, 9000)).trim().toLowerCase();
            if (isEvenHexStr(hex)) {
                writeTimedCache(MEMPOOL_HEX_CACHE, clean, hex, TX_CACHE_MAX);
                return hex;
            }
        } catch (e) {}
        if (typeof onNetError === "function") onNetError();
        return "";
    }

    async function fetchMempoolTxStatus(txid, onNetError = null) {
        const clean = cleanHex64(txid);
        return clean
            ? await fetchCachedJson(MEMPOOL_STATUS_CACHE, clean, STATUS_CACHE_TTL_MS, `${MEMPOOL_API_BASE}/tx/${clean}/status`, { timeoutMs: 8000, onNetError })
            : null;
    }

    async function fetchMempoolOutspend(txid, vout, onNetError = null) {
        const clean = cleanHex64(txid);
        const vo = Number(vout);
        if (!clean || !Number.isInteger(vo) || vo < 0) return null;
        return await fetchCachedJson(
            MEMPOOL_OUTSPEND_CACHE,
            `${clean}:${vo}`,
            STATUS_CACHE_TTL_MS,
            `${MEMPOOL_API_BASE}/tx/${clean}/outspend/${vo}`,
            { timeoutMs: 8000, isValid: (sp) => typeof sp.spent === "boolean", onNetError }
        );
    }

    async function fetchNahIndexerTx(txid, onNetError = null) {
        const clean = cleanHex64(txid);
        if (!clean) return null;
        return await fetchCachedJson(
            NAH_TX_CACHE,
            clean,
            TX_CACHE_TTL_MS,
            `${EXPLORER_API_BASE}/tx/${clean}`,
            {
                timeoutMs: 8500,
                notFoundTtlMs: STATUS_CACHE_TTL_MS,
                isNotFoundBody: (d) => Boolean(d.error && /not\s*found/i.test(String(d.error))),
                isValid: (d) => !d.error,
                onNetError
            }
        );
    }

    async function fetchNahAddressCached(address, onNetError = null) {
        const normAddr = normalizeExplorerAddress(address);
        if (!normAddr) return null;
        return await fetchCachedJson(
            NAH_ADDR_CACHE,
            normAddr,
            ADDR_CACHE_TTL_MS,
            `${EXPLORER_API_BASE}/address/${encodeURIComponent(normAddr)}`,
            { timeoutMs: 10000, isValid: (d) => Array.isArray(d.utxos), maxEntries: 128, onNetError }
        );
    }

    async function fetchMempoolAddressTxs(address) {
        const clean = normalizeExplorerAddress(address);
        const data = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(clean)}/txs`, {}, 10000);
        return Array.isArray(data) ? data : [];
    }

    // --- 3. SEGWIT WIRE CODEC, TAG-22 RUNESTONE ENGINE & SPARSE MERKLE-SUM POR ---
    function u32le(n) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, n >>> 0, true);
        return b;
    }

    function u64le(valBig) {
        const v = BigInt(valBig);
        if (v < 0n || v > MAX_U64) throw new Error("64-bit output value out of range.");
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, v, true);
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

    const encodeOutpointLE = (txidHex, vout) => concatBytes(hexToBytes(txidHex).reverse(), u32le(vout));
    const encodeTxOutBytes = (valueBig, spkBytes) => concatBytes(u64le(valueBig), encodeVarInt(spkBytes.length), spkBytes);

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
            const value = new DataView(buf.buffer, buf.byteOffset + off, 8).getBigUint64(0, true);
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

    const computeRawTxid = async (rawHex) => bytesToHex((await sha256d(parseRawBitcoinTx(rawHex).baseTxBytes)).reverse());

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
        if (payload === "CENOTAPH") return cenotaph();

        const ints = decodeLeb128Stream(payload);
        if (!ints) return cenotaph();

        const fields = new Map();
        let bodyStart = -1;
        let i = 0;
        while (i < ints.length) {
            const tag = ints[i];
            if (tag === 0n) {
                bodyStart = i + 1;
                break;
            }
            if (i + 1 >= ints.length) return cenotaph();
            const arr = fields.get(tag) || [];
            arr.push(ints[i + 1]);
            fields.set(tag, arr);
            i += 2;
        }
        const edictsFlat = bodyStart >= 0 ? ints.slice(bodyStart) : [];
        if ((edictsFlat.length % 4) !== 0) return cenotaph();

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
        if (flags !== 0n) return cenotaph();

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
            if (premine + (cap * amt) > MAX_U128) return cenotaph();
        }
        for (const k of fields.keys()) {
            if ((k & 1n) === 0n) return cenotaph();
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
            if (bDelta > MAX_U64 || txDelta > MAX_U32 || outVo > BigInt(outs.length)) return cenotaph();
            if (bDelta === 0n) {
                curTx += txDelta;
                if (curTx > MAX_U32) return cenotaph();
            } else {
                curBlock += bDelta;
                if (curBlock > MAX_U64) return cenotaph();
                curTx = txDelta;
            }
            if (curBlock === 0n && curTx > 0n) return cenotaph();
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
        const bh = Math.floor(Number(blockHeight || 0));
        if (bh > 0 && bh < RUNE_BLOCK_NUM) return false;
        try {
            const rawHex = await fetchMempoolTxHex(txid);
            if (!rawHex) return true;
            const parsed = parseRawBitcoinTx(rawHex);
            const vo = Number(vout);
            const rsOpen = allocateRunestoneNahOutputs(parsed.outputs, null);
            return rsOpen.status !== "CENOTAPH" && (rsOpen.openVouts.has(vo) || (rsOpen.alloc.get(vo) ?? 0n) > 0n);
        } catch (e) {
            return true;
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
        if (rawSeq === null || rawSeq === undefined) return makePorResult(true);
        const seq = Number(rawSeq);
        if (!Number.isSafeInteger(seq) || seq < 1) {
            return makePorResult(false, "Invalid reserve proof number.");
        }

        const cleanV = String(vaultAddress || (porMeta && porMeta.vault_address) || "").trim().toLowerCase();
        const canonicalCommit = leafCnt === 0 ? "EMPTY:0:0" : `${rHex}:${totLiabBig.toString()}:${leafCnt}`;
        const viewKey = `${cleanV}#${seq}`;
        const prevView = POR_SEQ_TRACKER.get(viewKey);
        if (prevView && prevView !== canonicalCommit) {
            return makePorResult(false, `Reserve mismatch at proof #${seq}: Station showed two different signed reserve totals.`, 0n, 0, true);
        }
        putBoundedLru(POR_SEQ_TRACKER, viewKey, canonicalCommit, POR_SEQ_MAX_TRACKED);

        const monoKey = `${String(stationPubkeyHex || "").toLowerCase()}|${cleanV}|${normalizeOptionalStationUrl(bindUrl, true)}`;
        const prevMono = POR_SEQ_MONO_TRACKER.get(monoKey);
        if (prevMono && seq < prevMono.maxSeq && reqStartMs > (prevMono.recordedAtMs + MONO_SEQ_ROLLBACK_GRACE_MS)) {
            return makePorResult(false, `Station reserve proof number went backward (#${seq} vs. #${prevMono.maxSeq}).`, 0n, 0, true);
        }
        if (!prevMono || seq > prevMono.maxSeq) {
            putBoundedLru(POR_SEQ_MONO_TRACKER, monoKey, { maxSeq: seq, recordedAtMs: Date.now() }, 32);
        }
        return makePorResult(true);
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
            return makePorResult(true, "Verified", env.totalLiabilitiesBig, env.porSeq, false);
        } catch (err) {
            return makePorResult(false, (err && err.message) || "Station reserve proof check failed.", 0n, 0, Boolean(err && err.isEquivocation));
        }
    }

    async function verifyPorLeafProofDetailed(proof, address, stationPubkeyHex, vaultAddress = "", opts = {}) {
        const fail = (reason, equiv = false) => makePorResult(false, reason, 0n, 0, equiv);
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
            return fail((err && err.message) || "Reserve proof check failed.", Boolean(err && err.isEquivocation));
        }
    }

    // --- 4. TIMECHAIN TRACER, 2-SOURCE SNAPSHOT, TX BUILDERS & STARTUP SELF-TEST ---
    function parseNahIndexerUtxo(u, fallbackAddress = "", tipHeight = 0) {
        const opInfo = parseOutpointFields(u);
        if (!opInfo) return null;
        const nBig = readNahFieldBig(u);
        const satsBig = parseNonNegBigInt(u.sats ?? u.sats_value ?? u.value ?? 0, MAX_SATS_SUPPLY) ?? 0n;
        const bh = extractConfirmedBlockHeight(u, tipHeight);
        const confirmed = Number.isInteger(bh) && bh >= RUNE_BLOCK_NUM;
        return {
            ...opInfo,
            address: normalizeExplorerAddress(u.address ?? fallbackAddress ?? ""),
            nah: nBig,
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

    function createTxTracer(effNahTip = 0, vaultAddress = "", preloadedVaultOps = null, onNetError = null) {
        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const numsColdAddr = getNumsColdAddress();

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
            const hex = await fetchMempoolTxHex(txid, onNetError);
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
            const childNahTx = preloadedChildNahTx !== undefined ? preloadedChildNahTx : (await fetchNahIndexerTx(childTxid, onNetError));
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

            const inNah = readNahFieldBig(inObj);
            const inAddr = String(inObj.address ?? "").trim().toLowerCase();
            return { nah: inNah, vaultBackedNah: (cleanVault && inNah > 0n && inAddr === cleanVault) ? inNah : 0n };
        };

        const resolveTxInput = async (pTxid, pVout, depthLeft, childTxid, childParsed, childNahTx) => {
            const pOp = `${pTxid}:${pVout}`;
            if (preloadedVaultOps && preloadedVaultOps.has(pOp)) {
                const vNah = preloadedVaultOps.get(pOp) ?? 0n;
                return traceRes(vNah, true, vNah, true, 0);
            }
            if (childNahTx && !childNahTx.notFound) {
                const pSt = await fetchMempoolTxStatus(pTxid, onNetError);
                const pBh = extractConfirmedBlockHeight(pSt, effNahTip);
                if (hasMinTimechainConfs(pBh, effNahTip, RUNE_BLOCK_NUM)) {
                    const viaChild = await resolveInputFromIndexedChildTx(childTxid, pTxid, pVout, childParsed, childNahTx);
                    if (viaChild) return traceRes(viaChild.nah, true, viaChild.vaultBackedNah, true, pBh);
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

            const cleanSt = await fetchMempoolTxStatus(clean, onNetError);
            const cleanBh = extractConfirmedBlockHeight(cleanSt, effNahTip);
            const cleanNahTx = (cleanBh >= RUNE_BLOCK_NUM && cleanBh <= effNahTip) ? (await fetchNahIndexerTx(clean, onNetError)) : undefined;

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
                    if (outAddr === cleanVault && outAddr !== numsColdAddr) {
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
            if (!clean || !Number.isInteger(vo) || vo < 0) return traceRes();

            const op = `${clean}:${vo}`;
            if (preloadedVaultOps && preloadedVaultOps.has(op)) {
                const vNah = preloadedVaultOps.get(op) ?? 0n;
                return traceRes(vNah, true, vNah, true, 0);
            }

            const nahTx = await fetchNahIndexerTx(clean, onNetError);
            const nahHeight = (nahTx && !nahTx.notFound) ? extractConfirmedBlockHeight(nahTx, effNahTip) : 0;

            if (nahTx && !nahTx.notFound && nahHeight > 0 && nahHeight < RUNE_BLOCK_NUM) {
                return traceRes(0n, true, 0n, true, nahHeight);
            }

            if (nahTx && !nahTx.notFound && hasMinTimechainConfs(nahHeight, effNahTip, RUNE_BLOCK_NUM) && Array.isArray(nahTx.outputs)) {
                const hit = matchNahIndexerTxOutput(nahTx.outputs, vo);
                if (hit) {
                    if (hit.is_op_return) return traceRes(0n, true, 0n, true, nahHeight);
                    const nahVal = readNahFieldBig(hit);
                    const outAddr = String(hit.address ?? "").trim().toLowerCase();
                    const isVaultOwned = Boolean(cleanVault && nahVal > 0n && outAddr === cleanVault);
                    return traceRes(nahVal, true, isVaultOwned ? nahVal : 0n, true, nahHeight);
                }
            }

            const st = await fetchMempoolTxStatus(clean, onNetError);
            const stBh = extractConfirmedBlockHeight(st, effNahTip);
            if (stBh > 0 && stBh < RUNE_BLOCK_NUM) return traceRes(0n, true, 0n, true, stBh);

            if (hasMinTimechainConfs(stBh, effNahTip, RUNE_BLOCK_NUM) && (!nahTx || nahTx.notFound)) {
                const parsed3 = await getParsedTx(clean);
                if (parsed3) {
                    if (vo >= parsed3.outputs.length || parsed3.outputs[vo].scriptPubKey[0] === 0x6a) {
                        return traceRes(0n, true, 0n, true, stBh);
                    }
                    const rsOpen = allocateRunestoneNahOutputs(parsed3.outputs, null);
                    if (rsOpen.status === "CENOTAPH" || (!rsOpen.openVouts.has(vo) && (rsOpen.alloc.get(vo) ?? 0n) === 0n)) {
                        return traceRes(0n, true, 0n, true, stBh);
                    }
                }

                if (nahTx && nahTx.notFound) {
                    let ownerAddr = (parsed3 && parsed3.outputs[vo]) ? spkToP2trAddress(parsed3.outputs[vo].scriptPubKey) : "";
                    if (!ownerAddr) {
                        const mpTx = await fetchMempoolTx(clean, onNetError);
                        const voObj = (mpTx && Array.isArray(mpTx.vout)) ? mpTx.vout[vo] : null;
                        ownerAddr = normalizeExplorerAddress(voObj && voObj.scriptpubkey_address);
                    }

                    if (ownerAddr) {
                        const [ownerNahData, outspend] = await Promise.all([
                            fetchNahAddressCached(ownerAddr, onNetError),
                            fetchMempoolOutspend(clean, vo, onNetError)
                        ]);
                        if (ownerNahData && Array.isArray(ownerNahData.utxos) && outspend) {
                            for (const rawNu of ownerNahData.utxos) {
                                const p = parseNahIndexerUtxo(rawNu, ownerAddr, effNahTip);
                                if (p && p.outpoint === op && p.nah > 0n) {
                                    const isVaultOwned = Boolean(cleanVault && ownerAddr.toLowerCase() === cleanVault);
                                    return traceRes(p.nah, true, isVaultOwned ? p.nah : 0n, true, stBh);
                                }
                            }

                            const explicitOwnerTip = readIndexerHeightField(ownerNahData);
                            const ownerSyncedTip = explicitOwnerTip >= RUNE_BLOCK_NUM ? explicitOwnerTip : effNahTip;
                            const authoritativeList = stBh <= ownerSyncedTip && !isPaginatedExplorerEnvelope(ownerNahData, ownerNahData.utxos.length);
                            const spTxid = cleanHex64(outspend.txid);
                            const spConf = Boolean(outspend.spent && outspend.status && outspend.status.confirmed);
                            const spBh = spConf ? extractConfirmedBlockHeight(outspend.status, effNahTip) : 0;

                            if (authoritativeList && (!outspend.spent || !spConf || (explicitOwnerTip >= RUNE_BLOCK_NUM && spBh > explicitOwnerTip))) {
                                return traceRes(0n, true, 0n, true, stBh);
                            }
                            if (spConf && spTxid && spBh >= RUNE_BLOCK_NUM && (spBh > ownerSyncedTip || (ownerSyncedTip - spBh) <= NAH_CORE_UNDO_WINDOW_SAFE_BLOCKS)) {
                                const spNahTx = await fetchNahIndexerTx(spTxid, onNetError);
                                if (spNahTx && !spNahTx.notFound) {
                                    const viaSpender = await resolveInputFromIndexedChildTx(spTxid, clean, vo, null, spNahTx);
                                    if (viaSpender) {
                                        return traceRes(viaSpender.nah, true, viaSpender.vaultBackedNah, true, stBh);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (depthLeft <= 0) return traceRes(0n, false, 0n, false, stBh);

            const txTrace = await traceTxOutputs(clean, depthLeft);
            const rawAlloc = txTrace.alloc.get(vo) ?? 0n;
            const vBacked = txTrace.vaultBackedByVout.get(vo) ?? 0n;

            if (txTrace.exact) return traceRes(rawAlloc, true, vBacked, false, stBh);
            if (!txTrace.isCenotaph && rawAlloc === 0n && !txTrace.possibleVouts.has(vo)) {
                return traceRes(0n, true, 0n, false, stBh);
            }
            return traceRes(rawAlloc, false, 0n, false, stBh);
        };

        return { traceOutpointNah, traceTxOutputs };
    }

    async function fetchDualSourceAddressSnapshot(address) {
        const cleanA = String(address ?? "").trim().toLowerCase();
        const cached = readTimedCache(DUAL_SNAP_CACHE, cleanA, DUAL_SNAP_CACHE_TTL_MS);
        if (cached) return cached;

        const existingFlight = DUAL_SNAP_INFLIGHT.get(cleanA);
        if (existingFlight) return await existingFlight;

        const workPromise = (async () => {
            let nahData;
            let statusTip;
            let mpUtxos;
            let tipHeight;
            try {
                [nahData, statusTip, mpUtxos, tipHeight] = await Promise.all([
                    fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(cleanA)}`, {}, 10000),
                    fetchNahIndexerTipHeight().catch(() => 0),
                    fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(cleanA)}/utxo`, {}, 10000),
                    fetchMempoolTipHeight()
                ]);
            } catch (err) {
                const rawMsg = String((err && err.message) || "").trim();
                const status = Number((err && err.status) || 0);
                const netErr = new Error(formatExplorerUnavailableMessage(err, false));
                netErr.status = status;
                netErr.isTimeout = Boolean(err && err.isTimeout);
                netErr.isRateLimit = Boolean(status === 429 || /^HTTP\s+429\b/i.test(rawMsg));
                netErr.isRawNetErr = Boolean(
                    netErr.isTimeout ||
                    status >= 400 ||
                    /^HTTP\s+\d{3}\b/i.test(rawMsg) ||
                    /failed to fetch|load failed|networkerror|network request failed/i.test(rawMsg)
                );
                throw netErr;
            }

            if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos) || !tipHeight) {
                throw new Error("Live Bitcoin timechain check requires both the nah-core verifier and mempool explorer to respond cleanly.");
            }
            writeTimedCache(NAH_ADDR_CACHE, cleanA, nahData, 128);
            const nahPaginated = isPaginatedExplorerEnvelope(nahData, nahData.utxos.length);

            const addrTip = readIndexerHeightField(nahData);
            const nahSyncedTip = (statusTip >= RUNE_BLOCK_NUM && addrTip >= RUNE_BLOCK_NUM)
                ? Math.min(statusTip, addrTip)
                : (statusTip || addrTip);

            if (nahSyncedTip < RUNE_BLOCK_NUM) {
                throw new Error("nah-core block height could not be verified — retry in a few seconds.");
            }
            if (Math.abs(tipHeight - nahSyncedTip) > MAX_EXPLORER_TIP_DELTA_BLOCKS) {
                throw new Error(`nah-core indexer (${nahSyncedTip}) is out of sync with Bitcoin tip (${tipHeight}).`);
            }
            TIP_CACHES.nah = { value: nahSyncedTip, fetchedAt: Date.now() };
            const effNahTip = Math.min(nahSyncedTip, tipHeight);

            const mpMap = new Map();
            const confirmingCoins = [];
            for (const mu of mpUtxos) {
                const opInfo = parseOutpointFields(mu);
                if (!opInfo) continue;
                const rawConf = Boolean(mu.status && mu.status.confirmed);
                const bh = rawConf ? extractConfirmedBlockHeight(mu, effNahTip) : 0;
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
                const p = parseNahIndexerUtxo(nu, cleanA, effNahTip);
                if (!p || p.nah <= 0n) continue;
                allIndexedNahOutpoints.add(p.outpoint);
                if (isSessionOutpointSpent(p.outpoint)) continue;
                const mpEntry = mpMap.get(p.outpoint);
                const idx3Conf = hasMinTimechainConfs(p.blockHeight, effNahTip, RUNE_BLOCK_NUM);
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
                    if (!idx3Conf && effBh >= RUNE_BLOCK_NUM && effBh <= effNahTip) {
                        indexed1to2ConfCoins.push({ ...p, blockHeight: effBh, unspentInMempool: Boolean(mpEntry && mpEntry.rawConfirmed) });
                    }
                }
            }

            const snap = {
                cleanAddress: cleanA,
                tipHeight,
                nahSyncedTip,
                effNahTip,
                nahData,
                nahPaginated,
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
            writeTimedCache(DUAL_SNAP_CACHE, cleanA, snap, 64);
            return snap;
        })();

        DUAL_SNAP_INFLIGHT.set(cleanA, workPromise);
        try { return await workPromise; } finally {
            if (DUAL_SNAP_INFLIGHT.get(cleanA) === workPromise) DUAL_SNAP_INFLIGHT.delete(cleanA);
        }
    }

    async function collectProvenVaultPreloadedOps(snap, cleanVault, markNetError = null) {
        const preloadedVaultOps = new Map(snap.indexed3ConfNahByOp);
        const proven1to2Ops = new Set();
        const provenVaultTxids = new Map();
        const txInputsMemo = new Map();
        let proven1to2UnspentNah = 0n;

        const isProvenVaultOriginTx = async (txid, depthLeft = MAX_VAULT_MEMPOOL_DEPTH) => {
            const cleanTx = cleanHex64(txid);
            if (!cleanTx || depthLeft <= 0) return false;
            if (provenVaultTxids.has(cleanTx)) return provenVaultTxids.get(cleanTx);

            let vaultInputRefs = txInputsMemo.get(cleanTx);
            if (!vaultInputRefs) {
                const mpTx = await fetchMempoolTx(cleanTx, markNetError);
                if (!mpTx || !Array.isArray(mpTx.vin)) {
                    if (markNetError) markNetError();
                    return false;
                }
                vaultInputRefs = [];
                for (const vin of mpTx.vin) {
                    if (!vin || !vin.prevout) {
                        if (markNetError) markNetError();
                        return false;
                    }
                    const pAddr = String(vin.prevout.scriptpubkey_address || "").toLowerCase();
                    if (pAddr === cleanVault) {
                        const opInfo = parseOutpointFields(vin);
                        if (!opInfo) return false;
                        vaultInputRefs.push(opInfo.outpoint);
                    }
                }
                txInputsMemo.set(cleanTx, vaultInputRefs);
            }
            if (!vaultInputRefs.length) {
                provenVaultTxids.set(cleanTx, false);
                return false;
            }

            for (const pOp of vaultInputRefs) {
                if (snap.indexed3ConfNahByOp.has(pOp)) continue;
                const [pTx] = pOp.split(":");
                const pSt = await fetchMempoolTxStatus(pTx, markNetError);
                if (!pSt) return false;
                const pBh = extractConfirmedBlockHeight(pSt, snap.effNahTip);
                if (hasMinTimechainConfs(pBh, snap.effNahTip, 1)) continue;
                if (!(await isProvenVaultOriginTx(pTx, depthLeft - 1))) return false;
                proven1to2Ops.add(pOp);
            }
            provenVaultTxids.set(cleanTx, true);
            return true;
        };

        const ordered12 = snap.indexed1to2ConfCoins.slice().sort((a, b) => (a.blockHeight || 0) - (b.blockHeight || 0));
        for (const c12 of ordered12) {
            if (!(await isProvenVaultOriginTx(c12.txid, MAX_VAULT_MEMPOOL_DEPTH))) continue;
            preloadedVaultOps.set(c12.outpoint, c12.nah);
            if (c12.unspentInMempool) {
                proven1to2UnspentNah += c12.nah;
                proven1to2Ops.add(c12.outpoint);
            }
        }

        return { preloadedVaultOps, proven1to2Ops, proven1to2UnspentNah, ordered12 };
    }

    async function fetchCrossVerifiedTimechainCoins(address) {
        const snap = await fetchDualSourceAddressSnapshot(address);

        const feeCoins = [];
        const paginatedFeeCandidates = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed || isSessionOutpointSpent(op) || snap.allIndexedNahOutpoints.has(op)) continue;
            if (mpEntry.sats < MIN_USER_SAT_UTXO) continue;
            const entry = normalizeFeeCoin({ ...mpEntry, outpoint: op });
            if (!entry) continue;
            if (!snap.nahPaginated || (entry.blockHeight > 0 && entry.blockHeight < RUNE_BLOCK_NUM)) {
                feeCoins.push(entry);
            } else {
                paginatedFeeCandidates.push(entry);
            }
        }

        if (paginatedFeeCandidates.length > 0) {
            paginatedFeeCandidates.sort((a, b) => {
                const aVoutRank = a.vout > 0 ? 0 : 1;
                const bVoutRank = b.vout > 0 ? 0 : 1;
                return aVoutRank !== bVoutRank ? (aVoutRank - bVoutRank) : cmpBigDesc(a.sats, b.sats);
            });
            const feeTracer = createTxTracer(snap.effNahTip);
            for (const cand of paginatedFeeCandidates.slice(0, MAX_PAGINATED_FEE_PROBES)) {
                const tr = await feeTracer.traceOutpointNah(cand.txid, cand.vout, MAX_VAULT_MEMPOOL_DEPTH);
                if (tr.ok && tr.nah === 0n) feeCoins.push(cand);
            }
        }

        let unconfirmedHistNah = 0n;
        for (const h of (snap.nahData.history || [])) {
            if (h && extractConfirmedBlockHeight(h, snap.effNahTip) === 0 && String(h.type || "").toUpperCase() === "RECEIVED") {
                unconfirmedHistNah += readNahFieldBig(h);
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
            nahPaginated: snap.nahPaginated,
            nahCoins: snap.confirmedNahCoins,
            btcFeeCoins: feeCoins,
            confirmingCoins: snap.confirmingCoins,
            incomingConfirmingNah
        };
    }

    async function verifyIndependentVaultTimechainNah(vaultAddress, requiredLiabilitiesBig, stationSyncedTip = 0) {
        await ensureNumsColdAddress();
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        const reqBig = nahBig(requiredLiabilitiesBig ?? 0);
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
                reason: formatExplorerUnavailableMessage(err, true)
            };
        }

        let networkIncomplete = false;
        const markNetError = () => { networkIncomplete = true; };

        const { preloadedVaultOps, proven1to2Ops, proven1to2UnspentNah, ordered12 } = await collectProvenVaultPreloadedOps(
            snap, cleanV, markNetError
        );

        let extraPaginatedVaultNah = 0n;
        let hasUnprobedPaginatedVault = false;
        if (snap.nahPaginated && (snap.confirmedNahTotal + proven1to2UnspentNah) < reqBig) {
            const unindexedConfVault = [];
            for (const [op, mpEntry] of snap.mpMap.entries()) {
                if (
                    mpEntry.confirmed &&
                    mpEntry.blockHeight >= RUNE_BLOCK_NUM &&
                    !snap.allIndexedNahOutpoints.has(op) &&
                    !isSessionOutpointSpent(op)
                ) {
                    unindexedConfVault.push(mpEntry);
                }
            }
            if (unindexedConfVault.length > MAX_PAGINATED_FEE_PROBES) {
                hasUnprobedPaginatedVault = true;
            }
            if (unindexedConfVault.length > 0) {
                const pageTracer = createTxTracer(snap.effNahTip, cleanV, preloadedVaultOps, markNetError);
                for (const cand of unindexedConfVault.slice(0, MAX_PAGINATED_FEE_PROBES)) {
                    const tr = await pageTracer.traceOutpointNah(cand.txid, cand.vout, MAX_VAULT_MEMPOOL_DEPTH);
                    if (tr.ok) {
                        if (tr.nah > 0n) {
                            extraPaginatedVaultNah += tr.nah;
                            preloadedVaultOps.set(cand.outpoint, tr.nah);
                        }
                    } else {
                        hasUnprobedPaginatedVault = true;
                    }
                }
            }
        }

        let zeroConfVaultNah = 0n;
        const pendingVaultEntries = [];
        for (const [op, mpEntry] of snap.mpMap.entries()) {
            if (!mpEntry.confirmed && !snap.confirmedNahByOp.has(op) && !proven1to2Ops.has(op) && !isSessionOutpointSpent(op)) {
                pendingVaultEntries.push(mpEntry);
            }
        }
        if (pendingVaultEntries.length > 0) {
            const tracer = createTxTracer(snap.effNahTip, cleanV, preloadedVaultOps, markNetError);
            for (const item of pendingVaultEntries) {
                const tr = await tracer.traceTxOutputs(item.txid, MAX_VAULT_MEMPOOL_DEPTH);
                zeroConfVaultNah += tr.vaultBackedByVout.get(item.vout) ?? 0n;
            }
        }

        const mempoolVaultNah = proven1to2UnspentNah + zeroConfVaultNah;
        const confirmedVaultNah = snap.confirmedNahTotal + extraPaginatedVaultNah;
        const totalBackedVaultNah = confirmedVaultNah + mempoolVaultNah;
        const coversLiabilities = totalBackedVaultNah >= reqBig;

        if (!coversLiabilities && (networkIncomplete || hasUnprobedPaginatedVault)) {
            const offReason = hasUnprobedPaginatedVault
                ? "Public nah explorer paginated a large Vault coin list — signed 1-for-1 reserve proof verified."
                : "Public Bitcoin timechain explorer rate-limited while verifying active Vault change — signed 1-for-1 reserve proof verified.";
            return {
                ok: false,
                explorerOffline: true,
                tipHeight: snap.tipHeight,
                nahSyncedBlock: snap.nahSyncedTip,
                confirmedVaultNah,
                mempoolVaultNah,
                totalBackedVaultNah,
                coversLiabilities: false,
                reason: offReason
            };
        }

        // Guard against false deficit alarms when a Sovereign Node Station credits a 3-conf deposit 1-4 blocks before public explorers catch up
        if (!coversLiabilities) {
            const stTip = Math.floor(Number(stationSyncedTip || 0));
            const tipLag = stTip - snap.effNahTip;
            if (tipLag >= 1 && tipLag <= MAX_EXPLORER_TIP_DELTA_BLOCKS) {
                const lagEligible12 = ordered12.filter(
                    (c12) => !proven1to2Ops.has(c12.outpoint) &&
                        !preloadedVaultOps.has(c12.outpoint) &&
                        hasMinTimechainConfs(c12.blockHeight, stTip, RUNE_BLOCK_NUM)
                );
                if (lagEligible12.length > 0) {
                    let lagUnspentNah = 0n;
                    let hasSpentLagCoin = false;
                    const lagUnspentOps = new Set();
                    const lagPreloadedOps = new Map(preloadedVaultOps);

                    for (const c12 of lagEligible12) {
                        if (c12.unspentInMempool) {
                            lagUnspentNah += c12.nah;
                            lagUnspentOps.add(c12.outpoint);
                        } else {
                            lagPreloadedOps.set(c12.outpoint, c12.nah);
                            hasSpentLagCoin = true;
                        }
                    }

                    let lagZeroConfNah = zeroConfVaultNah;
                    if (hasSpentLagCoin && pendingVaultEntries.length > 0) {
                        lagZeroConfNah = 0n;
                        const lagTracer = createTxTracer(snap.effNahTip, cleanV, lagPreloadedOps, markNetError);
                        for (const item of pendingVaultEntries) {
                            if (lagUnspentOps.has(item.outpoint)) continue;
                            const tr = await lagTracer.traceTxOutputs(item.txid, MAX_VAULT_MEMPOOL_DEPTH);
                            lagZeroConfNah += tr.vaultBackedByVout.get(item.vout) ?? 0n;
                        }
                    }

                    if ((confirmedVaultNah + proven1to2UnspentNah + lagUnspentNah + lagZeroConfNah) >= reqBig) {
                        return {
                            ok: false,
                            explorerOffline: true,
                            tipHeight: snap.tipHeight,
                            nahSyncedBlock: snap.nahSyncedTip,
                            confirmedVaultNah,
                            mempoolVaultNah,
                            totalBackedVaultNah,
                            coversLiabilities: false,
                            reason: `Public timechain explorer (block ${snap.effNahTip}) is ${tipLag} block${tipLag === 1 ? "" : "s"} behind Station (block ${stTip}) while a mined Vault deposit finalizes — signed reserve proof verified.`
                        };
                    }
                }
            }
        }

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
        const liabBig = nahBig((porMeta && porMeta.por_total_liabilities_nah) ?? 0);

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
            reason = tcCheck.reason || "Bitcoin timechain explorer temporarily unreachable — signed reserve proof verified.";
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
            .map(normalizeFeeCoin)
            .filter((c) => c && !isSessionOutpointSpent(c.outpoint) && c.sats >= MIN_USER_SAT_UTXO)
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
        const provenVault = vaultSnap ? (await collectProvenVaultPreloadedOps(vaultSnap, cleanVault).catch(() => null)) : null;
        const tracer = createTxTracer(effNahTip, cleanVault, provenVault ? provenVault.preloadedVaultOps : null);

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
        let startTipHeight = tipRes.status === "fulfilled" ? Number(tipRes.value || 0) : (TIP_CACHES.mempool.value || 0);

        if (txsRes.status === "fulfilled") {
            for (const tx of txsRes.value) {
                if (!tx || !tx.txid) continue;
                txids.add(String(tx.txid).toLowerCase());
                const bh = extractConfirmedBlockHeight(tx);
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
            const tipHeight = TIP_CACHES.mempool.value || (await fetchMempoolTipHeight().catch(() => 0));
            const anchorHeight = startTipHeight > 0 ? startTipHeight : (tipHeight > 1 ? (tipHeight - 1) : 0);
            for (const tx of txs) {
                if (!tx || !tx.txid) continue;
                const txid = String(tx.txid).toLowerCase();
                if (watchedSet.has(txid) || paidSet.has(txid)) continue;
                const isConf = Boolean(tx.status && tx.status.confirmed);
                if (!isConf) continue;
                const bh = extractConfirmedBlockHeight(tx);
                const blkTime = Number((tx.status && tx.status.block_time) || 0);
                if (anchorHeight > 0 ? (bh > 0 && bh <= anchorHeight) : (startedAtSec === 0 || (blkTime > 0 && blkTime < (startedAtSec - 1800)))) {
                    baseSet.add(txid);
                }
            }
            baseline.ok = true;
        }

        const candidates = [];
        let hasConfirmedCand = false;
        for (const tx of txs) {
            if (!tx || !tx.txid) continue;
            const txid = String(tx.txid).toLowerCase();
            if (baseSet.has(txid) || paidSet.has(txid)) continue;
            const isConf = Boolean(tx.status && tx.status.confirmed);
            const coldBh = isConf ? extractConfirmedBlockHeight(tx) : 0;
            if (watchedSet.has(txid) && !isConf) continue;

            const vouts = Array.isArray(tx.vout) ? tx.vout : [];
            const coldVoutIndices = [];
            for (let voIdx = 0; voIdx < vouts.length; voIdx++) {
                if (String((vouts[voIdx] && vouts[voIdx].scriptpubkey_address) || "").toLowerCase() === cleanCold) {
                    coldVoutIndices.push(voIdx);
                }
            }
            if (coldVoutIndices.length > 0) {
                if (isConf) hasConfirmedCand = true;
                candidates.push({ tx, txid, isConf, coldBh, coldVoutIndices });
            }
        }
        if (!candidates.length) return null;

        const coldIndexedNahByTx = new Map();
        let coldNahTip = 0;
        if (hasConfirmedCand) {
            NAH_ADDR_CACHE.delete(cleanCold);
            const [coldNahData, freshNahTip] = await Promise.all([
                fetchNahAddressCached(cleanCold),
                fetchNahIndexerTipHeight().catch(() => 0)
            ]);
            coldNahTip = readIndexerHeightField(coldNahData) || freshNahTip;
            if (coldNahData && Array.isArray(coldNahData.utxos)) {
                for (const rawNu of coldNahData.utxos) {
                    const p = parseNahIndexerUtxo(rawNu, cleanCold, coldNahTip);
                    if (p && p.nah > 0n) {
                        coldIndexedNahByTx.set(p.txid, (coldIndexedNahByTx.get(p.txid) || 0n) + p.nah);
                    }
                }
            }
        }

        let lazyTracer = null;
        const getTracer = async () => {
            if (!lazyTracer) {
                const effNahTip = await resolveConsensusTipHeight();
                lazyTracer = createTxTracer(effNahTip, cleanVault);
            }
            return lazyTracer;
        };

        const exactBig = BigInt(exactAmountNah || 0n);
        const minBig = BigInt(minAmountNah || 1n);

        for (const { tx, txid, isConf, coldBh, coldVoutIndices } of candidates) {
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
            const nahCoreCaughtUp = !isConf || (coldBh > 0 && coldNahTip >= coldBh);
            const traceCacheKey = `${cleanCold}|${txid}`;
            const cachedTrace = !indexedHit ? readTimedCache(POS_TX_TRACE_CACHE, traceCacheKey, POS_TRACE_CACHE_TTL_MS) : null;

            let coldOutNah = indexedHit ? coldIndexedNahByTx.get(txid) : 0n;
            let traceDefinitive = indexedHit;
            if (!indexedHit) {
                if (cachedTrace && (cachedTrace.coldOutNah > 0n || nahCoreCaughtUp)) {
                    coldOutNah = cachedTrace.coldOutNah;
                    traceDefinitive = true;
                } else {
                    const tr = await (await getTracer()).traceTxOutputs(txid, MAX_VAULT_MEMPOOL_DEPTH);
                    for (const voIdx of coldVoutIndices) coldOutNah += tr.alloc.get(voIdx) ?? 0n;
                    const hasPossibleColdVout = coldVoutIndices.some((voIdx) => tr.possibleVouts.has(voIdx));
                    const structurallyZeroNah = Boolean(!tr.exact && !tr.isCenotaph && !hasPossibleColdVout && coldOutNah === 0n);
                    traceDefinitive = Boolean(structurallyZeroNah || (tr.exact && (coldOutNah > 0n || nahCoreCaughtUp)));
                    if (traceDefinitive) {
                        writeTimedCache(POS_TX_TRACE_CACHE, traceCacheKey, { coldOutNah }, 128);
                    }
                }
            }
            if (coldOutNah <= 0n) {
                if (traceDefinitive && isConf && nahCoreCaughtUp) baseSet.add(txid);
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
                blockHeight: coldBh,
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
            const account = await runKeysSelfTest();
            await getEmptyPorSubtreeHashes();

            const sampleUtxo = parseNahIndexerUtxo({
                txid: "11".repeat(32),
                vout: 1,
                amount_nah: 50000,
                confirmations: 3
            }, account.address, 950102);

            if (
                !isPaginatedExplorerEnvelope({ total: 50 }, 25) ||
                isPaginatedExplorerEnvelope({ utxos: [] }, 0) ||
                readIndexerHeightField({ indexer: { synced_height: 950123 } }) !== 950123 ||
                readIndexerHeightField({ status: { last_synced_height: 950125 } }) !== 950125 ||
                extractConfirmedBlockHeight({ status: { confirmed: true, block_height: 950100 } }) !== 950100 ||
                extractConfirmedBlockHeight({ status: { confirmed: false, block_height: 950100 } }) !== 0 ||
                extractConfirmedBlockHeight({ confirmations: 3 }, 950102) !== 950100 ||
                !sampleUtxo || sampleUtxo.nah !== 50000n || sampleUtxo.blockHeight !== 950100 || !sampleUtxo.confirmed ||
                !formatExplorerUnavailableMessage({ status: 429, message: "HTTP 429" }, true).includes("rate-limited")
            ) {
                throw new Error("Explorer pagination, tip-height & error-translation self-test failed.");
            }

            const sampleSpk = addressToP2trSpk(account.address);
            const rsExact = allocateRunestoneNahOutputs([
                { value: 0n, scriptPubKey: encodeNahRunestoneSpk([{ amount: 100000n, outputIndex: 1 }], 3, 0) },
                { value: 330n, scriptPubKey: sampleSpk },
                { value: 1200n, scriptPubKey: sampleSpk }
            ], null);
            if (rsExact.openVouts.size !== 0 || rsExact.alloc.get(1) !== 100000n) {
                throw new Error("Runestone Tag 22 pointer self-test failed.");
            }

            const r1 = recordAndCheckPorSeq(account.outputPubkeyHex, account.address, "", { por_seq: 1 }, 0, 0n, "aa".repeat(32));
            const r2 = recordAndCheckPorSeq(account.outputPubkeyHex, account.address, "", { por_seq: 1 }, 0, 0n, "bb".repeat(32));
            POR_SEQ_TRACKER.delete(`${account.address}#1`);
            POR_SEQ_MONO_TRACKER.delete(`${account.outputPubkeyHex}|${account.address}|`);
            if (!r1.ok || !r2.ok) {
                throw new Error("Empty-tree PoR sequence tracker self-test failed.");
            }

            const depNoBtcChg = planPocketDepositTx({
                userAddress: account.address,
                vaultAddress: getNumsColdAddress(),
                amountNah: 200000n,
                nahCoins: [{ outpoint: `${"11".repeat(32)}:1`, txid: "11".repeat(32), vout: 1, nah: 200000n, sats: 546n }],
                btcFeeCoins: [],
                feerateSatVb: 1.0
            });
            const depWithBtcChg = planPocketDepositTx({
                userAddress: account.address,
                vaultAddress: getNumsColdAddress(),
                amountNah: 100000n,
                nahCoins: [{ outpoint: `${"11".repeat(32)}:1`, txid: "11".repeat(32), vout: 1, nah: 250000n, sats: 546n }],
                btcFeeCoins: [{ outpoint: `${"22".repeat(32)}:0`, txid: "22".repeat(32), vout: 0, sats: 10000n }],
                feerateSatVb: 2.0
            });
            if (
                !depNoBtcChg.ok || depNoBtcChg.outputs.length !== 2 || depNoBtcChg.feeSats !== 216n ||
                !depWithBtcChg.ok || depWithBtcChg.outputs.length !== 4 || depWithBtcChg.changeNah !== 150000n
            ) {
                throw new Error("Deposit transaction planner self-test failed.");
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

    window.NahPayKeys = Object.freeze({
        ...baseKeysApi,
        markSessionOutpointsSpent,
        clearSessionOutpointsSpent,
        fetchMempoolTipHeight,
        fetchNahIndexerTipHeight,
        isOpenRunestoneOutpoint,
        verifyPaymentReceipt,
        verifyPorRootDetailed,
        verifyPorLeafProofDetailed,
        fetchCrossVerifiedTimechainCoins,
        verifyIndependentVaultTimechainNah,
        synthesizeReserveHealth,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        snapshotColdAddressBaseline,
        detectColdAddressMempoolNah,
        runSelfTest
    });
})();
