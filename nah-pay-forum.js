// nah-pay-forum.js (v6.9.2) — Layer 3B: Free-Speech Forum, Atomic 1-Step Stamps, Strict Receipt Verification, Escaped Markdown, Upfront Topic Gate, /p/<id> Share Links & Nested Threads

(function () {
    "use strict";

    const BUILD_ID = "6.9.2";
    const K = window.NahPayKeys;
    const P = window.NahPayPocket;
    if (!K || typeof K.runSelfTest !== "function" || typeof K.assertBuildVersion !== "function" || !P) {
        throw new Error("Wallet modules (nah-pay-keys.js, nah-pay-core.js & nah-pay-pocket.js) must load before nah-pay-forum.js.");
    }
    K.assertBuildVersion({ BUILD_ID: K.CORE_BUILD_ID }, "nah-pay-core.js");
    K.assertBuildVersion(P, "nah-pay-pocket.js");
    K.assertBuildVersion({ BUILD_ID }, "nah-pay-forum.js");

    const FORUM_PAGE_LIMIT = 20;
    const COMMENT_PAGE_LIMIT = 200;
    const SIGNAL_THREAD_MAX_COMMENTS = 500;
    const FORUM_REFRESH_TTL_MS = 15000;
    const FORUM_MAX_COMMENT_DEPTH = 6;
    const DEFAULT_SIGNAL_POST_MIN_ZAP_NAH = 100000n;
    const DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH = 1000n;
    const SIGNAL_COMMENT_COOLDOWN_SEC = 15;

    const POST_DRAFT_STORAGE_KEY = "nah_pay_forum_post_draft_v1";
    const CMT_DRAFT_KEY_PREFIX = "nah_pay_forum_cmt_draft_v1:";
    const AUTHOR_TAG_SESSION_KEY = "nah_pay_forum_author_tag_v1";

    const VALID_SORTS = new Set(["hot", "new", "top", "genesis", "mine"]);
    const FORUM_ITEM_ID_RE = P.FORUM_ITEM_ID_RE;
    const SHARE_CARD_PATH_RE = /^(.*?)\/(?:station\/v1\/)?p\/([a-z0-9][a-z0-9_-]{1,63})\/?$/i;
    const URL_LIKE_LABEL_RE = /^(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[:/?#]|$)/i;
    const FENCED_CODE_BLOCK_RE = /```(?:[a-z0-9_+-]{0,24})?[ \t]*\n([\s\S]*?)```/gi;
    const INLINE_CODE_SPAN_RE = /`([^`\r\n]{1,320})`/g;
    const RICH_TOKEN_RE = /\[([^\[\]\r\n]{1,160})\]\((https?:\/\/(?:[^\s<>()"'`]|\([^\s<>()"'`]*\))+|#post:[a-z0-9_-]+(?::[a-z0-9_-]+)?(?:@[^\s<>()"'`]+)?|#?nah:(?:\/\/)?bc1p[a-z0-9]{11,87}(?:\?[^\s<>()"'`]*)?)\)|https?:\/\/[^\s<>"'`]+|#post:[a-z0-9_-]+(?::[a-z0-9_-]+)?(?:@[^\s<>"'`]+)?|#?nah:(?:\/\/)?bc1p[a-z0-9]{11,87}(?:\?[^\s<>"'`]*)?/gi;

    const byId = P.byId;
    const esc = P.esc;

    let appBridge = null;

    // --- 1. FORUM HOST, FEED, THREAD, INLINE ZAP, COMMENT CACHE & DRAFT RUNTIME STATE ---
    let forumStationOverride = "";
    let forumHostEditorOpen = false;
    let boardStationUrl = "";
    let boardSupportsShareCards = false;
    let latestBoardFaucetMeta = null;

    let activeSort = "hot";
    let activeSearchQuery = "";
    let pinnedGenesisExpanded = false;
    let userToggledPinned = false;

    let pinnedPosts = [];
    let feedPosts = [];
    let feedTotalPosts = 0;
    let feedHasMore = false;
    let feedNextOffset = 0;

    let minZapNah = 100;
    let minPostZapNah = 100000;
    let minCommentZapNah = 1000;
    let maxPostBodyChars = Number(P.SIGNAL_POST_MAX_BODY_CHARS || 50000);
    let maxCommentBodyChars = Number(P.SIGNAL_COMMENT_MAX_BODY_CHARS || 17000);
    let boardLastFetchedAt = 0;
    let boardFetchSeq = 0;
    let loadMoreInFlight = false;
    let topicPublishInFlight = false;

    const expandedFeedBodies = new Set();
    const LAST_OWN_COMMENT_AT_MS = new Map();
    const RECENT_COMMENTS_CACHE = new Map();

    let activeThreadPostId = "";
    let activeThreadHighlightCommentId = "";
    let activeThreadPost = null;
    let activeThreadComments = [];
    let threadTotalComments = 0;
    let threadHasMoreComments = false;
    let threadNextCommentOffset = 0;
    let loadMoreCommentsInFlight = false;
    let activeReplyTarget = null;
    let threadFetchSeq = 0;
    let savedFeedScrollY = null;
    let sessionAuthorTag = "";
    let sessionAuthorAddr = "";

    let openCustomZapKey = ""; // "post:<pid>" | "cmt:<cid>"
    let openCustomZapDraft = "";
    let shouldFocusCustomZap = false;

    const getEffectiveForumStationUrl = () => forumStationOverride || P.getActivePocketStationUrl();

    const isAnyWalletUnlocked = () => Boolean(P.getUnlockedAccount() && K.isSessionUnlocked());

    const isPersonalUnlocked = () => Boolean(
        appBridge && typeof appBridge.isPersonalPocketUnlocked === "function"
            ? appBridge.isPersonalPocketUnlocked()
            : (isAnyWalletUnlocked() && !P.isColdRegisterUnlocked() && !P.getUnlockedInternalAddressReason())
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

    function requestPocketUnlockFromForum() {
        const origin = {
            hash: getDesiredForumHash(),
            postId: activeThreadPostId,
            commentId: activeThreadHighlightCommentId,
            stationUrl: getEffectiveForumStationUrl(),
            scrollY: window.scrollY
        };
        if (appBridge && typeof appBridge.requestUnlockFromForum === "function") {
            appBridge.requestUnlockFromForum(origin);
            return;
        }
        switchTab("tab-pocket", true);
        P.showPocketNotice("🔒 Unlock your saved Pocket below first to zap and comment.", false, true);
    }

    function notifyPocketUnlockedReturn() {
        syncForumUiAfterWalletStateChange();
        const bal = P.getPocketBalanceBig();
        const balTxt = P.getWalletStateSnap() ? ` (${esc(K.formatNahInt(bal))})` : "";
        P.setNoticeBox(
            "signal-board-notice",
            `✓ <strong>Pocket unlocked${balTxt}!</strong> Ready to zap and comment.`,
            false,
            "none"
        );
    }

    function resetOpenCustomZapState() {
        openCustomZapKey = "";
        openCustomZapDraft = "";
        shouldFocusCustomZap = false;
    }

    function cacheThreadComments(stationUrl, postId, commentsList) {
        const normSt = K.tryNormalizeStationUrl(stationUrl || getEffectiveForumStationUrl(), true);
        const pid = K.normLower(postId);
        if (!normSt || !FORUM_ITEM_ID_RE.test(pid) || !Array.isArray(commentsList)) return;
        for (const c of commentsList) {
            const cid = K.normLower(c && c.comment_id);
            if (!FORUM_ITEM_ID_RE.test(cid)) continue;
            K.putBoundedLru(RECENT_COMMENTS_CACHE, `${normSt}|${pid}|${cid}`, {
                comment_id: cid,
                post_id: pid,
                author_tag: K.truncateUtf8Str((c && c.author_tag) || "@anon", 28) || "@anon",
                author_address: K.normLower(c && c.author_address),
                body_md: String((c && c.body_md) || ""),
                created_at: Number((c && c.created_at) || 0)
            }, 512);
        }
    }

    function findCachedComment(stationUrl, postId, commentId) {
        const normSt = K.tryNormalizeStationUrl(stationUrl || getEffectiveForumStationUrl(), true);
        const pid = K.normLower(postId);
        const cid = K.normLower(commentId);
        if (!normSt || !FORUM_ITEM_ID_RE.test(pid) || !FORUM_ITEM_ID_RE.test(cid)) return null;
        if (boardStationUrl === normSt && activeThreadPostId === pid && activeThreadComments.length > 0) {
            const liveHit = activeThreadComments.find((c) => c && K.normLower(c.comment_id) === cid);
            if (liveHit) return liveHit;
        }
        return RECENT_COMMENTS_CACHE.get(`${normSt}|${pid}|${cid}`) || null;
    }

    // --- 2. SESSIONSTORAGE DRAFT & HANDLE PERSISTENCE (+ SHARED-COMPUTER WIPE HYGIENE) ---
    function readSessionJson(key) {
        try {
            const raw = sessionStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function writeSessionJson(key, obj) {
        try {
            if (!obj) sessionStorage.removeItem(key);
            else sessionStorage.setItem(key, JSON.stringify(obj));
        } catch (e) {}
    }

    function rememberSessionAuthorTag(rawTag) {
        const clean = K.truncateUtf8Str(rawTag || "", 28);
        if (!clean) return;
        const acc = P.getUnlockedAccount();
        const addr = (acc && K.isSessionUnlocked()) ? K.normLower(acc.address) : "";
        sessionAuthorTag = clean;
        sessionAuthorAddr = addr;
        if (addr) {
            writeSessionJson(AUTHOR_TAG_SESSION_KEY, { address: addr, tag: clean });
        }
    }

    function syncSessionAuthorTagForActiveAccount() {
        const acc = P.getUnlockedAccount();
        const isUnlocked = Boolean(acc && acc.address && K.isSessionUnlocked());
        if (!isUnlocked) {
            sessionAuthorTag = "";
            sessionAuthorAddr = "";
            return;
        }
        const curAddr = K.normLower(acc.address);
        const prevTag = sessionAuthorTag;
        if (sessionAuthorAddr && sessionAuthorAddr !== curAddr) {
            sessionAuthorTag = "";
            sessionAuthorAddr = "";
            ["signal-post-tag", "signal-comment-tag"].forEach((id) => {
                const el = byId(id);
                if (el && prevTag && el.value.trim() === prevTag) el.value = "";
            });
        }
        const saved = readSessionJson(AUTHOR_TAG_SESSION_KEY);
        if (saved && typeof saved === "object" && K.normLower(saved.address) === curAddr && saved.tag) {
            sessionAuthorTag = K.truncateUtf8Str(saved.tag, 28);
            sessionAuthorAddr = curAddr;
        }
        if (sessionAuthorTag) {
            ["signal-post-tag", "signal-comment-tag"].forEach((id) => {
                const el = byId(id);
                if (el && !el.value.trim()) el.value = sessionAuthorTag;
            });
        }
    }

    function wipeAllForumDraftsAndInputs() {
        sessionAuthorTag = "";
        sessionAuthorAddr = "";
        try {
            sessionStorage.removeItem(POST_DRAFT_STORAGE_KEY);
            sessionStorage.removeItem(AUTHOR_TAG_SESSION_KEY);
            for (let i = sessionStorage.length - 1; i >= 0; i--) {
                const k = sessionStorage.key(i);
                if (k && k.startsWith(CMT_DRAFT_KEY_PREFIX)) {
                    sessionStorage.removeItem(k);
                }
            }
        } catch (e) {}
        ["signal-post-title", "signal-post-url", "signal-post-tag", "signal-post-body", "signal-comment-tag", "signal-comment-body"].forEach((id) => {
            const el = byId(id);
            if (el) el.value = "";
        });
        const composeBox = byId("signal-compose-box");
        if (composeBox) composeBox.style.display = "none";
        activeReplyTarget = null;
        syncReplyBannerUi();
        updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
        updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
    }

    function saveTopicDraftFromDom() {
        const title = String((byId("signal-post-title") || {}).value || "");
        const extUrl = String((byId("signal-post-url") || {}).value || "");
        const tag = String((byId("signal-post-tag") || {}).value || "");
        const body = String((byId("signal-post-body") || {}).value || "");
        if (!title.trim() && !extUrl.trim() && !body.trim()) {
            writeSessionJson(POST_DRAFT_STORAGE_KEY, null);
            return;
        }
        writeSessionJson(POST_DRAFT_STORAGE_KEY, { title, extUrl, tag, body });
    }

    function restoreTopicDraftToDom() {
        const draft = readSessionJson(POST_DRAFT_STORAGE_KEY);
        if (!draft || typeof draft !== "object") return;
        const titleEl = byId("signal-post-title");
        const urlEl = byId("signal-post-url");
        const tagEl = byId("signal-post-tag");
        const bodyEl = byId("signal-post-body");
        if (titleEl && !titleEl.value && draft.title) titleEl.value = String(draft.title).slice(0, 120);
        if (urlEl && !urlEl.value && draft.extUrl) urlEl.value = String(draft.extUrl).slice(0, 240);
        if (tagEl && !tagEl.value && draft.tag) {
            tagEl.value = String(draft.tag).slice(0, 28);
        }
        if (bodyEl && !bodyEl.value && draft.body) bodyEl.value = String(draft.body).slice(0, maxPostBodyChars);
    }

    function saveCommentDraftFromDom() {
        if (!activeThreadPostId) return;
        const key = CMT_DRAFT_KEY_PREFIX + activeThreadPostId;
        const tag = String((byId("signal-comment-tag") || {}).value || "");
        const body = String((byId("signal-comment-body") || {}).value || "");
        if (!body.trim()) {
            writeSessionJson(key, null);
            return;
        }
        writeSessionJson(key, { tag, body });
    }

    function restoreCommentDraftToDom(postId) {
        const pid = K.normLower(postId);
        const bodyEl = byId("signal-comment-body");
        const tagEl = byId("signal-comment-tag");
        if (!bodyEl) return;
        const draft = pid ? readSessionJson(CMT_DRAFT_KEY_PREFIX + pid) : null;
        if (draft && typeof draft === "object") {
            bodyEl.value = String(draft.body || "").slice(0, maxCommentBodyChars);
            if (tagEl && !tagEl.value.trim() && draft.tag) {
                tagEl.value = String(draft.tag).slice(0, 28);
            }
        } else {
            bodyEl.value = "";
        }
        if (tagEl && !tagEl.value.trim() && sessionAuthorTag) {
            tagEl.value = sessionAuthorTag;
        }
        updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
    }

    // --- 3. PERMALINK & /p/<id> PARSERS, SHARE URLS & ESCAPED MARKDOWN LINKIFIER ---
    function resolveSafeForumStationOverride(rawStationPart, currentStationUrl = "") {
        const raw = String(rawStationPart ?? "").trim();
        if (!raw) return { stationUrl: "", blocked: false };
        let decoded = raw;
        if (/%[0-9a-f]{2}/i.test(raw)) {
            try { decoded = decodeURIComponent(raw); } catch (e) {}
        }
        const norm = K.tryNormalizeStationUrl(decoded, true);
        const refUrl = currentStationUrl || P.getActivePocketStationUrl();
        if (!norm || !K.canUseStationFromPage(norm, refUrl)) {
            return { stationUrl: "", blocked: true };
        }
        return { stationUrl: norm, blocked: false };
    }

    function parseForumHashRoute(rawHash, currentStationUrl = "") {
        let s = String(rawHash ?? "").trim().replace(/^#+/, "").trim();
        if (!s) return null;
        if (/^post%3a/i.test(s) && !s.includes("@")) {
            try { s = decodeURIComponent(s); } catch (e) {}
        } else if (/^post%3a/i.test(s)) {
            const atPos = s.indexOf("@");
            let left = s.slice(0, atPos);
            try { left = decodeURIComponent(left); } catch (e) {}
            s = left + s.slice(atPos);
        }
        if (!/^post:/i.test(s)) return null;

        const atIdx = s.indexOf("@");
        const corePart = atIdx >= 0 ? s.slice(0, atIdx) : s;
        const stationPart = atIdx >= 0 ? s.slice(atIdx + 1) : "";

        const parts = corePart.split(":");
        if (parts.length < 2 || parts.length > 3) return null;
        const pid = parts[1].trim().toLowerCase();
        const cid = parts.length === 3 ? parts[2].trim().toLowerCase() : "";
        if (!FORUM_ITEM_ID_RE.test(pid)) return null;
        if (cid && !FORUM_ITEM_ID_RE.test(cid)) return null;

        const stCheck = resolveSafeForumStationOverride(stationPart, currentStationUrl);
        return {
            postId: pid,
            commentId: cid,
            stationUrl: stCheck.stationUrl,
            stationBlocked: stCheck.blocked
        };
    }

    function parseForumPathRoute(pathname, search = "", stationOrigin = "") {
        const cleanPath = String(pathname ?? "").trim();
        const m = SHARE_CARD_PATH_RE.exec(cleanPath);
        if (!m) return null;
        const pid = String(m[2] || "").trim().toLowerCase();
        if (!FORUM_ITEM_ID_RE.test(pid)) return null;

        let cid = "";
        if (search) {
            try {
                const sp = new URLSearchParams(search);
                const rawC = String(sp.get("c") || sp.get("comment_id") || "").trim().toLowerCase();
                if (rawC && FORUM_ITEM_ID_RE.test(rawC)) cid = rawC;
            } catch (e) {}
        }

        let stationUrl = "";
        let stationBlocked = false;
        if (stationOrigin) {
            const stCheck = resolveSafeForumStationOverride(`${stationOrigin}${m[1] || ""}`, P.getActivePocketStationUrl());
            stationUrl = stCheck.stationUrl;
            stationBlocked = stCheck.blocked;
        }
        return { postId: pid, commentId: cid, stationUrl, stationBlocked };
    }

    const buildForumHash = (postId, commentId = "", stationUrl = "") =>
        P.buildForumThreadHash(postId, commentId, stationUrl || getEffectiveForumStationUrl());

    function getDesiredForumHash() {
        if (activeThreadPostId) {
            return buildForumHash(activeThreadPostId, activeThreadHighlightCommentId, getEffectiveForumStationUrl());
        }
        return "#forum";
    }

    function buildForumShareUrl(postId, commentId = "", stationUrl = "") {
        const pid = K.normLower(postId);
        const cid = K.normLower(commentId);
        const effSt = K.tryNormalizeStationUrl(stationUrl || getEffectiveForumStationUrl(), true);
        if (!FORUM_ITEM_ID_RE.test(pid)) {
            return `${K.resolvePublicWebAppBaseUrl(effSt)}#forum`;
        }
        const canUseShareRoute = Boolean(
            boardSupportsShareCards &&
            effSt &&
            effSt.startsWith("https://") &&
            !K.isLoopbackStationUrl(effSt)
        );
        if (canUseShareRoute) {
            const q = (cid && FORUM_ITEM_ID_RE.test(cid)) ? `?c=${encodeURIComponent(cid)}` : "";
            return `${effSt}/p/${encodeURIComponent(pid)}${q}`;
        }
        return `${K.resolvePublicWebAppBaseUrl(effSt)}${buildForumHash(pid, cid, effSt)}`;
    }

    function syncBrowserForumHash(hashStr) {
        if (isZapsTabActive()) P.replaceCleanLocationHash(hashStr);
    }

    function splitTokenTrailingPunct(rawToken, prevChar = "") {
        let core = String(rawToken || "");
        let tail = "";
        while (core.length > 0) {
            const last = core[core.length - 1];
            if (/[.,;:!?*]/.test(last)) {
                tail = last + tail;
                core = core.slice(0, -1);
                continue;
            }
            if (last === "_" && prevChar === "_") {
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

    const renderThreadAnchorHtml = (route, visibleLabel) => P.renderForumThreadLinkHtml(
        { post_id: route.postId, comment_id: route.commentId, post_title: route.postId },
        route.stationUrl || "",
        {
            labelText: visibleLabel,
            titleText: "",
            hashStationUrl: route.stationUrl || getEffectiveForumStationUrl()
        }
    );

    function renderExternalUrlAnchorHtml(u, customLabel = "") {
        const cleanLabel = String(customLabel || "").trim();
        if (!cleanLabel) {
            return `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer" class="signal-rich-link">${esc(u.href)}</a>`;
        }
        const hostMatch = URL_LIKE_LABEL_RE.exec(cleanLabel);
        const spoofedHost = Boolean(
            hostMatch &&
            hostMatch[1] &&
            hostMatch[1].toLowerCase() !== u.hostname.toLowerCase()
        );
        const domainSuffix = spoofedHost ? ` (${u.hostname} ↗)` : "";
        return `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer" class="signal-rich-link">${esc(cleanLabel + domainSuffix)}</a>`;
    }

    function renderRichTokenHtml(token, customLabel = "") {
        const effSt = getEffectiveForumStationUrl();
        const cleanLabel = String(customLabel || "").trim();

        if (/^#post:/i.test(token)) {
            const route = parseForumHashRoute(token, effSt);
            if (route && !route.stationBlocked) {
                return renderThreadAnchorHtml(route, cleanLabel || token);
            }
            return esc(cleanLabel || token);
        }

        if (/^#?nah:/i.test(token)) {
            try {
                const dec = K.decodeNahPaymentUri(token, effSt, true);
                if (!K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo())) {
                    const lbl = cleanLabel || `⚡ ${token}`;
                    return `<a href="#${esc(dec.nah_uri)}" class="signal-rich-link" data-zap-addr="${esc(dec.nah_uri)}">${esc(lbl)}</a>`;
                }
            } catch (e) {}
            return esc(cleanLabel || token);
        }

        if (/^https?:\/\//i.test(token)) {
            let u;
            try { u = new URL(token); } catch (e) { return esc(cleanLabel || token); }
            if (u.username || u.password) return esc(cleanLabel || token);
            const scheme = u.protocol.toLowerCase();
            const allowHttpLoop = scheme === "http:" && K.isLoopbackStationUrl(effSt);
            if (scheme !== "https:" && !allowHttpLoop) return esc(cleanLabel || token);

            let pageOrigin = "";
            try { pageOrigin = String(window.location.origin || "").toLowerCase(); } catch (e) {}
            const linkOrigin = `${u.protocol}//${u.host}`.toLowerCase();
            const pocketStLow = String(P.getActivePocketStationUrl() || "").toLowerCase();
            const isWebAppHost = linkOrigin === "https://pay.nahkahmotors.com" || Boolean(
                pageOrigin &&
                linkOrigin === pageOrigin &&
                linkOrigin !== effSt.toLowerCase() &&
                linkOrigin !== pocketStLow
            );
            let shareRoute = parseForumPathRoute(
                u.pathname,
                u.search,
                isWebAppHost ? "" : `${u.protocol}//${u.host}`
            );
            if (shareRoute) {
                const explicitStParam = String(u.searchParams.get("station") || "").trim();
                if (explicitStParam) {
                    const stCheck = resolveSafeForumStationOverride(explicitStParam, P.getActivePocketStationUrl());
                    shareRoute = {
                        ...shareRoute,
                        stationUrl: stCheck.stationUrl,
                        stationBlocked: stCheck.blocked
                    };
                }
                if (!shareRoute.stationBlocked) {
                    return renderThreadAnchorHtml(shareRoute, cleanLabel || token);
                }
                return esc(cleanLabel || token);
            }

            if (u.hash && u.hash.length > 1) {
                const threadRoute = parseForumHashRoute(u.hash, effSt);
                if (threadRoute && !threadRoute.stationBlocked) {
                    return renderThreadAnchorHtml(threadRoute, cleanLabel || token);
                }
                if (/^#(?:nah|bitcoin)(?::|%3a)/i.test(u.hash)) {
                    try {
                        const dec = K.decodeNahPaymentUri(token, effSt, true);
                        if (!K.getForbiddenRecipientReason(dec.recipient_address, P.getPocketStationInfo())) {
                            const lbl = cleanLabel || `⚡ ${token}`;
                            return `<a href="#${esc(dec.nah_uri)}" class="signal-rich-link" data-zap-addr="${esc(dec.nah_uri)}">${esc(lbl)}</a>`;
                        }
                    } catch (e) {}
                }
            }
            return renderExternalUrlAnchorHtml(u, cleanLabel);
        }

        return esc(cleanLabel || token);
    }

    function formatEscapedInlineEmphasisHtml(plainSlice) {
        if (!plainSlice) return "";
        let safe = esc(plainSlice);
        safe = safe.replace(/\*\*([^\*\r\n]+?)\*\*/g, "<strong>$1</strong>");
        safe = safe.replace(/(^|[\s(])\*([^\s*][^*\r\n]*?[^\s*]|[^\s*])\*(?=$|[\s.,;:!?)])/g, "$1<em>$2</em>");
        return safe;
    }

    function formatNonCodeInlineHtml(textChunk) {
        if (!textChunk) return "";
        RICH_TOKEN_RE.lastIndex = 0;
        const renderedTokens = [];
        let working = "";
        let lastIdx = 0;
        let m;
        while ((m = RICH_TOKEN_RE.exec(textChunk)) !== null) {
            if (m.index > lastIdx) working += textChunk.slice(lastIdx, m.index);
            if (m[1] !== undefined && m[2] !== undefined) {
                const idx = renderedTokens.length;
                renderedTokens.push(renderRichTokenHtml(m[2], m[1]));
                working += `\u0000${idx}\u0000`;
            } else {
                const prevCh = m.index > 0 ? textChunk[m.index - 1] : "";
                const { core, tail } = splitTokenTrailingPunct(m[0], prevCh);
                if (core) {
                    const idx = renderedTokens.length;
                    renderedTokens.push(renderRichTokenHtml(core, ""));
                    working += `\u0000${idx}\u0000${tail}`;
                } else {
                    working += m[0];
                }
            }
            lastIdx = m.index + m[0].length;
        }
        if (lastIdx < textChunk.length) working += textChunk.slice(lastIdx);
        const emphasized = formatEscapedInlineEmphasisHtml(working);
        if (renderedTokens.length === 0) return emphasized;
        return emphasized.replace(/\u0000(\d+)\u0000/g, (_, rawIdx) => renderedTokens[Number(rawIdx)] || "");
    }

    function formatInlineRichHtml(rawSegment) {
        const src = String(rawSegment ?? "");
        if (!src) return "";
        INLINE_CODE_SPAN_RE.lastIndex = 0;
        let out = "";
        let lastIdx = 0;
        let m;
        while ((m = INLINE_CODE_SPAN_RE.exec(src)) !== null) {
            if (m.index > lastIdx) out += formatNonCodeInlineHtml(src.slice(lastIdx, m.index));
            out += `<code class="signal-inline-code">${esc(m[1])}</code>`;
            lastIdx = m.index + m[0].length;
        }
        if (lastIdx < src.length) out += formatNonCodeInlineHtml(src.slice(lastIdx));
        return out;
    }

    function appendProseMarkdownBlocks(rawProse, blocksOut) {
        if (!rawProse) return;
        const lines = rawProse.split("\n");
        let textBuf = [];
        let quoteBuf = [];

        const flushText = () => {
            if (textBuf.length > 0) {
                blocksOut.push({ type: "text", lines: textBuf });
                textBuf = [];
            }
        };
        const flushQuote = () => {
            if (quoteBuf.length > 0) {
                blocksOut.push({
                    type: "block",
                    html: `<div class="signal-quote">${quoteBuf.map(formatInlineRichHtml).join("\n")}</div>`
                });
                quoteBuf = [];
            }
        };

        for (const line of lines) {
            const qMatch = /^>[ \t]?(.*)$/.exec(line);
            if (qMatch) {
                flushText();
                quoteBuf.push(qMatch[1]);
                continue;
            }
            flushQuote();

            const hMatch = /^(#{1,3})[ \t]+(.+?)[ \t]*$/.exec(line);
            if (hMatch) {
                flushText();
                blocksOut.push({
                    type: "block",
                    html: `<div class="signal-md-h">${formatInlineRichHtml(hMatch[2])}</div>`
                });
                continue;
            }
            textBuf.push(line);
        }
        flushQuote();
        flushText();
    }

    function formatForumRichTextHtml(rawText, { inlineOnly = false } = {}) {
        const src = String(rawText ?? "").replace(/\u0000/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        if (!src) return "";
        if (inlineOnly) {
            const cleanSummary = src.replace(/^(?:#{1,3}|>)[ \t]+/, "");
            return formatInlineRichHtml(cleanSummary);
        }

        FENCED_CODE_BLOCK_RE.lastIndex = 0;
        const blocks = [];
        let lastIdx = 0;
        let m;
        while ((m = FENCED_CODE_BLOCK_RE.exec(src)) !== null) {
            if (m.index > lastIdx) appendProseMarkdownBlocks(src.slice(lastIdx, m.index), blocks);
            const codeBody = String(m[1] || "").replace(/\n$/, "");
            blocks.push({
                type: "block",
                html: `<pre class="signal-code-block">${esc(codeBody)}</pre>`
            });
            lastIdx = m.index + m[0].length;
        }
        if (lastIdx < src.length) appendProseMarkdownBlocks(src.slice(lastIdx), blocks);

        const htmlParts = [];
        for (let i = 0; i < blocks.length; i++) {
            const item = blocks[i];
            if (item.type === "block") {
                htmlParts.push(item.html);
                continue;
            }
            const lines = item.lines.slice();
            if (i > 0 && blocks[i - 1].type === "block") {
                while (lines.length > 0 && !lines[0].trim()) lines.shift();
            }
            if (i + 1 < blocks.length && blocks[i + 1].type === "block") {
                while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
            }
            if (lines.length > 0) {
                htmlParts.push(lines.map(formatInlineRichHtml).join("\n"));
            }
        }
        return htmlParts.join("");
    }

    function sanitizeExternalPostUrl(rawExt) {
        const s = String(rawExt || "").trim();
        if (!s) return "";
        try {
            const u = new URL(s);
            if (u.username || u.password) return "";
            const scheme = u.protocol.toLowerCase();
            if (scheme === "https:") return u.href;
            if (scheme === "http:" && K.isLoopbackStationUrl(getEffectiveForumStationUrl())) return u.href;
        } catch (e) {}
        return "";
    }

    // --- 4. ATOMIC 1-STEP FORUM SPEND, STRICT RECEIPT VERIFICATION & DOWNLINK TIMEOUT RECOVERY ---
    function cleanForumItemId(rawId, label = "Forum ID", allowEmpty = false) {
        const clean = String(rawId ?? "").trim().toLowerCase();
        if (!clean) {
            if (allowEmpty) return "";
            throw new Error(`${label} is required.`);
        }
        if (!FORUM_ITEM_ID_RE.test(clean)) {
            throw new Error(`Invalid ${label}.`);
        }
        return clean;
    }

    function cleanForumBodyText(rawVal, maxChars, label = "Post") {
        const norm = String(rawVal ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const cleaned = Array.from(norm)
            .map((ch) => {
                if (ch === "\n" || ch === "\t") return ch;
                const cp = ch.codePointAt(0) || 0;
                return ((cp >= 32 && cp < 127) || cp >= 160) ? ch : " ";
            })
            .join("")
            .trim();
        const cpLen = Array.from(cleaned).length;
        if (cpLen > maxChars) {
            throw new Error(`${label} cannot exceed ${maxChars.toLocaleString("en-US")} characters (${cpLen.toLocaleString("en-US")} entered).`);
        }
        return cleaned;
    }

    function validateBoardPostExtUrl(rawUrl, allowLoopback = false) {
        const clean = String(rawUrl ?? "").trim();
        if (!clean) return "";
        if (clean.length > 240) {
            throw new Error("Link cannot exceed 240 characters.");
        }
        for (let i = 0; i < clean.length; i++) {
            const code = clean.charCodeAt(i);
            if (code <= 32 || code >= 127) {
                throw new Error("Link contains invalid characters.");
            }
        }
        const hashIdx = clean.indexOf("#");
        const basePart = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
        let u;
        try {
            u = new URL(basePart);
        } catch (e) {
            throw new Error("Link must be a valid https:// web address.");
        }
        const allowLoop = Boolean(allowLoopback || K.isLoopbackStationUrl(getEffectiveForumStationUrl()));
        const scheme = u.protocol.toLowerCase();
        if (scheme !== "https:" && !(allowLoop && scheme === "http:")) {
            throw new Error("Link must start with https://.");
        }
        if (u.username || u.password) {
            throw new Error("Link cannot contain login credentials.");
        }
        if ((u.pathname || "").split("/").includes("..")) {
            throw new Error("Link path cannot contain '..'.");
        }
        try {
            K.normalizeStationUrl(`${u.protocol}//${u.host}`, allowLoop);
        } catch (e) {
            throw new Error("Link must use a valid public https:// domain.");
        }
        return clean;
    }

    async function ensureForumPocketReady(actionGerund, unlockHint) {
        if (P.isPocketActionBusy()) throw new Error("Another payment or action is already in progress — wait a moment.");
        P.touchActivity();
        const acc = P.getUnlockedAccount();
        if (!acc || !K.isSessionUnlocked()) {
            throw new Error(unlockHint);
        }

        const effForumSt = getEffectiveForumStationUrl();
        const pocketSt = P.getActivePocketStationUrl();
        if (effForumSt !== pocketSt) {
            const mismatchErr = new Error(
                `Your Pocket is connected to ${P.formatShopChipLabel(pocketSt)}, while this forum is on ${P.formatShopChipLabel(effForumSt)}.`
            );
            mismatchErr.forumStationMismatch = effForumSt;
            throw mismatchErr;
        }

        if (!(await P.ensurePocketStationReady("send")) || !P.getPocketStationInfo()) {
            throw new Error(P.getPocketStationGate().reason || "Station is not ready right now.");
        }
        if (!P.getWalletStateSnap() && navigator.onLine !== false) {
            await P.refreshPocketState(false);
        }
        if (!P.getWalletStateSnap()) {
            throw new Error("Pocket balance is still loading — try again in a moment.");
        }

        const cd = P.getLivePocketCooldowns();
        if (cd.hasPreparedLock || cd.prepExpiredNeedsSync || cd.hasBroadcastingWd || cd.sendCdSec > 0) {
            throw new Error(
                cd.sendCdSec > 0
                    ? `Brief pause active — wait ${cd.sendCdSec}s before ${actionGerund}.`
                    : "Finish or cancel your active withdrawal in 🔐 POCKET first."
            );
        }
        return {
            myAddr: acc.address,
            myStUrl: pocketSt,
            stInfo: P.getPocketStationInfo()
        };
    }

    function computeForumSpendPlan(amtBig, stInfo, debitLabel, formatShortfallFn = null) {
        const bounds = P.getPocketZapFloorBounds(stInfo);
        if (!amtBig || amtBig < bounds.minTapBig) {
            throw new Error(`Minimum amount on this Station is ${K.formatNahInt(bounds.minTapBig)}.`);
        }
        if (amtBig > bounds.maxPayBig) {
            throw new Error(`Amount exceeds this Station's single-payment limit (${K.formatNahInt(bounds.maxPayBig)}).`);
        }

        const snap = P.getWalletStateSnap();
        const pBounds = (snap && snap.pocket_bounds) || {};
        const fullSweepSend = K.nahBig(pBounds.full_sweep_send_nah);
        const fullSweepFee = K.nahBig(pBounds.full_sweep_fee_nah);
        const feeBig = (fullSweepSend > 0n && amtBig === fullSweepSend)
            ? fullSweepFee
            : K.computeOperatorFeeNah(amtBig, bounds.sendFeePpm);
        const curBal = P.getPocketBalanceBig();
        const debitCheck = P.checkPocketDebitFeasibility(curBal, amtBig + feeBig, stInfo, debitLabel);
        if (!debitCheck.ok) {
            if (typeof formatShortfallFn === "function") {
                throw new Error(formatShortfallFn(curBal, amtBig, feeBig, debitCheck));
            }
            if (!debitCheck.enough) {
                throw new Error(
                    curBal === 0n
                        ? "Your Pocket balance is 0 nahs — tap 🎁 GET 150,000 FREE nahs (or 📥 TOP UP) first."
                        : `Not enough nahs in your Pocket (${K.formatNahInt(curBal)} available; ${K.formatNahInt(amtBig + feeBig)} needed).`
                );
            }
            throw new Error(
                `This action would drop your Pocket below the ${K.formatNahInt(debitCheck.minFloorBig)} minimum balance required to keep a Pocket open (${K.formatNahInt(curBal)} available).`
            );
        }
        return { bounds, feeBig, curBal, debitCheck };
    }

    function snapshotPreSpendState() {
        const snap = P.getWalletStateSnap();
        return {
            nonce: Number((snap && snap.pocket_sync && snap.pocket_sync.next_auth_nonce) || 1),
            prevTids: P.snapshotRecentTransferIds(snap)
        };
    }

    async function findRecoveredForumSpendReceipt({ prevNonce, prevTids, expectedRcpt, stationPubkeyHex }) {
        const afterSnap = P.getWalletStateSnap();
        const afterNonce = Number((afterSnap && afterSnap.pocket_sync && afterSnap.pocket_sync.next_auth_nonce) || 0);
        if (!afterSnap || afterNonce <= prevNonce || !stationPubkeyHex) return null;
        const hitRcpt = await P.findNewVerifiedTransferReceipt({
            afterSnap,
            prevTransferIds: prevTids,
            stationPubkeyHex,
            ...expectedRcpt
        });
        if (!hitRcpt) return null;
        const tid = K.normLower(hitRcpt.transfer_id);
        const fRef = P.sanitizeForumRef(afterSnap.forum_refs && afterSnap.forum_refs[tid]);
        return { receipt: hitRcpt, tid, forumRef: fRef, afterSnap };
    }

    async function postForumPocketSend({
        myAddr,
        cleanR,
        amtBig,
        feeBig,
        nonce,
        myStUrl,
        stInfo,
        boardPostId = "",
        boardCommentId = ""
    }) {
        const effNonce = nonce || Number((P.getWalletStateSnap() && P.getWalletStateSnap().pocket_sync && P.getWalletStateSnap().pocket_sync.next_auth_nonce) || 1);
        return await P.postSignedPocketAction({
            path: "/station/v1/pocket/send",
            action: "pocket_send",
            parts: [myAddr, cleanR, amtBig.toString(), feeBig.toString(), String(effNonce)],
            payload: {
                sender_address: myAddr,
                recipient_address: cleanR,
                amount_nah: K.toJsonSafeInt(amtBig),
                signed_fee_nah: K.toJsonSafeInt(feeBig),
                auth_nonce: effNonce,
                ...(boardPostId ? { board_post_id: boardPostId } : {}),
                ...(boardCommentId ? { board_comment_id: boardCommentId } : {})
            },
            stationUrl: myStUrl,
            stationPubkeyHex: stInfo.station_pubkey_hex,
            expectedAddress: myAddr
        });
    }

    async function sendDirectBoardZap({
        postId = "",
        commentId = "",
        recipientAddress,
        amountNah,
        btnEl = null,
        onSettledFast = null
    }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "your next zap",
            "Unlock your Pocket or tap 🎁 GET 150,000 FREE nahs first."
        );

        const cleanPid = cleanForumItemId(postId, "Forum post ID", true);
        const cleanCid = cleanForumItemId(commentId, "Forum comment ID", true);
        if (cleanPid && cleanCid) {
            throw new Error("Specify either a topic or a comment to zap, not both.");
        }

        const cleanR = K.normLower(recipientAddress);
        const addrErr = K.explainInvalidRecipientAddress(cleanR, stInfo);
        if (addrErr) throw new Error(addrErr);
        if (cleanR === myAddr) {
            throw new Error(cleanCid ? "That is your own comment." : "That is your own topic.");
        }

        const minRequiredBig = BigInt(Math.max(1, Math.floor(Number(minZapNah || 100))));
        const amtBig = K.parseStrictNahAmount(amountNah);
        if (!amtBig || amtBig < minRequiredBig) {
            throw new Error(`Minimum zap on this Forum is ${K.formatNahInt(minRequiredBig)}.`);
        }
        const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "zap + fee");
        const expectedZapRcpt = {
            rail: "POCKET_TO_POCKET",
            senderAddr: myAddr,
            recipientAddr: cleanR,
            amountBig: amtBig,
            minFeeBig: feeBig,
            maxFeeBig: feeBig + 2n
        };

        return await P.withPocketActionBusy(async () => {
            return await P.withButtonBusy(btnEl, "⚡...", async () => {
                const { nonce, prevTids } = snapshotPreSpendState();
                try {
                    const resp = await postForumPocketSend({
                        myAddr,
                        cleanR,
                        amtBig,
                        feeBig,
                        nonce,
                        myStUrl,
                        stInfo,
                        boardPostId: cleanPid,
                        boardCommentId: cleanCid
                    });

                    const rcpt = resp && resp.receipt;
                    const sigOk = await P.verifyExpectedReceipt(rcpt, stInfo.station_pubkey_hex, expectedZapRcpt);
                    const isColdTarget = cleanR === P.getStationColdAddress(stInfo);
                    if (sigOk) {
                        if (!isColdTarget) P.rememberZapPeer(cleanR, "", myStUrl, false);
                        P.notifyPaymentSettled({
                            rail: "POCKET_TO_POCKET",
                            stationUrl: myStUrl,
                            senderAddress: myAddr,
                            recipientAddress: cleanR,
                            amountNah: amtBig.toString(),
                            transferId: K.normLower(rcpt && rcpt.transfer_id)
                        });
                    }

                    const resultObj = {
                        ok: true,
                        recovered: false,
                        sigOk,
                        receipt: rcpt,
                        boardPost: (resp && resp.board_post) || null,
                        boardComment: (resp && resp.board_comment) || null,
                        senderBalanceNah: resp && resp.sender_balance_nah
                    };
                    if (typeof onSettledFast === "function") {
                        try { onSettledFast(resultObj); } catch (e) {}
                    }
                    await P.refreshPocketState(false);
                    return resultObj;
                } catch (err) {
                    if (err && err.isClientReject) throw err;
                    await P.refreshPocketState(false);
                    const rec = await findRecoveredForumSpendReceipt({
                        prevNonce: nonce,
                        prevTids,
                        expectedRcpt: expectedZapRcpt,
                        stationPubkeyHex: stInfo.station_pubkey_hex
                    });
                    if (!rec) throw err;

                    const isColdTarget = cleanR === P.getStationColdAddress(stInfo);
                    if (!isColdTarget) P.rememberZapPeer(cleanR, "", myStUrl, false);
                    P.notifyPaymentSettled({
                        rail: "POCKET_TO_POCKET",
                        stationUrl: myStUrl,
                        senderAddress: myAddr,
                        recipientAddress: cleanR,
                        amountNah: amtBig.toString(),
                        transferId: rec.tid
                    });
                    return {
                        ok: true,
                        recovered: true,
                        sigOk: true,
                        receipt: rec.receipt,
                        boardPost: null,
                        boardComment: null,
                        senderBalanceNah: P.getPocketBalanceBig(rec.afterSnap).toString()
                    };
                }
            });
        });
    }

    async function executeAtomicOrLegacyBoardPublish({
        myAddr,
        myStUrl,
        stInfo,
        coldAddr,
        amtBig,
        feeBig,
        atomicPath,
        atomicAction,
        buildAtomicParts,
        buildAtomicPayload,
        legacyRejectRe,
        legacyAction,
        buildLegacyParts,
        buildLegacyPayload,
        matchRecoveredFn
    }) {
        const { nonce, prevTids } = snapshotPreSpendState();
        const expectedStampRcpt = {
            rail: "POCKET_TO_POCKET",
            senderAddr: myAddr,
            recipientAddr: coldAddr,
            amountBig: amtBig,
            minFeeBig: feeBig,
            maxFeeBig: feeBig + 2n
        };

        let pubResp = null;
        let rcpt = null;

        try {
            pubResp = await P.postSignedPocketAction({
                path: atomicPath,
                action: atomicAction,
                parts: buildAtomicParts(nonce),
                payload: buildAtomicPayload(nonce),
                stationUrl: myStUrl,
                stationPubkeyHex: stInfo.station_pubkey_hex,
                expectedAddress: myAddr
            });
            rcpt = pubResp && pubResp.receipt;
        } catch (err) {
            if (err && err.isClientReject && legacyRejectRe.test(String(err.message || ""))) {
                try {
                    const sendResp = await postForumPocketSend({
                        myAddr, cleanR: coldAddr, amtBig, feeBig, nonce, myStUrl, stInfo
                    });
                    rcpt = sendResp && sendResp.receipt;
                    const tid = K.normLower(rcpt && rcpt.transfer_id);
                    if (!K.isHexStr(tid, 32)) {
                        throw new Error("Station did not return a valid receipt ID.");
                    }
                    pubResp = await P.postSignedPocketAction({
                        path: atomicPath,
                        action: legacyAction,
                        parts: buildLegacyParts(tid),
                        payload: buildLegacyPayload(tid),
                        stationUrl: myStUrl,
                        stationPubkeyHex: stInfo.station_pubkey_hex,
                        expectedAddress: myAddr
                    });
                } catch (legacyErr) {
                    await P.refreshPocketState(false);
                    throw legacyErr;
                }
            } else {
                await P.refreshPocketState(false);
                if (!(err && err.isClientReject)) {
                    const rec = await findRecoveredForumSpendReceipt({
                        prevNonce: nonce,
                        prevTids,
                        expectedRcpt: expectedStampRcpt,
                        stationPubkeyHex: stInfo.station_pubkey_hex
                    });
                    const matched = (rec && typeof matchRecoveredFn === "function") ? matchRecoveredFn(rec.forumRef) : null;
                    if (rec && matched) {
                        return {
                            ok: true,
                            recovered: true,
                            sigOk: true,
                            receipt: rec.receipt,
                            ...matched
                        };
                    }
                }
                throw err;
            }
        }

        const sigOk = await P.verifyExpectedReceipt(rcpt, stInfo.station_pubkey_hex, expectedStampRcpt);
        await P.refreshPocketState(false);
        return {
            ok: true,
            recovered: false,
            sigOk,
            pubResp,
            receipt: rcpt
        };
    }

    async function publishSignalBoardPost({
        title,
        summary = "",
        bodyMd = "",
        extUrl = "",
        authorTag = "@anon",
        btnEl = null
    }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "publishing",
            "Unlock your Pocket first (earn 100,000 nahs in zaps from Bitcoin timechain-backed members or complete 1 Bitcoin timechain Top-Up to publish topics)."
        );
        const coldAddr = P.getValidStationColdAddress(stInfo);
        if (!coldAddr) throw new Error("This Station has not set up a receiving address for forum topics.");

        const cleanTitle = K.truncateUtf8Str(title || "", 124);
        if (cleanTitle.length < 6 || cleanTitle.length > 120) {
            throw new Error("Topic title must be between 6 and 120 characters.");
        }
        const cleanUrl = validateBoardPostExtUrl(extUrl);
        const cleanBody = cleanForumBodyText(bodyMd, maxPostBodyChars, "Post");
        const cleanSummary = K.truncateUtf8Str(summary || "", 320);
        const flatBody = P.stripMarkdownForPreview(cleanBody, 240);
        const fallbackSummary = cleanSummary || K.truncateUtf8Str((flatBody || cleanUrl || cleanTitle), 244);
        if (fallbackSummary.length < 6 || (!flatBody && !cleanUrl && fallbackSummary === cleanTitle)) {
            throw new Error("Write at least a few words or add an https:// link before publishing.");
        }
        const cleanTag = K.truncateUtf8Str(authorTag || "@anon", 28) || "@anon";

        let fMeta = resolveLiveForumUnlockMeta();
        if (fMeta && fMeta.can_publish_board_post === false && (Date.now() - P.getLastPocketSyncAt()) > 4000) {
            await P.refreshPocketState(false);
            fMeta = resolveLiveForumUnlockMeta();
        }
        if (fMeta && typeof fMeta === "object" && fMeta.can_publish_board_post === false) {
            const reqBig = K.nahBig(fMeta.topic_unlock_zaps_required_nah || minPostZapNah);
            const earnedBig = K.nahBig(fMeta.earned_l1_zaps_nah || 0);
            throw new Error(
                `Topic publishing unlocks after earning ${K.formatNahInt(reqBig)} in zaps from Bitcoin timechain-backed members (${earnedBig.toLocaleString("en-US")} earned so far) or completing 1 confirmed Top-Up on the Bitcoin timechain.`
            );
        }

        const reqMinBig = K.parseStrictNahAmount(minPostZapNah) || DEFAULT_SIGNAL_POST_MIN_ZAP_NAH;
        const bounds = P.getPocketZapFloorBounds(stInfo);
        const amtBig = reqMinBig > bounds.minTapBig ? reqMinBig : bounds.minTapBig;
        const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "topic stamp + fee", (curBal, aBig, fBig, dc) => {
            const keepOpenNeed = aBig + fBig + dc.minFloorBig;
            return !dc.enough
                ? `Publishing a topic costs ${K.formatNahInt(aBig + fBig)} (you have ${K.formatNahInt(curBal)} — earn zaps on your comments or top up your Pocket first).`
                : `Publishing costs ${K.formatNahInt(aBig + fBig)} and an open Pocket must keep at least ${K.formatNahInt(dc.minFloorBig)} remaining (or empty cleanly to 0) — hold at least ${K.formatNahInt(keepOpenNeed)} (you have ${K.formatNahInt(curBal)}).`;
        });

        const basePostFields = {
            author_address: myAddr,
            title: cleanTitle,
            summary: cleanSummary,
            body_md: cleanBody,
            ext_url: cleanUrl,
            author_tag: cleanTag
        };

        return await P.withPocketActionBusy(async () => {
            return await P.withButtonBusy(btnEl, "⚡ PUBLISHING...", async () => {
                const res = await executeAtomicOrLegacyBoardPublish({
                    myAddr,
                    myStUrl,
                    stInfo,
                    coldAddr,
                    amtBig,
                    feeBig,
                    atomicPath: "/station/v1/board/post",
                    atomicAction: "board_post_pay",
                    buildAtomicParts: (nonce) => [myAddr, amtBig.toString(), feeBig.toString(), String(nonce)],
                    buildAtomicPayload: (nonce) => ({
                        ...basePostFields,
                        amount_nah: K.toJsonSafeInt(amtBig),
                        signed_fee_nah: K.toJsonSafeInt(feeBig),
                        auth_nonce: nonce
                    }),
                    legacyRejectRe: /Post zap receipt ID/i,
                    legacyAction: "board_post",
                    buildLegacyParts: (tid) => [myAddr, tid],
                    buildLegacyPayload: (tid) => ({
                        ...basePostFields,
                        transfer_id: tid
                    }),
                    matchRecoveredFn: (fRef) => (fRef && !fRef.comment_id)
                        ? { post: { post_id: fRef.post_id, title: cleanTitle } }
                        : null
                });
                if (res.recovered) return res;
                return {
                    ok: true,
                    recovered: false,
                    sigOk: res.sigOk,
                    post: (res.pubResp && res.pubResp.post) || null,
                    receipt: res.receipt
                };
            });
        });
    }

    async function publishSignalBoardComment({
        postId,
        parentId = "",
        bodyMd = "",
        authorTag = "@anon",
        btnEl = null
    }) {
        const { myAddr, myStUrl, stInfo } = await ensureForumPocketReady(
            "commenting",
            "Unlock your Pocket or tap 🎁 GET 150,000 FREE nahs first to comment."
        );
        const coldAddr = P.getValidStationColdAddress(stInfo);
        if (!coldAddr) throw new Error("This Station has not set up a receiving address for forum comments.");

        const cleanPid = cleanForumItemId(postId, "Forum post ID");
        const cleanParId = cleanForumItemId(parentId, "Parent comment ID", true);
        const cleanBody = cleanForumBodyText(bodyMd, maxCommentBodyChars, "Comment");
        if (Array.from(cleanBody).length < 2) {
            throw new Error("Comment must be at least 2 characters.");
        }
        const cleanTag = K.truncateUtf8Str(authorTag || "@anon", 28) || "@anon";

        const lastLocalMs = LAST_OWN_COMMENT_AT_MS.get(myAddr) || 0;
        if (lastLocalMs > 0 && (Date.now() - lastLocalMs) < (SIGNAL_COMMENT_COOLDOWN_SEC * 1000)) {
            const waitSec = Math.max(1, Math.ceil(((SIGNAL_COMMENT_COOLDOWN_SEC * 1000) - (Date.now() - lastLocalMs)) / 1000));
            throw new Error(`Please wait ${waitSec}s before posting another comment.`);
        }

        const reqMinBig = K.parseStrictNahAmount(minCommentZapNah) || DEFAULT_SIGNAL_COMMENT_MIN_ZAP_NAH;
        const bounds = P.getPocketZapFloorBounds(stInfo);
        const amtBig = reqMinBig > bounds.minTapBig ? reqMinBig : bounds.minTapBig;
        const { feeBig } = computeForumSpendPlan(amtBig, stInfo, "comment stamp + fee", (curBal, aBig, fBig, dc) => {
            if (!dc.enough) {
                return curBal === 0n
                    ? "Your Pocket balance is 0 nahs — tap 🎁 GET 150,000 FREE nahs (or 📥 TOP UP) first to comment."
                    : `Commenting costs ${K.formatNahInt(aBig + fBig)} (you have ${K.formatNahInt(curBal)} available).`;
            }
            return `Commenting costs ${K.formatNahInt(aBig + fBig)} and an open Pocket must keep at least ${K.formatNahInt(dc.minFloorBig)} remaining (you have ${K.formatNahInt(curBal)} — receive a zap or top up to keep commenting).`;
        });

        const baseCommentFields = {
            author_address: myAddr,
            post_id: cleanPid,
            parent_id: cleanParId,
            body_md: cleanBody,
            author_tag: cleanTag
        };

        return await P.withPocketActionBusy(async () => {
            return await P.withButtonBusy(btnEl, "💬 POSTING...", async () => {
                const res = await executeAtomicOrLegacyBoardPublish({
                    myAddr,
                    myStUrl,
                    stInfo,
                    coldAddr,
                    amtBig,
                    feeBig,
                    atomicPath: "/station/v1/board/comment",
                    atomicAction: "board_comment_pay",
                    buildAtomicParts: (nonce) => [myAddr, cleanPid, cleanParId, amtBig.toString(), feeBig.toString(), String(nonce)],
                    buildAtomicPayload: (nonce) => ({
                        ...baseCommentFields,
                        amount_nah: K.toJsonSafeInt(amtBig),
                        signed_fee_nah: K.toJsonSafeInt(feeBig),
                        auth_nonce: nonce
                    }),
                    legacyRejectRe: /Comment zap receipt ID/i,
                    legacyAction: "board_comment",
                    buildLegacyParts: (tid) => [myAddr, cleanPid, cleanParId, tid],
                    buildLegacyPayload: (tid) => ({
                        ...baseCommentFields,
                        transfer_id: tid
                    }),
                    matchRecoveredFn: (fRef) => (fRef && fRef.post_id === cleanPid && fRef.comment_id)
                        ? { comment: { comment_id: fRef.comment_id }, post: null }
                        : null
                });
                K.putBoundedLru(LAST_OWN_COMMENT_AT_MS, myAddr, Date.now(), 16);
                if (res.recovered) return res;
                const createdComment = (res.pubResp && res.pubResp.comment) || null;
                if (createdComment) cacheThreadComments(myStUrl, cleanPid, [createdComment]);
                return {
                    ok: true,
                    recovered: false,
                    sigOk: res.sigOk,
                    comment: createdComment,
                    post: (res.pubResp && res.pubResp.post) || null,
                    receipt: res.receipt
                };
            });
        });
    }

    // --- 5. FORUM HOST BAR, UPFRONT TOPIC GATE, COUNTERS, SAVE-WALLET PILL & FAUCET BUTTON SYNC ---
    const countCodepoints = (str) => Array.from(String(str ?? "")).length;

    function updateCharCounterUi(textareaId, counterId, maxChars) {
        const ta = byId(textareaId);
        const cntEl = byId(counterId);
        if (!ta || !cntEl) return;
        const used = countCodepoints(ta.value);
        cntEl.textContent = `${used.toLocaleString("en-US")} / ${maxChars.toLocaleString("en-US")}`;
        cntEl.className = "mono fs-xs " + (used > maxChars ? "txt-purple fw-700" : (used > Math.floor(maxChars * 0.92) ? "txt-gold" : "txt-muted"));
    }

    function resolveLiveForumUnlockMeta() {
        const effSt = getEffectiveForumStationUrl();
        const snap = P.getWalletStateSnap();
        if (effSt === P.getActivePocketStationUrl() && snap && snap.faucet && typeof snap.faucet === "object") {
            return snap.faucet;
        }
        return latestBoardFaucetMeta;
    }

    function renderTopicUnlockStatusUi() {
        const el = byId("signal-topic-unlock-status");
        const pubBtn = byId("btn-submit-signal-post");
        const setPubBtnState = (disabled, label) => {
            if (!pubBtn || topicPublishInFlight) return;
            pubBtn.disabled = Boolean(disabled);
            pubBtn.textContent = label;
        };

        const effSt = getEffectiveForumStationUrl();
        const pocketSt = P.getActivePocketStationUrl();

        if (!isAnyWalletUnlocked()) {
            const hasVault = K.hasStoredVault();
            if (el) {
                el.style.display = "block";
                const ctaHtml = hasVault
                    ? `<button type="button" data-forum-unlock-pocket="1" class="zap-inline-btn">🔓 UNLOCK POCKET &rarr;</button>`
                    : `<button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 GET 150,000 FREE nahs</button>`;
                const leadHtml = hasVault
                    ? `🔒 <strong>Pocket Locked:</strong> Unlock your saved Pocket first to publish topics (new Pockets unlock topics after earning <strong>${esc(K.formatNahInt(minPostZapNah))}</strong> in zaps from Bitcoin timechain-backed members or 1 confirmed <strong>📥 TOP UP</strong>).`
                    : `🎁 <strong>Start With Free Comments First:</strong> Claim <strong>150,000 free nahs</strong> to comment and zap in active threads right away — top-level topics unlock automatically once your comments earn <strong>${esc(K.formatNahInt(minPostZapNah))}</strong> in zaps from Bitcoin timechain-backed members (or after 1 confirmed <strong>📥 TOP UP</strong>).`;
                P.setHtmlIfChanged(el, `${leadHtml}<div class="chip-row">${ctaHtml}</div>`);
            }
            setPubBtnState(true, hasVault ? "🔒 UNLOCK POCKET TO PUBLISH" : "🔒 CLAIM 150,000 FREE nahs FIRST");
            return false;
        }

        if (!isPersonalUnlocked()) {
            if (el) {
                el.style.display = "block";
                P.setHtmlIfChanged(
                    el,
                    `❄️ <strong>Shop Register / Station Key Open:</strong> Switch to a personal Pocket in <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">🔐 POCKET</button> to publish forum topics.`
                );
            }
            setPubBtnState(true, "🔒 PERSONAL POCKET REQUIRED");
            return false;
        }

        if (effSt !== pocketSt) {
            const hostLbl = P.formatShopChipLabel(effSt);
            if (el) {
                el.style.display = "block";
                P.setHtmlIfChanged(
                    el,
                    `🌐 Your Pocket is connected to <strong>${esc(P.formatShopChipLabel(pocketSt))}</strong> — <button type="button" class="zap-inline-btn" data-forum-connect-pocket="${esc(effSt)}">🔄 SWITCH POCKET TO ${esc(hostLbl)}</button> to publish here.`
                );
            }
            setPubBtnState(true, `🔄 CONNECT POCKET TO ${hostLbl}`);
            return false;
        }

        const fMeta = resolveLiveForumUnlockMeta();
        if (fMeta && typeof fMeta === "object" && fMeta.can_publish_board_post === false) {
            const reqBig = K.nahBig(fMeta.topic_unlock_zaps_required_nah || minPostZapNah);
            const earnedBig = K.nahBig(fMeta.earned_l1_zaps_nah || 0);
            const remBig = reqBig > earnedBig ? (reqBig - earnedBig) : 1n;
            if (el) {
                el.style.display = "block";
                P.setHtmlIfChanged(
                    el,
                    `🔒 <strong>New Topic Publishing Locked (${esc(earnedBig.toLocaleString("en-US"))} / ${esc(K.formatNahInt(reqBig))} earned):</strong> Join any thread below with a <strong>${esc(K.formatNahInt(minCommentZapNah))}</strong> comment — earning <strong>${esc(K.formatNahInt(remBig))}</strong> more in zaps from Bitcoin timechain-backed members unlocks new topics automatically (or complete 1 confirmed <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">📥 TOP UP</button>).<div class="chip-row"><button type="button" class="zap-mini-btn" data-forum-recheck-unlock="1">↻ CHECK UNLOCK</button></div>`
                );
            }
            setPubBtnState(true, `🔒 EARN ${K.formatNahInt(remBig)} MORE IN COMMENT ZAPS TO PUBLISH`);
            return false;
        }

        if (el) {
            if (fMeta && typeof fMeta === "object" && fMeta.can_publish_board_post === true) {
                el.style.display = "block";
                P.setHtmlIfChanged(el, `<span class="txt-blue fw-700">✓ Topic publishing unlocked — ready to publish (${esc(K.formatNahInt(minPostZapNah))})</span>`);
            } else if (!P.getWalletStateSnap()) {
                el.style.display = "block";
                P.setHtmlIfChanged(el, `<span class="txt-gold fw-700">⏳ Syncing Pocket topic-unlock status...</span>`);
            } else {
                el.style.display = "none";
            }
        }
        setPubBtnState(false, `⚡ PUBLISH (${K.formatNahInt(minPostZapNah)})`);
        return true;
    }

    function renderForumStationBar() {
        const bar = byId("signal-station-bar");
        if (!bar) return;

        const effSt = getEffectiveForumStationUrl();
        const pocketSt = P.getActivePocketStationUrl();
        const isOverride = Boolean(forumStationOverride && effSt !== pocketSt);
        const hostLbl = P.formatShopChipLabel(effSt);

        const mismatchActionsHtml = isOverride
            ? `
                <button type="button" class="zap-inline-btn" data-forum-connect-pocket="${esc(effSt)}" title="Connect your Pocket to this Forum Station">🔄 CONNECT POCKET HERE</button>
                <button type="button" class="zap-mini-btn" data-forum-reset-host="1" title="Return to your Pocket's Station">↩ ${esc(P.formatShopChipLabel(pocketSt))}</button>
            `
            : "";

        const editorHtml = forumHostEditorOpen
            ? `
                <div class="input-row mt-2 mb-0">
                    <input type="url" id="signal-host-url-input" class="sovereign-input input-compact flex-1" value="${esc(effSt)}" placeholder="https://station.nahkahmotors.com" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
                    <button type="button" class="btn-primary btn-compact" data-forum-apply-host="1">LOAD FORUM</button>
                    ${forumStationOverride ? `<button type="button" class="btn-cream btn-compact" data-forum-reset-host="1">RESET</button>` : ""}
                </div>
            `
            : "";

        bar.style.display = "block";
        P.setHtmlIfChanged(bar, `
            <div class="flex-between">
                <span class="mono fs-xs fw-700 ${isOverride ? "txt-gold" : "txt-ink"}">
                    🏛️ FORUM HOST: <span class="txt-blue">${esc(hostLbl)}</span>${isOverride ? " (EXTERNAL)" : ""}
                </span>
                <div class="btn-row">
                    ${mismatchActionsHtml}
                    <button type="button" class="zap-mini-btn" data-forum-toggle-host-input="1">${forumHostEditorOpen ? "✕ CLOSE" : "🌐 SWITCH HOST"}</button>
                </div>
            </div>
            ${editorHtml}
        `);

        if (forumHostEditorOpen) {
            const hostInp = byId("signal-host-url-input");
            P.bindEnterKey(hostInp, () => applyForumHostInput());
        }
    }

    function applyForumHostInput() {
        const inp = byId("signal-host-url-input");
        const rawVal = String((inp && inp.value) || "").trim();
        let normUrl;
        try {
            normUrl = K.coerceStationInputUrl(rawVal || P.getActivePocketStationUrl(), true);
        } catch (err) {
            showForumNotice("⚠️ " + esc(err.message), true, true);
            return;
        }
        if (!K.canUseStationFromPage(normUrl, P.getActivePocketStationUrl())) {
            showForumNotice("⚠️ Localhost Station addresses cannot be loaded from a public web page.", true, true);
            return;
        }
        forumStationOverride = normUrl === P.getActivePocketStationUrl() ? "" : normUrl;
        forumHostEditorOpen = false;
        resetOpenCustomZapState();
        hideForumNotice();
        renderForumStationBar();
        renderTopicUnlockStatusUi();
        if (activeThreadPostId) closeForumThread(true);
        refreshFeed(true, false);
    }

    function syncForumCostLabels() {
        const pubCmtBtn = byId("btn-submit-signal-comment");
        if (pubCmtBtn && !pubCmtBtn.disabled) {
            pubCmtBtn.textContent = `💬 COMMENT (${K.formatNahInt(minCommentZapNah)})`;
        }

        updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
        updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
        renderTopicUnlockStatusUi();
    }

    function syncFaucetButton(fastBalanceOverride = null) {
        const savePill = byId("btn-board-save-wallet");
        if (savePill) {
            const showSavePill = Boolean(
                isAnyWalletUnlocked() &&
                K.isEphemeralGeneratedSession()
            );
            savePill.style.display = showSavePill ? "inline-flex" : "none";
        }

        const btn = byId("btn-board-try-faucet");
        if (!btn || btn.disabled) return;
        const effSt = getEffectiveForumStationUrl();
        const pocketSt = P.getActivePocketStationUrl();
        if (effSt !== pocketSt) {
            btn.className = "zap-inline-btn";
            btn.textContent = `🔄 CONNECT POCKET TO ${P.formatShopChipLabel(effSt)}`;
            return;
        }
        if (isPersonalUnlocked()) {
            const bal = fastBalanceOverride !== null ? K.nahBig(fastBalanceOverride) : P.getPocketBalanceBig();
            if (bal > 0n) {
                btn.className = "zap-mini-btn";
                btn.textContent = `⚡ POCKET: ${K.formatNahInt(bal)}`;
            } else {
                btn.className = "zap-inline-btn";
                btn.textContent = "🎁 CLAIM 150,000 FREE nahs";
            }
        } else if (isAnyWalletUnlocked()) {
            btn.className = "zap-mini-btn";
            btn.textContent = "🔐 SWITCH POCKET";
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
        boardSupportsShareCards = Boolean(typeof data.pay_app_url === "string" && data.pay_app_url.trim());
        if (stUrl === P.getActivePocketStationUrl() && data.faucet && typeof data.faucet === "object") {
            latestBoardFaucetMeta = data.faucet;
        }
        minZapNah = Math.max(1, Math.floor(Number(data.min_zap_nah || minZapNah || 100)));
        minPostZapNah = Math.max(1, Math.floor(Number(data.min_post_zap_nah || minPostZapNah || 100000)));
        minCommentZapNah = Math.max(1, Math.floor(Number(data.min_comment_zap_nah || minCommentZapNah || 1000)));
        if (Number(data.max_post_body_chars) >= 1000) maxPostBodyChars = Math.floor(Number(data.max_post_body_chars));
        if (Number(data.max_comment_body_chars) >= 500) maxCommentBodyChars = Math.floor(Number(data.max_comment_body_chars));
        renderForumStationBar();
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

    // --- 6. CARD RENDERERS (POST CARDS, AUTHOR ACTIONS, PASSIVE 🔎 CHIPS, CUSTOM ZAP PILL & COMMENT TREE) ---
    function isZappableForumAuthor(authorAddr) {
        const clean = K.normLower(authorAddr);
        if (!K.isValidP2trAddress(clean)) return false;
        const nums = K.getNumsColdAddress();
        if (nums && clean === nums) return false;
        const stInfo = getEffectiveForumStationUrl() === P.getActivePocketStationUrl() ? P.getPocketStationInfo() : null;
        return !K.getForbiddenRecipientReason(clean, stInfo);
    }

    function renderZapBarHtml({ itemKind, itemId, authorAddr, isMine, preset1, preset2 }) {
        if (isMine || !isZappableForumAuthor(authorAddr)) {
            return "";
        }
        const itemKey = `${itemKind === "comment" ? "cmt" : "post"}:${itemId}`;
        if (openCustomZapKey === itemKey) {
            const valStr = openCustomZapDraft || Math.max(1000, preset1 * 10).toLocaleString("en-US");
            return `
                <div class="signal-zap-bar">
                    <span class="signal-custom-zap-pill">
                        <input type="text" inputmode="numeric" maxlength="18" class="sovereign-input input-compact mono signal-custom-zap-input" data-signal-custom-input="${esc(itemKey)}" value="${esc(valStr)}" placeholder="nahs" aria-label="Custom zap amount in nahs">
                        <button type="button" class="signal-zap-btn" data-signal-custom-send="${esc(itemId)}" data-signal-custom-kind="${esc(itemKind)}" data-signal-zap-recip="${esc(authorAddr)}">⚡ SEND</button>
                        <button type="button" class="zap-mini-btn" data-signal-custom-cancel="1" title="Cancel custom zap">✕</button>
                    </span>
                </div>
            `;
        }
        const dataAttr = itemKind === "comment" ? "data-signal-zap-comment" : "data-signal-zap-post";
        return `
            <div class="signal-zap-bar">
                <button type="button" class="signal-zap-btn" ${dataAttr}="${esc(itemId)}" data-signal-zap-recip="${esc(authorAddr)}" data-signal-zap-amt="${preset1}">⚡ +${esc(preset1.toLocaleString("en-US"))}</button>
                <button type="button" class="signal-zap-btn" ${dataAttr}="${esc(itemId)}" data-signal-zap-recip="${esc(authorAddr)}" data-signal-zap-amt="${preset2}">⚡ +${esc(preset2.toLocaleString("en-US"))}</button>
                <button type="button" class="zap-mini-btn" data-signal-open-custom="${esc(itemKey)}" title="Enter a custom nahs tip">⚡ OTHER</button>
            </div>
        `;
    }

    function focusOpenCustomZapInput() {
        if (!openCustomZapKey || !shouldFocusCustomZap) return;
        shouldFocusCustomZap = false;
        const cardRoot = byId("signal-board-card");
        if (!cardRoot) return;
        const inp = cardRoot.querySelector("input[data-signal-custom-input]");
        if (inp) {
            setTimeout(() => {
                try {
                    inp.focus({ preventScroll: true });
                    inp.select();
                } catch (e) {}
            }, 30);
        }
    }

    function renderSignalPostCardHtml(post, { isThreadHero = false } = {}) {
        const pid = String((post && post.post_id) || "").trim();
        const isSeeded = Boolean(post && post.is_seeded);
        const epNum = (post && post.episode_num !== null && post.episode_num !== undefined) ? Number(post.episode_num) : null;
        const authorAddr = K.normLower(post && post.author_address);
        const myAddr = (isAnyWalletUnlocked() && P.getUnlockedAccount().address) || "";
        const isMine = Boolean(myAddr && authorAddr === myAddr);
        const stUrl = boardStationUrl || getEffectiveForumStationUrl();
        const stAttr = stUrl ? ` data-inspect-station="${esc(stUrl)}"` : "";

        const timeTxt = post && post.created_at ? ` • ${P.formatLocalTime(post.created_at)}` : "";
        const authorTagText = (post && post.author_tag) || "@anon";
        let badgeHtml;
        if (isSeeded && epNum !== null) {
            badgeHtml = `<span class="signal-ep-badge">📡 EPISODE ${esc(epNum)} • GENESIS SERIES</span>`;
        } else if (K.isValidP2trAddress(authorAddr)) {
            badgeHtml = `<button type="button" class="signal-ep-badge community-badge signal-author-btn" data-signal-filter-author="${esc(authorAddr)}" title="Filter topics by ${esc(authorTagText)}">⚡ ${esc(authorTagText)} • ${P.shortAddress(authorAddr)}${isMine ? " (YOU)" : ""}${esc(timeTxt)}</button>`;
        } else {
            badgeHtml = `<span class="signal-ep-badge community-badge">⚡ ${esc(authorTagText)} • ${P.shortAddress(authorAddr)}${isMine ? " (YOU)" : ""}${esc(timeTxt)}</span>`;
        }

        const totZappedBig = K.nahBig(post && post.total_zapped_nah);
        const zapCnt = Math.max(0, Math.floor(Number((post && post.zap_count) || 0)));
        const cmtCnt = Math.max(0, Math.floor(Number((post && post.comment_count) || 0)));
        const lastTid = K.normLower(post && post.last_zap_transfer_id);
        const lastRcptChip = K.isHexStr(lastTid, 32)
            ? ` <button type="button" class="receipt-code-tag" data-inspect-query="${esc(lastTid)}"${stAttr} title="Verify latest zap receipt signature">${esc("🔎 " + K.formatReceiptMatchCode(lastTid))}</button>`
            : "";

        const safeExtUrl = sanitizeExternalPostUrl(post && post.ext_url);
        const rawBody = String((post && post.body_md) || "").trim();
        const hasBody = Boolean(rawBody);
        const isTrunc = Boolean(post && post.body_truncated);

        const preset1 = Math.max(1, Math.floor(Number(minZapNah || 100)));
        const preset2 = Math.max(preset1 * 10, 1000);

        const titleHtml = isThreadHero
            ? `<h3 class="signal-post-title">${esc((post && post.title) || "")}</h3>`
            : `<button type="button" class="signal-title-btn" data-signal-open-thread="${esc(pid)}">${esc((post && post.title) || "")}</button>`;

        const rawSummary = String((post && post.summary) || "").trim();
        const showSummary = Boolean(rawSummary && (!isThreadHero || !hasBody || !rawBody.startsWith(rawSummary.replace(/…$/, ""))));
        const summaryHtml = showSummary
            ? `<p class="signal-post-summary">${formatForumRichTextHtml(rawSummary, { inlineOnly: true })}</p>`
            : "";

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
                        `<button type="button" class="zap-mini-btn" data-signal-open-thread="${esc(pid)}">📖 READ MORE &rarr;</button>`
                    );
                } else {
                    const isOpen = expandedFeedBodies.has(pid);
                    leftActions.push(
                        `<button type="button" class="zap-mini-btn" data-toggle-signal-body="${esc(pid)}">${isOpen ? "▲ HIDE TEXT" : "📖 QUICK READ"}</button>`
                    );
                }
            }
            leftActions.push(
                `<button type="button" class="zap-mini-btn" data-signal-share-post="${esc(pid)}" title="Copy link">🔗 SHARE</button>`
            );
        }
        if (safeExtUrl) {
            leftActions.push(
                `<a href="${esc(safeExtUrl)}" target="_blank" rel="noopener noreferrer" class="zap-mini-btn">${isSeeded ? "🔗 SN ARCHIVE ↗" : "🔗 OPEN LINK ↗"}</a>`
            );
        }

        const zapBarHtml = renderZapBarHtml({ itemKind: "post", itemId: pid, authorAddr, isMine, preset1, preset2 });
        const footHtml = (leftActions.length > 0 || zapBarHtml)
            ? `
                <div class="signal-post-foot">
                    <div class="btn-row">${leftActions.join("")}</div>
                    ${zapBarHtml}
                </div>
            `
            : "";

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
                ${footHtml}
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
        const moreCmtWrap = byId("signal-comments-more-wrap");
        const moreCmtBtn = byId("btn-signal-more-comments");
        if (!postSlot || !listEl) return;

        renderForumStationBar();
        syncFaucetButton();
        syncForumCostLabels();

        if (!activeThreadPost) {
            P.setHtmlIfChanged(postSlot, `<div class="fs-sm txt-muted text-center">Loading thread...</div>`);
            if (headingEl) headingEl.textContent = "💬 COMMENTS (0)";
            P.setHtmlIfChanged(listEl, "");
            if (moreCmtWrap) moreCmtWrap.style.display = "none";
            return;
        }

        P.setHtmlIfChanged(postSlot, renderSignalPostCardHtml(activeThreadPost, { isThreadHero: true }));

        const ordered = orderThreadedComments(activeThreadComments);
        const totalCnt = Math.max(ordered.length, threadTotalComments, Math.floor(Number(activeThreadPost.comment_count || 0)));
        if (headingEl) headingEl.textContent = `💬 COMMENTS (${totalCnt.toLocaleString("en-US")})`;

        if (ordered.length === 0) {
            P.setHtmlIfChanged(
                listEl,
                `<div class="fs-sm txt-muted text-center">No comments yet — be the first to reply above.</div>`
            );
            if (moreCmtWrap) moreCmtWrap.style.display = "none";
            focusOpenCustomZapInput();
            return;
        }

        const pid = activeThreadPost.post_id;
        const postAuthor = K.normLower(activeThreadPost.author_address);
        const myAddr = (isAnyWalletUnlocked() && P.getUnlockedAccount().address) || "";
        const stUrl = boardStationUrl || getEffectiveForumStationUrl();
        const stAttr = stUrl ? ` data-inspect-station="${esc(stUrl)}"` : "";
        const preset1 = Math.max(1, Math.floor(Number(minZapNah || 100)));
        const preset2 = Math.max(preset1 * 10, 1000);

        const byCommentId = new Map(activeThreadComments.map((c) => [c.comment_id, c]));

        const commentsHtml = ordered.map(({ comment: cmt, visualDepth }) => {
            const cid = String(cmt.comment_id || "").trim();
            const cmtAuthor = K.normLower(cmt.author_address);
            const cmtTagText = cmt.author_tag || "@anon";
            const isMine = Boolean(myAddr && cmtAuthor === myAddr);
            const isOp = Boolean(postAuthor && cmtAuthor === postAuthor && !activeThreadPost.is_seeded);
            const isHighlighted = Boolean(activeThreadHighlightCommentId && cid === activeThreadHighlightCommentId);
            const totZappedBig = K.nahBig(cmt.total_zapped_nah);
            const zapCnt = Math.max(0, Math.floor(Number(cmt.zap_count) || 0));
            const lastTid = K.normLower(cmt.last_zap_transfer_id);
            const lastRcptChip = K.isHexStr(lastTid, 32)
                ? ` <button type="button" class="receipt-code-tag" data-inspect-query="${esc(lastTid)}"${stAttr} title="Verify latest comment zap receipt signature">${esc("🔎 " + K.formatReceiptMatchCode(lastTid))}</button>`
                : "";

            const parentCmt = cmt.parent_id ? byCommentId.get(cmt.parent_id) : null;
            const parentTagHtml = parentCmt
                ? ` <span class="mono fs-xs txt-blue">↳ ${esc(parentCmt.author_tag || "@anon")}</span>`
                : "";

            const scoreHtml = totZappedBig > 0n
                ? `<span class="signal-score-pill">⚡ ${esc(K.formatNahInt(totZappedBig))} • ${esc(zapCnt.toLocaleString("en-US"))}</span>`
                : "";

            const authorNameHtml = isZappableForumAuthor(cmtAuthor)
                ? `<button type="button" class="signal-cmt-author-btn" data-inspect-query="${esc(cmtAuthor)}"${stAttr} title="Inspect ${esc(cmtTagText)} wallet &amp; activity">${esc(cmtTagText)}</button>`
                : `<strong class="fs-sm">${esc(cmtTagText)}</strong>`;

            const cmtZapBarHtml = renderZapBarHtml({ itemKind: "comment", itemId: cid, authorAddr: cmtAuthor, isMine, preset1, preset2 });

            return `
                <div id="signal-cmt-${esc(cid)}" class="signal-comment-card${isHighlighted ? " is-highlighted" : ""}" style="--cmt-depth: ${visualDepth};">
                    <div class="signal-comment-head">
                        <div class="btn-row">
                            ${authorNameHtml}
                            ${isOp ? `<span class="signal-op-badge">OP</span>` : ""}
                            ${parentTagHtml}
                            <span class="mono fs-xs txt-muted">• ${P.shortAddress(cmtAuthor)}${isMine ? " (YOU)" : ""} • ${esc(P.formatLocalTime(cmt.created_at))}</span>
                        </div>
                        <div class="btn-row">${scoreHtml}${lastRcptChip}</div>
                    </div>
                    <div class="signal-comment-body">${formatForumRichTextHtml(cmt.body_md)}</div>
                    <div class="signal-comment-foot">
                        <div class="btn-row">
                            <button type="button" class="zap-mini-btn" data-signal-reply-comment="${esc(cid)}" data-signal-reply-tag="${esc(cmtTagText)}">↩ REPLY</button>
                            <button type="button" class="zap-mini-btn" data-signal-share-post="${esc(pid)}" data-signal-share-comment="${esc(cid)}" title="Copy link">🔗 SHARE</button>
                        </div>
                        ${cmtZapBarHtml}
                    </div>
                </div>
            `;
        }).join("");

        P.setHtmlIfChanged(listEl, commentsHtml);

        if (moreCmtWrap) {
            if (threadHasMoreComments && ordered.length < totalCnt) {
                moreCmtWrap.style.display = "block";
                const rem = Math.max(1, totalCnt - ordered.length);
                if (moreCmtBtn && !loadMoreCommentsInFlight) {
                    moreCmtBtn.textContent = `▼ LOAD MORE COMMENTS (${rem.toLocaleString("en-US")} MORE)`;
                }
            } else {
                moreCmtWrap.style.display = "none";
            }
        }
        focusOpenCustomZapInput();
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

        renderForumStationBar();
        syncFaucetButton();
        syncForumCostLabels();

        document.querySelectorAll(".signal-sort-btn[data-signal-sort]").forEach((btn) => {
            btn.classList.toggle("active", btn.getAttribute("data-signal-sort") === activeSort);
        });
        if (clearSearchBtn) {
            clearSearchBtn.style.display = activeSearchQuery ? "inline-flex" : "none";
        }

        const isMineMode = activeSort === "mine";
        const effSt = getEffectiveForumStationUrl();
        const isExternalHost = effSt !== P.getActivePocketStationUrl();
        const showPinnedBar = !isMineMode && activeSort !== "genesis" && !activeSearchQuery && pinnedPosts.length > 0;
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

        if (isMineMode && isExternalHost) {
            P.setHtmlIfChanged(
                listEl,
                `<div class="fs-sm txt-muted text-center">Connect your Pocket to <strong>${esc(P.formatShopChipLabel(effSt))}</strong> first to filter your topics here:<div class="mt-2"><button type="button" class="zap-inline-btn" data-forum-connect-pocket="${esc(effSt)}">🔄 CONNECT POCKET HERE</button></div></div>`
            );
            if (moreWrap) moreWrap.style.display = "none";
            return;
        }

        if (isMineMode && !isAnyWalletUnlocked()) {
            const unlockCta = K.hasStoredVault()
                ? `<button type="button" data-forum-unlock-pocket="1" class="zap-inline-btn">🔓 UNLOCK POCKET &rarr;</button>`
                : `<button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 GET 150,000 FREE nahs</button>`;
            P.setHtmlIfChanged(
                listEl,
                `<div class="fs-sm txt-muted text-center">Unlock your Pocket first to view your topics:<div class="mt-2">${unlockCta}</div></div>`
            );
            if (moreWrap) moreWrap.style.display = "none";
            return;
        }

        if (feedPosts.length === 0) {
            let emptyMsg;
            if (activeSearchQuery) {
                emptyMsg = `No topics matched "<strong>${esc(activeSearchQuery)}</strong>".`;
            } else if (isMineMode) {
                emptyMsg = `No topics published on <strong>${esc(P.formatShopChipLabel(effSt))}</strong> yet.`;
            } else if (activeSort === "genesis") {
                emptyMsg = "No Genesis Series episodes found on this Station.";
            } else {
                emptyMsg = "No community topics yet — open a <strong>Genesis Episode</strong> above or tap <strong>✍️ NEW TOPIC</strong>.";
            }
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
        focusOpenCustomZapInput();
    }

    function syncReplyBannerUi() {
        const bar = byId("signal-reply-target-bar");
        const lbl = byId("signal-reply-target-lbl");
        const quoteEl = byId("signal-reply-target-quote");
        const titleEl = byId("signal-comment-compose-title");
        if (!bar) return;
        if (activeReplyTarget && activeReplyTarget.commentId) {
            bar.style.display = "flex";
            if (lbl) lbl.textContent = activeReplyTarget.authorTag || "@anon";
            if (quoteEl) {
                if (activeReplyTarget.quote) {
                    quoteEl.textContent = `"${activeReplyTarget.quote}"`;
                    quoteEl.style.display = "block";
                } else {
                    quoteEl.textContent = "";
                    quoteEl.style.display = "none";
                }
            }
            if (titleEl) titleEl.textContent = "↩ WRITE YOUR REPLY";
        } else {
            bar.style.display = "none";
            if (quoteEl) {
                quoteEl.textContent = "";
                quoteEl.style.display = "none";
            }
            if (titleEl) titleEl.textContent = "💬 ADD A COMMENT";
        }
    }

    // --- 7. NETWORK FETCHERS (EXTERNAL-HOST PRIVACY GUARD, FEED PAGINATION & FULL-TEXT THREADS) ---
    async function refreshFeed(isManual = false, appendMore = false) {
        const listEl = byId("signal-board-list");
        if (!listEl) return false;

        const stUrl = getEffectiveForumStationUrl();
        const isSamePocketStation = stUrl === P.getActivePocketStationUrl();
        const acc = P.getUnlockedAccount();
        const isUnlocked = Boolean(acc && acc.address && K.isSessionUnlocked());

        if (activeSort === "mine" && (!isUnlocked || !isSamePocketStation)) {
            feedPosts = [];
            feedTotalPosts = 0;
            feedHasMore = false;
            feedNextOffset = 0;
            if (!activeThreadPostId) renderFeedViewDom();
            return true;
        }

        if (navigator.onLine === false) {
            if (!feedPosts.length && !pinnedPosts.length) {
                P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-purple fw-700 text-center">Reconnect to the internet to load topics.</div>`);
            }
            return false;
        }

        const reqOffset = appendMore ? feedNextOffset : 0;
        const mySeq = ++boardFetchSeq;

        if (!appendMore && isManual && !feedPosts.length) {
            P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-muted text-center">Loading topics...</div>`);
        }

        try {
            const qs = new URLSearchParams();
            qs.set("sort", activeSort === "mine" ? "new" : activeSort);
            qs.set("limit", String(FORUM_PAGE_LIMIT));
            qs.set("offset", String(reqOffset));
            if (activeSearchQuery) qs.set("q", activeSearchQuery);
            if (isSamePocketStation && isUnlocked) {
                if (activeSort === "mine") qs.set("author", acc.address);
                qs.set("address", acc.address);
            }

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
                P.setHtmlIfChanged(listEl, `<div class="fs-sm txt-purple fw-700 text-center">Could not load topics from ${esc(P.formatShopChipLabel(stUrl))}.</div>`);
            }
            return false;
        }
    }

    async function loadMoreThreadComments() {
        if (loadMoreCommentsInFlight || !activeThreadPostId || !threadHasMoreComments) return false;
        const pid = activeThreadPostId;
        const stUrl = getEffectiveForumStationUrl();
        const isSamePocketStation = stUrl === P.getActivePocketStationUrl();
        const reqOffset = threadNextCommentOffset;
        const btn = byId("btn-signal-more-comments");
        loadMoreCommentsInFlight = true;

        try {
            await P.withButtonBusy(btn, "⏳ LOADING MORE...", async () => {
                const qs = new URLSearchParams();
                qs.set("limit", String(COMMENT_PAGE_LIMIT));
                qs.set("comment_offset", String(reqOffset));
                const acc = P.getUnlockedAccount();
                if (isSamePocketStation && acc && acc.address && K.isSessionUnlocked()) {
                    qs.set("address", acc.address);
                }

                const data = await P.fetchStationJson(
                    stUrl,
                    `/station/v1/board/post/${encodeURIComponent(pid)}?${qs.toString()}`,
                    10000
                );
                if (activeThreadPostId !== pid) return;

                applyForumHeaderMeta(data, stUrl);
                if (data && data.post) {
                    activeThreadPost = data.post;
                    syncCachedPostRecord(activeThreadPost);
                }
                const pageCmts = Array.isArray(data && data.comments) ? data.comments : [];
                cacheThreadComments(stUrl, pid, pageCmts);
                const existingIds = new Set(activeThreadComments.map((c) => c && c.comment_id));
                for (const c of pageCmts) {
                    if (c && !existingIds.has(c.comment_id)) {
                        existingIds.add(c.comment_id);
                        activeThreadComments.push(c);
                    }
                }
                threadNextCommentOffset = reqOffset + pageCmts.length;
                threadTotalComments = Math.max(
                    activeThreadComments.length,
                    Math.floor(Number((data && data.total_comments) ?? (activeThreadPost && activeThreadPost.comment_count) ?? activeThreadComments.length))
                );
                threadHasMoreComments = Boolean(data && data.has_more_comments && pageCmts.length > 0);
            });
            return true;
        } catch (err) {
            showForumNotice("⚠️ " + esc((err && err.message) || "Could not load more comments"), true);
            return false;
        } finally {
            loadMoreCommentsInFlight = false;
            if (activeThreadPostId === pid) renderThreadViewDom();
        }
    }

    async function openForumThread(postId, commentId = "", updateHash = true, stationOverrideUrl = "") {
        const cleanPid = K.normLower(postId);
        const cleanCid = K.normLower(commentId);
        if (!FORUM_ITEM_ID_RE.test(cleanPid)) return false;

        if (stationOverrideUrl) {
            const stCheck = resolveSafeForumStationOverride(stationOverrideUrl, P.getActivePocketStationUrl());
            if (stCheck.blocked) {
                showForumNotice("⚠️ Blocked unsafe or invalid Station address in forum link.", true, true);
                return false;
            }
            if (stCheck.stationUrl) {
                const nextOverride = stCheck.stationUrl === P.getActivePocketStationUrl() ? "" : stCheck.stationUrl;
                if (nextOverride !== forumStationOverride) {
                    forumStationOverride = nextOverride;
                    pinnedPosts = [];
                    feedPosts = [];
                    boardLastFetchedAt = 0;
                }
            }
        }

        if (!activeThreadPostId) {
            savedFeedScrollY = window.scrollY;
        }

        const stUrl = getEffectiveForumStationUrl();
        const switchingPost = activeThreadPostId !== cleanPid || boardStationUrl !== stUrl;
        if (switchingPost && activeThreadPostId) {
            saveCommentDraftFromDom();
        }

        activeThreadPostId = cleanPid;
        activeThreadHighlightCommentId = cleanCid;
        resetOpenCustomZapState();

        if (!isZapsTabActive()) {
            switchTab("tab-zaps", false);
        }

        if (switchingPost) {
            activeReplyTarget = null;
            syncReplyBannerUi();
            const cached = boardStationUrl === stUrl ? findCachedPost(cleanPid) : null;
            activeThreadPost = cached ? { ...cached } : null;
            activeThreadComments = [];
            threadTotalComments = Number((activeThreadPost && activeThreadPost.comment_count) || 0);
            threadHasMoreComments = false;
            threadNextCommentOffset = 0;
            restoreCommentDraftToDom(cleanPid);
        }

        const composeBox = byId("signal-compose-box");
        const feedView = byId("signal-feed-view");
        const threadView = byId("signal-thread-view");
        if (composeBox) composeBox.style.display = "none";
        if (feedView) feedView.style.display = "none";
        if (threadView) threadView.style.display = "block";

        if (updateHash) syncBrowserForumHash(buildForumHash(cleanPid, cleanCid, stUrl));
        renderThreadViewDom();

        if (switchingPost && !cleanCid) {
            P.scrollElementIntoViewSmooth("signal-board-card", "start");
        }

        if (navigator.onLine === false) {
            showForumNotice("⚠️ Offline — reconnect to load full thread text and comments.", true);
            return false;
        }

        const mySeq = ++threadFetchSeq;
        const initLimit = cleanCid ? SIGNAL_THREAD_MAX_COMMENTS : COMMENT_PAGE_LIMIT;
        const isSamePocketStation = stUrl === P.getActivePocketStationUrl();

        try {
            const qs = new URLSearchParams();
            qs.set("limit", String(initLimit));
            qs.set("comment_offset", "0");
            const acc = P.getUnlockedAccount();
            if (isSamePocketStation && acc && acc.address && K.isSessionUnlocked()) {
                qs.set("address", acc.address);
            }

            const data = await P.fetchStationJson(
                stUrl,
                `/station/v1/board/post/${encodeURIComponent(cleanPid)}?${qs.toString()}`,
                10000
            );
            if (mySeq !== threadFetchSeq || activeThreadPostId !== cleanPid) return false;

            applyForumHeaderMeta(data, stUrl);
            activeThreadPost = (data && data.post) || null;
            activeThreadComments = Array.isArray(data && data.comments) ? data.comments.slice() : [];
            cacheThreadComments(stUrl, cleanPid, activeThreadComments);
            threadNextCommentOffset = activeThreadComments.length;
            threadTotalComments = Math.max(
                activeThreadComments.length,
                Math.floor(Number((data && data.total_comments) ?? (activeThreadPost && activeThreadPost.comment_count) ?? activeThreadComments.length))
            );
            threadHasMoreComments = Boolean(data && data.has_more_comments && activeThreadComments.length > 0);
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
        if (activeThreadPostId) saveCommentDraftFromDom();
        threadFetchSeq++;
        activeThreadPostId = "";
        activeThreadHighlightCommentId = "";
        activeThreadPost = null;
        activeThreadComments = [];
        threadTotalComments = 0;
        threadHasMoreComments = false;
        threadNextCommentOffset = 0;
        activeReplyTarget = null;
        resetOpenCustomZapState();
        syncReplyBannerUi();

        const feedView = byId("signal-feed-view");
        const threadView = byId("signal-thread-view");
        if (threadView) threadView.style.display = "none";
        if (feedView) feedView.style.display = "block";

        if (updateHash) syncBrowserForumHash("#forum");

        const stUrl = getEffectiveForumStationUrl();
        if (!boardLastFetchedAt || boardStationUrl !== stUrl) {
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

    function filterFeedByAuthorAddress(rawAddr) {
        const cleanAddr = K.normLower(rawAddr);
        if (!K.isValidP2trAddress(cleanAddr)) return false;
        const searchInp = byId("signal-search-input");
        const clearSearchBtn = byId("btn-signal-search-clear");
        activeSearchQuery = cleanAddr;
        if (searchInp) searchInp.value = cleanAddr;
        if (clearSearchBtn) clearSearchBtn.style.display = "inline-flex";
        if (activeSort === "genesis" || activeSort === "mine") {
            activeSort = "new";
        }
        resetOpenCustomZapState();
        hideForumNotice();
        if (activeThreadPostId) {
            savedFeedScrollY = null;
            closeForumThread(true);
        }
        P.scrollElementIntoViewSmooth("signal-board-card", "start");
        refreshFeed(true, false);
        return true;
    }

    // --- 8. USER ACTIONS (HOST CONNECT, FAUCET, 0.1S ZAP FEEDBACK, PUBLISH TOPIC & COMMENT) ---
    function renderForumReceiptChipHtml(tid, stUrl, sigOk) {
        const cleanTid = K.normLower(tid);
        const code = K.formatReceiptMatchCode(cleanTid);
        if (!K.isHexStr(cleanTid, 32)) {
            return `<span class="receipt-code-tag">${esc(code)}</span>`;
        }
        if (sigOk) {
            return `<button type="button" class="receipt-code-tag" data-inspect-query="${esc(cleanTid)}" data-inspect-station="${esc(stUrl)}">${esc(code)} ✓</button>`;
        }
        return `<button type="button" class="receipt-code-tag" data-inspect-query="${esc(cleanTid)}" data-inspect-station="${esc(stUrl)}">${esc("🔎 " + code)}</button> <span class="txt-purple fw-700">⚠️ Unverified receipt</span>`;
    }

    async function connectPocketToCurrentForumStation(targetStUrl, btnEl = null) {
        const norm = K.tryNormalizeStationUrl(targetStUrl || getEffectiveForumStationUrl(), true);
        if (!norm || P.isPocketActionBusy()) return false;
        let ok = false;
        await P.withButtonBusy(btnEl, "🔄 CONNECTING...", async () => {
            ok = await P.connectPocketStation(norm, false, true);
        });
        if (ok) {
            forumStationOverride = "";
            hideForumNotice();
            renderForumStationBar();
            syncFaucetButton();
            renderTopicUnlockStatusUi();
            if (activeThreadPostId) openForumThread(activeThreadPostId, activeThreadHighlightCommentId, true).catch(() => {});
            else refreshFeed(true, false).catch(() => {});
        }
        return ok;
    }

    function showForumActionError(err, fallbackMsg) {
        if (err && err.forumStationMismatch) {
            const st = err.forumStationMismatch;
            showForumNotice(
                `🌐 ${esc(err.message)} <button type="button" class="zap-inline-btn" data-forum-connect-pocket="${esc(st)}">🔄 CONNECT POCKET TO ${esc(P.formatShopChipLabel(st))}</button>`,
                true,
                true
            );
            return;
        }
        showForumNotice("❌ " + esc((err && err.message) || fallbackMsg), true, true);
    }

    async function handleBoardFaucetClick(triggerBtn = null) {
        if (P.isPocketActionBusy()) return;
        primeAudio();
        const btn = triggerBtn || byId("btn-board-try-faucet");

        const effSt = getEffectiveForumStationUrl();
        if (effSt !== P.getActivePocketStationUrl()) {
            await connectPocketToCurrentForumStation(effSt, btn);
            return;
        }

        if (isPersonalUnlocked() && P.getPocketBalanceBig() > 0n) {
            switchTab("tab-pocket", true);
            return;
        }
        if (isAnyWalletUnlocked() && !isPersonalUnlocked()) {
            switchTab("tab-pocket", true);
            P.showPocketNotice("❄️ Switch from this Shop Register / Station key to a personal Pocket to zap and comment.", false, true);
            return;
        }
        if (!isAnyWalletUnlocked() && K.hasStoredVault()) {
            requestPocketUnlockFromForum();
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
                const rcptHtml = renderForumReceiptChipHtml(tid, stUrl, Boolean(res.claimRes.sigOk));
                const saveWalletBtn = K.isEphemeralGeneratedSession()
                    ? ` <button type="button" data-open-ephemeral-save="1" class="zap-inline-btn zap-save-pill">🔑 SAVE WALLET</button>`
                    : ` <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">🔐 POCKET</button>`;
                const env = P.detectVolatileBrowserEnv();
                const wvHint = (env && env.isWebView)
                    ? `<div class="fs-xs txt-purple mt-1">⚠️ In-app browser detected${env.appName && env.appName !== "In-App Browser" ? ` (${esc(env.appName)})` : ""} — tap <strong>🔑 SAVE WALLET</strong> to write down your 12 words on paper, then open <strong>pay.nahkahmotors.com</strong> in full Safari or Chrome.</div>`
                    : "";
                showForumNotice(
                    `🎁 <strong>${esc(K.formatNahInt(res.claimRes.amountNahBig))} added to your Pocket!</strong> ${rcptHtml}${saveWalletBtn}${wvHint}`,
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
        const effSt = getEffectiveForumStationUrl();
        if (effSt !== P.getActivePocketStationUrl()) {
            return `🌐 Switch your Pocket to <strong>${esc(P.formatShopChipLabel(effSt))}</strong> first to ${esc(verbText)}: <button type="button" class="zap-inline-btn" data-forum-connect-pocket="${esc(effSt)}">🔄 CONNECT POCKET HERE</button>`;
        }
        if (!isAnyWalletUnlocked()) {
            return K.hasStoredVault()
                ? `🔒 Unlock your saved Pocket first to ${esc(verbText)}: <button type="button" data-forum-unlock-pocket="1" class="zap-inline-btn">🔓 UNLOCK POCKET &rarr;</button>`
                : `🎁 Want to ${esc(verbText)}? Tap <button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 GET 150,000 FREE nahs</button> to open a Pocket in 20 seconds!`;
        }
        if (!isPersonalUnlocked()) {
            return `❄️ Shop Register / Station key is open — switch to a personal Pocket in <button type="button" data-open-tab="tab-pocket" class="zap-inline-btn">🔐 POCKET &rarr;</button> to ${esc(verbText)}.`;
        }
        if (P.getWalletStateSnap() && P.getPocketBalanceBig() === 0n) {
            return `🎁 Your Pocket balance is <strong>0 nahs</strong> — tap <button type="button" data-trigger-board-faucet="1" class="zap-inline-btn">🎁 CLAIM 150,000 FREE nahs</button> (or <button type="button" data-open-tab="tab-pocket" class="zap-mini-btn">📥 TOP UP</button>) first.`;
        }
        return "";
    }

    async function handleForumZapClick({ postId = "", commentId = "", recipientAddr, amountStr = "", btnEl = null }) {
        if (P.isPocketActionBusy()) return;
        primeAudio();

        const isCmt = Boolean(commentId);
        const promptGateHtml = ensurePocketReadyForForumActionHtml(isCmt ? "zap this comment" : "zap this topic");
        if (promptGateHtml) {
            showForumNotice(promptGateHtml, false, true);
            return;
        }

        const minRequiredBig = BigInt(Math.max(1, Math.floor(Number(minZapNah || 100))));
        const amtBig = K.parseStrictNahAmount(amountStr);
        if (!amtBig || amtBig < minRequiredBig) {
            showForumNotice(`⚠️ Minimum zap on this Forum is <strong>${esc(K.formatNahInt(minRequiredBig))}</strong>.`, true, true);
            return;
        }

        const origText = btnEl ? btnEl.textContent : "";
        let didFastRender = false;

        const applyZapUiUpdate = (resObj) => {
            resetOpenCustomZapState();
            if (resObj.sigOk) playChime();
            if (resObj.boardPost && resObj.boardPost.post_id) {
                syncCachedPostRecord(resObj.boardPost);
            }
            if (resObj.boardComment && resObj.boardComment.comment_id) {
                const cIdx = activeThreadComments.findIndex((c) => c && c.comment_id === resObj.boardComment.comment_id);
                if (cIdx >= 0) activeThreadComments[cIdx] = resObj.boardComment;
                if (activeThreadPostId) {
                    cacheThreadComments(P.getActivePocketStationUrl(), activeThreadPostId, [resObj.boardComment]);
                }
            }

            if (activeThreadPostId) renderThreadViewDom();
            else renderFeedViewDom();
            syncFaucetButton(resObj.senderBalanceNah !== undefined ? resObj.senderBalanceNah : null);

            const tid = K.normLower(resObj.receipt && resObj.receipt.transfer_id);
            const stUrl = P.getActivePocketStationUrl();
            const rcptHtml = renderForumReceiptChipHtml(tid, stUrl, Boolean(resObj.sigOk));
            showForumNotice(
                `⚡ <strong>Zapped +${esc(K.formatNahInt(amtBig))}!</strong> ${rcptHtml} • Balance: <strong>${esc(K.formatNahInt(resObj.senderBalanceNah))}</strong>`,
                !resObj.sigOk
            );
        };

        try {
            const zapRes = await sendDirectBoardZap({
                postId: isCmt ? "" : postId,
                commentId: isCmt ? commentId : "",
                recipientAddress: recipientAddr,
                amountNah: amtBig,
                btnEl,
                onSettledFast: (fastRes) => {
                    didFastRender = true;
                    applyZapUiUpdate(fastRes);
                }
            });
            if (btnEl && origText) btnEl.textContent = origText;

            if (zapRes && zapRes.ok && !didFastRender) {
                applyZapUiUpdate(zapRes);
                if (zapRes.recovered) {
                    if (activeThreadPostId) openForumThread(activeThreadPostId, activeThreadHighlightCommentId, false).catch(() => {});
                    else refreshFeed(false, false).catch(() => {});
                }
            }
            syncFaucetButton();
        } catch (err) {
            if (btnEl && origText) btnEl.textContent = origText;
            showForumActionError(err, "Could not send zap");
        }
    }

    async function handleSubmitTopic() {
        if (P.isPocketActionBusy() || topicPublishInFlight) return;
        primeAudio();

        const promptGateHtml = ensurePocketReadyForForumActionHtml("publish a new topic");
        if (promptGateHtml) {
            showForumNotice(promptGateHtml, false, true);
            return;
        }

        const titleEl = byId("signal-post-title");
        const urlEl = byId("signal-post-url");
        const tagEl = byId("signal-post-tag");
        const bodyEl = byId("signal-post-body");
        const btnEl = byId("btn-submit-signal-post");
        const composeBox = byId("signal-compose-box");

        const rawTag = String((tagEl && tagEl.value) || "").trim();
        if (rawTag) {
            rememberSessionAuthorTag(rawTag);
            const cmtTagEl = byId("signal-comment-tag");
            if (cmtTagEl && !cmtTagEl.value.trim()) cmtTagEl.value = sessionAuthorTag;
        }

        topicPublishInFlight = true;
        try {
            const res = await publishSignalBoardPost({
                title: titleEl ? titleEl.value : "",
                extUrl: urlEl ? urlEl.value : "",
                authorTag: rawTag || sessionAuthorTag || "@anon",
                bodyMd: bodyEl ? bodyEl.value : "",
                btnEl
            });
            topicPublishInFlight = false;
            syncForumCostLabels();
            if (res && res.ok) {
                if (res.sigOk) playChime();
                if (titleEl) titleEl.value = "";
                if (urlEl) urlEl.value = "";
                if (bodyEl) bodyEl.value = "";
                writeSessionJson(POST_DRAFT_STORAGE_KEY, null);
                updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
                if (composeBox) composeBox.style.display = "none";

                const createdPost = res.post;
                const tid = K.normLower(res.receipt && res.receipt.transfer_id);
                const rcptHtml = renderForumReceiptChipHtml(tid, P.getActivePocketStationUrl(), Boolean(res.sigOk));
                showForumNotice(
                    `✅ <strong>Topic published!</strong> ${rcptHtml}`,
                    !res.sigOk,
                    true
                );
                syncFaucetButton();

                await refreshFeed(false, false);
                if (createdPost && createdPost.post_id) {
                    await openForumThread(createdPost.post_id, "", true);
                }
            }
        } catch (err) {
            topicPublishInFlight = false;
            syncForumCostLabels();
            showForumActionError(err, "Could not publish topic");
        } finally {
            topicPublishInFlight = false;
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
            rememberSessionAuthorTag(rawTag);
            const postTagEl = byId("signal-post-tag");
            if (postTagEl && !postTagEl.value.trim()) postTagEl.value = sessionAuthorTag;
        }

        const parentId = (activeReplyTarget && activeReplyTarget.commentId) || "";
        const targetPid = activeThreadPostId;

        try {
            const res = await publishSignalBoardComment({
                postId: targetPid,
                parentId,
                authorTag: rawTag || sessionAuthorTag || "@anon",
                bodyMd: bodyEl ? bodyEl.value : "",
                btnEl
            });
            syncForumCostLabels();
            if (res && res.ok) {
                if (res.sigOk) playChime();
                if (bodyEl) bodyEl.value = "";
                writeSessionJson(CMT_DRAFT_KEY_PREFIX + targetPid, null);
                updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
                activeReplyTarget = null;
                syncReplyBannerUi();

                const newCid = K.normLower(res.comment && res.comment.comment_id);
                const tid = K.normLower(res.receipt && res.receipt.transfer_id);
                const rcptHtml = renderForumReceiptChipHtml(tid, P.getActivePocketStationUrl(), Boolean(res.sigOk));
                showForumNotice(
                    `💬 <strong>Comment posted!</strong> ${rcptHtml}`,
                    !res.sigOk
                );
                syncFaucetButton();

                if (res.recovered) {
                    await openForumThread(targetPid, newCid, true);
                    return;
                }

                if (res.post) syncCachedPostRecord(res.post);
                else if (activeThreadPost) {
                    activeThreadPost = {
                        ...activeThreadPost,
                        comment_count: Number(activeThreadPost.comment_count || 0) + 1
                    };
                    syncCachedPostRecord(activeThreadPost);
                }

                if (newCid && res.comment) {
                    if (!activeThreadComments.some((c) => c && c.comment_id === newCid)) {
                        activeThreadComments.push(res.comment);
                        threadTotalComments = Math.max(threadTotalComments + 1, activeThreadComments.length);
                    }
                    activeThreadHighlightCommentId = newCid;
                }

                renderThreadViewDom();

                if (newCid) {
                    const newEl = byId(`signal-cmt-${newCid}`);
                    if (newEl) P.scrollElementIntoViewSmooth(newEl, "nearest");
                }
            }
        } catch (err) {
            syncForumCostLabels();
            showForumActionError(err, "Could not post comment");
        }
    }

    // --- 9. TAB ACTIVATION, ACTIVE-TAB RETAP, DELEGATED CLICKS & DOM BINDING ---
    function onZapsTabActivated() {
        syncSessionAuthorTagForActiveAccount();
        renderForumStationBar();
        syncFaucetButton();
        syncForumCostLabels();
        const curSt = getEffectiveForumStationUrl();
        const stationChanged = Boolean(boardStationUrl && boardStationUrl !== curSt);

        if (stationChanged) {
            pinnedPosts = [];
            feedPosts = [];
            boardLastFetchedAt = 0;
            if (activeThreadPostId && !parseForumHashRoute(window.location.hash, P.getActivePocketStationUrl())) {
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

    function onActiveForumTabRetapped() {
        hideForumNotice();
        if (activeThreadPostId) {
            closeForumThread(true);
            return;
        }
        refreshFeed(true, false).catch(() => {});
    }

    function handleDelegatedClick(targetEl) {
        if (!targetEl || typeof targetEl.closest !== "function") return false;

        if (targetEl.closest("[data-forum-unlock-pocket]")) {
            requestPocketUnlockFromForum();
            return true;
        }

        const recheckHit = targetEl.closest("[data-forum-recheck-unlock]");
        if (recheckHit) {
            if (!P.isPocketActionBusy() && isPersonalUnlocked()) {
                P.withButtonBusy(recheckHit, "↻ CHECKING...", async () => {
                    await P.refreshPocketState(true);
                    renderTopicUnlockStatusUi();
                }, "↻ CHECK UNLOCK");
            }
            return true;
        }

        const connectPocketHit = targetEl.closest("[data-forum-connect-pocket]");
        if (connectPocketHit) {
            connectPocketToCurrentForumStation(connectPocketHit.getAttribute("data-forum-connect-pocket"), connectPocketHit);
            return true;
        }

        if (targetEl.closest("[data-forum-toggle-host-input]")) {
            forumHostEditorOpen = !forumHostEditorOpen;
            renderForumStationBar();
            if (forumHostEditorOpen) {
                const inp = byId("signal-host-url-input");
                if (inp) setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) {} }, 40);
            }
            return true;
        }

        if (targetEl.closest("[data-forum-apply-host]")) {
            applyForumHostInput();
            return true;
        }

        if (targetEl.closest("[data-forum-reset-host]")) {
            forumStationOverride = "";
            forumHostEditorOpen = false;
            resetOpenCustomZapState();
            hideForumNotice();
            renderForumStationBar();
            if (activeThreadPostId) closeForumThread(true);
            refreshFeed(true, false);
            return true;
        }

        const faucetHit = targetEl.closest("[data-trigger-board-faucet]");
        if (faucetHit) {
            handleBoardFaucetClick(faucetHit);
            return true;
        }

        const filterAuthorHit = targetEl.closest("[data-signal-filter-author]");
        if (filterAuthorHit) {
            filterFeedByAuthorAddress(filterAuthorHit.getAttribute("data-signal-filter-author") || "");
            return true;
        }

        const sortHit = targetEl.closest("[data-signal-sort]");
        if (sortHit) {
            const nextSort = K.normLower(sortHit.getAttribute("data-signal-sort"));
            if (VALID_SORTS.has(nextSort)) {
                activeSort = nextSort;
                resetOpenCustomZapState();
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
            const stOverride = openThreadHit.getAttribute("data-signal-station") || "";
            if (pid) {
                hideForumNotice();
                openForumThread(pid, cid, true, stOverride);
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
                P.copyTextWithFeedback(buildForumShareUrl(pid, cid), shareHit, "✓ LINK COPIED!");
            }
            return true;
        }

        const replyHit = targetEl.closest("[data-signal-reply-comment]");
        if (replyHit) {
            const cid = K.normLower(replyHit.getAttribute("data-signal-reply-comment"));
            const rTag = replyHit.getAttribute("data-signal-reply-tag") || "@anon";
            if (cid) {
                const cmtObj = activeThreadComments.find((c) => c && K.normLower(c.comment_id) === cid);
                const quote = cmtObj
                    ? P.stripMarkdownForPreview(cmtObj.body_md || "", 110)
                    : "";
                activeReplyTarget = { commentId: cid, authorTag: rTag, quote };
                syncReplyBannerUi();
                const cmtBox = byId("signal-comment-compose-box");
                const cmtTa = byId("signal-comment-body");
                if (cmtBox) P.scrollElementIntoViewSmooth(cmtBox, "nearest");
                if (cmtTa) setTimeout(() => { try { cmtTa.focus({ preventScroll: true }); } catch (e) {} }, 60);
            }
            return true;
        }

        const openCustomHit = targetEl.closest("[data-signal-open-custom]");
        if (openCustomHit) {
            const key = openCustomHit.getAttribute("data-signal-open-custom") || "";
            if (openCustomZapKey === key) {
                resetOpenCustomZapState();
            } else {
                openCustomZapKey = key;
                openCustomZapDraft = "";
                shouldFocusCustomZap = true;
            }
            if (activeThreadPostId) renderThreadViewDom();
            else renderFeedViewDom();
            return true;
        }

        if (targetEl.closest("[data-signal-custom-cancel]")) {
            resetOpenCustomZapState();
            if (activeThreadPostId) renderThreadViewDom();
            else renderFeedViewDom();
            return true;
        }

        const customSendHit = targetEl.closest("[data-signal-custom-send]");
        if (customSendHit) {
            const itemId = customSendHit.getAttribute("data-signal-custom-send") || "";
            const kind = customSendHit.getAttribute("data-signal-custom-kind") || "post";
            const recip = customSendHit.getAttribute("data-signal-zap-recip") || "";
            const pill = customSendHit.closest(".signal-custom-zap-pill");
            const inp = pill ? pill.querySelector("input[data-signal-custom-input]") : null;
            handleForumZapClick({
                postId: kind === "comment" ? "" : itemId,
                commentId: kind === "comment" ? itemId : "",
                recipientAddr: recip,
                amountStr: inp ? inp.value : openCustomZapDraft,
                btnEl: customSendHit
            });
            return true;
        }

        const zapPostHit = targetEl.closest("[data-signal-zap-post]");
        if (zapPostHit) {
            handleForumZapClick({
                postId: zapPostHit.getAttribute("data-signal-zap-post") || "",
                recipientAddr: zapPostHit.getAttribute("data-signal-zap-recip") || "",
                amountStr: zapPostHit.getAttribute("data-signal-zap-amt") || "",
                btnEl: zapPostHit
            });
            return true;
        }

        const zapCmtHit = targetEl.closest("[data-signal-zap-comment]");
        if (zapCmtHit) {
            handleForumZapClick({
                commentId: zapCmtHit.getAttribute("data-signal-zap-comment") || "",
                recipientAddr: zapCmtHit.getAttribute("data-signal-zap-recip") || "",
                amountStr: zapCmtHit.getAttribute("data-signal-zap-amt") || "",
                btnEl: zapCmtHit
            });
            return true;
        }

        return false;
    }

    function syncForumUiAfterWalletStateChange() {
        syncSessionAuthorTagForActiveAccount();
        if (forumStationOverride && forumStationOverride === P.getActivePocketStationUrl()) {
            forumStationOverride = "";
        }
        renderForumStationBar();
        syncFaucetButton();
        renderTopicUnlockStatusUi();
        if (activeSort === "mine" && isZapsTabActive() && !activeThreadPostId) {
            refreshFeed(false, false).catch(() => {});
            return;
        }
        if (activeThreadPostId) renderThreadViewDom();
        else if (feedPosts.length || pinnedPosts.length) renderFeedViewDom();
    }

    function init(bridge) {
        appBridge = (bridge && typeof bridge === "object") ? bridge : null;

        const bindClick = (id, fn) => { const el = byId(id); if (el) el.onclick = fn; };

        bindClick("btn-board-try-faucet", () => handleBoardFaucetClick(byId("btn-board-try-faucet")));

        bindClick("btn-open-board-compose", () => {
            const box = byId("signal-compose-box");
            if (!box) return;
            const opening = box.style.display !== "block";
            box.style.display = opening ? "block" : "none";
            if (opening) {
                syncSessionAuthorTagForActiveAccount();
                restoreTopicDraftToDom();
                const tagEl = byId("signal-post-tag");
                if (tagEl && !tagEl.value.trim() && sessionAuthorTag) tagEl.value = sessionAuthorTag;
                updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
                const canPublishNow = renderTopicUnlockStatusUi();
                if (
                    isPersonalUnlocked() &&
                    getEffectiveForumStationUrl() === P.getActivePocketStationUrl() &&
                    navigator.onLine !== false &&
                    !P.isPocketActionBusy()
                ) {
                    const fMeta = resolveLiveForumUnlockMeta();
                    if ((!fMeta || fMeta.can_publish_board_post === false) && (Date.now() - P.getLastPocketSyncAt()) > 3000) {
                        P.refreshPocketState(false).catch(() => {});
                    }
                }
                if (canPublishNow) {
                    const tInp = byId("signal-post-title");
                    if (tInp) setTimeout(() => { try { tInp.focus(); } catch (e) {} }, 40);
                }
            }
        });
        bindClick("btn-cancel-signal-post", () => {
            saveTopicDraftFromDom();
            const box = byId("signal-compose-box");
            if (box) box.style.display = "none";
        });
        bindClick("btn-submit-signal-post", handleSubmitTopic);

        ["signal-post-title", "signal-post-url"].forEach((id) => {
            const el = byId(id);
            if (el) el.addEventListener("input", saveTopicDraftFromDom);
        });
        const postTagEl = byId("signal-post-tag");
        if (postTagEl) {
            postTagEl.addEventListener("input", () => {
                if (postTagEl.value.trim()) rememberSessionAuthorTag(postTagEl.value);
                saveTopicDraftFromDom();
            });
        }
        const postBodyEl = byId("signal-post-body");
        if (postBodyEl) {
            postBodyEl.oninput = () => {
                updateCharCounterUi("signal-post-body", "signal-post-char-count", maxPostBodyChars);
                saveTopicDraftFromDom();
            };
        }

        const cmtTagEl = byId("signal-comment-tag");
        if (cmtTagEl) {
            cmtTagEl.addEventListener("input", () => {
                if (cmtTagEl.value.trim()) rememberSessionAuthorTag(cmtTagEl.value);
                saveCommentDraftFromDom();
            });
        }
        const cmtBodyEl = byId("signal-comment-body");
        if (cmtBodyEl) {
            cmtBodyEl.oninput = () => {
                updateCharCounterUi("signal-comment-body", "signal-comment-char-count", maxCommentBodyChars);
                saveCommentDraftFromDom();
            };
        }

        const boardCard = byId("signal-board-card");
        if (boardCard) {
            boardCard.addEventListener("input", (e) => {
                const t = e.target;
                if (t && t.matches && t.matches("input[data-signal-custom-input]")) {
                    P.formatInputDigitsAsNah(t);
                    openCustomZapDraft = t.value;
                }
            });
            boardCard.addEventListener("keydown", (e) => {
                const t = e.target;
                if (!t || !t.matches || !t.matches("input[data-signal-custom-input]")) return;
                if (e.key === "Enter" && !e.isComposing && !e.repeat) {
                    e.preventDefault();
                    const pill = t.closest(".signal-custom-zap-pill");
                    const sendBtn = pill ? pill.querySelector("[data-signal-custom-send]") : null;
                    if (sendBtn) sendBtn.click();
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    resetOpenCustomZapState();
                    if (activeThreadPostId) renderThreadViewDom();
                    else renderFeedViewDom();
                }
            });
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

        bindClick("btn-signal-more-comments", () => {
            loadMoreThreadComments();
        });

        bindClick("btn-signal-back-feed", () => {
            hideForumNotice();
            closeForumThread(true);
        });
        bindClick("btn-signal-copy-permalink", () => {
            if (!activeThreadPostId) return;
            const btn = byId("btn-signal-copy-permalink");
            P.copyTextWithFeedback(
                buildForumShareUrl(activeThreadPostId, activeThreadHighlightCommentId),
                btn,
                "✓ LINK COPIED!"
            );
        });
        bindClick("btn-cancel-comment-reply", () => {
            activeReplyTarget = null;
            syncReplyBannerUi();
        });
        bindClick("btn-submit-signal-comment", handleSubmitComment);

        // Defer teardown check by one microtask so nah-pay-pocket.js finishes updating vault/session state first.
        window.addEventListener(P.EVT_TEARDOWN_DRAWERS, () => {
            Promise.resolve().then(() => {
                const isUnlocked = isAnyWalletUnlocked();
                const hasPersistedWallet = Boolean(
                    K.hasStoredVault() ||
                    (typeof K.hasEphemeralStarterSession === "function" && K.hasEphemeralStarterSession())
                );
                if (!isUnlocked && !hasPersistedWallet) {
                    wipeAllForumDraftsAndInputs();
                }
                syncForumUiAfterWalletStateChange();
            });
        });
        window.addEventListener(P.EVT_FAUCET_CLAIMED, syncForumUiAfterWalletStateChange);
        window.addEventListener(P.EVT_POCKET_UNLOCKED, syncForumUiAfterWalletStateChange);
        window.addEventListener(P.EVT_POCKET_STATE_SYNCED, () => {
            syncSessionAuthorTagForActiveAccount();
            renderForumStationBar();
            syncFaucetButton();
            renderTopicUnlockStatusUi();
            if (activeSort === "mine" && !activeThreadPostId) {
                renderFeedViewDom();
            }
        });

        restoreTopicDraftToDom();
        renderForumStationBar();
        syncForumCostLabels();
        syncFaucetButton();
    }

    window.NahPayForum = Object.freeze({
        BUILD_ID,
        init,
        parseForumHashRoute,
        parseForumPathRoute,
        buildForumHash,
        buildForumShareUrl,
        buildForumPermalinkUrl: buildForumShareUrl,
        getDesiredForumHash,
        getEffectiveForumStationUrl,
        openForumThread,
        closeForumThread,
        onZapsTabActivated,
        onActiveForumTabRetapped,
        syncFaucetButton,
        notifyPocketUnlockedReturn,
        handleDelegatedClick,
        getActiveThreadPostId: () => activeThreadPostId,
        findCachedComment,
        cacheThreadComments
    });
})();
