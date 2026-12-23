// ============================================================================
// NAH-PAY-APP.JS (v4.2): LAYER 3B — ROUTER, KEYLESS MERCHANT POS & BOOTLOADER
// Design Philosophy: Pure Whole-Number nah • 0 Keys on POS Tablet • 1-Way DAG
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    function core() {
        if (!window.NahPayCore) throw new Error("Core module (nah-pay-core.js) not loaded.");
        return window.NahPayCore;
    }

    function pocket() {
        if (!window.NahPayPocket) throw new Error("Pocket module (nah-pay-pocket.js) not loaded.");
        return window.NahPayPocket;
    }

    function drawers() {
        if (!window.NahPayDrawers) throw new Error("Drawers module (nah-pay-drawers.js) not loaded.");
        return window.NahPayDrawers;
    }

    const TAB_TO_HASH = Object.freeze({
        "tab-intro": "#why",
        "tab-zaps": "#zaps",
        "tab-pocket": "#pocket",
        "tab-merchant": "#merchant"
    });

    const HASH_TO_TAB = Object.freeze({
        "why": "tab-intro",
        "intro": "tab-intro",
        "tab-intro": "tab-intro",
        "zaps": "tab-zaps",
        "tab-zaps": "tab-zaps",
        "pocket": "tab-pocket",
        "tab-pocket": "tab-pocket",
        "merchant": "tab-merchant",
        "pos": "tab-merchant",
        "tab-merchant": "tab-merchant"
    });

    const POS_TAP_POLL_MS = 2300;
    const POS_L1_POLL_INTERVAL_MS = 8500;
    const POCKET_BG_SYNC_MS = 20000;

    let activeTabId = "tab-intro";
    let suppressNextHashEvent = false;
    let lastActivityTouchMs = 0;

    // Merchant POS state (0 wallet keys ever loaded here)
    let activePosStationUrl = "";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posConnectSeq = 0;
    let posRecentRenderSeq = 0;

    let activePosSale = null;
    let posSaleSeq = 0;
    let posPollTimer = null;
    let posPollBusy = false;

    // --- 1. AUTO-LOADER FOR NAH-PAY-DRAWERS.JS (SEAMLESS WITH 6- OR 7-FILE HTML) ---
    let drawersLoadPromise = null;

    function ensureDrawersModuleLoaded() {
        if (window.NahPayDrawers) return Promise.resolve(window.NahPayDrawers);
        if (drawersLoadPromise) return drawersLoadPromise;

        drawersLoadPromise = new Promise((resolve, reject) => {
            let srcUrl = "nah-pay-drawers.js?v=42";
            const scripts = document.querySelectorAll("script[src]");
            for (const s of scripts) {
                const rawSrc = s.getAttribute("src") || "";
                if (rawSrc.includes("nah-pay-app.js")) {
                    srcUrl = rawSrc.replace("nah-pay-app.js", "nah-pay-drawers.js");
                    break;
                }
            }
            const tag = document.createElement("script");
            tag.src = srcUrl;
            tag.async = false;
            tag.setAttribute("data-cfasync", "false");
            tag.onload = () => {
                if (window.NahPayDrawers) resolve(window.NahPayDrawers);
                else reject(new Error("nah-pay-drawers.js loaded without initializing window.NahPayDrawers."));
            };
            tag.onerror = () => reject(new Error("Could not load nah-pay-drawers.js — upload File 6 alongside nah-pay-app.js."));
            document.head.appendChild(tag);
        });
        return drawersLoadPromise;
    }

    // --- 2. 4-TAB NAVIGATION, URL HASH ROUTING & #nah: DEEP-LINK INTAKE ---
    function showPosNotice(htmlMsg, isError = true) {
        pocket().setNoticeBox("pos-status-msg", htmlMsg, isError, htmlMsg ? "always" : "none");
    }

    function hidePosNotice() {
        pocket().setNoticeBox("pos-status-msg", "");
    }

    function openTab(tabId, updateUrlHash = false) {
        const P = pocket();
        const targetId = TAB_TO_HASH[tabId] ? tabId : "tab-intro";
        activeTabId = targetId;

        document.querySelectorAll(".tab-content").forEach((pane) => {
            pane.classList.toggle("active", pane.id === targetId);
        });
        document.querySelectorAll(".tab-btn[data-open-tab]").forEach((btn) => {
            const isMatch = btn.getAttribute("data-open-tab") === targetId;
            btn.classList.toggle("active", isMatch);
            btn.setAttribute("aria-selected", isMatch ? "true" : "false");
        });

        if (updateUrlHash && !P.getPendingDeepLinkUri()) {
            const desiredHash = TAB_TO_HASH[targetId] || "";
            if (desiredHash && window.location.hash !== desiredHash) {
                try {
                    suppressNextHashEvent = true;
                    window.history.replaceState(null, "", `${window.location.pathname || "/"}${desiredHash}`);
                } catch (e) {
                } finally {
                    setTimeout(() => { suppressNextHashEvent = false; }, 0);
                }
            }
        }

        if (targetId === "tab-pocket") {
            P.touchActivity();
            if (!P.getPocketStationInfo() && navigator.onLine) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            }
        } else if (targetId === "tab-merchant") {
            if (!posStationInfo && navigator.onLine) {
                connectPosStation(activePosStationUrl, false);
            }
        }
    }

    async function inspectIncomingUrlRoute(isInitialBoot = false) {
        const C = core();
        const P = pocket();
        const rawHash = String(window.location.hash || "").trim();
        const bareHash = rawHash.replace(/^#+/, "").trim();
        const lowBare = bareHash.toLowerCase();

        if (bareHash && HASH_TO_TAB[lowBare]) {
            openTab(HASH_TO_TAB[lowBare], false);
            return;
        }

        let candidatePayload = "";
        if (bareHash) {
            candidatePayload = rawHash;
        } else if (isInitialBoot && window.location.search) {
            try {
                const sp = new URLSearchParams(window.location.search);
                for (const k of ["nah", "uri", "qr"]) {
                    if (sp.has(k) && String(sp.get(k) || "").trim()) {
                        candidatePayload = String(sp.get(k)).trim();
                        break;
                    }
                }
            } catch (e) {}
        }

        if (!candidatePayload) return;

        let dec;
        try {
            dec = C.decodeNahPaymentUri(candidatePayload, P.getActivePocketStationUrl(), true);
        } catch (err) {
            openTab("tab-pocket", false);
            P.showPocketNotice("⚠️ " + P.esc(err.message || "Invalid #nah: payment link in URL."), true, true);
            return;
        }

        openTab("tab-pocket", false);
        if (P.getUnlockedAccount() && C.isSessionUnlocked() && !P.isColdRegisterUnlocked()) {
            P.clearAddressBarDeepLink();
            await drawers().routeDecodedPaymentUri(dec.nah_uri, { fromDeepLink: true });
        } else {
            P.setPendingDeepLinkUri(dec.nah_uri);
            P.renderPendingDeepLinkNotice(true);
        }
    }

    // --- 3. KEYLESS MERCHANT REGISTER & COMMUNITY JAR POS (TAB 4) ---
    function stopPosPolling() {
        if (posPollTimer) {
            clearInterval(posPollTimer);
            posPollTimer = null;
        }
        posPollBusy = false;
    }

    function clearPosSaleDisplay() {
        posSaleSeq++;
        stopPosPolling();
        activePosSale = null;
        hidePosNotice();

        const amtInp = pocket().byId("pos-amount-input");
        const memoInp = pocket().byId("pos-memo-input");
        const box = pocket().byId("pos-qr-display-box");
        const paidEl = pocket().byId("pos-paid-banner");
        const memEl = pocket().byId("pos-mempool-banner");

        if (amtInp) amtInp.value = "";
        if (memoInp) memoInp.value = "";
        if (paidEl) { paidEl.style.display = "none"; paidEl.innerHTML = ""; }
        if (memEl) { memEl.style.display = "none"; memEl.innerHTML = ""; }
        if (box) box.style.display = "none";
    }

    function renderPosRegisterCard(coldAddr, posProofCheck) {
        const C = core();
        const P = pocket();
        const card = P.byId("pos-register-card");
        if (!card || !posStationInfo) return;

        const addrErr = C.explainInvalidRecipientAddress(coldAddr, posStationInfo);
        if (addrErr) {
            card.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Cold Wallet Not Configured:</span> ${P.esc(addrErr)} Set <span class="inline-code">STATION_COLD_ADDRESS</span> in <span class="inline-code">nah_station.env</span> to your offline <span class="inline-code">bc1p</span> Cold Wallet.`;
            return;
        }

        const switchBtn = P.buildSafeBoundSwitchBtn(
            activePosStationUrl,
            posUrlBinding,
            "data-switch-pos-station",
            "SWITCH POS TO BOUND STATION URL"
        );

        let reserveLine;
        if (posUrlBinding && !posUrlBinding.ok) {
            reserveLine = `<div style="color:#be123c; font-weight:700; margin-top:4px;">🛡️ URL Mismatch: ${P.esc(posUrlBinding.reason)}${switchBtn}</div>`;
        } else if (posProofCheck && !posProofCheck.allowCounterTap) {
            reserveLine = `<div style="color:#be123c; font-weight:700; margin-top:4px;">🚨 Local Pocket Taps Paused: ${P.esc(posProofCheck.reason)} (Direct Bitcoin timechain payments to your Cold Wallet still settle directly).</div>`;
        } else if (posProofCheck && posProofCheck.health && posProofCheck.health.explorerOfflineOnly) {
            reserveLine = `<div style="color:#b45309; font-weight:700; margin-top:4px;">⏳ ${P.esc(posProofCheck.reason)}</div>`;
        } else {
            const feePpm = Number((posStationInfo.fee_schedule && posStationInfo.fee_schedule.send_fee_ppm) ?? 1);
            reserveLine = `<div style="color:#059669; font-weight:700; margin-top:4px;">✓ 1-for-1 Bitcoin Vault Verified • Counter Tap Fee: ${P.esc(P.formatFeeRatePlain(feePpm))}</div>`;
        }

        card.innerHTML = `
            <div class="flex-between">
                <span style="font-family:var(--font-mono); font-size:10.5px; font-weight:700; color:#0b4594;">❄️ VERIFY COLD WALLET FIRST &amp; LAST 6:</span>
                <button type="button" class="zap-mini-btn" data-copy-text="${P.esc(coldAddr)}">📋 COPY</button>
            </div>
            <div style="font-family:var(--font-mono); font-size:11.5px; font-weight:700; word-break:break-all; margin-top:3px;">
                ${P.formatAddressHighlight(coldAddr)}
            </div>
            ${reserveLine}
        `;
    }

    async function renderPosRecentPayments(recentTransfers, coldAddr, stPkHex, stationUrl) {
        const C = core();
        const P = pocket();
        const listEl = P.byId("pos-recent-list");
        if (!listEl) return;

        const myRenderSeq = ++posRecentRenderSeq;
        const rows = [];
        for (const tx of (recentTransfers || []).slice(0, 20)) {
            if (!tx || String(tx.recipient_address || "").toLowerCase() !== coldAddr) continue;
            const rail = String(tx.rail || "").trim().toUpperCase();
            if (rail !== "POCKET_TO_POCKET" && rail !== "POCKET_WITHDRAW" && rail !== "SPONSORED_WITHDRAW") continue;

            const sigOk = await C.verifyPaymentReceipt(tx, stPkHex);
            if (myRenderSeq !== posRecentRenderSeq || !sigOk) continue;

            const isLocalTap = rail === "POCKET_TO_POCKET";
            const railTag = isLocalTap ? "⚡ Counter Tap" : "⛓️ Timechain Exit";
            rows.push(`
                <div class="receipt-row flex-between">
                    <div style="min-width:0; flex:1;">
                        <strong style="font-family:var(--font-mono); color:#059669;">+${C.formatNahInt(tx.amount_nah)}</strong>
                        ${P.renderReceiptCodeAndProofHtml(tx, stationUrl, true)}
                        <div style="font-size:11px; color:#475569; margin-top:2px;">
                            ${railTag} from ${P.shortAddress(tx.sender_address)}
                        </div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${P.esc(P.formatLocalTime(tx.created_at))}</span>
                </div>
            `);
            if (rows.length >= 12) break;
        }

        if (myRenderSeq !== posRecentRenderSeq) return;
        listEl.innerHTML = rows.length
            ? rows.join("")
            : "No counter payments recorded yet on this Cold Wallet register.";
    }

    async function connectPosStation(rawUrl, isManual = false) {
        const C = core();
        const P = pocket();
        const inp = P.byId("pos-station-input");
        const card = P.byId("pos-register-card");

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || activePosStationUrl || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            if (isManual) showPosNotice("⚠️ " + P.esc(err.message), true);
            return false;
        }

        const mySeq = ++posConnectSeq;
        const reqStartMs = Date.now();
        if (activePosSale && activePosSale.stationUrl !== normUrl) {
            clearPosSaleDisplay();
        }
        if (card) {
            card.textContent = `Loading ${P.formatShopChipLabel(normUrl)} & verifying Cold Wallet register proof...`;
        }

        return await P.withButtonBusy(isManual ? "btn-pos-connect" : null, "LOADING...", async () => {
            try {
                const bundle = await P.fetchAndVerifyStationBundle(normUrl, isManual, reqStartMs);
                if (mySeq !== posConnectSeq) return false;

                const coldAddr = P.getStationColdAddress(bundle.info);
                let stateSnap = null;
                let posProof = null;

                if (C.isValidP2trAddress(coldAddr) && !C.getForbiddenRecipientReason(coldAddr, bundle.info)) {
                    stateSnap = await P.fetchStationJson(normUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 9500);
                    if (mySeq !== posConnectSeq) return false;
                    posProof = await P.verifyPosStateProof({
                        stationInfo: bundle.info,
                        urlBind: bundle.urlBind,
                        coldAddress: coldAddr,
                        stateSnap,
                        requestStartedAtMs: reqStartMs,
                        nonBlockingVaultRefresh: !isManual
                    });
                }

                activePosStationUrl = normUrl;
                posStationInfo = bundle.info;
                posUrlBinding = bundle.urlBind;
                if (inp) inp.value = normUrl;
                if (isManual) hidePosNotice();

                if (bundle.urlBind.ok && bundle.health.proofsOk && !bundle.health.confirmedDeficit && P.canPersistPosStation()) {
                    P.writeStorageStr(P.POS_STATION_KEY, normUrl);
                }

                renderPosRegisterCard(coldAddr, posProof);
                await renderPosRecentPayments(
                    (stateSnap && stateSnap.recent_transfers) || [],
                    coldAddr,
                    bundle.info.station_pubkey_hex,
                    normUrl
                );
                return true;
            } catch (err) {
                if (mySeq !== posConnectSeq) return false;
                const msg = (err && err.message) || "Could not load Station POS.";
                if (card) card.innerHTML = `<span style="color:#be123c; font-weight:700;">❌ ${P.esc(msg)}</span>`;
                if (isManual) showPosNotice("❌ " + P.esc(msg), true);
                return false;
            }
        }, "LOAD POS");
    }

    function renderPosQrStage() {
        if (!activePosSale) return;
        const P = pocket();
        activePosSale.activePayload = P.renderQrModeStage({
            format: activePosSale.qrFormat,
            webBtn: P.byId("btn-pos-mode-web"),
            rawBtn: P.byId("btn-pos-mode-raw"),
            svgSlot: P.byId("pos-qr-svg-slot"),
            uriEl: P.byId("pos-uri-text"),
            rawNahUri: activePosSale.rawNahUri,
            webUri: activePosSale.webUri
        });
    }

    function renderPosPaidBanner({ amountBig, matchCode = "", proofUrl = "", senderAddr = "", blockHeight = 0, txid = "", tapCount = 1, isStatic = false }) {
        const C = core();
        const P = pocket();
        const paidEl = P.byId("pos-paid-banner");
        const pollEl = P.byId("pos-poll-status");
        if (!paidEl) return;

        const leadTag = isStatic ? `✓ TAP #${tapCount} PAID` : "✓ PAYMENT VERIFIED";
        const codeChip = matchCode
            ? `<div><span class="match-code-chip">RECEIPT ${P.esc(matchCode)}</span></div>`
            : "";
        const proofHtml = proofUrl
            ? ` • <a href="${P.esc(proofUrl)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">Signed Proof ↗</a>`
            : (txid ? ` • <a href="https://mempool.space/tx/${P.esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">Block #${P.esc(blockHeight || "Confirmed")} ↗</a>` : "");
        const fromHtml = senderAddr ? `From ${P.shortAddress(senderAddr)}` : "Confirmed on Bitcoin Timechain";

        paidEl.style.display = "block";
        paidEl.innerHTML = `
            <div style="font-size:15.5px; letter-spacing:0.4px; margin-bottom:4px;">${P.esc(leadTag)}: ${C.formatNahInt(amountBig)}</div>
            ${codeChip}
            <div style="font-size:11.5px; font-weight:600; color:#d1fae5; margin-top:4px;">${fromHtml}${proofHtml}</div>
        `;
        if (pollEl) {
            pollEl.textContent = isStatic
                ? "✅ Paid! Static QR remains active for the next customer scan..."
                : "✅ Sale complete & cryptographically verified.";
        }
        P.scrollElementIntoViewSmooth("pos-qr-display-box");
    }

    function renderPosMempoolBanner(hit) {
        const C = core();
        const P = pocket();
        const memEl = P.byId("pos-mempool-banner");
        if (!memEl) return;
        if (!hit) {
            memEl.style.display = "none";
            memEl.innerHTML = "";
            return;
        }
        memEl.style.display = "block";
        memEl.innerHTML = `
            ⚡ <strong>Bitcoin Timechain Payment Detected in Mempool (+${C.formatNahInt(hit.amountNahBig)})</strong><br>
            Waiting for 1 Bitcoin block confirmation before marking final...
            <a href="https://mempool.space/tx/${P.esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline; margin-left:4px;">View Tx ↗</a>
        `;
    }

    async function pollActivePosSale() {
        if (!activePosSale || posPollBusy || document.hidden || !navigator.onLine) return;
        const sale = activePosSale;
        if (sale.exactPaid) return;

        const C = core();
        const P = pocket();
        const mySeq = sale.seq;
        posPollBusy = true;

        try {
            const reqStartMs = Date.now();
            const stateSnap = await P.fetchStationJson(
                sale.stationUrl,
                `/station/v1/state/${encodeURIComponent(sale.coldAddr)}`,
                8000
            ).catch(() => null);
            if (!activePosSale || activePosSale.seq !== mySeq) return;

            const verifiedExitAmounts = [];
            if (stateSnap && typeof stateSnap === "object") {
                const posProof = await P.verifyPosStateProof({
                    stationInfo: sale.stationInfo,
                    urlBind: sale.urlBind,
                    coldAddress: sale.coldAddr,
                    stateSnap,
                    requestStartedAtMs: reqStartMs,
                    nonBlockingVaultRefresh: true
                });
                if (!activePosSale || activePosSale.seq !== mySeq) return;
                renderPosRegisterCard(sale.coldAddr, posProof);

                const txs = Array.isArray(stateSnap.recent_transfers) ? stateSnap.recent_transfers : [];
                await renderPosRecentPayments(txs, sale.coldAddr, sale.stPkHex, sale.stationUrl);
                if (!activePosSale || activePosSale.seq !== mySeq) return;

                // Scan oldest-first among unseen transfers so Static QR counts sequential taps accurately
                const unseen = [];
                for (const tx of txs) {
                    if (!tx || !C.isHexStr(tx.transfer_id, 32)) continue;
                    const tid = String(tx.transfer_id).toLowerCase();
                    const rail = String(tx.rail || "").trim().toUpperCase();
                    const recip = String(tx.recipient_address || "").toLowerCase();
                    if (recip !== sale.coldAddr) continue;

                    const amtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    if ((rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") && amtBig > 0n) {
                        if (await C.verifyPaymentReceipt(tx, sale.stPkHex)) {
                            verifiedExitAmounts.push(amtBig.toString());
                        }
                    }

                    if (sale.seenTransferIds.has(tid)) continue;
                    if (rail !== "POCKET_TO_POCKET" || !posProof.allowCounterTap) continue;
                    unseen.push(tx);
                }

                for (const tx of unseen.reverse()) {
                    const tid = String(tx.transfer_id).toLowerCase();
                    sale.seenTransferIds.add(tid);
                    const amtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const matchesAmt = sale.isStatic ? (amtBig >= sale.minTapBig) : (amtBig === sale.amountBig);
                    if (!matchesAmt) continue;
                    if (!(await C.verifyPaymentReceipt(tx, sale.stPkHex))) continue;
                    if (!activePosSale || activePosSale.seq !== mySeq) return;

                    sale.tapCount++;
                    renderPosPaidBanner({
                        amountBig: amtBig,
                        matchCode: C.formatReceiptMatchCode(tid),
                        proofUrl: P.buildReceiptProofUrl(sale.stationUrl, tid),
                        senderAddr: tx.sender_address,
                        tapCount: sale.tapCount,
                        isStatic: sale.isStatic
                    });
                    if (!sale.isStatic) {
                        sale.exactPaid = true;
                        stopPosPolling();
                        return;
                    }
                }
            }

            // Throttled Bitcoin timechain / mempool check on Cold Wallet address
            const nowMs = Date.now();
            if ((nowMs - sale.lastL1CheckAtMs) >= POS_L1_POLL_INTERVAL_MS) {
                sale.lastL1CheckAtMs = nowMs;
                const l1Hit = await C.detectColdAddressMempoolNah({
                    coldAddress: sale.coldAddr,
                    vaultAddress: sale.stationInfo.vault_address,
                    exactAmountNah: sale.isStatic ? 0n : sale.amountBig,
                    minAmountNah: sale.minTapBig,
                    baseline: sale.l1Baseline,
                    watchedMempoolTxids: sale.watchedMempoolTxids,
                    paidTxids: sale.paidTxids,
                    verifiedVaultExitAmounts: verifiedExitAmounts
                });
                if (!activePosSale || activePosSale.seq !== mySeq || !l1Hit) return;

                if (!l1Hit.confirmed) {
                    sale.watchedMempoolTxids.add(l1Hit.txid);
                    renderPosMempoolBanner(l1Hit);
                } else {
                    sale.paidTxids.add(l1Hit.txid);
                    sale.watchedMempoolTxids.delete(l1Hit.txid);
                    if (sale.watchedMempoolTxids.size === 0) renderPosMempoolBanner(null);
                    sale.tapCount++;
                    renderPosPaidBanner({
                        amountBig: l1Hit.amountNahBig,
                        senderAddr: l1Hit.counterparty,
                        blockHeight: l1Hit.blockHeight,
                        txid: l1Hit.txid,
                        tapCount: sale.tapCount,
                        isStatic: sale.isStatic
                    });
                    if (!sale.isStatic) {
                        sale.exactPaid = true;
                        stopPosPolling();
                    }
                }
            }
        } finally {
            posPollBusy = false;
        }
    }

    async function startPosSale(isStaticQr = false) {
        const C = core();
        const P = pocket();
        hidePosNotice();

        const inpUrl = P.byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        try {
            wantUrl = C.coerceStationInputUrl((inpUrl && inpUrl.value) || activePosStationUrl || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            showPosNotice("⚠️ " + P.esc(err.message), true);
            return;
        }

        if (!posStationInfo || wantUrl !== activePosStationUrl) {
            const ok = await connectPosStation(wantUrl, true);
            if (!ok || !posStationInfo) return;
        }

        if (posUrlBinding && !posUrlBinding.ok) {
            const fixBtn = P.buildSafeBoundSwitchBtn(activePosStationUrl, posUrlBinding, "data-switch-pos-station", "SWITCH POS TO BOUND URL");
            showPosNotice(`🛡️ <strong>URL Binding Mismatch:</strong> ${P.esc(posUrlBinding.reason)}${fixBtn}`, true);
            return;
        }

        const coldAddr = P.getStationColdAddress(posStationInfo);
        const addrErr = C.explainInvalidRecipientAddress(coldAddr, posStationInfo);
        if (addrErr) {
            showPosNotice(`⚠️ <strong>Cold Wallet Required:</strong> ${P.esc(addrErr)}`, true);
            return;
        }

        const bounds = P.getPocketZapFloorBounds(posStationInfo);
        const amtInp = P.byId("pos-amount-input");
        const memoInp = P.byId("pos-memo-input");
        const cleanMemo = C.truncateUtf8Str((memoInp && memoInp.value) || "", 60);

        let amountBig = 0n;
        if (!isStaticQr) {
            const parsedAmt = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!parsedAmt) {
                showPosNotice("⚠️ Enter a whole-number <strong>nah</strong> sale price (or tap <strong>🪧 STATIC COUNTER QR</strong> for an open-amount sign).", true);
                if (amtInp) amtInp.focus();
                return;
            }
            if (parsedAmt < bounds.minTapBig) {
                showPosNotice(`⚠️ Sale amount is below this Station's <strong>${C.formatNahInt(bounds.minTapBig)}</strong> minimum tap.`, true);
                return;
            }
            if (parsedAmt > bounds.maxPayBig) {
                showPosNotice(`⚠️ Sale amount exceeds this Station's single-payment cap of <strong>${C.formatNahInt(bounds.maxPayBig)}</strong>.`, true);
                return;
            }
            amountBig = parsedAmt;
        }

        const btnId = isStaticQr ? "btn-pos-static-qr" : "btn-pos-make-qr";
        const origText = isStaticQr ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";

        await P.withButtonBusy(btnId, "PREPARING QR...", async () => {
            stopPosPolling();
            const mySeq = ++posSaleSeq;

            const [initState, l1Baseline] = await Promise.all([
                P.fetchStationJson(activePosStationUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 8500).catch(() => null),
                C.snapshotColdAddressBaseline(coldAddr)
            ]);
            if (mySeq !== posSaleSeq) return;

            let allowLocalTaps = Boolean(posStationInfo.indexer_synced !== false);
            const seenTransferIds = new Set();

            if (initState && typeof initState === "object") {
                const posProof = await P.verifyPosStateProof({
                    stationInfo: posStationInfo,
                    urlBind: posUrlBinding,
                    coldAddress: coldAddr,
                    stateSnap: initState,
                    requestStartedAtMs: Date.now(),
                    nonBlockingVaultRefresh: true
                });
                if (mySeq !== posSaleSeq) return;
                renderPosRegisterCard(coldAddr, posProof);
                allowLocalTaps = posProof.allowCounterTap;
                for (const tx of (initState.recent_transfers || [])) {
                    if (tx && C.isHexStr(tx.transfer_id, 32)) {
                        seenTransferIds.add(String(tx.transfer_id).toLowerCase());
                    }
                }
            }

            const rawNahUri = C.encodeNahPaymentUri({
                recipientAddress: coldAddr,
                amountNah: amountBig,
                stationUrl: allowLocalTaps ? activePosStationUrl : "",
                preferredRail: allowLocalTaps ? "" : "L1",
                memo: cleanMemo
            });
            const webUri = C.encodeNahWebQrUrl(rawNahUri);

            activePosSale = {
                seq: mySeq,
                isStatic: Boolean(isStaticQr),
                amountBig,
                minTapBig: bounds.minTapBig,
                memo: cleanMemo,
                coldAddr,
                stationUrl: activePosStationUrl,
                stationInfo: posStationInfo,
                urlBind: posUrlBinding,
                stPkHex: posStationInfo.station_pubkey_hex,
                qrFormat: "web",
                rawNahUri,
                webUri,
                activePayload: webUri,
                seenTransferIds,
                l1Baseline,
                watchedMempoolTxids: new Set(),
                paidTxids: new Set(),
                lastL1CheckAtMs: Date.now(),
                tapCount: 0,
                exactPaid: false
            };

            const box = P.byId("pos-qr-display-box");
            const paidEl = P.byId("pos-paid-banner");
            const memEl = P.byId("pos-mempool-banner");
            const headEl = P.byId("pos-sale-headline");
            const pollEl = P.byId("pos-poll-status");

            if (paidEl) { paidEl.style.display = "none"; paidEl.innerHTML = ""; }
            if (memEl) { memEl.style.display = "none"; memEl.innerHTML = ""; }
            if (headEl) {
                const memoSuffix = cleanMemo ? ` • ${cleanMemo}` : "";
                headEl.textContent = isStaticQr
                    ? `🪧 STATIC COUNTER QR (OPEN nah AMOUNT)${memoSuffix}`
                    : `🧾 PAY ${C.formatNahInt(amountBig)}${memoSuffix}`;
            }
            if (pollEl) {
                pollEl.textContent = allowLocalTaps
                    ? "⏳ Listening for 0.1s Pocket taps & direct Bitcoin timechain payments..."
                    : "⛓️ Local taps paused — listening for direct Bitcoin timechain payments to Cold Wallet...";
            }
            if (box) box.style.display = "block";

            renderPosQrStage();
            P.scrollElementIntoViewSmooth(box);
            posPollTimer = setInterval(pollActivePosSale, POS_TAP_POLL_MS);
        }, origText);
    }

    // --- 4. DOM EVENT WIRING & BOOTLOADER ---
    function togglePasswordVisibility(inputIds, btnId) {
        const P = pocket();
        const btn = P.byId(btnId);
        const inputs = inputIds.map((id) => P.byId(id)).filter(Boolean);
        if (!inputs.length) return;
        const showPlain = inputs[0].type === "password";
        inputs.forEach((el) => { el.type = showPlain ? "text" : "password"; });
        if (btn) btn.textContent = showPlain ? "HIDE" : "SHOW";
    }

    function bindAllUiControls() {
        const C = core();
        const P = pocket();
        const D = drawers();

        // Delegated clicks for tab switches & dynamic chips/buttons
        document.addEventListener("click", (e) => {
            const target = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!target || typeof target.closest !== "function") return;

            const tabTrigger = target.closest("[data-open-tab]");
            if (tabTrigger) {
                openTab(tabTrigger.getAttribute("data-open-tab"), true);
                return;
            }

            const switchSt = target.closest("[data-switch-station]");
            if (switchSt) {
                const stUrl = switchSt.getAttribute("data-switch-station");
                if (activeTabId !== "tab-pocket") openTab("tab-pocket", true);
                P.connectPocketStation(stUrl, false, true);
                return;
            }

            const remShop = target.closest("[data-remove-shop]");
            if (remShop) {
                P.removeSavedShop(remShop.getAttribute("data-remove-shop"));
                return;
            }

            const switchPos = target.closest("[data-switch-pos-station]");
            if (switchPos) {
                connectPosStation(switchPos.getAttribute("data-switch-pos-station"), true);
                return;
            }

            const copyBtn = target.closest("[data-copy-text]");
            if (copyBtn) {
                P.copyTextWithFeedback(copyBtn.getAttribute("data-copy-text"), copyBtn, "✓ COPIED!");
                return;
            }

            if (target.closest("[data-dismiss-deeplink]")) {
                P.setPendingDeepLinkUri("");
                P.clearAddressBarDeepLink();
                P.hidePocketNotice();
                return;
            }

            if (target.closest("[data-retry-deeplink]")) {
                P.retryPendingDeepLinkNow();
                return;
            }

            const zapBtn = target.closest("[data-zap-addr]");
            if (zapBtn) {
                D.routeDecodedPaymentUri(zapBtn.getAttribute("data-zap-addr"));
                return;
            }

            const namePeerBtn = target.closest("[data-name-peer]");
            if (namePeerBtn) {
                P.touchActivity();
                const addr = String(namePeerBtn.getAttribute("data-name-peer") || "").trim().toLowerCase();
                const existing = P.findSavedPeer(addr);
                const addrInp = P.byId("zap-peer-addr-input");
                const nameInp = P.byId("zap-peer-name-input");
                if (addrInp) {
                    addrInp.value = addr;
                    addrInp.dataset.stationUrl = (existing && existing.stationUrl) || "";
                }
                if (nameInp) {
                    nameInp.value = (existing && existing.handle) || "";
                    P.scrollElementIntoViewSmooth(nameInp);
                    try { nameInp.focus(); } catch (err) {}
                }
                return;
            }

            const remPeerBtn = target.closest("[data-remove-peer]");
            if (remPeerBtn) {
                P.touchActivity();
                P.removeSavedZapPeer(remPeerBtn.getAttribute("data-remove-peer"));
            }
        });

        // Throttled session keep-alive on active user gestures
        ["pointerdown", "keydown"].forEach((evName) => {
            document.addEventListener(evName, () => {
                const now = Date.now();
                if ((now - lastActivityTouchMs) > 4000) {
                    lastActivityTouchMs = now;
                    P.touchActivity();
                }
            }, { passive: true });
        });

        // Pocket Station bar
        const pocketStInp = P.byId("pocket-station-input");
        const pocketStBtn = P.byId("btn-pocket-connect");
        if (pocketStBtn) pocketStBtn.onclick = () => P.connectPocketStation(pocketStInp && pocketStInp.value, false, true);
        P.bindEnterKey(pocketStInp, () => P.connectPocketStation(pocketStInp && pocketStInp.value, false, true));

        // Pocket Entry, Unlock & Zero-Keyboard Import screens
        const openImpBtn = P.byId("btn-open-pocket-import");
        const cancelImpBtn = P.byId("btn-cancel-pocket-import");
        if (openImpBtn) openImpBtn.onclick = () => P.openImportScreen();
        if (cancelImpBtn) cancelImpBtn.onclick = () => { P.clearImportPadState(); P.showPocketEntryOrUnlockScreen(); };

        const showUnlockBtn = P.byId("btn-show-unlock-pwd");
        const unlockBtn = P.byId("btn-pay-unlock");
        const resetVaultBtn = P.byId("btn-pay-reset-vault");
        if (showUnlockBtn) showUnlockBtn.onclick = () => togglePasswordVisibility(["pay-unlock-pwd"], "btn-show-unlock-pwd");
        if (unlockBtn) unlockBtn.onclick = () => P.handleUnlockPocket();
        if (resetVaultBtn) resetVaultBtn.onclick = () => P.wipePocketPrompt();
        P.bindEnterKey("pay-unlock-pwd", () => P.handleUnlockPocket());

        const undoWordBtn = P.byId("btn-pay-undo-word");
        const clearWordsBtn = P.byId("btn-pay-clear-words");
        const showImpPwdBtn = P.byId("btn-show-import-pwd");
        const finImpBtn = P.byId("btn-pay-finalize-import");
        const impPwd1 = P.byId("pay-import-pwd1");
        const impPwd2 = P.byId("pay-import-pwd2");

        if (undoWordBtn) undoWordBtn.onclick = () => P.undoImportWord();
        if (clearWordsBtn) clearWordsBtn.onclick = () => P.clearAllImportWords();
        if (showImpPwdBtn) showImpPwdBtn.onclick = () => togglePasswordVisibility(["pay-import-pwd1", "pay-import-pwd2"], "btn-show-import-pwd");
        if (impPwd1) impPwd1.oninput = () => P.updatePasswordMeter();
        if (impPwd2) impPwd2.oninput = () => P.updatePasswordMeter();
        if (finImpBtn) finImpBtn.onclick = () => P.handleFinalizeImport();
        P.bindEnterKey(impPwd2, () => P.handleFinalizeImport());

        // Active Unlocked Pocket dashboard
        const syncBtn = P.byId("btn-pocket-refresh");
        const lockBtn = P.byId("btn-pocket-lock");
        const wipeBtn = P.byId("btn-pocket-wipe");
        const copyAddrBtn = P.byId("btn-pocket-copy-addr");
        const porBadgeBtn = P.byId("pocket-por-badge");
        const recvQrBtn = P.byId("btn-pocket-recv-qr");

        if (syncBtn) {
            syncBtn.onclick = () => {
                P.touchActivity();
                P.withButtonBusy(syncBtn, "SYNCING...", async () => {
                    await P.refreshPocketState(true);
                    await P.refreshZapBoard(false);
                }, "↻ SYNC");
            };
        }
        if (lockBtn) lockBtn.onclick = () => P.lockPocketSession(false);
        if (wipeBtn) wipeBtn.onclick = () => P.wipePocketPrompt();
        if (copyAddrBtn) {
            copyAddrBtn.onclick = () => {
                P.touchActivity();
                const acct = P.getUnlockedAccount();
                if (acct) P.copyTextWithFeedback(acct.address, copyAddrBtn, "✓ COPIED!");
            };
        }
        if (porBadgeBtn) {
            porBadgeBtn.onclick = () => {
                P.touchActivity();
                const porBox = P.byId("pocket-por-box");
                if (porBox) porBox.style.display = porBox.style.display === "block" ? "none" : "block";
            };
        }
        if (recvQrBtn) recvQrBtn.onclick = () => D.openReceiveDrawer();

        const actScan = P.byId("btn-act-scan");
        const actSend = P.byId("btn-act-send");
        const actDep = P.byId("btn-act-deposit");
        const actWd = P.byId("btn-act-withdraw");
        if (actScan) actScan.onclick = () => D.openScanDrawer();
        if (actSend) actSend.onclick = () => D.openSendDrawer({});
        if (actDep) actDep.onclick = () => D.openDepositDrawer();
        if (actWd) actWd.onclick = () => D.openWithdrawDrawer({});

        // Community Zap Hub
        const checkInBtn = P.byId("btn-board-checkin");
        const peerAddrInp = P.byId("zap-peer-addr-input");
        const peerNameInp = P.byId("zap-peer-name-input");
        const addPeerBtn = P.byId("btn-add-zap-peer");
        const refBoardBtn = P.byId("btn-refresh-zap-board");

        if (checkInBtn) {
            checkInBtn.onclick = async () => {
                const uri = await P.prepareBoardCheckInUri();
                if (uri) await D.routeDecodedPaymentUri(uri);
            };
        }
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                P.touchActivity();
                const raw = String(peerAddrInp.value || "").trim();
                const parsed = C.tryParseNahInput(raw, P.getActivePocketStationUrl(), false);
                if (parsed.isUri && parsed.decoded) {
                    peerAddrInp.value = parsed.decoded.recipient_address;
                    peerAddrInp.dataset.stationUrl = parsed.decoded.station_url || "";
                    if (parsed.decoded.memo && peerNameInp && !peerNameInp.value.trim()) {
                        peerNameInp.value = parsed.decoded.memo;
                    }
                }
            };
        }
        if (addPeerBtn) addPeerBtn.onclick = () => P.handleAddZapPeerForm();
        P.bindEnterKey(peerAddrInp, () => P.handleAddZapPeerForm());
        P.bindEnterKey(peerNameInp, () => P.handleAddZapPeerForm());
        if (refBoardBtn) {
            refBoardBtn.onclick = () => {
                P.touchActivity();
                P.withButtonBusy(refBoardBtn, "...", () => P.refreshZapBoard(true), "↻ REFRESH");
            };
        }

        // Merchant POS controls & setup preset copy buttons
        const posStInp = P.byId("pos-station-input");
        const posStBtn = P.byId("btn-pos-connect");
        const posAmtInp = P.byId("pos-amount-input");
        const posMemoInp = P.byId("pos-memo-input");
        const posMakeBtn = P.byId("btn-pos-make-qr");
        const posStaticBtn = P.byId("btn-pos-static-qr");
        const posClearBtn = P.byId("btn-pos-clear-qr");
        const posWebBtn = P.byId("btn-pos-mode-web");
        const posRawBtn = P.byId("btn-pos-mode-raw");
        const posCopyBtn = P.byId("btn-pos-copy-uri");

        if (posStBtn) posStBtn.onclick = () => connectPosStation(posStInp && posStInp.value, true);
        P.bindEnterKey(posStInp, () => connectPosStation(posStInp && posStInp.value, true));
        if (posAmtInp) posAmtInp.oninput = () => P.formatInputDigitsAsNah(posAmtInp);
        P.bindEnterKey(posAmtInp, () => startPosSale(false));
        P.bindEnterKey(posMemoInp, () => startPosSale(false));
        if (posMakeBtn) posMakeBtn.onclick = () => startPosSale(false);
        if (posStaticBtn) posStaticBtn.onclick = () => startPosSale(true);
        if (posClearBtn) posClearBtn.onclick = () => clearPosSaleDisplay();

        if (posWebBtn) {
            posWebBtn.onclick = () => {
                if (activePosSale) { activePosSale.qrFormat = "web"; renderPosQrStage(); }
            };
        }
        if (posRawBtn) {
            posRawBtn.onclick = () => {
                if (activePosSale) { activePosSale.qrFormat = "raw"; renderPosQrStage(); }
            };
        }
        if (posCopyBtn) {
            posCopyBtn.onclick = () => {
                if (activePosSale) P.copyTextWithFeedback(activePosSale.activePayload, posCopyBtn, "✓ LINK COPIED!");
            };
        }

        [
            ["btn-copy-llm-prompt", "llm-copilot-prompt", "✓ PROMPT COPIED!"],
            ["btn-copy-env-community", "env-preset-community", "✓ PRESET COPIED!"],
            ["btn-copy-env-retail", "env-preset-retail", "✓ PRESET COPIED!"]
        ].forEach(([btnId, srcId, okLbl]) => {
            const b = P.byId(btnId);
            const src = P.byId(srcId);
            if (b && src) {
                b.onclick = () => P.copyTextWithFeedback(src.textContent.trim(), b, okLbl);
            }
        });

        // Network & live hash transitions
        window.addEventListener("online", () => {
            P.updateAirgapBar();
            if (!P.getPocketStationInfo()) P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            if (activeTabId === "tab-merchant" && !posStationInfo) connectPosStation(activePosStationUrl, false);
        });
        window.addEventListener("offline", () => P.updateAirgapBar());
        window.addEventListener("hashchange", () => {
            if (!suppressNextHashEvent) inspectIncomingUrlRoute(false);
        });

        // Background Pocket state & prepared-lock timer sync
        setInterval(() => {
            if (document.hidden || !navigator.onLine) return;
            P.checkExpiredPreparedLock();
            if (
                activeTabId === "tab-pocket" &&
                P.getUnlockedAccount() &&
                C.isSessionUnlocked() &&
                !P.isPocketActionBusy() &&
                (Date.now() - P.getLastPocketSyncAt()) >= POCKET_BG_SYNC_MS
            ) {
                P.refreshPocketState(false).catch(() => {});
            }
        }, 6000);
    }

    async function bootNahPayApp() {
        const C = core();
        const P = pocket();

        P.initTactilePressEngine();
        P.updateAirgapBar();

        await ensureDrawersModuleLoaded();
        await C.runCoreSelfTest();

        drawers().initDrawersEvents();
        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        const storedPocketSt = P.readStorageStr(P.POCKET_STATION_KEY);
        let initPocketUrl = P.DEFAULT_STATION_URL;
        if (storedPocketSt) {
            try { initPocketUrl = C.normalizeStationUrl(storedPocketSt, true); } catch (e) {}
        }
        P.setActivePocketStationUrl(initPocketUrl);
        const pocketInp = P.byId("pocket-station-input");
        if (pocketInp) pocketInp.value = initPocketUrl;
        P.renderSavedShopsBar();

        const storedPosSt = P.readStorageStr(P.POS_STATION_KEY);
        activePosStationUrl = P.DEFAULT_STATION_URL;
        if (storedPosSt) {
            try { activePosStationUrl = C.normalizeStationUrl(storedPosSt, true); } catch (e) {}
        }
        const posInp = P.byId("pos-station-input");
        if (posInp) posInp.value = activePosStationUrl;

        bindAllUiControls();
        P.showPocketEntryOrUnlockScreen();

        C.ensureWordlistReady()
            .then(() => P.updateAirgapBar())
            .catch(() => P.updateAirgapBar());

        await inspectIncomingUrlRoute(true);

        if (navigator.onLine) {
            P.connectPocketStation(initPocketUrl, true, false).catch(() => {});
            if (activeTabId === "tab-merchant" && !posStationInfo) {
                connectPosStation(activePosStationUrl, false).catch(() => {});
            }
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => {
            bootNahPayApp().catch((err) => {
                pocket().showPocketNotice("🚨 Startup self-test failed: " + pocket().esc((err && err.message) || "Unknown error"), true, true);
            });
        });
    } else {
        bootNahPayApp().catch((err) => {
            pocket().showPocketNotice("🚨 Startup self-test failed: " + pocket().esc((err && err.message) || "Unknown error"), true, true);
        });
    }
})();
