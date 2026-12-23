// ============================================================================
// NAH-PAY-DRAWERS.JS (v4.2): LAYER 3A — POCKET DRAWERS A–E & LIVE LOCK TICKERS
// Design Philosophy: Pure Whole-Number nah • Fail-Closed L1 Gates • 1-Way DAG
// Sections:
//   1. Drawer Shell, Shared Checksum/Lock Templates & 1s Cooldown Ticker
//   2. Drawer A: Camera QR Scanner + Screenshot Image Decoder + Live Paste
//   3. Drawer B: Zap / Pay Pure nah (Peer Chips, Keep-Open Max & Full Sweep)
//   4. Drawer C: My Forum Zap Link & Receive QR (100,101 Floor + Markdown)
//   5. Drawer D: Top Up Pocket From Bitcoin Timechain (Fail-Closed 2-Source)
//   6. Drawer E: Withdraw To Bitcoin Timechain (Upfront Lock/Cooldown Banners)
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    function core() {
        if (!window.NahPayCore) {
            throw new Error("Core verification module (nah-pay-core.js) has not finished loading — refresh the page.");
        }
        return window.NahPayCore;
    }

    function pocket() {
        if (!window.NahPayPocket) {
            throw new Error("Pocket state module (nah-pay-pocket.js) has not finished loading — refresh the page.");
        }
        return window.NahPayPocket;
    }

    // --- 1. DRAWER SHELL, SHARED CHECKSUM/LOCK TEMPLATES & 1S COOLDOWN TICKER ---
    let activeDrawerMode = "";
    let drawerSeq = 0;
    let quoteDebounceTimer = null;
    let drawerLiveTickTimer = null;
    let drawerLiveTickFn = null;

    let qrMediaStream = null;
    let qrScanRafId = 0;
    let qrFacingMode = "environment";

    function getActiveDrawerMode() {
        return activeDrawerMode;
    }

    function clearQuoteDebounce() {
        if (quoteDebounceTimer) {
            clearTimeout(quoteDebounceTimer);
            quoteDebounceTimer = null;
        }
    }

    function stopDrawerLiveTicker() {
        drawerLiveTickFn = null;
        if (drawerLiveTickTimer) {
            clearInterval(drawerLiveTickTimer);
            drawerLiveTickTimer = null;
        }
    }

    function startDrawerLiveTicker(tickCallback) {
        stopDrawerLiveTicker();
        if (typeof tickCallback !== "function") return;
        drawerLiveTickFn = tickCallback;
        drawerLiveTickTimer = setInterval(() => {
            if (document.hidden || typeof drawerLiveTickFn !== "function") return;
            drawerLiveTickFn();
        }, 1000);
    }

    function stopQrCameraStream(showPausedNotice = false) {
        if (qrScanRafId) {
            cancelAnimationFrame(qrScanRafId);
            qrScanRafId = 0;
        }
        if (qrMediaStream) {
            try {
                qrMediaStream.getTracks().forEach((track) => track.stop());
            } catch (e) {}
            qrMediaStream = null;
        }
        const vid = document.getElementById("scan-qr-video");
        if (vid) {
            try { vid.pause(); } catch (e) {}
            vid.srcObject = null;
            vid.style.display = "none";
        }
        if (showPausedNotice) {
            const stEl = document.getElementById("scan-cam-status");
            const startBtn = document.getElementById("btn-scan-restart-cam");
            if (stEl) stEl.textContent = "📷 Camera paused while tab was hidden — tap START CAMERA or paste a link below.";
            if (startBtn) startBtn.style.display = "inline-flex";
        }
    }

    function pauseActiveCameraIfOpen() {
        if (activeDrawerMode === "scan" && qrMediaStream) {
            stopQrCameraStream(true);
        }
    }

    function closePocketDrawer() {
        drawerSeq++;
        activeDrawerMode = "";
        clearQuoteDebounce();
        stopDrawerLiveTicker();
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
        clearQuoteDebounce();
        stopDrawerLiveTicker();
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

    function syncLiveAddressChecksum(chkEl, cleanAddr, stationInfo, ownAddress, allowSelf = false) {
        const C = core();
        const P = pocket();
        if (!chkEl) return false;
        if (!cleanAddr) {
            chkEl.style.display = "none";
            chkEl.innerHTML = "";
            return false;
        }
        chkEl.style.display = "block";
        const addrErr = C.explainInvalidRecipientAddress(cleanAddr, stationInfo);
        if (addrErr) {
            chkEl.style.color = "#be123c";
            chkEl.textContent = "⚠️ " + addrErr;
            return false;
        }
        if (!allowSelf && cleanAddr === ownAddress) {
            chkEl.style.color = "#be123c";
            chkEl.textContent = "⚠️ That is your own unlocked Pocket address — enter a recipient's bc1p address.";
            return false;
        }
        const coldAddr = P.getStationColdAddress(stationInfo);
        let roleTag = "";
        if (cleanAddr === ownAddress) {
            roleTag = ` <span style="color:#059669;">(Your Own bc1p Wallet)</span>`;
        } else if (coldAddr && cleanAddr === coldAddr) {
            roleTag = ` <span style="color:#0b4594;">(Station Counter / Board Register)</span>`;
        } else {
            const peerName = P.findSavedPeerHandle(cleanAddr);
            if (peerName) roleTag = ` <span style="color:#059669;">(${P.esc(peerName)})</span>`;
        }
        chkEl.style.color = "#05224d";
        chkEl.innerHTML = `✓ Verify First &amp; Last 6: ${P.formatAddressHighlight(cleanAddr)}${roleTag}`;
        return true;
    }

    function renderPreparedLockBannerHtml(cd, cancelBtnId) {
        const C = core();
        const P = pocket();
        if (!cd || !cd.hasPreparedLock || !cd.prepWithdrawal) return "";
        const amtTxt = C.formatNahInt(cd.prepWithdrawal.amount_nah);
        return `
            <div class="notice-box notice-error" style="margin:0 0 8px 0; font-size:11.5px;">
                ⏳ <strong>Prepared Withdrawal Lock Active (-${P.esc(amtTxt)} • ${cd.prepExpiresInSec}s remaining):</strong>
                Your Pocket and fee coin are temporarily reserved while waiting for signature completion. Cancel below to unlock immediately:
                <div style="margin-top:6px;">
                    <button type="button" id="${P.esc(cancelBtnId)}" class="zap-mini-btn" style="color:#be123c; border-color:#fb7185;">✕ CANCEL &amp; RELEASE LOCK NOW</button>
                </div>
            </div>
        `;
    }

    function scrapeRenderedZapCirclePeers(ownAddress) {
        const C = core();
        const P = pocket();
        const out = [];
        const seen = new Set();

        // Read live DOM chips first (covers Temporary RAM sessions as well as saved localStorage peers)
        const listEl = P.byId("pocket-zap-circle-list");
        if (listEl) {
            listEl.querySelectorAll("button[data-zap-addr]").forEach((btn) => {
                const rawUri = btn.getAttribute("data-zap-addr") || "";
                try {
                    const dec = C.decodeNahPaymentUri(rawUri, P.getActivePocketStationUrl(), true);
                    const addr = dec.recipient_address;
                    if (!addr || addr === ownAddress || seen.has(addr)) return;
                    seen.add(addr);
                    out.push({
                        address: addr,
                        handle: P.findSavedPeerHandle(addr) || dec.memo || "",
                        stationUrl: dec.station_url || ""
                    });
                } catch (e) {}
            });
        }
        return out.slice(0, 8);
    }

    // --- 2. DRAWER A: CAMERA QR SCANNER + SCREENSHOT IMAGE DECODER + LIVE PASTE ---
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
            P.showPocketNotice("⚠️ " + P.esc((err && err.message) || "Invalid payment QR or #nah: link."), true, true);
            return false;
        }

        const stInfo = P.getPocketStationInfo();
        const addrErr = C.explainInvalidRecipientAddress(dec.recipient_address, stInfo);
        if (addrErr) {
            P.showPocketNotice("⚠️ " + P.esc(addrErr), true, true);
            return false;
        }
        if (dec.recipient_address === acct.address) {
            P.showPocketNotice("💡 That QR or #nah: link points to your own unlocked Pocket address.", false, true);
            return false;
        }

        if (P.isTimechainRailPreference(dec.preferred_rail)) {
            await openWithdrawDrawer({
                recipientAddress: dec.recipient_address,
                amountNahBig: dec.amount_nah_big,
                memo: dec.memo,
                fromQr: true
            });
            return true;
        }

        await openSendDrawer({
            recipientAddress: dec.recipient_address,
            amountNahBig: dec.amount_nah_big,
            memo: dec.memo,
            targetStationUrl: dec.station_url,
            isRemoteStation: Boolean(!dec.is_local_station && dec.station_url),
            fromDeepLink: Boolean(opts.fromDeepLink),
            fromQr: true
        });
        return true;
    }

    function openScanDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct) return;
        if (activeDrawerMode === "scan") {
            closePocketDrawer();
            return;
        }

        const hasBarcodeApi = typeof window.BarcodeDetector === "function";
        const canStreamCam = hasBarcodeApi &&
            Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");

        const camStageHtml = canStreamCam
            ? `
                <div style="text-align:center; margin-bottom:10px;">
                    <video id="scan-qr-video" playsinline muted style="width:100%; max-width:292px; border-radius:14px; border:2px solid #0b4594; background:#060d1c; display:none; margin:0 auto 8px auto; box-shadow:0 5px 0 #f4a261;"></video>
                    <div id="scan-cam-status" style="font-size:11.5px; font-weight:600; color:#0b4594; margin-bottom:7px;">Starting camera QR scanner...</div>
                    <div style="display:flex; justify-content:center; gap:6px; flex-wrap:wrap;">
                        <button type="button" id="btn-scan-restart-cam" class="btn-cream btn-compact" style="display:none;">📷 START CAMERA</button>
                        <button type="button" id="btn-scan-flip-cam" class="btn-cream btn-compact">🔄 FLIP CAMERA</button>
                        <label for="scan-qr-file-input" class="btn-cream btn-compact" style="cursor:pointer; margin:0;">🖼️ SCAN QR SCREENSHOT</label>
                        <input type="file" id="scan-qr-file-input" accept="image/*" style="display:none;">
                    </div>
                </div>
            `
            : `
                <div class="notice-box" style="margin:0 0 10px 0; font-size:11.5px;">
                    📱 <strong>Native Camera Tip:</strong> Point your phone's built-in Camera app at any <strong>🌐 PHONE CAMERA QR</strong> to jump straight into <span class="inline-code">nah pay</span>, ${hasBarcodeApi ? "choose a QR screenshot below, " : ""}or paste a <span class="inline-code">#nah:</span> link / <span class="inline-code">bc1p</span> address below.
                    ${hasBarcodeApi ? `
                        <div style="margin-top:7px;">
                            <label for="scan-qr-file-input" class="btn-cream btn-compact" style="cursor:pointer; margin:0;">🖼️ SCAN QR SCREENSHOT / IMAGE</label>
                            <input type="file" id="scan-qr-file-input" accept="image/*" style="display:none;">
                        </div>
                    ` : ""}
                </div>
            `;

        const box = openDrawerShell("scan", "📷 SCAN COUNTER OR MEMBER QR", `
            ${camStageHtml}
            <div class="sub-heading" style="margin-bottom:5px;">PASTE #nah: LINK, FORUM MARKDOWN, OR bc1p ADDRESS</div>
            <input type="text" id="scan-paste-input" class="sovereign-input input-compact" placeholder="Paste https://pay.nahkahmotors.com/#nah:bc1p... or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-bottom:7px;">
            <div id="scan-live-preview" class="quote-box" style="display:none; margin-bottom:8px;"></div>
            <div id="scan-err-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-scan-parse" class="btn-orange">⚡ LOAD PAYMENT TARGET</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const pasteInp = P.byId("scan-paste-input");
        const previewBox = P.byId("scan-live-preview");
        const errSlot = P.byId("scan-err-slot");
        const parseBtn = P.byId("btn-scan-parse");
        const fileInp = P.byId("scan-qr-file-input");

        const renderPastePreview = () => {
            if (!previewBox) return;
            const raw = String((pasteInp && pasteInp.value) || "").trim();
            if (!raw) {
                previewBox.style.display = "none";
                previewBox.innerHTML = "";
                return;
            }
            try {
                const dec = C.decodeNahPaymentUri(raw, P.getActivePocketStationUrl(), true);
                const addrErr = C.explainInvalidRecipientAddress(dec.recipient_address, P.getPocketStationInfo());
                if (addrErr) {
                    previewBox.style.display = "block";
                    previewBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${P.esc(addrErr)}</span>`;
                    return;
                }
                const amtHtml = dec.amount_nah_big > 0n
                    ? `<strong>${C.formatNahInt(dec.amount_nah_big)}</strong>`
                    : `<strong>Open amount</strong>`;
                const stHtml = dec.station_url
                    ? ` • Station: <strong>${P.esc(P.formatShopChipLabel(dec.station_url))}</strong>${dec.is_local_station ? " <span style='color:#059669;'>(Connected)</span>" : " <span style='color:#b45309;'>(Remote)</span>"}`
                    : "";
                const memoHtml = dec.memo ? `<div style="margin-top:2px; color:#475569;">Note: <em>${P.esc(dec.memo)}</em></div>` : "";
                previewBox.style.display = "block";
                previewBox.innerHTML = `
                    <div style="font-family:var(--font-mono); font-size:11px; font-weight:700; word-break:break-all;">✓ ${P.formatAddressHighlight(dec.recipient_address)}</div>
                    <div style="margin-top:3px;">Amount: ${amtHtml}${stHtml}</div>
                    ${memoHtml}
                `;
            } catch (err) {
                previewBox.style.display = "block";
                previewBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${P.esc((err && err.message) || "Invalid payment link.")}</span>`;
            }
        };

        const submitManualInput = async () => {
            P.touchActivity();
            const raw = String((pasteInp && pasteInp.value) || "").trim();
            if (!raw) {
                if (errSlot) errSlot.innerHTML = P.renderErrorNoticeHtml("Paste a #nah: link, Markdown zap button, nah: URI, or bc1p address.");
                return;
            }
            if (errSlot) errSlot.innerHTML = "";
            stopQrCameraStream(false);
            await routeDecodedPaymentUri(raw);
        };

        if (pasteInp) {
            pasteInp.oninput = () => {
                P.touchActivity();
                if (errSlot) errSlot.innerHTML = "";
                renderPastePreview();
            };
        }
        if (parseBtn) parseBtn.onclick = submitManualInput;
        P.bindEnterKey(pasteInp, submitManualInput);

        if (fileInp && hasBarcodeApi) {
            fileInp.onchange = async () => {
                P.touchActivity();
                const file = fileInp.files && fileInp.files[0];
                fileInp.value = "";
                if (!file) return;
                if (errSlot) errSlot.innerHTML = "";
                let bitmap = null;
                try {
                    const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
                    if (typeof window.createImageBitmap === "function") {
                        bitmap = await window.createImageBitmap(file);
                        const codes = await detector.detect(bitmap);
                        if (codes && codes.length > 0 && codes[0].rawValue) {
                            stopQrCameraStream(false);
                            await routeDecodedPaymentUri(String(codes[0].rawValue).trim());
                            return;
                        }
                    }
                    if (errSlot) errSlot.innerHTML = P.renderErrorNoticeHtml("No valid QR code found in that image — crop closer to the QR square or paste the #nah: link.");
                } catch (err) {
                    if (errSlot) errSlot.innerHTML = P.renderErrorNoticeHtml("Could not decode QR image on this browser — paste the #nah: link or bc1p address below.");
                } finally {
                    if (bitmap && typeof bitmap.close === "function") {
                        try { bitmap.close(); } catch (e) {}
                    }
                }
            };
        }

        if (!canStreamCam) return;

        const startCameraLoop = async () => {
            stopQrCameraStream(false);
            const vid = P.byId("scan-qr-video");
            const stEl = P.byId("scan-cam-status");
            const restartBtn = P.byId("btn-scan-restart-cam");
            if (!vid || mySeq !== drawerSeq || activeDrawerMode !== "scan") return;

            let detector;
            try {
                detector = new window.BarcodeDetector({ formats: ["qr_code"] });
            } catch (err) {
                if (stEl) stEl.textContent = "QR camera detection unsupported on this browser — scan with your phone's Camera app or paste below.";
                return;
            }

            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: qrFacingMode } },
                    audio: false
                });
                if (mySeq !== drawerSeq || activeDrawerMode !== "scan") {
                    stream.getTracks().forEach((t) => t.stop());
                    return;
                }
                qrMediaStream = stream;
                vid.srcObject = stream;
                vid.style.display = "block";
                if (restartBtn) restartBtn.style.display = "none";
                await vid.play();
                if (stEl) stEl.textContent = "Point camera at a nah pay counter sign or member QR code...";

                let detectingFrame = false;
                const scanFrame = async () => {
                    if (mySeq !== drawerSeq || activeDrawerMode !== "scan" || !qrMediaStream) return;
                    if (!detectingFrame && vid.readyState >= 2) {
                        detectingFrame = true;
                        try {
                            const hits = await detector.detect(vid);
                            if (hits && hits.length > 0 && hits[0].rawValue) {
                                const rawVal = String(hits[0].rawValue).trim();
                                if (rawVal) {
                                    stopQrCameraStream(false);
                                    await routeDecodedPaymentUri(rawVal);
                                    return;
                                }
                            }
                        } catch (e) {}
                        detectingFrame = false;
                    }
                    qrScanRafId = requestAnimationFrame(scanFrame);
                };
                qrScanRafId = requestAnimationFrame(scanFrame);
            } catch (err) {
                if (vid) vid.style.display = "none";
                if (stEl) stEl.textContent = "Camera permission declined or unavailable — use your phone's Camera app or paste below.";
                if (restartBtn) restartBtn.style.display = "inline-flex";
            }
        };

        const restartBtn = P.byId("btn-scan-restart-cam");
        const flipBtn = P.byId("btn-scan-flip-cam");
        if (restartBtn) restartBtn.onclick = () => { P.touchActivity(); startCameraLoop(); };
        if (flipBtn) {
            flipBtn.onclick = () => {
                P.touchActivity();
                qrFacingMode = qrFacingMode === "environment" ? "user" : "environment";
                startCameraLoop();
            };
        }
        startCameraLoop();
    }

    // --- 3. DRAWER B: ZAP / PAY PURE NAH (PEER CHIPS, KEEP-OPEN MAX & FULL SWEEP) ---
    function computeQuickZapPresets(minTapBig) {
        const ladder = [1n, 10n, 100n, 1000n, 10000n, 100000n, 250000n, 1000000n];
        const out = [];
        for (const v of ladder) {
            if (v >= minTapBig) out.push(v);
            if (out.length === 4) break;
        }
        while (out.length < 4) {
            const prev = out.length ? out[out.length - 1] : minTapBig;
            out.push(prev * 10n);
        }
        return out;
    }

    async function openSendDrawer(prefill = {}) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct) return;
        const hasPrefillTarget = Boolean(prefill && (prefill.recipientAddress || prefill.amountNahBig || prefill.fromQr || prefill.fromDeepLink));
        if (activeDrawerMode === "send" && !hasPrefillTarget) {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("send"))) return;

        const stInfo = P.getPocketStationInfo();
        const activeStUrl = P.getActivePocketStationUrl();
        if (!stInfo || !P.isUnlockedFor(acct.address)) return;
        const myAddr = acct.address;

        const bounds = P.getPocketZapFloorBounds(stInfo);
        const { baseFloorBig, openFloorBig, minTapBig, maxPayBig, sendFeePpm, minKeepOpenZapBig } = bounds;
        const presets = computeQuickZapPresets(minTapBig);
        const circlePeers = scrapeRenderedZapCirclePeers(myAddr);

        const peerStripHtml = circlePeers.length > 0
            ? `
                <div style="display:flex; flex-wrap:wrap; gap:5px; align-items:center; margin-bottom:7px;">
                    <span style="font-family:var(--font-mono); font-size:9.5px; font-weight:700; color:#64748b;">ZAP CIRCLE:</span>
                    ${circlePeers.map((p) => {
                        const lbl = p.handle ? P.esc(p.handle) : P.shortAddress(p.address);
                        return `<button type="button" class="zap-mini-btn" data-pick-send-peer="${P.esc(p.address)}" data-pick-send-st="${P.esc(p.stationUrl || "")}" data-pick-send-name="${P.esc(p.handle || "")}">⚡ ${lbl}</button>`;
                    }).join("")}
                </div>
            `
            : "";

        let remoteStationUrl = (prefill && prefill.isRemoteStation) ? String(prefill.targetStationUrl || "").trim() : "";

        const box = openDrawerShell("send", "⚡ ZAP / PAY WHOLE-NUMBER nah", `
            <div id="send-upfront-locks"></div>
            <div id="send-remote-banner" style="display:none; margin-bottom:9px;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">RECIPIENT (bc1p ADDRESS OR #nah: LINK)</div>
            ${peerStripHtml}
            <input type="text" id="send-recip-input" class="sovereign-input input-compact" placeholder="Paste #nah: link, Markdown button, or bc1p..." autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="margin-bottom:6px;">
            <div id="send-recip-checksum" class="checksum-box"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT IN WHOLE-NUMBER nah</div>
            <div class="zap-chip-row">
                ${presets.map((p) => `<button type="button" class="zap-chip" data-zap-preset="${p.toString()}">⚡ ${p.toLocaleString("en-US")}</button>`).join("")}
            </div>
            <div style="display:flex; gap:6px; margin-bottom:8px;">
                <input type="text" inputmode="numeric" maxlength="26" id="send-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. ${minTapBig.toLocaleString("en-US")}" style="flex:1;">
                <button type="button" id="btn-send-max-open" class="btn-cream btn-auto" style="padding:0 9px; font-size:10px;" title="Max zap while keeping your Pocket open (>= ${baseFloorBig.toLocaleString("en-US")} nahs left)">MAX</button>
                <button type="button" id="btn-send-sweep-all" class="btn-cream btn-auto" style="padding:0 9px; font-size:10px;" title="Sweep entire Pocket down to 0 nahs (closes Pocket)">SWEEP</button>
            </div>

            <input type="text" maxlength="60" id="send-memo-input" class="sovereign-input input-compact" placeholder="Optional note (saved locally with receipt)" style="margin-bottom:9px;">
            <div id="send-quote-box" class="quote-box">Enter a Taproot (<span class="inline-code">bc1p...</span>) recipient and whole-number <strong>nah</strong> amount.</div>
            <div id="send-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-send" class="btn-orange">⚡ ZAP NOW (0.1s)</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const locksSlot = P.byId("send-upfront-locks");
        const remoteBanner = P.byId("send-remote-banner");
        const recipInp = P.byId("send-recip-input");
        const chkBox = P.byId("send-recip-checksum");
        const amtInp = P.byId("send-amt-input");
        const memoInp = P.byId("send-memo-input");
        const quoteBox = P.byId("send-quote-box");
        const resSlot = P.byId("send-result-slot");
        const submitBtn = P.byId("btn-submit-send");

        let latestRemoteQuote = null;
        let displayedFeeBig = 0n;
        let quoteReqSeq = 0;

        if (prefill.recipientAddress && recipInp) recipInp.value = prefill.recipientAddress;
        if (prefill.amountNahBig && prefill.amountNahBig > 0n && amtInp) {
            amtInp.value = prefill.amountNahBig.toString();
            P.formatInputDigitsAsNah(amtInp);
        }
        if (prefill.memo && memoInp) memoInp.value = prefill.memo;

        const computeClientMaxOpenAndSweep = (balBig) => {
            if (balBig <= 0n) return { maxOpen: 0n, maxSweep: 0n };
            const snap = P.getWalletStateSnap();
            const srvPartial = C.parseNonNegBigInt(snap && snap.pocket_bounds && snap.pocket_bounds.max_partial_send_nah, C.MAX_NAH_SUPPLY);
            const srvSweep = C.parseNonNegBigInt(snap && snap.pocket_bounds && snap.pocket_bounds.max_spendable_send_nah, C.MAX_NAH_SUPPLY);

            const solveMaxForBudget = (budgetBig) => {
                if (budgetBig <= 0n) return 0n;
                if (sendFeePpm <= 0) return budgetBig > maxPayBig ? maxPayBig : budgetBig;
                let est = (budgetBig * 1000000n) / BigInt(1000000 + sendFeePpm);
                if (est > maxPayBig) est = maxPayBig;
                while ((est + 1n) <= maxPayBig && ((est + 1n) + C.computeOperatorFeeNah(est + 1n, sendFeePpm)) <= budgetBig) {
                    est += 1n;
                }
                while (est > 0n && (est + C.computeOperatorFeeNah(est, sendFeePpm)) > budgetBig) {
                    est -= 1n;
                }
                return est;
            };

            const maxOpen = srvPartial !== null
                ? (srvPartial > maxPayBig ? maxPayBig : srvPartial)
                : (balBig > baseFloorBig ? solveMaxForBudget(balBig - baseFloorBig) : 0n);
            const maxSweep = srvSweep !== null
                ? (srvSweep > maxPayBig ? maxPayBig : srvSweep)
                : solveMaxForBudget(balBig);
            return { maxOpen, maxSweep };
        };

        const renderRemoteStationBanner = () => {
            if (!remoteBanner) return;
            if (!remoteStationUrl || remoteStationUrl === P.getActivePocketStationUrl()) {
                remoteBanner.style.display = "none";
                remoteBanner.innerHTML = "";
                return;
            }
            const canSwitch = !C.isLoopbackStationUrl(remoteStationUrl) || C.isLoopbackStationUrl(activeStUrl);
            const switchBtnHtml = canSwitch
                ? `<button type="button" class="zap-inline-btn" data-switch-station="${P.esc(remoteStationUrl)}">🔄 SWITCH TO ${P.esc(P.formatShopChipLabel(remoteStationUrl))}</button>`
                : "";
            remoteBanner.style.display = "block";
            remoteBanner.innerHTML = `
                <div class="notice-box" style="margin:0; font-size:11.5px;">
                    🌐 <strong>Cross-Station Link (${P.esc(P.formatShopChipLabel(remoteStationUrl))}):</strong>
                    Switch Stations if you keep a Pocket there for 0.1s zaps, or pay their <span class="inline-code">bc1p</span> wallet directly on the Bitcoin timechain (~10–30 mins):
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                        ${switchBtnHtml}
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

        const renderUpfrontLocksAndCooldowns = () => {
            if (!locksSlot || mySeq !== drawerSeq) return;
            const cd = P.checkExpiredPreparedLock();
            const parts = [];

            if (cd.hasPreparedLock) {
                parts.push(renderPreparedLockBannerHtml(cd, "btn-send-cancel-prep-lock"));
            }
            if (cd.sendCdSec > 0) {
                parts.push(`
                    <div class="notice-box" style="margin:0 0 8px 0; font-size:11.5px;">
                        ⏳ <strong>Zap Pace Cooldown:</strong> Wait <strong>${cd.sendCdSec}s</strong> before your next local transfer.
                    </div>
                `);
            }
            locksSlot.innerHTML = parts.join("");
            const cancelBtn = P.byId("btn-send-cancel-prep-lock");
            if (cancelBtn && cd.prepWithdrawal) {
                cancelBtn.onclick = () => {
                    P.touchActivity();
                    P.cancelPreparedWithdrawal(cd.prepWithdrawal.withdrawal_id, cancelBtn);
                };
            }
            if (submitBtn && !P.isPocketActionBusy()) {
                submitBtn.disabled = Boolean(cd.hasPreparedLock || cd.sendCdSec > 0);
            }
        };

        const normalizeRecipientField = () => {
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
            renderUpfrontLocksAndCooldowns();

            const cleanRecip = normalizeRecipientField();
            syncLiveAddressChecksum(chkBox, cleanRecip, stInfo, myAddr, false);

            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig) {
                const curBal = P.getPocketBalanceBig();
                const needNahTip = curBal === 0n
                    ? `<div style="margin-top:4px; font-size:11px;">Need <strong>nah</strong>? Top up from your <span class="inline-code">bc1p</span> wallet or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}.</div>`
                    : (curBal < minKeepOpenZapBig
                        ? `<div style="margin-top:4px; font-size:11px; color:#b45309;">💡 Pocket holds <strong>${C.formatNahInt(curBal)}</strong> — need <strong>${C.formatNahInt(minKeepOpenZapBig)}</strong> to zap while keeping Pocket open (or tap <strong>SWEEP</strong> to send full balance and close Pocket).</div>`
                        : "");
                quoteBox.innerHTML = `Min local zap: <strong>${C.formatNahInt(minTapBig)}</strong> (${C.formatNahInt(openFloorBig)} to open a 0-balance Pocket) • Fee: <strong>${P.esc(P.formatFeeRatePlain(sendFeePpm))}</strong>${needNahTip}`;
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
            const remAfter = feas.enough ? (curBal - totalDebitBig) : 0n;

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

            const fullCloseNote = (feas.enough && remAfter === 0n && curBal > 0n)
                ? `<div style="color:#b45309; margin-top:4px;">🧹 <strong>Full Pocket Sweep:</strong> Empties your Pocket to <strong>0 nahs</strong> (next incoming zap will need ${C.formatNahInt(openFloorBig)} to reopen it).</div>`
                : "";

            quoteBox.innerHTML = `
                <div class="quote-row"><span>Recipient Receives:</span><strong>${C.formatNahInt(amtBig)}</strong></div>
                <div class="quote-row"><span>Station Zap Fee (${P.esc(P.formatFeeRatePlain(sendFeePpm))}):</span><strong>${C.formatNahInt(feeBig)}</strong></div>
                <div class="quote-row quote-row-total"><span>Total Pocket Debit:</span><strong style="color:#0b4594;">${C.formatNahInt(totalDebitBig)}</strong></div>
                <div class="quote-row"><span>Remaining Pocket Balance:</span><strong>${feas.enough ? C.formatNahInt(remAfter) : "—"}</strong></div>
                ${boundsWarn}${recipFloorWarn}${feas.balWarnHtml}${feas.floorWarnHtml}${fullCloseNote}
            `;
        };

        const scheduleRemoteQuote = () => {
            clearQuoteDebounce();
            renderQuoteView();
            const cleanRecip = String((recipInp && recipInp.value) || "").trim().toLowerCase();
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig || cleanRecip === myAddr || C.explainInvalidRecipientAddress(cleanRecip, stInfo)) return;

            const myQSeq = ++quoteReqSeq;
            quoteDebounceTimer = setTimeout(async () => {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                        sender_address: myAddr,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 7000);
                    if (mySeq !== drawerSeq || myQSeq !== quoteReqSeq || !P.isUnlockedFor(myAddr)) return;
                    latestRemoteQuote = { forRecip: cleanRecip, forAmt: amtBig.toString(), data: q };
                    renderQuoteView();
                } catch (e) {}
            }, 220);
        };

        box.querySelectorAll("button[data-pick-send-peer]").forEach((btn) => {
            btn.onclick = () => {
                P.touchActivity();
                if (resSlot) resSlot.innerHTML = "";
                const addr = btn.getAttribute("data-pick-send-peer") || "";
                const pSt = btn.getAttribute("data-pick-send-st") || "";
                const pName = btn.getAttribute("data-pick-send-name") || "";
                if (recipInp) recipInp.value = addr;
                if (pName && memoInp && !memoInp.value.trim()) memoInp.value = pName;
                remoteStationUrl = (pSt && pSt !== P.getActivePocketStationUrl()) ? pSt : "";
                renderRemoteStationBanner();
                scheduleRemoteQuote();
            };
        });

        box.querySelectorAll("button[data-zap-preset]").forEach((btn) => {
            btn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                if (resSlot) resSlot.innerHTML = "";
                amtInp.value = btn.getAttribute("data-zap-preset") || "";
                P.formatInputDigitsAsNah(amtInp);
                scheduleRemoteQuote();
            };
        });

        const maxOpenBtn = P.byId("btn-send-max-open");
        const sweepAllBtn = P.byId("btn-send-sweep-all");

        if (maxOpenBtn) {
            maxOpenBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const curBal = P.getPocketBalanceBig();
                const { maxOpen } = computeClientMaxOpenAndSweep(curBal);
                if (maxOpen < minTapBig) {
                    if (resSlot) {
                        resSlot.innerHTML = P.renderErrorNoticeHtml(
                            `Pocket holds ${C.formatNahInt(curBal)} — need at least ${C.formatNahInt(minKeepOpenZapBig)} to zap while keeping your Pocket open (or tap SWEEP to send your full balance).`
                        );
                    }
                    return;
                }
                if (resSlot) resSlot.innerHTML = "";
                amtInp.value = maxOpen.toString();
                P.formatInputDigitsAsNah(amtInp);
                scheduleRemoteQuote();
            };
        }

        if (sweepAllBtn) {
            sweepAllBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const curBal = P.getPocketBalanceBig();
                const { maxSweep } = computeClientMaxOpenAndSweep(curBal);
                if (maxSweep < minTapBig) {
                    if (resSlot) {
                        resSlot.innerHTML = P.renderErrorNoticeHtml(`Pocket balance (${C.formatNahInt(curBal)}) is below the ${C.formatNahInt(minTapBig)} minimum transfer.`);
                    }
                    return;
                }
                if (resSlot) resSlot.innerHTML = "";
                amtInp.value = maxSweep.toString();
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
            if (!P.isUnlockedFor(myAddr) || !(await P.ensurePocketStationReady("send"))) return;

            const cd = P.checkExpiredPreparedLock();
            if (cd.hasPreparedLock) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml("Cancel or finish your active Prepared Withdrawal lock above first.");
                return;
            }
            if (cd.sendCdSec > 0) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(`Rate-limit cooldown active — wait ${cd.sendCdSec}s.`);
                return;
            }

            const cleanRecip = normalizeRecipientField();
            const addrErr = C.explainInvalidRecipientAddress(cleanRecip, stInfo);
            if (addrErr) {
                if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(addrErr);
                return;
            }
            if (cleanRecip === myAddr) {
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
                        sender_address: myAddr,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 8000).catch(() => null);
                    if (!P.isUnlockedFor(myAddr)) return;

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

                    const totalDebitBig = amtBig + liveFeeBig;
                    const curBal = freshQuote ? P.resolveQuotedPocketBalance(freshQuote) : P.getPocketBalanceBig();
                    const feas = P.checkPocketDebitFeasibility(curBal, totalDebitBig, stInfo, "zap + fee");
                    if (!feas.enough) {
                        throw new Error(`Insufficient Pocket balance (${C.formatNahInt(curBal)} available vs. ${C.formatNahInt(totalDebitBig)} needed).`);
                    }
                    if (!feas.floorOk) {
                        throw new Error(`Remaining balance would sit below ${C.formatNahInt(feas.minFloorBig)} — keep at least ${C.formatNahInt(feas.minFloorBig)} or tap SWEEP to empty your Pocket.`);
                    }

                    if (curBal - totalDebitBig === 0n) {
                        if (!confirm(`Full Pocket Sweep: This sends ${C.formatNahInt(amtBig)} (+ ${C.formatNahInt(liveFeeBig)} fee) and closes your Pocket to 0 nahs. Continue?`)) {
                            return;
                        }
                    } else if (liveFeeBig > displayedFeeBig) {
                        if (!confirm(`Station zap fee updated to ${C.formatNahInt(liveFeeBig)} (total deducted: ${C.formatNahInt(totalDebitBig)}). Continue?`)) {
                            displayedFeeBig = liveFeeBig;
                            renderQuoteView();
                            return;
                        }
                    }

                    const cleanMemo = C.truncateUtf8Str((memoInp && memoInp.value) || "", 60);
                    const resp = await P.postSignedPocketAction({
                        path: "/station/v1/pocket/send",
                        action: "send",
                        parts: [myAddr, cleanRecip, amtBig.toString(), liveFeeBig.toString()],
                        payload: {
                            sender_address: myAddr,
                            recipient_address: cleanRecip,
                            amount_nah: C.toJsonSafeInt(amtBig),
                            max_fee_nah: C.toJsonSafeInt(liveFeeBig),
                            memo: cleanMemo
                        },
                        stationUrl: P.getActivePocketStationUrl(),
                        stationPubkeyHex: stInfo.station_pubkey_hex,
                        expectedAddress: myAddr
                    });

                    const receipt = (resp && resp.receipt) ? resp.receipt : resp;
                    const sigOk = await C.verifyPaymentReceipt(receipt, stInfo.station_pubkey_hex);
                    const codeHtml = P.renderReceiptCodeAndProofHtml(receipt, P.getActivePocketStationUrl(), sigOk);

                    if (amtInp) amtInp.value = "";
                    if (resSlot && mySeq === drawerSeq) {
                        resSlot.innerHTML = `
                            <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                ✓ <strong>Zapped ${C.formatNahInt(amtBig)}!</strong> Receipt ${codeHtml}
                                <div style="font-size:11px; margin-top:3px;">Match that 6-character code against the counter register or recipient's feed.</div>
                            </div>
                        `;
                    }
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
        startDrawerLiveTicker(renderUpfrontLocksAndCooldowns);
        renderRemoteStationBanner();
        scheduleRemoteQuote();
    }

    // --- 4. DRAWER C: MY FORUM ZAP LINK & RECEIVE QR (100,101 FLOOR + MARKDOWN) ---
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
        const { openFloorBig, minTapBig, minKeepOpenZapBig, minFirstZapReadyBig } = P.getPocketZapFloorBounds(stInfo);

        let floorBannerHtml = "";
        if (curBal === 0n) {
            floorBannerHtml = `
                <div id="recv-zero-hint" class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 <strong>0-Balance Pocket Floor:</strong> First incoming zap must be at least <strong>${C.formatNahInt(openFloorBig)}</strong> to open your Pocket—or <strong>${C.formatNahInt(minFirstZapReadyBig)}</strong> so you can immediately zap out without closing your Pocket:
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                        <button type="button" class="zap-mini-btn" data-recv-preset="${minFirstZapReadyBig.toString()}">⚡ REQUEST ${minFirstZapReadyBig.toLocaleString("en-US")} (ZAP-READY)</button>
                        <button type="button" class="zap-mini-btn" data-recv-preset="${openFloorBig.toString()}">REQUEST ${openFloorBig.toLocaleString("en-US")} (MIN OPEN)</button>
                        <button type="button" class="zap-mini-btn" data-recv-preset="">OPEN AMOUNT</button>
                    </div>
                </div>
            `;
        } else if (curBal < minKeepOpenZapBig) {
            const shortfall = minKeepOpenZapBig - curBal;
            const reqPreset = shortfall > minTapBig ? shortfall : minTapBig;
            floorBannerHtml = `
                <div id="recv-zero-hint" class="notice-box" style="margin:0 0 9px 0; font-size:11.5px;">
                    💡 Your Pocket holds <strong>${C.formatNahInt(curBal)}</strong> — receive at least <strong>+${C.formatNahInt(reqPreset)}</strong> more to reach the <strong>${C.formatNahInt(minKeepOpenZapBig)}</strong> keep-open zap floor:
                    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                        <button type="button" class="zap-mini-btn" data-recv-preset="${reqPreset.toString()}">⚡ REQUEST +${reqPreset.toLocaleString("en-US")} nahs</button>
                        <button type="button" class="zap-mini-btn" data-recv-preset="">OPEN AMOUNT</button>
                    </div>
                </div>
            `;
        }

        const box = openDrawerShell("receive", "📲 MY FORUM ZAP LINK &amp; RECEIVE QR", `
            ${floorBannerHtml}
            <div style="text-align:center;">
                <div class="qr-mode-toggle" role="group" aria-label="Receive QR Format">
                    <button type="button" id="btn-recv-mode-web" class="qr-mode-btn active">🌐 PHONE CAMERA QR</button>
                    <button type="button" id="btn-recv-mode-raw" class="qr-mode-btn">⚡ WALLET-ONLY QR</button>
                </div>
                <div id="recv-qr-svg-slot" class="qr-frame"></div>
            </div>
            <div class="addr-bar" style="margin-bottom:8px;">
                <div class="addr-bar-text">${P.formatAddressHighlight(acct.address)}</div>
                <button type="button" id="btn-copy-recv-addr" class="btn-cream btn-compact" style="font-size:10px;">📋 bc1p</button>
            </div>
            <input type="text" inputmode="numeric" maxlength="26" id="recv-amt-input" class="sovereign-input input-compact" placeholder="Optional exact amount in nah (leave blank for open tip)" style="margin-bottom:6px;">
            <div id="recv-amt-warn" style="display:none; font-size:11px; font-weight:700; color:#be123c; margin-bottom:6px;"></div>
            <input type="text" maxlength="60" id="recv-memo-input" class="sovereign-input input-compact" placeholder="Optional handle or note (e.g. @alice on Stacker News)" style="margin-bottom:8px;">
            <div id="recv-uri-text" class="uri-banner" style="font-size:10.5px;"></div>
            <div class="cta-grid-2">
                <button type="button" id="btn-copy-recv-link" class="btn-zap">📋 COPY #nah: ZAP LINK</button>
                <button type="button" id="btn-copy-recv-md" class="btn-dark">⚡ COPY FORUM MARKDOWN</button>
            </div>
            <div class="cta-grid-2" style="margin-top:8px;">
                <button type="button" id="btn-copy-recv-raw" class="btn-cream">📋 COPY RAW nah: URI</button>
                <button type="button" id="btn-print-recv-qr" class="btn-cream">🖨️ PRINT QR SIGN</button>
            </div>
        `);
        if (!box) return;

        let qrFormat = "web";
        let latestRawUri = "";
        let latestWebUri = "";

        const syncReceiveQr = () => {
            const amtInp = P.byId("recv-amt-input");
            const memoInp = P.byId("recv-memo-input");
            const warnEl = P.byId("recv-amt-warn");
            const rawTxt = String((amtInp && amtInp.value) || "").trim();
            const amtBig = rawTxt ? (C.parseStrictNahAmount(rawTxt) ?? 0n) : 0n;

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

            latestRawUri = C.encodeNahPaymentUri({
                recipientAddress: acct.address,
                amountNah: amtBig,
                stationUrl: stUrl,
                memo: (memoInp && memoInp.value) || ""
            });
            latestWebUri = C.encodeNahWebQrUrl(latestRawUri);

            P.renderQrModeStage({
                format: qrFormat,
                webBtn: P.byId("btn-recv-mode-web"),
                rawBtn: P.byId("btn-recv-mode-raw"),
                svgSlot: P.byId("recv-qr-svg-slot"),
                uriEl: P.byId("recv-uri-text"),
                rawNahUri: latestRawUri,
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
                syncReceiveQr();
            };
        });

        const amtInp = P.byId("recv-amt-input");
        const memoInp = P.byId("recv-memo-input");
        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                P.formatInputDigitsAsNah(amtInp);
                syncReceiveQr();
            };
        }
        if (memoInp) {
            memoInp.oninput = () => {
                P.touchActivity();
                syncReceiveQr();
            };
        }

        const webBtn = P.byId("btn-recv-mode-web");
        const rawBtn = P.byId("btn-recv-mode-raw");
        if (webBtn) webBtn.onclick = () => { P.touchActivity(); qrFormat = "web"; syncReceiveQr(); };
        if (rawBtn) rawBtn.onclick = () => { P.touchActivity(); qrFormat = "raw"; syncReceiveQr(); };

        const copyLinkBtn = P.byId("btn-copy-recv-link");
        const copyMdBtn = P.byId("btn-copy-recv-md");
        const copyRawBtn = P.byId("btn-copy-recv-raw");
        const copyAddrBtn = P.byId("btn-copy-recv-addr");
        const printBtn = P.byId("btn-print-recv-qr");

        if (copyLinkBtn) copyLinkBtn.onclick = () => { P.touchActivity(); P.copyTextWithFeedback(latestWebUri, copyLinkBtn, "✓ LINK COPIED!"); };
        if (copyMdBtn) copyMdBtn.onclick = () => { P.touchActivity(); P.copyTextWithFeedback(`[⚡ Zap me nah](${latestWebUri})`, copyMdBtn, "✓ MARKDOWN COPIED!"); };
        if (copyRawBtn) copyRawBtn.onclick = () => { P.touchActivity(); P.copyTextWithFeedback(latestRawUri, copyRawBtn, "✓ URI COPIED!"); };
        if (copyAddrBtn) copyAddrBtn.onclick = () => { P.touchActivity(); P.copyTextWithFeedback(acct.address, copyAddrBtn, "✓ COPIED!"); };
        if (printBtn) printBtn.onclick = () => { P.touchActivity(); window.print(); };

        syncReceiveQr();
    }

    // --- 5. DRAWER D: TOP UP POCKET FROM BITCOIN TIMECHAIN (FAIL-CLOSED GATE) ---
    function buildFeerateTierChipsHtml(feeratesObj, inputTargetAttr) {
        const P = pocket();
        const fr = feeratesObj || {};
        const rawTiers = [
            { lbl: "FAST", val: Number(fr.fastest_sat_vb || 0) },
            { lbl: "30 MIN", val: Number(fr.half_hour_sat_vb || 0) },
            { lbl: "1 HOUR", val: Number(fr.hour_sat_vb || 0) },
            { lbl: "ECON", val: Number(fr.minimum_sat_vb || 0) }
        ].filter((t) => Number.isFinite(t.val) && t.val > 0);
        if (!rawTiers.length) return "";
        return `
            <div style="display:flex; gap:5px; flex-wrap:wrap; margin-bottom:8px;">
                ${rawTiers.map((t) => (
                    `<button type="button" class="zap-mini-btn" ${inputTargetAttr}="${P.esc(t.val.toFixed(1))}">${P.esc(t.lbl)}: ${P.esc(t.val.toFixed(1))} sat/vB</button>`
                )).join("")}
            </div>
        `;
    }

    async function openDepositDrawer() {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct) return;
        if (activeDrawerMode === "deposit") {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("deposit"))) return;

        const stInfo = P.getPocketStationInfo();
        if (!stInfo || !P.isUnlockedFor(acct.address)) return;
        const myAddr = acct.address;

        const defaultRate = Math.max(1, Number((stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 2.0));
        const rateChipsHtml = buildFeerateTierChipsHtml(stInfo.feerates_sat_vb, "data-dep-rate");

        const box = openDrawerShell("deposit", "📥 TOP UP POCKET FROM BITCOIN TIMECHAIN", `
            <div id="dep-upfront-locks"></div>
            <div id="dep-coins-summary" class="quote-box">⏳ Verifying 3-conf coins across 2 independent Bitcoin timechain sources...</div>
            <div id="dep-presets-row" class="zap-chip-row" style="display:none;"></div>

            <div class="sub-heading" style="margin-bottom:4px;">TOP-UP AMOUNT IN WHOLE-NUMBER nah</div>
            <input type="text" inputmode="numeric" maxlength="26" id="dep-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. 250,000" style="margin-bottom:8px;">

            <div class="flex-between" style="margin-bottom:6px;">
                <span class="sub-heading" style="margin:0;">BITCOIN MINER FEE RATE (sats/vB)</span>
                <input type="number" step="0.1" min="0.2" max="500" id="dep-feerate-input" class="sovereign-input input-compact" value="${P.esc(defaultRate.toFixed(1))}" style="width:112px; text-align:right; font-family:var(--font-mono);">
            </div>
            ${rateChipsHtml}

            <div id="dep-plan-box" class="quote-box">Select or type a whole-number <strong>nah</strong> top-up amount above.</div>
            <div id="dep-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-deposit" class="btn-green" disabled>📥 SIGN &amp; BROADCAST TOP-UP</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const locksSlot = P.byId("dep-upfront-locks");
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
        const snap = P.getWalletStateSnap();
        const curPocketBal = P.getPocketBalanceBig(snap);
        const pendingDepsList = (snap && Array.isArray(snap.pending_deposits)) ? snap.pending_deposits : [];
        const pendingDepsNah = pendingDepsList.reduce(
            (acc, d) => acc + (C.parseNonNegBigInt(d && d.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n),
            0n
        );
        const maxPocketCap = P.getPolicyBound(stInfo, "max_pocket_balance_nah", 100000000000n);
        const projectedBal = curPocketBal + pendingDepsNah;
        const capRemaining = maxPocketCap > projectedBal ? (maxPocketCap - projectedBal) : 0n;

        const renderDepositLockBanner = () => {
            if (!locksSlot || mySeq !== drawerSeq) return;
            const cd = P.checkExpiredPreparedLock();
            locksSlot.innerHTML = cd.hasPreparedLock ? renderPreparedLockBannerHtml(cd, "btn-dep-cancel-prep-lock") : "";
            const cancelBtn = P.byId("btn-dep-cancel-prep-lock");
            if (cancelBtn && cd.prepWithdrawal) {
                cancelBtn.onclick = () => {
                    P.touchActivity();
                    P.cancelPreparedWithdrawal(cd.prepWithdrawal.withdrawal_id, cancelBtn);
                };
            }
        };

        const updateDepositPlanUi = () => {
            if (!planBox || !submitBtn || mySeq !== drawerSeq) return;
            renderDepositLockBanner();

            if (!coinsSnap || !coinsSnap.nah_coins.length) {
                submitBtn.disabled = true;
                return;
            }
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
            if (!amtBig) {
                submitBtn.disabled = true;
                planBox.innerHTML = `Vault carrier: <strong>330 sats</strong> (vout #1) • Credits 1-for-1 automatically after <strong>3 Bitcoin confirmations</strong>.`;
                return;
            }
            if (projectedBal === 0n && amtBig < bounds.openFloorBig) {
                submitBtn.disabled = true;
                planBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Minimum first top-up to open a 0-balance Pocket is ${C.formatNahInt(bounds.openFloorBig)} (${C.formatNahInt(bounds.minFirstZapReadyBig)} to start zapping immediately).</span>`;
                return;
            }
            if (amtBig > capRemaining) {
                submitBtn.disabled = true;
                planBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ Exceeds single-Pocket balance cap (${C.formatNahInt(maxPocketCap)} max${pendingDepsNah > 0n ? `, including ${C.formatNahInt(pendingDepsNah)} already confirming` : ""}).</span>`;
                return;
            }

            const rate = Math.max(C.MIN_RELAY_FEERATE_SAT_VB, Math.min(C.MAX_FEERATE_SAT_VB, Number((rateInp && rateInp.value) || defaultRate)));
            const plan = C.planPocketDepositTx({
                userAddress: myAddr,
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
            const highFeeWarn = Number(plan.feeSats) >= P.HIGH_MINER_FEE_WARN_SATS
                ? `<div style="color:#b45309; margin-top:4px;">⚠️ High Bitcoin network fee (${Number(plan.feeSats).toLocaleString("en-US")} sats) — double-check your sat/vB rate.</div>`
                : "";

            planBox.innerHTML = `
                <div class="quote-row"><span>Top-Up to Station Vault (vout #1):</span><strong>${C.formatNahInt(plan.wantNah)}</strong></div>
                <div class="quote-row"><span>L1 nah Change to Your bc1p:</span><strong>${C.formatNahInt(plan.changeNah)}</strong></div>
                <div class="quote-row"><span>Inputs Bundled:</span><strong>${plan.pickedNah.length} nah + ${plan.pickedFee.length} fee coin${plan.pickedFee.length === 1 ? "" : "s"}</strong></div>
                <div class="quote-row quote-row-total"><span>Bitcoin Miner Fee (${plan.vsize} vB):</span><strong style="color:#0b4594;">${Number(plan.feeSats).toLocaleString("en-US")} sats</strong></div>
                ${highFeeWarn}
            `;
        };

        box.querySelectorAll("button[data-dep-rate]").forEach((btn) => {
            btn.onclick = () => {
                P.touchActivity();
                if (!rateInp) return;
                rateInp.value = btn.getAttribute("data-dep-rate") || defaultRate.toFixed(1);
                updateDepositPlanUi();
            };
        });

        startDrawerLiveTicker(renderDepositLockBanner);

        try {
            coinsSnap = await P.fetchPocketL1Coins(true);
            if (mySeq !== drawerSeq || !P.isUnlockedFor(myAddr)) return;

            const sortedNah = (coinsSnap.nah_coins || []).slice().sort((a, b) => C.cmpBigDesc(a.nah, b.nah));
            const topBatch = sortedNah.slice(0, C.MAX_DEPOSIT_PACKETS_PER_TX);
            maxPackagedNah = topBatch.reduce((acc, c) => acc + c.nah, 0n);
            const totalL1Nah = sortedNah.reduce((acc, c) => acc + c.nah, 0n);
            const totalFeeSats = (coinsSnap.deposit_btc_fee_coins || []).reduce((acc, c) => acc + c.sats, 0n);
            const unconfSats = (coinsSnap.confirming_coins || []).reduce((acc, c) => acc + (c.sats || 0n), 0n);

            const extraNotices = [];
            if (coinsSnap.incoming_confirming_nah > 0n) {
                extraNotices.push(`<div style="color:#b45309; margin-top:4px;">⏳ <strong>${C.formatNahInt(coinsSnap.incoming_confirming_nah)}</strong> incoming on Bitcoin (waiting for 3 confirmations).</div>`);
            }
            if (unconfSats > 0n && totalFeeSats === 0n) {
                extraNotices.push(`<div style="color:#b45309; margin-top:4px;">⏳ <strong>${unconfSats.toLocaleString("en-US")} sats</strong> confirming on Bitcoin (3 confirmations required before spending).</div>`);
            }
            if (coinsSnap.locked_nah_coins_count > 0) {
                extraNotices.push(`<div style="color:#b45309; margin-top:4px;">🔒 ${coinsSnap.locked_nah_coins_count} L1 nah coin(s) (${C.formatNahInt(coinsSnap.locked_nah_total)}) are currently in a pending deposit/lock.</div>`);
            }
            if (coinsSnap.locked_btc_fee_coins_count > 0) {
                extraNotices.push(`<div style="color:#b45309; margin-top:4px;">🔒 ${coinsSnap.locked_btc_fee_coins_count} fee coin(s) (${coinsSnap.locked_btc_fee_sats.toLocaleString("en-US")} sats) reserved by an active withdrawal lock.</div>`);
            }
            if (sortedNah.length > C.MAX_DEPOSIT_PACKETS_PER_TX) {
                extraNotices.push(`<div style="color:#0b4594; margin-top:4px;">📦 Bundling top ${C.MAX_DEPOSIT_PACKETS_PER_TX} largest nah coins per tx (${C.formatNahInt(maxPackagedNah)} max in 1 top-up) to stay within standard Runestone size limits.</div>`);
            }

            if (sumEl) {
                if (totalL1Nah === 0n) {
                    sumEl.innerHTML = `
                        <div class="quote-row"><span>Synced Timechain Block:</span><strong>#${P.esc(coinsSnap.synced_tip || "—")}</strong></div>
                        <div class="quote-row"><span>3-Conf L1 nah on Your bc1p:</span><strong>0 nahs</strong></div>
                        <div class="quote-row"><span>3-Conf Plain Fee Coins:</span><strong>${totalFeeSats.toLocaleString("en-US")} sats</strong></div>
                        ${extraNotices.join("")}
                        <div style="margin-top:6px;">💎 Send <strong>nah</strong> (tx #1) + at least <strong>2,000 plain sats</strong> (tx #2) to your <span class="inline-code">bc1p</span> address above, or get <strong>nah</strong> on ${P.buildAcquireNahLinksHtml()}.</div>
                    `;
                } else {
                    const capMax = maxPackagedNah < capRemaining ? maxPackagedNah : capRemaining;
                    sumEl.innerHTML = `
                        <div class="quote-row"><span>3-Conf L1 nah (${sortedNah.length} coin${sortedNah.length === 1 ? "" : "s"} • Block #${P.esc(coinsSnap.synced_tip)}):</span><strong>${C.formatNahInt(totalL1Nah)}</strong></div>
                        <div class="quote-row"><span>3-Conf Plain Bitcoin Fee Sats:</span><strong>${totalFeeSats.toLocaleString("en-US")} sats</strong></div>
                        ${extraNotices.join("")}
                    `;

                    if (presetsEl && capMax > 0n) {
                        const starter = bounds.minFirstZapReadyBig;
                        const chips = [];
                        if (capMax >= starter) chips.push({ lbl: `⚡ ${starter.toLocaleString("en-US")}`, val: starter });
                        if (capMax >= starter * 10n) chips.push({ lbl: `${(starter * 10n).toLocaleString("en-US")}`, val: starter * 10n });
                        const half = capMax / 2n;
                        if (half >= bounds.openFloorBig && !chips.some((c) => c.val === half)) chips.push({ lbl: "50%", val: half });
                        if (!chips.some((c) => c.val === capMax)) chips.push({ lbl: "MAX", val: capMax });

                        presetsEl.style.display = "grid";
                        presetsEl.innerHTML = chips.slice(0, 4).map((c) => (
                            `<button type="button" class="zap-chip" data-dep-preset="${c.val.toString()}">${P.esc(c.lbl)}</button>`
                        )).join("");
                        presetsEl.querySelectorAll("button[data-dep-preset]").forEach((btn) => {
                            btn.onclick = () => {
                                P.touchActivity();
                                if (!amtInp) return;
                                if (resSlot) resSlot.innerHTML = "";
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
                sumEl.innerHTML = `<span style="color:#be123c; font-weight:700;">❌ ${P.esc((err && err.message) || "Dual-source Bitcoin timechain check failed — retry shortly.")}</span>`;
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
                if (!coinsSnap || !P.isUnlockedFor(myAddr) || !(await P.ensurePocketStationReady("deposit"))) return;
                const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "");
                if (!amtBig) return;

                const rate = Math.max(C.MIN_RELAY_FEERATE_SAT_VB, Math.min(C.MAX_FEERATE_SAT_VB, Number((rateInp && rateInp.value) || defaultRate)));
                const prePlan = C.planPocketDepositTx({
                    userAddress: myAddr,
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
                    if (!confirm(`High Bitcoin miner fee warning: ${Number(prePlan.feeSats).toLocaleString("en-US")} sats (${prePlan.vsize} vB). Broadcast top-up?`)) {
                        return;
                    }
                }

                await P.withPocketActionBusy(() => P.withButtonBusy(submitBtn, "⛓️ SIGNING & BROADCASTING...", async () => {
                    try {
                        if (resSlot) resSlot.innerHTML = "";
                        const signedTx = await C.buildSignedPocketDepositTx({
                            userAddress: myAddr,
                            vaultAddress: stInfo.vault_address,
                            amountNah: amtBig,
                            nahCoins: coinsSnap.nah_coins,
                            btcFeeCoins: coinsSnap.deposit_btc_fee_coins,
                            feerateSatVb: rate
                        });

                        await P.postSignedPocketAction({
                            path: "/station/v1/pocket/deposit",
                            action: "deposit",
                            parts: [myAddr, signedTx.txid, String(signedTx.vout), signedTx.amountNahStr],
                            payload: {
                                sender_address: myAddr,
                                txid: signedTx.txid,
                                vout: signedTx.vout,
                                amount_nah: signedTx.amountNah,
                                raw_hex: signedTx.rawHex
                            },
                            stationUrl: P.getActivePocketStationUrl(),
                            stationPubkeyHex: stInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });

                        C.markSessionOutpointsSpent(signedTx.spentOutpoints);
                        coinsSnap.nah_coins = coinsSnap.nah_coins.filter((c) => !C.isSessionOutpointSpent(c.outpoint));
                        coinsSnap.deposit_btc_fee_coins = coinsSnap.deposit_btc_fee_coins.filter((c) => !C.isSessionOutpointSpent(c.outpoint));

                        if (amtInp) amtInp.value = "";
                        submitBtn.disabled = true;
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = `
                                <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                    ✓ <strong>Top-Up Broadcast (+${C.formatNahInt(signedTx.amountNahBig)})!</strong>
                                    <a href="https://mempool.space/tx/${P.esc(signedTx.txid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>
                                    <div style="font-size:11px; margin-top:3px;">Credits automatically to your Pocket after 3 Bitcoin confirmations.</div>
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

    // --- 6. DRAWER E: WITHDRAW TO BITCOIN TIMECHAIN (UPFRONT LOCK/COOLDOWN BANNERS) ---
    async function openWithdrawDrawer(prefill = {}) {
        const C = core();
        const P = pocket();
        P.touchActivity();
        const acct = P.getUnlockedAccount();
        if (!acct) return;
        const hasPrefillTarget = Boolean(prefill && (prefill.recipientAddress || prefill.amountNahBig || prefill.fromQr));
        if (activeDrawerMode === "withdraw" && !hasPrefillTarget) {
            closePocketDrawer();
            return;
        }
        if (!(await P.ensurePocketStationReady("withdraw"))) return;

        const stInfo = P.getPocketStationInfo();
        if (!stInfo || !P.isUnlockedFor(acct.address)) return;
        const myAddr = acct.address;

        const sponsoredReady = P.isSponsoredWithdrawReadyOnStation(stInfo);
        let feeMode = "sats"; // Strict default to user-funded sats when 0-sat exits are paused or off

        const box = openDrawerShell("withdraw", "📤 WITHDRAW TO BITCOIN TIMECHAIN (bc1p)", `
            <div style="text-align:center; margin-bottom:8px;">
                <div class="qr-mode-toggle" role="group" aria-label="Withdrawal Fee Mode">
                    <button type="button" id="btn-wd-mode-sats" class="qr-mode-btn active">⛓️ PAY FEE IN sats</button>
                    <button type="button" id="btn-wd-mode-nah" class="qr-mode-btn"${sponsoredReady ? "" : ' title="0-sat nah-paid withdrawals are currently paused or disabled on this Station"'}>⚡ PAY FEE IN nah</button>
                </div>
            </div>

            <div id="wd-upfront-banners"></div>

            <div class="sub-heading" style="margin-bottom:4px;">DESTINATION TAPROOT (bc1p) WALLET</div>
            <div style="display:flex; gap:6px; margin-bottom:6px;">
                <input type="text" id="wd-recip-input" class="sovereign-input input-compact" value="${P.esc(prefill.recipientAddress || myAddr)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" style="flex:1;">
                <button type="button" id="btn-wd-self-addr" class="btn-cream btn-auto" style="padding:0 9px; font-size:10px;" title="Set destination to your own unlocked bc1p wallet">MY bc1p</button>
            </div>
            <div id="wd-recip-checksum" class="checksum-box"></div>

            <div class="sub-heading" style="margin-bottom:4px;">AMOUNT TO WITHDRAW IN WHOLE-NUMBER nah</div>
            <div style="display:flex; gap:6px; margin-bottom:9px;">
                <input type="text" inputmode="numeric" maxlength="26" id="wd-amt-input" class="sovereign-input mono-input-lg" placeholder="e.g. 250,000" style="flex:1;">
                <button type="button" id="btn-wd-max-open" class="btn-cream btn-auto" style="padding:0 9px; font-size:10px;" title="Withdraw max while keeping Pocket open">MAX</button>
                <button type="button" id="btn-wd-sweep-all" class="btn-cream btn-auto" style="padding:0 10px; font-size:10px;" title="Sweep entire Pocket balance to Bitcoin L1">ALL</button>
            </div>

            <div id="wd-quote-box" class="quote-box">⏳ Checking Bitcoin timechain fee quote &amp; your plain <span class="inline-code">sats</span> fee coins...</div>
            <div id="wd-result-slot" style="margin-bottom:8px;"></div>
            <button type="button" id="btn-submit-withdraw" class="btn-orange">📤 WITHDRAW TO BITCOIN</button>
        `);
        if (!box) return;

        const mySeq = drawerSeq;
        const modeSatsBtn = P.byId("btn-wd-mode-sats");
        const modeNahBtn = P.byId("btn-wd-mode-nah");
        const bannersSlot = P.byId("wd-upfront-banners");
        const recipInp = P.byId("wd-recip-input");
        const selfAddrBtn = P.byId("btn-wd-self-addr");
        const chkBox = P.byId("wd-recip-checksum");
        const amtInp = P.byId("wd-amt-input");
        const maxOpenBtn = P.byId("btn-wd-max-open");
        const sweepBtn = P.byId("btn-wd-sweep-all");
        const quoteBox = P.byId("wd-quote-box");
        const resSlot = P.byId("wd-result-slot");
        const submitBtn = P.byId("btn-submit-withdraw");

        if (prefill.amountNahBig && prefill.amountNahBig > 0n && amtInp) {
            amtInp.value = prefill.amountNahBig.toString();
            P.formatInputDigitsAsNah(amtInp);
        }

        const baseFloorBig = P.getPolicyBound(stInfo, "min_pocket_balance_nah", 100000n);
        const minWithdrawBig = P.getPolicyBound(stInfo, "min_l1_withdraw_nah", 100000n);
        const defaultExitFeeSats = Math.max(0, Math.floor(Number((stInfo.fee_schedule && stInfo.fee_schedule.l1_exit_fee_sats) ?? 330)));
        const defaultRate = Math.max(1, Number((stInfo.feerates_sat_vb && stInfo.feerates_sat_vb.half_hour_sat_vb) || 2.0));

        let l1CoinsSnap = null;
        let l1CoinsErr = "";
        let latestWdQuote = null;
        let wdQuoteSeq = 0;
        let displayedUserPaidSats = 0;
        let displayedSponsoredFeeBig = 0n;

        const renderUpfrontWithdrawBanners = () => {
            if (!bannersSlot || mySeq !== drawerSeq) return;
            const cd = P.checkExpiredPreparedLock();
            const banners = [];

            if (cd.hasPreparedLock) {
                banners.push(renderPreparedLockBannerHtml(cd, "btn-wd-cancel-prep-lock"));
            }
            if (cd.hasBroadcastingWd && cd.broadcastingWithdrawal) {
                const bTx = String(cd.broadcastingWithdrawal.txid || "").trim().toLowerCase();
                banners.push(`
                    <div class="notice-box" style="margin:0 0 8px 0; font-size:11.5px;">
                        ⛓️ <strong>Withdrawal Actively Broadcasting (-${C.formatNahInt(cd.broadcastingWithdrawal.amount_nah)}):</strong>
                        Waiting for Bitcoin network propagation before starting another withdrawal.
                        ${bTx ? `<a href="https://mempool.space/tx/${P.esc(bTx)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; margin-left:4px;">View Tx ↗</a>` : ""}
                    </div>
                `);
            } else if (cd.hasInflightStandardWd && cd.inflightWithdrawal) {
                const iTx = String(cd.inflightWithdrawal.txid || "").trim().toLowerCase();
                banners.push(`
                    <div class="notice-box" style="margin:0 0 8px 0; font-size:11.5px;">
                        ⏳ <strong>Previous Withdrawal Confirming (-${C.formatNahInt(cd.inflightWithdrawal.amount_nah)}):</strong>
                        Tracking 3-block Bitcoin finality.
                        ${iTx ? `<a href="https://mempool.space/tx/${P.esc(iTx)}" target="_blank" rel="noopener noreferrer" style="color:#0b4594; font-weight:700; margin-left:4px;">Mempool ↗</a>` : ""}
                    </div>
                `);
            }
            if (cd.withdrawCdSec > 0) {
                banners.push(`
                    <div class="notice-box" style="margin:0 0 8px 0; font-size:11.5px;">
                        ⏳ <strong>Withdrawal Cooldown Active:</strong> Wait <strong>${cd.withdrawCdSec}s</strong> before submitting your next Bitcoin timechain exit.
                    </div>
                `);
            }
            if (feeMode === "sats" && l1CoinsSnap && l1CoinsSnap.cloud_unverified_fee_coins_count > 0) {
                banners.push(`
                    <div class="notice-box" style="margin:0 0 8px 0; font-size:11.5px;">
                        🛡️ <strong>Rune-Safety Filter (${l1CoinsSnap.cloud_unverified_fee_coins_count} vout #0 coin • ${l1CoinsSnap.cloud_unverified_fee_sats.toLocaleString("en-US")} sats skipped):</strong>
                        This Cloud/Hybrid Station skips <span class="inline-code">vout 0</span> coins from Runestone transactions so unindexed Runes can never be burned as fee sats. Send plain <span class="inline-code">sats</span> in a plain BTC transaction if you need a fresh fee coin.
                    </div>
                `);
            }

            bannersSlot.innerHTML = banners.join("");
            const cancelBtn = P.byId("btn-wd-cancel-prep-lock");
            if (cancelBtn && cd.prepWithdrawal) {
                cancelBtn.onclick = () => {
                    P.touchActivity();
                    P.cancelPreparedWithdrawal(cd.prepWithdrawal.withdrawal_id, cancelBtn);
                };
            }

            if (submitBtn && !P.isPocketActionBusy()) {
                const blockedByMode = feeMode === "nah" && !(latestWdQuote ? Boolean(latestWdQuote.sponsored_available) : sponsoredReady);
                submitBtn.disabled = Boolean(cd.hasPreparedLock || cd.hasBroadcastingWd || cd.withdrawCdSec > 0 || blockedByMode);
            }
        };

        const renderWithdrawQuoteView = () => {
            if (!quoteBox || mySeq !== drawerSeq) return;
            renderUpfrontWithdrawBanners();

            const rawRecip = String((recipInp && recipInp.value) || "").trim();
            const parsed = C.tryParseNahInput(rawRecip, P.getActivePocketStationUrl(), false);
            const cleanRecip = (parsed.isUri && parsed.decoded) ? parsed.decoded.recipient_address : (parsed.address || rawRecip.toLowerCase());
            if (parsed.isUri && parsed.decoded && recipInp) recipInp.value = cleanRecip;

            syncLiveAddressChecksum(chkBox, cleanRecip, stInfo, myAddr, true);

            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "") ?? 0n;
            const qData = latestWdQuote;
            const curBal = qData ? P.resolveQuotedPocketBalance(qData) : P.getPocketBalanceBig();

            if (feeMode === "nah") {
                const spAvail = qData ? Boolean(qData.sponsored_available) : sponsoredReady;
                if (!spAvail) {
                    const why = (qData && (qData.sponsored_reason || qData.sponsored_note)) ||
                        "0-sat nah-paid withdrawals are disabled or paused on this Station — use ⛓️ PAY FEE IN sats above.";
                    quoteBox.innerHTML = `<span style="color:#be123c; font-weight:700;">⚠️ ${P.esc(why)}</span>`;
                    return;
                }
                const spFeeBig = C.parseNonNegBigInt(qData && qData.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                displayedSponsoredFeeBig = spFeeBig;
                if (amtBig === 0n) {
                    quoteBox.innerHTML = `Enter at least <strong>${C.formatNahInt(minWithdrawBig)}</strong> to quote a 0-sat sponsored Bitcoin withdrawal.`;
                    return;
                }
                const minWarn = amtBig < minWithdrawBig
                    ? `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum sponsored Bitcoin withdrawal is <strong>${C.formatNahInt(minWithdrawBig)}</strong>.</div>`
                    : "";
                const feas = P.checkPocketDebitFeasibility(curBal, amtBig + spFeeBig, stInfo, "withdrawal + nah fee");
                quoteBox.innerHTML = `
                    <div class="quote-row"><span>On-Chain nah Delivered (vout #1):</span><strong>${C.formatNahInt(amtBig)}</strong></div>
                    <div class="quote-row"><span>Sponsored Bitcoin Fee (in nah):</span><strong>${C.formatNahInt(spFeeBig)}</strong></div>
                    <div class="quote-row quote-row-total"><span>Total Pocket Debit:</span><strong style="color:#0b4594;">${C.formatNahInt(amtBig + spFeeBig)}</strong></div>
                    ${minWarn}${feas.balWarnHtml}${feas.floorWarnHtml}
                `;
                return;
            }

            // Standard user-funded sats fee-coin ceremony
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
                    sponsoredAvailable: qData ? Boolean(qData.sponsored_available) : sponsoredReady
                })
                : null;

            if (pick && pick.ok) displayedUserPaidSats = pick.userPaidFeeSats;

            const isSubFloorSelfSweep = amtBig > 0n && amtBig < minWithdrawBig && amtBig === curBal && cleanRecip === myAddr;
            const minWarn = (amtBig > 0n && amtBig < minWithdrawBig && !isSubFloorSelfSweep)
                ? `<div style="color:#be123c; margin-top:4px;">⚠️ Minimum Bitcoin withdrawal is <strong>${C.formatNahInt(minWithdrawBig)}</strong> (full-Pocket sweeps below that minimum are allowed when withdrawing <strong>ALL</strong> to your own <span class="inline-code">bc1p</span> wallet).</div>`
                : "";
            const feas = amtBig > 0n
                ? P.checkPocketDebitFeasibility(curBal, amtBig, stInfo, "withdrawal")
                : { balWarnHtml: "", floorWarnHtml: "" };

            let coinStatusHtml = "";
            if (l1CoinsErr) {
                coinStatusHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ ${P.esc(l1CoinsErr)}</div>`;
            } else if (!l1CoinsSnap) {
                coinStatusHtml = `<div style="color:#0b4594; margin-top:4px;">⏳ Checking 3-conf plain Bitcoin fee coins on your <span class="inline-code">bc1p</span> address...</div>`;
            } else if (!pick.ok) {
                coinStatusHtml = `<div style="color:#be123c; margin-top:4px;">⚠️ ${P.esc(pick.reason)}</div>`;
            }

            const shownMinerSats = (pick && pick.ok) ? pick.userPaidFeeSats : recMiner;
            const foldTag = (pick && pick.ok && pick.userPaidFeeSats > recMiner && pick.selected.length === 1)
                ? ` <span style="font-size:10.5px; color:#64748b;">(folds sub-600 dust)</span>`
                : "";
            const totalUserSatsOut = shownMinerSats + stFeeSats + Number(C.EXTERNAL_CARRIER_SATS);

            quoteBox.innerHTML = `
                <div class="quote-row"><span>On-Chain nah Delivered (vout #1):</span><strong>${amtBig > 0n ? C.formatNahInt(amtBig) : "—"}</strong></div>
                <div class="quote-row"><span>Bitcoin Miner Fee (~${rate.toFixed(1)} sat/vB):</span><strong>${shownMinerSats.toLocaleString("en-US")} sats${foldTag}</strong></div>
                <div class="quote-row"><span>Station Exit Fee + 546-sat Carrier:</span><strong>${stFeeSats.toLocaleString("en-US")} + 546 sats</strong></div>
                <div class="quote-row quote-row-total"><span>Total Sats From Your Fee Coin:</span><strong style="color:#0b4594;">${totalUserSatsOut.toLocaleString("en-US")} sats</strong></div>
                ${minWarn}${feas.balWarnHtml}${feas.floorWarnHtml}${coinStatusHtml}
            `;
        };

        const scheduleWithdrawQuote = () => {
            clearQuoteDebounce();
            renderWithdrawQuoteView();
            const cleanRecip = String((recipInp && recipInp.value) || "").trim().toLowerCase() || myAddr;
            const amtBig = C.parseStrictNahAmount((amtInp && amtInp.value) || "") ?? minWithdrawBig;
            if (C.explainInvalidRecipientAddress(cleanRecip, stInfo)) return;

            const myQSeq = ++wdQuoteSeq;
            quoteDebounceTimer = setTimeout(async () => {
                try {
                    const q = await P.postStationJson(P.getActivePocketStationUrl(), "/station/v1/pocket/quote", {
                        sender_address: myAddr,
                        recipient_address: cleanRecip,
                        amount_nah: C.toJsonSafeInt(amtBig)
                    }, 7500);
                    if (mySeq !== drawerSeq || myQSeq !== wdQuoteSeq || !P.isUnlockedFor(myAddr)) return;
                    latestWdQuote = q;
                    renderWithdrawQuoteView();
                } catch (e) {}
            }, 200);
        };

        startDrawerLiveTicker(renderUpfrontWithdrawBanners);

        P.fetchPocketL1Coins(false).then((snap) => {
            if (mySeq !== drawerSeq || !P.isUnlockedFor(myAddr)) return;
            l1CoinsSnap = snap;
            l1CoinsErr = "";
            renderWithdrawQuoteView();
        }).catch((err) => {
            if (mySeq !== drawerSeq) return;
            l1CoinsErr = (err && err.message) || "Could not verify plain Bitcoin fee coins.";
            renderWithdrawQuoteView();
        });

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
                scheduleWithdrawQuote();
            };
        }
        if (selfAddrBtn) {
            selfAddrBtn.onclick = () => {
                P.touchActivity();
                if (!recipInp) return;
                recipInp.value = myAddr;
                scheduleWithdrawQuote();
            };
        }
        if (maxOpenBtn) {
            maxOpenBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const curBal = P.getPocketBalanceBig();
                const feeReserve = feeMode === "nah" ? displayedSponsoredFeeBig : 0n;
                const maxKeep = curBal > (baseFloorBig + feeReserve) ? (curBal - baseFloorBig - feeReserve) : 0n;
                if (maxKeep < minWithdrawBig) {
                    if (resSlot) {
                        resSlot.innerHTML = P.renderErrorNoticeHtml(
                            `Pocket holds ${C.formatNahInt(curBal)} — need at least ${C.formatNahInt(baseFloorBig + minWithdrawBig + feeReserve)} to withdraw ${C.formatNahInt(minWithdrawBig)} while keeping your Pocket open (or tap ALL to sweep full Pocket).`
                        );
                    }
                    return;
                }
                if (resSlot) resSlot.innerHTML = "";
                amtInp.value = maxKeep.toString();
                P.formatInputDigitsAsNah(amtInp);
                scheduleWithdrawQuote();
            };
        }
        if (sweepBtn) {
            sweepBtn.onclick = () => {
                P.touchActivity();
                if (!amtInp) return;
                const curBal = P.getPocketBalanceBig();
                if (curBal <= 0n) return;
                if (resSlot) resSlot.innerHTML = "";
                if (feeMode === "nah" && displayedSponsoredFeeBig > 0n && curBal > displayedSponsoredFeeBig) {
                    amtInp.value = (curBal - displayedSponsoredFeeBig).toString();
                } else {
                    amtInp.value = curBal.toString();
                }
                P.formatInputDigitsAsNah(amtInp);
                scheduleWithdrawQuote();
            };
        }

        if (recipInp) recipInp.oninput = () => { P.touchActivity(); if (resSlot) resSlot.innerHTML = ""; scheduleWithdrawQuote(); };
        if (amtInp) {
            amtInp.oninput = () => {
                P.touchActivity();
                if (resSlot) resSlot.innerHTML = "";
                P.formatInputDigitsAsNah(amtInp);
                scheduleWithdrawQuote();
            };
        }

        if (submitBtn) {
            submitBtn.onclick = async () => {
                P.touchActivity();
                if (!P.isUnlockedFor(myAddr) || !(await P.ensurePocketStationReady("withdraw"))) return;

                const cd = P.checkExpiredPreparedLock();
                if (cd.hasPreparedLock) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml("Cancel or finish your active Prepared Withdrawal lock above first.");
                    return;
                }
                if (cd.hasBroadcastingWd) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml("A withdrawal is currently broadcasting — wait a few seconds and sync.");
                    return;
                }
                if (cd.withdrawCdSec > 0) {
                    if (resSlot) resSlot.innerHTML = P.renderErrorNoticeHtml(`Withdrawal cooldown active — wait ${cd.withdrawCdSec}s.`);
                    return;
                }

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
                            sender_address: myAddr,
                            recipient_address: cleanRecip,
                            amount_nah: C.toJsonSafeInt(amtBig)
                        }, 8500);
                        if (!P.isUnlockedFor(myAddr)) return;
                        latestWdQuote = freshQuote;
                        const curBal = P.resolveQuotedPocketBalance(freshQuote);

                        if (feeMode === "nah") {
                            if (!freshQuote || !freshQuote.sponsored_available) {
                                throw new Error((freshQuote && freshQuote.sponsored_reason) || "0-sat nah-paid exits are paused on this Station — switch to ⛓️ PAY FEE IN sats.");
                            }
                            if (amtBig < minWithdrawBig) {
                                throw new Error(`Minimum sponsored Bitcoin withdrawal is ${C.formatNahInt(minWithdrawBig)}.`);
                            }
                            const spFeeBig = C.parseNonNegBigInt(freshQuote.sponsored_fee_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                            const feas = P.checkPocketDebitFeasibility(curBal, amtBig + spFeeBig, stInfo, "withdrawal + nah fee");
                            if (!feas.enough) throw new Error(`Insufficient Pocket balance (${C.formatNahInt(curBal)} available).`);
                            if (!feas.floorOk) throw new Error(`Remaining balance cannot sit between 1 and ${C.formatNahInt(feas.minFloorBig - 1n)} — keep ${C.formatNahInt(feas.minFloorBig)} or tap ALL.`);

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
                                parts: [myAddr, cleanRecip, amtBig.toString(), spFeeBig.toString()],
                                payload: {
                                    sender_address: myAddr,
                                    recipient_address: cleanRecip,
                                    amount_nah: C.toJsonSafeInt(amtBig),
                                    max_fee_nah: C.toJsonSafeInt(spFeeBig)
                                },
                                stationUrl: P.getActivePocketStationUrl(),
                                stationPubkeyHex: stInfo.station_pubkey_hex,
                                expectedAddress: myAddr
                            });

                            const txid = String((spResp && spResp.txid) || "").trim().toLowerCase();
                            if (amtInp) amtInp.value = "";
                            if (resSlot && mySeq === drawerSeq) {
                                resSlot.innerHTML = `
                                    <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                        ✓ <strong>Sponsored Bitcoin Withdrawal Broadcast (${C.formatNahInt(amtBig)})!</strong>
                                        ${txid ? `<a href="https://mempool.space/tx/${P.esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>` : ""}
                                    </div>
                                `;
                            }
                            await P.refreshPocketState(false);
                            return;
                        }

                        // Standard 2-step non-custodial fee-coin withdrawal ceremony
                        const isSubFloorSelf = amtBig < minWithdrawBig && amtBig === curBal && cleanRecip === myAddr;
                        if (amtBig < minWithdrawBig && !isSubFloorSelf) {
                            throw new Error(`Minimum Bitcoin withdrawal is ${C.formatNahInt(minWithdrawBig)} (or tap ALL to sweep your entire Pocket to your own bc1p address).`);
                        }
                        const feas = P.checkPocketDebitFeasibility(curBal, amtBig, stInfo, "withdrawal");
                        if (!feas.enough) throw new Error(`Insufficient Pocket balance (${C.formatNahInt(curBal)} available).`);
                        if (!feas.floorOk) throw new Error(`Remaining balance cannot sit between 1 and ${C.formatNahInt(feas.minFloorBig - 1n)} — keep ${C.formatNahInt(feas.minFloorBig)} or tap ALL.`);

                        l1CoinsSnap = await P.fetchPocketL1Coins(false);
                        if (!P.isUnlockedFor(myAddr)) return;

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
                            const lead = feeJumped
                                ? `Bitcoin network miner fee updated to ${freshPick.userPaidFeeSats.toLocaleString("en-US")} sats`
                                : `High Bitcoin miner fee warning: ${freshPick.userPaidFeeSats.toLocaleString("en-US")} sats`;
                            if (!confirm(`${lead} (+ ${stFeeSats.toLocaleString("en-US")} sats Station exit reserve + 546-sat carrier). Sign and broadcast withdrawal?`)) {
                                displayedUserPaidSats = freshPick.userPaidFeeSats;
                                renderWithdrawQuoteView();
                                return;
                            }
                        }

                        const outpointsList = freshPick.selected.map((c) => c.outpoint);
                        const prepResp = await P.postSignedPocketAction({
                            path: "/station/v1/pocket/withdraw/prepare",
                            action: "withdraw_prepare",
                            parts: [myAddr, cleanRecip, amtBig.toString(), String(freshPick.feeSats), outpointsList.join(",")],
                            payload: {
                                sender_address: myAddr,
                                recipient_address: cleanRecip,
                                amount_nah: C.toJsonSafeInt(amtBig),
                                fee_sats: freshPick.feeSats,
                                user_sat_outpoints: outpointsList
                            },
                            stationUrl: P.getActivePocketStationUrl(),
                            stationPubkeyHex: stInfo.station_pubkey_hex,
                            expectedAddress: myAddr
                        });
                        preparedWidToCancel = String((prepResp && prepResp.withdrawal_id) || "").trim().toLowerCase();

                        const signed = await C.verifyAndSignPreparedWithdrawal({
                            prepResp,
                            userAddress: myAddr,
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
                            expectedAddress: myAddr
                        });
                        preparedWidToCancel = "";

                        C.markSessionOutpointsSpent(signed.spent_user_outpoints);
                        l1CoinsSnap.btc_fee_coins = l1CoinsSnap.btc_fee_coins.filter((c) => !C.isSessionOutpointSpent(c.outpoint));

                        const finalTxid = String((compResp && compResp.txid) || signed.txid).trim().toLowerCase();
                        if (amtInp) amtInp.value = "";
                        if (resSlot && mySeq === drawerSeq) {
                            resSlot.innerHTML = `
                                <div class="notice-box" style="margin:0; background:#ecfdf5; border-color:#10b981; color:#065f46;">
                                    ✓ <strong>Bitcoin Withdrawal Broadcast (${C.formatNahInt(amtBig)})!</strong>
                                    <a href="https://mempool.space/tx/${P.esc(finalTxid)}" target="_blank" rel="noopener noreferrer" style="color:#065f46; font-weight:700; text-decoration:underline; margin-left:4px;">View on Mempool ↗</a>
                                    <div style="font-size:11px; margin-top:3px;">Output #1 Runestone &amp; BTC change verified locally in your browser before signing.</div>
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

        scheduleWithdrawQuote();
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
            if (document.hidden) {
                pauseActiveCameraIfOpen();
            }
        });
    }

    const drawersApi = {
        initDrawersEvents,
        getActiveDrawerMode,
        pauseActiveCameraIfOpen,
        closePocketDrawer,
        openScanDrawer,
        openSendDrawer,
        openReceiveDrawer,
        openDepositDrawer,
        openWithdrawDrawer,
        routeDecodedPaymentUri
    };

    Object.freeze(drawersApi);
    window.NahPayDrawers = drawersApi;
})();
