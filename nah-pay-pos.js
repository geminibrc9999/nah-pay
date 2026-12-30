// nah-pay-pos.js (v6.8.8) — Layer 3C: Dual-Rail Merchant POS Register, Printable Counter Mat & Public Wallet / Receipt Inspector

(function () {
    "use strict";

    const BUILD_ID = "6.8";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js & nah-pay-pocket.js) must load before nah-pay-pos.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-pos.js");

    const POS_POCKET_POLL_MS = 2800;
    const POS_TIMECHAIN_POLL_MS = 9000;
    const POS_UNSYNCED_INFO_TTL_MS = 10000;
    const FORUM_HASH_RE = /^#?(?:forum|zaps|post(?::|%3a))/i;

    const byId = P.byId;
    const esc = P.esc;

    let appBridge = null;

    // --- 1. MERCHANT REGISTER & PUBLIC INSPECTOR RUNTIME STATE ---
    let activePosStationUrl = K.tryNormalizeStationUrl(P.readStorageStr(P.POS_STATION_KEY), true) || P.DEFAULT_STATION_URL;
    let posStationInfo = null;
    let posUrlBinding = null;
    let posStationHealth = null;
    let lastPosInfoVerifiedAt = 0;
    let lastPosStateSnap = null;

    let posConnectSeq = 0;
    let inFlightPosConnect = null;
    let posFeedRenderSeq = 0;

    let posCheckout = null;
    let posQrFormat = "web";
    let posActiveQrPayload = "";
    let posPollTimer = null;
    let posPollInFlight = false;
    let posPollGen = 0;
    let lastL1PollAtMs = 0;

    let inspectorReturnCtx = null;
    let inspectorLookupSeq = 0;

    const primeAudio = () => {
        if (appBridge && typeof appBridge.primeAudioContext === "function") appBridge.primeAudioContext();
    };

    const playChime = () => {
        if (appBridge && typeof appBridge.playSuccessChime === "function") appBridge.playSuccessChime();
    };

    const switchTab = (tabId, updateHash = true) => {
        if (appBridge && typeof appBridge.openPayTab === "function") {
            appBridge.openPayTab(tabId, updateHash);
        }
    };

    const getActiveTab = () => (
        (appBridge && typeof appBridge.getActiveTabId === "function")
            ? appBridge.getActiveTabId()
            : ""
    );

    const getInspectorTabId = () => (byId("tab-verify") ? "tab-verify" : "tab-pos");
    const isPosTabActive = () => getActiveTab() === "tab-pos";

    const showPosNotice = (htmlMsg, isError = false, scrollIntoView = false) =>
        P.setNoticeBox("pos-notice-box", htmlMsg, isError, scrollIntoView ? "always" : "none");
    const hidePosNotice = () => P.setNoticeBox("pos-notice-box", "");

    const showInspectorNotice = (htmlMsg, isError = false, scrollIntoView = false) =>
        P.setNoticeBox("inspector-notice-box", htmlMsg, isError, scrollIntoView ? "always" : "none");
    const hideInspectorNotice = () => P.setNoticeBox("inspector-notice-box", "");

    // --- 2. MERCHANT REGISTER STATION CONNECTION & TELEMETRY ---
    const getActivePosStationUrl = () => activePosStationUrl;

    function getPosRegisterGate() {
        if (!posStationInfo) {
            return {
                ok: false,
                coldAddr: "",
                reason: navigator.onLine === false
                    ? "No internet connection — reconnect to load your Merchant Register."
                    : "Connect to your Station above to load your Merchant Register."
            };
        }
        if (posUrlBinding && !posUrlBinding.ok) {
            return { ok: false, coldAddr: "", reason: posUrlBinding.reason };
        }
        const h = posStationHealth || {};
        if (!h.proofsOk || h.confirmedDeficit) {
            return { ok: false, coldAddr: "", reason: h.reason || "Station 1-for-1 reserve check failed." };
        }
        if (posStationInfo.indexer_synced === false) {
            return {
                ok: false,
                coldAddr: "",
                reason: String(posStationInfo.status_note || "Station is catching up with the latest Bitcoin timechain block.")
            };
        }
        const rawCold = P.getStationColdAddress(posStationInfo);
        const validCold = P.getValidStationColdAddress(posStationInfo);
        if (!validCold) {
            const isNums = Boolean(rawCold && rawCold === K.getNumsColdAddress());
            return {
                ok: false,
                coldAddr: "",
                reason: isNums
                    ? "This Station is using the default unspendable placeholder cold address — configure --cold-address bc1p... on the Station to accept Merchant Register payments."
                    : "This Station has not configured a valid bc1p... shop cold register address."
            };
        }
        return { ok: true, coldAddr: validCold, reason: "" };
    }

    function renderPosTelemetryUi() {
        const subEl = byId("pos-station-sub");
        const vEl = byId("pos-metric-vault");
        const oEl = byId("pos-metric-owed");
        const fEl = byId("pos-metric-fee");
        const coldEl = byId("pos-cold-addr-display");

        if (!posStationInfo) {
            if (vEl) vEl.textContent = "—";
            if (oEl) oEl.textContent = "—";
            if (fEl) fEl.textContent = "—";
            if (coldEl) coldEl.textContent = "Connect a Station above...";
            return;
        }

        const vTc = posStationHealth && posStationHealth.vaultTimechain;
        const vaultBig = (vTc && vTc.reachable)
            ? (vTc.totalBackedVaultNah ?? vTc.confirmedVaultNah ?? 0n)
            : K.nahBig(posStationInfo.vault_nahs);
        const porRoot = (lastPosStateSnap && lastPosStateSnap.por_proof) || posStationInfo.por_root;
        const owedBig = K.nahBig((porRoot && porRoot.por_total_liabilities_nah) ?? posStationInfo.pocket_liabilities_nahs);
        const ppm = Number((posStationInfo.fee_schedule && posStationInfo.fee_schedule.send_fee_ppm) ?? 1);

        if (vEl) vEl.textContent = vaultBig.toLocaleString("en-US");
        if (oEl) oEl.textContent = owedBig.toLocaleString("en-US");
        if (fEl) fEl.textContent = P.formatFeeRatePlain(ppm);

        const validCold = P.getValidStationColdAddress(posStationInfo);
        if (coldEl) {
            if (validCold) {
                P.setHtmlIfChanged(coldEl, P.formatAddressHighlight(validCold));
            } else {
                P.setHtmlIfChanged(coldEl, `<span class="txt-purple fw-700">Placeholder Cold Address (Set --cold-address bc1p...)</span>`);
            }
        }

        if (!subEl) return;
        const statusDesc = P.describeStationStatus({
            currentUrl: activePosStationUrl,
            stationInfo: posStationInfo,
            urlBind: posUrlBinding,
            health: posStationHealth,
            switchAttr: "data-switch-pos-station",
            switchLabel: "SWITCH TO VERIFIED REGISTER STATION"
        });
        P.setHtmlIfChanged(subEl, statusDesc.posHeadHtml + statusDesc.fixBtnHtml);
    }

    async function connectPosStation(rawUrl, isBootAuto = false, isManualSwitch = false) {
        const inp = byId("pos-station-input");
        const subEl = byId("pos-station-sub");
        const connectBtn = byId("btn-pos-connect");

        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePosStationUrl, true);
        } catch (err) {
            if (inp) inp.value = activePosStationUrl;
            if (!posStationInfo && subEl) {
                P.setHtmlIfChanged(subEl, `<span class="txt-purple fw-700">⚠️ ${esc(err.message)}</span>`);
            }
            if (isManualSwitch) showPosNotice("⚠️ " + esc(err.message), true);
            return false;
        }

        if (!K.canSwitchToStationUrl(normUrl, P.getActivePocketStationUrl())) {
            if (inp) inp.value = activePosStationUrl;
            if (isManualSwitch) showPosNotice("⚠️ Localhost Station addresses cannot be used from a public web page.", true);
            return false;
        }

        if (inFlightPosConnect && inFlightPosConnect.url === normUrl && (!isManualSwitch || inFlightPosConnect.isManual)) {
            return await inFlightPosConnect.promise;
        }

        const mySeq = ++posConnectSeq;
        const reqStartMs = Date.now();
        const prevUrl = activePosStationUrl;
        const hadExisting = Boolean(posStationInfo);
        const stationChanged = normUrl !== prevUrl;

        if (inp) inp.value = normUrl;
        if (subEl) subEl.textContent = `Connecting Register to ${P.formatShopChipLabel(normUrl)} & verifying 1-for-1 Vault reserves...`;
        if (!isBootAuto && connectBtn) {
            connectBtn.disabled = true;
            connectBtn.textContent = "CHECKING...";
        }

        const taskPromise = (async () => {
            try {
                const bundle = await P.fetchAndVerifyStationBundle(normUrl, Boolean(isManualSwitch), reqStartMs);
                if (!bundle || mySeq !== posConnectSeq) {
                    if (mySeq === posConnectSeq) {
                        if (inp) inp.value = activePosStationUrl;
                        renderPosTelemetryUi();
                    }
                    return false;
                }

                if (stationChanged) {
                    clearPosCheckoutStage(false);
                    lastPosStateSnap = null;
                    P.resetReceiptListExpansion("pos-history-list");
                }

                activePosStationUrl = normUrl;
                if (inp) inp.value = normUrl;
                posStationInfo = bundle.info;
                posUrlBinding = bundle.urlBind;
                posStationHealth = { ...bundle.health, vaultTimechain: bundle.vaultStatus };
                lastPosInfoVerifiedAt = Date.now();

                P.maybePersistVerifiedStation(P.POS_STATION_KEY, normUrl, bundle.urlBind, bundle.health);
                renderPosTelemetryUi();
                if (isManualSwitch) hidePosNotice();

                await refreshPosRegisterFeed(isManualSwitch);
                return true;
            } catch (err) {
                if (mySeq !== posConnectSeq) return false;
                const errTxt = (err && err.message) || "Could not connect to Register Station";
                if (inp) inp.value = prevUrl;
                renderPosTelemetryUi();
                if (hadExisting && stationChanged) {
                    showPosNotice(
                        `❌ Could not switch Register to <strong>${esc(P.formatShopChipLabel(normUrl))}</strong> (${esc(errTxt)}) — stayed on <strong>${esc(P.formatShopChipLabel(prevUrl))}</strong>.`,
                        true
                    );
                } else {
                    if (subEl) P.setHtmlIfChanged(subEl, `<span class="txt-purple fw-700">❌ ${esc(errTxt)}</span>`);
                    if (isManualSwitch) showPosNotice("❌ " + esc(errTxt), true);
                }
                return false;
            } finally {
                if (mySeq === posConnectSeq && connectBtn) {
                    connectBtn.disabled = false;
                    connectBtn.textContent = "CONNECT REGISTER";
                }
                if (inFlightPosConnect && inFlightPosConnect.seq === mySeq) inFlightPosConnect = null;
            }
        })();

        inFlightPosConnect = { seq: mySeq, url: normUrl, isManual: Boolean(isManualSwitch), promise: taskPromise };
        return await taskPromise;
    }

    // --- 3. DUAL-RAIL CHECKOUT QR STAGE, COUNTER MAT & LIVE SETTLEMENT WATCHER ---
    function stopPosPolling() {
        posPollGen++;
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
    }

    function scheduleNextPosPoll(delayMs = POS_POCKET_POLL_MS) {
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
        if (!posCheckout || posCheckout.paidSettled || document.hidden || !isPosTabActive()) return;
        const myGen = posPollGen;
        posPollTimer = setTimeout(() => {
            if (myGen !== posPollGen) return;
            pollActivePosCheckout().catch(() => {});
        }, Math.max(800, Number(delayMs) || POS_POCKET_POLL_MS));
    }

    function syncPosQrStageDom() {
        if (!posCheckout) return;
        posActiveQrPayload = P.renderQrModeStage({
            format: posQrFormat,
            webBtn: byId("btn-pos-qr-web"),
            rawBtn: byId("btn-pos-qr-raw"),
            svgSlot: byId("pos-qr-svg"),
            uriEl: byId("pos-qr-uri"),
            rawNahUri: posCheckout.rawNahUri,
            webUri: posCheckout.webUri,
            copyBtn: byId("btn-pos-copy-uri"),
            webCopyLabel: "📋 COPY WEB PAYMENT LINK",
            rawCopyLabel: "📋 COPY RAW nah: URI"
        });
    }

    function clearPosCheckoutStage(clearInputs = false) {
        stopPosPolling();
        posCheckout = null;
        posActiveQrPayload = "";
        P.hideAndClearElements("pos-paid-stage", "pos-static-paid-banner");
        const qrStage = byId("pos-qr-stage");
        if (qrStage) qrStage.style.display = "none";
        const svgSlot = byId("pos-qr-svg");
        if (svgSlot) {
            delete svgSlot.dataset.qrPayload;
            svgSlot.innerHTML = "";
        }
        const resetBtn = byId("btn-pos-reset-qr");
        if (resetBtn) resetBtn.style.display = "none";
        if (clearInputs) {
            const amtInp = byId("pos-amount-input");
            const memoInp = byId("pos-memo-input");
            if (amtInp) amtInp.value = "";
            if (memoInp) memoInp.value = "";
        }
    }

    function collectVerifiedVaultExitAmounts(stSnap, coldAddr) {
        const out = new Set();
        if (!stSnap || typeof stSnap !== "object") return [];
        const cleanCold = K.normLower(coldAddr);
        for (const w of (stSnap.pending_withdrawals || [])) {
            if (w && (!w.recipient_address || K.normLower(w.recipient_address) === cleanCold)) {
                const a = K.nahBig(w.amount_nah);
                if (a > 0n) out.add(a.toString());
            }
        }
        for (const tx of (stSnap.recent_transfers || [])) {
            if (!tx) continue;
            const rail = String(tx.rail || "").toUpperCase();
            if ((rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") && K.normLower(tx.recipient_address) === cleanCold) {
                const a = K.nahBig(tx.amount_nah);
                if (a > 0n) out.add(a.toString());
            }
        }
        return Array.from(out);
    }

    async function armPosCheckout(mode = "invoice") {
        primeAudio();
        hidePosNotice();

        if (!posStationInfo && navigator.onLine !== false) {
            const ok = await connectPosStation(activePosStationUrl, false, true);
            if (!ok) return false;
        }

        const gate = getPosRegisterGate();
        if (!gate.ok) {
            showPosNotice(`🛡️ <strong>Register Paused:</strong> ${esc(gate.reason)}`, true, true);
            return false;
        }

        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const cleanMemo = K.truncateUtf8Str((memoInp && memoInp.value) || "", 60);
        const isStatic = mode === "static";

        let amtBig = 0n;
        if (!isStatic) {
            const parsedAmt = K.parseStrictNahAmount(amtInp && amtInp.value);
            if (!parsedAmt) {
                showPosNotice("⚠️ Enter a whole-number nahs amount for this checkout (or tap <strong>🖨️ COUNTER MAT QR</strong> for an open-amount tip/counter sign).", true, true);
                if (amtInp) amtInp.focus();
                return false;
            }
            const minTapBig = P.getPolicyBound(posStationInfo, "min_transfer_nah", 100n);
            const maxPayBig = P.getPolicyBound(posStationInfo, "max_payment_nahs", K.MAX_NAH_SUPPLY);
            if (parsedAmt < minTapBig) {
                showPosNotice(`⚠️ Minimum checkout amount on this Station is <strong>${esc(K.formatNahInt(minTapBig))}</strong>.`, true, true);
                return false;
            }
            if (parsedAmt > maxPayBig) {
                showPosNotice(`⚠️ Checkout amount exceeds this Station's single-payment limit (<strong>${esc(K.formatNahInt(maxPayBig))}</strong>).`, true, true);
                return false;
            }
            amtBig = parsedAmt;
        }

        const coldAddr = gate.coldAddr;
        const myStUrl = activePosStationUrl;
        const stInfo = posStationInfo;
        const rawNahUri = K.encodeNahPaymentUri({
            recipientAddress: coldAddr,
            amountNah: amtBig,
            stationUrl: myStUrl,
            memo: cleanMemo
        });
        const webUri = K.encodeNahWebQrUrl(rawNahUri);

        stopPosPolling();
        const myGen = ++posPollGen;

        const [coldSnapRes, l1BaseRes] = await Promise.allSettled([
            P.fetchStationJson(myStUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 8500),
            K.snapshotColdAddressBaseline(coldAddr)
        ]);
        if (myGen !== posPollGen) return false;

        const baselineTransferIds = new Set();
        let baselineReady = false;
        if (coldSnapRes.status === "fulfilled" && coldSnapRes.value && typeof coldSnapRes.value === "object") {
            lastPosStateSnap = coldSnapRes.value;
            baselineReady = true;
            for (const tx of (coldSnapRes.value.recent_transfers || [])) {
                const tid = K.normLower(tx && tx.transfer_id);
                if (tid) baselineTransferIds.add(tid);
            }
        }
        const l1Baseline = l1BaseRes.status === "fulfilled"
            ? l1BaseRes.value
            : { ok: false, txids: new Set(), startedAtSec: Math.floor(Date.now() / 1000), startTipHeight: 0 };

        const armedServerSec = Math.floor(Date.now() / 1000) + P.getServerClockOffsetSec(myStUrl);

        posCheckout = {
            mode: isStatic ? "static" : "invoice",
            stationUrl: myStUrl,
            coldAddress: coldAddr,
            vaultAddress: K.normLower(stInfo.vault_address),
            stationPubkeyHex: K.cleanHex64(stInfo.station_pubkey_hex),
            amountNahBig: amtBig,
            memo: cleanMemo,
            rawNahUri,
            webUri,
            armedAtMs: Date.now(),
            armedServerSec,
            baselineReady,
            baselineTransferIds,
            l1Baseline,
            watchedMempoolTxids: new Set(),
            paidTxids: new Set(),
            paidTransferIds: new Set(),
            staticTapBannerItems: [],
            paidSettled: false
        };

        P.hideAndClearElements("pos-paid-stage", "pos-static-paid-banner");
        const qrStage = byId("pos-qr-stage");
        const headEl = byId("pos-qr-headline");
        const pillEl = byId("pos-qr-status-pill");
        const resetBtn = byId("btn-pos-reset-qr");

        if (headEl) {
            const memoSuffix = cleanMemo ? ` • ${cleanMemo}` : "";
            headEl.textContent = isStatic
                ? `🏪 COUNTER MAT QR (ANY AMOUNT${memoSuffix})`
                : `⚡ COLLECT ${K.formatNahInt(amtBig)}${memoSuffix}`;
        }
        if (pillEl) {
            pillEl.className = "pill-badge pill-green mb-0";
            pillEl.textContent = isStatic
                ? "📡 LISTENING FOR CUSTOMER ZAPS & TIMECHAIN TAPS..."
                : "📡 AWAITING PAYMENT (INSTANT ZAP OR BITCOIN TIMECHAIN)...";
        }
        if (qrStage) qrStage.style.display = "block";
        if (resetBtn) resetBtn.style.display = "inline-flex";

        syncPosQrStageDom();
        P.scrollElementIntoViewSmooth(qrStage || "pos-qr-svg", "nearest");

        lastL1PollAtMs = 0;
        scheduleNextPosPoll(1800);
        if (baselineReady && lastPosStateSnap) {
            renderPosFeedFromSnapshot(lastPosStateSnap, myStUrl, stInfo).catch(() => {});
        }
        return true;
    }

    function renderInvoiceSettledStage({ headline, matchCode = "", amountBig, detailHtml }) {
        const qrStage = byId("pos-qr-stage");
        const paidEl = byId("pos-paid-stage");
        if (qrStage) qrStage.style.display = "none";
        if (!paidEl) return;

        const itemHtml = P.renderPaidBannerItemHtml({
            headline: `${headline} (+${K.formatNahInt(amountBig)})`,
            matchCode,
            detailHtml
        });
        paidEl.style.display = "block";
        P.setHtmlIfChanged(paidEl, `
            ${itemHtml}
            <div class="btn-row mt-2">
                <button type="button" class="btn-primary btn-compact" data-pos-new-sale="1">⚡ NEW SALE</button>
            </div>
        `);
        P.scrollElementIntoViewSmooth(paidEl, "nearest");
    }

    async function renderPosFeedFromSnapshot(stSnap, myStUrl, stInfo) {
        const myRenderSeq = ++posFeedRenderSeq;
        const pendBox = byId("pos-pending-box");
        const histEl = byId("pos-history-list");
        const coldAddr = P.getValidStationColdAddress(stInfo);

        if (pendBox) {
            const pendHtml = P.renderPendingSettlementsHtml({
                pendingDeposits: stSnap && stSnap.pending_deposits,
                pendingWithdrawals: stSnap && stSnap.pending_withdrawals,
                allowCancelPrep: false,
                showExplorerLinks: true,
                includeSeconds: true
            });
            if (!pendHtml) {
                P.hideAndClearElements(pendBox);
            } else {
                pendBox.style.display = "block";
                P.setHtmlIfChanged(pendBox, `<div class="sub-heading">⏳ INCOMING / OUTGOING TIMECHAIN SETTLEMENTS</div>${pendHtml}`);
            }
        }

        if (!histEl || !coldAddr) return;
        await P.renderVerifiedReceiptList({
            containerEl: histEl,
            txList: stSnap && stSnap.recent_transfers,
            limit: 12,
            maxLimit: 50,
            stationPubkeyHex: stInfo && stInfo.station_pubkey_hex,
            stationUrl: myStUrl,
            emptyHtml: "No verified register payments yet on this Station.",
            includeSeconds: true,
            isStaleFn: () => (myRenderSeq !== posFeedRenderSeq || myStUrl !== activePosStationUrl),
            describeTxFn: (tx) => P.describeWalletTransferRow(tx, coldAddr, {
                coldAddress: coldAddr,
                forumRefs: (stSnap && stSnap.forum_refs) || null,
                stationUrl: myStUrl
            })
        });
    }

    async function refreshPosRegisterFeed(isManual = false) {
        const histEl = byId("pos-history-list");
        if (navigator.onLine === false) {
            if (isManual) showPosNotice("⚠️ Offline — reconnect to refresh your Register receipts.", true);
            return false;
        }
        if (!posStationInfo) {
            const ok = await connectPosStation(activePosStationUrl, !isManual, isManual);
            return Boolean(ok);
        }

        const gate = getPosRegisterGate();
        if (!gate.coldAddr) {
            if (histEl) {
                P.setHtmlIfChanged(histEl, `<span class="txt-purple fw-700">${esc(gate.reason)}</span>`);
            }
            return false;
        }

        const myStUrl = activePosStationUrl;
        const coldAddr = gate.coldAddr;
        const reqStartMs = Date.now();
        const shouldRefreshInfo = P.shouldRefreshStationInfo(
            posStationInfo, lastPosInfoVerifiedAt, isManual, POS_UNSYNCED_INFO_TTL_MS, reqStartMs
        );

        try {
            const { stSnap, freshInfo, freshUrlBind, infoRootCheck } = await P.fetchStateAndFreshInfo({
                stationUrl: myStUrl,
                address: coldAddr,
                curStationInfo: posStationInfo,
                shouldRefreshInfo,
                requestStartedAtMs: reqStartMs
            });
            if (myStUrl !== activePosStationUrl) return false;

            if (P.hasStationIdentityChanged(posStationInfo, freshInfo) || P.hasStationIdentityChanged(posStationInfo, stSnap)) {
                clearPosCheckoutStage(false);
                const alertReason = "Station changed its signing key or Bitcoin timechain Vault address while your Register was open.";
                posStationHealth = {
                    proofsOk: false, equivocation: true, confirmedDeficit: false,
                    explorerOfflineOnly: false, reserveHealthy: false, reason: alertReason
                };
                renderPosTelemetryUi();
                showPosNotice(`🚨 <strong>Security Alert:</strong> ${esc(alertReason)}`, true, true);
                return false;
            }

            if (freshInfo) {
                posStationInfo = freshInfo;
                posUrlBinding = freshUrlBind || K.inspectStationUrlBinding(myStUrl, freshInfo.public_url);
                lastPosInfoVerifiedAt = Date.now();
            }

            const expLiabBig = K.nahBig(
                (stSnap.pocket_sync && stSnap.pocket_sync.pocket_nahs) ??
                (stSnap.pocket_bounds && stSnap.pocket_bounds.pocket_nahs) ??
                (stSnap.por_proof && stSnap.por_proof.liability_nah) ?? 0
            );
            const { vaultStatus, health } = await P.verifyWalletStateSnapshot({
                stationUrl: myStUrl,
                stationInfo: posStationInfo,
                urlBind: posUrlBinding,
                address: coldAddr,
                stateSnap: stSnap,
                expectedLiabilityBig: expLiabBig,
                infoRootCheck,
                requestStartedAtMs: reqStartMs,
                forceVaultRefresh: Boolean(isManual),
                nonBlockingVaultRefresh: !isManual
            });
            if (myStUrl !== activePosStationUrl) return false;

            lastPosStateSnap = stSnap;
            posStationHealth = { ...health, vaultTimechain: vaultStatus };
            renderPosTelemetryUi();
            await renderPosFeedFromSnapshot(stSnap, myStUrl, posStationInfo);
            if (isManual) hidePosNotice();
            return true;
        } catch (err) {
            if (isManual) {
                showPosNotice("❌ " + esc((err && err.message) || "Could not refresh Register receipts"), true);
            }
            return false;
        }
    }

    async function pollActivePosCheckout() {
        if (posPollInFlight || !posCheckout || posCheckout.paidSettled || document.hidden || !isPosTabActive()) return;
        if (navigator.onLine === false) {
            scheduleNextPosPoll(POS_POCKET_POLL_MS * 2);
            return;
        }

        const myGen = posPollGen;
        const ck = posCheckout;
        posPollInFlight = true;

        try {
            const ok = await refreshPosRegisterFeed(false);
            if (myGen !== posPollGen || posCheckout !== ck || ck.paidSettled) return;

            if (!posStationHealth || !posStationHealth.proofsOk || posStationHealth.confirmedDeficit) {
                const pillEl = byId("pos-qr-status-pill");
                if (pillEl) {
                    pillEl.className = "pill-badge pill-orange mb-0";
                    pillEl.textContent = "🚨 RESERVE ALERT — CHECK STATION BACKING";
                }
                scheduleNextPosPoll(POS_POCKET_POLL_MS * 2);
                return;
            }

            if (ok && lastPosStateSnap && Array.isArray(lastPosStateSnap.recent_transfers)) {
                const txs = lastPosStateSnap.recent_transfers;
                if (!ck.baselineReady) {
                    for (const tx of txs) {
                        const tid = K.normLower(tx && tx.transfer_id);
                        const created = Number((tx && tx.created_at) || 0);
                        if (tid && created > 0 && created < (ck.armedServerSec - 5)) {
                            ck.baselineTransferIds.add(tid);
                        }
                    }
                    ck.baselineReady = true;
                }

                const newHits = [];
                for (const tx of txs) {
                    if (!tx || String(tx.rail || "").trim().toUpperCase() !== "POCKET_TO_POCKET") continue;
                    if (K.normLower(tx.recipient_address) !== ck.coldAddress) continue;
                    const tid = K.normLower(tx.transfer_id);
                    if (!K.isHexStr(tid, 32) || ck.baselineTransferIds.has(tid) || ck.paidTransferIds.has(tid)) continue;
                    const created = Number(tx.created_at || 0);
                    if (created > 0 && created < (ck.armedServerSec - 15)) {
                        ck.baselineTransferIds.add(tid);
                        continue;
                    }
                    const amtBig = K.nahBig(tx.amount_nah);
                    if (ck.mode === "invoice" ? (amtBig !== ck.amountNahBig) : (amtBig <= 0n)) continue;
                    if (!(await K.verifyPaymentReceipt(tx, ck.stationPubkeyHex))) continue;
                    if (myGen !== posPollGen || posCheckout !== ck) return;
                    newHits.push({ tx, tid, amtBig });
                    if (ck.mode === "invoice") break;
                }

                if (newHits.length > 0) {
                    playChime();
                    if (ck.mode === "invoice") {
                        const hit = newHits[0];
                        ck.paidTransferIds.add(hit.tid);
                        ck.paidSettled = true;
                        stopPosPolling();
                        const matchCode = K.formatReceiptMatchCode(hit.tid);
                        const sender = K.normLower(hit.tx.sender_address);
                        const proofBtn = P.renderReceiptProofAnchorHtml(ck.stationUrl, hit.tid, true);
                        renderInvoiceSettledStage({
                            headline: "✅ PAID INSTANTLY",
                            matchCode,
                            amountBig: hit.amtBig,
                            detailHtml: `From <span class="mono">${P.shortAddress(sender)}</span> • ${esc(P.formatLocalTime(hit.tx.created_at, true))} • Signed Receipt ✓${proofBtn}`
                        });
                        return;
                    }

                    const bannerEl = byId("pos-static-paid-banner");
                    for (const hit of newHits.reverse()) {
                        ck.paidTransferIds.add(hit.tid);
                        const matchCode = K.formatReceiptMatchCode(hit.tid);
                        const sender = K.normLower(hit.tx.sender_address);
                        const proofBtn = P.renderReceiptProofAnchorHtml(ck.stationUrl, hit.tid, true);
                        P.prependPaidBannerTap(ck.staticTapBannerItems, bannerEl, {
                            headline: `✅ +${K.formatNahInt(hit.amtBig)} RECEIVED`,
                            matchCode,
                            detailHtml: `From <span class="mono">${P.shortAddress(sender)}</span> • ${esc(P.formatLocalTime(hit.tx.created_at, true))}${proofBtn}`
                        });
                    }
                }
            }

            const nowMs = Date.now();
            if (!ck.paidSettled && (nowMs - lastL1PollAtMs) >= POS_TIMECHAIN_POLL_MS) {
                lastL1PollAtMs = nowMs;
                const exitAmts = collectVerifiedVaultExitAmounts(lastPosStateSnap, ck.coldAddress);
                const l1Hit = await K.detectColdAddressMempoolNah({
                    coldAddress: ck.coldAddress,
                    vaultAddress: ck.vaultAddress,
                    exactAmountNah: ck.mode === "invoice" ? ck.amountNahBig : 0n,
                    minAmountNah: 1n,
                    baseline: ck.l1Baseline,
                    watchedMempoolTxids: ck.watchedMempoolTxids,
                    paidTxids: ck.paidTxids,
                    verifiedVaultExitAmounts: exitAmts
                });
                if (myGen !== posPollGen || posCheckout !== ck || ck.paidSettled) return;

                if (l1Hit && l1Hit.txid) {
                    playChime();
                    const txLink = P.timechainTxLinkHtml(l1Hit.txid, "nahkahmotors.com ↗", "zap-mini-btn");
                    const peerTxt = l1Hit.counterparty ? `From <span class="mono">${P.shortAddress(l1Hit.counterparty)}</span> • ` : "";

                    if (ck.mode === "invoice") {
                        if (l1Hit.confirmed) {
                            ck.paidTxids.add(l1Hit.txid);
                            ck.paidSettled = true;
                            stopPosPolling();
                            renderInvoiceSettledStage({
                                headline: "✅ CONFIRMED ON BITCOIN TIMECHAIN",
                                amountBig: l1Hit.amountNahBig,
                                detailHtml: `${peerTxt}Block #${esc(l1Hit.blockHeight || "Confirmed")} • ${txLink}`
                            });
                            return;
                        }
                        ck.watchedMempoolTxids.add(l1Hit.txid);
                        const pillEl = byId("pos-qr-status-pill");
                        if (pillEl) {
                            pillEl.className = "pill-badge pill-amber mb-0";
                            pillEl.textContent = `⛓️ TIMECHAIN TX DETECTED (+${K.formatNahInt(l1Hit.amountNahBig)} CONFIRMING)...`;
                        }
                        showPosNotice(
                            `⛓️ <strong>Bitcoin Timechain Payment Detected (+${esc(K.formatNahInt(l1Hit.amountNahBig))})!</strong> ${peerTxt}TxID <span class="mono">${esc(l1Hit.txid.slice(0, 12))}...</span> ${txLink} — waiting for block confirmation.`,
                            false,
                            true
                        );
                    } else {
                        if (l1Hit.confirmed) ck.paidTxids.add(l1Hit.txid);
                        else ck.watchedMempoolTxids.add(l1Hit.txid);
                        P.prependPaidBannerTap(ck.staticTapBannerItems, byId("pos-static-paid-banner"), {
                            headline: l1Hit.confirmed
                                ? `⛓️ +${K.formatNahInt(l1Hit.amountNahBig)} CONFIRMED ON TIMECHAIN`
                                : `⛓️ +${K.formatNahInt(l1Hit.amountNahBig)} IN MEMPOOL (CONFIRMING)`,
                            detailHtml: `${peerTxt}TxID <span class="mono">${esc(l1Hit.txid.slice(0, 12))}...</span> ${txLink}`
                        });
                    }
                }
            }
        } finally {
            posPollInFlight = false;
            if (myGen === posPollGen && posCheckout === ck && !ck.paidSettled) {
                scheduleNextPosPoll(POS_POCKET_POLL_MS);
            }
        }
    }

    // --- 4. PUBLIC WALLET & RECEIPT INSPECTOR (RECEIPT, #XXX-XXX CODE, P2TR POR AUDIT & RETURN BAR) ---
    function describeInspectorReturnButton(ctx) {
        if (!ctx || typeof ctx !== "object") return null;
        const hash = String(ctx.hash || "").trim();
        const tabId = String(ctx.tabId || "").trim();
        if (tabId === "tab-zaps" || FORUM_HASH_RE.test(hash)) {
            return { label: "⬅ BACK TO SIGNAL FORUM", isForum: true, tabId: "tab-zaps", hash };
        }
        if (tabId === "tab-pocket") {
            return { label: "⬅ BACK TO POCKET", isForum: false, tabId: "tab-pocket", hash };
        }
        if (tabId === "tab-pos" && getInspectorTabId() !== "tab-pos") {
            return { label: "⬅ BACK TO MERCHANT REGISTER", isForum: false, tabId: "tab-pos", hash };
        }
        return null;
    }

    function renderInspectorBackBar() {
        const bar = byId("inspector-back-bar");
        if (!bar) return;
        const meta = describeInspectorReturnButton(inspectorReturnCtx);
        if (!meta) {
            P.hideAndClearElements(bar);
            return;
        }
        bar.style.display = "flex";
        P.setHtmlIfChanged(bar, `
            <button type="button" class="btn-cream btn-compact" data-inspector-back="1">${esc(meta.label)}</button>
        `);
    }

    function handleInspectorReturnBack() {
        const meta = describeInspectorReturnButton(inspectorReturnCtx);
        inspectorReturnCtx = null;
        renderInspectorBackBar();
        if (!meta) return;

        if (meta.isForum) {
            const F = window.NahPayForum;
            const route = (F && typeof F.parseForumHashRoute === "function")
                ? F.parseForumHashRoute(meta.hash, P.getActivePocketStationUrl())
                : null;
            if (route && !route.stationBlocked && F && typeof F.openForumThread === "function") {
                switchTab("tab-zaps", false);
                F.openForumThread(route.postId, route.commentId, true, route.stationUrl);
                return;
            }
            switchTab("tab-zaps", true);
            return;
        }
        switchTab(meta.tabId, true);
    }

    function renderSingleReceiptCardHtml(rcpt, sigOk, stUrl, stInfo, forumRef = null) {
        const tid = K.normLower(rcpt && rcpt.transfer_id);
        const matchCode = K.formatReceiptMatchCode(tid);
        const rail = String((rcpt && rcpt.rail) || "").trim().toUpperCase();
        const sender = K.normLower(rcpt && rcpt.sender_address);
        const recip = K.normLower(rcpt && rcpt.recipient_address);
        const amtBig = K.nahBig(rcpt && rcpt.amount_nah);
        const feeBig = K.nahBig(rcpt && rcpt.operator_fee_nah);
        const stSatsBig = K.nahBig(rcpt && rcpt.station_fee_sats);
        const proofUrl = P.buildReceiptProofUrl(stUrl, tid);
        const stAttr = stUrl ? ` data-inspect-station="${esc(stUrl)}"` : "";

        const canZapAddr = (addr) => K.isValidP2trAddress(addr) && !K.getForbiddenRecipientReason(addr, stInfo);
        const addrLineHtml = (label, addr) => {
            const zapUri = canZapAddr(addr) ? K.encodeNahPaymentUri({ recipientAddress: addr, stationUrl: stUrl }) : "";
            const zapBtn = zapUri ? ` <button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP</button>` : "";
            return `
                <div class="mt-2">
                    <span class="txt-muted fs-xs fw-700">${esc(label)}:</span>
                    <div class="mono fs-xs" style="word-break:break-all;">${P.formatAddressHighlight(addr)}</div>
                    <div class="btn-row mt-1">
                        <button type="button" class="zap-mini-btn" data-inspect-query="${esc(addr)}"${stAttr}>🔎 Inspect Wallet</button>
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(addr)}">📋 Copy</button>
                        ${P.timechainAddrLinkHtml(addr, "⛓️ Explorer ↗", "zap-mini-btn")}${zapBtn}
                    </div>
                </div>
            `;
        };

        let forumLinkHtml = "";
        const fPid = K.normLower((forumRef && forumRef.post_id) || (rcpt && rcpt.board_post_id));
        const fCid = K.normLower((forumRef && forumRef.comment_id) || (rcpt && rcpt.board_comment_id));
        if (fPid && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(fPid)) {
            const stSuffix = (stUrl && stUrl !== P.DEFAULT_STATION_URL) ? `@${encodeURIComponent(stUrl)}` : "";
            const hrefHash = `#post:${fPid}${fCid ? ":" + fCid : ""}${stSuffix}`;
            const cmtAttr = fCid ? ` data-signal-focus-comment="${esc(fCid)}"` : "";
            const fStAttr = stUrl ? ` data-signal-station="${esc(stUrl)}"` : "";
            const fTitle = K.truncateUtf8Str((forumRef && forumRef.post_title) || fPid, 56);
            forumLinkHtml = `
                <div class="mt-2">
                    • Signal Forum Link: <a href="${esc(hrefHash)}" class="signal-rich-link fw-700" data-signal-open-thread="${esc(fPid)}"${cmtAttr}${fStAttr}>${esc(fTitle)} &rarr;</a>
                </div>
            `;
        }

        const sigBadge = sigOk
            ? `<span class="pill-badge pill-green mb-0">✓ BIP-340 SCHNORR SIGNATURE VERIFIED</span>`
            : `<span class="pill-badge pill-orange mb-0">🚨 INVALID RECEIPT SIGNATURE</span>`;

        return `
            <div class="notice-box">
                <div class="flex-between mb-2">
                    <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                    ${sigBadge}
                </div>
                <div class="mono fs-lg fw-700 txt-blue mb-1">${esc(K.formatNahInt(amtBig))}</div>
                <div class="fs-xs">
                    <div>• Settlement Rail: <strong class="mono">${esc(rail || "UNKNOWN")}</strong></div>
                    <div>• Operator Fee: <strong>${esc(K.formatNahInt(feeBig))}</strong>${stSatsBig > 0n ? ` • Exit Fee: <strong>${esc(K.formatSatsInt(stSatsBig))}</strong>` : ""}</div>
                    <div>• Timestamp: <strong>${esc(P.formatLocalTime(rcpt && rcpt.created_at, true))}</strong></div>
                    <div>• Verified Station: <strong>${esc(P.formatShopChipLabel(stUrl))}</strong></div>
                    ${forumLinkHtml}
                    <div class="mt-2">
                        • Full Receipt ID: <span class="mono">${esc(tid)}</span>
                        <div class="btn-row mt-1">
                            <button type="button" class="zap-mini-btn" data-copy-text="${esc(tid)}">📋 COPY RECEIPT ID</button>
                            ${proofUrl ? `<button type="button" class="zap-mini-btn" data-copy-text="${esc(proofUrl)}">🔗 COPY PROOF URL</button>` : ""}
                        </div>
                    </div>
                    ${addrLineHtml("Sender", sender)}
                    ${addrLineHtml("Recipient", recip)}
                </div>
            </div>
        `;
    }

    async function runPublicInspection(rawQueryOverride = "", stationOverride = "") {
        const qInp = byId("inspector-query-input");
        const stInp = byId("inspector-station-input");
        const slotEl = byId("inspector-result-slot");
        const histEl = byId("inspector-history-list");
        if (!slotEl) return false;

        if (rawQueryOverride && qInp) qInp.value = rawQueryOverride;
        if (stationOverride && stInp) stInp.value = stationOverride;

        const rawQ = String((qInp && qInp.value) || rawQueryOverride || "").trim();
        const fallbackSt = String((stInp && stInp.value) || "").trim() || P.getActivePocketStationUrl() || activePosStationUrl;

        let baseStUrl;
        try {
            baseStUrl = K.coerceStationInputUrl(fallbackSt, true);
        } catch (err) {
            showInspectorNotice("⚠️ " + esc(err.message), true, true);
            return false;
        }

        let parsed;
        try {
            parsed = K.parsePublicLookupQuery(rawQ, baseStUrl, true);
        } catch (err) {
            showInspectorNotice("⚠️ " + esc(err.message), true, true);
            return false;
        }

        const targetStUrl = parsed.stationUrl || baseStUrl;
        if (!K.canSwitchToStationUrl(targetStUrl, P.getActivePocketStationUrl())) {
            showInspectorNotice("⚠️ Localhost Station addresses cannot be queried from a public web page.", true, true);
            return false;
        }
        if (stInp) stInp.value = targetStUrl;

        hideInspectorNotice();
        P.resetReceiptListExpansion("inspector-history-list");
        if (histEl) {
            histEl.style.display = "none";
            P.setHtmlIfChanged(histEl, "");
        }

        if (parsed.kind === "txid") {
            P.setHtmlIfChanged(slotEl, `
                <div class="notice-box">
                    <div class="fw-700 txt-blue mb-1">⛓️ Bitcoin Timechain Transaction ID</div>
                    <div class="mono fs-xs mb-2" style="word-break:break-all;">${esc(parsed.txid)}</div>
                    <div class="btn-row">
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(parsed.txid)}">📋 COPY TxID</button>
                        ${P.timechainTxLinkHtml(parsed.txid, "🔎 Inspect on nahkahmotors.com ↗", "zap-inline-btn")}
                    </div>
                </div>
            `);
            return true;
        }

        if (parsed.kind === "l1_address") {
            P.setHtmlIfChanged(slotEl, `
                <div class="notice-box">
                    <div class="fw-700 txt-gold mb-1">⛓️ Legacy / SegWit Bitcoin Timechain Address</div>
                    <div class="mono fs-xs mb-2" style="word-break:break-all;">${esc(parsed.address)}</div>
                    <div class="fs-xs mb-2">nah pay Pockets and Shop Registers use Taproot (<span class="mono">bc1p...</span>) addresses. Check this address directly on the Bitcoin timechain explorer:</div>
                    <div class="btn-row">
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(parsed.address)}">📋 COPY ADDRESS</button>
                        ${P.timechainAddrLinkHtml(parsed.address, "🔎 Open on nahkahmotors.com ↗", "zap-inline-btn")}
                    </div>
                </div>
            `);
            return true;
        }

        if (navigator.onLine === false) {
            showInspectorNotice("⚠️ Offline — reconnect to verify live cryptographic proofs from the Station.", true, true);
            return false;
        }

        const mySeq = ++inspectorLookupSeq;
        const reqStartMs = Date.now();
        P.setHtmlIfChanged(slotEl, `<div class="fs-sm txt-muted text-center">Verifying live 1-for-1 cryptographic proofs on ${esc(P.formatShopChipLabel(targetStUrl))}...</div>`);

        try {
            const bundle = await P.fetchAndVerifyStationBundle(targetStUrl, false, reqStartMs);
            if (mySeq !== inspectorLookupSeq) return false;
            const stInfo = bundle.info;
            const stPkHex = stInfo.station_pubkey_hex;

            if (parsed.kind === "receipt") {
                const rawRcpt = await P.fetchStationJson(
                    targetStUrl,
                    `/station/v1/receipt/${encodeURIComponent(parsed.transferId)}`,
                    10000
                );
                if (mySeq !== inspectorLookupSeq) return false;
                const rcpt = (rawRcpt && rawRcpt.receipt && typeof rawRcpt.receipt === "object") ? rawRcpt.receipt : rawRcpt;
                const forumRef = (rawRcpt && rawRcpt.forum_ref && typeof rawRcpt.forum_ref === "object") ? rawRcpt.forum_ref : null;
                const sigOk = await K.verifyPaymentReceipt(rcpt, stPkHex);
                if (mySeq !== inspectorLookupSeq) return false;
                P.setHtmlIfChanged(slotEl, renderSingleReceiptCardHtml(rcpt, sigOk, targetStUrl, stInfo, forumRef));
                return true;
            }

            if (parsed.kind === "match_code") {
                const prefix = parsed.prefixHex;
                const candidateMap = new Map();
                const forumRefMap = new Map();
                const collectFromSnap = (snap) => {
                    if (!snap || typeof snap !== "object") return;
                    const refs = (snap.forum_refs && typeof snap.forum_refs === "object") ? snap.forum_refs : null;
                    for (const tx of (snap.recent_transfers || [])) {
                        const tid = K.normLower(tx && tx.transfer_id);
                        if (K.isHexStr(tid, 32) && tid.startsWith(prefix)) {
                            candidateMap.set(tid, tx);
                            if (refs && refs[tid]) forumRefMap.set(tid, refs[tid]);
                        }
                    }
                };

                const probeAddrs = [];
                if (parsed.hintAddress && K.isValidP2trAddress(parsed.hintAddress)) {
                    probeAddrs.push(parsed.hintAddress);
                } else {
                    if (targetStUrl === P.getActivePocketStationUrl() && P.getWalletStateSnap()) {
                        collectFromSnap(P.getWalletStateSnap());
                    }
                    const coldAddr = P.getValidStationColdAddress(stInfo);
                    if (coldAddr) probeAddrs.push(coldAddr);
                }

                const snaps = await Promise.all(
                    probeAddrs.map((a) => P.fetchStationJson(targetStUrl, `/station/v1/state/${encodeURIComponent(a)}`, 9500).catch(() => null))
                );
                if (mySeq !== inspectorLookupSeq) return false;
                snaps.forEach(collectFromSnap);

                const matches = Array.from(candidateMap.values());
                if (matches.length === 0) {
                    const hintTip = parsed.hintAddress
                        ? `for <span class="mono">${P.shortAddress(parsed.hintAddress)}</span>`
                        : "in recent Register & Pocket transfers";
                    P.setHtmlIfChanged(slotEl, `
                        <div class="notice-box notice-error">
                            <strong>No recent receipt matched ${esc(parsed.matchCode)}</strong> ${hintTip} on <strong>${esc(P.formatShopChipLabel(targetStUrl))}</strong>.
                            <div class="fs-xs mt-1">Tip: Paste <span class="mono">bc1p... ${esc(parsed.matchCode)}</span> with the wallet's bc1p address, or paste the full 32-character Receipt ID for older archived transfers.</div>
                        </div>
                    `);
                    return false;
                }

                if (matches.length === 1) {
                    const single = matches[0];
                    const tid = K.normLower(single.transfer_id);
                    const fullResp = await P.fetchStationJson(targetStUrl, `/station/v1/receipt/${encodeURIComponent(tid)}`, 8500).catch(() => null);
                    if (mySeq !== inspectorLookupSeq) return false;
                    const rcpt = (fullResp && fullResp.receipt) ? fullResp.receipt : single;
                    const fRef = (fullResp && fullResp.forum_ref) || forumRefMap.get(tid) || null;
                    const sigOk = await K.verifyPaymentReceipt(rcpt, stPkHex);
                    if (mySeq !== inspectorLookupSeq) return false;
                    P.setHtmlIfChanged(slotEl, renderSingleReceiptCardHtml(rcpt, sigOk, targetStUrl, stInfo, fRef));
                    return true;
                }

                const stAttr = ` data-inspect-station="${esc(targetStUrl)}"`;
                P.setHtmlIfChanged(slotEl, `
                    <div class="notice-box">
                        <div class="fw-700 mb-2">Found ${matches.length} receipts matching <span class="match-code-chip">${esc(parsed.matchCode)}</span>:</div>
                        ${matches.map((tx) => {
                            const tid = K.normLower(tx.transfer_id);
                            return `<div class="flex-between mt-1"><span class="mono fs-xs">${esc(K.formatNahInt(tx.amount_nah))} • ${P.shortAddress(tx.sender_address)} &rarr; ${P.shortAddress(tx.recipient_address)}</span><button type="button" class="zap-inline-btn" data-inspect-query="${esc(tid)}"${stAttr}>🔎 Inspect ${esc(tid.slice(0, 10))}...</button></div>`;
                        }).join("")}
                    </div>
                `);
                return true;
            }

            // parsed.kind === "address"
            const addr = parsed.address;
            const [stSnap, tcCoins] = await Promise.all([
                P.fetchStationJson(targetStUrl, `/station/v1/state/${encodeURIComponent(addr)}`, 10000),
                K.fetchCrossVerifiedTimechainCoins(addr).catch(() => null)
            ]);
            if (mySeq !== inspectorLookupSeq) return false;

            const pocketBalBig = K.nahBig(
                (stSnap && stSnap.pocket_sync && stSnap.pocket_sync.pocket_nahs) ??
                (stSnap && stSnap.pocket_bounds && stSnap.pocket_bounds.pocket_nahs) ??
                (stSnap && stSnap.por_proof && stSnap.por_proof.liability_nah) ?? 0
            );
            const { leafProof, vaultStatus, health } = await P.verifyWalletStateSnapshot({
                stationUrl: targetStUrl,
                stationInfo: stInfo,
                urlBind: bundle.urlBind,
                address: addr,
                stateSnap: stSnap,
                expectedLiabilityBig: pocketBalBig,
                requestStartedAtMs: reqStartMs,
                forceVaultRefresh: false,
                nonBlockingVaultRefresh: true
            });
            if (mySeq !== inspectorLookupSeq) return false;

            const stColdAddr = P.getStationColdAddress(stInfo);
            const isVaultAddr = addr === K.normLower(stInfo.vault_address);
            const isColdAddr = Boolean(stColdAddr && addr === stColdAddr && addr !== K.getNumsColdAddress());
            const roleBadge = isVaultAddr
                ? `<span class="pill-badge pill-amber mb-0">🏦 STATION HOT VAULT</span>`
                : (isColdAddr
                    ? `<span class="pill-badge pill-amber mb-0">❄️ SHOP REGISTER</span>`
                    : `<span class="pill-badge pill-green mb-0">🔐 POCKET WALLET</span>`);

            const porBadgeHtml = (leafProof.ok && !health.confirmedDeficit)
                ? `<span class="txt-blue fw-700">✓ Merkle-Sum 1-for-1 Proof #${esc(leafProof.porSeq)} Verified (${pocketBalBig > 0n ? "Included in Vault Tree" : "Proven 0-Balance Non-Inclusion"})</span>`
                : `<span class="txt-purple fw-700">🚨 ${esc(leafProof.reason || health.reason || "1-for-1 Proof Check Failed")}</span>`;

            let l1LineHtml = `<span class="txt-muted">Public timechain explorer busy — tap Explorer ↗ to view on-chain UTXOs.</span>`;
            if (tcCoins) {
                let l1NahBig = 0n;
                for (const c of (tcCoins.nahCoins || [])) l1NahBig += c.nah;
                let l1SatsBig = 0n;
                for (const f of (tcCoins.btcFeeCoins || [])) l1SatsBig += f.sats;
                const confTxt = tcCoins.incomingConfirmingNah > 0n
                    ? ` (+${K.formatNahInt(tcCoins.incomingConfirmingNah)} confirming)`
                    : "";
                l1LineHtml = `<strong class="txt-blue">${esc(K.formatNahInt(l1NahBig))}</strong> confirmed on-chain${esc(confTxt)} • Plain Fee Sats: <strong>${esc(K.formatSatsInt(l1SatsBig))}</strong>`;
            }

            const vaultLineHtml = (vaultStatus && vaultStatus.reachable)
                ? `<strong class="txt-blue">${esc(K.formatNahInt(vaultStatus.totalBackedVaultNah))}</strong> in Station Bitcoin Vault vs. <strong>${esc(K.formatNahInt(leafProof.totalLiabilitiesNah))}</strong> total Pockets`
                : `<span class="txt-gold">${esc((vaultStatus && vaultStatus.reason) || "Signed PoR root verified")}</span>`;

            const canZap = !K.getForbiddenRecipientReason(addr, stInfo);
            const zapUri = canZap ? K.encodeNahPaymentUri({ recipientAddress: addr, stationUrl: targetStUrl }) : "";
            const zapBtnHtml = zapUri
                ? `<button type="button" class="zap-inline-btn" data-zap-addr="${esc(zapUri)}">⚡ ZAP THIS WALLET</button>`
                : "";

            const pendHtml = P.renderPendingSettlementsHtml({
                pendingDeposits: stSnap && stSnap.pending_deposits,
                pendingWithdrawals: stSnap && stSnap.pending_withdrawals,
                allowCancelPrep: false,
                showExplorerLinks: true,
                includeSeconds: true
            });

            P.setHtmlIfChanged(slotEl, `
                <div class="notice-box">
                    <div class="flex-between mb-2">
                        ${roleBadge}
                        <span class="mono fs-xs txt-muted">${esc(P.formatShopChipLabel(targetStUrl))}</span>
                    </div>
                    <div class="mono fs-xs mb-2" style="word-break:break-all;">${P.formatAddressHighlight(addr)}</div>
                    <div class="btn-row mb-2">
                        ${zapBtnHtml}
                        <button type="button" class="zap-mini-btn" data-copy-text="${esc(addr)}">📋 COPY ADDRESS</button>
                        ${P.timechainAddrLinkHtml(addr, "⛓️ nahkahmotors.com ↗", "zap-mini-btn")}
                    </div>
                    <div class="fs-xs">
                        <div>• Instant Pocket Balance: <strong class="mono txt-blue">${esc(K.formatNahInt(pocketBalBig))}</strong></div>
                        <div>• 1-for-1 Backing Proof: ${porBadgeHtml}</div>
                        <div>• Station Solvency: ${vaultLineHtml}</div>
                        <div>• On-Chain Bitcoin Timechain: ${l1LineHtml}</div>
                    </div>
                    ${pendHtml ? `<div class="mt-2">${pendHtml}</div>` : ""}
                </div>
            `);

            if (histEl) {
                histEl.style.display = "block";
                await P.renderVerifiedReceiptList({
                    containerEl: histEl,
                    txList: stSnap && stSnap.recent_transfers,
                    limit: 16,
                    maxLimit: 50,
                    stationPubkeyHex: stPkHex,
                    stationUrl: targetStUrl,
                    emptyHtml: "No Station receipts recorded for this bc1p address yet.",
                    includeSeconds: true,
                    isStaleFn: () => mySeq !== inspectorLookupSeq,
                    describeTxFn: (tx) => P.describeWalletTransferRow(tx, addr, {
                        coldAddress: stColdAddr,
                        forumRefs: (stSnap && stSnap.forum_refs) || null,
                        stationUrl: targetStUrl
                    })
                });
            }
            return true;
        } catch (err) {
            if (mySeq === inspectorLookupSeq) {
                P.setHtmlIfChanged(slotEl, "");
                showInspectorNotice("❌ " + esc((err && err.message) || "Verification query failed"), true, true);
            }
            return false;
        }
    }

    function openPublicInspector(rawQuery, stationUrl = "", returnCtx = null) {
        const destTab = getInspectorTabId();
        const curTab = getActiveTab();
        if (returnCtx && typeof returnCtx === "object") {
            if (returnCtx.tabId !== destTab) {
                inspectorReturnCtx = returnCtx;
            }
        } else if (curTab && curTab !== destTab) {
            const F = window.NahPayForum;
            const curHash = (curTab === "tab-zaps" && F && typeof F.getDesiredForumHash === "function")
                ? F.getDesiredForumHash()
                : String(window.location.hash || "");
            inspectorReturnCtx = { tabId: curTab, hash: curHash };
        } else if (!inspectorReturnCtx && FORUM_HASH_RE.test(String(window.location.hash || ""))) {
            inspectorReturnCtx = { tabId: "tab-zaps", hash: String(window.location.hash || "#forum") };
        }

        switchTab(destTab, false);
        renderInspectorBackBar();

        const cardEl = byId("public-lookup-card") || byId("inspector-query-input");
        if (cardEl) P.scrollElementIntoViewSmooth(cardEl, "start");

        if (String(rawQuery ?? "").trim()) {
            runPublicInspection(String(rawQuery).trim(), stationUrl).catch(() => {});
        }
    }

    // --- 5. TAB LIFECYCLE, VISIBILITY, DELEGATED CLICKS & DOM BINDINGS ---
    function onPosTabActivated() {
        const inp = byId("pos-station-input");
        if (inp && !inp.value.trim()) inp.value = activePosStationUrl;

        if (!posStationInfo && navigator.onLine !== false) {
            connectPosStation(activePosStationUrl, true, false).catch(() => {});
            return;
        }
        renderPosTelemetryUi();
        if (posCheckout && !posCheckout.paidSettled) {
            scheduleNextPosPoll(600);
        } else {
            refreshPosRegisterFeed(false).catch(() => {});
        }
    }

    function onVerifyTabActivated() {
        const stInp = byId("inspector-station-input");
        if (stInp && !stInp.value.trim()) {
            stInp.value = P.getActivePocketStationUrl() || activePosStationUrl;
        }
        renderInspectorBackBar();
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            if (posPollTimer) {
                clearTimeout(posPollTimer);
                posPollTimer = null;
            }
        } else if (posCheckout && !posCheckout.paidSettled && isPosTabActive()) {
            scheduleNextPosPoll(500);
        }
    });

    function handleDelegatedClick(targetEl) {
        if (!targetEl || typeof targetEl.closest !== "function") return false;

        const inspectHit = targetEl.closest("[data-inspect-query]");
        if (inspectHit) {
            const q = inspectHit.getAttribute("data-inspect-query") || "";
            const st = inspectHit.getAttribute("data-inspect-station") || "";
            if (q) openPublicInspector(q, st);
            return true;
        }

        if (targetEl.closest("[data-inspector-back]")) {
            handleInspectorReturnBack();
            return true;
        }

        const switchPosHit = targetEl.closest("[data-switch-pos-station]");
        if (switchPosHit) {
            const nextSt = switchPosHit.getAttribute("data-switch-pos-station") || "";
            if (nextSt) connectPosStation(nextSt, false, true);
            return true;
        }

        const presetHit = targetEl.closest("[data-pos-preset-amt]");
        if (presetHit) {
            const amtInp = byId("pos-amount-input");
            const rawVal = presetHit.getAttribute("data-pos-preset-amt") || "";
            if (amtInp) {
                amtInp.value = rawVal;
                P.formatInputDigitsAsNah(amtInp);
            }
            return true;
        }

        if (targetEl.closest("[data-pos-new-sale]")) {
            hidePosNotice();
            clearPosCheckoutStage(true);
            const amtInp = byId("pos-amount-input");
            if (amtInp) setTimeout(() => { try { amtInp.focus(); } catch (e) {} }, 40);
            return true;
        }

        return false;
    }

    function init(bridge) {
        appBridge = (bridge && typeof bridge === "object") ? bridge : null;

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        const posStInp = byId("pos-station-input");
        if (posStInp && !posStInp.value.trim()) posStInp.value = activePosStationUrl;
        bindClick("btn-pos-connect", () => connectPosStation((posStInp && posStInp.value) || activePosStationUrl, false, true));
        P.bindEnterKey(posStInp, () => connectPosStation((posStInp && posStInp.value) || activePosStationUrl, false, true));

        bindClick("btn-pos-copy-cold", () => {
            const coldAddr = P.getValidStationColdAddress(posStationInfo);
            if (coldAddr) P.copyTextWithFeedback(coldAddr, byId("btn-pos-copy-cold"), "✓ COPIED!");
        });
        bindClick("btn-pos-inspect-cold", () => {
            const coldAddr = P.getValidStationColdAddress(posStationInfo);
            if (coldAddr) openPublicInspector(coldAddr, activePosStationUrl);
        });

        const posAmtInp = byId("pos-amount-input");
        if (posAmtInp) {
            posAmtInp.oninput = () => P.formatInputDigitsAsNah(posAmtInp);
            P.bindEnterKey(posAmtInp, () => armPosCheckout("invoice"));
        }
        P.bindEnterKey("pos-memo-input", () => armPosCheckout("invoice"));

        bindClick("btn-pos-create-qr", () => armPosCheckout("invoice"));
        bindClick("btn-pos-static-qr", () => armPosCheckout("static"));
        bindClick("btn-pos-reset-qr", () => {
            hidePosNotice();
            clearPosCheckoutStage(true);
        });
        bindClick("btn-pos-refresh-feed", () => refreshPosRegisterFeed(true));

        P.bindQrStageControls({
            webBtnId: "btn-pos-qr-web",
            rawBtnId: "btn-pos-qr-raw",
            copyBtnId: "btn-pos-copy-uri",
            printBtnId: "btn-pos-print-qr",
            setFormat: (fmt) => {
                posQrFormat = fmt === "raw" ? "raw" : "web";
                syncPosQrStageDom();
            },
            getFormat: () => posQrFormat,
            getPayload: () => posActiveQrPayload,
            rawCopiedLabel: "✓ RAW nah: COPIED!",
            webCopiedLabel: "✓ PAYMENT LINK COPIED!",
            touchOnPrint: false
        });

        const inspStInp = byId("inspector-station-input");
        const inspQInp = byId("inspector-query-input");
        if (inspStInp && !inspStInp.value.trim()) inspStInp.value = P.getActivePocketStationUrl() || activePosStationUrl;

        bindClick("btn-inspector-run", () => {
            const btn = byId("btn-inspector-run");
            P.withButtonBusy(btn, "🔎 VERIFYING...", async () => {
                await runPublicInspection();
            }, "🔎 VERIFY PROOF");
        });
        P.bindEnterKey(inspQInp, () => {
            const btn = byId("btn-inspector-run");
            if (btn) btn.click();
            else runPublicInspection();
        });
        P.bindEnterKey(inspStInp, () => {
            const btn = byId("btn-inspector-run");
            if (btn) btn.click();
            else runPublicInspection();
        });

        bindClick("btn-inspector-clear", () => {
            inspectorLookupSeq++;
            if (inspQInp) inspQInp.value = "";
            hideInspectorNotice();
            P.hideAndClearElements("inspector-history-list");
            const slotEl = byId("inspector-result-slot");
            if (slotEl) P.setHtmlIfChanged(slotEl, "");
        });

        bindClick("btn-inspector-use-pocket", () => {
            const acc = P.getUnlockedAccount();
            if (acc && acc.address) {
                runPublicInspection(acc.address, P.getActivePocketStationUrl());
            } else {
                showInspectorNotice("🔒 Unlock your Pocket first, or paste any bc1p... address or 32-char Receipt ID above.", false, true);
            }
        });
    }

    window.NahPayPos = Object.freeze({
        BUILD_ID,
        init,
        bindQrStageControls: P.bindQrStageControls,
        prependPaidBannerTap: P.prependPaidBannerTap,
        getActivePosStationUrl,
        connectPosStation,
        onPosTabActivated,
        onVerifyTabActivated,
        stopPosPolling,
        openPublicInspector,
        handleDelegatedClick
    });
})();
