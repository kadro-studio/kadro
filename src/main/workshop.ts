// Client of the community workshop (WordPress site with the kadro-workshop
// plugin). Requests run here rather than in the page: the account's
// application password is stored encrypted by the OS (safeStorage) and never
// returned to the renderer.
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkshopAccount, WorkshopPublish, WorkshopQuery, WorkshopReview } from '../shared/api';
import { SITE_URL, WORKSHOP_URL } from '../shared/brand';

const MAX_DOWNLOAD = 64 * 1024 * 1024;
const UA = `${app.getName()}/${app.getVersion()} (+${WORKSHOP_URL})`;

/**
 * The website publishes the workshop's address and whether it is open
 * (website/workshop.json), so the server can open or move without a new app
 * release. Offline, the built-in address is used.
 */
interface RemoteConfig {
  url: string;
  open: boolean;
}
let remote: RemoteConfig | null = null;
let remoteAt = 0;
const REMOTE_TTL = 30 * 60_000;

async function loadRemote(): Promise<void> {
  if (process.env.KADRO_WORKSHOP_URL || (remote && Date.now() - remoteAt < REMOTE_TTL)) return;
  try {
    const r = await fetch(`${SITE_URL}workshop.json`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return;
    const j = (await r.json()) as Partial<RemoteConfig>;
    const url = (typeof j.url === 'string' ? j.url : WORKSHOP_URL).replace(/\/+$/, '');
    if (new URL(url).protocol !== 'https:') return;
    remote = { url, open: j.open !== false };
    remoteAt = Date.now();
  } catch {
    // offline or not published yet
  }
}

/** Thrown while the website says the workshop is not open yet. */
const CLOSED = 'WORKSHOP_CLOSED';

async function ready(): Promise<void> {
  await loadRemote();
  if (remote && !remote.open) throw new Error(CLOSED);
}

/** Site root; tests point it at a local WordPress through KADRO_WORKSHOP_URL. */
export function workshopSite(): string {
  return (process.env.KADRO_WORKSHOP_URL || remote?.url || WORKSHOP_URL).replace(/\/+$/, '');
}

function apiBase(): string {
  return `${workshopSite()}/wp-json/kadro/v1`;
}

/** Only https, or plain http to this computer (local test sites). */
function checkUrl(url: string): URL {
  const u = new URL(url);
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('Insecure workshop address');
  return u;
}

// ---------------------------------------------------------------------------
// Account (application password), encrypted at rest

interface StoredAuth {
  site: string;
  user: string;
  /** base64 of safeStorage-encrypted password, or plain when encryption is unavailable. */
  secret: string;
  encrypted: boolean;
}

const authFile = () => path.join(app.getPath('userData'), 'workshop-account.json');

function readAuth(): { site: string; user: string; password: string } | null {
  try {
    const s = JSON.parse(fs.readFileSync(authFile(), 'utf8')) as StoredAuth;
    if (s.site !== workshopSite()) return null;
    const password = s.encrypted ? safeStorage.decryptString(Buffer.from(s.secret, 'base64')) : s.secret;
    return { site: s.site, user: s.user, password };
  } catch {
    return null;
  }
}

export function saveAuth(user: string, password: string): void {
  const encrypted = safeStorage.isEncryptionAvailable();
  const secret = encrypted ? safeStorage.encryptString(password).toString('base64') : password;
  const data: StoredAuth = { site: workshopSite(), user, secret, encrypted };
  fs.writeFileSync(authFile(), JSON.stringify(data), { mode: 0o600 });
}

export function clearAuth(): void {
  fs.rmSync(authFile(), { force: true });
}

function authHeader(): Record<string, string> {
  const a = readAuth();
  return a ? { Authorization: `Basic ${Buffer.from(`${a.user}:${a.password}`).toString('base64')}` } : {};
}

/**
 * WordPress page that creates an application password and sends it back to
 * kadro://auth. The workshop plugin (1.2+) turns it into its own sign-in and
 * one-click "Connect Kadro" pages in the given language.
 */
export async function authorizeUrl(lang: string): Promise<string> {
  await ready();
  const u = new URL(`${workshopSite()}/wp-admin/authorize-application.php`);
  u.searchParams.set('app_name', 'Kadro');
  u.searchParams.set('app_id', '6b1d6f0e-3d4c-4f6a-9a5e-4b2f9c1d7e21');
  u.searchParams.set('success_url', 'kadro://auth');
  u.searchParams.set('lang', pageLang(lang));
  return u.toString();
}

function pageLang(lang: string): string {
  return ['uk', 'ru', 'en'].includes(lang) ? lang : 'en';
}

/** The workshop's sign-up page; after it the browser goes on to approving Kadro. */
export async function joinUrl(lang: string): Promise<string> {
  await ready();
  const u = new URL(`${workshopSite()}/`);
  u.searchParams.set('kadro', 'join');
  u.searchParams.set('from', 'app');
  u.searchParams.set('lang', pageLang(lang));
  return u.toString();
}

/** Handles kadro://auth?site_url=…&user_login=…&password=… from the browser. */
export function acceptAuthRedirect(url: string): boolean {
  const u = new URL(url);
  const user = u.searchParams.get('user_login');
  const password = u.searchParams.get('password');
  const site = (u.searchParams.get('site_url') ?? '').replace(/\/+$/, '');
  if (!user || !password) return false;
  // Only credentials issued by our workshop are kept.
  if (site && site !== workshopSite()) return false;
  saveAuth(user, password);
  return true;
}

// ---------------------------------------------------------------------------
// Requests

/** Plugin codes passed on as WORKSHOP_<CODE>: errText in the renderer has words for each. */
const KNOWN_CODES = ['kw_empty', 'kw_too_long', 'kw_links', 'kw_rate', 'kw_off', 'kw_own', 'kw_reason', 'kw_not_found', 'kw_forbidden', 'kw_store'];

/**
 * Any 401: the site does not take the stored login (the plugin's kw_auth, or
 * WordPress refusing the application password, whatever the code and the
 * site's language). The renderer asks the user to sign in again.
 */
const SIGNED_OUT = 'WORKSHOP_SIGNED_OUT';

/**
 * A plain Error that also carries the HTTP status, read by account() here. IPC
 * passes on only String(err), so the renderer still gets "Error: <message>".
 */
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });

