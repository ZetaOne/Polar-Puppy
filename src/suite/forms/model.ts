// Form designer data model. Rects are in PDF points, top-left origin, relative to the
// page's (unrotated) crop box — the same space PDFium reports text runs in.

export type FieldType = 'text' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'date' | 'signature';
export type Align = 'left' | 'center' | 'right';

export interface Rect { x: number; y: number; w: number; h: number }

export interface FormField {
  id: string;
  type: FieldType;
  page: number;
  rect: Rect;
  /** Fully qualified field name. Radio widgets share the group's name; other types should be unique. */
  name: string;
  tooltip: string;
  required: boolean;
  readOnly: boolean;
  // text / date
  multiline: boolean;
  fontSize: number;          // 0 = auto
  maxLength: number;         // 0 = unlimited
  align: Align;
  dateFormat: string;        // date fields only
  // text/date default; dropdown/list default selection (list: newline separated for multi)
  defaultValue: string;
  // checkbox / radio
  exportValue: string;       // checkbox on-state or radio option value
  checked: boolean;          // default on
  // dropdown / list
  options: string[];
  editable: boolean;         // dropdown: allow typing a custom value
  multiSelect: boolean;      // list box
  /** Set when the field was read from the PDF (its name at load time). */
  origin?: string;
}

export const TYPE_LABEL: Record<FieldType, string> = {
  text: 'Text field', checkbox: 'Checkbox', radio: 'Radio button', dropdown: 'Dropdown',
  list: 'List box', date: 'Date', signature: 'Signature',
};

export const TYPE_ICON: Record<FieldType, string> = {
  text: 'text', checkbox: 'selectAll', radio: 'ellipse', dropdown: 'down', list: 'outline', date: 'clock', signature: 'signature',
};

export const DATE_FORMATS = ['mm/dd/yyyy', 'dd/mm/yyyy', 'yyyy-mm-dd', 'dd.mm.yyyy', 'd mmm yyyy', 'mmm d, yyyy'];

/** Default size (points) when a field is placed with a click/tap instead of a drag. */
export function defaultSize(t: FieldType): { w: number; h: number } {
  switch (t) {
    case 'checkbox': case 'radio': return { w: 14, h: 14 };
    case 'signature': return { w: 180, h: 40 };
    case 'list': return { w: 140, h: 64 };
    case 'date': return { w: 100, h: 20 };
    case 'dropdown': return { w: 140, h: 20 };
    default: return { w: 160, h: 20 };
  }
}

export function minSize(t: FieldType) { return t === 'checkbox' || t === 'radio' ? 6 : 8; }

export function newField(type: FieldType, page: number, rect: Rect, name: string): FormField {
  return {
    id: crypto.randomUUID(), type, page, rect, name, tooltip: '', required: false, readOnly: false,
    multiline: false, fontSize: 0, maxLength: 0, align: 'left', dateFormat: DATE_FORMATS[0], defaultValue: '',
    exportValue: type === 'radio' ? 'Option 1' : 'Yes', checked: false,
    options: type === 'dropdown' || type === 'list' ? ['Option 1', 'Option 2', 'Option 3'] : [],
    editable: false, multiSelect: false,
  };
}

/** Turn label text ("Date of birth:", "Name ______") into a field name. */
export function cleanLabel(s: string): string {
  return s.replace(/[_.…]{2,}/g, ' ').replace(/[☐□▢❏❑■☑☒]/g, ' ').replace(/[:*()[\]{}<>#?!"“”]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 40).replace(/[.\s]+$/, '');
}

/** Make `base` unique among `taken` by appending " 2", " 3"… */
export function uniqueName(base: string, taken: Set<string>): string {
  const b = base.trim() || 'Field';
  if (!taken.has(b)) return b;
  for (let i = 2; ; i++) if (!taken.has(`${b} ${i}`)) return `${b} ${i}`;
}

export const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
export const iou = (a: Rect, b: Rect) => { const o = overlap(a, b); return o / (a.w * a.h + b.w * b.h - o || 1); };
/** Fraction of the smaller rect covered by the other. */
export const coverage = (a: Rect, b: Rect) => overlap(a, b) / (Math.min(a.w * a.h, b.w * b.h) || 1);
