// OCR for scanned pages with tesseract.js (loaded on demand). The recogniser engine and language
// data are fetched from a CDN the first time and cached by the browser.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from './engine';
import type { OcrWord } from './pdftools';

export const OCR_LANGS: [string, string][] = [
  ['eng', 'English'], ['deu', 'German'], ['fra', 'French'], ['spa', 'Spanish'], ['ita', 'Italian'], ['por', 'Portuguese'],
  ['nld', 'Dutch'], ['hin', 'Hindi'], ['mar', 'Marathi'], ['ben', 'Bengali'], ['urd', 'Urdu'], ['ara', 'Arabic'],
  ['rus', 'Russian'], ['chi_sim', 'Chinese (simplified)'], ['jpn', 'Japanese'], ['kor', 'Korean'],
];

/** Pages without any extractable text (likely scans). */
export async function pagesWithoutText(engine: Engine, doc: PdfDocumentObject): Promise<number[]> {
  const out: number[] = [];
  for (const p of doc.pages) {
    const runs = await engine.getPageTextRuns(doc, p).toPromise().catch(() => ({ runs: [] }));
    if (!runs.runs.some((r) => r.text.trim())) out.push(p.index);
  }
  return out;
}

export async function recognise(
  engine: Engine, doc: PdfDocumentObject, pages: number[], lang: string,
  onProgress: (msg: string, frac: number) => void, cancelled: () => boolean,
): Promise<{ index: number; words: OcrWord[] }[]> {
  const { createWorker } = await import('tesseract.js');
  onProgress('Loading OCR engine and language data…', 0);
  let pageFrac = 0, done = 0;
  const worker = await createWorker(lang, 1, {
    logger: (m: { status: string; progress: number }) => {
      if (m.status === 'recognizing text') { pageFrac = m.progress; onProgress(`Recognising page ${done + 1} of ${pages.length}…`, (done + pageFrac) / pages.length); }
      else if (!done) onProgress(`${m.status[0].toUpperCase()}${m.status.slice(1)}…`, 0);
    },
  });
  const out: { index: number; words: OcrWord[] }[] = [];
  try {
    const SCALE = 2.5;   // ≈180 dpi
    for (const index of pages) {
      if (cancelled()) break;
      const page = doc.pages[index];
      const blob = await engine.renderPage(doc, page, { scaleFactor: SCALE, dpr: 1, imageType: 'image/png', withAnnotations: false }).toPromise();
      const { data } = await worker.recognize(blob, {}, { blocks: true, text: false });
      const words: OcrWord[] = [];
      for (const b of data.blocks ?? []) for (const para of b.paragraphs) for (const line of para.lines) for (const w of line.words) {
        if (!w.text.trim() || w.confidence < 25) continue;
        words.push({ text: w.text, x0: w.bbox.x0 / SCALE, y0: w.bbox.y0 / SCALE, x1: w.bbox.x1 / SCALE, y1: w.bbox.y1 / SCALE });
      }
      out.push({ index, words });
      done++;
      onProgress(`Recognised ${done} of ${pages.length} pages`, done / pages.length);
    }
  } finally {
    await worker.terminate().catch(() => {});
  }
  return out;
}
