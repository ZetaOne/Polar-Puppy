// PDFium compiled to WebAssembly, running in a Web Worker (via EmbedPDF's engine).
import { createPdfiumEngine } from '@embedpdf/engines/pdfium-worker-engine';
import wasmUrl from '@embedpdf/pdfium/pdfium.wasm?url';

// The worker is created from a blob, so give it an absolute URL.
export const engine = createPdfiumEngine(new URL(wasmUrl, location.href).href);

export type Engine = typeof engine;
