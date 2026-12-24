// Reading and writing AcroForm fields with pdf-lib.
import {
  PDFDocument, PDFPage, PDFDict, PDFName, PDFArray, PDFHexString, PDFString, PDFNumber, PDFBool,
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, PDFSignature, PDFField,
  StandardFonts, TextAlignment, rgb, type PDFFont, type PDFWidgetAnnotation,
} from 'pdf-lib';
import { DATE_FORMATS, type FieldType, type FormField, type Rect, newField } from './model';

export interface LoadedForm {
  fields: FormField[];
  /** Field name → signature of its widgets at load time (to keep unchanged fields untouched). */
  originals: Map<string, string>;
  /** The PDF with all form widgets stripped, for rendering the page background. */
  background: ArrayBuffer;
  /** Fields we could not model (push buttons, unknown types): left untouched on save. */
  skipped: number;
}

const loadOpts = { ignoreEncryption: true, updateMetadata: false } as const;

function cropOf(page: PDFPage) { return page.getCropBox(); }
const rotOf = (page: PDFPage) => ((((page.getRotation().angle % 360) + 360) % 360) / 90) | 0;

/**
 * Designer coordinates are PDFium's: top-left origin in the *displayed* (rotated) page.
 * These map one point between that space and PDF user space (bottom-left, unrotated).
 */
function dispToUser(page: PDFPage, dx: number, dy: number) {
  const cb = cropOf(page), W = cb.width, H = cb.height;
  const [ux, uy] = [[dx, H - dy], [dy, dx], [W - dx, dy], [W - dy, H - dx]][rotOf(page)];
  return { x: cb.x + ux, y: cb.y + uy };
}
function userToDisp(page: PDFPage, x: number, y: number) {
  const cb = cropOf(page), W = cb.width, H = cb.height;
  const ux = x - cb.x, uy = y - cb.y;
  const [dx, dy] = [[ux, H - uy], [uy, ux], [W - ux, uy], [H - uy, W - ux]][rotOf(page)];
  return { x: dx, y: dy };
}

/** pdf-lib rectangle (user space) → designer rect. */
function fromPdfRect(page: PDFPage, r: { x: number; y: number; width: number; height: number }): Rect {
  const a = userToDisp(page, r.x, r.y), b = userToDisp(page, r.x + r.width, r.y + r.height);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}
