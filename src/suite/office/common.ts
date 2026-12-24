// Options shared by the converters, and a few helpers.

export type PageSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal' | [number, number];

export interface ConvertOptions {
  onProgress?: (msg: string) => void;
  /** Page size for HTML/text/markdown/xlsx (docx and pptx use the document's own). Points or a name; default A4. */
  pageSize?: PageSize;
  landscape?: boolean;
  /** Page margin in points (HTML/text default 54 = ¾ inch; xlsx default 36). */
  margin?: number;
  /** PDF document title (defaults to the file name). */
  title?: string;
  /** xlsx: scale each sheet down so all its columns fit the page width (default false: split across pages). */
  fitToWidth?: boolean;
  /** xlsx: draw light cell gridlines (default: the sheet's print setting, or on when the sheet has no borders). */
  gridlines?: boolean;
  /** xlsx: print the sheet name above each page (default true). */
  sheetNames?: boolean;
  /** pptx: include slides marked hidden (default false). */
  includeHiddenSlides?: boolean;
}

const SIZES: Record<string, [number, number]> = { A3: [841.89, 1190.55], A4: [595.28, 841.89], A5: [419.53, 595.28], Letter: [612, 792], Legal: [612, 1008] };

/** Page size in points, honouring `landscape`. */
export function pagePts(o: ConvertOptions, fallback: PageSize = 'A4'): [number, number] {
  const s = o.pageSize ?? fallback;
  const [w, h] = Array.isArray(s) ? s : SIZES[s] ?? SIZES.A4;
  return o.landscape ? [Math.max(w, h), Math.min(w, h)] : [w, h];
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Strip the extension from a file name for use as a title. */
export const baseName = (f: Blob) => ((f as File).name ?? '').replace(/\.[^.]+$/, '');

export const PX = 0.75;   // PDF points per CSS px (96 dpi)
