// ============================================================================
// NAH-PAY-APP.JS (v4.2): LAYER 3B — ROUTER, KEYLESS MERCHANT POS & BOOTLOADER
// Design Philosophy: Pure Whole-Number nah • 0 Keys on POS Tablet • 1-Way DAG
// Sections:
//   1. Module Bridges, Constants & Seamless nah-pay-drawers.js Auto-Loader
//   2. Top-Level 4-Tab Router, Shoulder-Surf Hygiene & Screen WakeLock
//   3. Pure WebAudio POS Register Chime (Zero External Audio Files)
//   4. Tab 4: Keyless Merchant & Community POS (0-Conf -> 1-Conf Upgrade)
//   5. Deep-Link Peek (#nah:), Strict-CSP Event Delegation & App Bootloader
// Load Order: keys (1A) -> core (1B) -> pocket (2) -> drawers (3A) -> app (3B)
// ============================================================================

(function () {
    "use strict";

    // --- 1. MODULE BRIDGES, CONSTANTS & SEAMLESS DRAWERS AUTO-LOADER ---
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

    function drawers() {
        if (!window.NahPayDrawers) {
            throw new Error("Pocket drawers module (nah-pay-drawers.js) has not finished loading — refresh the page.");
        }
        return window.NahPayDrawers;
    }

    const POS_CHIME_STORAGE_KEY = "nah_pay_pos_chime_v1";
    const POS_TAP_POLL_MS = 2300;
    const POS_L1_POLL_INTERVAL_MS = 8500;
    const POS_MAX_L1_HITS_PER_CYCLE = 4;
    const POCKET_BG_TICK_MS = 6000;
    const POCKET_BG_SYNC_INTERVAL_MS = 20000;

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
        "zap": "tab-zaps",
        "tab-zaps": "tab-zaps",
        "pocket": "tab-pocket",
        "wallet": "tab-pocket",
        "tab-pocket": "tab-pocket",
        "merchant": "tab-merchant",
        "pos": "tab-merchant",
        "register": "tab-merchant",
        "tab-merchant": "tab-merchant"
    });

    let activeTabId = "tab-intro";
    let suppressNextHashChange = false;
    let lastGestureKeepAliveMs = 0;
    let drawersLoaderPromise = null;

    // Keyless Merchant POS runtime state (0 wallet keys ever touch Tab 4)
    let activePosStationUrl = "";
    let posStationInfo = null;
    let posUrlBinding = null;
    let posLatestProofStatus = null;
    let posConnectSeq = 0;
    let posRecentRenderSeq = 0;

    let activePosSale = null;
    let posSaleSeq = 0;
    let posPollTimer = null;
    let posPollInFlight = false;

    let posChimeEnabled = true;
    let posAudioCtx = null;
    let posWakeLockSentinel = null;

    function ensureDrawersModuleLoaded() {
        if (window.NahPayDrawers) return Promise.resolve(window.NahPayDrawers);
        if (drawersLoaderPromise) return drawersLoaderPromise;

        drawersLoaderPromise = new Promise((resolve, reject) => {
            let targetSrc = "nah-pay-drawers.js?v=42";
            const scripts = document.querySelectorAll("script[src]");
            for (const s of scripts) {
                const srcAttr = s.getAttribute("src") || "";
                if (srcAttr.includes("nah-pay-app.js")) {
                    targetSrc = srcAttr.replace("nah-pay-app.js", "nah-pay-drawers.js");
                    break;
                }
            }
            const scriptEl = document.createElement("script");
            scriptEl.src = targetSrc;
            scriptEl.async = false;
            scriptEl.setAttribute("data-cfasync", "false");
            scriptEl.onload = () => {
                if (window.NahPayDrawers) resolve(window.NahPayDrawers);
                else reject(new Error("nah-pay-drawers.js loaded without registering window.NahPayDrawers."));
            };
            scriptEl.onerror = () => {
                reject(new Error("Could not load nah-pay-drawers.js — upload nah-pay-drawers.js alongside nah-pay-app.js."));
            };
            document.head.appendChild(scriptEl);
        });
        return drawersLoaderPromise;
    }

    // --- 2. TOP-LEVEL 4-TAB ROUTER, SHOULDER-SURF HYGIENE & SCREEN WAKELOCK ---
    async function releasePosWakeLock() {
        const cur = posWakeLockSentinel;
        posWakeLockSentinel = null;
        if (cur && typeof cur.release === "function") {
            try { await cur.release(); } catch (e) {}
        }
        updatePosWakeBadgeUi();
    }

    async function syncPosWakeLock() {
        const shouldHold = Boolean(
            !document.hidden &&
            activeTabId === "tab-merchant" &&
            activePosSale &&
            !activePosSale.exactPaid
        );
        if (!shouldHold) {
            if (posWakeLockSentinel) await releasePosWakeLock();
            return;
        }
        if (posWakeLockSentinel && !posWakeLockSentinel.released) {
            updatePosWakeBadgeUi();
            return;
        }
        if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") {
            updatePosWakeBadgeUi();
            return;
        }
        try {
            const sentinel = await navigator.wakeLock.request("screen");
            if (document.hidden || activeTabId !== "tab-merchant" || !activePosSale || activePosSale.exactPaid) {
                try { await sentinel.release(); } catch (e) {}
                return;
            }
            posWakeLockSentinel = sentinel;
            sentinel.addEventListener("release", () => {
                if (posWakeLockSentinel === sentinel) {
                    posWakeLockSentinel = null;
                    updatePosWakeBadgeUi();
                }
            });
        } catch (e) {
            posWakeLockSentinel = null;
        }
        updatePosWakeBadgeUi();
    }

    function updatePosWakeBadgeUi() {
        const badge = document.getElementById("pos-wakelock-badge");
        if (!badge) return;
        const active = Boolean(posWakeLockSentinel && !posWakeLockSentinel.released);
        badge.textContent = active ? "📱 SCREEN AWAKE" : "📱 POS LIVE";
        badge.style.color = active ? "#059669" : "#64748b";
    }

    function applyShoulderSurfHygiene() {
        const P = pocket();
        P.maskImportChips();
        P.resetPasswordFields();
    }

    function openTab(tabId, updateUrlHash = false) {
        const P = pocket();
        const nextTab = TAB_TO_HASH[tabId] ? tabId : "tab-intro";
        const prevTab = activeTabId;
        activeTabId = nextTab;

        if (prevTab !== nextTab) {
            applyShoulderSurfHygiene();
            if (prevTab === "tab-pocket" && window.NahPayDrawers) {
                window.NahPayDrawers.pauseActiveCameraIfOpen();
            }
        }

        document.querySelectorAll(".tab-content").forEach((pane) => {
            pane.classList.toggle("active", pane.id === nextTab);
        });
        document.querySelectorAll(".tab-btn[data-open-tab]").forEach((btn) => {
            const isActive = btn.getAttribute("data-open-tab") === nextTab;
            btn.classList.toggle("active", isActive);
            btn.setAttribute("aria-selected", isActive ? "true" : "false");
        });

        if (updateUrlHash && !P.getPendingDeepLinkUri()) {
            const wantHash = TAB_TO_HASH[nextTab] || "";
            if (wantHash && window.location.hash !== wantHash) {
                try {
                    suppressNextHashChange = true;
                    window.history.replaceState(null, "", `${window.location.pathname || "/"}${wantHash}`);
                } catch (e) {
                } finally {
                    setTimeout(() => { suppressNextHashChange = false; }, 0);
                }
            }
        }

        if (nextTab === "tab-pocket") {
            P.touchActivity();
            if (!P.getPocketStationInfo() && navigator.onLine) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false).catch(() => {});
            }
        } else if (nextTab === "tab-merchant") {
            if (!posStationInfo && navigator.onLine) {
                connectPosStation(activePosStationUrl, false).catch(() => {});
            }
        }

        syncPosWakeLock().catch(() => {});
    }

    // --- 3. PURE WEBAUDIO POS REGISTER CHIME (ZERO EXTERNAL AUDIO FILES) ---
    function loadPosChimePreference() {
        const raw = pocket().readStorageStr(POS_CHIME_STORAGE_KEY);
        posChimeEnabled = raw !== "0";
    }

    function updatePosChimeBtnUi() {
        const btn = document.getElementById("btn-pos-toggle-chime");
        if (!btn) return;
        btn.textContent = posChimeEnabled ? "🔔 CHIME: ON" : "🔕 CHIME: MUTED";
        btn.style.color = posChimeEnabled ? "#05224d" : "#64748b";
    }

    function primePosAudioContext() {
        if (!posChimeEnabled) return null;
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtor) return null;
        try {
            if (!posAudioCtx) posAudioCtx = new AudioCtor();
            if (posAudioCtx.state === "suspended") {
                posAudioCtx.resume().catch(() => {});
            }
            return posAudioCtx;
        } catch (e) {
            return null;
        }
    }

    function togglePosChime() {
        const P = pocket();
        posChimeEnabled = !posChimeEnabled;
        if (P.canPersistPosStation()) {
            P.writeStorageStr(POS_CHIME_STORAGE_KEY, posChimeEnabled ? "1" : "0");
        }
        updatePosChimeBtnUi();
        if (posChimeEnabled) {
            playPosRegisterChime(true);
        }
    }

    function playPosRegisterChime(isSoftPreviewOrMempool = false) {
        if (!posChimeEnabled) return;
        const ctx = primePosAudioContext();
        if (!ctx || ctx.state !== "running") return;

        try {
            const now = ctx.currentTime;
            const playTone = (freqHz, startOffset, durationSec, peakGain) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = "triangle";
                osc.frequency.setValueAtTime(freqHz, now + startOffset);
                gain.gain.setValueAtTime(0.0001, now + startOffset);
                gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.015);
                gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + durationSec);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now + startOffset);
                osc.stop(now + startOffset + durationSec + 0.02);
            };

            if (isSoftPreviewOrMempool) {
                playTone(880, 0, 0.16, 0.09);
            } else {
                // Crisp 2-note counter register chime (E6 -> B6)
                playTone(1318.5, 0, 0.16, 0.14);
                playTone(1975.5, 0.11, 0.32, 0.16);
            }
        } catch (e) {}
    }

    // --- 4. TAB 4: KEYLESS MERCHANT & COMMUNITY POS (0-CONF -> 1-CONF UPGRADE) ---
    function showPosNotice(htmlMsg, isError = true) {
        pocket().setNoticeBox("pos-status-msg", htmlMsg, isError, htmlMsg ? "always" : "none");
    }

    function hidePosNotice() {
        pocket().setNoticeBox("pos-status-msg", "");
    }

    function ensurePosStageControls() {
        const P = pocket();
        const stageBox = P.byId("pos-qr-display-box");
        if (!stageBox || P.byId("pos-live-toolbar")) return;

        // Top toolbar inside QR card (hidden automatically on single-page QR print)
        const toolbar = document.createElement("div");
        toolbar.id = "pos-live-toolbar";
        toolbar.className = "flex-between pos-hide-print";
        toolbar.style.marginBottom = "8px";
        toolbar.innerHTML = `
            <span id="pos-wakelock-badge" style="font-family:var(--font-mono); font-size:10px; font-weight:700; color:#64748b;">📱 POS LIVE</span>
            <div style="display:inline-flex; gap:6px; align-items:center;">
                <button type="button" id="btn-pos-toggle-chime" class="zap-mini-btn">🔔 CHIME: ON</button>
                <button type="button" id="btn-pos-print-sign" class="zap-mini-btn">🖨️ PRINT QR SIGN</button>
            </div>
        `;
        stageBox.insertBefore(toolbar, stageBox.firstChild);

        // Cumulative session tally box for Static Counter / Tip Jar QRs & shift totals
        const tallyEl = document.createElement("div");
        tallyEl.id = "pos-session-tally";
        tallyEl.className = "quote-box pos-hide-print";
        tallyEl.style.display = "none";
        tallyEl.style.textAlign = "left";
        tallyEl.style.marginTop = "8px";
        tallyEl.style.marginBottom = "6px";

        const copyBtn = P.byId("btn-pos-copy-uri");
        if (copyBtn && copyBtn.parentNode === stageBox) {
            stageBox.insertBefore(tallyEl, copyBtn);
        } else {
            stageBox.appendChild(tallyEl);
        }

        const chimeBtn = P.byId("btn-pos-toggle-chime");
        const printBtn = P.byId("btn-pos-print-sign");
        if (chimeBtn) chimeBtn.onclick = () => togglePosChime();
        if (printBtn) printBtn.onclick = () => window.print();
        updatePosChimeBtnUi();
        updatePosWakeBadgeUi();
    }

    function stopPosPolling() {
        if (posPollTimer) {
            clearInterval(posPollTimer);
            posPollTimer = null;
        }
        posPollInFlight = false;
    }

    function clearPosSaleSession(clearFormInputs = true) {
        const P = pocket();
        posSaleSeq++;
        stopPosPolling();
        activePosSale = null;
        hidePosNotice();
        releasePosWakeLock().catch(() => {});

        if (clearFormInputs) {
            const amtInp = P.byId("pos-amount-input");
            const memoInp = P.byId("pos-memo-input");
            if (amtInp) amtInp.value = "";
            if (memoInp) memoInp.value = "";
        }

        const stageBox = P.byId("pos-qr-display-box");
        const paidEl = P.byId("pos-paid-banner");
        const memEl = P.byId("pos-mempool-banner");
        const tallyEl = P.byId("pos-session-tally");

        if (paidEl) { paidEl.style.display = "none"; paidEl.innerHTML = ""; }
        if (memEl) { memEl.style.display = "none"; memEl.innerHTML = ""; }
        if (tallyEl) { tallyEl.style.display = "none"; tallyEl.innerHTML = ""; }
        if (stageBox) stageBox.style.display = "none";
    }

    function renderPosRegisterCard(coldAddr, posProofCheck) {
        const C = core();
        const P = pocket();
        const card = P.byId("pos-register-card");
        if (!card || !posStationInfo) return;

        const addrErr = C.explainInvalidRecipientAddress(coldAddr, posStationInfo);
        if (addrErr) {
            card.innerHTML = `
                <span style="color:#be123c; font-weight:700;">⚠️ Cold Wallet Not Configured:</span> ${P.esc(addrErr)}<br>
                <span style="font-size:11.5px;">Set <span class="inline-code">STATION_COLD_ADDRESS</span> in <span class="inline-code">nah_station.env</span> to your offline paper Cold Wallet (<span class="inline-code">bc1p...</span>) — applies live within 20s.</span>
            `;
            return;
        }

        const switchBtnHtml = P.buildSafeBoundSwitchBtn(
            activePosStationUrl,
            posUrlBinding,
            "data-switch-pos-station",
            "SWITCH POS TO BOUND STATION URL"
        );

        const bounds = P.getPocketZapFloorBounds(posStationInfo);
        const feePpm = bounds.sendFeePpm;

        let healthLineHtml;
        if (posUrlBinding && !posUrlBinding.ok) {
            healthLineHtml = `<div style="color:#be123c; font-weight:700; margin-top:5px;">🛡️ URL Binding Alert: ${P.esc(posUrlBinding.reason)}${switchBtnHtml}</div>`;
        } else if (posProofCheck && !posProofCheck.allowCounterTap) {
            healthLineHtml = `<div style="color:#be123c; font-weight:700; margin-top:5px;">🚨 Local Pocket Taps Paused: ${P.esc(posProofCheck.reason)} — Counter QRs fall back automatically to direct Bitcoin timechain payments to your Cold Wallet.</div>`;
        } else if (posProofCheck && posProofCheck.health && posProofCheck.health.explorerOfflineOnly) {
            healthLineHtml = `<div style="color:#b45309; font-weight:700; margin-top:5px;">⏳ ${P.esc(posProofCheck.reason)}</div>`;
        } else {
            healthLineHtml = `<div style="color:#059669; font-weight:700; margin-top:5px;">✓ 1-for-1 Bitcoin Vault Verified • Min Tap: ${C.formatNahInt(bounds.minTapBig)} • Counter Fee: ${P.esc(P.formatFeeRatePlain(feePpm))}</div>`;
        }

        card.innerHTML = `
            <div class="flex-between">
                <span style="font-family:var(--font-mono); font-size:10.5px; font-weight:700; color:#0b4594;">❄️ MATCH COLD WALLET FIRST &amp; LAST 6 CHARS:</span>
                <div style="display:inline-flex; gap:5px;">
                    <button type="button" class="zap-mini-btn" data-copy-text="${P.esc(coldAddr)}">📋 COPY</button>
                    <a href="https://mempool.space/address/${P.esc(coldAddr)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn" style="text-decoration:none;">Mempool ↗</a>
                </div>
            </div>
            <div style="font-family:var(--font-mono); font-size:11.5px; font-weight:700; word-break:break-all; margin-top:4px;">
                ${P.formatAddressHighlight(coldAddr)}
            </div>
            ${healthLineHtml}
        `;
    }

    async function renderPosRecentPaymentsList(recentTransfers, coldAddr, stPkHex, stationUrl) {
        const C = core();
        const P = pocket();
        const listEl = P.byId("pos-recent-list");
        if (!listEl) return;

        const myRenderSeq = ++posRecentRenderSeq;
        const rows = [];

        for (const tx of (recentTransfers || []).slice(0, 24)) {
            if (!tx || String(tx.recipient_address || "").toLowerCase() !== coldAddr) continue;
            const rail = String(tx.rail || "").trim().toUpperCase();
            if (rail !== "POCKET_TO_POCKET" && rail !== "POCKET_WITHDRAW" && rail !== "SPONSORED_WITHDRAW") continue;

            const sigOk = await C.verifyPaymentReceipt(tx, stPkHex);
            if (myRenderSeq !== posRecentRenderSeq) return;
            if (!sigOk) continue;

            const railLabel = rail === "POCKET_TO_POCKET" ? "⚡ 0.1s Counter Tap" : "⛓️ Timechain Payout";
            rows.push(`
                <div class="receipt-row flex-between">
                    <div style="min-width:0; flex:1;">
                        <strong style="font-family:var(--font-mono); color:#059669;">+${C.formatNahInt(tx.amount_nah)}</strong>
                        ${P.renderReceiptCodeAndProofHtml(tx, stationUrl, true)}
                        <div style="font-size:11px; color:#475569; margin-top:2px;">
                            ${railLabel} from ${P.shortAddress(tx.sender_address)}
                        </div>
                    </div>
                    <span style="font-size:10.5px; color:#64748b; white-space:nowrap;">${P.esc(P.formatLocalTime(tx.created_at))}</span>
                </div>
            `);
            if (rows.length >= 14) break;
        }

        if (myRenderSeq !== posRecentRenderSeq) return;
        listEl.innerHTML = rows.length > 0
            ? rows.join("")
            : "No counter payments recorded yet on this Station's Cold Wallet register.";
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
            if (isManual) showPosNotice("⚠️ " + P.esc((err && err.message) || "Invalid Station HTTPS URL."), true);
            return false;
        }

        const mySeq = ++posConnectSeq;
        const reqStartMs = Date.now();

        if (activePosSale && activePosSale.stationUrl !== normUrl) {
            clearPosSaleSession(false);
        }
        if (card) {
            card.textContent = `Connecting to ${P.formatShopChipLabel(normUrl)} & verifying 1-for-1 Bitcoin Vault proof...`;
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
                posLatestProofStatus = posProof;

                if (inp) inp.value = normUrl;
                if (isManual) hidePosNotice();

                if (bundle.urlBind.ok && bundle.health.proofsOk && !bundle.health.confirmedDeficit && P.canPersistPosStation()) {
                    P.writeStorageStr(P.POS_STATION_KEY, normUrl);
                }

                renderPosRegisterCard(coldAddr, posProof);
                await renderPosRecentPaymentsList(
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

    function syncPosSaleQrPayload(sale, allowLocalTaps) {
        const C = core();
        sale.allowLocalTaps = Boolean(allowLocalTaps);
        sale.rawNahUri = C.encodeNahPaymentUri({
            recipientAddress: sale.coldAddr,
            amountNah: sale.amountBig,
            stationUrl: sale.allowLocalTaps ? sale.stationUrl : "",
            preferredRail: sale.allowLocalTaps ? "" : "L1",
            memo: sale.memo
        });
        sale.webUri = C.encodeNahWebQrUrl(sale.rawNahUri);
    }

    function renderPosQrStage() {
        if (!activePosSale) return;
        const P = pocket();
        ensurePosStageControls();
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

    function renderPosSessionTally(sale) {
        const C = core();
        const P = pocket();
        const tallyEl = P.byId("pos-session-tally");
        if (!tallyEl || !sale) return;

        if (!sale.isStatic && sale.paidEvents.length <= 1 && sale.watchedMempoolMap.size === 0) {
            tallyEl.style.display = "none";
            tallyEl.innerHTML = "";
            return;
        }

        const recentHitsHtml = sale.paidEvents.slice(0, 4).map((ev) => {
            const badge = ev.matchCode
                ? `<span class="receipt-code-tag">${P.esc(ev.matchCode)}</span>`
                : `<span class="receipt-code-tag">BLOCK #${P.esc(ev.blockHeight || "1+")}</span>`;
            return `<div class="quote-row" style="font-size:11px;"><span>#${ev.tapNumber} ${badge} (${P.shortAddress(ev.senderAddr || "Bitcoin L1")})</span><strong>+${C.formatNahInt(ev.amountBig)}</strong></div>`;
        }).join("");

        tallyEl.style.display = "block";
        tallyEl.innerHTML = `
            <div class="quote-row">
                <span>Session Verified Payments (${sale.tapCount}):</span>
                <strong style="color:#059669;">${C.formatNahInt(sale.totalCollectedBig)}</strong>
            </div>
            ${sale.watchedMempoolMap.size > 0 ? `<div class="quote-row" style="color:#b45309;"><span>Confirming in Bitcoin Mempool:</span><strong>${sale.watchedMempoolMap.size} tx</strong></div>` : ""}
            ${recentHitsHtml ? `<div style="border-top:1px solid #dbeafe; margin-top:5px; padding-top:5px;">${recentHitsHtml}</div>` : ""}
        `;
    }

    function renderPosMempoolStage(sale) {
        const C = core();
        const P = pocket();
        const memEl = P.byId("pos-mempool-banner");
        if (!memEl || !sale) return;

        const pendingList = Array.from(sale.watchedMempoolMap.values());
        if (pendingList.length === 0) {
            memEl.style.display = "none";
            memEl.innerHTML = "";
            return;
        }

        const newest = pendingList[pendingList.length - 1];
        const extraCnt = pendingList.length > 1 ? ` (+${pendingList.length - 1} more in mempool)` : "";
        const fromTxt = newest.counterparty ? ` from ${P.shortAddress(newest.counterparty)}` : "";

        memEl.style.display = "block";
        memEl.innerHTML = `
            ⚡ <strong>0-Conf Bitcoin Timechain Payment Detected (+${C.formatNahInt(newest.amountNahBig)}${P.esc(extraCnt)})</strong><br>
            Seen in mempool${fromTxt} — waiting for <strong>1 Bitcoin block confirmation</strong> before marking final PAID.
            <a href="https://mempool.space/tx/${P.esc(newest.txid)}" target="_blank" rel="noopener noreferrer" style="color:#00f0ff; font-weight:700; text-decoration:underline; margin-left:4px;">View Tx ↗</a>
        `;
    }

    function recordPosSalePayment(sale, {
        amountBig,
        railType,
        matchCode = "",
        proofUrl = "",
        senderAddr = "",
        txid = "",
        blockHeight = 0
    }) {
        const C = core();
        const P = pocket();
        if (!sale) return;

        sale.tapCount += 1;
        sale.totalCollectedBig += BigInt(amountBig);

        const evObj = {
            tapNumber: sale.tapCount,
            amountBig: BigInt(amountBig),
            railType,
            matchCode,
            proofUrl,
            senderAddr,
            txid,
            blockHeight,
            paidAtUnix: Math.floor(Date.now() / 1000)
        };
        sale.paidEvents.unshift(evObj);
        if (sale.paidEvents.length > 25) sale.paidEvents.length = 25;

        if (!sale.isStatic) {
            sale.exactPaid = true;
            sale.watchedMempoolMap.clear();
            stopPosPolling();
            releasePosWakeLock().catch(() => {});
        }

        renderPosMempoolStage(sale);
        renderPosSessionTally(sale);
        playPosRegisterChime(false);

        const paidEl = P.byId("pos-paid-banner");
        const pollEl = P.byId("pos-poll-status");
        if (paidEl) {
            const headline = sale.isStatic
                ? `✓ TAP #${evObj.tapNumber} PAID: ${C.formatNahInt(evObj.amountBig)}`
                : `✓ PAYMENT VERIFIED: ${C.formatNahInt(evObj.amountBig)}`;
            const codeChipHtml = matchCode
                ? `<div><span class="match-code-chip">RECEIPT ${P.esc(matchCode)}</span></div>`
                : `<div><span class="match-code-chip">BITCOIN BLOCK #${P.esc(blockHeight || "CONFIRMED")}</span></div>`;
            const railDesc = railType === "POCKET_TAP"
                ? `0.1s Pocket Tap from ${P.shortAddress(senderAddr)}`
                : `1-Conf Bitcoin Timechain Settlement${senderAddr ? ` from ${P.shortAddress(senderAddr)}` : ""}`;
            const verifyLink = proofUrl
                ? ` • <a href="${P.esc(proofUrl)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">Signed Proof ↗</a>`
                : (txid ? ` • <a href="https://mempool.space/tx/${P.esc(txid)}" target="_blank" rel="noopener noreferrer" style="color:#fef08a; text-decoration:underline;">Mempool Tx ↗</a>` : "");

            paidEl.style.display = "block";
            paidEl.innerHTML = `
                <div style="font-size:15.5px; letter-spacing:0.35px; margin-bottom:4px;">${P.esc(headline)}</div>
                ${codeChipHtml}
                <div style="font-size:11.5px; font-weight:600; color:#d1fae5; margin-top:4px;">${railDesc}${verifyLink}</div>
            `;
        }

        if (pollEl) {
            pollEl.textContent = sale.isStatic
                ? `✅ Tap #${evObj.tapNumber} verified! Static QR remains live for the next customer...`
                : "✅ Payment complete & cryptographically verified.";
        }
        P.scrollElementIntoViewSmooth("pos-qr-display-box");
    }

    async function pollPosCounterState() {
        if (!activePosSale || posPollInFlight || document.hidden || !navigator.onLine) return;
        const sale = activePosSale;
        if (sale.exactPaid) return;

        const C = core();
        const P = pocket();
        const mySeq = sale.seq;
        posPollInFlight = true;

        try {
            const reqStartMs = Date.now();
            const stateSnap = await P.fetchStationJson(
                sale.stationUrl,
                `/station/v1/state/${encodeURIComponent(sale.coldAddr)}`,
                8000
            ).catch(() => null);
            if (!activePosSale || activePosSale.seq !== mySeq || sale.exactPaid) return;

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

                posLatestProofStatus = posProof;
                renderPosRegisterCard(sale.coldAddr, posProof);

                // Dynamically downgrade/upgrade QR local-tap hint if Station reserve health changes mid-shift
                if (posProof.allowCounterTap !== sale.allowLocalTaps) {
                    syncPosSaleQrPayload(sale, posProof.allowCounterTap);
                    renderPosQrStage();
                    const pollEl = P.byId("pos-poll-status");
                    if (pollEl && !sale.exactPaid) {
                        pollEl.textContent = sale.allowLocalTaps
                            ? "⏳ Listening for 0.1s Pocket taps & direct Bitcoin timechain payments..."
                            : "⛓️ Local taps paused — QR switched to direct Bitcoin timechain Cold Wallet mode...";
                    }
                }

                const txs = Array.isArray(stateSnap.recent_transfers) ? stateSnap.recent_transfers : [];
                await renderPosRecentPaymentsList(txs, sale.coldAddr, sale.stPkHex, sale.stationUrl);
                if (!activePosSale || activePosSale.seq !== mySeq || sale.exactPaid) return;

                const freshLocalTaps = [];
                for (const tx of txs) {
                    if (!tx || !C.isHexStr(tx.transfer_id, 32)) continue;
                    const tid = String(tx.transfer_id).toLowerCase();
                    const recip = String(tx.recipient_address || "").toLowerCase();
                    if (recip !== sale.coldAddr) continue;

                    const rail = String(tx.rail || "").trim().toUpperCase();
                    const amtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;

                    // Track post-baseline verified Vault withdrawals to coldAddr so L1 detector distinguishes customer exits from operator Cold Sweeps
                    if (
                        (rail === "POCKET_WITHDRAW" || rail === "SPONSORED_WITHDRAW") &&
                        amtBig > 0n &&
                        !sale.baselineTransferIds.has(tid) &&
                        !sale.verifiedSessionExitTids.has(tid)
                    ) {
                        if (await C.verifyPaymentReceipt(tx, sale.stPkHex)) {
                            sale.verifiedSessionExitTids.add(tid);
                            sale.verifiedSessionExitAmounts.add(amtBig.toString());
                        }
                    }

                    if (sale.seenTransferIds.has(tid)) continue;
                    if (rail !== "POCKET_TO_POCKET" || !posProof.allowCounterTap) continue;
                    freshLocalTaps.push(tx);
                }

                // Process oldest-first so Static Counter QRs number sequential customer taps in exact chronological order
                for (const tx of freshLocalTaps.reverse()) {
                    const tid = String(tx.transfer_id).toLowerCase();
                    sale.seenTransferIds.add(tid);
                    const amtBig = C.parseNonNegBigInt(tx.amount_nah, C.MAX_NAH_SUPPLY) ?? 0n;
                    const matchesSale = sale.isStatic ? (amtBig >= sale.minTapBig) : (amtBig === sale.amountBig);
                    if (!matchesSale) continue;

                    const sigOk = await C.verifyPaymentReceipt(tx, sale.stPkHex);
                    if (!activePosSale || activePosSale.seq !== mySeq) return;
                    if (!sigOk) continue;

                    recordPosSalePayment(sale, {
                        amountBig: amtBig,
                        railType: "POCKET_TAP",
                        matchCode: C.formatReceiptMatchCode(tid),
                        proofUrl: P.buildReceiptProofUrl(sale.stationUrl, tid),
                        senderAddr: tx.sender_address
                    });
                    if (sale.exactPaid) return;
                }
            }

            // Throttled Bitcoin timechain 0-conf mempool -> 1-conf block detector on STATION_COLD_ADDRESS
            const nowMs = Date.now();
            if ((nowMs - sale.lastL1PollAtMs) >= POS_L1_POLL_INTERVAL_MS) {
                sale.lastL1PollAtMs = nowMs;
                const exitAmts = Array.from(sale.verifiedSessionExitAmounts);

                for (let step = 0; step < POS_MAX_L1_HITS_PER_CYCLE; step++) {
                    const hit = await C.detectColdAddressMempoolNah({
                        coldAddress: sale.coldAddr,
                        vaultAddress: sale.stationInfo.vault_address,
                        exactAmountNah: sale.isStatic ? 0n : sale.amountBig,
                        minAmountNah: sale.minTapBig,
                        baseline: sale.l1Baseline,
                        watchedMempoolTxids: sale.watchedMempoolTxids,
                        paidTxids: sale.paidTxids,
                        verifiedVaultExitAmounts: exitAmts
                    });
                    if (!activePosSale || activePosSale.seq !== mySeq || !hit) break;

                    if (!hit.confirmed) {
                        const isNewMempool = !sale.watchedMempoolTxids.has(hit.txid);
                        sale.watchedMempoolTxids.add(hit.txid);
                        sale.watchedMempoolMap.set(hit.txid, hit);
                        renderPosMempoolStage(sale);
                        renderPosSessionTally(sale);
                        if (isNewMempool) playPosRegisterChime(true);
                    } else {
                        sale.paidTxids.add(hit.txid);
                        sale.watchedMempoolTxids.delete(hit.txid);
                        sale.watchedMempoolMap.delete(hit.txid);
                        recordPosSalePayment(sale, {
                            amountBig: hit.amountNahBig,
                            railType: "TIMECHAIN_L1",
                            senderAddr: hit.counterparty,
                            txid: hit.txid,
                            blockHeight: hit.blockHeight
                        });
                        if (sale.exactPaid) return;
                    }
                }
            }
        } finally {
            posPollInFlight = false;
        }
    }

    async function launchPosQrSession(isStaticQr = false) {
        const C = core();
        const P = pocket();
        hidePosNotice();
        primePosAudioContext();

        const stInp = P.byId("pos-station-input");
        let wantUrl = activePosStationUrl;
        try {
            wantUrl = C.coerceStationInputUrl((stInp && stInp.value) || activePosStationUrl || P.DEFAULT_STATION_URL, true);
        } catch (err) {
            showPosNotice("⚠️ " + P.esc((err && err.message) || "Invalid Station HTTPS URL."), true);
            return;
        }

        if (!posStationInfo || wantUrl !== activePosStationUrl) {
            const ok = await connectPosStation(wantUrl, true);
            if (!ok || !posStationInfo) return;
        }

        if (posUrlBinding && !posUrlBinding.ok) {
            const fixBtn = P.buildSafeBoundSwitchBtn(activePosStationUrl, posUrlBinding, "data-switch-pos-station", "SWITCH POS TO BOUND STATION URL");
            showPosNotice(`🛡️ <strong>Station URL Mismatch:</strong> ${P.esc(posUrlBinding.reason)}${fixBtn}`, true);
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
                showPosNotice("⚠️ Enter an exact whole-number <strong>nah</strong> sale price (or tap <strong>🪧 STATIC COUNTER QR</strong> for an open-amount counter sign).", true);
                if (amtInp) amtInp.focus();
                return;
            }
            if (parsedAmt < bounds.minTapBig) {
                showPosNotice(`⚠️ Sale price is below this Station's <strong>${C.formatNahInt(bounds.minTapBig)}</strong> minimum counter tap.`, true);
                return;
            }
            if (parsedAmt > bounds.maxPayBig) {
                showPosNotice(`⚠️ Sale price exceeds this Station's single-payment cap of <strong>${C.formatNahInt(bounds.maxPayBig)}</strong>.`, true);
                return;
            }
            amountBig = parsedAmt;
        }

        const btnId = isStaticQr ? "btn-pos-static-qr" : "btn-pos-make-qr";
        const restoreLbl = isStaticQr ? "🪧 STATIC COUNTER QR" : "🧾 SHOW PAYMENT QR";

        await P.withButtonBusy(btnId, "PREPARING QR...", async () => {
            stopPosPolling();
            const mySeq = ++posSaleSeq;
            const reqStartMs = Date.now();

            const [initState, l1Baseline] = await Promise.all([
                P.fetchStationJson(activePosStationUrl, `/station/v1/state/${encodeURIComponent(coldAddr)}`, 8500).catch(() => null),
                C.snapshotColdAddressBaseline(coldAddr)
            ]);
            if (mySeq !== posSaleSeq) return;

            let allowLocalTaps = Boolean(posStationInfo.indexer_synced !== false);
            const baselineTransferIds = new Set();
            const seenTransferIds = new Set();

            if (initState && typeof initState === "object") {
                const posProof = await P.verifyPosStateProof({
                    stationInfo: posStationInfo,
                    urlBind: posUrlBinding,
                    coldAddress: coldAddr,
                    stateSnap: initState,
                    requestStartedAtMs: reqStartMs,
                    nonBlockingVaultRefresh: true
                });
                if (mySeq !== posSaleSeq) return;
                posLatestProofStatus = posProof;
                renderPosRegisterCard(coldAddr, posProof);
                allowLocalTaps = posProof.allowCounterTap;

                for (const tx of (initState.recent_transfers || [])) {
                    if (tx && C.isHexStr(tx.transfer_id, 32)) {
                        const tid = String(tx.transfer_id).toLowerCase();
                        baselineTransferIds.add(tid);
                        seenTransferIds.add(tid);
                    }
                }
            } else if (posLatestProofStatus) {
                allowLocalTaps = Boolean(posLatestProofStatus.allowCounterTap);
            }

            const sale = {
                seq: mySeq,
                startedAtUnix: Math.floor(Date.now() / 1000),
                isStatic: Boolean(isStaticQr),
                amountBig,
                minTapBig: bounds.minTapBig,
                memo: cleanMemo,
                coldAddr,
                stationUrl: activePosStationUrl,
                stationInfo: posStationInfo,
                urlBind: posUrlBinding,
                stPkHex: posStationInfo.station_pubkey_hex,
                allowLocalTaps,
                qrFormat: "web",
                rawNahUri: "",
                webUri: "",
                activePayload: "",
                baselineTransferIds,
                seenTransferIds,
                verifiedSessionExitTids: new Set(),
                verifiedSessionExitAmounts: new Set(),
                l1Baseline,
                watchedMempoolTxids: new Set(),
                watchedMempoolMap: new Map(),
                paidTxids: new Set(),
                lastL1PollAtMs: Date.now(),
                tapCount: 0,
                totalCollectedBig: 0n,
                paidEvents: [],
                exactPaid: false
            };
            syncPosSaleQrPayload(sale, allowLocalTaps);
            activePosSale = sale;

            ensurePosStageControls();
            const stageBox = P.byId("pos-qr-display-box");
            const paidEl = P.byId("pos-paid-banner");
            const memEl = P.byId("pos-mempool-banner");
            const headEl = P.byId("pos-sale-headline");
            const pollEl = P.byId("pos-poll-status");

            if (paidEl) { paidEl.style.display = "none"; paidEl.innerHTML = ""; }
            if (memEl) { memEl.style.display = "none"; memEl.innerHTML = ""; }
            if (headEl) {
                const memoPart = cleanMemo ? ` • ${cleanMemo}` : "";
                headEl.textContent = isStaticQr
                    ? `🪧 STATIC COUNTER QR (OPEN nah AMOUNT)${memoPart}`
                    : `🧾 PAY ${C.formatNahInt(amountBig)}${memoPart}`;
            }
            if (pollEl) {
                pollEl.textContent = allowLocalTaps
                    ? "⏳ Listening for 0.1s Pocket taps & direct Bitcoin timechain payments..."
                    : "⛓️ Local Pocket taps paused — listening for direct Bitcoin timechain payments to Cold Wallet...";
            }
            if (stageBox) stageBox.style.display = "block";

            renderPosQrStage();
            renderPosSessionTally(sale);
            syncPosWakeLock().catch(() => {});
            P.scrollElementIntoViewSmooth(stageBox);

            posPollTimer = setInterval(pollPosCounterState, POS_TAP_POLL_MS);
        }, restoreLbl);
    }

    // --- 5. DEEP-LINK PEEK (#nah:), STRICT-CSP EVENT DELEGATION & APP BOOTLOADER ---
    async function inspectIncomingDeepLink(isInitialBoot = false) {
        const C = core();
        const P = pocket();
        const rawHash = String(window.location.hash || "").trim();
        const bareHash = rawHash.replace(/^#+/, "").trim();
        const lowBare = bareHash.toLowerCase();

        if (bareHash && HASH_TO_TAB[lowBare]) {
            openTab(HASH_TO_TAB[lowBare], false);
            return;
        }

        let incomingPayload = "";
        if (bareHash) {
            incomingPayload = rawHash;
        } else if (isInitialBoot && window.location.search) {
            try {
                const sp = new URLSearchParams(window.location.search);
                for (const key of ["nah", "uri", "qr"]) {
                    const val = String(sp.get(key) || "").trim();
                    if (val) {
                        incomingPayload = val;
                        break;
                    }
                }
            } catch (e) {}
        }

        if (!incomingPayload) return;

        let dec;
        try {
            dec = C.decodeNahPaymentUri(incomingPayload, P.getActivePocketStationUrl(), true);
        } catch (err) {
            openTab("tab-pocket", false);
            P.showPocketNotice("⚠️ " + P.esc((err && err.message) || "Invalid #nah: payment link in URL."), true, true);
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

    function togglePasswordFields(fieldIds, toggleBtnId) {
        const P = pocket();
        const btn = P.byId(toggleBtnId);
        const els = fieldIds.map((id) => P.byId(id)).filter(Boolean);
        if (!els.length) return;
        const makeVisible = els[0].type === "password";
        els.forEach((el) => { el.type = makeVisible ? "text" : "password"; });
        if (btn) btn.textContent = makeVisible ? "HIDE" : "SHOW";
    }

    function bindEvents() {
        const C = core();
        const P = pocket();
        const D = drawers();

        // Central strict-CSP click delegation for tabs, Station chips, peers & deep-link banners
        document.addEventListener("click", (e) => {
            const target = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
            if (!target || typeof target.closest !== "function") return;

            const tabBtn = target.closest("[data-open-tab]");
            if (tabBtn) {
                openTab(tabBtn.getAttribute("data-open-tab"), true);
                return;
            }

            const switchStBtn = target.closest("[data-switch-station]");
            if (switchStBtn) {
                const stUrl = switchStBtn.getAttribute("data-switch-station");
                if (activeTabId !== "tab-pocket") openTab("tab-pocket", true);
                P.connectPocketStation(stUrl, false, true);
                return;
            }

            const removeShopBtn = target.closest("[data-remove-shop]");
            if (removeShopBtn) {
                P.removeSavedShop(removeShopBtn.getAttribute("data-remove-shop"));
                return;
            }

            const switchPosBtn = target.closest("[data-switch-pos-station]");
            if (switchPosBtn) {
                connectPosStation(switchPosBtn.getAttribute("data-switch-pos-station"), true);
                return;
            }

            const copyTextBtn = target.closest("[data-copy-text]");
            if (copyTextBtn) {
                P.copyTextWithFeedback(copyTextBtn.getAttribute("data-copy-text"), copyTextBtn, "✓ COPIED!");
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

            const zapPeerBtn = target.closest("[data-zap-addr]");
            if (zapPeerBtn) {
                D.routeDecodedPaymentUri(zapPeerBtn.getAttribute("data-zap-addr"));
                return;
            }

            const labelPeerBtn = target.closest("[data-name-peer]");
            if (labelPeerBtn) {
                P.touchActivity();
                const addr = String(labelPeerBtn.getAttribute("data-name-peer") || "").trim().toLowerCase();
                const saved = P.findSavedPeer(addr);
                const addrInp = P.byId("zap-peer-addr-input");
                const nameInp = P.byId("zap-peer-name-input");
                if (addrInp) {
                    addrInp.value = addr;
                    addrInp.dataset.stationUrl = (saved && saved.stationUrl) || "";
                }
                if (nameInp) {
                    nameInp.value = (saved && saved.handle) || "";
                    P.scrollElementIntoViewSmooth(nameInp);
                    try { nameInp.focus(); } catch (err) {}
                }
                return;
            }

            const removePeerBtn = target.closest("[data-remove-peer]");
            if (removePeerBtn) {
                P.touchActivity();
                P.removeSavedZapPeer(removePeerBtn.getAttribute("data-remove-peer"));
            }
        });

        // Throttled user-gesture session keep-alive
        ["pointerdown", "keydown"].forEach((evType) => {
            document.addEventListener(evType, () => {
                const now = Date.now();
                if ((now - lastGestureKeepAliveMs) > 4000) {
                    lastGestureKeepAliveMs = now;
                    P.touchActivity();
                }
            }, { passive: true });
        });

        // Pocket Station bar
        const pocketStInp = P.byId("pocket-station-input");
        const pocketConnBtn = P.byId("btn-pocket-connect");
        if (pocketConnBtn) pocketConnBtn.onclick = () => P.connectPocketStation(pocketStInp && pocketStInp.value, false, true);
        P.bindEnterKey(pocketStInp, () => P.connectPocketStation(pocketStInp && pocketStInp.value, false, true));

        // Pocket Entry, Password Unlock & Zero-Keyboard Seed Import
        const openImpBtn = P.byId("btn-open-pocket-import");
        const cancelImpBtn = P.byId("btn-cancel-pocket-import");
        if (openImpBtn) openImpBtn.onclick = () => P.openImportScreen();
        if (cancelImpBtn) cancelImpBtn.onclick = () => { P.clearImportPadState(); P.showPocketEntryOrUnlockScreen(); };

        const showUnlockPwdBtn = P.byId("btn-show-unlock-pwd");
        const unlockBtn = P.byId("btn-pay-unlock");
        const resetVaultBtn = P.byId("btn-pay-reset-vault");
        if (showUnlockPwdBtn) showUnlockPwdBtn.onclick = () => togglePasswordFields(["pay-unlock-pwd"], "btn-show-unlock-pwd");
        if (unlockBtn) unlockBtn.onclick = () => P.handleUnlockPocket();
        if (resetVaultBtn) resetVaultBtn.onclick = () => P.wipePocketPrompt();
        P.bindEnterKey("pay-unlock-pwd", () => P.handleUnlockPocket());

        const undoWordBtn = P.byId("btn-pay-undo-word");
        const clearWordsBtn = P.byId("btn-pay-clear-words");
        const showImpPwdBtn = P.byId("btn-show-import-pwd");
        const finalizeImpBtn = P.byId("btn-pay-finalize-import");
        const impPwd1 = P.byId("pay-import-pwd1");
        const impPwd2 = P.byId("pay-import-pwd2");

        if (undoWordBtn) undoWordBtn.onclick = () => P.undoImportWord();
        if (clearWordsBtn) clearWordsBtn.onclick = () => P.clearAllImportWords();
        if (showImpPwdBtn) showImpPwdBtn.onclick = () => togglePasswordFields(["pay-import-pwd1", "pay-import-pwd2"], "btn-show-import-pwd");
        if (impPwd1) {
            impPwd1.onfocus = () => P.maskImportChips(); // Auto-hide seed chips when typing password
            impPwd1.oninput = () => P.updatePasswordMeter();
        }
        if (impPwd2) {
            impPwd2.onfocus = () => P.maskImportChips();
            impPwd2.oninput = () => P.updatePasswordMeter();
        }
        if (finalizeImpBtn) finalizeImpBtn.onclick = () => P.handleFinalizeImport();
        P.bindEnterKey(impPwd2, () => P.handleFinalizeImport());

        // Unlocked Pocket controls & 4 main action buttons
        const syncBtn = P.byId("btn-pocket-refresh");
        const lockBtn = P.byId("btn-pocket-lock");
        const wipeBtn = P.byId("btn-pocket-wipe");
        const copyMyAddrBtn = P.byId("btn-pocket-copy-addr");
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
        if (copyMyAddrBtn) {
            copyMyAddrBtn.onclick = () => {
                P.touchActivity();
                const acct = P.getUnlockedAccount();
                if (acct) P.copyTextWithFeedback(acct.address, copyMyAddrBtn, "✓ COPIED!");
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

        const actScanBtn = P.byId("btn-act-scan");
        const actSendBtn = P.byId("btn-act-send");
        const actDepBtn = P.byId("btn-act-deposit");
        const actWdBtn = P.byId("btn-act-withdraw");
        if (actScanBtn) actScanBtn.onclick = () => D.openScanDrawer();
        if (actSendBtn) actSendBtn.onclick = () => D.openSendDrawer({});
        if (actDepBtn) actDepBtn.onclick = () => D.openDepositDrawer();
        if (actWdBtn) actWdBtn.onclick = () => D.openWithdrawDrawer({});

        // Community Zap Hub
        const checkInBtn = P.byId("btn-board-checkin");
        const peerAddrInp = P.byId("zap-peer-addr-input");
        const peerNameInp = P.byId("zap-peer-name-input");
        const addPeerBtn = P.byId("btn-add-zap-peer");
        const refreshBoardBtn = P.byId("btn-refresh-zap-board");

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
        if (refreshBoardBtn) {
            refreshBoardBtn.onclick = () => {
                P.touchActivity();
                P.withButtonBusy(refreshBoardBtn, "...", () => P.refreshZapBoard(true), "↻ REFRESH");
            };
        }

        // Tab 4: Keyless Merchant POS controls & 1-tap presets
        const posStInp = P.byId("pos-station-input");
        const posConnBtn = P.byId("btn-pos-connect");
        const posAmtInp = P.byId("pos-amount-input");
        const posMemoInp = P.byId("pos-memo-input");
        const posMakeBtn = P.byId("btn-pos-make-qr");
        const posStaticBtn = P.byId("btn-pos-static-qr");
        const posClearBtn = P.byId("btn-pos-clear-qr");
        const posWebBtn = P.byId("btn-pos-mode-web");
        const posRawBtn = P.byId("btn-pos-mode-raw");
        const posCopyBtn = P.byId("btn-pos-copy-uri");

        if (posConnBtn) posConnBtn.onclick = () => connectPosStation(posStInp && posStInp.value, true);
        P.bindEnterKey(posStInp, () => connectPosStation(posStInp && posStInp.value, true));
        if (posAmtInp) posAmtInp.oninput = () => P.formatInputDigitsAsNah(posAmtInp);
        P.bindEnterKey(posAmtInp, () => launchPosQrSession(false));
        P.bindEnterKey(posMemoInp, () => launchPosQrSession(false));

        if (posMakeBtn) posMakeBtn.onclick = () => launchPosQrSession(false);
        if (posStaticBtn) posStaticBtn.onclick = () => launchPosQrSession(true);
        if (posClearBtn) posClearBtn.onclick = () => clearPosSaleSession(true);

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
        ].forEach(([btnId, boxId, copiedLbl]) => {
            const btn = P.byId(btnId);
            const box = P.byId(boxId);
            if (btn && box) {
                btn.onclick = () => P.copyTextWithFeedback(box.textContent.trim(), btn, copiedLbl);
            }
        });

        // Visibility, network & hash lifecycle hooks
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                applyShoulderSurfHygiene();
                releasePosWakeLock().catch(() => {});
            } else {
                syncPosWakeLock().catch(() => {});
                if (navigator.onLine) {
                    if (activePosSale && !activePosSale.exactPaid) {
                        pollPosCounterState().catch(() => {});
                    }
                    if (activeTabId === "tab-pocket" && P.getUnlockedAccount() && C.isSessionUnlocked() && !P.isPocketActionBusy()) {
                        if ((Date.now() - P.getLastPocketSyncAt()) >= POCKET_BG_SYNC_INTERVAL_MS) {
                            P.refreshPocketState(false).catch(() => {});
                        }
                    }
                }
            }
        });

        window.addEventListener("online", () => {
            P.updateAirgapBar();
            if (!P.getPocketStationInfo()) {
                P.connectPocketStation(P.getActivePocketStationUrl(), true, false).catch(() => {});
            }
            if (activeTabId === "tab-merchant") {
                if (!posStationInfo) connectPosStation(activePosStationUrl, false).catch(() => {});
                if (activePosSale && !activePosSale.exactPaid) pollPosCounterState().catch(() => {});
            }
        });
        window.addEventListener("offline", () => P.updateAirgapBar());
        window.addEventListener("hashchange", () => {
            if (!suppressNextHashChange) {
                inspectIncomingDeepLink(false).catch(() => {});
            }
        });

        // Periodic Pocket sync & prepared-lock expiry watchdog
        setInterval(() => {
            if (document.hidden || !navigator.onLine) return;
            P.checkExpiredPreparedLock();
            if (
                activeTabId === "tab-pocket" &&
                P.getUnlockedAccount() &&
                C.isSessionUnlocked() &&
                !P.isPocketActionBusy() &&
                (Date.now() - P.getLastPocketSyncAt()) >= POCKET_BG_SYNC_INTERVAL_MS
            ) {
                P.refreshPocketState(false).catch(() => {});
            }
        }, POCKET_BG_TICK_MS);
    }

    async function bootApp() {
        const C = core();
        const P = pocket();

        P.initTactilePressEngine();
        P.updateAirgapBar();
        loadPosChimePreference();

        await ensureDrawersModuleLoaded();
        await C.runCoreSelfTest();

        drawers().initDrawersEvents();
        P.loadSavedShopsFromStorage();
        P.loadSavedZapPeersFromStorage();

        // Restore saved Pocket Station URL (defaults to Genesis Station #1)
        const storedPocketUrl = P.readStorageStr(P.POCKET_STATION_KEY);
        let initPocketUrl = P.DEFAULT_STATION_URL;
        if (storedPocketUrl) {
            try { initPocketUrl = C.normalizeStationUrl(storedPocketUrl, true); } catch (e) {}
        }
        P.setActivePocketStationUrl(initPocketUrl);
        const pocketStInp = P.byId("pocket-station-input");
        if (pocketStInp) pocketStInp.value = initPocketUrl;
        P.renderSavedShopsBar();

        // Restore saved POS Station URL
        const storedPosUrl = P.readStorageStr(P.POS_STATION_KEY);
        activePosStationUrl = P.DEFAULT_STATION_URL;
        if (storedPosUrl) {
            try { activePosStationUrl = C.normalizeStationUrl(storedPosUrl, true); } catch (e) {}
        }
        const posStInp = P.byId("pos-station-input");
        if (posStInp) posStInp.value = activePosStationUrl;

        ensurePosStageControls();
        bindEvents();
        P.showPocketEntryOrUnlockScreen();

        // Pre-warm SHA-256 verified BIP-39 dictionary in parallel
        C.ensureWordlistReady()
            .then(() => P.updateAirgapBar())
            .catch(() => P.updateAirgapBar());

        await inspectIncomingDeepLink(true);

        if (navigator.onLine) {
            P.connectPocketStation(initPocketUrl, true, false).catch(() => {});
            if (activeTabId === "tab-merchant" && !posStationInfo) {
                connectPosStation(activePosStationUrl, false).catch(() => {});
            }
        }
    }

    const onBootError = (err) => {
        if (window.NahPayPocket) {
            window.NahPayPocket.showPocketNotice(
                "🚨 Startup cryptographic self-test failed: " + window.NahPayPocket.esc((err && err.message) || "Unknown error"),
                true,
                true
            );
        }
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => {
            bootApp().catch(onBootError);
        });
    } else {
        bootApp().catch(onBootError);
    }
})();
