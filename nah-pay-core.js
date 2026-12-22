// ============================================================================
// NAH-PAY-CORE.JS (v3.7): LAYER 1B V80 POR, RUNESTONES & TIMECHAIN VERIFIERS
// Design Philosophy: Fail-Closed 2-Source PoR • Exact Conservation • Zero Burn
// Load Order: nah-pay-keys.js (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const K = window.NahPayKeys;
    if (!K) {
        throw new Error("Core key module (nah-pay-keys.js) must load before nah-pay-core.js.");
    }

    const POR_LEAF_HASH_TAG = "nah/por_leaf/v8";
    const POR_NODE_HASH_TAG = "nah/por_node/v8";
    const POR_ROOT_DOMAIN_TAG = "nah/por_root/v8";
    const VAULT_BIND_DOMAIN_TAG = "nah/vault_bind/v8";
    const STATION_AUTH_DOMAIN_TAG = "nah/station_auth/v8";
    const PAYMENT_RECEIPT_DOMAIN_TAG = "nah/payment_receipt/v8";

    const POR_MAX_PAST_AGE_SEC = 900n;
    const POR_MAX_FUTURE_SKEW_SEC = 300n;
    const POR_MAX_ENDPOINT_SEQ_SPREAD = 5000;
    const POR_INFLIGHT_OVERLAP_MS = 25000;
    const POR_INFLIGHT_SEQ_TOLERANCE = 128;
    const QUORUM_MAX_TIP_LAG_BLOCKS = 4;
    const NAH_TIP_CACHE_TTL_MS = 10000;
    const ESPLORA_MEMPOOL_PAGE_CAP = 50;
    const MAX_DIRECT_CHAIN_TX_FETCHES = 16;
    const MAX_VAULT_PARENT_TX_FETCHES = 16;
    const MAX_ANCESTOR_TX_FETCHES = 24;
    const LATE_BASELINE_GRACE_SEC = 8;

    const TIP_HEIGHT_KEYS = [
        "synced_height", "synced_block", "tip_height", "block_height",
        "height", "nah_tip", "btc_tip", "last_indexed_block", "sync_height", "blocks"
    ];
    const PAGINATION_FLAG_KEYS = ["has_more", "truncated", "next_cursor", "next", "next_page", "next_offset"];

    let EMPTY_POR_HASHES = null;
    let cachedNahStatusTip = { height: 0, ts: 0 };

    const VERIFIED_RECEIPT_CACHE = new Map();
    const SESSION_POR_ROOTS = new Map();
    const SESSION_POR_SEQ_WATERMARK = new Map();

    K.registerSessionWipeHook(() => {
        SESSION_POR_ROOTS.clear();
        SESSION_POR_SEQ_WATERMARK.clear();
    });

    // --- 1. CANONICAL BLOCK-FINALITY, INDEXER TIP & COIN NORMALIZERS ---
    function readNahItemBlockState(obj, requireExplicitHeight = true, effTip = 0) {
        if (!obj || typeof obj !== "object") {
            return { confirmed: false, height: 0, confirmations: 0 };
        }
        const rawH = obj.height ?? obj.block_height ?? obj.created_height;
        const hasH = rawH !== undefined && rawH !== null && rawH !== "";
        const height = hasH ? Math.floor(Number(rawH) || 0) : 0;
        const confirmed = obj.confirmed !== false && (hasH ? height >= 1 : !requireExplicitHeight);
        const cleanHeight = confirmed ? Math.max(0, height) : 0;
        const confirmations = (confirmed && cleanHeight >= 1 && effTip >= cleanHeight)
            ? (effTip - cleanHeight + 1)
            : 0;
        return { confirmed, height: cleanHeight, confirmations };
    }

    function readEsploraBlockState(obj, effTip = 0, maxIndexedTip = Infinity) {
        const st = (obj && typeof obj === "object" && obj.status && typeof obj.status === "object")
            ? obj.status
            : null;
        const confirmed = Boolean(st && st.confirmed);
        const height = confirmed ? Math.max(0, Math.floor(Number(st.block_height || 0))) : 0;
        const confirmations = (confirmed && height >= 1 && effTip >= height)
            ? (effTip - height + 1)
            : 0;
        const is3Conf = Boolean(confirmed && confirmations >= K.MIN_L1_CONFIRMATIONS && height <= maxIndexedTip);
        return { confirmed, height, confirmations, is3Conf };
    }

    function matchIndexedOutput(outputsList, targetVout) {
        if (!Array.isArray(outputsList)) return null;
        const vo = Number(targetVout);
        let anyExplicit = false;
        for (let idx = 0; idx < outputsList.length; idx++) {
            const item = outputsList[idx];
            if (!item || typeof item !== "object") continue;
            const rawIdx = item.vout ?? item.output_index ?? item.n;
            if (rawIdx !== undefined && rawIdx !== null) {
                anyExplicit = true;
                if (Number(rawIdx) === vo) return item;
            }
        }
        return (!anyExplicit && vo >= 0 && vo < outputsList.length) ? outputsList[vo] : null;
    }

    function extractNodeTipHeight(obj) {
        if (typeof obj === "number" && Number.isSafeInteger(obj) && obj > 0) return obj;
        if (typeof obj === "string" && /^\d+$/.test(obj.trim())) return Number(obj.trim());
        if (!obj || typeof obj !== "object") return 0;

        const scopes = [obj];
        for (const subKey of ["status", "data", "result", "indexer"]) {
            if (obj[subKey] && typeof obj[subKey] === "object") scopes.push(obj[subKey]);
        }
        let best = 0;
        for (const d of scopes) {
            for (const k of TIP_HEIGHT_KEYS) {
                const raw = d[k];
                const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number(raw);
                if (Number.isSafeInteger(n) && n > best) best = n;
            }
        }
        return best;
    }

    function extractMaxConfirmedHistoryHeight(addrData, maxHeightCap = Infinity) {
        if (!addrData || !Array.isArray(addrData.history)) return 0;
        let maxH = 0;
        for (const item of addrData.history) {
            const blk = readNahItemBlockState(item, true);
            if (blk.confirmed && blk.height > Number(K.NAH_RUNE_BLOCK) && blk.height <= maxHeightCap && blk.height > maxH) {
                maxH = blk.height;
            }
        }
        return maxH;
    }

    function ratchetCachedNahTip(candidateHeight, maxHeightCap = Infinity) {
        const h = Math.floor(Number(candidateHeight) || 0);
        if (h > Number(K.NAH_RUNE_BLOCK) && h <= maxHeightCap && h > cachedNahStatusTip.height) {
            cachedNahStatusTip = { height: h, ts: cachedNahStatusTip.ts };
        }
    }

    async function resolveNahIndexerTip(addrData = null, timeoutMs = 6000, { forceRefresh = false, maxHeightCap = Infinity } = {}) {
        const histFloor = extractMaxConfirmedHistoryHeight(addrData, maxHeightCap);
        ratchetCachedNahTip(histFloor, maxHeightCap);

        const direct = extractNodeTipHeight(addrData);
        if (direct > Number(K.NAH_RUNE_BLOCK)) {
            const effDirect = Math.max(direct, histFloor);
            cachedNahStatusTip = { height: Math.max(cachedNahStatusTip.height, effDirect), ts: Date.now() };
            return effDirect;
        }
        const now = Date.now();
        if (!forceRefresh && cachedNahStatusTip.height > Number(K.NAH_RUNE_BLOCK) && (now - cachedNahStatusTip.ts) < NAH_TIP_CACHE_TTL_MS) {
            return Math.max(cachedNahStatusTip.height, histFloor);
        }
        const st = await K.fetchApiJson(`${K.NAH_INDEXER_API}/status`, {}, timeoutMs);
        const stTip = Math.max(extractNodeTipHeight(st), histFloor);
        if (stTip > Number(K.NAH_RUNE_BLOCK)) {
            cachedNahStatusTip = { height: stTip, ts: Date.now() };
        }
        return stTip;
    }

    function isPaginatedUtxoEnvelope(obj, arrLen) {
        if (!obj || typeof obj !== "object") return false;
        if (PAGINATION_FLAG_KEYS.some(k => Boolean(obj[k]))) return true;
        const tot = K.parseNonNegBigInt(obj.total ?? obj.total_count ?? null, K.U64_MAX);
        if (tot !== null && tot > BigInt(arrLen)) return true;
        const lim = K.parseNonNegBigInt(obj.limit ?? obj.page_size ?? null, K.U64_MAX);
        return Boolean(lim !== null && lim > 0n && lim <= BigInt(arrLen));
    }

    function normalizeCoinItem(c) {
        if (!c || typeof c !== "object") return null;
        const parsedOp = (c.txid !== undefined && c.vout !== undefined)
            ? K.parseOutpointString(`${String(c.txid).trim()}:${String(c.vout).trim()}`)
            : (typeof c.outpoint === "string" ? K.parseOutpointString(c.outpoint) : null);
        if (!parsedOp) return null;
        const sats = K.parseNonNegBigInt(c.sats ?? c.sats_value ?? c.value ?? 0, K.MAX_SATS_SUPPLY);
        const nah = K.parseNonNegBigInt(c.nah ?? c.nah_amount ?? 0, K.MAX_NAH_SUPPLY);
        if (sats === null || nah === null) return null;
        return {
            txid: parsedOp.txid,
            vout: parsedOp.vout,
            outpoint: parsedOp.outpoint,
            sats,
            nah,
            block_height: Math.max(0, Math.floor(Number(c.block_height ?? c.height ?? 0))),
            confirmations: Math.max(0, Math.floor(Number(c.confirmations || 0))),
            mayCarryPendingNah: Boolean(c.mayCarryPendingNah) || nah > 0n
        };
    }

    function filterAvailableCoins(coinsList, predicateFn) {
        const out = [];
        for (const raw of (coinsList || [])) {
            const c = normalizeCoinItem(raw);
            if (c && !K.isSessionOutpointSpent(c.outpoint) && predicateFn(c)) {
                out.push(c);
            }
        }
        return out;
    }

    function makeClientCoin(norm, nahBig, blockHeight, confirmations, extra = null) {
        return {
            outpoint: norm.outpoint,
            txid: norm.txid,
            vout: norm.vout,
            sats: norm.sats,
            nah: nahBig,
            ...(blockHeight > 0 ? { block_height: blockHeight } : {}),
            confirmations: Math.max(0, confirmations),
            ...(extra || {})
        };
    }

    function collectConfirmedVaultUtxoNah(nahUtxos, getMpConfirmedState, onUnconfirmedMp = null, onMissingMp = null) {
        const map = new Map();
        for (const u of (nahUtxos || [])) {
            const norm = normalizeCoinItem(u);
            if (!norm || norm.nah <= 0n) continue;
            const mpState = getMpConfirmedState(norm.outpoint);
            const uBlk = readNahItemBlockState(u, true);
            if (mpState === null) {
                if (onMissingMp) onMissingMp(norm, uBlk);
                if (uBlk.confirmed) map.set(norm.outpoint, norm.nah);
            } else if (mpState === true) {
                if (u.confirmed !== false) map.set(norm.outpoint, norm.nah);
            } else if (onUnconfirmedMp) {
                onUnconfirmedMp(norm);
            }
        }
        return map;
    }

    // --- 2. V80 AUTH, SCHNORR RECEIPTS & SPARSE MERKLE-SUM POR VERIFIERS ---
    function formatProtocolTranscript(action, ...parts) {
        return `nah_${action}_${K.PROTOCOL_TAG_V}|` + parts.map(p => String(p)).join("|");
    }

    async function buildSignedStationAuth({ stationPubkeyHex, action, parts = [], serverTimeOffsetSec = 0, expectedAddress = "" }) {
        const stPk32 = K.hexToBytes(stationPubkeyHex, 32);
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec) || 0);
        const msgStr = formatProtocolTranscript(action, ...parts, ts);
        const digest32 = await K.taggedHash(STATION_AUTH_DOMAIN_TAG, stPk32, K.utf8Bytes("|"), K.utf8Bytes(msgStr));
        const [sig64] = await K.signTaprootDigestsBatch([digest32], expectedAddress);
        return { timestamp: ts, auth_sig_hex: K.bytesToHex(sig64) };
    }

    async function verifyPaymentReceipt(rcpt, stationPubkeyHex = "") {
        try {
            if (!rcpt || typeof rcpt !== "object") return false;
            const effPkHex = String(stationPubkeyHex || rcpt.station_pubkey_hex || "").trim().toLowerCase();
            if (!K.isHexStr(effPkHex, 64) || !K.isHexStr(rcpt.transfer_id, 32) || !K.isHexStr(rcpt.receipt_sig_hex, 128)) {
                return false;
            }
            const rail = String(rcpt.rail || "").trim().toUpperCase();
            const sAddr = String(rcpt.sender_address || "").trim().toLowerCase();
            const rAddr = String(rcpt.recipient_address || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(sAddr) || !K.isValidP2trAddress(rAddr)) return false;

            const amt = K.parseNonNegBigInt(rcpt.amount_nah, K.MAX_NAH_SUPPLY);
            const opFee = K.parseNonNegBigInt(rcpt.operator_fee_nah ?? 0, K.MAX_NAH_SUPPLY);
            const stSats = K.parseNonNegBigInt(rcpt.station_fee_sats ?? 0, 500000n);
            const ts = K.parseNonNegBigInt(rcpt.created_at, 10000000000n);
            if (amt === null || opFee === null || stSats === null || !ts || !rail) return false;

            const sigHex = rcpt.receipt_sig_hex.trim().toLowerCase();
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
            const cacheKey = `${effPkHex}|${sigHex}|${transcript}`;
            if (VERIFIED_RECEIPT_CACHE.has(cacheKey)) return VERIFIED_RECEIPT_CACHE.get(cacheKey);

            const digest32 = await K.taggedHash(PAYMENT_RECEIPT_DOMAIN_TAG, K.utf8Bytes(transcript));
            const ok = await K.verifySchnorrBip340(digest32, K.hexToBytes(effPkHex, 32), K.hexToBytes(sigHex, 64));
            if (VERIFIED_RECEIPT_CACHE.size > 1024) VERIFIED_RECEIPT_CACHE.clear();
            VERIFIED_RECEIPT_CACHE.set(cacheKey, ok);
            return ok;
        } catch (e) {
            return false;
        }
    }

    async function porNodeHash(depth, leftHash32, leftSumBig, rightHash32, rightSumBig) {
        return await K.taggedHash(
            POR_NODE_HASH_TAG,
            new Uint8Array([depth]),
            leftHash32,
            K.writeU64BE(leftSumBig),
            rightHash32,
            K.writeU64BE(rightSumBig)
        );
    }

    async function porLeafHash(key32, liabilityBig, blind32) {
        return await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("LEAF|"), key32, K.writeU64BE(liabilityBig), blind32);
    }

    async function getEmptyPorSubtreeHashes() {
        if (EMPTY_POR_HASHES) return EMPTY_POR_HASHES;
        const arr = new Array(257);
        arr[256] = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("EMPTY"));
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

    // Causal Monotonic por_seq Verifier: Supports paired (/info + /state), /info-only, and POS /state-only checks
    function verifyPorSeqCoherence({
        stationPublicUrl = "",
        stationPubkeyHex = "",
        vaultAddress = "",
        infoPorSeq = null,
        statePorSeq = null,
        requestStartedAtMs = null,
        stateRequestStartedAtMs = null
    }) {
        try {
            const normPubUrl = K.normalizeOptionalStationUrl(stationPublicUrl, true);
            const stPkHex = String(stationPubkeyHex || "").trim().toLowerCase();
            const cleanV = String(vaultAddress || "").trim().toLowerCase();
            if (!stPkHex || !cleanV) {
                return { ok: false, equivocation: false, reason: "Missing Station identity for reserve sequence check" };
            }

            const hasInfoSeq = infoPorSeq !== null && infoPorSeq !== undefined;
            const hasStateSeq = statePorSeq !== null && statePorSeq !== undefined;
            if (!hasInfoSeq && !hasStateSeq) {
                return { ok: false, equivocation: false, reason: "Missing reserve sequence number" };
            }

            let infoSeq = 0;
            if (hasInfoSeq) {
                infoSeq = Math.floor(Number(infoPorSeq || 0));
                if (!Number.isSafeInteger(infoSeq) || infoSeq < 1) {
                    return { ok: false, equivocation: false, reason: "Invalid Station reserve sequence number" };
                }
            }

            let stSeq = 0;
            if (hasStateSeq) {
                stSeq = Math.floor(Number(statePorSeq || 0));
                if (!Number.isSafeInteger(stSeq) || stSeq < 1) {
                    return { ok: false, equivocation: false, reason: "Invalid Pocket reserve sequence number" };
                }
                if (hasInfoSeq && Math.abs(stSeq - infoSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
                    return {
                        ok: false,
                        equivocation: true,
                        reason: `Security Alert: Station served divergent reserve sequences (#${infoSeq} on /info vs. #${stSeq} on /state)`
                    };
                }
            }

            const nowMs = Date.now();
            const infoReqStart = (requestStartedAtMs !== null && requestStartedAtMs !== undefined && Number.isFinite(Number(requestStartedAtMs)))
                ? Number(requestStartedAtMs)
                : nowMs;
            const stateReqStart = (stateRequestStartedAtMs !== null && stateRequestStartedAtMs !== undefined && Number.isFinite(Number(stateRequestStartedAtMs)))
                ? Number(stateRequestStartedAtMs)
                : infoReqStart;

            const key = `${normPubUrl}|${stPkHex}|${cleanV}`;
            const prev = SESSION_POR_SEQ_WATERMARK.get(key);
            if (prev) {
                if (hasInfoSeq && prev.infoSeq > 0) {
                    const infoOverlapped = (infoReqStart < prev.recordedAtMs) && ((prev.recordedAtMs - infoReqStart) <= POR_INFLIGHT_OVERLAP_MS);
                    const infoTol = infoOverlapped ? POR_INFLIGHT_SEQ_TOLERANCE : 0;
                    if ((infoSeq + infoTol) < prev.infoSeq) {
                        return {
                            ok: false,
                            equivocation: true,
                            reason: `Security Alert: Station /info reserve sequence rolled backward (#${infoSeq} < #${prev.infoSeq})`
                        };
                    }
                }
                if (hasStateSeq) {
                    if (!hasInfoSeq && prev.infoSeq > 0 && (prev.infoSeq - stSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
                        return {
                            ok: false,
                            equivocation: true,
                            reason: `Security Alert: Station /state reserve sequence lagged behind /info (#${stSeq} vs. #${prev.infoSeq})`
                        };
                    }
                    if (prev.stateSeq > 0) {
                        const stateOverlapped = (stateReqStart < prev.recordedAtMs) && ((prev.recordedAtMs - stateReqStart) <= POR_INFLIGHT_OVERLAP_MS);
                        const stateTol = stateOverlapped ? POR_INFLIGHT_SEQ_TOLERANCE : 0;
                        if ((stSeq + stateTol) < prev.stateSeq) {
                            return {
                                ok: false,
                                equivocation: true,
                                reason: `Security Alert: Station /state reserve sequence rolled backward (#${stSeq} < #${prev.stateSeq})`
                            };
                        }
                    }
                }
            } else if (SESSION_POR_SEQ_WATERMARK.size >= 64) {
                SESSION_POR_SEQ_WATERMARK.delete(SESSION_POR_SEQ_WATERMARK.keys().next().value);
            }

            SESSION_POR_SEQ_WATERMARK.set(key, {
                infoSeq: hasInfoSeq ? (prev ? Math.max(prev.infoSeq, infoSeq) : infoSeq) : (prev ? prev.infoSeq : 0),
                stateSeq: hasStateSeq ? (prev ? Math.max(prev.stateSeq, stSeq) : stSeq) : (prev ? prev.stateSeq : 0),
                recordedAtMs: prev ? Math.max(prev.recordedAtMs, nowMs) : nowMs
            });
            return { ok: true, equivocation: false, reason: "Verified" };
        } catch (e) {
            return { ok: false, equivocation: false, reason: e.message || "Reserve sequence check failed" };
        }
    }

    async function verifyPorRootEnvelope(porObj, stationPubkeyHex, vaultAddress, stationPublicUrl = "") {
        try {
            if (!porObj || typeof porObj !== "object") return { ok: false, reason: "Missing reserve proof" };
            const stPk32 = K.hexToBytes(stationPubkeyHex || porObj.station_pubkey_hex, 32);
            const stPkHex = K.bytesToHex(stPk32);
            const cleanV = String(vaultAddress || porObj.vault_address || "").trim().toLowerCase();
            const vPk32 = K.decodeP2trAddress(cleanV);
            if (!vPk32) return { ok: false, reason: "Invalid Vault bc1p address" };
            if (porObj.vault_address && String(porObj.vault_address).trim().toLowerCase() !== cleanV) {
                return { ok: false, reason: "Reserve proof Vault address does not match Station Hot Vault" };
            }

            const rHex = String(porObj.por_root_hex || "").trim().toLowerCase();
            if (!K.isHexStr(rHex, 64)) return { ok: false, reason: "Invalid reserve proof root hash" };

            const totLiab = K.parseNonNegBigInt(porObj.por_total_liabilities_nah, K.MAX_NAH_SUPPLY);
            const leafCnt = K.parseNonNegBigInt(porObj.por_leaf_count, 50000000n);
            const rTs = K.parseNonNegBigInt(porObj.por_root_ts, 10000000000n);
            const porSeqBig = K.parseNonNegBigInt(porObj.por_seq ?? 1, 10000000000n);
            if (totLiab === null || leafCnt === null || !rTs || !porSeqBig) return { ok: false, reason: "Invalid reserve proof bounds" };

            const curTs = BigInt(Math.floor(Date.now() / 1000));
            if (rTs < (curTs - POR_MAX_PAST_AGE_SEC) || rTs > (curTs + POR_MAX_FUTURE_SKEW_SEC)) {
                return { ok: false, reason: "Station reserve proof timestamp is out of date (check your device clock or tap ↻ SYNC)" };
            }

            if (leafCnt === 0n) {
                const expEmptyHex = K.bytesToHex(await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(`${K.PROTOCOL_TAG_V}|EMPTY|${cleanV}|${rTs.toString()}`)));
                if (totLiab !== 0n || rHex !== expEmptyHex) {
                    return { ok: false, reason: "Invalid empty Station reserve proof" };
                }
            } else if (totLiab < leafCnt) {
                return { ok: false, reason: "Reserve proof sum is below active Pocket count" };
            }

            const rootMsg = formatProtocolTranscript("por_root", cleanV, rHex, totLiab.toString(), leafCnt.toString(), rTs.toString());
            const rootDigest = await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(rootMsg));
            if (!K.isHexStr(porObj.por_sig_hex, 128) || !(await K.verifySchnorrBip340(rootDigest, stPk32, K.hexToBytes(porObj.por_sig_hex, 64)))) {
                return { ok: false, reason: "Invalid Station reserve proof signature" };
            }

            const normPubUrl = K.normalizeOptionalStationUrl(stationPublicUrl, true);
            const bindMsg = formatProtocolTranscript("vault_bind", normPubUrl, stPkHex, cleanV, rHex, rTs.toString());
            const bindDigest = await K.taggedHash(VAULT_BIND_DOMAIN_TAG, K.utf8Bytes(bindMsg));
            if (!K.isHexStr(porObj.vault_bind_sig_hex, 128) || !(await K.verifySchnorrBip340(bindDigest, vPk32, K.hexToBytes(porObj.vault_bind_sig_hex, 64)))) {
                return { ok: false, reason: "Bitcoin Vault ownership signature check failed" };
            }

            const seqKey = `${normPubUrl}|${stPkHex}|${cleanV}|${porSeqBig.toString()}`;
            const prev = SESSION_POR_ROOTS.get(seqKey);
            if (prev) {
                const sameSummary = (prev.totLiab === totLiab && prev.leafCnt === leafCnt);
                const sameRoot = leafCnt === 0n ? true : (prev.rootHex === rHex);
                if (!sameSummary || !sameRoot) {
                    return {
                        ok: false,
                        equivocation: true,
                        reason: `Security Alert: Station signed conflicting reserve roots at sequence #${porSeqBig.toString()}`
                    };
                }
            } else {
                if (SESSION_POR_ROOTS.size >= 128) {
                    SESSION_POR_ROOTS.delete(SESSION_POR_ROOTS.keys().next().value);
                }
                SESSION_POR_ROOTS.set(seqKey, { rootHex: rHex, totLiab, leafCnt });
            }

            return {
                ok: true,
                reason: "Verified",
                rootHex: rHex,
                totalLiabilitiesNah: totLiab,
                leafCount: Number(leafCnt),
                rootTs: Number(rTs),
                porSeq: Number(porSeqBig)
            };
        } catch (e) {
            return { ok: false, reason: e.message || "Reserve proof verification error" };
        }
    }

    async function verifyPorMerkleSumProof(proof, userAddress, stationPubkeyHex, vaultAddress, expectedLiabilityNah = null, stationPublicUrl = "") {
        try {
            if (!proof || typeof proof !== "object") return { ok: false, reason: "Missing reserve proof" };
            const cleanA = String(userAddress || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(cleanA)) return { ok: false, reason: "Invalid Pocket bc1p address" };
            if (proof.address && String(proof.address).trim().toLowerCase() !== cleanA) {
                return { ok: false, reason: "Reserve proof address mismatch" };
            }

            const rootCheck = await verifyPorRootEnvelope(proof, stationPubkeyHex, vaultAddress, stationPublicUrl);
            if (!rootCheck.ok) return rootCheck;

            const liab = K.parseNonNegBigInt(proof.liability_nah, K.MAX_NAH_SUPPLY);
            if (liab === null) return { ok: false, reason: "Invalid proof balance" };
            if (expectedLiabilityNah !== null && expectedLiabilityNah !== undefined) {
                const expBig = K.parseNonNegBigInt(expectedLiabilityNah, K.MAX_NAH_SUPPLY);
                if (expBig === null || liab !== expBig) {
                    return { ok: false, reason: "Reserve proof balance does not match reported Pocket balance" };
                }
            }

            const steps = proof.steps;
            if (!Array.isArray(steps) || steps.length > 256) return { ok: false, reason: "Invalid reserve proof steps" };

            const k32 = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("KEY|"), K.utf8Bytes(cleanA));
            if (proof.leaf_key_hex && proof.leaf_key_hex.trim().toLowerCase() !== K.bytesToHex(k32)) {
                return { ok: false, reason: "Leaf key hash mismatch" };
            }

            const totLiab = rootCheck.totalLiabilitiesNah;
            const leafCnt = rootCheck.leafCount;
            if (leafCnt === 0) {
                const okEmpty = liab === 0n && steps.length === 0 && !proof.leaf_blind_hex;
                return {
                    ok: okEmpty,
                    reason: okEmpty ? "Verified (0 active Pockets)" : "Non-empty proof on empty root",
                    liabilityNah: 0n,
                    totalLiabilitiesNah: 0n,
                    leafCount: 0,
                    porSeq: rootCheck.porSeq
                };
            }
            if (liab > totLiab) return { ok: false, reason: "Leaf balance exceeds root liability sum" };
            if (leafCnt === 1) {
                if ((liab > 0n && (steps.length !== 0 || liab !== totLiab)) || (liab === 0n && steps.length !== 1)) {
                    return { ok: false, reason: "Invalid single-leaf proof structure" };
                }
            } else if (liab > 0n && steps.length === 0) {
                return { ok: false, reason: "Missing proof branch steps" };
            }

            const emptyHashes = await getEmptyPorSubtreeHashes();
            let curH, curS;
            if (liab > 0n) {
                if (!K.isHexStr(proof.leaf_blind_hex, 64)) return { ok: false, reason: "Missing leaf privacy blind" };
                curH = await porLeafHash(k32, liab, K.hexToBytes(proof.leaf_blind_hex, 32));
                curS = liab;
            } else {
                if (proof.leaf_blind_hex) return { ok: false, reason: "Zero leaf cannot carry blind" };
                curH = emptyHashes[256];
                curS = 0n;
            }

            const keyInt = K.bytesToBigInt(k32);
            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") return { ok: false, reason: "Malformed proof step" };
                const d = Number(st.depth);
                if (!Number.isInteger(d) || d < 0 || d >= curDepth) return { ok: false, reason: "Non-monotonic step depth" };
                if (!K.isHexStr(st.sibling_hash_hex, 64)) return { ok: false, reason: "Invalid sibling hash" };
                const sibH = K.hexToBytes(st.sibling_hash_hex, 32);
                const sibS = K.parseNonNegBigInt(st.sibling_sum_nah, K.MAX_NAH_SUPPLY);
                if (!sibS || sibS < 1n) return { ok: false, reason: "Invalid sibling sum" };

                const foldedOwn = await foldPorEmptyRange(curH, curS, keyInt, curDepth, d + 1, emptyHashes);
                if (porKeyBit(keyInt, d) === 1) {
                    curH = await porNodeHash(d, sibH, sibS, foldedOwn, curS);
                } else {
                    curH = await porNodeHash(d, foldedOwn, curS, sibH, sibS);
                }
                curS += sibS;
                if (curS > K.MAX_NAH_SUPPLY) return { ok: false, reason: "Reserve sum overflow" };
                curDepth = d;
            }

            const finalRootHex = K.bytesToHex(await foldPorEmptyRange(curH, curS, keyInt, curDepth, 0, emptyHashes));
            const ok = (curS === totLiab && finalRootHex === rootCheck.rootHex);
            return {
                ok,
                reason: ok ? "1-for-1 Bitcoin Vault Reserve Proof Verified" : "Reserve proof sum or root mismatch",
                liabilityNah: liab,
                totalLiabilitiesNah: totLiab,
                leafCount: leafCnt,
                porSeq: rootCheck.porSeq,
                rootHex: rootCheck.rootHex
            };
        } catch (e) {
            return { ok: false, reason: e.message || "Reserve proof verification error" };
        }
    }

    // --- 3. SEGWIT V2 WIRE CODEC & CANONICAL ORD-PARITY 0x6a5d RUNESTONE ALLOCATOR ---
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
        return K.concatBytes(K.hexToBytes(txidHex, 32).reverse(), K.writeU32LE(vout));
    }

    function encodeTxOutLE(valueBig, spkBytes) {
        return K.concatBytes(K.writeU64LE(valueBig), encodeVarInt(spkBytes.length), spkBytes);
    }

    async function serializeTaprootKeypathTx(version, inputs, outputs, sigs, locktime = 0) {
        const verB = K.writeU32LE(version);
        const ltB = K.writeU32LE(locktime);
        const serIns = inputs.map(i => K.concatBytes(
            encodeOutpointLE(i.txid, i.vout),
            new Uint8Array([0x00]),
            K.writeU32LE(i.sequence ?? 0xfffffffd)
        ));
        const serOuts = outputs.map(o => encodeTxOutLE(o.value, o.scriptPubKey));
        const bodyIo = K.concatBytes(encodeVarInt(serIns.length), ...serIns, encodeVarInt(serOuts.length), ...serOuts);
        const serWits = sigs.map(s => K.concatBytes(new Uint8Array([0x01, s.length]), s));

        const baseRaw = K.concatBytes(verB, bodyIo, ltB);
        const fullRaw = K.concatBytes(verB, new Uint8Array([0x00, 0x01]), bodyIo, ...serWits, ltB);
        const txid = K.bytesToHex(new Uint8Array(await K.sha256d(baseRaw)).reverse());
        const vsize = Math.ceil((baseRaw.length * 3 + fullRaw.length) / 4);
        return { txid, vsize, rawHex: K.bytesToHex(fullRaw) };
    }

    function readVarInt(buf, pos) {
        if (pos >= buf.length) throw new Error("Truncated transaction varint");
        const b0 = buf[pos];
        if (b0 < 0xfd) return [b0, pos + 1];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (b0 === 0xfd) {
            if (pos + 3 > buf.length) throw new Error("Truncated 16-bit varint");
            const v = dv.getUint16(pos + 1, true);
            if (v < 0xfd) throw new Error("Non-canonical 16-bit varint");
            return [v, pos + 3];
        }
        if (b0 === 0xfe) {
            if (pos + 5 > buf.length) throw new Error("Truncated 32-bit varint");
            const v = dv.getUint32(pos + 1, true);
            if (v < 0x10000) throw new Error("Non-canonical 32-bit varint");
            return [v, pos + 5];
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
                const part = BigInt(b & 0x7f) << shift;
                if ((n | part) > K.U128_MAX) return null;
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

    function encodeNahRunestoneSpk(edicts, totalOutputs, defaultPointerOut = null) {
        const chunks = [];
        if (defaultPointerOut !== null && defaultPointerOut !== undefined) {
            const ptr = Number(defaultPointerOut);
            if (!Number.isInteger(ptr) || ptr < 0 || ptr >= totalOutputs) {
                throw new Error("Invalid Runestone pointer target");
            }
            chunks.push(encodeLeb128(22n), encodeLeb128(BigInt(ptr)));
        }
        chunks.push(encodeLeb128(0n));
        let prevB = 0n, prevT = 0n;
        for (const ed of edicts) {
            const amt = BigInt(ed.amount);
            const vo = Number(ed.outputIndex);
            if (amt <= 0n || vo < 1 || vo >= totalOutputs) {
                throw new Error("Invalid Runestone edict target");
            }
            const dB = K.NAH_RUNE_BLOCK - prevB;
            const dT = dB === 0n ? (K.NAH_RUNE_TX - prevT) : K.NAH_RUNE_TX;
            prevB = K.NAH_RUNE_BLOCK;
            prevT = K.NAH_RUNE_TX;
            chunks.push(encodeLeb128(dB), encodeLeb128(dT), encodeLeb128(amt), encodeLeb128(BigInt(vo)));
        }
        const payload = K.concatBytes(...chunks);
        const hdr = payload.length <= 75 ? new Uint8Array([payload.length]) : new Uint8Array([0x4c, payload.length]);
        if (2 + hdr.length + payload.length > 83) throw new Error("Runestone exceeds 83-byte relay limit");
        return K.concatBytes(new Uint8Array([0x6a, 0x5d]), hdr, payload);
    }

    function extractRunestonePushdata(spk) {
        if (!(spk instanceof Uint8Array) || spk.length < 2 || spk[0] !== 0x6a || spk[1] !== 0x5d) return null;
        let pos = 2;
        const dv = new DataView(spk.buffer, spk.byteOffset, spk.byteLength);
        const chunks = [];
        while (pos < spk.length) {
            const op = spk[pos++];
            let len = 0;
            if (op <= 75) {
                len = op;
            } else if (op === 0x4c && pos + 1 <= spk.length) {
                len = spk[pos++];
            } else if (op === 0x4d && pos + 2 <= spk.length) {
                len = dv.getUint16(pos, true);
                pos += 2;
            } else if (op === 0x4e && pos + 4 <= spk.length) {
                len = dv.getUint32(pos, true);
                pos += 4;
            } else {
                return null;
            }
            if (pos + len > spk.length) return null;
            chunks.push(spk.slice(pos, pos + len));
            pos += len;
        }
        return K.concatBytes(...chunks);
    }

    function makeRunestoneResult(status, alloc = null, openVouts = null, extra = {}) {
        return {
            status,
            alloc: alloc || new Map(),
            openVouts: openVouts || new Set(),
            pointerVo: null,
            etching: false,
            hasNonNahEdict: false,
            edictsCount: 0,
            ...extra
        };
    }

    function allocateNahRunestoneOutputs(outputs, knownInputNah = null) {
        const outs = Array.isArray(outputs) ? outputs : [];
        const nonOpret = [];
        let rsSpk = null;
        for (let idx = 0; idx < outs.length; idx++) {
            const spk = outs[idx] && outs[idx].scriptPubKey;
            if (!(spk instanceof Uint8Array)) continue;
            if (spk.length === 0 || spk[0] !== 0x6a) {
                nonOpret.push(idx);
            } else if (!rsSpk && spk.length >= 2 && spk[0] === 0x6a && spk[1] === 0x5d) {
                rsSpk = spk;
            }
        }
        const nonOpretSet = new Set(nonOpret);
        const firstNonOpret = nonOpret.length > 0 ? nonOpret[0] : null;
        const known = (knownInputNah !== null && knownInputNah !== undefined);
        let remNah = known ? (BigInt(knownInputNah) > 0n ? BigInt(knownInputNah) : 0n) : 0n;

        if (!rsSpk) {
            const alloc = new Map();
            const openVouts = new Set();
            if (firstNonOpret !== null) {
                if (known) {
                    if (remNah > 0n) alloc.set(firstNonOpret, remNah);
                } else {
                    openVouts.add(firstNonOpret);
                }
            }
            return makeRunestoneResult("NONE", alloc, openVouts);
        }

        const payload = extractRunestonePushdata(rsSpk);
        const ints = payload ? decodeLeb128List(payload) : null;
        if (!ints) return makeRunestoneResult("CENOTAPH");

        const fields = new Map();
        let bodyStart = null;
        let i = 0;
        while (i < ints.length) {
            const tag = ints[i];
            if (tag === 0n) {
                bodyStart = i + 1;
                break;
            }
            if ((i + 1) >= ints.length) return makeRunestoneResult("CENOTAPH");
            if (!fields.has(tag)) fields.set(tag, []);
            fields.get(tag).push(ints[i + 1]);
            i += 2;
        }

        const edictsFlat = bodyStart !== null ? ints.slice(bodyStart) : [];
        if ((edictsFlat.length % 4) !== 0) return makeRunestoneResult("CENOTAPH");

        const takeTag = (tagNum, count = 1, validator = null) => {
            const arr = fields.get(tagNum);
            if (!arr || arr.length < count) return null;
            const vals = arr.slice(0, count);
            if (validator && !validator(vals)) return null;
            arr.splice(0, count);
            if (arr.length === 0) fields.delete(tagNum);
            return vals;
        };

        const flagVals = takeTag(2n, 1);
        let flags = flagVals ? flagVals[0] : 0n;
        const etching = (flags & 1n) !== 0n;
        const terms = etching && ((flags & 2n) !== 0n);
        flags &= etching ? ~7n : ~1n;
        if (flags !== 0n) return makeRunestoneResult("CENOTAPH");

        takeTag(4n, 1);
        const pmVals = takeTag(6n, 1);
        const capVals = takeTag(8n, 1);
        const amtVals = takeTag(10n, 1);
        for (const u64Tag of [12n, 14n, 16n, 18n]) {
            takeTag(u64Tag, 1, v => v[0] <= K.U64_MAX);
        }
        takeTag(20n, 2, v => v[0] <= K.U64_MAX && v[1] <= K.U32_MAX && !(v[0] === 0n && v[1] > 0n));
        const outLenBig = BigInt(outs.length);
        const ptrVals = takeTag(22n, 1, v => v[0] < outLenBig);
        const pointerVo = ptrVals ? Number(ptrVals[0]) : null;

        if (etching) {
            const premineAmt = pmVals ? pmVals[0] : 0n;
            const mintCap = (terms && capVals) ? capVals[0] : 0n;
            const mintAmt = (terms && amtVals) ? amtVals[0] : 0n;
            if (premineAmt + (mintCap * mintAmt) > K.U128_MAX) {
                return makeRunestoneResult("CENOTAPH");
            }
        }
        for (const remTag of fields.keys()) {
            if ((remTag & 1n) === 0n) return makeRunestoneResult("CENOTAPH");
        }

        const alloc = new Map();
        const openVouts = new Set();
        let remOpen = true;
        let curB = 0n, curTx = 0n;
        let hasNonNahEdict = false;

        const addAlloc = (voIdx, amountBig) => {
            if (amountBig > 0n) alloc.set(voIdx, (alloc.get(voIdx) || 0n) + amountBig);
        };

        for (let j = 0; j < edictsFlat.length; j += 4) {
            const bD = edictsFlat[j];
            const txD = edictsFlat[j + 1];
            const amt = edictsFlat[j + 2];
            const outVo = edictsFlat[j + 3];
            if (bD > K.U64_MAX || txD > K.U32_MAX || outVo > outLenBig) {
                return makeRunestoneResult("CENOTAPH");
            }
            if (bD === 0n) {
                curTx += txD;
                if (curTx > K.U32_MAX) return makeRunestoneResult("CENOTAPH");
            } else {
                curB += bD;
                if (curB > K.U64_MAX) return makeRunestoneResult("CENOTAPH");
                curTx = txD;
            }
            if (curB === 0n && curTx > 0n) return makeRunestoneResult("CENOTAPH");
            if (!(curB === K.NAH_RUNE_BLOCK && curTx === K.NAH_RUNE_TX)) {
                hasNonNahEdict = true;
                continue;
            }
            if (!known && !remOpen) continue;

            if (outVo === outLenBig) {
                if (!nonOpret.length) continue;
                if (known) {
                    if (amt === 0n) {
                        const nDest = BigInt(nonOpret.length);
                        const baseQ = remNah / nDest;
                        const remQ = remNah % nDest;
                        for (let dIdx = 0; dIdx < nonOpret.length; dIdx++) {
                            addAlloc(nonOpret[dIdx], BigInt(dIdx) < remQ ? (baseQ + 1n) : baseQ);
                        }
                        remNah = 0n;
                    } else {
                        for (const tvo of nonOpret) {
                            if (remNah <= 0n) break;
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
                    const give = amt === 0n ? remNah : (remNah < amt ? remNah : amt);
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

        return makeRunestoneResult("OK", alloc, openVouts, {
            pointerVo,
            etching,
            hasNonNahEdict,
            edictsCount: edictsFlat.length / 4
        });
    }

    function parseEsploraVoutsToOutputs(voutList) {
        if (!Array.isArray(voutList)) return null;
        const outs = [];
        for (const o of voutList) {
            if (!o || typeof o !== "object" || !K.isHexStr(o.scriptpubkey)) return null;
            const val = K.parseNonNegBigInt(o.value ?? 0, K.MAX_SATS_SUPPLY) ?? 0n;
            outs.push({ value: val, scriptPubKey: K.hexToBytes(o.scriptpubkey) });
        }
        return outs;
    }

    // --- 4. UNIFIED 2-SOURCE LIVE BITCOIN TIMECHAIN VAULT POR & POS DETECTORS ---
    function collectSpentOutpointsFromEsploraTxs(txList) {
        const spent = new Set();
        for (const tx of (txList || [])) {
            if (!tx || !Array.isArray(tx.vin)) continue;
            for (const vin of tx.vin) {
                const pOp = vin ? K.parseOutpointString(`${String(vin.txid || "").trim()}:${String(vin.vout ?? "")}`) : null;
                if (pOp) spent.add(pOp.outpoint);
            }
        }
        return spent;
    }

    // Queries nah-core for external Vault parents of txList; seeds 0n for confirmed non-nah outputs & returns unresolved parent Map
    async function seedConfirmedVaultParents(txList, backedNahMap, vaultSpkHex, maxValidBlockHeight, nahQueriedCache = null) {
        const inScopeTxids = new Set();
        for (const tx of (txList || [])) {
            if (tx && K.isHexStr(tx.txid, 64)) {
                inScopeTxids.add(String(tx.txid).trim().toLowerCase());
            }
        }
        const neededByParentTxid = new Map();
        for (const tx of (txList || [])) {
            if (!tx || !Array.isArray(tx.vin)) continue;
            for (const vin of tx.vin) {
                const pOp = vin ? K.parseOutpointString(`${String(vin.txid || "").trim()}:${String(vin.vout ?? "")}`) : null;
                if (!pOp || inScopeTxids.has(pOp.txid) || backedNahMap.has(pOp.outpoint)) continue;
                if (!vin.prevout || typeof vin.prevout.scriptpubkey !== "string") {
                    throw new Error("Missing prevout scriptpubkey on Vault transaction input");
                }
                if (vin.prevout.scriptpubkey.trim().toLowerCase() !== vaultSpkHex) continue;
                if (!neededByParentTxid.has(pOp.txid)) {
                    neededByParentTxid.set(pOp.txid, []);
                }
                neededByParentTxid.get(pOp.txid).push(pOp);
            }
        }
        if (neededByParentTxid.size === 0) return new Map();
        if (neededByParentTxid.size > MAX_VAULT_PARENT_TX_FETCHES) {
            throw new Error("Vault parent lookup budget exceeded");
        }

        const unresolvedByTxid = new Map();
        await Promise.all(Array.from(neededByParentTxid.entries()).map(async ([parentTxid, ops]) => {
            let parentTx = (nahQueriedCache && nahQueriedCache.has(parentTxid))
                ? nahQueriedCache.get(parentTxid)
                : undefined;
            if (parentTx === undefined) {
                try {
                    parentTx = await K.fetchApiJson(`${K.NAH_INDEXER_API}/tx/${parentTxid}`, {}, 6500);
                } catch (err) {
                    if (err && err.httpStatus === 404) {
                        parentTx = null;
                    } else {
                        throw err;
                    }
                }
                if (nahQueriedCache) nahQueriedCache.set(parentTxid, parentTx);
            }

            if (parentTx && !parentTx.error) {
                const pBlk = readNahItemBlockState(parentTx, true);
                if (pBlk.confirmed && (maxValidBlockHeight <= 0 || pBlk.height <= maxValidBlockHeight) && Array.isArray(parentTx.outputs)) {
                    ratchetCachedNahTip(pBlk.height, maxValidBlockHeight);
                    for (const pOp of ops) {
                        const o = matchIndexedOutput(parentTx.outputs, pOp.vout);
                        const amt = o ? (K.parseNonNegBigInt(o.nah ?? o.nah_amount ?? 0, K.MAX_NAH_SUPPLY) ?? 0n) : 0n;
                        backedNahMap.set(pOp.outpoint, amt);
                    }
                    return;
                }
            }
            unresolvedByTxid.set(parentTxid, ops);
        }));
        return unresolvedByTxid;
    }

    // Unified 4-Hop Ancestor Resolver Across Both Chained Block-Lag Txs & 50-Tx Truncated Mempool Chains
    async function hydrateVaultChainAncestors({
        blockLagTxs,
        mpMempoolTxs,
        unconfVaultNahTxids,
        missingConfOps,
        mpLiveMap,
        backedNahMap,
        vaultSpkHex,
        nahTip,
        btcTip
    }) {
        const knownTxById = new Map();
        const registerKnownTx = (tx, isBlockLag) => {
            if (!tx || !K.isHexStr(tx.txid, 64)) return;
            const id = String(tx.txid).trim().toLowerCase();
            if (knownTxById.has(id)) return;
            knownTxById.set(id, tx);
            if (isBlockLag) blockLagTxs.push(tx);
            else mpMempoolTxs.push(tx);
        };
        for (const tx of blockLagTxs) {
            if (tx && K.isHexStr(tx.txid, 64)) knownTxById.set(String(tx.txid).trim().toLowerCase(), tx);
        }
        for (const tx of mpMempoolTxs) {
            if (tx && K.isHexStr(tx.txid, 64)) knownTxById.set(String(tx.txid).trim().toLowerCase(), tx);
        }

        let fetchBudget = MAX_DIRECT_CHAIN_TX_FETCHES;
        const takeBudget = (n = 1) => {
            if (fetchBudget < n) {
                throw new Error("Vault chain lookup budget exceeded during congestion");
            }
            fetchBudget -= n;
        };

        const fetchAndClassifyEsploraTx = async (txid) => {
            const fTx = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${txid}`, {}, 6000);
            if (!fTx || !K.isHexStr(fTx.txid, 64)) {
                throw new Error("Incomplete Vault ancestor transaction");
            }
            const fBlk = readEsploraBlockState(fTx);
            if (fBlk.confirmed) {
                if (fBlk.height > nahTip) registerKnownTx(fTx, true);
            } else {
                registerKnownTx(fTx, false);
            }
            return { tx: fTx, blk: fBlk };
        };

        // 1. Forward recovery if 50+ mempool dust txs truncated a brand-new spend before nah-core saw it
        if (mpMempoolTxs.length >= ESPLORA_MEMPOOL_PAGE_CAP && missingConfOps.length > 0) {
            const spentKnown = collectSpentOutpointsFromEsploraTxs([...blockLagTxs, ...mpMempoolTxs]);
            let fwdQueue = missingConfOps.filter(op => !spentKnown.has(op.outpoint));
            for (let hop = 0; hop < K.MAX_VAULT_MEMPOOL_DEPTH && fwdQueue.length > 0; hop++) {
                const nextFwd = [];
                for (const mOp of fwdQueue) {
                    takeBudget(1);
                    const sp = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${mOp.txid}/outspend/${mOp.vout}`, {}, 5500);
                    if (!sp || !sp.spent || !K.isHexStr(sp.txid, 64)) continue;
                    const childTxid = String(sp.txid).trim().toLowerCase();
                    if (knownTxById.has(childTxid)) continue;

                    takeBudget(1);
                    const { tx: childTx } = await fetchAndClassifyEsploraTx(childTxid);
                    if (Array.isArray(childTx.vout)) {
                        for (let vo = 0; vo < childTx.vout.length; vo++) {
                            const o = childTx.vout[vo];
                            const oSpk = String((o && o.scriptpubkey) || "").trim().toLowerCase();
                            const oVal = K.parseNonNegBigInt(o && o.value, K.MAX_SATS_SUPPLY) ?? 0n;
                            const cOp = `${childTxid}:${vo}`;
                            if (oSpk === vaultSpkHex && oVal >= K.INTERNAL_CARRIER_SATS && !mpLiveMap.has(cOp)) {
                                nextFwd.push({ txid: childTxid, vout: vo, outpoint: cOp });
                            }
                        }
                    }
                }
                fwdQueue = nextFwd;
            }
        }

        // 2. Direct hydration of nah-carrying unconfirmed Vault UTXOs omitted by the 50-tx page cap
        const missingTipTxids = Array.from(unconfVaultNahTxids).filter(txid => !knownTxById.has(txid));
        if (missingTipTxids.length > 0) {
            takeBudget(missingTipTxids.length);
            await Promise.all(missingTipTxids.map(fetchAndClassifyEsploraTx));
        }

        // 3. Unified 4-hop backward ancestor walk across BOTH blockLagTxs (e.g. tx1 -> tx2 in block H > nahTip) and mpMempoolTxs
        const nahQueriedCache = new Map();
        for (let hop = 0; hop <= K.MAX_VAULT_MEMPOOL_DEPTH; hop++) {
            const unresolvedMap = await seedConfirmedVaultParents(
                [...blockLagTxs, ...mpMempoolTxs],
                backedNahMap,
                vaultSpkHex,
                btcTip,
                nahQueriedCache
            );
            if (unresolvedMap.size === 0 || hop === K.MAX_VAULT_MEMPOOL_DEPTH) break;

            const toFetch = Array.from(unresolvedMap.keys()).filter(txid => !knownTxById.has(txid));
            if (toFetch.length === 0) break;
            takeBudget(toFetch.length);

            const fetched = await Promise.all(toFetch.map(fetchAndClassifyEsploraTx));
            for (const { tx, blk } of fetched) {
                const txid = String(tx.txid).trim().toLowerCase();
                if (blk.confirmed && blk.height >= 1 && blk.height <= nahTip) {
                    // nah-core is already synced past blk.height and has no nah record for txid => plain-sat 0-nah input
                    for (const pOp of (unresolvedMap.get(txid) || [])) {
                        backedNahMap.set(pOp.outpoint, 0n);
                    }
                }
            }
        }
    }

    function propagateVaultTxMapNah(txList, knownNahMap, vaultSpkHex, maxPasses = 6) {
        const remaining = [];
        for (const tx of (txList || [])) {
            if (tx && K.isHexStr(tx.txid, 64) && Array.isArray(tx.vin) && Array.isArray(tx.vout)) {
                remaining.push(tx);
            }
        }
        for (let pass = 0; pass < maxPasses && remaining.length > 0; pass++) {
            let progressed = false;
            for (let i = remaining.length - 1; i >= 0; i--) {
                const tx = remaining[i];
                const txid = String(tx.txid).trim().toLowerCase();
                let allVaultParentsReady = true;
                let sumInNah = 0n;

                for (const vin of tx.vin) {
                    const pOp = vin ? K.parseOutpointString(`${String(vin.txid || "").trim()}:${String(vin.vout ?? "")}`) : null;
                    if (!pOp) continue;
                    if (knownNahMap.has(pOp.outpoint)) {
                        sumInNah += knownNahMap.get(pOp.outpoint);
                    } else if (String((vin.prevout && vin.prevout.scriptpubkey) || "").trim().toLowerCase() === vaultSpkHex) {
                        allVaultParentsReady = false;
                    }
                }
                if (!allVaultParentsReady && pass < (maxPasses - 1)) continue;

                const outs = parseEsploraVoutsToOutputs(tx.vout);
                if (outs) {
                    const rs = sumInNah > 0n ? allocateNahRunestoneOutputs(outs, sumInNah) : null;
                    for (let voIdx = 0; voIdx < outs.length; voIdx++) {
                        if (K.bytesToHex(outs[voIdx].scriptPubKey) === vaultSpkHex) {
                            const allocAmt = (rs && rs.status !== "CENOTAPH") ? (rs.alloc.get(voIdx) || 0n) : 0n;
                            knownNahMap.set(`${txid}:${voIdx}`, allocAmt);
                        }
                    }
                }
                remaining.splice(i, 1);
                progressed = true;
            }
            if (!progressed) break;
        }
    }

    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig = 0n, stationReportedTip = 0, forceTipRefresh = false) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanV)) {
            return { reachable: false, coversLiabilities: false, confirmingCovers: false, reason: "Invalid Vault bc1p address" };
        }
        const reqBig = K.parseNonNegBigInt(requiredLiabilitiesBig, K.MAX_NAH_SUPPLY) ?? 0n;
        const vaultSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanV));

        const unreachableResult = (msg) => ({
            reachable: false,
            confirmedVaultNah: null,
            netPendingNah: 0n,
            mempoolAdjustedNah: null,
            coversLiabilities: false,
            confirmingCovers: false,
            reason: msg
        });

        try {
            const [nahSettled, mpUtxoSettled, mpTipSettled] = await Promise.allSettled([
                K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 7000),
                K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 7000),
                K.fetchApiJson(`${K.MEMPOOL_REST_API}/blocks/tip/height`, {}, 6000)
            ]);

            if (nahSettled.status !== "fulfilled" || mpUtxoSettled.status !== "fulfilled" || mpTipSettled.status !== "fulfilled") {
                return unreachableResult("Bitcoin timechain explorer (mempool.space / nah-core) temporarily unreachable — live on-chain Vault balance unverified");
            }

            const data = nahSettled.value;
            const rawMpUtxos = mpUtxoSettled.value;
            const btcTip = extractNodeTipHeight(mpTipSettled.value);
            if (!data || typeof data !== "object" || !Array.isArray(data.utxos) || !Array.isArray(rawMpUtxos) || btcTip <= Number(K.NAH_RUNE_BLOCK)) {
                return unreachableResult("Incomplete response from Bitcoin timechain explorer — live on-chain Vault balance unverified");
            }

            let nahTip = extractNodeTipHeight(data);
            const histFloor = extractMaxConfirmedHistoryHeight(data, btcTip);
            if (nahTip <= Number(K.NAH_RUNE_BLOCK)) {
                try {
                    nahTip = await resolveNahIndexerTip(data, 5000, { forceRefresh: Boolean(forceTipRefresh), maxHeightCap: btcTip });
                } catch (e) {
                    return unreachableResult("nah-core indexer /status temporarily unreachable — live on-chain Vault balance unverified");
                }
            } else {
                nahTip = Math.max(nahTip, histFloor);
                cachedNahStatusTip = { height: Math.max(cachedNahStatusTip.height, nahTip), ts: Date.now() };
            }
            if (nahTip <= Number(K.NAH_RUNE_BLOCK)) {
                return unreachableResult("nah-core indexer sync height unavailable");
            }
            if ((btcTip - nahTip) > QUORUM_MAX_TIP_LAG_BLOCKS) {
                return unreachableResult(`nah-core indexer (${nahTip.toLocaleString("en-US")}) is catching up with Bitcoin tip (${btcTip.toLocaleString("en-US")}) — live Vault check paused`);
            }

            const repTip = Math.max(0, Math.floor(Number(stationReportedTip) || 0));
            if (repTip > Number(K.NAH_RUNE_BLOCK) && (repTip - btcTip) > QUORUM_MAX_TIP_LAG_BLOCKS) {
                return {
                    reachable: true,
                    confirmedVaultNah: 0n,
                    netPendingNah: 0n,
                    mempoolAdjustedNah: 0n,
                    coversLiabilities: false,
                    confirmingCovers: false,
                    reason: `Station reported block height (${repTip.toLocaleString("en-US")}) ahead of public Bitcoin timechain (${btcTip.toLocaleString("en-US")})`
                };
            }

            const mpLiveMap = new Map();
            const postNahTipTxids = new Set();
            let hasUnconfirmedMpUtxo = false;
            for (const rawU of rawMpUtxos) {
                const norm = normalizeCoinItem(rawU);
                if (!norm || norm.sats < K.INTERNAL_CARRIER_SATS) continue;
                const blk = readEsploraBlockState(rawU);
                if (!blk.confirmed) hasUnconfirmedMpUtxo = true;
                if (blk.confirmed && blk.height > nahTip) postNahTipTxids.add(norm.txid);
                mpLiveMap.set(norm.outpoint, { confirmed: blk.confirmed, blockHeight: blk.height, sats: norm.sats, txid: norm.txid });
            }

            const unconfVaultNahTxids = new Set();
            const missingConfOps = [];
            let hasMissingIndexedOp = false;
            const backedNahMap = collectConfirmedVaultUtxoNah(
                data.utxos,
                (op) => {
                    const m = mpLiveMap.get(op);
                    return m ? m.confirmed : null;
                },
                (norm) => { unconfVaultNahTxids.add(norm.txid); },
                (norm, uBlk) => {
                    hasMissingIndexedOp = true;
                    if (uBlk.confirmed) missingConfOps.push(norm);
                }
            );

            let hasUnbackedPostTipUtxo = false;
            for (const [op, mpInfo] of mpLiveMap.entries()) {
                if (mpInfo.confirmed && mpInfo.blockHeight > nahTip && !backedNahMap.has(op)) {
                    hasUnbackedPostTipUtxo = true;
                    break;
                }
            }

            const blockLagTxs = [];
            if ((hasMissingIndexedOp || hasUnbackedPostTipUtxo) && postNahTipTxids.size > 0) {
                if (postNahTipTxids.size > 8) {
                    return unreachableResult("nah-core indexer is catching up with recent Vault transactions — live Vault check paused");
                }
                const fetchedLag = await Promise.all(
                    Array.from(postNahTipTxids).map(txid => K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${txid}`, {}, 6000))
                );
                blockLagTxs.push(...fetchedLag);
            }

            let mpMempoolTxs = [];
            if (hasMissingIndexedOp || hasUnconfirmedMpUtxo || unconfVaultNahTxids.size > 0) {
                const rawMempool = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/txs/mempool`, {}, 6500);
                if (!Array.isArray(rawMempool)) {
                    return unreachableResult("Invalid mempool transaction list from Bitcoin timechain explorer");
                }
                mpMempoolTxs = rawMempool;
            }

            if (blockLagTxs.length > 0 || mpMempoolTxs.length > 0 || unconfVaultNahTxids.size > 0) {
                await hydrateVaultChainAncestors({
                    blockLagTxs,
                    mpMempoolTxs,
                    unconfVaultNahTxids,
                    missingConfOps,
                    mpLiveMap,
                    backedNahMap,
                    vaultSpkHex,
                    nahTip,
                    btcTip
                });
            }

            if (blockLagTxs.length > 0) {
                propagateVaultTxMapNah(blockLagTxs, backedNahMap, vaultSpkHex, K.MAX_VAULT_MEMPOOL_DEPTH + 2);
            }

            let strictConfirmedUnspentNah = 0n;
            for (const [op, mpInfo] of mpLiveMap.entries()) {
                if (mpInfo.confirmed) {
                    strictConfirmedUnspentNah += (backedNahMap.get(op) || 0n);
                }
            }

            let mempoolSpentConfirmedNah = 0n;
            if (mpMempoolTxs.length > 0) {
                const unconfTxids = new Set();
                for (const tx of mpMempoolTxs) {
                    if (tx && K.isHexStr(tx.txid, 64)) unconfTxids.add(String(tx.txid).trim().toLowerCase());
                }
                const rootConfirmedSpentOps = new Set();
                for (const tx of mpMempoolTxs) {
                    if (!tx || !Array.isArray(tx.vin)) continue;
                    for (const vin of tx.vin) {
                        const pOp = vin ? K.parseOutpointString(`${String(vin.txid || "").trim()}:${String(vin.vout ?? "")}`) : null;
                        if (!pOp || unconfTxids.has(pOp.txid)) continue;
                        if (String((vin.prevout && vin.prevout.scriptpubkey) || "").trim().toLowerCase() === vaultSpkHex) {
                            rootConfirmedSpentOps.add(pOp.outpoint);
                        }
                    }
                }
                for (const op of rootConfirmedSpentOps) {
                    if (!mpLiveMap.has(op)) {
                        mempoolSpentConfirmedNah += (backedNahMap.get(op) || 0n);
                    }
                }
                propagateVaultTxMapNah(mpMempoolTxs, backedNahMap, vaultSpkHex, K.MAX_VAULT_MEMPOOL_DEPTH + 2);
            }

            const preMempoolConfirmedNah = strictConfirmedUnspentNah + mempoolSpentConfirmedNah;

            let vaultBackedLiveNah = 0n;
            const accountedUnconfTxids = new Set();
            for (const [op, mpInfo] of mpLiveMap.entries()) {
                const amt = backedNahMap.get(op) || 0n;
                if (amt > 0n) {
                    vaultBackedLiveNah += amt;
                    if (!mpInfo.confirmed) accountedUnconfTxids.add(mpInfo.txid);
                }
            }

            let externalIncomingUnconfNah = 0n;
            if (hasUnconfirmedMpUtxo && Array.isArray(data.history)) {
                const unconfMpTxids = new Set();
                for (const mpInfo of mpLiveMap.values()) {
                    if (!mpInfo.confirmed) unconfMpTxids.add(mpInfo.txid);
                }
                for (const h of data.history) {
                    if (!h || typeof h !== "object" || h.type !== "RECEIVED") continue;
                    const hTxid = String(h.txid || "").trim().toLowerCase();
                    if (readNahItemBlockState(h, true).confirmed || !unconfMpTxids.has(hTxid) || accountedUnconfTxids.has(hTxid)) continue;
                    if (String(h.counterparty || "").trim().toLowerCase() === cleanV) continue;
                    externalIncomingUnconfNah += (K.parseNonNegBigInt(h.amount ?? 0, K.MAX_NAH_SUPPLY) ?? 0n);
                    accountedUnconfTxids.add(hTxid);
                }
            }

            const mempoolAdjusted = vaultBackedLiveNah + externalIncomingUnconfNah;
            const netPendingNah = mempoolAdjusted - preMempoolConfirmedNah;
            const covers = vaultBackedLiveNah >= reqBig;
            const confirmingCovers = !covers && (mempoolAdjusted >= reqBig);

            let reason = "2-source Bitcoin timechain Vault nah balance verified";
            if (confirmingCovers) {
                reason = `Vault funding transaction confirming on the Bitcoin timechain (${K.formatNahInt(vaultBackedLiveNah)} confirmed-backed, ${K.formatNahInt(mempoolAdjusted)} after mempool)`;
            } else if (!covers) {
                reason = preMempoolConfirmedNah >= reqBig
                    ? `Pending mempool outflow reduces Vault (${K.formatNahInt(vaultBackedLiveNah)}) below Pocket balances (${K.formatNahInt(reqBig)})`
                    : `Confirmed Bitcoin timechain Vault (${K.formatNahInt(vaultBackedLiveNah)}) is below Pocket balances (${K.formatNahInt(reqBig)})`;
            }

            return {
                reachable: true,
                confirmedVaultNah: vaultBackedLiveNah,
                netPendingNah,
                mempoolAdjustedNah: mempoolAdjusted,
                coversLiabilities: covers,
                confirmingCovers,
                reason
            };
        } catch (err) {
            return unreachableResult("Bitcoin timechain explorer temporarily unreachable — live on-chain Vault balance unverified");
        }
    }

    async function populateColdBaseline(data, target, isLateRecovery = false) {
        if (!data || typeof data !== "object") return target;
        const hist = Array.isArray(data.history) ? data.history : [];
        let maxHistHeight = 0;
        const nowSec = Math.floor(Date.now() / 1000);
        const createdSec = Number(target.baselineCreatedAtSec || nowSec);
        const withinEarlyGrace = (nowSec - createdSec) <= LATE_BASELINE_GRACE_SEC;

        for (const tx of hist) {
            if (!tx || typeof tx !== "object" || !K.isHexStr(tx.txid, 64)) continue;
            const txid = String(tx.txid).trim().toLowerCase();
            const blk = readNahItemBlockState(tx, true);
            if (!blk.confirmed) {
                if (!isLateRecovery) {
                    target.unconfirmedTxids.add(txid);
                } else {
                    const txTs = Number(tx.ts || tx.timestamp || tx.first_seen || 0);
                    if (withinEarlyGrace || (txTs > 0 && txTs < (createdSec - 3))) {
                        target.lateUnconfirmedTxids.add(txid);
                    }
                }
            } else {
                target.knownTxids.add(txid);
                if (blk.height > maxHistHeight) maxHistHeight = blk.height;
            }
        }
        let syncH = extractNodeTipHeight(data);
        if (syncH <= Number(K.NAH_RUNE_BLOCK)) {
            try { syncH = await resolveNahIndexerTip(data, 4000); } catch (e) {}
        }
        if (syncH > Number(K.NAH_RUNE_BLOCK)) {
            target.syncedHeight = Math.max(syncH, maxHistHeight);
            target.ok = true;
        }
        return target;
    }

    async function snapshotColdAddressBaseline(address) {
        const target = {
            ok: false,
            syncedHeight: 0,
            baselineCreatedAtSec: Math.floor(Date.now() / 1000),
            knownTxids: new Set(),
            unconfirmedTxids: new Set(),
            lateUnconfirmedTxids: new Set()
        };
        const cleanA = String(address || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanA)) return target;

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const data = await K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanA)}`, {}, 5000);
                await populateColdBaseline(data, target, false);
                if (target.ok) return target;
            } catch (e) {}
            if (attempt === 0) {
                await new Promise(resolve => setTimeout(resolve, 320));
            }
        }
        return target;
    }

    async function detectColdAddressMempoolNah({
        coldAddress,
        vaultAddress = "",
        exactAmountNah = 0n,
        minAmountNah = 1n,
        baseline = null,
        watchedMempoolTxids = null,
        paidTxids = null,
        verifiedVaultExitAmounts = null
    }) {
        const cleanC = String(coldAddress || "").trim().toLowerCase();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanC)) return null;
        const exactBig = K.parseNonNegBigInt(exactAmountNah, K.MAX_NAH_SUPPLY) ?? 0n;
        const floorBig = K.parseStrictNahAmount(minAmountNah) ?? 1n;

        const allowedVaultExitSet = new Set();
        if (verifiedVaultExitAmounts) {
            for (const item of verifiedVaultExitAmounts) {
                const b = K.parseStrictNahAmount(item);
                if (b) allowedVaultExitSet.add(b.toString());
            }
        }

        try {
            const data = await K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanC)}`, {}, 5500);
            if (!data || typeof data !== "object") return null;

            if (baseline && typeof baseline === "object" && !baseline.ok) {
                await populateColdBaseline(data, baseline, true);
                if (!baseline.ok) return null;
            }

            const hist = Array.isArray(data.history) ? data.history : [];
            let unconfHit = null;
            for (const tx of hist) {
                if (!tx || typeof tx !== "object" || tx.type !== "RECEIVED") continue;
                const txid = String(tx.txid || "").trim().toLowerCase();
                if (!K.isHexStr(txid, 64)) continue;
                if (paidTxids instanceof Set && paidTxids.has(txid)) continue;

                const amt = K.parseNonNegBigInt(tx.amount ?? 0, K.MAX_NAH_SUPPLY) ?? 0n;
                if (amt <= 0n || (exactBig > 0n ? (amt !== exactBig) : (amt < floorBig))) continue;

                const cp = String(tx.counterparty || "").trim();
                const isFromVault = Boolean(cleanV && cp && cp.toLowerCase() === cleanV);
                const isVerifiedVaultExit = isFromVault && allowedVaultExitSet.has(amt.toString());
                if (isFromVault && !isVerifiedVaultExit) {
                    continue;
                }

                const isLateBlocked = Boolean(
                    !isVerifiedVaultExit &&
                    baseline &&
                    baseline.lateUnconfirmedTxids instanceof Set &&
                    baseline.lateUnconfirmedTxids.has(txid)
                );

                const blk = readNahItemBlockState(tx, true);
                if (blk.confirmed) {
                    const wasWatched = (watchedMempoolTxids instanceof Set && watchedMempoolTxids.has(txid));
                    const isPostBaselineBlock = Boolean(
                        baseline &&
                        baseline.ok &&
                        baseline.syncedHeight > Number(K.NAH_RUNE_BLOCK) &&
                        blk.height > baseline.syncedHeight &&
                        !isLateBlocked &&
                        !(baseline.knownTxids instanceof Set && baseline.knownTxids.has(txid)) &&
                        !(baseline.unconfirmedTxids instanceof Set && baseline.unconfirmedTxids.has(txid))
                    );
                    if (wasWatched || isPostBaselineBlock) {
                        return { txid, amountNahBig: amt, counterparty: cp, confirmed: true, blockHeight: blk.height };
                    }
                    continue;
                }

                const preExistingUnconf = Boolean(
                    isLateBlocked ||
                    (baseline && (
                        (baseline.unconfirmedTxids instanceof Set && baseline.unconfirmedTxids.has(txid)) ||
                        (baseline.knownTxids instanceof Set && baseline.knownTxids.has(txid))
                    ))
                );
                if (preExistingUnconf || (watchedMempoolTxids instanceof Set && watchedMempoolTxids.has(txid))) continue;

                if (!unconfHit) {
                    unconfHit = { txid, amountNahBig: amt, counterparty: cp, confirmed: false, blockHeight: 0 };
                }
            }
            return unconfHit;
        } catch (e) {}
        return null;
    }

    // --- 5. UNSIGNED BASE TX PARSER, TAPSIGHASH, 2-OF-2 L1 COINS & TX PLANNERS ---
    function parseUnsignedBaseTx(rawHex) {
        const buf = K.hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Truncated transaction");
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const version = dv.getInt32(0, true);
        let pos = 4;
        if (buf[pos] === 0x00) throw new Error("Expected unsigned base transaction without witness");

        const [inCnt, p1] = readVarInt(buf, pos);
        pos = p1;
        if (inCnt < 1) throw new Error("Empty transaction inputs");
        const inputs = [];
        const seenOps = new Set();
        for (let i = 0; i < inCnt; i++) {
            if (pos + 36 > buf.length) throw new Error("Truncated input coin reference");
            const txid = K.bytesToHex(new Uint8Array(buf.slice(pos, pos + 32)).reverse());
            const vout = dv.getUint32(pos + 32, true);
            pos += 36;
            const [sLen, p2] = readVarInt(buf, pos);
            pos = p2;
            if (sLen !== 0 || pos + 4 > buf.length) throw new Error("Unexpected scriptSig in Taproot transaction");
            const seq = dv.getUint32(pos, true);
            pos += 4;
            const outpoint = `${txid}:${vout}`;
            if (seenOps.has(outpoint)) throw new Error("Duplicate transaction input coin");
            seenOps.add(outpoint);
            inputs.push({ txid, vout, outpoint, sequence: seq });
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
        const verB = K.writeU32LE(version);
        const ltB = K.writeU32LE(locktime);
        const shaPrevouts = await K.sha256(K.concatBytes(...inputs.map(i => encodeOutpointLE(i.txid, i.vout))));
        const shaAmounts = await K.sha256(K.concatBytes(...inputs.map(i => K.writeU64LE(i.value))));
        const shaSpks = await K.sha256(K.concatBytes(...inputs.map(i => K.concatBytes(encodeVarInt(i.scriptPubKey.length), i.scriptPubKey))));
        const shaSeqs = await K.sha256(K.concatBytes(...inputs.map(i => K.writeU32LE(i.sequence ?? 0xfffffffd))));
        const shaOuts = await K.sha256(K.concatBytes(...outputs.map(o => encodeTxOutLE(o.value, o.scriptPubKey))));

        const digests = [];
        for (let idx = 0; idx < inputs.length; idx++) {
            const msg = K.concatBytes(
                new Uint8Array([0x00, 0x00]),
                verB,
                ltB,
                shaPrevouts,
                shaAmounts,
                shaSpks,
                shaSeqs,
                shaOuts,
                new Uint8Array([0x00]),
                K.writeU32LE(idx)
            );
            digests.push(await K.taggedHash("TapSighash", msg));
        }
        return digests;
    }

    function makeEmptyWalletCoins(cleanAddr, effTip) {
        return {
            address: cleanAddr,
            synced_tip: effTip,
            nah_coins: [],
            btc_fee_coins: [],
            deposit_btc_fee_coins: [],
            confirming_coins: [],
            incoming_confirming_nah: 0n,
            locked_nah_coins_count: 0,
            locked_nah_total: 0n,
            locked_btc_fee_coins_count: 0,
            locked_btc_fee_sats: 0n,
            cloud_unverified_fee_coins_count: 0,
            cloud_unverified_fee_sats: 0n
        };
    }

    function buildBalancedSatHints(hintCandidates, maxHints = 32) {
        const asc = hintCandidates.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));
        if (asc.length <= maxHints) return asc.reverse().map(c => c.outpoint);
        const half = Math.floor(maxHints / 2);
        return [
            ...asc.slice(0, half).map(c => c.outpoint),
            ...asc.slice(asc.length - (maxHints - half)).reverse().map(c => c.outpoint)
        ];
    }

    async function fetchCrossVerifiedL1Coins(address, stationUrl, options = {}) {
        const cleanAddr = String(address || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanAddr)) throw new Error("Invalid wallet bc1p address");
        const normSt = K.normalizeStationUrl(stationUrl, true);
        const isLoop = K.isLoopbackStationUrl(normSt);
        const opts = (options && typeof options === "object") ? options : {};
        const forceTipRefresh = Boolean(opts.forceTipRefresh);
        const isCloudExplorer = String(opts.stationSyncMode || "").trim().toUpperCase() === "CLOUD_EXPLORER";

        const [nahAddrSettled, btcUtxoSettled, btcTipSettled] = await Promise.allSettled([
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanAddr)}`, {}, 9000),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanAddr)}/utxo`, {}, 9000),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/blocks/tip/height`, {}, 7000)
        ]);

        const primaryOk = (
            nahAddrSettled.status === "fulfilled" &&
            btcUtxoSettled.status === "fulfilled" &&
            btcTipSettled.status === "fulfilled"
        );
        if (!primaryOk) {
            if (isLoop) {
                const loopCoins = await K.fetchApiJson(`${normSt}/station/v1/coins/${encodeURIComponent(cleanAddr)}`, {}, 9000);
                const btcList = filterAvailableCoins(loopCoins.btc_fee_coins, () => true);
                const confList = filterAvailableCoins(loopCoins.confirming_coins, () => true);
                return {
                    ...makeEmptyWalletCoins(cleanAddr, extractNodeTipHeight(loopCoins)),
                    ...loopCoins,
                    nah_coins: filterAvailableCoins(loopCoins.nah_coins, () => true),
                    btc_fee_coins: btcList,
                    deposit_btc_fee_coins: btcList,
                    confirming_coins: confList,
                    incoming_confirming_nah: confList.reduce((acc, c) => acc + c.nah, 0n)
                };
            }
            const failedSources = [];
            if (nahAddrSettled.status !== "fulfilled") {
                const msg = (nahAddrSettled.reason && nahAddrSettled.reason.message) || "unreachable";
                failedSources.push(`nah-core indexer (api.nahkahmotors.com — ${msg})`);
            }
            if (btcUtxoSettled.status !== "fulfilled" || btcTipSettled.status !== "fulfilled") {
                const reasonObj = btcUtxoSettled.status !== "fulfilled" ? btcUtxoSettled.reason : btcTipSettled.reason;
                const msg = (reasonObj && reasonObj.message) || "unreachable";
                failedSources.push(`Bitcoin mempool node (mempool.space — ${msg})`);
            }
            throw new Error(`Safety Gate: Could not cross-verify timechain coins because ${failedSources.join(" and ")} did not respond. Wait a few seconds and retry.`);
        }

        const nahAddrData = nahAddrSettled.value;
        const rawBtcUtxos = btcUtxoSettled.value;
        const btcTip = btcTipSettled.value;

        if (!nahAddrData || !Array.isArray(nahAddrData.utxos) || !Array.isArray(rawBtcUtxos)) {
            throw new Error("Invalid coin response from Bitcoin timechain / nah-core indexers.");
        }

        const cleanBtcTip = extractNodeTipHeight(btcTip);
        let nahSyncedBlock = extractNodeTipHeight(nahAddrData);
        const histFloor = extractMaxConfirmedHistoryHeight(nahAddrData, cleanBtcTip || Infinity);
        if (nahSyncedBlock <= Number(K.NAH_RUNE_BLOCK)) {
            try {
                nahSyncedBlock = await resolveNahIndexerTip(nahAddrData, 7000, {
                    forceRefresh: forceTipRefresh,
                    maxHeightCap: cleanBtcTip || Infinity
                });
            } catch (stTipErr) {
                if (isLoop) {
                    nahSyncedBlock = cleanBtcTip;
                } else {
                    throw new Error(`Safety Gate: nah-core indexer /status (api.nahkahmotors.com — ${(stTipErr && stTipErr.message) || "unreachable"}) did not respond. Wait a few seconds and retry.`);
                }
            }
        } else {
            nahSyncedBlock = Math.max(nahSyncedBlock, histFloor);
            cachedNahStatusTip = { height: Math.max(cachedNahStatusTip.height, nahSyncedBlock), ts: Date.now() };
        }

        if (nahSyncedBlock <= Number(K.NAH_RUNE_BLOCK) || cleanBtcTip <= Number(K.NAH_RUNE_BLOCK)) {
            throw new Error("Bitcoin timechain or nah-core indexer sync height is temporarily unavailable.");
        }
        const effTip = Math.min(nahSyncedBlock, cleanBtcTip);

        if (rawBtcUtxos.length === 0) {
            return makeEmptyWalletCoins(cleanAddr, effTip);
        }

        const indepNahMap = new Map();
        for (const nu of nahAddrData.utxos) {
            const norm = normalizeCoinItem(nu);
            if (norm && norm.nah > 0n) indepNahMap.set(norm.outpoint, norm.nah);
        }
        const authoritativeNahList = !isPaginatedUtxoEnvelope(nahAddrData, nahAddrData.utxos.length);

        const classifiedBtcUtxos = [];
        const hintCandidates = [];
        let fallbackHintOp = "";
        for (const rawU of rawBtcUtxos) {
            const norm = normalizeCoinItem(rawU);
            if (!norm || K.isSessionOutpointSpent(norm.outpoint)) continue;
            const blk = readEsploraBlockState(rawU, effTip, nahSyncedBlock);
            classifiedBtcUtxos.push({ norm, blk });
            if (!blk.is3Conf) continue;
            if (!fallbackHintOp) fallbackHintOp = norm.outpoint;
            if (!indepNahMap.has(norm.outpoint) && norm.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS) {
                hintCandidates.push(norm);
            }
        }

        const stationNahMap = new Map();
        const stationFeeSet = new Set();
        const stationConfirmingMap = new Map();
        const queriedHintSet = new Set();
        let finalTip = effTip;

        if (fallbackHintOp) {
            const satHints = buildBalancedSatHints(hintCandidates, 32);
            const queryHints = satHints.length > 0 ? satHints : [fallbackHintOp];
            for (const qh of queryHints) queriedHintSet.add(qh);
            let stCoins;
            try {
                stCoins = await K.fetchApiJson(
                    `${normSt}/station/v1/coins/${encodeURIComponent(cleanAddr)}?sat_hints=${encodeURIComponent(queryHints.join(","))}`,
                    {},
                    10000
                );
            } catch (stErr) {
                throw new Error(`Station coin check (${normSt}): ${(stErr && stErr.message) || "temporarily unreachable"}`);
            }
            const stTip = extractNodeTipHeight(stCoins);
            if (stTip > Number(K.NAH_RUNE_BLOCK)) {
                finalTip = Math.min(effTip, stTip);
            }
            for (const sn of ((stCoins && stCoins.nah_coins) || [])) {
                const norm = normalizeCoinItem(sn);
                if (norm && norm.nah > 0n) stationNahMap.set(norm.outpoint, norm.nah);
            }
            for (const sf of ((stCoins && stCoins.btc_fee_coins) || [])) {
                const norm = normalizeCoinItem(sf);
                if (norm && norm.nah === 0n) stationFeeSet.add(norm.outpoint);
            }
            for (const sc of ((stCoins && stCoins.confirming_coins) || [])) {
                const norm = normalizeCoinItem(sc);
                if (norm) stationConfirmingMap.set(norm.outpoint, norm.confirmations);
            }
        }

        const pendingHistNahByTxid = new Map();
        if (Array.isArray(nahAddrData.history)) {
            for (const h of nahAddrData.history) {
                if (!h || typeof h !== "object" || h.type !== "RECEIVED") continue;
                const blk = readNahItemBlockState(h, true, finalTip);
                if (blk.confirmed && blk.confirmations >= K.MIN_L1_CONFIRMATIONS) continue;
                const txid = String(h.txid || "").trim().toLowerCase();
                const amt = K.parseNonNegBigInt(h.amount ?? 0, K.MAX_NAH_SUPPLY) ?? 0n;
                if (K.isHexStr(txid, 64) && amt > 0n) {
                    pendingHistNahByTxid.set(txid, (pendingHistNahByTxid.get(txid) || 0n) + amt);
                }
            }
        }

        const nahCoins = [];
        const btcFeeCoins = [];
        const depositFeeCoins = [];
        const confirmingCoins = [];
        const confirmingUtxoTxids = new Set();
        const countedConfirmingTxids = new Set();
        let confirmingUtxoNahTotal = 0n;
        let lockedNahCoinsCount = 0;
        let lockedNahTotal = 0n;
        let lockedBtcFeeCoinsCount = 0;
        let lockedBtcFeeSats = 0n;
        let cloudUnverifiedFeeCoinsCount = 0;
        let cloudUnverifiedFeeSats = 0n;

        for (const { norm, blk } of classifiedBtcUtxos) {
            const op = norm.outpoint;
            const stConfCount = stationConfirmingMap.get(op);
            const effConfs = (blk.confirmed && blk.height >= 1 && finalTip >= blk.height)
                ? (finalTip - blk.height + 1)
                : 0;
            const isReady3Conf = blk.is3Conf && effConfs >= K.MIN_L1_CONFIRMATIONS && stConfCount === undefined;

            if (!isReady3Conf) {
                confirmingUtxoTxids.add(norm.txid);
                const knownNah = indepNahMap.get(op) || 0n;
                if (knownNah > 0n) {
                    confirmingUtxoNahTotal += knownNah;
                    countedConfirmingTxids.add(norm.txid);
                }
                const dispConfs = stConfCount !== undefined ? stConfCount : effConfs;
                const mayCarryPendingNah = knownNah > 0n || pendingHistNahByTxid.has(norm.txid);
                confirmingCoins.push(makeClientCoin(norm, knownNah, 0, dispConfs, { mayCarryPendingNah }));
                continue;
            }

            if (indepNahMap.has(op)) {
                const indepNah = indepNahMap.get(op);
                if (stationFeeSet.has(op)) {
                    throw new Error(`Security Alert: Station classified nah coin ${op} as a plain sats fee coin — signing aborted.`);
                }
                if (indepNah > 0n && norm.sats >= K.INTERNAL_CARRIER_SATS) {
                    const stNah = stationNahMap.get(op);
                    if (stNah !== undefined && stNah !== indepNah) {
                        throw new Error(`Security Alert: Station misreported nah balance on coin ${op} — signing aborted.`);
                    }
                    if (stNah === indepNah) {
                        nahCoins.push(makeClientCoin(norm, indepNah, blk.height, effConfs));
                    } else {
                        lockedNahCoinsCount++;
                        lockedNahTotal += indepNah;
                    }
                }
            } else {
                if (stationNahMap.has(op)) continue;
                const preRuneZero = (blk.height >= 1 && blk.height < Number(K.NAH_RUNE_BLOCK));
                if (!authoritativeNahList && !preRuneZero) continue;

                const isStdFee = norm.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS && stationFeeSet.has(op);
                const isCloudVout0 = Boolean(
                    !isStdFee &&
                    isCloudExplorer &&
                    !preRuneZero &&
                    norm.vout === 0 &&
                    norm.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS
                );
                if (norm.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS && !isStdFee && queriedHintSet.has(op) && !isCloudVout0) {
                    lockedBtcFeeCoinsCount++;
                    lockedBtcFeeSats += norm.sats;
                    continue;
                }
                const isSub1kDep = norm.sats >= K.MIN_BTC_CHANGE_SATS && norm.sats < K.MIN_WITHDRAW_FEE_COIN_SATS;
                if (!isStdFee && !isSub1kDep && !isCloudVout0) continue;

                const coinObj = makeClientCoin(norm, 0n, blk.height, effConfs);
                if (isStdFee) {
                    btcFeeCoins.push(coinObj);
                } else if (isCloudVout0) {
                    cloudUnverifiedFeeCoinsCount++;
                    cloudUnverifiedFeeSats += norm.sats;
                }
                depositFeeCoins.push(coinObj);
            }
        }

        let incomingConfirmingNah = confirmingUtxoNahTotal;
        for (const [txid, amt] of pendingHistNahByTxid.entries()) {
            if (!countedConfirmingTxids.has(txid) && confirmingUtxoTxids.has(txid)) {
                incomingConfirmingNah += amt;
            }
        }

        nahCoins.sort((a, b) => K.cmpBigDesc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
        btcFeeCoins.sort((a, b) => K.cmpBigDesc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));
        depositFeeCoins.sort((a, b) => K.cmpBigDesc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));

        return {
            address: cleanAddr,
            synced_tip: finalTip,
            nah_coins: nahCoins,
            btc_fee_coins: btcFeeCoins,
            deposit_btc_fee_coins: depositFeeCoins,
            confirming_coins: confirmingCoins,
            incoming_confirming_nah: incomingConfirmingNah,
            locked_nah_coins_count: lockedNahCoinsCount,
            locked_nah_total: lockedNahTotal,
            locked_btc_fee_coins_count: lockedBtcFeeCoinsCount,
            locked_btc_fee_sats: lockedBtcFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedFeeCoinsCount,
            cloud_unverified_fee_sats: cloudUnverifiedFeeSats
        };
    }

    // Fail-Closed 4-Hop Withdrawal Vault Input Verifier (Falls through cleanly to parent trace during 1-block nah-core lag)
    async function fetchWithdrawalVaultPrevouts(vaultInputs, vaultAddress) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const vaultSpk = K.p2trAddressToSpk(cleanV);
        const vaultSpkHex = K.bytesToHex(vaultSpk);

        const [addrSettled, mpUtxoSettled] = await Promise.allSettled([
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 7500),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 7500)
        ]);
        if (addrSettled.status !== "fulfilled" || mpUtxoSettled.status !== "fulfilled") {
            throw new Error("Safety Gate: Could not reach Bitcoin timechain / nah-core indexers to verify Station Vault withdrawal inputs. Wait a few seconds and retry.");
        }

        const addrData = addrSettled.value;
        const rawMpUtxos = mpUtxoSettled.value;
        const addrSyncedHeight = await resolveNahIndexerTip(addrData, 5500);
        const mpConfSet = new Set();
        if (Array.isArray(rawMpUtxos)) {
            for (const mu of rawMpUtxos) {
                const norm = normalizeCoinItem(mu);
                if (norm && readEsploraBlockState(mu).confirmed) mpConfSet.add(norm.outpoint);
            }
        }

        const confirmedVaultNahMap = (addrData && Array.isArray(addrData.utxos) && !isPaginatedUtxoEnvelope(addrData, addrData.utxos.length))
            ? collectConfirmedVaultUtxoNah(addrData.utxos, op => mpConfSet.has(op) ? true : null)
            : null;

        const outpointMemo = new Map();
        let txFetchBudget = MAX_ANCESTOR_TX_FETCHES;
        const makeBudgetedTxFetcher = (baseUrl) => {
            const cache = new Map();
            return async (txid) => {
                if (cache.has(txid)) return cache.get(txid);
                if (txFetchBudget <= 0) {
                    throw new Error("Safety Gate: Withdrawal input ancestor chain exceeded lookup budget.");
                }
                txFetchBudget--;
                const res = await K.fetchApiJson(`${baseUrl}/tx/${txid}`, {}, 7500);
                cache.set(txid, res);
                return res;
            };
        };
        const getMpTx = makeBudgetedTxFetcher(K.MEMPOOL_REST_API);
        const getNahTx = makeBudgetedTxFetcher(K.NAH_INDEXER_API);

        const resolveExactOutpoint = async (txid, vout, depthLeft) => {
            const op = `${txid}:${vout}`;
            if (outpointMemo.has(op)) return outpointMemo.get(op);

            const mpTx = await getMpTx(txid);
            const mpOuts = mpTx ? parseEsploraVoutsToOutputs(mpTx.vout) : null;
            if (!mpOuts || vout < 0 || vout >= mpOuts.length) {
                throw new Error(`Could not independently verify transaction output ${txid.slice(0, 10)}...:${vout} on the Bitcoin timechain.`);
            }
            const curOut = mpOuts[vout];
            const spkHex = K.bytesToHex(curOut.scriptPubKey);
            const mpBlk = readEsploraBlockState(mpTx);

            let resolvedNah = null;
            if (mpBlk.confirmed && mpBlk.height >= 1 && mpBlk.height < Number(K.NAH_RUNE_BLOCK)) {
                resolvedNah = 0n;
            } else {
                const rsOpen = allocateNahRunestoneOutputs(mpOuts, null);
                if (rsOpen.status === "CENOTAPH" || (!rsOpen.openVouts.has(vout) && (rsOpen.alloc.get(vout) || 0n) === 0n)) {
                    resolvedNah = 0n;
                }
            }

            if (resolvedNah === null && mpBlk.confirmed) {
                const nahSyncedPastTx = addrSyncedHeight >= mpBlk.height && mpBlk.height >= Number(K.NAH_RUNE_BLOCK);
                if (spkHex === vaultSpkHex && confirmedVaultNahMap && confirmedVaultNahMap.has(op)) {
                    resolvedNah = confirmedVaultNahMap.get(op);
                } else if (spkHex === vaultSpkHex && confirmedVaultNahMap && mpConfSet.has(op) && nahSyncedPastTx) {
                    resolvedNah = 0n;
                } else {
                    let nahTx = null;
                    try {
                        nahTx = await getNahTx(txid);
                    } catch (err) {
                        if (err && err.httpStatus === 404) {
                            if (nahSyncedPastTx) resolvedNah = 0n;
                        } else {
                            throw err;
                        }
                    }
                    if (resolvedNah === null && nahTx) {
                        if (nahTx.error) {
                            if (nahSyncedPastTx) resolvedNah = 0n;
                        } else if (readNahItemBlockState(nahTx, true).confirmed && Array.isArray(nahTx.outputs)) {
                            const o = matchIndexedOutput(nahTx.outputs, vout);
                            if (o) {
                                resolvedNah = K.parseNonNegBigInt(o.nah ?? o.nah_amount ?? 0, K.MAX_NAH_SUPPLY) ?? 0n;
                            }
                        }
                    }
                }
            }

            if (resolvedNah === null) {
                if (depthLeft <= 0 || !Array.isArray(mpTx.vin) || mpTx.vin.length === 0) {
                    throw new Error(`Safety Gate: Could not verify confirmed nah backing on Vault input ${txid.slice(0, 10)}...:${vout}. Wait for confirmation and retry.`);
                }
                let parentNahSum = 0n;
                for (const vin of mpTx.vin) {
                    const pOp = vin ? K.parseOutpointString(`${String(vin.txid || "").trim()}:${String(vin.vout ?? "")}`) : null;
                    if (!pOp) throw new Error("Malformed ancestor input in prepared withdrawal.");
                    const parentRes = await resolveExactOutpoint(pOp.txid, pOp.vout, depthLeft - 1);
                    parentNahSum += parentRes.nah;
                }
                const rsKnown = allocateNahRunestoneOutputs(mpOuts, parentNahSum);
                resolvedNah = rsKnown.status === "CENOTAPH" ? 0n : (rsKnown.alloc.get(vout) || 0n);
            }

            const entry = { sats: curOut.value, scriptPubKey: curOut.scriptPubKey, nah: resolvedNah };
            outpointMemo.set(op, entry);
            return entry;
        };

        const outMap = new Map();
        for (const vin of vaultInputs) {
            const prev = await resolveExactOutpoint(vin.txid, vin.vout, K.MAX_VAULT_MEMPOOL_DEPTH);
            if (prev.sats < K.INTERNAL_CARRIER_SATS || K.bytesToHex(prev.scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Withdrawal input ${vin.outpoint} does not belong to the Station's Hot Vault address.`);
            }
            outMap.set(vin.outpoint, prev);
        }
        return outMap;
    }

    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins = [], btcFeeCoins = [], feerateSatVb = 1.5 }) {
        const userSpk = K.p2trAddressToSpk(userAddress);
        const vaultSpk = K.p2trAddressToSpk(vaultAddress);
        const wantNah = K.parseStrictNahAmount(amountNah);
        if (!wantNah) throw new Error("Enter a valid whole-number nah deposit amount");

        const rate = Math.min(K.MAX_FEERATE_SAT_VB, Math.max(K.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb) || 1.5));
        const cleanNahPool = filterAvailableCoins(nahCoins, c => c.nah > 0n && c.sats >= K.INTERNAL_CARRIER_SATS);
        if (!cleanNahPool.length) {
            return { ok: false, reason: "No confirmed nah coins (3+ confirmations) found on your Pocket bc1p address." };
        }

        const singles = cleanNahPool
            .filter(c => c.nah >= wantNah)
            .sort((a, b) => K.cmpBigAsc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
        let pickedNah = [];
        let sumNah = 0n;
        if (singles.length > 0) {
            pickedNah = [singles[0]];
            sumNah = singles[0].nah;
        } else {
            const desc = cleanNahPool.slice().sort((a, b) => K.cmpBigDesc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
            for (const c of desc) {
                if (pickedNah.length >= K.MAX_DEPOSIT_PACKETS_PER_TX) break;
                pickedNah.push(c);
                sumNah += c.nah;
                if (sumNah >= wantNah) break;
            }
        }
        if (sumNah < wantNah) {
            const batchHint = cleanNahPool.length > K.MAX_DEPOSIT_PACKETS_PER_TX
                ? ` across your largest ${K.MAX_DEPOSIT_PACKETS_PER_TX} packets per transaction`
                : "";
            return { ok: false, reason: `Insufficient confirmed nah on the Bitcoin timechain (${K.formatNahInt(sumNah)} available${batchHint}).` };
        }

        const changeNah = sumNah - wantNah;
        const edicts = [{ amount: wantNah, outputIndex: 1 }];
        if (changeNah > 0n) edicts.push({ amount: changeNah, outputIndex: 2 });

        const noChgOutCount = 1 + edicts.length;
        const rsSpk = encodeNahRunestoneSpk(edicts, noChgOutCount, changeNah > 0n ? 2 : 0);
        const baseOutsNoChg = [
            { value: 0n, scriptPubKey: rsSpk },
            { value: K.EXTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }
        ];
        if (changeNah > 0n) {
            baseOutsNoChg.push({ value: K.EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
        }
        const baseOutsWithChg = [
            ...baseOutsNoChg,
            { value: K.MIN_BTC_CHANGE_SATS, scriptPubKey: userSpk }
        ];

        const feeAt = (nIn, outs) => BigInt(Math.ceil(estimateTaprootVsize(nIn, outs) * rate));
        const stepInputCost = (curIn, outs) => feeAt(curIn + 1, outs) - feeAt(curIn, outs);

        const usedOps = new Set(pickedNah.map(c => c.outpoint));
        const feePool = filterAvailableCoins(btcFeeCoins, c => c.nah === 0n && c.sats >= K.MIN_BTC_CHANGE_SATS && !usedOps.has(c.outpoint));

        const nahInSats = pickedNah.reduce((acc, c) => acc + c.sats, 0n);
        const reqCarrierSats = K.EXTERNAL_CARRIER_SATS * BigInt(edicts.length);
        const baseIn = pickedNah.length;

        const asc = feePool.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));
        const descS = feePool.slice().sort((a, b) => K.cmpBigDesc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));

        const pickFeeCoinsForOutputs = (outs, minExtraSats, allowPartialFallback) => {
            const meets = (nIn, tot) => tot >= (reqCarrierSats + feeAt(nIn, outs) + minExtraSats);
            if (meets(baseIn, nahInSats)) return { coins: [], totalSats: nahInSats };
            const step0 = stepInputCost(baseIn, outs);
            for (const sc of asc) {
                if (sc.sats > step0 && meets(baseIn + 1, nahInSats + sc.sats)) {
                    return { coins: [sc], totalSats: nahInSats + sc.sats };
                }
            }
            const cand = [];
            let candTot = nahInSats;
            for (const sc of descS) {
                if (cand.length >= 4) break;
                if (sc.sats <= stepInputCost(baseIn + cand.length, outs)) continue;
                cand.push(sc);
                candTot += sc.sats;
                if (meets(baseIn + cand.length, candTot)) {
                    return { coins: cand, totalSats: candTot };
                }
            }
            return allowPartialFallback ? { coins: cand, totalSats: candTot } : null;
        };

        const picked = pickFeeCoinsForOutputs(baseOutsWithChg, K.MIN_BTC_CHANGE_SATS, false) ||
            pickFeeCoinsForOutputs(baseOutsNoChg, 0n, true);
        const pickedSats = picked.coins;
        const totInSats = picked.totalSats;

        const totalInputs = pickedNah.length + pickedSats.length;
        const vzChg = estimateTaprootVsize(totalInputs, baseOutsWithChg);
        const feeChg = BigInt(Math.ceil(vzChg * rate));
        const vzNo = estimateTaprootVsize(totalInputs, baseOutsNoChg);
        const feeNo = BigInt(Math.ceil(vzNo * rate));

        const remChg = totInSats - reqCarrierSats - feeChg;
        if (remChg >= K.MIN_BTC_CHANGE_SATS) {
            if (feeChg > K.MAX_SAFE_MINER_FEE_SATS) return { ok: false, reason: "Network fee exceeds 50,000-sat safety cap." };
            const outs = [...baseOutsWithChg.slice(0, -1), { value: remChg, scriptPubKey: userSpk }];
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
            if (effFee > K.MAX_SAFE_MINER_FEE_SATS) return { ok: false, reason: "Network fee exceeds 50,000-sat safety cap." };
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
            reason: `Need ~${Math.max(1000, shortfall).toLocaleString("en-US")} confirmed plain fee sats on your Pocket bc1p address above to cover the top-up network fee.`
        };
    }

    async function buildSignedPocketDepositTx(params) {
        const plan = planPocketDepositTx(params);
        if (!plan.ok) throw new Error(plan.reason);

        const inputs = [...plan.pickedNah, ...plan.pickedSats].map(c => ({
            txid: c.txid,
            vout: c.vout,
            outpoint: c.outpoint,
            value: c.sats,
            sequence: 0xfffffffd,
            scriptPubKey: plan.userSpk
        }));

        const digests = await computeTaprootKeypathSighashes(2, inputs, plan.outputs, 0);
        const sigs = await K.signTaprootDigestsBatch(digests, params.userAddress);
        const { txid, vsize, rawHex } = await serializeTaprootKeypathTx(2, inputs, plan.outputs, sigs, 0);

        return {
            txid,
            vout: 1,
            amountNahBig: plan.wantNah,
            amountNahStr: plan.wantNah.toString(),
            amountNah: K.toJsonSafeInt(plan.wantNah),
            changeNahBig: plan.changeNah,
            feeSats: plan.feeSats,
            vsize,
            rawHex,
            spentOutpoints: inputs.map(i => i.outpoint)
        };
    }

    function selectFeeCoinsForWithdrawal({
        recommendedFeeSats,
        stationFeeSats = 330,
        btcFeeCoins = [],
        confirmingCoins = [],
        lockedBtcFeeCoinsCount = 0,
        lockedBtcFeeSats = 0n,
        cloudUnverifiedFeeCoinsCount = 0,
        cloudUnverifiedFeeSats = 0n,
        feerateSatVb = 1.5
    }) {
        const pool = filterAvailableCoins(btcFeeCoins, c => c.nah === 0n && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS);
        if (!pool.length) {
            const lockedCnt = Math.max(0, Math.floor(Number(lockedBtcFeeCoinsCount || 0)));
            const lockedSatsBig = K.parseNonNegBigInt(lockedBtcFeeSats ?? 0, K.MAX_SATS_SUPPLY) ?? 0n;
            if (lockedCnt > 0) {
                const satsTxt = lockedSatsBig > 0n ? ` (${lockedSatsBig.toLocaleString("en-US")} sats)` : "";
                return {
                    ok: false,
                    reason: `Your confirmed fee coin${lockedCnt > 1 ? "s" : ""}${satsTxt} on this bc1p address ${lockedCnt > 1 ? "are" : "is"} temporarily reserved by an active Station deposit or prepared withdrawal lock — cancel any prepared lock above or wait up to 15 minutes and tap ↻ SYNC.`
                };
            }
            const cloudCnt = Math.max(0, Math.floor(Number(cloudUnverifiedFeeCoinsCount || 0)));
            const cloudSatsBig = K.parseNonNegBigInt(cloudUnverifiedFeeSats ?? 0, K.MAX_SATS_SUPPLY) ?? 0n;
            if (cloudCnt > 0) {
                const satsTxt = cloudSatsBig > 0n ? ` (${cloudSatsBig.toLocaleString("en-US")} sats)` : "";
                const shiftAdvice = cloudSatsBig >= 2500n
                    ? "send 600 sats to your own bc1p address from Cool Wallet at nahkahmotors.com (so 1,500+ remaining sats land on change output #1), wait 3 confirmations, and tap ↻ SYNC."
                    : "add 3,000–5,000 sats to your bc1p address first, then send 600 sats to your own bc1p address in Cool Wallet at nahkahmotors.com (so 2,000+ remaining sats land on change output #1), wait 3 confirmations, and tap ↻ SYNC.";
                return {
                    ok: false,
                    reason: `Your plain sats coin${cloudCnt > 1 ? "s" : ""}${satsTxt} sit on output #0, which this Cloud-Explorer Station cannot verify as 0-nah for withdrawals — ${shiftAdvice}`
                };
            }
            const pendingFeeCoins = filterAvailableCoins(
                confirmingCoins,
                c => !c.mayCarryPendingNah && c.nah === 0n && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS
            );
            if (pendingFeeCoins.length > 0) {
                const pendingSats = pendingFeeCoins.reduce((acc, c) => acc + c.sats, 0n);
                const bestConfs = pendingFeeCoins.reduce((mx, c) => Math.max(mx, c.confirmations), 0);
                return {
                    ok: false,
                    reason: `Incoming fee coin (${pendingSats.toLocaleString("en-US")} sats, ${bestConfs}/${K.MIN_L1_CONFIRMATIONS} confirmations) detected on your Pocket bc1p address — wait for ${K.MIN_L1_CONFIRMATIONS} confirmations (~10–30 mins), then tap ↻ SYNC.`
                };
            }
            return {
                ok: false,
                reason: "No confirmed fee coin (1,000+ sats, 3+ confirmations) found on your Pocket bc1p address — send 5,000–10,000 plain sats to your bc1p address above, wait 3 confirmations, and tap ↻ SYNC."
            };
        }

        const rate = Math.max(K.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb) || 1.5);
        const baseMinerFee = BigInt(Math.max(30, Math.ceil(Number(recommendedFeeSats) || 250)));
        if (baseMinerFee > K.MAX_SAFE_MINER_FEE_SATS) {
            return { ok: false, reason: "Quoted network fee exceeds the 50,000-sat safety cap." };
        }
        const stFee = BigInt(Math.max(0, Math.floor(Number(stationFeeSats) || 0)));
        const extraInFee = BigInt(Math.ceil(58 * rate));

        const resolveCoinSetFee = (selected, sumSats, effMiner, minChangeFloor) => {
            const req = K.EXTERNAL_CARRIER_SATS + stFee + effMiner;
            if (minChangeFloor > 0n) {
                return (effMiner <= K.MAX_SAFE_MINER_FEE_SATS && sumSats >= req + minChangeFloor)
                    ? { ok: true, selected, feeSats: Number(effMiner) }
                    : null;
            }
            if (sumSats < req) return null;
            const absorbedFee = effMiner + (sumSats - req);
            return absorbedFee <= K.MAX_SAFE_MINER_FEE_SATS
                ? { ok: true, selected, feeSats: Number(absorbedFee) }
                : null;
        };

        const asc = pool.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));
        for (const minChg of [K.MIN_WITHDRAW_FEE_COIN_SATS, K.MIN_BTC_CHANGE_SATS, 0n]) {
            for (const c of asc) {
                const hit = resolveCoinSetFee([c], c.sats, baseMinerFee, minChg);
                if (hit) return hit;
            }
        }

        const desc = pool.slice().sort((a, b) => K.cmpBigDesc(a.sats, b.sats) || K.preferNonZeroVoutDesc(a, b));
        const picked = [];
        let sumSats = 0n;
        for (const c of desc) {
            if (picked.length >= 4) break;
            if (picked.length >= 1 && c.sats <= extraInFee) continue;
            picked.push(c);
            sumSats += c.sats;
            const effMiner = baseMinerFee + BigInt(picked.length - 1) * extraInFee;
            if (effMiner > K.MAX_SAFE_MINER_FEE_SATS) break;
            const hit = resolveCoinSetFee(picked, sumSats, effMiner, K.MIN_WITHDRAW_FEE_COIN_SATS);
            if (hit) return hit;
        }
        if (picked.length > 0) {
            const effMiner = baseMinerFee + BigInt(picked.length - 1) * extraInFee;
            for (const minChg of [K.MIN_BTC_CHANGE_SATS, 0n]) {
                const hit = resolveCoinSetFee(picked, sumSats, effMiner, minChg);
                if (hit) return hit;
            }
        }
        return {
            ok: false,
            reason: "Confirmed fee coins on your Pocket bc1p address do not have enough sats to cover the withdrawal network fee — send 5,000–10,000 plain sats to your bc1p address above."
        };
    }

    function verifyWithdrawalRunestoneAndOutputs({
        outputs,
        wantNahBig,
        totalVaultInputNahBig,
        totalVaultInputSatsBig,
        stationFeeSatsBig,
        expectedUserChangeSatsBig,
        recipSpkHex,
        vaultSpkHex,
        userSpkHex
    }) {
        if (typeof totalVaultInputNahBig !== "bigint" || totalVaultInputNahBig < wantNahBig) {
            throw new Error(`Security Alert: Station Vault inputs carry ${K.formatNahInt(totalVaultInputNahBig ?? 0n)}, below withdrawal amount (${K.formatNahInt(wantNahBig)}) — signing aborted.`);
        }
        const hasUserChange = expectedUserChangeSatsBig >= K.EXTERNAL_CARRIER_SATS;
        if (expectedUserChangeSatsBig < 0n || (expectedUserChangeSatsBig > 0n && expectedUserChangeSatsBig < K.EXTERNAL_CARRIER_SATS)) {
            throw new Error("Prepared withdrawal user fee-change remainder is invalid");
        }
        const minOutputs = hasUserChange ? 4 : 3;
        if (!Array.isArray(outputs) || outputs.length < minOutputs || outputs.length > 8) {
            throw new Error("Prepared withdrawal output count is outside protocol bounds");
        }
        if (outputs[0].value !== 0n || outputs[0].scriptPubKey.length < 3 || outputs[0].scriptPubKey[0] !== 0x6a || outputs[0].scriptPubKey[1] !== 0x5d) {
            throw new Error("Prepared withdrawal output #0 must be a 0-sat Runestone");
        }
        for (let i = 1; i < outputs.length; i++) {
            const spk = outputs[i].scriptPubKey;
            if (spk.length > 0 && spk[0] === 0x6a) {
                throw new Error("Prepared withdrawal contains unexpected extra OP_RETURN output");
            }
            if (outputs[i].value < K.INTERNAL_CARRIER_SATS) {
                throw new Error("Prepared withdrawal contains dust output below 330 sats");
            }
        }
        const numsSpkHex = K.getDefaultNumsColdSpkHex();
        if (numsSpkHex && recipSpkHex === numsSpkHex) {
            throw new Error("Prepared withdrawal targets an unspendable placeholder address");
        }
        if (K.bytesToHex(outputs[1].scriptPubKey) !== recipSpkHex || outputs[1].value !== K.EXTERNAL_CARRIER_SATS) {
            throw new Error("Prepared withdrawal output #1 does not match recipient address or 546-sat carrier");
        }

        const vaultEnd = hasUserChange ? (outputs.length - 1) : outputs.length;
        let sumVaultOutSats = 0n;
        for (let k = 2; k < vaultEnd; k++) {
            if (K.bytesToHex(outputs[k].scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Non-recipient withdrawal output #${k} does not belong to Station Vault — signing aborted.`);
            }
            sumVaultOutSats += outputs[k].value;
        }
        if (sumVaultOutSats !== (totalVaultInputSatsBig + stationFeeSatsBig)) {
            throw new Error("Security Alert: Station Vault outputs do not match exact Vault inputs plus exit service fee — signing aborted.");
        }

        if (hasUserChange) {
            const lastOut = outputs[vaultEnd];
            if (K.bytesToHex(lastOut.scriptPubKey) !== userSpkHex || lastOut.value !== expectedUserChangeSatsBig) {
                throw new Error("Prepared withdrawal sats change output does not match exact expected sats");
            }
        }

        const rsPayload = extractRunestonePushdata(outputs[0].scriptPubKey);
        const rsInts = rsPayload ? decodeLeb128List(rsPayload) : null;
        if (!rsInts || rsInts.length < 5 || rsInts[0] !== 0n) {
            throw new Error("Prepared withdrawal contains a non-standard or Cenotaph Runestone");
        }

        const rs = allocateNahRunestoneOutputs(outputs, totalVaultInputNahBig);
        if (rs.status !== "OK" || rs.etching || rs.hasNonNahEdict || rs.edictsCount < 1) {
            throw new Error("Prepared withdrawal Runestone failed protocol verification");
        }
        if ((rs.alloc.get(1) || 0n) !== wantNahBig) {
            throw new Error("Security Alert: Runestone allocation does not deliver exact nah to recipient — signing aborted.");
        }

        let sumAllocated = 0n;
        for (const [voNum, allocAmt] of rs.alloc.entries()) {
            sumAllocated += allocAmt;
            if (voNum !== 1 && allocAmt > 0n && (voNum < 2 || voNum >= vaultEnd || K.bytesToHex(outputs[voNum].scriptPubKey) !== vaultSpkHex)) {
                throw new Error("Prepared withdrawal Runestone routes change nah to an unexpected address");
            }
        }
        if (sumAllocated !== totalVaultInputNahBig) {
            throw new Error("Prepared withdrawal Runestone fails nah conservation check");
        }
    }

    async function verifyAndSignPreparedWithdrawal({
        prepResp,
        userAddress,
        recipientAddress,
        amountNah,
        selectedFeeCoins,
        vaultAddress,
        expectedMinerFeeSats = null,
        expectedStationFeeSats = null,
        prevoutMap = null
    }) {
        await K.ensureNumsColdAddress();
        if (!prepResp || typeof prepResp !== "object") throw new Error("Missing prepared withdrawal response");
        const cleanUser = String(userAddress || "").trim().toLowerCase();
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const cleanRecip = String(recipientAddress || cleanUser).trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanUser) || !K.isValidP2trAddress(cleanVault) || !K.isValidP2trAddress(cleanRecip)) {
            throw new Error("Missing valid user, recipient, or Station Vault bc1p address");
        }
        const numsAddr = K.getDefaultNumsColdAddress();
        if (cleanUser === cleanVault || (numsAddr && cleanRecip === numsAddr)) {
            throw new Error("Invalid withdrawal recipient or Station Vault address");
        }
        const wantNahBig = K.parseStrictNahAmount(amountNah);
        if (!wantNahBig) throw new Error("Invalid withdrawal nah amount");

        const normCoins = selectedFeeCoins.map(normalizeCoinItem);
        if (normCoins.some(c => !c || c.nah !== 0n || c.sats < K.MIN_WITHDRAW_FEE_COIN_SATS)) {
            throw new Error("Invalid user fee coins");
        }

        const shUser = prepResp.sighashes_user;
        if (!Array.isArray(shUser) || shUser.length !== normCoins.length || !shUser.length) {
            throw new Error("Prepared withdrawal signature count does not match selected fee coins");
        }

        const parsed = parseUnsignedBaseTx(prepResp.unsigned_hex);
        if (parsed.version !== 2 || parsed.locktime !== 0) {
            throw new Error("Prepared withdrawal must use version 2 and locktime 0");
        }
        const calcTxid = K.bytesToHex(new Uint8Array(await K.sha256d(parsed.rawBytes)).reverse());
        if (calcTxid !== String(prepResp.txid || "").trim().toLowerCase()) {
            throw new Error("Prepared withdrawal transaction ID mismatch");
        }

        const uCnt = normCoins.length;
        const vCnt = parsed.inputs.length - uCnt;
        if (vCnt < 1 || vCnt > 12) throw new Error("Prepared withdrawal Vault input count is out of bounds");

        const vaultPart = parsed.inputs.slice(0, vCnt);
        const userPart = parsed.inputs.slice(vCnt);
        const selOps = normCoins.map(c => c.outpoint);
        const selSet = new Set(selOps);

        if (vaultPart.some(inp => selSet.has(inp.outpoint) || inp.sequence !== 0xfffffffd)) {
            throw new Error("Prepared withdrawal Vault inputs failed sequence or ownership separation check");
        }
        for (let i = 0; i < uCnt; i++) {
            if (userPart[i].outpoint !== selOps[i] || userPart[i].sequence !== 0xfffffffd) {
                throw new Error("Prepared withdrawal user input order or sequence mismatch");
            }
        }

        const userSpk = K.p2trAddressToSpk(cleanUser);
        const userSpkHex = K.bytesToHex(userSpk);
        const vaultSpk = K.p2trAddressToSpk(cleanVault);
        const vaultSpkHex = K.bytesToHex(vaultSpk);
        const recipSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanRecip));

        const totUserIn = normCoins.reduce((acc, c) => acc + c.sats, 0n);
        const stFee = K.parseNonNegBigInt(prepResp.station_fee_sats ?? 0, K.MAX_SAFE_MINER_FEE_SATS);
        const paidFee = K.parseNonNegBigInt(prepResp.user_paid_fee_sats ?? 0, K.MAX_SAFE_MINER_FEE_SATS);
        if (stFee === null || paidFee === null || paidFee < K.MIN_WITHDRAW_FEE_SATS) {
            throw new Error("Prepared withdrawal fee exceeds safety bounds");
        }
        if (expectedStationFeeSats !== null && expectedStationFeeSats !== undefined) {
            const expStBig = K.parseNonNegBigInt(expectedStationFeeSats, K.MAX_SAFE_MINER_FEE_SATS);
            if (expStBig === null || stFee !== expStBig) {
                throw new Error(`Security Alert: Station service fee (${stFee.toString()} sats) does not match quoted fee (${String(expectedStationFeeSats)} sats) — signing aborted.`);
            }
        }
        if (expectedMinerFeeSats !== null && expectedMinerFeeSats !== undefined) {
            const reqFeeBig = K.parseNonNegBigInt(expectedMinerFeeSats, K.MAX_SAFE_MINER_FEE_SATS);
            if (reqFeeBig === null || reqFeeBig < K.MIN_WITHDRAW_FEE_SATS) {
                throw new Error("Invalid requested withdrawal network fee");
            }
            const uRem = totUserIn - K.EXTERNAL_CARRIER_SATS - stFee - reqFeeBig;
            if (uRem < 0n) throw new Error("Prepared withdrawal overdraws selected fee coins");
            const expPaidFee = uRem >= K.EXTERNAL_CARRIER_SATS ? reqFeeBig : (reqFeeBig + uRem);
            if (paidFee !== expPaidFee) {
                throw new Error(`Security Alert: Prepared withdrawal network fee (${paidFee.toString()} sats) does not match approved fee (${expPaidFee.toString()} sats) — signing aborted.`);
            }
        }

        const expChange = totUserIn - K.EXTERNAL_CARRIER_SATS - stFee - paidFee;

        const resolvedPrevouts = (prevoutMap instanceof Map)
            ? prevoutMap
            : await fetchWithdrawalVaultPrevouts(vaultPart, cleanVault);

        const fullInputsForSighash = [];
        let totalVaultInSats = 0n;
        let totalVaultInputNah = 0n;

        for (const vin of vaultPart) {
            const prev = resolvedPrevouts.get(vin.outpoint);
            if (!prev || prev.sats < K.INTERNAL_CARRIER_SATS || K.bytesToHex(prev.scriptPubKey) !== vaultSpkHex) {
                throw new Error(`Security Alert: Unverified Vault input coin ${vin.outpoint}`);
            }
            const inNah = K.parseNonNegBigInt(prev.nah, K.MAX_NAH_SUPPLY);
            if (inNah === null) {
                throw new Error(`Safety Gate: Unverified nah balance on Vault input coin ${vin.outpoint} — signing aborted.`);
            }
            totalVaultInputNah += inNah;
            totalVaultInSats += prev.sats;
            fullInputsForSighash.push({
                txid: vin.txid,
                vout: vin.vout,
                value: prev.sats,
                sequence: vin.sequence,
                scriptPubKey: vaultSpk
            });
        }

        verifyWithdrawalRunestoneAndOutputs({
            outputs: parsed.outputs,
            wantNahBig,
            totalVaultInputNahBig: totalVaultInputNah,
            totalVaultInputSatsBig: totalVaultInSats,
            stationFeeSatsBig: stFee,
            expectedUserChangeSatsBig: expChange,
            recipSpkHex,
            vaultSpkHex,
            userSpkHex
        });

        let totalTxInSats = totalVaultInSats;
        for (let i = 0; i < uCnt; i++) {
            totalTxInSats += normCoins[i].sats;
            fullInputsForSighash.push({
                txid: userPart[i].txid,
                vout: userPart[i].vout,
                value: normCoins[i].sats,
                sequence: userPart[i].sequence,
                scriptPubKey: userSpk
            });
        }

        const totalTxOutSats = parsed.outputs.reduce((acc, o) => acc + o.value, 0n);
        const totalMinerFee = totalTxInSats - totalTxOutSats;
        if (totalMinerFee !== paidFee || totalMinerFee < K.MIN_WITHDRAW_FEE_SATS || totalMinerFee > K.MAX_SAFE_MINER_FEE_SATS) {
            throw new Error("Security Alert: Bitcoin timechain network fee does not match user_paid_fee_sats — signing aborted.");
        }

        const recomputedAll = await computeTaprootKeypathSighashes(
            parsed.version,
            fullInputsForSighash,
            parsed.outputs,
            parsed.locktime
        );
        const localUserDigests = recomputedAll.slice(vCnt);
        for (let i = 0; i < uCnt; i++) {
            const expectedHex = String(shUser[i] || "").trim().toLowerCase();
            if (K.bytesToHex(localUserDigests[i]) !== expectedHex) {
                throw new Error("Security Alert: Station signature digest does not match unsigned withdrawal transaction — signing aborted.");
            }
        }

        const sigs = await K.signTaprootDigestsBatch(localUserDigests, cleanUser);
        return {
            withdrawal_id: String(prepResp.withdrawal_id),
            txid: calcTxid,
            user_sat_sigs_hex: sigs.map(K.bytesToHex),
            spent_user_outpoints: selOps
        };
    }

    // --- 6. MEMOIZED LAYER 1B PROTOCOL, POR COHERENCE & RUNESTONE SELF-TEST ---
    let coreSelfTestPassed = false;
    let coreSelfTestPromise = null;

    async function runCoreSelfTest() {
        if (coreSelfTestPassed) return true;
        if (coreSelfTestPromise) return await coreSelfTestPromise;

        coreSelfTestPromise = (async () => {
            await K.runKeysSelfTest();

            const histProbe = extractMaxConfirmedHistoryHeight({
                history: [
                    { height: 0, confirmed: false },
                    { height: 952100, confirmed: true },
                    { height: 952999, confirmed: true }
                ]
            }, 952105);
            const unconfSeen = [];
            const vaultMapProbe = collectConfirmedVaultUtxoNah(
                [
                    { outpoint: "aa".repeat(32) + ":1", sats: 330, nah: 5000 },
                    { outpoint: "bb".repeat(32) + ":1", sats: 330, nah: 7000 },
                    { outpoint: "cc".repeat(32) + ":1", sats: 330, nah: 9000, height: 952100 }
                ],
                op => op.startsWith("aa") ? true : (op.startsWith("bb") ? false : null),
                norm => unconfSeen.push(norm.outpoint)
            );
            if (
                extractNodeTipHeight({ balance: 0, history: [{ height: 947000 }] }) !== 0 ||
                extractNodeTipHeight({ synced_block: 952100, history: [{ height: 947000 }] }) !== 952100 ||
                histProbe !== 952100 ||
                vaultMapProbe.get("aa".repeat(32) + ":1") !== 5000n ||
                vaultMapProbe.has("bb".repeat(32) + ":1") ||
                vaultMapProbe.get("cc".repeat(32) + ":1") !== 9000n ||
                unconfSeen.length !== 1 ||
                readNahItemBlockState({ nah: 1000 }, false).confirmed !== true ||
                readNahItemBlockState({ nah: 1000 }, true).confirmed !== false
            ) {
                throw new Error("Tip, confirmed-Vault UTXO collector & block-state parser self-test failed");
            }

            let userPriv = null, vaultPriv = null;
            try {
                userPriv = K.bigIntTo32Bytes(3n);
                const [ux] = K.pointMulG(3n);
                const userPub32 = K.bigIntTo32Bytes(ux);
                const userAddr = K.encodeBech32mP2tr(userPub32, "bc");
                const userSpk = K.p2trAddressToSpk(userAddr);
                const stPkHex = K.bytesToHex(userPub32);

                vaultPriv = K.bigIntTo32Bytes(7n);
                const [vx] = K.pointMulG(7n);
                const vaultAddr = K.encodeBech32mP2tr(K.bigIntTo32Bytes(vx), "bc");
                const vaultSpk = K.p2trAddressToSpk(vaultAddr);
                const nowSec = Math.floor(Date.now() / 1000);
                const testStUrl = "https://selftest.station.example";

                const rcptTid = "ab".repeat(16);
                const rcptDigest = await K.taggedHash(
                    PAYMENT_RECEIPT_DOMAIN_TAG,
                    K.utf8Bytes(formatProtocolTranscript("receipt", rcptTid, userAddr, vaultAddr, "250000", "1", "0", "POCKET_TO_POCKET", String(nowSec)))
                );
                const validRcpt = {
                    transfer_id: rcptTid,
                    sender_address: userAddr,
                    recipient_address: vaultAddr,
                    amount_nah: 250000,
                    operator_fee_nah: 1,
                    station_fee_sats: 0,
                    rail: "POCKET_TO_POCKET",
                    created_at: nowSec,
                    receipt_sig_hex: K.bytesToHex(await K.signSchnorrBip340(rcptDigest, userPriv))
                };
                const rcptOk = await verifyPaymentReceipt(validRcpt, stPkHex);
                const rcptSwapRecip = await verifyPaymentReceipt({ ...validRcpt, recipient_address: userAddr }, stPkHex);
                const rcptSwapTs = await verifyPaymentReceipt({ ...validRcpt, created_at: nowSec + 5 }, stPkHex);
                VERIFIED_RECEIPT_CACHE.clear();
                if (!rcptOk || rcptSwapRecip || rcptSwapTs) {
                    throw new Error("Receipt 8-field signature & cache-binding self-test failed");
                }

                const freshEmptyHex = K.bytesToHex(await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(`${K.PROTOCOL_TAG_V}|EMPTY|${vaultAddr}|${nowSec}`)));
                const freshRootDigest = await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(formatProtocolTranscript("por_root", vaultAddr, freshEmptyHex, "0", "0", String(nowSec))));
                const freshBindDigest = await K.taggedHash(VAULT_BIND_DOMAIN_TAG, K.utf8Bytes(formatProtocolTranscript("vault_bind", testStUrl, stPkHex, vaultAddr, freshEmptyHex, String(nowSec))));
                const freshPor = {
                    por_seq: 2,
                    vault_address: vaultAddr,
                    por_root_hex: freshEmptyHex,
                    por_total_liabilities_nah: 0,
                    por_leaf_count: 0,
                    por_root_ts: nowSec,
                    por_sig_hex: K.bytesToHex(await K.signSchnorrBip340(freshRootDigest, userPriv)),
                    vault_bind_sig_hex: K.bytesToHex(await K.signSchnorrBip340(freshBindDigest, vaultPriv))
                };
                const porOk = await verifyPorRootEnvelope(freshPor, stPkHex, vaultAddr, testStUrl);
                const staleTs = nowSec - 1800;
                const staleEmptyHex = K.bytesToHex(await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(`${K.PROTOCOL_TAG_V}|EMPTY|${vaultAddr}|${staleTs}`)));
                const staleCheck = await verifyPorRootEnvelope({ ...freshPor, por_root_hex: staleEmptyHex, por_root_ts: staleTs }, stPkHex, vaultAddr, testStUrl);

                const t0 = Date.now();
                const seqDay1Init = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 2, statePorSeq: 2, requestStartedAtMs: t0 });
                const seqDay1OverlapOk = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 1, statePorSeq: 1, requestStartedAtMs: t0 - 1500 });
                const seqDay1SeqRollback = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 1, statePorSeq: 1, requestStartedAtMs: t0 + 10 });
                const seqAdvance = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 200, statePorSeq: 201, requestStartedAtMs: t0 + 15 });
                const seqPosStateOnlyOk = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: null, statePorSeq: 205, stateRequestStartedAtMs: t0 + 20 });
                const seqPosStateRollback = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: null, statePorSeq: 204, stateRequestStartedAtMs: t0 + 25 });
                const seqSeqInfoRollback = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 199, statePorSeq: 205, requestStartedAtMs: t0 + 30 });
                const seqShard = verifyPorSeqCoherence({ stationPublicUrl: testStUrl, stationPubkeyHex: stPkHex, vaultAddress: vaultAddr, infoPorSeq: 200, statePorSeq: 10200 });

                SESSION_POR_ROOTS.delete(`${testStUrl}|${stPkHex}|${vaultAddr}|2`);
                SESSION_POR_SEQ_WATERMARK.delete(`${testStUrl}|${stPkHex}|${vaultAddr}`);
                if (
                    !porOk.ok ||
                    staleCheck.ok ||
                    !seqDay1Init.ok ||
                    !seqDay1OverlapOk.ok ||
                    seqDay1SeqRollback.ok ||
                    !seqAdvance.ok ||
                    !seqPosStateOnlyOk.ok ||
                    seqPosStateRollback.ok ||
                    seqSeqInfoRollback.ok ||
                    seqShard.ok
                ) {
                    throw new Error("PoR freshness, Day-1 overlap & POS /state-only sequence coherence self-test failed");
                }

                const cenoOuts = [
                    { value: 0n, scriptPubKey: new Uint8Array([0x6a, 0x5d, 0x02, 0x02, 0x08]) },
                    { value: 546n, scriptPubKey: userSpk }
                ];
                if (allocateNahRunestoneOutputs(cenoOuts, 1000n).status !== "CENOTAPH") {
                    throw new Error("Cenotaph Runestone detection self-test failed");
                }

                const tierPick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [
                        { outpoint: "11".repeat(32) + ":0", sats: 1800, nah: 0 },
                        { outpoint: "22".repeat(32) + ":0", sats: 3000, nah: 0 },
                        { outpoint: "23".repeat(32) + ":2", sats: 3000, nah: 0 }
                    ]
                });
                const absorbPick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [{ outpoint: "33".repeat(32) + ":0", sats: 1700, nah: 0 }]
                });
                const lockedFeePick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [],
                    lockedBtcFeeCoinsCount: 1,
                    lockedBtcFeeSats: 4500n
                });
                const cloudVout0RichPick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [],
                    cloudUnverifiedFeeCoinsCount: 1,
                    cloudUnverifiedFeeSats: 6000n
                });
                const cloudVout0SmallPick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [],
                    cloudUnverifiedFeeCoinsCount: 1,
                    cloudUnverifiedFeeSats: 1500n
                });
                const pendingFeePick = selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: 250,
                    stationFeeSats: 330,
                    btcFeeCoins: [],
                    confirmingCoins: [{ outpoint: "66".repeat(32) + ":0", sats: 5000, nah: 0, confirmations: 1 }]
                });
                if (
                    !tierPick.ok ||
                    tierPick.selected[0].sats !== 3000n ||
                    tierPick.selected[0].vout !== 2 ||
                    !absorbPick.ok ||
                    absorbPick.feeSats !== 824 ||
                    lockedFeePick.ok ||
                    !lockedFeePick.reason.includes("4,500 sats") ||
                    cloudVout0RichPick.ok ||
                    !cloudVout0RichPick.reason.includes("send 600 sats") ||
                    cloudVout0SmallPick.ok ||
                    !cloudVout0SmallPick.reason.includes("add 3,000") ||
                    pendingFeePick.ok ||
                    !pendingFeePick.reason.includes("1/3 confirmations")
                ) {
                    throw new Error("3-tier, locked, Cloud-Explorer vout-0 (600-sat shift) & confirming fee-coin selector self-test failed");
                }

                const singleNoChgDep = planPocketDepositTx({
                    userAddress: userAddr,
                    vaultAddress: vaultAddr,
                    amountNah: 250000n,
                    nahCoins: [{ outpoint: "44".repeat(32) + ":1", sats: 546, nah: 250000 }],
                    btcFeeCoins: [
                        { outpoint: "51".repeat(32) + ":0", sats: 1100, nah: 0 },
                        { outpoint: "52".repeat(32) + ":0", sats: 620, nah: 0 }
                    ],
                    feerateSatVb: 4.0
                });
                if (!singleNoChgDep.ok || singleNoChgDep.pickedSats.length !== 1 || singleNoChgDep.pickedSats[0].sats !== 1100n || singleNoChgDep.btcChangeSats !== 0) {
                    throw new Error("Deposit single-coin NoChange preservation self-test failed");
                }

                const fullDepPlan = planPocketDepositTx({
                    userAddress: userAddr,
                    vaultAddress: vaultAddr,
                    amountNah: 250000n,
                    nahCoins: [{ outpoint: "44".repeat(32) + ":1", sats: 546, nah: 250000 }],
                    btcFeeCoins: [{ outpoint: "55".repeat(32) + ":0", sats: 3000, nah: 0 }],
                    feerateSatVb: 1.5
                });
                const fullRs = allocateNahRunestoneOutputs(fullDepPlan.outputs, 250000n);
                const fullOpenRs = allocateNahRunestoneOutputs(fullDepPlan.outputs, null);
                if (!fullDepPlan.ok || fullDepPlan.outputs.length !== 3 || fullRs.alloc.get(1) !== 250000n || fullOpenRs.openVouts.size !== 0) {
                    throw new Error("Full-packet deposit Tag 22 = 0 closed-Runestone self-test failed");
                }

                const partDepPlan = planPocketDepositTx({
                    userAddress: userAddr,
                    vaultAddress: vaultAddr,
                    amountNah: 150000n,
                    nahCoins: [{ outpoint: "44".repeat(32) + ":1", sats: 546, nah: 250000 }],
                    btcFeeCoins: [{ outpoint: "55".repeat(32) + ":0", sats: 3000, nah: 0 }],
                    feerateSatVb: 1.5
                });
                const partRs = allocateNahRunestoneOutputs(partDepPlan.outputs, 250000n);
                if (!partDepPlan.ok || partDepPlan.outputs.length !== 4 || partRs.pointerVo !== 2 || partRs.alloc.get(1) !== 150000n || partRs.alloc.get(2) !== 100000n) {
                    throw new Error("Partial-packet deposit Tag 22 = 2 pointer self-test failed");
                }

                const wdRs = encodeNahRunestoneSpk([{ amount: 250000n, outputIndex: 1 }, { amount: 50000n, outputIndex: 2 }], 4, null);
                const wdOuts = [
                    { value: 0n, scriptPubKey: wdRs },
                    { value: 546n, scriptPubKey: userSpk },
                    { value: 660n, scriptPubKey: vaultSpk },
                    { value: 1200n, scriptPubKey: userSpk }
                ];
                verifyWithdrawalRunestoneAndOutputs({
                    outputs: wdOuts,
                    wantNahBig: 250000n,
                    totalVaultInputNahBig: 300000n,
                    totalVaultInputSatsBig: 330n,
                    stationFeeSatsBig: 330n,
                    expectedUserChangeSatsBig: 1200n,
                    recipSpkHex: K.bytesToHex(userSpk),
                    vaultSpkHex: K.bytesToHex(vaultSpk),
                    userSpkHex: K.bytesToHex(userSpk)
                });

                let rejectedZeroNahVaultInput = false;
                try {
                    verifyWithdrawalRunestoneAndOutputs({
                        outputs: wdOuts,
                        wantNahBig: 250000n,
                        totalVaultInputNahBig: 0n,
                        totalVaultInputSatsBig: 330n,
                        stationFeeSatsBig: 330n,
                        expectedUserChangeSatsBig: 1200n,
                        recipSpkHex: K.bytesToHex(userSpk),
                        vaultSpkHex: K.bytesToHex(vaultSpk),
                        userSpkHex: K.bytesToHex(userSpk)
                    });
                } catch (e) {
                    rejectedZeroNahVaultInput = true;
                }
                if (!rejectedZeroNahVaultInput) {
                    throw new Error("Fail-closed 0-nah Vault input withdrawal guard self-test failed");
                }
            } finally {
                K.zeroize(userPriv, vaultPriv);
            }

            coreSelfTestPassed = true;
            return true;
        })();

        try {
            return await coreSelfTestPromise;
        } catch (err) {
            coreSelfTestPromise = null;
            throw err;
        }
    }

    K.registerCoreSelfTestHook(runCoreSelfTest);
    K.runFullSelfTest().catch(err => console.error("NahPayCore self-test notice:", err));

    const coreApi = {
        MAX_NAH_SUPPLY: K.MAX_NAH_SUPPLY,
        MAX_SATS_SUPPLY: K.MAX_SATS_SUPPLY,
        MIN_RELAY_FEERATE_SAT_VB: K.MIN_RELAY_FEERATE_SAT_VB,
        MAX_FEERATE_SAT_VB: K.MAX_FEERATE_SAT_VB,
        MIN_L1_CONFIRMATIONS: K.MIN_L1_CONFIRMATIONS,
        MAX_DEPOSIT_PACKETS_PER_TX: K.MAX_DEPOSIT_PACKETS_PER_TX,
        MAX_MEMO_UTF8_BYTES: K.MAX_MEMO_UTF8_BYTES,
        HTTP_DEFAULT_TIMEOUT_MS: K.HTTP_DEFAULT_TIMEOUT_MS,
        HTTP_CEREMONY_TIMEOUT_MS: K.HTTP_CEREMONY_TIMEOUT_MS,
        cmpBigAsc: K.cmpBigAsc,
        cmpBigDesc: K.cmpBigDesc,
        toJsonSafeInt: K.toJsonSafeInt,
        fetchApiJson: K.fetchApiJson,
        postApiJson: K.postApiJson,
        truncateUtf8Str: K.truncateUtf8Str,
        escapeHtml: K.escapeHtml,
        formatReceiptMatchCode: K.formatReceiptMatchCode,
        parseStrictNahAmount: K.parseStrictNahAmount,
        parseNonNegBigInt: K.parseNonNegBigInt,
        formatNahInt: K.formatNahInt,
        markSessionOutpointsSpent: K.markSessionOutpointsSpent,
        isValidP2trAddress: K.isValidP2trAddress,
        ensureNumsColdAddress: K.ensureNumsColdAddress,
        getForbiddenRecipientReason: K.getForbiddenRecipientReason,
        explainInvalidRecipientAddress: K.explainInvalidRecipientAddress,
        isLoopbackStationUrl: K.isLoopbackStationUrl,
        normalizeStationUrl: K.normalizeStationUrl,
        coerceStationInputUrl: K.coerceStationInputUrl,
        normalizeOptionalStationUrl: K.normalizeOptionalStationUrl,
        inspectStationUrlBinding: K.inspectStationUrlBinding,
        encodeNahPaymentUri: K.encodeNahPaymentUri,
        encodeNahWebQrUrl: K.encodeNahWebQrUrl,
        unwrapNahPaymentInput: K.unwrapNahPaymentInput,
        decodeNahPaymentUri: K.decodeNahPaymentUri,
        tryParseNahInput: K.tryParseNahInput,
        isOfflineReady: K.isOfflineReady,
        ensureWordlistReady: K.ensureWordlistReady,
        matchBip39WordsByPrefix: K.matchBip39WordsByPrefix,
        getValidNextBip39Letters: K.getValidNextBip39Letters,
        validateMnemonic: K.validateMnemonic,
        evaluatePasswordStrength: K.evaluatePasswordStrength,
        hasStoredVault: K.hasStoredVault,
        importAndEncryptTaprootWallet: K.importAndEncryptTaprootWallet,
        unlockStoredTaprootWallet: K.unlockStoredTaprootWallet,
        isSessionUnlocked: K.isSessionUnlocked,
        lockSessionRamKey: K.lockSessionRamKey,
        wipeStoredVaultAndSession: K.wipeStoredVaultAndSession,
        refreshSessionTimeout: K.refreshSessionTimeout,
        allocateNahRunestoneOutputs,
        buildSignedStationAuth,
        verifyPaymentReceipt,
        verifyPorRootEnvelope,
        verifyPorMerkleSumProof,
        verifyPorSeqCoherence,
        verifyIndependentVaultL1Nah,
        snapshotColdAddressBaseline,
        detectColdAddressMempoolNah,
        fetchCrossVerifiedL1Coins,
        fetchWithdrawalVaultPrevouts,
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        runSelfTest: K.runFullSelfTest
    };

    Object.freeze(coreApi);
    window.NahPayCore = coreApi;
})();
