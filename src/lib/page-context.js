// CLASSIC content script — injected via chrome.scripting.executeScript.
// NO import/export: classic scripts cannot use ESM module syntax.
// The final expression value is returned to the caller via executeScript's result array.
//
// Returns: { url, title, author, headline, postText }
// All fields are strings (may be empty). Never throws.

(function getPageContext() {
  var result = { url: "", title: "", author: "", headline: "", postText: "" };

  try {
    result.url = location.href || "";
    result.title = document.title || "";

    var host = location.hostname || "";
    var isLinkedIn = host.includes("linkedin.com");
    var isFacebook = host.includes("facebook.com");

    // ── LinkedIn ──────────────────────────────────────────────────────────────
    if (isLinkedIn) {
      // Primary anchor: control-menu button whose aria-label names the author.
      var liMenu = document.querySelector('[aria-label*="control menu for post"]');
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

          // Author headline from the actor-description area.
          var headlineEl = el.querySelector(
            ".update-components-actor__description, .feed-shared-actor__description"
          );
          result.headline = headlineEl ? headlineEl.innerText.trim() : "";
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
      function fbLongest(container) {
        var divs = container.querySelectorAll('div[dir="auto"]');
        var longest = "";
        for (var d = 0; d < divs.length; d++) {
          var t = (divs[d].innerText || "").trim();
          if (t.length > longest.length) longest = t;
        }
        return longest;
      }

      // Primary anchor: "Actions for this post by <Author>" menu.
      var fbMenu = document.querySelector('[aria-label^="Actions for this post"]');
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
        // Fallback: first role="article" that isn't nested in another article.
        var articles = document.querySelectorAll('div[role="article"]');
        for (var k = 0; k < articles.length; k++) {
          var art = articles[k];
          if (art.parentElement && art.parentElement.closest('div[role="article"]')) continue;
          result.postText = fbLongest(art);
          var h2 = art.querySelector("h2,h3,h4");
          if (h2) result.author = h2.innerText.trim();
          if (result.postText) break;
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

  } catch (e) {
    // Never throw from a content script — return best-effort data collected so far.
  }

  return result;
}());
