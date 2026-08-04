// CLASSIC content script — injected via chrome.scripting.executeScript.
// NO import/export: classic scripts cannot use ESM module syntax.
// The final expression value is returned to the caller via executeScript's result array.
//
// Returns: { url, title, author, headline, postText }
// All fields are strings (may be empty). Never throws.
//
// Also installs a one-time scroll watcher: feeds (LinkedIn/Facebook) change the
// visible post WITHOUT changing the URL, so on scroll we re-read the post nearest
// the viewport and push it to the panel via chrome.runtime.sendMessage.

(function () {
  // Pick the matching node nearest the top of the reading area (so scrolling a
  // feed tracks the post you're actually looking at, not the first in the DOM).
  function pickInView(selector) {
    var nodes = document.querySelectorAll(selector);
    if (!nodes.length) return null;
    var vh = window.innerHeight || 800;
    var refY = Math.min(160, vh * 0.25); // just below sticky headers
    var best = null, bestScore = Infinity;
    for (var i = 0; i < nodes.length; i++) {
      var r = nodes[i].getBoundingClientRect();
      if (r.bottom < 0 || r.top > vh) continue; // fully out of view
      var score = Math.abs(r.top - refY);
      if (score < bestScore) { bestScore = score; best = nodes[i]; }
    }
    return best || nodes[0];
  }

  // Derive the author's headline (professional tagline) from a post container.
  // LinkedIn dropped its stable `.update-components-actor__description` class, so we
  // find the richest near-leaf block that looks like a tagline — not the name, body,
  // or feed chrome. Returns "" rather than risk a wrong headline.
  function pickHeadline(container, author, body, anchor) {
    if (!container) return "";
    var anchorY = anchor ? anchor.getBoundingClientRect().top : null;
    var best = "", nodes = container.querySelectorAll("span, p, div");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].childElementCount > 1) continue;
      var s = (nodes[i].innerText || "").trim();
      if (!s || s.length < 8 || s.length > 220) continue;
      if (author && (s === author || s.indexOf(author) !== -1)) continue;
      if (body && (s === body || body.indexOf(s) !== -1)) continue;
      if (/recommended for you|promoted|follow|connect|see more|load more/i.test(s)) continue;
      // Must read like a professional tagline (pipe/at-separated or role keyword).
      if (!/\||@| at |\b(specialist|manager|engineer|developer|founder|ceo|cto|coo|consultant|designer|writer|analyst|director|owner|coach|expert|strategist|assistant|professional|student|marketer|recruiter|freelanc|architect|scientist|advisor|lead)\b/i.test(s)) continue;
      // The author's own headline sits just below THIS post's menu. Reject blocks above
      // the menu or far below it — those bleed in from the adjacent post's header.
      if (anchorY !== null) { var d = nodes[i].getBoundingClientRect().top - anchorY; if (d < 0 || d > 170) continue; }
      if (s.length > best.length) best = s; // richest tagline wins
    }
    return best;
  }

  // Best-effort comment scrape: each commenter on a post is a potential lead.
  // Returns [{ author, text }], deduped by author, capped.
  function extractComments(isLinkedIn, isFacebook, cap) {
    var out = [], seen = {};
    function add(author, text) {
      author = (author || "").trim();
      if (!author || seen[author] || out.length >= cap) return;
      seen[author] = 1;
      out.push({ author: author, text: (text || "").trim().slice(0, 240) });
    }
    try {
      if (isFacebook) {
        // Facebook comments render as role="article" with aria-label "Comment by <Name>".
        var fbC = document.querySelectorAll('[role="article"][aria-label^="Comment by"]');
        for (var i = 0; i < fbC.length && out.length < cap; i++) {
          var name = (fbC[i].getAttribute("aria-label") || "").replace(/^Comment by\s*/i, "").trim();
          var txt = "", ds = fbC[i].querySelectorAll('div[dir="auto"]');
          for (var d = 0; d < ds.length; d++) {
            var s = (ds[d].innerText || "").trim();
            if (s && s !== name && s.length > txt.length) txt = s;
          }
          add(name, txt);
        }
      } else if (isLinkedIn) {
        // LinkedIn hashes its comment class names, but every comment still carries a
        // stable per-comment menu button: aria-label "View more options for <Name>'s
        // comment." Anchor on it, then read the body from that one comment's subtree.
        var COMMENT_MENU = '[aria-label*="options for"][aria-label*="comment"]';
        var liMenus = document.querySelectorAll(COMMENT_MENU);
        for (var j = 0; j < liMenus.length && out.length < cap; j++) {
          var lbl = liMenus[j].getAttribute("aria-label") || "";
          var mm = lbl.match(/for\s+(.+?)['’]s comment/i); // straight + curly apostrophe
          var nm = mm ? mm[1].trim() : "";
          if (!nm) continue;
          // Climb to the largest ancestor that still wraps exactly this one comment.
          var cel = liMenus[j], croot = liMenus[j];
          while (cel && cel.parentElement) {
            if (cel.parentElement.querySelectorAll(COMMENT_MENU).length > 1) break;
            cel = cel.parentElement; croot = cel;
          }
          // Body = longest near-leaf text block that isn't the name/headline/UI label.
          // Header aggregates repeat the commenter's name, so drop blocks containing it.
          var body = "", cb = croot.querySelectorAll("span, p, div");
          for (var k = 0; k < cb.length; k++) {
            if (cb[k].childElementCount > 2) continue;
            var cs = (cb[k].innerText || "").trim();
            if (!cs || cs === nm || cs.indexOf(nm) !== -1) continue;
            if (/\|/.test(cs)) continue; // the commenter's headline, not their comment
            if (/^(Follow|Like|Reply|Load more|Author|Verified Profile|Open to work|Premium|React)/i.test(cs)) continue;
            if (cs.length > body.length) body = cs;
          }
          add(nm, body);
        }
      }
    } catch (e) { /* best-effort */ }
    return out;
  }

  function parse() {
    var result = { url: "", title: "", author: "", headline: "", postText: "", comments: [] };

    try {
      result.url = location.href || "";
      result.title = document.title || "";

      var host = location.hostname || "";
      var isLinkedIn = host.includes("linkedin.com");
      var isFacebook = host.includes("facebook.com");

      // ── LinkedIn ────────────────────────────────────────────────────────────
      if (isLinkedIn) {
        // Primary anchor: control-menu button whose aria-label names the author.
        var liMenu = pickInView('[aria-label*="control menu for post"]');
        if (liMenu) {
          result.author = (liMenu.getAttribute("aria-label") || "")
            .replace(/^Open control menu for post by\s*/i, "").trim();

          // Climb to the post container (same heuristic as content.js).
          var el = liMenu;
          for (var i = 0; i < 16 && el; i++) {
            if ((el.innerText || "").length > 120 && el.querySelector('a[href*="/in/"]')) break;
            el = el.parentElement;
          }
          if (el) {
            // Longest LTR text block = post body.
            var best = "";
            var blocks = el.querySelectorAll('span[dir="ltr"], div[dir="ltr"], p');
            for (var b = 0; b < blocks.length; b++) {
              var s = (blocks[b].innerText || "").trim();
              if (s.length > best.length) best = s;
            }
            result.postText = best;

            // Author headline — derived heuristically (LinkedIn dropped the class).
            result.headline = pickHeadline(el, result.author, result.postText, liMenu);
          }
        } else {
          // Fallback: older LinkedIn surfaces / profile pages.
          var fallbackAuthor = document.querySelector(
            ".update-components-actor__title, .feed-shared-actor__name, h1.text-heading-xlarge"
          );
          if (fallbackAuthor) result.author = fallbackAuthor.innerText.trim();

          var fallbackText = document.querySelector(
            ".update-components-text, .feed-shared-update-v2__description, span.break-words"
          );
          if (fallbackText) result.postText = fallbackText.innerText.trim();
        }

      // ── Facebook ──────────────────────────────────────────────────────────────
      } else if (isFacebook) {
        // Helper: longest dir=auto text block (= post body, not short UI labels).
        var fbLongest = function (container) {
          var divs = container.querySelectorAll('div[dir="auto"]');
          var longest = "";
          for (var d = 0; d < divs.length; d++) {
            var t = (divs[d].innerText || "").trim();
            if (t.length > longest.length) longest = t;
          }
          return longest;
        };

        // Primary anchor: "Actions for this post by <Author>" menu.
        var fbMenu = pickInView('[aria-label^="Actions for this post"]');
        if (fbMenu) {
          result.author = (fbMenu.getAttribute("aria-label") || "")
            .replace(/^Actions for this post by\s*/i, "")
            .replace(/^Actions for this post$/i, "").trim();

          // Climb to the post card (same heuristic as content.js).
          var fbEl = fbMenu;
          for (var j = 0; j < 20 && fbEl; j++) {
            var hasBody = fbLongest(fbEl).length > 40;
            var hasName = result.author &&
              Array.from(fbEl.querySelectorAll('a[role="link"]')).some(function (a) {
                return ((a.getAttribute("aria-label") || a.innerText || "").trim() === result.author);
              });
            if (hasBody && (hasName || fbEl.getAttribute("role") === "article")) break;
            fbEl = fbEl.parentElement;
          }
          if (fbEl) result.postText = fbLongest(fbEl);
        } else {
          // Fallback: the in-view role="article" that isn't nested in another article.
          var articles = document.querySelectorAll('div[role="article"]');
          var vh2 = window.innerHeight || 800, refY2 = Math.min(160, vh2 * 0.25);
          var pick = null, pScore = Infinity;
          for (var k = 0; k < articles.length; k++) {
            var art = articles[k];
            if (art.parentElement && art.parentElement.closest('div[role="article"]')) continue;
            var ar = art.getBoundingClientRect();
            if (ar.bottom < 0 || ar.top > vh2) continue;
            var sc = Math.abs(ar.top - refY2);
            if (sc < pScore) { pScore = sc; pick = art; }
          }
          if (!pick && articles.length) pick = articles[0];
          if (pick) {
            result.postText = fbLongest(pick);
            var h2 = pick.querySelector("h2,h3,h4");
            if (h2) result.author = h2.innerText.trim();
          }
        }

      // ── Generic page ──────────────────────────────────────────────────────────
      } else {
        // title is already set above.
        // Meta description → headline.
        var metaDesc = document.querySelector('meta[name="description"]');
        result.headline = metaDesc ? (metaDesc.getAttribute("content") || "").trim() : "";

        // Selected text → postText (useful when user has highlighted a passage).
        var sel = "";
        try { sel = (window.getSelection() || {}).toString() || ""; } catch (e) { /* ignore */ }
        result.postText = sel.trim();
      }

      // Commenters on the post = potential leads to surface.
      result.comments = extractComments(isLinkedIn, isFacebook, 15);

    } catch (e) {
      // Never throw from a content script — return best-effort data collected so far.
    }

    return result;
  }

  // Live updates on scroll — push the newly-visible post to the panel. Guarded so
  // repeated injections don't stack listeners; deduped so identical reads are quiet.
  try {
    if (!window.__apexCtxWatch) {
      window.__apexCtxWatch = true;
      var timer = null, lastKey = "";
      var pushCtx = function () {
        try {
          var ctx = parse();
          var key = (ctx.author || "") + "|" + (ctx.url || "") + "|" + (ctx.postText || "").slice(0, 80)
            + "|" + (ctx.comments ? ctx.comments.length : 0);
          if (key === lastKey) return;
          lastKey = key;
          if (chrome && chrome.runtime && chrome.runtime.sendMessage) {
            // Callback + reading lastError swallows the "no receiver" warning
            // when the side panel is closed.
            chrome.runtime.sendMessage(
              { type: "apex-page-context", context: ctx },
              function () { void (chrome.runtime && chrome.runtime.lastError); }
            );
          }
        } catch (e) { /* panel closed / no receiver — ignore */ }
      };
      // capture:true also catches scroll on inner scroll containers (feeds).
      window.addEventListener("scroll", function () {
        clearTimeout(timer);
        timer = setTimeout(pushCtx, 250);
      }, { passive: true, capture: true });
    }
  } catch (e) { /* ignore */ }

  return parse();
}());
