// Community workshop: browsing, installing, liking and publishing.
import { create } from 'zustand';
import type { WorkshopAccount, WorkshopComment, WorkshopItem, WorkshopKind, WorkshopQuery, WorkshopReview } from '../../shared/api';
import { api } from '../api';
import { t, useLang } from '../i18n';
import { askText, confirmAction } from './prompt';
import { installDownloaded, installLocalItems, localExists, packSource, type LocalSource } from '../workshop/items';
import { toast } from './editor';
import { reloadLuts } from './luts';
import { reloadTemplates } from './templates';

export type KindFilter = WorkshopKind | 'all';
export type Sort = NonNullable<WorkshopQuery['sort']>;

interface Installed {
  kind: WorkshopKind;
  version: string;
  ref: string;
}

interface WorkshopState {
  account: WorkshopAccount | null;
  kind: KindFilter;
  sort: Sort;
  search: string;
  mine: boolean;
  /** Moderators: the review queue or reported items instead of the catalogue. */
  review: WorkshopQuery['review'] | null;
  items: WorkshopItem[];
  page: number;
  pages: number;
  loading: boolean;
  error: string | null;
  /** Item shown in the details view. */
  open: WorkshopItem | null;
  /** Items being downloaded right now. */
  busy: Record<number, boolean>;
  installed: Record<string, Installed>;
  /** Comments of the work shown in the details view. */
  comments: CommentsState | null;
}

export interface CommentsState {
  itemId: number;
  list: WorkshopComment[];
  page: number;
  pages: number;
  /** Comments everyone sees. */
  count: number;
  /** False while the workshop has comments switched off. */
  open: boolean;
  loading: boolean;
  sending: boolean;
  /** Why the last load failed, as the main process said it (worded by workshopErrText when shown, AP-ui#1). */
  error: string | null;
  /**
   * With `error`: the load that failed asked for a later page («Показати ще»), so the comments loaded
   * before stay and a retry asks for that page again. Otherwise the first page failed (or a reload of it).
   */
  moreFailed?: boolean;
  /**
   * With `error`: a reload of the first page failed while comments loaded before were shown (the work
   * opened again, signing in): they stay, and the error says they could not be refreshed (AP-ui#2).
   */
  refreshFailed?: boolean;
}

const INSTALLED_KEY = 'vr.workshop.installed';

function loadInstalled(): Record<string, Installed> {
  try {
    return JSON.parse(localStorage.getItem(INSTALLED_KEY) ?? '{}') as Record<string, Installed>;
  } catch {
    return {};
  }
}

export const useWorkshop = create<WorkshopState>(() => ({
  account: null,
  kind: 'all',
  sort: 'popular',
  search: '',
  mine: false,
  review: null,
  items: [],
  page: 1,
  pages: 1,
  loading: false,
  error: null,
  open: null,
  busy: {},
  installed: loadInstalled(),
  comments: null,
}));

useWorkshop.subscribe((s, prev) => {
  if (s.installed === prev.installed) return;
  try {
    localStorage.setItem(INSTALLED_KEY, JSON.stringify(s.installed));
  } catch {
    // storage unavailable
  }
});

/** The main process reports this while the website says the workshop has not opened yet. */
export const WORKSHOP_CLOSED = 'WORKSHOP_CLOSED';

