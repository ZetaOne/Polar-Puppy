<p align="center"><img src="public/logo.svg" width="140" alt="Polar Puppy logo — a polar bear cub reading a book with glasses"></p>

<h1 align="center">Polar Puppy</h1>

<p align="center"><b>A local-first PDF reader, highlighter and note-taker that runs entirely in your browser.</b><br>
Rendering, text extraction, search and PDF writing are done by <a href="https://pdfium.googlesource.com/pdfium/">PDFium</a> compiled to WebAssembly (via <a href="https://github.com/embedpdf/embed-pdf-viewer">EmbedPDF</a>). Your files never leave your computer.</p>

<p align="center"><a href="https://zetaone.github.io/Polar-Puppy/"><b>▶ Open the app</b></a></p>

---

## What it does (v0.2)

**Remembers your PDFs**
- Recent list with thumbnails, reading progress and annotation counts.
- Remembers *where each PDF lives* on disk (File System Access handles) and reopens it from there.
- Recognises a PDF by its content hash, so moved or renamed files keep their notes; warns if the file changed.
- Resumes at the exact page, scroll position and zoom where you stopped.

**Keeps a working copy in a local folder**
- Pick a working folder once. When you start editing a PDF, Polar Puppy creates a sub-folder for it:

  ```
  <working folder>/<name>-<id>/
  ├── original.pdf              ← untouched copy of your file
  ├── <name> (annotated).pdf    ← your highlights & notes as real PDF annotations
  ├── annotations.json          ← source of truth for annotations (+ notes)
  ├── notes.md                  ← your notes as Markdown
  ├── summary.md                ← notes + every highlight/comment, grouped by page
  └── versions/                 ← snapshot on every Ctrl+S
  ```
- Autosaves continuously. Your original file is never modified.
- No folder chosen (or a browser without folder access)? Everything is kept in private browser storage, and you can export at any time.

**Reading**
- Fast, lazy, HiDPI rendering in a Web Worker; continuous scroll; fit width / fit page; Ctrl+wheel zoom at the pointer.
- Page thumbnails, document outline, full-text search (match case / whole word) with highlighted hits.
- Internal links work, with **Back** (Alt+←); external links ask before opening.
- Light / dark theme (follows the system by default) and a "night pages" mode that inverts page colours.
- Copying text fixes hyphenated line breaks.

**Annotating & notes**
- Select text → choose a colour to highlight, or underline, strikethrough, squiggly, or highlight with a comment.
- Highlighter tool (select = highlight), pen (pressure-friendly, smoothed), sticky notes, area boxes for figures, eraser.
- Five colours with meanings you can rename (Important, Agree, Definition, Disagree, Question).
- Comments and #tags on any annotation; an annotations list you can filter by colour, type or text.
- Markdown notes panel with Preview; "Insert page link" adds a clickable `[p. N]` reference (quoting any selected text).
- Unlimited undo/redo.
- Export: annotated PDF (readable in Acrobat, Preview, Okular…), Markdown summary, JSON.

**Organise, merge & split** (press **O**, or *Organise pages* in the toolbar / Pages tab)
- Grid of pages: drag to reorder (multi-select with Shift / Ctrl-click), rotate, duplicate, delete, insert blank pages.
- **Merge:** *Insert PDF…*, drop PDF files onto the grid, or *Merge PDFs* on the home screen. Pages are colour-coded by source.
- **Split:** extract selected pages, or split into files every N pages, by ranges (`1-3, 4-10, 11-`), or at selected pages.
- Non-destructive: the result is saved as a new PDF (you choose where, or it downloads) and opened. Your highlights and notes travel with their pages, even rotated or duplicated ones, and so do notes from merged PDFs already in your library.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl/⌘+O · Ctrl/⌘+S · Ctrl/⌘+F | Open · Save annotated PDF + snapshot · Search |
| Ctrl/⌘+Z · Ctrl/⌘+Shift+Z | Undo · Redo |
| V H P N B E | Select · Highlighter · Pen · Note · Area · Eraser |
| 1–5 | Pick colour (recolours the selected annotation) |
| H / U / S / ~ with text selected | Highlight / underline / strikethrough / squiggly |
| + − 0 9 | Zoom in / out / fit width / fit page |
| J / K · Alt+← | Next / previous page · Back |
| [ · ] · O | Toggle sidebar · notes panel · organise pages |
| D · I | Dark theme · night page colours |
| Del · Esc · ? | Delete selected · close/deselect · help |

## Browser support

| | Chrome / Edge / Brave / Opera | Firefox / Safari |
|---|---|---|
| Read, annotate, notes, export | ✅ | ✅ |
| Reopen files from their original location | ✅ | — (a copy is kept in browser storage) |
| Working folder on disk | ✅ | — (browser storage + Export) |

## Development

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # static site in dist/
npm run preview
```

Source map: `src/viewer.ts` (rendering, text layer, tools) · `src/overlay.ts` (SVG annotations, hit-testing) ·
`src/storage.ts` (folder / OPFS / IndexedDB backends) · `src/library.ts` (file identity, sidecars) ·
`src/exporter.ts` (annotated PDF, Markdown) · `src/main.ts` (app UI).

## Deploying to GitHub Pages

The included workflow (`.github/workflows/deploy.yml`) builds and deploys on every push to `main`.
One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
The build uses relative paths, so it works under any repository name.

## Roadmap

Next up, from the [research notes](RESEARCH.md):
form filling, signatures, true redaction,
OCR for scanned PDFs (tesseract.js), importing annotations that already exist in a PDF, two-page and split view,
hover previews of references, read-aloud, compare two PDFs, offline install (service worker), and re-anchoring
annotations by text when a PDF changes.

## License

MIT for Polar Puppy's own code. PDFium and EmbedPDF are used under their own permissive licenses (BSD-3 / Apache-2.0 / MIT).
