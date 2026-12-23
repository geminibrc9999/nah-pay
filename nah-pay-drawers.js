// ============================================================================
// NAH-PAY-DRAWERS.JS (v4.2): LAYER 3A — POCKET QR, SCAN, ZAP, TOP-UP & WITHDRAW
// Design Philosophy: Pure Whole-Number nah • Verify On-Chain • Strict 1-Way DAG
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

    let activeDrawerMode = "";
    let drawerSeq = 0;
    let quoteTimer = null;
    let qrStream = null;
    let qrScanRaf = 0;

    function stopQrCameraStream(showPausedHint = false) {
        if (qrScanRaf) {
            cancelAnimationFrame(qrScanRaf);
            qrScanRaf = 0;
        }
        if (qrStream) {
            try {
                qrStream.getTracks().forEach((t) => t.stop());
            } catch (e) {}
            qrStream = null;
        }
        const vid = document.getElementById("scan-qr-video");
        if (vid) {
            try { vid.pause(); } catch (e) {}
            vid.srcObject = null;
        }
        if (showPausedHint) {
            const st = document.getElementById("scan-cam-status");
            if (st) st.textContent = "📷 Camera paused — tap START CAMERA or paste a #nah: link below.";
        }
    }

    function clearQuoteTimer() {
        if (quoteTimer) {
            clearTimeout(quoteTimer);
            quoteTimer = null;
        }
    }

    function closePocketDrawer() {
        drawerSeq++;
        activeDrawerMode = "";
        clearQuoteTimer();
        stopQrCameraStream(false);
        const box = document.getElementById("pocket-drawer-box");
        if (box) {
            box.style.display = "none";
            box.innerHTML = "";
        }
    }

    function openDrawerShell(mode, titleHtml, bodyHtml) {
        const P = pocket();
        drawerSeq++;
        activeDrawerMode = mode;
        clearQuoteTimer();
        stopQrCameraStream(false);
        const box = P.byId("pocket-drawer-box");
        if (!box) return null;
        box.style.display = "block";
        box.innerHTML = `
            <div class="drawer-head">
                <span class="sub-heading" style="margin:0;">${titleHtml}</span>
                <button type="button" id="btn-close-pocket-drawer" class="btn-cream btn-compact">✕ CLOSE</button>
            </div>
            ${bodyHtml}
        `;
        const closeBtn = P.byId("btn-close-pocket-drawer");
        if (closeBtn) {
            closeBtn.onclick = () => {
                P.touchActivity();
                closePocketDrawer();
            };
        }
        P.scrollElementIntoViewSmooth(box);
        return box;
    }

    // --- 1. RECEIVE / MY ZAP LINK & QR DRAWER ---
    function openReceiveDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct) return;
        if (activeDrawerMode === "receive") {
            closePocketDrawer();
            return;
        }

        const stInfo = P.getPocketStationInfo();
        const stUrl = P.getActivePocketStationUrl();
        const curBal = P.getPocketBalanceBig();
        const bounds = P.getPocketZapFloorBounds(stInfo);
        const { openFloorBig, minTapBig, minKeepOpenZapBig, minFirstZapReadyBig } = bounds;

        let zeroHintHtml = "";
        if (curBal === 0n) {
            zeroHintHtml = `
                <div id="recv-zero-hint" class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 <strong>0-Balance Pocket Floor:</strong> First incoming zap must be at least <strong>${C.formatNahInt(openFloorBig)}</strong> to open your Pocket—or <strong>${C.formatNahInt(minFirstZapReadyBig)}</strong> so you can immediately zap out without closing it.
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                        <button type="button" class="zap-mini-btn" data-recv-preset="${minFirstZapReadyBig.toString()}">⚡ REQUEST ${minFirstZapReadyBig.toLocaleString("en-US")} (ZAP-READY)</button>
                        <button type="button" class="zap-mini-btn" data-recv-preset="${openFloorBig.toString()}">REQUEST ${openFloorBig.toLocaleString("en-US")} (MIN OPEN)</button>
                        <button type="button" class="zap-mini-btn" data-recv-preset="">ANY AMOUNT</button>
                    </div>
                </div>
            `;
        } else if (curBal < minKeepOpenZapBig) {
            const needMore = minKeepOpenZapBig - curBal;
            zeroHintHtml = `
                <div id="recv-zero-hint" class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 Receive at least <strong>+${C.formatNahInt(needMore)}</strong> more to reach the <strong>${C.formatNahInt(minKeepOpenZapBig)}</strong> floor for outgoing zaps while keeping your Pocket open.
                    <div style="margin-top:6px;">
                        <button type="button" class="zap-mini-btn" data-recv-preset="${(needMore > minTapBig ? needMore : minTapBig).toString()}">+ PREFILL ${(needMore > minTapBig ? needMore : minTapBig).toLocaleString("en-US")} nahs</button>
                    </div>
                </div>
            `;
        }

        const box = openDrawerShell("receive", "📲 MY ZAP LINK &amp; RECEIVE QR", `
            ${zeroHintHtml}
            <div style="text-align:center;">
                <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                    <button type="button" id="btn-recv-mode-web" class="qr-mode-btn active">🌐 PHONE CAMERA QR</button>
                    <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn">⚡ WALLET-ONLY QR</button>
                </div>
                <div id="recv-qr-svg-slot" class="qr-frame"></div>
            </div>
            <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input input-compact" placeholder="Optional exact amount in nah (leave blank for open tip)" style="margin-bottom:6px;">
            <div id="recv-amt-warn" style="display:none; font-size:11px; font-weight:700; color:#be123c; margin-bottom:6px;"></div>
            <input type="text" maxlength="60" id="recv-memo-input" class="sovereign-input input-compact" placeholder="Optional nickname or note (e.g. @alice on Stacker News)" style="margin-bottom:8px;">
            <div id="recv-uri-text" class="uri-banner" style="font-size:10.5px;"></div>
            <div class="cta-grid-2">
                <button type="button" id="btn-copy-recv-link" class="btn-zap">📋 COPY #nah: ZAP LINK</button>
                <button type="button" id="btn-copy-recv-md" class="btn-dark">⚡ COPY FORUM MARKDOWN</button>
            </div>
            <div class="cta-grid-2" style="margin-top:8px;">
                <button type="button" id="btn-copy-recv-addr" class="btn-cream">📋 COPY bc1p ADDRESS</button>
                <button type="button" id="btn-print-recv-qr" class="btn-cream">🖨️ PRINT QR</button>
            </div>
        `);
        if (!box) return;

        let qrFormat = "web";
        let latestWebUri = "";
        let latestActivePayload = "";

        const syncQr = () => {
            const amtInp = P.byId("recv-amt-input");
            const memoInp = P.byId("recv-memo-input");
            const warnEl = P.byId("recv-amt-warn");
            const rawDigits = String((amtInp && amtInp.value) || "").trim();
            const amtBig = rawDigits ? (C.parseStrictNahAmount(rawDigits) ?? 0n) : 0n;

            if (warnEl) {
                if (amtBig > 0n && curBal === 0n && amtBig < openFloorBig) {
                    warnEl.style.display = "block";
                    warnEl.textContent = `⚠️ Below ${C.formatNahInt(openFloorBig)} new-Pocket opening minimum on this Station.`;
                } else if (amtBig > 0n && curBal > 0n && amtBig < minTapBig) {
                    warnEl.style.display = "block";
                    warnEl.textContent = `⚠️ Below ${C.formatNahInt(minTapBig)} minimum local zap on this Station.`;
                } else {
                    warnEl.style.display = "none";
                    warnEl.textContent = "";
                }
            }

            const rawNahUri = C.encodeNahPaymentUri({
                recipientAddress: acct.address,
                amountNah: amtBig,
                stationUrl: stUrl,
                memo: (memoInp && memoInp.value) || ""
            });
            latestWebUri = C.encodeNahWebQrUrl(rawNahUri);
            latestActivePayload = P.renderQrModeStage({
                format: qrFormat,
                webBtn: P.byId("btn-recv-mode-web"),
                rawBtn: P.byId("btn-recv-mode-raw"),
                svgSlot: P.byId("recv-qr-svg-slot"),
                uriEl: P.byId("recv-uri-text"),
                rawNahUri,
                webUri: latestWebUri
            });
        };

        box.querySelectorAll("button[data-recv-preset]").forEach((btn) => {
            btn.onclick = () => {
                P.touchActivity();
                const amtInp = P.byId("recv-amt-input");
                if (!amtInp) return;
                amtInp.value = btn.getAttribute("data-recv-preset") || "";
                P.formatInputDigitsAsNah(amtInp);
                syncQr();
            };
        });

        const amtInp = P.byId("recv-amt-input");
        const memoInp = P.byId("recv-memo-input");
        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                P.formatInputDigitsAsNah(amtInp);
                syncQr();
            };
        }
        if (memoInp) {
            memoInp.oninput = () => {
                P.touchActivity();
                syncQr();
            };
        }

        const webBtn = P.byId("btn-recv-mode-web");
        const rawBtn = P.byId("btn-recv-mode-raw");
        if (webBtn) webBtn.onclick = () => { P.touchActivity(); qrFormat = "web"; syncQr(); };
        if (rawBtn) rawBtn.onclick = () => { P.touchActivity(); qrFormat = "raw"; syncQr(); };

        const copyLinkBtn = P.byId("btn-copy-recv-link");
        const copyMdBtn = P.byId("btn-copy-recv-md");
        const copyAddrBtn = P.byId("btn-copy-recv-addr");
        const printBtn = P.byId("btn-print-recv-qr");

        if (copyLinkBtn) {
            copyLinkBtn.onclick = () => {
                P.touchActivity();
                P.copyTextWithFeedback(qrFormat === "raw" ? latestActivePayload : latestWebUri, copyLinkBtn, "✓ LINK COPIED!");
            };
        }
        if (copyMdBtn) {
            copyMdBtn.onclick = () => {
                P.touchActivity();
                P.copyTextWithFeedback(`[⚡ Zap me nah](${latestWebUri})`, copyMdBtn, "✓ MARKDOWN COPIED!");
            };
        }
        if (copyAddrBtn) {
            copyAddrBtn.onclick = () => {
                P.touchActivity();
                P.copyTextWithFeedback(acct.address, copyAddrBtn, "✓ ADDRESS COPIED!");
            };
        }
        if (printBtn) {
            printBtn.onclick = () => {
                P.touchActivity();
                window.print();
            };
        }
        syncQr();
    }

    // --- 2. SCAN QR & PASTE LINK DRAWER + SMART URI ROUTER ---
    async function routeDecodedPaymentUri(rawInput, opts = {}) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct || !C.isSessionUnlocked()) {
            P.setPendingDeepLinkUri(rawInput);
            P.renderPendingDeepLinkNotice(true);
            return false;
        }

        let dec;
        try {
            dec = C.decodeNahPaymentUri(rawInput, P.getActivePocketStationUrl(), true);
        } catch (err) {
            P.showPocketNotice("⚠️ " + P.esc(err.message || "Invalid payment QR or link."), true, true);
            return false;
        }

        const stInfo = P.getPocketStationInfo();
        const addrErr = C.explainInvalidRecipientAddress(dec.recipient_address, stInfo);
        if (addrErr) {
            P.showPocketNotice("⚠️ " + P.esc(addrErr), true, true);
            return false;
        }
        if (dec.recipient_address === acct.address) {
            P.showPocketNotice("💡 That QR / #nah: link points to your own unlocked Pocket address.", false, true);
            return false;
        }

        if (P.isTimechainRailPreference(dec.preferred_rail)) {
            await openWithdrawDrawer({
                recipientAddress: dec.recipient_address,
                amountNahBig: dec.amount_nah_big,
                memo: dec.memo
            });
            return true;
        }

        await openSendDrawer({
            recipientAddress: dec.recipient_address,
            amountNahBig: dec.amount_nah_big,
            memo: dec.memo,
            targetStationUrl: dec.station_url,
            isRemoteStation: Boolean(!dec.is_local_station && dec.station_url),
            fromDeepLink: Boolean(opts.fromDeepLink)
        });
        return true;
    }

    function openScanDrawer() {
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        if (activeDrawerMode === "scan") {
            closePocketDrawer();
            return;
        }

        const canDetect = typeof window.BarcodeDetector === "function" &&
            Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");

        const camHtml = canDetect
            ? `
                <div style="text-align:center; margin-bottom:10px;">
                    <video id="scan-qr-video" playsinline muted style="width:100%; max-width:290px; border-radius:14px; border:2px solid #0b4594; background:#060d1c; display:none; margin:0 auto 8px auto;"></video>
                    <div id="scan-cam-status" style="font-size:11.5px; font-weight:600; color:#0b4594; margin-bottom:7px;">Starting rear camera QR scanner...</div>
                    <button type="button" id="btn-scan-restart-cam" class="btn-cream btn-compact" style="display:none;">📷 START CAMERA</button>
                </div>
            `
            : `
                <div class="notice-box" style="margin:0 0 10px 0; font-size:11.5px;">
                    📱 <strong>Tip:</strong> Your browser does not expose in-tab QR scanning — scan any <strong>🌐 PHONE CAMERA QR</strong> straight from your phone's native Camera app, or paste a <span class="inline-code">#nah:</span> link / <span class="inline-code">bc1p</span> address below.
                </div>
            `;

        const box = openDrawerShell("scan", "📷 SCAN COUNTER OR ZAP QR", `
            ${camHtml}
            <div class="sub-heading" style="margin-bottom:5px;">OR PASTE #nah: LINK, MARKDOWN BUTTON, OR bc1p ADDRESS</div>
            <input type="text" id="scan-paste-input" class="sovereign-input input-compact" placeholder="Paste https://pay.nahkahmotors.com/#nah:bc1p... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-bottom:8px;">
            <div id="scan-err-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-scan-parse" class="btn-orange">⚡ LOAD PAYMENT TARGET</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const pasteInp = P.byId("scan-paste-input");
        const errSlot = P.byId("scan-err-slot");
        const parseBtn = P.byId("btn-scan-parse");

        const handleManual = async () => {
            P.touchActivity();
            const raw = String((pasteInp && pasteInp.value) || "").trim();
            if (!raw) {
                if (errSlot) errSlot.innerHTML = P.renderErrorNoticeHtml("Paste a #nah: link, nah: URI, or bc1p address.");
                return;
            }
            if (errSlot) errSlot.innerHTML = "";
            stopQrCameraStream(false);
            await routeDecodedPaymentUri(raw);
        };

        if (parseBtn) parseBtn.onclick = handleManual;
        P.bindEnterKey(pasteInp, handleManual);

        if (!canDetect) return;

        const startCamera = async () => {
            stopQrCameraStream(false);
            const vid = P.byId("scan-qr-video");
            const stEl = P.byId("scan-cam-status");
            const restartBtn = P.byId("btn-scan-restart-cam");
            if (!vid || mySeq !== drawerSeq) return;

            let detector;
            try {
                detector = new window.BarcodeDetector({ formats: ["qr_code"] });
            } catch (e) {
                if (stEl) stEl.textContent = "QR scanner unavailable on this browser — use your phone's Camera app or paste below.";
                return;
            }

            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: "environment" } },
                    audio: false
                });
                if (mySeq !== drawerSeq || activeDrawerMode !== "scan") {
                    stream.getTracks().forEach((t) => t.stop());
                    return;
                }
                qrStream = stream;
                vid.srcObject = stream;
                vid.style.display = "block";
                if (restartBtn) restartBtn.style.display = "none";
                await vid.play();
                if (stEl) stEl.textContent = "Point camera at a nah pay counter or member QR code...";

                let busyFrame = false;
                const tick = async () => {
                    if (mySeq !== drawerSeq || activeDrawerMode !== "scan" || !qrStream) return;
                    if (!busyFrame && vid.readyState >= 2) {
                        busyFrame = true;
                        try {
                            const codes = await detector.detect(vid);
                            if (codes && codes.length > 0 && codes[0].rawValue) {
                                const rawVal = String(codes[0].rawValue).trim();
                                if (rawVal) {
                                    stopQrCameraStream(false);
                                    await routeDecodedPaymentUri(rawVal);
                                    return;
                                }
                            }
                        } catch (e) {}
                        busyFrame = false;
                    }
                    qrScanRaf = requestAnimationFrame(tick);
                };
                qrScanRaf = requestAnimationFrame(tick);
            } catch (err) {
                if (vid) vid.style.display = "none";
                if (stEl) stEl.textContent = "Camera access denied or unavailable — paste a #nah: link or scan with your native Camera app.";
                if (restartBtn) restartBtn.style.display = "inline-flex";
            }
        };

        const restartBtn = P.byId("btn-scan-restart-cam");
        if (restartBtn) restartBtn.onclick = () => { P.touchActivity(); startCamera(); };
        startCamera();
    }

    // --- 3. SEND / 1-TAP COMMUNITY ZAP DRAWER ---
    function computeQuickZapPresets(minTapBig) {
        const candidates = [1n, 10n, 100n, 1000n, 10000n, 100000n, 250000n, 1000000n];
        const out = [];
        for (const v of candidates) {
            if (v >= minTapBig) out.push(v);
            if (out.length === 4) break;
        }
        while (out.length < 4) {
            const last = out.length ? out[out.length - 1] : minTapBig;
            out.push(last * 10n);
        }
        return out;
    }

    async function openSendDrawer(prefill = {}) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        if (activeDrawerMode === "send" && !prefill.recipientAddress && !prefill.amountNahBig) {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("send"))) return;

        const acct = P.getUnlockedAccount();
        const stInfo = P.getPocketStationInfo();
        const activeStUrl = P.getActivePocketStationUrl();
        if (!acct || !stInfo) return;

        const bounds = P.getPocketZapFloorBounds(stInfo);
        const { baseFloorBig, openFloorBig, minTapBig, maxPayBig, sendFeePpm } = bounds;
        const presets = computeQuickZapPresets(minTapBig);

        let remoteStationUrl = prefill.isRemoteStation ? String(prefill.targetStationUrl || "").trim() : "";

        const box = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nah", `
            <div id="send-remote-banner" style="display:none; margin-bottom:9px;"></div>
            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT (bc1p ADDRESS OR #nah: LINK)</div>
            <input type="text" id="send-recip-input" class="sovereign-input input-compact" placeholder="Paste #nah: link or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-bottom:6px;">
            <div id="send-recip-checksum" class="checksum-box"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah</div>
            <div class="zap-chip-row">
                ${presets.map((p) => `<button type="button" class="zap-chip" data-zap-preset="${p.toString()}">⚡ ${p.toLocaleString("en-US")}</button>`).join("")}
            </div>
            <div style="display:flex; gap:6px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="26" id="send-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. ${minTapBig.toLocaleString("en-US")}" style="flex:1;">
                <button type="button" id="btn-send-max-open" class="btn-cream btn-auto" style="padding:0 10px; font-size:10.5px;" title="Max zap while keeping your Pocket open">MAX</button>
            </div>

            <input type="text" maxlength="60" id="send-memo-input" class="sovereign-input input-compact" placeholder="Optional note (for your local session)" style="margin-bottom:9px;">
            <div id="send-quote-box" class="quote-box">Enter a Taproot (<span class="inline-code">bc1p...</span>) recipient and whole-number <strong>nah</strong> amount.</div>
            <div id="send-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-send" class="btn-orange">⚡ ZAP NOW (0.1s)</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const recipInp = P.byId("send-recip-input");
        const chkBox = P.byId("send-recip-checksum");
        const amtInp = P.byId("send-amt-input");
        const memoInp = P.byId("send-memo-input");
        const quoteBox = P.byId("send-quote-box");
        const resSlot = P.byId("send-result-slot");
        const remoteBanner = P.byId("send-remote-banner");
        const submitBtn = P.byId("btn-submit-send");

        let latestRemoteQuote = null;
        let displayedFeeBig = 0n;
        let quoteReqId = 0;

        if (prefill.recipientAddress && recipInp) recipInp.value = prefill.recipientAddress;
        if (prefill.amountNahBig && prefill.amountNahBig > 0n && amtInp) {
            amtInp.value = prefill.amountNahBig.toString();
            P.formatInputDigitsAsNah(amtInp);
        }
        if (prefill.memo && memoInp) memoInp.value = prefill.memo;

        const renderRemoteStationBanner = () => {
            if (!remoteBanner) return;
            if (!remoteStationUrl || remoteStationUrl === P.getActivePocketStationUrl()) {
                remoteBanner.style.display = "none";
                remoteBanner.innerHTML = "";
                return;
            }
            const canSwitch = !C.isLoopbackStationUrl(remoteStationUrl) || C.isLoopbackStationUrl(activeStUrl);
            const switchBtn = canSwitch
                ? `<button type="button" class="zap-inline-btn" data-switch-station="${P.esc(remoteStationUrl)}">🔄 SWITCH TO ${P.esc(P.formatShopChipLabel(remoteStationUrl))}</button>`
                : "";
            remoteBanner.style.display = "block";
            remoteBanner.innerHTML = `
                <div class="notice-box" style="margin:0; font-size:11.5px;">
                    🌐 <strong>Different Station Detected (${P.esc(P.formatShopChipLabel(remoteStationUrl))}):</strong> Switch Stations if you hold a Pocket there, or pay their address directly on the Bitcoin timechain (~10–30 mins):
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                        ${switchBtn}
                        <button type="button" id="btn-route-cross-l1" class="zap-mini-btn">⛓️ PAY ON BITCOIN TIMECHAIN</button>
                    </div>
                </div>
            `;
            const crossBtn = P.byId("btn-route-cross-l1");
            if (crossBtn) {
                crossBtn.onclick = () => {
                    P.touchActivity();
                    const cleanAddr = String((recipInp && recipInp.value) || "").trim().toLowerCase();
                    const curAmt = C.parseStrictNahAmount((amtInp && amtInp.value) || "") ?? 0n;
                    openWithdrawDrawer({ recipientAddress: cleanAddr, amountNahBig: curAmt });
                };
            }
        };

        const unwrapRecipientFieldIfNeeded = () => {
            if (!recipInp) return "";
            const raw = String(recipInp.value || "").trim();
            if (!raw) return "";
            const parsed = C.tryParseNahInput(raw, P.getActivePocketStationUrl(), false);
            if (parsed.isUri && parsed.decoded) {
                recipInp.value = parsed.decoded.recipient_address;
                if (parsed.decoded.amount_nah_big > 0n && amtInp && !amtInp.value.trim()) {
                    amtInp.value = parsed.decoded.amount_nah_big.toString();
                    P.formatInputDigitsAsNah(amtInp);
                }
                if (parsed.decoded.memo && memoInp && !memoInp.value.trim()) {
                    memoInp.value = parsed.decoded.memo;
                }
                remoteStationUrl = (!parsed.decoded.is_local_station && parsed.decoded.station_url)
                    ? parsed.decoded.station_url
                    : "";
                renderRemoteStationBanner();
                return parsed.decoded.recipient_address;
            }
            return parsed.address || raw.toLowerCase();
        };

        const renderQuoteView = () => {
            if (!quoteBox || mySeq !== drawerSeq) return;
            const cleanRecip = unwrapRecipientFieldIfNeeded();
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");

            if (chkBox) {
                if (!cleanRecip) {
                    chkBox.style.display = "none";
                    chkBox.innerHTML = "";
                } else {
                    chkBox.style.display = "block";
                    const addrErr = C.explainInvalidRecipientAddress(cleanRecip, stInfo);
                    if (addrErr) {
                        chkBox.style.color = "#be123c";
                        chkBox.textContent = "⚠️ " + addrErr;
                    } else if (cleanRecip === acct.address) {
                        chkBox.style.color = "#be123c";
                        chkBox.textContent = "⚠️ Cannot send a local Pocket zap to your own Pocket address.";
                    } else {
                        const peerName = P.findSavedPeerHandle(cleanRecip);
                        const nameTag = peerName ? ` <span style="color:#059669;">(${P.esc(peerName)})</span>` : "";
                        chkBox.style.color = "#05224d";
                        chkBox.innerHTML = `✓ Match First/Last 6: ${P.formatAddressHighlight(cleanRecip)}${nameTag}`;
                    }
                }
            }

            if (!amtBig) {
                const curBal = P.getPocketBalanceBig();
                const zeroAcquire = curBal === 0n
                    ? `<div style="margin-top:4px; font-size:11px;">Need <strong>nah</strong>? Top up from your <span class="inline-code">bc1p</span> wallet or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}.</div>`
                    : "";
                quoteBox.innerHTML = `Min local zap: <strong>${C.formatNahInt(minTapBig)}</strong> (${C.formatNahInt(openFloorBig)} to open a 0-balance Pocket) • Fee: <strong>${P.esc(P.formatFeeRatePlain(sendFeePpm))}</strong>${zeroAcquire}`;
                return;
            }

            const qMatches = latestRemoteQuote &&
                latestRemoteQuote.forRecip === cleanRecip &&
                latestRemoteQuote.forAmt === amtBig.toString();
            const qData = qMatches ? latestRemoteQuote.data : null;

            const feeBig = (qData && C.parseNonNegBigInt(qData.operator_fee_nah, C.MAX_NAH_SUPPLY) !== null)
                ? C.parseNonNegBigInt(qData.operator_fee_nah, C.MAX_NAH_SUPPLY)
                : C.computeOperatorFeeNah(amtBig, sendFeePpm);
            displayedFeeBig = feeBig;
            const totalDebitBig = amtBig + feeBig;
            const curBal = qData ? P.resolveQuotedPocketBalance(qData) : P.getPocketBalanceBig();
            const feas = P.checkPocketDebitFeasibility(curBal, totalDebitBig, stInfo, "zap + fee");

            let boundsWarn = "";
            if (amtBig < minTapBig) {
                boundsWarn = `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum local zap on this Station is <strong>${C.formatNahInt(minTapBig)}</strong>.</div>`;
            } else if (amtBig > maxPayBig) {
                boundsWarn = `<div style="color:#be123c; margin-top:4px;">⚠️ Exceeds single-transfer cap of <strong>${C.formatNahInt(maxPayBig)}</strong>.</div>`;
            }

            let recipFloorWarn = "";
            if (qData) {
                const isNewRecip = qData.recipient_pocket_exists === false || qData.recipient_is_new_pocket === true;
                const reqFloor = C.parseNonNegBigInt(
                    qData.recipient_min_receive_nah ?? qData.effective_new_pocket_floor_nah,
                    C.MAX_NAH_SUPPLY
                ) ?? openFloorBig;
                if (isNewRecip && amtBig < reqFloor) {
                    recipFloorWarn = `<div style="color:#be123c; margin-top:4px;">⚠️ Recipient has a 0-balance Pocket on this Station — first zap must be at least <strong>${C.formatNahInt(reqFloor)}</strong> to open their Pocket.</div>`;
                } else if (qData.pocket_send_error) {
                    recipFloorWarn = `<div style="color:#be123c; margin-top:4px;">⚠️ ${P.esc(qData.pocket_send_error)}</div>`;
                }
            }

            const cd = P.getLivePocketCooldowns();
            const cdWarn = cd.sendCdSec > 0
                ? `<div style="color:#b45309; margin-top:4px;">⏳ Rate-limit cooldown: wait <strong>${cd.sendCdSec}s</strong>.</div>`
                : "";

            quoteBox.innerHTML = `
                <div class="quote-row"><span>Recipient Receives:</span><strong>${C.formatNahInt(amtBig)}</strong></div>
                <div class="quote-row"><span>Station Zap Fee (${P.esc(P.formatFeeRatePlain(sendFeePpm))}):</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                <div class="quote-row quote-row-total"><span>Total Deducted:</span><strong style="color:#0b4594;">${C.formatNahInt(totalDebitBig)}</strong></div>
                ${boundsWarn}${recipFloorWarn}${feas.balWarnHtml}${feas.floorWarnHtml}${cdWarn}
            `;
        };

        const scheduleRemoteQuote = () => {
            clearQuoteTimer();
            renderQuoteView();
            const cleanRecip = String((recipInp && recipInp.value) || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig || cleanRecip === acct.address || C.explainInvalidRecipientAddress(cleanRecip, stInfo)) return;

            const myQId = ++quoteReqId;
            quoteTimer = setTimeout(async () => {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                        sender_address: acct.address,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 7000);
                    if (mySeq !== drawerSeq || myQId !== quoteReqId) return;
                    latestRemoteQuote = { forRecip: cleanRecip, forAmt: amtBig.toString(), data: q };
                    renderQuoteView();
                } catch (e) {}
            }, 220);
        };

        box.querySelectorAll("button[data-zap-preset]").forEach((btn) => {
            btn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                amtInp.value = btn.getAttribute("data-zap-preset") || "";
                P.formatInputDigitsAsNah(amtInp);
                scheduleRemoteQuote();
            };
        });

        const maxOpenBtn = P.byId("btn-send-max-open");
        if (maxOpenBtn) {
            maxOpenBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const snap = P.getWalletStateSnap();
                const srvMaxPartial = C.parseNonNegBigInt(
                    snap && snap.pocket_bounds && snap.pocket_bounds.max_partial_send_nah,
                    C.MAX_NAH_SUPPLY
                );
                const curBal = P.getPocketBalanceBig();
                let maxSend = srvMaxPartial !== null ? srvMaxPartial : 0n;
                if (maxSend === 0n && curBal > baseFloorBig) {
                    const headroom = curBal - baseFloorBig;
                    let est = (headroom * 1000000n) / BigInt(1000000 + Math.max(0, sendFeePpm));
                    while (est > 0n && (est + C.computeOperatorFeeNah(est, sendFeePpm)) > headroom) est -= 1n;
                    maxSend = est;
                }
                if (maxSend < minTapBig) {
                    if (resSlot) {
                        resSlot.innerHTML = P.renderErrorNoticeHtml(
                            `Pocket holds ${C.formatNahInt(curBal)} — need at least ${C.formatNahInt(bounds.minKeepOpenZapBig)} to zap without closing your Pocket.`
                        );
                    }
                    return;
                }
                if (resSlot) resSlot.innerHTML = "";
                amtInp.value = (maxSend > maxPayBig ? maxPayBig : maxSend).toString();
                P.formatInputDigitsAsNah(amtInp);
                scheduleRemoteQuote();
            };
        }

        if (recipInp) recipInp.oninput = () => { P.touchActivity(); if (resSlot) resSlot.innerHTML = ""; scheduleRemoteQuote(); };
        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                if (resSlot) resSlot.innerHTML = "";
                P.formatInputDigitsAsNah(amtInp);
                scheduleRemoteQuote();
            };
        }

        const executeZap = async () => {
            P.touchActivity();
            if (!(await P.ensurePocketStationReady("send"))) return;
            const cleanRecip = unwrapRecipientFieldIfNeeded();
            const addrErr = C.explainInvalidRecipientAddress(cleanRecip, stInfo);
            if (addrErr) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(addrErr);
                return;
            }
            if (cleanRecip === acct.address) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml("Cannot zap your own Pocket address.");
                return;
            }
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig || amtBig < minTapBig || amtBig > maxPayBig) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(`Enter a whole-number amount between ${C.formatNahInt(minTapBig)} and ${C.formatNahInt(maxPayBig)}.`);
                return;
            }

            await P.withPocketActionBusy(() => P.withButtonBusy(submitBtn, "⚡ SIGNING & ZAPPING...", async () => {
                try {
                    if (resSlot) resSlot.innerHTML = "";
                    const freshQuote = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                        sender_address: acct.address,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 8000).catch(() => null);

                    const liveFeeBig = (freshQuote && C.parseNonNegBigInt(freshQuote.operator_fee_nah, C.MAX_NAH_SUPPLY) !== null)
                        ? C.parseNonNegBigInt(freshQuote.operator_fee_nah, C.MAX_NAH_SUPPLY)
                        : C.computeOperatorFeeNah(amtBig, sendFeePpm);

                    if (freshQuote) {
                        const isNewRecip = freshQuote.recipient_pocket_exists === false || freshQuote.recipient_is_new_pocket === true;
                        const reqFloor = C.parseNonNegBigInt(
                            freshQuote.recipient_min_receive_nah ?? freshQuote.effective_new_pocket_floor_nah,
                            C.MAX_NAH_SUPPLY
                        ) ?? openFloorBig;
                        if (isNewRecip && amtBig < reqFloor) {
                            throw new Error(`Recipient has a 0-balance Pocket — send at least ${C.formatNahInt(reqFloor)} to open their Pocket.`);
                        }
                    }

                    const curBal = freshQuote ? P.resolveQuotedPocketBalance(freshQuote) : P.getPocketBalanceBig();
                    const feas = P.checkPocketDebitFeasibility(curBal, amtBig + liveFeeBig, stInfo, "zap + fee");
                    if (!feas.enough) throw new Error(`Insufficient Pocket balance (${C.formatNahInt(curBal)} available).`);
                    if (!feas.floorOk) {
                        throw new Error(`Remaining balance would fall below ${C.formatNahInt(feas.minFloorBig)} — keep at least ${C.formatNahInt(feas.minFloorBig)} or sweep full balance.`);
                    }

                    if (liveFeeBig > displayedFeeBig) {
                        if (!confirm(`Station zap fee updated to ${C.formatNahInt(liveFeeBig)} (total deducted: ${C.formatNahInt(amtBig + liveFeeBig)}). Continue?`)) {
                            displayedFeeBig = liveFeeBig;
                            renderQuoteView();
                            return;
                        }
                    }

                    const cleanMemo = C.truncateUtf8Str((memoInp && memoInp.value) || "", 60);
                    const resp = await P.postSignedPocketAction({
                        path: "/station/v1/pocket/send",
                        action: "send",
                        parts: [acct.address, cleanRecip, amtBig.toString(), liveFeeBig.toString()],
                        payload: {
                            sender_address: acct.address,
                            recipient_address: cleanRecip,
                            amount_nah: C.toJsonSafeInt(amtBig),
                            max_fee_nah: C.toJsonSafeInt(liveFeeBig),
                            memo: cleanMemo
                        },
                        stationUrl: P.getActivePocketStationUrl(),
                        stationPubkeyHex: stInfo.station_pubkey_hex,
                        expectedAddress: acct.address
                    });

                    const receipt = (resp && resp.receipt) ? resp.receipt : resp;
                    const sigOk = await C.verifyPaymentReceipt(receipt, stInfo.station_pubkey_hex);
                    const codeHtml = P.renderReceiptCodeAndProofHtml(receipt, P.getActivePocketStationUrl(), sigOk);

                    if (resSlot && mySeq === drawerSeq) {
                        resSlot.innerHTML = `
                            <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                ✓ <strong>Zapped ${C.formatNahInt(amtBig)}!</strong> Receipt ${codeHtml}
                                <div style="font-size:11px; margin-top:3px;">Match that 6-character code against the shop counter or recipient's feed.</div>
                            </div>
                        `;
                    }
                    if (amtInp) amtInp.value = "";
                    await P.refreshPocketState(false);
                    if (cleanRecip === P.getStationColdAddress(stInfo)) {
                        P.refreshZapBoard(false).catch(() => {});
                    }
                } catch (err) {
                    if (resSlot && mySeq === drawerSeq) {
                        resSlot.innerHTML = P.renderErrorNoticeHtml((err && err.message) || "Zap failed.");
                    }
                }
            }, "⚡ ZAP NOW (0.1s)"));
        };

        if (submitBtn) submitBtn.onclick = executeZap;
        P.bindEnterKey(amtInp, executeZap);
        renderRemoteStationBanner();
        scheduleRemoteQuote();
    }

    // --- 4. BITCOIN TIMECHAIN TOP-UP (DEPOSIT) DRAWER ---
    async function openDepositDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        if (activeDrawerMode === "deposit") {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("deposit"))) return;

        const acct = P.getUnlockedAccount();
        const stInfo = P.getPocketStationInfo();
        if (!acct || !stInfo) return;

        const defaultRate = Math.max(1, Number((stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 2.0));
        const box = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN (bc1p)", `
            <div id="dep-coins-summary" class="quote-box">⏳ Checking 2-source Bitcoin timechain coins on your <span class="inline-code">bc1p</span> address...</div>
            <div id="dep-presets-row" class="zap-chip-row" style="display:none;"></div>
            <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nah</div>
            <input type="text" inputmode="numeric" maxlength="26" id="dep-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. 250,000" style="margin-bottom:8px;">
            <div class="flex-between" style="margin-bottom:8px;">
                <span class="sub-heading" style="margin:0;">BITCOIN MINER FEE RATE (sats/vB)</span>
                <input type="number" step="0.1" min="0.2" max="500" id="dep-feerate-input" class="sovereign-input input-compact" value="${P.esc(defaultRate.toFixed(1))}" style="width:110px; text-align:right; font-family:var(--font-mono);">
            </div>
            <div id="dep-plan-box" class="quote-box">Select or enter a <strong>nah</strong> top-up amount above.</div>
            <div id="dep-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-deposit" class="btn-green" disabled>📥 SIGN &amp; BROADCAST TOP-UP</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const sumEl = P.byId("dep-coins-summary");
        const presetsEl = P.byId("dep-presets-row");
        const amtInp = P.byId("dep-amt-input");
        const rateInp = P.byId("dep-feerate-input");
        const planBox = P.byId("dep-plan-box");
        const resSlot = P.byId("dep-result-slot");
        const submitBtn = P.byId("btn-submit-deposit");

        let coinsSnap = null;
        let maxPackagedNah = 0n;

        const bounds = P.getPocketZapFloorBounds(stInfo);
        const curPocketBal = P.getPocketBalanceBig();
        const maxPocketCap = P.getPolicyBound(stInfo, "max_pocket_balance_nah", 100000000000n);
        const capRemaining = maxPocketCap > curPocketBal ? (maxPocketCap - curPocketBal) : 0n;

        const updateDepositPlanUi = () => {
            if (!planBox || !submitBtn || mySeq !== drawerSeq) return;
            if (!coinsSnap || !coinsSnap.nah_coins.length) {
                submitBtn.disabled = true;
                return;
            }
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig) {
                submitBtn.disabled = true;
                planBox.innerHTML = `Credits 1-for-1 to your Pocket automatically after <strong>3 Bitcoin confirmations</strong>.`;
                return;
            }
            if (curPocketBal === 0n && amtBig < bounds.openFloorBig) {
                submitBtn.disabled = true;
                planBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Minimum first top-up to open a 0-balance Pocket is ${C.formatNahInt(bounds.openFloorBig)} (${C.formatNahInt(bounds.minFirstZapReadyBig)} to start zapping immediately).</span>`;
                return;
            }
            if (amtBig > capRemaining) {
                submitBtn.disabled = true;
                planBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Exceeds single-Pocket cap (${C.formatNahInt(maxPocketCap)} max).</span>`;
                return;
            }

            const rate = Math.max(C.MIN_RELAY_FEERATE_SAT_VB, Math.min(C.MAX_FEERATE_SAT_VB, Number((rateInp && rateInp.value) || defaultRate)));
            const plan = C.planPocketDepositTx({
                userAddress: acct.address,
                vaultAddress: stInfo.vault_address,
                amountNah: amtBig,
                nahCoins: coinsSnap.nah_coins,
                btcFeeCoins: coinsSnap.deposit_btc_fee_coins,
                feerateSatVb: rate
            });

            if (!plan.ok) {
                submitBtn.disabled = true;
                planBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${P.esc(plan.reason)}</span>`;
                return;
            }

            submitBtn.disabled = false;
            planBox.innerHTML = `
                <div class="quote-row"><span>Top-Up to Station Vault:</span><strong>${C.formatNahInt(plan.wantNah)}</strong></div>
                <div class="quote-row"><span>L1 nah Change to Your bc1p:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                <div class="quote-row quote-row-total"><span>Bitcoin Miner Fee (${plan.vsize} vB):</span><strong style="color:#0b4594;">${Number(plan.feeSats).toLocaleString("en-US")} sats</strong></div>
            `;
        };

        try {
            coinsSnap = await P.fetchPocketL1Coins(true);
            if (mySeq !== drawerSeq) return;

            const sortedNah = (coinsSnap.nah_coins || []).slice().sort((a, b) => C.cmpBigDesc(a.nah, b.nah));
            const top12 = sortedNah.slice(0, C.MAX_DEPOSIT_PACKETS_PER_TX);
            maxPackagedNah = top12.reduce((acc, c) => acc + c.nah, 0n);
            const totalL1Nah = sortedNah.reduce((acc, c) => acc + c.nah, 0n);
            const totalFeeSats = (coinsSnap.deposit_btc_fee_coins || []).reduce((acc, c) => acc + c.sats, 0n);

            if (sumEl) {
                if (totalL1Nah === 0n) {
                    const confNote = coinsSnap.incoming_confirming_nah > 0n
                        ? `<div style="color:#b45309; margin-top:4px;">⏳ <strong>${C.formatNahInt(coinsSnap.incoming_confirming_nah)}</strong> incoming on Bitcoin (waiting for 3 confirmations).</div>`
                        : "";
                    sumEl.innerHTML = `
                        <div>• Confirmed L1 <strong>nah</strong> on your <span class="inline-code">bc1p</span>: <strong>0 nahs</strong></div>
                        <div>• Confirmed Plain Fee Coins: <strong>${totalFeeSats.toLocaleString("en-US")} sats</strong></div>
                        ${confNote}
                        <div style="margin-top:5px;">💎 Send <strong>nah</strong> + at least <strong>2,000 plain sats</strong> (in 2 separate transactions) to your <span class="inline-code">bc1p</span> address above, or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}.</div>
                    `;
                } else {
                    const capMax = maxPackagedNah < capRemaining ? maxPackagedNah : capRemaining;
                    sumEl.innerHTML = `
                        <div class="quote-row"><span>Confirmed L1 nah (${sortedNah.length} coin${sortedNah.length === 1 ? "" : "s"}):</span><strong>${C.formatNahInt(totalL1Nah)}</strong></div>
                        <div class="quote-row"><span>Plain Bitcoin Fee Sats:</span><strong>${totalFeeSats.toLocaleString("en-US")} sats</strong></div>
                    `;
                    if (presetsEl && capMax > 0n) {
                        const starter = bounds.minFirstZapReadyBig;
                        const chips = [];
                        if (capMax >= starter) chips.push({ lbl: `⚡ ${starter.toLocaleString("en-US")}`, val: starter });
                        if (capMax >= starter * 10n) chips.push({ lbl: `${(starter * 10n).toLocaleString("en-US")}`, val: starter * 10n });
                        const half = capMax / 2n;
                        if (half >= bounds.openFloorBig && !chips.some((x) => x.val === half)) chips.push({ lbl: "50%", val: half });
                        chips.push({ lbl: "MAX", val: capMax });
                        presetsEl.style.display = "grid";
                        presetsEl.innerHTML = chips.slice(0, 4).map((c) => (
                            `<button type="button" class="zap-chip" data-dep-preset="${c.val.toString()}">${P.esc(c.lbl)}</button>`
                        )).join("");
                        presetsEl.querySelectorAll("button[data-dep-preset]").forEach((btn) => {
                            btn.onclick = () => {
                                P.touchActivity();
                                if (!amtInp) return;
                                amtInp.value = btn.getAttribute("data-dep-preset") || "";
                                P.formatInputDigitsAsNah(amtInp);
                                updateDepositPlanUi();
                            };
                        });
                    }
                }
            }
            updateDepositPlanUi();
        } catch (err) {
            if (sumEl && mySeq === drawerSeq) {
                sumEl.innerHTML = `<span style="color:#be123c; font-weight:700;">❌ ${P.esc((err && err.message) || "Could not verify Bitcoin timechain coins.")}</span>`;
            }
        }

        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                if (resSlot) resSlot.innerHTML = "";
                P.formatInputDigitsAsNah(amtInp);
                updateDepositPlanUi();
            };
        }
        if (rateInp) {
            rateInp.oninput = () => {
                P.touchActivity();
                updateDepositPlanUi();
            };
        }

        if (submitBtn) {
            submitBtn.onclick = async () => {
                P.touchActivity();
                if (!coinsSnap || !(await P.ensurePocketStationReady("deposit"))) return;
                const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
                if (!amtBig) return;
                const rate = Math.max(C.MIN_RELAY_FEERATE_SAT_VB, Math.min(C.MAX_FEERATE_SAT_VB, Number((rateInp && rateInp.value) || defaultRate)));
                const prePlan = C.planPocketDepositTx({
                    userAddress: acct.address,
                    vaultAddress: stInfo.vault_address,
                    amountNah: amtBig,
                    nahCoins: coinsSnap.nah_coins,
                    btcFeeCoins: coinsSnap.deposit_btc_fee_coins,
                    feerateSatVb: rate
                });
                if (!prePlan.ok) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(prePlan.reason);
                    return;
                }
                if (Number(prePlan.feeSats) >= P.HIGH_MINER_FEE_WARN_SATS) {
                    if (!confirm(`High Bitcoin miner fee warning: ${Number(prePlan.feeSats).toLocaleString("en-US")} sats. Broadcast top-up?`)) {
                        return;
                    }
                }

                await P.withPocketActionBusy(() => P.withButtonBusy(submitBtn, "⛓️ SIGNING & BROADCASTING...", async () => {
                    try {
                        if (resSlot) resSlot.innerHTML = "";
                        const signedTx = await C.buildSignedPocketDepositTx({
                            userAddress: acct.address,
                            vaultAddress: stInfo.vault_address,
                            amountNah: amtBig,
                            nahCoins: coinsSnap.nah_coins,
                            btcFeeCoins: coinsSnap.deposit_btc_fee_coins,
                            feerateSatVb: rate
                        });

                        await P.postSignedPocketAction({
                            path: "/station/v1/pocket/deposit",
                            action: "deposit",
                            parts: [acct.address, signedTx.txid, String(signedTx.vout), signedTx.amountNahStr],
                            payload: {
                                sender_address: acct.address,
                                txid: signedTx.txid,
                                vout: signedTx.vout,
                                amount_nah: signedTx.amountNah,
                                raw_hex: signedTx.rawHex
                            },
                            stationUrl: P.getActivePocketStationUrl(),
                            stationPubkeyHex: stInfo.station_pubkey_hex,
                            expectedAddress: acct.address
                        });

                        C.markSessionOutpointsSpent(signedTx.spentOutpoints);
                        if (amtInp) amtInp.value = "";
                        submitBtn.disabled = true;
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = `
                                <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                    ✓ <strong>Top-Up Broadcast (+${C.formatNahInt(signedTx.amountNahBig)})!</strong>
                                    <a href="https://mempool.space/tx/${P.esc(signedTx.txid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>
                                    <div style="font-size:11px; margin-top:3px;">Your Pocket balance updates automatically after 3 Bitcoin confirmations.</div>
                                </div>
                            `;
                        }
                        await P.refreshPocketState(false);
                    } catch (err) {
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = P.renderErrorNoticeHtml((err && err.message) || "Top-up broadcast failed.");
                        }
                    }
                }, "📥 SIGN & BROADCAST TOP-UP"));
            };
        }
    }

    // --- 5. BITCOIN TIMECHAIN WITHDRAWAL / CROSS-SHOP PAYOUT DRAWER ---
    async function openWithdrawDrawer(prefill = {}) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        if (!P.getUnlockedAccount()) return;
        if (activeDrawerMode === "withdraw" && !prefill.recipientAddress && !prefill.amountNahBig) {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("withdraw"))) return;

        const acct = P.getUnlockedAccount();
        const stInfo = P.getPocketStationInfo();
        if (!acct || !stInfo) return;

        const sponsoredReady = P.isSponsoredWithdrawReadyOnStation(stInfo);
        let feeMode = "sats"; // Default strictly to sats when 0-sat exits are paused (and safer user-controlled L1 rail)

        const box = openDrawerShell("withdraw", "📤 WITHDRAW TO BITCOIN TIMECHAIN (bc1p)", `
            <div style="text-align:center; margin-bottom:8px;">
                <div class="qr-mode-toggle" role="group" aria-label="Withdrawal Fee Mode">
                    <button type="button" id="btn-wd-mode-sats" class="qr-mode-btn active">⛓️ PAY FEE IN sats</button>
                    <button type="button" id="btn-wd-mode-nah" class="qr-mode-btn"${sponsoredReady ? "" : ' title="0-sat sponsored exits are currently paused on this Station"'}>⚡ PAY FEE IN nah</button>
                </div>
            </div>
            <div id="wd-lock-banner" style="display:none; margin-bottom:8px;"></div>
            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION TAPROOT (bc1p) WALLET</div>
            <input type="text" id="wd-recip-input" class="sovereign-input input-compact" value="${P.esc(prefill.recipientAddress || acct.address)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-bottom:6px;">
            <div id="wd-recip-checksum" class="checksum-box"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT TO WITHDRAW IN WHOLE-NUMBER nah</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="26" id="wd-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. 250,000" style="flex:1;">
                <button type="button" id="btn-wd-sweep-all" class="btn-cream btn-auto" style="padding:0 11px; font-size:10.5px;">ALL</button>
            </div>

            <div id="wd-quote-box" class="quote-box">⏳ Loading Bitcoin timechain fee quote &amp; your plain <span class="inline-code">sats</span> fee coins...</div>
            <div id="wd-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-withdraw" class="btn-orange">📤 WITHDRAW TO BITCOIN</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const modeSatsBtn = P.byId("btn-wd-mode-sats");
        const modeNahBtn = P.byId("btn-wd-mode-nah");
        const lockBanner = P.byId("wd-lock-banner");
        const recipInp = P.byId("wd-recip-input");
        const chkBox = P.byId("wd-recip-checksum");
        const amtInp = P.byId("wd-amt-input");
        const sweepBtn = P.byId("btn-wd-sweep-all");
        const quoteBox = P.byId("wd-quote-box");
        const resSlot = P.byId("wd-result-slot");
        const submitBtn = P.byId("btn-submit-withdraw");

        if (prefill.amountNahBig && prefill.amountNahBig > 0n && amtInp) {
            amtInp.value = prefill.amountNahBig.toString();
            P.formatInputDigitsAsNah(amtInp);
        }

        const minWithdrawBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 100000n);
        const defaultExitFeeSats = Math.max(0, Math.floor(Number((stInfo.fee_schedule && stInfo.fee_schedule.l1_exit_fee_sats) ?? 330)));
        const defaultRate = Math.max(1, Number((stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 2.0));

        let l1CoinsSnap = null;
        let latestWdQuote = null;
        let wdQuoteSeq = 0;
        let displayedUserPaidSats = 0;
        let displayedSponsoredFeeBig = 0n;

        const renderLockBanner = () => {
            if (!lockBanner) return;
            const cd = P.checkExpiredPreparedLock();
            if (cd.hasPreparedLock && cd.prepWithdrawal) {
                lockBanner.style.display = "block";
                lockBanner.innerHTML = `
                    <div class="notice-box notice-error" style="margin:0; font-size:11.5px;">
                        ⏳ <strong>Prepared Withdrawal Lock Active (${cd.prepExpiresInSec}s left):</strong> Cancel it below to release your Pocket and fee coin immediately.
                        <div style="margin-top:6px;">
                            <button type="button" id="btn-wd-inline-cancel" class="zap-mini-btn" style="color:#be123c; border-color:#fb7185;">✕ RELEASE LOCK NOW</button>
                        </div>
                    </div>
                `;
                const cBtn = P.byId("btn-wd-inline-cancel");
                if (cBtn) {
                    cBtn.onclick = () => {
                        P.touchActivity();
                        P.cancelPreparedWithdrawal(cd.prepWithdrawal.withdrawal_id, cBtn);
                    };
                }
            } else {
                lockBanner.style.display = "none";
                lockBanner.innerHTML = "";
            }
        };

        const renderWithdrawQuoteView = () => {
            if (!quoteBox || mySeq !== drawerSeq) return;
            renderLockBanner();

            const rawRecip = String((recipInp && recipInp.value) || "").trim();
            const parsedRecip = C.tryParseNahInput(rawRecip, P.getActivePocketStationUrl(), false);
            const cleanRecip = (parsedRecip.isUri && parsedRecip.decoded) ? parsedRecip.decoded.recipient_address : (parsedRecip.address || rawRecip.toLowerCase());
            if (parsedRecip.isUri && parsedRecip.decoded && recipInp) recipInp.value = cleanRecip;

            if (chkBox) {
                if (!cleanRecip) {
                    chkBox.style.display = "none";
                } else {
                    chkBox.style.display = "block";
                    const addrErr = C.explainInvalidRecipientAddress(cleanRecip, stInfo);
                    if (addrErr) {
                        chkBox.style.color = "#be123c";
                        chkBox.textContent = "⚠️ " + addrErr;
                    } else {
                        const selfTag = cleanRecip === acct.address ? ` <span style="color:#059669;">(Your Own bc1p Wallet)</span>` : "";
                        chkBox.style.color = "#05224d";
                        chkBox.innerHTML = `✓ Destination: ${P.formatAddressHighlight(cleanRecip)}${selfTag}`;
                    }
                }
            }

            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "") ?? 0n;
            const qData = latestWdQuote;
            const curBal = qData ? P.resolveQuotedPocketBalance(qData) : P.getPocketBalanceBig();

            if (feeMode === "nah") {
                const spAvail = qData ? Boolean(qData.sponsored_available) : sponsoredReady;
                if (!spAvail) {
                    const why = (qData && (qData.sponsored_reason || qData.sponsored_note)) ||
                        "0-sat nah-paid exits are disabled or paused on this Station — switch to ⛓️ PAY FEE IN sats.";
                    quoteBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${P.esc(why)}</span>`;
                    return;
                }
                const spFeeBig = C.parseNonNegBigInt(qData && qData.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                displayedSponsoredFeeBig = spFeeBig;
                if (amtBig === 0n) {
                    quoteBox.innerHTML = `Enter at least <strong>${C.formatNahInt(minWithdrawBig)}</strong> to quote a 0-sat sponsored withdrawal.`;
                    return;
                }
                const minWarn = amtBig < minWithdrawBig
                    ? `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum sponsored Bitcoin withdrawal is <strong>${C.formatNahInt(minWithdrawBig)}</strong>.</div>`
                    : "";
                const feas = P.checkPocketDebitFeasibility(curBal, amtBig + spFeeBig, stInfo, "withdrawal + nah fee");
                quoteBox.innerHTML = `
                    <div class="quote-row"><span>On-Chain nah Delivered:</span><strong>${C.formatNahInt(amtBig)}</strong></div>
                    <div class="quote-row"><span>Sponsored Bitcoin Fee (in nah):</span><strong>${C.formatNahInt(spFeeBig)}</strong></div>
                    <div class="quote-row quote-row-total"><span>Total Pocket Debit:</span><strong style="color:#0b4594;">${C.formatNahInt(amtBig + spFeeBig)}</strong></div>
                    ${minWarn}${feas.balWarnHtml}${feas.floorWarnHtml}
                `;
                return;
            }

            // Standard user-funded sats mode
            const recMiner = Math.max(30, Math.floor(Number((qData && qData.recommended_fee_sats) || Math.ceil(212 * defaultRate))));
            const stFeeSats = Math.max(0, Math.floor(Number((qData && qData.station_fee_sats) ?? defaultExitFeeSats)));
            const rate = Number((qData && qData.feerate_sat_vb) || defaultRate);

            const pick = l1CoinsSnap
                ? C.selectFeeCoinsForWithdrawal({
                    recommendedFeeSats: recMiner,
                    stationFeeSats: stFeeSats,
                    btcFeeCoins: l1CoinsSnap.btc_fee_coins,
                    confirmingCoins: l1CoinsSnap.confirming_coins,
                    lockedBtcFeeCoinsCount: l1CoinsSnap.locked_btc_fee_coins_count,
                    lockedBtcFeeSats: l1CoinsSnap.locked_btc_fee_sats,
                    feerateSatVb: rate,
                    sponsoredAvailable: sponsoredReady
                })
                : null;

            if (pick && pick.ok) displayedUserPaidSats = pick.userPaidFeeSats;

            const isSubFloorSelfSweep = amtBig > 0n && amtBig < minWithdrawBig && amtBig === curBal && cleanRecip === acct.address;
            const minWarn = (amtBig > 0n && amtBig < minWithdrawBig && !isSubFloorSelfSweep)
                ? `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum Bitcoin withdrawal is <strong>${C.formatNahInt(minWithdrawBig)}</strong> (or tap <strong>ALL</strong> to sweep your entire Pocket to your own address).</div>`
                : "";
            const feas = amtBig > 0n ? P.checkPocketDebitFeasibility(curBal, amtBig, stInfo, "withdrawal") : { balWarnHtml: "", floorWarnHtml: "" };
            const coinWarn = !l1CoinsSnap
                ? `<div style="color:#0b4594; margin-top:4px;">⏳ Checking plain Bitcoin fee coins on your <span class="inline-code">bc1p</span> address...</div>`
                : (!pick.ok ? `<div style="color:#be123c; margin-top:4px;">⚠️ ${P.esc(pick.reason)}</div>` : "");
            const foldNote = (pick && pick.ok && pick.userPaidFeeSats > recMiner && pick.selected.length === 1)
                ? ` <span style="font-size:10.5px; color:#64748b;">(includes sub-600 dust fold)</span>`
                : "";
            const shownMinerSats = (pick && pick.ok) ? pick.userPaidFeeSats : recMiner;

            quoteBox.innerHTML = `
                <div class="quote-row"><span>On-Chain nah Delivered (vout #1):</span><strong>${amtBig > 0n ? C.formatNahInt(amtBig) : "—"}</strong></div>
                <div class="quote-row"><span>Bitcoin Miner Fee (~${rate.toFixed(1)} sat/vB):</span><strong>${shownMinerSats.toLocaleString("en-US")} sats${foldNote}</strong></div>
                <div class="quote-row"><span>Station Exit Reserve + Carrier:</span><strong>${stFeeSats.toLocaleString("en-US")} + 546 sats</strong></div>
                ${minWarn}${feas.balWarnHtml}${feas.floorWarnHtml}${coinWarn}
            `;
        };

        const fetchLiveWithdrawQuote = () => {
            clearQuoteTimer();
            renderWithdrawQuoteView();
            const cleanRecip = String((recipInp && recipInp.value) || "").trim().toLowerCase() || acct.address;
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "") ?? minWithdrawBig;
            if (C.explainInvalidRecipientAddress(cleanRecip, stInfo)) return;

            const myQId = ++wdQuoteSeq;
            quoteTimer = setTimeout(async () => {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                        sender_address: acct.address,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 7500);
                    if (mySeq !== drawerSeq || myQId !== wdQuoteSeq) return;
                    latestWdQuote = q;
                    renderWithdrawQuoteView();
                } catch (e) {}
            }, 200);
        };

        P.fetchPocketL1Coins(false).then((snap) => {
            if (mySeq !== drawerSeq) return;
            l1CoinsSnap = snap;
            renderWithdrawQuoteView();
        }).catch(() => {});

        if (modeSatsBtn) {
            modeSatsBtn.onclick = () => {
                P.touchActivity();
                feeMode = "sats";
                modeSatsBtn.classList.add("active");
                if (modeNahBtn) modeNahBtn.classList.remove("active");
                renderWithdrawQuoteView();
            };
        }
        if (modeNahBtn) {
            modeNahBtn.onclick = () => {
                P.touchActivity();
                feeMode = "nah";
                modeNahBtn.classList.add("active");
                if (modeSatsBtn) modeSatsBtn.classList.remove("active");
                fetchLiveWithdrawQuote();
            };
        }
        if (sweepBtn) {
            sweepBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const curBal = P.getPocketBalanceBig();
                if (curBal <= 0n) return;
                if (feeMode === "nah" && displayedSponsoredFeeBig > 0n && curBal > displayedSponsoredFeeBig) {
                    amtInp.value = (curBal - displayedSponsoredFeeBig).toString();
                } else {
                    amtInp.value = curBal.toString();
                }
                P.formatInputDigitsAsNah(amtInp);
                fetchLiveWithdrawQuote();
            };
        }
        if (recipInp) recipInp.oninput = () => { P.touchActivity(); if (resSlot) resSlot.innerHTML = ""; fetchLiveWithdrawQuote(); };
        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                if (resSlot) resSlot.innerHTML = "";
                P.formatInputDigitsAsNah(amtInp);
                fetchLiveWithdrawQuote();
            };
        }

        if (submitBtn) {
            submitBtn.onclick = async () => {
                P.touchActivity();
                if (!(await P.ensurePocketStationReady("withdraw"))) return;
                const cleanRecip = String((recipInp && recipInp.value) || "").trim().toLowerCase();
                const addrErr = C.explainInvalidRecipientAddress(cleanRecip, stInfo);
                if (addrErr) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(addrErr);
                    return;
                }
                const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
                if (!amtBig) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml("Enter a valid whole-number nah withdrawal amount.");
                    return;
                }

                await P.withPocketActionBusy(() => P.withButtonBusy(submitBtn, "⛓️ VERIFYING & SIGNING...", async () => {
                    let preparedWidToCancel = "";
                    try {
                        if (resSlot) resSlot.innerHTML = "";
                        const freshQuote = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                            sender_address: acct.address,
                            recipient_address: cleanRecip,
                            amount_nah: C.toJsonSafeInt(amtBig)
                        }, 8500);
                        latestWdQuote = freshQuote;
                        const curBal = P.resolveQuotedPocketBalance(freshQuote);

                        if (feeMode === "nah") {
                            if (!freshQuote || !freshQuote.sponsored_available) {
                                throw new Error((freshQuote && freshQuote.sponsored_reason) || "Sponsored nah-paid withdrawals are paused — switch to ⛓️ PAY FEE IN sats.");
                            }
                            if (amtBig < minWithdrawBig) {
                                throw new Error(`Minimum sponsored withdrawal is ${C.formatNahInt(minWithdrawBig)}.`);
                            }
                            const spFeeBig = C.parseNonNegBigInt(freshQuote.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                            const feas = P.checkPocketDebitFeasibility(curBal, amtBig + spFeeBig, stInfo, "withdrawal + nah fee");
                            if (!feas.ok) throw new Error("Pocket balance cannot cover withdrawal + sponsored fee while meeting floor rules.");

                            if (displayedSponsoredFeeBig > 0n && spFeeBig > displayedSponsoredFeeBig) {
                                if (!confirm(`Sponsored Bitcoin fee updated to ${C.formatNahInt(spFeeBig)} (total deducted: ${C.formatNahInt(amtBig + spFeeBig)}). Continue?`)) {
                                    displayedSponsoredFeeBig = spFeeBig;
                                    renderWithdrawQuoteView();
                                    return;
                                }
                            }

                            const spResp = await P.postSignedPocketAction({
                                path: "/station/v1/pocket/withdraw/sponsored",
                                action: "withdraw_sponsored",
                                parts: [acct.address, cleanRecip, amtBig.toString(), spFeeBig.toString()],
                                payload: {
                                    sender_address: acct.address,
                                    recipient_address: cleanRecip,
                                    amount_nah: C.toJsonSafeInt(amtBig),
                                    max_fee_nah: C.toJsonSafeInt(spFeeBig)
                                },
                                stationUrl: P.getActivePocketStationUrl(),
                                stationPubkeyHex: stInfo.station_pubkey_hex,
                                expectedAddress: acct.address
                            });

                            const txid = String((spResp && spResp.txid) || "").trim().toLowerCase();
                            if (amtInp) amtInp.value = "";
                            if (resSlot && mySeq === drawerSeq) {
                                resSlot.innerHTML = `
                                    <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                        ✓ <strong>Withdrawal Broadcast (${C.formatNahInt(amtBig)})!</strong>
                                        ${txid ? `<a href="https://mempool.space/tx/${P.esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>` : ""}
                                    </div>
                                `;
                            }
                            await P.refreshPocketState(false);
                            return;
                        }

                        // Standard 2-step non-custodial fee-coin withdrawal ceremony
                        const isSubFloorSelf = amtBig < minWithdrawBig && amtBig === curBal && cleanRecip === acct.address;
                        if (amtBig < minWithdrawBig && !isSubFloorSelf) {
                            throw new Error(`Minimum Bitcoin withdrawal is ${C.formatNahInt(minWithdrawBig)} (or sweep full Pocket to your own address).`);
                        }
                        const feas = P.checkPocketDebitFeasibility(curBal, amtBig, stInfo, "withdrawal");
                        if (!feas.ok) throw new Error("Withdrawal leaves an invalid sub-floor remainder — keep the minimum open balance or tap ALL.");

                        l1CoinsSnap = await P.fetchPocketL1Coins(false);
                        const recMiner = Math.max(30, Math.floor(Number((freshQuote && freshQuote.recommended_fee_sats) || Math.ceil(212 * defaultRate))));
                        const stFeeSats = Math.max(0, Math.floor(Number((freshQuote && freshQuote.station_fee_sats) ?? defaultExitFeeSats)));
                        const rate = Number((freshQuote && freshQuote.feerate_sat_vb) || defaultRate);

                        const freshPick = C.selectFeeCoinsForWithdrawal({
                            recommendedFeeSats: recMiner,
                            stationFeeSats: stFeeSats,
                            btcFeeCoins: l1CoinsSnap.btc_fee_coins,
                            confirmingCoins: l1CoinsSnap.confirming_coins,
                            lockedBtcFeeCoinsCount: l1CoinsSnap.locked_btc_fee_coins_count,
                            lockedBtcFeeSats: l1CoinsSnap.locked_btc_fee_sats,
                            feerateSatVb: rate,
                            sponsoredAvailable: Boolean(freshQuote && freshQuote.sponsored_available)
                        });
                        if (!freshPick.ok) throw new Error(freshPick.reason);

                        const feeJumped = displayedUserPaidSats > 0 && freshPick.userPaidFeeSats > displayedUserPaidSats;
                        const highFee = freshPick.userPaidFeeSats >= P.HIGH_MINER_FEE_WARN_SATS;
                        if (feeJumped || highFee) {
                            const promptLead = feeJumped
                                ? `Bitcoin network miner fee updated to ${freshPick.userPaidFeeSats.toLocaleString("en-US")} sats`
                                : `High Bitcoin miner fee warning: ${freshPick.userPaidFeeSats.toLocaleString("en-US")} sats`;
                            if (!confirm(`${promptLead} (+ ${stFeeSats.toLocaleString("en-US")} sats Station exit reserve + 546 sats carrier). Sign and broadcast withdrawal?`)) {
                                displayedUserPaidSats = freshPick.userPaidFeeSats;
                                renderWithdrawQuoteView();
                                return;
                            }
                        }

                        const outpointsList = freshPick.selected.map((c) => c.outpoint);
                        const prepResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/prepare",
                            action: "withdraw_prepare",
                            parts: [acct.address, cleanRecip, amtBig.toString(), String(freshPick.feeSats), outpointsList.join(",")],
                            payload: {
                                sender_address: acct.address,
                                recipient_address: cleanRecip,
                                amount_nah: C.toJsonSafeInt(amtBig),
                                fee_sats: freshPick.feeSats,
                                user_sat_outpoints: outpointsList
                            },
                            stationUrl: P.getActivePocketStationUrl(),
                            stationPubkeyHex: stInfo.station_pubkey_hex,
                            expectedAddress: acct.address
                        });
                        preparedWidToCancel = String((prepResp && prepResp.withdrawal_id) || "").trim().toLowerCase();

                        const signed = await C.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: acct.address,
                            recipientAddress: cleanRecip,
                            amountNah: amtBig,
                            selectedFeeCoins: freshPick.selected,
                            vaultAddress: stInfo.vault_address,
                            expectedMinerFeeSats: freshPick.feeSats,
                            expectedStationFeeSats: stFeeSats
                        });

                        const compResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/complete",
                            action: "withdraw_complete",
                            parts: [signed.withdrawal_id, signed.txid],
                            payload: {
                                withdrawal_id: signed.withdrawal_id,
                                txid: signed.txid,
                                user_sat_sigs_hex: signed.user_sat_sigs_hex
                            },
                            stationUrl: P.getActivePocketStationUrl(),
                            stationPubkeyHex: stInfo.station_pubkey_hex,
                            expectedAddress: acct.address
                        });
                        preparedWidToCancel = "";

                        C.markSessionOutpointsSpent(signed.spent_user_outpoints);
                        const finalTxid = String((compResp && compResp.txid) || signed.txid).trim().toLowerCase();
                        if (amtInp) amtInp.value = "";
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = `
                                <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                    ✓ <strong>Bitcoin Withdrawal Broadcast (${C.formatNahInt(amtBig)})!</strong>
                                    <a href="https://mempool.space/tx/${P.esc(finalTxid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>
                                    <div style="font-size:11px; margin-top:3px;">Output #1 Runestone verified locally in your browser before signing.</div>
                                </div>
                            `;
                        }
                        await P.refreshPocketState(false);
                    } catch (err) {
                        if (preparedWidToCancel) {
                            P.cancelPreparedWithdrawal(preparedWidToCancel).catch(() => {});
                        }
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = P.renderErrorNoticeHtml((err && err.message) || "Withdrawal failed.");
                        }
                    }
                }, "📤 WITHDRAW TO BITCOIN"));
            };
        }

        fetchLiveWithdrawQuote();
    }

    function initDrawersEvents() {
        const P = pocket();
        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, () => closePocketDrawer());
        window.addEventListener(P.EVT_UNLOCK_DEEPLINK, (e) => {
            const uri = e && e.detail && e.detail.uri;
            if (uri) routeDecodedPaymentUri(uri, { fromDeepLink: true });
        });
        window.addEventListener(P.EVT_WITHDRAW_LOCK_CLEARED, () => {
            if (activeDrawerMode === "withdraw") {
                openWithdrawDrawer({});
            }
        });
        document.addEventListener("visibilitychange", () => {
            if (document.hidden && activeDrawerMode === "scan") {
                stopQrCameraStream(true);
            }
        });
    }

    const drawersApi = {
        initDrawersEvents,
        closePocketDrawer,
        openReceiveDrawer,
        openScanDrawer,
        openSendDrawer,
        openDepositDrawer,
        openWithdrawDrawer,
        routeDecodedPaymentUri
    };

    Object.freeze(drawersApi);
    window.NahPayDrawers = drawersApi;
})();
