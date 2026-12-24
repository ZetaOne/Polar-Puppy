<p align="center"><img src="public/logo.svg" width="140" alt="Polar Puppy logo — a polar bear cub reading a book with glasses"></p>

<h1 align="center">Polar Puppy</h1>

<p align="center"><b>A local-first PDF reader, editor and note-taker that runs entirely in your browser.</b><br>
Rendering, text extraction, search, forms, redaction and PDF writing are done by <a href="https://pdfium.googlesource.com/pdfium/">PDFium</a> compiled to WebAssembly (via <a href="https://github.com/embedpdf/embed-pdf-viewer">EmbedPDF</a>). Your files never leave your computer.</p>

<p align="center"><a href="https://zetaone.github.io/Polar-Puppy/"><b>▶ Open the app</b></a> · works offline after the first visit · nothing to install</p>

<p align="center"><img src="docs/gifs/overview.gif" width="860" alt="Opening a PDF, browsing pages and outline, and writing Markdown notes beside the page"></p>

---

## Contents

- [Why Polar Puppy](#why-polar-puppy)
- [Highlights & comments](#highlights--comments)
- [Draw, shapes, text boxes & sticky notes](#draw-shapes-text-boxes--sticky-notes)
- [Notebooks: write on lined paper](#notebooks-write-on-lined-paper)
- [Forms, signatures & stamps](#forms-signatures--stamps)
- [True redaction & text editing](#true-redaction--text-editing)
- [Organise, merge & split pages](#organise-merge--split-pages)
- [Search, regex & the command palette](#search-regex--the-command-palette)
- [Views: tabs, split view, spreads, themes & presentation](#views-tabs-split-view-spreads-themes--presentation)
- [Puppy's PDF workshop: a whole PDF suite, offline](#puppys-pdf-workshop-a-whole-pdf-suite-offline)
- [PDF tools: numbers, watermarks, crop, compress, OCR, compare](#pdf-tools-numbers-watermarks-crop-compress-ocr-compare)
- [Your library & global search](#your-library--global-search)
- [Where your work is saved](#where-your-work-is-saved)
- [Sync across devices & backup](#sync-across-devices--backup)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Browser support](#browser-support) · [Privacy & limitations](#privacy--limitations) · [Development](#development)

## Why Polar Puppy

- **It remembers where your PDFs are.** Every PDF you open goes into a library. Polar Puppy keeps track of where each file lives on disk, recognises it by content even after it is moved or renamed, and reopens it at the page and zoom where you stopped.
- **It never touches your original.** When you start editing, it creates a folder holding a copy of the file, your annotations, your notes and saved versions. You can undo anything, or restore an earlier version.
- **It's a notebook too.** Start a notebook on ruled, double-lined, four-line, grid, dotted, music or Cornell paper and write with a pen or stylus, Xournal++-style.
- **It's a real editor, not just a viewer.** You can fill forms, sign, stamp, edit text, truly redact, organise pages, merge, split, crop, number pages, compress, password-protect, OCR scans, and compare versions.
- **It's a full PDF suite too.** **Puppy's PDF workshop** has more than 30 tools, the kind online PDF sites offer: convert to and from Word, Excel and PowerPoint, scan with your phone's camera, create fillable forms, PDF/A, repair, unlock and more. Every tool runs on many files at once, and nothing is uploaded.
- **It's private and offline.** It is a static web page with no server. A service worker lets it run offline once it has loaded.
- **Your reading follows you.** You can sign in with Google to sync your library, highlights and notes across devices through a private folder in your own Google Drive. You can also keep a backup file without signing in.

<img src="docs/gifs/mascot.gif" width="240" align="right" alt="The 3-D Polar Puppy mascot: a polar bear cub with glasses reading on an ice floe beside a seal and a puffin, turning and looking up">

**Meet the puppy.** The home screen shows a 3-D polar bear cub, drawn live in WebGL with three.js. It lies on an ice floe, reading a book through its round glasses; the book's cover is the app's icon. Like a real polar bear it has:
- a long muzzle with a black nose and lips
- small round ears
- a long neck and body
- big paws with black claws and pads

It has company on the floe: a **ringed seal** that looks around and now and then lifts its head and tail and slaps a flipper, and an **Atlantic puffin** holding two fish in its beak, which turns its head and flaps its wings. Snow drifts down. Both animals share the bear's Arctic home, so there are no penguins (they live at the other pole).

The floe rocks gently on the water. The cub breathes, blinks and turns its pages, and it **looks up at you** when your pointer comes near.
- **Drag** to spin it round (it keeps turning a little after you let go).
- **Click** it, or press Enter, to say hello: the cub perks up, wiggles its ears and turns a page; the seal lifts its head and the puffin flaps.
- **Double-click** resets the view.
- With *reduce motion* switched on it holds still, but you can still turn it.
- three.js loads only on the home screen, so the reader stays light. Where WebGL is not available, the flat logo is shown instead.
- On slow machines or without a GPU it lowers its own frame rate, so the rest of the app never feels sluggish.

<br clear="right">

## Highlights & comments

<p align="center"><img src="docs/gifs/highlight.gif" width="860" alt="Selecting text and highlighting it, underlining with a key, and adding a comment"></p>

- Select text and pick a colour, or press **H** (highlight), **U** (underline), **S** (strike) or **~** (squiggly).
- Five colours with meanings you can rename: *Important, Agree, Definition, Disagree, Question*.
- Click an annotation to add a comment or `#tags`, recolour it, change its type, copy a citation, or **cite it in your notes**. Citing inserts a backlink `[p. 3](#a=…)` that jumps straight back to the annotation.
- The **Notes** tab lists every annotation. You can filter it by colour, type or text.
- Annotations already in a PDF (from Acrobat, Preview, Okular…) are **imported and become editable**.
- If the PDF changes later, annotations **re-anchor themselves by their quoted text**.

## Draw, shapes, text boxes & sticky notes

<p align="center"><img src="docs/gifs/draw.gif" width="860" alt="Drawing with the pen, adding an ellipse, arrow, text box and sticky note, then moving a shape"></p>

- **Pen (P)**: smoothed strokes in ink colours (black, blue, red, green, purple). Stroke width follows stylus pressure, and palm rejection ignores touch while a pen is in use.
- **Shapes**: rectangle (**B**), ellipse, line (**L**), arrow (**A**) and polygon (click the points, then double-click or press Enter to finish).
- **Text box (T)**, **sticky note (N)** and **pictures**.
- Drag anything to move it, drag the corner handle to resize, or nudge with the arrow keys. Stroke width, fill and font size live in the annotation's popup.
- **Eraser (E)**, **zoom tool (Z)** (drag a rectangle to zoom into it), and unlimited **undo/redo**.

## Notebooks: write on lined paper

<p align="center"><img src="docs/img/notebook.png" width="860" alt="The New notebook dialog with ten paper styles, and a double-lined notebook page with handwriting"></p>

Choose **New notebook** on the home screen (or *New notebook…* in the command palette).
- **Paper:**
  - ruled: college 7.1 mm, narrow 6.35 mm or wide 8.7 mm, with a margin line;
  - **double-lined** (two-line copybook) or **four-line** (with a red baseline), for handwriting practice;
  - grid or dot grid, both 5 mm;
  - music staves, Cornell notes, or plain.
- **Size:** A4 or Letter, portrait or landscape.
- **It opens with the pen ready.** Write with a stylus (pressure-sensitive) or a finger. Shapes, text boxes, the eraser and undo all work as in any PDF.
- **Pages, like a journal:** **＋ Add page** after the last page adds another of the same paper; its ▾ menu picks a different paper. *More* (or the command palette) can also:
  - insert a page after the current one;
  - change the paper of a page;
  - delete a page.

  Your writing always stays on its own page.
- **The lines are drawn into the PDF**, so they print and appear in any PDF app when you export.
- **Sync and backup:** a notebook is stored as a small description of its pages plus your handwriting. It syncs to your other devices and restores from a backup without uploading a PDF; every device rebuilds the same pages.

You can also add lined paper to **any** PDF: in the page organiser, *Blank or lined page* inserts a plain, ruled, double-lined, grid, dotted, music or Cornell page, for example a page for notes after a chapter.

## Forms, signatures & stamps

<p align="center"><img src="docs/gifs/forms-sign.gif" width="860" alt="Filling form fields, drawing a signature and placing it, then adding an APPROVED stamp"></p>

- **Fill PDF forms**: text fields, checkboxes, radio buttons, dropdowns and lists. The values are written into the exported PDF.
- **Signatures**: draw one, type one (in a handwriting font) or upload an image. Saved signatures are reused with one click.
- **Stamps**: *Approved, Reviewed, Draft, Confidential, Final…*, optionally with today's date. You can also type your own text or upload an image stamp.

> Signatures are images placed on the page (an *e-signature*). They are not certificate-based digital signatures.

## True redaction & text editing

<p align="center"><img src="docs/gifs/redact.gif" width="860" alt="Marking an account number for redaction and applying it to create a redacted copy"></p>

- **Redact (R)**: select text or drag over an area to mark it. Then use **More → Apply redactions** to get a **new PDF** with the text and graphics *really removed*, not just covered by a black box. Your original and your annotated copy stay unchanged.
- **Edit existing text (X)**: click a line to rewrite it. On export, the old text is removed and the new text drawn in its place.

## Organise, merge & split pages

<p align="center"><img src="docs/gifs/organise.gif" width="860" alt="Page organiser: rotating a page, selecting two pages, deleting them and inserting a blank page"></p>

Press **O**, or use **Organise pages** in the Pages tab.

- Drag pages to reorder them (Shift/Ctrl-click selects several), or use *Move earlier / later*. You can also rotate, duplicate, delete, insert blank or lined pages, and undo or redo.
- On a touch screen, tap pages to select several, then use the buttons.
- **Merge**: use *Insert PDF…*, drop PDFs onto the grid, or use *Merge PDFs* on the home screen. Pages are colour-coded by source file.
- **Split**: extract the selected pages, or split every N pages, by ranges (`1-3, 4-10, 11-`), or at the selected pages.
- The result is always saved as a **new PDF**, and your highlights and notes move with their pages.

## Search, regex & the command palette

<p align="center"><img src="docs/gifs/search.gif" width="860" alt="Regex search across the document, then using the command palette to switch to a two-page spread"></p>

- **Ctrl+F** searches the document with *match case*, *whole word* or **regular expressions**. All hits are highlighted, and the sidebar shows each one in context.
- **Ctrl+K** opens the **command palette**. It reaches every action, and you can also type a page number, a bookmark, an annotation, an open tab, or just text to search.
- **Bookmarks (Ctrl+B)** appear in the Outline tab next to the PDF's own outline.
- **Back / forward (Alt+← / Alt+→)** after following links. Hovering an internal link previews where it goes.
- **Deep links**: *Copy link to this page* or *Copy link to annotation* reopens the same spot, in this browser or on any device that syncs the same library.

## Views: tabs, split view, spreads, themes & presentation

<p align="center"><img src="docs/gifs/views.gif" width="860" alt="Split view of one document, switching dark theme and page tints, and opening a second PDF in a tab"></p>

- **Tabs**: open several PDFs at once. Each keeps its own place, tool state and undo history.
- **Split view (\\)**: two independent views of the same document, for example the text beside its figures or references.
- **Layouts**: single pages, two-page spread, or book (cover on its own).
- **Light/dark theme (D)** and **page tint (I)**: night (inverted), sepia, or a custom colour.
- **Presentation mode (F5)**: full screen, one page at a time, controlled with the arrow keys or a clicker.
- **Read aloud**: reads from the current page with your system voices, highlighting each word as it is spoken.

## Puppy's PDF workshop: a whole PDF suite, offline

<p align="center"><img src="docs/img/tools.png" width="860" alt="Puppy's PDF workshop: a night-sky banner with an aurora and the cub, then the tools grouped on ice floes"></p>

Click the shiny **PDF workshop** button on the home screen (or a quick chip under it, or *More → PDF workshop with this file* in the reader). Pick a tool, drop in one file or fifty, choose options and run. Everything happens in your browser: files are never uploaded.

| Floe | Tools |
|---|---|
| **Herd the pages** (organise) | Merge · Split (by ranges, every N pages, every page) · Remove pages · Extract pages · Organise visually · Rotate · **Scan to PDF** |
| **Lighten the sled** (optimise) | Compress · **Repair** damaged files · OCR (make scans searchable) |
| **Into the den** (to PDF) | JPG/PNG to PDF · **Word to PDF** · **PowerPoint to PDF** · **Excel to PDF** · **HTML to PDF** (saved pages) · **Text & Markdown to PDF** |
| **Out on the ice** (from PDF) | **PDF to Word** (.docx) · **PDF to Excel** (.xlsx) · **PDF to PowerPoint** (.pptx) · **PDF to Markdown** · PDF to JPG/PNG · **Extract images** · PDF to text · **PDF to PDF/A** |
| **Paw prints** (edit) | Page numbers & headers · Text or **image watermark** · Crop · Edit · **Create a fillable form** · **Flatten** · Edit properties |
| **Snow fort** (security) | **Unlock** · Protect with a password · Sign · Redact · Compare · **Remove hidden data** |

- **Batch by default.** Every tool takes any number of files. Results can be downloaded one by one or as a single **.zip**, saved straight into a folder, opened in the reader, or passed on with **Continue with…** to another tool.
- **Workflows (sled routes).** Save a chain of tools with their settings, for example *Rotate → Compress → Add page numbers*, and run it on a whole folder of PDFs in one go.
- **Password-protected PDFs** are recognised: Polar Puppy asks for the password once and unlocks the file before running the tool.

**Highlights:**

- **PDF to Word / Excel / PowerPoint / Markdown.** The page is analysed for reading order (columns), headings, lists, tables (with or without ruling lines) and pictures. Word gets real headings, lists and tables. Excel gets each table as a sheet, with numbers stored as numbers. PowerPoint gets either exact pictures of the pages or editable text boxes and tables.
- **Word, PowerPoint, Excel and HTML to PDF**, with no server and no LibreOffice. Documents are laid out in a sandboxed hidden frame using metric-compatible open fonts: Liberation for Arial, Times and Courier, Carlito for Calibri, Caladea for Cambria, and Noto as a fallback. Each line, box, table and picture is then written to the PDF, so the text stays real and selectable. Word keeps styles, lists, tables, images, headers and footers with page numbers. Excel keeps number formats, fills, borders and merged cells, and wide sheets are split into bands or fitted to the width. PowerPoint keeps text boxes, shapes, pictures, tables and master layouts. Charts, SmartArt and equations aren't drawn. Legacy .doc/.xls/.ppt files need to be saved as .docx/.xlsx/.pptx first.
- **Scan to PDF.** Use your phone's camera (or photos). The page edges are found automatically and can be adjusted with draggable corners. Pages are straightened and cleaned up with *Enhanced*, *Greyscale* or *Black & white* (which copes with shadows). Tick *Make searchable* to run OCR straight after.
- **Create a fillable form.** Add text fields, checkboxes, radio groups, dropdowns, list boxes, date and signature fields, or press **Detect fields** to find blanks, boxes and empty table cells automatically. The result is a standard fillable PDF form.
- **PDF/A-2b** for archiving. It adds an sRGB output intent and XMP metadata, and removes scripts and attachments. Pages whose fonts aren't embedded are converted to images, with the text kept as an invisible searchable layer. Output passes the veraPDF validator.
- **Repair** rebuilds a broken cross-reference table, scanning the file for objects if needed. **Extract images** saves embedded JPEGs byte for byte and decodes the rest to PNG.

**Not included, because they need a server or an AI service:** converting a web page from its address (browsers can't fetch other sites; saved HTML files work), requesting signatures from other people, and AI summaries or translation.

## PDF tools: numbers, watermarks, crop, compress, OCR, compare

<p align="center"><img src="docs/gifs/tools.gif" width="860" alt="Adding page numbers and a DRAFT watermark, then comparing two editions side by side"></p>

These are all under **More** (⋯) or the command palette. Each one saves a new PDF and opens it in a tab.

| Tool | What it does |
|---|---|
| **Page numbers, headers & watermark** | `Page {n} of {total}`, `{date}`, `{title}` in header or footer, left/centre/right, chosen pages. Diagonal text watermark with opacity. |
| **Crop** | Trim margins (in mm) on all pages or a range. |
| **Compress** | Re-encodes large JPEG images at a chosen quality and resolution. |
| **Recognise text (OCR)** | Makes scanned pages searchable and selectable with an invisible text layer (tesseract.js, 16 languages). |
| **Compare** | Text differences word by word, plus a visual overlay of changed pixels, page by page. |
| **Properties & password** | Edit title, author, subject and keywords. Set an open password and permissions (printing, copying, editing). |
| **Export** | Annotated PDF, flattened PDF (annotations burned in), Markdown notes and highlights, CSV, JSON, and pages as PNG/JPEG. |
| **Images → PDF** | Drop photos or scans onto the app to turn them into a PDF. |

## Your library & global search

<p align="center"><img src="docs/gifs/library.gif" width="860" alt="Library home screen, searching across all PDFs, and tagging a document"></p>

- The home screen shows each PDF with its thumbnail, reading progress, time spent reading and number of annotations.
- **Search everything at once**: file names, tags, notes, highlights, comments, bookmarks and the full text of every PDF you've opened.
- **Tags** and filters organise the library.
- **Versions**: each **Ctrl+S** saves a snapshot, and *Versions & restore* takes you back to any of them.
- **Document info**: metadata, size, where it is saved, and reading statistics (time spent, pages visited, estimated time left).

## Where your work is saved

Pick a working folder once (Chrome, Edge, Brave or Opera). When you start editing a PDF, Polar Puppy creates a sub-folder for it:

```
<working folder>/<name>-<id>/
├── original.pdf              ← untouched copy of your file
├── <name> (annotated).pdf    ← highlights, shapes, forms… as real PDF annotations
├── annotations.json          ← source of truth: annotations, notes, bookmarks, form values
├── notes.md                  ← your notes as Markdown
├── summary.md                ← notes + every highlight/comment, grouped by page
├── clips/                    ← images of the regions you boxed, linked from summary.md
└── versions/                 ← snapshot on every Ctrl+S
```

Everything autosaves. If you don't choose a folder, or your browser can't access folders, everything is kept in private browser storage, and you can export at any time.

## Sync across devices & backup

Everything lives in your browser until you choose otherwise. There are two ways to make sure your reading is never lost.

**Sign in with Google (sync).** Click *Sign in with Google* on the home screen, then do the same on your other devices.
- **What syncs:**
  - the papers in your library, with tags and reading progress (page, zoom, time spent, pages seen);
  - highlights and other annotations;
  - notes, bookmarks and form values;
  - colours, signatures and stamps.
- **Where it goes:** a hidden app folder in *your* Google Drive. There is no Polar Puppy server, and the app can't see your other Drive files.
- **When it syncs:** when you sign in, when you switch back to the tab, when you come back online, and every few minutes. Click the cloud button (home screen or reader toolbar) to sync now.
- **Edits on two devices are merged, not overwritten:**
  - a highlight added on one device and another added on the other device: you keep both;
  - something deleted on one device: it is deleted everywhere, unless the other device changed it meanwhile;
  - notes edited on both devices: both versions are kept, with the other device's text marked *Also written on another device*.
- **PDFs:** by default only your notes and annotations sync. The first time you open a paper on a new device, Polar Puppy asks you to pick the file once; it recognises the file by content, whatever its name. Switch on **Also sync PDFs** in *Settings → Sync & backup* to upload the PDFs too, so any device opens them straight away. This uses your Drive storage.
- **Your controls:** *Settings → Sync & backup* lets you see Drive usage, switch account, sign out or delete everything Polar Puppy stored in Drive.

**Backup file (no account).** Choose *Backup* on the home screen, or *Back up library* in the command palette (Ctrl+K). This downloads one `.json` file with your whole library, optionally including the PDFs. *Restore* merges a backup into any browser and never overwrites newer work.

### Setting up Google sign-in (for whoever hosts the site)

Google needs an OAuth **client ID** for each website that offers sign-in. It's free and takes about five minutes:

1. In [Google Cloud Console](https://console.cloud.google.com/apis/library/drive.googleapis.com), create a project and **enable the Google Drive API**.
2. In **Google Auth Platform**:
   - set up the consent screen as *External*, with the app name "Polar Puppy";
   - under *Data access*, add the scope `https://www.googleapis.com/auth/drive.appdata`;
   - while the app is in *Testing*, add each Google account that will sign in under *Audience → Test users*. Alternatively, publish the app: the `drive.appdata` scope is not a restricted scope.
3. Under **Clients**, create a client of type *Web application*. Add your site's origin (for example `https://<user>.github.io`, and `http://localhost:5173` for development) as an **Authorised JavaScript origin**.
4. Give the app the client ID, in either of two ways:
   - **At build time:** set `VITE_GOOGLE_CLIENT_ID`. For GitHub Pages, add a repository *variable* named `GOOGLE_CLIENT_ID` (*Settings → Secrets and variables → Actions → Variables*); the deploy workflow passes it to the build.
   - **In the app:** if no ID is built in, *Sign in with Google* opens a setup dialog with these steps and a box to paste the ID. It is saved in that browser only.

A client ID is public by design; it is not a password. No client secret is used.

## Keyboard shortcuts

Every single-key shortcut can be changed in **Settings → Keyboard shortcuts**. Press **?** in the app to see the current list.

| Keys | Action |
|---|---|
| **Ctrl+K** | Command palette |
| **Ctrl+O · Ctrl+S · Ctrl+F · Ctrl+B** | Open · save annotated PDF + snapshot · search · bookmark |
| **Ctrl+Z · Ctrl+Shift+Z** | Undo · redo |
| **Ctrl+PgDn · Ctrl+PgUp** | Next · previous tab |
| **V H P B L A T N X R E Z** | Select · highlighter · pen · rectangle · line · arrow · text box · sticky note · edit text · redact · eraser · zoom tool |
| **1–5** | Pick colour (recolours the selected annotation) |
| **H U S ~ R** *with text selected* | Highlight · underline · strikethrough · squiggly · redact |
| **J / K · g g · Shift+G** | Next / previous page · first page · last page |
| **Alt+← · Alt+→** | Back · forward |
| **+ − 0 9** | Zoom in · out · fit width · fit page |
| **\\ · F5** | Split view · presentation |
| **[ · ] · O** | Sidebar · notes panel · organise pages |
| **D · I** | Dark theme · page tint |
| **Del · Esc · arrows** | Delete selected · close / deselect · nudge selected annotation |

## Browser support

| | Chrome / Edge / Brave / Opera | Firefox / Safari |
|---|---|---|
| Read, annotate, forms, redact, tools, notes, export | ✅ | ✅ |
| Reopen files from their original location | ✅ | — (a copy is kept in browser storage) |
| Working folder on disk | ✅ | — (browser storage + Export) |
| Install as an app, open PDFs from the OS | ✅ | partial |
| Read aloud | ✅ | ✅ (voices vary) |
| Phones & tablets (touch, stylus) | ✅ Android | ✅ iPhone / iPad (browser storage) |

## Privacy & limitations

- PDFs, notes and annotations stay on your device. There is no server, no Polar Puppy account and no analytics.
- If you turn on sync, your library and notes go to a hidden app folder in **your own** Google Drive, straight from your browser. Polar Puppy asks only for that folder (`drive.appdata`), so it cannot see any of your other files. PDFs are uploaded only if you switch on *Also sync PDFs*.
- **OCR** is the one exception to "nothing downloaded later": on first use it fetches the tesseract.js engine and language data from a CDN (jsDelivr). Your document is never sent anywhere.
- Signatures are image e-signatures, not certificate-based digital signatures.
- Deep links (`#doc=…&p=…`) work in the browser that holds the library, and on any device that syncs it.
- Google sign-in lasts an hour at a time (Google's rule for apps without a server). After that, sync pauses until you click **Reconnect**; nothing is lost meanwhile.
- Compression only re-encodes JPEG images, so text-only or vector-heavy PDFs may not shrink much.
- *Edit existing text* replaces whole lines with a standard font. It is best for small corrections.

## Development

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # static site in dist/
npm run preview
```

Source map:

| Module | Purpose |
|---|---|
| `src/main.ts` | App shell, tabs, commands |
| `src/viewer.ts` | Rendering, text layer, tools, forms |
| `src/overlay.ts` | SVG annotations, hit-testing |
| `src/exporter.ts` | Annotated / redacted PDF, Markdown, CSV |
| `src/organizer.ts`, `src/pdfops.ts` | Pages, merge, split |
| `src/pdftools.ts`, `src/toolsui.ts` | Crop, stamp, compress, OCR layer |
| `src/ocr.ts` | OCR |
| `src/compare.ts` | Compare |
| `src/signature.ts` | Signatures & stamps |
| `src/palette.ts` | Command palette |
| `src/globalsearch.ts` | Global search |
| `src/readaloud.ts` | Read aloud |
| `src/storage.ts`, `src/library.ts` | Folders, IndexedDB, file identity |
| `src/sync.ts`, `src/syncdata.ts`, `src/gdrive.ts`, `src/syncui.ts` | Google Drive sync (three-way merge), backup & restore |
| `src/paper.ts`, `src/notebookui.ts` | Notebook paper (ruled, double-lined, grid…) and the *New notebook* dialog |
| `src/suite/hub.ts`, `src/suite/tools.ts`, `src/suite/ops.ts` | PDF tools page, tool catalogue, batch runner, workflows; merge/split/repair/unlock/PDF-A/extract images |
| `src/suite/convert/` | PDF → Word, Excel, PowerPoint, Markdown (layout analysis + OOXML writers) |
| `src/suite/scan/` | Scan to PDF: page detection, perspective correction, filters (in a Worker) |
| `src/suite/forms/` | Form designer and field detection |
| `src/mascot3d.ts` | 3-D mascot (three.js) |
| `public/sw.js` | Offline cache |

The GIFs in this README are recorded by [`docs/record-gifs.cjs`](docs/record-gifs.cjs) and [`docs/record-mascot-gif.cjs`](docs/record-mascot-gif.cjs) (Puppeteer + ffmpeg), using a sample PDF made by [`docs/make-demo-pdf.cjs`](docs/make-demo-pdf.cjs).

### Deploying to GitHub Pages

The included workflow (`.github/workflows/deploy.yml`) builds and deploys on every push to `main`.

One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.

The build uses relative paths, so it works under any repository name. To build in Google sign-in, add the repository variable `GOOGLE_CLIENT_ID` (see [Setting up Google sign-in](#setting-up-google-sign-in-for-whoever-hosts-the-site)).

## License

Polar Puppy's own code is MIT-licensed. PDFium, EmbedPDF, pdf-lib, fontkit, fflate, docx-preview, tesseract.js and three.js are used under their own permissive licenses (BSD-3 / Apache-2.0 / MIT). The fonts in `public/fonts/` (Liberation, Carlito, Caladea, Noto) are under the SIL Open Font License 1.1; see `public/fonts/LICENSES.md`.
