# SalesOS Lead Harvester (extension)

Lean MV3 extension: harvest behind-login posts from the page you're on into SalesOS.
The extension never holds an AI key or platform credentials — it sends scraped posts
to `/api/capture` using your tenant ingest key; the server scores them.

## Install (unpacked)
1. Chrome → `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select the repo root folder (the one containing `manifest.json`).
3. Click the extension → **Settings**:
   - **SalesOS URL**: e.g. `http://localhost:3001` (dev) or your deployed URL.
   - **Ingest key**: from SalesOS → Settings (the per-tenant key).
   - **Save & refresh searches**.

## Use
1. In SalesOS, create a **Behind-login (extension)** search (Lead Finder → New search).
2. Log into a **dummy** LinkedIn/Facebook account and open a feed / search results / group.
3. Open the extension, pick your search, click **Harvest this page**.
4. It scrolls (throttled), extracts posts, and sends them. Review/approve in SalesOS.

## Find groups
Discover Facebook groups to post in yourself — a discovery tool, **not** a harvester
(nothing is captured or sent to your CRM).
1. Open the extension → **Groups** (side-panel rail).
2. Describe the kind of groups (e.g. "Facebook groups with student organizations") and,
   optionally, add keywords.
3. **Find groups** → review/edit the AI-suggested Facebook group searches → **Search groups**.
   (No AI key set? It searches your literal keywords instead.)
4. A background tab runs each search on Facebook's group results, reading each group's
   **name, member count, and Public/Private** badge.
5. Browse the list, sort by size or filter by name, and **Open** any group in a new tab
   to join and post. Your description + results persist between sessions.
6. For the biggest groups it also opens each group's **About** page to pull a **possible
   contact** (an email or website, when the group lists one — often blank).
7. **Export CSV** downloads the list (name, members, public/private, possible contact,
   page link) — opens directly in Excel/Sheets. **Clear** empties the results.

Requires being logged into Facebook (use a throwaway account — see Guardrails). Read-only:
it reads the public group-search results and never joins or posts for you.

## Autonomous run
1. In SalesOS, create a **Behind-login (extension)** search with keywords and/or target URLs:
   - **Keywords** (LinkedIn only): auto-generates search URLs (e.g., `site:linkedin.com/posts q=...`).
   - **Target URLs**: paste group/search URLs directly (e.g., LinkedIn group feeds, Facebook group URLs; LinkedIn keyword-search is automatic, Facebook requires pasted URLs).
2. Open the extension, pick your search, click **Run auto-harvest**.
3. A background tab opens and cycles through each target URL:
   - Scrolls each page (throttled: 8–20s between pages).
   - Extracts and harvests posts.
   - Progress updates in the popup ("Target 1/N… stored X").
4. The run survives closing the popup; leads land in SalesOS under that search.
5. Throttling, caps (≤6 targets, ≤120 posts/run), and read-only behavior are enforced; the background tab closes at the end.

### Notes
- **Keep Chrome open** during the run (automation halts if Chrome closes).
- **Dummy account only**: behind-login automation is against platform ToS and can get accounts restricted.
- **LinkedIn keyword-search is automatic**; **Facebook requires pasted group/search URLs** (FB URLs are unstable).
- **Selectors drift**: if 0 posts are found on a clearly-populated page, the selectors in `src/content.js` need updating (expected maintenance). Check the browser console for selector errors.

## Guardrails
- Read-only: it only scrolls + reads. No clicks/likes/connects/messages.
- Explicit trigger only (no background runs). Throttled scrolling; ≤50 posts/harvest.
- Use a throwaway account — behind-login automation is against platform ToS and can get accounts restricted.

## Manual test checklist

### Manual harvest
- [ ] Loads unpacked with no manifest errors.
- [ ] Settings save; the search dropdown populates from `/api/capture/searches`.
- [ ] On a LinkedIn feed/search, Harvest reports "Found N posts — sending…" then "X stored, Y skipped".
- [ ] Stored leads appear in SalesOS under that search (review → approve → opener).
- [ ] Re-harvesting the same page → mostly `skipped` (server dedup).
- [ ] On a non-LinkedIn/FB tab → friendly "open a LinkedIn/Facebook page" message.
- [ ] Selector drift: if 0 posts are found on a clearly-populated feed, the LinkedIn/Facebook selectors in `src/content.js` need updating (expected maintenance).

### Autonomous run
- [ ] Create a Behind-login search with 1–2 keywords (LinkedIn) and/or paste a group URL.
- [ ] Popup → pick it → **Run auto-harvest**. A background tab opens and cycles targets.
- [ ] Progress updates ("Target 1/N… stored X"); the run survives closing the popup.
- [ ] Leads land in SalesOS under that search; throttling (8–20s between pages) is visible.
- [ ] Caps hold (≤6 targets, ≤120 posts/run); the background tab closes at the end.
- [ ] On a target that yields nothing, it moves on without erroring.