const rawErr = (e: unknown) => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e));
/** What was being done, where the same refusal needs other words. */
type Doing = 'comment' | 'reportComment' | 'reportWork';
/** Words for a refusal the app knows (a token of the main process: the plugin's codes, a closed workshop, a refused login), or null. */
function knownText(raw: string, doing?: Doing): string | null {
  if (raw === WORKSHOP_CLOSED) return t('ws.closedShort');
  if (raw === 'WORKSHOP_UNCONFIRMED') return t(doing === 'comment' ? 'ws.c.confirm' : doing ? 'ws.confirmToReport' : 'ws.unconfirmed');
  if (raw === 'WORKSHOP_RESEND_LIMIT') return t('ws.resendLimit');
  if (raw === 'WORKSHOP_MAIL_FAILED') return t('ws.mailFailed');
  if (raw === 'WORKSHOP_EMPTY') return t('ws.c.empty');
  if (raw === 'WORKSHOP_TOO_LONG') return t('ws.c.tooLong');
  if (raw === 'WORKSHOP_LINKS') return t('ws.c.links');
  if (raw === 'WORKSHOP_RATE') return t('ws.c.rate');
  if (raw === 'WORKSHOP_OFF') return t('ws.c.off');
  if (raw === 'WORKSHOP_OWN') return t(doing === 'reportWork' ? 'ws.ownWork' : 'ws.c.own');
  if (raw === 'WORKSHOP_REASON') return t('ws.c.reason');
  if (raw === 'WORKSHOP_NOT_FOUND') return t('ws.notFound');
  if (raw === 'WORKSHOP_FORBIDDEN') return t('ws.forbidden');
  if (raw === 'WORKSHOP_STORE') return t('ws.storeFailed');
  // The site no longer takes the saved login (revoked, or the account is gone): "sign in again"
  // (noteErr asks for the account once). With no login saved (the user signed out) there is nothing
  // to sign in again to: just "sign in first".
  if (raw === 'WORKSHOP_SIGNED_OUT') return t(useWorkshop.getState().account ? 'ws.signInAgain' : 'ws.signInFirst');
  return null;
}

/**
 * A workshop error in the interface language. `raw` is what the main process said (rawErr): a token
 * of a refusal the app knows, WORKSHOP_HTTP_<status> for a failure told by its status, a lost
 * connection, or any other text, shown as it is. Without side effects, so a view words a kept error
 * each time it draws it, in the language (and for the account) of that moment (fix round 2e, AP-ui#1).
 */
export function workshopErrText(raw: string, doing?: Doing): string {
  const known = knownText(raw, doing);
  if (known !== null) return known;
  // AP-ui#3: by kind, in the interface language (was the site's English, or "HTTP <status>").
  const http = /^WORKSHOP_HTTP_(\d{3})/.exec(raw);
  if (http) {
    const status = Number(http[1]);
    // A 403 to a login the site takes is not "sign in": WordPress refuses a guest with 401 (WORKSHOP_SIGNED_OUT),
    // so it is a signed-in user without the rights (a moderator's taken away) or the hosting's filter: "no
    // rights", as for kw_forbidden (review of 2e). Without such a login: "sign in" (AP-ui#3).
    if (status === 403) return t(canAct() ? 'ws.forbidden' : 'ws.httpSignIn');
    return status === 404 ? t('ws.httpMissing') : t('ws.httpServer', { status });
  }
  // No network, the server cannot be found, or the connection broke: say so plainly.
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|getaddrinfo|aborted due to timeout|^(TypeError: )?terminated$/i.test(raw)) return t('ws.noConnection');
  return raw;
}

/**
 * Once, when a workshop request fails: a login that looked valid and was refused makes the app ask
 * for the account (the panel then turns to "sign in again"), and an error with no words of the app
 * for it goes to the console as the site or the network put it (AP-ui#3). Gives the raw text, which
 * workshopErrText words.
 */
function noteErr(e: unknown): string {
  const raw = rawErr(e);
  if (raw === 'WORKSHOP_SIGNED_OUT') {
    if (useWorkshop.getState().account?.valid) void refreshAccount();
  } else if (knownText(raw) === null) console.warn(`Kadro: workshop error: ${raw}`);
  return raw;
}

/** A failed request's error in words, for a toast shown at once. */
const errText = (e: unknown, doing?: Doing) => workshopErrText(noteErr(e), doing);

let requestSeq = 0;

