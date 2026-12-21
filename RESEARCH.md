# Polar-Puppy — Research Notes

_Compiled 2026-12-21. Star counts are live GitHub API numbers from that date._

Goal: a WebAssembly-based PDF reader + editor that **remembers where each PDF lives on disk**, keeps an
**edited working copy in a local folder**, and supports **highlights, notes** and much more.

---

## 1. Open-source landscape

### A. Rendering engines / libraries (what we'd build on)

| Project | ★ | Lang | License | Notes for us |
|---|---|---|---|---|
| [mozilla/pdf.js](https://github.com/mozilla/pdf.js) | 54.3k | JS | Apache-2.0 | Industry standard browser renderer. Pure JS (a little WASM for JPX/ICC). Has a built-in editor layer (ink, free text, highlight, stamp, signature). Most battle-tested. |
| [embedpdf/embed-pdf-viewer](https://github.com/embedpdf/embed-pdf-viewer) | 4.7k | TS | mixed, verify (core believed MIT) | **PDFium compiled to WASM**, plugin architecture (annotation, redaction, search, thumbnails), framework-agnostic. The closest match to "WASM-based." |
| [ArtifexSoftware/mupdf.js](https://github.com/ArtifexSoftware/mupdf.js) | 615 | C→WASM | **AGPL-3.0** | MuPDF in WASM. Very fast, does true editing, redaction and annotations. AGPL means our app must be AGPL too (or we buy a commercial license). |
| [Hopding/pdf-lib](https://github.com/Hopding/pdf-lib) | 8.7k | TS | MIT | Create/modify PDFs (merge, split, forms, embed images/fonts). **Unmaintained since 2024**; the [cantoo-scribe fork](https://github.com/cantoo-scribe/pdf-lib) is active. |
| [qpdf/qpdf](https://github.com/qpdf/qpdf) | 5.7k | C++ | Apache-2.0 | Structural transforms, linearize, encrypt/decrypt. Compiles to WASM. |
| [naptha/tesseract.js](https://github.com/naptha/tesseract.js) | 38.9k | JS/WASM | Apache-2.0 | In-browser OCR, 100+ languages. |
| [urish/pdfium-wasm](https://github.com/urish/pdfium-wasm), [clawpdf](https://github.com/openclaw/clawpdf) | <150 | — | — | Raw PDFium WASM builds and bindings, if we want to own the stack. |
| [pymupdf/PyMuPDF](https://github.com/pymupdf/PyMuPDF) | 11.4k | Py | AGPL | Reference for features; not browser-side. |

### B. Full editors (feature inspiration)

| Project | ★ | Stack | What to steal |
|---|---|---|---|
| [Stirling-Tools/Stirling-PDF](https://github.com/Stirling-Tools/Stirling-PDF) | 99.4k | Java + TS | The "50+ tools" catalog: merge, split, OCR, compress, redact, sign, convert, compare, pipelines. |
| [storytold/pdfcraft](https://github.com/storytold/pdfcraft) | 24.2k | Rust | Reader and editor written from scratch in Rust (worth studying if we go Rust→WASM). |
| [alam00000/bentopdf](https://github.com/alam00000/bentopdf) | 16.8k | JS | **100% client-side** toolkit (privacy-first). Closest architecture to ours for the tools part. |
| [SteveTheKiller/KillerPDF](https://github.com/SteveTheKiller/KillerPDF) | 4.7k | C# | Own PDF 2.0 engine: text edit, OCR, redact, sign, forms, compare, export to Office. |
| [ranuts/document](https://github.com/ranuts/document) | 2.1k | TS | Local-first browser editor (Office + PDF). |
| [ShizukuIchi/pdf-editor](https://github.com/ShizukuIchi/pdf-editor) | 1.9k | JS | Small offline in-browser editor (text, images, signatures). Good minimal reference. |
| [JakubMelka/PDF4QT](https://github.com/JakubMelka/PDF4QT) | 1.6k | C++ | Very complete desktop editor; good reference for page-ops UX. |
| [KrushnaVardhanReddy/PaperPilot](https://github.com/KrushnaVardhanReddy/PaperPilot) | 807 | Rust | 100+ local tools with a Web/WASM target. |
| [pdfarranger/pdfarranger](https://github.com/pdfarranger/pdfarranger) | 6.2k | Python | Best-in-class page reorganize UX. |

### C. Readers and annotators (the "reading + notes" experience)

| Project | ★ | Stack | What to steal |
|---|---|---|---|
| [sumatrapdfreader/sumatrapdf](https://github.com/sumatrapdfreader/sumatrapdf) | 18.3k | C | Speed, minimalism, remembers last page per file, command palette. |
| [zotero/zotero](https://github.com/zotero/zotero) + [zotero/reader](https://github.com/zotero/reader) | 16.3k | JS (pdf.js) | **Gold standard for annotations-as-data**: highlights, image/area annotations, color meaning, annotations→notes, kept separate from the PDF. |
| [xournalpp/xournalpp](https://github.com/xournalpp/xournalpp) | 15.9k | C++ | Handwriting/stylus ink with pressure, layers, insert blank pages for notes. |
| [ahrm/sioyek](https://github.com/ahrm/sioyek) | 10.1k | C | Research-paper features: hover reference preview, smart jump to figures, portals (linked views), marks, vim keys. |
| [pwmt/zathura](https://github.com/pwmt/zathura) | 3.4k | C | Keyboard-driven minimal UI. |
| [RyotaUshio/obsidian-pdf-plus](https://github.com/RyotaUshio/obsidian-pdf-plus) | 2.6k | TS | Backlinks between notes and PDF selections, copy-link-to-selection. |
| [elias-sundqvist/obsidian-annotator](https://github.com/elias-sundqvist/obsidian-annotator) | 1.8k | JS | Hypothesis-style annotations stored as Markdown. |
| [agentcooper/react-pdf-highlighter](https://github.com/agentcooper/react-pdf-highlighter) | 1.4k | TS | Clean highlight data model (text + area highlights with scaled coordinates). |
| [weirdNox/org-noter](https://github.com/weirdNox/org-noter) | 1.2k | Elisp | Notes file synced to document position. |
| [cynicalight/NeoRead](https://github.com/cynicalight/NeoRead) | 1.0k | TS | Local-first library, local OCR, translation, AI reading. |
| [rudi-q/leed_pdf_viewer](https://github.com/rudi-q/leed_pdf_viewer) | 451 | Svelte + Tauri | Privacy-first drawing/annotation, tablet support. |
| [hypothesis/pdf.js-hypothes.is](https://github.com/hypothesis/pdf.js-hypothes.is) | 411 | JS | Robust text-anchoring (annotations survive document changes). |
| [koreader/koreader](https://github.com/koreader/koreader) | 32.0k | Lua | Reflow mode, reading stats. |

---

## 2. Key architecture decisions (to settle before coding)

1. **Engine.** Options:
   - **PDFium-WASM (via EmbedPDF or our own build)**: true WASM, permissive license, good editing and annotation API. *Recommended.*
   - pdf.js: most mature rendering, but it's JS and its editing is limited.
   - MuPDF.js: most powerful editing, but **AGPL**.
2. **"Remember where the PDF is"** → the **File System Access API** (`showOpenFilePicker`, `showDirectoryPicker`).
   We store `FileSystemFileHandle`s in **IndexedDB** and call `requestPermission()` on reopen.
   ⚠️ This API is fully supported only in Chromium browsers (Chrome, Edge, Brave). Firefox and Safari lack it.
   For full disk access everywhere, wrap the app in **Tauri** (small, Rust, keeps the same web/WASM code).
3. **Working folder.** The user picks one folder (e.g. `~/Polar-Puppy/`) with `showDirectoryPicker`. For each PDF we keep:
   `<hash>/original.pdf` (pristine), `<hash>/working.pdf` (edited), `<hash>/annotations.json`, `<hash>/notes.md`, `<hash>/versions/`.
   Identify files by **content hash + path**, so moved or renamed files are still recognized.
4. **Annotations as data, not only baked into the PDF** (Zotero model). Keep the source of truth in JSON sidecars and
   write them into the PDF only on export or "flatten". This makes search, sync and undo easy and keeps the original untouched.

---

## 3. Top 50 features (beyond file-location memory, the local working copy, highlights and notes)

### Reading & navigation
1. **Resume where you left off**: last page, zoom and scroll position saved per document.
2. **Outline / table-of-contents sidebar**, plus user-created bookmarks.
3. **Page thumbnails panel** with drag-to-navigate.
4. **Full-text search** with match counts, highlight-all, regex and case options.
5. **View modes**: single page, continuous scroll, two-page spread, book mode (cover alone).
6. **Zoom controls**: fit width, fit page, pinch, marquee/area zoom.
7. **Tabs** for multiple open PDFs.
8. **Split view**: same document in two places, or two documents side by side.
9. **Hover preview of internal links** (references, figures, equations), as in sioyek.
10. **Back/forward navigation history** after following links.
11. **Dark mode / inverted pages / sepia**, with custom page tint.
12. **Keyboard-first control**: command palette (Ctrl+K), optional Vim keys, customizable shortcuts.
13. **Presentation / fullscreen mode**.
14. **Read-aloud (TTS)** with word-by-word highlighting.
15. **Reading stats**: time spent and progress per document.

### Annotation
16. **Underline, strikethrough, squiggly**.
17. **Freehand ink/pen** with stylus pressure and palm rejection.
18. **Shapes**: rectangle, ellipse, line, arrow, polygon.
19. **Text boxes and callouts** (free text on the page).
20. **Sticky-note comments** (PDF-native, readable in Acrobat and other readers).
21. **Area/snapshot highlight**: box a figure or equation and save it as an image clip.
22. **Color meaning and tags**: e.g. yellow = key idea, red = disagree; user-defined palettes.
23. **Annotation sidebar**: list, filter by color/tag/type, sort, click to jump.
24. **Unlimited undo/redo** and an eraser.
25. **Stamps**: built-in (Approved, Draft) and custom image stamps.

### Notes & knowledge
26. **Notes linked to exact positions**: click a note to jump to the passage; backlinks both ways.
27. **Export annotations** to Markdown, JSON or CSV (Obsidian/Notion/Zotero-ready).
28. **Import annotations** from PDFs annotated in other apps (and XFDF).
29. **Global search** across all documents' highlights and notes.
30. **Library view**: recent files, collections, tags, cover thumbnails, metadata.
31. **Copy with citation / copy link to selection** (a deep link that reopens the PDF at that passage).

### Editing
32. **Add and edit text**: new text, plus editing existing text runs (hard; phase 2).
33. **Insert images**.
34. **Page organizer**: reorder, rotate, delete, duplicate and insert blank pages by drag-and-drop.
35. **Merge and split** PDFs.
36. **Form filling** (AcroForm), and saving filled forms.
37. **Signatures**: draw, type or upload; certificate-based digital signatures later.
38. **True redaction**: removes the underlying text and images, not just a black box.
39. **Crop pages** and adjust margins.
40. **Headers/footers, page numbers, watermarks**.
41. **Compress / optimize** file size.
42. **Flatten annotations** or keep them editable; choose at export.

### Conversion & tools
43. **OCR for scanned PDFs** (tesseract.js) that adds a searchable, selectable text layer.
44. **Export pages as images**; convert images to PDF.
45. **Compare two PDFs**: text and visual diff.
46. **Metadata editor and security**: title/author, password protect, decrypt, permissions.
47. **Smart copy**: fixes hyphenation and line breaks when copying text.

### Local-first reliability
48. **Version history / snapshots** in the working folder, with restore.
49. **Autosave and crash recovery**.
50. **External-change detection**: if the original PDF changes on disk, reload and re-anchor annotations
    by text fingerprint (Hypothesis-style), flagging any that can't be placed. Plus an **offline installable PWA**
    and optional sync by pointing the working folder at Syncthing, Dropbox, etc.

### Stretch ideas (post-v1)
AI summary and Q&A over the document · translation of selections · reflow mode for phones ·
EPUB support · LaTeX/SyncTeX forward-inverse search · collaborative annotations.
