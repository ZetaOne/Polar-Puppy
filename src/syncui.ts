// Sync & backup UI: the card on the home screen, the Settings section and the backup dialogs.
import * as Sync from './sync';
import { BUILTIN_CLIENT_ID } from './sync';
import { clear, h, icon, modal, toast } from './ui';
import { relTime } from './model';
import { download } from './exporter';

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`);

/** Run a sign-in from a click, with friendly errors. */
async function doConnect(selectAccount = false) {
  if (!Sync.clientId()) { setupDialog(); return; }
  try {
    await Sync.connect(selectAccount);
    const st = Sync.getStatus();
    toast(st.status === 'idle' ? `Signed in as ${st.account?.email}. Your library is synced with Google Drive.` : st.message, st.status === 'idle' ? 'ok' : 'warn', 5000);
  } catch (e) { toast((e as Error).message, 'error', 7000); }
}

async function doReconnect() {
  try { await Sync.reconnect(); toast('Sync resumed.', 'ok'); } catch (e) { toast((e as Error).message, 'error', 6000); }
}

function statusLine(): HTMLElement {
  const st = Sync.getStatus();
  const when = st.lastSync ? `last synced ${relTime(st.lastSync)}` : 'not synced yet';
  const text = st.status === 'syncing' ? st.progress || 'Syncing…'
    : st.status === 'needs-auth' ? 'Paused — Google sign-in expired (it lasts an hour). Click Reconnect.'
      : st.status === 'offline' ? `${st.message} (${when})`
        : st.status === 'error' ? `Sync problem: ${st.message}`
          : `Up to date · ${when}`;
  return h('span', { class: `sync-line ${st.status}` }, text);
}

/** Card on the home screen. Re-renders itself when the sync status changes. */
export function syncCard(): HTMLElement {
  const card = h('div', { class: 'folder-card sync-card' });
  const draw = () => {
    const st = Sync.getStatus();
    clear(card);
    card.className = `folder-card sync-card ${st.enabled ? (st.status === 'idle' ? 'ok' : st.status === 'syncing' ? '' : 'warn') : ''}`;
    if (!st.enabled) {
      card.append(icon('cloud'), h('div', null,
        h('strong', null, 'Keep your library on all your devices'),
        h('p', null, 'Sign in with Google to sync the papers you read, where you stopped, highlights, notes and bookmarks. They are stored in a private app folder in your own Google Drive.')),
        h('button', { class: 'primary google-btn', onclick: () => doConnect() }, googleLogo(), 'Sign in with Google'),
        h('button', { class: 'ghost', onclick: () => backupDialog() }, icon('backup', 16), 'Backup'));
      return;
    }
    const busy = st.status === 'syncing';
    card.append(icon(st.status === 'idle' ? 'cloudOk' : st.status === 'syncing' ? 'cloud' : 'cloudAlert'), h('div', null,
      h('strong', null, `Synced with Google Drive${st.account?.email ? ` · ${st.account.email}` : ''}`),
      h('p', null, statusLine())),
      st.status === 'needs-auth' ? h('button', { class: 'primary', onclick: () => doReconnect() }, 'Reconnect')
        : h('button', { class: `ghost ${busy ? 'spinning' : ''}`, disabled: busy, title: 'Sync now', onclick: () => Sync.syncNow() }, icon('sync', 16), busy ? 'Syncing' : 'Sync now'),
      h('button', { class: 'ghost', onclick: () => backupDialog() }, icon('backup', 16), 'Backup'));
  };
  const off = Sync.onStatus(() => { if (!card.isConnected) { off(); return; } draw(); });
  draw();
  // relative time ("2 min ago") stays fresh
  const t = setInterval(() => { if (!card.isConnected) clearInterval(t); else if (Sync.getStatus().status === 'idle') draw(); }, 30_000);
  return card;
}

/** Section of the Settings dialog. */
export function syncSettings(): HTMLElement {
  const box = h('div', { class: 'set-sync' });
  const draw = () => {
    const st = Sync.getStatus();
    clear(box);
    if (!st.enabled) {
      box.append(
        h('p', null, 'Sign in with Google to keep your library — papers, reading position, highlights, notes, bookmarks and tags — in sync on every device where you sign in. Data is saved in a hidden Polar Puppy folder in your own Google Drive; no other server is involved.'),
        h('div', { class: 'row' },
          h('button', { class: 'primary google-btn', onclick: () => doConnect() }, googleLogo(), 'Sign in with Google'),
          h('button', { class: 'ghost', onclick: () => setupDialog() }, 'Google client ID…')));
    } else {
      const pdfs = h('input', { type: 'checkbox', checked: st.syncPdfs }) as HTMLInputElement;
      pdfs.addEventListener('change', () => Sync.setSyncPdfs(pdfs.checked));
      const usage = h('span', { class: 'muted small' });
      box.append(
        h('div', { class: 'acct' }, st.account?.photo ? h('img', { src: st.account.photo, alt: '', referrerpolicy: 'no-referrer' }) : icon('cloud', 28),
          h('div', null, h('strong', null, st.account?.name || 'Google account'), h('div', { class: 'muted' }, st.account?.email ?? '')),
          h('div', { class: 'grow' }),
          st.status === 'needs-auth' ? h('button', { class: 'primary', onclick: () => doReconnect() }, 'Reconnect')
            : h('button', { class: 'ghost', disabled: st.status === 'syncing', onclick: () => Sync.syncNow() }, icon('sync', 16), 'Sync now')),
        h('p', null, statusLine()),
        h('label', { class: 'field check' }, pdfs, h('span', null, 'Also sync the PDF files, so any device can open them straight away (uses your Drive storage)')),
        h('div', { class: 'row wrap' },
          h('button', { class: 'ghost', onclick: () => doConnect(true) }, 'Switch account'),
          h('button', { class: 'ghost', onclick: async () => { await Sync.disconnect(); toast('Signed out. Your library stays on this device and in Drive.', 'info', 5000); } }, icon('logout', 16), 'Sign out'),
          h('button', { class: 'ghost danger', onclick: async () => {
            if (!confirm('Delete everything Polar Puppy saved in your Google Drive? Your data on this device is kept, but other devices will no longer receive it.')) return;
            try { await Sync.deleteCloudData(); await Sync.disconnect(); toast('Polar Puppy data removed from Google Drive.', 'ok'); } catch (e) { toast((e as Error).message, 'error'); }
          } }, icon('trash', 16), 'Delete data from Drive')),
        usage);
      Sync.driveUsage().then((u) => { usage.textContent = `In Drive: ${u.files} files, ${fmtBytes(u.used)}${u.quotaLimit ? ` · account storage ${fmtBytes(u.quotaUsed ?? 0)} of ${fmtBytes(u.quotaLimit)}` : ''}`; }).catch(() => {});
    }
    box.append(h('h4', null, 'Backup file'),
      h('p', { class: 'muted small' }, 'A single file with your whole library (no account needed). Restoring merges it into this browser — nothing is overwritten.'),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: () => backupDialog() }, icon('backup', 16), 'Back up…'), h('button', { class: 'ghost', onclick: () => importBackupFlow() }, icon('restore', 16), 'Restore…')));
  };
  const off = Sync.onStatus(() => { if (!box.isConnected) { off(); return; } draw(); });
  draw();
  return box;
}

export function backupDialog() {
  const withPdfs = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const status = h('p', { class: 'muted small' });
  const go = h('button', { class: 'primary', type: 'button' }, icon('download', 16), 'Download backup') as HTMLButtonElement;
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const blob = await Sync.exportBackup(withPdfs.checked, (s) => (status.textContent = s));
      download(blob, `polar-puppy-backup-${new Date().toISOString().slice(0, 10)}.json`);
      status.textContent = `Saved (${fmtBytes(blob.size)}).`;
      setTimeout(() => dlg.close(), 900);
    } catch (e) { status.textContent = (e as Error).message; go.disabled = false; }
  });
  const dlg = modal('Back up your library', h('div', { class: 'tool-dlg' },
    h('p', null, 'Downloads one file with every paper in your library: reading position, time read, tags, highlights and all other annotations, bookmarks, notes, form values, saved signatures and your settings.'),
    h('label', { class: 'field check' }, withPdfs, h('span', null, 'Include the PDF files themselves (bigger file; only PDFs this browser can read without asking)')),
    h('p', { class: 'muted small' }, 'To restore, use Restore backup on any device — it merges with what is already there.'),
    status,
    h('div', { class: 'dlg-actions' }, h('button', { class: 'ghost', type: 'button', onclick: () => { dlg.close(); importBackupFlow(); } }, icon('restore', 16), 'Restore instead…'), go)));
}

export function importBackupFlow() {
  const input = h('input', { type: 'file', accept: '.json,application/json' }) as HTMLInputElement;
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    const t = toast('Restoring backup…', 'info', 60_000);
    try {
      const r = await Sync.importBackup(f);
      t?.remove?.();
      toast(`Restored: ${r.papers} paper${r.papers === 1 ? '' : 's'} in the backup, ${r.docs} with new notes or highlights${r.pdfs ? `, ${r.pdfs} PDF${r.pdfs === 1 ? '' : 's'}` : ''}.`, 'ok', 6000);
    } catch (e) { t?.remove?.(); toast((e as Error).message, 'error', 6000); }
  });
  input.click();
}

/** Explains the one-time Google Cloud setup and stores a client ID (when none is built in). */
export function setupDialog() {
  const inp = h('input', { value: Sync.config().clientId ?? '', placeholder: '1234567890-abc….apps.googleusercontent.com', spellcheck: false }) as HTMLInputElement;
  const origin = location.origin;
  const dlg = modal('Google sign-in setup', h('div', { class: 'tool-dlg setup' },
    BUILTIN_CLIENT_ID ? h('p', null, 'This copy of Polar Puppy already has a Google client ID. You only need your own to test a fork or a local copy.')
      : h('p', null, 'Google sign-in needs a free OAuth client ID for this website (one-time, about 5 minutes):'),
    h('ol', null,
      h('li', null, 'Open ', h('a', { href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com', target: '_blank', rel: 'noopener' }, 'Google Cloud Console → Google Drive API'), ', create a project and click Enable.'),
      h('li', null, h('a', { href: 'https://console.cloud.google.com/auth/overview', target: '_blank', rel: 'noopener' }, 'Google Auth Platform'), ': set up the consent screen (External, app name “Polar Puppy”), then under Data access add the scope ', h('code', null, '…/auth/drive.appdata'), '. While the app is in “Testing”, add your Google account under Audience → Test users.'),
      h('li', null, h('a', { href: 'https://console.cloud.google.com/auth/clients', target: '_blank', rel: 'noopener' }, 'Clients'), ' → Create client → Web application. Authorised JavaScript origin: ', h('code', null, origin), '.'),
      h('li', null, 'Paste the Client ID here:')),
    h('label', { class: 'field' }, h('span', null, 'Client ID'), inp),
    h('p', { class: 'muted small' }, 'A client ID is public (it is not a password). The only permission requested is Polar Puppy’s own hidden app folder in Drive — it cannot see your other files.'),
    h('div', { class: 'dlg-actions' },
      h('button', { class: 'ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'primary', type: 'button', onclick: async () => {
        const v = inp.value.trim();
        if (v && !/\.apps\.googleusercontent\.com$/.test(v)) { toast('That does not look like a Google client ID (…apps.googleusercontent.com).', 'warn'); return; }
        await Sync.setClientId(v);
        dlg.close();
        if (Sync.clientId()) doConnect();
      } }, 'Save & sign in'))));
}

function googleLogo(): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 48 48'); s.setAttribute('width', '18'); s.setAttribute('height', '18'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = '<path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/>';
  return s;
}



/** Small cloud button for the reader toolbar: shows sync state; click to sync now (or reconnect). */
export function syncIndicator(): HTMLElement | null {
  if (!Sync.getStatus().enabled) return null;
  const b = h('button', { class: 'icon-btn sync-ind', type: 'button' }) as HTMLButtonElement;
  const draw = () => {
    const st = Sync.getStatus();
    clear(b);
    b.className = `icon-btn sync-ind ${st.status}`;
    b.append(icon(st.status === 'idle' ? 'cloudOk' : st.status === 'syncing' ? 'sync' : st.status === 'off' ? 'cloudOff' : 'cloudAlert', 18));
    b.title = st.status === 'idle' ? `Synced with Google Drive (${st.lastSync ? relTime(st.lastSync) : 'just now'}) — click to sync now`
      : st.status === 'syncing' ? st.progress || 'Syncing…'
        : st.status === 'needs-auth' ? 'Sync paused: Google sign-in expired — click to reconnect'
          : st.message || 'Sync';
    b.setAttribute('aria-label', b.title);
  };
  b.addEventListener('click', () => { if (Sync.getStatus().status === 'needs-auth') doReconnect(); else Sync.syncNow(); });
  const off = Sync.onStatus(() => { if (!b.isConnected) { off(); return; } draw(); });
  draw();
  return b;
}