/** Loads the first page for the current filters, or appends the next one. */
export async function loadItems(more = false): Promise<void> {
  const s = useWorkshop.getState();
  const page = more ? s.page + 1 : 1;
  const seq = ++requestSeq;
  useWorkshop.setState({ loading: true, error: null, ...(more ? {} : { items: [] }) });
  try {
    const r = await api.workshopList({
      kind: s.kind === 'all' ? undefined : s.kind,
      sort: s.sort,
      search: s.search.trim() || undefined,
      mine: s.mine,
      review: s.review ?? undefined,
      page,
      perPage: 24,
    });
    if (seq !== requestSeq) return;
    useWorkshop.setState((x) => ({ items: more ? [...x.items, ...r.items] : r.items, page, pages: r.pages, loading: false }));
  } catch (e) {
    if (seq !== requestSeq) return;
    // Kept as the main process said it; the panel words it when it draws it (AP-ui#1).
    useWorkshop.setState({ loading: false, error: noteErr(e) });
  }
}

export function setFilter(patch: Partial<Pick<WorkshopState, 'kind' | 'sort' | 'search' | 'mine' | 'review'>>): void {
  // My items and the moderators' queues are separate views.
  const extra = patch.review ? { mine: false } : patch.mine ? { review: null } : {};
  useWorkshop.setState({ ...patch, ...extra, open: null });
  void loadItems();
}

/** Counts account requests: only the answer to the latest one is shown (see refreshAccount). */
let accountSeq = 0;

/**
 * Asks the site for the account and shows it. The latest request wins: an answer that comes
 * back after a newer request, or after signing out, is dropped, so a slow answer for an old
 * login cannot bring it back. Returns what this request fetched (a caller judging its own
 * sign-in reads this, not the store).
 */
export async function refreshAccount(): Promise<WorkshopAccount | null> {
  const seq = ++accountSeq;
  const a = await api.workshopAccount().catch(() => null);
  if (seq === accountSeq) applyAccount(a);
  return a;
}

/**
 * False until an account is known. Before the first answer "no account" means "not asked yet",
 * not a guest: what was loaded meanwhile already used the saved login.
 */
let accountKnown = false;

/** The same login (as the site spells it, or as it was typed: the site does not mind the case). */
const sameLogin = (x: WorkshopAccount, y: WorkshopAccount) => x.login.toLowerCase() === y.login.toLowerCase();

/**
 * Shows a fetched account.
 * - "Offline" (the site did not answer) says nothing new about a login the site took: what it said
 *   last (the name, the e-mail check, a moderator's rights and numbers) stays, marked offline.
 * - A view that needs what the account no longer has goes back to the catalogue: the moderators'
 *   queues need a moderator (their chips show only then), and "My items" a saved login (its box
 *   shows only then).
 * - Signed in as someone new (after no login, a refused one or another login): the list and the
 *   open work were loaded for whoever was there before (whose works, which are liked), so they are
 *   loaded again.
 */
function applyAccount(fetched: WorkshopAccount | null): void {
  const s = useWorkshop.getState();
  const was = s.account;
  const a = fetched?.offline && was && was.valid !== false && sameLogin(was, fetched) ? { ...was, offline: true } : fetched;
  const leave = { ...(s.review && !a?.moderator ? { review: null } : {}), ...(s.mine && !a ? { mine: false } : {}) };
  const newcomer = accountKnown && !!a && a.valid !== false && (!was || was.valid === false || !sameLogin(was, a));
  accountKnown = true;
  useWorkshop.setState({ account: a, ...leave });
  const listLoaded = s.items.length > 0 || s.loading || s.mine || !!s.review || !!s.error;
  if (Object.keys(leave).length > 0 || (newcomer && listLoaded)) void loadItems();
  if (newcomer && s.open) void reloadOpen(s.open.id);
}

let openSeq = 0;

/** Fetches the open work again for the account now signed in; if that fails it stays as shown. */
async function reloadOpen(id: number): Promise<void> {
  const seq = ++openSeq;
  try {
    const item = await api.workshopItem(id);
    // Not if the user closed it or opened another meanwhile.
    if (seq === openSeq && useWorkshop.getState().open?.id === id) useWorkshop.setState({ open: item });
  } catch {
    // Opening it again asks once more.
  }
}

