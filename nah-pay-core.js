// ============================================================================
// NAH-PAY-CORE.JS (v3.8): LAYER 1B POR TREE, TIMECHAIN QUORUM & TX ENGINE
// Design Philosophy: Verify On-Chain • 0-Burn Runestone Gate • Strict 1-Way DAG
// Load Order: nah-pay-keys.js (1A) -> nah-pay-core.js (1B) -> pocket (2) -> app (3)
// ============================================================================

(function () {
    "use strict";

    const K = window.NahPayKeys;
    if (!K) {
        throw new Error("Core key module (nah-pay-keys.js) must load before nah-pay-core.js.");
    }

    // --- 1. PROTOCOL DOMAIN TAGS & CONSENSUS LIMITS (PARITY WITH nah_back v8.0) ---
    const POR_LEAF_HASH_TAG = "nah/por_leaf/v8";
    const POR_NODE_HASH_TAG = "nah/por_node/v8";
    const POR_ROOT_DOMAIN_TAG = "nah/por_root/v8";
    const VAULT_BIND_DOMAIN_TAG = "nah/vault_bind/v8";
    const STATION_AUTH_DOMAIN_TAG = "nah/station_auth/v8";
    const PAYMENT_RECEIPT_DOMAIN_TAG = "nah/payment_receipt/v8";

    const POR_MAX_PAST_SEC = 900;
    const POR_MAX_FUTURE_SEC = 120;
    const POR_INFLIGHT_SEQ_TOLERANCE = 128;
    const POR_MAX_ENDPOINT_SEQ_SPREAD = 256;
    const MAX_EPOCH_INT = 10000000000n;

    const MAX_OP_RETURN_RELAY_BYTES = 83;
    const MAX_USER_WITHDRAW_FEE_INPUTS = 4;
    const MAX_VAULT_INPUTS_PER_WITHDRAW = 12;
    const MAX_TIP_QUORUM_DELTA_BLOCKS = 6;
    const MAX_DIRECT_CHAIN_TX_FETCHES = 12;
    const TIP_CACHE_TTL_MS = 10000;

    // Tab-lifetime public Station PoR caches (survive wallet lock/unlock cycles to catch rollbacks & split-views)
    const SESSION_POR_ROOTS = new Map();
    const SESSION_POR_SEQ_WATERMARK = new Map();
    const RAW_TX_PARSE_CACHE = new Map();

    let cachedBtcTip = { height: 0, ts: 0 };
    let cachedNahStatusTip = { height: 0, ts: 0 };

    function lruSet(map, key, val, maxEntries) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        while (map.size > maxEntries) {
            map.delete(map.keys().next().value);
        }
        return val;
    }

    function formatProtocolTranscript(action, ...parts) {
        return `nah_${action}_${K.PROTOCOL_TAG_V}|${parts.map(p => String(p)).join("|")}`;
    }

    async function taggedProtocolDigest(domainTag, action, ...parts) {
        return await K.taggedHash(domainTag, K.utf8Bytes(formatProtocolTranscript(action, ...parts)));
    }

    // --- 2. STATION AUTHENTICATION & SIGNED RECEIPT VERIFICATION ---
    async function buildSignedStationAuth({
        stationPubkeyHex,
        action,
        parts = [],
        serverTimeOffsetSec = 0,
        expectedAddress = ""
    }) {
        const stPk32 = K.hexToBytes(stationPubkeyHex, 32);
        const ts = Math.floor(Date.now() / 1000) + Math.round(Number(serverTimeOffsetSec) || 0);
        const transcript = formatProtocolTranscript(action, ...parts, ts);
        const digest = await K.taggedHash(
            STATION_AUTH_DOMAIN_TAG,
            stPk32,
            new Uint8Array([0x7c]),
            K.utf8Bytes(transcript)
        );
        const [sig64] = await K.signTaprootDigestsBatch([digest], expectedAddress);
        return {
            timestamp: ts,
            auth_sig_hex: K.bytesToHex(sig64)
        };
    }

    async function verifyPaymentReceipt(receiptObj, stationPubkeyHex) {
        try {
            if (!receiptObj || typeof receiptObj !== "object") return false;
            const effPkHex = String(stationPubkeyHex || receiptObj.station_pubkey_hex || "").trim().toLowerCase();
            if (!K.isHexStr(effPkHex, 64)) return false;
            if (
                receiptObj.station_pubkey_hex &&
                String(receiptObj.station_pubkey_hex).trim().toLowerCase() !== effPkHex
            ) {
                return false;
            }
            const stPk32 = K.hexToBytes(effPkHex, 32);
            if (!K.isHexStr(receiptObj.transfer_id, 32) || !K.isHexStr(receiptObj.receipt_sig_hex, 128)) {
                return false;
            }
            const tid = receiptObj.transfer_id.trim().toLowerCase();
            const sender = String(receiptObj.sender_address || "").trim().toLowerCase();
            const recipient = String(receiptObj.recipient_address || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(sender) || !K.isValidP2trAddress(recipient)) return false;

            const amtBig = K.parseNonNegBigInt(receiptObj.amount_nah, K.MAX_NAH_SUPPLY);
            const feeBig = K.parseNonNegBigInt(receiptObj.operator_fee_nah ?? 0, K.MAX_NAH_SUPPLY);
            const stSatsBig = K.parseNonNegBigInt(receiptObj.station_fee_sats ?? 0, 500000n);
            const tsBig = K.parseNonNegBigInt(receiptObj.created_at, MAX_EPOCH_INT);
            const rail = String(receiptObj.rail || "").trim().toUpperCase();
            if (amtBig === null || feeBig === null || stSatsBig === null || tsBig === null || tsBig < 1n || !rail) {
                return false;
            }

            const digest = await taggedProtocolDigest(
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
            const sig64 = K.hexToBytes(receiptObj.receipt_sig_hex, 64);
            return await K.verifySchnorrBip340(digest, stPk32, sig64);
        } catch (e) {
            return false;
        }
    }

    // --- 3. 256-BIT SPARSE MERKLE-SUM POR TREE & SPLIT-VIEW EQUIVOCATION GUARD ---
    let EMPTY_SUBTREE_PROMISE = null;
    let EMPTY_SUBTREE_HASHES = null;

    async function porNodeHash(depth, leftHash32, leftSumBig, rightHash32, rightSumBig) {
        return await K.taggedHash(
            POR_NODE_HASH_TAG,
            new Uint8Array([depth & 0xff]),
            leftHash32,
            K.writeU64BE(leftSumBig),
            rightHash32,
            K.writeU64BE(rightSumBig)
        );
    }

    async function porLeafHash(key32, liabilityBig, blind32) {
        return await K.taggedHash(
            POR_LEAF_HASH_TAG,
            K.utf8Bytes("LEAF|"),
            key32,
            K.writeU64BE(liabilityBig),
            blind32
        );
    }

    async function getEmptySubtreeHashes() {
        if (EMPTY_SUBTREE_HASHES) return EMPTY_SUBTREE_HASHES;
        if (EMPTY_SUBTREE_PROMISE) return await EMPTY_SUBTREE_PROMISE;
        EMPTY_SUBTREE_PROMISE = (async () => {
            const arr = new Array(257);
            arr[256] = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes("EMPTY"));
            for (let d = 255; d >= 0; d--) {
                arr[d] = await porNodeHash(d, arr[d + 1], 0n, arr[d + 1], 0n);
            }
            EMPTY_SUBTREE_HASHES = arr;
            return arr;
        })();
        try {
            return await EMPTY_SUBTREE_PROMISE;
        } finally {
            EMPTY_SUBTREE_PROMISE = null;
        }
    }

    function keyBitAtDepth(key32, depth) {
        return (key32[depth >> 3] >>> (7 - (depth & 7))) & 1;
    }

    async function combinePorPair(depth, key32, ownH32, ownSumBig, sibH32, sibSumBig) {
        if (keyBitAtDepth(key32, depth) === 1) {
            return await porNodeHash(depth, sibH32, sibSumBig, ownH32, ownSumBig);
        }
        return await porNodeHash(depth, ownH32, ownSumBig, sibH32, sibSumBig);
    }

    async function foldPorEmptyRange(hash32, sumBig, key32, fromDepth, toDepth, emptyHashes) {
        let curH = hash32;
        for (let d = fromDepth - 1; d >= toDepth; d--) {
            curH = await combinePorPair(d, key32, curH, sumBig, emptyHashes[d + 1], 0n);
        }
        return curH;
    }

    async function computePorEmptyRootHex(cleanVaultAddr, rootTsBig) {
        const digest = await K.taggedHash(
            POR_ROOT_DOMAIN_TAG,
            K.utf8Bytes(`${K.PROTOCOL_TAG_V}|EMPTY|${cleanVaultAddr}|${rootTsBig.toString()}`)
        );
        return K.bytesToHex(digest);
    }

    async function verifyPorRootEnvelope(porObj, stationPubkeyHex, vaultAddress, stationPublicUrl = "") {
        try {
            if (!porObj || typeof porObj !== "object") {
                return { ok: false, equivocation: false, reason: "Station reserve proof is missing." };
            }
            const cleanPkHex = String(stationPubkeyHex || "").trim().toLowerCase();
            const cleanVault = String(vaultAddress || porObj.vault_address || "").trim().toLowerCase();
            if (!K.isHexStr(cleanPkHex, 64) || !K.isValidP2trAddress(cleanVault)) {
                return { ok: false, equivocation: false, reason: "Invalid Station key or Vault address." };
            }
            if (porObj.vault_address && String(porObj.vault_address).trim().toLowerCase() !== cleanVault) {
                return { ok: false, equivocation: false, reason: "Reserve proof Vault address mismatch." };
            }
            if (porObj.station_pubkey_hex && String(porObj.station_pubkey_hex).trim().toLowerCase() !== cleanPkHex) {
                return { ok: false, equivocation: false, reason: "Reserve proof Station public key mismatch." };
            }
            if (!K.isHexStr(porObj.por_root_hex, 64) || !K.isHexStr(porObj.por_sig_hex, 128)) {
                return { ok: false, equivocation: false, reason: "Malformed reserve proof root or signature." };
            }
            if (!K.isHexStr(porObj.vault_bind_sig_hex, 128)) {
                return { ok: false, equivocation: false, reason: "Reserve proof is missing Bitcoin Vault ownership signature." };
            }

            const rootHex = porObj.por_root_hex.trim().toLowerCase();
            const seqBig = K.parseNonNegBigInt(porObj.por_seq ?? 1, MAX_EPOCH_INT);
            const totLiabBig = K.parseNonNegBigInt(porObj.por_total_liabilities_nah, K.MAX_NAH_SUPPLY);
            const leafCntBig = K.parseNonNegBigInt(porObj.por_leaf_count, 50000000n);
            const rootTsBig = K.parseNonNegBigInt(porObj.por_root_ts, MAX_EPOCH_INT);
            if (seqBig === null || seqBig < 1n || totLiabBig === null || leafCntBig === null || rootTsBig === null || rootTsBig < 1n) {
                return { ok: false, equivocation: false, reason: "Invalid reserve proof counters." };
            }

            const nowSec = Math.floor(Date.now() / 1000);
            const rootTs = Number(rootTsBig);
            if (rootTs < (nowSec - POR_MAX_PAST_SEC) || rootTs > (nowSec + POR_MAX_FUTURE_SEC)) {
                return { ok: false, equivocation: false, reason: "Reserve proof timestamp is out of date — check your device clock and tap ↻ SYNC." };
            }

            const leafCount = Number(leafCntBig);
            if (leafCount === 0) {
                const expEmptyHex = await computePorEmptyRootHex(cleanVault, rootTsBig);
                if (totLiabBig !== 0n || rootHex !== expEmptyHex) {
                    return { ok: false, equivocation: false, reason: "Empty Station reserve proof check failed." };
                }
            } else if (totLiabBig < leafCntBig) {
                return { ok: false, equivocation: false, reason: "Reserve proof total is below active Pocket count." };
            }

            const stPk32 = K.hexToBytes(cleanPkHex, 32);
            const rootDigest = await taggedProtocolDigest(
                POR_ROOT_DOMAIN_TAG,
                "por_root",
                cleanVault,
                rootHex,
                totLiabBig.toString(),
                leafCount.toString(),
                rootTsBig.toString()
            );
            const rootSigOk = await K.verifySchnorrBip340(rootDigest, stPk32, K.hexToBytes(porObj.por_sig_hex, 64));
            if (!rootSigOk) {
                return { ok: false, equivocation: false, reason: "Station reserve proof signature is invalid." };
            }

            const normUrl = K.normalizeOptionalStationUrl(stationPublicUrl, true);
            const vaultPk32 = K.decodeP2trAddress(cleanVault);
            const bindDigest = await taggedProtocolDigest(
                VAULT_BIND_DOMAIN_TAG,
                "vault_bind",
                normUrl,
                cleanPkHex,
                cleanVault,
                rootHex,
                rootTsBig.toString()
            );
            const bindSigOk = vaultPk32
                ? await K.verifySchnorrBip340(bindDigest, vaultPk32, K.hexToBytes(porObj.vault_bind_sig_hex, 64))
                : false;
            if (!bindSigOk) {
                return { ok: false, equivocation: false, reason: "Station could not prove ownership of the Bitcoin Vault address." };
            }

            const porSeq = Number(seqBig);
            const eqKey = `${normUrl}|${cleanPkHex}|${cleanVault}|${porSeq}`;
            const prev = SESSION_POR_ROOTS.get(eqKey);
            if (prev) {
                const bothEmpty = prev.leafCount === 0 && leafCount === 0;
                const rootConflict = !bothEmpty && prev.porRootHex !== rootHex;
                if (
                    prev.leafCount !== leafCount ||
                    prev.totalLiabilitiesNah !== totLiabBig ||
                    rootConflict
                ) {
                    return {
                        ok: false,
                        equivocation: true,
                        reason: `Split-view reserve equivocation detected at sequence #${porSeq}!`
                    };
                }
            } else {
                lruSet(SESSION_POR_ROOTS, eqKey, {
                    porRootHex: rootHex,
                    totalLiabilitiesNah: totLiabBig,
                    leafCount
                }, 128);
            }

            return {
                ok: true,
                equivocation: false,
                porSeq,
                porRootHex: rootHex,
                totalLiabilitiesNah: totLiabBig,
                leafCount,
                rootTs,
                reason: "Verified"
            };
        } catch (err) {
            return { ok: false, equivocation: false, reason: (err && err.message) || "Reserve proof check failed." };
        }
    }

    async function verifyPorMerkleSumProof(
        proofObj,
        address,
        stationPubkeyHex,
        vaultAddress,
        expectedLiabilityBig = null,
        stationPublicUrl = ""
    ) {
        try {
            const cleanAddr = String(address || "").trim().toLowerCase();
            if (!K.isValidP2trAddress(cleanAddr)) {
                return { ok: false, equivocation: false, reason: "Invalid wallet bc1p address." };
            }
            const rootRes = await verifyPorRootEnvelope(proofObj, stationPubkeyHex, vaultAddress, stationPublicUrl);
            if (!rootRes.ok) return rootRes;

            if (proofObj.address && String(proofObj.address).trim().toLowerCase() !== cleanAddr) {
                return { ok: false, equivocation: false, reason: "Reserve proof address mismatch." };
            }

            const liabBig = K.parseNonNegBigInt(proofObj.liability_nah, K.MAX_NAH_SUPPLY);
            if (liabBig === null) {
                return { ok: false, equivocation: false, reason: "Invalid Pocket balance in reserve proof." };
            }
            if (expectedLiabilityBig !== null && liabBig !== BigInt(expectedLiabilityBig)) {
                return { ok: false, equivocation: false, reason: "Reserve proof leaf balance does not match reported Pocket balance." };
            }

            const steps = proofObj.steps;
            if (!Array.isArray(steps) || steps.length > 256) {
                return { ok: false, equivocation: false, reason: "Invalid Merkle steps in reserve proof." };
            }

            const key32 = await K.taggedHash(POR_LEAF_HASH_TAG, K.utf8Bytes(`KEY|${cleanAddr}`));
            if (proofObj.leaf_key_hex && proofObj.leaf_key_hex.trim().toLowerCase() !== K.bytesToHex(key32)) {
                return { ok: false, equivocation: false, reason: "Reserve proof leaf key mismatch." };
            }

            const { leafCount, totalLiabilitiesNah, porRootHex } = rootRes;
            if (leafCount === 0) {
                if (liabBig !== 0n || steps.length !== 0 || proofObj.leaf_blind_hex) {
                    return { ok: false, equivocation: false, reason: "Invalid non-empty leaf inside empty reserve tree." };
                }
                return { ...rootRes, liabilityNah: 0n };
            }
            if (liabBig > totalLiabilitiesNah) {
                return { ok: false, equivocation: false, reason: "Pocket leaf exceeds total Station liabilities." };
            }
            if (leafCount === 1) {
                if ((liabBig > 0n && (steps.length !== 0 || liabBig !== totalLiabilitiesNah)) || (liabBig === 0n && steps.length !== 1)) {
                    return { ok: false, equivocation: false, reason: "Single-leaf Merkle proof structure is invalid." };
                }
            } else if (liabBig > 0n && steps.length === 0) {
                return { ok: false, equivocation: false, reason: "Missing Merkle branch steps for non-zero Pocket." };
            }

            const emptyHashes = await getEmptySubtreeHashes();
            let curH;
            let curS;
            if (liabBig > 0n) {
                if (!K.isHexStr(proofObj.leaf_blind_hex, 64)) {
                    return { ok: false, equivocation: false, reason: "Missing privacy blinding factor on Pocket leaf." };
                }
                curH = await porLeafHash(key32, liabBig, K.hexToBytes(proofObj.leaf_blind_hex, 32));
                curS = liabBig;
            } else {
                if (proofObj.leaf_blind_hex) {
                    return { ok: false, equivocation: false, reason: "Unexpected blinding factor on zero-balance leaf." };
                }
                curH = emptyHashes[256];
                curS = 0n;
            }

            let curDepth = 256;
            for (const st of steps) {
                if (!st || typeof st !== "object") {
                    return { ok: false, equivocation: false, reason: "Malformed Merkle proof step." };
                }
                const dBig = K.parseNonNegBigInt(st.depth, 255n);
                const sibSumBig = K.parseNonNegBigInt(st.sibling_sum_nah, K.MAX_NAH_SUPPLY);
                if (dBig === null || Number(dBig) >= curDepth || sibSumBig === null || sibSumBig < 1n || !K.isHexStr(st.sibling_hash_hex, 64)) {
                    return { ok: false, equivocation: false, reason: "Invalid sibling branch in Merkle-Sum proof." };
                }
                const d = Number(dBig);
                const foldedOwnH = await foldPorEmptyRange(curH, curS, key32, curDepth, d + 1, emptyHashes);
                curH = await combinePorPair(d, key32, foldedOwnH, curS, K.hexToBytes(st.sibling_hash_hex, 32), sibSumBig);
                curS += sibSumBig;
                if (curS > K.MAX_NAH_SUPPLY) {
                    return { ok: false, equivocation: false, reason: "Merkle-Sum proof overflowed supply cap." };
                }
                curDepth = d;
            }

            const finalRootH = await foldPorEmptyRange(curH, curS, key32, curDepth, 0, emptyHashes);
            if (curS !== totalLiabilitiesNah || K.bytesToHex(finalRootH) !== porRootHex) {
                return { ok: false, equivocation: false, reason: "Merkle-Sum proof did not match signed Station reserve root." };
            }

            return { ...rootRes, liabilityNah: liabBig };
        } catch (err) {
            return { ok: false, equivocation: false, reason: (err && err.message) || "Merkle-Sum proof check failed." };
        }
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
        const normUrl = K.normalizeOptionalStationUrl(stationPublicUrl, true);
        const cleanPk = String(stationPubkeyHex || "").trim().toLowerCase();
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const wmKey = `${normUrl}|${cleanPk}|${cleanVault}`;
        const prev = SESSION_POR_SEQ_WATERMARK.get(wmKey) || {
            infoSeq: 0,
            infoRecordedAtMs: 0,
            stateSeq: 0,
            stateRecordedAtMs: 0
        };

        const hasInfo = Number.isInteger(infoPorSeq) && infoPorSeq > 0;
        const hasState = Number.isInteger(statePorSeq) && statePorSeq > 0;

        if (hasInfo && hasState && Math.abs(infoPorSeq - statePorSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
            return {
                ok: false,
                equivocation: false,
                reason: "Station /info and /state reserve proof sequences diverged unexpectedly."
            };
        }

        if (hasInfo) {
            const overlapped = requestStartedAtMs > 0 && prev.infoRecordedAtMs > 0 && requestStartedAtMs <= prev.infoRecordedAtMs;
            const tol = overlapped ? POR_INFLIGHT_SEQ_TOLERANCE : 0;
            if (prev.infoSeq > 0 && (infoPorSeq + tol) < prev.infoSeq) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: `Station /info reserve sequence rolled backward (#${infoPorSeq} vs #${prev.infoSeq}).`
                };
            }
            if (!hasState && prev.stateSeq > 0 && (prev.stateSeq - infoPorSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: "Station /info reserve sequence lagged far behind verified Pocket state."
                };
            }
        }

        if (hasState) {
            const effStart = stateRequestStartedAtMs || requestStartedAtMs;
            const overlapped = effStart > 0 && prev.stateRecordedAtMs > 0 && effStart <= prev.stateRecordedAtMs;
            const tol = overlapped ? POR_INFLIGHT_SEQ_TOLERANCE : 0;
            if (prev.stateSeq > 0 && (statePorSeq + tol) < prev.stateSeq) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: `Station Pocket reserve sequence rolled backward (#${statePorSeq} vs #${prev.stateSeq}).`
                };
            }
            if (!hasInfo && prev.infoSeq > 0 && (prev.infoSeq - statePorSeq) > POR_MAX_ENDPOINT_SEQ_SPREAD) {
                return {
                    ok: false,
                    equivocation: false,
                    reason: "Station Pocket proof sequence lagged far behind verified /info root."
                };
            }
        }

        const nowMs = Date.now();
        const nextEntry = { ...prev };
        if (hasInfo && infoPorSeq >= nextEntry.infoSeq) {
            nextEntry.infoSeq = infoPorSeq;
            nextEntry.infoRecordedAtMs = nowMs;
        }
        if (hasState && statePorSeq >= nextEntry.stateSeq) {
            nextEntry.stateSeq = statePorSeq;
            nextEntry.stateRecordedAtMs = nowMs;
        }
        lruSet(SESSION_POR_SEQ_WATERMARK, wmKey, nextEntry, 64);

        return { ok: true, equivocation: false, reason: "Verified" };
    }

    // --- 4. ORD RUNESTONE CODEC, SEGWIT V2 WIRE PARSER & BIP-341 TAPSIGHASH ---
    function encodeVarInt(n) {
        const v = Math.floor(Number(n));
        if (v < 0) throw new Error("Negative varint");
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
        if (offset >= buf.length) throw new Error("Unexpected end of transaction data");
        const b0 = buf[offset];
        if (b0 < 0xfd) return [b0, offset + 1];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (b0 === 0xfd) {
            if (offset + 3 > buf.length) throw new Error("Truncated 16-bit varint");
            const v = dv.getUint16(offset + 1, true);
            if (v < 0xfd) throw new Error("Non-canonical varint");
            return [v, offset + 3];
        }
        if (b0 === 0xfe) {
            if (offset + 5 > buf.length) throw new Error("Truncated 32-bit varint");
            const v = dv.getUint32(offset + 1, true);
            if (v < 0x10000) throw new Error("Non-canonical varint");
            return [v, offset + 5];
        }
        if (offset + 9 > buf.length) throw new Error("Truncated 64-bit varint");
        const lo = BigInt(dv.getUint32(offset + 1, true));
        const hi = BigInt(dv.getUint32(offset + 5, true));
        const vBig = (hi << 32n) | lo;
        if (vBig < 0x100000000n || vBig > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("Invalid 64-bit varint");
        }
        return [Number(vBig), offset + 9];
    }

    function encodeLeb128(numBig) {
        let v = BigInt(numBig);
        if (v < 0n) throw new Error("LEB128 cannot encode negative integer");
        const out = [];
        while (true) {
            let byte = Number(v & 0x7fn);
            v >>= 7n;
            if (v !== 0n) byte |= 0x80;
            out.push(byte);
            if (v === 0n) break;
        }
        return new Uint8Array(out);
    }

    function decodeLeb128U128List(payloadBytes) {
        const vals = [];
        let pos = 0;
        while (pos < payloadBytes.length) {
            let n = 0n;
            let shift = 0n;
            while (true) {
                if (pos >= payloadBytes.length || shift > 127n) return null;
                const b = payloadBytes[pos++];
                const chunk = BigInt(b & 0x7f) << shift;
                if ((n | chunk) > K.U128_MAX) return null;
                n |= chunk;
                if ((b & 0x80) === 0) {
                    vals.push(n);
                    break;
                }
                shift += 7n;
            }
        }
        return vals;
    }

    function extractRunestonePushdata(spkBytes) {
        if (!(spkBytes instanceof Uint8Array) || spkBytes.length < 2 || spkBytes[0] !== 0x6a || spkBytes[1] !== 0x5d) {
            return null;
        }
        const chunks = [];
        let pos = 2;
        while (pos < spkBytes.length) {
            const op = spkBytes[pos++];
            let dLen = 0;
            if (op <= 75) {
                dLen = op;
            } else if (op === 0x4c) {
                if (pos + 1 > spkBytes.length) return "CENOTAPH";
                dLen = spkBytes[pos++];
            } else if (op === 0x4d) {
                if (pos + 2 > spkBytes.length) return "CENOTAPH";
                dLen = spkBytes[pos] | (spkBytes[pos + 1] << 8);
                pos += 2;
            } else if (op === 0x4e) {
                if (pos + 4 > spkBytes.length) return "CENOTAPH";
                dLen = new DataView(spkBytes.buffer, spkBytes.byteOffset + pos, 4).getUint32(0, true);
                pos += 4;
            } else {
                return "CENOTAPH";
            }
            if (pos + dLen > spkBytes.length) return "CENOTAPH";
            chunks.push(spkBytes.subarray(pos, pos + dLen));
            pos += dLen;
        }
        return K.concatBytes(...chunks);
    }

    function encodeNahRunestoneSpk(edicts, numOutputs) {
        const totOuts = Math.floor(Number(numOutputs) || 0);
        if (totOuts < 2 || totOuts > 256) throw new Error("Invalid output count for Runestone");
        const active = [];
        for (const ed of (edicts || [])) {
            const amtBig = K.parseStrictNahAmount(ed.amount);
            const vo = Math.floor(Number(ed.vout ?? ed.outputIndex));
            if (!amtBig || !Number.isInteger(vo) || vo < 1 || vo >= totOuts) {
                throw new Error("Anti-Cenotaph Guard: invalid Runestone edict target or amount");
            }
            active.push({ amtBig, vo });
        }
        if (!active.length) throw new Error("Runestone requires at least one positive nah edict");

        const parts = [encodeLeb128(0n)];
        for (let i = 0; i < active.length; i++) {
            parts.push(
                encodeLeb128(i === 0 ? K.NAH_RUNE_BLOCK : 0n),
                encodeLeb128(i === 0 ? K.NAH_RUNE_TX : 0n),
                encodeLeb128(active[i].amtBig),
                encodeLeb128(BigInt(active[i].vo))
            );
        }
        const payload = K.concatBytes(...parts);
        const hdr = payload.length <= 75
            ? new Uint8Array([payload.length])
            : new Uint8Array([0x4c, payload.length]);
        const spk = K.concatBytes(new Uint8Array([0x6a, 0x5d]), hdr, payload);
        if (payload.length > 255 || spk.length > MAX_OP_RETURN_RELAY_BYTES) {
            throw new Error("Runestone exceeds standard 83-byte OP_RETURN relay limit");
        }
        return spk;
    }

    // 100% `ord` & `nah_back` v8.0 consensus-aligned Runestone allocator
    function decodeRunestoneNahOutputs(outputs, knownInputNahBig = null) {
        const outs = Array.isArray(outputs) ? outputs : [];
        const nonOpRet = [];
        let rsSpk = null;
        for (let i = 0; i < outs.length; i++) {
            const spk = outs[i].scriptPubKey instanceof Uint8Array
                ? outs[i].scriptPubKey
                : K.hexToBytes(outs[i].spkHex);
            if (!rsSpk && spk.length >= 2 && spk[0] === 0x6a && spk[1] === 0x5d) {
                rsSpk = spk;
            }
            if (spk.length === 0 || spk[0] !== 0x6a) {
                nonOpRet.push(i);
            }
        }
        const nonOpRetSet = new Set(nonOpRet);
        const firstNonOpRet = nonOpRet.length > 0 ? nonOpRet[0] : null;
        const known = knownInputNahBig !== null && knownInputNahBig !== undefined;
        let remNah = known ? (BigInt(knownInputNahBig) > 0n ? BigInt(knownInputNahBig) : 0n) : 0n;
        const alloc = new Map();
        const openVouts = new Set();

        const addAlloc = (voIdx, amtBig) => {
            if (amtBig > 0n) {
                alloc.set(voIdx, (alloc.get(voIdx) || 0n) + amtBig);
            }
        };

        if (!rsSpk) {
            if (firstNonOpRet !== null) {
                if (known) addAlloc(firstNonOpRet, remNah);
                else openVouts.add(firstNonOpRet);
            }
            return { status: "NONE", alloc, openVouts };
        }

        const pushdata = extractRunestonePushdata(rsSpk);
        if (pushdata === "CENOTAPH" || !pushdata) {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }
        const ints = decodeLeb128U128List(pushdata);
        if (!ints) {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

        const fields = new Map();
        let bodyStart = null;
        let i = 0;
        while (i < ints.length) {
            const tag = ints[i];
            if (tag === 0n) {
                bodyStart = i + 1;
                break;
            }
            if (i + 1 >= ints.length) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
            const keyStr = tag.toString();
            if (!fields.has(keyStr)) fields.set(keyStr, []);
            fields.get(keyStr).push(ints[i + 1]);
            i += 2;
        }

        const edictsFlat = bodyStart !== null ? ints.slice(bodyStart) : [];
        if ((edictsFlat.length % 4) !== 0) {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

        const takeTag = (tagBig, count = 1, validator = null) => {
            const key = tagBig.toString();
            const arr = fields.get(key);
            if (!arr || arr.length < count) return null;
            const vals = arr.slice(0, count);
            if (validator && !validator(vals)) return null;
            arr.splice(0, count);
            if (arr.length === 0) fields.delete(key);
            return vals;
        };

        const flagVals = takeTag(2n, 1);
        let flags = flagVals ? flagVals[0] : 0n;
        const etching = (flags & 1n) !== 0n;
        const terms = etching && ((flags & 2n) !== 0n);
        flags &= etching ? ~7n : ~1n;
        if (flags !== 0n) {
            return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
        }

        takeTag(4n, 1);
        const pmVals = takeTag(6n, 1);
        const capVals = takeTag(8n, 1);
        const amtVals = takeTag(10n, 1);
        for (const u64Tag of [12n, 14n, 16n, 18n]) {
            takeTag(u64Tag, 1, v => v[0] <= K.U64_MAX);
        }
        takeTag(20n, 2, v => v[0] <= K.U64_MAX && v[1] <= K.U32_MAX && !(v[0] === 0n && v[1] > 0n));
        const ptrVals = takeTag(22n, 1, v => v[0] < BigInt(outs.length));
        const pointerVo = ptrVals ? Number(ptrVals[0]) : null;

        if (etching) {
            const premine = pmVals ? pmVals[0] : 0n;
            const cap = (terms && capVals) ? capVals[0] : 0n;
            const mintAmt = (terms && amtVals) ? amtVals[0] : 0n;
            if (premine + (cap * mintAmt) > K.U128_MAX) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
        }

        for (const remTagStr of fields.keys()) {
            if ((BigInt(remTagStr) & 1n) === 0n) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
        }

        let curB = 0n;
        let curTx = 0n;
        let remOpen = true;
        const nOutsBig = BigInt(outs.length);

        for (let j = 0; j < edictsFlat.length; j += 4) {
            const bD = edictsFlat[j];
            const txD = edictsFlat[j + 1];
            const amt = edictsFlat[j + 2];
            const outVo = edictsFlat[j + 3];

            if (bD > K.U64_MAX || txD > K.U32_MAX || outVo > nOutsBig) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
            if (bD === 0n) {
                curTx += txD;
                if (curTx > K.U32_MAX) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            } else {
                curB += bD;
                if (curB > K.U64_MAX) return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
                curTx = txD;
            }
            if (curB === 0n && curTx > 0n) {
                return { status: "CENOTAPH", alloc: new Map(), openVouts: new Set() };
            }
            if (!(curB === K.NAH_RUNE_BLOCK && curTx === K.NAH_RUNE_TX) || (!known && !remOpen)) {
                continue;
            }

            if (outVo === nOutsBig) {
                if (!nonOpRet.length) continue;
                if (known) {
                    if (amt === 0n) {
                        const nDest = BigInt(nonOpRet.length);
                        const baseQ = remNah / nDest;
                        const remQ = Number(remNah % nDest);
                        for (let d = 0; d < nonOpRet.length; d++) {
                            const give = baseQ + (d < remQ ? 1n : 0n);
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
                const tvo = Number(outVo);
                const canCredit = nonOpRetSet.has(tvo);
                if (known) {
                    const give = amt === 0n ? remNah : (amt < remNah ? amt : remNah);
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

        return { status: "OK", alloc, openVouts };
    }

    function verifyNahConservationGate(outputs, expectedTotalNahBig, internalVaultSpkHex = "") {
        const expBig = K.parseStrictNahAmount(expectedTotalNahBig);
        if (!expBig) throw new Error("Expected positive nah conservation total");
        const res = decodeRunestoneNahOutputs(outputs, expBig);
        if (res.status === "CENOTAPH") {
            throw new Error("Anti-Cenotaph Firewall: malformed Runestone would burn nah!");
        }
        let sumOut = 0n;
        for (const v of res.alloc.values()) sumOut += v;
        if (sumOut !== expBig) {
            throw new Error("Runestone conservation mismatch: output nah total does not equal input nah total.");
        }
        const cleanVaultSpk = String(internalVaultSpkHex || "").trim().toLowerCase();
        const numsSpk = K.getDefaultNumsColdSpkHex();
        for (const [vo, amt] of res.alloc.entries()) {
            if (amt <= 0n) continue;
            const out = outputs[vo];
            const spkBytes = out.scriptPubKey instanceof Uint8Array ? out.scriptPubKey : K.hexToBytes(out.spkHex);
            const spkHex = K.bytesToHex(spkBytes);
            const satsBig = BigInt(out.value);
            if (spkBytes[0] === 0x6a || (numsSpk && spkHex === numsSpk)) {
                throw new Error("Anti-Burn Firewall: nah output targets an unspendable script.");
            }
            const minCarrier = (cleanVaultSpk && spkHex === cleanVaultSpk)
                ? K.INTERNAL_CARRIER_SATS
                : K.EXTERNAL_CARRIER_SATS;
            if (satsBig < minCarrier) {
                throw new Error(`nah output #${vo} carries ${satsBig} sats, below the ${minCarrier}-sat dust minimum.`);
            }
        }
        return res.alloc;
    }

    async function parseUnsignedOrSignedTxHex(rawHex, { allowUnsigned = false } = {}) {
        const buf = K.hexToBytes(rawHex);
        if (buf.length < 10) throw new Error("Truncated transaction");
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const version = dv.getInt32(0, true);
        let pos = 4;
        const hasWitness = (pos + 2 <= buf.length && buf[pos] === 0x00 && buf[pos + 1] === 0x01);
        if (hasWitness) pos += 2;
        else if (!allowUnsigned && buf[pos] === 0x00) throw new Error("Empty transaction inputs");

        const vinStart = pos;
        let inCnt;
        [inCnt, pos] = readVarInt(buf, pos);
        if (inCnt <= 0 || inCnt > 512) throw new Error("Invalid transaction input count");

        const inputs = [];
        const seenOps = new Set();
        for (let i = 0; i < inCnt; i++) {
            if (pos + 36 > buf.length) throw new Error("Truncated transaction input");
            const txidBytes = new Uint8Array(buf.subarray(pos, pos + 32)).reverse();
            const txid = K.bytesToHex(txidBytes);
            const vout = dv.getUint32(pos + 32, true);
            pos += 36;
            let sLen;
            [sLen, pos] = readVarInt(buf, pos);
            if (pos + sLen + 4 > buf.length) throw new Error("Truncated input scriptSig");
            const scriptSig = buf.subarray(pos, pos + sLen);
            const sequence = dv.getUint32(pos + sLen, true);
            pos += sLen + 4;
            const op = `${txid}:${vout}`;
            if (seenOps.has(op)) throw new Error("Duplicate transaction input outpoint");
            seenOps.add(op);
            inputs.push({ txid, vout, outpoint: op, sequence, hasScriptSig: scriptSig.length > 0 });
        }

        let outCnt;
        [outCnt, pos] = readVarInt(buf, pos);
        if (outCnt <= 0 || outCnt > 512) throw new Error("Invalid transaction output count");

        const outputs = [];
        let totalOutSats = 0n;
        for (let i = 0; i < outCnt; i++) {
            if (pos + 8 > buf.length) throw new Error("Truncated output value");
            const lo = BigInt(dv.getUint32(pos, true));
            const hi = BigInt(dv.getUint32(pos + 4, true));
            const value = (hi << 32n) | lo;
            pos += 8;
            let pkLen;
            [pkLen, pos] = readVarInt(buf, pos);
            if (pos + pkLen > buf.length) throw new Error("Truncated output scriptPubKey");
            const spk = new Uint8Array(buf.subarray(pos, pos + pkLen));
            pos += pkLen;
            totalOutSats += value;
            if (totalOutSats > K.MAX_SATS_SUPPLY) throw new Error("Transaction output exceeds 21M BTC cap");
            outputs.push({ value, scriptPubKey: spk, spkHex: K.bytesToHex(spk) });
        }
        const voutEnd = pos;

        const witnesses = [];
        if (hasWitness) {
            for (let i = 0; i < inCnt; i++) {
                let wCnt;
                [wCnt, pos] = readVarInt(buf, pos);
                const stack = [];
                for (let w = 0; w < wCnt; w++) {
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
            throw new Error("Trailing or missing bytes at end of transaction");
        }
        const locktime = dv.getUint32(pos, true);
        const baseBytes = hasWitness
            ? K.concatBytes(buf.subarray(0, 4), buf.subarray(vinStart, voutEnd), buf.subarray(pos, pos + 4))
            : buf;
        const txidHash = await K.sha256d(baseBytes);
        const txid = K.bytesToHex(new Uint8Array(txidHash).reverse());
        const vsize = Math.ceil((baseBytes.length * 3 + buf.length) / 4);

        return { version, hasWitness, inputs, outputs, witnesses, locktime, txid, vsize, totalOutSats };
    }

    async function computeTaprootKeypathSighashes({ version = 2, locktime = 0, inputs, outputs, hashType = 0x00 }) {
        if (hashType !== 0x00 && hashType !== 0x01) throw new Error("Unsupported Taproot sighash type");
        const verB = K.writeU32LE(version);
        const ltB = K.writeU32LE(locktime);
        const shaPrevouts = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.concatBytes(K.hexToBytes(inp.txid, 32).reverse(), K.writeU32LE(inp.vout)))
        ));
        const shaAmounts = await K.sha256(K.concatBytes(...inputs.map(inp => K.writeU64LE(inp.value))));
        const shaSpks = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.concatBytes(encodeVarInt(inp.scriptPubKey.length), inp.scriptPubKey))
        ));
        const shaSeqs = await K.sha256(K.concatBytes(
            ...inputs.map(inp => K.writeU32LE(inp.sequence ?? 0xfffffffd))
        ));
        const shaOutputs = await K.sha256(K.concatBytes(
            ...outputs.map(out => K.concatBytes(K.writeU64LE(out.value), encodeVarInt(out.scriptPubKey.length), out.scriptPubKey))
        ));

        const digests = [];
        for (let idx = 0; idx < inputs.length; idx++) {
            const preimage = K.concatBytes(
                new Uint8Array([0x00, hashType]),
                verB,
                ltB,
                shaPrevouts,
                shaAmounts,
                shaSpks,
                shaSeqs,
                shaOutputs,
                new Uint8Array([0x00]),
                K.writeU32LE(idx)
            );
            digests.push(await K.taggedHash("TapSighash", preimage));
        }
        return digests;
    }

    function estimateTaprootVsize(numInputs, outputsList) {
        const outsLen = outputsList.reduce(
            (acc, o) => acc + 8 + encodeVarInt(o.scriptPubKey.length).length + o.scriptPubKey.length,
            0
        );
        const baseLen = 4 + encodeVarInt(numInputs).length + (numInputs * 41) + encodeVarInt(outputsList.length).length + outsLen + 4;
        const witLen = baseLen + 2 + (numInputs * 66);
        return Math.ceil((baseLen * 3 + witLen) / 4);
    }

    async function serializeSignedTaprootTx({ version = 2, locktime = 0, inputs, outputs, schnorrSigs64 }) {
        if (inputs.length !== schnorrSigs64.length) throw new Error("Signature count mismatch");
        const serIns = inputs.map(inp => K.concatBytes(
            K.hexToBytes(inp.txid, 32).reverse(),
            K.writeU32LE(inp.vout),
            new Uint8Array([0x00]),
            K.writeU32LE(inp.sequence ?? 0xfffffffd)
        ));
        const serOuts = outputs.map(out => K.concatBytes(
            K.writeU64LE(out.value),
            encodeVarInt(out.scriptPubKey.length),
            out.scriptPubKey
        ));
        const wits = schnorrSigs64.map(sig => K.concatBytes(new Uint8Array([0x01]), encodeVarInt(sig.length), sig));

        const baseBytes = K.concatBytes(
            K.writeU32LE(version),
            encodeVarInt(serIns.length),
            ...serIns,
            encodeVarInt(serOuts.length),
            ...serOuts,
            K.writeU32LE(locktime)
        );
        const fullBytes = K.concatBytes(
            K.writeU32LE(version),
            new Uint8Array([0x00, 0x01]),
            encodeVarInt(serIns.length),
            ...serIns,
            encodeVarInt(serOuts.length),
            ...serOuts,
            ...wits,
            K.writeU32LE(locktime)
        );
        const txid = K.bytesToHex(new Uint8Array(await K.sha256d(baseBytes)).reverse());
        const vsize = Math.ceil((baseBytes.length * 3 + fullBytes.length) / 4);
        return { txid, vsize, rawHex: K.bytesToHex(fullBytes) };
    }

    // --- 5. 2-SOURCE BITCOIN TIMECHAIN QUORUM, VAULT POR & WALLET COIN HYDRATION ---
    function extractNahSyncedHeight(dataObj) {
        if (!dataObj || typeof dataObj !== "object") return 0;
        const direct = Math.floor(Number(
            dataObj.synced_block || dataObj.synced_height || dataObj.block_height || dataObj.height || dataObj.tip_height || 0
        ));
        if (direct >= Number(K.NAH_RUNE_BLOCK) && Number.isSafeInteger(direct)) return direct;
        let maxH = 0;
        for (const arr of [dataObj.history, dataObj.utxos]) {
            if (!Array.isArray(arr)) continue;
            for (const it of arr) {
                const h = Math.floor(Number(it && (it.height || it.block_height || it.created_height)) || 0);
                if (h > maxH) maxH = h;
            }
        }
        return maxH >= Number(K.NAH_RUNE_BLOCK) ? maxH : 0;
    }

    async function fetchTimechainTips(forceRefresh = false) {
        const now = Date.now();
        const needBtc = forceRefresh || !cachedBtcTip.height || (now - cachedBtcTip.ts) >= TIP_CACHE_TTL_MS;
        const needNah = forceRefresh || !cachedNahStatusTip.height || (now - cachedNahStatusTip.ts) >= TIP_CACHE_TTL_MS;

        const [btcRes, nahRes] = await Promise.allSettled([
            needBtc ? K.fetchApiJson(`${K.MEMPOOL_REST_API}/blocks/tip/height`, {}, 7000) : Promise.resolve(cachedBtcTip.height),
            needNah ? K.fetchApiJson(`${K.NAH_INDEXER_API}/status`, {}, 7000) : Promise.resolve({ synced_block: cachedNahStatusTip.height })
        ]);

        let btcTip = cachedBtcTip.height;
        if (btcRes.status === "fulfilled") {
            const h = Math.floor(Number(btcRes.value) || 0);
            if (h >= Number(K.NAH_RUNE_BLOCK)) {
                btcTip = h;
                cachedBtcTip = { height: h, ts: Date.now() };
            }
        }
        let nahTip = cachedNahStatusTip.height;
        if (nahRes.status === "fulfilled") {
            const h = extractNahSyncedHeight(nahRes.value);
            if (h >= Number(K.NAH_RUNE_BLOCK)) {
                nahTip = h;
                cachedNahStatusTip = { height: h, ts: Date.now() };
            }
        }
        return { btcTip, nahTip };
    }

    async function fetchParsedMempoolTx(txid, timeoutMs = 7500) {
        const cleanTxid = String(txid || "").trim().toLowerCase();
        if (!K.isHexStr(cleanTxid, 64)) return null;
        if (RAW_TX_PARSE_CACHE.has(cleanTxid)) return RAW_TX_PARSE_CACHE.get(cleanTxid);
        const rawHex = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${cleanTxid}/hex`, {}, timeoutMs);
        if (typeof rawHex !== "string" || !K.isHexStr(rawHex)) return null;
        const parsed = await parseUnsignedOrSignedTxHex(rawHex.trim(), { allowUnsigned: false });
        if (parsed.txid !== cleanTxid) return null;
        return lruSet(RAW_TX_PARSE_CACHE, cleanTxid, parsed, 96);
    }

    async function verifyIndependentVaultL1Nah(vaultAddress, requiredLiabilitiesBig, stationReportedTip = 0, forceRefresh = false) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const reqBig = K.parseNonNegBigInt(requiredLiabilitiesBig, K.MAX_NAH_SUPPLY) ?? 0n;
        if (!K.isValidP2trAddress(cleanV)) {
            return {
                reachable: false,
                confirmedVaultNah: 0n,
                mempoolAdjustedNah: 0n,
                coversLiabilities: false,
                confirmingCovers: false,
                btcTip: 0,
                nahTip: 0,
                reason: "Invalid Station Vault Taproot address"
            };
        }

        const vaultSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanV));
        const [tipsSettled, nahSettled, mpSettled] = await Promise.allSettled([
            fetchTimechainTips(Boolean(forceRefresh)),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 8500),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 8500)
        ]);

        const tips = tipsSettled.status === "fulfilled" ? tipsSettled.value : { btcTip: 0, nahTip: 0 };
        const nahData = nahSettled.status === "fulfilled" ? nahSettled.value : null;
        const mpUtxos = mpSettled.status === "fulfilled" ? mpSettled.value : null;

        const addrNahTip = extractNahSyncedHeight(nahData);
        const nahTip = Math.max(tips.nahTip || 0, addrNahTip);
        const btcTip = tips.btcTip || 0;

        if (
            !nahData || typeof nahData !== "object" || !Array.isArray(nahData.utxos) ||
            !Array.isArray(mpUtxos) || btcTip < Number(K.NAH_RUNE_BLOCK) || nahTip < Number(K.NAH_RUNE_BLOCK)
        ) {
            return {
                reachable: false,
                confirmedVaultNah: 0n,
                mempoolAdjustedNah: 0n,
                coversLiabilities: false,
                confirmingCovers: false,
                btcTip,
                nahTip,
                reason: "Bitcoin timechain explorer temporarily unreachable"
            };
        }

        const repTip = Math.floor(Number(stationReportedTip) || 0);
        if (Math.abs(btcTip - nahTip) > MAX_TIP_QUORUM_DELTA_BLOCKS || (repTip >= Number(K.NAH_RUNE_BLOCK) && (repTip - btcTip) > MAX_TIP_QUORUM_DELTA_BLOCKS)) {
            return {
                reachable: false,
                confirmedVaultNah: 0n,
                mempoolAdjustedNah: 0n,
                coversLiabilities: false,
                confirmingCovers: false,
                btcTip,
                nahTip,
                reason: "Bitcoin timechain explorer & nah-core indexer tips are catching up"
            };
        }

        const mpMap = new Map();
        for (const rawU of mpUtxos) {
            const p = K.parseOutpointString(rawU && (rawU.outpoint || `${rawU.txid}:${rawU.vout}`));
            if (!p) continue;
            const valBig = K.parseNonNegBigInt(rawU.value, K.MAX_SATS_SUPPLY) ?? 0n;
            const isConf = Boolean(rawU.status && rawU.status.confirmed);
            const bh = isConf ? Math.floor(Number(rawU.status.block_height) || 0) : 0;
            mpMap.set(p.outpoint, { sats: valBig, confirmed: isConf, blockHeight: bh });
        }

        let confirmedVaultNah = 0n;
        let externalMempoolNah = 0n;
        const confirmedVaultByOp = new Map();
        const missingConfOps = [];

        for (const u of nahData.utxos) {
            const p = K.parseOutpointString(u && (u.outpoint || `${u.txid}:${u.vout}`));
            const nahBig = K.parseNonNegBigInt(u && (u.nah ?? u.nah_amount ?? u.amount_nah), K.MAX_NAH_SUPPLY);
            if (!p || !nahBig || nahBig <= 0n) continue;

            if (u.confirmed === false) {
                if (mpMap.has(p.outpoint)) externalMempoolNah += nahBig;
                continue;
            }
            confirmedVaultByOp.set(p.outpoint, nahBig);

            const mpHit = mpMap.get(p.outpoint);
            if (mpHit) {
                if (mpHit.confirmed) {
                    confirmedVaultNah += nahBig;
                } else {
                    externalMempoolNah += nahBig;
                }
            } else {
                // Include heightless confirmed nah-core UTXOs for forward /outspend mempool-change recovery
                missingConfOps.push({ ...p, nahBig });
            }
        }

        // Forward mempool-change recovery (immune to 50-tx /txs/mempool dust-griefing truncation)
        if (missingConfOps.length > 0) {
            missingConfOps.sort((a, b) => K.cmpBigDesc(a.nahBig, b.nahBig));
            const outspendChecks = await Promise.allSettled(
                missingConfOps.slice(0, MAX_DIRECT_CHAIN_TX_FETCHES).map(item =>
                    K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${item.txid}/outspend/${item.vout}`, {}, 6000)
                        .then(sp => ({ item, sp }))
                )
            );

            const mempoolSpenders = new Set();
            for (const r of outspendChecks) {
                if (r.status !== "fulfilled" || !r.value || !r.value.sp) continue;
                const { item, sp } = r.value;
                if (!sp.spent) {
                    confirmedVaultNah += item.nahBig;
                } else if (!(sp.status && sp.status.confirmed) && K.isHexStr(sp.txid, 64)) {
                    mempoolSpenders.add(sp.txid.toLowerCase());
                }
            }

            const tracedVaultMempoolOps = new Map();
            const visitedTxs = new Set();
            let frontier = Array.from(mempoolSpenders);

            for (let depth = 0; depth < K.MAX_VAULT_MEMPOOL_DEPTH && frontier.length > 0; depth++) {
                const nextFrontier = [];
                for (const spTxid of frontier.slice(0, MAX_DIRECT_CHAIN_TX_FETCHES)) {
                    if (visitedTxs.has(spTxid)) continue;
                    visitedTxs.add(spTxid);
                    let parsed = null;
                    try { parsed = await fetchParsedMempoolTx(spTxid, 6000); } catch (e) {}
                    if (!parsed) continue;

                    let knownVaultIn = 0n;
                    for (const inp of parsed.inputs) {
                        knownVaultIn += (confirmedVaultByOp.get(inp.outpoint) || tracedVaultMempoolOps.get(inp.outpoint) || 0n);
                    }
                    if (knownVaultIn <= 0n) continue;

                    const rs = decodeRunestoneNahOutputs(parsed.outputs, knownVaultIn);
                    if (rs.status === "CENOTAPH") continue;

                    for (const [vo, outNah] of rs.alloc.entries()) {
                        if (outNah <= 0n || parsed.outputs[vo].spkHex !== vaultSpkHex) continue;
                        const childOp = `${spTxid}:${vo}`;
                        tracedVaultMempoolOps.set(childOp, outNah);
                        if (mpMap.has(childOp)) {
                            confirmedVaultNah += outNah;
                        } else if (depth + 1 < K.MAX_VAULT_MEMPOOL_DEPTH) {
                            try {
                                const childSp = await K.fetchApiJson(`${K.MEMPOOL_REST_API}/tx/${spTxid}/outspend/${vo}`, {}, 5000);
                                if (childSp && !childSp.spent) {
                                    confirmedVaultNah += outNah;
                                } else if (childSp && childSp.spent && !(childSp.status && childSp.status.confirmed) && K.isHexStr(childSp.txid, 64)) {
                                    nextFrontier.push(childSp.txid.toLowerCase());
                                }
                            } catch (e) {}
                        }
                    }
                }
                frontier = nextFrontier;
            }
        }

        const mempoolAdjustedNah = confirmedVaultNah + externalMempoolNah;
        const covers = confirmedVaultNah >= reqBig;
        const confirmingCovers = !covers && (mempoolAdjustedNah >= reqBig);
        let reason = "2-source Bitcoin timechain Vault nah balance verified";
        if (confirmingCovers) {
            reason = `Vault funding transaction confirming on the Bitcoin timechain (${K.formatNahInt(confirmedVaultNah)} confirmed-backed, ${K.formatNahInt(mempoolAdjustedNah)} after mempool)`;
        } else if (!covers) {
            reason = `Confirmed Bitcoin timechain Vault (${K.formatNahInt(confirmedVaultNah)}) is below Pocket balances (${K.formatNahInt(reqBig)})`;
        }

        return {
            reachable: true,
            confirmedVaultNah,
            mempoolAdjustedNah,
            coversLiabilities: covers,
            confirmingCovers,
            btcTip,
            nahTip,
            reason
        };
    }

    async function isPostGenesisVout0NonRunestonePlainCoin(txid) {
        try {
            const parsed = await fetchParsedMempoolTx(txid, 5500);
            if (!parsed) return false;
            const rs = decodeRunestoneNahOutputs(parsed.outputs, null);
            return rs.status === "NONE" && rs.openVouts.has(0);
        } catch (e) {
            return false;
        }
    }

    async function fetchCrossVerifiedL1Coins(userAddress, stationUrl, { forceTipRefresh = false, stationSyncMode = "" } = {}) {
        const cleanAddr = String(userAddress || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanAddr)) throw new Error("Invalid Pocket bc1p address.");
        const normStUrl = K.normalizeStationUrl(stationUrl, true);
        const expSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanAddr));

        const [tips, nahData, mpUtxos] = await Promise.all([
            fetchTimechainTips(Boolean(forceTipRefresh)),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanAddr)}`, {}, 10000),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanAddr)}/utxo`, {}, 10000)
        ]);

        if (!nahData || !Array.isArray(nahData.utxos) || !Array.isArray(mpUtxos)) {
            throw new Error("Dual-Vault Safety Gate: waiting for both Bitcoin timechain and nah-core indexers to respond cleanly.");
        }

        const nahTip = Math.max(tips.nahTip || 0, extractNahSyncedHeight(nahData));
        const btcTip = tips.btcTip || 0;
        if (btcTip < Number(K.NAH_RUNE_BLOCK) || nahTip < Number(K.NAH_RUNE_BLOCK) || Math.abs(btcTip - nahTip) > MAX_TIP_QUORUM_DELTA_BLOCKS) {
            throw new Error("Dual-Vault Safety Gate: Bitcoin timechain and nah-core indexer block heights are catching up — retry in a moment.");
        }
        const effTip = Math.min(btcTip, nahTip);

        const nahByOp = new Map();
        let incomingConfirmingNah = 0n;
        const countedUnconfTxs = new Set();

        for (const u of nahData.utxos) {
            const p = K.parseOutpointString(u && (u.outpoint || `${u.txid}:${u.vout}`));
            const nahBig = K.parseNonNegBigInt(u && (u.nah ?? u.nah_amount ?? u.amount_nah), K.MAX_NAH_SUPPLY) ?? 0n;
            if (!p || nahBig <= 0n || K.isSessionOutpointSpent(p.outpoint)) continue;
            const uh = Math.floor(Number(u.height || u.block_height || u.created_height) || 0);
            nahByOp.set(p.outpoint, { nahBig, height: uh, confirmed: u.confirmed !== false });
            if (u.confirmed === false || (uh > 0 && (effTip - uh + 1) < K.MIN_L1_CONFIRMATIONS)) {
                incomingConfirmingNah += nahBig;
                countedUnconfTxs.add(p.txid);
            }
        }
        if (Array.isArray(nahData.history)) {
            for (const h of nahData.history) {
                if (!h || h.type !== "RECEIVED") continue;
                const txid = String(h.txid || "").trim().toLowerCase();
                const hh = Math.floor(Number(h.height) || 0);
                const isUnconfOrYoung = h.confirmed === false || !hh || (effTip - hh + 1) < K.MIN_L1_CONFIRMATIONS;
                if (isUnconfOrYoung && txid && !countedUnconfTxs.has(txid)) {
                    const amt = K.parseNonNegBigInt(h.amount, K.MAX_NAH_SUPPLY) ?? 0n;
                    if (amt > 0n) {
                        incomingConfirmingNah += amt;
                        countedUnconfTxs.add(txid);
                    }
                }
            }
        }

        const rawNahCoins = [];
        const rawDepositFeeCoins = [];
        const rawWithdrawFeeCoins = [];
        const confirmingCoins = [];

        for (const mu of mpUtxos) {
            const p = K.parseOutpointString(mu && (mu.outpoint || `${mu.txid}:${mu.vout}`));
            if (!p || K.isSessionOutpointSpent(p.outpoint)) continue;
            if (mu.scriptpubkey && String(mu.scriptpubkey).trim().toLowerCase() !== expSpkHex) continue;

            const satsBig = K.parseNonNegBigInt(mu.value, K.MAX_SATS_SUPPLY) ?? 0n;
            const isConf = Boolean(mu.status && mu.status.confirmed);
            const bh = isConf ? Math.floor(Number(mu.status.block_height) || 0) : 0;
            const confs = (isConf && bh > 0 && effTip >= bh) ? (effTip - bh + 1) : 0;
            const nahInfo = nahByOp.get(p.outpoint);

            if (!isConf || confs < K.MIN_L1_CONFIRMATIONS || bh > nahTip) {
                confirmingCoins.push({
                    ...p,
                    sats: satsBig,
                    nah: nahInfo ? nahInfo.nahBig : 0n,
                    confirmations: confs
                });
                continue;
            }

            if (nahInfo && nahInfo.nahBig > 0n) {
                if (satsBig >= K.INTERNAL_CARRIER_SATS) {
                    rawNahCoins.push({ ...p, nah: nahInfo.nahBig, sats: satsBig, block_height: bh, confirmations: confs });
                }
            } else {
                if (satsBig >= K.MIN_BTC_CHANGE_SATS) {
                    const coinObj = { ...p, sats: satsBig, nah: 0n, block_height: bh, confirmations: confs };
                    rawDepositFeeCoins.push(coinObj);
                    if (satsBig >= K.MIN_WITHDRAW_FEE_COIN_SATS) {
                        rawWithdrawFeeCoins.push(coinObj);
                    }
                }
            }
        }

        rawNahCoins.sort((a, b) => K.cmpBigDesc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
        rawDepositFeeCoins.sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));
        rawWithdrawFeeCoins.sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));

        // Pass sat_hints so SOVEREIGN_NODE Stations verify locks in ~2ms without triggering scantxoutset
        const hintOps = rawDepositFeeCoins.slice(0, 32).map(c => c.outpoint);
        if (hintOps.length === 0 && rawNahCoins.length > 0) {
            hintOps.push(rawNahCoins[0].outpoint);
        }
        const qs = hintOps.length > 0 ? `?sat_hints=${encodeURIComponent(hintOps.join(","))}` : "";
        const stCoins = await K.fetchApiJson(`${normStUrl}/station/v1/coins/${encodeURIComponent(cleanAddr)}${qs}`, {}, 10000);

        const stNahOps = new Set(((stCoins && stCoins.nah_coins) || []).map(c => String(c && c.outpoint || "").toLowerCase()));
        const stFeeOps = new Set(((stCoins && stCoins.btc_fee_coins) || []).map(c => String(c && c.outpoint || "").toLowerCase()));
        const hintedSet = new Set(hintOps);

        const nahCoins = [];
        let lockedNahCount = 0;
        let lockedNahTotal = 0n;
        for (const nc of rawNahCoins) {
            if (stNahOps.has(nc.outpoint)) {
                nahCoins.push(nc);
            } else {
                lockedNahCount++;
                lockedNahTotal += nc.nah;
            }
        }

        const isCloudMode = String(stationSyncMode || "").toUpperCase() === "CLOUD_EXPLORER";
        const btcFeeCoins = [];
        const depositBtcFeeCoins = [];
        let lockedFeeCount = 0;
        let lockedFeeSats = 0n;
        let cloudUnverifiedCount = 0;
        let cloudUnverifiedSats = 0n;

        for (const fc of rawDepositFeeCoins) {
            if (fc.sats < K.MIN_WITHDRAW_FEE_COIN_SATS) {
                depositBtcFeeCoins.push(fc);
                continue;
            }
            if (stFeeOps.has(fc.outpoint) || !hintedSet.has(fc.outpoint)) {
                if (stFeeOps.has(fc.outpoint)) btcFeeCoins.push(fc);
                depositBtcFeeCoins.push(fc);
                continue;
            }
            if (
                isCloudMode &&
                fc.vout === 0 &&
                fc.block_height >= Number(K.NAH_RUNE_BLOCK) &&
                (await isPostGenesisVout0NonRunestonePlainCoin(fc.txid))
            ) {
                cloudUnverifiedCount++;
                cloudUnverifiedSats += fc.sats;
                depositBtcFeeCoins.push(fc);
            } else {
                lockedFeeCount++;
                lockedFeeSats += fc.sats;
            }
        }

        return {
            nah_coins: nahCoins,
            btc_fee_coins: btcFeeCoins,
            deposit_btc_fee_coins: depositBtcFeeCoins,
            confirming_coins: confirmingCoins,
            incoming_confirming_nah: incomingConfirmingNah,
            locked_nah_coins_count: lockedNahCount,
            locked_nah_total: lockedNahTotal,
            locked_btc_fee_coins_count: lockedFeeCount,
            locked_btc_fee_sats: lockedFeeSats,
            cloud_unverified_fee_coins_count: cloudUnverifiedCount,
            cloud_unverified_fee_sats: cloudUnverifiedSats
        };
    }

    // --- 6. TIMECHAIN TOP-UP BUILDER & 2-ROUND WITHDRAWAL VERIFIER / SIGNER ---
    function sanitizeFeeRate(rawRate) {
        const n = Number(String(rawRate ?? "").replace(/,/g, ".").trim());
        if (!Number.isFinite(n) || n < K.MIN_RELAY_FEERATE_SAT_VB || n > K.MAX_FEERATE_SAT_VB) {
            return null;
        }
        return n;
    }

    function selectOptimalDepositFeeCoins({ feeCoins, baseInCount, initialInSats, requiredOutSats, outputsNoChange, outputsWithChange, rate }) {
        const feeAt = (numIn, outs) => BigInt(Math.ceil(estimateTaprootVsize(numIn, outs) * rate));
        const stepFee = (curIn, outs) => feeAt(curIn + 1, outs) - feeAt(curIn, outs);
        const okWithChg = (numIn, totIn) => totIn >= requiredOutSats + feeAt(numIn, outputsWithChange) + K.MIN_BTC_CHANGE_SATS;
        const okNoChg = (numIn, totIn) => totIn >= requiredOutSats + feeAt(numIn, outputsNoChange);

        if (okWithChg(baseInCount, initialInSats)) {
            return { chosen: [], totalInSats: initialInSats };
        }

        const asc = feeCoins.slice().sort((a, b) => K.cmpBigAsc(a.sats, b.sats));
        for (const c of asc) {
            if (okWithChg(baseInCount + 1, initialInSats + c.sats)) {
                return { chosen: [c], totalInSats: initialInSats + c.sats };
            }
        }

        const desc = feeCoins.slice().sort((a, b) => K.cmpBigDesc(a.sats, b.sats));
        const multiChg = [];
        let sumChg = initialInSats;
        for (const c of desc) {
            if (multiChg.length >= 12) break;
            const curInputs = baseInCount + multiChg.length;
            if (c.sats <= stepFee(curInputs, outputsWithChange)) continue;
            multiChg.push(c);
            sumChg += c.sats;
            if (okWithChg(baseInCount + multiChg.length, sumChg)) {
                return { chosen: multiChg, totalInSats: sumChg };
            }
        }

        if (okNoChg(baseInCount, initialInSats)) {
            return { chosen: [], totalInSats: initialInSats };
        }
        for (const c of asc) {
            if (okNoChg(baseInCount + 1, initialInSats + c.sats)) {
                return { chosen: [c], totalInSats: initialInSats + c.sats };
            }
        }
        const multiNo = [];
        let sumNo = initialInSats;
        for (const c of desc) {
            if (multiNo.length >= 12) break;
            const curInputs = baseInCount + multiNo.length;
            if (c.sats <= stepFee(curInputs, outputsNoChange)) continue;
            multiNo.push(c);
            sumNo += c.sats;
            if (okNoChg(baseInCount + multiNo.length, sumNo)) break;
        }
        return { chosen: multiNo, totalInSats: sumNo };
    }

    function planPocketDepositTx({ userAddress, vaultAddress, amountNah, nahCoins = [], btcFeeCoins = [], feerateSatVb }) {
        const wantNah = K.parseStrictNahAmount(amountNah);
        if (!wantNah) return { ok: false, reason: "Enter a valid whole-number nah amount." };
        const rate = sanitizeFeeRate(feerateSatVb);
        if (rate === null) return { ok: false, reason: "Enter a valid Bitcoin network fee speed." };
        if (!K.isValidP2trAddress(userAddress) || !K.isValidP2trAddress(vaultAddress)) {
            return { ok: false, reason: "Invalid Taproot address." };
        }

        const cleanNahPool = (nahCoins || []).filter(c => c && c.nah > 0n && c.sats >= K.INTERNAL_CARRIER_SATS && !K.isSessionOutpointSpent(c.outpoint));
        if (!cleanNahPool.length) {
            return { ok: false, reason: "No confirmed nah coins available on your bc1p address." };
        }

        const singles = cleanNahPool.filter(c => c.nah >= wantNah).sort((a, b) => K.cmpBigAsc(a.nah, b.nah) || K.cmpBigDesc(a.sats, b.sats));
        let selectedNah = [];
        let totalInNah = 0n;

        if (singles.length > 0) {
            selectedNah = [singles[0]];
            totalInNah = singles[0].nah;
        } else {
            const desc = cleanNahPool.slice().sort((a, b) => K.cmpBigDesc(a.nah, b.nah));
            for (const c of desc.slice(0, K.MAX_DEPOSIT_PACKETS_PER_TX)) {
                selectedNah.push(c);
                totalInNah += c.nah;
                if (totalInNah >= wantNah) break;
            }
            if (totalInNah < wantNah) {
                const allSum = cleanNahPool.reduce((s, c) => s + c.nah, 0n);
                if (allSum >= wantNah) {
                    return {
                        ok: false,
                        reason: `Amount spans more than ${K.MAX_DEPOSIT_PACKETS_PER_TX} nah packets — top up at most ${K.formatNahInt(totalInNah)} first.`
                    };
                }
                return {
                    ok: false,
                    reason: `Insufficient confirmed nah on your bc1p address (have ${K.formatNahInt(allSum)}, need ${K.formatNahInt(wantNah)}).`
                };
            }
        }

        const changeNah = totalInNah - wantNah;
        const userSpk = K.p2trAddressToSpk(userAddress);
        const vaultSpk = K.p2trAddressToSpk(vaultAddress);

        const edicts = changeNah > 0n
            ? [{ amount: wantNah, vout: 1 }, { amount: changeNah, vout: 2 }]
            : [{ amount: wantNah, vout: 1 }];

        const buildOutputs = (btcChgBig = null) => {
            const outs = [
                { value: 0n, scriptPubKey: new Uint8Array(0) },
                { value: K.EXTERNAL_CARRIER_SATS, scriptPubKey: vaultSpk }
            ];
            if (changeNah > 0n) outs.push({ value: K.EXTERNAL_CARRIER_SATS, scriptPubKey: userSpk });
            if (btcChgBig !== null) outs.push({ value: btcChgBig, scriptPubKey: userSpk });
            outs[0].scriptPubKey = encodeNahRunestoneSpk(edicts, outs.length);
            return outs;
        };

        const outsNoChg = buildOutputs(null);
        const outsWithChg = buildOutputs(K.MIN_BTC_CHANGE_SATS);
        const requiredOutSats = K.EXTERNAL_CARRIER_SATS * (changeNah > 0n ? 2n : 1n);
        const initialInSats = selectedNah.reduce((s, c) => s + c.sats, 0n);

        const usedOps = new Set(selectedNah.map(c => c.outpoint));
        const cleanFeePool = (btcFeeCoins || []).filter(
            c => c && c.sats >= K.MIN_BTC_CHANGE_SATS && !usedOps.has(c.outpoint) && !K.isSessionOutpointSpent(c.outpoint)
        );

        const { chosen: selectedFee, totalInSats } = selectOptimalDepositFeeCoins({
            feeCoins: cleanFeePool,
            baseInCount: selectedNah.length,
            initialInSats,
            requiredOutSats,
            outputsNoChange: outsNoChg,
            outputsWithChange: outsWithChg,
            rate
        });

        const totalInputsCount = selectedNah.length + selectedFee.length;
        const vsizeWithChg = estimateTaprootVsize(totalInputsCount, outsWithChg);
        const feeWithChg = BigInt(Math.ceil(vsizeWithChg * rate));
        const remWithChg = totalInSats - requiredOutSats - feeWithChg;

        const vsizeNoChg = estimateTaprootVsize(totalInputsCount, outsNoChg);
        const feeNoChg = BigInt(Math.ceil(vsizeNoChg * rate));

        if (totalInSats < requiredOutSats + feeNoChg) {
            const vsizeIfFunded = estimateTaprootVsize(totalInputsCount + 1, outsNoChg);
            const neededMore = (requiredOutSats + BigInt(Math.ceil(vsizeIfFunded * rate))) - totalInSats;
            const askSats = neededMore > K.MIN_BTC_CHANGE_SATS ? neededMore : K.MIN_BTC_CHANGE_SATS;
            return {
                ok: false,
                reason: `Need ~${askSats.toLocaleString("en-US")} more confirmed plain sats on your bc1p address to pay the Bitcoin network fee (send 5,000–10,000 sats, wait 3 confirmations, and tap ↻ SYNC).`
            };
        }

        const hasBtcChange = remWithChg >= K.MIN_BTC_CHANGE_SATS;
        const finalOutputs = hasBtcChange ? buildOutputs(remWithChg) : outsNoChg;
        const finalVsize = hasBtcChange ? vsizeWithChg : vsizeNoChg;
        const finalFeeBig = hasBtcChange ? feeWithChg : (totalInSats - requiredOutSats);

        if (finalFeeBig > K.MAX_SAFE_MINER_FEE_SATS) {
            return {
                ok: false,
                reason: `Safety Cap: network fee (${finalFeeBig.toLocaleString("en-US")} sats) exceeds the 50,000-sat safety limit — lower the fee speed (sats/vB).`
            };
        }

        const finalInputs = [...selectedNah, ...selectedFee].map(c => ({
            txid: c.txid,
            vout: c.vout,
            outpoint: c.outpoint,
            value: c.sats,
            sequence: 0xfffffffd,
            scriptPubKey: userSpk
        }));

        verifyNahConservationGate(finalOutputs, totalInNah, K.bytesToHex(vaultSpk));

        return {
            ok: true,
            wantNah,
            totalInNah,
            changeNah,
            feeSats: Number(finalFeeBig),
            vsize: finalVsize,
            inputs: finalInputs,
            outputs: finalOutputs,
            spentOutpoints: finalInputs.map(i => i.outpoint)
        };
    }

    async function buildSignedPocketDepositTx(args) {
        const plan = planPocketDepositTx(args);
        if (!plan.ok) throw new Error(plan.reason);

        const sighashes = await computeTaprootKeypathSighashes({
            version: 2,
            locktime: 0,
            inputs: plan.inputs,
            outputs: plan.outputs,
            hashType: 0x00
        });
        const sigs64 = await K.signTaprootDigestsBatch(sighashes, args.userAddress);
        const signed = await serializeSignedTaprootTx({
            version: 2,
            locktime: 0,
            inputs: plan.inputs,
            outputs: plan.outputs,
            schnorrSigs64: sigs64
        });

        return {
            txid: signed.txid,
            vout: 1,
            amountNah: K.toJsonSafeInt(plan.wantNah),
            amountNahBig: plan.wantNah,
            amountNahStr: plan.wantNah.toString(),
            feeSats: plan.feeSats,
            vsize: signed.vsize,
            rawHex: signed.rawHex,
            spentOutpoints: plan.spentOutpoints
        };
    }

    function selectFeeCoinsForWithdrawal({
        recommendedFeeSats,
        stationFeeSats = 0,
        btcFeeCoins = [],
        confirmingCoins = [],
        lockedBtcFeeCoinsCount = 0,
        lockedBtcFeeSats = 0n,
        cloudUnverifiedFeeCoinsCount = 0,
        cloudUnverifiedFeeSats = 0n,
        feerateSatVb = 1.5
    }) {
        const baseRecFee = Math.max(Number(K.MIN_WITHDRAW_FEE_SATS), Math.ceil(Number(recommendedFeeSats) || 0));
        const stFee = Math.max(0, Math.floor(Number(stationFeeSats) || 0));
        const rate = Math.max(K.MIN_RELAY_FEERATE_SAT_VB, Number(feerateSatVb) || 1.5);

        const pool = (btcFeeCoins || []).filter(
            c => c && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS && !K.isSessionOutpointSpent(c.outpoint)
        );

        const feeForInputs = (count, withUserChange) => {
            const extraVb = ((count - 1) * 58) + (withUserChange ? 20 : 0);
            return baseRecFee + Math.ceil(extraVb * rate);
        };

        const checkCandidate = (selected) => {
            const k = selected.length;
            const totIn = selected.reduce((s, c) => s + c.sats, 0n);
            const feeChg = feeForInputs(k, true);
            const reqWithChg = K.EXTERNAL_CARRIER_SATS + BigInt(stFee + feeChg) + K.EXTERNAL_CARRIER_SATS;
            if (totIn >= reqWithChg && BigInt(feeChg) <= K.MAX_SAFE_MINER_FEE_SATS) {
                return { ok: true, selected, feeSats: feeChg, totalInSats: totIn };
            }
            const feeNoChg = feeForInputs(k, false);
            const reqNoChg = K.EXTERNAL_CARRIER_SATS + BigInt(stFee + feeNoChg);
            if (totIn >= reqNoChg && BigInt(feeNoChg) <= K.MAX_SAFE_MINER_FEE_SATS) {
                return { ok: true, selected, feeSats: feeNoChg, totalInSats: totIn };
            }
            return null;
        };

        if (pool.length > 0) {
            const asc = pool.slice().sort((a, b) => K.preferNonZeroVoutDesc(a, b) || K.cmpBigAsc(a.sats, b.sats));
            for (const c of asc) {
                const hit = checkCandidate([c]);
                if (hit) return hit;
            }
            const desc = pool.slice().sort((a, b) => K.cmpBigDesc(a.sats, b.sats));
            const multi = [];
            for (const c of desc.slice(0, MAX_USER_WITHDRAW_FEE_INPUTS)) {
                multi.push(c);
                const hit = checkCandidate(multi);
                if (hit) return hit;
            }
        }

        const minReqTotal = Number(K.EXTERNAL_CARRIER_SATS) + stFee + feeForInputs(1, true);
        const haveSats = pool.reduce((s, c) => s + c.sats, 0n);
        const unconfPlain = (confirmingCoins || []).filter(c => c && (!c.nah || c.nah === 0n) && c.sats >= K.MIN_WITHDRAW_FEE_COIN_SATS);

        if (lockedBtcFeeCoinsCount > 0) {
            return {
                ok: false,
                reason: `Your ${lockedBtcFeeCoinsCount} confirmed fee coin${lockedBtcFeeCoinsCount > 1 ? "s" : ""} (${BigInt(lockedBtcFeeSats).toLocaleString("en-US")} sats) on this address ${lockedBtcFeeCoinsCount > 1 ? "are" : "is"} temporarily locked by an active reservation — cancel any prepared lock or wait up to 15m and tap ↻ SYNC.`
            };
        }
        if (cloudUnverifiedFeeCoinsCount > 0) {
            return {
                ok: false,
                reason: `Found ${cloudUnverifiedFeeCoinsCount} plain coin(s) (${BigInt(cloudUnverifiedFeeSats).toLocaleString("en-US")} sats) at output #0 that this Cloud-mode Station cannot burn-verify without local Bitcoin Core — switch to ⚡ PAY FEE IN nah above or send 5,000–10,000 sats from a multi-output wallet.`
            };
        }
        if (unconfPlain.length > 0) {
            return {
                ok: false,
                reason: `Your incoming Bitcoin fee coin (${unconfPlain[0].sats.toLocaleString("en-US")} sats) is waiting to reach ${K.MIN_L1_CONFIRMATIONS} confirmations — wait ~10–30 mins and tap ↻ SYNC (or use ⚡ PAY FEE IN nah if available).`
            };
        }
        return {
            ok: false,
            reason: `Need at least ${Math.max(1000, minReqTotal).toLocaleString("en-US")} confirmed plain sats (in a 1,000+ sat coin) on your bc1p address to pay the Bitcoin network + exit fee (currently have ${haveSats.toLocaleString("en-US")} eligible sats). Send 5,000–10,000 sats to your bc1p address or switch to ⚡ PAY FEE IN nah.`
        };
    }

    async function fetchWithdrawalVaultPrevouts(vaultInputs, vaultAddress) {
        const cleanV = String(vaultAddress || "").trim().toLowerCase();
        const vaultSpkBytes = K.p2trAddressToSpk(cleanV);
        const vaultSpkHex = K.bytesToHex(vaultSpkBytes);

        const [tips, nahAddrData, mpUtxos] = await Promise.all([
            fetchTimechainTips(false),
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanV)}`, {}, 8500),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanV)}/utxo`, {}, 8500)
        ]);

        if (!nahAddrData || !Array.isArray(nahAddrData.utxos) || !Array.isArray(mpUtxos)) {
            throw new Error("Could not cross-verify Station Vault coins on the Bitcoin timechain — retry in a moment.");
        }

        let nahTip = Math.max(tips.nahTip || 0, extractNahSyncedHeight(nahAddrData));
        const mpMap = new Map();
        for (const u of mpUtxos) {
            const p = K.parseOutpointString(u && (u.outpoint || `${u.txid}:${u.vout}`));
            if (p) {
                mpMap.set(p.outpoint, {
                    sats: K.parseNonNegBigInt(u.value, K.MAX_SATS_SUPPLY) ?? 0n,
                    confirmed: Boolean(u.status && u.status.confirmed),
                    height: Math.floor(Number(u.status && u.status.block_height) || 0)
                });
            }
        }
        const nahMap = new Map();
        for (const u of nahAddrData.utxos) {
            const p = K.parseOutpointString(u && (u.outpoint || `${u.txid}:${u.vout}`));
            const amt = K.parseNonNegBigInt(u && (u.nah ?? u.nah_amount ?? u.amount_nah), K.MAX_NAH_SUPPLY) ?? 0n;
            if (p && amt > 0n) nahMap.set(p.outpoint, amt);
        }

        const resolved = [];
        for (const vin of vaultInputs) {
            let satsBig = null;
            let spkHex = "";
            let nahBig = null;

            const mpCoin = mpMap.get(vin.outpoint);
            const parsedTx = await fetchParsedMempoolTx(vin.txid, 7500).catch(() => null);
            if (parsedTx && vin.vout < parsedTx.outputs.length) {
                satsBig = parsedTx.outputs[vin.vout].value;
                spkHex = parsedTx.outputs[vin.vout].spkHex;
            } else if (mpCoin) {
                satsBig = mpCoin.sats;
                spkHex = vaultSpkHex;
            }

            if (satsBig === null || spkHex !== vaultSpkHex) {
                throw new Error(`Security Halt: prepared withdrawal input ${vin.outpoint} does not belong to the Station's Bitcoin Vault.`);
            }

            if (nahMap.has(vin.outpoint)) {
                nahBig = nahMap.get(vin.outpoint);
            } else {
                // Refresh /status once if the coin confirmed in a block newer than cached nahTip
                if (mpCoin && mpCoin.confirmed && mpCoin.height > nahTip) {
                    const freshTips = await fetchTimechainTips(true);
                    nahTip = Math.max(nahTip, freshTips.nahTip || 0);
                }
                if (mpCoin && mpCoin.confirmed && mpCoin.height > 0 && mpCoin.height <= nahTip) {
                    nahBig = 0n;
                } else {
                    const traceNah = async (txid, vout, depthLeft) => {
                        const op = `${txid}:${vout}`;
                        if (nahMap.has(op)) return nahMap.get(op);
                        const nahTx = await K.fetchApiJson(`${K.NAH_INDEXER_API}/tx/${txid}`, {}, 6000).catch(() => null);
                        if (nahTx && Array.isArray(nahTx.outputs) && vout < nahTx.outputs.length) {
                            return K.parseNonNegBigInt(nahTx.outputs[vout].nah, K.MAX_NAH_SUPPLY) ?? 0n;
                        }
                        if (depthLeft <= 0) throw new Error("Unverified unconfirmed Vault chain depth exceeded");
                        const pTx = await fetchParsedMempoolTx(txid, 6500);
                        if (!pTx) throw new Error(`Could not fetch unconfirmed Vault ancestor ${txid}`);
                        let sumIn = 0n;
                        for (const pIn of pTx.inputs) {
                            sumIn += await traceNah(pIn.txid, pIn.vout, depthLeft - 1);
                        }
                        const rs = decodeRunestoneNahOutputs(pTx.outputs, sumIn);
                        if (rs.status === "CENOTAPH") throw new Error("Cenotaph in Vault ancestor");
                        return rs.alloc.get(vout) || 0n;
                    };
                    nahBig = await traceNah(vin.txid, vin.vout, K.MAX_VAULT_MEMPOOL_DEPTH);
                }
            }

            resolved.push({
                txid: vin.txid,
                vout: vin.vout,
                outpoint: vin.outpoint,
                value: satsBig,
                nah: nahBig,
                sequence: vin.sequence,
                scriptPubKey: vaultSpkBytes
            });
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
        if (!prepResp || typeof prepResp !== "object") {
            throw new Error("Invalid prepared withdrawal response from Station.");
        }
        const wid = String(prepResp.withdrawal_id || "").trim().toLowerCase();
        const prepTxid = String(prepResp.txid || "").trim().toLowerCase();
        const shUserList = prepResp.sighashes_user;
        if (!K.isHexStr(wid, 32) || !K.isHexStr(prepTxid, 64) || !Array.isArray(shUserList)) {
            throw new Error("Malformed withdrawal parameters returned by Station.");
        }
        if (!Array.isArray(selectedFeeCoins) || selectedFeeCoins.length === 0 || shUserList.length !== selectedFeeCoins.length) {
            throw new Error("Prepared withdrawal fee-coin count mismatch.");
        }

        const wantNahBig = K.parseStrictNahAmount(amountNah);
        if (!wantNahBig) throw new Error("Invalid withdrawal nah amount.");

        const cleanUser = String(userAddress || "").trim().toLowerCase();
        const cleanRecip = String(recipientAddress || cleanUser).trim().toLowerCase();
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const userSpk = K.p2trAddressToSpk(cleanUser);
        const userSpkHex = K.bytesToHex(userSpk);
        const recipSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanRecip));
        const vaultSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanVault));

        const parsed = await parseUnsignedOrSignedTxHex(prepResp.unsigned_hex, { allowUnsigned: true });
        if (parsed.hasWitness || parsed.version !== 2 || parsed.txid !== prepTxid) {
            throw new Error("Security Halt: unsigned withdrawal transaction ID or format mismatch.");
        }

        const uCount = selectedFeeCoins.length;
        const vCount = parsed.inputs.length - uCount;
        if (vCount < 1 || vCount > MAX_VAULT_INPUTS_PER_WITHDRAW) {
            throw new Error("Security Halt: unexpected Vault input count on prepared withdrawal.");
        }

        const userOpSet = new Set(selectedFeeCoins.map(c => c.outpoint));
        for (let i = 0; i < vCount; i++) {
            if (userOpSet.has(parsed.inputs[i].outpoint)) {
                throw new Error("Security Halt: Station placed a user coin inside Vault input slots.");
            }
        }
        for (let j = 0; j < uCount; j++) {
            const txIn = parsed.inputs[vCount + j];
            if (txIn.outpoint !== selectedFeeCoins[j].outpoint) {
                throw new Error("Security Halt: prepared withdrawal user fee-coin outpoint mismatch.");
            }
        }

        const resolvedVaultIns = await fetchWithdrawalVaultPrevouts(parsed.inputs.slice(0, vCount), cleanVault);
        const totalVaultInNah = resolvedVaultIns.reduce((s, c) => s + c.nah, 0n);
        if (totalVaultInNah < wantNahBig) {
            throw new Error("Security Halt: Station Vault inputs do not hold enough verified nah to cover your payout.");
        }

        const nahAlloc = verifyNahConservationGate(parsed.outputs, totalVaultInNah, vaultSpkHex);

        let recipReceivedNah = 0n;
        let nonNahUserChangeSats = 0n;
        for (let vo = 0; vo < parsed.outputs.length; vo++) {
            const out = parsed.outputs[vo];
            const allocNah = nahAlloc.get(vo) || 0n;
            if (out.spkHex === recipSpkHex && allocNah > 0n) {
                if (out.value < K.EXTERNAL_CARRIER_SATS) {
                    throw new Error("Security Halt: recipient payout output is below 546-sat dust safety floor.");
                }
                recipReceivedNah += allocNah;
            }
            if (out.spkHex === userSpkHex && allocNah === 0n) {
                nonNahUserChangeSats += out.value;
            }
        }
        if (recipReceivedNah < wantNahBig) {
            throw new Error(`Security Halt: withdrawal transaction delivers ${K.formatNahInt(recipReceivedNah)} to recipient instead of ${K.formatNahInt(wantNahBig)}.`);
        }

        const resolvedUserIns = selectedFeeCoins.map((c, j) => ({
            txid: c.txid,
            vout: c.vout,
            outpoint: c.outpoint,
            value: c.sats,
            sequence: parsed.inputs[vCount + j].sequence,
            scriptPubKey: userSpk
        }));
        const allInputs = [...resolvedVaultIns, ...resolvedUserIns];

        const totalAllInSats = allInputs.reduce((s, i) => s + i.value, 0n);
        const actualMinerFee = totalAllInSats - parsed.totalOutSats;
        if (actualMinerFee <= 0n || actualMinerFee > K.MAX_SAFE_MINER_FEE_SATS) {
            throw new Error(`Security Halt: withdrawal miner fee (${actualMinerFee.toString()} sats) is outside safe bounds.`);
        }

        const totalUserInSats = selectedFeeCoins.reduce((s, c) => s + c.sats, 0n);
        const actualUserSatDrain = totalUserInSats - nonNahUserChangeSats;
        const maxAllowedUserDrain = K.EXTERNAL_CARRIER_SATS +
            BigInt(Math.max(0, Math.floor(Number(expectedStationFeeSats) || 0))) +
            BigInt(Math.max(0, Math.floor(Number(expectedMinerFeeSats) || 0))) +
            (K.EXTERNAL_CARRIER_SATS - 1n);

        if (actualUserSatDrain > maxAllowedUserDrain) {
            throw new Error(`Security Halt: prepared withdrawal deducts ${actualUserSatDrain.toLocaleString("en-US")} sats from your fee coins, exceeding approved limit.`);
        }

        const computedSighashes = await computeTaprootKeypathSighashes({
            version: parsed.version,
            locktime: parsed.locktime,
            inputs: allInputs,
            outputs: parsed.outputs,
            hashType: 0x00
        });

        const userDigests = [];
        for (let j = 0; j < uCount; j++) {
            const d32 = computedSighashes[vCount + j];
            const repHex = String(shUserList[j] || "").trim().toLowerCase();
            if (K.bytesToHex(d32) !== repHex) {
                throw new Error("Security Halt: Station sighash mismatch against locally computed BIP-341 TapSighash.");
            }
            userDigests.push(d32);
        }

        const userSigs64 = await K.signTaprootDigestsBatch(userDigests, cleanUser);
        return {
            withdrawal_id: wid,
            txid: prepTxid,
            user_sat_sigs_hex: userSigs64.map(s => K.bytesToHex(s)),
            spent_user_outpoints: selectedFeeCoins.map(c => c.outpoint)
        };
    }

    // --- 7. KEYLESS POS COLD ADDRESS MEMPOOL (0-CONF) & 1-CONF L1 DETECTOR ---
    async function snapshotColdAddressBaseline(coldAddress) {
        const cleanCold = String(coldAddress || "").trim().toLowerCase();
        const seenTxids = new Set();
        if (!K.isValidP2trAddress(cleanCold)) {
            return { seenTxids, createdAtUnix: Math.floor(Date.now() / 1000) };
        }
        const [nahSet, mpSet] = await Promise.allSettled([
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanCold)}`, {}, 8000),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanCold)}/txs`, {}, 8000)
        ]);
        if (nahSet.status === "fulfilled" && nahSet.value) {
            for (const h of (nahSet.value.history || [])) {
                if (h && K.isHexStr(h.txid, 64)) seenTxids.add(h.txid.toLowerCase());
            }
            for (const u of (nahSet.value.utxos || [])) {
                if (u && K.isHexStr(u.txid, 64)) seenTxids.add(u.txid.toLowerCase());
            }
        }
        if (mpSet.status === "fulfilled" && Array.isArray(mpSet.value)) {
            for (const tx of mpSet.value) {
                if (tx && K.isHexStr(tx.txid, 64)) seenTxids.add(tx.txid.toLowerCase());
            }
        }
        return { seenTxids, createdAtUnix: Math.floor(Date.now() / 1000) };
    }

    async function verifyRawTxNahPaidToSpk(txid, targetSpkHex, depthLeft = 2) {
        const nahTx = await K.fetchApiJson(`${K.NAH_INDEXER_API}/tx/${txid}`, {}, 5500).catch(() => null);
        if (nahTx && Array.isArray(nahTx.outputs)) {
            const targetAddr = K.encodeBech32mP2tr(K.hexToBytes(targetSpkHex.slice(4), 32), "bc");
            let sumPaid = 0n;
            for (const o of nahTx.outputs) {
                if (o && String(o.address || "").toLowerCase() === targetAddr) {
                    sumPaid += (K.parseNonNegBigInt(o.nah, K.MAX_NAH_SUPPLY) ?? 0n);
                }
            }
            let sender = "";
            for (const inp of (nahTx.inputs || [])) {
                if (inp && inp.address && String(inp.address).toLowerCase() !== targetAddr) {
                    if ((K.parseNonNegBigInt(inp.nah, K.MAX_NAH_SUPPLY) ?? 0n) > 0n || !sender) {
                        sender = String(inp.address).toLowerCase();
                    }
                }
            }
            if (sumPaid > 0n) return { amountNahBig: sumPaid, counterparty: sender };
        }

        if (depthLeft <= 0) return { amountNahBig: 0n, counterparty: "" };
        const parsed = await fetchParsedMempoolTx(txid, 6500);
        if (!parsed) return { amountNahBig: 0n, counterparty: "" };

        let totalVerifiedIn = 0n;
        let counterparty = "";
        for (const inp of parsed.inputs.slice(0, 16)) {
            const prevNahTx = await K.fetchApiJson(`${K.NAH_INDEXER_API}/tx/${inp.txid}`, {}, 5500).catch(() => null);
            if (prevNahTx && Array.isArray(prevNahTx.outputs) && inp.vout < prevNahTx.outputs.length) {
                const prevOut = prevNahTx.outputs[inp.vout];
                const amt = K.parseNonNegBigInt(prevOut && prevOut.nah, K.MAX_NAH_SUPPLY) ?? 0n;
                if (amt > 0n) {
                    totalVerifiedIn += amt;
                    if (!counterparty && prevOut.address) counterparty = String(prevOut.address).toLowerCase();
                }
            } else if (depthLeft > 1) {
                const prevParsed = await fetchParsedMempoolTx(inp.txid, 5500).catch(() => null);
                if (prevParsed && inp.vout < prevParsed.outputs.length) {
                    const anc = await verifyRawTxNahPaidToSpk(inp.txid, prevParsed.outputs[inp.vout].spkHex, depthLeft - 1);
                    if (anc.amountNahBig > 0n) {
                        totalVerifiedIn += anc.amountNahBig;
                        if (!counterparty && prevParsed.outputs[inp.vout].spkHex.startsWith("5120") && prevParsed.outputs[inp.vout].spkHex.length === 68) {
                            counterparty = K.encodeBech32mP2tr(K.hexToBytes(prevParsed.outputs[inp.vout].spkHex.slice(4), 32), "bc");
                        }
                    }
                }
            }
        }

        if (totalVerifiedIn <= 0n) return { amountNahBig: 0n, counterparty: "" };
        const rs = decodeRunestoneNahOutputs(parsed.outputs, totalVerifiedIn);
        if (rs.status === "CENOTAPH") return { amountNahBig: 0n, counterparty: "" };

        let paidBig = 0n;
        for (const [vo, amt] of rs.alloc.entries()) {
            if (amt > 0n && parsed.outputs[vo].spkHex === targetSpkHex) {
                paidBig += amt;
            }
        }
        return { amountNahBig: paidBig, counterparty };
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
        const cleanCold = String(coldAddress || "").trim().toLowerCase();
        if (!K.isValidP2trAddress(cleanCold)) return null;
        const cleanVault = String(vaultAddress || "").trim().toLowerCase();
        const coldSpkHex = K.bytesToHex(K.p2trAddressToSpk(cleanCold));
        const exactBig = BigInt(exactAmountNah || 0n);
        const minBig = BigInt(minAmountNah || 1n);
        const seenBase = (baseline && baseline.seenTxids) ? baseline.seenTxids : new Set();
        const verifiedExitSet = new Set((verifiedVaultExitAmounts || []).map(x => String(x)));

        const amtMatches = (amtBig) => amtBig > 0n && (exactBig > 0n ? amtBig === exactBig : amtBig >= minBig);
        const allowedFromSender = (senderAddr, amtBig) => {
            const cleanS = String(senderAddr || "").trim().toLowerCase();
            if (cleanVault && cleanS === cleanVault) {
                return verifiedExitSet.has(amtBig.toString());
            }
            return cleanS !== cleanCold;
        };

        const [nahSet, mpSet] = await Promise.allSettled([
            K.fetchApiJson(`${K.NAH_INDEXER_API}/address/${encodeURIComponent(cleanCold)}`, {}, 6500),
            K.fetchApiJson(`${K.MEMPOOL_REST_API}/address/${encodeURIComponent(cleanCold)}/txs`, {}, 6500)
        ]);

        const nahData = nahSet.status === "fulfilled" ? nahSet.value : null;
        const mpTxs = (mpSet.status === "fulfilled" && Array.isArray(mpSet.value)) ? mpSet.value : [];

        // 1. Check confirmed nah-core history first (upgrades watched 0-conf txs or catches newly mined txs)
        if (nahData && Array.isArray(nahData.history)) {
            for (const h of nahData.history) {
                if (!h || h.type !== "RECEIVED" || !K.isHexStr(h.txid, 64)) continue;
                const txid = h.txid.toLowerCase();
                if (paidTxids.has(txid)) continue;
                if (seenBase.has(txid) && !watchedMempoolTxids.has(txid)) continue;

                const isConf = !(h.confirmed === false || !h.height || Number(h.height) <= 0);
                if (!isConf) continue;
                const amtBig = K.parseNonNegBigInt(h.amount, K.MAX_NAH_SUPPLY) ?? 0n;
                const cp = String(h.counterparty || "").trim().toLowerCase();
                if (amtMatches(amtBig) && allowedFromSender(cp, amtBig)) {
                    return {
                        txid,
                        amountNahBig: amtBig,
                        confirmed: true,
                        blockHeight: Math.floor(Number(h.height) || 0),
                        counterparty: cp
                    };
                }
            }
        }

        // 2. Check mempool.space txs (confirmed blocks ahead of nah-core's 10s poll first, then new 0-conf mempool txs)
        const candidates = [];
        for (const tx of mpTxs) {
            if (!tx || !K.isHexStr(tx.txid, 64)) continue;
            const txid = tx.txid.toLowerCase();
            if (paidTxids.has(txid)) continue;
            const isConf = Boolean(tx.status && tx.status.confirmed);
            if (seenBase.has(txid) && !watchedMempoolTxids.has(txid)) continue;
            if (!isConf && watchedMempoolTxids.has(txid)) continue;
            const paysCold = Array.isArray(tx.vout) && tx.vout.some(
                v => v && (String(v.scriptpubkey_address || "").toLowerCase() === cleanCold || String(v.scriptpubkey || "").toLowerCase() === coldSpkHex)
            );
            if (!paysCold) continue;
            candidates.push({ tx, txid, isConf });
        }

        candidates.sort((a, b) => (b.isConf ? 1 : 0) - (a.isConf ? 1 : 0));

        for (const cand of candidates.slice(0, 6)) {
            let senderFromVin = "";
            let fromVault = false;
            for (const v of (cand.tx.vin || [])) {
                const inAddr = String(v && v.prevout && v.prevout.scriptpubkey_address || "").trim().toLowerCase();
                if (cleanVault && inAddr === cleanVault) fromVault = true;
                if (!senderFromVin && inAddr && inAddr !== cleanCold) senderFromVin = inAddr;
            }
            const verified = await verifyRawTxNahPaidToSpk(cand.txid, coldSpkHex, 2).catch(() => ({ amountNahBig: 0n, counterparty: "" }));
            const effSender = fromVault ? cleanVault : (senderFromVin || verified.counterparty);
            if (amtMatches(verified.amountNahBig) && allowedFromSender(effSender, verified.amountNahBig)) {
                return {
                    txid: cand.txid,
                    amountNahBig: verified.amountNahBig,
                    confirmed: cand.isConf,
                    blockHeight: cand.isConf ? Math.floor(Number(cand.tx.status.block_height) || 0) : 0,
                    counterparty: effSender
                };
            }
        }
        return null;
    }

    // --- 8. LAYER 1B SELF-TEST HOOK (RUNESTONE, POR TREE & TAPSIGHASH PARITY) ---
    let coreSelfTestPassed = false;

    async function runCoreSelfTest() {
        if (coreSelfTestPassed) return true;

        const testAddr = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
        const spk = K.p2trAddressToSpk(testAddr);
        const rsSpk = encodeNahRunestoneSpk([{ amount: 150000n, vout: 1 }, { amount: 350000n, vout: 2 }], 3);
        const outs = [
            { value: 0n, scriptPubKey: rsSpk },
            { value: 546n, scriptPubKey: spk },
            { value: 546n, scriptPubKey: spk }
        ];
        const alloc = verifyNahConservationGate(outs, 500000n);
        if (alloc.get(1) !== 150000n || alloc.get(2) !== 350000n) {
            throw new Error("Core Runestone conservation self-test failed");
        }
        const badRs = decodeRunestoneNahOutputs([
            { value: 0n, scriptPubKey: new Uint8Array([0x6a, 0x5d, 0x02, 0x02, 0x08]) },
            { value: 546n, scriptPubKey: spk }
        ], 1000n);
        if (badRs.status !== "CENOTAPH") {
            throw new Error("Core Runestone cenotaph guard self-test failed");
        }

        const emptyHashes = await getEmptySubtreeHashes();
        if (!(emptyHashes[0] instanceof Uint8Array) || emptyHashes[0].length !== 32) {
            throw new Error("Core Sparse Merkle-Sum empty tree initialization failed");
        }

        const dummyIn = [{ txid: "11".repeat(32), vout: 0, value: 2000n, sequence: 0xfffffffd, scriptPubKey: spk }];
        const dummyOut = [{ value: 1500n, scriptPubKey: spk }];
        const [sh] = await computeTaprootKeypathSighashes({ inputs: dummyIn, outputs: dummyOut });
        if (!(sh instanceof Uint8Array) || sh.length !== 32) {
            throw new Error("Core BIP-341 TapSighash self-test failed");
        }
        const ser = await serializeSignedTaprootTx({
            inputs: dummyIn,
            outputs: dummyOut,
            schnorrSigs64: [new Uint8Array(64).fill(0x22)]
        });
        const reparsed = await parseUnsignedOrSignedTxHex(ser.rawHex);
        if (reparsed.txid !== ser.txid || reparsed.totalOutSats !== 1500n) {
            throw new Error("Core SegWit v2 wire parser self-test failed");
        }

        coreSelfTestPassed = true;
        return true;
    }

    K.registerCoreSelfTestHook(runCoreSelfTest);

    const coreApi = {
        ...K,
        buildSignedStationAuth,
        verifyPaymentReceipt,
        verifyPorRootEnvelope,
        verifyPorMerkleSumProof,
        verifyPorSeqCoherence,
        encodeNahRunestoneSpk,
        decodeRunestoneNahOutputs,
        verifyNahConservationGate,
        parseUnsignedOrSignedTxHex,
        computeTaprootKeypathSighashes,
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
