# Adding things for Gordon to look at (the Materials tab)

Everything in the "Have a look" section on Gordon's page comes from the **Materials** tab in the
Gordon's Corner answers sheet. You can add to it from the Google Sheets app on your phone.

## Adding one

1. Open the sheet in the Google Sheets app and tap the **Materials** tab at the bottom.
   (If there's no Materials tab yet, open Gordon's page once and it'll appear.)
   On a phone the tab names and the columns don't all fit on the screen: **swipe left along the tab
   names** at the bottom to find Materials, and **scroll right** across the sheet to see the columns
   further along (status, order, added, relatedModule, and the open counts at the end).
2. Tap the first empty row and fill in:
   - **title**: what Gordon sees, e.g. "Logo ideas". Needed.
   - **url**: the link. Needed. It must start with `https://` (not `http://`), and Gordon must be able to
     open it **without signing in**. For a Google Drive file or folder: Share > General access >
     "Anyone with the link" (Viewer), then Copy link. Open the link yourself in a private/incognito
     window to check it works for someone who isn't you.
   - **note**: a line or two from you, e.g. "Have a squiz at these before Friday". Optional. Gordon sees
     all of it, however long.
   - **highlight**: type **Yes** to put it in the big "Start here" cards at the top. Leave it blank (or No)
     for the "Everything else" list. Only the first three highlighted **live** ones show as Start here
     (drafts never take a Start here spot).
   - **status**: leave it **blank** and it goes live for Gordon straight away. Type **draft** to keep it
     away from Gordon while you check it, then clear it (or type live) when you're happy. Type
     **hidden** to take something down without deleting the row.
     Watch out for **autocorrect** on the phone: it can change "draft" into another word (e.g. "drafts" or "daft").
     Capitals don't matter, and anything that isn't blank, live or hidden is treated as a draft
     (so Gordon won't see it), but if a row stays a draft when you meant it to be live, check this cell.
   - **order**: optional. 1, 2, 3 puts things in that order. Blank ones go after, newest first.
   - **added**: optional. Leave it blank and today's date goes in for you. If you type one, use
     **13/12/2026** (day first) or **2026-12-13**, always with the year. Something like "Dec 13" isn't
     guessed: it's left as you typed it and no date shows for Gordon.
   - **relatedModule**: optional. Put a questionnaire's id to show a "Then tell us what you think"
     button under it. The ids are:
     - `your-story`
     - `quick-facts`
     - `brand-feedback`

     Capitals and spaces are fine ("Brand Feedback" works). The button only shows while that
     questionnaire is live.
3. That's it. No need to save or re-run anything.

## Things to know

- **Leave the id column blank.** An id fills itself in next time the page loads. Don't change it once
  it's there, or Gordon's "Opened" tick resets. If you copy a row to make a new one, that's fine: the
  copy gets its own id and starts as "not opened" (the original keeps its id and its open record).
  Paste the copy *below* the original, not above it: if the copy ends up higher in the sheet, it's the
  copy that keeps the old id and the open record.
- **Don't type in firstOpened, lastOpened or openCount.** They fill in when Gordon opens something,
  so you can see what he's looked at (also on your answers page, Materials tab).
- **Don't rename the header row.** The column names in row 1 (title, url, ...) are how the page finds
  each column. You can move columns around, but if a header is missing, the answers page tells you
  (e.g. "header 'url' not found").
- **Checking before Gordon sees it:** add it as **draft**, then open your own preview link (the one with
  `admin=` in it). Drafts show in their own "Drafts (only you can see these)" group there, and opening
  anything from your preview doesn't count as Gordon opening it.
- **If something doesn't show up:** open your answers page. Rows that are left out are listed there
  with the reason, e.g. "no title", "no link" or "link must start with https://".
