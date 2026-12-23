// ============================================================================
// NAH-PAY-CORE.JS (v4.0): LAYER 1B — RUNESTONES, POR, L1 VERIFIERS & QR SVG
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
    const MAX_SPACERS = (1n << 27n) - 1n;
    const MAX_VAULT_MEMPOOL_DEPTH = 4;
    const MAX_DEPOSIT_ANCESTOR_FETCHES = 64;
    const POR_PROOF_MAX_AGE_SEC = 900;
    const POR_SEQ_MAX_TRACKED = 64;

    const TX_CACHE_TTL_MS = 20000;
    const STATUS_CACHE_TTL_MS = 5000;
    const TIP_CACHE_TTL_MS = 6000;
    const TX_CACHE_MAX = 512;

    const MEMPOOL_TX_CACHE = new Map();
    const MEMPOOL_HEX_CACHE = new Map();
    const MEMPOOL_STATUS_CACHE = new Map();
    const NAH_TX_CACHE = new Map();
    const POR_SEQ_TRACKER = new Map();

    let cachedMempoolTip = { value: 0, fetchedAt: 0 };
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
            const oldestKey = map.keys().next().value;
            map.delete(oldestKey);
        }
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
        const txt = (await fetchTextWithTimeout(`${MEMPOOL_API_BASE}/blocks/tip/height`, {}, 7000)).trim();
        const h = Number(txt);
        if (!Number.isSafeInteger(h) || h < Number(keys.NAH_RUNE_BLOCK)) {
            throw new Error("Bitcoin timechain tip height unavailable.");
        }
        cachedMempoolTip = { value: h, fetchedAt: Date.now() };
        return h;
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
            const st = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/tx/${clean}/status`, {}, 7000);
            if (st && typeof st === "object") {
                writeTimedCache(MEMPOOL_STATUS_CACHE, clean, st);
                return st;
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
            const data = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/tx/${clean}`, {}, 8000);
            if (data && typeof data === "object" && !data.error) {
                writeTimedCache(NAH_TX_CACHE, clean, data);
                return data;
            }
        } catch (e) {}
        return null;
    }

    async function fetchMempoolAddressTxs(address) {
        const clean = String(address ?? "").trim().toLowerCase();
        const data = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(clean)}/txs`, {}, 10000);
        return Array.isArray(data) ? data : [];
    }

    // --- 2. RAW BITCOIN TX PARSER & CANONICAL ORD 0x6a5d RUNESTONE DECODER ---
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
            return keysConcat(chunks);
        }
        return null;
    }

    function keysConcat(chunks) {
        const keys = K();
        return keys.concatBytes(...chunks);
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

    // --- 3. RECEIPT & 256-BIT SPARSE MERKLE-SUM POR VERIFICATION (WITH EQUIVOCATION CHECK) ---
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

            const emptyLeaf = await keys.taggedHash(keys.POR_LEAF_HASH_TAG, keys.utf8Bytes("EMPTY"));
            const emptyTree = new Array(257);
            emptyTree[256] = emptyLeaf;
            for (let d = 255; d >= 0; d--) {
                emptyTree[d] = await keys.taggedHash(
                    keys.POR_NODE_HASH_TAG,
                    new Uint8Array([d]),
                    emptyTree[d + 1], keys.uint64BigEndianBytes(0n),
                    emptyTree[d + 1], keys.uint64BigEndianBytes(0n)
                );
            }

            const foldEmpty = async (hash32, sumBig, fromDepth, toDepth) => {
                let curH = hash32;
                for (let d = fromDepth - 1; d >= toDepth; d--) {
                    const bit = (keyInt >> BigInt(255 - d)) & 1n;
                    const sibH = emptyTree[d + 1];
                    const z8 = keys.uint64BigEndianBytes(0n);
                    const s8 = keys.uint64BigEndianBytes(sumBig);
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
                curH = emptyLeaf;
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

    // --- 4. INDEPENDENT BITCOIN TIMECHAIN RUNESTONE TRACER & 1-FOR-1 VAULT CHECKER ---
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
        const bh = Number(u.height ?? u.block_height ?? u.created_height ?? 0);
        // Require confirmed block >= 946,855 so height: 0 or omitted-height mempool entries cannot pose as confirmed
        const confirmed = u.confirmed !== false && Number.isInteger(bh) && bh >= Number(keys.NAH_RUNE_BLOCK);
        return {
            outpoint: `${txid}:${vout}`,
            txid,
            vout,
            address: String(u.address ?? fallbackAddress ?? "").trim().toLowerCase(),
            nah: nahBig,
            sats: satsBig,
            blockHeight: bh,
            confirmed
        };
    }

    function createTxTracer(effNahTip = 0) {
        const keys = K();
        const txMemo = new Map();
        const parsedTxMemo = new Map();
        const nahTxMemo = new Map();
        const mempoolTxMemo = new Map();
        const statusMemo = new Map();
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

        const getNahTx = async (txid) => {
            if (nahTxMemo.has(txid)) return nahTxMemo.get(txid);
            const data = await fetchNahIndexerTx(txid);
            nahTxMemo.set(txid, data);
            return data;
        };

        const getMpTx = async (txid) => {
            if (mempoolTxMemo.has(txid)) return mempoolTxMemo.get(txid);
            const data = await fetchMempoolTx(txid);
            mempoolTxMemo.set(txid, data);
            return data;
        };

        const getTxStatusCached = async (txid) => {
            if (statusMemo.has(txid)) return statusMemo.get(txid);
            const st = await fetchMempoolTxStatus(txid);
            statusMemo.set(txid, st);
            return st;
        };

        const traceTxOutputs = async (txid, depthLeft) => {
            const clean = String(txid ?? "").trim().toLowerCase();
            if (!/^[0-9a-f]{64}$/.test(clean)) {
                return { alloc: new Map(), openVouts: new Set(), exact: false, hasVaultAncestor: false, vaultBackedNah: 0n };
            }
            const memoKey = `${clean}:${depthLeft}`;
            if (txMemo.has(memoKey)) return txMemo.get(memoKey);

            const empty = { alloc: new Map(), openVouts: new Set(), exact: false, hasVaultAncestor: false, vaultBackedNah: 0n };
            if (depthLeft <= 0) return empty;

            const parsed = await getParsedTx(clean);
            if (!parsed) {
                txMemo.set(memoKey, empty);
                return empty;
            }

            let totalInNah = 0n;
            let totalVaultBackedInNah = 0n;
            let exactInputs = true;
            let hasVaultAncestor = false;
            const inputVoutMeta = [];

            for (const inp of parsed.inputs) {
                const pTx = inp.txid.toLowerCase();
                const pVo = inp.vout;
                const pRes = await traceOutpointNah(pTx, pVo, depthLeft - 1, {
                    allowVaultAncestor: true,
                    callerDepth: depthLeft
                });
                inputVoutMeta.push(pRes);
                if (pRes.hasVaultAncestor) hasVaultAncestor = true;
                if (pRes.ok) {
                    totalInNah += pRes.nah;
                    if (pRes.hasVaultAncestor) totalVaultBackedInNah += pRes.nah;
                } else {
                    exactInputs = false;
                }
            }

            const rs = allocateCappedRunestoneOutputs(parsed.outputs, totalInNah, exactInputs);
            const openVouts = allocateRunestoneNahOutputs(parsed.outputs, null).openVouts;

            // Compute exact transaction-level Vault-backed cap so co-spent external RBF
            // transactions cannot double-count or amplify confirmed Vault backing
            let nonVaultOutNah = 0n;
            const vaultOutVouts = [];
            for (const [vo, amt] of rs.alloc.entries()) {
                const outObj = parsed.outputs[vo];
                const outAddr = outObj ? spkToP2trAddress(outObj.scriptPubKey) : "";
                if (outAddr && outAddr === keys.getNumsColdAddress()) {
                    nonVaultOutNah += amt;
                } else if (outObj && outObj.scriptPubKey && outObj.scriptPubKey[0] !== 0x6a) {
                    vaultOutVouts.push({ vo, amt, addr: outAddr });
                } else {
                    nonVaultOutNah += amt;
                }
            }
            const vaultCapTotal = totalVaultBackedInNah > nonVaultOutNah
                ? (totalVaultBackedInNah - nonVaultOutNah)
                : 0n;

            const result = {
                alloc: rs.alloc,
                openVouts,
                exact: Boolean(exactInputs && rs.status !== "CENOTAPH"),
                hasVaultAncestor,
                vaultBackedNah: vaultCapTotal,
                vaultOutVouts,
                inputVoutMeta
            };
            txMemo.set(memoKey, result);
            return result;
        };

        const traceOutpointNah = async (txid, vout, depthLeft = MAX_VAULT_MEMPOOL_DEPTH, opts = {}) => {
            const clean = String(txid ?? "").trim().toLowerCase();
            const vo = Number(vout);
            if (!/^[0-9a-f]{64}$/.test(clean) || !Number.isInteger(vo) || vo < 0) {
                return { nah: 0n, ok: false, hasVaultAncestor: false, confirmed: false, blockHeight: 0 };
            }

            const nahTx = await getNahTx(clean);
            const nahHeight = nahTx ? Number(nahTx.height ?? 0) : 0;

            // Pre-Runes Bitcoin timechain outputs (1 <= height < 946,855) carry 0 nah
            if (nahTx && Number.isInteger(nahHeight) && nahHeight > 0 && nahHeight < Number(keys.NAH_RUNE_BLOCK)) {
                return { nah: 0n, ok: true, hasVaultAncestor: false, confirmed: true, blockHeight: nahHeight };
            }

            // Only trust indexed nah_utxos outputs when height is within the verified nah_core tip window
            const withinSyncedNahTip = !effNahTip || (nahHeight > 0 && nahHeight <= effNahTip);
            if (nahTx && withinSyncedNahTip && Array.isArray(nahTx.outputs)) {
                const hit = nahTx.outputs.find((o) => Number(o.vout) === vo);
                if (hit) {
                    const nahVal = keys.parseNonNegBigInt(hit.nah ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
                    return { nah: nahVal, ok: true, hasVaultAncestor: nahVal > 0n, confirmed: true, blockHeight: nahHeight };
                }
            }

            const st = await getTxStatusCached(clean);
            if (st && st.confirmed && Number(st.block_height) > 0 && Number(st.block_height) < Number(keys.NAH_RUNE_BLOCK)) {
                return { nah: 0n, ok: true, hasVaultAncestor: false, confirmed: true, blockHeight: Number(st.block_height) };
            }

            if (st && st.confirmed && Number(st.block_height) >= Number(keys.NAH_RUNE_BLOCK)) {
                const mpTx = await getMpTx(clean);
                if (mpTx && Array.isArray(mpTx.vout) && mpTx.vout[vo]) {
                    const spkHex = String(mpTx.vout[vo].scriptpubkey ?? "").toLowerCase();
                    if (spkHex.startsWith("6a")) {
                        return { nah: 0n, ok: true, hasVaultAncestor: false, confirmed: true, blockHeight: Number(st.block_height) };
                    }
                }
            }

            if (depthLeft <= 0) {
                return { nah: 0n, ok: false, hasVaultAncestor: false, confirmed: Boolean(st && st.confirmed), blockHeight: Number((st && st.block_height) || 0) };
            }

            const txTrace = await traceTxOutputs(clean, depthLeft);
            const rawAlloc = txTrace.alloc.get(vo) ?? 0n;
            const isOpen = txTrace.openVouts.has(vo);

            if (txTrace.hasVaultAncestor && txTrace.vaultOutVouts && txTrace.vaultOutVouts.length > 0) {
                let sumVaultOut = 0n;
                for (const item of txTrace.vaultOutVouts) sumVaultOut += item.amt;
                const cappedNah = (sumVaultOut > txTrace.vaultBackedNah && sumVaultOut > 0n)
                    ? ((rawAlloc * txTrace.vaultBackedNah) / sumVaultOut)
                    : rawAlloc;
                return {
                    nah: cappedNah,
                    ok: true,
                    hasVaultAncestor: true,
                    confirmed: false,
                    blockHeight: 0
                };
            }

            if (rawAlloc > 0n) {
                return {
                    nah: rawAlloc,
                    ok: txTrace.exact,
                    hasVaultAncestor: false,
                    confirmed: false,
                    blockHeight: 0
                };
            }
            if (!isOpen && txTrace.exact) {
                return { nah: 0n, ok: true, hasVaultAncestor: false, confirmed: false, blockHeight: 0 };
            }
            return { nah: 0n, ok: false, hasVaultAncestor: false, confirmed: false, blockHeight: 0 };
        };

        return { traceOutpointNah, traceTxOutputs };
    }

    async function fetchCrossVerifiedL1Coins(address, stationUrl = "", satHints = [], isCloudExplorer = false) {
        const keys = K();
        const cleanA = String(address ?? "").trim().toLowerCase();
        const hintList = Array.isArray(satHints) ? satHints.map((s) => String(s).trim().toLowerCase()) : [];
        const hintSet = new Set(hintList);

        let nahData = { utxos: [], history: [], synced_block: 0 };
        try {
            const d = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(cleanA)}`, {}, 10000);
            if (d && typeof d === "object") nahData = d;
        } catch (e) {}

        let mpUtxos = [];
        try {
            const u = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(cleanA)}/utxo`, {}, 10000);
            if (Array.isArray(u)) mpUtxos = u;
        } catch (e) {}

        let stationCoins = null;
        if (stationUrl) {
            try {
                const q = hintList.length ? `?sat_hints=${encodeURIComponent(hintList.slice(0, 32).join(","))}` : "";
                stationCoins = await fetchJsonWithTimeout(`${stationUrl}/station/v1/coins/${encodeURIComponent(cleanA)}${q}`, {}, 10000);
            } catch (e) {
                stationCoins = null;
            }
        }

        const tipHeight = await fetchMempoolTipHeight().catch(() => 0);
        const nahSyncedBlock = Number(nahData.synced_block || nahData.block_height || 0);
        const effNahTip = (nahSyncedBlock > 0 && tipHeight > 0) ? Math.min(nahSyncedBlock, tipHeight) : (nahSyncedBlock || tipHeight);

        const mpMap = new Map();
        const confirmingCoins = [];
        for (const mu of mpUtxos) {
            const op = `${String(mu.txid).toLowerCase()}:${Number(mu.vout)}`;
            const conf = Boolean(mu.status && mu.status.confirmed);
            const bh = Number((mu.status && mu.status.block_height) || 0);
            const valBig = keys.parseNonNegBigInt(mu.value ?? 0, keys.MAX_SATS_SUPPLY) ?? 0n;
            const conf3 = conf && bh > 0 && (!effNahTip || (effNahTip - bh + 1) >= MIN_L1_CONFIRMATIONS);
            mpMap.set(op, { confirmed: conf3, rawConfirmed: conf, blockHeight: bh, sats: valBig });
            if (!conf3) {
                confirmingCoins.push({
                    outpoint: op,
                    txid: String(mu.txid).toLowerCase(),
                    vout: Number(mu.vout),
                    sats: valBig,
                    confirmations: conf && bh > 0 && tipHeight >= bh ? (tipHeight - bh + 1) : 0
                });
            }
        }

        const rawNahCoins = [];
        const indexedConfirmedNahByOp = new Map();
        for (const nu of (nahData.utxos || [])) {
            const p = parseNahIndexerUtxo(nu, cleanA);
            if (!p || p.nah <= 0n || isSessionOutpointSpent(p.outpoint)) continue;
            const mpEntry = mpMap.get(p.outpoint);
            if (mpEntry && mpEntry.confirmed && (!effNahTip || mpEntry.blockHeight <= effNahTip)) {
                indexedConfirmedNahByOp.set(p.outpoint, p.nah);
                rawNahCoins.push({
                    ...p,
                    sats: mpEntry.sats > 0n ? mpEntry.sats : p.sats,
                    confirmed: true
                });
            }
        }

        const nahOutpointSet = new Set(rawNahCoins.map((c) => c.outpoint));
        const feeCoins = [];
        for (const [op, mpEntry] of mpMap.entries()) {
            if (!mpEntry.confirmed || isSessionOutpointSpent(op) || nahOutpointSet.has(op)) continue;
            if (mpEntry.sats < keys.MIN_USER_SAT_UTXO) continue;
            const [txid, voutStr] = op.split(":");
            if (stationCoins && Array.isArray(stationCoins.btc_fee_coins)) {
                const match = stationCoins.btc_fee_coins.find((sc) => String(sc.outpoint).toLowerCase() === op);
                if (match) {
                    feeCoins.push({ outpoint: op, txid, vout: Number(voutStr), sats: mpEntry.sats, confirmed: true });
                    continue;
                }
            }
            if (!isCloudExplorer && !hintSet.has(op)) {
                feeCoins.push({ outpoint: op, txid, vout: Number(voutStr), sats: mpEntry.sats, confirmed: true });
            }
        }

        let incomingConfirmingNah = 0n;
        for (const h of (nahData.history || [])) {
            if (h && h.confirmed === false && String(h.type || "").toUpperCase() === "RECEIVED") {
                incomingConfirmingNah += keys.parseNonNegBigInt(h.amount ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
            }
        }

        // Fallback trace for 0-conf Cool Wallet splits / fresh withdrawals not yet tagged as RECEIVED in nahData.history
        if (rawNahCoins.length === 0 && incomingConfirmingNah === 0n && confirmingCoins.length > 0) {
            const tracer = createTxTracer(effNahTip);
            for (const cc of confirmingCoins.slice(0, 4)) {
                const tr = await tracer.traceOutpointNah(cc.txid, cc.vout, MAX_VAULT_MEMPOOL_DEPTH);
                if (tr.ok && tr.nah > 0n) incomingConfirmingNah += tr.nah;
            }
        }

        const lockedNahCount = Number(stationCoins && stationCoins.locked_nah_coins_count || 0);
        const lockedNahTotal = keys.parseNonNegBigInt((stationCoins && stationCoins.locked_nah_total) || 0, keys.MAX_NAH_SUPPLY) ?? 0n;
        const lockedFeeCount = Number(stationCoins && stationCoins.locked_btc_fee_coins_count || 0);
        const lockedFeeSats = keys.parseNonNegBigInt((stationCoins && stationCoins.locked_btc_fee_sats) || 0, keys.MAX_SATS_SUPPLY) ?? 0n;

        return {
            address: cleanA,
            tipHeight,
            nahCoins: rawNahCoins,
            btcFeeCoins: feeCoins,
            depositBtcFeeCoins: feeCoins,
            confirmingCoins,
            incomingConfirmingNah,
            lockedNahCoinsCount: lockedNahCount,
            lockedNahTotal,
            lockedBtcFeeCoinsCount: lockedFeeCount,
            lockedBtcFeeSats: lockedFeeSats,
            indexedConfirmedNahByOp
        };
    }

    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig, stationInfo = null) {
        const keys = K();
        const cleanV = String(vaultAddress ?? "").trim().toLowerCase();
        const reqBig = keys.parseNonNegBigInt(requiredLiabilitiesBig ?? 0, keys.MAX_NAH_SUPPLY) ?? 0n;
        if (!keys.isValidP2trAddress(cleanV)) {
            return { ok: false, confirmedVaultNah: 0n, mempoolVaultNah: 0n, reason: "Invalid Vault address." };
        }

        let tipHeight = 0;
        let tipErr = "";
        try {
            tipHeight = await fetchMempoolTipHeight();
        } catch (e) {
            tipErr = e.message || "Bitcoin timechain explorer unreachable.";
        }

        let nahData = null;
        try {
            nahData = await fetchJsonWithTimeout(`${EXPLORER_API_BASE}/address/${encodeURIComponent(cleanV)}`, {}, 10000);
        } catch (e) {
            return {
                ok: false,
                confirmedVaultNah: 0n,
                mempoolVaultNah: 0n,
                explorerOffline: true,
                reason: "Bitcoin timechain indexer temporarily unreachable."
            };
        }

        let mpUtxos = [];
        let mpOk = false;
        try {
            const u = await fetchJsonWithTimeout(`${MEMPOOL_API_BASE}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 10000);
            if (Array.isArray(u)) {
                mpUtxos = u;
                mpOk = true;
            }
        } catch (e) {
            mpOk = false;
        }

        const nahSyncedBlock = Number((nahData && (nahData.synced_block || nahData.block_height)) || 0);
        const effNahTip = (nahSyncedBlock > 0 && tipHeight > 0) ? Math.min(nahSyncedBlock, tipHeight) : (nahSyncedBlock || tipHeight);

        const mpMap = new Map();
        for (const mu of mpUtxos) {
            const op = `${String(mu.txid).toLowerCase()}:${Number(mu.vout)}`;
            const conf = Boolean(mu.status && mu.status.confirmed);
            const bh = Number((mu.status && mu.status.block_height) || 0);
            const conf3 = conf && bh > 0 && (!effNahTip || (effNahTip - bh + 1) >= MIN_L1_CONFIRMATIONS);
            mpMap.set(op, { confirmed: conf3, blockHeight: bh });
        }

        let confirmedVaultNah = 0n;
        const confirmedNahByOp = new Map();
        for (const nu of ((nahData && nahData.utxos) || [])) {
            const p = parseNahIndexerUtxo(nu, cleanV);
            if (!p || p.nah <= 0n || isSessionOutpointSpent(p.outpoint)) continue;
            const mpEntry = mpMap.get(p.outpoint);
            const isConf = mpOk
                ? Boolean(mpEntry && mpEntry.confirmed && (!effNahTip || mpEntry.blockHeight <= effNahTip))
                : Boolean(p.confirmed && (!effNahTip || p.blockHeight <= effNahTip));
            if (isConf) {
                confirmedVaultNah += p.nah;
                confirmedNahByOp.set(p.outpoint, p.nah);
            }
        }

        // Strict confirmed-only backing check (never count unconfirmed RBF-able external mempool nah as backing)
        let mempoolVaultNah = 0n;
        if (mpOk) {
            const tracer = createTxTracer(effNahTip);
            const seenTx = new Set();
            for (const mu of mpUtxos) {
                const op = `${String(mu.txid).toLowerCase()}:${Number(mu.vout)}`;
                if (confirmedNahByOp.has(op) || isSessionOutpointSpent(op)) continue;
                const conf = Boolean(mu.status && mu.status.confirmed);
                if (conf) continue;
                const txid = String(mu.txid).toLowerCase();
                if (seenTx.has(txid)) continue;
                seenTx.add(txid);
                const tr = await tracer.traceTxOutputs(txid, MAX_VAULT_MEMPOOL_DEPTH);
                if (tr.hasVaultAncestor && tr.vaultBackedNah > 0n) {
                    mempoolVaultNah += tr.vaultBackedNah;
                }
            }
        }

        const coversLiabilities = confirmedVaultNah >= reqBig;
        return {
            ok: Boolean(mpOk && !tipErr),
            explorerOffline: Boolean(!mpOk || tipErr),
            tipHeight,
            nahSyncedBlock,
            confirmedVaultNah,
            mempoolVaultNah,
            confirmedNahByOp,
            coversLiabilities,
            deficitNah: coversLiabilities ? 0n : (reqBig - confirmedVaultNah),
            reason: coversLiabilities
                ? ""
                : `Vault holds ${keys.formatNahInt(confirmedVaultNah)} confirmed on the Bitcoin timechain vs. ${keys.formatNahInt(reqBig)} Pocket liabilities.`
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
            reason = l1Check.reason || `Confirmed Vault nah is below ${keys.formatNahInt(liabBig)} Pocket liabilities.`;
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

    // --- 5. WITHDRAWAL FEE-COIN SELECTOR, SIGHASH VERIFIER & DEPOSIT TX BUILDER ---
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

        for (const coin of usable) {
            const need = BigInt(feeForCount(1) + stFee + Number(keys.EXTERNAL_CARRIER_SATS));
            if (coin.sats >= need) {
                return { ok: true, selected: [coin], feeSats: feeForCount(1) };
            }
        }

        const desc = usable.slice().reverse().slice(0, keys.MAX_USER_SAT_INPUTS_PER_WITHDRAW);
        let sum = 0n;
        for (let i = 0; i < desc.length; i++) {
            sum += desc[i].sats;
            const need = BigInt(feeForCount(i + 1) + stFee + Number(keys.EXTERNAL_CARRIER_SATS));
            if (sum >= need) {
                return { ok: true, selected: desc.slice(0, i + 1), feeSats: feeForCount(i + 1) };
            }
        }
        return { ok: false, reason: `Combined Bitcoin fee coins (${sum.toLocaleString("en-US")} sats) are below the required withdrawal fee.` };
    }

    async function computeTaprootKeypathSighash(version, locktime, inputs, outputs, inputIndex) {
        const keys = K();
        const encodeVarInt = (n) => {
            if (n < 0xfd) return new Uint8Array([n]);
            const b = new Uint8Array(3);
            b[0] = 0xfd;
            new DataView(b.buffer).setUint16(1, n, true);
            return b;
        };
        const u32le = (n) => {
            const b = new Uint8Array(4);
            new DataView(b.buffer).setUint32(0, n >>> 0, true);
            return b;
        };
        const u64le = (valBig) => {
            const b = new Uint8Array(8);
            const dv = new DataView(b.buffer);
            const big = BigInt(valBig);
            dv.setUint32(0, Number(big & 0xffffffffn) >>> 0, true);
            dv.setUint32(4, Number((big >> 32n) & 0xffffffffn) >>> 0, true);
            return b;
        };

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

        const shaPrevouts = await keys.sha256(keys.concatBytes(...prevouts));
        const shaAmounts = await keys.sha256(keys.concatBytes(...amounts));
        const shaSpks = await keys.sha256(keys.concatBytes(...spks));
        const shaSeqs = await keys.sha256(keys.concatBytes(...seqs));
        const shaOutputs = await keys.sha256(keys.concatBytes(...outBytes));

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
        if (!prepResp || typeof prepResp !== "object") throw new Error("Invalid prepared withdrawal response.");
        const wid = String(prepResp.withdrawal_id ?? "").trim().toLowerCase();
        const txid = String(prepResp.txid ?? "").trim().toLowerCase();
        const inputsRaw = prepResp.inputs || [];
        const outputsRaw = prepResp.outputs || [];
        const shUserHex = prepResp.sighashes_user || [];

        const userSpk = keys.addressToP2trSpk(userAddress);
        const recipSpk = keys.addressToP2trSpk(recipientAddress);
        const vaultSpk = keys.addressToP2trSpk(vaultAddress);
        const amtBig = BigInt(amountNah);

        const parsedInputs = inputsRaw.map((arr) => ({
            txid: String(arr[0]).toLowerCase(),
            vout: Number(arr[1]),
            value: BigInt(arr[2]),
            scriptPubKey: keys.hexToBytes(arr[3]),
            sequence: Number(arr[4] ?? 0xfffffffd)
        }));
        const parsedOutputs = outputsRaw.map((arr) => ({
            value: BigInt(arr[0]),
            scriptPubKey: keys.hexToBytes(arr[1])
        }));

        const feeMap = new Map((selectedFeeCoins || []).map((c) => [`${c.txid}:${c.vout}`, c]));
        const userIndices = [];
        let userInSats = 0n;
        for (let i = 0; i < parsedInputs.length; i++) {
            const inp = parsedInputs[i];
            const spkHex = keys.bytesToHex(inp.scriptPubKey);
            if (spkHex === keys.bytesToHex(userSpk)) {
                const op = `${inp.txid}:${inp.vout}`;
                if (!feeMap.has(op)) {
                    throw new Error(`Prepared withdrawal spends unapproved wallet coin ${op}.`);
                }
                userIndices.push(i);
                userInSats += inp.value;
            } else if (spkHex !== keys.bytesToHex(vaultSpk)) {
                throw new Error("Prepared withdrawal contains an unrecognized input address.");
            }
        }
        if (userIndices.length !== shUserHex.length || !userIndices.length) {
            throw new Error("Prepared withdrawal wallet coin signature count mismatch.");
        }

        const recipSpkHex = keys.bytesToHex(recipSpk);
        let foundRecip = false;
        let userOutSats = 0n;
        const userSpkHex = keys.bytesToHex(userSpk);
        for (const out of parsedOutputs) {
            const spkHex = keys.bytesToHex(out.scriptPubKey);
            if (spkHex === recipSpkHex && out.value >= keys.EXTERNAL_CARRIER_SATS) foundRecip = true;
            if (spkHex === userSpkHex) userOutSats += out.value;
        }
        if (!foundRecip) {
            throw new Error("Prepared withdrawal missing required recipient payout output.");
        }

        const totalIn = parsedInputs.reduce((acc, x) => acc + x.value, 0n);
        const totalOut = parsedOutputs.reduce((acc, x) => acc + x.value, 0n);
        const paidTotalFee = totalIn - totalOut;
        const expectedTotalFee = BigInt(expectedMinerFeeSats) + BigInt(expectedStationFeeSats);
        if (paidTotalFee < expectedTotalFee) {
            throw new Error("Prepared withdrawal fee is lower than quoted.");
        }
        if ((userInSats - userOutSats) > (expectedTotalFee + keys.EXTERNAL_CARRIER_SATS)) {
            throw new Error("Prepared withdrawal overcharges your Bitcoin fee coins.");
        }

        const digests = [];
        for (let kIdx = 0; kIdx < userIndices.length; kIdx++) {
            const inIdx = userIndices[kIdx];
            const sh32 = await computeTaprootKeypathSighash(2, 0, parsedInputs, parsedOutputs, inIdx);
            const expectedSh = String(shUserHex[kIdx]).trim().toLowerCase();
            if (keys.bytesToHex(sh32) !== expectedSh) {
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
        if (!sortedNah.length) return { ok: false, reason: "No confirmed nah coins available on your bc1p address." };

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
        const rate = Math.max(keys.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb || 1.5));

        const sortedFee = (btcFeeCoins || [])
            .filter((c) => !isSessionOutpointSpent(c.outpoint) && c.sats >= keys.MIN_USER_SAT_UTXO)
            .slice()
            .sort((a, b) => keys.cmpBigDesc(a.sats, b.sats));

        const numOuts = changeNah > 0n ? 4 : 3;
        let pickedFee = [];
        let feeSats = 0n;
        let vsize = 0;
        let okFee = false;

        for (let k = 0; k <= Math.min(sortedFee.length, keys.MAX_USER_SAT_INPUTS_PER_WITHDRAW); k++) {
            const subFee = sortedFee.slice(0, k);
            const sumFee = subFee.reduce((acc, c) => acc + c.sats, 0n);
            const sumInSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n) + sumFee;
            const numIns = pickedNah.length + k;
            const estVb = 11 + numIns * 58 + numOuts * 43 + 46;
            const estFee = BigInt(Math.ceil(estVb * rate));
            const carrierNeed = BigInt(numOuts - 1) * keys.INTERNAL_CARRIER_SATS;
            if (sumInSats >= (carrierNeed + estFee)) {
                pickedFee = subFee;
                feeSats = estFee;
                vsize = estVb;
                okFee = true;
                break;
            }
        }
        if (!okFee) {
            return { ok: false, reason: "Not enough confirmed plain Bitcoin fee sats to cover the top-up network fee." };
        }
        return { ok: true, wantNah, changeNah, pickedNah, pickedFee, feeSats, vsize };
    }

    async function buildSignedPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb }) {
        const keys = K();
        const plan = planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins, btcFeeCoins, feerateSatVb });
        if (!plan.ok) throw new Error(plan.reason);

        const userSpk = keys.addressToP2trSpk(userAddress);
        const vaultSpk = keys.addressToP2trSpk(vaultAddress);
        const allIns = [...plan.pickedNah, ...plan.pickedFee];
        const inputs = allIns.map((c) => ({
            txid: c.txid,
            vout: c.vout,
            value: c.sats,
            scriptPubKey: userSpk,
            sequence: 0xfffffffd
        }));

        const leb = (n) => {
            let v = BigInt(n);
            const out = [];
            while (true) {
                let b = Number(v & 0x7fn);
                v >>= 7n;
                if (v !== 0n) b |= 0x80;
                out.push(b);
                if (v === 0n) break;
            }
            return new Uint8Array(out);
        };
        const edicts = [leb(0n), leb(keys.NAH_RUNE_BLOCK), leb(keys.NAH_RUNE_TX), leb(plan.wantNah), leb(1n)];
        if (plan.changeNah > 0n) {
            edicts.push(leb(0n), leb(0n), leb(plan.changeNah), leb(2n));
        }
        const rsPayload = keys.concatBytes(...edicts);
        const rsSpk = keys.concatBytes(new Uint8Array([0x6a, 0x5d, rsPayload.length]), rsPayload);

        const outputs = [
            { value: 0n, scriptPubKey: rsSpk },
            { value: keys.INTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }
        ];
        if (plan.changeNah > 0n) {
            outputs.push({ value: keys.INTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        }
        const totalIn = inputs.reduce((acc, x) => acc + x.value, 0n);
        const totalFixedOut = outputs.reduce((acc, x) => acc + x.value, 0n);
        const btcChange = totalIn - totalFixedOut - plan.feeSats;
        if (btcChange >= keys.EXTERNAL_CARRIER_SATS) {
            outputs.push({ value: btcChange, scriptPubKey: userSpk });
        }

        const digests = [];
        for (let i = 0; i < inputs.length; i++) {
            digests.push(await computeTaprootKeypathSighash(2, 0, inputs, outputs, i));
        }
        const sigs = await keys.signTaprootDigestsWithSession(digests, userAddress);

        const u32le = (n) => {
            const b = new Uint8Array(4);
            new DataView(b.buffer).setUint32(0, n >>> 0, true);
            return b;
        };
        const u64le = (valBig) => {
            const b = new Uint8Array(8);
            const dv = new DataView(b.buffer);
            const big = BigInt(valBig);
            dv.setUint32(0, Number(big & 0xffffffffn) >>> 0, true);
            dv.setUint32(4, Number((big >> 32n) & 0xffffffffn) >>> 0, true);
            return b;
        };
        const varInt = (n) => n < 0xfd ? new Uint8Array([n]) : keys.concatBytes(new Uint8Array([0xfd]), new Uint8Array([n & 0xff, (n >> 8) & 0xff]));

        const inBytes = keys.concatBytes(varInt(inputs.length), ...inputs.map((inp) => keys.concatBytes(
            keys.hexToBytes(inp.txid).slice().reverse(),
            u32le(inp.vout),
            new Uint8Array([0x00]),
            u32le(inp.sequence)
        )));
        const outBytes = keys.concatBytes(varInt(outputs.length), ...outputs.map((out) => keys.concatBytes(
            u64le(out.value),
            varInt(out.scriptPubKey.length),
            out.scriptPubKey
        )));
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

    // --- 6. COLD-ADDRESS MEMPOOL & TIMECHAIN DETECTOR (MULTI-CUSTOMER SAFE) ---
    async function snapshotColdAddressBaseline(coldAddress) {
        const clean = String(coldAddress ?? "").trim().toLowerCase();
        const txids = new Set();
        try {
            const txs = await fetchMempoolAddressTxs(clean);
            for (const tx of txs) {
                if (tx && tx.txid) txids.add(String(tx.txid).toLowerCase());
            }
        } catch (e) {}
        return txids;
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
        const keys = K();
        const cleanCold = String(coldAddress ?? "").trim().toLowerCase();
        const cleanVault = String(vaultAddress ?? "").trim().toLowerCase();
        const baseSet = baseline || new Set();
        const watchedSet = watchedMempoolTxids || new Set();
        const paidSet = paidTxids || new Set();
        const exitAmtSet = new Set((verifiedVaultExitAmounts || []).map((a) => String(a)));

        let txs;
        try {
            txs = await fetchMempoolAddressTxs(cleanCold);
        } catch (e) {
            return null;
        }

        const tipHeight = await fetchMempoolTipHeight().catch(() => 0);
        const tracer = createTxTracer(tipHeight);
        const exactBig = BigInt(exactAmountNah || 0n);
        const minBig = BigInt(minAmountNah || 1n);

        for (const tx of txs) {
            if (!tx || !tx.txid) continue;
            const txid = String(tx.txid).toLowerCase();
            if (baseSet.has(txid) || paidSet.has(txid)) continue;

            const isConf = Boolean(tx.status && tx.status.confirmed);
            // Skip already-watched 0-conf txs until they mine so Customer 2 is not starved
            if (!isConf && watchedSet.has(txid)) continue;

            let coldOutNah = 0n;
            let counterparty = "";
            let fromVault = false;
            for (const vin of (tx.vin || [])) {
                const prevAddr = String((vin.prevout && vin.prevout.scriptpubkey_address) || "").toLowerCase();
                if (prevAddr && prevAddr !== cleanCold) {
                    if (!counterparty) counterparty = prevAddr;
                    if (cleanVault && prevAddr === cleanVault) fromVault = true;
                }
            }
            for (const vout of (tx.vout || [])) {
                const outAddr = String(vout.scriptpubkey_address || "").toLowerCase();
                if (outAddr === cleanCold) {
                    const hex = await fetchMempoolTxHex(txid);
                    if (hex) {
                        const tr = await tracer.traceTxOutputs(txid, MAX_VAULT_MEMPOOL_DEPTH);
                        coldOutNah += tr.alloc.get(Number(vout.n)) ?? 0n;
                    }
                }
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
                counterparty
            };
        }
        return null;
    }

    // --- 7. SELF-CONTAINED QR CODE SVG GENERATOR (ISO/IEC 18004 4-MODULE QUIET ZONE) ---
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

    // QR Version capacities for ECC Level L (byte mode)
    const QR_L_CAPS = [
        0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
        929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431, 2563, 2699, 2809, 2953
    ];
    const QR_L_EC_WORDS = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
    const QR_ALIGN_CENTERS = [
        [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46],
        [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74]
    ];

    function buildQrMatrix(text) {
        const bytes = K().utf8Bytes(String(text ?? ""));
        let ver = 1;
        while (ver <= 16 && QR_L_CAPS[ver] < bytes.length) ver++;
        if (ver > 16) throw new Error("QR payload too long for compact offline encoder.");

        const size = ver * 4 + 17;
        const capBytes = QR_L_CAPS[ver];
        const ecPerBlock = QR_L_EC_WORDS[ver];
        const totalDataCodewords = capBytes + 2;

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

        const numBlocks = Math.max(1, Math.ceil(totalDataCodewords / 110));
        const baseLen = Math.floor(totalDataCodewords / numBlocks);
        const remBlocks = totalDataCodewords % numBlocks;
        const dataBlocks = [];
        const ecBlocks = [];
        let off = 0;
        for (let b = 0; b < numBlocks; b++) {
            const len = baseLen + (b >= numBlocks - remBlocks ? 1 : 0);
            const blk = dataCw.slice(off, off + len);
            off += len;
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

        const reserveFormatAreas = () => {
            for (let i = 0; i < 9; i++) {
                if (i < size) { reserved[8][i] = 1; reserved[i][8] = 1; }
            }
            for (let i = 0; i < 8; i++) {
                reserved[8][size - 1 - i] = 1;
                reserved[size - 1 - i][8] = 1;
            }
        };
        reserveFormatAreas();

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

        let bestMask = 0;
        let bestPenalty = Infinity;
        for (let mask = 0; mask < 8; mask++) {
            let penalty = 0;
            const valAt = (r, c) => {
                if (reserved[r][c]) return grid[r][c];
                const cond = mask === 0 ? ((r + c) % 2 === 0)
                    : mask === 1 ? (r % 2 === 0)
                    : mask === 2 ? (c % 3 === 0)
                    : mask === 3 ? ((r + c) % 3 === 0)
                    : mask === 4 ? ((Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0)
                    : mask === 5 ? (((r * c) % 2) + ((r * c) % 3) === 0)
                    : mask === 6 ? ((((r * c) % 2) + ((r * c) % 3)) % 2 === 0)
                    : ((((r + c) % 2) + ((r * c) % 3)) % 2 === 0);
                return cond ? (grid[r][c] ^ 1) : grid[r][c];
            };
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
                const cond = bestMask === 0 ? ((r + c) % 2 === 0)
                    : bestMask === 1 ? (r % 2 === 0)
                    : bestMask === 2 ? (c % 3 === 0)
                    : bestMask === 3 ? ((r + c) % 3 === 0)
                    : bestMask === 4 ? ((Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0)
                    : bestMask === 5 ? (((r * c) % 2) + ((r * c) % 3) === 0)
                    : bestMask === 6 ? ((((r * c) % 2) + ((r * c) % 3)) % 2 === 0)
                    : ((((r + c) % 2) + ((r * c) % 3)) % 2 === 0);
                row[c] = reserved[r][c] ? grid[r][c] : (cond ? (grid[r][c] ^ 1) : grid[r][c]);
            }
            return row;
        });

        const fmtData = (0b01 << 3) | bestMask;
        let rem = fmtData << 10;
        const gen = 0x537;
        for (let i = 14; i >= 10; i--) {
            if ((rem >> i) & 1) rem ^= gen << (i - 10);
        }
        const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;
        const bit = (k) => (fmtBits >> k) & 1;

        for (let i = 0; i <= 5; i++) finalGrid[8][i] = bit(14 - i);
        finalGrid[8][7] = bit(8);
        finalGrid[8][8] = bit(7);
        finalGrid[7][8] = bit(6);
        for (let i = 0; i <= 5; i++) finalGrid[5 - i][8] = bit(i);
        for (let i = 0; i < 8; i++) finalGrid[8][size - 1 - i] = bit(i);
        for (let i = 0; i < 7; i++) finalGrid[size - 1 - i][8] = bit(14 - i);

        return finalGrid;
    }

    function buildQrSvgHtml(text) {
        const grid = buildQrMatrix(text);
        const n = grid.length;
        const quiet = 4; // ISO/IEC 18004 standard 4-module quiet zone for standalone/print SVGs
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
        const sampleSpk = keys.addressToP2trSpk("bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr");
        const alloc = allocateRunestoneNahOutputs([{ value: 330n, scriptPubKey: sampleSpk }], 5000n);
        if (alloc.status !== "NONE" || alloc.alloc.get(0) !== 5000n) {
            throw new Error("Runestone allocation self-test failed.");
        }
        return true;
    }

    const coreApi = {
        EXPLORER_API_BASE,
        MEMPOOL_API_BASE,
        MAX_NAH_SUPPLY: K().MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY: K().MAX_SATS_SUPPLY,
        INTERNAL_CARRIER_SATS: K().INTERNAL_CARRIER_SATS,
        EXTERNAL_CARRIER_SATS: K().EXTERNAL_CARRIER_SATS,
        MIN_USER_SAT_UTXO: K().MIN_USER_SAT_UTXO,
        MAX_SAFE_MINER_FEE_SATS: K().MAX_SAFE_MINER_FEE_SATS,
        MIN_RELAY_FEERATE_SAT_VB: K().MIN_RELAY_FEERATE_SAT_VB,
        MAX_FEERATE_SAT_VB: K().MAX_FEERATE_SAT_VB,
        MIN_L1_CONFIRMATIONS,
        MAX_DEPOSIT_PACKETS_PER_TX: K().MAX_DEPOSIT_PACKETS_PER_TX,
        MAX_USER_SAT_INPUTS_PER_WITHDRAW: K().MAX_USER_SAT_INPUTS_PER_WITHDRAW,
        HTTP_CEREMONY_TIMEOUT_MS: K().HTTP_CEREMONY_TIMEOUT_MS,
        POR_PROOF_MAX_AGE_SEC,
        escapeHtml: K().escapeHtml,
        utf8Bytes: K().utf8Bytes,
        truncateUtf8Str: K().truncateUtf8Str,
        isHexStr: K().isHexStr,
        bytesToHex: K().bytesToHex,
        hexToBytes: K().hexToBytes,
        zeroize: K().zeroize,
        cmpBigAsc: K().cmpBigAsc,
        cmpBigDesc: K().cmpBigDesc,
        parseNonNegBigInt: K().parseNonNegBigInt,
        parseStrictNahAmount: K().parseStrictNahAmount,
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
        coerceStationInputUrl: K().coerceStationInputUrl,
        isLoopbackStationUrl: K().isLoopbackStationUrl,
        inspectStationUrlBinding: K().inspectStationUrlBinding,
        encodeNahPaymentUri: K().encodeNahPaymentUri,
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
        parseRawBitcoinTx,
        computeRawTxid,
        allocateRunestoneNahOutputs,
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
