// ============================================================================
// NAH-PAY-APP.JS (v2.8): POCKET ACTION DRAWERS, KEYLESS POS & BOOT CONTROLLER
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict CSP
// Load Order: nah-pay-core.js -> nah-pay-pocket.js -> nah-pay-app.js
// ============================================================================

(function () {
    "use strict";

    const POS_POLL_MS = 2200;
    const POS_IDLE_POLL_MS = 5500;

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function pocket() {
        if (!window.NahPayPocket) {
            throw new Error("Pocket module (nah-pay-pocket.js) has not finished loading — refresh the page.");
        }
        return window.NahPayPocket;
    }

    const byId = (id) => document.getElementById(id);
    const esc = (v) => (window.NahPayCore ? window.NahPayCore.escapeHtml(v) : String(v ?? "").replace(/[&<>"']/g, ""));

    // --- DRAWER, SCANNER & QUOTE STATE ---
    let activeDrawerMode = "";       // "scan" | "send" | "recv" | "deposit" | "withdraw"
    let recvQrFormat = "web";        // "web" | "raw"
    let activeMediaStream = null;
    let scanLoopTimer = null;
    let quoteDebounceTimer = null;
    let sendQuoteSeq = 0;
    let withdrawQuoteSeq = 0;

    // --- KEYLESS MERCHANT POS STATE ---
    let activePosStationUrl = "https://station.nahkahmotors.com";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posColdAddress = "";
    let posQrFormat = "web";         // "web" | "raw"
    let posActiveSale = null;
    let posPollTimer = null;
    let posPollInFlight = false;
    let posSaleSeq = 0;
    let posLoadedOnce = false;
    let posAudioCtx = null;

    // --- 1. POCKET DRAWER SHELL & URI ROUTER ---
    function stopCameraStream() {
        if (scanLoopTimer) {
            clearTimeout(scanLoopTimer);
            scanLoopTimer = null;
        }
        if (activeMediaStream) {
            activeMediaStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
            activeMediaStream = null;
        }
    }

    function closePocketDrawer() {
        stopCameraStream();
        if (quoteDebounceTimer) {
            clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = null;
        }
        sendQuoteSeq++;
        withdrawQuoteSeq++;
        activeDrawerMode = "";
        const box = byId("pocket-drawer-box");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function openDrawerShell(mode, titleText, forceOpen = false) {
        stopCameraStream();
        const box = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === mode && box && box.style.display === "block") {
            closePocketDrawer();
            return null;
        }
        activeDrawerMode = mode;
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1.5px solid #dbeafe; padding-bottom:7px; margin-bottom:10px;">
                <span class="sub-heading" style="margin:0;">${esc(titleText)}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream" style="width:auto; padding:3px 9px; font-size:11px;">✕</button>
            </div>
            <div id="pocket-drawer-body"></div>
        `;
        const closeBtn = byId("btn-close-pocket-drawer");
        if (closeBtn) closeBtn.onclick = closePocketDrawer;
        return byId("pocket-drawer-body");
    }

    function routeDecodedUriOrSend(rawVal, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        const val = String(rawVal || "").trim();
        if (!val) return;
        try {
            const dec = C.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
            if (P.isTimechainRailPreference(dec.preferred_rail)) {
                const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer);
                return;
            }
            openSendDrawer(dec.nah_uri, true, scrollToDrawer);
            return;
        } catch (e) {}
        openSendDrawer(val, true, scrollToDrawer);
    }

    // --- 2. DRAWER A: CAMERA QR SCANNER + PASTE ---
    async function canUseNativeQrDetector() {
        if (typeof window.BarcodeDetector !== "function" || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            return false;
        }
        try {
            if (typeof window.BarcodeDetector.getSupportedFormats === "function") {
                const fmts = await window.BarcodeDetector.getSupportedFormats();
                return Array.isArray(fmts) && fmts.includes("qr_code");
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    async function openScanDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const body = openDrawerShell("scan", "📷 SCAN PAYMENT OR ZAP QR");
        if (!body) return;

        const hasDetector = await canUseNativeQrDetector();
        body.innerHTML = `
            ${hasDetector ? `
                <div id="scan-video-wrap" style="background:#050a14; border:2px solid #00f0ff; border-radius:13px; overflow:hidden; margin-bottom:9px; position:relative;">
                    <video id="scan-video-el" playsinline muted autoplay style="width:100%; max-height:250px; display:block; object-fit:cover;"></video>
                </div>
                <div id="scan-cam-status" style="font-size:11.5px; font-weight:700; color:#059669; text-align:center; margin-bottom:9px;">
                    📷 Point camera at shop or member QR...
                </div>
            ` : `
                <div class="notice-box" style="margin-top:0;">
                    📱 <strong>Phone Camera Tip:</strong> Scan any <strong>🌐 Camera Link QR</strong> directly from your phone's Camera app to open it automatically, or paste a <span class="inline-code">#nah:</span> link below.
                </div>
            `}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" id="scan-manual-input" class="sovereign-input" placeholder="Paste #nah: link, nah:... or bc1p... address" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-scan-paste" class="btn-cream" style="width:auto; padding:0 12px; white-space:nowrap;">📋 PASTE</button>
            </div>
            <button type="button" id="btn-scan-continue" class="btn-orange">⚡ REVIEW ZAP / PAYMENT &rarr;</button>
        `;

        const inp = byId("scan-manual-input");
        const go = (rawVal) => {
            const val = String(rawVal || (inp && inp.value) || "").trim();
            if (!val) return;
            try {
                const dec = C.decodeNahPaymentUri(val, P.getActivePocketStationUrl(), true);
                stopCameraStream();
                routeDecodedUriOrSend(dec.nah_uri, true);
            } catch (err) {
                P.showPocketNotice("⚠️ " + esc(err.message), true);
            }
        };

        const pasteBtn = byId("btn-scan-paste");
        if (pasteBtn) {
            pasteBtn.onclick = async () => {
                if (navigator.clipboard && navigator.clipboard.readText) {
                    try {
                        const clip = (await navigator.clipboard.readText()).trim();
                        if (clip && inp) {
                            inp.value = clip;
                            go(clip);
                            return;
                        }
                    } catch (e) {}
                }
                if (inp) inp.focus();
            };
        }
        const contBtn = byId("btn-scan-continue");
        if (contBtn) contBtn.onclick = () => go();
        P.bindEnterKey(inp, () => go());

        if (hasDetector) {
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: "environment" } },
                    audio: false
                });
                if (activeDrawerMode !== "scan") {
                    stream.getTracks().forEach(t => t.stop());
                    return;
                }
                activeMediaStream = stream;
                const videoEl = byId("scan-video-el");
                if (videoEl) {
                    videoEl.srcObject = stream;
                    await videoEl.play().catch(() => {});
                }
                const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
                const tick = async () => {
                    if (activeDrawerMode !== "scan" || !activeMediaStream || !videoEl) return;
                    try {
                        if (videoEl.readyState >= 2) {
                            const hits = await detector.detect(videoEl);
                            if (hits && hits.length > 0 && hits[0].rawValue) {
                                go(hits[0].rawValue);
                                return;
                            }
                        }
                    } catch (e) {}
                    scanLoopTimer = setTimeout(tick, 140);
                };
                tick();
            } catch (err) {
                const stEl = byId("scan-cam-status");
                if (stEl) {
                    stEl.style.color = "#be123c";
                    stEl.textContent = "Camera permission declined — paste QR link below.";
                }
            }
        }
    }

    // --- 3. DRAWER B: ZAP / PAY PURE NAH ---
    function computeQuickZapPresets(infoObj) {
        const P = pocket();
        const minTap = P.getPolicyBound(infoObj, "min_transfer_nah", 100n);
        const openFl = P.getEffectiveOpenFloor(infoObj);
        const maxPay = P.getPolicyBound(infoObj, "max_payment_nahs", core().MAX_NAH_SUPPLY);

        let rawList;
        if (minTap <= 1n && openFl <= 10n) {
            rawList = [1n, 21n, 100n, 1000n];
        } else if (minTap <= 10n) {
            rawList = [minTap, 100n, openFl > 100n ? openFl : 1000n, 10000n];
        } else {
            const openPreset = openFl >= 100000n ? openFl : 100000n;
            rawList = [minTap, minTap * 100n, openPreset, openPreset * 10n];
        }

        const unique = [];
        for (const v of rawList) {
            if (v >= minTap && v <= maxPay && !unique.includes(v)) {
                unique.push(v);
            }
        }
        while (unique.length < 4) {
            const last = unique.length ? unique[unique.length - 1] : minTap;
            const next = last * 10n;
            if (next > maxPay || unique.includes(next)) break;
            unique.push(next);
        }
        unique.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        return unique.slice(0, 4);
    }

    async function openSendDrawer(prefillRaw = "", forceOpen = false, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const drawerBox = byId("pocket-drawer-box");
        const isToggleClose = !forceOpen && !prefillRaw && activeDrawerMode === "send" && drawerBox && drawerBox.style.display === "block";
        if (isToggleClose) {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("send"))) return;

        const body = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nah", Boolean(forceOpen || prefillRaw));
        if (!body) return;

        const activeStationUrl = P.getActivePocketStationUrl();
        const stInfo = P.getPocketStationInfo();
        const snap = P.getWalletStateSnap();

        let initAddr = "";
        let initAmt = "";
        let initMemo = "";
        let initRemoteStation = "";
        let boundUriAddr = "";

        if (prefillRaw) {
            try {
                const dec = C.decodeNahPaymentUri(prefillRaw, activeStationUrl, true);
                if (P.isTimechainRailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : "";
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, scrollToDrawer);
                    return;
                }
                initAddr = dec.recipient_address;
                boundUriAddr = dec.recipient_address;
                if (dec.amount_nah_big > 0n) initAmt = dec.amount_nah_big.toLocaleString("en-US");
                initMemo = dec.memo || "";
                if (!dec.is_local_station && dec.station_url) {
                    initRemoteStation = dec.station_url;
                }
            } catch (e) {
                initAddr = prefillRaw;
            }
        }

        const minTapBig = P.getPolicyBound(stInfo, "min_transfer_nah", 1n);
        const presets = computeQuickZapPresets(stInfo);
        const gateInit = P.getPocketStationGate();
        const curPocketBal = C.parseNonNegBigInt(snap && snap.pocket_sync && snap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;

        const reserveNoticeHtml = (!gateInit.reserveHealthy && gateInit.reason)
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11px;">⚠️ <strong>Station Reserve Notice:</strong> ${esc(gateInit.reason)}</div>`
            : "";

        const zeroPocketHintHtml = (curPocketBal === 0n)
            ? `<div class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                   💡 <strong>Your Pocket Balance Is 0 nahs:</strong> Tap <button type="button" class="zap-mini-btn" data-open-deposit="1">📥 TOP UP</button> if you already hold <strong>nah</strong> on your <span class="inline-code">bc1p</span> address (or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}), or tap <button type="button" class="zap-mini-btn" data-open-recv="1">📲 MY ZAP LINK</button> to receive a zap.
               </div>`
            : "";

        body.innerHTML = `
            ${reserveNoticeHtml}
            ${zeroPocketHintHtml}
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT bc1p ADDRESS OR #nah: ZAP LINK</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="send-recip-input" class="sovereign-input" value="${esc(initAddr)}" placeholder="Paste #nah: link, nah:... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-send-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px; white-space:nowrap;">MAX</button>
            </div>
            <div id="send-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>
            <div id="send-cross-station-box" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:5px;">QUICK-ZAP PRESETS OR ENTER AMOUNT (MIN ${C.formatNahInt(minTapBig)})</div>
            <div id="send-zap-chips" class="zap-chip-row">
                ${presets.map(v => `<button type="button" class="zap-chip" data-zap-preset="${v.toString()}">${esc("⚡ " + v.toLocaleString("en-US"))}</button>`).join("")}
            </div>
            <input type="text" inputmode="numeric" maxlength="21" id="send-amt-input" class="sovereign-input" value="${esc(initAmt)}" placeholder="e.g. 100,000" style="font-family:var(--font-mono); font-size:17px; font-weight:700; text-align:right; margin-bottom:9px;">

            <div id="send-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;">
                Enter recipient and whole-number <strong>nah</strong> amount to quote fee.
            </div>
            <button type="button" id="btn-exec-pocket-send" class="btn-orange" disabled>
                ⚡ CONFIRM &amp; ZAP nah
            </button>
            <div id="send-result-box" style="display:none; margin-top:9px;"></div>
        `;

        let activeDestStation = initRemoteStation;
        let activeMemo = initMemo;
        let latestQuote = null;

        const recipInp = byId("send-recip-input");
        const amtInp = byId("send-amt-input");
        const badgeEl = byId("send-recip-badge");
        const crossEl = byId("send-cross-station-box");
        const quoteEl = byId("send-quote-box");
        const sendBtn = byId("btn-exec-pocket-send");
        const resBox = byId("send-result-box");
        const chipBtns = body.querySelectorAll("button[data-zap-preset]");

        const syncActivePresetChip = () => {
            const curAmt = C.parseStrictNahAmount(amtInp.value);
            chipBtns.forEach(b => {
                b.classList.toggle("active", Boolean(curAmt && b.getAttribute("data-zap-preset") === curAmt.toString()));
            });
        };

        const resetPostTxBanner = () => {
            if (resBox && resBox.style.display !== "none") {
                resBox.style.display = "none";
                resBox.innerHTML = "";
            }
            if (sendBtn) sendBtn.textContent = "⚡ CONFIRM & ZAP nah";
        };

        const parseRecipientField = () => {
            const curStation = P.getActivePocketStationUrl();
            const raw = String(recipInp.value || "").trim();
            const unwrapped = C.unwrapNahPaymentInput(raw);
            if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
                const dec = C.decodeNahPaymentUri(unwrapped, curStation, true);
                if (P.isTimechainRailPreference(dec.preferred_rail)) {
                    const amtStr = dec.amount_nah_big > 0n ? dec.amount_nah_big.toLocaleString("en-US") : amtInp.value;
                    const destSt = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
                    openWithdrawDrawer(dec.recipient_address, amtStr, destSt, dec.preferred_rail, true, true);
                    return "__ROUTED_TIMECHAIN__";
                }
                recipInp.value = dec.recipient_address;
                boundUriAddr = dec.recipient_address;
                if (dec.amount_nah_big > 0n) {
                    amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                }
                activeMemo = dec.memo || "";
                activeDestStation = (!dec.is_local_station && dec.station_url) ? dec.station_url : "";
            }
            const cleanAddr = String(recipInp.value || "").trim().toLowerCase();
            if (boundUriAddr && cleanAddr !== boundUriAddr) {
                boundUriAddr = "";
                activeDestStation = "";
                activeMemo = "";
            }
            return cleanAddr;
        };

        const triggerQuote = (clearBanner = false) => {
            if (clearBanner) resetPostTxBanner();
            syncActivePresetChip();
            const myQuoteSeq = ++sendQuoteSeq;
            latestQuote = null;
            if (sendBtn) sendBtn.disabled = true;

            const curStation = P.getActivePocketStationUrl();
            const curInfo = P.getPocketStationInfo();
            const curAcc = P.getUnlockedAccount();

            let cleanR = "";
            try {
                cleanR = parseRecipientField();
                if (cleanR === "__ROUTED_TIMECHAIN__") return;
            } catch (err) {
                if (badgeEl) badgeEl.style.display = "none";
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                return;
            }

            const forbiddenReason = C.isValidP2trAddress(cleanR)
                ? C.getForbiddenRecipientReason(cleanR, curInfo)
                : "";

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR) && !forbiddenReason) {
                    const isColdReg = curInfo && cleanR === String(curInfo.cold_address || "").toLowerCase();
                    const savedName = !isColdReg ? P.findSavedPeerHandle(cleanR) : "";
                    const prefixTxt = isColdReg
                        ? "🏪 Station Register / Pool: "
                        : (savedName ? `⚡ ${esc(savedName)}: ` : "✓ Recipient Checksum: ");
                    const memoLine = activeMemo ? `<div style="color:#059669; font-family:var(--font-ui); margin-top:3px;">📝 Note: ${esc(activeMemo)}</div>` : "";
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${prefixTxt}${C.formatAddressHighlight(cleanR)}${memoLine}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (forbiddenReason) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(forbiddenReason)}</span>`;
                return;
            }

            if (crossEl) {
                if (activeDestStation && activeDestStation !== curStation) {
                    const gateForCross = P.getPocketStationGate();
                    const canSwitchRemote = !C.isLoopbackStationUrl(activeDestStation) || C.isLoopbackStationUrl(curStation);
                    const switchBtnHtml = canSwitchRemote
                        ? `<button type="button" id="btn-switch-to-qr-station" class="btn-primary" style="padding:8px; font-size:10.5px;">🔄 SWITCH STATION</button>`
                        : "";
                    const tcCrossBtn = gateForCross.allowWithdraw
                        ? `<button type="button" id="btn-pay-cross-tc" class="btn-dark" style="padding:8px; font-size:10.5px;">⛓️ PAY ON BITCOIN TIMECHAIN</button>`
                        : "";
                    crossEl.style.display = "block";
                    crossEl.innerHTML = `
                        <div class="notice-box" style="margin:0;">
                            🌐 This link belongs to Station <strong>${esc(activeDestStation)}</strong>.<br>
                            <div class="${(switchBtnHtml && tcCrossBtn) ? "cta-grid-2" : ""}" style="margin-top:7px;">
                                ${switchBtnHtml}
                                ${tcCrossBtn}
                            </div>
                        </div>
                    `;
                    const swBtn = byId("btn-switch-to-qr-station");
                    if (swBtn) {
                        swBtn.onclick = async () => {
                            const targetSt = activeDestStation;
                            const keepRecip = cleanR;
                            const keepAmt = amtInp.value;
                            const keepMemo = activeMemo;
                            const ok = await P.connectPocketStation(targetSt, false, false);
                            if (ok) {
                                openSendDrawer(C.encodeNahPaymentUri({
                                    recipientAddress: keepRecip,
                                    amountNah: C.parseStrictNahAmount(keepAmt) || 0n,
                                    stationUrl: targetSt,
                                    memo: keepMemo
                                }), true, true);
                            }
                        };
                    }
                    const tcBtn = byId("btn-pay-cross-tc");
                    if (tcBtn) {
                        tcBtn.onclick = () => {
                            openWithdrawDrawer(cleanR, amtInp.value, activeDestStation, "", true, true);
                        };
                    }
                    if (quoteEl) {
                        quoteEl.innerHTML = `Choose <strong>SWITCH STATION</strong> (if you hold a Pocket there) or <strong>PAY ON BITCOIN TIMECHAIN</strong> (to settle directly to their <span class="inline-code">bc1p</span> address).`;
                    }
                    return;
                }
                crossEl.style.display = "none";
                crossEl.innerHTML = "";
            }

            const gate = P.getPocketStationGate();
            if (!gate.urlOk) {
                if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Station URL Mismatch:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                }
                return;
            }

            if (curAcc && cleanR === curAcc.address) {
                if (quoteEl) quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ Recipient matches your own Pocket address — enter another member or shop <span class="inline-code">bc1p</span> address.</span>`;
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                if (quoteEl) quoteEl.innerHTML = "Tap a quick-zap preset or enter a valid <span class='inline-code'>bc1p</span> recipient and whole-number <strong>nah</strong> amount.";
                return;
            }

            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;
                try {
                    const liveStation = P.getActivePocketStationUrl();
                    const liveInfo = P.getPocketStationInfo();
                    const liveAcc = P.getUnlockedAccount();
                    const q = await P.postStationJson(liveStation, "/station/v1/quote", {
                        rail: "POCKET_TO_POCKET",
                        sender_address: liveAcc ? liveAcc.address : "",
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;

                    const qAmtBig = C.parseNonNegBigInt(q.amount_nah, C.MAX_NAH_SUPPLY) ?? amtBig;
                    const feeBig = C.parseNonNegBigInt(q.operator_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const totBig = C.parseNonNegBigInt(q.total_debit_nah ?? (qAmtBig + feeBig), C.MAX_NAH_SUPPLY) ?? (qAmtBig + feeBig);

                    const curBal = P.resolveQuotedPocketBalance(q);
                    const enough = curBal >= totBig;
                    const rem = enough ? (curBal - totBig) : 0n;
                    const minFl = P.getPolicyBound(liveInfo, "min_pocket_balance_nah", 1n);
                    const openFl = P.getEffectiveOpenFloor(liveInfo);
                    const floorErr = enough && rem > 0n && rem < minFl;

                    latestQuote = { raw: q, qAmtBig, feeBig, totBig };

                    let warnLine = "";
                    if (!q.recipient_eligible) {
                        const rNote = String(q.recipient_note || "Recipient cannot accept this transfer size.");
                        const needsOpenFloor = /open a new Pocket/i.test(rNote) && qAmtBig < openFl;
                        const openBtnHtml = needsOpenFloor
                            ? `<div style="margin-top:6px;"><button type="button" id="btn-set-open-floor" class="zap-inline-btn">⚡ SET ${C.formatNahInt(openFl)} TO OPEN THEIR POCKET</button></div>`
                            : "";
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ ${esc(rNote)}${openBtnHtml}</div>`;
                    } else if (!enough) {
                        warnLine = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                    } else if (floorErr) {
                        warnLine = P.formatPocketFloorWarning(rem, minFl);
                    }

                    quoteEl.innerHTML = `
                        <div style="display:flex; justify-content:space-between;"><span>• Rail:</span><strong style="color:#059669;">${q.direct_to_cold_register ? "KEYLESS COUNTER REGISTER (&lt; 0.1s)" : "INSTANT POCKET ZAP (&lt; 0.1s)"}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Amount:</span><strong>${C.formatNahInt(qAmtBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between;"><span>• Fee:</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                        <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong style="color:#05224d;">${C.formatNahInt(totBig)}</strong></div>
                        ${warnLine}
                    `;

                    const setOpenBtn = byId("btn-set-open-floor");
                    if (setOpenBtn) {
                        setOpenBtn.onclick = () => {
                            P.touchActivity();
                            amtInp.value = openFl.toLocaleString("en-US");
                            triggerQuote(true);
                        };
                    }
                    if (sendBtn) sendBtn.disabled = !(P.getPocketStationGate().urlOk && q.recipient_eligible && enough && !floorErr);
                } catch (err) {
                    if (myQuoteSeq !== sendQuoteSeq || activeDrawerMode !== "send") return;
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 160);
        };

        chipBtns.forEach(btn => {
            btn.onclick = () => {
                P.touchActivity();
                const val = C.parseStrictNahAmount(btn.getAttribute("data-zap-preset"));
                if (val) {
                    amtInp.value = val.toLocaleString("en-US");
                    triggerQuote(true);
                }
            };
        });

        recipInp.oninput = () => { P.touchActivity(); triggerQuote(true); };
        amtInp.oninput = () => { P.touchActivity(); P.formatInputDigitsAsNah(amtInp); triggerQuote(true); };

        const maxBtn = byId("btn-send-max");
        if (maxBtn) {
            maxBtn.onclick = async () => {
                P.touchActivity();
                if (!P.getWalletStateSnap() && navigator.onLine) {
                    await P.refreshPocketState(false);
                }
                const liveSnap = P.getWalletStateSnap();
                const mx = C.parseNonNegBigInt(
                    (latestQuote && latestQuote.raw && latestQuote.raw.pocket_bounds && latestQuote.raw.pocket_bounds.max_spendable_send_nah) ??
                    (liveSnap && liveSnap.pocket_bounds && liveSnap.pocket_bounds.max_spendable_send_nah),
                    C.MAX_NAH_SUPPLY
                ) ?? 0n;
                if (mx > 0n) {
                    amtInp.value = mx.toLocaleString("en-US");
                    triggerQuote(true);
                } else if (quoteEl) {
                    quoteEl.innerHTML = `<span style="color:#be123c;">⚠️ No 1-tap spendable balance right now (your Pocket balance is <strong>0 nahs</strong>).</span>`;
                }
            };
        }

        sendBtn.onclick = async () => {
            const curAcc = P.getUnlockedAccount();
            const curInfo = P.getPocketStationInfo();
            const curStation = P.getActivePocketStationUrl();
            if (!latestQuote || !curAcc || !curInfo) return;
            P.touchActivity();
            const gate = P.getPocketStationGate();
            if (!gate.urlOk) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = P.renderErrorNoticeHtml(gate.reason);
                }
                sendBtn.disabled = true;
                return;
            }

            const senderAddr = curAcc.address;
            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = latestQuote.qAmtBig;
            const feeBig = latestQuote.feeBig;
            const curSnap = P.getWalletStateSnap();
            const nonce = Number((curSnap && curSnap.pocket_sync && curSnap.pocket_sync.next_auth_nonce) || 1);
            const isColdTarget = cleanR === String(curInfo.cold_address || "").trim().toLowerCase();

            try {
                sendBtn.disabled = true;
                sendBtn.textContent = "🔐 SIGNING IN ~3MS RAM...";
                const auth = await C.buildSignedStationAuth({
                    stationPubkeyHex: curInfo.station_pubkey_hex,
                    action: "pocket_send",
                    parts: [senderAddr, cleanR, amtBig.toString(), feeBig.toString(), String(nonce)],
                    serverTimeOffsetSec: P.getPocketServerOffsetSec(),
                    expectedAddress: senderAddr
                });
                const resp = await P.postStationJson(curStation, "/station/v1/pocket/send", {
                    sender_address: senderAddr,
                    recipient_address: cleanR,
                    amount_nah: C.toJsonSafeInt(amtBig),
                    signed_fee_nah: C.toJsonSafeInt(feeBig),
                    auth_nonce: nonce,
                    ...auth
                });
                P.applyImmediatePocketSync(resp);
                if (!P.isUnlockedFor(senderAddr)) return;

                const rcptOk = await C.verifyPaymentReceipt(resp.receipt, curInfo.station_pubkey_hex);
                const matchCode = C.formatReceiptMatchCode(resp.receipt && resp.receipt.transfer_id);
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#10b981; text-align:center;">
                            <div style="color:#fada5e; font-family:var(--font-mono); font-weight:700; font-size:15px; margin-bottom:5px;">
                                ⚡ ZAPPED ${C.formatNahInt(amtBig)}
                            </div>
                            <div style="margin-bottom:6px;">
                                <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                            </div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all; line-height:1.48;">
                                ${rcptOk ? "✓ BIP-340 Schnorr Receipt Verified" : "⚠️ Receipt signature check warning"}<br>
                                Remaining Pocket: <strong style="color:#00f0ff;">${C.formatNahInt(resp.sender_balance_nah)}</strong>
                            </div>
                        </div>
                    `;
                }
                sendBtn.textContent = "✓ ZAP CONFIRMED";
                await P.refreshPocketState(false);
                if (isColdTarget) {
                    P.refreshZapBoard(true).catch(() => {});
                }
            } catch (err) {
                if (!P.isUnlockedFor(senderAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = P.renderErrorNoticeHtml(err.message);
                }
                sendBtn.textContent = "⚡ CONFIRM & ZAP nah";
                await P.refreshPocketState(false);
                if (activeDrawerMode === "send") {
                    triggerQuote(false);
                }
            }
        };

        triggerQuote(false);

        if (scrollToDrawer) {
            P.scrollElementIntoViewSmooth("pocket-drawer-box");
        }
        if (C.isValidP2trAddress(initAddr) && !initAmt && !initRemoteStation && amtInp) {
            setTimeout(() => {
                if (activeDrawerMode === "send") {
                    try { amtInp.focus({ preventScroll: true }); } catch (e) { amtInp.focus(); }
                }
            }, 90);
        }
    }

    // --- 4. DRAWER C: MY FORUM ZAP LINK & RECEIVE QR ---
    function openReceiveQrDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc) return;
        const body = openDrawerShell("recv", "📲 MY FORUM ZAP LINK & RECEIVE QR");
        if (!body) return;

        const stInfo = P.getPocketStationInfo();
        const snap = P.getWalletStateSnap();
        const floorBig = P.getEffectiveOpenFloor(stInfo);
        const minTapBig = P.getPolicyBound(stInfo, "min_transfer_nah", 1n);
        const curBal = C.parseNonNegBigInt(snap && snap.pocket_sync && snap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;

        const zeroBalHint = (curBal === 0n && floorBig > 1n)
            ? `
                <div class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 <strong>New Pocket Note:</strong> Your Pocket balance on this Station is currently <strong>0 nahs</strong>, so the first zap or top-up that opens it must be at least <strong>${C.formatNahInt(floorBig)}</strong> (once open, zaps start at <strong>${C.formatNahInt(minTapBig)}</strong>; keeping extra above ${C.formatNahInt(floorBig)} lets senders zap partial amounts without sweeping back to 0).
                    <div style="margin-top:5px;">
                        <button type="button" id="btn-prefill-open-recv" class="zap-mini-btn">⚡ PREFILL ${C.formatNahInt(floorBig)} OPENING AMOUNT</button>
                    </div>
                </div>
            `
            : "";

        body.innerHTML = `
            ${zeroBalHint}
            <div style="display:flex; gap:7px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="21" id="recv-amt-input" class="sovereign-input" placeholder="Optional nah amount" style="flex:1; text-align:right; font-family:var(--font-mono);">
                <input type="text" maxlength="40" id="recv-memo-input" class="sovereign-input" placeholder="Optional note / handle" style="flex:1;">
            </div>
            <div style="text-align:center;">
                <div>
                    <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                        <button type="button" id="btn-recv-mode-web" class="qr-mode-btn${recvQrFormat === "web" ? " active" : ""}">🌐 FORUM &amp; CAMERA LINK</button>
                        <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn${recvQrFormat === "raw" ? " active" : ""}">⚡ RAW nah: URI</button>
                    </div>
                </div>
                <div id="recv-qr-slot" class="qr-frame"></div>
                <div id="recv-uri-box" class="uri-banner" style="font-size:10.5px; text-align:left;"></div>
                <button type="button" id="btn-copy-recv-uri" class="btn-zap">⚡ COPY MY ZAP LINK</button>
            </div>
        `;

        let curDisplayedUri = "";
        const btnWeb = byId("btn-recv-mode-web");
        const btnRaw = byId("btn-recv-mode-raw");
        const aInp = byId("recv-amt-input");
        const mInp = byId("recv-memo-input");

        const render = () => {
            const curAcc = P.getUnlockedAccount();
            if (!curAcc) return;
            const rawA = (aInp && aInp.value) || "";
            const rawM = (mInp && mInp.value) || "";
            const amtBig = C.parseStrictNahAmount(rawA);
            const rawNahUri = C.encodeNahPaymentUri({
                recipientAddress: curAcc.address,
                amountNah: amtBig ? amtBig : 0n,
                stationUrl: P.getActivePocketStationUrl(),
                memo: rawM
            });
            curDisplayedUri = recvQrFormat === "web" ? C.encodeNahWebQrUrl(rawNahUri) : rawNahUri;
            if (btnWeb) btnWeb.classList.toggle("active", recvQrFormat === "web");
            if (btnRaw) btnRaw.classList.toggle("active", recvQrFormat === "raw");
            P.renderSafeQrSvg(byId("recv-qr-slot"), curDisplayedUri);
            const uBox = byId("recv-uri-box");
            if (uBox) uBox.textContent = curDisplayedUri;
        };

        const prefillBtn = byId("btn-prefill-open-recv");
        if (prefillBtn && aInp) {
            prefillBtn.onclick = () => {
                aInp.value = floorBig.toLocaleString("en-US");
                render();
            };
        }
        if (btnWeb) btnWeb.onclick = () => { recvQrFormat = "web"; render(); };
        if (btnRaw) btnRaw.onclick = () => { recvQrFormat = "raw"; render(); };
        if (aInp) aInp.oninput = () => { P.formatInputDigitsAsNah(aInp); render(); };
        if (mInp) mInp.oninput = render;
        const cpBtn = byId("btn-copy-recv-uri");
        if (cpBtn) cpBtn.onclick = () => P.copyTextWithFeedback(curDisplayedUri, cpBtn, "✓ ZAP LINK COPIED!");
        render();
    }

    // --- 5. DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN (FAIL-CLOSED GATE) ---
    async function openDepositDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc) return;
        const drawerBox = byId("pocket-drawer-box");
        if (activeDrawerMode === "deposit" && drawerBox && drawerBox.style.display === "block") {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("deposit")) || !P.getPocketStationInfo()) return;

        const myAddr = acc.address;
        const body = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN TIMECHAIN", true);
        if (!body) return;

        body.innerHTML = `<div style="font-size:12px; font-weight:600; text-align:center; padding:12px;">Cross-verifying 3-confirmation coins on the Bitcoin timechain &amp; nah-core indexers...</div>`;

        try {
            const stUrl = P.getActivePocketStationUrl();
            const coins = await C.fetchCrossVerifiedL1Coins(myAddr, stUrl);
            if (activeDrawerMode !== "deposit" || !P.isUnlockedFor(myAddr)) return;

            const stInfo = P.getPocketStationInfo();
            const snap = P.getWalletStateSnap();

            let availNahCoins = (coins.nah_coins || []).slice();
            let availDepFeeCoins = (coins.deposit_btc_fee_coins || coins.btc_fee_coins || []).slice();
            const confCoins = coins.confirming_coins || [];
            const incomingConfNah = C.parseNonNegBigInt(coins.incoming_confirming_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
            const lockedCnt = Number(coins.locked_nah_coins_count || 0);
            const lockedTot = coins.locked_nah_total || 0n;

            const defRate = Number((stInfo && stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 1.5);
            const curBal = C.parseNonNegBigInt(snap && snap.pocket_sync && snap.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
            let pendingDepSum = ((snap && snap.pending_deposits) || []).reduce(
                (sum, d) => sum + (C.parseNonNegBigInt(d && d.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n),
                0n
            );
            const maxPocketBig = P.getPolicyBound(stInfo, "max_pocket_nahs", C.MAX_NAH_SUPPLY);

            const sumAvailNah = () => availNahCoins.reduce((sum, c) => sum + (C.parseNonNegBigInt(c.nah ?? c.nah_amount, C.MAX_NAH_SUPPLY) ?? 0n), 0n);
            const sumAvailSats = () => availDepFeeCoins.reduce((sum, c) => sum + (C.parseNonNegBigInt(c.sats ?? c.sats_value, C.MAX_SATS_SUPPLY) ?? 0n), 0n);
            const calcAvailCap = () => maxPocketBig > (curBal + pendingDepSum) ? (maxPocketBig - curBal - pendingDepSum) : 0n;

            const initNah = sumAvailNah();
            const initCap = calcAvailCap();
            const initDepBig = initNah > initCap && initCap > 0n ? initCap : initNah;

            body.innerHTML = `
                <div style="font-size:11px; font-weight:500; color:#334155; background:#fff9ef; border:1px solid #f4a261; border-radius:9px; padding:7px 10px; margin-bottom:9px; line-height:1.45;">
                    💡 <strong>At a shop counter right now?</strong> You can pay their QR directly on the Bitcoin timechain today, and top up this Pocket (3 confirmations) for instant taps next visit.
                </div>
                <div id="dep-summary-card" class="card-dark" style="margin:0 0 10px 0; padding:11px 12px; font-size:11px; line-height:1.52;"></div>
                <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nah</div>
                <div style="display:flex; gap:6px; margin-bottom:8px;">
                    <input type="text" inputmode="numeric" maxlength="21" id="dep-amt-input" class="sovereign-input" value="${initDepBig > 0n ? initDepBig.toLocaleString("en-US") : ""}" placeholder="Enter nah amount" style="flex:1; font-family:var(--font-mono); font-size:15px; font-weight:700; text-align:right;">
                    <button type="button" id="btn-dep-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:11.5px; font-weight:600;">
                    <span>Bitcoin Miner Feerate (sat/vB):</span>
                    <input type="text" inputmode="decimal" id="dep-rate-input" class="sovereign-input" value="${defRate}" style="width:88px; text-align:right; padding:7px; font-family:var(--font-mono);">
                </div>
                <div id="dep-preview-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;"></div>
                <button type="button" id="btn-exec-deposit" class="btn-green" disabled>📥 SIGN &amp; SUBMIT TIMECHAIN TOP-UP</button>
                <div id="dep-result-box" style="display:none; margin-top:9px;"></div>
            `;

            const summaryCard = byId("dep-summary-card");
            const amtInp = byId("dep-amt-input");
            const rateInp = byId("dep-rate-input");
            const prevBox = byId("dep-preview-box");
            const depBtn = byId("btn-exec-deposit");
            const resBox = byId("dep-result-box");

            const renderSummaryCard = () => {
                if (!summaryCard) return;
                let confLineHtml = "";
                if (incomingConfNah > 0n) {
                    confLineHtml = `<div style="color:#fceea7;">• Incoming Timechain <strong>nah</strong> (&lt; 3 confs): <strong>${C.formatNahInt(incomingConfNah)}</strong> confirming</div>`;
                } else if (confCoins.length > 0) {
                    confLineHtml = `<div style="color:#fceea7;">• Confirming (&lt; 3 confs): ${confCoins.length} coin(s)</div>`;
                }
                summaryCard.innerHTML = `
                    <div>• Verified Timechain <strong>nah</strong> (3+ confs): <strong style="color:#00f0ff;">${C.formatNahInt(sumAvailNah())}</strong> (${availNahCoins.length} coins)</div>
                    <div>• Plain BTC Fee Balance (3+ confs): <strong style="color:#fada5e;">${sumAvailSats().toLocaleString("en-US")} sats</strong> (${availDepFeeCoins.length} coins)</div>
                    ${confLineHtml}
                    ${lockedCnt > 0 ? `<div style="color:#fda4af;">• Temporarily Station-Locked (15m): ${lockedCnt} coin(s) (${C.formatNahInt(lockedTot)})</div>` : ""}
                `;
            };

            const resetDepBanner = () => {
                if (resBox && resBox.style.display !== "none") {
                    resBox.style.display = "none";
                    resBox.innerHTML = "";
                }
                if (depBtn) depBtn.textContent = "📥 SIGN & SUBMIT TIMECHAIN TOP-UP";
            };

            const updatePreview = (clearBanner = false) => {
                if (clearBanner) resetDepBanner();
                const gate = P.getPocketStationGate();
                const liveInfo = P.getPocketStationInfo();
                if (!gate.allowDeposit || !liveInfo) {
                    prevBox.innerHTML = `<span style="color:#be123c;">🛡️ <strong>Top-Up Paused:</strong> ${esc(gate.reason)}</span>${gate.switchBtnHtml}`;
                    depBtn.disabled = true;
                    return;
                }

                if (availNahCoins.length === 0) {
                    if (incomingConfNah > 0n) {
                        prevBox.innerHTML = `
                            <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                                ⏳ Incoming <strong>${C.formatNahInt(incomingConfNah)}</strong> detected on the Bitcoin timechain — waiting to reach 3 confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                            </div>
                            <div style="font-size:11px; color:#475569;">
                                Also make sure your Pocket <span class="inline-code">bc1p</span> address holds a small plain BTC fee balance (e.g. 5,000–10,000 sats) to cover the top-up miner fee.
                            </div>
                        `;
                    } else if (confCoins.length > 0) {
                        prevBox.innerHTML = `
                            <div style="color:#0b4594; font-weight:700; margin-bottom:5px;">
                                ⏳ You have ${confCoins.length} coin(s) on your <span class="inline-code">bc1p</span> address waiting to reach 3 Bitcoin confirmations (~30 mins), then tap <strong>↻ SYNC</strong>.
                            </div>
                            <div style="font-size:11px; color:#475569;">
                                Need <strong>NAH•SOVEREIGN•DIAMOND</strong>? Acquire <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()} (plus a small plain BTC fee balance, e.g. 5,000–10,000 sats) and send to your <span class="inline-code">bc1p</span> address above.
                            </div>
                        `;
                    } else {
                        prevBox.innerHTML = `
                            <div style="color:#05224d;">
                                💎 <strong>No confirmed nah coins on this <span class="inline-code">bc1p</span> address yet.</strong><br>
                                Acquire <strong>NAH•SOVEREIGN•DIAMOND</strong> on ${P.buildAcquireNahLinksHtml()} (plus a small plain BTC fee balance, e.g. 5,000–10,000 sats), send to your <span class="inline-code">bc1p</span> address above, wait 3 confirmations, and tap <strong>↻ SYNC</strong>.
                            </div>
                        `;
                    }
                    depBtn.disabled = true;
                    return;
                }

                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                if (!amtBig || !Number.isFinite(rate) || rate < 0.1 || rate > 500) {
                    prevBox.innerHTML = `<span style="color:#be123c;">Enter a valid whole-number <strong>nah</strong> amount and sat/vB feerate.</span>`;
                    depBtn.disabled = true;
                    return;
                }

                if (curBal === 0n && pendingDepSum === 0n) {
                    if (liveInfo.effective_new_pocket_floor_nah === null) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ This Station has reached its active Pocket cap — use direct Bitcoin self-custody at nahkahmotors.com.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                    const openFloor = P.getEffectiveOpenFloor(liveInfo);
                    if (amtBig < openFloor) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ New Pocket opening minimum on this Station is <strong>${C.formatNahInt(openFloor)}</strong>.</span>`;
                        depBtn.disabled = true;
                        return;
                    }
                }
                if ((curBal + pendingDepSum + amtBig) > maxPocketBig) {
                    prevBox.innerHTML = `<span style="color:#be123c;">⚠️ Top-up would exceed this Station's Pocket limit (<strong>${C.formatNahInt(maxPocketBig)}</strong>) — keep larger savings offline at nahkahmotors.com.</span>`;
                    depBtn.disabled = true;
                    return;
                }

                const plan = C.planPocketDepositTx({
                    userAddress: myAddr,
                    vaultAddress: liveInfo.vault_address,
                    amountNah: amtBig,
                    nahCoins: availNahCoins,
                    btcFeeCoins: availDepFeeCoins,
                    feerateSatVb: rate
                });
                if (!plan.ok) {
                    prevBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(plan.reason)}</span>`;
                    depBtn.disabled = true;
                    return;
                }
                prevBox.innerHTML = `
                    <div style="display:flex; justify-content:space-between;"><span>• Credited to Pocket (after 3 confs):</span><strong style="color:#059669;">${C.formatNahInt(plan.wantNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between;"><span>• Timechain nah Change Returned:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                    <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Bitcoin Miner Fee (${plan.vsize} vB):</span><strong>${plan.feeSats.toLocaleString("en-US")} sats</strong></div>
                `;
                depBtn.disabled = false;
            };

            amtInp.oninput = () => { P.touchActivity(); P.formatInputDigitsAsNah(amtInp); updatePreview(true); };
            rateInp.oninput = () => { P.touchActivity(); updatePreview(true); };
            const maxB = byId("btn-dep-max");
            if (maxB) {
                maxB.onclick = () => {
                    P.touchActivity();
                    const totN = sumAvailNah();
                    const capN = calcAvailCap();
                    const capFit = totN > capN && capN > 0n ? capN : totN;
                    if (capFit > 0n) {
                        amtInp.value = capFit.toLocaleString("en-US");
                        updatePreview(true);
                    } else if (prevBox) {
                        prevBox.innerHTML = `<span style="color:#be123c;">⚠️ No confirmed <strong>nah</strong> coins (3+ confs) available to top up from your <span class="inline-code">bc1p</span> address.</span>`;
                    }
                };
            }

            depBtn.onclick = async () => {
                if (!P.isUnlockedFor(myAddr)) return;
                P.touchActivity();
                const gate = P.getPocketStationGate();
                const liveInfo = P.getPocketStationInfo();
                const liveStUrl = P.getActivePocketStationUrl();
                if (!gate.allowDeposit || !liveInfo) {
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = P.renderErrorNoticeHtml(gate.reason);
                    }
                    depBtn.disabled = true;
                    return;
                }

                const amtBig = C.parseStrictNahAmount(amtInp.value);
                const rate = Number(String(rateInp.value || "").replace(/,/g, "."));
                try {
                    depBtn.disabled = true;
                    depBtn.textContent = "🔐 SIGNING & BROADCASTING...";
                    const signed = await C.buildSignedPocketDepositTx({
                        userAddress: myAddr,
                        vaultAddress: liveInfo.vault_address,
                        amountNah: amtBig,
                        nahCoins: availNahCoins,
                        btcFeeCoins: availDepFeeCoins,
                        feerateSatVb: rate
                    });
                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        action: "pocket_deposit",
                        parts: [myAddr, `${signed.txid}:${signed.vout}`, signed.amountNahStr],
                        serverTimeOffsetSec: P.getPocketServerOffsetSec(),
                        expectedAddress: myAddr
                    });
                    const depResp = await P.postStationJson(liveStUrl, "/station/v1/pocket/deposit", {
                        depositor_address: myAddr,
                        txid: signed.txid,
                        vout: signed.vout,
                        amount_nah: signed.amountNah,
                        raw_tx_hex: signed.rawHex,
                        ...auth
                    });

                    C.markSessionOutpointsSpent(signed.spentOutpoints);
                    P.applyImmediatePocketSync(depResp);
                    const spentSet = new Set((signed.spentOutpoints || []).map(s => String(s).toLowerCase()));
                    availNahCoins = availNahCoins.filter(c => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    availDepFeeCoins = availDepFeeCoins.filter(c => !spentSet.has(String(c.outpoint || "").toLowerCase()));
                    pendingDepSum += signed.amountNahBig;
                    renderSummaryCard();

                    if (!P.isUnlockedFor(myAddr)) return;
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = `
                            <div class="card-dark" style="margin:0; border-color:#10b981;">
                                <div style="color:#34d399; font-weight:700; margin-bottom:4px;">✅ TIMECHAIN TOP-UP BROADCASTED!</div>
                                <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                    Credits automatically after 3 Bitcoin confirmations.<br>
                                    TxID: <a href="https://mempool.space/tx/${esc(signed.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${esc(signed.txid)} ↗</a>
                                </div>
                            </div>
                        `;
                    }
                    depBtn.textContent = "✓ TOP-UP SUBMITTED";
                    await P.refreshPocketState(false);
                } catch (err) {
                    if (!P.isUnlockedFor(myAddr)) return;
                    if (resBox) {
                        resBox.style.display = "block";
                        resBox.innerHTML = P.renderErrorNoticeHtml(err.message);
                    }
                    depBtn.disabled = false;
                    depBtn.textContent = "📥 SIGN & SUBMIT TIMECHAIN TOP-UP";
                }
            };

            renderSummaryCard();
            updatePreview(false);
        } catch (err) {
            if (activeDrawerMode === "deposit") {
                body.innerHTML = P.renderErrorNoticeHtml(err.message);
            }
        }
    }

    // --- 6. DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN (UPFRONT LOCK/COOLDOWN BANNERS) ---
    async function openWithdrawDrawer(prefillRecip = "", prefillAmt = "", prefillDestStation = "", preferredRail = "", forceOpen = false, scrollToDrawer = false) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc) return;
        const drawerBox = byId("pocket-drawer-box");
        if (!forceOpen && activeDrawerMode === "withdraw" && drawerBox && drawerBox.style.display === "block") {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("withdraw")) || !P.getPocketStationInfo()) return;

        const myAddr = acc.address;
        const drawerTitle = prefillDestStation
            ? "⛓️ CROSS-STATION BITCOIN TIMECHAIN PAYOUT"
            : "📤 WITHDRAW TO BITCOIN TIMECHAIN";
        const body = openDrawerShell("withdraw", drawerTitle, true);
        if (!body) return;

        const stInfo = P.getPocketStationInfo();
        const snapInit = P.getWalletStateSnap();
        const gate = P.getPocketStationGate();

        const reserveWarnHtml = (!gate.reserveHealthy && gate.reason)
            ? `<div class="notice-box" style="margin:0 0 9px 0; background:#fff1f2; border-color:#fb7185; color:#be123c; font-size:11px;">⚠️ <strong>Station Reserve Alert:</strong> ${esc(gate.reason)} — Bitcoin timechain exit verification remains active.</div>`
            : "";

        const sponsConfigured = (C.parseNonNegBigInt(stInfo.fee_schedule && stInfo.fee_schedule.sponsored_nah_per_ksat, C.MAX_NAH_SUPPLY) ?? 0n) > 0n;
        const snapBalInit = C.parseNonNegBigInt(snapInit && snapInit.pocket_sync && snapInit.pocket_sync.pocket_nahs, C.MAX_NAH_SUPPLY) ?? 0n;
        const minWdBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 1n);

        let selectedRail = sponsConfigured ? "SPONSORED_WITHDRAW" : "POCKET_WITHDRAW";
        const prefUpper = String(preferredRail || "").trim().toUpperCase();
        if (prefUpper === "POCKET_WITHDRAW" || (snapBalInit > 0n && snapBalInit < minWdBig)) {
            selectedRail = "POCKET_WITHDRAW";
        } else if (prefUpper === "SPONSORED_WITHDRAW" && sponsConfigured) {
            selectedRail = "SPONSORED_WITHDRAW";
        }

        let activeQuote = null;
        const amtLabelHint = (snapBalInit > 0n && snapBalInit < minWdBig)
            ? `FULL BALANCE SWEEP (${C.formatNahInt(snapBalInit)})`
            : `MIN ${C.formatNahInt(minWdBig)}`;

        const railToggleHtml = sponsConfigured
            ? `
                <div class="cta-grid-2" style="margin-top:0; margin-bottom:8px;">
                    <button type="button" id="btn-wd-rail-std" class="${selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⛓️ MY BTC FEE COIN
                    </button>
                    <button type="button" id="btn-wd-rail-spons" class="${selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream"}" style="padding:9px; font-size:10.5px;">
                        ⚡ PAY FEE IN nah
                    </button>
                </div>
            `
            : "";

        body.innerHTML = `
            ${reserveWarnHtml}
            <div id="wd-inflight-box" style="display:none; margin-bottom:9px;"></div>
            ${railToggleHtml}
            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION BITCOIN ADDRESS (bc1p...)</div>
            <div style="display:flex; gap:6px; margin-bottom:7px;">
                <input type="text" id="wd-recip-input" class="sovereign-input" value="${esc(prefillRecip || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-wd-self" class="btn-cream" style="width:auto; padding:0 10px; font-size:10px;">SELF</button>
            </div>
            <div id="wd-recip-badge" style="display:none; background:#f8fbff; border:1px solid #bfd6f6; border-radius:8px; padding:6px 9px; margin-bottom:8px; font-family:var(--font-mono); font-size:10.5px; font-weight:700; word-break:break-all;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah (${esc(amtLabelHint)})</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="21" id="wd-amt-input" class="sovereign-input" value="${esc(prefillAmt)}" placeholder="Enter whole-number nah" style="flex:1; font-family:var(--font-mono); font-size:16px; font-weight:700; text-align:right;">
                <button type="button" id="btn-wd-max" class="btn-cream" style="width:auto; padding:0 11px; font-size:10.5px;">MAX</button>
            </div>
            <div id="wd-quote-box" style="background:#f8fbff; border:1.5px solid #bfd6f6; border-radius:10px; padding:10px; margin-bottom:9px; font-size:11.5px; font-weight:500; line-height:1.5;">
                Enter withdrawal amount to calculate Bitcoin timechain settlement details.
            </div>
            <button type="button" id="btn-exec-withdraw" class="btn-primary" disabled>
                📤 VERIFY &amp; BROADCAST ON BITCOIN
            </button>
            <div id="wd-result-box" style="display:none; margin-top:9px;"></div>
        `;

        const inflightBox = byId("wd-inflight-box");
        const btnStd = byId("btn-wd-rail-std");
        const btnSp = byId("btn-wd-rail-spons");
        const recipInp = byId("wd-recip-input");
        const badgeEl = byId("wd-recip-badge");
        const amtInp = byId("wd-amt-input");
        const qBox = byId("wd-quote-box");
        const execBtn = byId("btn-exec-withdraw");
        const resBox = byId("wd-result-box");

        const renderWdInflightStatus = () => {
            if (!inflightBox) return;
            const snap = P.getWalletStateSnap();
            const pendWds = (snap && Array.isArray(snap.pending_withdrawals)) ? snap.pending_withdrawals : [];
            const prepW = pendWds.find(w => w && w.status === "PREPARED");
            const inflightW = pendWds.find(w => w && (w.status === "BROADCASTING" || (w.status === "COMPLETED" && !w.is_sponsored)));
            const cdSec = snap ? Math.max(Number(snap.cooldown_remaining_sec || 0), Number(snap.withdraw_cooldown_remaining_sec || 0)) : 0;

            if (prepW) {
                const expTxt = Number(prepW.expires_in_seconds || 0) > 0 ? ` (${Number(prepW.expires_in_seconds)}s left)` : "";
                inflightBox.style.display = "block";
                inflightBox.innerHTML = `
                    <div class="notice-box" style="margin:0; background:#fff1f2; border-color:#fb7185; color:#be123c; font-size:11.5px;">
                        <div style="font-weight:700; margin-bottom:5px;">
                            ⏳ Unfinished Prepared Withdrawal Lock (-${C.formatNahInt(prepW.amount_nah)}${esc(expTxt)})
                        </div>
                        <div style="margin-bottom:7px; color:#881337;">
                            Cancel this lock first to release your Bitcoin fee coin and avoid a 5-minute expiry cooldown.
                        </div>
                        <button type="button" id="btn-wd-drawer-cancel-prep" class="btn-coral" style="padding:7px 11px; font-size:10.5px;">
                            ✕ CANCEL PREPARED LOCK NOW
                        </button>
                    </div>
                `;
                const cBtn = byId("btn-wd-drawer-cancel-prep");
                if (cBtn) {
                    cBtn.onclick = async () => {
                        P.touchActivity();
                        const ok = await P.cancelPreparedWithdrawal(prepW.withdrawal_id, cBtn);
                        if (ok && activeDrawerMode === "withdraw") {
                            renderWdInflightStatus();
                            refreshWdQuote(false);
                        }
                    };
                }
                return;
            }

            if (inflightW) {
                inflightBox.style.display = "block";
                inflightBox.innerHTML = `
                    <div class="notice-box" style="margin:0; font-size:11.5px;">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                            <strong style="color:#0b4594;">⏳ Previous Withdrawal Confirming (-${C.formatNahInt(inflightW.amount_nah)})</strong>
                            <button type="button" id="btn-wd-refresh-inflight" class="zap-mini-btn">↻ SYNC STATUS</button>
                        </div>
                        <div style="color:#475569;">
                            Waiting to reach 3 Bitcoin confirmations before starting another timechain withdrawal (<a href="https://mempool.space/tx/${esc(inflightW.txid)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; text-decoration:underline;">View Tx ↗</a>).
                        </div>
                    </div>
                `;
                const rBtn = byId("btn-wd-refresh-inflight");
                if (rBtn) {
                    rBtn.onclick = async () => {
                        P.touchActivity();
                        rBtn.disabled = true;
                        rBtn.textContent = "SYNCING...";
                        await P.refreshPocketState(false);
                        if (activeDrawerMode === "withdraw") {
                            renderWdInflightStatus();
                            refreshWdQuote(false);
                        }
                    };
                }
                return;
            }

            if (cdSec > 0) {
                inflightBox.style.display = "block";
                inflightBox.innerHTML = `
                    <div class="notice-box" style="margin:0; font-size:11.5px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                        <span>⏳ <strong>Withdrawal Cooldown:</strong> ~${cdSec}s remaining before next broadcast.</span>
                        <button type="button" id="btn-wd-refresh-cd" class="zap-mini-btn">↻ REFRESH</button>
                    </div>
                `;
                const cdBtn = byId("btn-wd-refresh-cd");
                if (cdBtn) {
                    cdBtn.onclick = async () => {
                        P.touchActivity();
                        cdBtn.disabled = true;
                        cdBtn.textContent = "SYNCING...";
                        await P.refreshPocketState(false);
                        if (activeDrawerMode === "withdraw") {
                            renderWdInflightStatus();
                            refreshWdQuote(false);
                        }
                    };
                }
                return;
            }

            inflightBox.style.display = "none";
            inflightBox.innerHTML = "";
        };

        const resetWdBanner = () => {
            if (resBox && resBox.style.display !== "none") {
                resBox.style.display = "none";
                resBox.innerHTML = "";
            }
            if (execBtn) execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN";
        };

        const syncRailButtons = () => {
            if (btnStd) btnStd.className = selectedRail === "POCKET_WITHDRAW" ? "btn-primary" : "btn-cream";
            if (btnSp && sponsConfigured) {
                btnSp.className = selectedRail === "SPONSORED_WITHDRAW" ? "btn-primary" : "btn-cream";
            }
        };

        const setRail = (r) => {
            if (r === "SPONSORED_WITHDRAW" && !sponsConfigured) return;
            selectedRail = r;
            syncRailButtons();
            refreshWdQuote(true);
        };
        if (btnStd) btnStd.onclick = () => setRail("POCKET_WITHDRAW");
        if (btnSp && sponsConfigured) {
            btnSp.onclick = () => setRail("SPONSORED_WITHDRAW");
        }

        byId("btn-wd-self").onclick = () => {
            recipInp.value = myAddr;
            refreshWdQuote(true);
        };

        const refreshWdQuote = (clearBanner = false) => {
            if (clearBanner) resetWdBanner();
            const myWdSeq = ++withdrawQuoteSeq;
            activeQuote = null;
            execBtn.disabled = true;

            const curStation = P.getActivePocketStationUrl();
            const curInfo = P.getPocketStationInfo();

            const rawRecipVal = String(recipInp.value || "").trim();
            const unwrapped = C.unwrapNahPaymentInput(rawRecipVal);
            if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== rawRecipVal)) {
                try {
                    const dec = C.decodeNahPaymentUri(unwrapped, curStation, true);
                    recipInp.value = dec.recipient_address;
                    if (dec.amount_nah_big > 0n) {
                        amtInp.value = dec.amount_nah_big.toLocaleString("en-US");
                    }
                    if (dec.preferred_rail === "POCKET_WITHDRAW" || (dec.preferred_rail === "SPONSORED_WITHDRAW" && sponsConfigured)) {
                        selectedRail = dec.preferred_rail;
                        syncRailButtons();
                    }
                } catch (e) {}
            }

            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const forbiddenReason = C.isValidP2trAddress(cleanR)
                ? C.getForbiddenRecipientReason(cleanR, curInfo)
                : "";

            if (badgeEl) {
                if (C.isValidP2trAddress(cleanR) && !forbiddenReason) {
                    badgeEl.style.display = "block";
                    badgeEl.innerHTML = `${cleanR === myAddr ? "✓ Your Bitcoin Wallet Checksum: " : "✓ Destination Checksum: "}${C.formatAddressHighlight(cleanR)}`;
                } else {
                    badgeEl.style.display = "none";
                }
            }

            if (forbiddenReason) {
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(forbiddenReason)}</span>`;
                return;
            }

            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!C.isValidP2trAddress(cleanR) || !amtBig) {
                qBox.innerHTML = "Enter a valid <span class='inline-code'>bc1p</span> destination and whole-number <strong>nah</strong> amount.";
                return;
            }
            if (quoteDebounceTimer) clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = setTimeout(async () => {
                if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;
                try {
                    const liveStation = P.getActivePocketStationUrl();
                    const liveInfo = P.getPocketStationInfo();
                    const q = await P.postStationJson(liveStation, "/station/v1/quote", {
                        rail: selectedRail,
                        sender_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    });
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;

                    activeQuote = q;
                    const curBal = P.resolveQuotedPocketBalance(q);
                    const minFl = P.getPolicyBound(liveInfo, "min_pocket_balance_nah", 1n);
                    const liveMinWd = P.getPolicyBound(liveInfo, "min_l1_withdraw_nah", 1n);

                    if (selectedRail === "SPONSORED_WITHDRAW") {
                        const sq = q.sponsored_withdraw || {};
                        if (!sq.available) {
                            qBox.innerHTML = `<span style="color:#be123c;">⚠️ nah-paid withdrawals are temporarily paused on this Station — switch to <strong>MY BTC FEE COIN</strong> above.</span>`;
                            return;
                        }
                        const maxWdBig = C.parseNonNegBigInt(sq.max_withdraw_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const maxWdFeeBig = C.parseNonNegBigInt(sq.max_withdraw_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const sponsFeeBig = C.parseNonNegBigInt(sq.sponsored_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                        const feeNah = (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;
                        const totDebit = amtBig + feeNah;
                        const okBal = curBal >= totDebit;
                        const rem = okBal ? (curBal - totDebit) : 0n;
                        const floorErr = okBal && rem > 0n && rem < minFl;

                        let warnHtml = "";
                        if (!okBal) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below total debit.</div>`;
                        } else if (floorErr) {
                            warnHtml = P.formatPocketFloorWarning(rem, minFl);
                        }

                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)}</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Station Exit Fee (paid in nah):</span><strong>${C.formatNahInt(feeNah)}</strong></div>
                            <div style="display:flex; justify-content:space-between; border-top:1px solid #dbeafe; margin-top:4px; padding-top:4px;"><span>• Total Pocket Debit:</span><strong>${C.formatNahInt(totDebit)}</strong></div>
                            ${warnHtml}
                        `;
                        execBtn.disabled = !(okBal && !floorErr);
                    } else {
                        const std = q.standard_withdraw || {};
                        const netSats = Number(std.recommended_fee_sats || 0);
                        const stSats = Number(std.station_fee_sats || 0);
                        const totSats = netSats + stSats;
                        const okBal = curBal >= amtBig;
                        const tooSmallNonSweep = amtBig < liveMinWd && amtBig !== curBal;
                        const rem = okBal ? (curBal - amtBig) : 0n;
                        const floorErr = okBal && rem > 0n && rem < minFl;
                        const highFeeNote = totSats > P.HIGH_MINER_FEE_WARN_SATS
                            ? `<div style="color:#b45309; margin-top:4px;">⚠️ High Bitcoin fee notice: Miner + exit fee is ${totSats.toLocaleString("en-US")} sats.</div>`
                            : "";

                        let warnHtml = "";
                        if (!okBal) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Pocket balance (${C.formatNahInt(curBal)}) is below withdrawal amount.</div>`;
                        } else if (tooSmallNonSweep) {
                            warnHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum withdrawal is ${C.formatNahInt(liveMinWd)} (or tap MAX to sweep your full ${C.formatNahInt(curBal)} balance).</div>`;
                        } else if (floorErr) {
                            warnHtml = P.formatPocketFloorWarning(rem, minFl);
                        }

                        qBox.innerHTML = `
                            <div style="display:flex; justify-content:space-between;"><span>• Timechain Payout to Recipient:</span><strong style="color:#059669;">${C.formatNahInt(amtBig)} (0 nah fee)</strong></div>
                            <div style="display:flex; justify-content:space-between;"><span>• Bitcoin Miner + Exit Fee:</span><strong>${totSats.toLocaleString("en-US")} sats (from your BTC fee coin)</strong></div>
                            <div style="font-size:10.5px; color:#64748b; margin-top:4px;">🛡️ Browser verifies Vault inputs on the Bitcoin timechain, pins exact sat outputs &amp; recomputes BIP-341 TapSighash locally.</div>
                            ${highFeeNote}
                            ${warnHtml}
                        `;
                        execBtn.disabled = !(okBal && !tooSmallNonSweep && !floorErr);
                    }
                } catch (err) {
                    if (myWdSeq !== withdrawQuoteSeq || activeDrawerMode !== "withdraw") return;
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
                }
            }, 160);
        };

        recipInp.oninput = () => { P.touchActivity(); refreshWdQuote(true); };
        amtInp.oninput = () => { P.touchActivity(); P.formatInputDigitsAsNah(amtInp); refreshWdQuote(true); };

        byId("btn-wd-max").onclick = async () => {
            P.touchActivity();
            if (!P.getWalletStateSnap() && navigator.onLine) {
                await P.refreshPocketState(false);
            }
            const liveSnap = P.getWalletStateSnap();
            const curBal = C.parseNonNegBigInt(
                (activeQuote && activeQuote.pocket_bounds && activeQuote.pocket_bounds.pocket_nahs) ??
                (liveSnap && liveSnap.pocket_sync && liveSnap.pocket_sync.pocket_nahs),
                C.MAX_NAH_SUPPLY
            ) ?? 0n;
            if (curBal <= 0n) {
                qBox.innerHTML = `<span style="color:#be123c;">⚠️ Your Pocket balance on this Station is currently 0 nahs.</span>`;
                return;
            }
            if (selectedRail === "POCKET_WITHDRAW") {
                amtInp.value = curBal.toLocaleString("en-US");
                refreshWdQuote(true);
            } else {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/quote", {
                        rail: "SPONSORED_WITHDRAW",
                        sender_address: myAddr
                    });
                    const mx = C.parseNonNegBigInt(q.sponsored_withdraw && q.sponsored_withdraw.max_withdraw_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    if (mx > 0n) {
                        amtInp.value = mx.toLocaleString("en-US");
                        refreshWdQuote(true);
                    } else {
                        qBox.innerHTML = `<span style="color:#be123c;">⚠️ Balance (${C.formatNahInt(curBal)}) is below the nah-paid withdrawal minimum (${C.formatNahInt(minWdBig)}) — tap <strong>⛓️ MY BTC FEE COIN</strong> above to sweep your full balance.</span>`;
                    }
                } catch (err) {
                    qBox.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message || "Could not calculate max withdrawal")}</span>`;
                }
            }
        };

        execBtn.onclick = async () => {
            const liveInfo = P.getPocketStationInfo();
            const liveStation = P.getActivePocketStationUrl();
            if (!activeQuote || !P.isUnlockedFor(myAddr) || !liveInfo) return;
            P.touchActivity();
            const gateNow = P.getPocketStationGate();
            if (!gateNow.allowWithdraw) {
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = P.renderErrorNoticeHtml(gateNow.reason);
                }
                execBtn.disabled = true;
                return;
            }

            const cleanR = String(recipInp.value || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount(amtInp.value);
            if (!amtBig) return;
            const liveSnap = P.getWalletStateSnap();
            const nonce = Number((liveSnap && liveSnap.pocket_sync && liveSnap.pocket_sync.next_auth_nonce) || 1);

            try {
                execBtn.disabled = true;
                execBtn.textContent = "🔐 VERIFYING & SIGNING BITCOIN TX...";

                let finalResp;
                if (selectedRail === "SPONSORED_WITHDRAW") {
                    const sq = activeQuote.sponsored_withdraw || {};
                    const maxWdBig = C.parseNonNegBigInt(sq.max_withdraw_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const maxWdFeeBig = C.parseNonNegBigInt(sq.max_withdraw_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const sponsFeeBig = C.parseNonNegBigInt(sq.sponsored_fee_nah ?? 0, C.MAX_NAH_SUPPLY) ?? 0n;
                    const maxFeeBig = (amtBig === maxWdBig && maxWdFeeBig > 0n) ? maxWdFeeBig : sponsFeeBig;

                    const auth = await C.buildSignedStationAuth({
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        action: "withdraw_spons",
                        parts: [myAddr, cleanR, amtBig.toString(), maxFeeBig.toString(), String(nonce)],
                        serverTimeOffsetSec: P.getPocketServerOffsetSec(),
                        expectedAddress: myAddr
                    });
                    finalResp = await P.postStationJson(liveStation, "/station/v1/pocket/withdraw/sponsored", {
                        user_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig),
                        max_sponsored_fee_nah: C.toJsonSafeInt(maxFeeBig),
                        auth_nonce: nonce,
                        ...auth
                    });
                } else {
                    const coins = await C.fetchCrossVerifiedL1Coins(myAddr, liveStation);
                    const std = activeQuote.standard_withdraw || {};
                    const quotedStationFeeSats = Math.max(0, Math.floor(Number(std.station_fee_sats || 0)));
                    const pick = C.selectFeeCoinsForWithdrawal({
                        recommendedFeeSats: std.recommended_fee_sats,
                        stationFeeSats: quotedStationFeeSats,
                        btcFeeCoins: coins.btc_fee_coins || [],
                        feerateSatVb: std.feerate_sat_vb || 1.5
                    });
                    if (!pick.ok) throw new Error(pick.reason);

                    const reqOps = pick.selected.map(c => c.outpoint);
                    const authPrep = await C.buildSignedStationAuth({
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        action: "withdraw_prep",
                        parts: [myAddr, cleanR, amtBig.toString(), String(pick.feeSats), reqOps.join(","), String(nonce)],
                        serverTimeOffsetSec: P.getPocketServerOffsetSec(),
                        expectedAddress: myAddr
                    });
                    const prepResp = await P.postStationJson(liveStation, "/station/v1/pocket/withdraw/prepare", {
                        user_address: myAddr,
                        recipient_address: cleanR,
                        amount_nah: C.toJsonSafeInt(amtBig),
                        fee_sats: pick.feeSats,
                        user_sat_outpoints: reqOps,
                        auth_nonce: nonce,
                        ...authPrep
                    });

                    let signedConf;
                    try {
                        signedConf = await C.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: myAddr,
                            recipientAddress: cleanR,
                            amountNah: amtBig,
                            selectedFeeCoins: pick.selected,
                            vaultAddress: liveInfo.vault_address,
                            expectedMinerFeeSats: pick.feeSats,
                            expectedStationFeeSats: quotedStationFeeSats
                        });
                    } catch (verifyErr) {
                        await P.cancelPreparedWithdrawal(prepResp.withdrawal_id, null).catch(() => {});
                        throw verifyErr;
                    }

                    const authConf = await C.buildSignedStationAuth({
                        stationPubkeyHex: liveInfo.station_pubkey_hex,
                        action: "withdraw_conf",
                        parts: [signedConf.withdrawal_id, signedConf.txid],
                        serverTimeOffsetSec: P.getPocketServerOffsetSec(),
                        expectedAddress: myAddr
                    });
                    finalResp = await P.postStationJson(liveStation, "/station/v1/pocket/withdraw/confirm", {
                        withdrawal_id: signedConf.withdrawal_id,
                        user_sat_sigs_hex: signedConf.user_sat_sigs_hex,
                        ...authConf
                    });
                    C.markSessionOutpointsSpent(signedConf.spent_user_outpoints);
                }

                P.applyImmediatePocketSync(finalResp);
                if (!P.isUnlockedFor(myAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = `
                        <div class="card-dark" style="margin:0; border-color:#10b981;">
                            <div style="color:#34d399; font-weight:700; margin-bottom:4px;">✅ BITCOIN TIMECHAIN PAYOUT BROADCASTED!</div>
                            <div style="font-size:11px; color:#cbd5e1; word-break:break-all;">
                                Sent <strong>${C.formatNahInt(amtBig)}</strong> to ${esc(cleanR)}<br>
                                TxID: <a href="https://mempool.space/tx/${esc(finalResp.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fada5e; text-decoration:underline;">${esc(finalResp.txid)} ↗</a>
                            </div>
                        </div>
                    `;
                }
                execBtn.textContent = "✓ BROADCASTED ON BITCOIN";
                await P.refreshPocketState(false);
                if (activeDrawerMode === "withdraw") {
                    renderWdInflightStatus();
                }
            } catch (err) {
                if (!P.isUnlockedFor(myAddr)) return;
                if (resBox) {
                    resBox.style.display = "block";
                    resBox.innerHTML = P.renderErrorNoticeHtml(err.message);
                }
                execBtn.textContent = "📤 VERIFY & BROADCAST ON BITCOIN";
                await P.refreshPocketState(false);
                if (activeDrawerMode === "withdraw") {
                    renderWdInflightStatus();
                    refreshWdQuote(false);
                }
            }
        };

        renderWdInflightStatus();
        refreshWdQuote(false);

        if (scrollToDrawer) {
            P.scrollElementIntoViewSmooth("pocket-drawer-box");
        }
    }

    // --- 7. TAB 4: KEYLESS MERCHANT & COMMUNITY REGISTER POS (0-CONF -> 1-CONF UPGRADE) ---
    function stopPosPolling() {
        if (posPollTimer) {
            clearTimeout(posPollTimer);
            posPollTimer = null;
        }
    }

    function nextPosPollDelay() {
        if (!posActiveSale) return 0;
        return (!posActiveSale.isStatic && posActiveSale.paid) ? POS_IDLE_POLL_MS : POS_POLL_MS;
    }

    function primePosAudioContext() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            if (!posAudioCtx || posAudioCtx.state === "closed") {
                posAudioCtx = new Ctx();
            }
            if (posAudioCtx.state === "suspended") {
                posAudioCtx.resume().catch(() => {});
            }
        } catch (e) {}
    }

    function playPosSuccessTone() {
        try {
            primePosAudioContext();
            if (!posAudioCtx) return;
            const osc = posAudioCtx.createOscillator();
            const gain = posAudioCtx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, posAudioCtx.currentTime);
            osc.frequency.setValueAtTime(880, posAudioCtx.currentTime + 0.09);
            gain.gain.setValueAtTime(0.08, posAudioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, posAudioCtx.currentTime + 0.28);
            osc.connect(gain);
            gain.connect(posAudioCtx.destination);
            osc.start();
            osc.stop(posAudioCtx.currentTime + 0.29);
        } catch (e) {}
    }

    function getActivePosQrPayload() {
        if (!posActiveSale) return "";
        return posQrFormat === "web" ? posActiveSale.webUri : posActiveSale.rawUri;
    }

    function renderActivePosQrPayload() {
        const P = pocket();
        const btnWeb = byId("btn-pos-mode-web");
        const btnRaw = byId("btn-pos-mode-raw");
        if (btnWeb) btnWeb.classList.toggle("active", posQrFormat === "web");
        if (btnRaw) btnRaw.classList.toggle("active", posQrFormat === "raw");
        if (!posActiveSale) return;
        const payload = getActivePosQrPayload();
        P.renderSafeQrSvg(byId("pos-qr-svg-slot"), payload);
        const uriEl = byId("pos-uri-text");
        if (uriEl) uriEl.textContent = payload;
    }

    async function loadMerchantPosStation(rawUrl) {
        const C = core();
        const P = pocket();
        const card = byId("pos-register-card");
        const inp = byId("pos-station-input");
        const amtInp = byId("pos-amount-input");
        const loadBtn = byId("btn-pos-connect");
        stopPosPolling();

        let normUrl;
        try {
            normUrl = C.coerceStationInputUrl(rawUrl || (inp && inp.value) || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            if (card) card.innerHTML = `<span style="color:#be123c;">⚠️ ${esc(err.message)}</span>`;
            return false;
        }
        if (posActiveSale && normUrl !== activePosStationUrl) {
            clearPosSale();
        }
        if (inp) inp.value = normUrl;
        if (card) card.textContent = "Loading Station register & checking Bitcoin Vault proof...";
        if (loadBtn) {
            loadBtn.disabled = true;
            loadBtn.textContent = "LOADING...";
        }

        try {
            const bundle = await P.fetchAndVerifyStationBundle(normUrl, false);
            const info = bundle.info;
            const coldAddr = String(info.cold_address || "").trim().toLowerCase();
            if (!C.isValidP2trAddress(coldAddr)) {
                throw new Error("Station has not configured a valid bc1p STATION_COLD_ADDRESS yet.");
            }
            const forbiddenCold = C.getForbiddenRecipientReason(coldAddr, info);
            if (forbiddenCold) {
                throw new Error(`Station has not configured a personal STATION_COLD_ADDRESS yet (${forbiddenCold})`);
            }

            activePosStationUrl = normUrl;
            posStationInfo = info;
            posUrlBinding = bundle.urlBind;
            posColdAddress = coldAddr;
            posLoadedOnce = true;
            try { localStorage.setItem(P.POS_STATION_KEY, normUrl); } catch (e) {}

            const minTr = P.getPolicyBound(info, "min_transfer_nah", 1n);
            const feePpm = Number((info.fee_schedule && info.fee_schedule.send_fee_ppm) ?? 1);
            if (amtInp) {
                amtInp.placeholder = `e.g. 250,000 (min ${C.formatNahInt(minTr)})`;
            }

            const privateNote = bundle.urlBind.privateUnbound ? " • Private/Unbound URL" : "";
            const posFixBtn = P.buildSafeBoundSwitchBtn(normUrl, bundle.urlBind, "data-switch-pos-station", "LOAD BOUND POS URL");
            const errReason = !bundle.urlBind.ok
                ? bundle.urlBind.reason
                : (!bundle.porRes.ok ? bundle.porRes.reason : (!bundle.vaultStatus.coversLiabilities ? bundle.vaultStatus.reason : (info.status_note || "Reserve deficit detected")));

            let headColor = "#be123c";
            let headLine = `⚠️ ${esc(errReason)}`;
            if (bundle.reserveHealthy) {
                headColor = "#059669";
                headLine = `✓ Register Ready • Bitcoin Vault Verified${esc(privateNote)}`;
            } else if (bundle.confirmingOnly) {
                headColor = "#0b4594";
                headLine = `⏳ Register Ready • ${esc(bundle.vaultStatus.reason)}${esc(privateNote)}`;
            } else if (bundle.explorerOfflineOnly) {
                headColor = "#b45309";
                headLine = `⏳ Register Ready • Schnorr Proof OK (Timechain Explorer Offline)${esc(privateNote)}`;
            }

            if (card) {
                card.innerHTML = `
                    <div style="color:${headColor}; font-weight:700; margin-bottom:4px;">
                        ${headLine}
                    </div>
                    ${posFixBtn}
                    <div style="word-break:break-all; font-family:var(--font-mono); font-size:11px;">
                        ❄️ Cold Wallet Target: <strong>${C.formatAddressHighlight(coldAddr)}</strong>
                    </div>
                    <div style="font-size:11px; color:#64748b; margin-top:3px;">
                        Min counter sale / check-in: <strong>${C.formatNahInt(minTr)}</strong> • Fee: <strong>${esc(P.formatFeeRatePlain(feePpm))}</strong>
                    </div>
                `;
            }

            await pollPosCounterState(false);
            return true;
        } catch (err) {
            posStationInfo = null;
            posUrlBinding = null;
            posColdAddress = "";
            if (card) card.innerHTML = `<span style="color:#be123c;">❌ ${esc(err.message || "Could not load Station POS")}</span>`;
            return false;
        } finally {
            if (loadBtn) {
                loadBtn.disabled = false;
                loadBtn.textContent = "LOAD POS";
            }
        }
    }

    async function pollPosCounterState(scheduleNext = true) {
        if (!posStationInfo || !posColdAddress) return;
        if (posPollInFlight) {
            const delay = nextPosPollDelay();
            if (scheduleNext && delay > 0 && !posPollTimer && !document.hidden) {
                posPollTimer = setTimeout(() => pollPosCounterState(true), delay);
            }
            return;
        }

        const C = core();
        const P = pocket();
        const pollUrl = activePosStationUrl;
        const pollCold = posColdAddress;
        const pollPubkey = posStationInfo.station_pubkey_hex;
        const saleSnap = posActiveSale;
        const saleSeqAtStart = saleSnap ? saleSnap.saleSeq : posSaleSeq;
        stopPosPolling();
        posPollInFlight = true;

        try {
            const st = await P.fetchJson(`${pollUrl}/station/v1/state/${encodeURIComponent(pollCold)}`);
            if (pollUrl !== activePosStationUrl || pollCold !== posColdAddress || !posStationInfo) {
                return;
            }
            const incoming = (st.recent_transfers || []).filter(
                tx => String(tx.recipient_address || "").toLowerCase() === pollCold
            );

            await renderPosRecentReceipts(incoming, pollPubkey);

            if (posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && (posActiveSale.isStatic || !posActiveSale.paid)) {
                posActiveSale.pollCount = (posActiveSale.pollCount || 0) + 1;
                const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);

                const orderedNew = incoming.slice().reverse();
                for (const tx of orderedNew) {
                    if (!tx || !tx.transfer_id || posActiveSale.baselineIds.has(tx.transfer_id)) continue;
                    const txTs = Number(tx.created_at || 0);
                    if (posActiveSale.serverFloorTs > 0 && txTs > 0 && txTs < posActiveSale.serverFloorTs) {
                        continue;
                    }
                    const txAmtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const amtMatches = posActiveSale.isStatic ? (txAmtBig >= minTr) : (txAmtBig === posActiveSale.amountBig);
                    if (!amtMatches) continue;

                    const sigOk = await C.verifyPaymentReceipt(tx, pollPubkey);
                    if (!sigOk || !posActiveSale || posActiveSale.saleSeq !== saleSeqAtStart || pollUrl !== activePosStationUrl) {
                        continue;
                    }

                    const rail = String(tx.rail || "").trim().toUpperCase();
                    const matchCode = C.formatReceiptMatchCode(tx.transfer_id);

                    if (rail === "POCKET_TO_POCKET") {
                        posActiveSale.baselineIds.add(tx.transfer_id);
                        posActiveSale.tapCount = (posActiveSale.tapCount || 0) + 1;
                        playPosSuccessTone();

                        const banner = byId("pos-paid-banner");
                        const memBanner = byId("pos-mempool-banner");
                        const pollSt = byId("pos-poll-status");

                        if (posActiveSale.isStatic) {
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-mono); font-size:16px; margin-bottom:5px;">
                                        ✅ TAP #${posActiveSale.tapCount}: +${C.formatNahInt(txAmtBig)} PAID!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:500;">
                                        BIP-340 Schnorr Verified • Payer: ${C.shortAddress(tx.sender_address)} • ${esc(P.formatLocalTime(tx.created_at))}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#059669";
                                pollSt.textContent = "🟢 Static Counter QR live — ready for next tap...";
                            }
                        } else {
                            posActiveSale.paid = true;
                            if (memBanner) memBanner.style.display = "none";
                            if (banner) {
                                banner.style.display = "block";
                                banner.innerHTML = `
                                    <div style="font-family:var(--font-mono); font-size:16.5px; margin-bottom:5px;">
                                        ✅ PAID ${C.formatNahInt(txAmtBig)}!
                                    </div>
                                    <div style="margin-bottom:6px;">
                                        <span class="match-code-chip">RECEIPT CODE ${esc(matchCode)}</span>
                                    </div>
                                    <div style="font-size:11.5px; font-weight:500;">
                                        BIP-340 Schnorr Signature Verified • Payer: ${C.shortAddress(tx.sender_address)}
                                    </div>
                                `;
                            }
                            if (pollSt) {
                                pollSt.style.color = "#059669";
                                pollSt.textContent = "✓ Instant Pocket payment settled & queued for Cold Wallet sweep.";
                            }
                            break;
                        }
                    } else if (rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") {
                        posActiveSale.baselineIds.add(tx.transfer_id);
                        posActiveSale.mempoolSeenReceiptId = String(tx.transfer_id);
                        const memBanner = byId("pos-mempool-banner");
                        if (memBanner && (posActiveSale.isStatic || !posActiveSale.mempoolSeenTxid)) {
                            memBanner.style.display = "block";
                            memBanner.innerHTML = `
                                <div style="color:#fada5e; font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                                    ⏳ BITCOIN TIMECHAIN PAYOUT BROADCAST (0 CONFS • ${esc(matchCode)})
                                </div>
                                <div style="font-weight:500; color:#fceea7;">
                                    Buyer broadcast <strong>${C.formatNahInt(txAmtBig)}</strong> on the Bitcoin timechain. Wait for Bitcoin confirmation on larger orders (<a href="https://mempool.space/address/${esc(pollCold)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>).
                                </div>
                            `;
                        }
                    }
                }

                if ((posActiveSale.isStatic || !posActiveSale.paid) &&
                    (posActiveSale.pollCount === 1 || posActiveSale.pollCount % 3 === 0)) {
                    const hit = await C.detectColdAddressMempoolNah({
                        coldAddress: pollCold,
                        vaultAddress: posStationInfo.vault_address || "",
                        exactAmountNah: posActiveSale.isStatic ? 0n : posActiveSale.amountBig,
                        minAmountNah: posActiveSale.isStatic ? minTr : posActiveSale.amountBig,
                        baseline: posActiveSale.coldBaseline,
                        watchedMempoolTxids: posActiveSale.watchedMempoolTxids,
                        paidTxids: posActiveSale.paidL1Txids
                    });
                    if (hit && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && pollUrl === activePosStationUrl && (posActiveSale.isStatic || !posActiveSale.paid)) {
                        const banner = byId("pos-paid-banner");
                        const memBanner = byId("pos-mempool-banner");
                        const pollSt = byId("pos-poll-status");

                        if (hit.confirmed) {
                            posActiveSale.paidL1Txids.add(hit.txid);
                            posActiveSale.watchedMempoolTxids.delete(hit.txid);
                            posActiveSale.tapCount = (posActiveSale.tapCount || 0) + 1;
                            playPosSuccessTone();

                            const payerTxt = hit.counterparty ? ` • Payer: ${C.shortAddress(hit.counterparty)}` : "";
                            const blkTxt = Number(hit.blockHeight || 0) > 0 ? `Block #${Number(hit.blockHeight).toLocaleString("en-US")}` : "Confirmed";

                            if (posActiveSale.isStatic) {
                                if (posActiveSale.mempoolSeenTxid === hit.txid) {
                                    posActiveSale.mempoolSeenTxid = "";
                                    if (memBanner) memBanner.style.display = "none";
                                }
                                if (banner) {
                                    banner.style.display = "block";
                                    banner.innerHTML = `
                                        <div style="font-family:var(--font-mono); font-size:15.5px; margin-bottom:5px;">
                                            ✅ TAP #${posActiveSale.tapCount}: +${C.formatNahInt(hit.amountNahBig)} CONFIRMED ON BITCOIN!
                                        </div>
                                        <div style="font-size:11.5px; font-weight:500;">
                                            ${esc(blkTxt)}${payerTxt} • <a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">View Tx ↗</a>
                                        </div>
                                    `;
                                }
                            } else {
                                posActiveSale.paid = true;
                                if (memBanner) memBanner.style.display = "none";
                                if (banner) {
                                    banner.style.display = "block";
                                    banner.innerHTML = `
                                        <div style="font-family:var(--font-mono); font-size:16px; margin-bottom:5px;">
                                            ✅ CONFIRMED ${C.formatNahInt(hit.amountNahBig)} ON BITCOIN!
                                        </div>
                                        <div style="font-size:11.5px; font-weight:500;">
                                            ${esc(blkTxt)}${payerTxt} • <a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">View Tx ↗</a>
                                        </div>
                                    `;
                                }
                                if (pollSt) {
                                    pollSt.style.color = "#059669";
                                    pollSt.textContent = `✓ Direct Bitcoin timechain payment confirmed (${blkTxt}).`;
                                }
                            }
                        } else {
                            posActiveSale.watchedMempoolTxids.add(hit.txid);
                            posActiveSale.mempoolSeenTxid = hit.txid;
                            if (memBanner) {
                                memBanner.style.display = "block";
                                memBanner.innerHTML = `
                                    <div style="color:#fada5e; font-family:var(--font-mono); font-size:11.5px; font-weight:700; margin-bottom:4px;">
                                        ⏳ BITCOIN TIMECHAIN MEMPOOL DETECTED (0 CONFS)
                                    </div>
                                    <div style="font-weight:500; color:#fceea7;">
                                        Buyer broadcast <strong>${C.formatNahInt(hit.amountNahBig)}</strong> directly on the Bitcoin timechain — auto-upgrades to green once confirmed (<a href="https://mempool.space/tx/${esc(hit.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; text-decoration:underline;">View Mempool Tx ↗</a>).
                                    </div>
                                `;
                            }
                        }
                    }
                }
            }
        } catch (e) {
        } finally {
            posPollInFlight = false;
        }

        const nextDelay = nextPosPollDelay();
        if (scheduleNext && nextDelay > 0 && posActiveSale && posActiveSale.saleSeq === saleSeqAtStart && !document.hidden) {
            const merchPane = byId("tab-merchant");
            if (merchPane && merchPane.classList.contains("active")) {
                posPollTimer = setTimeout(() => pollPosCounterState(true), nextDelay);
            }
        }
    }

    async function renderPosRecentReceipts(incomingList, stationPubkeyHex) {
        const C = core();
        const P = pocket();
        const el = byId("pos-recent-list");
        if (!el) return;
        if (!incomingList.length) {
            el.innerHTML = `No payments recorded yet for ${C.shortAddress(posColdAddress)}.`;
            return;
        }
        const rows = [];
        for (const tx of incomingList.slice(0, 12)) {
            const ok = await C.verifyPaymentReceipt(tx, stationPubkeyHex);
            const matchCode = C.formatReceiptMatchCode(tx.transfer_id);
            const rail = String(tx.rail || "").trim().toUpperCase();
            const isInstantPocket = rail === "POCKET_TO_POCKET";
            const railBadge = isInstantPocket
                ? `<span style="color:#059669; font-size:10.5px; font-weight:700; margin-left:4px;">⚡ INSTANT</span>`
                : `<span style="background:#fff7ed; color:#9a3412; border:1px solid #f4a261; border-radius:4px; padding:1px 5px; font-size:9.5px; font-weight:700; margin-left:4px;">⛓️ TIMECHAIN (CHECK CONFS)</span>`;

            rows.push(`
                <div style="padding:8px 0; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between; align-items:center; gap:8px;">
                    <div>
                        <strong style="font-family:var(--font-mono); color:${isInstantPocket ? "#059669" : "#9a3412"};">+${C.formatNahInt(tx.amount_nah)}</strong>
                        <span style="background:#060d1c; color:#fada5e; border-radius:4px; padding:1px 6px; font-family:var(--font-mono); font-size:10px; font-weight:700; margin-left:4px;">${esc(matchCode)}</span>
                        ${railBadge}
                        ${ok ? '<span style="color:#059669; font-size:11px; font-weight:700;"> ✓</span>' : '<span style="color:#be123c;"> ⚠️</span>'}
                        <div style="font-size:10.5px; color:#64748b; margin-top:2px;">From: ${C.shortAddress(tx.sender_address)}</div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${esc(P.formatLocalTime(tx.created_at))}</span>
                </div>
            `);
        }
        el.innerHTML = rows.join("");
    }

    async function launchPosQrSession(isStaticMode = false) {
        const C = core();
        const P = pocket();
        const makeBtn = byId("btn-pos-make-qr");
        const staticBtn = byId("btn-pos-static-qr");
        const activeBtn = isStaticMode ? staticBtn : makeBtn;
        const defaultBtnLabel = isStaticMode ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";
        if ((makeBtn && makeBtn.disabled) || (staticBtn && staticBtn.disabled)) return;

        primePosAudioContext();

        if (!posStationInfo || !posColdAddress) {
            const ok = await loadMerchantPosStation();
            if (!ok) return;
        }
        if (posUrlBinding && !posUrlBinding.ok) {
            alert(`Station URL mismatch: ${posUrlBinding.reason}. Load the bound Station HTTPS URL before displaying a live payment QR.`);
            return;
        }

        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        const minTr = P.getPolicyBound(posStationInfo, "min_transfer_nah", 1n);
        const maxPay = P.getPolicyBound(posStationInfo, "max_payment_nahs", C.MAX_NAH_SUPPLY);

        let amtBig = 0n;
        if (!isStaticMode) {
            const parsed = C.parseStrictNahAmount(amtInp ? amtInp.value : "");
            if (!parsed || parsed < minTr) {
                alert(`Enter a whole-number sale price of at least ${C.formatNahInt(minTr)} (or tap STATIC COUNTER QR to let buyers enter the amount).`);
                return;
            }
            if (parsed > maxPay) {
                alert(`Sale price exceeds this Station's single-tap limit (${C.formatNahInt(maxPay)}).`);
                return;
            }
            amtBig = parsed;
        }

        stopPosPolling();
        const mySaleSeq = ++posSaleSeq;
        const memo = C.truncateUtf8Str(String((memoInp && memoInp.value) || "").trim(), 60);

        let snap;
        let coldBaseline;
        try {
            if (makeBtn) makeBtn.disabled = true;
            if (staticBtn) staticBtn.disabled = true;
            if (activeBtn) activeBtn.textContent = "⏳ LOCKING BASELINE...";
            [snap, coldBaseline] = await Promise.all([
                P.fetchJson(`${activePosStationUrl}/station/v1/state/${encodeURIComponent(posColdAddress)}`),
                C.snapshotColdAddressBaseline(posColdAddress)
            ]);
        } catch (err) {
            alert("Cannot generate live Payment QR while offline or unable to reach your Station — check Wi-Fi/5G and try again.");
            return;
        } finally {
            if (makeBtn) makeBtn.disabled = false;
            if (staticBtn) staticBtn.disabled = false;
            if (activeBtn) activeBtn.textContent = defaultBtnLabel;
        }

        if (mySaleSeq !== posSaleSeq) return;

        const baselineIds = new Set();
        (snap.recent_transfers || []).forEach(tx => {
            if (tx && tx.transfer_id) baselineIds.add(tx.transfer_id);
        });
        const serverFloorTs = Math.max(0, Number(snap.server_unix_time || 0) - 5);

        await renderPosRecentReceipts(
            (snap.recent_transfers || []).filter(tx => String(tx.recipient_address || "").toLowerCase() === posColdAddress),
            posStationInfo.station_pubkey_hex
        );

        const rawUri = C.encodeNahPaymentUri({
            recipientAddress: posColdAddress,
            amountNah: isStaticMode ? 0n : amtBig,
            stationUrl: activePosStationUrl,
            memo
        });
        const webUri = C.encodeNahWebQrUrl(rawUri);

        posActiveSale = {
            saleSeq: mySaleSeq,
            isStatic: Boolean(isStaticMode),
            amountBig: amtBig,
            memo,
            rawUri,
            webUri,
            baselineIds,
            coldBaseline,
            watchedMempoolTxids: new Set(),
            paidL1Txids: new Set(),
            serverFloorTs,
            paid: false,
            tapCount: 0,
            mempoolSeenReceiptId: "",
            mempoolSeenTxid: "",
            pollCount: 0
        };

        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        const head = byId("pos-sale-headline");
        const pollSt = byId("pos-poll-status");

        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (head) {
            head.textContent = isStaticMode
                ? (`🪧 STATIC COUNTER QR` + (memo ? ` • ${memo}` : ` • Buyer enters nah`))
                : (`💎 ${C.formatNahInt(amtBig)}` + (memo ? ` • ${memo}` : ""));
        }
        renderActivePosQrPayload();
        if (pollSt) {
            pollSt.style.color = "#0b4594";
            const waitLabel = isStaticMode
                ? "🟢 Static Counter QR live — waiting for taps..."
                : "⏳ Waiting for customer tap...";
            pollSt.innerHTML = `${waitLabel} (<a href="https://mempool.space/address/${esc(posColdAddress)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; text-decoration:underline;">View Cold Address on Bitcoin ↗</a>)`;
        }
        if (qrBox) {
            qrBox.style.display = "block";
            P.scrollElementIntoViewSmooth(qrBox);
        }

        posPollTimer = setTimeout(() => pollPosCounterState(true), POS_POLL_MS);
    }

    function clearPosSale() {
        posSaleSeq++;
        stopPosPolling();
        posActiveSale = null;
        const qrBox = byId("pos-qr-display-box");
        const banner = byId("pos-paid-banner");
        const memBanner = byId("pos-mempool-banner");
        const amtInp = byId("pos-amount-input");
        const memoInp = byId("pos-memo-input");
        if (banner) { banner.style.display = "none"; banner.innerHTML = ""; }
        if (memBanner) { memBanner.style.display = "none"; memBanner.innerHTML = ""; }
        if (qrBox) qrBox.style.display = "none";
        if (amtInp) amtInp.value = "";
        if (memoInp) memoInp.value = "";
    }

    function onMerchantTabActivated() {
        if (!posLoadedOnce && navigator.onLine) {
            loadMerchantPosStation(activePosStationUrl);
        } else if (posActiveSale && !posPollTimer) {
            pollPosCounterState(true);
        }
    }

    // --- 8. DEEP-LINK PEEK, STRICT-CSP EVENT DELEGATION & BOOT ---
    function peekIncomingDeepLinkNahUri() {
        const C = core();
        const P = pocket();
        let cand = "";
        try {
            const rawHash = String(window.location.hash || "");
            if (rawHash.length > 1) {
                cand = C.unwrapNahPaymentInput(rawHash);
            }
            if (!cand) {
                const sp = new URLSearchParams(window.location.search || "");
                const qp = sp.get("uri") || sp.get("qr") || sp.get("nah") || "";
                if (qp) cand = C.unwrapNahPaymentInput(qp);
            }
            if (!cand) return "";
            const dec = C.decodeNahPaymentUri(cand, P.getActivePocketStationUrl(), true);
            return dec.nah_uri;
        } catch (e) {
            return "";
        }
    }

    function handleIncomingDeepLink() {
        const foundUri = peekIncomingDeepLinkNahUri();
        if (!foundUri) return;
        const C = core();
        const P = pocket();
        P.openPayTab("tab-pocket");
        if (P.getUnlockedAccount() && C.isSessionUnlocked()) {
            P.setPendingDeepLinkUri("");
            P.clearAddressBarDeepLink();
            P.hidePocketNotice();
            routeDecodedUriOrSend(foundUri, true);
        } else {
            P.setPendingDeepLinkUri(foundUri);
            P.renderPendingDeepLinkNotice(true);
        }
    }

    function bindEvents() {
        const C = core();
        const P = pocket();

        document.addEventListener("click", (e) => {
            if (!e.target || typeof e.target.closest !== "function") return;

            const tabBtn = e.target.closest("[data-open-tab]");
            if (tabBtn) {
                e.preventDefault();
                const target = tabBtn.getAttribute("data-open-tab");
                if (!target) return;
                if (tabBtn.classList.contains("tab-btn")) {
                    P.openPayTab(target);
                } else {
                    setTimeout(() => P.openPayTab(target), 75);
                }
                return;
            }

            const copyBtn = e.target.closest("[data-copy-text]");
            if (copyBtn) {
                e.preventDefault();
                P.copyTextWithFeedback(copyBtn.getAttribute("data-copy-text") || "", copyBtn, "✓ COPIED!");
                return;
            }

            const dismissDl = e.target.closest("[data-dismiss-deeplink]");
            if (dismissDl) {
                e.preventDefault();
                P.setPendingDeepLinkUri("");
                P.clearAddressBarDeepLink();
                P.hidePocketNotice();
                return;
            }

            const rmBtn = e.target.closest("[data-remove-shop]");
            if (rmBtn) {
                e.preventDefault();
                P.removeSavedShop(rmBtn.getAttribute("data-remove-shop"));
                return;
            }

            const swBtn = e.target.closest("[data-switch-station]");
            if (swBtn) {
                e.preventDefault();
                const url = swBtn.getAttribute("data-switch-station");
                if (url) P.connectPocketStation(url, false, true);
                return;
            }

            const posSwBtn = e.target.closest("[data-switch-pos-station]");
            if (posSwBtn) {
                e.preventDefault();
                const posUrl = posSwBtn.getAttribute("data-switch-pos-station");
                if (posUrl) loadMerchantPosStation(posUrl);
                return;
            }

            const openDepBtn = e.target.closest("[data-open-deposit]");
            if (openDepBtn) {
                e.preventDefault();
                openDepositDrawer();
                return;
            }

            const openRecvBtn = e.target.closest("[data-open-recv]");
            if (openRecvBtn) {
                e.preventDefault();
                openReceiveQrDrawer();
                return;
            }

            const wdBtn = e.target.closest("[data-open-withdraw]");
            if (wdBtn) {
                e.preventDefault();
                openWithdrawDrawer("", "", "", "", true, true);
                return;
            }

            const zapPeerBtn = e.target.closest("[data-zap-addr]");
            if (zapPeerBtn) {
                e.preventDefault();
                const zapAddr = zapPeerBtn.getAttribute("data-zap-addr");
                if (zapAddr && P.getUnlockedAccount()) {
                    openSendDrawer(zapAddr, true, true);
                }
                return;
            }

            const namePeerBtn = e.target.closest("[data-name-peer]");
            if (namePeerBtn) {
                e.preventDefault();
                const peerAddr = namePeerBtn.getAttribute("data-name-peer") || "";
                const addrInp = byId("zap-peer-addr-input");
                const nameInp = byId("zap-peer-name-input");
                if (addrInp) addrInp.value = peerAddr;
                if (nameInp) {
                    nameInp.value = P.findSavedPeerHandle(peerAddr);
                    nameInp.focus();
                }
                return;
            }

            const rmPeerBtn = e.target.closest("[data-remove-peer]");
            if (rmPeerBtn) {
                e.preventDefault();
                P.removeSavedZapPeer(rmPeerBtn.getAttribute("data-remove-peer"));
            }
        });

        window.addEventListener("hashchange", handleIncomingDeepLink);

        window.addEventListener("pageshow", (e) => {
            if (e.persisted && P.getUnlockedAccount() && !C.isSessionUnlocked()) {
                P.lockPocketSession(true);
            }
        });

        const bindCopyBox = (btnId, boxId, copiedMsg) => {
            const btn = byId(btnId);
            if (!btn) return;
            btn.onclick = () => {
                const box = byId(boxId);
                if (box) P.copyTextWithFeedback(box.textContent || "", btn, copiedMsg);
            };
        };
        bindCopyBox("btn-copy-llm-prompt", "llm-copilot-prompt", "✓ PROMPT COPIED!");
        bindCopyBox("btn-copy-env-community", "env-preset-community", "✓ ZAP HUB PRESET COPIED!");
        bindCopyBox("btn-copy-env-retail", "env-preset-retail", "✓ RETAIL PRESET COPIED!");

        const chipsBox = byId("pay-import-chips");
        if (chipsBox) {
            ["copy", "cut", "contextmenu"].forEach(evtName => {
                chipsBox.addEventListener(evtName, ev => ev.preventDefault());
            });
        }

        window.addEventListener("online", () => {
            P.updateAirgapBar();
            if (!P.getPocketStationInfo()) P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
            else if (P.getUnlockedAccount()) P.refreshPocketState(false);
        });
        window.addEventListener("offline", P.updateAirgapBar);

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                stopCameraStream();
                P.maskImportChips();
                P.resetPasswordFields();
                stopPosPolling();
            } else if (posActiveSale) {
                const merchPane = byId("tab-merchant");
                if (merchPane && merchPane.classList.contains("active")) {
                    pollPosCounterState(true);
                }
            }
        });

        const togglePwd = (inpId, pairId, btnId) => {
            const btn = byId(btnId);
            if (!btn) return;
            btn.onclick = () => {
                const i1 = byId(inpId);
                const i2 = pairId ? byId(pairId) : null;
                if (!i1) return;
                const next = i1.type === "password" ? "text" : "password";
                i1.type = next;
                if (i2) i2.type = next;
                btn.textContent = next === "text" ? "HIDE" : "SHOW";
            };
        };
        togglePwd("pay-unlock-pwd", null, "btn-show-unlock-pwd");
        togglePwd("pay-import-pwd1", "pay-import-pwd2", "btn-show-import-pwd");

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        bindClick("btn-pocket-connect", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        bindClick("btn-open-pocket-import", P.openImportScreen);
        bindClick("btn-cancel-pocket-import", () => { P.clearImportPadState(); P.showPocketEntryOrUnlockScreen(); });
        bindClick("btn-pay-undo-word", P.undoImportWord);
        bindClick("btn-pay-clear-words", P.clearAllImportWords);
        bindClick("btn-pay-finalize-import", P.handleFinalizeImport);
        bindClick("btn-pay-unlock", P.handleUnlockPocket);
        bindClick("btn-pay-reset-vault", P.wipePocketPrompt);

        P.bindEnterKey("pocket-station-input", () => P.connectPocketStation((byId("pocket-station-input") || {}).value, false, true));
        P.bindEnterKey("pos-station-input", () => loadMerchantPosStation((byId("pos-station-input") || {}).value));
        P.bindEnterKey("pay-unlock-pwd", P.handleUnlockPocket);

        const p1Inp = byId("pay-import-pwd1");
        const p2Inp = byId("pay-import-pwd2");
        if (p1Inp) p1Inp.oninput = P.updatePasswordMeter;
        if (p2Inp) p2Inp.oninput = P.updatePasswordMeter;
        P.bindEnterKey(p2Inp, P.handleFinalizeImport);

        bindClick("btn-pocket-refresh", () => { P.touchActivity(); P.refreshPocketState(true); });
        bindClick("btn-pocket-lock", () => P.lockPocketSession(false));
        bindClick("btn-pocket-wipe", P.wipePocketPrompt);
        bindClick("btn-pocket-copy-addr", () => {
            const acc = P.getUnlockedAccount();
            if (acc) P.copyTextWithFeedback(acc.address, byId("btn-pocket-copy-addr"), "✓ COPIED");
        });
        bindClick("pocket-por-badge", () => {
            const box = byId("pocket-por-box");
            if (box) box.style.display = box.style.display === "block" ? "none" : "block";
        });
        bindClick("btn-pocket-recv-qr", openReceiveQrDrawer);
        bindClick("btn-act-scan", openScanDrawer);
        bindClick("btn-act-send", () => openSendDrawer("", false, false));
        bindClick("btn-act-deposit", openDepositDrawer);
        bindClick("btn-act-withdraw", () => openWithdrawDrawer("", "", "", "", false, false));

        // Community Zap Hub Events
        const peerAddrInp = byId("zap-peer-addr-input");
        const peerNameInp = byId("zap-peer-name-input");
        if (peerAddrInp) {
            peerAddrInp.oninput = () => {
                P.touchActivity();
                const raw = String(peerAddrInp.value || "").trim();
                if (!raw) return;
                const unwrapped = C.unwrapNahPaymentInput(raw);
                if (unwrapped && (/^(nah|bitcoin):/i.test(unwrapped) || unwrapped !== raw)) {
                    try {
                        const dec = C.decodeNahPaymentUri(unwrapped, P.getActivePocketStationUrl(), true);
                        peerAddrInp.value = dec.recipient_address;
                        if (peerNameInp && !peerNameInp.value.trim() && dec.memo) {
                            peerNameInp.value = C.truncateUtf8Str(dec.memo, 28);
                        }
                    } catch (err) {}
                }
            };
        }
        bindClick("btn-add-zap-peer", P.handleAddZapPeerForm);
        P.bindEnterKey("zap-peer-addr-input", P.handleAddZapPeerForm);
        P.bindEnterKey("zap-peer-name-input", P.handleAddZapPeerForm);
        bindClick("btn-refresh-zap-board", () => { P.touchActivity(); P.refreshZapBoard(true); });
        bindClick("btn-board-checkin", P.handleBoardCheckIn);

        // Merchant POS Events
        bindClick("btn-pos-connect", () => loadMerchantPosStation((byId("pos-station-input") || {}).value));
        bindClick("btn-pos-make-qr", () => launchPosQrSession(false));
        bindClick("btn-pos-static-qr", () => launchPosQrSession(true));
        bindClick("btn-pos-clear-qr", clearPosSale);
        bindClick("btn-pos-mode-web", () => { posQrFormat = "web"; renderActivePosQrPayload(); });
        bindClick("btn-pos-mode-raw", () => { posQrFormat = "raw"; renderActivePosQrPayload(); });
        bindClick("btn-pos-copy-uri", () => {
            const payload = getActivePosQrPayload();
            if (payload) {
                P.copyTextWithFeedback(payload, byId("btn-pos-copy-uri"), "✓ QR LINK COPIED!");
            }
        });
        const posAmt = byId("pos-amount-input");
        if (posAmt) {
            posAmt.oninput = () => P.formatInputDigitsAsNah(posAmt);
        }
        P.bindEnterKey(posAmt, () => launchPosQrSession(false));
    }

    async function bootNahPayApp() {
        const C = core();
        const P = pocket();

        P.registerAppHooks({
            stopCameraStream,
            closePocketDrawer,
            hasActiveDrawer: () => Boolean(activeDrawerMode),
            openSendDrawer,
            routeDecodedUriOrSend,
            onMerchantTabActivated,
            stopPosPolling
        });

        P.initTactilePressEngine();
        await C.ensureNumsColdAddress().catch(() => {});

        activePosStationUrl = P.DEFAULT_STATION_URL;
        try {
            const savedPocketSt = localStorage.getItem(P.POCKET_STATION_KEY);
            if (savedPocketSt) P.setActivePocketStationUrl(C.coerceStationInputUrl(savedPocketSt, true));
        } catch (e) {}
        try {
            const savedPosSt = localStorage.getItem(P.POS_STATION_KEY);
            if (savedPosSt) activePosStationUrl = C.coerceStationInputUrl(savedPosSt, true);
        } catch (e) {}

        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        const pStInp = byId("pocket-station-input");
        if (pStInp) pStInp.value = P.getActivePocketStationUrl();
        const mStInp = byId("pos-station-input");
        if (mStInp) mStInp.value = activePosStationUrl;

        P.setPendingDeepLinkUri(peekIncomingDeepLinkNahUri());

        bindEvents();
        P.renderSavedShopsBar();
        P.updateAirgapBar();
        C.ensureWordlistReady().then(P.updateAirgapBar).catch(() => {});

        P.showPocketEntryOrUnlockScreen();

        if (P.getPendingDeepLinkUri() || C.hasStoredVault()) {
            P.openPayTab("tab-pocket");
        }

        if (navigator.onLine) {
            P.connectPocketStation(P.getActivePocketStationUrl(), true, false);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootNahPayApp, { once: true });
    } else {
        bootNahPayApp();
    }
})();
