// Google sign-in (Google Identity Services, token model) and the few Drive v3 calls sync needs.
// Everything is kept in the user's own Drive, in the hidden per-app "appDataFolder": only Polar Puppy
// can see it, it doesn't clutter "My Drive", and no server of ours is involved.

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_KEY = 'pp-google-token';

export class AuthError extends Error {}

interface Token { access: string; exp: number }
let token: Token | null = (() => {
  try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY) ?? 'null') as Token | null; return t && t.exp > Date.now() + 60_000 ? t : null; } catch { return null; }
})();

export const hasToken = () => !!token && token.exp > Date.now() + 60_000;

// ---- Google Identity Services ----

interface TokenResponse { access_token?: string; expires_in?: number; error?: string; error_description?: string; scope?: string }
interface TokenClient { requestAccessToken(o?: { prompt?: string; hint?: string }): void }
interface Gis {
  accounts: { oauth2: {
    initTokenClient(o: { client_id: string; scope: string; callback: (r: TokenResponse) => void; error_callback?: (e: { type: string; message?: string }) => void }): TokenClient;
    revoke(token: string, done?: () => void): void;
    hasGrantedAllScopes(r: TokenResponse, ...scopes: string[]): boolean;
  } };
}
declare global { interface Window { google?: Gis } }

let gisLoad: Promise<Gis> | null = null;
function loadGis(): Promise<Gis> {
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google);
  gisLoad ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => (window.google?.accounts?.oauth2 ? resolve(window.google) : reject(new Error('Google sign-in did not load')));
    s.onerror = () => { gisLoad = null; reject(new Error('Could not reach Google sign-in. Are you offline, or is it blocked by an extension?')); };
    document.head.append(s);
  });
  return gisLoad;
}

/** Load the sign-in library early so the later click can open the popup immediately. */
export const preloadGis = () => { loadGis().catch(() => {}); };

/**
 * Ask Google for an access token. Must run inside a click (it may open a popup).
 * prompt '' = no account chooser if the user already agreed; 'consent' / 'select_account' to choose again.
 */
export async function signIn(clientId: string, prompt: '' | 'consent' | 'select_account' = '', hint?: string): Promise<void> {
  const gis = await loadGis();
  await new Promise<void>((resolve, reject) => {
    const client = gis.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r) => {
        if (r.error || !r.access_token) return reject(new AuthError(r.error_description || r.error || 'Sign-in failed'));
        if (!gis.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return reject(new AuthError('Please allow Polar Puppy to use its own app folder in your Google Drive.'));
        token = { access: r.access_token, exp: Date.now() + (r.expires_in ?? 3600) * 1000 };
        localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
        resolve();
      },
      error_callback: (e) => reject(new AuthError(e.type === 'popup_closed' ? 'Sign-in window was closed.' : e.type === 'popup_failed_to_open' ? 'The browser blocked the Google sign-in window. Allow pop-ups for this site and try again.' : e.message || e.type)),
    });
    client.requestAccessToken({ prompt, hint });
  });
}

export async function signOut() {
  const t = token?.access;
  token = null;
  localStorage.removeItem(TOKEN_KEY);
  if (t) { try { (await loadGis()).accounts.oauth2.revoke(t); } catch { /* offline: the token expires on its own within the hour */ } }
}

// ---- Drive REST ----

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  if (!hasToken()) throw new AuthError('Google sign-in expired');
  const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token!.access}` } });
  if (res.status === 401) { token = null; localStorage.removeItem(TOKEN_KEY); throw new AuthError('Google sign-in expired'); }
  if (!res.ok) {
    let msg = `${res.status}`;
    try { const j = await res.json(); msg = j?.error?.message ?? msg; } catch { /* not JSON */ }
    throw new Error(`Google Drive: ${msg}`);
  }
  return res;
}

export interface DriveFile { id: string; name: string; modifiedTime: string; size?: string }

export async function whoAmI(): Promise<{ name: string; email: string; photo?: string; usage?: number; limit?: number }> {
  const r = await (await call(`${API}/about?fields=user(displayName,emailAddress,photoLink),storageQuota(usage,limit)`)).json();
  return { name: r.user?.displayName ?? '', email: r.user?.emailAddress ?? '', photo: r.user?.photoLink, usage: Number(r.storageQuota?.usage) || undefined, limit: Number(r.storageQuota?.limit) || undefined };
}

/** All files in the app folder. */
export async function listFiles(): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let page = '';
  do {
    const q = new URLSearchParams({ spaces: 'appDataFolder', fields: 'nextPageToken,files(id,name,modifiedTime,size)', pageSize: '1000' });
    if (page) q.set('pageToken', page);
    const r = await (await call(`${API}/files?${q}`)).json();
    out.push(...r.files);
    page = r.nextPageToken ?? '';
  } while (page);
  return out;
}

export const download = async (id: string) => (await call(`${API}/files/${id}?alt=media`)).blob();
export const downloadJson = async <T>(id: string): Promise<T> => JSON.parse(await (await download(id)).text()) as T;

/** Create or replace a file in the app folder. Small files go in one request, big ones (PDFs) resumably. */
export async function upload(name: string, data: Blob, existingId?: string): Promise<DriveFile> {
  const meta = existingId ? {} : { name, parents: ['appDataFolder'] };
  const fields = 'id,name,modifiedTime,size';
  if (data.size < 4 * 1024 * 1024) {
    const body = new FormData();
    body.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
    body.append('file', data);
    const url = existingId ? `${UPLOAD}/files/${existingId}?uploadType=multipart&fields=${fields}` : `${UPLOAD}/files?uploadType=multipart&fields=${fields}`;
    return (await call(url, { method: existingId ? 'PATCH' : 'POST', body })).json();
  }
  const start = await call(existingId ? `${UPLOAD}/files/${existingId}?uploadType=resumable&fields=${fields}` : `${UPLOAD}/files?uploadType=resumable&fields=${fields}`, {
    method: existingId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': data.type || 'application/octet-stream', 'X-Upload-Content-Length': String(data.size) },
    body: JSON.stringify(meta),
  });
  const session = start.headers.get('Location');
  if (!session) throw new Error('Google Drive: upload could not start');
  return (await call(session, { method: 'PUT', body: data })).json();
}

export const remove = async (id: string) => { await call(`${API}/files/${id}`, { method: 'DELETE' }); };
