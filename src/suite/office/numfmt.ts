// A compact Excel number-format renderer: General, fixed decimals, thousands separators, percent,
// scientific, currency/literal text, colour sections, and dates/times. Not covered: fractions (shown as
// decimals), conditions beyond sign, locale-specific built-ins (US forms are used).

export const BUILTIN_FORMATS: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '"$"#,##0_);("$"#,##0)', 6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)', 8: '"$"#,##0.00_);[Red]("$"#,##0.00)', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yyyy h:mm',
  37: '#,##0_);(#,##0)', 38: '#,##0_);[Red](#,##0)', 39: '#,##0.00_);(#,##0.00)', 40: '#,##0.00_);[Red](#,##0.00)',
  41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)', 42: '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)', 44: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const COLORS: Record<string, string> = { red: '#ff0000', blue: '#0000ff', green: '#008000', black: '#000000', white: '#ffffff', yellow: '#ffff00', magenta: '#ff00ff', cyan: '#00ffff' };

/** Split format sections on ';' outside quotes/brackets. */
function sections(code: string): string[] {
  const out: string[] = [];
  let cur = '', q = false, br = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '\\' && !q) { cur += c + (code[i + 1] ?? ''); i++; continue; }
    if (c === '"') q = !q;
    else if (!q && c === '[') br = true;
    else if (!q && c === ']') br = false;
    if (c === ';' && !q && !br) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Literal text pieces → string; placeholders left as-is. Handles "quoted", \x, _x (space), *x (fill: dropped). */
function literals(s: string): string {
  return s.replace(/"([^"]*)"|\\(.)|_(.)|\*(.)/g, (_, q, e, u) => (q !== undefined ? q : e !== undefined ? e : u !== undefined ? ' ' : ''));
}

function general(v: number): string {
  if (Number.isInteger(v) && Math.abs(v) < 1e11) return String(v);
  const a = Math.abs(v);
  if (a >= 1e11 || (a < 1e-9 && a !== 0)) return v.toExponential(5).replace(/\.?0+e/, 'e').replace('e', 'E').replace(/E([+-])(\d)$/, 'E$10$2');
  for (let p = 10; p > 0; p--) { const s = String(parseFloat(v.toPrecision(p))); if (s.length <= 11) return s; }
  return String(v);
}

/** Format an Excel serial date/time with a date code. */
function fmtDate(v: number, code: string, date1904: boolean): string {
  let serial = v + (date1904 ? 1462 : 0);
  if (!date1904 && serial < 60) serial += 1;   // Excel's fictitious 29 Feb 1900
  const ms = Math.round((serial - 25569) * 86400000);
  const d = new Date(ms);
  const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), wd = d.getUTCDay();
  const h = d.getUTCHours();
  const mi = d.getUTCMinutes(), s = d.getUTCSeconds(), frac = d.getUTCMilliseconds() / 1000;
  const ampm = /AM\/PM|A\/P/i.test(code);
  const tokens = code.match(/"[^"]*"|\\.|\[h+\]|\[m+\]|\[s+\]|yyyy|yy|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|AM\/PM|am\/pm|A\/P|a\/p|\.0+|./gi) ?? [];
  const out: string[] = [];
  let lastWasHour = false;
  tokens.forEach((t, i) => {
    const lo = t.toLowerCase();
    const nextIsSec = tokens.slice(i + 1).find((x) => /^[a-z[]/i.test(x))?.toLowerCase().startsWith('s');
    let r: string;
    if (t.startsWith('"')) r = t.slice(1, -1);
    else if (t.startsWith('\\')) r = t.slice(1);
    else if (lo.startsWith('[h')) r = String(Math.floor(v * 24));
    else if (lo.startsWith('[m')) r = String(Math.floor(v * 1440));
    else if (lo.startsWith('[s')) r = String(Math.floor(v * 86400));
    else if (lo === 'yyyy') r = String(Y);
    else if (lo === 'yy') r = String(Y % 100).padStart(2, '0');
    else if (lo === 'mmmmm') r = MONTHS[M][0];
    else if (lo === 'mmmm') r = MONTHS[M];
    else if (lo === 'mmm') r = MONTHS[M].slice(0, 3);
    else if (lo === 'mm' || lo === 'm') r = lastWasHour || nextIsSec ? (lo === 'mm' ? String(mi).padStart(2, '0') : String(mi)) : lo === 'mm' ? String(M + 1).padStart(2, '0') : String(M + 1);
    else if (lo === 'dddd') r = DAYS[wd];
    else if (lo === 'ddd') r = DAYS[wd].slice(0, 3);
    else if (lo === 'dd') r = String(D).padStart(2, '0');
    else if (lo === 'd') r = String(D);
    else if (lo === 'hh' || lo === 'h') { const hh = ampm ? ((h + 11) % 12) + 1 : h; r = lo === 'hh' ? String(hh).padStart(2, '0') : String(hh); }
    else if (lo === 'ss') r = String(s).padStart(2, '0');
    else if (lo === 's') r = String(s);
    else if (lo === 'am/pm') r = h < 12 ? 'AM' : 'PM';
    else if (lo === 'a/p') r = h < 12 ? 'A' : 'P';
    else if (lo.startsWith('.0')) r = frac.toFixed(lo.length - 1).slice(1);
    else r = t === '_' || t === '*' ? '' : t;
    if (/^(h|hh|\[h+\])$/.test(lo)) lastWasHour = true; else if (/[a-z]/i.test(lo) && !/^(mm?)$/.test(lo)) lastWasHour = false;
    out.push(r);
  });
  return out.join('');
}

