// nah-pay-forum.js (v6.8.7) — Layer 3B: Free-Speech Signal Forum, 4-Mode Feed, Search/Pagination, Permalink Threads, Nested Comments & Direct Zaps

(function () {
    "use strict";

    const BUILD_ID = "6.8";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js & nah-pay-pocket.js) must load before nah-pay-forum.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-forum.js");

    const FORUM_PAGE_LIMIT = 20;
    const FORUM_REFRESH_TTL_MS = 15000;
    const FORUM_MAX_COMMENT_DEPTH = 6;
    const VALID_SORTS = new Set(["hot", "new", "top", "genesis"]);
    const FORUM_ITEM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
    const RICH_TOKEN_RE = /https?:\/\/[^\s<>"'`]+|#post:[a-z0-9_-]+(?::[a-z0-9_-]+)?|#?nah:(?:\/\/)?bc1p[a-z0-9]{11,87}(?:\?[^\s<>"'`]*)?/gi;

    const byId = P.byId;
    const esc = P.esc;

    let appBridge = null;

    // --- 1. FORUM FEED & THREAD RUNTIME STATE ---
    let activeSort = "hot";
    let activeSearchQuery = "";
    let pinnedGenesisExpanded = false;
    let userToggledPinned = false;

    let pinnedPosts = [];
    let feedPosts = [];
    let feedTotalPosts = 0;
    let feedHasMore = false;
    let feedNextOffset = 0;

    let boardStationUrl = "";
    let minZapNah = 100;
    let minPostZapNah = 100000;
    let minCommentZapNah = 1000;
    let maxPostBodyChars = Number(P.SIGNAL_POST_MAX_BODY_CHARS || 50000);
    let maxCommentBodyChars = Number(P.SIGNAL_COMMENT_MAX_BODY_CHARS || 17000);
    let boardLastFetchedAt = 0;
    let boardFetchSeq = 0;
    let loadMoreInFlight = false;

    const expandedFeedBodies = new Set();

    let activeThreadPostId = "";
    let activeThreadHighlightCommentId = "";
    let activeThreadPost = null;
    let activeThreadComments = [];
    let activeReplyTarget = null;
    let threadFetchSeq = 0;
    let savedFeedScrollY = null;
    let sessionAuthorTag = "";

    const isPersonalUnlocked = () => Boolean(
        appBridge && typeof appBridge.isPersonalPocketUnlocked === "function"
            ? appBridge.isPersonalPocketUnlocked()
            : (P.getUnlockedAccount() && K.isSessionUnlocked() && !P.isColdRegisterUnlocked() && !P.getUnlockedInternalAddressReason())
    );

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

    const isZapsTabActive = () => Boolean(
        !appBridge || typeof appBridge.getActiveTabId !== "function" || appBridge.getActiveTabId() === "tab-zaps"
    );

    const showForumNotice = (htmlMsg, isError = false, scrollIntoView = false) =>
        P.setNoticeBox("signal-board-notice", htmlMsg, isError, scrollIntoView ? "always" : "none");
    const hideForumNotice = () => P.setNoticeBox("signal-board-notice", "");

    // --- 2. PERMALINK PARSER, URL BUILDER & XSS-SAFE RICH LINKIFIER ---
    function parseForumHashRoute(rawHash) {
        let s = String(rawHash ?? "").trim().replace(/^#+/, "").trim();
        if (!s) return null;
        if (/^post%3a/i.test(s)) {
            try { s = decodeURIComponent(s); } catch (e) {}
        }
        if (!/^post:/i.test(s)) return null;
        const parts = s.split(":");
        if (parts.length < 2 || parts.length > 3) return null;
        const pid = parts[1].trim().toLowerCase();
        const cid = parts.length === 3 ? parts[2].trim().toLowerCase() : "";
        if (!FORUM_ITEM_ID_RE.test(pid)) return null;
        if (cid && !FORUM_ITEM_ID_RE.test(cid)) return null;
        return { postId: pid, commentId: cid };
    }

    function buildForumHash(postId, commentId = "") {
        const pid = K.normLower(postId);
        const cid = K.normLower(commentId);
        if (!FORUM_ITEM_ID_RE.test(pid)) return "#zaps";
        return `#post:${pid}${cid && FORUM_ITEM_ID_RE.test(cid) ? ":" + cid : ""}`;
    }

    function buildForumPermalinkUrl(postId, commentId = "") {
        const hash = buildForumHash(postId, commentId);
        let base = "https://pay.nahkahmotors.com/";
        try {
            const loc = window.location;
            if (loc && (loc.protocol === "https:" || loc.protocol === "http:")) {
                const cleanPath = String(loc.pathname || "/").replace(/\/index\.html?$/i, "/");
                base = `${loc.origin}${cleanPath.startsWith("/") ? cleanPath : "/" + cleanPath}`;
            }
        } catch (e) {}
        return `${base}${hash}`;
    }

    function syncBrowserForumHash(hashStr) {
        if (!isZapsTabActive()) return;
        try {
            if (window.history && typeof window.history.replaceState === "function" && window.location.hash !== hashStr) {
                window.history.replaceState(null, "", `${window.location.pathname || "/"}${hashStr}`);
            }
        } catch (e) {}
    }

    function splitTokenTrailingPunct(rawToken) {
        let core = String(rawToken || "");
        let tail = "";
        while (core.length > 0) {
            const last = core[core.length - 1];
            if (/[.,;:!?]/.test(last)) {
                tail = last + tail;
                core = core.slice(0, -1);
                continue;
            }
            if (last === ")" && core.split(")").length > core.split("(").length) {
                tail = last + tail;
                core = core.slice(0, -1);
                continue;
            }
            if (last === "]" && core.split("]").length > core.split("[").length) {
                tail = last + tail;
                core = core.slice(0, -1);
                continue;
            }
            break;
        }
        return { core, tail };
    }

    function renderRichTokenHtml(token) {
        if (/^#post:/i.test(token)) {
            const route = parseForumHashRoute(token);
            if (route) {
                const cmtAttr = route.commentId ? ` data-signal-focus-comment="${esc(route.commentId)}"` : "";
                return `<a href="${esc(buildForumHash(route.postId, route.commentId))}" class="signal-rich-link" data-signal-open-thread="${esc(route.postId)}"${cmtAttr}>${esc(token)}</a>`;
            }
        }

        if (/^#?nah:/i.test(token)) {
            try {
                const dec = K.decodeNahPaymentUri(token, P.getActivePocketStationUrl(), true);
                if (!K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo())) {
                    return `<a href="#${esc(dec.nah_uri)}" class="signal-rich-link" data-zap-addr="${esc(dec.nah_uri)}">⚡ ${esc(token)}</a>`;
                }
            } catch (e) {}
            return esc(token);
        }

        if (/^https?:\/\//i.test(token)) {
            let u;
            try { u = new URL(token); } catch (e) { return esc(token); }
            if (u.username || u.password) return esc(token);
            const scheme = u.protocol.toLowerCase();
            const allowHttpLoop = scheme === "http:" && K.isLoopbackStationUrl(P.getActivePocketStationUrl());
            if (scheme !== "https:" && !allowHttpLoop) return esc(token);

            if (u.hash && u.hash.length > 1) {
                const threadRoute = parseForumHashRoute(u.hash);
                if (threadRoute) {
                    const cmtAttr = threadRoute.commentId ? ` data-signal-focus-comment="${esc(threadRoute.commentId)}"` : "";
                    return `<a href="${esc(buildForumHash(threadRoute.postId, threadRoute.commentId))}" class="signal-rich-link" data-signal-open-thread="${esc(threadRoute.postId)}"${cmtAttr}>${esc(token)}</a>`;
                }
                if (/^#(?:nah|bitcoin)(?::|%3a)/i.test(u.hash)) {
                    try {
                        const dec = K.decodeNahPaymentUri(token, P.getActivePocketStationUrl(), true);
                        if (!K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo())) {
                            return `<a href="#${esc(dec.nah_uri)}" class="signal-rich-link" data-zap-addr="${esc(dec.nah_uri)}">⚡ ${esc(token)}</a>`;
                        }
                    } catch (e) {}
                }
            }
            return `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer" class="signal-rich-link">${esc(token)}</a>`;
        }

        return esc(token);
    }

    function formatForumRichTextHtml(rawText) {
        const src = String(rawText ?? "");
        if (!src) return "";
        RICH_TOKEN_RE.lastIndex = 0;
        let out = "";
        let lastIdx = 0;
        let m;
        while ((m = RICH_TOKEN_RE.exec(src)) !== null) {
            if (m.index > lastIdx) out += esc(src.slice(lastIdx, m.index));
            const { core, tail } = splitTokenTrailingPunct(m[0]);
            out += core ? (renderRichTokenHtml(core) + esc(tail)) : esc(m[0]);
            lastIdx = m.index + m[0].length;
        }
        if (lastIdx < src.length) out += esc(src.slice(lastIdx));
        return out;
    }

    function sanitizeExternalPostUrl(rawExt) {
        const s = String(rawExt || "").trim();
        if (!s) return "";
        try {
            const u = new URL(s);
            if (u.username || u.password) return "";
            const scheme = u.protocol.toLowerCase();
            if (scheme === "https:") return u.href;
            if (scheme === "http:" && K.isLoopbackStationUrl(P.getActivePocketStationUrl())) return u.href;
        } catch (e) {}
        return "";
    }

    // --- 3. CHARACTER COUNTERS, STAMP LABELS & FAUCET BUTTON SYNC ---
    const countCodepoints = (str) => Array.from(String(str ?? "")).length;

    function updateCharCounterUi(textareaId, counterId, maxChars) {
        const ta = byId(textareaId);
        const cntEl = byId(counterId);
        if (!ta || !cntEl) return;
        const used = countCodepoints(ta.value);
        cntEl.textContent = `${used.toLocaleString("en-US")} / ${maxChars.toLocaleString("en-US")}`;
        cntEl.className = "mono fs-xs " + (used > maxChars ? "txt-purple fw-700" : (used > Math.floor(maxChars * 0.92) ? "txt-gold" : "txt-muted"));
    }

    function syncForumCostLabels() {
        const minPostLbl = byId("signal-min-post-zap-lbl");
        if (minPostLbl) minPostLbl.textContent = K.formatNahInt(minPostZapNah);
        const pubPostBtn = byId("btn-submit-signal-post");
        if (pubPostBtn && !pubPostBtn.disabled) {
            pubPostBtn.textContent = `⚡ PAY ${minPostZapNah.toLocaleString("en-US")} nahs & PUBLISH TOPIC`;
        }

        const minCmtLbl = byId("signal-min-comment-zap-lbl");
        if (minCmtLbl) minCmtLbl.textContent = K.formatNahInt(minCommentZapNah);
        const cmtCostLbl = byId("signal-comment-cost-lbl");
        if (cmtCostLbl) cmtCostLbl.textContent = K.formatNahInt(minCommentZapNah);
        const pubCmtBtn = byId("btn-submit-signal-comment");
        if (pubCmtBtn && !pubCmtBtn.disabled) {
            pubCmtBtn.textContent = `💬 PAY ${minCommentZapNah.toLocaleString("en-US")} nahs & POST COMMENT`;
        }

        updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
        updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
    }

    function syncFaucetButton() {
        const btn = byId("btn-board-try-faucet");
        if (!btn || btn.disabled) return;
        if (isPersonalUnlocked()) {
            const bal = P.getPocketBalanceBig();
            if (bal > 0n) {
                btn.className = "zap-mini-btn";
                btn.textContent = `⚡ POCKET: ${K.formatNahInt(bal)}`;
            } else {
                btn.className = "zap-inline-btn";
                btn.textContent = "🎁 CLAIM 150,000 FREE nahs";
            }
        } else if (K.hasStoredVault()) {
            btn.className = "zap-inline-btn";
            btn.textContent = "🔓 UNLOCK POCKET TO ZAP";
        } else {
            btn.className = "zap-inline-btn";
            btn.textContent = "🎁 GET 150,000 FREE nahs";
        }
    }

    function applyForumHeaderMeta(data, stUrl) {
        if (!data || typeof data !== "object") return;
        boardStationUrl = stUrl;
        minZapNah = Math.max(1, Math.floor(Number(data.min_zap_nah || minZapNah || 100)));
        minPostZapNah = Math.max(1, Math.floor(Number(data.min_post_zap_nah || minPostZapNah || 100000)));
        minCommentZapNah = Math.max(1, Math.floor(Number(data.min_comment_zap_nah || minCommentZapNah || 1000)));
        if (Number(data.max_post_body_chars) >= 1000) maxPostBodyChars = Math.floor(Number(data.max_post_body_chars));
        if (Number(data.max_comment_body_chars) >= 500) maxCommentBodyChars = Math.floor(Number(data.max_comment_body_chars));
        syncForumCostLabels();
    }

    function syncCachedPostRecord(updatedPost) {
        if (!updatedPost || !updatedPost.post_id) return;
        const pid = updatedPost.post_id;
        for (const arr of [feedPosts, pinnedPosts]) {
            const idx = arr.findIndex((p) => p && p.post_id === pid);
            if (idx >= 0) {
                const prev = arr[idx];
                const keepTrunc = Boolean(prev.body_truncated && !updatedPost.body_truncated && prev.body_md);
                arr[idx] = keepTrunc
                    ? { ...updatedPost, body_md: prev.body_md, body_truncated: true }
                    : updatedPost;
            }
        }
        if (activeThreadPost && activeThreadPost.post_id === pid) {
            const keepFullBody = Boolean(updatedPost.body_truncated && !activeThreadPost.body_truncated && activeThreadPost.body_md);
            activeThreadPost = keepFullBody
                ? { ...updatedPost, body_md: activeThreadPost.body_md, body_truncated: false }
                : updatedPost;
        }
    }

    function findCachedPost(postId) {
        const pid = K.normLower(postId);
        return (activeThreadPost && activeThreadPost.post_id === pid ? activeThreadPost : null)
            || feedPosts.find((p) => p && p.post_id === pid)
            || pinnedPosts.find((p) => p && p.post_id === pid)
            || null;
    }

    // --- 4. CARD RENDERERS (POST CARDS, PINNED GENESIS & NESTED COMMENT TREE) ---
    function renderZapBarHtml({ itemKind, itemId, authorAddr, isMine, preset1, preset2 }) {
        if (isMine) {
            return `<span class="mono fs-xs fw-700 txt-blue">✓ Zaps go to your Pocket</span>`;
        }
        const dataAttr = itemKind === "comment" ? "data-signal-zap-comment" : "data-signal-zap-post";
        const customAttr = itemKind === "comment" ? "data-signal-zap-comment-custom" : "data-signal-zap-post-custom";
        return `
            <div class="signal-zap-bar">
                <button type="button" class="signal-zap-btn" ${dataAttr}="${esc(itemId)}" data-signal-zap-recip="${esc(authorAddr)}" data-signal-zap-amt="${preset1}">⚡ +${esc(preset1.toLocaleString("en-US"))}</button>
                <button type="button" class="signal-zap-btn" ${dataAttr}="${esc(itemId)}" data-signal-zap-recip="${esc(authorAddr)}" data-signal-zap-amt="${preset2}">⚡ +${esc(preset2.toLocaleString("en-US"))}</button>
                <button type="button" class="zap-mini-btn" ${customAttr}="${esc(itemId)}" data-signal-zap-recip="${esc(authorAddr)}" title="Send a custom nahs tip">⚡ OTHER</button>
            </div>
        `;
    }

    function renderSignalPostCardHtml(post, { isThreadHero = false } = {}) {
        const pid = String((post && post.post_id) || "").trim();
        const isSeeded = Boolean(post && post.is_seeded);
        const epNum = (post && post.episode_num !== null && post.episode_num !== undefined) ? Number(post.episode_num) : null;
        const authorAddr = K.normLower(post && post.author_address);
        const myAddr = (P.getUnlockedAccount() && P.getUnlockedAccount().address) || "";
        const isMine = Boolean(myAddr && authorAddr === myAddr);
        const stUrl = boardStationUrl || P.getActivePocketStationUrl();
        const stAttr = stUrl ? ` data-inspect-station="${esc(stUrl)}"` : "";

        const timeTxt = post && post.created_at ? ` • ${P.formatLocalTime(post.created_at)}` : "";
        const badgeHtml = (isSeeded && epNum !== null)
            ? `<span class="signal-ep-badge">📡 EPISODE ${esc(epNum)} • GENESIS SERIES</span>`
            : `<span class="signal-ep-badge community-badge">⚡ ${esc((post && post.author_tag) || "@anon")} • ${P.shortAddress(authorAddr)}${isMine ? " (YOU)" : ""}${esc(timeTxt)}</span>`;

        const totZappedBig = K.nahBig(post && post.total_zapped_nah);
        const zapCnt = Math.max(0, Math.floor(Number((post && post.zap_count) || 0)));
        const cmtCnt = Math.max(0, Math.floor(Number((post && post.comment_count) || 0)));
        const lastTid = K.normLower(post && post.last_zap_transfer_id);
        const lastRcptChip = K.isHexStr(lastTid, 32)
            ? ` <button type="button" class="receipt-code-tag" data-inspect-query="${esc(lastTid)}"${stAttr} title="View latest zap receipt">${esc(K.formatReceiptMatchCode(lastTid))} ✓</button>`
            : "";

        const safeExtUrl = sanitizeExternalPostUrl(post && post.ext_url);
        const rawBody = String((post && post.body_md) || "").trim();
        const hasBody = Boolean(rawBody);
        const isTrunc = Boolean(post && post.body_truncated);
        const bodyCharLen = Math.max(countCodepoints(rawBody), Math.floor(Number((post && post.body_char_len) || 0)));

        const preset1 = Math.max(1, Math.floor(Number(minZapNah || 100)));
        const preset2 = Math.max(preset1 * 10, 1000);

        const titleHtml = isThreadHero
            ? `<h3 class="signal-post-title">${esc((post && post.title) || "")}</h3>`
            : `<button type="button" class="signal-title-btn" data-signal-open-thread="${esc(pid)}">${esc((post && post.title) || "")}</button>`;

        const rawSummary = String((post && post.summary) || "").trim();
        const showSummary = Boolean(rawSummary && (!isThreadHero || !hasBody || !rawBody.startsWith(rawSummary.replace(/…$/, ""))));
        const summaryHtml = showSummary ? `<p class="signal-post-summary">${formatForumRichTextHtml(rawSummary)}</p>` : "";

        let bodyBlockHtml = "";
        if (isThreadHero) {
            if (hasBody) {
                bodyBlockHtml = `<div class="signal-post-body is-thread-full">${formatForumRichTextHtml(rawBody)}</div>`;
            }
        } else if (hasBody && !isTrunc) {
            const isOpen = expandedFeedBodies.has(pid);
            bodyBlockHtml = `<div class="signal-post-body${isOpen ? " is-open" : ""}">${formatForumRichTextHtml(rawBody)}</div>`;
        } else if (hasBody && isTrunc && expandedFeedBodies.has(pid)) {
            bodyBlockHtml = `<div class="signal-post-body is-open">${formatForumRichTextHtml(rawBody)}</div>`;
        }

        const leftActions = [];
        if (!isThreadHero) {
            leftActions.push(
                `<button type="button" class="zap-inline-btn" data-signal-open-thread="${esc(pid)}">💬 ${esc(cmtCnt.toLocaleString("en-US"))} ${cmtCnt === 1 ? "COMMENT" : "COMMENTS"}</button>`
            );
            if (hasBody) {
                if (isTrunc) {
                    leftActions.push(
                        `<button type="button" class="zap-mini-btn" data-signal-open-thread="${esc(pid)}">📖 FULL POST (${esc(bodyCharLen.toLocaleString("en-US"))} CHARS) &rarr;</button>`
                    );
                } else {
                    const isOpen = expandedFeedBodies.has(pid);
                    leftActions.push(
                        `<button type="button" class="zap-mini-btn" data-toggle-signal-body="${esc(pid)}">${isOpen ? "▲ HIDE TEXT" : "📖 QUICK READ"}</button>`
                    );
                }
            }
            leftActions.push(
                `<button type="button" class="zap-mini-btn" data-signal-share-post="${esc(pid)}" title="Copy permanent link to this topic">🔗 SHARE</button>`
            );
        }
        if (safeExtUrl) {
            leftActions.push(
                `<a href="${esc(safeExtUrl)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn">${isSeeded ? "🔗 SN ARCHIVE ↗" : "🔗 OPEN LINK ↗"}</a>`
            );
        }
        if (K.isValidP2trAddress(authorAddr)) {
            leftActions.push(
                `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(authorAddr)}"${stAttr} title="Inspect author wallet on Station">🔎 AUTHOR</button>`
            );
        }

        return `
            <article class="signal-post-card${isSeeded ? " signal-seeded" : ""}">
                <div class="signal-post-head">
                    ${badgeHtml}
                    <div class="btn-row">
                        <span class="signal-score-pill">⚡ ${esc(K.formatNahInt(totZappedBig))} • ${esc(zapCnt.toLocaleString("en-US"))} ${zapCnt === 1 ? "zap" : "zaps"}</span>${lastRcptChip}
                    </div>
                </div>
                ${titleHtml}
                ${summaryHtml}
                ${bodyBlockHtml}
                <div class="signal-post-foot">
                    <div class="btn-row">${leftActions.join("")}</div>
                    ${renderZapBarHtml({ itemKind: "post", itemId: pid, authorAddr, isMine, preset1, preset2 })}
                </div>
            </article>
        `;
    }

    function orderThreadedComments(comments) {
        const list = Array.isArray(comments) ? comments.filter((c) => c && c.comment_id) : [];
        if (list.length <= 1) return list.map((c) => ({ comment: c, visualDepth: Math.min(FORUM_MAX_COMMENT_DEPTH, Math.max(0, Number(c.depth || 0))) }));

        const byIdMap = new Map();
        for (const c of list) byIdMap.set(c.comment_id, c);

        const childrenMap = new Map();
        const roots = [];
        for (const c of list) {
            const pId = String(c.parent_id || "").trim();
            if (pId && pId !== c.comment_id && byIdMap.has(pId)) {
                let arr = childrenMap.get(pId);
                if (!arr) { arr = []; childrenMap.set(pId, arr); }
                arr.push(c);
            } else {
                roots.push(c);
            }
        }

        const cmpSiblings = (a, b) => {
            const za = K.nahBig(a.total_zapped_nah);
            const zb = K.nahBig(b.total_zapped_nah);
            if (za !== zb) return za > zb ? -1 : 1;
            return Number(a.created_at || 0) - Number(b.created_at || 0);
        };
        roots.sort(cmpSiblings);
        for (const arr of childrenMap.values()) arr.sort(cmpSiblings);

        const ordered = [];
        const visited = new Set();
        const walk = (node, depth) => {
            if (!node || visited.has(node.comment_id)) return;
            visited.add(node.comment_id);
            ordered.push({ comment: node, visualDepth: Math.min(FORUM_MAX_COMMENT_DEPTH, depth) });
            const kids = childrenMap.get(node.comment_id);
            if (kids) {
                for (const child of kids) walk(child, depth + 1);
            }
        };
        for (const r of roots) walk(r, 0);
        for (const c of list) {
            if (!visited.has(c.comment_id)) walk(c, Math.min(FORUM_MAX_COMMENT_DEPTH, Math.max(0, Number(c.depth || 0))));
        }
        return ordered;
    }

    function renderThreadViewDom() {
        const postSlot = byId("signal-thread-post-slot");
        const headingEl = byId("signal-comments-heading");
        const listEl = byId("signal-comments-list");
        if (!postSlot || !listEl) return;

        syncFaucetButton();
        syncForumCostLabels();

        if (!activeThreadPost) {
            P.setHtmlIfChanged(postSlot, `<div class="fs-sm txt-muted text-center">Loading full topic &amp; comments...</div>`);
            if (headingEl) headingEl.textContent = "💬 COMMENTS (0)";
            P.setHtmlIfChanged(listEl, "");
            return;
        }

        P.setHtmlIfChanged(postSlot, renderSignalPostCardHtml(activeThreadPost, { isThreadHero: true }));

        const ordered = orderThreadedComments(activeThreadComments);
        const totalCnt = Math.max(ordered.length, Math.floor(Number(activeThreadPost.comment_count || 0)));
        if (headingEl) headingEl.textContent = `💬 COMMENTS (${totalCnt.toLocaleString("en-US")})`;

        if (ordered.length === 0) {
            P.setHtmlIfChanged(
                listEl,
                `<div class="fs-sm txt-muted text-center">No comments yet — be the first to reply above (${esc(K.formatNahInt(minCommentZapNah))} stamp; works immediately with free starter nahs).</div>`
            );
            return;
        }

        const pid = activeThreadPost.post_id;
        const postAuthor = K.normLower(activeThreadPost.author_address);
        const myAddr = (P.getUnlockedAccount() && P.getUnlockedAccount().address) || "";
        const stUrl = boardStationUrl || P.getActivePocketStationUrl();
        const stAttr = stUrl ? ` data-inspect-station="${esc(stUrl)}"` : "";
        const preset1 = Math.max(1, Math.floor(Number(minZapNah || 100)));
        const preset2 = Math.max(preset1 * 10, 1000);

        const byCommentId = new Map(activeThreadComments.map((c) => [c.comment_id, c]));

        const commentsHtml = ordered.map(({ comment: cmt, visualDepth }) => {
            const cid = String(cmt.comment_id || "").trim();
            const cmtAuthor = K.normLower(cmt.author_address);
            const isMine = Boolean(myAddr && cmtAuthor === myAddr);
            const isOp = Boolean(postAuthor && cmtAuthor === postAuthor && !activeThreadPost.is_seeded);
            const isHighlighted = Boolean(activeThreadHighlightCommentId && cid === activeThreadHighlightCommentId);
            const totZappedBig = K.nahBig(cmt.total_zapped_nah);
            const zapCnt = Math.max(0, Math.floor(Number(cmt.zap_count || 0)));
            const lastTid = K.normLower(cmt.last_zap_transfer_id);
            const lastRcptChip = K.isHexStr(lastTid, 32)
                ? ` <button type="button" class="receipt-code-tag" data-inspect-query="${esc(lastTid)}"${stAttr} title="View latest comment zap receipt">${esc(K.formatReceiptMatchCode(lastTid))} ✓</button>`
                : "";

            const parentCmt = cmt.parent_id ? byCommentId.get(cmt.parent_id) : null;
            const parentTagHtml = parentCmt
                ? ` <span class="mono fs-xs txt-blue">↳ ${esc(parentCmt.author_tag || "@anon")}</span>`
                : "";

            const scoreHtml = totZappedBig > 0n
                ? `<span class="signal-score-pill">⚡ ${esc(K.formatNahInt(totZappedBig))} • ${esc(zapCnt.toLocaleString("en-US"))}</span>`
                : "";

            return `
                <div id="signal-cmt-${esc(cid)}" class="signal-comment-card${isHighlighted ? " is-highlighted" : ""}" style="--cmt-depth: ${visualDepth};">
                    <div class="signal-comment-head">
                        <div class="btn-row">
                            <strong class="fs-sm">${esc(cmt.author_tag || "@anon")}</strong>
                            ${isOp ? `<span class="signal-op-badge">OP</span>` : ""}
                            ${parentTagHtml}
                            <span class="mono fs-xs txt-muted">• ${P.shortAddress(cmtAuthor)}${isMine ? " (YOU)" : ""} • ${esc(P.formatLocalTime(cmt.created_at))}</span>
                        </div>
                        <div class="btn-row">${scoreHtml}${lastRcptChip}</div>
                    </div>
                    <div class="signal-comment-body">${formatForumRichTextHtml(cmt.body_md)}</div>
                    <div class="signal-comment-foot">
                        <div class="btn-row">
                            <button type="button" class="zap-mini-btn" data-signal-reply-comment="${esc(cid)}" data-signal-reply-tag="${esc(cmt.author_tag || "@anon")}">↩ REPLY</button>
                            <button type="button" class="zap-mini-btn" data-signal-share-post="${esc(pid)}" data-signal-share-comment="${esc(cid)}" title="Copy direct link to this comment">🔗 LINK</button>
                            ${K.isValidP2trAddress(cmtAuthor) ? `<button type="button" class="zap-mini-btn" data-inspect-query="${esc(cmtAuthor)}"${stAttr} title="Inspect commenter wallet">🔎 AUTHOR</button>` : ""}
                        </div>
                        ${renderZapBarHtml({ itemKind: "comment", itemId: cid, authorAddr: cmtAuthor, isMine, preset1, preset2 })}
                    </div>
                </div>
            `;
        }).join("");

        P.setHtmlIfChanged(listEl, commentsHtml);
    }

    function renderFeedViewDom() {
        const listEl = byId("signal-board-list");
        const pinnedWrap = byId("signal-pinned-wrap");
        const pinnedListEl = byId("signal-pinned-list");
        const pinnedChevron = byId("signal-pinned-chevron");
        const moreWrap = byId("signal-feed-more-wrap");
        const moreBtn = byId("btn-signal-load-more");
        const countLbl = byId("signal-feed-count-lbl");
        const clearSearchBtn = byId("btn-signal-search-clear");
        if (!listEl) return;

        syncFaucetButton();
        syncForumCostLabels();

        document.querySelectorAll(".signal-sort-btn[data-signal-sort]").forEach((btn) => {
            btn.classList.toggle("active", btn.getAttribute("data-signal-sort") === activeSort);
        });
        if (clearSearchBtn) {
            clearSearchBtn.style.display = activeSearchQuery ? "inline-flex" : "none";
        }

        const showPinnedBar = activeSort !== "genesis" && !activeSearchQuery && pinnedPosts.length > 0;
        if (pinnedWrap && pinnedListEl) {
            if (!showPinnedBar) {
                pinnedWrap.style.display = "none";
            } else {
                pinnedWrap.style.display = "block";
                const autoOpenForEmptyFeed = !userToggledPinned && feedPosts.length === 0;
                const isOpen = pinnedGenesisExpanded || autoOpenForEmptyFeed;
                const barBtn = byId("btn-toggle-pinned-genesis");
                if (barBtn) {
                    const firstSpan = barBtn.querySelector("span");
                    if (firstSpan) {
                        firstSpan.textContent = `📡 PINNED: GENESIS SERIES (${pinnedPosts.length} ${pinnedPosts.length === 1 ? "EPISODE" : "EPISODES"})`;
                    }
                }
                if (pinnedChevron) pinnedChevron.textContent = isOpen ? "▲ HIDE" : "▼ SHOW";
                pinnedListEl.style.display = isOpen ? "flex" : "none";
                if (isOpen) {
                    P.setHtmlIfChanged(pinnedListEl, pinnedPosts.map((p) => renderSignalPostCardHtml(p)).join(""));
                }
            }
        }

        if (feedPosts.length === 0) {
            const emptyMsg = activeSearchQuery
                ? `No forum topics matched "<strong>${esc(activeSearchQuery)}</strong>".`
                : (activeSort === "genesis"
                    ? "No Genesis Series episodes found on this Station."
                    : "No community topics published yet — tap any <strong>Genesis Episode</strong> above to comment with free nahs, or tap <strong>✍️ NEW TOPIC</strong> to open the first community thread!");
            P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-muted text-center">${emptyMsg}</div>`);
        } else {
            P.setHtmlIfChanged(listEl, feedPosts.map((p) => renderSignalPostCardHtml(p)).join(""));
        }

        if (moreWrap) {
            if (feedHasMore && feedPosts.length > 0) {
                moreWrap.style.display = "block";
                const rem = Math.max(1, feedTotalPosts - feedPosts.length);
                if (moreBtn && !loadMoreInFlight) {
                    moreBtn.textContent = `▼ LOAD MORE TOPICS (${rem.toLocaleString("en-US")} MORE)`;
                }
                if (countLbl) {
                    countLbl.textContent = `Showing ${feedPosts.length.toLocaleString("en-US")} of ${feedTotalPosts.toLocaleString("en-US")} topics`;
                }
            } else {
                moreWrap.style.display = "none";
            }
        }
    }

    function syncReplyBannerUi() {
        const bar = byId("signal-reply-target-bar");
        const lbl = byId("signal-reply-target-lbl");
        const titleEl = byId("signal-comment-compose-title");
        if (!bar) return;
        if (activeReplyTarget && activeReplyTarget.commentId) {
            bar.style.display = "flex";
            if (lbl) lbl.textContent = activeReplyTarget.authorTag || "@anon";
            if (titleEl) titleEl.textContent = "↩ WRITE YOUR REPLY";
        } else {
            bar.style.display = "none";
            if (titleEl) titleEl.textContent = "💬 ADD A COMMENT";
        }
    }

    // --- 5. NETWORK FETCHERS (FEED PAGINATION & FULL-TEXT PERMALINK THREADS) ---
    async function refreshFeed(isManual = false, appendMore = false) {
        const listEl = byId("signal-board-list");
        if (!listEl) return false;
        if (navigator.onLine === false) {
            if (!feedPosts.length && !pinnedPosts.length) {
                P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-purple fw-700 text-center">Reconnect to the internet to load Signal Forum topics.</div>`);
            }
            return false;
        }

        const stUrl = P.getActivePocketStationUrl();
        const reqOffset = appendMore ? feedNextOffset : 0;
        const mySeq = ++boardFetchSeq;

        if (!appendMore && isManual && !feedPosts.length) {
            P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-muted text-center">Loading Signal Forum topics...</div>`);
        }

        try {
            const qs = new URLSearchParams();
            qs.set("sort", activeSort);
            qs.set("limit", String(FORUM_PAGE_LIMIT));
            qs.set("offset", String(reqOffset));
            if (activeSearchQuery) qs.set("q", activeSearchQuery);
            const acc = P.getUnlockedAccount();
            if (acc && acc.address) qs.set("address", acc.address);

            const data = await P.fetchStationJson(stUrl, `/station/v1/board?${qs.toString()}`, 10000);
            if (mySeq !== boardFetchSeq) return false;

            applyForumHeaderMeta(data, stUrl);
            boardLastFetchedAt = Date.now();

            if (Array.isArray(data && data.pinned_posts)) {
                pinnedPosts = data.pinned_posts.slice();
            }
            const pagePosts = Array.isArray(data && data.posts) ? data.posts.slice() : [];
            if (appendMore) {
                const existingIds = new Set(feedPosts.map((p) => p && p.post_id));
                for (const p of pagePosts) {
                    if (p && !existingIds.has(p.post_id)) {
                        existingIds.add(p.post_id);
                        feedPosts.push(p);
                    }
                }
            } else {
                feedPosts = pagePosts;
            }

            feedTotalPosts = Math.max(feedPosts.length, Math.floor(Number((data && data.total_posts) || feedPosts.length)));
            feedNextOffset = reqOffset + pagePosts.length;
            feedHasMore = Boolean(data && data.has_more && pagePosts.length > 0);

            if (!activeThreadPostId) renderFeedViewDom();
            return true;
        } catch (err) {
            if (mySeq === boardFetchSeq && !feedPosts.length) {
                P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-purple fw-700 text-center">Could not load Signal Forum from ${esc(P.formatShopChipLabel(stUrl))}.</div>`);
            }
            return false;
        }
    }

    async function openForumThread(postId, commentId = "", updateHash = true) {
        const cleanPid = K.normLower(postId);
        const cleanCid = K.normLower(commentId);
        if (!FORUM_ITEM_ID_RE.test(cleanPid)) return false;

        if (!isZapsTabActive()) {
            switchTab("tab-zaps", false);
        }
        if (!activeThreadPostId) {
            savedFeedScrollY = window.scrollY;
        }

        const switchingPost = activeThreadPostId !== cleanPid;
        activeThreadPostId = cleanPid;
        activeThreadHighlightCommentId = cleanCid;
        if (switchingPost) {
            activeReplyTarget = null;
            syncReplyBannerUi();
            const cached = findCachedPost(cleanPid);
            activeThreadPost = cached ? { ...cached } : null;
            activeThreadComments = [];
        }

        const composeBox = byId("signal-compose-box");
        const feedView = byId("signal-feed-view");
        const threadView = byId("signal-thread-view");
        if (composeBox) composeBox.style.display = "none";
        if (feedView) feedView.style.display = "none";
        if (threadView) threadView.style.display = "block";

        if (updateHash) syncBrowserForumHash(buildForumHash(cleanPid, cleanCid));
        renderThreadViewDom();

        if (switchingPost && !cleanCid) {
            P.scrollElementIntoViewSmooth("signal-board-card", "start");
        }

        if (navigator.onLine === false) {
            showForumNotice("⚠️ Offline — reconnect to load full thread text and comments.", true);
            return false;
        }

        const stUrl = P.getActivePocketStationUrl();
        const mySeq = ++threadFetchSeq;

        try {
            const acc = P.getUnlockedAccount();
            const qs = acc && acc.address ? `?address=${encodeURIComponent(acc.address)}` : "";
            const data = await P.fetchStationJson(stUrl, `/station/v1/board/post/${encodeURIComponent(cleanPid)}${qs}`, 10000);
            if (mySeq !== threadFetchSeq || activeThreadPostId !== cleanPid) return false;

            applyForumHeaderMeta(data, stUrl);
            activeThreadPost = (data && data.post) || null;
            activeThreadComments = Array.isArray(data && data.comments) ? data.comments.slice() : [];
            if (activeThreadPost) syncCachedPostRecord(activeThreadPost);

            renderThreadViewDom();

            if (activeThreadHighlightCommentId) {
                const targetEl = byId(`signal-cmt-${activeThreadHighlightCommentId}`);
                if (targetEl) P.scrollElementIntoViewSmooth(targetEl, "center");
            }
            return true;
        } catch (err) {
            if (mySeq === threadFetchSeq && activeThreadPostId === cleanPid) {
                showForumNotice("❌ " + esc((err && err.message) || "Could not load forum topic"), true, true);
                if (!activeThreadPost) {
                    closeForumThread(true);
                }
            }
            return false;
        }
    }

    function closeForumThread(updateHash = true) {
        threadFetchSeq++;
        activeThreadPostId = "";
        activeThreadHighlightCommentId = "";
        activeThreadPost = null;
        activeThreadComments = [];
        activeReplyTarget = null;
        syncReplyBannerUi();

        const feedView = byId("signal-feed-view");
        const threadView = byId("signal-thread-view");
        if (threadView) threadView.style.display = "none";
        if (feedView) feedView.style.display = "block";

        if (updateHash) syncBrowserForumHash("#zaps");

        if (!boardLastFetchedAt || boardStationUrl !== P.getActivePocketStationUrl()) {
            refreshFeed(false, false).catch(() => {});
        } else {
            renderFeedViewDom();
        }

        if (savedFeedScrollY !== null && Number.isFinite(savedFeedScrollY)) {
            const y = savedFeedScrollY;
            savedFeedScrollY = null;
            window.scrollTo(0, Math.max(0, y));
        }
    }

    // --- 6. USER ACTIONS (FAUCET, ZAP POST/COMMENT, PUBLISH 50K TOPIC & 17K COMMENT) ---
    async function handleBoardFaucetClick(triggerBtn = null) {
        if (P.isPocketActionBusy()) return;
        primeAudio();
        const btn = triggerBtn || byId("btn-board-try-faucet");

        if (isPersonalUnlocked() && P.getPocketBalanceBig() > 0n) {
            switchTab("tab-pocket", true);
            return;
        }
        if (!(P.getUnlockedAccount() && K.isSessionUnlocked()) && K.hasStoredVault()) {
            switchTab("tab-pocket", true);
            P.showPocketNotice("🔒 Unlock your saved Pocket below first to zap and comment on the Signal Forum.", false, true);
            return;
        }

        const res = await P.handleInstantTestPocketAndClaim(btn, {
            restoreLabel: "🎁 GET 150,000 FREE nahs",
            onStatus: (msg) => showForumNotice(esc(msg), false)
        });
        syncFaucetButton();
        if (activeThreadPostId) renderThreadViewDom();
        else renderFeedViewDom();

        if (res && res.ok) {
            playChime();
            if (res.claimRes) {
                const tid = K.normLower(res.claimRes.receipt && res.claimRes.receipt.transfer_id);
                const stUrl = P.getActivePocketStationUrl();
                showForumNotice(
                    `🎁 <strong>You got ${esc(K.formatNahInt(res.claimRes.amountNahBig))}!</strong> Receipt <button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}" data-inspect-station="${esc(stUrl)}">${esc(res.claimRes.matchCode)} ✓</button> — backed 1-for-1 on the Bitcoin timechain. You can zap posts/comments and post threaded replies (${esc(K.formatNahInt(minCommentZapNah))} each) right away, or open <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">🔐 POCKET</button> to save your wallet with a password!`,
                    false,
                    true
                );
            } else if (res.alreadyFunded) {
                showForumNotice(
                    `✓ Your Pocket is ready (${esc(K.formatNahInt(res.balanceBig))}) — zap any topic or reply in any thread below!`,
                    false
                );
            }
            if (activeThreadPostId) openForumThread(activeThreadPostId, activeThreadHighlightCommentId, false).catch(() => {});
            else refreshFeed(false, false).catch(() => {});
        } else if (res && res.error) {
            showForumNotice("❌ " + esc(res.error), true, true);
        }
    }

    function ensurePocketReadyForForumActionHtml(verbText) {
        if (!isPersonalUnlocked()) {
            return K.hasStoredVault()
                ? `🔒 Unlock your saved Pocket first to ${esc(verbText)}: <button type="button" data-open-tab="tab-pocket" class="zap-inline-btn">🔓 UNLOCK POCKET &rarr;</button>`
                : `🎁 Want to ${esc(verbText)}? Tap <button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 GET 150,000 FREE nahs</button> to open a Pocket in 20 seconds!`;
        }
        if (P.getWalletStateSnap() && P.getPocketBalanceBig() === 0n) {
            return `🎁 Your Pocket balance is <strong>0 nahs</strong> — tap <button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 CLAIM 150,000 FREE nahs</button> (or <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">📥 TOP UP</button>) first.`;
        }
        return "";
    }

    async function handleForumZapClick({ postId = "", commentId = "", recipientAddr, amountStr = "", isCustom = false, btnEl = null }) {
        if (P.isPocketActionBusy()) return;
        primeAudio();

        const isCmt = Boolean(commentId);
        const promptGateHtml = ensurePocketReadyForForumActionHtml(isCmt ? "zap this comment" : "zap this topic");
        if (promptGateHtml) {
            showForumNotice(promptGateHtml, false, true);
            return;
        }

        let amtBig;
        if (isCustom) {
            const defAmt = String(Math.max(1000, minZapNah * 10));
            const rawVal = window.prompt(
                `How many nahs would you like to zap this ${isCmt ? "comment" : "topic"}? (min ${minZapNah.toLocaleString("en-US")}):`,
                defAmt
            );
            if (rawVal === null) return;
            amtBig = K.parseStrictNahAmount(rawVal);
            if (!amtBig) {
                showForumNotice("⚠️ Enter a valid whole-number nahs amount.", true, true);
                return;
            }
        } else {
            amtBig = K.parseStrictNahAmount(amountStr);
            if (!amtBig) return;
        }

        const origText = btnEl ? btnEl.textContent : "";
        try {
            const zapRes = await P.sendDirectBoardZap({
                postId: isCmt ? "" : postId,
                commentId: isCmt ? commentId : "",
                recipientAddress: recipientAddr,
                amountNah: amtBig,
                btnEl
            });
            if (btnEl && origText) btnEl.textContent = origText;

            if (zapRes && zapRes.ok) {
                playChime();
                if (zapRes.boardPost && zapRes.boardPost.post_id) {
                    syncCachedPostRecord(zapRes.boardPost);
                }
                if (zapRes.boardComment && zapRes.boardComment.comment_id) {
                    const cIdx = activeThreadComments.findIndex((c) => c && c.comment_id === zapRes.boardComment.comment_id);
                    if (cIdx >= 0) activeThreadComments[cIdx] = zapRes.boardComment;
                }

                if (activeThreadPostId) renderThreadViewDom();
                else renderFeedViewDom();
                syncFaucetButton();

                const tid = K.normLower(zapRes.receipt && zapRes.receipt.transfer_id);
                const code = K.formatReceiptMatchCode(tid);
                const stUrl = P.getActivePocketStationUrl();
                showForumNotice(
                    `⚡ <strong>Zapped +${esc(K.formatNahInt(amtBig))}!</strong> Receipt <button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}" data-inspect-station="${esc(stUrl)}">${esc(code)} ✓</button> • Left in Pocket: <strong>${esc(K.formatNahInt(zapRes.senderBalanceNah))}</strong>`,
                    false
                );
            }
        } catch (err) {
            if (btnEl && origText) btnEl.textContent = origText;
            showForumNotice("❌ " + esc((err && err.message) || "Could not send zap"), true, true);
        }
    }

    async function handleSubmitTopic() {
        if (P.isPocketActionBusy()) return;
        primeAudio();

        const titleEl = byId("signal-post-title");
        const urlEl = byId("signal-post-url");
        const tagEl = byId("signal-post-tag");
        const bodyEl = byId("signal-post-body");
        const btnEl = byId("btn-submit-signal-post");
        const composeBox = byId("signal-compose-box");

        const rawTag = String((tagEl && tagEl.value) || "").trim();
        if (rawTag) {
            sessionAuthorTag = K.truncateUtf8Str(rawTag, 28);
            const cmtTagEl = byId("signal-comment-tag");
            if (cmtTagEl && !cmtTagEl.value.trim()) cmtTagEl.value = sessionAuthorTag;
        }

        try {
            const res = await P.publishSignalBoardPost({
                title: titleEl ? titleEl.value : "",
                extUrl: urlEl ? urlEl.value : "",
                authorTag: rawTag || sessionAuthorTag || "@anon",
                bodyMd: bodyEl ? bodyEl.value : "",
                minPostZapNah,
                btnEl
            });
            syncForumCostLabels();
            if (res && res.ok) {
                playChime();
                if (titleEl) titleEl.value = "";
                if (urlEl) urlEl.value = "";
                if (bodyEl) bodyEl.value = "";
                updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
                if (composeBox) composeBox.style.display = "none";

                const createdPost = res.post;
                const tid = K.normLower(res.receipt && res.receipt.transfer_id);
                showForumNotice(
                    `✅ <strong>Your Topic Is Live!</strong> Receipt <button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}" data-inspect-station="${esc(P.getActivePocketStationUrl())}">${esc(K.formatReceiptMatchCode(tid))} ✓</button> — tap <strong>🔗 SHARE LINK</strong> below to share your permanent link anywhere.`,
                    false,
                    true
                );
                syncFaucetButton();

                await refreshFeed(false, false);
                if (createdPost && createdPost.post_id) {
                    await openForumThread(createdPost.post_id, "", true);
                }
            }
        } catch (err) {
            syncForumCostLabels();
            showForumNotice("❌ " + esc((err && err.message) || "Could not publish topic"), true, true);
        }
    }

    async function handleSubmitComment() {
        if (P.isPocketActionBusy() || !activeThreadPostId) return;
        primeAudio();

        const promptGateHtml = ensurePocketReadyForForumActionHtml("post a comment");
        if (promptGateHtml) {
            showForumNotice(promptGateHtml, false, true);
            return;
        }

        const tagEl = byId("signal-comment-tag");
        const bodyEl = byId("signal-comment-body");
        const btnEl = byId("btn-submit-signal-comment");

        const rawTag = String((tagEl && tagEl.value) || "").trim();
        if (rawTag) {
            sessionAuthorTag = K.truncateUtf8Str(rawTag, 28);
            const postTagEl = byId("signal-post-tag");
            if (postTagEl && !postTagEl.value.trim()) postTagEl.value = sessionAuthorTag;
        }

        const parentId = (activeReplyTarget && activeReplyTarget.commentId) || "";

        try {
            const res = await P.publishSignalBoardComment({
                postId: activeThreadPostId,
                parentId,
                authorTag: rawTag || sessionAuthorTag || "@anon",
                bodyMd: bodyEl ? bodyEl.value : "",
                minCommentZapNah,
                btnEl
            });
            syncForumCostLabels();
            if (res && res.ok) {
                playChime();
                if (bodyEl) bodyEl.value = "";
                updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
                activeReplyTarget = null;
                syncReplyBannerUi();

                if (res.post) syncCachedPostRecord(res.post);
                else if (activeThreadPost) {
                    activeThreadPost = {
                        ...activeThreadPost,
                        comment_count: Number(activeThreadPost.comment_count || 0) + 1
                    };
                    syncCachedPostRecord(activeThreadPost);
                }

                let newCid = "";
                if (res.comment && res.comment.comment_id) {
                    newCid = res.comment.comment_id;
                    if (!activeThreadComments.some((c) => c && c.comment_id === newCid)) {
                        activeThreadComments.push(res.comment);
                    }
                    activeThreadHighlightCommentId = newCid;
                }

                renderThreadViewDom();
                syncFaucetButton();

                if (newCid) {
                    const newEl = byId(`signal-cmt-${newCid}`);
                    if (newEl) P.scrollElementIntoViewSmooth(newEl, "nearest");
                }

                const tid = K.normLower(res.receipt && res.receipt.transfer_id);
                showForumNotice(
                    `💬 <strong>Comment Posted!</strong> Receipt <button type="button" class="receipt-code-tag" data-inspect-query="${esc(tid)}" data-inspect-station="${esc(P.getActivePocketStationUrl())}">${esc(K.formatReceiptMatchCode(tid))} ✓</button> — readers can zap your comment directly.`,
                    false
                );
            }
        } catch (err) {
            syncForumCostLabels();
            showForumNotice("❌ " + esc((err && err.message) || "Could not post comment"), true, true);
        }
    }

    // --- 7. TAB ACTIVATION, DELEGATED CLICKS & DOM BINDING ---
    function onZapsTabActivated() {
        syncFaucetButton();
        syncForumCostLabels();
        const curSt = P.getActivePocketStationUrl();
        const stationChanged = Boolean(boardStationUrl && boardStationUrl !== curSt);

        if (stationChanged) {
            pinnedPosts = [];
            feedPosts = [];
            boardLastFetchedAt = 0;
            if (activeThreadPostId && !parseForumHashRoute(window.location.hash)) {
                closeForumThread(false);
            }
        }

        if (activeThreadPostId) {
            openForumThread(activeThreadPostId, activeThreadHighlightCommentId, false).catch(() => {});
            return;
        }

        const stale = !boardLastFetchedAt ||
            stationChanged ||
            (Date.now() - boardLastFetchedAt) >= FORUM_REFRESH_TTL_MS;
        if (stale && navigator.onLine !== false) {
            refreshFeed(false, false).catch(() => {});
        } else {
            renderFeedViewDom();
        }
    }

    function handleDelegatedClick(targetEl) {
        if (!targetEl || typeof targetEl.closest !== "function") return false;

        const faucetHit = targetEl.closest("[data-trigger-board-faucet]");
        if (faucetHit) {
            handleBoardFaucetClick(faucetHit);
            return true;
        }

        const sortHit = targetEl.closest("[data-signal-sort]");
        if (sortHit) {
            const nextSort = K.normLower(sortHit.getAttribute("data-signal-sort"));
            if (VALID_SORTS.has(nextSort) && (nextSort !== activeSort || activeThreadPostId)) {
                activeSort = nextSort;
                hideForumNotice();
                if (activeThreadPostId) closeForumThread(true);
                refreshFeed(true, false);
            }
            return true;
        }

        const openThreadHit = targetEl.closest("[data-signal-open-thread]");
        if (openThreadHit) {
            const pid = openThreadHit.getAttribute("data-signal-open-thread") || "";
            const cid = openThreadHit.getAttribute("data-signal-focus-comment") || "";
            if (pid) {
                hideForumNotice();
                openForumThread(pid, cid, true);
            }
            return true;
        }

        const toggleBodyHit = targetEl.closest("[data-toggle-signal-body]");
        if (toggleBodyHit) {
            const pid = toggleBodyHit.getAttribute("data-toggle-signal-body") || "";
            if (pid) {
                if (expandedFeedBodies.has(pid)) expandedFeedBodies.delete(pid);
                else expandedFeedBodies.add(pid);
                renderFeedViewDom();
            }
            return true;
        }

        const shareHit = targetEl.closest("[data-signal-share-post]");
        if (shareHit) {
            const pid = shareHit.getAttribute("data-signal-share-post") || "";
            const cid = shareHit.getAttribute("data-signal-share-comment") || "";
            if (pid) {
                P.copyTextWithFeedback(buildForumPermalinkUrl(pid, cid), shareHit, "✓ LINK COPIED!");
            }
            return true;
        }

        const replyHit = targetEl.closest("[data-signal-reply-comment]");
        if (replyHit) {
            const cid = K.normLower(replyHit.getAttribute("data-signal-reply-comment"));
            const rTag = replyHit.getAttribute("data-signal-reply-tag") || "@anon";
            if (cid) {
                activeReplyTarget = { commentId: cid, authorTag: rTag };
                syncReplyBannerUi();
                const cmtBox = byId("signal-comment-compose-box");
                const cmtTa = byId("signal-comment-body");
                if (cmtBox) P.scrollElementIntoViewSmooth(cmtBox, "nearest");
                if (cmtTa) setTimeout(() => { try { cmtTa.focus({ preventScroll: true }); } catch (e) {} }, 60);
            }
            return true;
        }

        const zapPostHit = targetEl.closest("[data-signal-zap-post]");
        if (zapPostHit) {
            handleForumZapClick({
                postId: zapPostHit.getAttribute("data-signal-zap-post") || "",
                recipientAddr: zapPostHit.getAttribute("data-signal-zap-recip") || "",
                amountStr: zapPostHit.getAttribute("data-signal-zap-amt") || "",
                isCustom: false,
                btnEl: zapPostHit
            });
            return true;
        }

        const zapPostCustomHit = targetEl.closest("[data-signal-zap-post-custom]");
        if (zapPostCustomHit) {
            handleForumZapClick({
                postId: zapPostCustomHit.getAttribute("data-signal-zap-post-custom") || "",
                recipientAddr: zapPostCustomHit.getAttribute("data-signal-zap-recip") || "",
                isCustom: true,
                btnEl: zapPostCustomHit
            });
            return true;
        }

        const zapCmtHit = targetEl.closest("[data-signal-zap-comment]");
        if (zapCmtHit) {
            handleForumZapClick({
                commentId: zapCmtHit.getAttribute("data-signal-zap-comment") || "",
                recipientAddr: zapCmtHit.getAttribute("data-signal-zap-recip") || "",
                amountStr: zapCmtHit.getAttribute("data-signal-zap-amt") || "",
                isCustom: false,
                btnEl: zapCmtHit
            });
            return true;
        }

        const zapCmtCustomHit = targetEl.closest("[data-signal-zap-comment-custom]");
        if (zapCmtCustomHit) {
            handleForumZapClick({
                commentId: zapCmtCustomHit.getAttribute("data-signal-zap-comment-custom") || "",
                recipientAddr: zapCmtCustomHit.getAttribute("data-signal-zap-recip") || "",
                isCustom: true,
                btnEl: zapCmtCustomHit
            });
            return true;
        }

        return false;
    }

    function init(bridge) {
        appBridge = (bridge && typeof bridge === "object") ? bridge : null;

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        bindClick("btn-board-try-faucet", () => handleBoardFaucetClick(byId("btn-board-try-faucet")));
        bindClick("btn-signal-refresh", () => {
            hideForumNotice();
            if (activeThreadPostId) openForumThread(activeThreadPostId, activeThreadHighlightCommentId, false);
            else refreshFeed(true, false);
        });

        bindClick("btn-open-board-compose", () => {
            const box = byId("signal-compose-box");
            if (!box) return;
            const opening = box.style.display !== "block";
            box.style.display = opening ? "block" : "none";
            if (opening) {
                const tagEl = byId("signal-post-tag");
                if (tagEl && !tagEl.value.trim() && sessionAuthorTag) tagEl.value = sessionAuthorTag;
                updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
                const tInp = byId("signal-post-title");
                if (tInp) setTimeout(() => { try { tInp.focus(); } catch (e) {} }, 40);
            }
        });
        bindClick("btn-cancel-signal-post", () => {
            const box = byId("signal-compose-box");
            if (box) box.style.display = "none";
        });
        bindClick("btn-submit-signal-post", handleSubmitTopic);

        const postBodyEl = byId("signal-post-body");
        if (postBodyEl) {
            postBodyEl.oninput = () => updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
        }
        const cmtBodyEl = byId("signal-comment-body");
        if (cmtBodyEl) {
            cmtBodyEl.oninput = () => updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
        }

        const searchInp = byId("signal-search-input");
        const clearSearchBtn = byId("btn-signal-search-clear");
        const triggerSearch = () => {
            const nextQ = K.truncateUtf8Str((searchInp && searchInp.value) || "", 120);
            activeSearchQuery = nextQ;
            if (clearSearchBtn) clearSearchBtn.style.display = nextQ ? "inline-flex" : "none";
            hideForumNotice();
            refreshFeed(true, false);
        };
        if (searchInp) {
            searchInp.oninput = () => {
                if (clearSearchBtn) {
                    clearSearchBtn.style.display = (searchInp.value.trim() || activeSearchQuery) ? "inline-flex" : "none";
                }
                if (!searchInp.value.trim() && activeSearchQuery) {
                    activeSearchQuery = "";
                    refreshFeed(false, false);
                }
            };
            P.bindEnterKey(searchInp, triggerSearch);
        }
        bindClick("btn-signal-search", triggerSearch);
        bindClick("btn-signal-search-clear", () => {
            if (searchInp) searchInp.value = "";
            activeSearchQuery = "";
            if (clearSearchBtn) clearSearchBtn.style.display = "none";
            hideForumNotice();
            refreshFeed(true, false);
        });

        bindClick("btn-toggle-pinned-genesis", () => {
            const autoOpenNow = !userToggledPinned && feedPosts.length === 0;
            userToggledPinned = true;
            pinnedGenesisExpanded = !(pinnedGenesisExpanded || autoOpenNow);
            renderFeedViewDom();
        });

        bindClick("btn-signal-load-more", () => {
            if (loadMoreInFlight || !feedHasMore) return;
            const btn = byId("btn-signal-load-more");
            loadMoreInFlight = true;
            P.withButtonBusy(btn, "⏳ LOADING MORE...", async () => {
                await refreshFeed(false, true);
            }).finally(() => {
                loadMoreInFlight = false;
                renderFeedViewDom();
            });
        });

        bindClick("btn-signal-back-feed", () => {
            hideForumNotice();
            closeForumThread(true);
        });
        bindClick("btn-signal-copy-permalink", () => {
            if (!activeThreadPostId) return;
            const btn = byId("btn-signal-copy-permalink");
            P.copyTextWithFeedback(
                buildForumPermalinkUrl(activeThreadPostId, activeThreadHighlightCommentId),
                btn,
                "✓ LINK COPIED!"
            );
        });
        bindClick("btn-signal-refresh-thread", () => {
            hideForumNotice();
            if (activeThreadPostId) openForumThread(activeThreadPostId, activeThreadHighlightCommentId, false);
        });
        bindClick("btn-cancel-comment-reply", () => {
            activeReplyTarget = null;
            syncReplyBannerUi();
        });
        bindClick("btn-submit-signal-comment", handleSubmitComment);

        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, () => {
            if (!P.getUnlockedAccount()) sessionAuthorTag = "";
            syncFaucetButton();
            if (activeThreadPostId) renderThreadViewDom();
            else if (feedPosts.length || pinnedPosts.length) renderFeedViewDom();
        });
        window.addEventListener(P.EVT_FAUCET_CLAIMED, () => {
            syncFaucetButton();
            if (activeThreadPostId) renderThreadViewDom();
            else if (feedPosts.length || pinnedPosts.length) renderFeedViewDom();
        });

        syncForumCostLabels();
        syncFaucetButton();
    }

    window.NahPayForum = Object.freeze({
        BUILD_ID,
        init,
        parseForumHashRoute,
        buildForumHash,
        buildForumPermalinkUrl,
        openForumThread,
        closeForumThread,
        onZapsTabActivated,
        syncFaucetButton,
        handleDelegatedClick,
        getActiveThreadPostId: () => activeThreadPostId
    });
})();