/** Signed in with a login the workshop takes: a refused one can browse, but not like or report. */
function canAct(): boolean {
  const a = useWorkshop.getState().account;
  return !!a && a.valid !== false;
}

/**
 * Why the user cannot report yet, or null. Said before the reason is asked for: the site would
 * refuse the report and the typed reason would be lost. The site lets moderators report without
 * the e-mail check.
 */
function reportBlocked(): string | null {
  const a = useWorkshop.getState().account;
  if (!canAct()) return t('ws.signInToReport');
  if (a?.confirmed === false && !a.moderator) return t('ws.confirmToReport');
  return null;
}

export function signOut(): void {
  // An account request still on its way must not bring the login back, and the open work fetched
  // again for that login must not bring back its likes.
  accountSeq++;
  openSeq++;
  accountKnown = true;
  api.workshopSignOut();
  const s = useWorkshop.getState();
  // A guest has liked nothing; the open work's own-work actions go with the account (ItemDetails).
  useWorkshop.setState({ account: null, mine: false, review: null, open: s.open && { ...s.open, liked: false } });
  // The list was loaded (or is loading) for the account, with its own items, likes or a
  // moderators' queue: load it again as a guest.
  if (s.items.length > 0 || s.loading || s.mine || s.review || s.error) void loadItems();
}

/** Opens the workshop's sign-in page in the browser; Kadro gets the account back through kadro://auth. */
export function signIn(): void {
  api.workshopSignIn(useLang.getState().lang);
}

/** Opens the workshop's sign-up page in the browser. */
export function signUp(): void {
  api.workshopSignUp(useLang.getState().lang);
}

/** The account page on the workshop site: name, e-mail, password, connected computers, publications. */
export function openAccount(): void {
  api.workshopOpen(`/?kadro=account&lang=${useLang.getState().lang}`);
}

export async function resendConfirmation(): Promise<void> {
  try {
    const r = await api.workshopResendConfirm();
    toast(r.confirmed ? t('ws.alreadyConfirmed') : t('ws.resent'), 'success');
    if (r.confirmed) void refreshAccount();
  } catch (e) {
    toast(errText(e), 'error');
  }
}

/** Moderators: approve, reject (asking why) or dismiss the reports of an item. */
export async function moderate(item: WorkshopItem, action: WorkshopReview): Promise<void> {
  let reason = '';
  if (action === 'reject') {
    const r = await askText({
      title: t('ws.rejectTitle', { name: item.title }),
      message: t('ws.rejectHint'),
      value: '',
      placeholder: t('ws.rejectPlaceholder'),
      ok: t('ws.rejectOk'),
      cancel: t('common.cancel'),
    });
    if (r === null || !r.trim()) return;
    reason = r.trim();
  }
  try {
    await api.workshopReview(item.id, action, reason);
    // It leaves the queue it was in.
    useWorkshop.setState((s) => ({ items: s.items.filter((x) => x.id !== item.id), open: null }));
    toast(t(action === 'approve' ? 'ws.approved' : action === 'reject' ? 'ws.rejectedToast' : 'ws.dismissed', { name: item.title }), 'success');
    void refreshAccount();
  } catch (e) {
    toast(errText(e), 'error');
  }
}

export async function reportItem(item: WorkshopItem): Promise<void> {
  const blocked = reportBlocked();
  if (blocked) {
    toast(blocked);
    return;
  }
  const reason = await askText({
    title: t('ws.reportTitle', { name: item.title }),
    message: t('ws.reportHint'),
    value: '',
    placeholder: t('ws.reportPlaceholder'),
    ok: t('ws.reportOk'),
    cancel: t('common.cancel'),
  });
  if (reason === null || !reason.trim()) return;
  try {
    await api.workshopReport(item.id, reason.trim());
    toast(t('ws.reported'), 'success');
  } catch (e) {
    toast(errText(e, 'reportWork'), 'error');
  }
}

// ---------------------------------------------------------------------------
// Comments under a work