/** A reply's JSON (null for an empty body), or undefined when it is not JSON (e.g. a hosting error page). */
function json(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return undefined;
  }
}

/**
 * The error for a reply that failed (an error status, or a page that is not the workshop's JSON).
 * Refusals the renderer has words for become their tokens. Any other failure is told by its status as
 * WORKSHOP_HTTP_<status> (fix round 2e, AP-ui#3: these reached the user in English, as "Not signed in",
 * "Workshop is not available", "HTTP 503" or the server's own message): the renderer words it by kind
 * in the user's language (403: not signed in, or no rights for a login the site takes; 404: not
 * available; the rest: the server failed, with the status). What the site said follows after ": ",
 * only for the renderer's console.warn. A refusal the plugin words itself (a 4xx other than 403 and
 * 404 with a message: a check of a published file, the daily limit) still passes its message on.
 */
function replyError(status: number, data: unknown, text: string): Error {
  const msg = (data as { message?: unknown } | null)?.message;
  // The renderer explains these in the user's language (and offers to resend the letter).
  const code = (data as { code?: string } | null)?.code;
  const fail = (m: string) => httpError(m, status);
  if (code === 'kw_unconfirmed') return fail('WORKSHOP_UNCONFIRMED');
  if (code === 'kw_resend_limit') return fail('WORKSHOP_RESEND_LIMIT');
  if (code === 'kw_mail_failed') return fail('WORKSHOP_MAIL_FAILED');
  // Refusals the renderer has words for, from any route.
  if (code && KNOWN_CODES.includes(code)) return fail(`WORKSHOP_${code.slice(3).toUpperCase()}`);
  if (status === 401) return fail(SIGNED_OUT);
  const said = typeof msg === 'string' ? msg.replace(/<[^>]+>/g, '') : '';
  if (said && status !== 403 && status !== 404 && status < 500) return fail(said);
  // A page that is not JSON: its title, or a few of its words.
  const page = data === undefined ? (/<title[^>]*>([^<]*)/i.exec(text)?.[1] ?? text.replace(/<[^>]*>/g, ' ')) : '';
  const detail = (said || page).replace(/\s+/g, ' ').trim().slice(0, 200);
  return fail(`WORKSHOP_HTTP_${status}${detail ? `: ${detail}` : ''}`);
}

async function call<T>(method: string, route: string, body?: FormData, auth = false): Promise<T> {
  await ready();
  const url = checkUrl(`${apiBase()}${route}`);
  const r = await fetch(url, {
    method,
    body,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(auth ? authHeader() : {}) },
    signal: AbortSignal.timeout(60000),
  });
  const text = await r.text();
  const data = json(text);
  if (!r.ok) throw replyError(r.status, data, text);
  // A page instead of the workshop's answer, though its status says it went well (a parked or suspended
  // site, a "coming soon" page): the request did not reach the workshop. It fails as such a page does with
  // an error status (WORKSHOP_HTTP_<status>); it used to come back as null, so the caller reported
  // success or broke on it (review of fix round 2e). An empty body (204) is still a success.
  if (data === undefined) throw replyError(r.status, data, text);
  return data as T;
}

