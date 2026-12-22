// ============================================================================
// NAH-PAY-CORE.JS (v3.9): LAYER 1B POR, RUNESTONES, L1 VERIFIERS & TX BUILDERS
// Design Philosophy: Verify On-Chain • 2-Source L1 Consensus • Strict 1-Way DAG
// Standards: BIP-340 Transcripts (v80), 256-Bit Sparse Merkle-Sum PoR,
//            BIP-341 TapSighash, Canonical ord 0x6a5d Runestones (946855:118)
// Load Order: keys (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    function keys() {
        if (!window.NahPayKeys) {
            throw new Error("Cryptographic base module (nah-pay-keys.js) has not finished loading — refresh the page.");
        }
        return window.NahPayKeys;
    }

    // --- 1. PROTOCOL TAGS, TIMERS & BOUNDED VERIFICATION CACHES ---
    const POR_LEAF_HASH_TAG = "nah/por_leaf/v8";
    const POR_NODE_HASH_TAG = "nah/por_node/v8";
    const POR_ROOT_DOMAIN_TAG = "nah/por_root/v8";
    const VAULT_BIND_DOMAIN_TAG = "nah/vault_bind/v8";
    const STATION_AUTH_DOMAIN_TAG = "nah/station_auth/v8";
    const PAYMENT_RECEIPT_DOMAIN_TAG = "nah/payment_receipt/v8";

    const POR_MAX_PAST_AGE_SEC = 900;
    const POR_MAX_FUTURE_SEC = 300;
    const DUAL_TIP_CACHE_TTL_MS = 8000;
    const MAX_OP_RETURN_SCRIPT_BYTES = 83;
    const MAX_WITHDRAW_USER_INPUTS = 4;
    const P2TR_INPUT_VBYTES = 58;

    const POR_SEQ_TRACKER = new Map();
    const PARSED_TX_CACHE = new Map();
    const NAH_TX_CACHE = new Map();
    const MP_TX_STATUS_CACHE = new Map();

    let dualTipCache = { ts: 0, value: null };
    let emptyPorHashesPromise = null;

    function lruGet(map, key) {
        if (!map.has(key)) return undefined;
        const val = map.get(key);
        map.delete(key);
        map.set(key, val);
        return val;
    }

    function lruSet(map, key, val, maxEntries = 192) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        while (map.size > maxEntries) {
            map.delete(map.keys().next().value);
        }
        return val;
    }

    // --- 2. STATION AUTH, SIGNED RECEIPTS & 256-BIT SPARSE MERKLE-SUM POR ---
    function formatProtocolTranscript(action, ...parts) {
        const K = keys();
        const body = parts.map(p => (p instanceof Uint8Array ? K.bytesToHex(p) : String(p))).join("|");
        return `nah_${action}_${K.PROTOCOL_TAG_V}|${body}`;
    }

    async function taggedProtocolDigest(domainTag, action, ...parts) {
        const K = keys();
        return await K.taggedHash(domainTag, K.utf8Bytes(formatProtocolTranscript(action, ...parts)));
    }

    async function buildSignedStationAuth({
        stationPubkeyHex,
        action,
        parts = [],
        serverTimeOffsetSec = 0,
        expectedAddress = ""
    }) {
        const K = keys();
        const stPk32 = K.hexToBytes(stationPubkeyHex, 32);
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec) || 0);
        const msg = formatProtocolTranscript(action, ...parts, String(ts));
        const digest32 = await K.taggedHash(STATION_AUTH_DOMAIN_TAG, stPk32, K.utf8Bytes("|" + msg));
        const [sig64] = await K.signTaprootDigestsBatch([digest32], expectedAddress);
        return {
            timestamp: ts,
            auth_sig_hex: K.bytesToHex(sig64)
        };
    }

    async function verifyPaymentReceipt(receiptObj, fallbackStationPubkeyHex = "") {
        const K = keys();
        try {
            if (!receiptObj || typeof receiptObj !== "object") return false;
            const fbHex = String(fallbackStationPubkeyHex || "").trim().toLowerCase();
            const rcptPkHex = String(receiptObj.station_pubkey_hex || "").trim().toLowerCase();
            if (fbHex && rcptPkHex && fbHex !== rcptPkHex) return false;
            const pkHex = fbHex || rcptPkHex;
            if (!K.isHexStr(pkHex, 64)) return false;

            const stPk32 = K.hexToBytes(pkHex, 32);
            const tid = String(receiptObj.transfer_id || "").trim().toLowerCase();
            if (!K.isHexStr(tid, 32)) return false;

            const sender = String(receiptObj.sender_address || "").trim().toLowerCase();
            const recipient = String(receiptObj.recipient_address || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(sender) || !K.isValidP2trAddress(recipient)) return false;

            const amtBig = K.parseNonNegBigInt(receiptObj.amount_nah, K.MAX_NAH_SUPPLY);
            const feeBig = K.parseNonNegBigInt(receiptObj.operator_fee_nah ?? 0, K.MAX_NAH_SUPPLY);
            const stSatsBig = K.parseNonNegBigInt(receiptObj.station_fee_sats ?? 0, 500000n);
            const tsBig = K.parseNonNegBigInt(receiptObj.created_at, 10000000000n);
            const rail = String(receiptObj.rail || "").trim().toUpperCase();
            if (amtBig === null || feeBig === null || stSatsBig === null || !tsBig || tsBig < 1n || !rail) {
                return false;
            }

            const sig64 = K.hexToBytes(receiptObj.receipt_sig_hex, 64);
            const digest32 = await taggedProtocolDigest(
                PAYMENT_RECEIPT_DOMAIN_TAG,
                "receipt",
                tid,
                sender,
                recipient,
                amtBig.toString(),
                feeBig.toString(),
                stSatsBig.toString(),
                rail,
                tsBig.toString()
            );
            return await K.verifySchnorrBip340(digest32, stPk32, sig64);
        } catch (e) {
            return false;
        }
    }

    async function computePorEmptyRootHashHex(cleanVaultAddr, rootTsBig) {
        const K = keys();
        const raw = `${K.PROTOCOL_TAG_V}|EMPTY|${cleanVaultAddr}|${rootTsBig.toString()}`;
        return K.bytesToHex(await K.taggedHash(POR_ROOT_DOMAIN_TAG, K.utf8Bytes(raw)));
    }

    async function porNodeHash32(depth, leftHash32, leftSumBig, rightHash32, rightSumBig) {
        const K = keys();
        return await K.taggedHash(
            POR_NODE_HASH_TAG,
            new Uint8Array([depth]),
            leftHash32,
            K.writeU64BE(leftSumBig),
            rightHash32,
            K.writeU64BE(rightSumBig)
        );
    }

    function porKeyBit(keyInt, depth) {
        return Number((keyInt >> BigInt(255 - depth)) & 1n);
    }

    async function combinePorPair(depth, keyInt, ownH32, ownSumBig, sibH32, sibSumBig) {
        if (porKeyBit(keyInt, depth) === 1) {
            return await porNodeHash32(depth, sibH32, sibSumBig, ownH32, ownSumBig);
        }
        return await porNodeHash32(depth, ownH32, ownSumBig, sibH32, sibSumBig);
    }

    function getEmptyPorSubtreeHashes() {
        if (emptyPorHashesPromise) return emptyPorHashesPromise;
        emptyPorHashesPromise = (async () => {
            const K = keys();
            const arr = new Array(257);
            arr[256] = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("EMPTY"));
            for (let d = 255; d >= 0; d--) {
                arr[d] = await porNodeHash32(d, arr[d + 1], 0n, arr[d + 1], 0n);
            }
            return Object.freeze(arr);
        })();
        return emptyPorHashesPromise;
    }

    async function foldPorEmptyRange(hash32, sumBig, keyInt, fromDepth, toDepth) {
        const emptyHashes = await getEmptyPorSubtreeHashes();
        let curH = hash32;
        for (let d = fromDepth - 1; d >= toDepth; d--) {
            curH = await combinePorPair(d, keyInt, curH, sumBig, emptyHashes[d + 1], 0n);
        }
        return curH;
    }

    function recordAndCheckPorSnapshot({
        stationPublicUrl,
        stationPubkeyHex,
        vaultAddress,
        porSeq,
        porRootHex,
        totalLiabilitiesNah,
        leafCount
    }) {
        const K = keys();
        const key = `${stationPubkeyHex}|${vaultAddress}|${K.normalizeOptionalStationUrl(stationPublicUrl, true)}`;
        let tracker = POR_SEQ_TRACKER.get(key);
        if (!tracker) {
            tracker = { maxSeq: 0, maxSeqRecordedAtMs: 0, bySeq: new Map() };
            lruSet(POR_SEQ_TRACKER, key, tracker, 32);
        }
        const seqNum = Number(porSeq || 0);
        if (!Number.isSafeInteger(seqNum) || seqNum < 1) {
            return { ok: false, equivocation: false, reason: "Invalid reserve proof sequence number." };
        }

        const prev = tracker.bySeq.get(seqNum);
        if (prev) {
            const rootConflict = (leafCount > 0 || prev.leafCount > 0) && prev.porRootHex !== porRootHex;
            if (prev.leafCount !== leafCount || prev.totalLiabilitiesNah !== totalLiabilitiesNah || rootConflict) {
                return {
                    ok: false,
                    equivocation: true,
                    reason: `Split-view reserve proof equivocation detected at sequence #${seqNum}`
                };
            }
        } else {
            lruSet(tracker.bySeq, seqNum, {
                porRootHex,
                totalLiabilitiesNah,
                leafCount
            }, 96);
        }

        if (seqNum > tracker.maxSeq) {
            tracker.maxSeq = seqNum;
            tracker.maxSeqRecordedAtMs = Date.now();
        }
        return { ok: true, equivocation: false, tracker };
    }

    function verifyPorSeqCoherence({
        stationPublicUrl = "",
        stationPubkeyHex = "",
        vaultAddress = "",
        infoPorSeq = null,
        statePorSeq = null,
        requestStartedAtMs = 0,
        stateRequestStartedAtMs = 0
    }) {
        const K = keys();
        const stPk = String(stationPubkeyHex || "").trim().toLowerCase();
        const vAddr = String(vaultAddress || "").trim().toLowerCase();
        const bindUrl = K.normalizeOptionalStationUrl(stationPublicUrl, true);
        const tracker = POR_SEQ_TRACKER.get(`${stPk}|${vAddr}|${bindUrl}`);
        if (!tracker) return { ok: true, equivocation: false, reason: "Verified" };

        const checkNotRolledBack = (seqVal, startedMs, label) => {
            if (seqVal === null || seqVal === undefined) return null;
            const s = Number(seqVal);
            if (!Number.isSafeInteger(s) || s < 1) {
                return { ok: false, equivocation: false, reason: `Invalid ${label} sequence number.` };
            }
            if (s < tracker.maxSeq && startedMs > (tracker.maxSeqRecordedAtMs + 2000)) {
                return {
                    ok: false,
                    equivocation: true,
                    reason: `Station reserve sequence rolled backward (#${s} < #${tracker.maxSeq})`
                };
            }
            return null;
        };

        const infoFail = checkNotRolledBack(infoPorSeq, requestStartedAtMs, "Station /info");
        if (infoFail) return infoFail;
        const stateFail = checkNotRolledBack(statePorSeq, stateRequestStartedAtMs || requestStartedAtMs, "Pocket /state");
        if (stateFail) return stateFail;

        return { ok: true, equivocation: false, reason: "Verified" };
    }

    async function verifyPorRootEnvelope(porObj, stationPubkeyHex, vaultAddress, boundPublicUrl = "") {
        const K = keys();
        try {
            if (!porObj || typeof porObj !== "object") {
                return { ok: false, equivocation: false, reason: "Station 1-for-1 reserve proof is missing." };
            }
            const stPkHex = String(stationPubkeyHex || "").trim().toLowerCase();
            const cleanV = String(vaultAddress || "").trim().toLowerCase();
            if (!K.isHexStr(stPkHex, 64) || !K.isValidP2trAddress(cleanV)) {
                return { ok: false, equivocation: false, reason: "Invalid Station signing key or Taproot Vault address." };
            }
            if (porObj.vault_address && String(porObj.vault_address).trim().toLowerCase() !== cleanV) {
                return { ok: false, equivocation: false, reason: "Reserve proof Vault address mismatch." };
            }
            if (porObj.station_pubkey_hex && String(porObj.station_pubkey_hex).trim().toLowerCase() !== stPkHex) {
                return { ok: false, equivocation: false, reason: "Reserve proof Station public key mismatch." };
            }

            const rootHex = String(porObj.por_root_hex || "").trim().toLowerCase();
            if (!K.isHexStr(rootHex, 64)) {
                return { ok: false, equivocation: false, reason: "Malformed reserve proof root hash." };
            }
            const totLiab = K.parseNonNegBigInt(porObj.por_total_liabilities_nah, K.MAX_NAH_SUPPLY);
            const leafCntBig = K.parseNonNegBigInt(porObj.por_leaf_count, 50000000n);
            const rootTsBig = K.parseNonNegBigInt(porObj.por_root_ts, 10000000000n);
            const porSeqBig = K.parseNonNegBigInt(porObj.por_seq ?? 1, 10000000000n);

            if (totLiab === null || leafCntBig === null || !rootTsBig || !porSeqBig || porSeqBig < 1n) {
                return { ok: false, equivocation: false, reason: "Reserve proof numeric fields are invalid." };
            }

            const nowSec = Math.floor(Date.now() / 1000);
            const rootTs = Number(rootTsBig);
            if (rootTs < (nowSec - POR_MAX_PAST_AGE_SEC) || rootTs > (nowSec + POR_MAX_FUTURE_SEC)) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: "Station reserve proof timestamp is stale or out of sync — check your device clock and tap ↻ SYNC."
                };
            }

            const leafCount = Number(leafCntBig);
            if (leafCount === 0) {
                const expEmpty = await computePorEmptyRootHashHex(cleanV, rootTsBig);
                if (totLiab !== 0n || rootHex !== expEmpty) {
                    return { ok: false, equivocation: false, reason: "Empty Station reserve proof hash is invalid." };
                }
            } else if (totLiab < leafCntBig) {
                return { ok: false, equivocation: false, reason: "Reserve proof liability sum is below active Pocket count." };
            }

            const stPk32 = K.hexToBytes(stPkHex, 32);
            const porSig64 = K.hexToBytes(porObj.por_sig_hex, 64);
            const rootDigest = await taggedProtocolDigest(
                POR_ROOT_DOMAIN_TAG,
                "por_root",
                cleanV,
                rootHex,
                totLiab.toString(),
                leafCntBig.toString(),
                rootTsBig.toString()
            );
            if (!(await K.verifySchnorrBip340(rootDigest, stPk32, porSig64))) {
                return { ok: false, equivocation: false, reason: "Station reserve proof Schnorr signature is invalid." };
            }

            const vaultPk32 = K.decodeP2trAddress(cleanV);
            const bindSigHex = String(porObj.vault_bind_sig_hex || "").trim().toLowerCase();
            if (!vaultPk32 || !K.isHexStr(bindSigHex, 128)) {
                return { ok: false, equivocation: false, reason: "Bitcoin Vault ownership signature (vault_bind_sig_hex) is missing." };
            }
            const normBindUrl = K.normalizeOptionalStationUrl(boundPublicUrl, true);
            const bindDigest = await taggedProtocolDigest(
                VAULT_BIND_DOMAIN_TAG,
                "vault_bind",
                normBindUrl,
                stPkHex,
                cleanV,
                rootHex,
                rootTsBig.toString()
            );
            if (!(await K.verifySchnorrBip340(bindDigest, vaultPk32, K.hexToBytes(bindSigHex, 64)))) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: "Station could not prove cryptographic ownership of its Bitcoin L1 Vault address."
                };
            }

            const porSeq = Number(porSeqBig);
            const snapCheck = recordAndCheckPorSnapshot({
                stationPublicUrl: normBindUrl,
                stationPubkeyHex: stPkHex,
                vaultAddress: cleanV,
                porSeq,
                porRootHex: rootHex,
                totalLiabilitiesNah: totLiab,
                leafCount
            });
            if (!snapCheck.ok) return snapCheck;

            return {
                ok: true,
                equivocation: false,
                porSeq,
                porRootHex: rootHex,
                totalLiabilitiesNah: totLiab,
                leafCount,
                rootTs,
                reason: "Verified"
            };
        } catch (err) {
            return { ok: false, equivocation: false, reason: err.message || "Reserve proof verification failed." };
        }
    }

    async function verifyPorMerkleSumProof(
        proofObj,
        address,
        stationPubkeyHex,
        vaultAddress,
        expectedLiabilityBig = null,
        boundPublicUrl = ""
    ) {
        const K = keys();
        try {
            if (!proofObj || typeof proofObj !== "object") {
                return { ok: false, equivocation: false, reason: "Pocket Merkle-Sum proof is missing." };
            }
            const cleanAddr = String(address || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(cleanAddr)) {
                return { ok: false, equivocation: false, reason: "Invalid Pocket Taproot address." };
            }
            if (proofObj.address && String(proofObj.address).trim().toLowerCase() !== cleanAddr) {
                return { ok: false, equivocation: false, reason: "Reserve proof address does not match your Pocket." };
            }

            const env = await verifyPorRootEnvelope(
                proofObj,
                stationPubkeyHex,
                vaultAddress || proofObj.vault_address,
                boundPublicUrl
            );
            if (!env.ok) return env;

            const liab = K.parseNonNegBigInt(proofObj.liability_nah, K.MAX_NAH_SUPPLY);
            if (liab === null) {
                return { ok: false, equivocation: false, reason: "Invalid Pocket liability amount in proof." };
            }
            if (expectedLiabilityBig !== null && expectedLiabilityBig !== undefined && liab !== BigInt(expectedLiabilityBig)) {
                return {
                    ok: false,
                    equivocation: true,
                    reason: `Reported Pocket balance (${K.formatNahInt(expectedLiabilityBig)}) does not match signed Merkle leaf (${K.formatNahInt(liab)}).`
                };
            }

            const steps = proofObj.steps;
            if (!Array.isArray(steps) || steps.length > 256) {
                return { ok: false, equivocation: false, reason: "Invalid Merkle-Sum proof branch path." };
            }

            const key32 = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("KEY|" + cleanAddr));
            if (proofObj.leaf_key_hex && String(proofObj.leaf_key_hex).trim().toLowerCase() !== K.bytesToHex(key32)) {
                return { ok: false, equivocation: false, reason: "Pocket Merkle leaf key mismatch." };
            }
            const keyInt = BigInt("0x" + K.bytesToHex(key32));

            if (env.leafCount === 0) {
                if (liab !== 0n || steps.length !== 0 || proofObj.leaf_blind_hex) {
                    return { ok: false, equivocation: false, reason: "Non-empty leaf fields inside empty reserve tree." };
                }
                return { ...env, liabilityNah: 0n };
            }

            if (liab > env.totalLiabilitiesNah) {
                return { ok: false, equivocation: false, reason: "Pocket leaf exceeds total tree liabilities." };
            }
            if (env.leafCount === 1) {
                if ((liab > 0n && (steps.length !== 0 || liab !== env.totalLiabilitiesNah)) || (liab === 0n && steps.length !== 1)) {
                    return { ok: false, equivocation: false, reason: "Single-leaf Merkle-Sum proof structure is invalid." };
                }
            } else if (liab > 0n && steps.length === 0) {
                return { ok: false, equivocation: false, reason: "Missing sibling branches in multi-leaf Merkle-Sum proof." };
            }

            let curH;
            let curS;
            if (liab > 0n) {
                const blindHex = String(proofObj.leaf_blind_hex || "").trim().toLowerCase();
                if (!K.isHexStr(blindHex, 64)) {
                    return { ok: false, equivocation: false, reason: "Missing leaf blinding factor in Merkle-Sum proof." };
                }
                curH = await K.taggedHash(
                    POR_LEAF_HASH_TAG,
                    K.utf8Bytes("LEAF|"),
                    key32,
                    K.writeU64BE(liab),
                    K.hexToBytes(blindHex, 32)
                );
                curS = liab;
            } else {
                if (proofObj.leaf_blind_hex) {
                    return { ok: false, equivocation: false, reason: "Unexpected blinding factor on zero-balance proof." };
                }
                const emptyHashes = await getEmptyPorSubtreeHashes();
                curH = emptyHashes[256];
                curS = 0n;
            }

            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") {
                    return { ok: false, equivocation: false, reason: "Malformed Merkle-Sum branch step." };
                }
                const dBig = K.parseNonNegBigInt(st.depth, 255n);
                if (dBig === null || Number(dBig) >= curDepth) {
                    return { ok: false, equivocation: false, reason: "Merkle-Sum branch depths are out of order." };
                }
                const d = Number(dBig);
                const sibHex = String(st.sibling_hash_hex || "").trim().toLowerCase();
                const sibSum = K.parseNonNegBigInt(st.sibling_sum_nah, K.MAX_NAH_SUPPLY);
                if (!K.isHexStr(sibHex, 64) || !sibSum || sibSum < 1n) {
                    return { ok: false, equivocation: false, reason: "Invalid sibling branch in Merkle-Sum proof." };
                }
                const foldedOwn = await foldPorEmptyRange(curH, curS, keyInt, curDepth, d + 1);
                curH = await combinePorPair(d, keyInt, foldedOwn, curS, K.hexToBytes(sibHex, 32), sibSum);
                curS += sibSum;
                if (curS > K.MAX_NAH_SUPPLY) {
                    return { ok: false, equivocation: false, reason: "Merkle-Sum proof overflowed supply cap." };
                }
                curDepth = d;
            }

            const finalRootBytes = await foldPorEmptyRange(curH, curS, keyInt, curDepth, 0);
            if (curS !== env.totalLiabilitiesNah || K.bytesToHex(finalRootBytes) !== env.porRootHex) {
                return {
                    ok: false,
                    equivocation: true,
                    reason: "Merkle-Sum branch fold did not match the Station's signed reserve root."
                };
            }

            return {
                ...env,
                liabilityNah: liab
            };
        } catch (err) {
            return { ok: false, equivocation: false, reason: err.message || "Merkle-Sum proof verification failed." };
        }
    }

    // --- 3. SEGWIT WIRE PARSER, BIP-341 TAPSIGHASH & CANONICAL ORD 0x6a5d RUNESTONES ---
    function encodeVarInt(n) {
        const v = Number(n);
        if (!Number.isInteger(v) || v < 0) throw new Error("Invalid negative varint");
        if (v < 0xfd) return new Uint8Array([v]);
        if (v <= 0xffff) {
            const b = new Uint8Array(3);
            b[0] = 0xfd;
            new DataView(b.buffer).setUint16(1, v, true);
            return b;
        }
        const b = new Uint8Array(5);
        b[0] = 0xfe;
        new DataView(b.buffer).setUint32(1, v >>> 0, true);
        return b;
    }

    function readVarInt(buf, offset) {
        if (offset >= buf.length) throw new Error("Unexpected end of transaction buffer");
        const b0 = buf[offset];
        if (b0 < 0xfd) return [b0, offset + 1];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (b0 === 0xfd) {
            if (offset + 3 > buf.length) throw new Error("Truncated 16-bit varint");
            const v = dv.getUint16(offset + 1, true);
            if (v < 0xfd) throw new Error("Non-canonical 16-bit varint");
            return [v, offset + 3];
        }
        if (b0 === 0xfe) {
            if (offset + 5 > buf.length) throw new Error("Truncated 32-bit varint");
            const v = dv.getUint32(offset + 1, true);
            if (v < 0x10000) throw new Error("Non-canonical 32-bit varint");
            return [v, offset + 5];
        }
        if (offset + 9 > buf.length) throw new Error("Truncated 64-bit varint");
        const lo = BigInt(dv.getUint32(offset + 1, true));
        const hi = BigInt(dv.getUint32(offset + 5, true));
        const big = (hi << 32n) | lo;
        if (big < 0x100000000n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Non-canonical or oversized 64-bit varint");
        }
        return [Number(big), offset + 9];
    }

    function readU64LEBig(buf, offset) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const lo = BigInt(dv.getUint32(offset, true));
        const hi = BigInt(dv.getUint32(offset + 4, true));
        return (hi << 32n) | lo;
    }

    async function parseRawBitcoinTx(rawHex, { requireWitness = false } = {}) {
        const K = keys();
        const buf = K.hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Truncated raw Bitcoin transaction");
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const version = dv.getInt32(0, true);
        let pos = 4;

        let hasWitness = false;
        if (pos + 2 <= buf.length && buf[pos] === 0x00 && buf[pos + 1] === 0x01) {
            hasWitness = true;
            pos += 2;
        }
        if (requireWitness && !hasWitness) {
            throw new Error("Expected SegWit transaction with witness data");
        }

        const vinStart = pos;
        let inCount;
        [inCount, pos] = readVarInt(buf, pos);
        if (inCount === 0) throw new Error("Transaction has zero inputs");

        const inputs = [];
        const seenPrev = new Set();
        for (let i = 0; i < inCount; i++) {
            if (pos + 36 > buf.length) throw new Error("Truncated transaction input");
            const prevHashRev = new Uint8Array(buf.subarray(pos, pos + 32)).reverse();
            const txid = K.bytesToHex(prevHashRev);
            const vout = dv.getUint32(pos + 32, true);
            pos += 36;
            if (txid === "00".repeat(32) && vout === 0xffffffff) {
                throw new Error("Coinbase inputs are not allowed");
            }
            const op = `${txid}:${vout}`;
            if (seenPrev.has(op)) throw new Error("Duplicate transaction input outpoint");
            seenPrev.add(op);

            let scriptLen;
            [scriptLen, pos] = readVarInt(buf, pos);
            if (pos + scriptLen + 4 > buf.length) throw new Error("Truncated input scriptSig/sequence");
            pos += scriptLen;
            const sequence = dv.getUint32(pos, true);
            pos += 4;
            inputs.push({ txid, vout, outpoint: op, sequence });
        }

        let outCount;
        [outCount, pos] = readVarInt(buf, pos);
        if (outCount === 0) throw new Error("Transaction has zero outputs");

        const outputs = [];
        let totalOutSats = 0n;
        for (let i = 0; i < outCount; i++) {
            if (pos + 8 > buf.length) throw new Error("Truncated output value");
            const valueBig = readU64LEBig(buf, pos);
            pos += 8;
            totalOutSats += valueBig;
            if (totalOutSats > K.MAX_SATS_SUPPLY) throw new Error("Output sats exceed 21M BTC cap");

            let spkLen;
            [spkLen, pos] = readVarInt(buf, pos);
            if (pos + spkLen > buf.length) throw new Error("Truncated output scriptPubKey");
            const spkBytes = new Uint8Array(buf.subarray(pos, pos + spkLen));
            pos += spkLen;
            outputs.push({ valueBig, spkBytes, spkHex: K.bytesToHex(spkBytes) });
        }
        const voutEnd = pos;

        const witnesses = [];
        if (hasWitness) {
            for (let i = 0; i < inCount; i++) {
                let itemCount;
                [itemCount, pos] = readVarInt(buf, pos);
                const stack = [];
                for (let j = 0; j < itemCount; j++) {
                    let itemLen;
                    [itemLen, pos] = readVarInt(buf, pos);
                    if (pos + itemLen > buf.length) throw new Error("Truncated witness item");
                    stack.push(new Uint8Array(buf.subarray(pos, pos + itemLen)));
                    pos += itemLen;
                }
                witnesses.push(stack);
            }
        }

        if (pos + 4 !== buf.length) {
            throw new Error("Unexpected trailing or missing bytes in transaction");
        }
        const locktime = dv.getUint32(pos, true);
        const nonWitBytes = hasWitness
            ? K.concatBytes(buf.subarray(0, 4), buf.subarray(vinStart, voutEnd), buf.subarray(pos, pos + 4))
            : buf;
        const txidBytes = new Uint8Array(await K.sha256d(nonWitBytes)).reverse();
        const weight = nonWitBytes.length * 3 + buf.length;

        return {
            txid: K.bytesToHex(txidBytes),
            version,
            locktime,
            inputs,
            outputs,
            witnesses,
            baseLength: nonWitBytes.length,
            fullLength: buf.length,
            weight,
            vsize: Math.ceil(weight / 4)
        };
    }

    function encodeTxOutputBytes(out) {
        const K = keys();
        return K.concatBytes(
            K.writeU64LE(out.valueBig),
            encodeVarInt(out.spkBytes.length),
            out.spkBytes
        );
    }

    function computeExactTaprootTxVsize(numInputs, outputsList) {
        const outBytesLen = outputsList.reduce(
            (acc, o) => acc + 8 + encodeVarInt(o.spkBytes.length).length + o.spkBytes.length,
            0
        );
        const baseLen = 4 + encodeVarInt(numInputs).length + (numInputs * 41) + encodeVarInt(outputsList.length).length + outBytesLen + 4;
        const fullLen = baseLen + 2 + (numInputs * 66);
        return Math.ceil((baseLen * 3 + fullLen) / 4);
    }

    async function computeTaprootKeypathSighashes(version, inputs, outputs, locktime = 0, hashType = 0x00) {
        const K = keys();
        if (hashType !== 0x00 && hashType !== 0x01) {
            throw new Error("Unsupported Taproot sighash type");
        }
        const verBytes = new Uint8Array(4);
        new DataView(verBytes.buffer).setInt32(0, Number(version), true);
        const ltBytes = K.writeU32LE(locktime);

        const shaPrevouts = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.concatBytes(K.hexToBytes(inp.txid, 32).reverse(), K.writeU32LE(inp.vout)))
        ));
        const shaAmounts = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.writeU64LE(inp.valueBig))
        ));
        const shaSpks = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.concatBytes(encodeVarInt(inp.spkBytes.length), inp.spkBytes))
        ));
        const shaSeqs = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.writeU32LE(inp.sequence ?? 0xfffffffd))
        ));
        const shaOutputs = await K.sha256(K.concatBytes(
            ...outputs.map(encodeTxOutputBytes)
        ));

        const prefix = K.concatBytes(
            new Uint8Array([0x00, hashType]),
            verBytes,
            ltBytes,
            shaPrevouts,
            shaAmounts,
            shaSpks,
            shaSeqs,
            shaOutputs,
            new Uint8Array([0x00])
        );

        const digests = [];
        for (let idx = 0; idx < inputs.length; idx++) {
            digests.push(await K.taggedHash("TapSighash", prefix, K.writeU32LE(idx)));
        }
        return digests;
    }

    async function serializeSignedTaprootTx(version, inputs, outputs, witnessSigs, locktime = 0) {
        const K = keys();
        if (inputs.length === 0 || outputs.length === 0 || witnessSigs.length !== inputs.length) {
            throw new Error("Invalid Taproot transaction input/output/signature count");
        }
        const verBytes = new Uint8Array(4);
        new DataView(verBytes.buffer).setInt32(0, Number(version), true);
        const ltBytes = K.writeU32LE(locktime);

        const bodyBytes = K.concatBytes(
            encodeVarInt(inputs.length),
            ...inputs.map(inp => K.concatBytes(
                K.hexToBytes(inp.txid, 32).reverse(),
                K.writeU32LE(inp.vout),
                new Uint8Array([0x00]),
                K.writeU32LE(inp.sequence ?? 0xfffffffd)
            )),
            encodeVarInt(outputs.length),
            ...outputs.map(encodeTxOutputBytes)
        );
        const witnessBytes = K.concatBytes(
            ...witnessSigs.map(sig => K.concatBytes(new Uint8Array([0x01]), encodeVarInt(sig.length), sig))
        );

        const baseBytes = K.concatBytes(verBytes, bodyBytes, ltBytes);
        const fullBytes = K.concatBytes(verBytes, new Uint8Array([0x00, 0x01]), bodyBytes, witnessBytes, ltBytes);
        const txidBytes = new Uint8Array(await K.sha256d(baseBytes)).reverse();
        const weight = baseBytes.length * 3 + fullBytes.length;

        return {
            txid: K.bytesToHex(txidBytes),
            rawHex: K.bytesToHex(fullBytes),
            weight,
            vsize: Math.ceil(weight / 4)
        };
    }

    // --- CANONICAL ORD 0x6a5d RUNESTONE ENCODER, DECODER & CONSERVATION GATE ---
    function encodeLeb128(numBig) {
        let v = BigInt(numBig);
        if (v < 0n) throw new Error("Runestone LEB128 integer cannot be negative");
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

    function encodeNahRunestoneSpk(edictsList, numOutputs, pointerOut = null) {
        const K = keys();
        const totOuts = Number(numOutputs);
        if (!Number.isInteger(totOuts) || totOuts < 2 || totOuts > 256) {
            throw new Error("Invalid transaction output count for Runestone");
        }
        const chunks = [];
        if (pointerOut !== null && pointerOut !== undefined) {
            const ptr = Number(pointerOut);
            if (!Number.isInteger(ptr) || ptr < 1 || ptr >= totOuts) {
                throw new Error("Anti-Cenotaph Guard: Runestone pointer targets invalid or OP_RETURN output");
            }
            chunks.push(encodeLeb128(22n), encodeLeb128(BigInt(ptr)));
        }

        const active = (edictsList || []).filter(e => e && BigInt(e.amount) > 0n);
        if (active.length > 0) {
            chunks.push(encodeLeb128(0n));
            for (let i = 0; i < active.length; i++) {
                const amt = BigInt(active[i].amount);
                const outIdx = Number(active[i].outputIndex);
                if (amt <= 0n || amt > K.MAX_NAH_SUPPLY) {
                    throw new Error("Runestone edict amount out of supply bounds");
                }
                if (!Number.isInteger(outIdx) || outIdx < 1 || outIdx >= totOuts) {
                    throw new Error("Anti-Cenotaph Guard: Runestone edict targets invalid or OP_RETURN output");
                }
                chunks.push(
                    encodeLeb128(i === 0 ? K.NAH_RUNE_BLOCK : 0n),
                    encodeLeb128(i === 0 ? K.NAH_RUNE_TX : 0n),
                    encodeLeb128(amt),
                    encodeLeb128(BigInt(outIdx))
                );
            }
        }

        const payload = K.concatBytes(...chunks);
        const hdr = payload.length <= 75
            ? new Uint8Array([payload.length])
            : new Uint8Array([0x4c, payload.length]);
        const script = K.concatBytes(new Uint8Array([0x6a, 0x5d]), hdr, payload);
        if (payload.length > 255 || script.length > MAX_OP_RETURN_SCRIPT_BYTES) {
            throw new Error(`Runestone exceeds ${MAX_OP_RETURN_SCRIPT_BYTES}-byte standard relay limit`);
        }
        return script;
    }

    function extractRunestonePushdata(spkBytes) {
        if (!(spkBytes instanceof Uint8Array) || spkBytes.length < 2 || spkBytes[0] !== 0x6a || spkBytes[1] !== 0x5d) {
            return null;
        }
        const chunks = [];
        let pos = 2;
        while (pos < spkBytes.length) {
            const op = spkBytes[pos++];
            let dlen = 0;
            if (op <= 75) {
                dlen = op;
            } else if (op === 0x4c) {
                if (pos + 1 > spkBytes.length) return "CENOTAPH";
                dlen = spkBytes[pos++];
            } else if (op === 0x4d) {
                if (pos + 2 > spkBytes.length) return "CENOTAPH";
                dlen = spkBytes[pos] | (spkBytes[pos + 1] << 8);
                pos += 2;
            } else if (op === 0x4e) {
                if (pos + 4 > spkBytes.length) return "CENOTAPH";
                dlen = new DataView(spkBytes.buffer, spkBytes.byteOffset + pos, 4).getUint32(0, true);
                pos += 4;
            } else {
                return "CENOTAPH";
            }
            if (pos + dlen > spkBytes.length) return "CENOTAPH";
            chunks.push(spkBytes.subarray(pos, pos + dlen));
            pos += dlen;
        }
        return keys().concatBytes(...chunks);
    }

    function decodeLeb128U128Stream(payloadBytes) {
        const K = keys();
        const vals = [];
        let pos = 0;
        while (pos < payloadBytes.length) {
            let n = 0n;
            let shift = 0n;
            while (true) {
                if (pos >= payloadBytes.length || shift > 127n) return null;
                const b = payloadBytes[pos++];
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

    function allocateRunestoneNahOutputs(outputsList, knownInputNahBig = null) {
        const K = keys();
        const outs = Array.isArray(outputsList) ? outputsList : [];
        const nonOpRet = [];
        let rsSpk = null;

        for (let idx = 0; idx < outs.length; idx++) {
            const spk = outs[idx].spkBytes;
            if (spk && spk.length > 0 && spk[0] === 0x6a) {
                if (!rsSpk && spk.length >= 2 && spk[1] === 0x5d) rsSpk = spk;
            } else {
                nonOpRet.push(idx);
            }
        }

        const nonOpRetSet = new Set(nonOpRet);
        const firstNonOpRet = nonOpRet.length > 0 ? nonOpRet[0] : null;
        const known = (knownInputNahBig !== null && knownInputNahBig !== undefined);
        let remNah = known ? (BigInt(knownInputNahBig) > 0n ? BigInt(knownInputNahBig) : 0n) : 0n;

        const makeRes = (status, allocMap = new Map(), openSet = new Set()) => ({
            status,
            alloc: allocMap,
            openVouts: openSet
        });

        if (!rsSpk) {
            const alloc = new Map();
            const open = new Set();
            if (firstNonOpRet !== null) {
                if (known) {
                    if (remNah > 0n) alloc.set(firstNonOpRet, remNah);
                } else {
                    open.add(firstNonOpRet);
                }
            }
            return makeRes("NONE", alloc, open);
        }

        const payload = extractRunestonePushdata(rsSpk);
        if (payload === "CENOTAPH" || payload === null) return makeRes("CENOTAPH");
        const ints = decodeLeb128U128Stream(payload);
        if (!ints) return makeRes("CENOTAPH");

        const fields = new Map();
        let bodyStart = -1;
        let i = 0;
        while (i < ints.length) {
            const tag = ints[i];
            if (tag === 0n) {
                bodyStart = i + 1;
                break;
            }
            if (i + 1 >= ints.length) return makeRes("CENOTAPH");
            if (!fields.has(tag)) fields.set(tag, []);
            fields.get(tag).push(ints[i + 1]);
            i += 2;
        }

        const edictsFlat = bodyStart >= 0 ? ints.slice(bodyStart) : [];
        if ((edictsFlat.length % 4) !== 0) return makeRes("CENOTAPH");

        const takeTag = (tagBig, count = 1, validator = null) => {
            const arr = fields.get(tagBig);
            if (!arr || arr.length < count) return null;
            const vals = arr.slice(0, count);
            if (validator && !validator(vals)) return null;
            arr.splice(0, count);
            if (arr.length === 0) fields.delete(tagBig);
            return vals;
        };

        const flagVals = takeTag(2n, 1);
        let flags = flagVals ? flagVals[0] : 0n;
        const etching = (flags & 1n) !== 0n;
        const terms = etching && ((flags & 2n) !== 0n);
        flags &= etching ? ~7n : ~1n;
        if (flags !== 0n) return makeRes("CENOTAPH");

        takeTag(4n, 1);
        const pmVals = takeTag(6n, 1);
        const capVals = takeTag(8n, 1);
        const amtVals = takeTag(10n, 1);
        for (const t64 of [12n, 14n, 16n, 18n]) {
            takeTag(t64, 1, v => v[0] <= K.U64_MAX);
        }
        takeTag(20n, 2, v => v[0] <= K.U64_MAX && v[1] <= K.U32_MAX && !(v[0] === 0n && v[1] > 0n));
        const ptrVals = takeTag(22n, 1, v => v[0] < BigInt(outs.length));
        const pointerVo = ptrVals ? Number(ptrVals[0]) : null;

        if (etching) {
            const premine = pmVals ? pmVals[0] : 0n;
            const cap = (terms && capVals) ? capVals[0] : 0n;
            const amt = (terms && amtVals) ? amtVals[0] : 0n;
            if (premine + (cap * amt) > K.U128_MAX) return makeRes("CENOTAPH");
        }
        for (const remTag of fields.keys()) {
            if ((remTag & 1n) === 0n) return makeRes("CENOTAPH");
        }

        const alloc = new Map();
        const openVouts = new Set();
        let remOpen = true;
        let curB = 0n;
        let curTx = 0n;
        const outsLenBig = BigInt(outs.length);

        const addAlloc = (voIdx, amtBig) => {
            if (amtBig > 0n) alloc.set(voIdx, (alloc.get(voIdx) || 0n) + amtBig);
        };

        for (let j = 0; j < edictsFlat.length; j += 4) {
            const bD = edictsFlat[j];
            const txD = edictsFlat[j + 1];
            const amt = edictsFlat[j + 2];
            const outVoBig = edictsFlat[j + 3];
            if (bD > K.U64_MAX || txD > K.U32_MAX || outVoBig > outsLenBig) {
                return makeRes("CENOTAPH");
            }
            if (bD === 0n) {
                curTx += txD;
                if (curTx > K.U32_MAX) return makeRes("CENOTAPH");
            } else {
                curB += bD;
                if (curB > K.U64_MAX) return makeRes("CENOTAPH");
                curTx = txD;
            }
            if (curB === 0n && curTx > 0n) return makeRes("CENOTAPH");

            const isNah = (curB === K.NAH_RUNE_BLOCK && curTx === K.NAH_RUNE_TX);
            if (!isNah || (!known && !remOpen)) continue;

            if (outVoBig === outsLenBig) {
                if (nonOpRet.length === 0) continue;
                if (known) {
                    if (amt === 0n) {
                        const nDest = BigInt(nonOpRet.length);
                        const baseQ = remNah / nDest;
                        const remQ = remNah % nDest;
                        for (let d = 0; d < nonOpRet.length; d++) {
                            const give = baseQ + (BigInt(d) < remQ ? 1n : 0n);
                            addAlloc(nonOpRet[d], give);
                        }
                        remNah = 0n;
                    } else {
                        for (const tvo of nonOpRet) {
                            if (remNah === 0n) break;
                            const give = remNah < amt ? remNah : amt;
                            addAlloc(tvo, give);
                            remNah -= give;
                        }
                    }
                } else if (amt === 0n) {
                    nonOpRet.forEach(tvo => openVouts.add(tvo));
                    remOpen = false;
                } else {
                    nonOpRet.forEach(tvo => addAlloc(tvo, amt));
                }
            } else {
                const tvo = Number(outVoBig);
                const canCredit = nonOpRetSet.has(tvo);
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

        const defVo = pointerVo !== null ? pointerVo : firstNonOpRet;
        if (defVo !== null && nonOpRetSet.has(defVo)) {
            if (known) {
                if (remNah > 0n) addAlloc(defVo, remNah);
            } else if (remOpen) {
                openVouts.add(defVo);
            }
        }

        return makeRes("OK", alloc, openVouts);
    }

    function verifyNahConservationOnOutputs(outputsList, expectedTotalNahBig, internalVaultSpkHex = "") {
        const K = keys();
        const exp = BigInt(expectedTotalNahBig);
        if (exp <= 0n || exp > K.MAX_NAH_SUPPLY) {
            throw new Error("Expected nah conservation total is out of supply bounds");
        }
        const rs = allocateRunestoneNahOutputs(outputsList, exp);
        if (rs.status === "CENOTAPH") {
            throw new Error("Anti-Cenotaph Halt: Transaction contains an invalid Runestone that would burn nah");
        }
        let sumOut = 0n;
        for (const v of rs.alloc.values()) sumOut += v;
        if (sumOut !== exp) {
            throw new Error("Runestone Conservation Halt: Output nah total does not match input nah total");
        }
        const numsSpk = K.getDefaultNumsColdSpkHex();
        const intSpk = String(internalVaultSpkHex || "").trim().toLowerCase();
        for (const [vo, amt] of rs.alloc.entries()) {
            if (amt <= 0n) continue;
            const out = outputsList[vo];
            const spkHex = out.spkHex || K.bytesToHex(out.spkBytes);
            if (!out || out.spkBytes[0] === 0x6a || (numsSpk && spkHex === numsSpk)) {
                throw new Error("Anti-Burn Halt: nah output targets an unspendable script");
            }
            const minSats = (intSpk && spkHex === intSpk) ? K.INTERNAL_CARRIER_SATS : K.EXTERNAL_CARRIER_SATS;
            if (out.valueBig < minSats) {
                throw new Error(`nah output #${vo} carries ${out.valueBig} sats (below ${minSats}-sat Bitcoin dust limit)`);
            }
        }
        return rs;
    }

    // --- 4. DUAL-SOURCE BITCOIN TIMECHAIN & NAH-CORE L1 VERIFIERS ---
    function extractTipNumber(obj) {
        if (typeof obj === "number" && Number.isSafeInteger(obj) && obj > 0) return obj;
        if (typeof obj === "string" && /^\d+$/.test(obj.trim())) return Number(obj.trim());
        if (!obj || typeof obj !== "object") return 0;
        for (const k of ["synced_block", "synced_height", "block_height", "height", "tip_height", "nah_tip", "btc_tip"]) {
            const v = Number(obj[k] || 0);
            if (Number.isSafeInteger(v) && v > 0) return v;
        }
        return 0;
    }

    async function getVerifiedDualTips(reportedStationTip = 0, forceRefresh = false) {
        const K = keys();
        const now = Date.now();
        if (!forceRefresh && dualTipCache.value && (now - dualTipCache.ts) < DUAL_TIP_CACHE_TTL_MS) {
            return dualTipCache.value;
        }
        const [mpRes, nahRes] = await Promise.all([
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/blocks/tip/height`, {}, 8500),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/status`, {}, 8500)
        ]);
        const btcTip = extractTipNumber(mpRes);
        const nahTip = extractTipNumber(nahRes);
        if (btcTip < 946855 || nahTip < 946855) {
            throw new Error("Independent Bitcoin or nah-core indexer did not return a valid post-946,855 block height.");
        }
        if (Math.abs(btcTip - nahTip) > 6) {
            throw new Error(`Timechain indexer tip lag detected (Bitcoin #${btcTip} vs. nah-core #${nahTip}) — retry shortly.`);
        }
        const rep = Number(reportedStationTip || 0);
        const effTip = Math.min(btcTip, nahTip);
        const val = {
            btcTip,
            nahTip,
            effTip,
            stationLagBlocks: rep > 0 ? Math.abs(effTip - rep) : 0
        };
        dualTipCache = { ts: now, value: val };
        return val;
    }

    function parseNahIndexerUtxo(u) {
        const K = keys();
        if (!u || typeof u !== "object") return null;
        const op = K.parseOutpointString(u.outpoint || `${u.txid}:${u.vout}`);
        if (!op) return null;
        const nahBig = K.parseNonNegBigInt(u.nah ?? u.nah_amount ?? u.amount_nah, K.MAX_NAH_SUPPLY);
        if (!nahBig || nahBig <= 0n) return null;
        const bh = Math.max(0, Math.floor(Number(u.height ?? u.block_height ?? u.created_height ?? 0) || 0));
        const confirmed = u.confirmed !== false && (bh === 0 || bh >= 946855);
        return { ...op, nahBig, blockHeight: bh, confirmed };
    }

    function buildMempoolUtxoMap(rawMpList, expectedSpkHex = "") {
        const K = keys();
        const map = new Map();
        const expSpk = String(expectedSpkHex || "").trim().toLowerCase();
        for (const item of (Array.isArray(rawMpList) ? rawMpList : [])) {
            if (!item || typeof item !== "object") continue;
            const op = K.parseOutpointString(item.outpoint || `${item.txid}:${item.vout}`);
            const satsBig = K.parseNonNegBigInt(item.value ?? item.sats_value, K.MAX_SATS_SUPPLY);
            if (!op || satsBig === null || satsBig <= 0n) continue;
            const spkHex = String(item.scriptpubkey || "").trim().toLowerCase();
            if (expSpk && spkHex && spkHex !== expSpk) continue;
            const st = (item.status && typeof item.status === "object") ? item.status : {};
            const confirmed = Boolean(st.confirmed);
            const blockHeight = confirmed ? Math.max(0, Math.floor(Number(st.block_height || 0))) : 0;
            map.set(op.outpoint, {
                ...op,
                satsBig,
                spkHex: spkHex || expSpk,
                confirmed,
                blockHeight
            });
        }
        return map;
    }

    async function fetchParsedMempoolTx(txid) {
        const K = keys();
        const cleanTx = String(txid || "").trim().toLowerCase();
        if (!K.isHexStr(cleanTx, 64)) return null;
        const cached = lruGet(PARSED_TX_CACHE, cleanTx);
        if (cached) return cached;
        try {
            const rawHex = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${cleanTx}/hex`, {}, 8500);
            if (typeof rawHex !== "string" || !K.isHexStr(rawHex)) return null;
            const parsed = await parseRawBitcoinTx(rawHex);
            if (parsed.txid !== cleanTx) return null;
            return lruSet(PARSED_TX_CACHE, cleanTx, parsed, 160);
        } catch (e) {
            return null;
        }
    }

    async function fetchNahIndexerTx(txid) {
        const K = keys();
        const cleanTx = String(txid || "").trim().toLowerCase();
        if (!K.isHexStr(cleanTx, 64)) return null;
        const cached = lruGet(NAH_TX_CACHE, cleanTx);
        if (cached) return cached;
        try {
            const d = await K.fetchApiJson(`${K.NAH_INDEXER_API}/tx/${cleanTx}`, {}, 7500);
            if (!d || typeof d !== "object" || d.error) return null;
            if (d.confirmed !== false && Number(d.height) >= 946855) {
                lruSet(NAH_TX_CACHE, cleanTx, d, 160);
            }
            return d;
        } catch (e) {
            return null;
        }
    }

    async function fetchMempoolTxStatus(txid) {
        const K = keys();
        const cleanTx = String(txid || "").trim().toLowerCase();
        if (!K.isHexStr(cleanTx, 64)) return null;
        const cached = lruGet(MP_TX_STATUS_CACHE, cleanTx);
        if (cached && cached.confirmed) return cached;
        try {
            const st = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${cleanTx}/status`, {}, 7000);
            if (!st || typeof st !== "object") return null;
            const res = {
                confirmed: Boolean(st.confirmed),
                blockHeight: st.confirmed ? Math.max(0, Math.floor(Number(st.block_height || 0))) : 0
            };
            if (res.confirmed && res.blockHeight > 0) {
                lruSet(MP_TX_STATUS_CACHE, cleanTx, res, 192);
            }
            return res;
        } catch (e) {
            return null;
        }
    }

    function matchIndexedOutputEntry(outputsArr, voutIdx) {
        if (!Array.isArray(outputsArr)) return null;
        let anyExplicit = false;
        for (const o of outputsArr) {
            if (!o || typeof o !== "object") continue;
            const idx = o.vout ?? o.output_index ?? o.n;
            if (idx !== undefined && idx !== null) {
                anyExplicit = true;
                if (Number(idx) === voutIdx) return o;
            }
        }
        return (!anyExplicit && voutIdx >= 0 && voutIdx < outputsArr.length) ? outputsArr[voutIdx] : null;
    }

    // Outpoint-exact 4-hop Runestone tracer (verifies exact nah on txid:vout across confirmed, block-boundary H > nahTip & mempool ancestors)
    async function traceOutpointNah(txid, vout, effNahTip, {
        depthLeft = keys().MAX_VAULT_MEMPOOL_DEPTH,
        knownConfirmedNahByOp = null,
        vaultSpkHex = "",
        memo = new Map()
    } = {}) {
        const K = keys();
        const cleanTx = String(txid || "").trim().toLowerCase();
        const vo = Number(vout);
        const opKey = `${cleanTx}:${vo}`;

        if (knownConfirmedNahByOp && knownConfirmedNahByOp.has(opKey)) {
            const kVal = knownConfirmedNahByOp.get(opKey);
            return { ok: true, nahBig: kVal, hasVaultAncestor: Boolean(vaultSpkHex && kVal > 0n) };
        }

        const prevMemo = memo.get(opKey);
        if (prevMemo && (prevMemo.ok || prevMemo.depth >= depthLeft)) {
            return prevMemo;
        }

        const nahTx = await fetchNahIndexerTx(cleanTx);
        if (nahTx && nahTx.confirmed !== false && Number(nahTx.height) >= 946855 && Array.isArray(nahTx.outputs)) {
            const hitOut = matchIndexedOutputEntry(nahTx.outputs, vo);
            const nahBig = hitOut
                ? (K.parseNonNegBigInt(hitOut.nah ?? hitOut.nah_amount ?? hitOut.amount_nah ?? 0, K.MAX_NAH_SUPPLY) ?? 0n)
                : 0n;
            const outAddr = hitOut ? String(hitOut.address || "").trim().toLowerCase() : "";
            const isVaultOut = Boolean(
                vaultSpkHex &&
                outAddr &&
                K.isValidP2trAddress(outAddr) &&
                K.bytesToHex(K.p2trAddressToSpk(outAddr)) === vaultSpkHex
            );
            const res = { ok: true, nahBig, hasVaultAncestor: isVaultOut && nahBig > 0n, depth: depthLeft };
            memo.set(opKey, res);
            return res;
        }

        if (!nahTx) {
            const mpSt = await fetchMempoolTxStatus(cleanTx);
            if (mpSt && mpSt.confirmed && mpSt.blockHeight > 0 && mpSt.blockHeight <= effNahTip) {
                const zeroRes = { ok: true, nahBig: 0n, hasVaultAncestor: false, depth: depthLeft };
                memo.set(opKey, zeroRes);
                return zeroRes;
            }
        }

        if (depthLeft <= 0) {
            return { ok: false, nahBig: 0n, hasVaultAncestor: false, depth: 0 };
        }

        const parsed = await fetchParsedMempoolTx(cleanTx);
        if (!parsed || vo < 0 || vo >= parsed.outputs.length) {
            return { ok: false, nahBig: 0n, hasVaultAncestor: false, depth: depthLeft };
        }

        const rsOpen = allocateRunestoneNahOutputs(parsed.outputs, null);
        if (rsOpen.status === "CENOTAPH" || (!rsOpen.openVouts.has(vo) && (rsOpen.alloc.get(vo) || 0n) === 0n)) {
            const zeroRes = { ok: true, nahBig: 0n, hasVaultAncestor: false, depth: depthLeft };
            memo.set(opKey, zeroRes);
            return zeroRes;
        }

        let totalInNah = 0n;
        let allExact = true;
        let hasVaultAnc = false;

        for (const inp of parsed.inputs) {
            const anc = await traceOutpointNah(inp.txid, inp.vout, effNahTip, {
                depthLeft: depthLeft - 1,
                knownConfirmedNahByOp,
                vaultSpkHex,
                memo
            });
            totalInNah += anc.nahBig;
            if (anc.hasVaultAncestor) hasVaultAnc = true;
            if (!anc.ok) allExact = false;
        }

        const rs = allocateRunestoneNahOutputs(parsed.outputs, totalInNah);
        if (rs.status === "CENOTAPH") {
            const cenoRes = { ok: true, nahBig: 0n, hasVaultAncestor: false, depth: depthLeft };
            memo.set(opKey, cenoRes);
            return cenoRes;
        }

        const ambiguousMultiOpen = !allExact && rsOpen.openVouts.size > 1 && rsOpen.openVouts.has(vo);
        const nahOut = ambiguousMultiOpen ? 0n : (rs.alloc.get(vo) || 0n);
        const exactVo = allExact || !rsOpen.openVouts.has(vo);
        const isThisVault = Boolean(vaultSpkHex && parsed.outputs[vo].spkHex === vaultSpkHex);

        const finalRes = {
            ok: exactVo,
            nahBig: nahOut,
            hasVaultAncestor: Boolean(nahOut > 0n && (hasVaultAnc || (isThisVault && allExact && nahTx && Number(nahTx.height) >= 946855))),
            depth: depthLeft
        };
        memo.set(opKey, finalRes);
        return finalRes;
    }

    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig = 0n, reportedStationTip = 0, forceRefresh = false) {
        const K = keys();
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = K.parseNonNegBigInt(requiredLiabilitiesBig, K.MAX_NAH_SUPPLY) ?? 0n;
        if (!K.isValidP2trAddress(cleanV)) {
            return {
                reachable: false,
                confirmedVaultNah: 0n,
                mempoolAdjustedNah: 0n,
                coversLiabilities: false,
                confirmingCovers: false,
                reason: "Invalid Station Taproot Vault address."
            };
        }

        try {
            const vaultSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanV));
            const [tips, nahData, mpUtxos] = await Promise.all([
                getVerifiedDualTips(reportedStationTip, forceRefresh),
                K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 9500),
                K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 9500)
            ]);

            if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos)) {
                throw new Error("Incomplete Vault UTXO response from independent Bitcoin explorers.");
            }

            const mpMap = buildMempoolUtxoMap(mpUtxos, vaultSpkHex);
            const indexedConfirmedNahByOp = new Map();
            const confirmedVaultByOp = new Map();
            const externalMempoolByOp = new Map();

            for (const rawU of nahData.utxos) {
                const parsedU = parseNahIndexerUtxo(rawU);
                if (!parsedU) continue;
                if (parsedU.confirmed) {
                    indexedConfirmedNahByOp.set(parsedU.outpoint, parsedU.nahBig);
                }
                const mpCoin = mpMap.get(parsedU.outpoint);
                if (!mpCoin) continue;
                if (mpCoin.confirmed && parsedU.confirmed) {
                    confirmedVaultByOp.set(parsedU.outpoint, parsedU.nahBig);
                } else {
                    externalMempoolByOp.set(parsedU.outpoint, parsedU.nahBig);
                }
            }

            // Trace unspent Vault UTXOs in mpMap that are newly mined (blockHeight > nahTip) or unconfirmed mempool outputs
            const traceMemo = new Map();
            let traceChecks = 0;
            for (const [op, mc] of mpMap.entries()) {
                if (confirmedVaultByOp.has(op)) continue;
                if (mc.confirmed && mc.blockHeight > 0 && mc.blockHeight <= tips.nahTip) {
                    continue; // Already indexed by nah-core as 0-nah plain BTC fee coin
                }
                if (++traceChecks > 24) break;

                const traced = await traceOutpointNah(mc.txid, mc.vout, tips.nahTip, {
                    depthLeft: K.MAX_VAULT_MEMPOOL_DEPTH,
                    knownConfirmedNahByOp: indexedConfirmedNahByOp,
                    vaultSpkHex,
                    memo: traceMemo
                });
                if (traced.nahBig <= 0n) continue;

                if (mc.confirmed || traced.hasVaultAncestor) {
                    // Either confirmed in block H > nahTip OR unspent Vault change from a confirmed Vault parent
                    confirmedVaultByOp.set(op, traced.nahBig);
                    externalMempoolByOp.delete(op);
                } else {
                    externalMempoolByOp.set(op, traced.nahBig);
                }
            }

            let confirmedVaultNah = 0n;
            for (const v of confirmedVaultByOp.values()) confirmedVaultNah += v;
            let externalMempoolNah = 0n;
            for (const v of externalMempoolByOp.values()) externalMempoolNah += v;

            const mempoolAdjustedNah = confirmedVaultNah + externalMempoolNah;
            const coversLiabilities = confirmedVaultNah >= reqBig;
            const confirmingCovers = !coversLiabilities && (mempoolAdjustedNah >= reqBig);

            let reason = "2-source Bitcoin timechain Vault nah balance verified";
            if (confirmingCovers) {
                reason = `Vault funding transaction confirming on the Bitcoin timechain (${K.formatNahInt(confirmedVaultNah)} confirmed-backed, ${K.formatNahInt(mempoolAdjustedNah)} after mempool)`;
            } else if (!coversLiabilities) {
                reason = `Confirmed Bitcoin timechain Vault (${K.formatNahInt(confirmedVaultNah)}) is below Pocket balances (${K.formatNahInt(reqBig)})`;
            }

            return {
                reachable: true,
                syncedTip: tips.effTip,
                confirmedVaultNah,
                mempoolAdjustedNah,
                coversLiabilities,
                confirmingCovers,
                reason
            };
        } catch (err) {
            return {
                reachable: false,
                confirmedVaultNah: 0n,
                mempoolAdjustedNah: 0n,
                coversLiabilities: false,
                confirmingCovers: false,
                reason: err.message || "Bitcoin timechain explorers temporarily unreachable"
            };
        }
    }

    async function isCloudUnverifiedPlainCoin(coin) {
        if (!coin || coin.blockHeight < 946855) return false;
        const parsed = await fetchParsedMempoolTx(coin.txid);
        if (!parsed || coin.vout >= parsed.outputs.length) return false;
        const rsOpen = allocateRunestoneNahOutputs(parsed.outputs, null);
        return rsOpen.openVouts.has(coin.vout);
    }

    async function fetchCrossVerifiedL1Coins(userAddress, stationUrl = "", {
        forceTipRefresh = false,
        stationSyncMode = ""
    } = {}) {
        const K = keys();
        const cleanU = String(userAddress || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanU)) throw new Error("Invalid Pocket bc1p address.");
        const userSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanU));

        const [tips, nahData, mpUtxos] = await Promise.all([
            getVerifiedDualTips(0, forceTipRefresh),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanU)}`, {}, 10000),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanU)}/utxo`, {}, 10000)
        ]);

        if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos)) {
            throw new Error("Waiting for both Bitcoin mempool and nah-core indexers to respond cleanly — tap ↻ SYNC.");
        }

        const mpMap = buildMempoolUtxoMap(mpUtxos, userSpkHex);
        const nahByOp = new Map();
        for (const rawU of nahData.utxos) {
            const parsedU = parseNahIndexerUtxo(rawU);
            if (parsedU) nahByOp.set(parsedU.outpoint, parsedU);
        }

        const rawNahCoins = [];
        const rawDepositFeeCoins = [];
        const rawWithdrawFeeCoins = [];
        const confirmingCoins = [];

        for (const [op, mc] of mpMap.entries()) {
            if (K.isSessionOutpointSpent(op)) continue;
            const nahEntry = nahByOp.get(op) || null;
            const confs = (mc.confirmed && mc.blockHeight > 0 && tips.effTip >= mc.blockHeight)
                ? (tips.effTip - mc.blockHeight + 1)
                : 0;

            if (!mc.confirmed || confs < K.MIN_L1_CONFIRMATIONS) {
                confirmingCoins.push({
                    txid: mc.txid,
                    vout: mc.vout,
                    outpoint: op,
                    sats: mc.satsBig,
                    nah: nahEntry ? nahEntry.nahBig : 0n,
                    confirmations: confs
                });
                continue;
            }

            if (nahEntry && nahEntry.nahBig > 0n) {
                if (mc.satsBig >= K.INTERNAL_CARRIER_SATS) {
                    rawNahCoins.push({
                        txid: mc.txid,
                        vout: mc.vout,
                        outpoint: op,
                        sats: mc.satsBig,
                        nah: nahEntry.nahBig,
                        blockHeight: mc.blockHeight,
                        confirmations: confs
                    });
                }
            } else if (mc.blockHeight > 0 && mc.blockHeight <= tips.nahTip && mc.satsBig >= K.MIN_BTC_CHANGE_SATS) {
                const feeCoin = {
                    txid: mc.txid,
                    vout: mc.vout,
                    outpoint: op,
                    sats: mc.satsBig,
                    nah: 0n,
                    blockHeight: mc.blockHeight,
                    confirmations: confs
                };
                rawDepositFeeCoins.push(feeCoin);
                if (mc.satsBig >= K.MIN_WITHDRAW_FEE_COIN_SATS) {
                    rawWithdrawFeeCoins.push(feeCoin);
                }
            }
        }

        // Compute incoming confirming nah from confirming UTXOs + any 0-conf RECEIVED history entries not yet in confirmingCoins
        let incomingConfirmingNah = 0n;
        const confirmingNahTxids = new Set();
        for (const cc of confirmingCoins) {
            if (cc.nah > 0n) {
                incomingConfirmingNah += cc.nah;
                confirmingNahTxids.add(cc.txid);
            }
        }
        for (const h of (Array.isArray(nahData.history) ? nahData.history : [])) {
            if (!h || String(h.type || "").toUpperCase() !== "RECEIVED") continue;
            const hTx = String(h.txid || "").trim().toLowerCase();
            const isUnconf = h.confirmed === false || !h.height || Number(h.height) === 0;
            if (isUnconf && hTx && !confirmingNahTxids.has(hTx)) {
                const hAmt = K.parseNonNegBigInt(h.amount, K.MAX_NAH_SUPPLY) ?? 0n;
                if (hAmt > 0n) {
                    incomingConfirmingNah += hAmt;
                    confirmingNahTxids.add(hTx);
                }
            }
        }

        rawNahCoins.sort((a, b) => K.cmpBigDesc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
        rawDepositFeeCoins.sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));
        rawWithdrawFeeCoins.sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));

        // Zero-UTXO fast path: skip /station/v1/coins completely so empty wallets never trigger scantxoutset on Sovereign Stations
        if (rawNahCoins.length === 0 && rawDepositFeeCoins.length === 0) {
            return {
                synced_tip: tips.effTip,
                nah_coins: [],
                deposit_btc_fee_coins: [],
                btc_fee_coins: [],
                confirming_coins: confirmingCoins,
                incoming_confirming_nah: incomingConfirmingNah,
                locked_nah_coins_count: 0,
                locked_nah_total: 0n,
                locked_btc_fee_coins_count: 0,
                locked_btc_fee_sats: 0n,
                cloud_unverified_fee_coins_count: 0,
                cloud_unverified_fee_sats: 0n
            };
        }

        let availNahCoins = rawNahCoins;
        let availDepositFeeCoins = rawDepositFeeCoins;
        let availWithdrawFeeCoins = rawWithdrawFeeCoins;
        let lockedNahCnt = 0;
        let lockedNahTot = 0n;
        let lockedFeeCnt = 0;
        let lockedFeeSats = 0n;
        let cloudUnverifiedCnt = 0;
        let cloudUnverifiedSats = 0n;

        const cleanStUrl = K.normalizeOptionalStationUrl(stationUrl, true);
        if (cleanStUrl) {
            // Prioritize >= 1,000-sat withdrawal fee coins first in sat_hints, then 600..999-sat deposit coins, or rawNahCoins[0] to keep sat_hints non-empty (0 scantxoutset calls!)
            const orderedHints = [];
            const seenHints = new Set();
            const pushHint = (op) => {
                if (op && !seenHints.has(op) && orderedHints.length < 32) {
                    seenHints.add(op);
                    orderedHints.push(op);
                }
            };
            rawWithdrawFeeCoins.slice().sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigDesc(a.sats, b.sats)).forEach(c => pushHint(c.outpoint));
            rawDepositFeeCoins.forEach(c => pushHint(c.outpoint));
            if (orderedHints.length === 0 && rawNahCoins.length > 0) {
                pushHint(rawNahCoins[0].outpoint);
            }

            const qs = `?sat_hints=${encodeURIComponent(orderedHints.join(","))}`;
            const stCoins = await K.fetchApiJson(`${cleanStUrl}/station/v1/coins/${encodeURIComponent(cleanU)}${qs}`, {}, 10000);
            if (stCoins && typeof stCoins === "object") {
                const stNahSet = new Set((stCoins.nah_coins || []).map(c => String(c && c.outpoint || "").toLowerCase()));
                const stFeeSet = new Set((stCoins.btc_fee_coins || []).map(c => String(c && c.outpoint || "").toLowerCase()));

                availNahCoins = [];
                for (const nc of rawNahCoins) {
                    if (stNahSet.has(nc.outpoint)) {
                        availNahCoins.push(nc);
                    } else {
                        lockedNahCnt++;
                        lockedNahTot += nc.nah;
                    }
                }

                const isCloudMode = String(stationSyncMode || "").toUpperCase() === "CLOUD_EXPLORER";
                availWithdrawFeeCoins = [];
                const lockedFeeOps = new Set();
                for (const fc of rawWithdrawFeeCoins) {
                    if (!seenHints.has(fc.outpoint) || stFeeSet.has(fc.outpoint)) {
                        availWithdrawFeeCoins.push(fc);
                    } else if (isCloudMode && (await isCloudUnverifiedPlainCoin(fc))) {
                        cloudUnverifiedCnt++;
                        cloudUnverifiedSats += fc.sats;
                    } else {
                        lockedFeeOps.add(fc.outpoint);
                        lockedFeeCnt++;
                        lockedFeeSats += fc.sats;
                    }
                }
                availDepositFeeCoins = rawDepositFeeCoins.filter(fc => !lockedFeeOps.has(fc.outpoint));
            }
        }

        return {
            synced_tip: tips.effTip,
            nah_coins: availNahCoins,
            deposit_btc_fee_coins: availDepositFeeCoins,
            btc_fee_coins: availWithdrawFeeCoins,
            confirming_coins: confirmingCoins,
            incoming_confirming_nah: incomingConfirmingNah,
            locked_nah_coins_count: lockedNahCnt,
            locked_nah_total: lockedNahTot,
            locked_btc_fee_coins_count: lockedFeeCnt,
            locked_btc_fee_sats: lockedFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedCnt,
            cloud_unverified_fee_sats: cloudUnverifiedSats
        };
    }

    // --- 5. DUAL-VAULT L1 DEPOSIT PLANNER/BUILDER & 2-ROUND WITHDRAWAL VERIFIER ---
    function sanitizeFeerate(rawRate) {
        const K = keys();
        const n = Number(typeof rawRate === "string" ? rawRate.replace(/,/g, ".").trim() : rawRate);
        if (!Number.isFinite(n) || n < K.MIN_RELAY_FEERATE_SAT_VB || n > K.MAX_FEERATE_SAT_VB) {
            throw new Error(`Enter a valid Bitcoin network fee speed between ${K.MIN_RELAY_FEERATE_SAT_VB} and ${K.MAX_FEERATE_SAT_VB} sats/vB.`);
        }
        return n;
    }

    function selectOptimalDepositFeeCoins({
        safeFeeCoins,
        baseInCount,
        initialInSats,
        requiredOutSats,
        outputsNoChange,
        outputsWithChange,
        rate
    }) {
        const K = keys();
        const feeAt = (numIn, outs) => BigInt(Math.ceil(computeExactTaprootTxVsize(numIn, outs) * rate));
        const marginalFee = (curIn, outs) => feeAt(curIn + 1, outs) - feeAt(curIn, outs);

        const okWithChg = (numIn, totIn) => totIn >= (requiredOutSats + feeAt(numIn, outputsWithChange) + K.MIN_BTC_CHANGE_SATS);
        const okNoChg = (numIn, totIn) => totIn >= (requiredOutSats + feeAt(numIn, outputsNoChange));

        if (baseInCount > 0 && (okWithChg(baseInCount, initialInSats) || (safeFeeCoins.length === 0 && okNoChg(baseInCount, initialInSats)))) {
            return { chosenFeeCoins: [], totalInSats: initialInSats };
        }

        const asc = safeFeeCoins.slice().sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));
        const desc = safeFeeCoins.slice().sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigDesc(a.sats, b.sats));

        const tryPick = (okFn, outs) => {
            for (const fc of asc) {
                if (okFn(baseInCount + 1, initialInSats + fc.sats)) {
                    return { chosenFeeCoins: [fc], totalInSats: initialInSats + fc.sats };
                }
            }
            const multi = [];
            let running = initialInSats;
            for (const fc of desc) {
                if ((baseInCount + multi.length) >= 1 && fc.sats <= marginalFee(baseInCount + multi.length, outs)) {
                    continue;
                }
                multi.push(fc);
                running += fc.sats;
                if (okFn(baseInCount + multi.length, running)) {
                    return { chosenFeeCoins: multi, totalInSats: running };
                }
                if (multi.length >= 12) break;
            }
            return { chosenFeeCoins: multi, totalInSats: running, incomplete: true };
        };

        const withChgHit = tryPick(okWithChg, outputsWithChange);
        if (!withChgHit.incomplete) return withChgHit;

        if (baseInCount > 0 && okNoChg(baseInCount, initialInSats)) {
            return { chosenFeeCoins: [], totalInSats: initialInSats };
        }
        return tryPick(okNoChg, outputsNoChange);
    }

    function planPocketDepositTx({
        userAddress,
        vaultAddress,
        amountNah,
        nahCoins = [],
        btcFeeCoins = [],
        feerateSatVb = 1.5
    }) {
        const K = keys();
        try {
            const wantNah = K.parseStrictNahAmount(amountNah);
            if (!wantNah) return { ok: false, reason: "Enter a valid whole-number nah top-up amount." };
            const rate = sanitizeFeerate(feerateSatVb);
            const userSpk = K.p2trAddressToSpk(userAddress);
            const vaultSpk = K.p2trAddressToSpk(vaultAddress);
            const vaultSpkHex = K.bytesToHex(vaultSpk);

            const sortedNah = (nahCoins || []).slice().sort((a, b) => K.cmpBigDesc(a.nah, b.nah));
            if (sortedNah.length === 0) {
                return { ok: false, reason: "No 3-confirmation nah coins available on this bc1p address." };
            }

            let chosenNah = [];
            const singleFit = sortedNah.filter(c => c.nah >= wantNah).sort((a, b) => K.cmpBigAsc(a.nah, b.nah));
            if (singleFit.length > 0) {
                chosenNah = [singleFit[0]];
            } else {
                let acc = 0n;
                for (const c of sortedNah) {
                    chosenNah.push(c);
                    acc += c.nah;
                    if (acc >= wantNah || chosenNah.length >= K.MAX_DEPOSIT_PACKETS_PER_TX) break;
                }
            }

            const totalNahIn = chosenNah.reduce((s, c) => s + c.nah, 0n);
            if (totalNahIn < wantNah) {
                return {
                    ok: false,
                    reason: `Top-up amount (${K.formatNahInt(wantNah)}) exceeds your ${chosenNah.length} largest confirmed packets (${K.formatNahInt(totalNahIn)}).`
                };
            }

            const nahOps = new Set(chosenNah.map(c => c.outpoint));
            const safeFeeCoins = (btcFeeCoins || []).filter(fc => fc && fc.nah === 0n && fc.sats >= K.MIN_BTC_CHANGE_SATS && !nahOps.has(fc.outpoint));

            const changeNah = totalNahIn - wantNah;
            const hasNahChange = changeNah > 0n;
            const edicts = hasNahChange
                ? [{ amount: wantNah, outputIndex: 1 }, { amount: changeNah, outputIndex: 2 }]
                : [{ amount: wantNah, outputIndex: 1 }];
            // Set Tag 22 pointer = 2 strictly when changeNah > 0n (closes Vault vout 1 for CLOUD_EXPLORER while keeping plain-BTC change closed as 0-nah)
            const pointerOut = hasNahChange ? 2 : null;

            const buildOutList = (btcChangeValBig = null) => {
                const totOuts = 2 + (hasNahChange ? 1 : 0) + (btcChangeValBig !== null ? 1 : 0);
                const rsSpk = encodeNahRunestoneSpk(edicts, totOuts, pointerOut);
                const outs = [
                    { valueBig: 0n, spkBytes: rsSpk, spkHex: K.bytesToHex(rsSpk) },
                    { valueBig: K.INTERNAL_CARRIER_SATS, spkBytes: vaultSpk, spkHex: vaultSpkHex }
                ];
                if (hasNahChange) {
                    outs.push({ valueBig: K.EXTERNAL_CARRIER_SATS, spkBytes: userSpk, spkHex: K.bytesToHex(userSpk) });
                }
                if (btcChangeValBig !== null) {
                    outs.push({ valueBig: btcChangeValBig, spkBytes: userSpk, spkHex: K.bytesToHex(userSpk) });
                }
                return outs;
            };

            const outsNoChange = buildOutList(null);
            const outsProbeChange = buildOutList(K.MIN_BTC_CHANGE_SATS);
            const initialInSats = chosenNah.reduce((s, c) => s + c.sats, 0n);
            const requiredOutSats = K.INTERNAL_CARRIER_SATS + (hasNahChange ? K.EXTERNAL_CARRIER_SATS : 0n);

            const { chosenFeeCoins, totalInSats } = selectOptimalDepositFeeCoins({
                safeFeeCoins,
                baseInCount: chosenNah.length,
                initialInSats,
                requiredOutSats,
                outputsNoChange: outsNoChange,
                outputsWithChange: outsProbeChange,
                rate
            });

            const numInputs = chosenNah.length + chosenFeeCoins.length;
            const vsizeWithChg = computeExactTaprootTxVsize(numInputs, outsProbeChange);
            const feeWithChg = BigInt(Math.ceil(vsizeWithChg * rate));
            const remWithChg = totalInSats - requiredOutSats - feeWithChg;

            let finalOutputs;
            let finalVsize;
            let finalFeeBig;

            if (remWithChg >= K.MIN_BTC_CHANGE_SATS) {
                finalOutputs = buildOutList(remWithChg);
                finalVsize = vsizeWithChg;
                finalFeeBig = feeWithChg;
            } else {
                const vsizeNoChg = computeExactTaprootTxVsize(numInputs, outsNoChange);
                const feeNoChg = BigInt(Math.ceil(vsizeNoChg * rate));
                if (totalInSats < (requiredOutSats + feeNoChg)) {
                    const vsize1More = computeExactTaprootTxVsize(numInputs + 1, outsNoChange);
                    const needSats = (requiredOutSats + BigInt(Math.ceil(vsize1More * rate))) - totalInSats;
                    const minHint = needSats > K.MIN_BTC_CHANGE_SATS ? needSats : K.MIN_BTC_CHANGE_SATS;
                    return {
                        ok: false,
                        reason: `Need ~${minHint.toLocaleString("en-US")}+ confirmed plain sats on your bc1p address to pay the Bitcoin network fee (nah coins are never burned as fees).`
                    };
                }
                finalOutputs = outsNoChange;
                finalVsize = vsizeNoChg;
                finalFeeBig = totalInSats - requiredOutSats;
            }

            if (finalFeeBig > K.MAX_SAFE_MINER_FEE_SATS) {
                return {
                    ok: false,
                    reason: `Network fee (${finalFeeBig.toLocaleString("en-US")} sats) exceeds the 50,000-sat safety cap — lower sats/vB.`
                };
            }

            verifyNahConservationOnOutputs(finalOutputs, totalNahIn, vaultSpkHex);

            const inputs = [
                ...chosenNah.map(c => ({ txid: c.txid, vout: c.vout, outpoint: c.outpoint, valueBig: c.sats, spkBytes: userSpk, sequence: 0xfffffffd })),
                ...chosenFeeCoins.map(c => ({ txid: c.txid, vout: c.vout, outpoint: c.outpoint, valueBig: c.sats, spkBytes: userSpk, sequence: 0xfffffffd }))
            ];

            return {
                ok: true,
                wantNah,
                changeNah,
                totalNahIn,
                vsize: finalVsize,
                feeSats: Number(finalFeeBig),
                inputs,
                outputs: finalOutputs
            };
        } catch (err) {
            return { ok: false, reason: err.message || "Could not plan top-up transaction." };
        }
    }

    async function buildSignedPocketDepositTx(params) {
        const K = keys();
        const plan = planPocketDepositTx(params);
        if (!plan.ok) throw new Error(plan.reason);

        const cleanUser = String(params.userAddress || "").trim().toLowerCase();
        const digests = await computeTaprootKeypathSighashes(2, plan.inputs, plan.outputs, 0, 0x00);
        const sigs = await K.signTaprootDigestsBatch(digests, cleanUser);
        const signed = await serializeSignedTaprootTx(2, plan.inputs, plan.outputs, sigs, 0);

        return {
            txid: signed.txid,
            vout: 1,
            amountNah: K.toJsonSafeInt(plan.wantNah),
            amountNahBig: plan.wantNah,
            amountNahStr: plan.wantNah.toString(),
            rawHex: signed.rawHex,
            vsize: signed.vsize,
            feeSats: plan.feeSats,
            spentOutpoints: plan.inputs.map(i => i.outpoint)
        };
    }

    function selectFeeCoinsForWithdrawal({
        recommendedFeeSats = 150,
        stationFeeSats = 330,
        btcFeeCoins = [],
        confirmingCoins = [],
        lockedBtcFeeCoinsCount = 0,
        lockedBtcFeeSats = 0n,
        cloudUnverifiedFeeCoinsCount = 0,
        cloudUnverifiedFeeSats = 0n,
        feerateSatVb = 1.5,
        sponsoredAvailable = false
    }) {
        const K = keys();
        const baseMinerFee = Math.max(K.MIN_WITHDRAW_FEE_SATS, Math.ceil(Number(recommendedFeeSats) || 150));
        const stFee = Math.max(0, Math.floor(Number(stationFeeSats) || 0));
        const rate = Math.max(K.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb) || 1.5);
        const sponsSuffix = sponsoredAvailable ? ", or switch to ⚡ PAY FEE IN nah above" : "";

        const eligible = (btcFeeCoins || []).filter(c => c && c.nah === 0n && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS);

        const neededForCount = (cnt) => {
            const extraMiner = Math.max(0, cnt - 1) * Math.ceil(P2TR_INPUT_VBYTES * rate);
            const minerSats = baseMinerFee + extraMiner;
            return {
                minerSats,
                totalRequiredBig: K.EXTERNAL_CARRIER_SATS + BigInt(stFee + minerSats)
            };
        };

        if (eligible.length > 0) {
            const req1 = neededForCount(1);
            const singleFits = eligible.filter(c => c.sats >= req1.totalRequiredBig);

            if (singleFits.length > 0) {
                // Tier 0: leaves >= 1,000-sat reusable withdrawal fee coin; Tier 1: leaves >= 600-sat spendable coin or exact 0-change; Tier 2: 546..599-sat change; Tier 3: sub-546 dust absorbed
                const changeTier = (coin) => {
                    const rem = coin.sats - req1.totalRequiredBig;
                    if (rem >= K.MIN_WITHDRAW_FEE_COIN_SATS) return 0;
                    if (rem === 0n || rem >= K.MIN_BTC_CHANGE_SATS) return 1;
                    if (rem >= K.EXTERNAL_CARRIER_SATS) return 2;
                    return 3;
                };
                singleFits.sort((a, b) => (changeTier(a) - changeTier(b)) || K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));
                const pick = singleFits[0];
                if (BigInt(req1.minerSats) > K.MAX_SAFE_MINER_FEE_SATS) {
                    return { ok: false, reason: `Withdrawal network fee (${req1.minerSats.toLocaleString("en-US")} sats) exceeds the 50,000-sat safety cap.` };
                }
                return { ok: true, selected: [pick], feeSats: req1.minerSats };
            }

            const desc = eligible.slice().sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigDesc(a.sats, b.sats));
            const multi = [];
            let sumSats = 0n;
            for (const c of desc) {
                if (multi.length >= MAX_WITHDRAW_USER_INPUTS) break;
                const extraCost = BigInt(Math.ceil(P2TR_INPUT_VBYTES * rate));
                if (multi.length >= 1 && c.sats <= extraCost) continue;
                multi.push(c);
                sumSats += c.sats;
                const reqN = neededForCount(multi.length);
                if (sumSats >= reqN.totalRequiredBig) {
                    if (BigInt(reqN.minerSats) > K.MAX_SAFE_MINER_FEE_SATS) {
                        return { ok: false, reason: `Withdrawal network fee (${reqN.minerSats.toLocaleString("en-US")} sats) exceeds the 50,000-sat safety cap.` };
                    }
                    return { ok: true, selected: multi, feeSats: reqN.minerSats };
                }
            }
        }

        const req1 = neededForCount(1);
        const minCoinHint = req1.totalRequiredBig > K.MIN_WITHDRAW_FEE_COIN_SATS ? req1.totalRequiredBig : K.MIN_WITHDRAW_FEE_COIN_SATS;
        const confSats = (confirmingCoins || []).filter(c => c && c.nah === 0n && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS);

        if (Number(lockedBtcFeeCoinsCount) > 0) {
            return {
                ok: false,
                reason: `Your ${lockedBtcFeeCoinsCount} plain fee coin(s) (${BigInt(lockedBtcFeeSats || 0n).toLocaleString("en-US")} sats) are temporarily reserved by an active Station lock — cancel any prepared lock or wait up to 15m and tap ↻ SYNC${sponsSuffix}.`
            };
        }
        if (Number(cloudUnverifiedFeeCoinsCount) > 0) {
            const cloudAction = sponsoredAvailable
                ? "switch to ⚡ PAY FEE IN nah above"
                : "send a small self-transfer in Cool Wallet at nahkahmotors.com so your BTC change lands on output #1";
            return {
                ok: false,
                reason: `This Cloud Explorer Station cannot verify output #0 of a transaction without an explicit Runestone (${BigInt(cloudUnverifiedFeeSats || 0n).toLocaleString("en-US")} sats skipped) — ${cloudAction}.`
            };
        }
        if (confSats.length > 0) {
            return {
                ok: false,
                reason: `Plain BTC fee coin detected on your bc1p address — waiting to reach ${K.MIN_L1_CONFIRMATIONS} Bitcoin confirmations (~30 mins), then tap ↻ SYNC${sponsSuffix}.`
            };
        }
        return {
            ok: false,
            reason: `Send at least ${minCoinHint.toLocaleString("en-US")} plain sats (min 1,000-sat coin) to your Pocket bc1p address and wait ${K.MIN_L1_CONFIRMATIONS} confirmations to pay the Bitcoin exit fee${sponsSuffix}.`
        };
    }

    async function fetchWithdrawalVaultPrevouts(vaultInputs, vaultAddress, vaultSpkHex) {
        const K = keys();
        const [tips, nahData, mpUtxos] = await Promise.all([
            getVerifiedDualTips(0, false),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(vaultAddress)}`, {}, 9500),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(vaultAddress)}/utxo`, {}, 9500)
        ]);
        if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos)) {
            throw new Error("Could not cross-check Station Vault coins on independent Bitcoin explorers.");
        }

        const mpMap = buildMempoolUtxoMap(mpUtxos, vaultSpkHex);
        const nahMap = new Map();
        for (const rawU of nahData.utxos) {
            const parsedU = parseNahIndexerUtxo(rawU);
            if (parsedU) nahMap.set(parsedU.outpoint, parsedU);
        }

        const traceMemo = new Map();
        const resolved = [];
        for (const vin of vaultInputs) {
            const mpCoin = mpMap.get(vin.outpoint) || null;
            let satsBig = mpCoin ? mpCoin.satsBig : null;

            if (satsBig === null) {
                const rawTx = await fetchParsedMempoolTx(vin.txid);
                if (!rawTx || vin.vout >= rawTx.outputs.length) {
                    throw new Error(`Security Halt: Station Vault input ${vin.outpoint} was not found on Bitcoin.`);
                }
                const outObj = rawTx.outputs[vin.vout];
                if (outObj.spkHex !== vaultSpkHex) {
                    throw new Error(`Security Halt: Vault input ${vin.outpoint} does not belong to the Station's Hot Vault address.`);
                }
                satsBig = outObj.valueBig;
            }

            let nahBig = nahMap.has(vin.outpoint) ? nahMap.get(vin.outpoint).nahBig : 0n;
            if (nahBig <= 0n) {
                const traced = await traceOutpointNah(vin.txid, vin.vout, tips.nahTip, {
                    depthLeft: K.MAX_VAULT_MEMPOOL_DEPTH,
                    knownConfirmedNahByOp: new Map(Array.from(nahMap.entries()).map(([k, v]) => [k, v.nahBig])),
                    vaultSpkHex,
                    memo: traceMemo
                });
                nahBig = traced.nahBig;
            }
            if (nahBig <= 0n) {
                throw new Error(`Security Halt: Could not verify nah balance on Station Vault input ${vin.outpoint}.`);
            }
            resolved.push({ ...vin, valueBig: satsBig, nahBig });
        }
        return resolved;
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
        const K = keys();
        if (!prepResp || typeof prepResp !== "object") {
            throw new Error("Empty prepared withdrawal response from Station.");
        }
        const wid = String(prepResp.withdrawal_id || "").trim().toLowerCase();
        const prepTxid = String(prepResp.txid || "").trim().toLowerCase();
        const unsignedHex = String(prepResp.unsigned_hex || "").trim().toLowerCase();
        const shUserList = prepResp.sighashes_user;

        if (!K.isHexStr(wid, 32) || !K.isHexStr(prepTxid, 64) || !K.isHexStr(unsignedHex)) {
            throw new Error("Malformed prepared withdrawal identifiers or unsigned transaction.");
        }
        const feeCoins = Array.isArray(selectedFeeCoins) ? selectedFeeCoins : [];
        if (!Array.isArray(shUserList) || shUserList.length !== feeCoins.length || feeCoins.length === 0) {
            throw new Error("Prepared withdrawal fee-coin signature count does not match your selected coins.");
        }

        const cleanUser = String(userAddress || "").trim().toLowerCase();
        const cleanRecip = String(recipientAddress || cleanUser).trim().toLowerCase();
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const wantNah = BigInt(amountNah);

        const userSpk = K.p2trAddressToSpk(cleanUser);
        const recipSpk = K.p2trAddressToSpk(cleanRecip);
        const vaultSpk = K.p2trAddressToSpk(cleanVault);
        const userSpkHex = K.bytesToHex(userSpk);
        const recipSpkHex = K.bytesToHex(recipSpk);
        const vaultSpkHex = K.bytesToHex(vaultSpk);

        const parsed = await parseRawBitcoinTx(unsignedHex, { requireWitness: false });
        if (parsed.txid !== prepTxid) {
            throw new Error("Security Halt: Unsigned transaction hash does not match prepared withdrawal txid.");
        }
        const uCount = feeCoins.length;
        const vCount = parsed.inputs.length - uCount;
        if (vCount < 1 || vCount > 12) {
            throw new Error("Security Halt: Prepared withdrawal has an invalid Vault input count.");
        }

        const expVsize = computeExactTaprootTxVsize(parsed.inputs.length, parsed.outputs);
        if (Number(prepResp.vsize) && Number(prepResp.vsize) !== expVsize) {
            throw new Error("Security Halt: Prepared withdrawal vsize mismatch.");
        }

        const userInputsSlice = parsed.inputs.slice(vCount);
        for (let i = 0; i < uCount; i++) {
            if (userInputsSlice[i].outpoint !== feeCoins[i].outpoint) {
                throw new Error("Security Halt: Prepared withdrawal input does not match your selected BTC fee coin.");
            }
        }

        if (parsed.outputs.length < 2 || parsed.outputs[0].valueBig !== 0n || parsed.outputs[0].spkBytes[0] !== 0x6a) {
            throw new Error("Security Halt: Prepared withdrawal is missing Output #0 Runestone.");
        }
        if (parsed.outputs[1].spkHex !== recipSpkHex || parsed.outputs[1].valueBig < K.EXTERNAL_CARRIER_SATS) {
            throw new Error("Security Halt: Output #1 does not pay your destination bc1p address.");
        }

        for (let vo = 2; vo < parsed.outputs.length; vo++) {
            const outSpk = parsed.outputs[vo].spkHex;
            if (outSpk !== vaultSpkHex && outSpk !== userSpkHex) {
                throw new Error(`Security Halt: Unexpected third-party output #${vo} in prepared withdrawal.`);
            }
        }

        const vaultPrevouts = await fetchWithdrawalVaultPrevouts(
            parsed.inputs.slice(0, vCount),
            cleanVault,
            vaultSpkHex
        );
        const totalVaultNahIn = vaultPrevouts.reduce((s, v) => s + v.nahBig, 0n);
        if (totalVaultNahIn < wantNah) {
            throw new Error("Security Halt: Station Vault inputs do not hold enough nah to cover your withdrawal.");
        }

        const rs = verifyNahConservationOnOutputs(parsed.outputs, totalVaultNahIn, vaultSpkHex);
        if ((rs.alloc.get(1) || 0n) !== wantNah) {
            throw new Error(`Security Halt: Runestone allocates ${K.formatNahInt(rs.alloc.get(1) || 0n)} to destination, expected ${K.formatNahInt(wantNah)}.`);
        }
        for (const [vo, amt] of rs.alloc.entries()) {
            if (vo !== 1 && amt > 0n && parsed.outputs[vo].spkHex !== vaultSpkHex) {
                throw new Error("Security Halt: Runestone change targets a non-Vault output.");
            }
        }

        const totalVaultSatsIn = vaultPrevouts.reduce((s, v) => s + v.valueBig, 0n);
        const totalUserSatsIn = feeCoins.reduce((s, c) => s + c.sats, 0n);
        const totalInSats = totalVaultSatsIn + totalUserSatsIn;
        const totalOutSats = parsed.outputs.reduce((s, o) => s + o.valueBig, 0n);
        if (totalInSats <= totalOutSats) {
            throw new Error("Security Halt: Prepared withdrawal outputs exceed input sats.");
        }
        const actualMinerFeeBig = totalInSats - totalOutSats;
        if (actualMinerFeeBig > K.MAX_SAFE_MINER_FEE_SATS) {
            throw new Error(`Security Halt: Withdrawal miner fee (${actualMinerFeeBig} sats) exceeds 50,000-sat safety cap.`);
        }

        let userChangeOutSats = 0n;
        for (let vo = 2; vo < parsed.outputs.length; vo++) {
            if (parsed.outputs[vo].spkHex === userSpkHex && (rs.alloc.get(vo) || 0n) === 0n) {
                userChangeOutSats += parsed.outputs[vo].valueBig;
            }
        }
        const userNetSatsSpent = totalUserSatsIn - userChangeOutSats;
        const expStFeeBig = BigInt(Math.max(0, Math.floor(Number(expectedStationFeeSats) || 0)));
        const expMinerBig = BigInt(Math.max(K.MIN_WITHDRAW_FEE_SATS, Math.floor(Number(expectedMinerFeeSats) || 0)));
        const maxAllowedUserSpend = K.EXTERNAL_CARRIER_SATS + expStFeeBig + expMinerBig + (K.EXTERNAL_CARRIER_SATS - 1n);

        if (userNetSatsSpent > maxAllowedUserSpend || actualMinerFeeBig > (expMinerBig + K.EXTERNAL_CARRIER_SATS - 1n)) {
            throw new Error("Security Halt: Prepared withdrawal deducts more sats from your fee coins than quoted.");
        }
        const repUserPaid = K.parseNonNegBigInt(prepResp.user_paid_fee_sats, K.MAX_SAFE_MINER_FEE_SATS);
        if (repUserPaid !== null && userNetSatsSpent !== (K.EXTERNAL_CARRIER_SATS + expStFeeBig + repUserPaid)) {
            throw new Error("Security Halt: Prepared withdrawal user fee breakdown mismatch.");
        }

        const fullInputs = [
            ...vaultPrevouts.map(v => ({
                txid: v.txid,
                vout: v.vout,
                valueBig: v.valueBig,
                spkBytes: vaultSpk,
                sequence: v.sequence
            })),
            ...feeCoins.map((c, idx) => ({
                txid: c.txid,
                vout: c.vout,
                valueBig: c.sats,
                spkBytes: userSpk,
                sequence: userInputsSlice[idx].sequence
            }))
        ];

        const allDigests = await computeTaprootKeypathSighashes(
            parsed.version,
            fullInputs,
            parsed.outputs,
            parsed.locktime,
            0x00
        );
        const userDigests = [];
        for (let i = 0; i < uCount; i++) {
            const localHex = K.bytesToHex(allDigests[vCount + i]);
            const srvHex = String(shUserList[i] || "").trim().toLowerCase();
            if (localHex !== srvHex) {
                throw new Error("Security Halt: Server sighash does not match locally verified Bitcoin TapSighash!");
            }
            userDigests.push(allDigests[vCount + i]);
        }

        const userSigs = await K.signTaprootDigestsBatch(userDigests, cleanUser);
        return {
            withdrawal_id: wid,
            txid: prepTxid,
            user_sat_sigs_hex: userSigs.map(s => K.bytesToHex(s)),
            spent_user_outpoints: feeCoins.map(c => c.outpoint)
        };
    }

    // --- 6. KEYLESS COUNTER POS L1 MEMPOOL & 1-CONF PAYMENT DETECTOR ---
    async function snapshotColdAddressBaseline(coldAddress) {
        const K = keys();
        const cleanCold = String(coldAddress || "").trim().toLowerCase();
        const [mpTxs, nahData] = await Promise.all([
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanCold)}/txs`, {}, 8500),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanCold)}`, {}, 8500).catch(() => null)
        ]);
        if (!Array.isArray(mpTxs)) {
            throw new Error("Could not snapshot Bitcoin mempool baseline for Cold Wallet address.");
        }
        const seenTxids = new Set();
        for (const tx of mpTxs) {
            if (tx && K.isHexStr(tx.txid, 64)) seenTxids.add(tx.txid.toLowerCase());
        }
        if (nahData && Array.isArray(nahData.history)) {
            for (const h of nahData.history) {
                if (h && K.isHexStr(h.txid, 64)) seenTxids.add(h.txid.toLowerCase());
            }
        }
        return {
            coldAddress: cleanCold,
            seenTxids,
            snapshotUnixMs: Date.now()
        };
    }

    async function computeVerifiedTxNahToSpk(txid, targetSpkHex, effNahTip) {
        const K = keys();
        const parsed = await fetchParsedMempoolTx(txid);
        if (!parsed) return 0n;

        const rsOpen = allocateRunestoneNahOutputs(parsed.outputs, null);
        if (rsOpen.status === "CENOTAPH") return 0n;

        let targetPossible = false;
        let targetUsesOpen = false;
        for (let vo = 0; vo < parsed.outputs.length; vo++) {
            if (parsed.outputs[vo].spkHex === targetSpkHex) {
                if ((rsOpen.alloc.get(vo) || 0n) > 0n) targetPossible = true;
                if (rsOpen.openVouts.has(vo)) {
                    targetPossible = true;
                    targetUsesOpen = true;
                }
            }
        }
        if (!targetPossible) return 0n;

        const memo = new Map();
        let totalIn = 0n;
        let allExact = true;
        for (const inp of parsed.inputs) {
            const anc = await traceOutpointNah(inp.txid, inp.vout, effNahTip, {
                depthLeft: K.MAX_VAULT_MEMPOOL_DEPTH,
                memo
            });
            totalIn += anc.nahBig;
            if (!anc.ok) allExact = false;
        }
        if (totalIn <= 0n || (targetUsesOpen && !allExact)) return 0n;

        const rs = allocateRunestoneNahOutputs(parsed.outputs, totalIn);
        if (rs.status === "CENOTAPH") return 0n;

        let paidBig = 0n;
        for (const [vo, amt] of rs.alloc.entries()) {
            if (amt > 0n && parsed.outputs[vo].spkHex === targetSpkHex) {
                paidBig += amt;
            }
        }
        return paidBig;
    }

    async function detectColdAddressMempoolNah({
        coldAddress,
        vaultAddress = "",
        exactAmountNah = 0n,
        minAmountNah = 1n,
        baseline = null,
        watchedMempoolTxids = new Set(),
        paidTxids = new Set(),
        verifiedVaultExitAmounts = []
    }) {
        const K = keys();
        try {
            const cleanCold = String(coldAddress || "").trim().toLowerCase();
            const cleanVault = String(vaultAddress || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(cleanCold)) return null;

            const coldSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanCold));
            const exactBig = K.parseNonNegBigInt(exactAmountNah, K.MAX_NAH_SUPPLY) ?? 0n;
            const minBig = K.parseNonNegBigInt(minAmountNah, K.MAX_NAH_SUPPLY) ?? 1n;
            const baseSeen = (baseline && baseline.seenTxids instanceof Set) ? baseline.seenTxids : new Set();
            const allowedVaultAmts = new Set((verifiedVaultExitAmounts || []).map(x => String(x)));

            const amtMatches = (amtBig) => (exactBig > 0n ? amtBig === exactBig : amtBig >= minBig);
            const allowedFromSender = (senderAddr, amtBig) => {
                const s = String(senderAddr || "").trim().toLowerCase();
                if (!cleanVault || s !== cleanVault) return true;
                return allowedVaultAmts.has(amtBig.toString());
            };

            const [tips, mpTxs, nahData] = await Promise.all([
                getVerifiedDualTips(0, false),
                K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanCold)}/txs`, {}, 8000),
                K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanCold)}`, {}, 8000).catch(() => null)
            ]);

            // Path 1: Confirmed nah-core history (requires explicit non-empty counterparty so multi-input Vault Cold Sweeps fall through to Path 2's vin check)
            if (nahData && Array.isArray(nahData.history)) {
                for (const h of nahData.history.slice(0, 12)) {
                    if (!h || String(h.type || "").toUpperCase() !== "RECEIVED") continue;
                    const txid = String(h.txid || "").trim().toLowerCase();
                    if (!K.isHexStr(txid, 64) || paidTxids.has(txid)) continue;
                    const isNew = !baseSeen.has(txid) || watchedMempoolTxids.has(txid);
                    if (!isNew) continue;

                    const isConf = h.confirmed !== false && Number(h.height) >= 946855;
                    if (!isConf) continue;

                    const cp = String(h.counterparty || "").trim().toLowerCase();
                    if (!cp || cp === cleanCold) continue;

                    const amtBig = K.parseNonNegBigInt(h.amount, K.MAX_NAH_SUPPLY) ?? 0n;
                    if (!amtMatches(amtBig) || !allowedFromSender(cp, amtBig)) continue;

                    return {
                        txid,
                        amountNahBig: amtBig,
                        confirmed: true,
                        blockHeight: Number(h.height) || 0,
                        counterparty: cp
                    };
                }
            }

            // Path 2: Live Bitcoin mempool & 1-conf transactions (prioritize confirming watched mempool txs first)
            if (!Array.isArray(mpTxs)) return null;
            const candidates = mpTxs.slice(0, 12).filter((tx) => {
                if (!tx || !K.isHexStr(tx.txid, 64)) return false;
                const tid = tx.txid.toLowerCase();
                if (paidTxids.has(tid)) return false;
                return watchedMempoolTxids.has(tid) || !baseSeen.has(tid);
            });
            candidates.sort((a, b) => {
                const aConf = Boolean(a.status && a.status.confirmed) ? 1 : 0;
                const bConf = Boolean(b.status && b.status.confirmed) ? 1 : 0;
                return bConf - aConf;
            });

            for (const tx of candidates.slice(0, 5)) {
                const tid = tx.txid.toLowerCase();
                let fromVault = false;
                let counterparty = "";

                for (const vin of (tx.vin || [])) {
                    const prevAddr = String(vin && vin.prevout && vin.prevout.scriptpubkey_address || "").trim().toLowerCase();
                    if (!prevAddr) continue;
                    if (cleanVault && prevAddr === cleanVault) fromVault = true;
                    if (!counterparty && prevAddr !== cleanCold) counterparty = prevAddr;
                }
                if (fromVault) counterparty = cleanVault;

                const paidNahBig = await computeVerifiedTxNahToSpk(tid, coldSpkHex, tips.nahTip);
                if (!amtMatches(paidNahBig) || !allowedFromSender(counterparty, paidNahBig)) {
                    continue;
                }
                const confirmed = Boolean(tx.status && tx.status.confirmed);
                const blockHeight = confirmed ? Number(tx.status.block_height || 0) : 0;

                return {
                    txid: tid,
                    amountNahBig: paidNahBig,
                    confirmed,
                    blockHeight,
                    counterparty
                };
            }
            return null;
        } catch (e) {
            return null;
        }
    }

    // --- 7. LAYER 1B SELF-TEST HOOK ---
    let coreSelfTestPassed = false;

    async function runCoreSelfTest() {
        if (coreSelfTestPassed) return true;
        const K = keys();
        const dummySpk = K.hexToBytes("5120" + "22".repeat(32));
        const rsSpk = encodeNahRunestoneSpk(
            [{ amount: 250000n, outputIndex: 1 }, { amount: 750000n, outputIndex: 2 }],
            4,
            2
        );
        const outs = [
            { valueBig: 0n, spkBytes: rsSpk, spkHex: K.bytesToHex(rsSpk) },
            { valueBig: 330n, spkBytes: dummySpk, spkHex: K.bytesToHex(dummySpk) },
            { valueBig: 546n, spkBytes: dummySpk, spkHex: K.bytesToHex(dummySpk) },
            { valueBig: 1200n, spkBytes: dummySpk, spkHex: K.bytesToHex(dummySpk) }
        ];
        const openDec = allocateRunestoneNahOutputs(outs, null);
        if (openDec.status !== "OK" || openDec.openVouts.has(1) || openDec.openVouts.has(3) || !openDec.openVouts.has(2)) {
            throw new Error("Runestone Tag 22 pointer open-vout self-test failed");
        }
        const cons = verifyNahConservationOnOutputs(outs, 1000000n, K.bytesToHex(dummySpk));
        if (cons.alloc.get(1) !== 250000n || cons.alloc.get(2) !== 750000n) {
            throw new Error("Runestone conservation self-test failed");
        }
        const badCeno = allocateRunestoneNahOutputs([
            { valueBig: 0n, spkBytes: K.hexToBytes("6a5d020208"), spkHex: "6a5d020208" },
            { valueBig: 546n, spkBytes: dummySpk, spkHex: K.bytesToHex(dummySpk) }
        ], 1000n);
        if (badCeno.status !== "CENOTAPH") {
            throw new Error("Runestone Cenotaph rejection self-test failed");
        }
        await getEmptyPorSubtreeHashes();
        coreSelfTestPassed = true;
        return true;
    }

    if (window.NahPayKeys && typeof window.NahPayKeys.registerCoreSelfTestHook === "function") {
        window.NahPayKeys.registerCoreSelfTestHook(runCoreSelfTest);
    }

    const K = keys();
    const coreApi = {
        ...K,
        verifyPaymentReceipt,
        verifyPorRootEnvelope,
        verifyPorSeqCoherence,
        verifyPorMerkleSumProof,
        buildSignedStationAuth,
        verifyIndependentVaultL1Nah,
        fetchCrossVerifiedL1Coins,
        planPocketDepositTx,
        buildSignedPocketDepositTx,
        selectFeeCoinsForWithdrawal,
        verifyAndSignPreparedWithdrawal,
        snapshotColdAddressBaseline,
        detectColdAddressMempoolNah,
        runCoreSelfTest
    };

    Object.freeze(coreApi);
    window.NahPayCore = coreApi;
})();