function toPdfRect(page: PDFPage, r: Rect) {
  const a = dispToUser(page, r.x, r.y), b = dispToUser(page, r.x + r.w, r.y + r.h);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** Map every annotation dictionary to its page index. */
function annotPages(doc: PDFDocument): Map<PDFDict, number> {
  const m = new Map<PDFDict, number>();
  doc.getPages().forEach((p, i) => {
    const annots = p.node.Annots();
    if (!annots) return;
    for (let k = 0; k < annots.size(); k++) {
      const d = annots.lookup(k);
      if (d instanceof PDFDict) m.set(d, i);
    }
  });
  return m;
}

function textOf(v: unknown): string {
  if (v instanceof PDFHexString || v instanceof PDFString) return v.decodeText();
  if (v instanceof PDFName) return v.decodeText();
  return '';
}

/** Field-level JavaScript action text, e.g. /AA /F. */
function fieldJS(field: PDFField, key: 'F' | 'K'): string {
  const aa = field.acroField.dict.lookup(PDFName.of('AA'));
  if (!(aa instanceof PDFDict)) return '';
  const act = aa.lookup(PDFName.of(key));
  if (!(act instanceof PDFDict)) return '';
  const js = act.lookup(PDFName.of('JS'));
  if (js instanceof PDFHexString || js instanceof PDFString) return js.decodeText();
  if (js && 'getContentsString' in (js as object)) return (js as unknown as { getContentsString(): string }).getContentsString();
  return '';
}

function daFontSize(field: PDFField): number {
  const da = (field.acroField as unknown as { getDefaultAppearance?: () => string | undefined }).getDefaultAppearance?.() ?? '';
  const m = /([\d.]+)\s+Tf/.exec(da);
  return m ? Number(m[1]) || 0 : 0;
}

/** Stable signature of a group of widgets (same field name) used to detect edits. */
export function groupSignature(items: FormField[]): string {
  return JSON.stringify(items.map(({ id: _i, origin: _o, rect, ...rest }) => ({
    ...rest, rect: { x: Math.round(rect.x * 10), y: Math.round(rect.y * 10), w: Math.round(rect.w * 10), h: Math.round(rect.h * 10) },
  })).sort((a, b) => a.page - b.page || a.rect.y - b.rect.y || a.rect.x - b.rect.x || a.exportValue.localeCompare(b.exportValue)));
}

export async function loadForm(bytes: ArrayBuffer): Promise<LoadedForm> {
  const doc = await PDFDocument.load(bytes.slice(0), loadOpts);
  const pages = doc.getPages();
  const fields: FormField[] = [];
  let skipped = 0;
  let form;
  try { form = doc.getForm(); } catch { form = null; }
  const pageOf = annotPages(doc);
  for (const f of form?.getFields() ?? []) {
    let type: FieldType | null = null;
    if (f instanceof PDFTextField) type = /AFDate_/.test(fieldJS(f, 'F') + fieldJS(f, 'K')) ? 'date' : 'text';
    else if (f instanceof PDFCheckBox) type = 'checkbox';
    else if (f instanceof PDFRadioGroup) type = 'radio';
    else if (f instanceof PDFDropdown) type = 'dropdown';
    else if (f instanceof PDFOptionList) type = 'list';
    else if (f instanceof PDFSignature) type = 'signature';
    if (!type) { skipped++; continue; }
    const name = f.getName();
    const widgets = f.acroField.getWidgets();
    const tu = textOf(f.acroField.dict.lookup(PDFName.of('TU')));
    const base = (w: PDFWidgetAnnotation): FormField | null => {
      let pi = pageOf.get(w.dict);
      if (pi == null) {
        const pref = w.P();
        if (pref) pi = pages.findIndex((p) => p.ref === pref);
      }
      if (pi == null || pi < 0) return null;
      const ff = newField(type!, pi, fromPdfRect(pages[pi], w.getRectangle()), name);
      ff.tooltip = tu; ff.required = f.isRequired(); ff.readOnly = f.isReadOnly(); ff.origin = name;
      return ff;
    };
    widgets.forEach((w) => {
      const ff = base(w);
      if (!ff) return;
      try {
        if (f instanceof PDFTextField) {
          ff.multiline = f.isMultiline(); ff.maxLength = f.getMaxLength() ?? 0;
          const a = f.getAlignment();
          ff.align = a === TextAlignment.Center ? 'center' : a === TextAlignment.Right ? 'right' : 'left';
          ff.fontSize = daFontSize(f); ff.defaultValue = f.getText() ?? '';
          if (type === 'date') {
            const m = /AFDate_(?:Format|Keystroke)Ex\(\s*["']([^"']+)["']/.exec(fieldJS(f, 'F') + fieldJS(f, 'K'));
            ff.dateFormat = m?.[1] ?? DATE_FORMATS[0];
          }
        } else if (f instanceof PDFCheckBox) {
          ff.exportValue = w.getOnValue()?.decodeText() ?? 'Yes'; ff.checked = f.isChecked();
        } else if (f instanceof PDFRadioGroup) {
          const on = w.getOnValue()?.decodeText() ?? '';
          // pdf-lib maps /Opt indices back to option text
          const opts = f.getOptions();
          const idx = Number(on);
          const kids = widgets.length;
          ff.exportValue = opts.length === kids && /^\d+$/.test(on) && opts[idx] != null ? opts[idx] : on;
          ff.checked = f.getSelected() === ff.exportValue;
        } else if (f instanceof PDFDropdown) {
          ff.options = f.getOptions(); ff.editable = f.isEditable(); ff.defaultValue = f.getSelected()[0] ?? ''; ff.fontSize = daFontSize(f);
        } else if (f instanceof PDFOptionList) {
          ff.options = f.getOptions(); ff.multiSelect = f.isMultiselect(); ff.defaultValue = f.getSelected().join('\n'); ff.fontSize = daFontSize(f);
        }
      } catch (e) { console.warn('form field read', name, e); }
      fields.push(ff);
    });
  }
  const originals = new Map<string, string>();
  const byName = new Map<string, FormField[]>();
  for (const f of fields) byName.set(f.name, [...(byName.get(f.name) ?? []), f]);
  byName.forEach((items, n) => originals.set(n, groupSignature(items)));

  // Background: same PDF with widget annotations removed (they're drawn by the designer instead).
  let background = bytes;
  if (fields.length || skipped) {
    const bg = await PDFDocument.load(bytes.slice(0), loadOpts);
    for (const p of bg.getPages()) {
      const annots = p.node.Annots();
      if (!annots) continue;
      for (let k = annots.size() - 1; k >= 0; k--) {
        const d = annots.lookup(k);
        if (d instanceof PDFDict && d.lookup(PDFName.of('Subtype')) === PDFName.of('Widget')) annots.remove(k);
      }
    }
    const acro = bg.catalog.lookup(PDFName.of('AcroForm'));
    if (acro instanceof PDFDict) bg.catalog.delete(PDFName.of('AcroForm'));
    const out = await bg.save({ updateFieldAppearances: false });
    background = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
  }
  return { fields, originals, background, skipped };
}

export interface SaveOptions { borders: boolean }

const ALIGN = { left: TextAlignment.Left, center: TextAlignment.Center, right: TextAlignment.Right };

function setTooltip(dict: PDFDict, tip: string) {
  if (tip) dict.set(PDFName.of('TU'), PDFHexString.fromText(tip));
  else dict.delete(PDFName.of('TU'));
}

/** Rename a checkbox widget's "Yes" appearance state to a custom export value. */
function renameOnState(w: PDFWidgetAnnotation, value: string) {
  if (!value || value === 'Yes') return;
  const ap = w.dict.lookup(PDFName.of('AP'));
  if (!(ap instanceof PDFDict)) return;
  for (const k of ['N', 'D']) {
    const d = ap.lookup(PDFName.of(k));
    if (!(d instanceof PDFDict)) continue;
    const yes = d.get(PDFName.of('Yes'));
    if (yes) { d.delete(PDFName.of('Yes')); d.set(PDFName.of(value), yes); }
  }
}

function dateJS(doc: PDFDocument, fmt: string) {
  const esc = fmt.replace(/["\\]/g, '');
  return doc.context.obj({
    F: { S: 'JavaScript', JS: PDFHexString.fromText(`AFDate_FormatEx("${esc}");`) },
    K: { S: 'JavaScript', JS: PDFHexString.fromText(`AFDate_KeystrokeEx("${esc}");`) },
  });
}

/** Plain style: no border or background unless asked, so the form's own lines/boxes show through. */
function styleWidgets(field: PDFField, borders: boolean) {
  for (const w of field.acroField.getWidgets()) {
    const mk = w.getOrCreateAppearanceCharacteristics();
    if (borders) {
      mk.setBorderColor([0.45, 0.5, 0.58]);
      w.getOrCreateBorderStyle().setWidth(0.75);
    } else {
      mk.dict.delete(PDFName.of('BC'));
      w.getOrCreateBorderStyle().setWidth(0);
    }
    mk.dict.delete(PDFName.of('BG'));
  }
}

function addSignature(doc: PDFDocument, page: PDFPage, name: string, r: { x: number; y: number; width: number; height: number }, f: FormField, borders: boolean) {
  const ctx = doc.context;
  const ap = ctx.formXObject([], { BBox: [0, 0, r.width, r.height], Resources: {} });
  const apRef = ctx.register(ap);
  let flags = 0;
  if (f.readOnly) flags |= 1;
  if (f.required) flags |= 2;
  const dict = ctx.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Sig', F: 4, P: page.ref,
    Rect: [r.x, r.y, r.x + r.width, r.y + r.height],
    AP: { N: apRef },
    MK: borders ? { BC: [0.45, 0.5, 0.58] } : {},
    BS: { W: borders ? 0.75 : 0 },
  }) as PDFDict;
  dict.set(PDFName.of('T'), PDFHexString.fromText(name.replace(/\./g, '_')));
  if (flags) dict.set(PDFName.of('Ff'), PDFNumber.of(flags));
  setTooltip(dict, f.tooltip);
  const ref = ctx.register(dict);
  page.node.addAnnot(ref);
  const form = doc.getForm();
  form.acroForm.addField(ref);
}

/** Write all fields into a copy of `srcBytes`. Fields that were loaded and not edited are left as they were. */
export async function saveForm(srcBytes: ArrayBuffer, fields: FormField[], originals: Map<string, string>, opts: SaveOptions): Promise<Uint8Array> {
  const doc = await PDFDocument.load(srcBytes.slice(0), loadOpts);
  const form = doc.getForm();
  const pages = doc.getPages();
  const helv: PDFFont = await doc.embedFont(StandardFonts.Helvetica);

  const groups = new Map<string, FormField[]>();
  for (const f of fields) groups.set(f.name, [...(groups.get(f.name) ?? []), f]);

  const keep = new Set<string>();
  groups.forEach((items, name) => {
    if (originals.get(name) === groupSignature(items) && items.every((x) => x.origin === name)) keep.add(name);
  });
  // Remove every original field that isn't kept verbatim (it is recreated below if still present).
  for (const name of originals.keys()) {
    if (keep.has(name)) continue;
    try {
      const fld = form.getFieldMaybe(name);
      if (fld) form.removeField(fld);
    } catch (e) { console.warn('remove field', name, e); }
  }

  const taken = new Set(form.getFields().map((f) => f.getName()));
  const created: PDFField[] = [];
  const turns: { w: PDFWidgetAnnotation; rect: { x: number; y: number; width: number; height: number }; rot: number }[] = [];
  groups.forEach((items, rawName) => {
    if (keep.has(rawName)) return;
    let name = rawName.trim().replace(/\.+$/, '') || 'Field';
    if (taken.has(name)) { let i = 2; while (taken.has(`${name} ${i}`)) i++; name = `${name} ${i}`; }
    taken.add(name);
    const f0 = items[0];
    const at = (f: FormField) => {
      const page = pages[f.page], rot = rotOf(page), abs = toPdfRect(page, f.rect);
      // On rotated pages the widget is first laid out upright (display width × height) and
      // turned afterwards (see `turns`): pdf-lib's own rotate option writes a BBox that
      // doesn't match the Rect, which viewers stretch.
      const r = rot ? { x: abs.x, y: abs.y, width: f.rect.w, height: f.rect.h } : abs;
      return { page, r, abs, rot };
    };
    /** Add one widget via `fn`, remembering rotated ones for the fix-up after appearance generation. */
    const put = (field: PDFField, f: FormField, fn: (page: PDFPage, r: { x: number; y: number; width: number; height: number }) => void) => {
      const { page, r, abs, rot } = at(f);
      fn(page, r);
      if (rot) { const ws = field.acroField.getWidgets(); turns.push({ w: ws[ws.length - 1], rect: abs, rot }); }
    };
    const look = (r: { x: number; y: number; width: number; height: number }) => ({ ...r, font: helv, textColor: rgb(0, 0, 0), backgroundColor: undefined, borderColor: undefined, borderWidth: 0 });
    const create = <T,>(fn: (n: string) => T): T => {
      try { return fn(name); } catch {
        name = name.replace(/\./g, '_');
        while (taken.has(name)) name += '_';
        taken.add(name);
        return fn(name);
      }
    };
    let field: PDFField | null = null;
    switch (f0.type) {
      case 'text': case 'date': {
        const tf = create((n) => form.createTextField(n));
        if (f0.multiline && f0.type === 'text') tf.enableMultiline();
        if (f0.maxLength > 0) tf.setMaxLength(f0.maxLength);
        tf.setAlignment(ALIGN[f0.align]);
        for (const f of items) put(tf, f, (page, r) => tf.addToPage(page, look(r)));
        tf.setFontSize(f0.fontSize > 0 ? f0.fontSize : 0);
        const dv = f0.maxLength > 0 ? f0.defaultValue.slice(0, f0.maxLength) : f0.defaultValue;
        if (dv) { tf.setText(dv); tf.acroField.dict.set(PDFName.of('DV'), PDFHexString.fromText(dv)); }
        if (f0.type === 'date') {
          tf.acroField.dict.set(PDFName.of('AA'), dateJS(doc, f0.dateFormat));
          if (!f0.tooltip) setTooltip(tf.acroField.dict, `Date (${f0.dateFormat})`);
        }
        field = tf;
        break;
      }
      case 'checkbox': {
        const cb = create((n) => form.createCheckBox(n));
        for (const f of items) put(cb, f, (page, r) => cb.addToPage(page, look(r)));
        cb.acroField.getWidgets().forEach((w) => renameOnState(w, f0.exportValue.trim() || 'Yes'));
        if (f0.checked) cb.check();
        field = cb;
        break;
      }
      case 'radio': {
        const rg = create((n) => form.createRadioGroup(n));
        const used = new Set<string>();
        let selected = '';
        for (const f of items) {
          let v = f.exportValue.trim() || 'Option';
          while (used.has(v)) v += '*';
          used.add(v);
          put(rg, f, (page, r) => rg.addOptionToPage(v, page, look(r)));
          if (f.checked && !selected) selected = v;
        }
        rg.enableOffToggling();
        if (selected) rg.select(selected);
        field = rg;
        break;
      }
      case 'dropdown': {
        const dd = create((n) => form.createDropdown(n));
        dd.setOptions(f0.options.filter(Boolean));
        if (f0.editable) dd.enableEditing();
        for (const f of items) put(dd, f, (page, r) => dd.addToPage(page, look(r)));
        dd.setFontSize(f0.fontSize > 0 ? f0.fontSize : 0);
        if (f0.defaultValue && (f0.editable || f0.options.includes(f0.defaultValue))) dd.select(f0.defaultValue);
        field = dd;
        break;
      }
      case 'list': {
        const ol = create((n) => form.createOptionList(n));
        ol.setOptions(f0.options.filter(Boolean));
        if (f0.multiSelect) ol.enableMultiselect();
        for (const f of items) put(ol, f, (page, r) => ol.addToPage(page, look(r)));
        ol.setFontSize(f0.fontSize > 0 ? f0.fontSize : 0);
        const sel = f0.defaultValue.split('\n').map((s) => s.trim()).filter((s) => f0.options.includes(s));
        if (sel.length) ol.select(f0.multiSelect ? sel : sel[0]);
        field = ol;
        break;
      }
      case 'signature':
        for (const f of items) { const { page, abs } = at(f); addSignature(doc, page, items.length > 1 ? `${name}_${items.indexOf(f) + 1}` : name, abs, f, opts.borders); }
        break;
    }
    if (field) {
      if (f0.required) field.enableRequired();
      if (f0.readOnly) field.enableReadOnly();
      if (f0.type !== 'date' || f0.tooltip) setTooltip(field.acroField.dict, f0.tooltip);
      styleWidgets(field, opts.borders);
      form.markFieldAsDirty(field.ref);     // regenerate appearances with the final style
      created.push(field);
    }
  });

  try {
    form.updateFieldAppearances(helv);
  } catch (e) {
    // e.g. characters Helvetica can't encode: let the viewer build the appearances instead
    console.warn('appearance generation failed', e);
    form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  }
  // Rotated pages: put the real Rect back and turn the upright appearance with /Matrix + /MK /R,
  // so text reads the right way up once the page is displayed rotated.
  const MATRIX = [[1, 0, 0, 1], [0, 1, -1, 0], [-1, 0, 0, -1], [0, -1, 1, 0]];
  for (const { w, rect, rot } of turns) {
    w.setRectangle(rect);
    w.getOrCreateAppearanceCharacteristics().setRotation(rot * 90);
    const ap = w.dict.lookup(PDFName.of('AP'));
    if (!(ap instanceof PDFDict)) continue;
    for (const key of ap.keys()) {
      const v = ap.lookup(key);
      const streams = v instanceof PDFDict ? v.keys().map((k) => v.lookup(k)) : [v];
      for (const st of streams) {
        const d = (st as { dict?: PDFDict } | undefined)?.dict;
        if (d instanceof PDFDict) d.set(PDFName.of('Matrix'), doc.context.obj([...MATRIX[rot], 0, 0]));
      }
    }
  }
  // Pages may need the AcroForm default resources referenced by DA strings.
  const acro = form.acroForm.dict;
  if (!(acro.lookup(PDFName.of('Fields')) instanceof PDFArray)) acro.set(PDFName.of('Fields'), doc.context.obj([]));
  return doc.save({ updateFieldAppearances: false });
}