/** Format a number with a numeric (non-date) section. */
function fmtNum(v: number, sec: string, neg: boolean): string {
  // Strip everything inside quotes from analysis while keeping it for output.
  const bare = sec.replace(/"[^"]*"|\\.|_.|\*./g, (m) => ' '.repeat(m.length));
  const pct = (bare.match(/%/g) ?? []).length;
  let x = Math.abs(v) * 100 ** pct;
  const sci = /E[+-]/i.exec(bare);
  const first = bare.search(/[0#?]/), lastM = bare.match(/[0#?](?!.*[0#?])/);
  if (first < 0 || !lastM) return literals(sec).replace(/@/g, '') || (neg ? '-' : '') + general(Math.abs(v));
  const last = bare.lastIndexOf(lastM[0]) + 1;
  // trailing commas right after the number scale by 1000
  let end = last;
  while (bare[end] === ',') { x /= 1000; end++; }
  const pre = literals(sec.slice(0, first)), post = literals(sec.slice(end));
  let body = bare.slice(first, last);
  let mant = body, expPart = '';
  if (sci) { const k = body.search(/E[+-]/i); mant = body.slice(0, k); expPart = body.slice(k); }
  const dot = mant.indexOf('.');
  const intP = dot < 0 ? mant : mant.slice(0, dot), decP = dot < 0 ? '' : mant.slice(dot + 1);
  const decimals = (decP.match(/[0#?]/g) ?? []).length, minDec = (decP.match(/0/g) ?? []).length;
  const minInt = (intP.match(/0/g) ?? []).length, group = /[0#?],[0#?]/.test(intP);
  let exp = 0;
  if (sci) {
    const ig = Math.max(1, (intP.match(/[0#?]/g) ?? []).length);
    if (x !== 0) { exp = Math.floor(Math.log10(x)); if (ig > 1) exp = Math.floor(exp / ig) * ig; x /= 10 ** exp; }
  }
  let s = x.toFixed(decimals);
  if (+s === 0 && x !== 0 && !sci) s = (0).toFixed(decimals);
  let [ip, dp = ''] = s.split('.');
  while (dp.length > minDec && dp.endsWith('0')) dp = dp.slice(0, -1);
  if (ip === '0' && minInt === 0) ip = '';
  ip = ip.padStart(minInt, '0');
  if (group) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  body = ip + (decimals && (dp || decP.includes('0')) ? '.' + dp : dp ? '.' + dp : decP && /\.$/.test(mant) ? '.' : '');
  if (sci) body += 'E' + (exp < 0 ? '-' : /E\+/i.test(expPart) ? '+' : '') + String(Math.abs(exp)).padStart((expPart.match(/0/g) ?? []).length, '0');
  return (neg ? '-' : '') + pre + body + post;
}

/** Render a cell value. Returns the text and an optional colour from a [Color] section. */
export function formatValue(v: number | string | boolean, code: string, date1904 = false): { text: string; color?: string } {
  if (typeof v === 'boolean') return { text: v ? 'TRUE' : 'FALSE' };
  const secs = sections(code || 'General');
  if (typeof v === 'string') {
    const t = secs[3] ?? (secs.length === 1 && secs[0].includes('@') ? secs[0] : null);
    return { text: t ? literals(t.replace(/\[[^\]]*\]/g, '')).replace(/@/g, v) : v };
  }
  let sec = secs[0], neg = v < 0;
  if (v < 0 && secs[1] !== undefined) { sec = secs[1]; neg = false; }
  else if (v === 0 && secs[2] !== undefined) sec = secs[2];
  let color: string | undefined;
  sec = sec.replace(/\[([^\]]*)\]/g, (m, inner: string) => {
    const lo = inner.toLowerCase();
    if (COLORS[lo]) { color = COLORS[lo]; return ''; }
    if (inner.startsWith('$')) { const sym = inner.slice(1).split('-')[0]; return sym ? `"${sym}"` : ''; }
    if (/^(h+|m+|s+)$/i.test(inner)) return m;
    return '';   // conditions, locales, colour indexes
  });
  if (/^\s*general\s*$/i.test(sec) || !sec.trim()) return { text: (neg ? '-' : '') + general(Math.abs(v)), color };
  const bare = sec.replace(/"[^"]*"|\\./g, '');
  if (/[ymdhs]/i.test(bare.replace(/General/i, '')) && !/[0#?]/.test(bare.replace(/\.0+/, ''))) return { text: fmtDate(v, sec, date1904), color };
  if (/^general/i.test(sec.trim())) return { text: (neg ? '-' : '') + general(Math.abs(v)) + literals(sec.trim().slice(7)), color };
  return { text: fmtNum(v, sec, neg), color };
}

/** True when a format code is a date/time format (used to pick default alignment). */
export const isDateFormat = (code: string) => { const b = sections(code)[0].replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''); return /[ymdhs]/i.test(b.replace(/General/i, '')) && !/[0#?]/.test(b.replace(/\.0+/, '')); };
