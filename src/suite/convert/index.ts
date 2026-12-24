// "Convert from PDF": Markdown, Word, Excel and PowerPoint, all built in the browser from PDFium's text
// layout (no server, no AI). Each converter takes the shared engine + an open document.
export { extractLayout, joinSpans, joinText, pageGrid } from './layout';
export type { DocLayout, PageLayout, Block, Paragraph, Table, Figure, Cell, Line, Span, Style, ListInfo, LayoutOptions, Progress } from './layout';
export { pdfToMarkdown, type MarkdownOptions } from './markdown';
export { pdfToDocx, type DocxOptions } from './docx';
export { pdfToXlsx, parseNumber, type XlsxOptions } from './xlsx';
export { pdfToPptx, type PptxOptions } from './pptx';