/** Loads the comments of a work (newest first), or the next page of them. */
export async function loadComments(itemId: number, more = false): Promise<void> {
  const had = useWorkshop.getState().comments;
  const same = had && had.itemId === itemId;
  if (more && (!same || had.loading || had.page >= had.pages)) return;
  const page = more && same ? had.page + 1 : 1;
  useWorkshop.setState({
    comments: same ? { ...had, loading: true, error: null } : { itemId, list: [], page: 0, pages: 1, count: 0, open: true, loading: true, sending: false, error: null },
  });
  try {
    const r = await api.workshopComments(itemId, page);
    const now = useWorkshop.getState().comments;
    // The user may have opened another work meanwhile.
    if (!now || now.itemId !== itemId) return;
    const seen = new Set(page > 1 ? now.list.map((x) => x.id) : []);
    useWorkshop.setState({
      comments: { ...now, list: [...(page > 1 ? now.list : []), ...r.comments.filter((x) => !seen.has(x.id))], page: r.page, pages: r.pages, count: r.count, open: r.open, loading: false, error: null },
    });
  } catch (e) {
    const now = useWorkshop.getState().comments;
    // The reason is kept as the main process said it (AP-ui#1). The first page failing while comments
    // loaded before are shown: they stay, "could not be refreshed" (AP-ui#2). Only comments posted here
    // since a first load that never went through (no page loaded yet) are not a refresh (review of 2e).
    if (now && now.itemId === itemId) useWorkshop.setState({ comments: { ...now, loading: false, error: noteErr(e), moreFailed: page > 1, refreshFailed: page === 1 && now.page > 0 && now.list.length > 0 } });
  }
}

/** Posts a comment under a work. Returns true when it went through (the text box can then be cleared). */
export async function addComment(itemId: number, text: string): Promise<boolean> {
  const content = text.trim();
  const c = useWorkshop.getState().comments;
  if (!content || !c || c.itemId !== itemId || c.sending) return false;
  useWorkshop.setState({ comments: { ...c, sending: true } });
  try {
    const made = await api.workshopAddComment(itemId, content);
    const now = useWorkshop.getState().comments;
    if (now && now.itemId === itemId) useWorkshop.setState({ comments: { ...now, sending: false, list: [made, ...now.list], count: now.count + 1 } });
    return true;
  } catch (e) {
    const now = useWorkshop.getState().comments;
    if (now && now.itemId === itemId) useWorkshop.setState({ comments: { ...now, sending: false } });
    toast(errText(e, 'comment'), 'error');
    return false;
  }
}

export async function removeComment(comment: WorkshopComment): Promise<void> {
  if (!(await confirmAction({ title: t('ws.c.deleteTitle'), confirm: t('common.delete'), cancel: t('common.cancel'), danger: true }))) return;
  try {
    await api.workshopDeleteComment(comment.id);
    const now = useWorkshop.getState().comments;
    if (now) useWorkshop.setState({ comments: { ...now, list: now.list.filter((x) => x.id !== comment.id), count: Math.max(0, now.count - (comment.status === 'publish' ? 1 : 0)) } });
  } catch (e) {
    toast(errText(e), 'error');
  }
}

export async function reportComment(comment: WorkshopComment): Promise<void> {
  const blocked = reportBlocked();
  if (blocked) {
    toast(blocked);
    return;
  }
  const reason = await askText({
    title: t('ws.c.reportTitle'),
    message: t('ws.reportHint'),
    value: '',
    placeholder: t('ws.reportPlaceholder'),
    ok: t('ws.reportOk'),
    cancel: t('common.cancel'),
  });
  if (reason === null || !reason.trim()) return;
  try {
    await api.workshopReportComment(comment.id, reason.trim());
    toast(t('ws.reported'), 'success');
  } catch (e) {
    toast(errText(e, 'reportComment'), 'error');
  }
}

export async function openItem(id: number): Promise<void> {
  try {
    useWorkshop.setState({ open: await api.workshopItem(id) });
  } catch (e) {
    toast(t('ws.loadFailed', { err: errText(e) }), 'error');
  }
}