export function listItems(q: WorkshopQuery): Promise<unknown> {
  const p = new URLSearchParams();
  if (q.kind) p.set('kind', q.kind);
  if (q.search) p.set('search', q.search);
  if (q.sort) p.set('sort', q.sort);
  if (q.mine) p.set('mine', '1');
  if (q.review) p.set('review', q.review);
  p.set('page', String(q.page ?? 1));
  p.set('per_page', String(q.perPage ?? 24));
  // Signed in, the list says which items the user already liked.
  return call('GET', `/items?${p}`, undefined, true);
}

export function getItem(id: number): Promise<unknown> {
  return call('GET', `/items/${Number(id)}`, undefined, true);
}

export function likeItem(id: number): Promise<unknown> {
  return call('POST', `/items/${Number(id)}/like`, undefined, true);
}

/** Moderators: approve, reject with a reason, or dismiss reports. */
export function reviewItem(id: number, action: WorkshopReview, reason = ''): Promise<unknown> {
  const form = new FormData();
  form.set('action', action);
  form.set('reason', reason);
  return call('POST', `/items/${Number(id)}/review`, form, true);
}

export function reportItem(id: number, reason: string): Promise<unknown> {
  const form = new FormData();
  form.set('reason', reason);
  return call('POST', `/items/${Number(id)}/report`, form, true);
}

/** Comments under a published work, newest first (signed in, the list marks the user's own). */
export function listComments(id: number, page: number): Promise<unknown> {
  return call('GET', `/items/${Number(id)}/comments?page=${Math.max(1, Number(page) || 1)}&per_page=20&order=desc`, undefined, true);
}

export function addComment(id: number, content: string): Promise<unknown> {
  const form = new FormData();
  form.set('content', content);
  return call('POST', `/items/${Number(id)}/comments`, form, true);
}

export function deleteComment(commentId: number): Promise<unknown> {
  return call('DELETE', `/comments/${Number(commentId)}`, undefined, true);
}

export function reportComment(commentId: number, reason: string): Promise<unknown> {
  const form = new FormData();
  form.set('reason', reason);
  return call('POST', `/comments/${Number(commentId)}/report`, form, true);
}

export function resendConfirm(): Promise<unknown> {
  return call('POST', '/me/confirm', undefined, true);
}

export function deleteItem(id: number): Promise<unknown> {
  return call('DELETE', `/items/${Number(id)}`, undefined, true);
}

/** Downloads an item's file (counted by the site) as bytes. */
export async function downloadItem(id: number): Promise<Uint8Array> {
  await ready();
  const url = checkUrl(`${apiBase()}/items/${Number(id)}/file`);
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) {
    // As for the other requests (AP-ui#3; was "HTTP <status>"): a work that is gone says so (kw_not_found).
    const text = await r.text().catch(() => '');
    throw replyError(r.status, json(text), text);
  }
  // The site sends a work's file as application/octet-stream: a web page here is the hosting's, not the
  // file (as for call() above; it used to be installed as the work and fail in English).
  if (/^text\/html/i.test(r.headers.get('content-type') ?? '')) {
    const text = await r.text().catch(() => '');
    throw replyError(r.status, undefined, text);
  }
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX_DOWNLOAD) throw new Error('File is too large');
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.byteLength > MAX_DOWNLOAD) throw new Error('File is too large');
  return buf;
}

export async function publishItem(p: WorkshopPublish): Promise<unknown> {
  const form = new FormData();
  form.set('kind', p.kind);
  form.set('title', p.title);
  form.set('description', p.description);
  form.set('version', p.version);
  form.set('license', p.license);
  form.set('tags', p.tags.join(','));
  // IPC delivers Uint8Arrays; copy into plain ArrayBuffers for Blob.
  form.set('file', new Blob([Uint8Array.from(p.file).buffer]), p.fileName);
  if (p.preview) form.set('preview', new Blob([Uint8Array.from(p.preview).buffer], { type: 'image/jpeg' }), 'preview.jpg');
  if (p.updateId) form.set('update', String(p.updateId));
  return call('POST', '/items', form, true);
}

export async function account(): Promise<WorkshopAccount | null> {
  const a = readAuth();
  if (!a) return null;
  try {
    return await call<WorkshopAccount>('GET', '/me', undefined, true);
  } catch (e) {
    // The site answered and does not let this login in: any 401 (whatever the
    // code and the site's language), or a 403 as before.
    const status = (e as { status?: number } | null)?.status;
    if (status === 401 || status === 403) return { name: a.user, login: a.user, valid: false };
    // No answer, a timeout, 404, 429, 5xx, a workshop that is not open or an
    // insecure address: the stored login is kept.
    return { name: a.user, login: a.user, valid: true, offline: true };
  }
}