/** Installs .kadroitem and .cube files dropped onto the window. */
export async function installDroppedItems(paths: string[]): Promise<void> {
  for (const r of await installLocalItems(paths)) {
    if (r.err) toast(t('ws.installFailed', { err: `${r.name}: ${r.err}` }), 'error');
    else toast(t(`ws.installed.${r.kind}` as Parameters<typeof t>[0], { name: r.name }), 'success');
  }
}

/** Installed version of an item, if it is still present locally. */
export function installedVersion(item: WorkshopItem): string | null {
  const rec = useWorkshop.getState().installed[String(item.id)];
  return rec && localExists(rec.kind, rec.ref) ? rec.version : null;
}

export async function installItem(item: WorkshopItem): Promise<void> {
  useWorkshop.setState((s) => ({ busy: { ...s.busy, [item.id]: true } }));
  try {
    const bytes = await api.workshopDownload(item.id);
    const ref = await installDownloaded(item, bytes);
    useWorkshop.setState((s) => ({
      installed: { ...s.installed, [String(item.id)]: { kind: item.kind, version: item.version, ref } },
      items: s.items.map((x) => (x.id === item.id ? { ...x, downloads: x.downloads + 1 } : x)),
      open: s.open?.id === item.id ? { ...s.open, downloads: s.open.downloads + 1 } : s.open,
    }));
    toast(t(`ws.installed.${item.kind}` as Parameters<typeof t>[0], { name: item.title }), 'success');
  } catch (e) {
    toast(t('ws.installFailed', { err: errText(e) }), 'error');
  } finally {
    useWorkshop.setState((s) => {
      const busy = { ...s.busy };
      delete busy[item.id];
      return { busy };
    });
  }
}

export async function toggleLike(item: WorkshopItem): Promise<void> {
  if (!canAct()) {
    toast(t('ws.signInToLike'));
    return;
  }
  try {
    const r = await api.workshopLike(item.id);
    const patch = (x: WorkshopItem) => (x.id === item.id ? { ...x, likes: r.likes, liked: r.liked } : x);
    useWorkshop.setState((s) => ({ items: s.items.map(patch), open: s.open ? patch(s.open) : null }));
  } catch (e) {
    toast(errText(e), 'error');
  }
}

export async function removeOwnItem(item: WorkshopItem): Promise<void> {
  try {
    await api.workshopDelete(item.id);
    useWorkshop.setState((s) => ({ items: s.items.filter((x) => x.id !== item.id), open: null }));
    toast(t('ws.removed', { name: item.title }), 'success');
  } catch (e) {
    toast(errText(e), 'error');
  }
}

export interface PublishInput {
  source: LocalSource;
  title: string;
  description: string;
  license: string;
  tags: string[];
  version: string;
  updateId?: number;
}

export async function publish(p: PublishInput): Promise<WorkshopItem | null> {
  try {
    const pkg = await packSource(p.source, p.title);
    const item = await api.workshopPublish({
      kind: p.source.kind,
      title: p.title,
      description: p.description,
      license: p.license,
      tags: p.tags,
      version: p.version,
      fileName: pkg.fileName,
      file: pkg.file,
      preview: pkg.preview,
      updateId: p.updateId,
    });
    toast(t(item.status === 'publish' ? 'ws.published' : 'ws.sentForReview', { name: item.title }), 'success');
    if (useWorkshop.getState().mine) void loadItems();
    return item;
  } catch (e) {
    toast(t('ws.publishFailed', { err: errText(e) }), 'error');
    return null;
  }
}

/** kadro://workshop/item/<id> from the site: show the item in the app. */
export function handleWorkshopLink(url: string): boolean {
  const m = /^kadro:\/\/workshop\/item\/(\d+)/i.exec(url);
  if (!m) return false;
  void openItem(Number(m[1]));
  return true;
}

export async function initWorkshop(): Promise<void> {
  await Promise.all([refreshAccount(), reloadLuts(), reloadTemplates()]);
}
