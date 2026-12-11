'use strict';

// StediMail (formerly Mailboard): Gmail as Kanban columns. Runs entirely in the browser; each
// column (other than Inbox) is a Gmail label named "Board/<column>".

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
// Full access: gmail.modify can move mail to Trash but not delete it forever.
// Full Gmail access (delete forever needs it), plus read-only Contacts and "Other contacts" (people you've
// emailed) for address suggestions in To. A scope change makes everyone sign in once more.
// Gmail's read/change/send permission, not full access (Paul, 2026-11-16): easier for Google to approve. Only
// erasing mail for good (Delete forever) needs full access, asked the first time.
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly https://www.googleapis.com/auth/drive.appdata';   // drive.appdata: the setup backup and tasks (Paul, 2026-12-05)
const FULL_MAIL_SCOPE = 'https://mail.google.com/';
const eraseAuth = { token: null, exp: 0, pending: null };
// A Gmail call that erases mail for good, with the full-access permission (asks Google for it if needed).
async function eraseApi(path, { method = 'POST', body } = {}) {
  let token;
  try { token = await scopedSignIn(eraseAuth, FULL_MAIL_SCOPE); }
  catch (e) { throw new Error(`deleting for good needs your OK in Google's window (${e.message}). Emails in Trash and Spam are deleted by Gmail after 30 days anyway.`); }
  const res = await fetch(API + path, { method,
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) { let msg = res.statusText; try { msg = (await res.json()).error.message; } catch {} throw new Error(msg); }
  return res.status === 204 ? null : res.json().catch(() => null);
}
const LABEL_PREFIX = 'Board/';
// StediMail's working labels (colors, snoozes, nests, card labels, clean-up runs) all live, hidden, in one
// Gmail folder, so Gmail's own label list shows one folder instead of dozens of lines (Paul, 2026-12-07).
// Gmail only nests "A/B" under A when a label A exists, so the folder and its sub-folders are real labels too.
// Before that they were Board/Color/… and Mailboard/…: tidyWorkLabels() renames those once (a rename keeps
// the label on every email), and adoptOldName() keeps reading the old names meanwhile.
const WORK_FOLDER = 'StediSuite';
const WORK_FOLDERS = ['StediSuite', 'StediSuite/Color', 'StediSuite/CardLabel', 'StediSuite/Cleanup', 'StediSuite/Nest', 'StediSuite/Snooze'];
const COLOR_PREFIX = 'StediSuite/Color/';
const OLD_COLOR_PREFIX = 'Board/Color/';
// Mailboard's own snooze (Gmail's API can't snooze): a hidden label holds the wake time in UTC, e.g.
// StediSuite/Snooze/20261103-1700Z. Mailboard wakes due ones when it loads.
const SNOOZE_PREFIX = 'StediSuite/Snooze/';
// Plus one visible label on every Mailboard-snoozed email, so they're easy to find in Gmail's sidebar
// (Gmail's own Snoozed folder can't be used by apps). Removed again when the email wakes.
const SNOOZE_FLAG = 'Mailboard Snoozed';
// Background colors must come from Gmail's fixed label palette.
const COLORS = [
  { name: 'Red', bg: '#fb4c2f' },
  { name: 'Orange', bg: '#ffad47' },
  { name: 'Yellow', bg: '#fad165' },
  { name: 'Green', bg: '#16a766' },
  { name: 'Blue', bg: '#4a86e8' },
  { name: 'Purple', bg: '#a479e2' },
  { name: 'Pink', bg: '#f691b3' },
];
const REFRESH_MS = 2 * 60 * 1000;
const WATCH_MS = 15 * 1000;
const RENEW_BEFORE_MS = 5 * 60 * 1000;
const RENEW_EVERY_MS = 4 * 60 * 1000;
const RENEW_IDLE_MS = 30 * 1000;
const RENEW_LAST_MS = 60 * 1000;

const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Everything saved belongs to one Gmail account ("me@gmail.com|columns"), so a second person signing in on
// the same browser starts fresh and nothing of the first person's reaches their Gmail. Only these two are
// for the browser as a whole: 'email' is whoever signed in last.
const BROWSER_KEYS = new Set(['clientId', 'email']);
const SETUP_KEYS = new Set(['allTaskSorts', 'barColor', 'cleanupNever', 'collapsedCols', 'columnLabels', 'columns',
  'colWidth', 'ganttDayW', 'gtasksAsked', 'gtasksLink', 'hiddenFolders', 'inboxName', 'labelsMore', 'navMore',
  'nestCollapsed', 'newMailCols', 'newMailNests', 'readerWidth', 'readerWidthBefore', 'recentSearches', 'sidebar',
  'sigDesign', 'sigLocalFonts', 'sigShade', 'sortRanges', 'sorts', 'stediTaskLink', 'taskProject', 'taskView',
  'undoSend', 'unsubscribed']);
const SETUP_SAVE_MS = 10 * 1000;
const setupSync = { timer: null, restoring: false };
const store = {
  account: '',
  key(key) { return BROWSER_KEYS.has(key) || !this.account ? key : `${this.account}|${key}`; },
  get(key, fallback) {
    try { const v = localStorage.getItem(this.key(key)); return v == null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(this.key(key), JSON.stringify(value)); } catch {}
    if (SETUP_KEYS.has(key)) setupChanged();
  },
};

// Settings saved before they were per account belong to the account that signed in first ('email').
store.account = store.get('email', '');
if (store.account) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (BROWSER_KEYS.has(key) || key.includes('|')) continue;
      if (localStorage.getItem(`${store.account}|${key}`) == null) localStorage.setItem(`${store.account}|${key}`, localStorage.getItem(key));
      localStorage.removeItem(key);
    }
  } catch {}
}

// StediMail's own Google sign-in client, used on stedimail.com (and when testing locally), so testers just
// click Sign in. A Client ID isn't a secret. Anyone hosting their own copy pastes theirs (see README).
const BUILT_IN_CLIENT_ID = '922000608082-id99bt36apvi1fond3n02uialhdlvcg0.apps.googleusercontent.com';
function builtInClientId() {
  return ['stedimail.com', 'www.stedimail.com', 'localhost', '127.0.0.1'].includes(location.hostname) ? BUILT_IN_CLIENT_ID : '';
}

const settings = {
  clientId: store.get('clientId', '') || builtInClientId(),
  inboxName: store.get('inboxName', 'Inbox'),
  // A new user starts with just the Inbox: no columns, so no labels are added to their Gmail until they
  // make a column themselves. Someone who already has StediMail labels (new browser or new address)
  // gets those back instead; see adoptColumns().
  columns: store.get('columns', []),
  columnsSaved: store.get('columns', null) !== null,
  // Columns that show one of the person's own Gmail labels (column name → that label's full name).
  // Every other column is StediMail's own label "Board/<name>".
  columnLabels: store.get('columnLabels', {}),
  colWidth: store.get('colWidth', null),   // px shared by all columns; null = automatic
  collapsedCols: store.get('collapsedCols', []), // names of columns minimized to a vertical strip
  readerWidth: store.get('readerWidth', null),
  barColor: store.get('barColor', null),   // title bar color (#rrggbb); null = default olive   // px for the opened-email panel; null = normal (760)
};

function labelNameOf(col) { return settings.columnLabels[col] || LABEL_PREFIX + col; }
function isOwnLabel(col) { return !!settings.columnLabels[col]; }

function columns() {
  const cols = [{ name: settings.inboxName, inbox: true }];
  settings.columns.forEach((name, i) =>
    cols.push({ name }));   // every column just sorts; only Archive archives
  return cols;
}

const state = {
  token: null,
  tokenExp: 0,
  me: store.get('email', ''),
  labelIds: {},        // column name -> Gmail label id
  workFolders: new Set(),   // which of WORK_FOLDERS Gmail has (filled by tidyWorkLabels)
  boardNotes: null,    // { nests: {thread: parent thread}, cards: {thread: text} } from the Drive file; null = kept in labels
  colorIds: {},        // color name -> Gmail label id (created on first use)
  nestLabels: new Map(), // parent thread id -> id of its hidden nesting label
  nestParents: new Map(), // hidden nesting label id -> parent thread id
  cardLabels: new Map(), // thread id -> { id of its hidden label, text } for labels typed on cards
  cardLabelSaves: new Map(), // the same, for ones still being saved (null = being removed)
  nestFlagId: null,    // hidden label on every thread in a nest, so they're loaded even when old
  nestOf: new Map(),   // nested thread id -> parent, as shown on the board now
  nestKids: new Map(), // parent thread id -> nested thread ids, as shown on the board now
  threads: new Map(),  // thread id -> summary
  board: [],           // per column: sorted thread ids
  more: [],            // per column: Gmail has more than we fetched
  search: null,        // { q, title, ids, more } while a search or folder is shown
  searchSeq: 0,        // bumps per search so a slow, older one can't overwrite a newer one
  searchArgs: null,    // { q, folder } that produced state.search, to re-run it
  selected: new Set(), // checked thread ids
  selectAll: null,     // { key, scope, total } when "all matching in a column" is selected
  folder: null,        // sidebar folder or label being shown, by name
  userLabels: [],      // the user's own Gmail labels, for the sidebar
  labelCounts: {},     // label id -> Gmail label (with unread/total counts)
  sidebarOpen: store.get('sidebar', window.innerWidth > 800),
  navMore: store.get('navMore', false),       // hidden folders expanded
  labelsMore: store.get('labelsMore', false), // hidden labels expanded
  addingColumn: false, // the "new column" name box is open; don't re-render under it
  openId: null,
  dragging: false,
  watchedHistory: null, // mailbox history number at the last check for new mail
  renewing: false,     // a quiet sign-in renewal is under way
  lastRenew: 0,
  lastInput: 0,        // last key, click, scroll or mouse move in this window
  loading: false,
  lastLoad: 0,
};

class AuthError extends Error {}

// ---------- auth ----------

let tokenClient = null;

function waitForGis() {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function check() {
      if (window.google?.accounts?.oauth2) return resolve();
      if (Date.now() - start > 15000) return reject(new Error('Could not load Google sign-in.'));
      setTimeout(check, 100);
    })();
  });
}

function initAuth() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: settings.clientId,
    scope: SCOPE,
    callback: (resp) => {
      const quiet = state.renewing;
      state.renewing = false;
      if (resp.error) { if (!quiet) toast('Sign-in failed: ' + resp.error); return; }
      const wasSignedOut = !state.token;
      setToken(resp.access_token, resp.expires_in, resp.scope);
      $('#banner').hidden = true;
      if (!quiet) start();
      else if (wasSignedOut) loadBoard();
    },
    error_callback: (err) => {
      if (state.renewing) { state.renewing = false; return; } // the banner still offers signing in
      toast(err.type === 'popup_closed' ? 'Sign-in window was closed.' : 'Sign-in failed: ' + err.type);
    },
  });
}

// granted: every scope the token carries (Gmail's plus any given before, e.g. StediTask's Drive folder).
function setToken(token, expiresIn, granted = '') {
  state.token = token;
  state.tokenExp = Date.now() + (Number(expiresIn) - 60) * 1000;
  state.tokenScopes = granted || '';
  try { sessionStorage.setItem('token', JSON.stringify({ token, exp: state.tokenExp, scope: SCOPE, granted: state.tokenScopes })); } catch {}
}

function restoreToken() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('token'));
    // A token from before a scope change lacks permissions; sign in again.
    if (saved && saved.exp > Date.now() && saved.scope === SCOPE) {
      state.token = saved.token;
      state.tokenExp = saved.exp;
      state.tokenScopes = saved.granted || '';
      return true;
    }
  } catch {}
  return false;
}

function signIn() {
  state.renewing = false;
  tokenClient.requestAccessToken(state.me ? { login_hint: state.me } : {});
}

// Google's sign-in lasts about an hour. Ask for a new one shortly before it runs out (or on coming back
// to an expired window), so a window left open keeps updating. Google's window flashes up for a moment,
// so wait for a pause in the user's typing and clicking until the last minute. If the browser blocks it
// as a pop-up, the "sign in again" banner shows, as before.
function renewSignIn() {
  if (!tokenClient || !state.me || $('#main-row').hidden) return;
  const now = Date.now();
  if (state.token && now < state.tokenExp - RENEW_BEFORE_MS) return;
  if (state.token && now < state.tokenExp - RENEW_LAST_MS && now - state.lastInput < RENEW_IDLE_MS) return;
  if (now - state.lastRenew < RENEW_EVERY_MS) return;
  state.lastRenew = now;
  state.renewing = true;
  tokenClient.requestAccessToken({ prompt: '', login_hint: state.me });
}

function needSignIn() {
  state.token = null;
  try { sessionStorage.removeItem('token'); } catch {}
  if ($('#main-row').hidden) show('signin');
  else $('#banner').hidden = false;
}

function signOut() {
  if (state.token) google.accounts.oauth2.revoke(state.token, () => {});
  state.token = null;
  state.me = '';                // the next sign-in can be anyone; start() checks who it is
  store.set('email', '');
  store.account = '';
  state.threads.clear();
  try { sessionStorage.removeItem('token'); } catch {}
  closeReader();
  document.title = 'StediMail';
  show('signin');
}

// ---------- Gmail API ----------

async function api(path, { method = 'GET', body } = {}, attempt = 0) {
  if (!state.token || Date.now() > state.tokenExp) { needSignIn(); throw new AuthError('Signed out'); }
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: 'Bearer ' + state.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { needSignIn(); throw new AuthError('Session expired'); }
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    await sleep(500 * 2 ** attempt + Math.random() * 300);
    return api(path, { method, body }, attempt + 1);
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error.message; } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// First load in this browser: if Gmail already has board labels ("Board/<name>") from using StediMail
// elsewhere, show those as the columns; otherwise start with none. Never creates a label.
const USUAL_ORDER = ['To Do', 'Waiting', 'Done'];
async function adoptColumns() {
  const { labels = [] } = await api('/labels');
  const board = labels.filter((l) => l.name.startsWith(LABEL_PREFIX) && !l.name.startsWith(OLD_COLOR_PREFIX)
    && l.name.length > LABEL_PREFIX.length && !l.name.slice(LABEL_PREFIX.length).includes('/'));
  // Empty labels aren't columns worth bringing back: leftovers like the first version's To Do / Waiting /
  // Done, or another person's columns once added to this Gmail by mistake. They stay offered under +.
  const kept = [];
  for (const l of board) {
    try { if ((await api(`/labels/${l.id}`)).threadsTotal === 0) continue; } catch (e) { if (e instanceof AuthError) throw e; }
    kept.push(l.name.slice(LABEL_PREFIX.length));
  }
  const names = kept;
  const rank = (n) => { const i = USUAL_ORDER.indexOf(n); return i < 0 ? USUAL_ORDER.length : i; };
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { sensitivity: 'base' }));
  settings.columns = names.slice(0, 8);
  settings.columnsSaved = true;
  store.set('columns', settings.columns);
  // Nothing from StediMail yet: ask which of their own labels should be columns (none chosen for them).
  if (!settings.columns.length && ownLabelChoices(labels).length) state.pickLabels = ownLabelChoices(labels);
}

// The person's own labels that could be columns (not Gmail's system labels or StediMail's own).
function ownLabelChoices(labels) {
  return labels.filter((l) => l.type === 'user' && !l.name.startsWith(LABEL_PREFIX) && !isWorkLabel(l))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

const MAX_COLUMNS = 8;
function showLabelPicker(labels) {
  const dlg = el('dialog', { class: 'pick-labels', 'aria-label': 'Choose columns' });
  const boxes = labels.map((l) => {
    const cb = el('input', { type: 'checkbox', value: l.name });
    return { cb, row: el('label', { class: 'pick-row' }, [cb, el('span', {}, l.name)]) };
  });
  const count = el('p', { class: 'hint' });
  const update = () => {
    const n = boxes.filter((b) => b.cb.checked).length;
    boxes.forEach((b) => { b.cb.disabled = !b.cb.checked && n >= MAX_COLUMNS; });
    count.textContent = n ? `${n} chosen (up to ${MAX_COLUMNS}).` : `Choose up to ${MAX_COLUMNS}, or none.`;
  };
  boxes.forEach((b) => b.cb.addEventListener('change', update));
  const use = el('button', { type: 'button', class: 'primary' }, 'Use these');
  const skip = el('button', { type: 'button' }, 'Not now');
  dlg.append(
    el('h2', {}, 'Which of your labels should be columns?'),
    el('p', {}, 'Each column shows the emails with that label. Moving an email to another column moves its label. '
      + 'StediMail doesn\u2019t add anything to your Gmail. You can add or remove columns any time.'),
    el('div', { class: 'pick-list' }, boxes.map((b) => b.row)),
    count,
    el('div', { class: 'pick-buttons' }, [skip, use]));
  use.addEventListener('click', () => {
    const chosen = boxes.filter((b) => b.cb.checked).map((b) => b.cb.value);
    dlg.close(); dlg.remove();
    for (const name of chosen) settings.columnLabels[name] = name;
    saveColumnList([...settings.columns, ...chosen]);
    askColumnTaskProject(chosen);
  });
  skip.addEventListener('click', () => { dlg.close(); dlg.remove(); });
  document.body.append(dlg);
  update();
  dlg.showModal();
}

// StediMail's own hidden labels, old names included. A label of the person's own that happens to be called
// "StediSuite" is not one of them: ours is hidden.
const WORK_PREFIXES = [COLOR_PREFIX, 'StediSuite/CardLabel/', 'StediSuite/Cleanup/', 'StediSuite/Nest/', SNOOZE_PREFIX];
function isWorkLabel(l) {
  const n = l.name;
  if (n === SNOOZE_FLAG || n === 'StediSuite/Nested' || n.startsWith(OLD_COLOR_PREFIX) || n.startsWith('Mailboard/') || n === 'Mailboard') return true;
  if (WORK_PREFIXES.some((p) => n.startsWith(p))) return true;
  return WORK_FOLDERS.includes(n) && l.labelListVisibility === 'labelHide';
}

// The new name for one of StediMail's labels under its old name, or null.
function newWorkName(name) {
  if (name.startsWith(OLD_COLOR_PREFIX)) return COLOR_PREFIX + name.slice(OLD_COLOR_PREFIX.length);
  if (name === 'Mailboard/Nested') return 'StediSuite/Nested';
  const m = /^Mailboard\/CardLabel\/([^/]+)\/([^/]+)$/.exec(name);
  if (m) return `StediSuite/CardLabel/${m[1]}.${m[2]}`;
  for (const k of ['Cleanup', 'Nest', 'Snooze']) if (name.startsWith(`Mailboard/${k}/`)) return `StediSuite/${k}/` + name.slice(`Mailboard/${k}/`.length);
  return null;
}

// Gmail empties Trash and Spam 30 days after mail goes in, so a clean-up run's label is empty after that and
// Restore all has nothing to bring back (Paul, 2026-12-07: remove them then). Deleting a label never moves mail.
const CLEANUP_LABEL_DAYS = 31;
function cleanupLabelDate(name) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})\.(\d{2})\.(\d{2})$/.exec(name.slice(CLEANUP_PREFIX.length));
  return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

// Makes the folder (and sub-folder) a new working label goes in, if Gmail doesn't have them yet.
async function ensureWorkFolder(name) {
  const need = WORK_FOLDERS.filter((f) => name.startsWith(f + '/') && !state.workFolders.has(f));
  for (const f of need) {
    try { await api('/labels', { method: 'POST', body: { name: f, labelListVisibility: 'labelHide', messageListVisibility: 'hide' } }); }
    catch (e) { if (e instanceof AuthError) throw e; }   // already there (made elsewhere): fine
    state.workFolders.add(f);
  }
}

// Moves StediMail's labels into the hidden StediSuite folder (once; later loads find nothing to do) and drops
// clean-up labels past Gmail's 30 days. Changes `labels` in place. Only ever renames, adds or removes
// StediMail's own hidden labels; a failure leaves things as they were for the next load to try again.
async function tidyWorkLabels(labels) {
  const byName = new Map(labels.map((l) => [l.name, l]));
  const hidden = { labelListVisibility: 'labelHide', messageListVisibility: 'hide' };
  const has = (n) => labels.some((l) => newWorkName(l.name)?.startsWith(n + '/') || l.name.startsWith(n + '/'));
  // The folder, and a sub-folder only once something goes in it.
  for (const f of WORK_FOLDERS) {
    if (byName.has(f) || (f !== WORK_FOLDER && !has(f))) continue;
    try { const made = await api('/labels', { method: 'POST', body: { name: f, ...hidden } }); labels.push(made); byName.set(f, made); }
    catch (e) { if (e instanceof AuthError) throw e; }
  }
  for (const l of labels.slice()) {
    const to = newWorkName(l.name);
    if (!to) continue;
    try {
      const there = byName.get(to);
      if (!there) {
        await api(`/labels/${l.id}`, { method: 'PATCH', body: { name: to } });
        byName.delete(l.name); l.name = to; byName.set(to, l);
        continue;
      }
      // Both names exist (an older StediMail made the old one again): move its mail onto the new one first.
      const ids = await labelMessageIds(l.id);
      for (let i = 0; i < ids.length; i += 1000) {
        await api('/messages/batchModify', { method: 'POST', body: { ids: ids.slice(i, i + 1000), addLabelIds: [there.id], removeLabelIds: [l.id] } });
      }
      if ((await labelMessageIds(l.id)).length) continue;
      await api(`/labels/${l.id}`, { method: 'DELETE' });
      labels.splice(labels.indexOf(l), 1); byName.delete(l.name);
    } catch (e) { if (e instanceof AuthError) throw e; }
  }
  state.workFolders = new Set(WORK_FOLDERS.filter((f) => byName.has(f)));
  const old = Date.now() - CLEANUP_LABEL_DAYS * 86400000;
  for (const l of labels.slice()) {
    const at = l.name.startsWith(CLEANUP_PREFIX) && cleanupLabelDate(l.name);
    if (!at || at.getTime() > old) continue;
    try {
      await api(`/labels/${l.id}`, { method: 'DELETE' });
      labels.splice(labels.indexOf(l), 1);
      store.set('cleanupRuns', cleanupRuns().filter((r) => r.id !== l.id));
    } catch (e) { if (e instanceof AuthError) throw e; }
  }
}

// ---------- board notes (Drive) ----------
// Who is nested under whom, and the labels typed on cards, are kept in a small hidden file in StediMail's own
// area of the person's Google Drive (the same drive.appdata area as the setup backup and tasks), not as one
// Gmail label each: those filled Gmail's label list with lines nobody understood (Paul, 2026-12-07). Without
// that Drive permission they stay in labels as before. The email still carries the one Nested flag, so a
// nest's emails are loaded however old they are.
const BOARD_FILE = 'stedisuite-board.json';
const boardFile = { id: null, chain: Promise.resolve() };

async function boardFileId() {
  if (boardFile.id) return boardFile.id;
  const q = encodeURIComponent(`name='${BOARD_FILE}'`);
  const { files = [] } = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`)).json();
  boardFile.id = files[0]?.id || null;
  return boardFile.id;
}

async function readBoardNotes() {
  const id = await boardFileId();
  if (!id) return { nests: {}, cards: {} };
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: { Authorization: 'Bearer ' + await tasksSignIn() } });
  if (res.status === 404) { boardFile.id = null; return { nests: {}, cards: {} }; }
  if (!res.ok) throw await driveError(res);
  const n = await res.json();
  return { nests: n.nests || {}, cards: n.cards || {} };
}

async function writeBoardNotes(n) {
  const body = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), nests: n.nests, cards: n.cards });
  let id = await boardFileId();
  if (id) {
    const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`,
      { method: 'PATCH', headers: { Authorization: 'Bearer ' + await tasksSignIn(), 'Content-Type': 'application/json' }, body });
    if (res.status === 404) { boardFile.id = id = null; } else if (!res.ok) throw await driveError(res);
  }
  if (!id) {
    const form = new FormData();
    form.append('meta', new Blob([JSON.stringify({ name: BOARD_FILE, parents: ['appDataFolder'] })], { type: 'application/json' }));
    form.append('file', new Blob([body], { type: 'application/json' }));
    boardFile.id = (await (await tasksFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', body: form })).json()).id;
  }
}

// One change at a time, each on the newest copy, so another computer's changes aren't written over.
function saveBoardNotes(change) {
  const run = boardFile.chain.then(async () => { const n = await readBoardNotes(); change(n); await writeBoardNotes(n); });
  boardFile.chain = run.catch(() => {});
  return run;
}

// Reads the file at each load. Card labels and nest labels still in Gmail (from before, or from an older
// StediMail) are copied into it, and only once the file has them are those hidden labels removed.
async function syncBoardNotes(labels) {
  if (!tasksTokenReady()) { state.boardNotes = null; return; }
  let notes;
  try { notes = await readBoardNotes(); } catch (e) { if (e instanceof AuthError) throw e; state.boardNotes = null; return; }
  const cardLabs = [], nestLabs = [], found = { nests: {}, cards: {} };
  for (const l of labels) {
    if (l.name.startsWith(CARD_LABEL_PREFIX)) {
      const [threadId, code] = l.name.slice(CARD_LABEL_PREFIX.length).split(/[./]/);
      try { found.cards[threadId] = decodeCardLabel(code); cardLabs.push(l); } catch {}
    } else if (l.name.startsWith(NEST_PREFIX)) {
      try {
        const r = await api('/threads?' + new URLSearchParams({ maxResults: '500', labelIds: l.id }));
        for (const t of r.threads || []) found.nests[t.id] = l.name.slice(NEST_PREFIX.length);
        nestLabs.push(l);
      } catch (e) { if (e instanceof AuthError) throw e; }
    }
  }
  if (cardLabs.length || nestLabs.length) {
    try {
      await saveBoardNotes((n) => { Object.assign(n.nests, found.nests); Object.assign(n.cards, found.cards); });
      notes = await readBoardNotes();
      const kept = Object.entries(found.nests).every(([k, v]) => notes.nests[k] === v)
        && Object.entries(found.cards).every(([k, v]) => notes.cards[k] === v);
      if (kept) {
        for (const l of [...cardLabs, ...nestLabs]) {
          try { await api(`/labels/${l.id}`, { method: 'DELETE' }); labels.splice(labels.indexOf(l), 1); }
          catch (e) { if (e instanceof AuthError) throw e; }
        }
        for (const f of ['StediSuite/CardLabel', 'StediSuite/Nest']) {
          const lab = labels.find((l) => l.name === f && l.labelListVisibility === 'labelHide');
          if (!lab || labels.some((l) => l.name.startsWith(f + '/'))) continue;
          try { await api(`/labels/${lab.id}`, { method: 'DELETE' }); labels.splice(labels.indexOf(lab), 1); state.workFolders.delete(f); }
          catch (e) { if (e instanceof AuthError) throw e; }
        }
      }
    } catch (e) { if (e instanceof AuthError) throw e; state.boardNotes = null; return; }
  }
  state.boardNotes = notes;
}

async function ensureLabels(cols) {
  const { labels = [] } = await api('/labels');
  await tidyWorkLabels(labels);
  await syncBoardNotes(labels);
  const byName = Object.fromEntries(labels.map((l) => [l.name, l.id]));
  for (const c of COLORS) if (byName[COLOR_PREFIX + c.name]) state.colorIds[c.name] = byName[COLOR_PREFIX + c.name];
  state.snoozeLabels = labels.filter((l) => l.name.startsWith(SNOOZE_PREFIX))
    .map((l) => ({ id: l.id, name: l.name, due: snoozeDue(l.name) })).filter((l) => l.due);
  state.snoozeIds = new Set(state.snoozeLabels.map((l) => l.id));
  state.snoozeFlagId = labels.find((l) => l.name === SNOOZE_FLAG)?.id || null;
  state.nestLabels = new Map(); state.nestParents = new Map();
  for (const l of labels) {
    if (!l.name.startsWith(NEST_PREFIX)) continue;
    state.nestLabels.set(l.name.slice(NEST_PREFIX.length), l.id);
    state.nestParents.set(l.id, l.name.slice(NEST_PREFIX.length));
  }
  state.nestFlagId = labels.find((l) => l.name === NEST_FLAG)?.id || null;
  const cardLabels = new Map();
  if (state.boardNotes) for (const [threadId, text] of Object.entries(state.boardNotes.cards)) cardLabels.set(threadId, { id: null, text });
  for (const l of labels) {
    if (state.boardNotes || !l.name.startsWith(CARD_LABEL_PREFIX)) continue;
    const [threadId, code] = l.name.slice(CARD_LABEL_PREFIX.length).split(/[./]/);
    try { cardLabels.set(threadId, { id: l.id, text: decodeCardLabel(code) }); } catch {}
  }
  state.cardLabelSaves.forEach((saving, id) => { if (saving) cardLabels.set(id, saving); else cardLabels.delete(id); });
  state.cardLabels = cardLabels;
  state.allUserLabels = ownLabelChoices(labels);
  // StediMail's spare column labels (Board/<name> that isn't a column now), for the + suggestions.
  const inUse = new Set(cols.filter((c) => !c.inbox).map((c) => labelNameOf(c.name)));
  state.spareBoardLabels = labels.filter((l) => l.name.startsWith(LABEL_PREFIX) && !l.name.startsWith(OLD_COLOR_PREFIX)
      && !inUse.has(l.name) && !l.name.slice(LABEL_PREFIX.length).includes('/'))
    .map((l) => l.name.slice(LABEL_PREFIX.length));
  // The sidebar lists every label like Gmail does, column labels (Board/…) included.
  state.userLabels = labels
    .filter((l) => l.type === 'user' && !isWorkLabel(l))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  for (const col of cols) {
    if (col.inbox) continue;
    const name = labelNameOf(col.name);
    if (!byName[name]) {
      const made = await api('/labels', {
        method: 'POST',
        body: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
      });
      byName[name] = made.id;
      storeUserLabel(made);                              // show the new label in the sidebar right away
    }
    state.labelIds[col.name] = byName[name];
  }
}

function header(msg, name) {
  const h = msg.payload?.headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function summarize(t) {
  const msgs = t.messages || [];
  const last = msgs[msgs.length - 1] || {};
  const labels = new Set(msgs.flatMap((m) => m.labelIds || []));
  const people = [], senders = [];
  for (const m of msgs) {
    const from = header(m, 'from');
    if (from && !senders.some((x) => x.addr === addrOf(from))) senders.push({ name: displayName(from), addr: addrOf(from) });
    const name = addrOf(from) === state.me.toLowerCase() ? 'me' : displayName(from);
    if (!people.includes(name)) people.push(name);
  }
  return {
    id: t.id,
    historyId: t.historyId,
    subject: header(msgs[0] || {}, 'subject') || '(no subject)',
    people: people.join(', '),
    senders,
    snippet: decodeEntities(last.snippet || ''),
    date: Number(last.internalDate || 0),
    count: msgs.length,
    replied: (last.labelIds || []).includes('SENT'),
    attachments: msgs.filter((m) => /multipart\/mixed/i.test(header(m, 'content-type'))).length,
    unread: labels.has('UNREAD'),
    labels,
  };
}

function snoozeDue(name) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})Z$/.exec(name.slice(SNOOZE_PREFIX.length));
  return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5])) : null;
}

function snoozeName(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${SNOOZE_PREFIX}${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}Z`;
}

function snoozedLabelOf(t) {
  return (state.snoozeLabels || []).find((l) => t.labels.has(l.id)) || null;
}

const whenLabel = (d) => d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// Hide a thread until `date`: out of the Inbox (it keeps its column, and comes back there), plus the
// wake-time label. Undo puts it back.
async function snoozeThread(id, date) {
  const t = state.threads.get(id);
  if (!t) return;
  try {
    const name = snoozeName(date);
    let lab = state.snoozeLabels.find((l) => l.name === name);
    if (!lab) {
      const made = await hiddenLabel(name);
      lab = { id: made.id, name, due: snoozeDue(name) };
      state.snoozeLabels.push(lab);
      state.snoozeIds.add(lab.id);
    }
    if (!state.snoozeFlagId) {
      const flag = await api('/labels', { method: 'POST', body: { name: SNOOZE_FLAG, labelListVisibility: 'labelShow', messageListVisibility: 'show' } });
      state.snoozeFlagId = flag.id;
    }
    const old = (state.snoozeLabels || []).filter((l) => l.id !== lab.id && t.labels.has(l.id)).map((l) => l.id);
    const wasInbox = t.labels.has('INBOX'), wasUnread = t.labels.has('UNREAD');
    // Snoozing also marks it unread (as Paul does before snoozing in Gmail), so it stands out when it's back.
    await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: [lab.id, state.snoozeFlagId, 'UNREAD'], removeLabelIds: ['INBOX', ...old] } });
    t.labels.add(lab.id); t.labels.add(state.snoozeFlagId); t.labels.add('UNREAD'); t.unread = true;
    t.labels.delete('INBOX'); old.forEach((l) => t.labels.delete(l));
    if (state.openId === id) closeReader();
    assign(columns()); render();
    toast(`Snoozed until ${whenLabel(date)}`, { label: 'Undo', run: async () => {
      await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: wasInbox ? ['INBOX'] : [],
        removeLabelIds: [lab.id, state.snoozeFlagId, ...(wasUnread ? [] : ['UNREAD'])] } });
      t.labels.delete(lab.id); t.labels.delete(state.snoozeFlagId); if (wasInbox) t.labels.add('INBOX');
      if (!wasUnread) { t.labels.delete('UNREAD'); t.unread = false; }
      assign(columns()); render();
    } });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not snooze: ' + e.message);
  }
}

// Bring back every snoozed thread whose time has come: back in the Inbox, unread; the label goes.
async function wakeDueSnoozes() {
  const due = (state.snoozeLabels || []).filter((l) => l.due <= new Date());
  let woke = 0;
  for (const lab of due) {
    let page = '';
    do {
      const r = await api(`/threads?labelIds=${lab.id}&maxResults=500${page ? '&pageToken=' + page : ''}`);
      await mapLimit(r.threads || [], 5, (th) => api(`/threads/${th.id}/modify`, { method: 'POST',
        body: { addLabelIds: ['INBOX', 'UNREAD'], removeLabelIds: [lab.id, ...(state.snoozeFlagId ? [state.snoozeFlagId] : [])] } }));
      woke += (r.threads || []).length;
      page = r.nextPageToken;
    } while (page);
    await api(`/labels/${lab.id}`, { method: 'DELETE' }).catch(() => {});
    state.snoozeIds.delete(lab.id);
  }
  state.snoozeLabels = (state.snoozeLabels || []).filter((l) => !due.includes(l));
  if (woke) toast(woke === 1 ? 'A snoozed email is back' : `${woke} snoozed emails are back`);
}

function nextAt(days, hour, fromDate = new Date()) {
  const d = new Date(fromDate); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d;
}

function snoozeChoices() {
  const now = new Date(), out = [];
  if (now.getHours() < 17) out.push(['Later today', nextAt(0, 18)]);
  out.push(['Tomorrow', nextAt(1, 8)]);
  const day = now.getDay();                                  // 0 Sun … 6 Sat
  if (day >= 1 && day <= 5) out.push(['This weekend', nextAt(6 - day, 8)]);
  const toMonday = ((8 - day) % 7) || 7;
  out.push(['Next week', nextAt(toMonday === 1 ? 8 : toMonday, 8)]);   // never the same as Tomorrow
  return out;
}

function openSnoozeMenu(anchor, id) {
  openMenu(anchor, [
    { heading: 'Snooze until…' },
    ...snoozeChoices().map(([label, d]) => ({ label: `${label} · ${whenLabel(d)}`, run: () => snoozeThread(id, d) })),
    { sep: true },
    { label: 'Pick date & time…', run: () => pickSnoozeTime(id) },
  ]);
}

function pickSnoozeTime(id) {
  const d = nextAt(1, 8), p = (n) => String(n).padStart(2, '0');
  const input = el('input', { type: 'datetime-local', value: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T08:00` });
  const ok = el('button', { type: 'button', class: 'primary' }, 'Snooze');
  const cancel = el('button', { type: 'button' }, 'Cancel');
  const dlg = el('dialog', { class: 'snooze-pick' }, [el('h2', {}, 'Snooze until'), input, el('div', { class: 'row' }, [cancel, ok])]);
  document.body.append(dlg);
  const done = () => { dlg.close(); dlg.remove(); };
  cancel.addEventListener('click', done);
  ok.addEventListener('click', () => {
    const when = new Date(input.value);
    if (isNaN(when) || when <= new Date()) { input.focus(); return; }
    done(); snoozeThread(id, when);
  });
  dlg.showModal(); input.focus();
}

// Which column a thread belongs in, or -1 if none.
function columnOf(t, cols) {
  if (snoozedLabelOf(t)) return -1;                  // snoozed: off the board until it wakes
  for (let i = 1; i < cols.length; i++) {
    if (!t.labels.has(state.labelIds[cols[i].name])) continue;
    // A new reply to an archived ("Done") thread lands back in the Inbox.
    if (cols[i].archive && t.labels.has('INBOX')) return 0;
    return i;
  }
  return t.labels.has('INBOX') ? 0 : -1;
}

const SORTS = [
  { key: 'newest', label: 'Newest first', cmp: (a, b) => sortTime(b) - sortTime(a) },
  { key: 'oldest', label: 'Oldest first', cmp: (a, b) => sortTime(a) - sortTime(b) },
  { key: 'unread', label: 'Unread first', cmp: (a, b) => b.unread - a.unread || sortTime(b) - sortTime(a) },
  { key: 'custom', label: 'Custom dates…', cmp: (a, b) => sortTime(b) - sortTime(a) },
];
// Per-column sort, by column name, kept in this browser.
const columnSorts = store.get('sorts', {});
const sortOf = (col) => SORTS.find((s) => s.key === columnSorts[col.name]) || SORTS[0];

function setSort(col, key) {
  if (key === 'newest') delete columnSorts[col.name]; else columnSorts[col.name] = key;
  store.set('sorts', columnSorts);
  delete columnLimits[col.name];                       // a new sort starts again from its first block
  assign(columns());
  render();
  loadBoard();             // and fetch the right emails for it: oldest first starts at the oldest in Gmail (Paul, 2026-11-12)
}

// Which emails a column loads. Gmail only lists newest first, so a column shows its newest 100, except:
// Oldest first walks the whole list (ids only, 500 a page, cheap) and loads the oldest 100; Unread first
// loads unread ones first and fills up with the newest; Custom dates asks Gmail for that range. No A–Z
// sorts (Paul, 2026-11-12): Gmail can't list by sender or subject, so they'd only sort the loaded emails.
// Scrolling to the bottom of a column loads its next block (Paul, 2026-11-12): each column remembers how many
// it shows for this visit, and the regular refresh keeps that many.
const columnBlock = (col) => (col.archive ? 30 : 100);
const columnLimits = {};
const columnLimit = (col) => columnLimits[col.name] || columnBlock(col);
async function listColumn(col) {
  const max = columnLimit(col);
  const label = col.inbox ? 'INBOX' : state.labelIds[col.name];
  const list = async (extra = {}) => {                 // up to max, a page of at most 500 at a time
    const threads = [];
    let page = '';
    do {
      const r = await api('/threads?' + new URLSearchParams({ maxResults: String(Math.min(500, max - threads.length)), labelIds: label, ...extra, ...(page ? { pageToken: page } : {}) }));
      threads.push(...(r.threads || []));
      page = r.nextPageToken || '';
    } while (page && threads.length < max);
    return { threads, nextPageToken: page || undefined };
  };
  const key = sortOf(col).key;
  const range = key === 'custom' && rangeOf(col);
  if (range) {
    const next = new Date((range.to || isoDay(new Date())) + 'T12:00');
    next.setDate(next.getDate() + 1);                  // Gmail's before: is the day after, not including it
    const slash = (iso) => iso.replace(/-/g, '/');
    return list({ q: `after:${slash(range.from)} before:${slash(isoDay(next))}` });   // after: counts from that day's start
  }
  if (key === 'oldest') {
    const all = [];
    let page = '';
    do {
      const r = await api('/threads?' + new URLSearchParams({ maxResults: '500', labelIds: label, ...(page ? { pageToken: page } : {}) }));
      all.push(...(r.threads || []));
      page = r.nextPageToken || '';
    } while (page);
    return { threads: all.slice(-max), nextPageToken: all.length > max ? 'more' : undefined };
  }
  if (key === 'unread') {
    const unread = await list({ q: 'is:unread' });
    const got = unread.threads || [];
    if (got.length >= max) return unread;
    const rest = await list();
    const seen = new Set(got.map((t) => t.id));
    const threads = [...got, ...(rest.threads || []).filter((t) => !seen.has(t.id))].slice(0, max);
    return { threads, nextPageToken: unread.nextPageToken || rest.nextPageToken || ((rest.threads || []).length + got.length > max ? 'more' : undefined) };
  }
  return list();
}

function openSortMenu(anchor, col) {
  const current = sortOf(col).key;
  openMenu(anchor, [
    { heading: 'Sort' },
    ...SORTS.map((s) => ({ label: s.label, checked: s.key === current, run: () => (s.key === 'custom' ? pickDateRange(col) : setSort(col, s.key)) })),
  ]);
}

// Custom dates (Paul, 2026-11-12): a column shows only emails between two dates, newest first. The end date
// starts as today; left at today it stays "today" from then on. Kept per column in this browser.
const columnRanges = store.get('sortRanges', {});
const isoDay = (d) => d.toLocaleDateString('en-CA');
const rangeOf = (col) => columnRanges[col.name] || null;
function rangeLabel(r) {
  const day = (iso) => new Date(iso + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(iso.slice(0, 4) !== String(new Date().getFullYear()) ? { year: 'numeric' } : {}) });
  return `${day(r.from)} – ${r.to ? day(r.to) : 'today'}`;
}
function pickDateRange(col) {
  const r = rangeOf(col) || {};
  const today = isoDay(new Date());
  const from = el('input', { type: 'date', value: r.from || '', max: today, 'aria-label': 'Start date' });
  const to = el('input', { type: 'date', value: r.to || today, max: today, 'aria-label': 'End date' });
  const err = el('p', { class: 'hint' });
  const dlg = el('dialog', { class: 'ask date-range', 'aria-label': 'Custom dates' });
  const cancel = el('button', { type: 'button' }, 'Cancel');
  const ok = el('button', { type: 'button', class: 'primary' }, 'Show these dates');
  dlg.append(el('h2', {}, `Custom dates for ${col.name}`),
    el('div', { class: 'range-row' }, [el('label', {}, ['From', from]), el('label', {}, ['To', to])]),
    err, el('div', { class: 'ask-buttons' }, [cancel, ok]));
  const shut = () => { dlg.close(); dlg.remove(); };
  cancel.addEventListener('click', shut);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); shut(); });
  ok.addEventListener('click', () => {
    if (!from.value) { err.textContent = 'Pick a start date.'; return; }
    const end = to.value || today;
    if (from.value > end) { err.textContent = 'The start date is after the end date.'; return; }
    columnRanges[col.name] = { from: from.value, to: end === today ? '' : end };
    store.set('sortRanges', columnRanges);
    shut();
    setSort(col, 'custom');
  });
  document.body.append(dlg);
  dlg.showModal();
  from.focus();
}

// ---------- nesting: an email under another email, one level deep ----------
// Gmail has no such idea, so a nested thread carries a hidden label naming its parent thread, the way
// snoozed threads carry one naming their wake time. Labels survive reloads and work on other computers.
// A nest only shows when both emails are in the same column; otherwise the email just stands alone, and
// comes back under its parent if they meet again (e.g. Undo after deleting the parent).
const NEST_PREFIX = 'StediSuite/Nest/';
const NEST_FLAG = 'StediSuite/Nested';
// A card's own label, typed in the strip above its sender. Its text and thread are both in the name of a
// hidden Gmail label, so it follows Paul to other computers; the label is never put on the email itself.
// Named StediSuite/CardLabel/<thread>.<text>: a "/" there would need a sub-folder per card for Gmail to nest it.
const CARD_LABEL_PREFIX = 'StediSuite/CardLabel/';
const encodeCardLabel = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decodeCardLabel = (code) => new TextDecoder().decode(b64urlBytes(code));
const NEST_COLLAPSED = store.get('nestCollapsed', {});
const hiddenLabel = async (name) => { await ensureWorkFolder(name); return api('/labels', { method: 'POST', body: { name, labelListVisibility: 'labelHide', messageListVisibility: 'hide' } }); };
const nestLabelIdsOn = (t) => [...t.labels].filter((l) => state.nestParents.has(l));
const savedParentOf = (t) => {
  if (!t) return null;
  if (state.boardNotes) return state.boardNotes.nests[t.id] || null;
  const l = nestLabelIdsOn(t)[0]; return l ? state.nestParents.get(l) : null;
};

function arrangeNests(cols) {
  state.nestOf = new Map(); state.nestKids = new Map();
  state.board.forEach((list) => {
    const here = new Set(list);
    const parentOf = new Map();
    for (const id of list) {
      const p = savedParentOf(state.threads.get(id));
      if (p && p !== id && here.has(p) && !savedParentOf(state.threads.get(p))) parentOf.set(id, p);
    }
    const kids = new Map();
    for (const id of list) if (parentOf.has(id)) {
      if (!kids.has(parentOf.get(id))) kids.set(parentOf.get(id), []);
      kids.get(parentOf.get(id)).push(id);
    }
    // A nest sits where its best-placed email sorts, so new mail in a nested email brings the nest up.
    const placed = new Set(), out = [];
    for (const id of list) {
      const root = parentOf.get(id) || id;
      if (placed.has(root)) continue;
      placed.add(root);
      out.push(root, ...(kids.get(root) || []));
    }
    list.splice(0, list.length, ...out);
    parentOf.forEach((p, id) => state.nestOf.set(id, p));
    kids.forEach((k, p) => state.nestKids.set(p, k));
  });
}

// Puts thread id under parentId, or takes it out with parentId = null.
async function setNest(id, parentId) {
  const t = state.threads.get(id);
  if (!t) return;
  const oldParent = savedParentOf(t);
  const add = [], remove = state.boardNotes ? [] : nestLabelIdsOn(t);
  if (parentId && state.boardNotes) {
    if (!state.nestFlagId) state.nestFlagId = (await hiddenLabel(NEST_FLAG)).id;
    add.push(state.nestFlagId);
  } else if (parentId) {
    let lab = state.nestLabels.get(parentId);
    if (!lab) {
      lab = (await hiddenLabel(NEST_PREFIX + parentId)).id;
      state.nestLabels.set(parentId, lab); state.nestParents.set(lab, parentId);
    }
    if (!state.nestFlagId) state.nestFlagId = (await hiddenLabel(NEST_FLAG)).id;
    add.push(lab, state.nestFlagId);
    remove.splice(0, remove.length, ...remove.filter((l) => l !== lab));
  } else if (state.nestFlagId && t.labels.has(state.nestFlagId)
    && ![...state.threads.values()].some((x) => savedParentOf(x) === id)) {
    remove.push(state.nestFlagId);
  }
  let notes = null;
  if (state.boardNotes) {     // who is under whom is in the Drive file; the email only carries the Nested flag
    if (parentId) state.boardNotes.nests[id] = parentId; else delete state.boardNotes.nests[id];
    if (!parentId && state.nestFlagId && t.labels.has(state.nestFlagId) && !remove.includes(state.nestFlagId)
      && ![...state.threads.values()].some((x) => savedParentOf(x) === id)) remove.push(state.nestFlagId);
    notes = saveBoardNotes((n) => { if (parentId) n.nests[id] = parentId; else delete n.nests[id]; });
  }
  add.forEach((l) => t.labels.add(l));
  remove.forEach((l) => t.labels.delete(l));
  // Gmail refuses a change with nothing in it (taking an email out of a nest may only touch the Drive file).
  const calls = add.length || remove.length ? [api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: add, removeLabelIds: remove } })] : [];
  if (notes) calls.push(notes);
  const parent = parentId && state.threads.get(parentId);
  if (parent && !parent.labels.has(state.nestFlagId)) {
    parent.labels.add(state.nestFlagId);
    calls.push(api(`/threads/${parentId}/modify`, { method: 'POST', body: { addLabelIds: [state.nestFlagId], removeLabelIds: [] } }));
  }
  // Nobody left under the old parent: its label and flag have no more use.
  if (state.boardNotes && oldParent && oldParent !== parentId && ![...state.threads.values()].some((x) => savedParentOf(x) === oldParent)) {
    const was = state.threads.get(oldParent);
    if (was && state.nestFlagId && !savedParentOf(was) && was.labels.delete(state.nestFlagId)) {
      calls.push(api(`/threads/${oldParent}/modify`, { method: 'POST', body: { addLabelIds: [], removeLabelIds: [state.nestFlagId] } }));
    }
  } else if (oldParent && oldParent !== parentId && ![...state.threads.values()].some((x) => savedParentOf(x) === oldParent)) {
    const lab = state.nestLabels.get(oldParent);
    state.nestLabels.delete(oldParent); state.nestParents.delete(lab);
    const was = state.threads.get(oldParent);
    if (was && state.nestFlagId && was.labels.delete(state.nestFlagId) && !savedParentOf(was)) {
      calls.push(api(`/threads/${oldParent}/modify`, { method: 'POST', body: { addLabelIds: [], removeLabelIds: [state.nestFlagId] } }));
    }
    calls.push(api(`/labels/${lab}`, { method: 'DELETE' }));
  }
  assign(columns());
  render();
  await Promise.all(calls);
}

async function nestWithUndo(id, parentId) {
  const cols = columns();
  const t = state.threads.get(id), parent = state.threads.get(parentId);
  if (!t || !parent) return;
  const prevCol = columnOf(t, cols), parentCol = columnOf(parent, cols), prevParent = state.nestOf.get(id) || null;
  try {
    if (prevCol !== parentCol && !await moveThread(id, parentCol)) return;
    await setNest(id, parentId);
    toast(`Nested under “${parent.subject}”`, { label: 'Undo', run: async () => {
      try {
        await setNest(id, prevParent);
        if (prevCol !== parentCol && prevCol >= 0) await moveThread(id, prevCol);
      } catch (e) { if (!(e instanceof AuthError)) toast('Undo failed: ' + e.message); }
    } });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not nest: ' + e.message);
    await loadBoard();
  }
}

async function unnestWithUndo(id) {
  const parent = state.nestOf.get(id);
  try {
    await setNest(id, null);
    toast('Took it out of the nest', { label: 'Undo', run: () => setNest(id, parent).catch((e) => toast(e.message)) });
  } catch (e) { if (!(e instanceof AuthError)) toast('Could not take it out: ' + e.message); }
}

function toggleNest(id) {
  if (NEST_COLLAPSED[id]) delete NEST_COLLAPSED[id]; else NEST_COLLAPSED[id] = 1;
  store.set('nestCollapsed', NEST_COLLAPSED);
  store.set('newMailNests', store.get('newMailNests', []).filter((x) => x !== id));   // seen: no longer red
  render();
}

// Dropping on the middle of a card nests. A card dragged in from another column has to rest there a
// moment first, because a quick drop anywhere in a column has always meant "move it to this column".
const NEST_HOLD_MS = 500;
const nestHover = { id: null, since: 0 };
function clearNestTarget() {
  nestHover.id = null;
  document.querySelectorAll('.card.nest-target').forEach((c) => c.classList.remove('nest-target'));
}
function nestTargetFor(card, t, colIdx, e) {
  const dragged = state.dragId;
  const parentId = state.nestOf.get(t.id) || t.id;         // onto a nested email = into the same nest
  if (!dragged || dragged === parentId || colIdx < 0 || state.nestKids.has(dragged)) return null;
  if (state.nestOf.get(dragged) === parentId) return null;
  if (state.selected.has(dragged) && state.selected.size > 1) return null;
  const r = card.getBoundingClientRect();
  const where = (e.clientY - r.top) / r.height;
  return where > .2 && where < .8 ? parentId : null;
}

function assign(cols) {
  state.board = cols.map(() => []);
  for (const t of state.threads.values()) {
    const c = columnOf(t, cols);
    if (c >= 0) state.board[c].push(t.id);
  }
  state.board.forEach((list, i) => {
    const { cmp } = sortOf(cols[i]);
    list.sort((a, b) => cmp(state.threads.get(a), state.threads.get(b)));
  });
  arrangeNests(cols);
}

const metadataPath = (id) =>
  `/threads/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Content-Type`;

// Fetch summaries for listed threads whose cached copy is out of date.
// Returns the ids that loaded; threads that vanish mid-load are skipped.
// The board's conversations, remembered in this browser between openings (Paul, 2026-11-16): a new window
// only fetches the ones that changed since (Gmail's historyId says which), instead of every one, five at a
// time. Kept per account, like everything else; nothing leaves the browser.
const THREAD_CACHE_MAX = 1500;
function loadThreadCache() {
  if (state.threads.size) return;
  for (const t of store.get('threadCache', [])) {
    if (t?.id) state.threads.set(t.id, { ...t, labels: new Set(t.labels || []) });
  }
}
// Which Gmail label is which column (and the colour, snooze and nest labels), kept with the saved threads,
// so the board drawn from the saved copy fills every column, not just the Inbox (Paul, 2026-12-02).
function saveLabelCache() {
  store.set('labelCache', { labelIds: state.labelIds, colorIds: state.colorIds, snoozeIds: [...(state.snoozeIds || [])],
    snoozeLabels: state.snoozeLabels || [], nestLabels: [...(state.nestLabels || new Map())], nestFlagId: state.nestFlagId || null,
    boardNotes: state.boardNotes || null });
}
function loadLabelCache() {
  const c = store.get('labelCache', null);
  if (!c) return false;
  Object.assign(state.labelIds, c.labelIds);
  Object.assign(state.colorIds, c.colorIds);
  state.snoozeIds = new Set(c.snoozeIds);
  state.snoozeLabels = c.snoozeLabels;
  state.nestLabels = new Map(c.nestLabels);
  state.nestParents = new Map(c.nestLabels.map(([name, id]) => [id, name]));
  state.nestFlagId = c.nestFlagId;
  state.boardNotes = c.boardNotes || null;
  if (state.boardNotes) state.cardLabels = new Map(Object.entries(state.boardNotes.cards).map(([k, text]) => [k, { id: null, text }]));
  return true;
}
// Draw the board from the saved copy straight away, then bring it up to date from Gmail: coming back from
// StediNote (or opening StediMail) shows your mail at once. Called before the sign-in is even checked;
// a different account or a failed sign-in replaces it (Paul, 2026-12-02).
let drewSaved = false;
function drawSaved() {
  if (drewSaved || !state.me) return;
  loadThreadCache();
  if (!state.threads.size || !loadLabelCache()) return;
  drewSaved = true;
  try {
    applyColumnWidth(settings.colWidth);
    show('board');
    assign(columns());
    render();
  } catch { /* the fresh load draws it */ }
}
function saveThreadCache() {
  const keep = [...state.threads.values()].sort((a, b) => b.date - a.date).slice(0, THREAD_CACHE_MAX)
    .map((t) => ({ ...t, labels: [...t.labels] }));
  store.set('threadCache', keep);
}

async function fetchSummaries(listed) {
  const ok = new Set(listed.map((t) => t.id));
  const stale = listed.filter((t) => state.threads.get(t.id)?.historyId !== t.historyId);
  if (stale.length > 10) setStatus(`Loading ${stale.length} conversations…`);
  await mapLimit(stale, 5, async (item) => {
    try {
      state.threads.set(item.id, summarize(await api(metadataPath(item.id))));
    } catch (e) {
      if (e instanceof AuthError) throw e;
      ok.delete(item.id);
    }
  });
  return ok;
}

// Show a search, or a sidebar folder, as the extra column left of the board.
// Gmail leaves Spam and Trash out of a search unless told to include them.
const searchesSpamTrash = (q) => /(^|\s)in:(anywhere|trash|spam)(\s|$)/i.test(q);

async function runSearch(q, folder) {
  q = (q || '').trim();
  if (q && !folder) rememberSearch(q);
  if (!q && !folder) { clearSearch(); return; }
  const seq = ++state.searchSeq;
  state.folder = folder ? folder.name : null;
  if (folder) $('#search').value = '';
  renderSidebar();
  setStatus(folder ? 'Loading…' : 'Searching…');
  try {
    const p = new URLSearchParams({ maxResults: '50' });
    if (folder?.q || q) p.set('q', folder?.q || q);
    if (folder?.label) p.set('labelIds', folder.label);
    if (folder?.spamTrash || searchesSpamTrash(q)) p.set('includeSpamTrash', 'true');
    const r = await api('/threads?' + p);
    const listed = r.threads || [];
    const ok = await fetchSummaries(listed);
    if (seq !== state.searchSeq) return; // a newer search or folder click won
    state.searchArgs = { q, folder };
    state.search = {
      q, title: folder?.name,
      ids: listed.map((t) => t.id).filter((id) => ok.has(id)),
      more: !!r.nextPageToken,
    };
    assign(columns());
    render();
    $('#board').scrollLeft = 0;
    setStatus('');
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not load: ' + e.message);
    setStatus('');
  }
}

function clearSearch() {
  state.searchSeq++;
  state.search = null;
  state.searchArgs = null;
  state.folder = null;
  if (state.selectAll?.key < 0) state.selectAll = null;
  $('#search').value = '';
  render();
  renderSidebar();
}

// Sending a draft finishes the job it was opened for, so the Drafts column closes with it.
function closeDraftsFolder() {
  if (state.searchArgs?.folder?.label === 'DRAFT') clearSearch();
}

// ---------- selection & bulk actions ----------
// Column keys: board column index, or -1 for the search/folder column.

function columnThreadIds(key) {
  return key < 0 ? state.search?.ids || [] : state.board[key] || [];
}

function toggleSelect(id) {
  state.selectAll = null;
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  render();
}

function toggleColumnSelect(key) {
  const ids = columnThreadIds(key);
  const all = ids.length > 0 && ids.every((id) => state.selected.has(id));
  state.selectAll = null;
  for (const id of ids) if (all) state.selected.delete(id); else state.selected.add(id);
  render();
}

function clearSelection() {
  state.selected.clear();
  state.selectAll = null;
  render();
}

// The column whose cards are exactly the current selection, if any.
function fullySelectedColumn() {
  const keys = [...(state.search ? [-1] : []), ...state.board.map((_, i) => i)];
  return keys.find((k) => {
    const ids = columnThreadIds(k);
    return ids.length && ids.length === state.selected.size && ids.every((id) => state.selected.has(id));
  });
}

const searchLabel = (name) => name.toLowerCase().replace(/[\s/]+/g, '-');

// What "everything in this column" means as a Gmail query.
function columnScope(key) {
  if (key < 0) {
    const { q, folder } = state.searchArgs;
    return { q: folder?.q || q || '', labelIds: folder?.label, spamTrash: folder?.spamTrash || searchesSpamTrash(q || ''), name: state.search.title || `“${q}”` };
  }
  const cols = columns();
  const col = cols[key];
  if (col.inbox) {
    const others = cols.slice(1).map((c) => `-label:${searchLabel(labelNameOf(c.name))}`).join(' ');
    return { q: `in:inbox ${others}`.trim(), name: col.name };
  }
  return { labelIds: state.labelIds[col.name], name: col.name };
}

function scopeParams(s, max, pageToken) {
  const p = new URLSearchParams({ maxResults: String(max) });
  if (s.q) p.set('q', s.q);
  if (s.labelIds) p.set('labelIds', s.labelIds);
  if (s.spamTrash) p.set('includeSpamTrash', 'true');
  if (pageToken) p.set('pageToken', pageToken);
  return p;
}

async function scopeTotal(s) {
  if (s.labelIds && !s.q) {
    const l = await api(`/labels/${encodeURIComponent(s.labelIds)}`);
    return { n: l.threadsTotal, exact: true };
  }
  const r = await api('/threads?' + scopeParams(s, 1));
  return { n: r.resultSizeEstimate || 0, exact: false };
}

function selectAllMatching(key) {
  const scope = columnScope(key);
  state.selectAll = { key, scope, total: null };
  renderBulk();
  scopeTotal(scope).then((total) => {
    if (state.selectAll?.scope === scope) { state.selectAll.total = total; renderBulk(); }
  }).catch((e) => { if (!(e instanceof AuthError)) toast(e.message); });
}

async function listAllMessageIds(scope) {
  const ids = [];
  let pageToken;
  do {
    const r = await api('/messages?' + scopeParams(scope, 500, pageToken));
    for (const m of r.messages || []) ids.push(m.id);
    pageToken = r.nextPageToken;
    setStatus(`Finding conversations… ${ids.length.toLocaleString()}`);
  } while (pageToken && ids.length < 100000);
  return ids;
}

async function batchModify(ids, add, remove) {
  for (let i = 0; i < ids.length; i += 1000) {
    setStatus(`Updating… ${Math.min(i + 1000, ids.length).toLocaleString()} of ${ids.length.toLocaleString()}`);
    await api('/messages/batchModify', {
      method: 'POST',
      body: { ids: ids.slice(i, i + 1000), addLabelIds: add, removeLabelIds: remove },
    });
  }
}

async function bulkChange(action, arg) {
  const cols = columns();
  const boardLabels = cols.slice(1).map((c) => state.labelIds[c.name]);
  const fromSpamTrash = state.selectAll?.scope.spamTrash || state.searchArgs?.folder?.spamTrash;
  if (action === 'archive') return { add: [], remove: ['INBOX', ...boardLabels], verb: 'Archived' };
  if (action === 'move') {
    const target = cols[arg];
    const tl = state.labelIds[target.name];
    return {
      add: [...(target.inbox ? [] : [tl]), ...(target.archive ? [] : ['INBOX'])],
      remove: [...boardLabels.filter((l) => l !== tl), ...(target.archive ? ['INBOX'] : []), ...(state.snoozeIds || []), ...(state.snoozeFlagId ? [state.snoozeFlagId] : []),
        ...(fromSpamTrash ? ['SPAM', 'TRASH'] : [])],
      verb: `Moved to ${target.name}`,
    };
  }
  if (action === 'labels') return arg;
  if (action === 'color') {
    const add = arg ? [await colorLabelId(arg)] : [];
    return { add, remove: Object.values(state.colorIds).filter((l) => !add.includes(l)), verb: arg ? `Colored ${arg.name}` : 'Color removed' };
  }
  return {
    spam: { add: ['SPAM'], remove: ['INBOX'], verb: 'Reported as spam' },
    trash: { add: ['TRASH'], remove: [], verb: 'Moved to Trash' },
    read: { add: [], remove: ['UNREAD'], verb: 'Marked read' },
    unread: { add: ['UNREAD'], remove: [], verb: 'Marked unread' },
  }[action];
}

async function refreshAfterBulk() {
  if (state.searchArgs) await runSearch(state.searchArgs.q, state.searchArgs.folder);
  await loadBoard();
}

async function runBulk(action, arg) {
  const all = state.selectAll;
  if (action === 'trash' && (all ? all.scope.labelIds === 'TRASH' : state.searchArgs?.folder?.label === 'TRASH')) {
    return bulkDeleteForever(all);
  }
  // Everything in a labelled column (not the Inbox, not a search), so deleting it all closes the column
  // too (Paul, 2026-11-03: "if I select all in a labeled column and delete everything, I want the column
  // to close").
  const whole = all ? all.key : (() => {
    const k = fullySelectedColumn();
    return k !== undefined && !(k < 0 ? state.search?.more : state.more[k]) ? k : undefined;
  })();
  // Moving to Trash never asks; only deleting forever does (Paul, 2026-12-11). Undo brings it back.
  // The email open in the reader is among those going to Trash: it closes too, as one deleted alone does
  // (Paul, 2026-12-11: select all in Purchases, delete, and the open email stayed up). Known now, before
  // the board is read again.
  const closesOpen = action === 'trash' && state.openId != null
    && (all ? columnThreadIds(all.key).includes(state.openId) : state.selected.has(state.openId));
  try {
    const change = await bulkChange(action, arg);
    let count;
    let undo, redoIt;
    if (all) {
      const t = all.total;
      const howMany = t ? `${t.exact ? '' : 'about '}${t.n.toLocaleString()}` : 'all';
      if (action !== 'trash' && !await askConfirm(`${change.verb}: ${howMany} conversations in ${all.scope.name}. Continue?`, change.verb)) return;
      const ids = await listAllMessageIds(all.scope);
      await batchModify(ids, change.add, change.remove);
      count = t ? t.n : ids.length;
      undo = () => batchModify(ids, change.remove, change.add);
      redoIt = () => batchModify(ids, change.add, change.remove);
    } else {
      const ids = [...state.selected];
      if (action === 'move' || action === 'archive') {   // a nest moves together
        for (const id of [...ids]) for (const k of state.nestKids.get(id) || []) if (!ids.includes(k)) ids.push(k);
      }
      const modify = (add, remove) => mapLimit(ids, 5, (id) =>
        api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: add, removeLabelIds: remove } }));
      setStatus('Updating…');
      await modify(change.add, change.remove);
      count = ids.length;
      undo = () => modify(change.remove, change.add);
      redoIt = () => modify(change.add, change.remove);
    }
    clearSelection();
    setStatus('');
    if (closesOpen && state.openId != null) closeReader();
    await refreshAfterBulk();
    toast(`${change.verb}: ${count.toLocaleString()} conversation${count === 1 ? '' : 's'}`, {
      label: 'Undo',
      run: async () => {
        try { await undo(); setStatus(''); await refreshAfterBulk(); }
        catch (e) { if (!(e instanceof AuthError)) toast('Undo failed: ' + e.message); }
      },
      redo: async () => { await redoIt(); await refreshAfterBulk(); },
    });
    // Its Undo (and Ctrl+Z) brings the column back; the next one brings the emails back.
    // Asked first, column and project separately (Paul, 2026-12-07: "keep" in the project question was
    // taken for the column, which closed anyway).
    if (action === 'trash' && whole > 0 && whole < columns().length) {
      const colName = settings.columns[whole - 1];
      if (await askConfirm(`“${colName}” is empty now.\n\nRemove the column too, or keep it?`,
        'Remove the column', { cancelLabel: 'Keep the column', danger: false })) await removeColumn(whole, true);
    }
    // A sidebar folder or search (Promotions, …) shown as the left column: emptied, it closes too.
    if (action === 'trash' && whole < 0 && state.search) clearSearch();
  } catch (e) {
    setStatus('');
    if (!(e instanceof AuthError)) toast('Could not update: ' + e.message);
  }
}

// Spam or Trash with nothing left in it: its column goes too.
function closeEmptiedFolder() {
  const label = state.searchArgs?.folder?.label;
  if ((label === 'SPAM' || label === 'TRASH') && !state.search?.ids.length && !state.search?.more) clearSearch();
}

async function bulkDeleteForever(all) {
  if (!all) {
    if (await deleteForever([...state.selected])) clearSelection();
    return;
  }
  const t = all.total;
  const howMany = t ? `${t.exact ? '' : 'about '}${t.n.toLocaleString()}` : 'all';
  if (!await askConfirm(`Delete ${howMany} conversations in ${all.scope.name} forever? This can't be undone.`, 'Delete forever')) return;
  const closesOpen = state.openId != null && columnThreadIds(all.key).includes(state.openId);   // as in runBulk
  try {
    const ids = await listAllMessageIds(all.scope);
    for (let i = 0; i < ids.length; i += 1000) {
      setStatus(`Deleting… ${Math.min(i + 1000, ids.length).toLocaleString()} of ${ids.length.toLocaleString()}`);
      await eraseApi('/messages/batchDelete', { method: 'POST', body: { ids: ids.slice(i, i + 1000) } });
    }
    clearSelection();
    setStatus('');
    if (closesOpen && state.openId != null) closeReader();
    await refreshAfterBulk();
    closeEmptiedFolder();
    toast(`Deleted forever: ${ids.length.toLocaleString()} messages`);
  } catch (e) {
    setStatus('');
    if (!(e instanceof AuthError)) toast('Could not delete: ' + e.message);
  }
}

// Spam's "Delete all spam" and Trash's "Empty trash" buttons removed (Paul, 2026-11-17).

function linkButton(text, run) {
  const b = el('button', { class: 'link-btn' }, text);
  b.addEventListener('click', run);
  return b;
}

function renderBulk() {
  const bar = $('#bulk');
  const n = state.selected.size;
  $('#board').classList.toggle('selecting', n > 0);
  if (!n) { bar.hidden = true; document.body.style.removeProperty('--bulk-room'); return; }
  const cols = columns();
  const all = state.selectAll;
  const info = el('span', { class: 'bulk-info' });
  if (all) {
    const t = all.total;
    info.append(t
      ? `All ${t.exact ? '' : 'about '}${t.n.toLocaleString()} conversations in ${all.scope.name} are selected. `
      : `Counting conversations in ${all.scope.name}… `,
    linkButton('Select only these', () => { state.selectAll = null; renderBulk(); }));
  } else {
    info.append(`${n} selected`);
    const full = fullySelectedColumn();
    if (full !== undefined && (full < 0 ? state.search?.more : state.more[full])) {
      info.append(' · ', linkButton(`Select all conversations in ${columnScope(full).name}`, () => selectAllMatching(full)));
    }
  }
  const move = el('select', { 'aria-label': 'Move to column' }, [
    el('option', { value: '' }, 'Move to…'),
    ...cols.map((c, i) => el('option', { value: String(i) }, c.name)),
  ]);
  move.addEventListener('change', () => { if (move.value !== '') runBulk('move', Number(move.value)); });
  const act = (label, action) => { const b = el('button', {}, label); b.addEventListener('click', () => runBulk(action)); return b; };
  const close = el('button', { class: 'icon-btn', title: 'Clear selection', 'aria-label': 'Clear selection' }, '✕');
  close.addEventListener('click', clearSelection);
  bar.replaceChildren(info, el('div', { class: 'bulk-actions' }, [
    move, act('Archive', 'archive'), act(state.searchArgs?.folder?.label === 'TRASH' ? 'Delete forever' : 'Delete', 'trash'),
    act('Mark read', 'read'), act('Mark unread', 'unread'), close,
  ]));
  bar.hidden = false;
  // Just under the top bar, with the columns moved down by its height so their buttons stay in view (Paul, 2026-12-02).
  bar.style.top = Math.round($('header.bar').getBoundingClientRect().bottom + 8) + 'px';
  document.body.style.setProperty('--bulk-room', Math.ceil(bar.getBoundingClientRect().height + 8) + 'px');
}

function checkbox(label, checked, onChange) {
  const box = el('input', { type: 'checkbox', class: 'pick', 'aria-label': label, title: label, draggable: 'false' });
  box.checked = checked;
  box.addEventListener('click', (e) => e.stopPropagation());
  box.addEventListener('change', onChange);
  return box;
}

function columnCheckbox(key) {
  const ids = columnThreadIds(key);
  const picked = ids.filter((id) => state.selected.has(id)).length;
  const box = checkbox('Select all in this column', ids.length > 0 && picked === ids.length, () => toggleColumnSelect(key));
  box.indeterminate = picked > 0 && picked < ids.length;
  return box;
}

// ---------- sidebar ----------

const FOLDERS = [
  { name: 'Inbox', icon: 'inbox', label: 'INBOX', count: 'unread', board: true },
  { name: 'Snoozed', icon: 'clock', q: 'in:snoozed' },                     // Gmail's own snoozes only
  // Mailboard's snoozes only (the "Mailboard Snoozed" label, plus the wake-time labels in case it was removed)
  { name: 'Mailboard Snoozed', icon: 'clock', get q() { return ['label:mailboard-snoozed', ...(state.snoozeLabels || []).map((l) => 'label:' + l.name.toLowerCase().replace(/[/\s]/g, '-'))].join(' OR '); } },
  { name: 'Sent', icon: 'send', label: 'SENT' },
  { name: 'Drafts', icon: 'draft', label: 'DRAFT', count: 'total' },
  { name: 'All Mail', icon: 'allmail' },
  { name: 'Spam', icon: 'spam', label: 'SPAM', count: 'unread', spamTrash: true },
  { name: 'Trash', icon: 'trash', label: 'TRASH', spamTrash: true },
  { name: 'Purchases', icon: 'bag', q: 'category:purchases' },
  // Gmail's own search, like Purchases: the CATEGORY_PROMOTIONS label filter came back empty (Paul, 2026-11-03);
  // the label is still used for the unread count.
  { name: 'Promotions', icon: 'offer', q: 'category:promotions', countLabel: 'CATEGORY_PROMOTIONS', count: 'unread' },
  { name: 'Starred', icon: 'star', label: 'STARRED' },
  { name: 'Important', icon: 'important', label: 'IMPORTANT' },
  { name: 'Scheduled', icon: 'clock', q: 'in:scheduled' },
];

async function loadCounts() {
  const ids = [
    ...FOLDERS.filter((f) => f.count).map((f) => f.countLabel || f.label),
    ...state.userLabels.slice(0, 40).map((l) => l.id),
  ];
  const got = await Promise.all(ids.map((id) =>
    api(`/labels/${encodeURIComponent(id)}`).catch((e) => { if (e instanceof AuthError) throw e; return null; })));
  for (const l of got) if (l) state.labelCounts[l.id] = l;
  renderSidebar();
}

// Gmail doesn't let apps hide its system folders, so that choice is kept per browser.
const hiddenFolders = new Set(store.get('hiddenFolders', []));

function navItem(name, iconName, n, active, onClick, onMenu, iconColor, onDrop) {
  const main = el('button', { class: 'nav-main' }, [
    icon(iconName), el('span', { class: 'nav-name' }, name), n ? el('span', { class: 'n' }, n.toLocaleString()) : null,
  ]);
  if (iconColor) main.firstChild.style.fill = iconColor;
  main.addEventListener('click', onClick);
  const row = el('div', { class: 'nav-item' + (active ? ' active' : '') + (n ? ' has-count' : '') }, [main]);
  if (onMenu) {
    const more = el('button', { class: 'nav-menu', title: 'Options', 'aria-label': `Options for ${name}` }, '⋮');
    more.addEventListener('click', (e) => { e.stopPropagation(); onMenu(more); });
    row.append(more);
  }
  if (onDrop) {
    row.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes(COLUMN_DRAG)) return;
      e.preventDefault();
      row.classList.add('drop');
    });
    row.addEventListener('dragleave', (e) => { if (!row.contains(e.relatedTarget)) row.classList.remove('drop'); });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drop');
      state.dragging = false;
      const id = e.dataTransfer.getData('text/plain');
      if (id) onDrop(id);
    });
  }
  return row;
}

// Add/remove labels on one thread, with undo.
async function labelThread(id, add, remove, verb) {
  const t = state.threads.get(id);
  if (!t) return;
  const apply = async (a, r) => {
    a.forEach((l) => t.labels.add(l));
    r.forEach((l) => t.labels.delete(l));
    assign(columns());
    render();
    refreshReaderActions(id);
    await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: a, removeLabelIds: r } });
  };
  try {
    await apply(add, remove);
    toast(verb, { label: 'Undo', run: () => apply(remove, add).catch((e) => toast(e.message)), redo: () => apply(add, remove) });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not update: ' + e.message);
  }
}

// Dropping a card on a sidebar folder or label, Gmail-style. Returns null
// for folders that can't take a drop (Sent, Drafts, Snoozed, …).
function navDropHandler(target) {
  const many = (id) => state.selected.has(id) && state.selected.size > 1 && !state.selectAll;
  const pick = (one, bulk) => (id) => (many(id) ? runBulk(...bulk) : one(id));
  const addLabel = (labelId, verb, move) => {
    // Off the board's columns, but never out of Gmail's Inbox: StediMail doesn't rearrange a tester's
    // Gmail inbox (Paul's rule). Only Archive takes an email out of the Inbox.
    const offBoard = () => columns().slice(1).map((c) => state.labelIds[c.name]).filter((l) => l !== labelId);
    return pick(
      (id) => {
        const t = state.threads.get(id);
        const remove = move && t ? offBoard().filter((l) => t.labels.has(l)) : [];
        return labelThread(id, [labelId], remove, verb);
      },
      ['labels', { add: [labelId], remove: move ? offBoard() : [], verb }],
    );
  };
  if (target.userLabel) return addLabel(target.userLabel.id, `Labelled “${target.userLabel.name}”. It stays in your Gmail Inbox.`, true);
  switch (target.name) {
    case 'Inbox': return pick((id) => moveWithUndo(id, 0), ['move', 0]);
    case 'All Mail': return pick(archiveThread, ['archive']);
    case 'Spam': return pick(spamThread, ['spam']);
    case 'Trash': return pick(trashThread, ['trash']);
    case 'Starred': return addLabel('STARRED', 'Starred', false);
    case 'Important': return addLabel('IMPORTANT', 'Marked important', false);
    default: return null;
  }
}

function navToggle(open, onClick) {
  const b = el('button', { class: 'nav-toggle' }, [el('span', { class: 'chev' }, open ? '⌃' : '⌄'), open ? 'Less' : 'More']);
  b.addEventListener('click', onClick);
  return b;
}

function renderSidebar() {
  const nav = $('#sidebar');
  if (!nav) return;
  const counts = state.labelCounts;

  const folderRow = (f) => {
    const c = (f.countLabel || f.label) && counts[f.countLabel || f.label];
    const n = !c ? 0 : f.count === 'total' ? c.messagesTotal : f.count === 'unread' ? c.threadsUnread : 0;
    const active = f.board ? !state.search : state.folder === f.name;
    return navItem(f.name, f.icon, n, active, () => (f.board ? clearSearch() : runSearch('', f)),
      f.board ? null : (anchor) => openFolderMenu(anchor, f), null, navDropHandler(f));
  };
  const shownFolders = FOLDERS.filter((f) => f.board || !hiddenFolders.has(f.name));
  const moreFolders = FOLDERS.filter((f) => !f.board && hiddenFolders.has(f.name));

  const unreadOf = (l) => counts[l.id]?.threadsUnread || 0;
  const labelShown = (l) => l.labelListVisibility === 'labelShowIfUnread' ? unreadOf(l) > 0 : l.labelListVisibility !== 'labelHide';
  const labelRow = (l) => navItem(l.name, 'label', unreadOf(l), state.folder === l.name,
    () => runSearch('', { name: l.name, label: l.id }), (anchor) => openLabelMenu(anchor, l), l.color?.backgroundColor,
    navDropHandler({ userLabel: l }));
  const shownLabels = state.userLabels.filter(labelShown);
  const moreLabels = state.userLabels.filter((l) => !labelShown(l));

  const add = el('button', { class: 'icon-btn', title: 'Create new label', 'aria-label': 'Create new label' }, '+');
  add.addEventListener('click', () => createLabel(''));

  nav.replaceChildren(...[ // null = a toggle that isn't needed; replaceChildren would print it as "null"
    ...shownFolders.map(folderRow),
    ...(state.navMore ? moreFolders.map(folderRow) : []),
    moreFolders.length ? navToggle(state.navMore, () => { state.navMore = !state.navMore; store.set('navMore', state.navMore); renderSidebar(); }) : null,
    el('div', { class: 'nav-item nav-demo' }, [el('a', { class: 'nav-main', href: '/videos/', target: '_blank' }, [icon('play'), el('span', { class: 'nav-name' }, 'Demo videos')])]),
    (() => {
      const b = el('button', { class: 'nav-main' }, [icon('trash'), el('span', { class: 'nav-name' }, 'Guided Inbox Cleanup')]);
      b.addEventListener('click', openCleanup);
      return el('div', { class: 'nav-item nav-demo nav-cleanup' }, [b]);
    })(),
    el('div', { class: 'nav-head' }, [el('span', {}, 'Labels'), add]),
    ...shownLabels.map(labelRow),
    ...(state.labelsMore ? moreLabels.map(labelRow) : []),
    moreLabels.length ? navToggle(state.labelsMore, () => { state.labelsMore = !state.labelsMore; store.set('labelsMore', state.labelsMore); renderSidebar(); }) : null,
  ].filter(Boolean));
}

// ----- sidebar menus -----

function placePopup(pop, anchor) {
  const r = anchor.getBoundingClientRect();
  pop.style.top = Math.max(8, Math.min(r.bottom + 4, innerHeight - pop.offsetHeight - 8)) + 'px';
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + 'px';
}

function closeMenu() { $('#menu')?.remove(); }

// items: { heading } | { sep: true } | { swatches: true, current, run(color|null) } | { label, checked, run }
function openMenu(anchor, items) {
  closeMenu();
  closeColorPicker();
  const menu = el('div', { class: 'menu', id: 'menu', role: 'menu' });
  const pick = (run) => (e) => { e.stopPropagation(); closeMenu(); run(); };
  for (const it of items) {
    if (it.sep) menu.append(el('hr'));
    else if (it.heading) menu.append(el('div', { class: 'menu-head' }, it.heading));
    else if (it.swatches) {
      const row = el('div', { class: 'menu-swatches' });
      for (const c of [...COLORS, null]) {
        const b = el('button', {
          class: 'swatch' + (c ? '' : ' none') + (c && c.bg === it.current ? ' current' : ''),
          title: c ? c.name : 'No color', 'aria-label': c ? c.name : 'No color', style: c ? `--swatch:${c.bg}` : null,
        }, c ? null : '✕');
        b.addEventListener('click', pick(() => it.run(c)));
        row.append(b);
      }
      menu.append(row);
    } else if (it.icons) {                              // a row of icon buttons (Paul, 2026-11-19)
      const row = el('div', { class: 'menu-icons' });
      for (const x of it.icons) {
        const b = el('button', { class: 'menu-icon', role: 'menuitem', title: x.label, 'aria-label': x.label }, icon(x.icon));
        b.addEventListener('click', x.keepOpen ? (e) => { e.stopPropagation(); x.run(b); } : pick(() => x.run(b)));
        row.append(b);
      }
      menu.append(row);
    } else if (it.link) {                               // a link-looking item, in the board's label green
      const b = el('button', { class: 'menu-link', role: 'menuitem' }, it.link);
      b.addEventListener('click', pick(it.run));
      menu.append(b);
    } else {
      const b = el('button', { class: 'menu-item', role: 'menuitem' }, [el('span', { class: 'tick' }, it.checked ? '✓' : ''), it.label]);
      b.addEventListener('click', pick(it.run));
      menu.append(b);
    }
  }
  document.body.append(menu);
  placePopup(menu, anchor);
  menu.querySelector('button')?.focus();
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }));
}

function openFolderMenu(anchor, f) {
  const set = (hide) => {
    if (hide) hiddenFolders.add(f.name); else hiddenFolders.delete(f.name);
    store.set('hiddenFolders', [...hiddenFolders]);
    renderSidebar();
  };
  const hidden = hiddenFolders.has(f.name);
  openMenu(anchor, [
    { heading: 'In label list' },
    { label: 'Show', checked: !hidden, run: () => set(false) },
    { label: 'Hide', checked: hidden, run: () => set(true) },
  ]);
}

function openLabelMenu(anchor, l) {
  const list = l.labelListVisibility || 'labelShow';
  const msgs = l.messageListVisibility || 'show';
  openMenu(anchor, [
    { heading: 'Label color' },
    { swatches: true, current: l.color?.backgroundColor, run: (c) => setLabelColor(l, c) },
    { sep: true },
    { heading: 'In label list' },
    { label: 'Show', checked: list === 'labelShow', run: () => patchLabel(l, { labelListVisibility: 'labelShow' }) },
    { label: 'Show if unread', checked: list === 'labelShowIfUnread', run: () => patchLabel(l, { labelListVisibility: 'labelShowIfUnread' }) },
    { label: 'Hide', checked: list === 'labelHide', run: () => patchLabel(l, { labelListVisibility: 'labelHide' }) },
    { sep: true },
    { heading: 'In message list' },
    { label: 'Show', checked: msgs === 'show', run: () => patchLabel(l, { messageListVisibility: 'show' }) },
    { label: 'Hide', checked: msgs === 'hide', run: () => patchLabel(l, { messageListVisibility: 'hide' }) },
    { sep: true },
    ...(columnOfLabel(l) ? [
      { label: `Rename “${columnOfLabel(l)}” column…`, run: () => renameBoardColumn(columnOfLabel(l), l) },
      { label: `Remove “${columnOfLabel(l)}” column`, run: () => removeColumn(settings.columns.indexOf(columnOfLabel(l)) + 1) },
    ] : [
      { label: 'Edit', run: () => renameUserLabel(l) },
      { label: 'Remove label', run: () => removeUserLabel(l) },
    ]),
    { label: 'Add sublabel', run: () => createLabel(l.name + '/') },
  ]);
}

// Rename a board column from its label's menu: same path as Settings, so the Gmail label
// and the StediTask project follow the new name.
async function renameBoardColumn(name, l) {
  let to = prompt('Rename column', name)?.trim();
  if (!to || to === name) return;
  if (!isOwnLabel(name)) to = to.replace(/\//g, '-');
  const others = [settings.inboxName, ...settings.columns.filter((n) => n !== name)].map((n) => n.toLowerCase());
  if (others.includes(to.toLowerCase())) { toast(`There's already a “${to}” column.`); return; }
  const wasShowing = state.folder === l.name;
  await applySettings({
    inboxName: settings.inboxName,
    cols: settings.columns.map((n) => ({ name: n === name ? to : n, orig: n })),
    clientId: settings.clientId,
  });
  if (!settings.columns.includes(to)) return;          // the rename failed (applySettings said so)
  const newLabel = labelNameOf(to);
  storeUserLabel({ ...l, name: newLabel });
  if (wasShowing) state.folder = newLabel;
}

function columnOfLabel(l) {
  return settings.columns.find((c) => labelNameOf(c) === l.name) || null;
}

function storeUserLabel(updated) {
  const i = state.userLabels.findIndex((x) => x.id === updated.id);
  if (i >= 0) state.userLabels[i] = { ...state.userLabels[i], ...updated };
  else state.userLabels.push(updated);
  state.userLabels.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  renderSidebar();
}

async function patchLabel(l, body) {
  try {
    storeUserLabel(await api(`/labels/${l.id}`, { method: 'PATCH', body }));
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not change label: ' + e.message);
  }
}

async function setLabelColor(l, c) {
  if (c) {
    const textColor = ['Orange', 'Yellow', 'Pink'].includes(c.name) ? '#000000' : '#ffffff';
    return patchLabel(l, { color: { backgroundColor: c.bg, textColor } });
  }
  // A full update without a color clears it.
  try {
    const { id, name, labelListVisibility, messageListVisibility } = l;
    const updated = await api(`/labels/${id}`, { method: 'PUT', body: { id, name, labelListVisibility, messageListVisibility } });
    state.userLabels = state.userLabels.filter((x) => x.id !== id);
    storeUserLabel(updated);
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not change label: ' + e.message);
  }
}

async function renameUserLabel(l) {
  const name = prompt('Rename label', l.name)?.trim();
  if (!name || name === l.name) return;
  const wasShowing = state.folder === l.name;
  await patchLabel(l, { name });
  if (wasShowing) state.folder = name;
}

// ---------- Feedback: a tester's bug report or request ----------
// Goes to StediSuite's drop box (a Google Apps Script on the StediSuite account, ~/Work/stedisuite-reports),
// which files it in the StediSuite inbox as an email from "StediSuite reports" (Paul, 2026-12-06: not from the
// tester's own Gmail any more). Shows exactly what is sent before sending; no email content is included, only
// what the tester types, the technical details listed, their address for a reply, and any screenshot they attach.
const DROP_BOX = 'https://script.google.com/macros/s/AKfycbwVI4zFlV77lpJitA5cgtO5mzkTMeOVMVHIPhcpSa4b-OP9_IaGGoWsP-Cyf21M8k2bhQ/exec';

// Send one report to the drop box. Plain text, so the browser sends it straight away without asking first.
async function sendToDropBox(report) {
  const r = await fetch(DROP_BOX, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(report) });
  const answer = await r.json().catch(() => null);
  if (!answer?.ok) throw new Error(answer?.error || `the report box answered ${r.status}`);
  return answer.id;
}

function fileBase64(file) {
  return new Promise((done, fail) => {
    const rd = new FileReader();
    rd.onload = () => done(String(rd.result).split(',')[1] || '');
    rd.onerror = () => fail(rd.error);
    rd.readAsDataURL(file);
  });
}
const REPORT_SHOT_LIMIT = 10e6;
const SCREENSHOT_SETTLE_MS = 500;   // the browser's share window has to finish closing
const recentErrors = [];
window.addEventListener('error', (e) => { recentErrors.push(`${new Date().toISOString()} ${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`); recentErrors.splice(0, recentErrors.length - 10); });
window.addEventListener('unhandledrejection', (e) => { recentErrors.push(`${new Date().toISOString()} ${e.reason?.message || e.reason}`); recentErrors.splice(0, recentErrors.length - 10); });

function appVersion() {
  return document.querySelector('script[src^="app.js"]')?.getAttribute('src').split('v=')[1] || 'unknown';
}

function reportDetails() {
  return [
    `StediMail version: ${appVersion()}`,
    `Address: ${location.origin}`,
    `Browser: ${navigator.userAgent}`,
    `Screen: ${screen.width}×${screen.height}, window ${innerWidth}×${innerHeight}, zoom ${Math.round(devicePixelRatio * 100)}%`,
    `Columns: ${settings.columns.length} (${settings.columns.filter(isOwnLabel).length} of them your own labels)`,
    `Time: ${new Date().toString()}`,
    `Recent errors: ${recentErrors.length ? '\n  ' + recentErrors.join('\n  ') : 'none'}`,
  ].join('\n');
}

function openReport() {
  // Feedback pressed while StediTask is showing is StediTask's feedback (Paul, 2026-12-06).
  const appName = document.body.classList.contains('tasks-on') ? 'StediTask' : 'StediMail';
  // The page map (pagemap.js, Paul 2026-12-10): this screen's layout with every word of mail, names and labels
  // replaced by x's, taken now, before this window opens over it. Lets the helper that fixes reports try its fix.
  const pageMap = (window.stediPageMap ? stediPageMap({ app: appName, version: appVersion(), mode: 'own', sources: ['app.js', 'index.html'] }) : Promise.resolve(null))
    .catch(() => null);
  const dlg = el('dialog', { class: 'report', 'aria-label': 'Feedback' });
  let kind = null;
  const close = () => { dlg.close(); dlg.remove(); };
  const choose = () => {
    const wrong = el('button', { type: 'button', class: 'big-choice' }, 'Something’s wrong');
    const want = el('button', { type: 'button', class: 'big-choice' }, 'I have a request');
    const cancel = el('button', { type: 'button' }, 'Cancel');
    wrong.addEventListener('click', () => { kind = 'issue'; write(); });
    want.addEventListener('click', () => { kind = 'request'; write(); });
    cancel.addEventListener('click', close);
    dlg.replaceChildren(el('h2', {}, 'Feedback'), el('div', { class: 'big-choices' }, [wrong, want]),
      el('div', { class: 'ask-buttons' }, [cancel]));
  };
  const write = () => {
    const text = el('textarea', { rows: '6', 'aria-label': kind === 'issue' ? 'What went wrong' : 'What you would like',
      placeholder: kind === 'issue' ? 'What happened, and what did you expect? (Tap the microphone to speak.)'
        : `What would you like ${appName} to do? (Tap the microphone to speak.)` });
    const details = reportDetails();
    const show = el('details', {}, [el('summary', {}, 'What else is sent (no emails, apart from any on your screenshot)'),
      el('pre', {}, `Sent to: StediSuite's report box (not from your own Gmail)\n\n${details}\n\nA map of this screen's layout: its buttons and boxes, with every word of your mail, names and labels replaced by x's. It helps us test a fix.`)]);
    // Where our answer goes (Paul, 2026-12-07): optional, filled in with the Gmail they're signed in with.
    // Empty = no answer. A problem gets steps to fix it or "we're working on it"; a request gets a thank-you.
    const replyTo = el('input', { type: 'email', value: state.me || '', autocomplete: 'email',
      'aria-label': 'Your email, for our answer (optional)', placeholder: 'Your email (optional)' });
    const replyRow = el('label', { class: 'report-reply' }, [el('span', {}, 'Email me the answer (optional)'), replyTo]);
    // One screenshot: taken here, picked from a file or pasted. It can show emails, so it's shown here before it's sent.
    let shot = null;
    const shotBox = el('div', { class: 'report-shot' });
    const picker = el('input', { type: 'file', accept: 'image/*', hidden: '' });
    const attach = el('button', { type: 'button' }, 'Attach screenshot');
    const take = el('button', { type: 'button' }, 'Take screenshot');
    const shotButtons = el('div', { class: 'report-shot-buttons' }, [...(navigator.mediaDevices?.getDisplayMedia ? [take] : []), attach]);
    const useShot = (file) => {
      if (!file.type.startsWith('image/')) { toast('Please choose a picture.'); return; }
      if (file.size > REPORT_SHOT_LIMIT) { toast(`That picture is too big (${fileSize(file.size)}). The limit is ${fileSize(REPORT_SHOT_LIMIT)}.`); return; }
      shot = file;
      const remove = el('button', { type: 'button' }, 'Remove screenshot');
      remove.addEventListener('click', () => { shot = null; shotBox.replaceChildren(shotButtons); shotButtons.firstChild.focus(); });
      shotBox.replaceChildren(
        el('img', { src: URL.createObjectURL(file), alt: 'The screenshot you are sending' }),
        el('p', { class: 'hint' }, 'Check that it doesn\u2019t show anything private. Any emails on it are sent too.'),
        remove);
    };
    attach.addEventListener('click', () => picker.click());
    // The browser insists on asking what to share. This box steps aside first, so it isn't in the picture.
    take.addEventListener('click', async () => {
      dlg.close();
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true })
          .catch((e) => { if (e.name === 'NotAllowedError') return null; throw e; });   // null: they said no
        if (stream) {
          try {
            const video = el('video');
            video.muted = true;
            video.srcObject = stream;
            await video.play();
            await new Promise((done) => setTimeout(done, SCREENSHOT_SETTLE_MS));
            const canvas = el('canvas', { width: String(video.videoWidth), height: String(video.videoHeight) });
            canvas.getContext('2d').drawImage(video, 0, 0);
            const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'));
            useShot(new File([blob], 'screenshot.png', { type: 'image/png' }));
          } finally {
            stream.getTracks().forEach((t) => t.stop());
          }
        }
      } catch (e) {
        toast('Could not take the screenshot: ' + e.message);
      }
      dlg.showModal();
    });
    picker.addEventListener('change', () => { if (picker.files[0]) useShot(picker.files[0]); picker.value = ''; });
    dlg.onpaste = (e) => {
      const file = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'));
      if (file) { e.preventDefault(); useShot(file); }
    };
    shotBox.append(shotButtons);
    const back = el('button', { type: 'button' }, 'Back');
    const send = el('button', { type: 'button', class: 'primary' }, 'Send');
    back.addEventListener('click', () => { dlg.onpaste = null; choose(); });
    send.addEventListener('click', async () => {
      const said = text.value.trim();
      if (!said) { text.focus(); toast('Please say what happened first.'); return; }
      if (replyTo.value.trim() && !replyTo.checkValidity()) { replyTo.focus(); toast('That email address doesn\u2019t look right. Fix it, or empty the box.'); return; }
      send.disabled = true; send.textContent = 'Sending…';
      const words = said.split(/\s+/);
      const subject = `${kind === 'issue' ? 'Issue' : 'Request'}: ${words.slice(0, 8).join(' ')}${words.length > 8 ? '…' : ''}`;
      try {
        const report = {
          app: appName, subject, type: kind, reply_to: replyTo.value.trim(),
          text: `${said}\n\n---\n${details}\n`,
          attachments: shot ? [{ name: shot.name || 'screenshot.png', type: shot.type, data: await fileBase64(shot) }] : [],
          page_map: await pageMap,
        };
        // A drop box that doesn't know StediTask yet takes it as StediMail, marked StediTask in the subject.
        await sendToDropBox(report).catch((e) => {
          if (appName === 'StediMail' || !/unknown app/i.test(e.message)) throw e;
          return sendToDropBox({ ...report, app: 'StediMail', subject: `StediTask – ${subject}` });
        });
        close();
        toast('Sent. Thank you!');
      } catch (e) {
        send.disabled = false; send.textContent = 'Send';
        toast('Could not send: ' + e.message);
      }
    });
    dlg.replaceChildren(el('h2', {}, kind === 'issue' ? 'Something’s wrong' : 'I have a request'), el('div', { class: 'outline-wrap' }, [text, textDictation(text)]), shotBox, picker, replyRow, show,
      el('div', { class: 'ask-buttons' }, [back, send]));
    text.focus();
  };
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dlg);
  choose();
  dlg.showModal();
}

// Yes/no for things that can't be undone. Not the browser's confirm(): there OK has the focus, so a stray
// or repeated Enter/Space (a shaky key press, a voice-typing key) says yes before it's read. Here Cancel
// has the focus, the OK button only works after ARM_MS, and Esc or a click outside cancels.
const ARM_MS = 900;
// near: { x, y } puts the box just below that point (the pointer) instead of the middle of the screen.
function askConfirm(message, okLabel = 'OK', { cancelLabel = 'Cancel', danger = true, near = null } = {}) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: 'ask', 'aria-label': 'Please confirm' });
    const cancel = el('button', { type: 'button' }, cancelLabel);
    const ok = el('button', { type: 'button', class: danger ? 'danger' : 'primary', disabled: '' }, okLabel);
    const parts = String(message).split('\n\n');
    dlg.append(...parts.map((p, i) => el('p', { class: i ? 'hint' : '' }, p)), el('div', { class: 'ask-buttons' }, [cancel, ok]));
    let done = false;
    const finish = (yes) => { if (done) return; done = true; dlg.close(); dlg.remove(); resolve(yes); };
    cancel.addEventListener('click', () => finish(false));
    ok.addEventListener('click', () => { if (!ok.disabled) finish(true); });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(false); });
    dlg.addEventListener('close', () => finish(false));   // Chrome closes it itself on a repeated Esc, with no 'cancel'
    dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(false); });   // the backdrop
    document.body.append(dlg);
    dlg.showModal();
    if (near && near.x >= 0) {                        // the pointer has been seen
      const r = dlg.getBoundingClientRect();
      dlg.classList.add('near');
      dlg.style.left = Math.max(8, Math.min(near.x - r.width / 2, innerWidth - r.width - 8)) + 'px';
      dlg.style.top = Math.max(8, Math.min(near.y + 16, innerHeight - r.height - 8)) + 'px';
    }
    cancel.focus();
    setTimeout(() => ok.removeAttribute('disabled'), ARM_MS);
  });
}

// Every message with a label (not Spam/Trash), for putting them back in the Inbox before the label goes.
async function messagesWithLabel(id) {
  const ids = [];
  let page = '';
  do {
    const r = await api(`/messages?${new URLSearchParams({ labelIds: id, maxResults: '500', ...(page ? { pageToken: page } : {}) })}`);
    for (const m of r.messages || []) ids.push(m.id);
    page = r.nextPageToken || '';
  } while (page);
  return ids;
}

async function removeUserLabel(l) {
  let ids = [];
  try { ids = await messagesWithLabel(l.id); } catch (e) { if (e instanceof AuthError) return; }
  const what = ids.length ? `\n\nIts ${ids.length} email${ids.length === 1 ? '' : 's'} will go back to your Inbox.` : '\n\nIt has no emails.';
  if (!await askConfirm(`Remove the label “${l.name}”?${what}`, 'Remove label')) return;
  try {
    for (let i = 0; i < ids.length; i += 1000) {      // back to the Inbox first, so nothing ends up out of sight
      await api('/messages/batchModify', { method: 'POST', body: { ids: ids.slice(i, i + 1000), addLabelIds: ['INBOX'] } });
    }
    await api(`/labels/${l.id}`, { method: 'DELETE' });
    state.userLabels = state.userLabels.filter((x) => x.id !== l.id);
    state.spareBoardLabels = (state.spareBoardLabels || []).filter((n) => LABEL_PREFIX + n !== l.name);
    if (state.folder === l.name) clearSearch();
    renderSidebar();
    toast(ids.length ? `Removed label “${l.name}”. ${ids.length} email${ids.length === 1 ? '' : 's'} back in your Inbox.` : `Removed label “${l.name}”`);
    if (ids.length) loadBoard();
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not remove label: ' + e.message);
  }
}

async function createLabel(prefix) {
  const name = prompt(prefix ? `New sublabel under “${prefix.slice(0, -1)}”` : 'New label name')?.trim().replace(/^\/+|\/+$/g, '');
  if (!name) return;
  try {
    storeUserLabel(await api('/labels', {
      method: 'POST',
      body: { name: prefix + name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
    }));
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not create label: ' + e.message);
  }
}

function setSidebar(open) {
  state.sidebarOpen = open;
  store.set('sidebar', open);
  $('#sidebar').hidden = !open;
}

// Emails put back into the Inbox (woken from snooze by Gmail or Mailboard, or moved back elsewhere) sort
// by when they came back, like Gmail puts them at the top. Gmail's change history says which ones;
// they're loaded even when they're older than the newest 100 the Inbox column normally shows.
// More than this many coming back at once is a bulk move (a Trash recovery, a big "move to Inbox"), not
// replies: bumping them all would mean loading every one, and blow through Gmail's per-minute limit.
const BULK_RETURN = 100;
state.bumps = Object.fromEntries(Object.entries(store.get('bumps', {})).filter(([, t]) => Date.now() - t < 14 * 864e5));
if (Object.keys(state.bumps).length > BULK_RETURN) state.bumps = {};
const sortTime = (t) => Math.max(t.date || 0, state.bumps[t.id] || 0);

async function checkReturned() {
  let start = store.get('historyId', null);
  if (!start) { store.set('historyId', (await api('/profile')).historyId); return; }
  const back = new Set();
  let latest = start, page = '';
  try {
    do {
      const r = await api(`/history?startHistoryId=${start}&historyTypes=labelAdded&labelId=INBOX&maxResults=500${page ? '&pageToken=' + page : ''}`);
      for (const h of r.history || []) for (const a of h.labelsAdded || []) {
        if ((a.labelIds || []).includes('INBOX') && a.message?.threadId) back.add(a.message.threadId);
      }
      latest = r.historyId || latest;
      page = r.nextPageToken;
    } while (page);
  } catch (e) {
    if (e instanceof AuthError) throw e;
    latest = (await api('/profile')).historyId;       // history too old to read: start fresh from now
  }
  store.set('historyId', latest);
  const now = Date.now();
  if (back.size <= BULK_RETURN) for (const id of back) state.bumps[id] = now;
  store.set('bumps', state.bumps);
}

// The card buttons come out in two stages (Paul, 2026-11-18): on the card they slide in only as far as the
// right edge of the label, so the word stays clickable; on the buttons themselves they slide the rest of the way,
// and back to the label's edge when the mouse leaves them. --peek is how far short of all the way they stop.
function peekCardActions(card) {
  const acts = card.querySelector(':scope > .card-actions'), cell = card.querySelector(':scope > .label-cell');
  if (!acts) return;
  // Up to the word itself: the drawn "Label" link on an empty field (the field is wider than the word), or the typed label.
  const field = cell?.querySelector('.card-label'), link = cell?.querySelector('.card-label-link');
  const word = link && link.offsetWidth ? link : field && field.offsetWidth ? field : null;
  const labelEnd = word ? cell.offsetLeft + word.offsetLeft + word.offsetWidth - (word === field ? 6 : 0) + 4 : 0;   // the field's own right padding left out
  acts.style.setProperty('--peek', Math.max(0, Math.min(acts.offsetWidth, labelEnd - acts.offsetLeft)) + 'px');
}

// A collapsed column can't show a new email, so it turns red until it's opened. New = newer than any email
// seen on the board, so moving an older card into the column doesn't set it off; Paul's own replies and drafts
// aren't new mail. The mark survives a reload, and so does what's been seen, so mail that came while
// StediMail was closed counts too.
function flagCollapsedNewMail(cols) {
  const incoming = (id) => { const t = state.threads.get(id); return t && !t.replied && !t.labels.has('DRAFT') ? t : null; };
  const seen = store.get('newestSeen', null);
  let newest = seen ?? 0;
  const marks = new Set(store.get('newMailCols', []));
  cols.forEach((col, i) => {
    const dates = (state.board[i] || []).map(incoming).filter(Boolean).map((t) => t.date);
    newest = Math.max(newest, ...dates);
    if (seen != null && settings.collapsedCols.includes(col.name) && dates.some((d) => d > seen)) marks.add(col.name);
  });
  // The same for a parent card with its nested emails hidden: new mail in one of them turns the whole
  // card red until the nest is shown again (Paul, 2026-11-17).
  const nestMarks = new Set(store.get('newMailNests', []).filter((id) => state.nestKids.has(id) && NEST_COLLAPSED[id]));
  if (seen != null) for (const [id, kids] of state.nestKids) {
    if (NEST_COLLAPSED[id] && kids.map(incoming).some((t) => t && t.date > seen)) nestMarks.add(id);
  }
  store.set('newestSeen', newest);
  store.set('newMailCols', [...marks]);
  store.set('newMailNests', [...nestMarks]);
}

// True when an email newer than any seen so far reached the Inbox column, so it can be brought into view.
// Paul's own replies also make a thread newer, but they aren't new mail. Only sorts that put it on top count.
function inboxGotNewMail(cols) {
  const inbox = cols.findIndex((c) => c.inbox);
  if (inbox < 0) return false;
  const newest = Math.max(0, ...state.board[inbox].map((id) => state.threads.get(id)).filter((t) => !t.replied).map(sortTime));
  const isNew = state.inboxNewest != null && newest > state.inboxNewest;
  state.inboxNewest = Math.max(state.inboxNewest ?? 0, newest);
  return isNew && ['newest', 'unread'].includes(sortOf(cols[inbox]).key);
}

// Jumping the column under the pointer could put a different email where Paul is aiming, so while the
// pointer is over it, wait until the mouse rests. A small shake within STILL_PX counts as resting.
const STILL_PX = 30, STILL_MS = 1000;
const pointer = { x: -1, y: -1, anchorX: -1, anchorY: -1, movedAt: 0 };
document.addEventListener('pointermove', (e) => {
  pointer.x = e.clientX; pointer.y = e.clientY;
  if (Math.hypot(e.clientX - pointer.anchorX, e.clientY - pointer.anchorY) > STILL_PX) {
    pointer.anchorX = e.clientX; pointer.anchorY = e.clientY; pointer.movedAt = Date.now();
  }
}, { passive: true, capture: true });
document.addEventListener('wheel', () => { pointer.movedAt = Date.now(); }, { passive: true, capture: true });
let inboxTopTimer = null;
function bringInboxToTop() {
  clearTimeout(inboxTopTimer);
  const cards = $('#board').querySelectorAll('.cards')[state.search ? 1 : 0];
  const aiming = cards && document.elementFromPoint(pointer.x, pointer.y)?.closest('.cards') === cards
    && Date.now() - pointer.movedAt < STILL_MS;
  if (aiming || state.dragging || state.armedDelete) { inboxTopTimer = setTimeout(bringInboxToTop, 200); return; }
  cards?.scrollTo({ top: 0 });
}

async function loadBoard() {
  if (state.loading || state.dragging || state.addingColumn || state.typingCardLabel || !state.token) return;
  state.loading = true;
  setStatus('Loading…');
  try {
    if (!settings.columnsSaved) await adoptColumns();
    if (state.pickLabels) { const l = state.pickLabels; state.pickLabels = null; setTimeout(() => showLabelPicker(l), 0); }
    const cols = columns();
    await ensureLabels(cols);
    saveLabelCache();
    await wakeDueSnoozes();
    await checkReturned();
    await spamUnsubBounces();
    const lists = await Promise.all(cols.map(listColumn));
    state.more = lists.map((r) => !!r.nextPageToken);
    const listed = new Map();
    for (const t of lists.flatMap((r) => r.threads || [])) listed.set(t.id, t);
    if (state.nestFlagId) {                              // nests stay together, however old their emails are
      const nested = await api('/threads?' + new URLSearchParams({ maxResults: '500', labelIds: state.nestFlagId }));
      for (const t of nested.threads || []) if (!listed.has(t.id)) listed.set(t.id, t);
    }
    for (const id of Object.keys(state.bumps)) {         // returned emails, even if older than the newest 100
      if (!listed.has(id)) listed.set(id, { id, historyId: '' });    // '' = always re-check (few of these; catches archiving elsewhere)
    }
    const seen = await fetchSummaries([...listed.values()]);
    // Only the Inbox sorts by when an email came back. Moving a thread to a column adds INBOX to any of its
    // messages that lacked it (Paul's own replies, say), which Gmail's history reports just like a real return.
    for (const id of Object.keys(state.bumps)) {
      const t = state.threads.get(id);
      if (!t || columnOf(t, cols) !== 0) delete state.bumps[id];
    }
    store.set('bumps', state.bumps);
    for (const id of state.search?.ids || []) seen.add(id);
    for (const id of [...state.threads.keys()]) if (!seen.has(id)) state.threads.delete(id);
    assign(cols);
    flagCollapsedNewMail(cols);
    const newMail = inboxGotNewMail(cols);
    saveThreadCache();
    render();
    if (newMail) bringInboxToTop();
    state.lastLoad = Date.now();
    setStatus('Updated ' + dateLabel(Date.now()));
    await loadCounts();
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not load mail: ' + e.message);
    setStatus('');
  } finally {
    state.loading = false;
  }
}

// New mail shows up by itself: Gmail's mailbox history number changes with every change, and asking for
// it is cheap, so check it often and only reload the board when it moved. Waits while a reload would get
// in the way (the change stays unseen, so the next check picks it up).
async function watchMailbox() {
  if (document.visibilityState === 'visible') renewSignIn();
  if (document.visibilityState !== 'visible' || !state.token || state.loading || state.dragging
    || state.addingColumn || state.typingCardLabel || state.armedDelete || $('#menu') || $('#color-pop')) return;
  try {
    const { historyId } = await api('/profile');
    const changed = state.watchedHistory && historyId !== state.watchedHistory;
    state.watchedHistory = historyId;
    if (changed) await loadBoard();
  } catch {} // offline or signed out: the banner and the regular refresh deal with it
}

async function moveThread(id, colIdx) {
  const cols = columns();
  const t = state.threads.get(id);
  if (!t) return false;
  const target = cols[colIdx];
  const targetLabel = state.labelIds[target.name];
  const add = [];
  const remove = cols.slice(1).map((c) => state.labelIds[c.name]).filter((l) => l !== targetLabel);
  if (!target.inbox) add.push(targetLabel);
  if (target.archive) remove.push('INBOX'); else add.push('INBOX');
  remove.push(...[...t.labels].filter((l) => state.snoozeIds?.has(l) || l === state.snoozeFlagId));   // moved = no longer snoozed
  // Dragging out of the Spam or Trash folder rescues the thread.
  for (const l of ['SPAM', 'TRASH']) if (t.labels.has(l)) remove.push(l);

  const before = new Set(t.labels);
  add.forEach((l) => t.labels.add(l));
  remove.forEach((l) => t.labels.delete(l));
  const kids = state.nestKids.get(id) || [];             // a nest moves together
  assign(cols);
  render();
  refreshReaderActions(id);
  try {
    await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: add, removeLabelIds: remove } });
    await Promise.all(kids.map((k) => moveThread(k, colIdx)));
    return true;
  } catch (e) {
    t.labels = before;
    assign(cols);
    render();
    refreshReaderActions(id);
    if (!(e instanceof AuthError)) toast('Could not move: ' + e.message);
    return false;
  }
}

async function moveWithUndo(id, colIdx) {
  const cols = columns();
  const t = state.threads.get(id);
  if (!t) return;
  const prev = columnOf(t, cols);
  const parent = state.nestOf.get(id) || null;
  if (prev === colIdx) {                                 // dragged off its parent, within the column
    if (parent) await unnestWithUndo(id);
    return;
  }
  if (parent) await setNest(id, null);                   // dragged to another column: out of the nest
  if (await moveThread(id, colIdx)) {
    toast(`Moved to ${cols[colIdx].name}`, prev < 0 ? null : { label: 'Undo', run: async () => {
      await moveThread(id, prev);
      if (parent) await setNest(id, parent);
    }, redo: async () => {
      if (parent) await setNest(id, null);
      await moveThread(id, colIdx);
    } });
  }
}

// Archive = take the thread out of the Inbox and off the board (no column label), like Gmail's
// Archive. Dragging it to an archiving last column is the way to archive it into that column.
async function archiveThread(id) {
  const cols = columns();
  const t = state.threads.get(id);
  if (!t) return;
  // StediMail's own column labels come off; the person's own labels stay (Gmail's Archive keeps labels too).
  const all = ['INBOX', ...cols.slice(1).filter((c) => !isOwnLabel(c.name)).map((c) => state.labelIds[c.name])];
  const keptIn = cols.slice(1).find((c) => isOwnLabel(c.name) && t.labels.has(state.labelIds[c.name]));
  const kids = state.nestKids.get(id) || [];             // a nest is archived together
  const plan = [id, ...kids].map((x) => ({ x, th: state.threads.get(x), remove: all.filter((l) => state.threads.get(x).labels.has(l)) }));
  const apply = async (undoing) => {
    for (const { th, remove } of plan) {
      if (undoing) remove.forEach((l) => th.labels.add(l)); else remove.forEach((l) => th.labels.delete(l));
    }
    assign(cols);
    render();
    await Promise.all(plan.map(({ x, remove }) => api(`/threads/${x}/modify`, { method: 'POST',
      body: undoing ? { addLabelIds: remove, removeLabelIds: [] } : { addLabelIds: [], removeLabelIds: remove } })));
  };
  try {
    await apply(false);
    const said = kids.length ? `Archived, with ${kids.length} nested` : 'Archived';
    toast(keptIn ? `Archived. It keeps your “${keptIn.name}” label, so it stays in that column.` : said, { label: 'Undo', run: () => apply(true).catch((e) => toast(e.message)), redo: () => apply(false) });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not archive: ' + e.message);
  }
}

async function toggleRead(id) {
  const t = state.threads.get(id);
  if (!t) return;
  const unread = !t.unread;
  t.unread = unread;
  if (unread) t.labels.add('UNREAD'); else t.labels.delete('UNREAD');
  render();
  refreshReaderActions(id);
  try {
    await api(`/threads/${id}/modify`, {
      method: 'POST',
      body: unread ? { addLabelIds: ['UNREAD'] } : { removeLabelIds: ['UNREAD'] },
    });
  } catch (e) {
    t.unread = !unread;
    if (unread) t.labels.delete('UNREAD'); else t.labels.add('UNREAD');
    render();
    refreshReaderActions(id);
    if (!(e instanceof AuthError)) toast('Could not update: ' + e.message);
  }
}

function colorOf(t) {
  return COLORS.find((c) => state.colorIds[c.name] && t.labels.has(state.colorIds[c.name])) || null;
}

async function colorLabelId(color) {
  if (state.colorIds[color.name]) return state.colorIds[color.name];
  const name = COLOR_PREFIX + color.name;
  const base = { name, labelListVisibility: 'labelHide', messageListVisibility: 'show' };
  await ensureWorkFolder(name);
  let made;
  try {
    made = await api('/labels', { method: 'POST', body: { ...base, color: { backgroundColor: color.bg, textColor: '#ffffff' } } });
  } catch (e) {
    if (e instanceof AuthError) throw e;
    // Already exists (e.g. made on another computer), or the color was refused.
    const { labels = [] } = await api('/labels');
    made = labels.find((l) => l.name === name) || await api('/labels', { method: 'POST', body: base });
  }
  return (state.colorIds[color.name] = made.id);
}

async function setColor(id, color) {
  const t = state.threads.get(id);
  if (!t) return;
  const before = new Set(t.labels);
  try {
    const add = color ? [await colorLabelId(color)] : [];
    const remove = Object.values(state.colorIds).filter((l) => !add.includes(l) && t.labels.has(l));
    if (add.every((l) => t.labels.has(l)) && !remove.length) return;
    add.forEach((l) => t.labels.add(l));
    remove.forEach((l) => t.labels.delete(l));
    render();
    refreshReaderActions(id);
    await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: add, removeLabelIds: remove } });
  } catch (e) {
    t.labels = before;
    render();
    refreshReaderActions(id);
    if (!(e instanceof AuthError)) toast('Could not set color: ' + e.message);
  }
}

function closeColorPicker() { $('#color-pop')?.remove(); }

function openColorPicker(anchor, id, onPick = (color) => setColor(id, color)) {
  closeColorPicker();
  const t = state.threads.get(id);
  const current = t && colorOf(t);
  const swatch = (label, color, extra) => {
    const b = el('button', {
      class: 'swatch' + (extra || '') + (color && color === current ? ' current' : ''),
      title: label, 'aria-label': label, style: color ? `--swatch:${color.bg}` : null,
    }, color ? null : '✕');
    b.addEventListener('click', (e) => { e.stopPropagation(); closeColorPicker(); onPick(color); });
    return b;
  };
  const pop = el('div', { class: 'color-pop', id: 'color-pop' }, [
    ...COLORS.map((c) => swatch(c.name, c)),
    swatch('No color', null, ' none'),
  ]);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = Math.min(r.bottom + 4, innerHeight - pop.offsetHeight - 8) + 'px';
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + 'px';
  pop.querySelector('button').focus();
  setTimeout(() => document.addEventListener('click', closeColorPicker, { once: true }));
}

async function spamThread(id) {
  const t = state.threads.get(id);
  if (!t) return;
  const wasInbox = t.labels.has('INBOX');
  const modify = (body) => api(`/threads/${id}/modify`, { method: 'POST', body });
  try {
    await modify({ addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] });
    state.threads.delete(id);
    assign(columns());
    render();
    if (state.openId === id) closeReader();
    toast('Reported as spam', {
      label: 'Undo',
      run: async () => {
        try {
          await modify({ removeLabelIds: ['SPAM'], addLabelIds: wasInbox ? ['INBOX'] : [] });
          state.threads.set(id, t);
          assign(columns());
          render();
        } catch (e) { if (!(e instanceof AuthError)) toast(e.message); }
      },
      redo: async () => {
        await modify({ addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] });
        state.threads.delete(id);
        assign(columns());
        render();
      },
    });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not report spam: ' + e.message);
  }
}

// A card's floating buttons act on all the checked emails when that card is one of them (as dragging does),
// so e.g. Delete on any card of a fully checked Promotions closes it (Paul, 2026-11-08).
function forSelection(id, action, one) {
  if (state.selectAll || (state.selected.has(id) && state.selected.size > 1)) runBulk(action);
  else one();
}

// The trash buttons move to Trash at once, with Undo (Paul, 2026-12-11: only deleting forever asks).
// Already in Trash, trashThread deletes forever, which asks its own question.
async function confirmTrash(id) {
  return trashThread(id);
}

async function trashThread(id, said = 'Moved to Trash') {
  const t = state.threads.get(id);
  if (t?.labels.has('TRASH')) return deleteForever([id]);
  try {
    await api(`/threads/${id}/trash`, { method: 'POST' });
    state.threads.delete(id);
    if (state.search && !state.search.more && !state.search.ids.some((x) => state.threads.has(x))) clearSearch();   // its last email: the folder closes
    assign(columns());
    render();
    if (state.openId === id) closeReader();
    toast(said, {
      label: 'Undo',
      run: async () => {
        try {
          await api(`/threads/${id}/untrash`, { method: 'POST' });
          if (t) state.threads.set(id, t);
          assign(columns());
          render();
        } catch (e) { if (!(e instanceof AuthError)) toast(e.message); }
      },
      redo: async () => {
        await api(`/threads/${id}/trash`, { method: 'POST' });
        state.threads.delete(id);
        assign(columns());
        render();
      },
    });
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not delete: ' + e.message);
  }
}

// Permanently delete threads that are already in Trash. No undo.
async function deleteForever(threadIds) {
  const n = threadIds.length;
  if (!await askConfirm(`Delete ${n === 1 ? 'this conversation' : n.toLocaleString() + ' conversations'} forever? This can't be undone.`, 'Delete forever')) return false;
  try {
    setStatus(n > 1 ? 'Deleting…' : '');
    await eraseApi(`/threads/${threadIds[0]}`, { method: 'DELETE' });   // the first asks for the permission, if needed
    await mapLimit(threadIds.slice(1), 5, (id) => eraseApi(`/threads/${id}`, { method: 'DELETE' }));
    for (const id of threadIds) {
      state.threads.delete(id);
      state.selected.delete(id);
      if (state.openId === id) closeReader();
    }
    if (state.search) state.search.ids = state.search.ids.filter((id) => state.threads.has(id));
    setStatus('');
    assign(columns());
    render();
    closeEmptiedFolder();
    toast(n === 1 ? 'Deleted forever' : `Deleted forever: ${n.toLocaleString()} conversations`);
    return true;
  } catch (e) {
    setStatus('');
    if (!(e instanceof AuthError)) toast('Could not delete: ' + e.message);
    return false;
  }
}

// ---------- sending ----------

const utf8 = (s) => new TextEncoder().encode(s);

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function b64urlBytes(data) {
  const s = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${bytesToB64(utf8(s))}?=`);

const wrap76 = (b64) => b64.replace(/.{76}/g, '$&\r\n');
const b64Part = (type, text) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '',
  wrap76(bytesToB64(utf8(text.replace(/\r?\n/g, '\r\n'))))].join('\r\n');

// Plain text, or (with html / files) multipart: text + HTML alternatives, plus attachments.
// ---- Undo send (Paul, 2026-11-18) ----
// Gmail's own Undo Send only works on Gmail's website: emails sent through Google's API (as StediMail does)
// go at once. So StediMail holds the email itself: after Send, a big red pulsing Undo button counts down to
// the right of the search box, and the email goes only when it reaches 0. Settings: Off or 5/10/20/30 s.
const UNDO_SEND_CHOICES = [0, 5, 10, 20, 30];
const UNDO_SEND_DEFAULT = 10;
function undoSendSeconds() {
  const n = Number(store.get('undoSend', UNDO_SEND_DEFAULT));
  return UNDO_SEND_CHOICES.includes(n) ? n : UNDO_SEND_DEFAULT;
}
const sendHold = { timer: 0, tick: 0, until: 0, run: null, cancel: null };
// Run send() after the undo time unless Undo is clicked first (then cancel()). Off: send() right away.
// One at a time: holding a new email sends the waiting one now.
function holdSend(send, cancel) {
  const secs = undoSendSeconds();
  if (!secs) return send();
  if (sendHold.run) sendHeldNow();
  Object.assign(sendHold, { run: send, cancel, until: Date.now() + secs * 1000 });
  sendHold.timer = setTimeout(sendHeldNow, secs * 1000);
  const btn = $('#btn-send-undo'), count = btn.querySelector('.count');
  const show = () => { count.textContent = Math.max(0, Math.ceil((sendHold.until - Date.now()) / 1000)); };
  btn.classList.add('live'); btn.removeAttribute('aria-hidden'); btn.tabIndex = 0;
  show();
  clearInterval(sendHold.tick);
  sendHold.tick = setInterval(show, 200);
}
function endHold() {
  const { run, cancel } = sendHold;
  clearTimeout(sendHold.timer); clearInterval(sendHold.tick);
  Object.assign(sendHold, { run: null, cancel: null });
  $('#btn-send-undo').classList.remove('live'); $('#btn-send-undo').setAttribute('aria-hidden', 'true'); $('#btn-send-undo').tabIndex = -1;
  return { run, cancel };
}
function sendHeldNow() { endHold().run?.(); }
function undoHeldSend() { endHold().cancel?.(); }
// Closing StediMail while an email waits would lose it: the browser asks first.
addEventListener('beforeunload', (e) => { if (sendHold.run) { e.preventDefault(); e.returnValue = ''; } });

async function sendMail(headers, body, threadId, opts = {}) {
  const mime = await buildMime(headers, body, opts);
  if (mime.length < 4.5e6) {
    const raw = b64url(mime);
    return api('/messages/send', { method: 'POST', body: threadId ? { raw, threadId } : { raw } });
  }
  return upload('/messages/send', 'POST', threadId ? { threadId } : {}, mime);   // big attachments (up to 35 MB)
}

// Save (or update) a Gmail draft on the thread; returns the draft id.
async function saveDraft(headers, body, threadId, draftId, opts = {}) {
  const mime = await buildMime(headers, body, opts);
  const meta = { message: threadId ? { threadId } : {} };
  if (draftId) meta.id = draftId;
  const path = draftId ? `/drafts/${draftId}` : '/drafts', method = draftId ? 'PUT' : 'POST';
  const r = mime.length < 4.5e6
    ? await api(path, { method, body: { ...meta, message: { ...meta.message, raw: b64url(mime) } } })
    : await upload(path, method, meta, mime);
  return r.id;
}

async function buildMime(headers, body, { html, files = [] } = {}) {
  const lines = [];
  for (const [k, v] of Object.entries(headers)) if (v) lines.push(`${k}: ${k === 'Subject' ? encodeWord(v) : v}`);
  lines.push('MIME-Version: 1.0');
  let content = b64Part('text/plain', body);
  if (html) {
    // Pictures held inside the HTML (a designed signature's, 2026-11-19) go as inline parts the HTML points at
    // ("cid:"), because Gmail and most mail programs don't show pictures held inside an email's HTML.
    const inline = [];
    html = html.replace(/src="data:(image\/[a-z0-9.+-]+);base64,([^"]+)"/gi, (m, type, data) => {
      let n = inline.findIndex((x) => x.data === data);
      if (n < 0) { n = inline.length; inline.push({ type, data }); }
      return `src="cid:pic${n}@stedimail"`;
    });
    const alt = 'alt' + Math.random().toString(36).slice(2);
    content = [`Content-Type: multipart/alternative; boundary="${alt}"`, '', `--${alt}`, b64Part('text/plain', body),
      `--${alt}`, b64Part('text/html', `<div dir="ltr">${html}</div>`), `--${alt}--`].join('\r\n');
    if (inline.length) {
      const rel = 'rel' + Math.random().toString(36).slice(2);
      const parts = [`Content-Type: multipart/related; boundary="${rel}"`, '', `--${rel}`, content];
      inline.forEach((x, n) => {
        const ext = x.type.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*/, '');
        parts.push(`--${rel}`, `Content-Type: ${x.type}; name="picture${n + 1}.${ext}"`, `Content-ID: <pic${n}@stedimail>`,
          `Content-Disposition: inline; filename="picture${n + 1}.${ext}"`, 'Content-Transfer-Encoding: base64', '', wrap76(x.data.replace(/\s+/g, '')));
      });
      parts.push(`--${rel}--`);
      content = parts.join('\r\n');
    }
  }
  if (files.length) {
    const mix = 'mix' + Math.random().toString(36).slice(2);
    const parts = [`Content-Type: multipart/mixed; boundary="${mix}"`, '', `--${mix}`, content];
    for (const f of files) {
      const name = encodeWord(f.name).replace(/"/g, '');
      parts.push(`--${mix}`, `Content-Type: ${f.type || 'application/octet-stream'}; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '',
        wrap76(bytesToB64(new Uint8Array(await f.arrayBuffer()))));
    }
    parts.push(`--${mix}--`);
    content = parts.join('\r\n');
  }
  return utf8(lines.join('\r\n') + '\r\n' + content);
}

// Gmail's upload endpoint, for messages too big to send as JSON.
async function upload(path, method, meta, mime) {
  if (!state.token || Date.now() > state.tokenExp) { needSignIn(); throw new AuthError('Signed out'); }
  const b = 'up' + Math.random().toString(36).slice(2);
  const head = utf8(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${b}\r\nContent-Type: message/rfc822\r\n\r\n`);
  const res = await fetch(`https://gmail.googleapis.com/upload/gmail/v1/users/me${path}?uploadType=multipart`, {
    method,
    headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': `multipart/related; boundary=${b}` },
    body: new Blob([head, mime, utf8(`\r\n--${b}--`)]),
  }).catch(() => { throw new Error('Gmail didn\'t accept it. The connection dropped, or the message is too big.'); });
  if (res.status === 401) { needSignIn(); throw new AuthError('Session expired'); }
  if (!res.ok) { let msg = res.statusText; try { msg = (await res.json()).error.message; } catch {} throw new Error(msg); }
  return res.json();
}

// ---------- big attachments: Google Drive links ----------

// Gmail refuses messages over 25 MB, and attachments grow by about a third when encoded for email.
const EMAIL_ATTACH_LIMIT = 18e6;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';   // only files StediMail itself puts there
const DRIVE_TRIES = 3;
const driveAuth = { token: null, exp: 0, pending: null };

const fileSize = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1e6).toFixed(1)} MB`);

// Which of the picked files still fit in the email; the rest need a Drive link.
function splitForEmail(current, picked) {
  let room = EMAIL_ATTACH_LIMIT - current.reduce((sum, f) => sum + f.size, 0);
  const fit = [], big = [];
  for (const f of [...picked].sort((a, b) => a.size - b.size)) {
    if (f.size <= room) { fit.push(f); room -= f.size; } else big.push(f);
  }
  return { fit, big };
}

// Its own sign-in, asked for the first time it's needed, so nobody else ever sees a Drive permission
// and the Gmail sign-in is left alone.
function driveSignIn() { return scopedSignIn(driveAuth, DRIVE_SCOPE); }

// A token for one extra Google permission, asked for the first time it's needed (Gmail sign-in untouched).
function scopedSignIn(driveAuth, scope) {
  if (driveAuth.token && Date.now() < driveAuth.exp) return Promise.resolve(driveAuth.token);
  if (driveAuth.pending) return driveAuth.pending;
  driveAuth.pending = new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: settings.clientId,
      scope,
      include_granted_scopes: false,
      callback: (resp) => {
        if (resp.error || !google.accounts.oauth2.hasGrantedAllScopes(resp, scope)) {
          reject(new Error('Google permission wasn\'t given'));
          return;
        }
        driveAuth.token = resp.access_token;
        driveAuth.exp = Date.now() + (Number(resp.expires_in) - 60) * 1000;
        resolve(driveAuth.token);
      },
      error_callback: (err) => reject(new Error(err.type === 'popup_closed'
        ? 'The Google window was closed' : 'Google sign-in failed: ' + err.type)),
    }).requestAccessToken({ login_hint: state.me });
  }).finally(() => { driveAuth.pending = null; });
  return driveAuth.pending;
}

async function driveError(res) {
  let msg = res.statusText;
  try { msg = (await res.json()).error.message; } catch {}
  const e = new Error(msg);
  e.retry = res.status >= 500;
  return e;
}

function drivePut(url, file, onProgress, onStart) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { resolve(JSON.parse(xhr.responseText)); return; }
      const e = new Error(`Google Drive answered ${xhr.status}`);
      e.retry = xhr.status >= 500;
      reject(e);
    };
    xhr.onerror = () => { const e = new Error('The connection dropped'); e.retry = true; reject(e); };
    xhr.onabort = () => reject(new Error('Stopped'));
    onStart(() => xhr.abort());
    xhr.send(file);
  });
}

// Upload to the sender's own Drive, private to them until the email goes out; returns { id, url }.
async function shareOnDrive(file, onProgress, onStart, attempt = 1) {
  const token = await driveSignIn();
  const auth = { Authorization: 'Bearer ' + token };
  try {
    const type = file.type || 'application/octet-stream';
    const begin = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(file.size) },
      body: JSON.stringify({ name: file.name }),
    });
    if (!begin.ok) throw await driveError(begin);
    const made = await drivePut(begin.headers.get('Location'), file, onProgress, onStart);
    return { id: made.id, url: made.webViewLink };
  } catch (e) {
    if (e.retry && attempt < DRIVE_TRIES) {
      await sleep(1000 * attempt);
      return shareOnDrive(file, onProgress, onStart, attempt + 1);
    }
    throw e;
  }
}

// Just before an email goes out: its recipients, and only they, can open its Drive files. An address with no
// Google account can't be added quietly, so Drive emails that person a way in.
async function shareDriveFiles(ids, headers) {
  if (!ids.length) return;
  const people = [...new Set([headers.To, headers.Cc].filter(Boolean).flatMap(splitAddrs).map(addrOf))]
    .filter((a) => a.includes('@') && a !== state.me.toLowerCase());
  const token = await driveSignIn();
  const grant = (id, emailAddress, notify) => fetch(`https://www.googleapis.com/drive/v3/files/${id}/permissions?sendNotificationEmail=${notify}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'user', emailAddress }),
  });
  for (const id of ids) {
    for (const person of people) {
      let res = await grant(id, person, false);
      if (res.status === 400) res = await grant(id, person, true);
      if (!res.ok) throw new Error(`Could not give ${person} access to the Drive file: ${(await driveError(res)).message}`);
    }
  }
}

// Downloading a Drive file someone sent, inside StediMail. drive.file can only read a file the person has
// chosen, so if Drive refuses, Google's own picker (its window, showing only this file) asks them to confirm it.
const PICKER_API_KEY = 'AIzaSyDaoCSvTB0c6JNNM_OFjRC3hyW6K8k-xD8';          // restricted to StediMail's sites and the Picker API, so not a secret
const PICKER_APP_ID = '922000608082';
let pickerLoading = null;

function loadPicker() {
  pickerLoading ||= new Promise((resolve, reject) => {
    const failed = () => { pickerLoading = null; reject(new Error('Google\'s file window didn\'t load')); };
    const go = () => gapi.load('picker', { callback: resolve, onerror: failed });
    if (window.gapi) { go(); return; }
    const s = document.createElement('script');
    s.src = 'https://apis.google.com/js/api.js';
    s.onload = go;
    s.onerror = failed;
    document.head.append(s);
  });
  return pickerLoading;
}

async function confirmDriveFile(id, token) {
  await loadPicker();
  return new Promise((resolve) => {
    const P = google.picker;
    new P.PickerBuilder()
      .addView(new P.DocsView().setFileIds(id).setMode(P.DocsViewMode.LIST))
      .setOAuthToken(token).setDeveloperKey(PICKER_API_KEY).setAppId(PICKER_APP_ID)
      .setTitle('Select the file to download it')
      .setCallback((data) => {
        const action = data[P.Response.ACTION];
        if (action === P.Action.PICKED) resolve(true);
        else if (action === P.Action.CANCEL) resolve(false);
      })
      .build().setVisible(true);
  });
}

// The file as { blob, name, type }, or null if the person backed out of confirming it.
async function fetchDriveFile(id, onProgress) {
  const token = await driveSignIn();
  const auth = { Authorization: 'Bearer ' + token };
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`;
  let meta = await fetch(`${url}?fields=name,mimeType,size`, { headers: auth });
  if (meta.status === 403 || meta.status === 404) {
    if (!await confirmDriveFile(id, token)) return null;
    meta = await fetch(`${url}?fields=name,mimeType,size`, { headers: auth });
  }
  if (!meta.ok) throw await driveError(meta);
  const { name, mimeType, size } = await meta.json();
  const res = await fetch(`${url}?alt=media`, { headers: auth });
  if (!res.ok) throw await driveError(res);
  const chunks = [];
  let got = 0;
  for (const reader = res.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (size) onProgress(got / Number(size));
  }
  return { blob: new Blob(chunks, { type: mimeType }), name, type: mimeType };
}

async function downloadDriveFile(id, msgId, threadId, onProgress = () => {}) {
  try {
    const f = await fetchDriveFile(id, onProgress);
    if (!f) return;
    saveBlob(f.blob, f.name);
    rememberDownload(msgId, threadId, f.name, id);
  } catch (e) {
    toast('Download failed: ' + e.message);
  }
}

// Drive files StediMail put in this email (their links are marked when it's sent).
function driveFilesIn(m) {
  const html = findPart(m.payload, 'text/html');
  if (!html) return [];
  const doc = new DOMParser().parseFromString(decodePart(html), 'text/html');
  return [...doc.querySelectorAll('a[data-drive-file]')].map((a) => ({ id: a.dataset.driveFile, name: a.textContent.trim() }));
}

function removeFromDrive(id) {
  fetch(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + driveAuth.token } }).catch(() => {});
}

const addrOf = (s) => (/<([^>]+)>/.exec(s)?.[1] || s).trim().toLowerCase();
const splitAddrs = (s) => s.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((a) => a.trim()).filter(Boolean);

function replyHeaders(m, all) {
  const from = header(m, 'from');
  const me = state.me.toLowerCase();
  const mine = addrOf(from) === me;
  const to = mine ? header(m, 'to') : (header(m, 'reply-to') || from);
  let cc = '';
  if (all) {
    const toAddrs = new Set(splitAddrs(to).map(addrOf));
    cc = splitAddrs([header(m, 'to'), header(m, 'cc')].filter(Boolean).join(','))
      .filter((a) => addrOf(a) !== me && !toAddrs.has(addrOf(a)))
      .join(', ');
  }
  let subject = header(m, 'subject');
  if (!/^re:/i.test(subject)) subject = 'Re: ' + subject;
  const msgId = header(m, 'message-id');
  return {
    To: to,
    Cc: cc,
    Subject: subject,
    'In-Reply-To': msgId,
    References: [header(m, 'references'), msgId].filter(Boolean).join(' '),
  };
}

// ---------- rendering ----------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) node.setAttribute(k, v);
  for (const c of [].concat(children)) if (c != null) node.append(c);
  return node;
}

const ICONS = {
  play: 'M8 5v14l11-7z',
  more: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
  addTask: 'M22 5.18L10.59 16.6l-4.24-4.24 1.41-1.41 2.83 2.83 10-10L22 5.18zM12 20c-4.41 0-8-3.59-8-8s3.59-8 8-8c1.57 0 3.04.46 4.28 1.25l1.45-1.45C16.1 2.67 14.13 2 12 2 6.48 2 2 6.48 2 12s4.48 10 10 10c1.73 0 3.36-.44 4.78-1.22l-1.5-1.5c-1 .46-2.11.72-3.28.72zm7-5h-3v2h3v3h2v-3h3v-2h-3v-3h-2v3z',
  grip: 'M7.1 6a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0M7.1 12a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0M7.1 18a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0M13.1 6a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0M13.1 12a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0M13.1 18a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0',   // six dots, drawn so they sit in the middle of the move button (2026-11-19)
  lineSpacing: 'M6 7h2.5L5 3.5 1.5 7H4v10H1.5L5 20.5 8.5 17H6V7zm4-2v2h12V5H10zm0 14h12v-2H10v2zm0-6h12v-2H10v2z',
  check: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  sort: 'M3 18h6v-2H3v2zM3 6v2h18V6H3zm0 7h12v-2H3v2z',
  mic: 'M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z',
  widen: 'M4 12l4-4v3h8V8l4 4-4 4v-3H8v3z',
  person: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  mail: 'M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z',
  search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
  narrow: 'M10 12L6 8v3H2v2h4v3zm4 0l4-4v3h4v2h-4v3z',
  archive: 'M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h12l.94 1H5.12z',
  trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  unread: 'M20 10.1v7.9H4V8l8 5 3.67-2.29c-.71-.53-1.27-1.23-1.63-2.04L12 11 4 6h10.1c-.06-.32-.1-.66-.1-1s.04-.68.1-1H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V9.02c-.59.44-1.27.77-2 .98zM16 5c0 1.66 1.34 3 3 3s3-1.34 3-3-1.34-3-3-3-3 1.34-3 3z',
  read: 'M21.99 8c0-.72-.37-1.35-.94-1.7L12 1 2.95 6.3C2.38 6.65 2 7.28 2 8v10c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2l-.01-10zM12 13L3.74 7.84 12 3l8.26 4.84L12 13z',
  inbox: 'M19 3H4.99c-1.11 0-1.98.89-1.98 2L3 19c0 1.1.88 2 1.99 2H19c1.1 0 2-.9 2-2V5c0-1.11-.9-2-2-2zm0 12h-4c0 1.66-1.35 3-3 3s-3-1.34-3-3H4.99V5H19v10z',
  clock: 'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z',
  send: 'M4.01 6.03l7.51 3.22-7.52-1 .01-2.22m7.5 8.72L4 17.97v-2.22l7.51-1M2.01 3L2 10l15 2-15 2 .01 7L23 12 2.01 3z',
  draft: 'M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zM6 20V4h7v5h5v11H6z',
  allmail: 'M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8l8 5 8-5v10zm-8-7L4 6h16l-8 5z',
  bag: 'M18 6h-2c0-2.21-1.79-4-4-4S8 3.79 8 6H6c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-6-2c1.1 0 2 .9 2 2h-4c0-1.1.9-2 2-2zm6 16H6V8h2v2c0 .55.45 1 1 1s1-.45 1-1V8h4v2c0 .55.45 1 1 1s1-.45 1-1V8h2v12z',
  offer: 'M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58s1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41s-.23-1.06-.59-1.42zM13 20.01L4 11V4h7v-.01l9 9-7 7.02zM6.5 5C5.67 5 5 5.67 5 6.5S5.67 8 6.5 8 8 7.33 8 6.5 7.33 5 6.5 5z',
  starOn: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
  folder: 'M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z',
  star: 'M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z',
  important: 'M15 19H3l4.5-7L3 5h12c.65 0 1.26.31 1.63.84L21 12l-4.37 6.16c-.37.52-.98.84-1.63.84zm-8.5-2H15l3.5-5L15 7H6.5l3.5 5-3.5 5z',
  label: 'M17.63 5.84C17.27 5.33 16.67 5 16 5L5 5.01C3.9 5.01 3 5.9 3 7v10c0 1.1.9 1.99 2 1.99L16 19c.67 0 1.27-.33 1.63-.84L22 12l-4.37-6.16zM16 17H5V7h11l3.55 5L16 17z',
  spam: 'M15.73 3H8.27L3 8.27v7.46L8.27 21h7.46L21 15.73V8.27L15.73 3zM12 17.3c-.72 0-1.3-.58-1.3-1.3 0-.72.58-1.3 1.3-1.3.72 0 1.3.58 1.3 1.3 0 .72-.58 1.3-1.3 1.3zm1-4.3h-2V7h2v6z',
  palette: 'M12 3a9 9 0 0 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z',
  sigPhone: 'M6.54 5c.06.89.21 1.76.45 2.59l-1.2 1.2c-.41-1.2-.67-2.47-.76-3.79h1.51m9.86 12.02c.85.24 1.72.39 2.6.45v1.49c-1.32-.09-2.59-.35-3.8-.75l1.2-1.19M7.5 3H4c-.55 0-1 .45-1 1 0 9.39 7.61 17 17 17 .55 0 1-.45 1-1v-3.49c0-.55-.45-1-1-1-1.24 0-2.45-.2-3.57-.57-.1-.04-.21-.05-.31-.05-.26 0-.51.1-.71.29l-2.2 2.2c-2.83-1.45-5.15-3.76-6.59-6.59l2.2-2.2c.28-.28.36-.67.25-1.02C8.7 6.45 8.5 5.25 8.5 4c0-.55-.45-1-1-1z',
  sigEmail: 'M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8l8 5 8-5v10zm-8-7L4 6h16l-8 5z',
  sigAddress: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zM7 9c0-2.76 2.24-5 5-5s5 2.24 5 5c0 2.88-2.88 7.19-5 9.88C9.92 16.21 7 11.85 7 9zm5 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  sigWeb: 'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zm6.93 6h-2.95c-.32-1.25-.78-2.45-1.38-3.56 1.84.63 3.37 1.91 4.33 3.56zM12 4.04c.83 1.2 1.48 2.53 1.91 3.96h-3.82c.43-1.43 1.08-2.76 1.91-3.96zM4.26 14C4.1 13.36 4 12.69 4 12s.1-1.36.26-2h3.38c-.08.66-.14 1.32-.14 2s.06 1.34.14 2H4.26zm.82 2h2.95c.32 1.25.78 2.45 1.38 3.56-1.84-.63-3.37-1.9-4.33-3.56zm2.95-8H5.08c.96-1.66 2.49-2.93 4.33-3.56C8.81 5.55 8.35 6.75 8.03 8zM12 19.96c-.83-1.2-1.48-2.53-1.91-3.96h3.82c-.43 1.43-1.08 2.76-1.91 3.96zM14.34 14H9.66c-.09-.66-.16-1.32-.16-2s.07-1.35.16-2h4.68c.09.65.16 1.32.16 2s-.07 1.34-.16 2zm.25 5.56c.6-1.11 1.06-2.31 1.38-3.56h2.95c-.96 1.65-2.49 2.93-4.33 3.56zM16.36 14c.08-.66.14-1.32.14-2s-.06-1.34-.14-2h3.38c.16.64.26 1.31.26 2s-.1 1.36-.26 2h-3.38z',
  sigNumber: 'M20 10V8h-4V4h-2v4h-4V4H8v4H4v2h4v4H4v2h4v4h2v-4h4v4h2v-4h4v-2h-4v-4h4zm-6 4h-4v-4h4v4z',
  clip: 'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z',
};

function icon(name, cls) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

// What follows the pointer while a card is dragged: a see-through mail icon, just below and right of
// the pointer. It's our own element moved on dragover, with the browser's drag picture blanked,
// because a custom drag picture doesn't reliably show on every system.
const dragGhost = {
  node: null,
  blank: null,
  start(e, kind = 'mail') {   // 'check' for a StediTask card (Paul, 2026-11-09)
    if (!this.node) {
      this.node = el('div', { id: 'drag-ghost', 'aria-hidden': 'true' }, [icon('mail')]);
      this.kind = 'mail';
      this.blank = el('div', { id: 'drag-blank' });
      document.body.append(this.node, this.blank);
      document.addEventListener('dragover', (ev) => this.move(ev), true);
      document.addEventListener('dragleave', (ev) => { if (!ev.relatedTarget) this.node.hidden = true; }, true);
      document.addEventListener('drop', () => this.stop(), true);
      document.addEventListener('dragend', () => this.stop(), true);
    }
    if (this.kind !== kind) { this.node.replaceChildren(icon(kind)); this.node.classList.toggle('task-ghost', kind === 'check'); this.kind = kind; }
    e.dataTransfer.setDragImage(this.blank, 0, 0);
    this.active = true;
    this.move(e);
  },
  move(e) {
    if (!this.active) return;
    this.node.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
    this.node.hidden = false;
  },
  stop() {
    this.active = false;
    if (this.node) this.node.hidden = true;
  },
};

// A double-click with a longer gap allowed between the two clicks than the computer's own (Paul, 2026-11-08):
// two clicks on the same thing within DOUBLE_CLICK_MS. Clicks on buttons and fields inside don't count.
const DOUBLE_CLICK_MS = 500;
function onDoubleClick(node, run, skip = 'button, input') {
  let last = 0;
  node.addEventListener('click', (e) => {
    if (e.target.closest(skip)) { last = 0; return; }
    const now = Date.now();
    if (now - last <= DOUBLE_CLICK_MS) { last = 0; run(e); } else last = now;
  });
}

// Web addresses in plain text as live links that open in a new tab; a click on one doesn't open the card
// it's on (Paul, 2026-11-08).
function linkify(text) {
  const out = [];
  const re = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
  let last = 0, m;
  while ((m = re.exec(text))) {
    let url = m[0].replace(/[.,;:!?)\]'"]+$/, '');
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const a = el('a', { href: /^www\./i.test(url) ? 'https://' + url : url, target: '_blank', rel: 'noopener noreferrer', class: 'live-link' }, url);
    a.addEventListener('click', (e) => e.stopPropagation());
    out.push(a);
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

// A small microphone for a plain text box (the task's Outline): the browser's speech recognition types at
// the cursor, like dictating a reply. Stops on a click or when it hears silence. No button without it.
function textDictation(box) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return null;
  const label = 'Dictate (your browser sends your voice to its speech service)';
  const b = el('button', { type: 'button', class: 'dictate-small', title: label, 'aria-label': label, 'aria-pressed': 'false' }, icon('mic'));
  let rec = null;
  const on = (yes) => { b.classList.toggle('listening', yes); b.setAttribute('aria-pressed', String(yes)); };
  b.addEventListener('mousedown', (e) => e.preventDefault());   // keep the cursor where it is
  b.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new Recognition();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = navigator.language;
    rec.onresult = (e) => {
      if (!box.isConnected) { rec?.abort(); return; }
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) continue;
        const at = box.selectionStart ?? box.value.length, end = box.selectionEnd ?? at;
        const pre = box.value.slice(0, at), post = box.value.slice(end);
        const said = spokenPunctuation(e.results[i][0].transcript, endsSentence(pre));   // "comma", "new line"… (Paul, 2026-11-18)
        if (!said) continue;
        const text = (pre && !/\s$/.test(pre) && !/^[.,?!;:\n]/.test(said) ? ' ' : '') + said + (post && !/^\s/.test(post) && !/\n$/.test(said) ? ' ' : '');
        box.setRangeText(text, at, end, 'end');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    rec.onerror = (e) => { if (e.error === 'not-allowed') micRefused(); else if (e.error === 'audio-capture') toast('No microphone found'); };
    rec.onend = () => { rec = null; on(false); };
    try { box.focus(); rec.start(); on(true); } catch (e) { rec = null; toast('Could not start dictation: ' + e.message); }
  });
  return b;
}

// The ✕ in the boxed buttons (column close, task delete, project close), drawn so every one is the same size
// and dead centre (a typed ✕ sits differently in bold and normal text) (Paul, 2026-11-08).
function xIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'x-icon');
  svg.innerHTML = '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>';
  return svg;
}

// The bar's Undo arrow, drawn, for the put-back button on finished tasks (Paul, 2026-12-02)
function undoIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'undo-mini');
  svg.innerHTML = '<path d="M9 14L4 9l5-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>';
  return svg;
}

function iconButton(label, name, run, text) {
  const b = el('button', { class: 'icon-btn', title: label, 'aria-label': label, draggable: 'false' }, name ? icon(name) : text);
  b.addEventListener('click', (e) => { e.stopPropagation(); run(b); });
  return b;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function decodeEntities(s) {
  return new DOMParser().parseFromString(s, 'text/html').documentElement.textContent;
}

function displayName(from) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from);
  return (m && (m[1].trim() || m[2])) || from || '(unknown)';
}

function dateLabel(ms, full) {
  const d = new Date(ms);
  const now = new Date();
  const time = { hour: 'numeric', minute: '2-digit' };
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], time);
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return full ? d.toLocaleString([], { ...opts, ...time }) : d.toLocaleDateString([], opts);
}

// A card's date and time, e.g. "Nov 16, 1:38 PM" (the year too when it isn't this year)
function cardWhen(ms) {
  const d = new Date(ms), opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleString([], opts);
}

function setStatus(text) { $('#status').textContent = text; }

let toastTimer;
// Standard undo (Paul, 2026-11-03): every change whose message offers Undo also goes on this list, so it
// can still be undone after the message has gone — Ctrl+Z or the Undo button, latest first.
const undoStack = [];
const UNDO_MAX = 30;
function renderUndo() {
  const b = $('#btn-undo');
  if (!b) return;
  // In StediTask the buttons work on the task steps; in the mail, on whichever came last, a mail change or a
  // task change made there (a task card deleted from a mail column, say).
  const last = tasks.open ? taskHistory.undo[taskHistory.undo.length - 1] : latestUndo();
  b.disabled = !last;
  b.title = last ? `Undo: ${last.what} (Ctrl+Z)` : 'Nothing to undo';
  b.setAttribute('aria-label', last ? `Undo: ${last.what}` : 'Undo (nothing to undo)');
  const r = $('#btn-redo');
  const next = tasks.open ? taskHistory.redo[taskHistory.redo.length - 1] : latestRedo();
  r.hidden = !next;
  r.title = next ? `Redo: ${next.what} (Ctrl+Shift+Z)` : '';
  r.setAttribute('aria-label', next ? `Redo: ${next.what}` : 'Redo');
}
// Redo in the mail too (Paul, 2026-11-08): a change whose Undo knows how to do it again goes on mailRedo when
// it's undone; Redo does it again and puts it back on the undo list. A new change empties mailRedo.
const mailRedo = [];
async function runUndo(entry) {
  const i = undoStack.indexOf(entry);
  if (i < 0) return;
  undoStack.splice(i, 1);
  renderUndo();
  try {
    await entry.run();
    if (entry.redo) { entry.undoneAt = Date.now(); mailRedo.push(entry); }
    renderUndo();
    toast(`Undone: ${entry.what}`);
  } catch (e) { if (!(e instanceof AuthError)) toast('Undo failed: ' + e.message); }
}
function latestRedo() {
  const mail = mailRedo[mailRedo.length - 1], task = taskHistory.redo[taskHistory.redo.length - 1];
  return !task || (mail && (mail.undoneAt || 0) >= (task.undoneAt || 0)) ? mail : task;
}
async function redoLast() {
  if (tasks.open) { taskRedo(); return; }
  const next = latestRedo();
  if (!next) return;
  if (next === taskHistory.redo[taskHistory.redo.length - 1]) { taskRedo(); return; }
  mailRedo.pop();
  renderUndo();
  try {
    await next.redo();
    next.at = Date.now();
    undoStack.push(next);
    renderUndo();
    toast(`Redone: ${next.what}`);
  } catch (e) { if (!(e instanceof AuthError)) toast('Redo failed: ' + e.message); }
}
function latestUndo() {
  const mail = undoStack[undoStack.length - 1], task = taskHistory.undo[taskHistory.undo.length - 1];
  return !task || (mail && (mail.at || 0) >= (task.at || 0)) ? mail : task;
}

function undoLast() {
  if (tasks.open) { taskUndo(); return; }
  const latest = latestUndo();
  if (latest && latest === taskHistory.undo[taskHistory.undo.length - 1]) { taskUndo(); return; }
  const last = undoStack[undoStack.length - 1];
  if (last) runUndo(last); else toast('Nothing to undo.');
}

// The search box takes its own row only when the top row can't keep it at least 220px wide between the
// buttons actually showing (Paul, 2026-12-03: use the space up before stacking a second row). The sides are
// measured by their buttons, which are the same width in both layouts, so this doesn't flip back and forth.
const BAR_SEARCH_MIN = 220;
let barReserveW = 0;
function barFit() {
  const bar = $('.bar');
  if (!bar) return;
  if (innerWidth <= 640) { bar.classList.remove('bar-wrap'); return; }   // phones have their own two rows
  const cs = getComputedStyle(bar);
  const gap = parseFloat(cs.columnGap) || 0;
  const room = bar.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  // The empty place kept for Undo send (so nothing moves when it appears) is given up before the search box
  // moves down: its width is measured whether or not it is kept just now.
  const reserve = $('#btn-send-undo');
  let need = BAR_SEARCH_MIN + 2 * gap, held = 0;
  for (const side of bar.querySelectorAll(':scope > .bar-side')) {
    const sideGap = parseFloat(getComputedStyle(side).columnGap) || 0;
    const kids = [...side.children].filter((k) => !k.classList.contains('spacer') && k.getBoundingClientRect().width > 0);
    for (const k of kids) {
      const ks = getComputedStyle(k);
      const w = k.getBoundingClientRect().width + (parseFloat(ks.marginLeft) || 0) + (parseFloat(ks.marginRight) || 0);
      need += w;
      if (k === reserve) barReserveW = w + sideGap;   // one fixed size, shown or not
      if (k === reserve && !k.classList.contains('live')) held = w + sideGap;
    }
    if (kids.length) need += sideGap * (kids.length - 1);
  }
  if (reserve && !reserve.classList.contains('live') && !held) { held = barReserveW; need += held; }   // given up already: what it would take
  const tight = need > room;
  const wrap = need - held > room;
  if (bar.classList.contains('bar-tight') !== tight) bar.classList.toggle('bar-tight', tight);
  if (bar.classList.contains('bar-wrap') !== wrap) bar.classList.toggle('bar-wrap', wrap);
}

function barMeasure() {   // see the --bar-bottom note where it's watched
  barFit();
  document.body.style.setProperty('--bar-h', $('.bar').offsetHeight + 'px');
  document.body.style.setProperty('--bar-bottom', Math.round($('.bar').getBoundingClientRect().bottom) + 'px');
}

function toast(msg, action) {
  const box = $('#toast');
  box.replaceChildren(el('span', {}, msg));
  if (action) {
    const entry = action.label === 'Undo' && action.stack !== false ? { what: msg, run: action.run, redo: action.redo, at: Date.now() } : null;
    if (entry) {
      mailRedo.length = 0;   // a new change: nothing to redo
      undoStack.push(entry);
      undoStack.splice(0, Math.max(0, undoStack.length - UNDO_MAX));
      renderUndo();
    }
    const b = el('button', {}, action.label);
    b.addEventListener('click', () => { box.hidden = true; if (entry) runUndo(entry); else action.run(); });
    box.append(b);
  }
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, action ? 8000 : 5000);
}

function show(view) {
  $('#main-row').hidden = view !== 'board';
  $('#signin').hidden = view !== 'signin';
  $('#setup').hidden = view !== 'setup';
  for (const id of ['btn-undo', 'btn-downloads', 'btn-compose', 'btn-refresh', 'search-form', 'btn-menu', 'col-picker', 'btn-report', 'btn-tasks', 'btn-notes']) $('#' + id).hidden = view !== 'board';
  $('#sidebar').hidden = !state.sidebarOpen;
  if (view === 'board') renderSidebar();
}

function render() {
  const cols = columns();
  const board = $('#board');
  const focusedId = document.activeElement?.closest?.('.card')?.dataset.id;
  const scrolls = [...board.querySelectorAll('.cards')].map((c) => c.scrollTop);
  board.replaceChildren(
    ...(state.search ? [renderSearchColumn()] : []),
    ...cols.map((col, i) => renderColumn(col, i)),
    renderAddColumn(),
  );
  board.querySelectorAll('.cards').forEach((c, i) => { c.scrollTop = scrolls[i] || 0; });
  if (focusedId) board.querySelector(`.card[data-id="${focusedId}"]`)?.focus({ preventScroll: true });
  renderBulk();
  showPhoneColumn();
  if (tasks.open) renderTasks();   // mail columns may have changed
}

// Phones show one column at a time, chosen with the full-width "Columns" button under the search box.
// (-1 = the search / folder column, shown while a search is open.)
const phone = window.matchMedia('(max-width: 640px)');
state.phoneCol = store.get('phoneCol', 0);

function showPhoneColumn() {
  const cols = columns();
  if (state.phoneCol >= cols.length) state.phoneCol = 0;
  const shown = state.search ? -1 : state.phoneCol;
  $('#board').querySelectorAll('.column').forEach((c) => c.classList.toggle('phone-shown', Number(c.dataset.col) === shown));
  const name = shown < 0 ? (state.search.title || `“${state.search.q}”`) : cols[shown].name;
  const count = shown < 0 ? state.search.ids.length : (state.board[shown] || []).length;
  $('#col-picker').textContent = `${name} · ${count}${shown >= 0 && state.more[shown] ? '+' : ''}  ▾`;
}

function openColumnPicker() {
  const cols = columns();
  openMenu($('#col-picker'), [
    { heading: 'Show column' },
    ...cols.map((c, i) => ({ label: `${c.name} · ${(state.board[i] || []).length}${state.more[i] ? '+' : ''}`, checked: !state.search && i === state.phoneCol,
      run: () => { if (state.search) clearSearch(); state.phoneCol = i; store.set('phoneCol', i); showPhoneColumn(); } })),
  ]);
}

function saveColumnList(list, reloadAfter = 0) {
  settings.columns = list;
  if (!tasks.changingColumns) taskBaseColumns();
  settings.columnsSaved = true;
  settings.columnLabels = Object.fromEntries(Object.entries(settings.columnLabels).filter(([k]) => list.includes(k)));
  store.set('columnLabels', settings.columnLabels);
  store.set('columns', list);
  assign(columns());
  render();
  setTimeout(loadBoard, reloadAfter);
  linkStediTask();
}

// Counts a column's emails for the remove-column question: those still in the Inbox go back to the
// Inbox column; archived ones leave the board but keep the label in Gmail.
async function countThreads(labelIds) {
  let n = 0, page = '';
  do {
    const p = new URLSearchParams({ maxResults: '500' });
    labelIds.forEach((l) => p.append('labelIds', l));
    if (page) p.set('pageToken', page);
    const r = await api('/threads?' + p);
    n += (r.threads || []).length;
    page = r.nextPageToken || '';
  } while (page);
  return n;
}
const emailsWord = (n) => `${n} email${n === 1 ? '' : 's'}`;
async function removeColumnMessage(name, id) {
  const ask = `Remove the “${name}” column?`;
  if (!id) return `${ask}\n\nIt has no emails.`;
  let total, inInbox;
  try { [total, inInbox] = await Promise.all([countThreads([id]), countThreads([id, 'INBOX'])]); }
  catch { return `${ask}\n\nIts emails will go back to the Inbox.`; }
  if (!total) return `${ask}\n\nIt has no emails.`;
  const archived = total - inInbox;
  const lines = [];
  if (inInbox) lines.push(`${emailsWord(inInbox)} will go back to the Inbox.`);
  if (archived) lines.push(`${emailsWord(archived)} ${archived === 1 ? 'is' : 'are'} archived, so ${archived === 1 ? 'it' : 'they'} will leave the board but stay in Gmail.`);
  return `${ask}\n\n${lines.join(' ')}`;
}

async function removeColumn(i, afterDelete = false, { askTasks = true } = {}) {
  const before = [...settings.columns];
  const name = before[i - 1];
  const said = (normal) => afterDelete ? `Moved everything in “${name}” to Trash and closed the column.` : normal;
  const id = state.labelIds[name];
  const own = isOwnLabel(name);
  const beforeLabels = { ...settings.columnLabels };
  // Every delete asks first (Paul, 2026-11-08); emptying a column into Trash already asked.
  // The question says how many emails are affected and where they go (Paul, 2026-11-16).
  if (!afterDelete && askTasks && !await askConfirm(await removeColumnMessage(name, id), 'Remove column')) return;
  const undoTasks = askTasks ? await askRemoveTaskProject(name) : null;
  const undo = () => { settings.columnLabels = beforeLabels; saveColumnList(before); undoTasks?.(); };
  const after = before.filter((_, k) => k !== i - 1);
  const redo = async () => saveColumnList(after);
  saveColumnList(after);
  if (own) {               // one of their own labels: it stays exactly as it was in Gmail
    toast(said(`Removed the “${name}” column. Your label is unchanged.`), { label: 'Undo', run: undo, redo });
    return;
  }
  // StediMail never deletes a column's Gmail label on its own (Paul, 2026-12-07): deleting a label takes it
  // off every email that has it, and an Undo that brought the emails back from Trash then left them
  // unlabelled. The label stays in Gmail, empty or not; the person can delete it there.
  toast(said(`Removed “${name}”. Its Gmail label is kept.`), { label: 'Undo', run: undo, redo });
}

async function addColumn(name, ask = false) {
  const existing = [settings.inboxName, ...settings.columns].map((n) => n.toLowerCase());
  if (existing.includes(name.toLowerCase())) { toast('There is already a column with that name.'); return; }
  if (existing.length >= 9) { toast('Nine columns at most.'); return; }
  const own = (state.allUserLabels || []).find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (own) settings.columnLabels[own.name] = own.name;
  const list = [...settings.columns];
  const col = own ? own.name : name;
  list.push(col);
  saveColumnList(list);
  if (ask) await askColumnTaskProject([col]);
}

// A new column can be mail-only (Paul, 2026-11-20): unticked, it goes in StediTask's "hidden" list, the same as
// a column whose project was closed there. Ticked, it gets its project (and a hidden one comes back).
function columnTaskProject(name, on) {
  const d = tasksData();
  const hidden = (d.hidden || []).includes(name);
  if (on === hidden) {
    d.hidden = on ? d.hidden.filter((x) => x !== name) : [...(d.hidden || []), name];
    saveTasks(null);
  }
}

// Every new mail column asks whether it should also be a StediTask project (Paul, 2026-11-20). No = StediMail only.
async function askColumnTaskProject(names) {
  if (!names.length) return;
  for (const n of names) columnTaskProject(n, false);   // kept out while the question is open (Google Tasks sync too)
  const one = names.length === 1;
  const yes = await askConfirm(one ? `Also add “${names[0]}” to StediTask as a project?` : `Also add these columns to StediTask as projects?\n\n${names.join(', ')}`,
    'Yes, add to StediTask', { cancelLabel: 'No, StediMail only', danger: false });
  for (const n of names) columnTaskProject(n, yes);
  if (tasks.open) renderTasks();
}

function renderAddColumn() {
  const tile = el('div', { class: 'add-column' });
  const first = settings.columns.length === 0;
  const plus = el('button', { class: 'add-btn' + (first ? ' first' : ''), title: 'Add column', 'aria-label': first ? 'Add your first column' : 'Add column' },
    first ? '+ Add a column' : '+');
  plus.addEventListener('click', () => {
    state.addingColumn = true;
    const input = el('input', { placeholder: 'New column, or one of your labels', 'aria-label': 'New column name, or one of your labels',
      list: 'own-label-list' });
    const taken = new Set(settings.columns.map((n) => labelNameOf(n)));
    const options = el('datalist', { id: 'own-label-list' }, [
      ...(state.spareBoardLabels || []).map((n) => el('option', { value: n, label: 'StediMail column (has its label already)' })),
      ...(state.allUserLabels || []).filter((l) => !taken.has(l.name)).map((l) => el('option', { value: l.name, label: 'your label' })),
    ]);
    let finished = false;
    const finish = (save) => {
      if (finished) return;
      finished = true;
      state.addingColumn = false;
      const typed = input.value.trim();
      const own = (state.allUserLabels || []).some((l) => l.name.toLowerCase() === typed.toLowerCase());
      const name = own ? typed : typed.replace(/\//g, '-');
      if (save && name) addColumn(name, true); else render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    tile.replaceChildren(input, options);
    input.focus();
  });
  tile.append(plus);
  if (first) tile.append(el('p', { class: 'add-hint' },
    'Columns sort your email, like To Do or Waiting. Each one is a Gmail label, made only when you add it.'));
  return tile;
}

// Gmail only matches whole words ("jace" won't find "Jacek"), so an empty search offers the names and
// words from known emails that start with what was typed, one click away.
function noMatches(q) {
  const last = (q.trim().split(/\s+/).pop() || '').toLowerCase();
  const box = el('div', { class: 'no-matches' }, [el('p', { class: 'hint' }, 'No matches.')]);
  if (last.length < 2 || /:/.test(last)) return box;
  const pool = [...state.threads.values(), ...state.suggestCache.values()];
  const people = new Map(), words = new Map();
  for (const t of pool) {
    for (const p of t.senders || []) {
      if (p.addr === state.me.toLowerCase()) continue;
      if ([p.name, ...p.name.split(/\s+/), p.addr].some((x) => x.toLowerCase().startsWith(last))) people.set(p.addr, p);
    }
    for (const w of `${t.subject} ${t.people}`.split(/[^\p{L}\p{N}'-]+/u)) {
      const lw = w.toLowerCase();
      if (lw.length > last.length && lw.startsWith(last)) words.set(lw, (words.get(lw) || 0) + 1);
    }
  }
  const prefix = q.trim().slice(0, q.trim().length - last.length);
  const tries = [
    ...[...people.values()].slice(0, 4).map((p) => [`${p.name} (${p.addr})`, `${prefix}from:${p.addr}`.trim()]),
    ...[...words].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([w]) => [w, `${prefix}${w}`]),
  ];
  if (!tries.length) return box;
  box.append(el('p', { class: 'hint' }, 'Gmail only finds whole words. Did you mean:'),
    el('div', { class: 'did-you-mean' }, tries.map(([label, query]) => {
      const b = el('button', { type: 'button' }, label);
      b.addEventListener('click', () => { $('#search').value = query; runSearch(query); });
      return b;
    })));
  return box;
}

function renderSearchColumn() {
  const { q, title, more } = state.search;
  const close = el('button', { class: 'icon-btn boxed', title: 'Close', 'aria-label': 'Close' }, xIcon());
  close.addEventListener('click', clearSearch);
  // Each folder/label remembers its own sort; all free-text searches share one.
  const col = { name: 'folder:' + (title || '') };
  const sort = sortOf(col);
  const ids = state.search.ids.filter((id) => state.threads.has(id));
  if (sort.key !== 'newest') ids.sort((a, b) => sort.cmp(state.threads.get(a), state.threads.get(b)));
  const sortBtn = iconButton(`Sort: ${sort.label}`, 'sort', (b) => openSortMenu(b, col));
  if (sort.key !== 'newest') sortBtn.classList.add('on');
  sortBtn.classList.add('boxed');   // in a box like the add-task ✓ (Paul, 2026-11-08)
  const node = el('section', { class: 'column search', 'data-col': '-1' }, [
    el('h2', {}, [columnCheckbox(-1), el('span', { class: 'q' }, title || `“${q}”`), el('span', { class: 'count' }, ids.length + (more ? '+' : '')), sortBtn, close]),
    el('div', { class: 'cards' }, ids.length
      ? ids.map((id) => renderCard(state.threads.get(id), -1))
      : title ? el('p', { class: 'hint' }, 'Nothing here.') : noMatches(q)),
  ]);
  node.append(...resizeHandles(node));
  return node;
}

const COLUMN_DRAG = 'application/x-mailboard-column';

// Columns other than the inbox (and the archiving column, which stays last)
// can be reordered by dragging their header.
const columnMovable = (col, i) => i > 0 && !col.archive;

function moveColumn(from, to, after) {
  const list = [...settings.columns];
  const [moved] = list.splice(from - 1, 1);
  let at = list.indexOf(settings.columns[to - 1]);
  if (after) at++;
  list.splice(at, 0, moved);
  const nodeOf = (i) => $('#board').querySelector(`.column[data-col="${i}"]`);
  const wasAt = new Map(columns().map((c, i) => [c.name, nodeOf(i)?.getBoundingClientRect().left]));
  saveColumnList(list, 250);                             // a reload would redraw the columns mid-slide
  // The columns slide to their new places, so it's clear what moved where.
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  columns().forEach((c, i) => {
    const node = nodeOf(i), dx = wasAt.get(c.name) - node?.getBoundingClientRect().left;
    if (dx) node.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 200, easing: 'ease-out' });
  });
}

// A see-through copy of a column follows the pointer while it's dragged. The browser's own drag image is
// switched off, as it is for cards, so there's one clear thing moving.
const columnGhost = {
  node: null,
  blank: null,
  listening: false,
  start(column, e) {
    if (!this.listening) {
      this.listening = true;
      this.blank = el('div', { style: 'position:fixed;left:-10px;top:-10px;width:1px;height:1px' });
      document.body.append(this.blank);
      document.addEventListener('dragover', (ev) => this.move(ev), true);
      document.addEventListener('drop', () => this.stop(), true);
      document.addEventListener('dragend', () => this.stop(), true);
    }
    const r = column.getBoundingClientRect();
    this.node = column.cloneNode(true);
    this.node.id = 'col-ghost';
    this.node.classList.remove('dragging-col');
    this.node.setAttribute('aria-hidden', 'true');
    this.node.style.width = `${r.width}px`;
    this.node.querySelectorAll('[data-id],[data-col],[draggable]').forEach((n) => {
      n.removeAttribute('data-id'); n.removeAttribute('data-col'); n.removeAttribute('draggable');
    });
    this.node.removeAttribute('data-col');
    this.dx = e.clientX - r.left; this.dy = e.clientY - r.top;
    document.body.append(this.node);
    e.dataTransfer.setDragImage(this.blank, 0, 0);
    this.move(e);
  },
  move(e) {
    if (this.node) this.node.style.transform = `translate(${e.clientX - this.dx}px, ${e.clientY - this.dy}px) rotate(1.5deg)`;
  },
  stop() { this.node?.remove(); this.node = null; },
};

// One width for every column. Dragging the handle at a column's top-left or top-right corner sets
// it for all of them; double-click a handle to go back to automatic widths. Remembered per browser.
const COL_MIN = 220, COL_MAX = 900;

function applyColumnWidth(w) {
  document.body.classList.toggle('cols-sized', !!w);
  if (w) document.body.style.setProperty('--col-w', `${w}px`);
  else document.body.style.removeProperty('--col-w');
}

function resizeHandles(node) {
  return ['left', 'right'].map((side) => {
    const h = el('div', { class: `col-resize ${side}`, title: 'Drag to resize all columns · double-click for automatic widths' });
    h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX, startW = node.getBoundingClientRect().width, dir = side === 'right' ? 1 : -1;
      h.setPointerCapture(e.pointerId);
      document.body.classList.add('col-resizing');
      const move = (ev) => {
        const w = Math.round(Math.min(COL_MAX, Math.max(COL_MIN, startW + dir * (ev.clientX - startX))));
        applyColumnWidth(w);
        settings.colWidth = w;
      };
      const up = () => {
        h.removeEventListener('pointermove', move);
        document.body.classList.remove('col-resizing');
        store.set('colWidth', settings.colWidth);
      };
      h.addEventListener('pointermove', move);
      h.addEventListener('pointerup', up, { once: true });
      h.addEventListener('pointercancel', up, { once: true });
    });
    h.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      settings.colWidth = null;
      store.set('colWidth', null);
      applyColumnWidth(null);
    });
    return h;
  });
}

// Double-click a column's header to minimize it to a strip with its name running down it; double-click
// the strip to bring it back. Cards can still be dropped on it. Remembered per browser; not on phones,
// which show one column at a time.
function toggleCollapsed(col, node) {
  const on = !settings.collapsedCols.includes(col.name);
  settings.collapsedCols = on
    ? [...settings.collapsedCols, col.name]
    : settings.collapsedCols.filter((name) => name !== col.name);
  store.set('collapsedCols', settings.collapsedCols);
  const from = node.offsetWidth;
  node.classList.toggle('collapsed', on);
  if (!on) {                                // opened: the new mail is in view now
    store.set('newMailCols', store.get('newMailCols', []).filter((name) => name !== col.name));
    node.classList.remove('new-mail');
  }
  // A quick fold, so it's clear what happened to the column.
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const frame = (width) => ({ flex: `0 0 ${width}px`, width: `${width}px`, minWidth: '0', maxWidth: 'none', overflow: 'hidden' });
  node.animate([frame(from), frame(node.offsetWidth)], { duration: 200, easing: 'ease-out' });
}

function renderColumn(col, i) {
  const ids = state.board[i] || [];
  const sort = sortOf(col);
  const sortBtn = iconButton(`Sort: ${sort.label}`, 'sort', (b) => openSortMenu(b, col));
  if (sort.key !== 'newest') sortBtn.classList.add('on');
  sortBtn.classList.add('boxed');   // in a box like the add-task ✓ (Paul, 2026-11-08)
  const closeBtn = i > 0 ? iconButton(`Remove column “${col.name}”`, null, () => removeColumn(i), xIcon()) : null;
  closeBtn?.classList.add('boxed');   // square box like ✓ and sort (Paul, 2026-11-08)
  // Tells Stediclick's magnet to aim at this button's left end, away from the column-width handle beside it.
  (closeBtn || sortBtn).classList.add('steady-aim-left');
  const taskBtn = addTaskButton(`Add a task to ${col.inbox ? GENERAL : col.name}`, () => openTaskDialog({ project: col.inbox ? GENERAL : col.name }));
  const range = sortOf(col).key === 'custom' && rangeOf(col);
  const rangeChip = range ? el('button', { type: 'button', class: 'range-chip', title: 'Change the dates' }, rangeLabel(range)) : null;
  rangeChip?.addEventListener('click', (e) => { e.stopPropagation(); pickDateRange(col); });
  const head = el('h2', {}, [columnCheckbox(i), el('span', { class: 'colname', title: col.name }, col.name), rangeChip, el('span', { class: 'count' }, ids.length + (state.more[i] ? '+' : '')),
    taskBtn, sortBtn, closeBtn]);
  const node = el('section', { class: 'column' + (settings.collapsedCols.includes(col.name) ? ' collapsed' + (store.get('newMailCols', []).includes(col.name) ? ' new-mail' : '') : ''), 'data-col': i }, [
    head,
    el('div', { class: 'cards' }, withMailTasks(col, ids, ids.map((id) => renderCard(state.threads.get(id), i)), sort)),
  ]);
  const cardsBox = node.querySelector('.cards');
  if (state.more[i]) cardsBox.append(el('div', { class: 'more-hint' }, state.loadingMore === col.name ? 'Loading more…' : 'Scroll for more'));
  cardsBox.addEventListener('scroll', () => {
    if (!state.more[i] || state.loading || state.loadingMore) return;
    if (cardsBox.scrollTop + cardsBox.clientHeight < cardsBox.scrollHeight - 300) return;
    columnLimits[col.name] = columnLimit(col) + columnBlock(col);
    state.loadingMore = col.name;
    const hint = cardsBox.querySelector('.more-hint');
    if (hint) hint.textContent = 'Loading more…';
    loadBoard().finally(() => { state.loadingMore = null; render(); });
  }, { passive: true });
  node.append(...resizeHandles(node));
  head.title = 'Double-click to minimize or restore this column';
  onDoubleClick(head, () => { if (!matchMedia('(max-width: 640px)').matches) toggleCollapsed(col, node); });
  const clearMarks = () => node.classList.remove('drop', 'insert-before', 'insert-after');
  if (columnMovable(col, i)) {
    head.draggable = true;
    head.classList.add('grab');
    head.title = 'Drag to move this column · double-click to minimize or restore it';
    head.addEventListener('dragstart', (e) => {
      state.dragging = true;
      e.dataTransfer.setData(COLUMN_DRAG, String(i));
      e.dataTransfer.effectAllowed = 'move';
      columnGhost.start(node, e);
      node.classList.add('dragging-col');
    });
    head.addEventListener('dragend', () => { state.dragging = false; node.classList.remove('dragging-col'); });
  }
  node.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes(COLUMN_DRAG)) {
      if (!columnMovable(col, i)) return; // not a place a column can go
      e.preventDefault();
      const r = node.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      node.classList.toggle('insert-after', after);
      node.classList.toggle('insert-before', !after);
      return;
    }
    e.preventDefault();
    node.classList.add('drop');
    placeMailGap(node.querySelector('.cards'), sort);
  });
  node.addEventListener('dragleave', (e) => { if (!node.contains(e.relatedTarget)) clearMarks(); });
  node.addEventListener('drop', (e) => {
    e.preventDefault();
    const after = node.classList.contains('insert-after');
    clearMarks();
    state.dragging = false;
    const from = e.dataTransfer.getData(COLUMN_DRAG);
    if (from) {
      if (Number(from) !== i) moveColumn(Number(from), i, after);
      return;
    }
    const id = e.dataTransfer.getData('text/plain');
    if (!id) return;
    // Dragging one of several checked cards moves them all.
    if (state.selected.has(id) && state.selected.size > 1 && !state.selectAll) runBulk('move', i);
    else moveWithUndo(id, i);
  });
  return node;
}

// The gap where a dragged email will land (Paul, 2026-11-16). Mail columns keep their sort order (newest
// first and so on), so the gap opens where the email's date puts it in the column under the pointer, not
// where the pointer is: you see where it ends up before letting go.
const mailDrag = { card: null, ph: el('div', { class: 'task-ph mail-ph', 'aria-hidden': 'true' }) };
function placeMailGap(cardsBox, sort) {
  const t = state.threads.get(state.dragId);
  if (!mailDrag.card || !t || !cardsBox) return;
  const ph = mailDrag.ph;
  const cards = [...cardsBox.querySelectorAll('.card[data-id]')].filter((c) => c !== mailDrag.card);
  // before the first email (not one nested under another) that sorts after the dragged one, else after the last
  const next = cards.find((c) => {
    if (c.classList.contains('nested')) return false;
    const o = state.threads.get(c.dataset.id);
    return o && sort.cmp(t, o) < 0;
  });
  const anchor = next || (cards.length ? cards[cards.length - 1].nextElementSibling : cardsBox.firstElementChild);
  const skip = (n) => { while (n && (n === mailDrag.card || n === ph)) n = n.nextElementSibling; return n; };
  if (ph.parentElement === cardsBox && skip(ph.nextElementSibling) === skip(anchor)) return;   // already there
  const from = ph.parentElement;
  slideCards([from, from === cardsBox ? null : cardsBox], () => cardsBox.insertBefore(ph, anchor === ph ? ph.nextElementSibling : anchor), '.card');
}
function endMailDrag() {
  const card = mailDrag.card;
  if (!card) return;
  mailDrag.card = null;
  mailDrag.ph.remove();
  card.style.display = '';
}

// Dragging a card (email or task) up past the top of its column's cards, onto the header bar or above it,
// scrolls that column up, faster the further up the pointer goes, to reach cards hidden above (Paul, 2026-11-17).
// Going down (Paul, 2026-11-18): the column reaches the bottom of the window, so there's no room below it;
// instead its bottom DRAG_EDGE px scroll it down, faster the closer to (or past) the bottom edge.
const DRAG_EDGE = 50;
const dragScroll = {
  on: false, x: 0, y: 0, frame: 0,
  tick() {
    dragScroll.frame = 0;
    if (!dragScroll.on) return;
    const col = [...document.querySelectorAll('.column:not(.collapsed)')].find((c) => {
      const r = c.getBoundingClientRect();
      return r.width && dragScroll.x >= r.left && dragScroll.x <= r.right;
    });
    const box = col?.querySelector('.cards');
    if (box) {
      const r = box.getBoundingClientRect();
      const above = r.top - dragScroll.y;
      const into = dragScroll.y - (r.bottom - DRAG_EDGE);          // how deep into the bottom strip
      if (above > 0 && box.scrollTop > 0) box.scrollTop -= Math.min(30, 4 + above / 4);
      else if (into > 0 && box.scrollTop + box.clientHeight < box.scrollHeight - 1) {
        box.scrollTop += Math.min(30, 4 + into / 3);
      }
    }
    dragScroll.frame = requestAnimationFrame(dragScroll.tick);
  },
};
document.addEventListener('dragstart', (e) => {
  if (!e.target.closest?.('.card')) return;
  dragScroll.on = true;
  if (!dragScroll.frame) dragScroll.frame = requestAnimationFrame(dragScroll.tick);
}, true);
document.addEventListener('dragover', (e) => { dragScroll.x = e.clientX; dragScroll.y = e.clientY; }, true);
const stopDragScroll = () => { dragScroll.on = false; cancelAnimationFrame(dragScroll.frame); dragScroll.frame = 0; };
document.addEventListener('dragend', stopDragScroll, true);
document.addEventListener('drop', stopDragScroll, true);
// A file dropped anywhere else would make the browser open it in place of StediMail, losing an unsent message.
for (const t of ['dragover', 'drop']) document.addEventListener(t, (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });

function renderCard(t, colIdx) {
  const color = colorOf(t);
  let where = null;
  if (colIdx < 0) { // search result: show which column it lives in
    const cols = columns();
    const c = columnOf(t, cols);
    const place = c >= 0 ? cols[c].name
      : t.labels.has('TRASH') ? 'Trash' : t.labels.has('SPAM') ? 'Spam' : snoozedLabelOf(t) || t.labels.has('SNOOZED') ? 'Snoozed' : 'Archived';
    where = el('span', { class: 'where' }, place);
  }
  const card = el('article', {
    class: 'card' + (t.unread ? ' unread' : '') + (t.id === state.openId ? ' open' : '') + (color ? ' colored' : '')
      + (state.selected.has(t.id) ? ' selected' : '') + (colIdx >= 0 && state.nestOf.has(t.id) ? ' nested' : '')
      + (colIdx >= 0 && state.nestKids.has(t.id) ? ' has-nest' : '')
      + (colIdx >= 0 && NEST_COLLAPSED[t.id] && store.get('newMailNests', []).includes(t.id) ? ' new-mail' : ''),
    hidden: colIdx >= 0 && NEST_COLLAPSED[state.nestOf.get(t.id)] ? '' : null,
    style: color ? `--card-color:${color.bg}` : null,
    tabindex: '0', draggable: 'true', 'data-id': t.id, 'data-col': colIdx,
    // A button to accessibility, with a name: so Stediclick's sticky buttons and magnet see each card
    // (plain <article>s weren't reported at all), and screen readers say what it is.
    role: 'button', 'aria-label': `${t.unread ? 'Unread: ' : ''}${t.subject}, from ${t.people}`,
  }, [
    el('div', { class: 'top' }, [
      checkbox('Select', state.selected.has(t.id), () => toggleSelect(t.id)),
      // A starred email: a yellow star just right of the sender (Paul, 2026-11-19).
      el('span', { class: 'people-wrap' }, [el('span', { class: 'people' }, t.people),
        t.labels?.has('STARRED') ? el('span', { class: 'card-star', title: 'Starred', role: 'img', 'aria-label': 'Starred' }, icon('starOn')) : null]),
      t.count > 1 ? el('span', { class: 'num' }, String(t.count)) : null,
      where,
      // The date a card sorts by, so the column reads in order; a returned email says when it was sent on hover.
      // Date AND time, even for today (Paul, 2026-11-16): sender, date, time across the top row
      el('time', sortTime(t) > t.date ? { title: `Sent ${dateLabel(t.date, true)}` } : {}, cardWhen(sortTime(t))),
    ]),
    el('div', { class: 'body' }, [
      el('span', { class: 'subj' }, t.subject),
      t.snippet ? ' - ' + t.snippet : '',
    ]),
    t.attachments ? el('div', { class: 'clip' }, [icon('clip'), String(t.attachments)]) : null,
    snoozedLabelOf(t) ? el('div', { class: 'snoozed' }, [icon('clock'), 'Back ' + whenLabel(snoozedLabelOf(t).due)]) : null,
    // Bottom row, left: the card's label; the hover buttons pop up to its right (Paul, 2026-11-16)
    el('span', { class: 'label-cell' }, [
      cardLabelField(t, () => card),
      el('span', { class: 'card-label-link', 'aria-hidden': 'true' }, 'Label'),   // the empty field's word, drawn as a link
    ]),
    el('div', { class: 'card-actions' }, [
      // Color first, then Gmail's own order: Archive, Spam, Delete, Read/Unread, Snooze (Paul, 2026-11-16)
      iconButton('Color', 'palette', (b) => openColorPicker(b, t.id)),
      iconButton('Archive', 'archive', () => forSelection(t.id, 'archive', () => archiveThread(t.id))),
      iconButton('Report spam', 'spam', () => forSelection(t.id, 'spam', () => spamThread(t.id))),
      iconButton('Delete', 'trash', () => forSelection(t.id, 'trash', () => confirmTrash(t.id))),
      // Always "Mark as unread" with the envelope-and-dot icon, even on unread emails (Paul, 2026-11-16).
      iconButton('Mark as unread', 'unread', () => forSelection(t.id, 'unread', () => { if (!t.unread) toggleRead(t.id); })),
      iconButton('Snooze', 'clock', (b) => openSnoozeMenu(b, t.id)),
    ]),
    // Along the bottom of the card, like the "earlier messages" bar in an open email (Paul, 2026-11-17)
    colIdx >= 0 && state.nestKids.has(t.id) ? nestToggle(t.id) : null,
  ]);
  card.addEventListener('pointerenter', () => peekCardActions(card));
  card.addEventListener('dragover', (e) => {
    const target = nestTargetFor(card, t, colIdx, e);
    if (!target) { if (nestHover.id) clearNestTarget(); return; }
    if (nestHover.id !== target) {
      clearNestTarget();
      nestHover.id = target; nestHover.since = performance.now();
    }
    const sameColumn = columnOf(state.threads.get(state.dragId), columns()) === colIdx;
    if (!sameColumn && performance.now() - nestHover.since < NEST_HOLD_MS) return;   // still just passing over
    e.preventDefault(); e.stopPropagation();
    card.closest('.column')?.classList.remove('drop');
    document.querySelector(`.card[data-id="${target}"]`)?.classList.add('nest-target');
  });
  card.addEventListener('drop', (e) => {
    const target = document.querySelector('.card.nest-target')?.dataset.id;
    const id = state.dragId;
    clearNestTarget();
    if (!target || !id) return;                          // an ordinary drop: the column handles it
    e.preventDefault(); e.stopPropagation();
    state.dragging = false;
    card.closest('.column')?.classList.remove('drop');
    nestWithUndo(id, target);
  });
  card.addEventListener('dragstart', (e) => {
    state.dragging = true;
    state.dragId = t.id;
    e.dataTransfer.setData('text/plain', t.id);
    e.dataTransfer.effectAllowed = 'move';
    dragGhost.start(e);
    card.classList.add('dragging');
    if (colIdx < 0) return;   // a search result: no gap
    mailDrag.card = card;
    mailDrag.ph.style.height = card.offsetHeight + 'px';
    // after the browser has taken its picture of the card: fold it away, leaving the gap in its place
    setTimeout(() => { if (mailDrag.card === card) { card.before(mailDrag.ph); card.style.display = 'none'; } });
  });
  card.addEventListener('dragend', () => { state.dragging = false; state.dragId = null; clearNestTarget(); card.classList.remove('dragging'); endMailDrag(); });
  if (colIdx >= 0 && state.nestKids.has(t.id)) {
    // A card with emails nested under it: double-click hides or shows them, like a task card folds
    // (Paul, 2026-11-17). A single click opens it once the double-click time passes with no second click.
    let timer = null;
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input, a')) return;
      if (timer) { clearTimeout(timer); timer = null; toggleNest(t.id); return; }
      timer = setTimeout(() => { timer = null; leaveThen(() => openThread(t.id))(); }, DOUBLE_CLICK_MS);
    });
  } else card.addEventListener('click', leaveThen(() => openThread(t.id)));
  return card;
}

function showCardLabel(id) {
  const text = state.cardLabels.get(id)?.text || '';
  document.querySelectorAll(`.card[data-id="${id}"] .card-label`).forEach((input) => { input.value = text; });
}

async function saveCardLabel(id, text) {
  const old = state.cardLabels.get(id);
  if ((old?.text || '') === text) return;
  const name = `${CARD_LABEL_PREFIX}${id}.${encodeCardLabel(text)}`;
  if (name.length > 225) { toast('That label is too long'); showCardLabel(id); return; }   // Gmail's limit
  const saving = text ? { id: null, text } : null;
  state.cardLabelSaves.set(id, saving);
  if (saving) state.cardLabels.set(id, saving); else state.cardLabels.delete(id);
  showCardLabel(id);
  try {
    if (state.boardNotes) {
      await saveBoardNotes((n) => { if (text) n.cards[id] = text; else delete n.cards[id]; });
      if (text) state.boardNotes.cards[id] = text; else delete state.boardNotes.cards[id];
    } else {
      if (saving) saving.id = (await hiddenLabel(name)).id;
      if (old?.id) await api(`/labels/${old.id}`, { method: 'DELETE' }).catch((e) => { if (!saving) throw e; });
    }
  } catch (e) {
    if (old) state.cardLabels.set(id, old); else state.cardLabels.delete(id);
    showCardLabel(id);
    if (!(e instanceof AuthError)) toast('Could not save the label: ' + e.message);
  } finally {
    if (state.cardLabelSaves.get(id) === saving) state.cardLabelSaves.delete(id);
  }
}

// Typed in place on the card: Enter or clicking away saves, Esc cancels, and an empty field removes it.
function cardLabelField(t, card) {
  const input = el('input', { class: 'card-label', type: 'text', placeholder: 'Label', 'aria-label': 'Label', maxlength: '80' });
  input.value = state.cardLabels.get(t.id)?.text || '';
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('focus', () => {
    state.typingCardLabel = true;
    card().draggable = false;                            // so dragging in the field selects text
  });
  input.addEventListener('blur', () => {
    state.typingCardLabel = false;
    card().draggable = true;
    saveCardLabel(t.id, input.value.trim());
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { showCardLabel(t.id); input.blur(); }
  });
  return input;
}

// The bar along the bottom of a parent card: shows or hides the emails under it, and says how many (and
// how many unread), worded like the "earlier messages" bar in an open email (Paul, 2026-11-17).
function nestToggle(id) {
  const kids = state.nestKids.get(id);
  const closed = !!NEST_COLLAPSED[id];
  const n = kids.length, s = n === 1 ? '' : 's';
  const unread = kids.filter((k) => state.threads.get(k).unread).length;
  const text = closed ? `▸ ${n} nested email${s}${unread ? ` (${unread} unread)` : ''}` : `▾ Hide ${n} nested email${s}`;
  const b = el('button', { type: 'button', class: 'nest-toggle', draggable: 'false', 'aria-expanded': String(!closed),
    title: `${closed ? 'Show' : 'Hide'} the emails nested under this one` }, text);
  b.addEventListener('click', (e) => { e.stopPropagation(); toggleNest(id); });
  return b;
}

// ---------- reader ----------

function findPart(part, mime) {
  if (!part) return null;
  if (part.mimeType === mime && part.body?.data && !part.filename) return part;
  for (const p of part.parts || []) { const hit = findPart(p, mime); if (hit) return hit; }
  return null;
}

function attachmentsOf(part, out = []) {
  if (!part) return out;
  if (part.filename && part.body?.attachmentId) out.push(part);
  for (const p of part.parts || []) attachmentsOf(p, out);
  return out;
}

function decodePart(part) {
  const ct = (part.headers || []).find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
  const charset = /charset="?([^";\s]+)/i.exec(ct)?.[1] || 'utf-8';
  const bytes = b64urlBytes(part.body.data);
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

const FRAME_HEAD = '<!doctype html><meta charset="utf-8"><base target="_blank"><style>' +
  'html,body{margin:0;color-scheme:light;background:#fff;color:#111;font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}' +
  // The frame is always sized to fit its email, so it never needs a scrollbar of its own. One would narrow
  // the text while it's being measured, and could flicker on and off as the frame changes size.
  'html{overflow-y:hidden!important}' +
  // Breathing room round the text (Paul, 2026-11-06), even if the email sets its own margins to nothing.
  'body{padding:14px 18px!important;box-sizing:border-box}' +
  'img{max-width:100%;height:auto}table{max-width:100%}' +
  '#mb-copy{position:absolute;z-index:9;font:12px system-ui,sans-serif;padding:2px 8px;border:1px solid #bbb;' +
  'border-radius:6px;background:#fde2e2;border-color:#f3a5a5;color:#8a1c1c;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.2)}</style>';

// Emails are always shown on white, so an email's dark-mode styling (often white text) must never apply,
// even when the computer is set to dark: its dark rules are switched off and its light rules always on.
function lightOnly(html) {
  const force = (css) => css.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi,
    (_, scheme) => (scheme.toLowerCase() === 'light' ? '(min-width:0)' : '(prefers-color-scheme:none)'));
  return html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, force).replace(/\bmedia\s*=\s*("[^"]*"|'[^']*')/gi, force);
}

// Pictures inside an email (logos, icons) are attached parts the HTML points at as "cid:<Content-ID>".
function partHeader(p, name) {
  return (p.headers || []).find((h) => h.name.toLowerCase() === name)?.value || '';
}
function inlineParts(part, out = []) {
  if (!part) return out;
  const cid = partHeader(part, 'content-id').replace(/^<|>$/g, '');
  if (cid && (part.body?.attachmentId || part.body?.data)) out.push({ cid, part });
  for (const p of part.parts || []) inlineParts(p, out);
  return out;
}
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function withInlineImages(m, content) {
  for (const { cid, part } of inlineParts(m.payload)) {
    if (!content.toLowerCase().includes('cid:' + cid.toLowerCase())) continue;
    try {
      const data = part.body.data || (await api(`/messages/${m.id}/attachments/${part.body.attachmentId}`)).data;
      const url = `data:${part.mimeType || 'image/png'};base64,${data.replace(/-/g, '+').replace(/_/g, '/')}`;
      content = content.replace(new RegExp('cid:' + escapeRe(cid), 'gi'), url);
    } catch {}
  }
  return content;
}
function referencedCids(m) {
  const html = findPart(m.payload, 'text/html');
  const content = html ? decodePart(html).toLowerCase() : '';
  return new Set(inlineParts(m.payload).filter(({ cid }) => content.includes('cid:' + cid.toLowerCase())).map(({ part }) => part));
}

function bodyFrame(m) {
  const html = findPart(m.payload, 'text/html');
  const text = html ? null : findPart(m.payload, 'text/plain');
  const content = html ? lightOnly(decodePart(html))
    : text ? `<div style="white-space:pre-wrap">${escapeHtml(decodePart(text))}</div>`
    : '<p><i>(no text content)</i></p>';
  // No allow-scripts: email content can never run code. allow-same-origin
  // lets us measure the content to size the frame.
  const frame = el('iframe', {
    class: 'body', title: 'Message',
    sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
  });
  // Set up (and size) the email as soon as its text is in, not at 'load': 'load' waits for every image,
  // and a slow ad or tracking server kept the frame a few lines tall for ~20 s (Paul, 2026-11-18).
  // Images that arrive later refit it (below). Each new srcdoc is a new document, set up once.
  const done = new WeakSet();
  let watchUntil = 0;
  const watch = () => {
    watchUntil = performance.now() + 15000;
    const tick = () => {
      if (setup()) return;
      if (performance.now() < watchUntil) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  frame.srcdoc = FRAME_HEAD + content;
  watch();
  if (html && /cid:/i.test(content)) withInlineImages(m, content).then((c) => { if (c !== content) { frame.srcdoc = FRAME_HEAD + c; watch(); } });
  frame.addEventListener('load', () => { if (!setup()) frame.__fit?.(); });
  return frame;

  // true once this document is set up; false while it isn't ready yet (or was already set up)
  function setup() {
    const doc = frame.contentDocument;
    // Before the srcdoc arrives the frame holds an empty about:blank; wait for the email's own document.
    if (!doc || doc.location.href !== 'about:srcdoc' || doc.readyState === 'loading' || !doc.body) return false;
    if (done.has(doc)) { frame.__fit?.(); return true; }
    done.add(doc);
    // Keys pressed inside the email body don't reach the app; pass Esc on so it still closes the email.
    doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') onKey({ key: 'Escape', target: frame }); });
    // Double-click in the message: it pops up big in the middle of the window, and back (Paul, 2026-12-11).
    // Not on a link or a picture someone might mean to open; the word a double-click selects is let go.
    doc.addEventListener('dblclick', (e) => {
      if (e.target.closest?.('a, button, input, textarea, select')) return;
      doc.getSelection()?.removeAllRanges();
      setReaderPop(!document.body.classList.contains('reader-pop'));
    });
    // Hovering any email address in the message (an email link, or an address typed as plain text)
    // shows a Copy button next to it.
    const btn = doc.createElement('button');
    btn.id = 'mb-copy'; btn.textContent = 'Copy'; btn.hidden = true;
    doc.body.append(btn);
    const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
    let hideTimer, lastMove = 0;
    let pointer = { x: 0, y: 0 };
    const showAt = (rect, addr) => {                    // just above the pointer; stays put for the same address
      clearTimeout(hideTimer);
      if (!btn.hidden && btn.dataset.addr === addr) return;
      btn.dataset.addr = addr;
      btn.hidden = false;
      btn.style.left = Math.max(2, pointer.x + doc.defaultView.scrollX - btn.offsetWidth / 2) + 'px';
      btn.style.top = Math.max(2, pointer.y + doc.defaultView.scrollY - btn.offsetHeight - 8) + 'px';
    };
    const hideSoon = () => { clearTimeout(hideTimer); hideTimer = setTimeout(() => { btn.hidden = true; }, 500); };
    const addressAt = (x, y) => {                         // the email address under the mouse, as {rect, addr}
      const pos = doc.caretRangeFromPoint?.(x, y);
      const node = pos?.startContainer;
      if (!node || node.nodeType !== 3) return null;
      for (const m of node.data.matchAll(EMAIL)) {
        if (pos.startOffset < m.index || pos.startOffset > m.index + m[0].length) continue;
        const r = doc.createRange();
        r.setStart(node, m.index); r.setEnd(node, m.index + m[0].length);
        const rect = r.getBoundingClientRect();
        if (x < rect.left - 2 || x > rect.right + 2 || y < rect.top - 2 || y > rect.bottom + 2) return null;
        return { rect, addr: m[0].replace(/\.$/, '') };
      }
      return null;
    };
    doc.addEventListener('mousemove', (e) => {
      if (e.timeStamp - lastMove < 40) return;          // at most ~25 checks a second
      lastMove = e.timeStamp;
      pointer = { x: e.clientX, y: e.clientY };
      if (e.target === btn) { clearTimeout(hideTimer); return; }
      const a = e.target.closest?.('a[href^="mailto:" i]');
      if (a) return showAt(a.getBoundingClientRect(), decodeURIComponent(a.getAttribute('href').slice(7).split('?')[0]));
      const hit = addressAt(e.clientX, e.clientY);
      if (hit) showAt(hit.rect, hit.addr); else hideSoon();
    });
    btn.addEventListener('click', (e) => { e.preventDefault(); copyAddress(btn.dataset.addr); btn.hidden = true; });
    // Measured with the frame collapsed: an email sized to its window ("height:100%") would otherwise get
    // taller every time the frame grew to fit it, without end. The holder keeps the reader's scroll in place.
    const fit = () => {
      const holder = frame.parentElement, de = doc.documentElement;
      // A fit left over from this email's first showing (before its own pictures were filled in, which
      // loads it again) measured the replaced, empty page as nothing and shrank the box to its smallest:
      // Gmail's "Address not found" bounce, with its error icon, couldn't be read (Paul, 2026-12-06).
      if (!holder || frame.contentDocument !== doc) return;
      holder.style.minHeight = holder.offsetHeight + 'px';
      const before = frame.style.height;
      frame.style.minHeight = '0';
      frame.style.height = '0';
      const height = de.scrollHeight;
      if (!height) { frame.style.height = before; frame.style.minHeight = holder.style.minHeight = ''; return; }
      frame.style.height = height + 'px';
      // A sideways scrollbar on a wide email takes room from the text; give it back.
      frame.style.height = height + Math.max(0, de.scrollHeight - de.clientHeight) + 'px';
      frame.style.minHeight = holder.style.minHeight = '';
    };
    fit();
    // Refit when an image (or font) finishes loading, or the reader changes width: the things that change an
    // email's height. No ResizeObserver on the email: fit() itself resizes it while measuring, so a watcher
    // woke itself up and Chrome kept logging "ResizeObserver loop completed with undelivered notifications"
    // (Paul, 2026-11-16).
    let refit = 0, lastWidth = doc.documentElement.clientWidth;
    const fitSoon = () => { if (!refit) refit = requestAnimationFrame(() => { refit = 0; fit(); }); };
    doc.addEventListener('load', fitSoon, true);           // images; load doesn't bubble, so listen on the way down
    doc.fonts?.addEventListener?.('loadingdone', fitSoon);
    frame.contentWindow.addEventListener('resize', () => {  // fires for our own height changes too: act on width only
      const w = doc.documentElement.clientWidth;
      if (w !== lastWidth) { lastWidth = w; fitSoon(); }
    });
    frame.__fit = fitSoon;
    return true;
  }
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadAttachment(msgId, part, threadId) {
  try {
    const r = await api(`/messages/${msgId}/attachments/${part.body.attachmentId}`);
    saveBlob(new Blob([b64urlBytes(r.data)], { type: part.mimeType }), part.filename);
    rememberDownload(msgId, threadId, part.filename);
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Download failed: ' + e.message);
  }
}

// The Downloads button lists attachments saved through StediMail, kept in this browser. It can't see the
// computer's Downloads folder: a web page isn't allowed to, so a listed file may since have been moved.
const DOWNLOADS_KEPT = 50;
// The icon stays red from a new download until it's next clicked (Paul, 2026-11-05).
function markDownloads(unseen) {
  store.set('downloadsUnseen', unseen);
  $('#btn-downloads').classList.toggle('unseen', unseen);
}

function rememberDownload(msgId, threadId, filename, driveId) {
  const others = store.get('downloads', []).filter((d) => d.msgId !== msgId || d.filename !== filename);
  if (others.length === store.get('downloads', []).length) markDownloads(true);   // new to the list, not a repeat
  store.set('downloads', [{ msgId, threadId, filename, at: Date.now(), ...(driveId ? { driveId } : {}) }, ...others].slice(0, DOWNLOADS_KEPT));
}

// Gmail's attachment ids don't last, so find the file in its message again by name.
async function downloadedPart(d) {
  const m = await api(`/messages/${d.msgId}?format=full`);
  return attachmentsOf(m.payload).find((p) => p.filename === d.filename);
}

async function downloadAgain(d) {
  if (d.driveId) { await downloadDriveFile(d.driveId, d.msgId, d.threadId); return; }
  try {
    const part = await downloadedPart(d);
    if (part) await downloadAttachment(d.msgId, part, d.threadId);
    else toast(`“${d.filename}” is no longer in that email`);
  } catch (e) {
    if (!(e instanceof AuthError)) toast('Could not download it: that email may have been deleted');
  }
}

// What the browser can show in a tab, going by the file's extension. A page can't open the copy on the
// computer, so this shows Gmail's copy. Only these types, never HTML or SVG: a file opened this way runs
// as part of StediMail, and anything in it that could run code could reach the Gmail sign-in.
const VIEWABLE = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  txt: 'text/plain;charset=utf-8', csv: 'text/plain;charset=utf-8', log: 'text/plain;charset=utf-8',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
};

async function openDownload(d) {
  const type = VIEWABLE[d.filename.split('.').pop().toLowerCase()];
  if (!type) {
    toast(`A browser can't open “${d.filename}”, so it's downloading instead`);
    await downloadAgain(d);
    return;
  }
  const tab = window.open('', '_blank');         // now, while it still counts as the click: pop-up blockers
  if (d.driveId) {
    try {
      const f = await fetchDriveFile(d.driveId, () => {});
      if (!f || !tab) { tab?.close(); if (f) toast('Allow pop-ups for StediMail to open files'); return; }
      const url = URL.createObjectURL(new Blob([f.blob], { type }));
      tab.opener = null;
      tab.location = url;
      setTimeout(() => URL.revokeObjectURL(url), 300000);
    } catch (e) {
      tab?.close();
      toast('Could not open it: ' + e.message);
    }
    return;
  }
  try {
    const part = await downloadedPart(d);
    if (!part) { tab?.close(); toast(`“${d.filename}” is no longer in that email`); return; }
    if (!tab) { toast('Allow pop-ups for StediMail to open files'); return; }
    const r = await api(`/messages/${d.msgId}/attachments/${part.body.attachmentId}`);
    const url = URL.createObjectURL(new Blob([b64urlBytes(r.data)], { type }));
    tab.opener = null;
    tab.location = url;
    setTimeout(() => URL.revokeObjectURL(url), 300000);
  } catch (e) {
    tab?.close();
    if (!(e instanceof AuthError)) toast('Could not open it: that email may have been deleted');
  }
}

function openDownloads(anchor) {
  markDownloads(false);
  if ($('#menu.downloads')) { closeMenu(); return; }
  closeMenu();
  closeColorPicker();
  const list = store.get('downloads', []);
  const menu = el('div', { class: 'menu downloads', id: 'menu', role: 'menu' }, [
    el('div', { class: 'menu-head' }, list.length ? 'Downloaded from StediMail' : 'Attachments you download from StediMail will be listed here'),
  ]);
  for (const d of list) {
    const name = el('button', { type: 'button', class: 'menu-item', role: 'menuitem', title: `Open ${d.filename}` }, [
      el('span', { class: 'name' }, d.filename), el('time', {}, dateLabel(d.at)),
    ]);
    name.addEventListener('click', () => openDownload(d));
    const open = el('button', { type: 'button', class: 'open-email', title: 'Open its email', 'aria-label': `Open the email with ${d.filename}` }, icon('mail'));
    open.addEventListener('click', leaveThen(() => openThread(d.threadId)));
    const folder = window.stediShowInFolder && el('button', { type: 'button', class: 'open-email', title: 'Show in its folder', 'aria-label': `Show ${d.filename} in its folder` }, icon('folder'));
    folder?.addEventListener('click', () => window.stediShowInFolder(d.filename));
    menu.append(el('div', { class: 'row' }, [name, folder, open].filter(Boolean)));
  }
  document.body.append(menu);
  placePopup(menu, anchor);
  menu.querySelector('button')?.focus();
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }));
}

async function copyAddress(addr) {
  try { await navigator.clipboard.writeText(addr); toast(`Copied ${addr}`); }
  catch { toast('Could not copy'); }
}

// From / To / Cc with each address on its own; hovering one shows the Copy button just above the pointer.
function addrLine(fields) {
  const line = el('div', { class: 'addr' });
  fields.filter(([, v]) => v).forEach(([label, value], i) => {
    if (i) line.append(' · ');
    line.append(label + ' ');
    splitAddrs(value).forEach((a, j) => {
      if (j) line.append(', ');
      line.append(el('span', { class: 'addr-item', 'data-addr': addrOf(a) }, a));
    });
  });
  return line;
}

// One floating Copy button. It's placed just above the pointer when it arrives on an address and then
// stays put (so the mouse can reach it); it hides shortly after the pointer leaves both.
function setupCopyFloat() {
  const btn = el('button', { type: 'button', id: 'copy-float', hidden: '' }, 'Copy');
  document.body.append(btn);
  let hideTimer;
  btn.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  btn.addEventListener('mouseleave', () => { hideTimer = setTimeout(() => { btn.hidden = true; }, 400); });
  btn.addEventListener('click', () => { copyAddress(btn.dataset.addr); btn.hidden = true; });
  document.addEventListener('mousemove', (e) => {
    const item = e.target.closest?.('.addr-item');
    if (e.target === btn) return;
    if (!item) { if (!btn.hidden && !hideTimer) hideTimer = setTimeout(() => { btn.hidden = true; hideTimer = null; }, 500); return; }
    clearTimeout(hideTimer); hideTimer = null;
    if (btn.hidden || btn.dataset.addr !== item.dataset.addr) {
      btn.dataset.addr = item.dataset.addr;
      btn.hidden = false;
      btn.style.left = Math.max(4, e.clientX - btn.offsetWidth / 2) + 'px';
      btn.style.top = Math.max(4, e.clientY - btn.offsetHeight - 8) + 'px';
    }
  });
  // The pointer going into an email's body (its own page, whose moves this page never sees) or out of the
  // window, or anything scrolling: hide it too, or it stays floating over the message (Paul, 2026-12-11).
  const hideSoon = () => { if (!btn.hidden && !hideTimer) hideTimer = setTimeout(() => { btn.hidden = true; hideTimer = null; }, 300); };
  document.addEventListener('mouseout', (e) => { if (!e.relatedTarget || e.relatedTarget.tagName === 'IFRAME') hideSoon(); });
  document.addEventListener('scroll', () => { clearTimeout(hideTimer); hideTimer = null; btn.hidden = true; }, true);
  window.addEventListener('blur', hideSoon);
}

function renderMessage(m, expanded) {
  const from = header(m, 'from');
  const to = header(m, 'to');
  const cc = header(m, 'cc');
  const subject = header(m, 'subject');
  const details = el('details', { class: 'message' }, [
    el('summary', {}, [
      el('strong', {}, displayName(from)),
      el('time', {}, dateLabel(Number(m.internalDate), true)),
      el('div', { class: 'msg-subject' }, subject || '(no subject)'),
      el('div', { class: 'snippet' }, decodeEntities(m.snippet || '')),
    ]),
  ]);
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    details.append(addrLine([['From', from], ['To', to], ['Cc', cc]]));
    details.append(bodyFrame(m));
    const shownInside = referencedCids(m);           // pictures shown in the email aren't listed as files
    const files = attachmentsOf(m.payload).filter((p) => !shownInside.has(p));
    const driveFiles = driveFilesIn(m);
    if (files.length || driveFiles.length) {
      details.append(el('div', { class: 'files' }, [...files.map((p) => {
        const b = el('button', {}, '📎 ' + p.filename);
        b.addEventListener('click', () => downloadAttachment(m.id, p, m.threadId));
        return b;
      }), ...driveFiles.map((f) => {
        const label = '☁ ' + f.name;
        const b = el('button', { title: 'Download from Google Drive' }, label);
        b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          await downloadDriveFile(f.id, m.id, m.threadId, (part) => { b.textContent = `${label}: ${Math.round(part * 100)}%`; });
          b.textContent = label;
          b.disabled = false;
        });
        return b;
      })]));
    }
  };
  details.open = expanded;
  if (expanded) load();
  details.addEventListener('toggle', () => { if (details.open) load(); });
  return details;
}

// Star, and Move to folder, in an open email (Paul, 2026-11-12). A folder is one of the person's own Gmail
// labels (not a board column); moving there adds the label and takes it out of the Inbox, like Gmail's
// "Move to". Then StediMail offers a rule, so future emails with that subject go there by themselves.
async function toggleStar(id) {
  const t = state.threads.get(id);
  const on = !t?.labels.has('STARRED');
  try {
    await api(`/threads/${id}/modify`, { method: 'POST', body: on ? { addLabelIds: ['STARRED'] } : { removeLabelIds: ['STARRED'] } });
    if (t) { if (on) t.labels.add('STARRED'); else t.labels.delete('STARRED'); }
    refreshReaderActions(id);
    render();
    toast(on ? 'Starred' : 'Star removed');
  } catch (e) { if (!(e instanceof AuthError)) toast('Could not change the star: ' + e.message); }
}

const folderLabels = () => state.userLabels.filter((l) => !l.name.startsWith(LABEL_PREFIX));

function openFolderMenu(anchor, id) {
  openMenu(anchor, [
    { heading: 'Move to folder' },
    ...folderLabels().map((l) => ({ label: l.name, run: () => moveToFolder(id, l) })),
    { sep: true },
    { label: 'New folder…', run: async () => {
      const name = prompt('New folder name')?.trim().replace(/^\/+|\/+$/g, '');
      if (!name) return;
      try {
        const l = await api('/labels', { method: 'POST', body: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' } });
        storeUserLabel(l);
        moveToFolder(id, l);
      } catch (e) { if (!(e instanceof AuthError)) toast('Could not make the folder: ' + e.message); }
    } },
  ]);
}

async function moveToFolder(id, l) {
  const t = state.threads.get(id);
  try {
    await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: [l.id], removeLabelIds: ['INBOX'] } });
    if (t) { t.labels.add(l.id); t.labels.delete('INBOX'); }
    assign(columns());
    render();
    refreshReaderActions(id);
    toast(`Moved to “${l.name}”`, { label: 'Undo', run: async () => {
      await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: ['INBOX'], removeLabelIds: [l.id] } });
      if (t) { t.labels.delete(l.id); t.labels.add('INBOX'); }
      assign(columns()); render(); refreshReaderActions(id);
    } });
  } catch (e) { if (!(e instanceof AuthError)) toast('Could not move it: ' + e.message); }
}

// StediMail never changes Gmail's settings, so it doesn't ask for that permission (Paul, 2026-11-16): the
// "Make a rule for this?" offer after Move to folder (made Gmail filters) is gone, and signatures are made
// and changed in Gmail itself.

function refreshReaderActions(id) {
  const box = $('#reader-actions');
  if (box && state.openId === id) renderActions(box, id);
}

function renderActions(box, id) {
  const cols = columns();
  const t = state.threads.get(id);
  const current = t ? columnOf(t, cols) : -1;
  const color = t && colorOf(t);
  const gmail = el('a', {
    href: `https://mail.google.com/mail/?authuser=${encodeURIComponent(state.me)}#all/${id}`,
    target: '_blank', rel: 'noopener',
  }, 'Open in Gmail');
  box.replaceChildren(
    el('span', { class: 'label' }, 'Move to'),
    ...cols.map((c, i) => {
      const b = el('button', { class: i === current ? 'current' : null }, c.name);
      b.disabled = i === current;
      b.addEventListener('click', () => moveWithUndo(id, i));
      return b;
    }),
    el('span', { class: 'row-break' }),     // the icons always start their own line
    // Gmail's order (Paul, 2026-11-19): Archive, Report spam, Delete | Mark unread, Snooze, Add to Tasks |
    // ⋮ More (star, color, move to folder, open in Gmail). The buttons have no box: just the icon in a full-size place to click.
    iconButton('Archive', 'archive', () => archiveThread(id)),
    iconButton('Report spam', 'spam', () => spamThread(id)),
    iconButton('Delete', 'trash', () => confirmTrash(id)),
    el('span', { class: 'tool-sep' }),
    t?.unread
      ? iconButton('Mark as read', 'read', () => toggleRead(id))
      : iconButton('Mark as unread', 'unread', () => toggleRead(id)),
    iconButton('Snooze', 'clock', (b) => openSnoozeMenu(b, id)),
    iconButton('Add to Tasks', 'addTask', () => openTaskDialog({ project: GENERAL, title: t?.subject || '',
      notes: `${t?.subject || 'Email'}: https://mail.google.com/mail/?authuser=${encodeURIComponent(state.me)}#all/${id}` })),
    el('span', { class: 'tool-sep' }),
    // ⋮: the star, color and Move to folder as icons (Paul, 2026-11-19).
    iconButton('More', 'more', (b) => openMenu(b, [
      { icons: [
        t?.labels.has('STARRED') ? { icon: 'starOn', label: 'Remove star', run: () => toggleStar(id) } : { icon: 'star', label: 'Add star', run: () => toggleStar(id) },
        { icon: 'palette', label: color ? `Color: ${color.name}` : 'Color', run: () => setTimeout(() => openColorPicker(b, id)) },
        { icon: 'folder', label: 'Move to folder', run: () => setTimeout(() => openFolderMenu(b, id)) },
      ] },
    ])),
    // Open in Gmail back on the row as a plain link, not in ⋮ (Paul, 2026-12-06).
    gmail,
    // Unsubscribe sits right after "Open in Gmail" (Paul, 2026-11-03), kept when this row is redrawn.
    ...(state.unsub?.id === id ? [state.unsub.el] : []),
  );
}

const EMOJI = '😀 😂 😊 😍 🙂 😉 😎 🤔 😢 😮 👍 👎 👏 🙏 💪 👋 ❤️ 🎉 ✅ ❌ ⭐ 🔥 💡 📎'.split(' ');
const nameOf = (a) => (/^\s*"?([^"<]+?)"?\s*</.exec(a)?.[1] || addrOf(a)).trim();

// Reply box: Reply all by default (Reply only = just the sender), a formatted editor, and Gmail-style
// controls along the bottom: Send + Archive, Send, formatting, attach, link, emoji.
// Safe HTML for the editor from a saved draft (no scripts, styles, frames or event handlers).
function cleanHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach((n) => n.remove());
  doc.querySelectorAll('*').forEach((n) => [...n.attributes].forEach((a) => {
    if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) n.removeAttribute(a.name);
  }));
  return doc.body.innerHTML;
}

// Unsent reply text is kept as a Gmail draft on the thread when the email is closed (Esc, ✕, or
// opening another email), and comes back in the reply box when it's reopened.
// Leaving an email being written (✕, Esc, another card, New email, StediTask) asks first, just below the
// pointer, instead of quietly saving a draft (Paul, 2026-11-19). Esc or a click outside the box = keep writing.
let askingToLeave = false;   // one question at a time (a bounced Esc or double click)
async function okToLeaveWriting() {
  const d = state.replyDraft;
  if (!d?.pending?.()) return true;
  if (askingToLeave) return false;
  const saved = d.hasDraft?.();
  askingToLeave = true;
  // Simple, the same every time (Paul, 2026-11-19): Yes saves it to Drafts, No throws it away (a draft saved
  // earlier is deleted too). Esc or a click outside the box: neither, the email stays open.
  // Styled like the other warnings (plain No, red Yes), the question on the right above them (Paul, 2026-11-19).
  const choice = await askChoice('Save to drafts?', [['keep', null], ['discard', 'No'], ['save', 'Yes', 'danger']],
    1, { near: { x: pointer.x, y: pointer.y }, right: true }).finally(() => { askingToLeave = false; });
  if (choice === 'keep') return false;
  if (choice === 'discard') {
    if (state.replyDraft === d) state.replyDraft = null;                         // closing then saves nothing
    if (saved) {
      // Gone everywhere: the Drafts column closes, and the board, label columns and sidebar counts are read
      // again without it (Paul, 2026-11-19).
      closeDraftsFolder();
      d.discard().then(() => { toast('Draft deleted'); loadBoard(); },
        (e) => { if (!(e instanceof AuthError)) toast('Could not delete the draft: ' + e.message); });
    }
  }
  return true;
}
const leaveThen = (fn) => async () => { if (await okToLeaveWriting()) fn(); };

async function flushReplyDraft() {
  const d = state.replyDraft;
  state.replyDraft = null;
  if (d) await d.save().catch((e) => { if (!(e instanceof AuthError)) toast('Could not save draft: ' + e.message); });
}

// Typed web and email addresses become links (Paul, 2026-12-06: "it should be turned into a hyperlink no
// matter what"). Turns every address in the message that isn't a link yet into one: https://…, www.…,
// name.com-style addresses and email addresses. While typing, the word the cursor is still on is left
// alone until a space, Enter or a paste ends it; before sending, everything is done.
const AUTO_LINK = /\b[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b|\bhttps?:\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gov|mil|io|co|us|uk|ca|au|de|fr|info|biz|me|tv|app|dev|ai|ly|gg|xyz|online|site|news)(?:\/[^\s<>"]*)?(?![\w@])/gi;
function autoLink(root, spareCaretWord) {
  const sel = window.getSelection();
  const caret = spareCaretWord && sel?.rangeCount && root.contains(sel.anchorNode) ? sel.getRangeAt(0) : null;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT,
    { acceptNode: (n) => (n.parentElement?.closest('a, [data-forward] a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  const nodes = [];
  for (let n = walk.nextNode(); n; n = walk.nextNode()) nodes.push(n);
  let made = 0;
  for (let node of nodes) {
    AUTO_LINK.lastIndex = 0;
    const found = [];
    for (let m; (m = AUTO_LINK.exec(node.data));) {
      const word = m[0].replace(/[.,!?;:)\]}'"]+$/, '');        // a full stop after an address isn't part of it
      if (/^[\w.-]+$/.test(word) && /^\d/.test(word.split('.').pop())) continue;   // numbers like 3.14
      found.push([m.index, word]);
    }
    for (const [at, word] of found.reverse()) {            // from the end, so earlier offsets stay right
      if (caret && caret.startContainer === node && caret.startOffset >= at && caret.startOffset <= at + word.length) continue;
      const r = document.createRange();
      r.setStart(node, at); r.setEnd(node, at + word.length);
      const href = word.includes('@') && !/^https?:/i.test(word) ? 'mailto:' + word : /^[a-z]+:/i.test(word) ? word : 'https://' + word;
      r.surroundContents(el('a', { href }));                // live ranges (the cursor) move along with the text
      made++;
    }
  }
  return made;
}

// Formatted editor with attachments, shared by the reply box and the compose window: the editor, its
// attachment chips, emoji pop-up and the formatting buttons (B I U, lists, attach, link, emoji).
function richEditor(placeholder, changed) {
  const files = [], links = [];   // links: files too big for email, on the way to Drive or already there
  const editor = el('div', { class: 'reply-editor', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true',
    'data-placeholder': placeholder });
  editor.addEventListener('input', changed);
  // An address becomes a link once the word ends: a space, Enter, a paste, or leaving the message.
  editor.addEventListener('input', (e) => {
    const t = e.inputType || '';
    if ((t === 'insertText' && /\s/.test(e.data || '')) || /^insert(Paragraph|LineBreak|FromPaste|FromDrop|ReplacementText)$/.test(t)) {
      if (autoLink(editor, true)) changed();
    }
  });
  editor.addEventListener('blur', () => { if (autoLink(editor, false)) changed(); });
  const chips = el('div', { class: 'reply-files' });
  const removeBtn = (name, run) => {
    const x = el('button', { type: 'button', title: 'Remove', 'aria-label': `Remove ${name}` }, '✕');
    x.addEventListener('click', run);
    return x;
  };
  const linkText = (l) => (l.status === 'uploading' ? `☁ ${l.file.name}: uploading to Drive ${l.percent}%`
    : l.status === 'ready' ? `☁ ${l.file.name} (${fileSize(l.file.size)}), Drive link`
      : `☁ ${l.file.name}: didn't upload. Remove it and attach it again.`);
  const removeLink = (l) => {
    links.splice(links.indexOf(l), 1);
    l.abort?.();
    if (l.id) removeFromDrive(l.id);     // never sent, so it needn't stay in their Drive
    changed();
    renderChips();
  };
  const renderChips = () => chips.replaceChildren(
    ...files.map((f, i) => el('span', { class: 'chip' }, [`📎 ${f.name} (${fileSize(f.size)})`,
      removeBtn(f.name, () => { files.splice(i, 1); changed(); renderChips(); })])),
    ...links.map((l) => {
      l.label = el('span', { role: 'status' }, linkText(l));
      return el('span', { class: 'chip' + (l.status === 'failed' ? ' failed' : '') }, [l.label, removeBtn(l.file.name, () => removeLink(l))]);
    }),
  );
  const startLink = (file) => {
    const l = { file, status: 'uploading', percent: 0 };
    links.push(l);
    l.done = shareOnDrive(file, (part) => {
      l.percent = Math.round(part * 100);
      if (l.label) l.label.textContent = linkText(l);       // only the words, so the ✕ stays still under the pointer
    }, (abort) => { l.abort = abort; }).then((r) => {
      l.status = 'ready';
      l.id = r.id;
      l.url = r.url;
      changed();
    }).catch((e) => {
      l.status = 'failed';
      if (links.includes(l)) toast(`Could not upload ${file.name}: ${e.message}`);
    }).finally(() => { l.abort = null; if (links.includes(l)) renderChips(); });
  };
  const addFiles = async (picked) => {
    const { fit, big } = splitForEmail(files, picked);
    files.push(...fit);
    if (fit.length) { changed(); renderChips(); }
    if (!big.length) return;
    const names = big.map((f) => `${f.name} (${fileSize(f.size)})`).join(', ');
    const yes = await askConfirm(`${names} ${big.length > 1 ? 'are' : 'is'} too big to send with the email. Upload to your Google Drive and put a link in the email?\n\nOnly the people you send the email to can open it, and they need to be signed in with that address. It stays in your Drive until you delete it.`, 'Upload to Drive');
    if (!yes) { toast('Not attached: too big for email'); return; }
    big.forEach(startLink);
    changed();
    renderChips();
  };
  const picker = el('input', { type: 'file', multiple: '', hidden: '' });
  picker.addEventListener('change', () => { const picked = [...picker.files]; picker.value = ''; addFiles(picked); });
  // Drag files from the desktop or a file manager onto the message to attach them, instead of going through
  // Attach file (Paul, 2026-11-22). The whole reply box / compose window takes the drop and lights up while
  // files are over it.
  const takeDrops = (box) => {
    const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
    const off = () => box.classList.remove('file-over');
    box.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      box.classList.add('file-over');
    });
    box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) off(); });
    box.addEventListener('drop', (e) => {
      // A file manager item it won't hand over as a file (anything in the Trash, say) comes as just its address,
      // which the browser would type into the message (Paul, 2026-11-22). Web links still drop in as text.
      if (!hasFiles(e)) {
        const where = (e.dataTransfer?.getData('text/uri-list') || '').split(/\r?\n/).filter((u) => u && !u.startsWith('#'));
        if (!where.length || !where.every((u) => !/^https?:/i.test(u))) return;
        e.preventDefault();
        e.stopPropagation();
        off();
        toast(where.some((u) => /^trash:/i.test(u))
          ? 'That file is in the Trash, and the file manager won\u2019t hand it over from there. Restore it first, then drag it from its folder.'
          : 'Couldn\u2019t attach that: the file manager sent only its address, not the file. Try Attach file instead.');
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      off();
      const dropped = [...e.dataTransfer.files];
      if (dropped.length) addFiles(dropped);
    });
    // Pasting a picture or a copied file (Ctrl+V) attaches it too (Paul, 2026-11-22). Text pastes as plain
    // text (Paul, 2026-12-05: pasted links kept their page's colours and couldn't be seen).
    // Screenshots arrive all named "image.png", so they get a name with the time instead.
    box.addEventListener('paste', (e) => {
      const pasted = [...(e.clipboardData?.files || [])];
      if (!pasted.length) {
        const text = e.clipboardData?.getData('text/plain');
        if (text && editor.contains(e.target) && e.clipboardData.types.includes('text/html')) {
          e.preventDefault();
          document.execCommand('insertText', false, text);
        }
        return;
      }
      e.preventDefault();
      const time = new Date().toTimeString().slice(0, 8).replace(/:/g, '-');
      addFiles(pasted.map((f, i) => (!f.name || /^image\.\w+$/i.test(f.name)
        ? new File([f], `Pasted picture ${time}${pasted.length > 1 ? `-${i + 1}` : ''}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })
        : f)));
    });
  };

  const fmt = (cmd, arg) => { editor.focus(); document.execCommand(cmd, false, arg); };
  const tool = (label, text, run, cls = '') => {
    const b = el('button', { type: 'button', class: 'tool ' + cls, title: label, 'aria-label': label }, text);
    b.addEventListener('mousedown', (e) => e.preventDefault());     // keep the text selection in the editor
    b.addEventListener('click', run);
    return b;
  };
  const emojiPop = el('div', { class: 'emoji-pop', hidden: '' },
    EMOJI.map((em) => tool(em, em, () => { fmt('insertText', em); emojiPop.hidden = true; })));
  const linkTool = () => {
    const url = prompt('Link address (https://…)');
    if (!url) return;
    const href = /^[a-z]+:/i.test(url) ? url : 'https://' + url;
    if (window.getSelection()?.toString()) fmt('createLink', href); else fmt('insertHTML', `<a href="${escapeHtml(href)}">${escapeHtml(url)}</a>`);
  };
  // Signature (Paul, 2026-11-12; read-only since 2026-11-16): the signatures in Gmail's settings, one per sending
  // address (all Google lets an app see), added at the end of the message on a click. They're made and changed
  // in Gmail only (the menu opens Gmail's settings), so StediMail needs no permission to change Gmail's settings.
  const putSignature = (html) => {
    editor.querySelector('[data-signature]')?.remove();
    editor.append(el('div', { 'data-signature': '' }));
    const box = editor.querySelector('[data-signature]');
    box.innerHTML = '<br>-- <br>' + cleanHtml(html);
    changed();
  };
  const sigBtn = tool('Signature', 'Signature', async () => {
    const sigs = await loadSignatures();
    const has = !!editor.querySelector('[data-signature]');
    // The signature designed in StediMail, offered right here (Paul, 2026-11-19). Switched off the same day, for
    // now: the goal is a signature saved in Gmail that works in Gmail itself, for company users. Set to
    // sigDesigned() to bring it back.
    const mine = SIG_OFFER_DESIGNED ? sigDesigned() : null;
    openMenu(sigBtn, [
      ...(sigs.length || mine ? [{ heading: has ? 'Put back at the end' : 'Add a signature' }] : []),
      ...(mine ? [{ label: 'Signature designed in StediMail', run: async () => putSignature(sigHtml(mine, await sigIconsReady())) }] : []),
      ...sigs.map((x) => ({ label: sigs.length === 1 ? (has ? 'Put signature back at the end' : 'Add signature') : x.address, run: () => putSignature(x.html) })),
      ...(has ? [{ label: 'Remove signature from this message', run: () => { editor.querySelector('[data-signature]')?.remove(); changed(); } }] : []),
      ...(sigs.length || mine || has ? [{ sep: true }] : []),
      { label: mine ? 'Change the designed signature…' : 'Design a signature…', run: openSignatureDesigner },
      { label: sigs.length ? 'Change signatures in Gmail…' : mine ? 'Set up a signature in Gmail…' : 'No signature yet: set one up in Gmail…', run: openGmailSignatures },
    ]);
  }, 'word');
  const formatTools = [
    tool('Bold', 'B', () => fmt('bold'), 'b'), tool('Italic', 'I', () => fmt('italic'), 'i'),
    tool('Underline', 'U', () => fmt('underline'), 'u'),
    tool('Bulleted list', '•', () => fmt('insertUnorderedList')), tool('Numbered list', '1.', () => fmt('insertOrderedList')),
    el('span', { class: 'sep' }),
    tool('Attach files', 'Attach file', () => picker.click(), 'word'), tool('Insert link', 'Insert link', linkTool, 'word'),
    tool('Emoji', '😊', () => { emojiPop.hidden = !emojiPop.hidden; }),
    sigBtn,
  ];
  return {
    editor, chips, emojiPop, picker, files, formatTools, takeDrops,
    isEmpty: () => !editor.innerText.trim() && !files.length && !links.length,
    content: () => {
      autoLink(editor, false);
      const ready = links.filter((l) => l.status === 'ready');
      return {
        text: editor.innerText + ready.map((l) => `\n\n${l.file.name} (${fileSize(l.file.size)}): ${l.url}`).join(''),
        html: editor.innerHTML + ready.map((l) => `<div><br></div><div>☁ <a data-drive-file="${escapeHtml(l.id)}" href="${escapeHtml(l.url)}">${escapeHtml(l.file.name)}</a> (${fileSize(l.file.size)}, Google Drive)</div>`).join(''),
        files,
      };
    },
    notReady() {                                    // why it can't be sent yet, if so
      const l = links.find((x) => x.status !== 'ready');
      return l && (l.status === 'uploading' ? `Still uploading ${l.file.name}` : `${l.file.name} didn't upload. Remove it first.`);
    },
    settled: () => Promise.all(links.map((l) => l.done)),
    driveIds: () => [...new Set([   // this session's uploads, and any in the text of a reopened draft
      ...links.map((l) => l.id),
      ...[...editor.querySelectorAll('a[data-drive-file]')].map((a) => a.dataset.driveFile),
    ])],
    // Forward (Paul, 2026-11-19): the email below the cursor, as Gmail does, with its attachments; off again takes both.
    forwarded: [],
    addForward(m) {
      const html = findPart(m.payload, 'text/html'), text = findPart(m.payload, 'text/plain');
      const body = html ? cleanHtml(decodePart(html)) : escapeHtml(text ? decodePart(text) : '').replace(/\n/g, '<br>');
      const line = (k, v) => v ? `${k}: ${escapeHtml(v)}<br>` : '';
      editor.innerHTML = '<div><br></div><div data-forward="">---------- Forwarded message ---------<br>' + line('From', header(m, 'from')) +
        line('Date', header(m, 'date')) + line('Subject', header(m, 'subject')) + line('To', header(m, 'to')) + line('Cc', header(m, 'cc')) + '<br>' + body + '</div>';
      const mine = this.forwarded = [];
      Promise.all(attachmentsOf(m.payload).map(async (p) => {
        const r = await api(`/messages/${m.id}/attachments/${p.body.attachmentId}`);
        return new File([b64urlBytes(r.data)], p.filename, { type: p.mimeType });
      })).then((got) => { if (this.forwarded !== mine) return; mine.push(...got); files.push(...got); renderChips(); })
        .catch(() => toast('Could not add the email\u2019s attachments'));
      changed();
    },
    removeForward() {
      editor.querySelector('[data-forward]')?.remove();
      for (const f of this.forwarded) { const i = files.indexOf(f); if (i >= 0) files.splice(i, 1); }
      this.forwarded = []; renderChips(); changed();
    },
    loadDraft(message) {                            // pick up where Paul left off: text, formatting, attachments
      const html = findPart(message.payload, 'text/html'), text = findPart(message.payload, 'text/plain');
      editor.innerHTML = html ? cleanHtml(decodePart(html)) : escapeHtml(text ? decodePart(text) : '').replace(/\n/g, '<br>');
      Promise.all(attachmentsOf(message.payload).map(async (p) => {
        const r = await api(`/messages/${message.id}/attachments/${p.body.attachmentId}`);
        return new File([b64urlBytes(r.data)], p.filename, { type: p.mimeType });
      })).then((got) => { files.push(...got); renderChips(); }).catch(() => toast('Could not load the draft\'s attachments'));
    },
  };
}

// Dictation: the browser's own speech recognition types into the editor at the cursor. Listening ends on a
// click or when the browser hears silence, so the microphone never stays on unattended. Browsers without
// speech recognition (Firefox) get no buttons. There are two: a small one in the toolbar, always there, and
// a big one centered in an empty editor, which goes away at a touch anywhere else in the reply window.
// Spoken punctuation (Paul, 2026-11-18): "how are you question mark" types "how are you?", and "new line" /
// "new paragraph" start a new line or paragraph, instead of typing the words out. The mark joins the word
// before it; a sentence's first word gets a capital. afterStop: what's already there ends a sentence (or is empty).
const SPOKEN_MARKS = [
  // Chrome may add its own full stop or comma to what it hears ("New paragraph."): the command takes it along
  // (Paul, 2026-12-09: "new paragraph" was typed with a stray mark, or not at all, the first time round).
  [/[ \t]*\bnew paragraph\b[.,?!;:]*\s*/gi, '\n\n'], [/[ \t]*\bnew ?line\b[.,?!;:]*\s*/gi, '\n'],
  [/[\s,.]*\bquestion mark\b[.,]?/gi, '?'], [/[\s,.]*\bexclamation (?:point|mark)\b[.,]?/gi, '!'],
  [/[\s,.]*\bfull stop\b[.,]?/gi, '.'],
  // "period" is also a plain word: not after the, a, trial, grace… ("the trial period ends")
  [/\s*(?<!\b(?:the|a|an|this|that|each|per|same|one|trial|grace|waiting|time|billing|pay|notice|holiday|probation|cooling[- ]off|free|rest|test|sample)\s)\bperiod\b/gi, '.'], [/\s*\bcomma\b/gi, ','], [/\s*\bsemicolon\b/gi, ';'], [/\s*\bcolon\b/gi, ':'],
];
function spokenPunctuation(said, afterStop) {
  let t = said.trim();
  for (const [re, mark] of SPOKEN_MARKS) t = t.replace(re, mark);
  t = t.replace(/([.?!])(\p{L})/gu, '$1 $2')                                  // "you?fine" → "you? fine"
    .replace(/([.?!]\s+|\n)(\p{Ll})/gu, (m, a, b) => a + b.toUpperCase());   // a new sentence or line starts with a capital
  if (afterStop) t = t.replace(/^(\p{Ll})/u, (m) => m.toUpperCase());
  return t;
}
const endsSentence = (text) => !text.trim() || /[.?!\n]\s*$/.test(text);

// Microphone refused (Paul, 2026-12-07). In the StediSuite extension's own window Chromium says no without
// showing its permission box, so the extension (ext.js stediAskMic) opens a small ordinary window where the
// box does show; the answer counts for StediSuite everywhere. On the website the browser asks by itself.
function micRefused() {
  if (window.stediAskMic) { toast('Opening a window to allow the microphone…'); window.stediAskMic(); }
  else toast('Dictation needs permission to use the microphone');
}

function dictationTools(editor) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return { toolbar: null, center: null, dismiss() {} };
  const label = 'Dictate (your browser sends your voice to its speech service)';
  const button = (cls) => el('button', { type: 'button', class: cls, title: label, 'aria-label': label, 'aria-pressed': 'false' }, icon('mic'));
  const toolbar = button('tool'), center = button('dictate-center');
  center.hidden = !!editor.innerText.trim();
  let rec = null, byVoice = false;
  const showListening = (on) => [toolbar, center].forEach((b) => {
    b.classList.toggle('listening', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const insert = (text) => {
    editor.focus();
    const sel = window.getSelection();
    if (!sel.rangeCount || !editor.contains(sel.anchorNode)) { sel.selectAllChildren(editor); sel.collapseToEnd(); }
    const before = sel.getRangeAt(0).cloneRange();
    before.selectNodeContents(editor);
    before.setEnd(sel.anchorNode, sel.anchorOffset);
    const after = sel.getRangeAt(0).cloneRange();
    after.selectNodeContents(editor);
    after.setStart(sel.focusNode, sel.focusOffset);
    // A line break counts as text here: Range.toString() leaves <br> out, which put a space at the start of
    // the line after "new paragraph" and lost the capital after it.
    const plain = (r) => { const f = r.cloneContents(); f.querySelectorAll('br').forEach((b) => b.replaceWith('\n')); return f.textContent; };
    const beforeText = plain(before), afterText = plain(after);
    const gap = (side, test) => (side && !test.test(side) ? ' ' : '');
    const said = spokenPunctuation(text, endsSentence(beforeText));
    if (!said) return;
    const lead = /^[.,?!;:\n]/.test(said) ? '' : gap(beforeText, /\s$/);      // a mark or new line joins what's before
    byVoice = true;   // this typing is the microphone's, not the person's
    const parts = (lead + said + (/\n$/.test(said) ? '' : gap(afterText, /^\s/))).split(/(\n)/);
    for (const part of parts) {
      if (part === '\n') document.execCommand('insertLineBreak');
      else if (part) document.execCommand('insertText', false, part);
    }
    byVoice = false;
  };
  const problems = {
    'not-allowed': 'Dictation needs permission to use the microphone',
    'service-not-allowed': 'This browser doesn\'t allow dictation here',
    'audio-capture': 'No microphone found',
    network: 'Dictation isn\'t available: this browser couldn\'t reach its speech service',
  };
  const toggle = () => {
    if (rec) { rec.stop(); return; }
    rec = new Recognition();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = navigator.language;
    rec.onresult = (e) => {
      if (!editor.isConnected) { rec?.abort(); return; }           // the reply was sent or closed
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) insert(e.results[i][0].transcript);
    };
    rec.onerror = (e) => { if (e.error === 'not-allowed') micRefused(); else if (problems[e.error]) toast(problems[e.error]); };
    rec.onend = () => {
      rec = null;
      showListening(false);   // the big button stays, ready to go again (Paul, 2026-11-08)
      if (typed) center.hidden = true;
      typed = false;
    };
    try {
      rec.start();
      showListening(true);
    } catch (e) { rec = null; toast('Could not start dictation: ' + e.message); }
  };
  for (const b of [toolbar, center]) {
    b.addEventListener('mousedown', (e) => e.preventDefault());    // keep the cursor in the editor
    b.addEventListener('click', toggle);
  }
  // It goes only when the person types (Paul, 2026-11-08): a click in the message or anywhere else leaves it,
  // and leaves it listening.
  // Never while it's listening (Paul, 2026-11-22: a click in the message hid it mid-recording, leaving no
  // big button to stop with): typing then hides it once listening ends. Only real typing, pasting or deleting
  // counts, not other changes the browser makes to the message.
  let typed = false;
  editor.addEventListener('input', (e) => {
    if (byVoice || !/^(insert(Text|Paragraph|LineBreak|FromPaste)|delete)/.test(e.inputType || '')) return;
    if (rec) typed = true; else center.hidden = true;
  });
  const dismiss = () => {};
  return { toolbar, center, dismiss };
}

function renderReplyBox(last, threadId, draft = null) {
  let replyAll = true;
  let draftId = draft?.id || null, dirty = false;
  const rich = richEditor('Click to type', () => { dirty = true; });
  // Who it goes to, in fields that can be changed: To, Cc and Bcc (Bcc and an empty Cc open from their words)
  // (Paul, 2026-11-19). Reply all / Reply only fill them in; Forward empties them for a new person.
  const field = (label) => {
    const input = el('input', { class: 'reply-addr', autocomplete: 'off', 'aria-label': label });
    input.addEventListener('input', () => { dirty = true; });
    const row = el('div', { class: 'reply-row' }, [el('span', { class: 'reply-row-label' }, label),
      el('div', { class: 'reply-row-field addr-tagged' }, [input, el('span', { class: 'addr-tag', 'aria-hidden': 'true' }, label)])]);
    return { input, row };
  };
  const toF = field('To'), ccF = field('Cc'), bccF = field('Bcc');
  // The subject, above who it goes to, filled in ("Re: …") and changeable (Paul, 2026-12-09). Once changed by
  // hand, switching Reply all / Reply only / Forward leaves it as typed.
  const subjF = field('Subject');
  subjF.input.removeAttribute('autocomplete');
  subjF.input.title = 'Change the subject';
  let subjTyped = false;
  subjF.input.addEventListener('input', () => { subjTyped = true; });
  const showCc = el('button', { type: 'button', class: 'reply-ccbcc' }, 'Cc'), showBcc = el('button', { type: 'button', class: 'reply-ccbcc' }, 'Bcc');
  const openRow = (f, b) => { f.row.hidden = false; b.hidden = true; f.input.focus(); };
  showCc.addEventListener('click', () => openRow(ccF, showCc));
  showBcc.addEventListener('click', () => openRow(bccF, showBcc));
  toF.row.append(el('span', { class: 'reply-ccbcc-wrap' }, [showCc, showBcc]));
  const who = el('div', { class: 'reply-who' }, [subjF.row, toF.row, ccF.row, bccF.row]);
  const fill = (to, cc, bcc = '') => {
    toF.input.value = to; ccF.input.value = cc; bccF.input.value = bcc;
    ccF.row.hidden = !cc; showCc.hidden = !!cc;
    bccF.row.hidden = !bcc; showBcc.hidden = !!bcc;
  };
  let mode = 'all';
  const setSubject = (v) => { if (!subjTyped) subjF.input.value = v; };
  const allBtn = el('button', { type: 'button' }, 'Reply all');
  const oneBtn = el('button', { type: 'button' }, 'Reply only');
  const fwdBtn = el('button', { type: 'button' }, 'Forward');
  const setMode = (m, refill = true) => {
    if (mode === 'fwd' && m !== 'fwd') rich.removeForward();
    mode = m; replyAll = m === 'all';
    allBtn.classList.toggle('current', m === 'all');
    oneBtn.classList.toggle('current', m === 'one');
    fwdBtn.classList.toggle('current', m === 'fwd');
    const h = replyHeaders(last, m === 'all');
    if (m === 'fwd') {
      setSubject('Fwd: ' + header(last, 'subject').replace(/^((re|fwd?):\s*)+/i, ''));
      if (refill) { fill('', ''); rich.addForward(last); setTimeout(() => toF.input.focus()); }
    } else { setSubject(h.Subject); if (refill) fill(h.To, h.Cc); }
  };
  // The headers as they stand: the fields as typed; a reply keeps its place in the conversation.
  const headersNow = () => {
    const h = replyHeaders(last, true);
    return { To: toF.input.value.trim(), Cc: ccF.input.value.trim(), Bcc: bccF.input.value.trim(), Subject: subjF.input.value,
      ...(mode === 'fwd' ? {} : { 'In-Reply-To': h['In-Reply-To'], References: h.References }) };
  };
  allBtn.addEventListener('click', () => { setMode('all'); dirty = true; });
  oneBtn.addEventListener('click', () => { setMode('one'); dirty = true; });
  fwdBtn.addEventListener('click', () => { if (mode !== 'fwd') { setMode('fwd'); dirty = true; } });
  // Reply all only makes sense (and is only the default) when it reaches more people than the sender.
  const people = (all) => { const h = replyHeaders(last, all); return [h.To, h.Cc].filter(Boolean).flatMap(splitAddrs).length; };
  const group = people(true) > people(false);
  if (!group) { allBtn.disabled = true; allBtn.title = 'Only one other person in this conversation'; }

  const sendBtn = el('button', { type: 'button', class: 'primary' }, 'Send');
  const sendArchive = el('button', { type: 'button' }, 'Send + Archive');
  const doSend = async (archiveAfter) => {
    if (!toF.input.value.trim() && !ccF.input.value.trim() && !bccF.input.value.trim()) { toF.input.focus(); toast('Who should it go to?'); return; }
    if (rich.isEmpty()) { rich.editor.focus(); return; }
    if (rich.notReady()) { toast(rich.notReady()); return; }
    sendBtn.disabled = sendArchive.disabled = true;
    if (draft || draftId) closeDraftsFolder();      // the draft is done: Drafts closes at Send, not after Undo's wait (Paul, 2026-11-19)
    const was = archiveAfter ? sendArchive : sendBtn, label = was.textContent;
    const c = rich.content(), h = headersNow();                    // what was there when Send was clicked
    const unlock = () => {
      rich.editor.contentEditable = 'true';
      sendBtn.disabled = sendArchive.disabled = false;
      was.textContent = label;
    };
    const go = async () => {
      was.textContent = 'Sending…';
      try {
        await shareDriveFiles(rich.driveIds(), h);
        await sendMail(h, c.text, threadId, { html: c.html, files: c.files });
        if (state.replyDraft === me) state.replyDraft = null;      // sent: nothing to keep
        if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' }).catch(() => {});   // gone before the reload below
        if (draft) closeDraftsFolder();
        toast(mode === 'fwd' ? 'Forwarded' : 'Reply sent');
        if (held) { if (archiveAfter) await archiveThread(threadId); }     // the email closed at Send already
        else if (archiveAfter) { closeReader(); await archiveThread(threadId); } else openThread(threadId);
        loadBoard();
      } catch (e) {
        if (!(e instanceof AuthError)) toast('Send failed: ' + e.message);
        if (held) keepAsDraft();                                   // closed already: don't lose it
        else unlock();
      }
    };
    // With Undo send the email closes at once, as if sent, and waits in memory (no draft saved on the way out).
    // Undo puts it back as a draft and opens the conversation at it, ready to edit (Paul, 2026-11-18).
    const keepAsDraft = async () => {
      try {
        draftId = await saveDraft(h, c.text, threadId, draftId, { html: c.html, files: c.files });
        if (draft) closeDraftsFolder();
        openThread(threadId);
      } catch (e) { if (!(e instanceof AuthError)) toast('Could not bring the email back: ' + e.message); }
    };
    const held = !!undoSendSeconds();
    if (!held) return go();
    if (state.replyDraft === me) state.replyDraft = null;           // closing mustn't save it as a draft
    closeReader();
    toast('Sending…');
    holdSend(go, () => { toast('Not sent: opening it again'); keepAsDraft(); });
  };
  sendBtn.addEventListener('click', () => doSend(false));
  sendArchive.addEventListener('click', () => doSend(true));

  setMode(group ? 'all' : 'one');
  if (draft) {                                       // a saved reply or forward: as it was left
    rich.loadDraft(draft.message);
    const dm = draft.message, fwd = /^fwd?:/i.test(header(dm, 'subject'));
    setMode(fwd ? 'fwd' : group && (!!header(dm, 'cc') || splitAddrs(header(dm, 'to')).length > 1) ? 'all' : 'one', false);
    fill(header(dm, 'to'), header(dm, 'cc'), header(dm, 'bcc'));
    const saved = header(dm, 'subject');                                       // as it was saved
    if (saved && saved !== subjF.input.value) { subjF.input.value = saved; subjTyped = true; }
  }
  for (const f of [toF, ccF, bccF]) attachContactSuggest(f.input);
  const me = {
    threadId,
    pending: () => !!draftId || (dirty && !rich.isEmpty()),   // a saved draft always asks (Paul, 2026-11-19)
    changed: () => dirty,
    hasDraft: () => !!draftId,
    async discard() { if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' }); draftId = null; },
    async save() {
      if (!dirty) return;
      if (rich.isEmpty()) {                                    // emptied: drop the old draft
        if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' });
        return;
      }
      await rich.settled();
      const c = rich.content();
      draftId = await saveDraft(headersNow(), c.text, threadId, draftId, { html: c.html, files: c.files });
      dirty = false;
      toast('Draft saved');
    },
  };
  state.replyDraft = me;
  const dictation = dictationTools(rich.editor);
  const box = el('div', { class: 'reply' }, [
    el('div', { class: 'reply-modes' }, [allBtn, oneBtn, fwdBtn]), who,
    el('div', { class: 'reply-frame' }, [rich.editor, dictation.center]), rich.chips, rich.emojiPop,
    el('div', { class: 'reply-tools' }, [sendArchive, sendBtn, el('span', { class: 'sep' }), ...rich.formatTools, dictation.toolbar]), rich.picker,
  ]);
  rich.takeDrops(box);
  box.addEventListener('pointerdown', (e) => dictation.dismiss(e.target));
  return box;
}

// The opened-email panel can be widened: drag its left edge, or the wider/narrower button in its
// header. Double-click the edge for the normal width. Remembered per browser.
const READER_NORMAL = 760, READER_MIN = 420;
const readerMax = () => Math.max(READER_MIN, window.innerWidth - 40);
const readerWide = () => settings.readerWidth && settings.readerWidth >= readerMax() - 10;

function applyReaderWidth(w) {
  if (w) document.body.style.setProperty('--reader-w', `${Math.min(w, readerMax())}px`);
  else document.body.style.removeProperty('--reader-w');
}

function setReaderWidth(w) {
  settings.readerWidth = w;
  store.set('readerWidth', w);
  applyReaderWidth(w);
  document.querySelectorAll('.reader-widen').forEach((b) => b.replaceWith(widenButton()));
}

// The open email as a big popup in the middle of the window, the board dimmed behind it (Paul, 2026-12-11).
// Double-click in the message again, Esc, or a click on the dimmed board puts it back on the side.
function setReaderPop(on) {
  document.body.classList.toggle('reader-pop', !!on);
  let back = $('#reader-pop-back');
  if (on && !back) {
    back = el('div', { id: 'reader-pop-back', 'aria-hidden': 'true' });
    back.addEventListener('click', () => setReaderPop(false));
    document.body.append(back);
  } else if (!on) back?.remove();
  document.querySelectorAll('#reader iframe.body').forEach((f) => f.__fit?.());   // the message refits its new width
  document.querySelectorAll('.reader-widen').forEach((x) => x.replaceWith(widenButton()));   // FULL ↔ NARROW
}

// FULL pops the email up big in the middle, as a double-click in the message does; NARROW puts it back on
// the side (Paul, 2026-12-11; it used to widen the side panel, which dragging its edge still does).
function widenButton() {
  const pop = document.body.classList.contains('reader-pop');
  const b = iconButton(pop ? 'Back to the side' : 'Full size', pop ? 'narrow' : 'widen', () => setReaderPop(!pop));
  b.classList.add('reader-widen');
  b.append(el('span', { class: 'widen-word esc-hint' }, pop ? 'NARROW' : 'FULL'));   // under the arrow, like ESC under the X
  return b;
}

function setupReaderResize() {
  const h = $('#reader-resize');
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    document.body.classList.add('reader-resizing');
    const move = (ev) => {
      settings.readerWidth = Math.round(Math.min(readerMax(), Math.max(READER_MIN, window.innerWidth - ev.clientX)));
      applyReaderWidth(settings.readerWidth);
    };
    const up = () => {
      h.removeEventListener('pointermove', move);
      document.body.classList.remove('reader-resizing');
      setReaderWidth(settings.readerWidth);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up, { once: true });
    h.addEventListener('pointercancel', up, { once: true });
  });
  h.addEventListener('dblclick', () => setReaderWidth(null));
  window.addEventListener('resize', () => applyReaderWidth(settings.readerWidth));
}

// ---- Unsubscribe (Paul, 2026-11-03): only on advertising and company-update emails (isBulk), from the
// List-Unsubscribe header, else the unsubscribe link in the email itself. ----
const UNSUB_CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'];
// Sent to many people by a company: in one of Gmail's tabs, or carrying the headers only mass mail has
// (Gmail's category labels may be missing when its tabs are turned off). Personal mail has neither.
function isBulk(m) {
  return (m.labelIds || []).some((l) => UNSUB_CATEGORIES.includes(l))
    || !!header(m, 'list-unsubscribe') || !!header(m, 'list-id') || /bulk|list/i.test(header(m, 'precedence'));
}
function unsubscribeOf(msgs) {
  for (const m of [...msgs].reverse()) {
    const bulk = isBulk(m);
    const list = header(m, 'list-unsubscribe');
    const links = [...list.matchAll(/<([^>]+)>/g)].map((x) => x[1].trim());
    const web = links.find((u) => /^https:\/\//i.test(u));
    const mail = links.find((u) => /^mailto:/i.test(u));
    if (web || mail) {
      return { from: header(m, 'from'), web, mail, oneClick: !!web && /one-click/i.test(header(m, 'list-unsubscribe-post')) };
    }
    // No header: the unsubscribe link the law makes them put in the email itself (Paul: "unsubscribe at
    // the bottom of the email is required").
    // Not marked as mass mail (Gmail's tabs off, or an "account notice" like Delta's): an actual
    // "Unsubscribe" link in the email is itself the sign of a company's email (Paul, 2026-11-03).
    const inBody = unsubscribeInBody(m, !bulk);
    if (inBody) return { from: header(m, 'from'), web: inBody, oneClick: false };
  }
  return null;
}
const UNSUB_WORDS = /unsubscri|opt[\s-]?out|email preferences|manage (?:your )?(?:subscription|preferences|email)/i;
function unsubscribeInBody(m, strict = false) {
  const html = findPart(m.payload, 'text/html');
  if (html) {
    const doc = new DOMParser().parseFromString(decodePart(html), 'text/html');
    const links = [...doc.querySelectorAll('a[href^="http"]')];
    // Best: the words in the link's text; then in its address; the last such link (footers are at the end).
    const words = strict ? /unsubscri/i : UNSUB_WORDS;     // strict: the link itself says "unsubscribe"
    const byText = links.filter((a) => words.test(a.textContent || '') || words.test(a.title || ''));
    const byHref = strict ? [] : links.filter((a) => /unsub|optout|opt-out/i.test(a.getAttribute('href')));
    const a = byText.pop() || byHref.pop();
    if (a) return a.getAttribute('href');
  }
  const text = findPart(m.payload, 'text/plain');
  if (text && !strict) {
    const t = decodePart(text);
    const near = [...t.matchAll(/https?:\/\/[^\s<>")]+/g)].filter((x) =>
      UNSUB_WORDS.test(t.slice(Math.max(0, x.index - 80), x.index + x[0].length)) || /unsub|optout/i.test(x[0]));
    if (near.length) return near.pop()[0];
  }
  return null;
}
// The sender's one-click address (RFC 8058), sent quietly: no tab opens (Paul, 2026-11-19, after first keeping the
// tab). The page's security rules allow this one kind of call beyond Google (connect-src https: in index.html);
// the browser doesn't let StediMail read the sender's reply, so success is the request going out.
async function postOneClick(url) {
  await fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'omit', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
}
// A bounce ("Undeliverable", "Delivery Status Notification") of an unsubscribe email we sent goes straight to
// Spam (Paul, 2026-11-16). Gmail puts a bounce in the same thread as the email it bounced, so: an Inbox thread
// with a message from the mail system, where the email sent was an unsubscribe request (a thread we sent one in
// from here, or a subject that says unsubscribe). Checked on every load; quiet apart from a toast with Undo.
function rememberUnsubSent(r) {
  if (!r?.threadId) return;
  store.set('unsubSent', [r.threadId, ...store.get('unsubSent', []).filter((x) => x !== r.threadId)].slice(0, 300));
}
const BOUNCE_FROM = /mailer-daemon|postmaster|mail delivery (subsystem|system)|microsoftexchange/i;
const bounceChecked = new Set();   // threads already looked at this session
async function spamUnsubBounces() {
  let list;
  try {
    list = await api('/threads?' + new URLSearchParams({ maxResults: '50', labelIds: 'INBOX',
      q: 'from:(mailer-daemon OR postmaster) OR subject:(undeliverable OR "delivery status notification" OR "mail delivery failed" OR "returned mail")' }));
  } catch (e) { if (e instanceof AuthError) throw e; return; }
  const sentIn = new Set(store.get('unsubSent', []));
  const moved = [];
  for (const { id } of list.threads || []) {
    if (bounceChecked.has(id)) continue;
    bounceChecked.add(id);
    let th;
    try { th = await api(`/threads/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`); } catch { continue; }
    const msgs = th.messages || [];
    const bounce = msgs.find((m) => BOUNCE_FROM.test(header(m, 'from'))
      || /undeliverable|delivery status notification|mail delivery failed|returned mail|delivery failure/i.test(header(m, 'subject')));
    if (!bounce) continue;
    const ours = sentIn.has(id)
      || msgs.some((m) => (m.labelIds || []).includes('SENT') && /unsubscri/i.test(header(m, 'subject')))
      || /unsubscri/i.test(header(bounce, 'subject'));   // "Undeliverable: unsubscribe", in a thread of its own
    if (!ours) continue;
    try {
      await api(`/threads/${id}/modify`, { method: 'POST', body: { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] } });
      moved.push(id);
      state.threads.delete(id);
    } catch (e) { if (e instanceof AuthError) throw e; }
  }
  if (!moved.length) return;
  toast(`${moved.length === 1 ? 'A bounced unsubscribe email' : moved.length + ' bounced unsubscribe emails'} went to Spam`, {
    label: 'Undo',
    run: async () => {
      for (const id of moved) {
        try { await api(`/threads/${id}/modify`, { method: 'POST', body: { removeLabelIds: ['SPAM'], addLabelIds: ['INBOX'] } }); } catch {}
      }
      loadBoard();
    },
  });
}

function unsubscribedOn() {
  return store.get('unsubscribed', {});
}
function renderUnsubscribe(msgs, threadId) {
  const u = unsubscribeOf(msgs);
  if (!u) return null;
  const name = displayName(u.from);
  const addr = (u.from.match(/<([^>]+)>/)?.[1] || u.from).toLowerCase();
  const asked = unsubscribedOn()[addr];
  const btn = el('button', { type: 'button', class: 'unsub-btn' }, asked ? `Unsubscribe again (asked ${asked})` : 'Unsubscribe');
  btn.addEventListener('click', async () => {
    if (btn.dataset.done) return;
    if (!await askConfirm(`Unsubscribe from ${name}?\n\nThey should stop sending these emails (some take a few days), and this email goes to Trash.`, 'Unsubscribe', { near: { x: pointer.x, y: pointer.y } })) return;   // just below the pointer (Paul, 2026-11-18)
    let done = '', quiet = false;
    try {
      if (u.oneClick) {
        await postOneClick(u.web);
        done = `Unsubscribed from ${name}.`; quiet = true;
      } else if (u.mail) {
        const url = new URL(u.mail);
        const to = decodeURIComponent(url.pathname);
        rememberUnsubSent(await sendMail({ To: to, Subject: url.searchParams.get('subject') || 'unsubscribe' }, url.searchParams.get('body') || 'unsubscribe'));
        done = `Unsubscribe email sent to ${name} from your Gmail.`; quiet = true;
      } else {
        window.open(u.web, '_blank', 'noopener');
        done = `${name}'s unsubscribe page opened in a new tab: finish there.`;
      }
      const all = unsubscribedOn();
      all[addr] = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      store.set('unsubscribed', all);
      // The button stays as it is (Paul, 2026-11-19); a second press just does nothing.
      btn.dataset.done = '1';
      // Done quietly: a light "Done!!" just right of the button for a moment (Paul, 2026-11-19), then the email
      // goes to Trash too (Paul, 2026-11-03); Undo brings the email back.
      if (quiet) { btn.after(el('span', { class: 'unsub-done', role: 'status' }, 'Done!!')); await new Promise((r) => setTimeout(r, 2000)); }
      if (threadId) await trashThread(threadId, `${done} The email is in Trash.`);
      else toast(done);
    } catch (e) { if (!(e instanceof AuthError)) toast('Unsubscribe failed: ' + e.message); }
  });
  return el('div', { class: 'unsub' }, [btn, el('span', { class: 'hint' }, `from ${name}`)]);
}

// The newest message first and open, right at the top; the earlier ones folded away behind a small
// "↑ N earlier messages" button above it, shown in date order (closed) when clicked (Paul, 2026-11-03).
function renderMessages(msgs) {
  const box = el('div', { class: 'messages' });
  const latest = msgs[msgs.length - 1];
  const earlier = msgs.slice(0, -1);
  if (!latest) return box;
  if (earlier.length) {
    const unread = earlier.filter((m) => (m.labelIds || []).includes('UNREAD')).length;
    const n = earlier.length;
    const more = el('button', { type: 'button', class: 'earlier-btn', 'aria-expanded': 'false' },
      `↑ ${n} earlier message${n === 1 ? '' : 's'}${unread ? ` (${unread} unread)` : ''}`);
    const list = el('div', { class: 'earlier', hidden: '' }, earlier.map((m) => renderMessage(m, false)));
    more.addEventListener('click', () => {
      const open = list.hidden;
      list.hidden = !open;
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? `↓ Hide ${n} earlier message${n === 1 ? '' : 's'}`
        : `↑ ${n} earlier message${n === 1 ? '' : 's'}${unread ? ` (${unread} unread)` : ''}`;
    });
    box.append(more, list);
  }
  box.append(renderMessage(latest, true));
  return box;
}

// The installed app takes its account's address as its name, so a launcher with several accounts can tell
// them apart. The site is static, so this account's manifest is built here in the page.
async function nameAppForAccount(email) {
  const base = new URL('manifest.webmanifest', location.href);
  const abs = (u) => new URL(u, base).href;   // a blob: manifest has no address of its own to resolve these against
  const m = await (await fetch(base)).json();
  m.name = m.short_name = `StediMail - ${email}`;
  m.id = abs(m.id);
  m.start_url = abs(m.start_url);
  m.scope = abs(m.scope);
  m.icons = m.icons.map((i) => ({ ...i, src: abs(i.src) }));
  $('link[rel="manifest"]').href = URL.createObjectURL(new Blob([JSON.stringify(m)], { type: 'application/manifest+json' }));
}

// "Install StediMail" in the top bar, only in a normal browser tab where the browser can install it
// (Paul, 2026-11-03: testers opening stedimail.com kept Chrome's address and bookmark bars). Gone once it
// is installed or opened as an app.
function setupInstallButton() {
  if (state.me) nameAppForAccount(state.me).catch(() => {});   // no account yet, or it failed: plain "StediMail"
  const btn = $('#btn-install');
  const asApp = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches
    || navigator.standalone === true;
  let offer = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();                       // keep it for our button instead of the browser's own pop-up
    offer = e;
    btn.hidden = asApp();
  });
  window.addEventListener('appinstalled', () => { offer = null; btn.hidden = true; toast('StediMail is installed: open it from your apps.'); });
  // Safari on iPhone/iPad never offers it: show how to do it by hand.
  const iosSafari = /iP(hone|ad|od)/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);
  if (iosSafari && !asApp()) btn.hidden = false;
  btn.addEventListener('click', async () => {
    if (offer) {
      offer.prompt();
      const { outcome } = await offer.userChoice;
      if (outcome === 'accepted') btn.hidden = true;
      offer = null;
    } else if (iosSafari) {
      toast('In Safari: tap Share (the square with an arrow), then “Add to Home Screen”.');
    }
  });
}

function readerHead(title) {
  const x = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  x.setAttribute('viewBox', '0 0 24 24');
  x.setAttribute('aria-hidden', 'true');
  x.innerHTML = '<path d="M5 5l14 14M19 5L5 19"/>';
  const close = el('button', { type: 'button', class: 'reader-close', title: 'Close (Esc)', 'aria-label': 'Close' },
    [x, el('kbd', { class: 'esc-hint' }, 'ESC')]);
  close.addEventListener('click', leaveThen(closeReader));   // asks first while writing (2026-11-19)
  return el('div', { class: 'reader-head' }, [el('h2', {}, title), widenButton(), close]);
}

// A draft opens at the reply box, which is the last thing in the reader. The emails above it are still
// loading and growing, so this stays at the bottom until they settle or Paul scrolls himself.
function showReplyBox(reader, messages) {
  let placed = -1;
  const toBottom = () => {
    if (!messages.isConnected || reader.scrollTop < placed) { stop(); return; }   // moved on, or he scrolled up
    reader.scrollTop = reader.scrollHeight;
    placed = reader.scrollTop;
  };
  const watch = new ResizeObserver(toBottom);
  const timer = setTimeout(() => stop(), 5000);
  function stop() {
    watch.disconnect();
    clearTimeout(timer);
  }
  watch.observe(messages);
  toBottom();
}

async function openThread(id) {
  await flushReplyDraft();                 // save unsent reply text first, so reopening shows it
  state.openId = id;
  document.querySelectorAll('.card.open').forEach((c) => c.classList.remove('open'));
  document.querySelector(`.card[data-id="${id}"]`)?.classList.add('open');
  const reader = $('#reader');
  reader.hidden = false; barMeasure();
  reader.replaceChildren(el('p', { class: 'hint' }, 'Loading…'));
  try {
    const thread = await api(`/threads/${id}?format=full`);
    if (state.openId !== id) return;
    const all = thread.messages || [];
    const isDraft = (m) => (m.labelIds || []).includes('DRAFT');
    const msgs = all.filter((m) => !isDraft(m));
    const draftMsg = all.filter(isDraft).pop();
    let draft = null;
    if (draftMsg) {
      const { drafts = [] } = await api('/drafts?maxResults=500');
      const d = drafts.find((x) => x.message?.id === draftMsg.id);
      if (d) draft = { id: d.id, message: draftMsg };
    }
    if (state.openId !== id) return;
    if (!msgs.length && draft) { openCompose(draft); return; }   // a new-message draft, not a reply
    const actions = el('div', { class: 'actions', id: 'reader-actions' });
    const unsub = renderUnsubscribe(msgs, id);
    state.unsub = unsub ? { id, el: unsub } : null;
    renderActions(actions, id);
    const messages = renderMessages(msgs);
    reader.replaceChildren(
      el('div', { class: 'reader-top' }, [readerHead(header(msgs[0] || {}, 'subject') || '(no subject)'), actions]),
      messages,
      renderReplyBox(msgs[msgs.length - 1] || draftMsg, id, draft),
    );
    reader.scrollTop = 0;                    // the newest message starts at the top of the window
    if (draft) showReplyBox(reader, messages);
    const t = state.threads.get(id);
    if (t?.unread) {
      await api(`/threads/${id}/modify`, { method: 'POST', body: { removeLabelIds: ['UNREAD'] } });
      t.unread = false;
      t.labels.delete('UNREAD');
      render();
      refreshReaderActions(id);              // now read, so the button offers "Mark as unread"
    }
  } catch (e) {
    if (!(e instanceof AuthError) && state.openId === id) {
      reader.replaceChildren(readerHead('Error'), el('p', { class: 'hint' }, 'Could not open: ' + e.message));
    }
  }
}

// New message, with the same editor and controls as replies. Closing it with anything typed keeps it
// as a Gmail draft; a new-message draft opened from the Drafts folder comes back here (draft = { id, message }).
// ---------- address suggestions (To field) ----------
// Google Contacts + "Other contacts" via the People API (needs it turned on in the Cloud project);
// addresses from loaded emails are always added, so suggestions work even without it.
let contactsLoad = null;
function loadContacts() {
  if (contactsLoad) return contactsLoad;
  contactsLoad = (async () => {
    const list = [];
    const grab = async (path, key) => {
      let page = '';
      do {
        const res = await fetch(`https://people.googleapis.com/v1/${path}${page ? '&pageToken=' + page : ''}`,
          { headers: { Authorization: 'Bearer ' + state.token } });
        if (!res.ok) throw new Error(res.status === 403 ? 'People API is off' : res.statusText);
        const r = await res.json();
        for (const p of r[key] || []) {
          const name = p.names?.[0]?.displayName || '';
          for (const e of p.emailAddresses || []) if (e.value) list.push({ name, addr: e.value.toLowerCase(), saved: key === 'connections' });
        }
        page = r.nextPageToken;
      } while (page);
    };
    try {
      await grab('people/me/connections?personFields=names,emailAddresses&pageSize=1000', 'connections');
      await grab('otherContacts?readMask=names,emailAddresses&pageSize=1000', 'otherContacts');
    } catch (e) {
      console.warn('Contacts unavailable:', e.message);
      contactsLoad.failed = e.message;
    }
    return list;
  })();
  return contactsLoad;
}

// Gmail ignores dots and anything after a + in its addresses, so these all reach the same mailbox.
const sameMailbox = (a, b) => {
  const plain = (addr) => {
    const [local, domain] = addr.toLowerCase().split('@');
    return /^(gmail|googlemail)\.com$/.test(domain) ? local.split('+')[0].replace(/\./g, '') + '@gmail.com' : addr.toLowerCase();
  };
  return plain(a) === plain(b);
};

// The signatures in Gmail's settings: one per sending address that has one, the main address first.
// Read each time the menu opens, so one just changed in Gmail shows up. Reading needs nothing extra.
async function loadSignatures() {
  try {
    const { sendAs = [] } = await api('/settings/sendAs');
    return sendAs.filter((x) => (x.signature || '').trim())
      .sort((a, b) => b.isPrimary - a.isPrimary)
      .map((x) => ({ address: x.sendAsEmail, html: x.signature }));
  } catch (e) { if (e instanceof AuthError) throw e; toast('Could not read your Gmail signatures: ' + e.message); return []; }
}
// Gmail's settings page with the signatures (General tab), for the signed-in account (see openGmailRules).
function openGmailSignatures() {
  window.open('https://mail.google.com/mail/#settings/general', '_blank', 'noopener');
  toast('Signatures are near the bottom of Gmail\u2019s General settings. Change them there, then pick one here.');
}

// ---- Signature designer (Paul, 2026-11-18) ----
// The signature's area is cut into boxes by lines. Every line is in sections between its joints, and each
// section moves on its own; a box can also be split side by side or top and bottom; the bottom edge is a footer
// line, dragged up for a footer across the whole width. Pieces (Picture, Link, Text, Divider line, contact lines)
// are dragged with the pointer (or clicked) from the bar on the right into a box, where they stack and are
// aligned. The big Copy button copies it as an email-ready table and opens Gmail's signature settings to paste
// it. The design is kept in this browser. Pictures go in as part of the signature for now: whether Gmail keeps
// them on paste is Paul's test (if not, put them in Drive).
const SIG_W = 600, SIG_H = 240;
const SIG_SIZES = { t: 9, s: 11, m: 13, l: 16, xl: 20, j: 26 };   // Tiny, Small, Normal, Large, Extra large, Jumbo (Paul, 2026-11-19), in px
const SIG_PX_MIN = 8, SIG_PX_MAX = 40;
// Contact lines (Paul, 2026-11-18): a line of text with a small gray icon in front. Email and website lines
// become links in the copied signature.
const SIG_LINES = {
  phone: { icon: 'sigPhone', label: 'Phone', hint: 'Phone number' },
  email: { icon: 'sigEmail', label: 'Email', hint: 'Email address' },
  address: { icon: 'sigAddress', label: 'Address', hint: 'Address' },
  web: { icon: 'sigWeb', label: 'Website', hint: 'Website' },
  number: { icon: 'sigNumber', label: 'Number', hint: 'License or ID number' },
};
// The icons as small pictures for the copied signature (emails can't carry the app's drawn icons). Made once.
let sigIconPngs = null;
let sigIconCache = {};          // the same, once made (for counting a signature's length)
function sigIconsReady() {
  sigIconPngs ||= Promise.all(Object.entries(SIG_LINES).map(([kind, x]) => new Promise((res) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="48" height="48"><path fill="#6b6f76" d="${ICONS[x.icon]}"/></svg>`;
    const img = new Image();
    img.onload = () => { const c = document.createElement('canvas'); c.width = c.height = 48; c.getContext('2d').drawImage(img, 0, 0, 48, 48); res([kind, c.toDataURL('image/png')]); };
    img.onerror = () => res([kind, null]);
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }))).then(Object.fromEntries);
  return sigIconPngs;
}
// The layout (Paul, 2026-11-19: "make the lines simple again"): one up-and-down line (vx) in one piece, from the top
// to the footer line; a line across each side (hyL, hyR), stopping at the up-and-down line; and the footer line
// (hf) across the whole width along the bottom, dragged up for a footer. All as fractions of the signature's width
// or height; a line at an edge (or a side line at the footer line) means that box isn't there. Up to five boxes:
// tl, bl (left top and bottom), tr, br (right), ft (footer). The rectangles the rest of the designer and the
// copied signature work from (d.rects) are made from these lines.
const SIG_MIN = .06;                                       // the smallest a box may be, as a fraction
const SIG_EDGE = .04;                                      // let go this near an edge and the line goes to it
const SIG_KEYS = ['tl', 'bl', 'tr', 'br', 'ft', 'tle', 'ble', 'tre', 'bre'];   // tle…: the extra box cut from tl…
const sigNear = (a, b) => Math.abs(a - b) < 1e-4;
const sigR4 = (v) => Math.round(v * 1e4) / 1e4;
// vxB (2026-11-19): the up-and-down line below the side lines, when it's split there. Only while the two side
// lines are level (they then move as one line, hy), so every box stays a rectangle.
const sigSplitAt = (L) => {
  const h = Math.min(L.hyL, L.hf);
  return L.vxB != null && Math.abs(L.vxB - L.vx) > 1e-4 && Math.abs(Math.min(L.hyR, L.hf) - h) < 1e-4 && h > 0 && h < L.hf ? h : null;
};
function sigLayRects(L) {
  const rects = [], hf = L.hf, h = sigSplitAt(L);
  const colsAt = (vx) => vx <= 0 ? [['r', 0, 1]] : vx >= 1 ? [['l', 0, 1]] : [['l', 0, vx], ['r', vx, 1]];
  if (h != null) {
    for (const [c, x0, x1] of colsAt(L.vx)) rects.push({ x0, x1, y0: 0, y1: h, g: 't' + c });
    for (const [c, x0, x1] of colsAt(L.vxB)) rects.push({ x0, x1, y0: h, y1: hf, g: 'b' + c });
  } else if (hf > 0) for (const [c, x0, x1] of colsAt(L.vx)) {
    const seg = Math.min(c === 'l' ? L.hyL : L.hyR, hf);
    if (seg <= 0) rects.push({ x0, x1, y0: 0, y1: hf, g: 'b' + c });
    else if (seg >= hf) rects.push({ x0, x1, y0: 0, y1: hf, g: 't' + c });
    else rects.push({ x0, x1, y0: 0, y1: seg, g: 't' + c }, { x0, x1, y0: seg, y1: hf, g: 'b' + c });
  }
  // An extra line (Paul, 2026-11-19), L.ex = { box: x }: cuts that box at x; the new box (box + 'e') is the part away
  // from the up-and-down line (a left box's left part, a right box's right part).
  for (const [g0, x] of Object.entries(L.ex || {})) {
    const r = rects.find((q) => q.g === g0);
    if (!r || !(r.x0 < x - 1e-4 && r.x1 > x + 1e-4)) continue;
    if (g0.endsWith('l')) { rects.push({ ...r, x1: x, g: g0 + 'e' }); r.x0 = x; }
    else { rects.push({ ...r, x0: x, g: g0 + 'e' }); r.x1 = x; }
  }
  if (hf < 1) rects.push({ x0: 0, x1: 1, y0: hf, y1: 1, g: 'ft' });
  return rects.map((r) => ({ ...r, x0: sigR4(r.x0), x1: sigR4(r.x1), y0: sigR4(r.y0), y1: sigR4(r.y1) }));
}
function sigBlank() {
  const d = { lay: { vx: .3, hyL: .62, hyR: .62, hf: 1 }, groups: Object.fromEntries(SIG_KEYS.map((k) => [k, { items: [], ax: 'left', ay: 'top' }])) };
  d.rects = sigLayRects(d.lay);
  return d;
}
// Pieces in a box that isn't there any more go to the box that took its place (above or below it, else across).
function sigRehome(d) {
  const here = new Set(d.rects.map((r) => r.g));
  const to = { tl: ['bl', 'tr', 'br'], bl: ['tl', 'br', 'tr'], tr: ['br', 'tl', 'bl'], br: ['tr', 'bl', 'tl'], ft: ['bl', 'br', 'tl', 'tr'] };
  for (const k of SIG_KEYS) if (!here.has(k) && d.groups[k].items.length) {
    const order = k.length === 3 ? [k.slice(0, 2), ...to[k.slice(0, 2)]] : [...to[k], ...to[k].map((x) => x + 'e')];   // an extra box: to the box it came from
    const t = order.find((x) => here.has(x)) || [...here][0];
    if (t) { d.groups[t].items.push(...d.groups[k].items); d.groups[k].items = []; }
  }
}
// A design saved by an earlier version of the designer: its boxes' pieces go to the box at the same place.
function sigUpgrade(d) {
  if (d?.lay) {
    for (const k of SIG_KEYS) d.groups[k] ||= { items: [], ax: 'left', ay: 'top' };
    // This morning's extra boxes by row (x2T/te, x2B/be) become extra boxes of the box they cut.
    for (const [x2, old, top] of [['x2T', 'te', true], ['x2B', 'be', false]]) {
      const x = d.lay[x2]; delete d.lay[x2];
      if (x == null) continue;
      const r = sigLayRects({ ...d.lay, ex: {} }).find((q) => q.g !== 'ft' && (top ? q.y0 < 1e-4 : q.g[0] === 'b') && q.x0 < x && q.x1 > x);
      if (r) { (d.lay.ex ||= {})[r.g] = x; d.groups[r.g + 'e'].items.push(...(d.groups[old]?.items || [])); }
    }
    delete d.groups.te; delete d.groups.be;
    d.rects = sigLayRects(d.lay); sigRehome(d);
    return d;
  }
  const n = sigBlank();
  if (d?.rects && d.groups) {
    for (const [g, c] of Object.entries(d.groups)) {
      const r = d.rects.filter((x) => x.g === g).sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0))[0];
      if (!r) continue;
      const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
      const k = r.x0 <= 1e-4 && r.x1 >= 1 - 1e-4 && r.y0 > 0 ? 'ft' : (cy < .62 ? 't' : 'b') + (cx < .3 ? 'l' : 'r');
      n.groups[k].items.push(...(c.items || []));
      if (c.items?.length) Object.assign(n.groups[k], { ax: c.ax, ay: c.ay });
    }
    if (n.groups.ft.items.length) { n.lay.hf = .75; n.lay.hyL = n.lay.hyR = .45; n.rects = sigLayRects(n.lay); }
  } else n.groups.tl.items = Object.values(d?.cells || {}).flatMap((c) => c.items || []);
  sigRehome(n);
  return n;
}
const sigTrimEnd = (t) => (t || '').replace(/\s+$/, '');   // a text without empty lines (or spaces) at its end
function sigPx(it) { return it.px ?? SIG_SIZES[it.size || 'm']; }
const sigArea = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
function sigMain(d, g) { return d.rects.filter((r) => r.g === g).sort((a, b) => sigArea(b) - sigArea(a))[0]; }
function sigOrder(d) {                                     // boxes in reading order: top to bottom, left to right
  return Object.keys(d.groups).filter((g) => sigMain(d, g)).sort((a, b) => { const p = sigMain(d, a), q = sigMain(d, b); return p.y0 - q.y0 || p.x0 - q.x0; });
}
const SIG_OFFER_DESIGNED = false;   // see the Signature menu (2026-11-19)
// The signature designed in StediMail, if it has anything in it yet (else null).
function sigDesigned() {
  const saved = store.get('sigDesign', null);
  if (!saved) return null;
  const d = sigUpgrade(saved);
  const full = Object.values(d.groups || {}).some((g) => g.items.some((it) => it.type === 'rule' || it.src || (it.text || '').trim() || it.url));
  return full ? d : null;
}
// Ready-made layouts (Paul, 2026-11-19, from the mock-up he liked): a starting point; the lines still drag after.
// pic: the box pictures go to when switching (none: they stay with the words); words: the box for the words
// that were sitting in the picture box. A side line at the footer line (hf) means that side isn't split;
// vx 0 means one column (the right one).
const SIG_LAYOUTS = [
  { name: 'Picture left, details right', lay: { vx: .3, hyL: 1, hyR: 1, hf: 1 }, pic: 'tl', words: 'tr' },
  { name: 'Details only', lay: { vx: 0, hyL: 1, hyR: 1, hf: 1 }, pic: null, words: 'tr' },
  { name: 'Picture on top', lay: { vx: 0, hyL: 1, hyR: .45, hf: 1 }, pic: 'tr', words: 'br' },
  { name: 'Picture left, with footer', lay: { vx: .3, hyL: .72, hyR: .72, hf: .72 }, pic: 'tl', words: 'tr' },
  { name: 'Details only, with footer', lay: { vx: 0, hyL: .72, hyR: .72, hf: .72 }, pic: null, words: 'tr' },
  { name: 'Picture left, name above contacts', lay: { vx: .3, hyL: 1, hyR: .44, hf: 1 }, pic: 'tl', words: 'tr' },
];
// A small drawing of a layout: its boxes on white, a picture block in its picture box, gray bars for words.
function sigLayoutThumb(L) {
  const t = el('div', { class: 'sig-lay-thumb' });
  const pct = (v) => (v * 100).toFixed(2) + '%';
  for (const r of sigLayRects(L.lay)) {
    const b = el('div', { class: 'sig-lay-box', style: `left:${pct(r.x0)};top:${pct(r.y0)};width:${pct(r.x1 - r.x0)};height:${pct(r.y1 - r.y0)}` });
    if (r.g === L.pic) b.append(el('div', { class: 'sig-lay-pic' }, 'Picture'));
    else if (r.g === 'ft') b.append(el('div', { class: 'sig-lay-bar thin', style: 'width:85%' }), el('div', { class: 'sig-lay-bar thin', style: 'width:70%' }));
    else b.append(el('div', { class: 'sig-lay-bar dark', style: 'width:45%' }), el('div', { class: 'sig-lay-bar', style: 'width:35%' }), el('div', { class: 'sig-lay-bar', style: 'width:40%' }));
    t.append(b);
  }
  // The lines between the boxes, from the boxes themselves (so a layout made by hand draws right too).
  const line = (cls, style) => t.append(el('div', { class: 'sig-lay-line ' + cls, style }));
  for (const r of sigLayRects(L.lay)) {
    if (r.x1 < 1 - 1e-4) line('v', `left:${pct(r.x1)};top:${pct(r.y0)};height:${pct(r.y1 - r.y0)}`);
    if (r.g === 'ft') line('h foot', `top:${pct(r.y0)};left:0;width:100%`);
    else if (r.y1 < 1 - 1e-4 && !(L.lay.hf < 1 && Math.abs(r.y1 - L.lay.hf) < 1e-4)) line('h', `top:${pct(r.y1)};left:${pct(r.x0)};width:${pct(r.x1 - r.x0)}`);
  }
  return t;
}
const sigSameLay = (a, b) => ['vx', 'hyL', 'hyR', 'hf'].every((k) => Math.abs(Math.min(a[k], a.hf) - Math.min(b[k], b.hf)) < .02)
  && Math.abs((a.vxB ?? a.vx) - (b.vxB ?? b.vx)) < .02;
// The "Choose a layout" window. Resolves with the layout picked, or null.
function chooseSigLayout(current) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: 'ask sig-layouts', 'aria-label': 'Choose a layout' });
    // With a signature already made, its own layout comes first, ready: picking it changes nothing (Paul, 2026-11-19: a
    // line he'd pulled up was lost on reopening, by picking the nearest template).
    const choices = current ? [{ name: 'My current layout', lay: current, pic: null, keep: true }, ...SIG_LAYOUTS] : SIG_LAYOUTS;
    let pick = current ? 0 : Math.max(0, SIG_LAYOUTS.findIndex((L) => current && sigSameLay(L.lay, current)));
    let done = false;
    const finish = (v) => { if (done) return; done = true; dlg.close(); dlg.remove(); resolve(v); };
    const opts = choices.map((L, i) => {
      const b = el('button', { type: 'button', class: 'sig-lay-opt' + (i === pick ? ' on' : '') + (L.keep ? ' keep' : '') }, [sigLayoutThumb(L), el('span', { class: 'sig-lay-name' }, L.name)]);
      b.addEventListener('click', () => finish(choices[i]));   // one click opens the designer on it (Paul, 2026-11-19)
      return b;
    });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });   // Esc
    dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(null); });    // a click outside
    dlg.addEventListener('close', () => finish(null));
    dlg.append(el('h2', {}, 'Choose a layout'),
      el('p', { class: 'hint' }, 'Click a layout to start with it. You can still drag the lines afterwards to resize the boxes.'),
      el('div', { class: 'sig-lay-grid' }, opts));
    document.body.append(dlg);
    dlg.showModal();
    opts[pick].focus();
  });
}
// Put a design into a layout: pictures go to its picture box, other pieces stay in their box when it's still
// there, else to the box that took its place. Each box keeps its own Left/Center/Right and Top/Middle/Bottom.
function sigApplyLayout(d, L) {
  d.lay = { ...L.lay };
  d.rects = sigLayRects(d.lay);
  const pics = [];
  for (const k of SIG_KEYS) {
    const keep = d.groups[k].items.filter((it) => it.type !== 'picture');
    pics.push(...d.groups[k].items.filter((it) => it.type === 'picture'));
    d.groups[k].items = keep;
  }
  sigRehome(d);
  if (L.pic) {
    const stray = d.groups[L.pic].items.filter((it) => it.type !== 'picture');   // words where the picture goes
    if (stray.length && L.words !== L.pic) { d.groups[L.pic].items = []; d.groups[L.words].items.unshift(...stray); }
    d.groups[L.pic].items.unshift(...pics);
  } else d.groups[L.words].items.unshift(...pics);
}
// The layouts come first, as the designer's opening screen (Paul, 2026-11-19); the designer then opens on the
// layout picked. With a signature already made, its layout is the one ready, and picking it keeps it as it is.
async function openSignatureDesigner() {
  const saved = store.get('sigDesign', null);
  const first = await chooseSigLayout(saved ? sigUpgrade(saved).lay : null);
  if (!first && !saved) return;                         // a new signature, and Cancel: nothing to open
  let d = sigUpgrade(saved || sigBlank());
  if (first && !first.keep && !(saved && sigSameLay(first.lay, d.lay))) sigApplyLayout(d, first);
  let active = sigOrder(d)[0];
  // Undo (Paul, 2026-11-19): every saved change keeps the design as it was before it; changes coming quickly one
  // after another (dragging a slider, typing a word) are one step.
  const undoSteps = [];
  let undoBtn = null;                                   // made with the other buttons below
  let lastSaved = JSON.stringify(d), lastAt = 0;
  const save = () => {
    const now = JSON.stringify(d);
    if (now !== lastSaved) {
      if (Date.now() - lastAt > 700) { undoSteps.push(lastSaved); if (undoSteps.length > 100) undoSteps.shift(); }
      lastAt = Date.now(); lastSaved = now;
    }
    store.set('sigDesign', d);
    if (undoBtn) undoBtn.disabled = !undoSteps.length;
  };
  const undo = () => {
    if (!undoSteps.length) return;
    d = sigUpgrade(JSON.parse(undoSteps.pop()));
    lastSaved = JSON.stringify(d); lastAt = 0;
    store.set('sigDesign', d);
    if (!sigMain(d, active)) active = sigOrder(d)[0];
    chosen = null; draw();
    undoBtn.disabled = !undoSteps.length;
  };
  save();
  const dlg = el('dialog', { class: 'sig-designer', 'aria-label': 'Design a signature' });
  const boxes = el('div', { class: 'sig-boxes' }), linesBox = el('div', { class: 'sig-lines' });
  const canvas = el('div', { class: 'sig-canvas', style: `width:${SIG_W}px;height:${SIG_H}px` }, [boxes, linesBox]);
  const picker = el('input', { type: 'file', accept: 'image/*', hidden: '' });
  const count = el('span', { class: 'sig-count' });
  const px = (r) => ({ x: r.x0 * SIG_W, y: r.y0 * SIG_H, w: (r.x1 - r.x0) * SIG_W, h: (r.y1 - r.y0) * SIG_H });
  const JUST = { left: 'flex-start', center: 'center', right: 'flex-end', top: 'flex-start', middle: 'center', bottom: 'flex-end' };
  let chosen = null;                                    // the text last clicked in: { k, i }
  const pieceAt = (k, i) => canvas.querySelector(`.sig-cell[data-k="${k}"] > .sig-piece[data-i="${i}"]`);
  const refocus = () => chosen && pieceAt(chosen.k, chosen.i)?.querySelector('[contenteditable]')?.focus();
  // Dragging with the pointer: press on a tool (or a piece's grip), move, and let go over a box. A label
  // follows the pointer and the box under it lights up. A press without moving is a click.
  const pointerDrag = (e, label, onDrop, onClick) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const src = e.currentTarget;
    src.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY;
    let ghost = null, over = null, mark = null;
    const cellAt = (x, y) => { const n = document.elementsFromPoint(x, y).find((m) => m.classList?.contains('sig-rect')); return n && canvas.querySelector(`.sig-cell[data-k="${n.dataset.k}"]`); };
    // label: words for a new piece, or the piece itself (moving one): a see-through copy of it floats with the
    // pointer, and a bar shows where it will go in between the pieces (Paul, 2026-11-19).
    const floating = label instanceof Node;
    const move = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      if (!ghost) {
        if (floating) {
          const r = label.getBoundingClientRect();
          ghost = el('div', { class: 'sig-ghost float', style: `width:${Math.max(40, r.width)}px` }, label.cloneNode(true));
          label.classList.add('moving');
        } else ghost = el('div', { class: 'sig-ghost' }, label);
        dlg.append(ghost);
      }
      ghost.style.left = ev.clientX + (floating ? -10 : 12) + 'px'; ghost.style.top = ev.clientY + (floating ? -8 : 10) + 'px';
      const cell = cellAt(ev.clientX, ev.clientY);
      if (cell !== over) { over?.classList.remove('drop'); cell?.classList.add('drop'); over = cell; }
      if (!cell) { mark?.remove(); mark = null; return; }
      const ps = [...cell.querySelectorAll(':scope > .sig-piece')].filter((p) => p !== label);
      let at = ps.findIndex((p) => { const r = p.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
      const cr = cell.getBoundingClientRect();
      const y = !ps.length ? cr.top + 6 : at < 0 ? ps[ps.length - 1].getBoundingClientRect().bottom + 1 : ps[at].getBoundingClientRect().top - 1;
      mark ||= dlg.appendChild(el('div', { class: 'sig-insert' }));
      mark.style.cssText = `left:${cr.left + 6}px;width:${cr.width - 12}px;top:${y - 1}px`;
    };
    const up = (ev) => {
      src.removeEventListener('pointermove', move); src.removeEventListener('pointerup', up); src.removeEventListener('pointercancel', up);
      over?.classList.remove('drop'); mark?.remove(); if (floating) label.classList.remove('moving');
      if (!ghost) { if (ev.type === 'pointerup') onClick?.(); return; }
      ghost.remove();
      const cell = cellAt(ev.clientX, ev.clientY);
      if (cell) { let at = dropIndex(cell, ev.clientY); if (at < 0) at = d.groups[cell.dataset.k].items.length; onDrop(cell.dataset.k, at); }
    };
    src.addEventListener('pointermove', move); src.addEventListener('pointerup', up); src.addEventListener('pointercancel', up);
  };
  const pieceNode = (k, it, i, g) => {
    let body;
    const changedText = () => { save(); updateCount(); };
    // Empty lines left at the end of a text (an Enter after the last word) go when the cursor leaves it: they made
    // the piece taller than its words, so its buttons sat below them, and added space to the signature (2026-11-19).
    const trimOnLeave = (words, t) => {
      const v = sigTrimEnd(words.innerText);
      if (v !== words.innerText.replace(/\n$/, '') || v !== (t.text || '')) { t.text = v; words.innerText = v; save(); updateCount(); }
    };
    if (it.type === 'text') {
      const line = SIG_LINES[it.line];
      const words = el('div', { class: 'sig-text', contenteditable: 'true', 'data-placeholder': line ? line.hint : 'Type here', style: sigFont(it, d.groups[k].ls) });
      words.innerText = sigTrimEnd(it.text);
      words.addEventListener('input', () => { it.text = words.innerText; changedText(); });
      words.addEventListener('blur', () => trimOnLeave(words, it));
      if (line) {
        const s = Math.round(sigPx(it) * 1.1), ic = icon(line.icon, 'sig-line-icon');
        ic.setAttribute('style', `width:${s}px;height:${s}px`);
        body = el('div', { class: 'sig-line-text' }, [ic, words]);
      } else body = words;
    } else if (it.type === 'link') {
      const words = el('div', { class: 'sig-link', contenteditable: 'true', 'data-placeholder': 'Link words', style: sigFont(it, d.groups[k].ls) + ';color:#1a73e8' });
      words.innerText = sigTrimEnd(it.text);
      words.addEventListener('blur', () => trimOnLeave(words, it));
      const url = el('input', { type: 'url', class: 'sig-url', placeholder: 'Web address, e.g. stedimail.com', value: it.url || '' });
      words.addEventListener('input', () => { it.text = words.innerText; changedText(); });
      url.addEventListener('input', () => { it.url = url.value.trim(); changedText(); });
      body = el('div', { class: 'sig-linkbox' }, [words, url]);
    } else if (it.type === 'rule') {
      // Space around it follows the box's line spacing; its gray is chosen like a text's (click it) (Paul, 2026-11-19).
      body = el('div', { class: 'sig-rule-line', tabindex: '0', title: 'Click to change its shade', style: `margin:${Math.round(6 * (d.groups[k].ls ?? 1))}px 0;border-top-color:${sigColor(it)}` });
    } else if (!it.src) {
      // Dropped from the bar (Paul, 2026-11-19): the browser lets the file picker open only on a click, not at the
      // end of a drag, so the dropped picture waits here for one click.
      body = el('button', { type: 'button', class: 'sig-pick' }, '🖼 Choose a picture');
      body.addEventListener('click', async () => {
        const pic = await choosePicture();
        if (!pic) return;
        Object.assign(it, pic); save(); draw();
      });
    } else {
      const room = sigPicBox(d.groups[k], g), [w, h] = sigPicSize(it, room);
      const img = el('img', { class: 'sig-img', src: it.src, alt: '', draggable: 'false', style: `width:${w}px;height:${h}px` });
      // + and − in the middle of the picture: 5% bigger or smaller a click (Paul, 2026-11-19).
      const step = (f) => (e) => { e.stopPropagation(); it.scale = Math.round(Math.min(4, Math.max(.2, (it.scale ?? 1) * f)) * 1000) / 1000; save(); draw(); };
      const plus = el('button', { type: 'button', class: 'sig-zoom', title: '5% bigger', 'aria-label': 'Make the picture 5% bigger' }, '+');
      const minus = el('button', { type: 'button', class: 'sig-zoom', title: '5% smaller', 'aria-label': 'Make the picture 5% smaller' }, '\u2212');
      plus.addEventListener('click', step(1.05)); minus.addEventListener('click', step(1 / 1.05));
      // Nudges, 4 px a click (Paul, 2026-11-19): ▲ ▼ in the middle, ◀ ▶ either side; − and + on the outside.
      const nudge = (key, by) => (e) => { e.stopPropagation(); it[key] = Math.max(-300, Math.min(300, (it[key] ?? 0) + by)); save(); draw(); };
      const btn = (title, sign, run) => { const b = el('button', { type: 'button', class: 'sig-zoom', title, 'aria-label': title }, sign); b.addEventListener('click', run); b.addEventListener('pointerdown', (e) => e.stopPropagation()); return b; };
      const up = btn('Nudge up', '\u25B2', nudge('dy', -4)), down = btn('Nudge down', '\u25BC', nudge('dy', 4));
      const left = btn('Nudge left', '\u25C0', nudge('dx', -4)), right = btn('Nudge right', '\u25B6', nudge('dx', 4));
      for (const b of [plus, minus]) b.addEventListener('pointerdown', (e) => e.stopPropagation());
      const [pl, pr] = sigNudgePad(it.dx, d.groups[k].ax), [pt, pb] = sigNudgePad(it.dy, { top: 'left', middle: 'center', bottom: 'right' }[d.groups[k].ay]);
      body = el('div', { class: 'sig-imgwrap', style: `padding:${pt}px ${pr}px ${pb}px ${pl}px` }, [img,
        // A small cross so it fits on the picture (in one row it was wider than a logo): − ▲ + / ◀ ▶ / ▼ (Paul, 2026-11-19).
        el('div', { class: 'sig-zooms cross', style: `--zs:${Math.max(.6, Math.min(1, (w - 8) / 86))}` }, [minus, up, plus, left, right, down])]);
    }
    const grip = el('span', { class: 'sig-grip', title: 'Drag to move' }, icon('grip'));
    const del = el('button', { type: 'button', class: 'sig-del', title: 'Remove', 'aria-label': 'Remove' }, '✕');
    del.addEventListener('click', () => { d.groups[k].items.splice(i, 1); chosen = null; save(); draw(); });
    grip.addEventListener('pointerdown', (e) => pointerDrag(e, node, (to, at) => {
      const [moved] = d.groups[k].items.splice(i, 1);
      if (to === k && i < at) at--;
      d.groups[to].items.splice(at, 0, moved);
      active = to; chosen = null; save(); draw();
    }));
    const node = el('div', { class: 'sig-piece sig-' + it.type, 'data-i': String(i) }, [grip, body, del]);
    node.addEventListener('focusin', () => { chosen = { k, i }; showText(); });
    return node;
  };
  const choosePicture = () => new Promise((res) => {
    picker.onchange = () => { const f = picker.files[0]; picker.value = ''; f ? sigPicture(f).then(res) : res(null); };
    picker.click();
  });
  const addPiece = async (k, type, at, dropped) => {
    let it = SIG_LINES[type] ? { type: 'text', line: type, px: SIG_SIZES.s } : { type };
    // New text takes the shade last set, so a run of entries matches (Paul, 2026-11-19).
    const lastShade = store.get('sigShade', null);
    if (['text', 'link'].includes(it.type) && lastShade != null) it.shade = lastShade;
    if (type === 'picture' && !dropped) {
      const pic = await choosePicture();
      if (!pic) return;
      it = { type: 'picture', ...pic };
    }
    const c = d.groups[k];
    c.items.splice(at ?? c.items.length, 0, it);
    active = k; save(); draw();
    chosen = { k, i: at ?? c.items.length - 1 }; refocus(); showText();
  };
  // Where in a box a drop lands: before the first piece whose middle is below the pointer.
  const dropIndex = (cell, y) => [...cell.querySelectorAll(':scope > .sig-piece')].findIndex((p) => { const r = p.getBoundingClientRect(); return y < r.top + r.height / 2; });
  const draw = () => {
    boxes.replaceChildren();
    for (const r of d.rects) {
      const g = px(r), c = d.groups[r.g], main = sigMain(d, r.g) === r;
      const node = el('div', { class: 'sig-rect' + (main ? ' sig-cell' : '') + (r.g === active ? ' active' : ''), 'data-k': r.g, 'data-ax': c.ax,
        style: `left:${g.x}px;top:${g.y}px;width:${g.w}px;height:${g.h}px` + (main ? `;align-items:${JUST[c.ax]};justify-content:${JUST[c.ay]};text-align:${c.ax}` : '') });
      if (main) {
        c.items.forEach((it, i) => node.append(pieceNode(r.g, it, i, g)));
        if (!c.items.length) node.append(el('span', { class: 'sig-empty' }, 'Drag Picture, Link or Text here'));
      }
      node.addEventListener('mousedown', (e) => {
        const inLine = !!e.target.closest('.sig-piece');
        if (active !== r.g) { active = r.g; boxes.querySelectorAll('.sig-rect').forEach((n) => n.classList.toggle('active', n.dataset.k === active)); showAlign(); }
        // The box itself: settings for all its lines. Chrome would otherwise put the cursor in the nearest line.
        if (!inLine) { e.preventDefault(); chosen = null; document.activeElement?.blur?.(); showText(); }
      });
      boxes.append(node);
    }
    drawLines();
    requestAnimationFrame(indentCrowded);            // once laid out (the first draw comes before the window shows)
    showAlign(); showText(); updateCount();
  };
  // Pieces so close that their ⠿ and ✕ buttons would overlap (a divider between two lines of text): the one in between
  // (a divider first) has its buttons stepped in, ⠿ just right of its neighbours' and ✕ just left (Paul, 2026-11-19).
  const indentCrowded = () => {
    for (const cell of boxes.querySelectorAll('.sig-cell')) {
      const ps = [...cell.querySelectorAll(':scope > .sig-piece')];
      const mid = ps.map((p) => { const r = p.getBoundingClientRect(); return (r.top + r.bottom) / 2; });
      const lastAt = [];                               // the middle of the last piece's buttons at each step in
      const clash = (lvl, i) => lastAt[lvl] != null && mid[i] - lastAt[lvl] < 20;   // buttons are 20 px tall
      ps.forEach((p, i) => {
        p.classList.remove('indent1', 'indent2', 'indent3');
        const crowded = clash(0, i) || (i + 1 < ps.length && mid[i + 1] - mid[i] < 20);
        const order = p.classList.contains('sig-rule') && crowded ? [1, 0, 2, 3] : [0, 1, 2, 3];   // a divider steps in first
        const lvl = order.find((l) => !clash(l, i)) ?? 3;
        if (lvl) p.classList.add('indent' + lvl);
        lastAt[lvl] = mid[i];
      });
    }
  };
  // The lines. The pointer is held by the signature area, which is never redrawn, so a drag isn't lost while the
  // lines are redrawn under it. Let go near an edge (a side line: near the top or the footer line) and the line
  // goes to it, taking that box away; its pieces move to the box that took its place. Lines dragged near each
  // other snap level (Paul, 2026-11-19). While the side lines are level, the up-and-down line is in two pieces,
  // above and below them, each dragged on its own; a square where lines meet drags all of them together.
  const SNAP = 8;                                       // px
  // The stretch of line a + sits on (px along it): the box edge it's centred on.
  const sectionOf = (x, y, axis) => {
    const px = x * SIG_W, py = y * SIG_H;
    for (const r of d.rects) {
      const g = { x0: r.x0 * SIG_W, x1: r.x1 * SIG_W, y0: r.y0 * SIG_H, y1: r.y1 * SIG_H };
      if (axis === 'h' && (Math.abs(g.y0 - py) < 1 || Math.abs(g.y1 - py) < 1) && px >= g.x0 && px <= g.x1) return [g.x0, g.x1];
      if (axis === 'v' && (Math.abs(g.x0 - px) < 1 || Math.abs(g.x1 - px) < 1) && py >= g.y0 && py <= g.y1) return [g.y0, g.y1];
    }
    return axis === 'h' ? [px - 30, px + 30] : [py - 30, py + 30];
  };
  // Show a + only while the pointer is on (within 8 px of) the line section it sits on.
  const showKnobs = (ev) => {
    const b = canvas.getBoundingClientRect(), x = ev ? ev.clientX - b.left : -1e3, y = ev ? ev.clientY - b.top : -1e3;
    linesBox.querySelectorAll('.sig-knob').forEach((k) => {
      const [axis, at, [a, z]] = JSON.parse(k.dataset.on);
      const on = axis === 'h' ? Math.abs(y - at) <= 8 && x >= a - 4 && x <= z + 4 : Math.abs(x - at) <= 8 && y >= a - 4 && y <= z + 4;
      k.classList.toggle('show', on || k.matches(':hover'));
    });
  };
  canvas.addEventListener('pointermove', (ev) => showKnobs(ev));
  canvas.addEventListener('pointerleave', () => showKnobs(null));
  const drawLines = () => {
    linesBox.replaceChildren();
    const L = d.lay, edge = (v, hi = 1) => v <= 0 || v >= hi;
    const h = Math.min(L.hyL, L.hf), split = sigSplitAt(L) != null;
    const level = !split && L.vx > 0 && L.vx < 1 && h > 0 && h < L.hf && Math.abs(Math.min(L.hyR, L.hf) - h) < 1e-4;
    // A line parked at an edge (its box taken away) is a + circle on that edge (or on the footer line), in the
    // middle of its side, so it never lies over the words (Paul, 2026-11-19). Drag it out to split again.
    // Adding a line, or pulling a parked one out: a small + circle centred on its line section, shown only while the
    // pointer is on that line (Paul, 2026-11-19). on: the section it sits on, [axis, at, from, to] in px.
    const knob = (x, y, title, xs, ys, pre, on) => {
      const k = el('div', { class: 'sig-knob', title, style: `left:${x * SIG_W}px;top:${y * SIG_H}px` }, '+');
      k.dataset.on = JSON.stringify(on || (xs.length ? ['v', x * SIG_W, sectionOf(x, y, 'v')] : ['h', y * SIG_H, sectionOf(x, y, 'h')]));
      k.addEventListener('pointerdown', (e) => { pre?.(); dragLine(e, xs, ys); });
      linesBox.append(k);
    };
    const line = (key, vertical, at, from, to, title, cls = '') => {
      if (to - from <= 0) return;
      if (cls.includes('at-edge') && key !== 'hf') {
        const mid = (from + to) / 2;
        if (vertical) knob(at, mid, 'Drag in to split into two sides again', [key], []);
        // A side line parked on the footer line (or the bottom, or the top): its + sits there too, and only pulls out a
        // new green line; the footer line itself never moves with it (Paul, 2026-11-19).
        else knob(mid, at, 'Drag to add a line across this side (the footer stays where it is)', [], [key]);
        return;
      }
      const n = el('div', { class: `sig-line ${vertical ? 'v' : 'h'}${cls}`, title });
      n.style.cssText = vertical ? `left:${at * SIG_W}px;top:${from * SIG_H}px;height:${(to - from) * SIG_H}px`
        : `top:${at * SIG_H}px;left:${from * SIG_W}px;width:${(to - from) * SIG_W}px`;
      n.addEventListener('pointerdown', (e) => dragLine(e, vertical ? [key] : [], vertical ? [] : [key]));
      linesBox.append(n);
    };
    // Where a line across meets the up-and-down line: a little dot that slides the whole up-and-down line (both its
    // sections, keeping any offset between them) left or right (Paul, 2026-11-19).
    const joint = (x, y) => {
      const n = el('div', { class: 'sig-joint', title: 'Drag left or right to move the whole up-and-down line', style: `left:${x * SIG_W}px;top:${y * SIG_H}px` });
      n.addEventListener('pointerdown', (e) => dragLine(e, ['vall'], []));
      linesBox.append(n);
    };
    const foot = () => line('hf', false, L.hf, 0, 1, 'Footer line: drag up for a footer across the whole signature', ' foot' + (edge(L.hf) ? ' at-edge' : ''));
    if (split) {
      line('vx', true, L.vx, 0, h, 'Drag left or right (the part above the line across)', edge(L.vx) ? ' at-edge' : '');
      line('vxB', true, L.vxB, h, L.hf, 'Drag left or right (the part below the line across)', edge(L.vxB) ? ' at-edge' : '');
      line('hy', false, h, 0, 1, 'Drag up or down');
      foot();
      if (L.vx > 0 && L.vx < 1) joint(L.vx, h);
      if (L.vxB > 0 && L.vxB < 1) joint(L.vxB, h);
      extras(line, knob);
      return;
    }
    if (level) {
      line('vxT', true, L.vx, 0, h, 'Drag left or right: just the part above the line across');
      line('vxB', true, L.vx, h, L.hf, 'Drag left or right: just the part below the line across');
    } else line('vx', true, L.vx, 0, L.hf, 'Drag left or right', edge(L.vx) ? ' at-edge' : '');
    line('hyL', false, Math.min(L.hyL, L.hf), 0, Math.max(0, L.vx), 'Drag up or down to split the left side', edge(L.hyL, L.hf) ? ' at-edge' : '');
    line('hyR', false, Math.min(L.hyR, L.hf), Math.min(1, L.vx), 1, 'Drag up or down to split the right side', edge(L.hyR, L.hf) ? ' at-edge' : '');
    foot();
    if (L.vx > 0 && L.vx < 1) {
      if (level) joint(L.vx, h);
      else {
        if (L.hyL > 0 && L.hyL < L.hf) joint(L.vx, L.hyL);
        if (L.hyR > 0 && L.hyR < L.hf) joint(L.vx, L.hyR);
      }
    }
    extras(line, knob);
  };
  // The extra lines, and a + in the middle of each section of the up-and-down line (each stretch between the lines
  // across that touch it) to pull a new one out sideways into the box on that side (Paul, 2026-11-19).
  const extras = (line, knob) => {
    const L = d.lay;
    for (const [g0, x] of Object.entries(L.ex || {})) {
      const r = d.rects.find((q) => q.g === g0 + 'e');
      if (r) line('ex:' + g0, true, x, r.y0, r.y1, 'Drag left or right; drag onto the next line to take this box away');
    }
    const h = sigSplitAt(L);
    const pieces = h != null ? [[L.vx, 0, h], [L.vxB, h, L.hf]] : [[L.vx, 0, L.hf]];
    for (const [v, a, b] of pieces) {
      if (!(v > 0 && v < 1)) continue;
      const cuts = [a, b, ...[L.hyL, L.hyR].map((y) => Math.min(y, L.hf)).filter((y) => y > a + 1e-4 && y < b - 1e-4)].sort((m, n) => m - n);
      for (let i = 0; i + 1 < cuts.length; i++) {
        const y0 = cuts[i], y1 = cuts[i + 1];
        if ((y1 - y0) * SIG_H < 30) continue;
        knob(v, (y0 + y1) / 2, 'Drag sideways to add a box beside this part of the line', ['pull:' + v + ':' + (y0 + y1) / 2], [], null, ['v', v * SIG_W, [y0 * SIG_H, y1 * SIG_H]]);
      }
    }
  };
  // Drag lines: xs move left and right, ys up and down (a joint has one of each).
  const dragLine = (e, xs, ys) => {
    e.preventDefault(); e.stopPropagation();
    canvas.setPointerCapture(e.pointerId);
    const L = d.lay, box = canvas.getBoundingClientRect();
    // A side line pulled out of the top or the footer cuts a box in two: note where that box's pieces sit now, so the
    // ones on the far side of the line can follow into the new box (Paul, 2026-11-19).
    const cutting = ys.filter((k) => k === 'hyL' || k === 'hyR').map((k) => {
      const c = k === 'hyL' ? 'l' : 'r', whole = L[k] >= L.hf ? 't' + c : L[k] <= 0 ? 'b' + c : null;
      if (!whole) return null;
      const cell = canvas.querySelector(`.sig-cell[data-k="${whole}"]`), cr = cell?.getBoundingClientRect();
      const mids = cell ? [...cell.querySelectorAll(':scope > .sig-piece')].map((p) => { const r = p.getBoundingClientRect(); return ((r.top + r.bottom) / 2 - box.top) / SIG_H; }) : [];
      return { key: k, c, whole, mids };
    }).filter(Boolean);
    if (xs.includes('vxT') || xs.includes('vxB')) L.vxB ??= L.vx;          // the up-and-down line splits
    let pulled = null;                                                     // the box a + is pulling a new line into
    const from = { x: (e.clientX - box.left) / SIG_W, vx: L.vx, vxB: L.vxB };   // where a dot drag started
    const near = (a, b, size) => b != null && Math.abs(a - b) * size < SNAP;
    const setX = (key, v) => {
      v = Math.min(1, Math.max(0, v));
      if (key === 'vxT' || key === 'vx') {
        if (L.vxB != null && key === 'vxT' && near(v, L.vxB, SIG_W)) v = L.vxB;
        if (key === 'vx' && L.vxB != null && !xs.includes('vxB')) { if (near(v, L.vxB, SIG_W)) v = L.vxB; }
        if (key === 'vx' && L.vxB != null && sigSplitAt(L) == null && !xs.includes('vxB')) L.vxB = null;   // joined: moves whole
        L.vx = v;
      } else if (key === 'vxB') { if (near(v, L.vx, SIG_W)) v = L.vx; L.vxB = v; }
      else if (key === 'vall') {                                // a dot: both sections together
        const dv = v - from.x, lo = Math.min(from.vx, from.vxB ?? from.vx), hi = Math.max(from.vx, from.vxB ?? from.vx);
        const move = Math.min(1 - hi, Math.max(-lo, dv));
        L.vx = from.vx + move; if (from.vxB != null) L.vxB = from.vxB + move;
      }
      else if (key.startsWith('ex:')) L.ex[key.slice(3)] = v;
      else if (key.startsWith('pull:')) {                      // which box: the one on the side the pointer has gone to
        const [, at, y] = key.split(':').map(Number);
        const side = v > at ? 'r' : 'l';
        const r = sigLayRects({ ...L, ex: {} }).find((q) => q.g.length === 2 && q.g !== 'ft' && q.y0 <= y && q.y1 >= y && Math.abs((side === 'r' ? q.x0 : q.x1) - at) < 1e-4);
        L.ex ||= {};
        const g = r?.g;
        if (pulled && pulled !== g) { delete L.ex[pulled]; pulled = null; }   // went over to the other side
        if (g && (pulled === g || !(g in L.ex))) { L.ex[g] = v; pulled = g; }   // keeps following the pointer
      }
    };
    const setY = (key, v) => {
      if (key === 'hf') { L.hf = Math.min(1, Math.max(.2, v)); return; }
      v = Math.min(L.hf, Math.max(0, v));
      if (key === 'hy') { L.hyL = L.hyR = v; return; }
      const other = key === 'hyL' ? 'hyR' : 'hyL';
      if (!ys.includes(other) && near(v, Math.min(L[other], L.hf), SIG_H)) v = Math.min(L[other], L.hf);   // snap level
      L[key] = v;
    };
    const move = (ev) => {
      const x = (ev.clientX - box.left) / SIG_W, y = (ev.clientY - box.top) / SIG_H;
      xs.forEach((k) => setX(k, x)); ys.forEach((k) => setY(k, y));
      d.rects = sigLayRects(L); draw();
    };
    const up = () => {
      canvas.removeEventListener('pointermove', move); canvas.removeEventListener('pointerup', up); canvas.removeEventListener('pointercancel', up);
      const toEdge = (v, hi) => (v < SIG_EDGE ? 0 : v > hi - SIG_EDGE ? hi : sigR4(v));
      L.vx = toEdge(L.vx, 1); if (L.vxB != null) L.vxB = toEdge(L.vxB, 1);
      L.hf = toEdge(L.hf, 1);
      L.hyL = toEdge(Math.min(L.hyL, L.hf), L.hf); L.hyR = toEdge(Math.min(L.hyR, L.hf), L.hf);
      if (L.vxB != null) {
        const h = Math.min(L.hyL, L.hf), lvl = Math.abs(Math.min(L.hyR, L.hf) - h) < 1e-4 && h > 0 && h < L.hf;
        if (Math.abs(L.vxB - L.vx) < 1e-4) L.vxB = null;                          // back in line: one piece again
        else if (!lvl) { if (h <= 0) L.vx = L.vxB; L.vxB = null; }                // the line across went to an edge
      }
      // An extra line let go on another line or near the edge: its box goes (either part too thin).
      for (const g0 of Object.keys(L.ex || {})) {
        L.ex[g0] = sigR4(L.ex[g0]);
        const rs = sigLayRects(L), nb = rs.find((r) => r.g === g0 + 'e'), rest = rs.find((r) => r.g === g0);
        if (!nb || !rest || nb.x1 - nb.x0 < SIG_MIN || rest.x1 - rest.x0 < SIG_MIN) delete L.ex[g0];
      }
      for (const cut of cutting) {                      // the pieces past the new line go into the new box
        const y = Math.min(L[cut.key], L.hf);
        if (y <= 0 || y >= L.hf) continue;
        const from = d.groups[cut.whole], to = d.groups[(cut.whole[0] === 't' ? 'b' : 't') + cut.c];
        const go = from.items.filter((it, i) => (cut.whole[0] === 't' ? cut.mids[i] > y : cut.mids[i] < y));
        if (!go.length) continue;
        from.items = from.items.filter((it) => !go.includes(it));
        to.items.push(...go);
        Object.assign(to, { ax: from.ax, ay: 'top' });
      }
      d.rects = sigLayRects(L); sigRehome(d);
      if (!sigMain(d, active)) active = sigOrder(d)[0];
      chosen = null; save(); draw();
    };
    canvas.addEventListener('pointermove', move); canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  };
  // The bar on the right: drag a tool into a box, or click it to add to the chosen box.
  const toolBtn = (type, label, glyph) => {
    const b = el('button', { type: 'button', class: 'sig-tool', title: 'Drag into a box, or click to add to the chosen box' }, [el('span', { class: 'sig-tool-glyph' }, glyph), label]);
    b.addEventListener('pointerdown', (e) => pointerDrag(e, label, (k, at) => addPiece(k, type, at, true), () => addPiece(active, type)));
    b.addEventListener('click', (e) => { if (e.detail === 0) addPiece(active, type); });   // the keyboard (Enter or Space)
    return b;
  };
  // The vertical line between two things on one line ("Main | 310…"): put in the text being typed, at the cursor,
  // or at the end of the text last clicked in (Paul, 2026-11-18). Typing "|" does the same.
  const barBtn = el('button', { type: 'button', class: 'sig-tool', title: 'Put a vertical line in the text, at the cursor' }, [el('span', { class: 'sig-tool-glyph' }, '|'), 'Vertical line']);
  barBtn.addEventListener('mousedown', (e) => e.preventDefault());              // keep the cursor in the text
  barBtn.addEventListener('click', () => {
    const typing = document.activeElement?.closest?.('.sig-designer [contenteditable]');
    if (typing) { document.execCommand('insertText', false, ' | '); return; }
    const it = chosen && d.groups[chosen.k]?.items[chosen.i];
    if (!it || !['text', 'link'].includes(it.type)) { toast('Click in a text first, where the line should go'); return; }
    it.text = (it.text || '').replace(/\s*$/, '') + ' | '; save(); draw(); refocus();
  });
  const tools = el('div', { class: 'sig-tools' }, [toolBtn('picture', 'Picture', '🖼'), toolBtn('link', 'Link', '🔗'), toolBtn('text', 'Text', 'T'),
    toolBtn('rule', 'Divider line', '—'), barBtn,
    el('div', { class: 'sig-tools-head' }, 'Contact lines'),
    ...Object.entries(SIG_LINES).map(([kind, x]) => toolBtn(kind, x.label, icon(x.icon)))]);
  // The chosen box's line spacing: an icon button with the choices under it.
  const spacingBtn = (c) => {
    const now = c.ls ?? 1;
    const x = el('button', { type: 'button', class: 'sig-spacing', title: 'Line spacing', 'aria-label': `Line spacing: ${now}` },
      [icon('lineSpacing', 'sig-spacing-icon'), String(now)]);
    // The choices open inside the designer: the page's own menu would sit behind this window, out of reach.
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      if (dlg.querySelector('.sig-spacing-pop')) { dlg.querySelector('.sig-spacing-pop').remove(); return; }
      const r = x.getBoundingClientRect();
      const pop = el('div', { class: 'sig-spacing-pop', role: 'menu', 'aria-label': 'Line spacing', style: `left:${r.left}px;top:${r.bottom + 4}px` },
        [el('div', { class: 'sig-spacing-head' }, 'Line spacing'), ...SIG_SPACINGS.map((v) => {
          const o = el('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(v === now), class: v === now ? 'current' : '' },
            [el('span', { class: 'tick' }, v === now ? '✓' : ''), String(v), v === 1 ? el('span', { class: 'note' }, 'normal') : null]);
          o.addEventListener('click', () => { pop.remove(); c.ls = v; save(); draw(); });
          return o;
        })]);
      const off = (ev) => { if (!pop.contains(ev.target)) { pop.remove(); dlg.removeEventListener('pointerdown', off, true); } };
      dlg.addEventListener('pointerdown', off, true);
      pop.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); pop.remove(); x.focus(); } });
      dlg.append(pop);
      pop.querySelector('.current')?.focus();
    });
    return x;
  };
  // The chosen box: Left, Center or Right; Top, Middle or Bottom.
  const alignBar = el('div', { class: 'sig-align' });
  const showAlign = () => {
    const c = d.groups[active];
    const b = (key, v, label) => {
      const x = el('button', { type: 'button', class: c[key] === v ? 'current' : '' }, label);
      // Choosing a place puts pictures right there: their nudges that way are undone (Paul, 2026-11-19).
      x.addEventListener('click', () => { c[key] = v; for (const it of c.items) if (it.type === 'picture') delete it[key === 'ax' ? 'dx' : 'dy']; save(); draw(); });
      return x;
    };
    alignBar.replaceChildren(el('span', { class: 'sig-align-label' }, 'Chosen box:'), b('ax', 'left', 'Left'), b('ax', 'center', 'Center'), b('ax', 'right', 'Right'),
      el('span', { class: 'sep' }), b('ay', 'top', 'Top'), b('ay', 'middle', 'Middle'), b('ay', 'bottom', 'Bottom'),
      el('span', { class: 'sep' }), spacingBtn(c));
  };
  // The chosen text (the one last clicked in): size, then a fine-tune slider; styles; font; shade.
  const textBar = el('div', { class: 'sig-textbar' });
  // What the text settings change (Paul, 2026-11-19): a line clicked in → just that line; a box clicked (not in a
  // line) → every line in it. The settings show the first one's values.
  const showText = () => {
    const one = chosen && d.groups[chosen.k]?.items[chosen.i];
    const isText = (x) => ['text', 'link'].includes(x?.type);
    const rules = one?.type === 'rule' ? [one] : one ? [] : (d.groups[active]?.items || []).filter((x) => x.type === 'rule');
    // Divider lines take a gray like text: alone when one is clicked; with the box's text when the box is.
    const shadeRules = (v) => rules.forEach((t) => {
      t.shade = v;
      const p = pieceAt(one ? chosen.k : active, d.groups[one ? chosen.k : active].items.indexOf(t))?.querySelector('.sig-rule-line');
      if (p) p.style.borderTopColor = sigColor(t);
    });
    if (one?.type === 'rule' || (!one && rules.length && !(d.groups[active]?.items || []).some(isText))) {
      textBar.replaceChildren(el('div', { class: 'sig-align' }, [el('span', { class: 'sig-align-label' }, one ? 'Chosen divider line:' : 'Whole box:')]),
        el('div', { class: 'sig-align' }, [numberSlider('Shade', '(0 black, 80 light gray)', 0, 80, sigShade(rules[0]), (v) => { shadeRules(v); save(); updateCount(); }, true)]));
      return;
    }
    const k = isText(one) ? chosen.k : active;
    const targets = isText(one) ? [one] : (d.groups[active]?.items || []).filter(isText);
    if (!targets.length) { textBar.replaceChildren(el('span', { class: 'sig-align-label' }, 'Click a box to change all its lines, or a line to change just that one: size, style, font, shade.')); return; }
    const it = targets[0], all = (fn) => targets.forEach(fn);
    const set = (fn) => () => { fn(); save(); draw(); refocus(); };
    const b = (label, on, fn) => { const x = el('button', { type: 'button', class: on ? 'current' : '' }, label); x.addEventListener('mousedown', (e) => e.preventDefault()); x.addEventListener('click', set(fn)); return x; };
    const px = sigPx(it);
    const onPiece = (fn) => targets.forEach((t) => { const p = pieceAt(k, d.groups[k].items.indexOf(t))?.querySelector('[contenteditable]'); if (p) fn(p, t); });
    const toggle = (key) => { const v = !it[key]; all((t) => { t[key] = v; }); };
    textBar.replaceChildren(
      el('div', { class: 'sig-align' }, [el('span', { class: 'sig-align-label' }, isText(one) ? 'Chosen line:' : 'Whole box:'),
        ...Object.entries({ t: 'Tiny', s: 'Small', m: 'Normal', l: 'Large', xl: 'Extra large', j: 'Jumbo' }).map(([v, label]) => b(label, px === SIG_SIZES[v], () => all((t) => { t.px = SIG_SIZES[v]; delete t.size; })))]),
      // Size: just the four choices (Paul, 2026-11-19: the pixel slider and number box went).
      el('div', { class: 'sig-align' }, [b('Bold', !!it.bold, () => toggle('bold')), b('Italic', !!it.italic, () => toggle('italic')),
        b('Underline', !!it.underline, () => toggle('underline')), b('ALL CAPS', !!it.caps, () => toggle('caps')),
        el('span', { class: 'sep' }), fontPick(it, (f) => all((t) => { t.font = f; }))]),
      el('div', { class: 'sig-align' }, [numberSlider('Shade', '(0 black, 80 light gray)', 0, 80, sigShade(it), (v) => {
        all((t) => { t.shade = v; delete t.gray; });
        shadeRules(v);                                             // the box's divider lines too, when it's the box
        store.set('sigShade', v);                                  // following new text gets it too
        onPiece((p, t) => { p.style.color = t.type === 'link' ? '#1a73e8' : sigColor(t); });
        save(); updateCount();
      }, true)]));
  };
  // A slider with its number beside it: either can be changed, so a value can be read and used again.
  const numberSlider = (label, unit, min, max, value, onChange, shade) => {
    const range = el('input', { type: 'range', min: String(min), max: String(max), step: '1', value: String(value), 'aria-label': label, class: shade ? 'shade' : null });
    const num = el('input', { type: 'number', class: 'sig-num', min: String(min), max: String(max), step: '1', value: String(value), 'aria-label': label + ' value' });
    const clamp = (v) => Math.min(max, Math.max(min, Math.round(Number(v) || 0)));
    // Shade: a sample square of the gray, right of the number (Paul, 2026-11-19).
    const swatch = shade ? el('span', { class: 'sig-swatch', 'aria-hidden': 'true' }) : null;
    const paint = (v) => { if (swatch) swatch.style.background = sigColor({ shade: v }); };
    paint(value);
    range.addEventListener('input', () => { num.value = range.value; paint(clamp(range.value)); onChange(clamp(range.value), false); });
    range.addEventListener('change', () => onChange(clamp(range.value), true));
    num.addEventListener('change', () => { const v = clamp(num.value); num.value = range.value = String(v); paint(v); onChange(v, true); });
    return el('label', { class: 'sig-slider' }, [label, range, num, swatch, el('span', { class: 'sig-unit' }, unit)]);
  };
  // The font list: the common ones, then this computer's own once Chrome has been allowed to list them.
  let localFonts = store.get('sigLocalFonts', null);
  const fontPick = (it, apply) => {
    const sel = el('select', { class: 'sig-font', 'aria-label': 'Font' });
    const names = [...new Set([...SIG_FONTS, ...(localFonts || []), it.font || 'Arial'])];
    for (const n of names) sel.append(el('option', { value: n, style: `font-family:'${n}'` }, n));
    if (!localFonts && window.queryLocalFonts) sel.append(el('option', { value: '__more' }, 'Add this computer\u2019s fonts\u2026'));
    sel.value = it.font || 'Arial';
    sel.addEventListener('change', async () => {
      if (sel.value === '__more') {
        try { localFonts = [...new Set((await window.queryLocalFonts()).map((f) => f.family))].sort((a, b) => a.localeCompare(b)); store.set('sigLocalFonts', localFonts); }
        catch { toast('Chrome didn\u2019t allow listing this computer\u2019s fonts'); }
        showText(); return;
      }
      apply(sel.value); save(); draw(); refocus();
    });
    return el('label', { class: 'sig-font-wrap' }, ['Font', sel]);
  };
  const updateCount = () => {
    // Pictures left out: Gmail stores pasted pictures itself, so only the words and layout count (2026-11-19).
    const n = sigHtml(d, sigIconCache).replace(/src="data:[^"]*"/g, 'src=""').length;
    count.textContent = n > 10000 ? `About ${n.toLocaleString()} characters of words and layout: over Gmail's 10,000 limit` : '';
  };
  const copy = el('button', { type: 'button', class: 'primary sig-copy' }, 'Copy signature and open Gmail');
  copy.addEventListener('click', async () => {
    const html = sigHtml(d, await sigIconsReady()), text = sigText(d);
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
    } catch (e) { toast('Could not copy: ' + e.message); return; }
    window.open('https://mail.google.com/mail/#settings/general', '_blank', 'noopener');
    toast('Copied. In Gmail, scroll to Signature, click in the signature box and paste (Ctrl+V), then Save Changes at the bottom.');
  });
  // Choose a layout: also offered by itself for a new signature and after Start over.
  const pickLayout = async (blank) => {
    const L = await chooseSigLayout(blank ? null : d.lay);
    if (!L || L.keep) return;
    if (blank) d = sigBlank();
    sigApplyLayout(d, L);
    active = sigOrder(d).find((k) => k !== L.pic) || sigOrder(d)[0]; chosen = null; save(); draw();
  };
  undoBtn = el('button', { type: 'button', title: 'Undo (Ctrl+Z)', disabled: '' }, 'Undo');
  undoBtn.addEventListener('click', undo);
  // Ctrl+Z undoes the design (typing too).
  // Listened for on the whole page (the key often goes to the page, not this window), first, so StediMail's own
  // Ctrl+Z doesn't act behind the designer; gone when the designer closes.
  const onUndoKey = (e) => {
    if (!dlg.isConnected) { document.removeEventListener('keydown', onUndoKey, true); return; }
    if (!dlg.open || document.querySelector('dialog.sig-layouts')) return;
    // Always the designer's undo, typing included (each word is an undo step): the browser's own undo inside a text
    // had nothing to undo once the text was redrawn, so the key seemed dead (Paul, 2026-11-19).
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopPropagation(); undo(); }
  };
  document.addEventListener('keydown', onUndoKey, true);
  dlg.addEventListener('close', () => document.removeEventListener('keydown', onUndoKey, true));
  const layoutBtn = el('button', { type: 'button' }, 'Choose a layout\u2026');
  layoutBtn.addEventListener('click', () => pickLayout(false));
  const startOver = el('button', { type: 'button' }, 'Start over');
  startOver.addEventListener('click', () => pickLayout(true));
  const close = el('button', { type: 'button' }, 'Close');
  close.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  // A picture file dragged in from the computer (Files, the Drawer) goes into the box it's dropped on, made
  // small enough for Gmail on the way (sigPicture), or fills a waiting "Choose a picture" (Paul, 2026-11-19).
  const fileCell = (e) => { const n = document.elementsFromPoint(e.clientX, e.clientY).find((m) => m.classList?.contains('sig-rect')); return n && canvas.querySelector(`.sig-cell[data-k="${n.dataset.k}"]`); };
  let fileOver = null;
  const fileMark = (cell) => { if (cell !== fileOver) { fileOver?.classList.remove('drop'); cell?.classList.add('drop'); fileOver = cell; } };
  canvas.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
    fileMark(fileCell(e));
  });
  canvas.addEventListener('dragleave', (e) => { if (!canvas.contains(e.relatedTarget)) fileMark(null); });
  // Missing the boxes must not make the browser open the picture in place of StediMail.
  for (const t of ['dragover', 'drop']) dlg.addEventListener(t, (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  canvas.addEventListener('drop', async (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    const cell = fileCell(e); fileMark(null);
    const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
    if (!file) { toast('Only a picture can go in a signature'); return; }
    if (!cell) return;
    const k = cell.dataset.k;
    const pic = await sigPicture(file);
    if (!pic) return;
    const c = d.groups[k];
    const waiting = c.items.find((x) => x.type === 'picture' && !x.src);
    if (waiting) Object.assign(waiting, pic);
    else { let at = dropIndex(cell, e.clientY); if (at < 0) at = c.items.length; c.items.splice(at, 0, { type: 'picture', ...pic }); }
    active = k; save(); draw();
  });
  dlg.append(el('h2', {}, 'Design a signature'),
    el('p', { class: 'hint' }, 'Start from a layout (Choose a layout), then drag a line to resize the boxes; drag it to the edge to remove a box. Drag the bottom line up for a footer. Drag a piece from the right into a box, or click it to add it to the chosen box. A picture file can be dragged straight into a box.'),
    // The settings sit under the signature, beside the pieces on the right (Paul, 2026-11-19).
    el('div', { class: 'sig-work' }, [el('div', { class: 'sig-left' }, [canvas, alignBar, textBar, count]), tools]),
    el('div', { class: 'sig-buttons' }, [undoBtn, layoutBtn, startOver, el('span', { class: 'spacer' }), close, copy]), picker);
  document.body.append(dlg);
  sigIconsReady().then((x) => { sigIconCache = x; updateCount(); });
  draw();
  dlg.showModal();
}
// A picture nudged sideways (it.dx px, + = right) as space beside it, which every email program keeps: on its left
// to go right, on its right to go left; a centred picture needs twice the space to move the distance.
function sigNudgePad(dx = 0, ax = 'left') {
  const f = ax === 'center' ? 2 : 1;
  return [ax === 'right' ? 0 : Math.max(0, dx * f), ax === 'left' ? 0 : Math.max(0, -dx * f)];
}
// A picture's size on show: as big as its room lets it be (never bigger than it is), times its own size from the + and
// − buttons (it.scale, 1 = as it fits).
function sigPicSize(it, room) {
  const k = Math.min(1, room.w / it.w, room.h / it.h) * (it.scale ?? 1);
  return [Math.max(1, Math.round(it.w * k)), Math.max(1, Math.round(it.h * k))];
}
// The room a box's pictures have: what its other pieces leave, shared between its pictures.
function sigPicBox(c, g) {
  const pics = c.items.filter((x) => x.type === 'picture').length || 1;
  const used = c.items.filter((x) => x.type !== 'picture')
    .reduce((n, x) => n + (x.type === 'rule' ? 14 : sigPx(x) * 1.45 * (1 + ((x.text || '').match(/\n/g) || []).length) + 2), 0);
  return { w: Math.max(16, g.w - 16), h: Math.max(16, (g.h - 10 - used) / pics) };
}
// A picture for a signature, at most 400 px. Gmail keeps a pasted picture itself, so it doesn't count toward the
// 10,000 characters (Paul's own signature has a big logo and works; 2026-11-19 shrinking undone).
function sigPicture(file) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 400 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      res({ src: c.toDataURL(/png|gif|svg/.test(file.type) ? 'image/png' : 'image/jpeg', .85), w: c.width, h: c.height });
    };
    img.onerror = () => { toast('That file isn\u2019t a picture StediMail can read'); res(null); };
    img.src = URL.createObjectURL(file);
  });
}
// A text or link piece's look (the same in the designer and the copied signature). Font: any font on this
// computer; a recipient without it sees the safe font after it (Arial or Georgia). Shade: 0 (black) to 80 (light
// gray), as a percent of white. Size in px (Paul, 2026-11-18).
const SIG_FONTS = ['Arial', 'Helvetica', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Georgia', 'Times New Roman', 'Garamond', 'Courier New'];
const SIG_SERIF = /georgia|times|garamond|serif|baskerville|palatino|cambria|book/i;
function sigShade(it) { return it.shade ?? (it.type === 'rule' ? 60 : it.gray ? 42 : 13); }   // a divider line: light gray, as before
function sigColor(it) { const v = Math.round(sigShade(it) * 2.55).toString(16).padStart(2, '0'); return `#${v}${v}${v}`; }
function sigFamily(it) {
  const f = it.font || 'Arial', safe = SIG_SERIF.test(f) && !/sans/i.test(f) ? 'Georgia,serif' : 'Arial,Helvetica,sans-serif';
  return (/^(Arial|Georgia)$/.test(f) ? '' : `'${f.replace(/['"\\;]/g, '')}',`) + safe;
}
// Line spacing, per box (Paul, 2026-11-19): 0.1 to 1.5 times the normal space between lines (1 = as before,
// line-height 1.45). It scales the gap only, so even 0.1 never lets lines overlap.
const SIG_SPACINGS = [.1, .25, .5, .75, 1, 1.25, 1.5, 1.75, 2];   // 1.75 and 2 added (Paul, 2026-11-19)
const sigLineHeight = (ls = 1) => +(1 + .45 * ls).toFixed(3);
function sigFont(it, ls = 1) {
  return `font-family:${sigFamily(it)};font-size:${sigPx(it)}px;line-height:${sigLineHeight(ls)};font-weight:${it.bold ? 700 : 400};color:${sigColor(it)}` +
    (it.italic ? ';font-style:italic' : '') + (it.underline ? ';text-decoration:underline' : '') + (it.caps ? ';text-transform:uppercase;letter-spacing:.04em' : '');
}
// The signature as Gmail keeps it: plain tables, sizes and alignment written on each cell, simple styles only.
// The columns of boxes side by side, then the footer under them.
// The signature as Gmail keeps it: one table on a grid of every line's position, each box's rectangles as cells
// spanning the grid's rows and columns, a box's pieces in its biggest one; sizes and alignment on each cell.
function sigHtml(d, iconPngs = {}) {
  const piece = (it, room, ls) => {
    const font = sigFont(it, ls);
    if (it.type === 'text') {
      const t = it.text?.trim();
      if (!t) return '';
      const show = (x) => escapeHtml(it.caps ? x.toUpperCase() : x).replace(/\n/g, '<br>');   // real capitals: some email programs ignore the style
      const bar = '<span style="color:#b0b4ba;padding:0 6px">|</span>';                         // the vertical line between two things
      // Contact lines do what they say when clicked (Paul, 2026-11-19): a phone number calls, an email address
      // writes, an address opens in Google Maps (the Maps app on a phone), a website opens. In the line's own
      // color, like the rest of the contact lines (Paul's example). Parts split by "|" each get their own link.
      const link = (href, html) => `<a href="${escapeHtml(href)}" style="color:${sigColor(it)};text-decoration:none">${html}</a>`;
      const parts = t.split(/\s*\|\s*/);
      const one = (x) => {
        if (it.line === 'phone') {
          const dial = x.replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
          return dial.replace(/\D/g, '').length >= 7 ? link('tel:' + dial, show(x)) : show(x);
        }
        if (it.line === 'email') { const m = x.match(/[^\s<>"]+@[^\s<>"]+\.[^\s<>"]+/); return m ? link('mailto:' + m[0], show(x)) : show(x); }
        if (it.line === 'web') { const m = x.match(/(https?:\/\/)?[^\s]+\.[a-z]{2,}[^\s]*/i); return m ? link(/^https?:/i.test(m[0]) ? m[0] : 'https://' + m[0], show(x)) : show(x); }
        return show(x);
      };
      let words = it.line === 'address'
        ? link('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(parts.join(', ')), parts.map(show).join(bar))
        : parts.map(one).join(bar);
      const pic = it.line && iconPngs[it.line], s = Math.round(sigPx(it) * 1.1);
      return `<div style="${font}">${pic ? `<img src="${pic}" width="${s}" height="${s}" alt="" style="width:${s}px;height:${s}px;border:0;vertical-align:-2px;margin-right:6px">` : ''}${words}</div>`;
    }
    if (it.type === 'rule') return `<div style="border-top:1px solid ${sigColor(it)};height:1px;line-height:1px;font-size:1px;margin:${Math.round(6 * (ls ?? 1))}px 0">&nbsp;</div>`;
    if (it.type === 'link') {
      if (!it.url && !it.text?.trim()) return '';
      const href = /^[a-z]+:/i.test(it.url || '') ? it.url : it.url?.includes('@') ? 'mailto:' + it.url : 'https://' + (it.url || '');
      const words = it.text?.trim() || it.url;
      return `<div style="${font}"><a href="${escapeHtml(href)}" style="color:#1a73e8;text-decoration:underline">${escapeHtml(it.caps ? words.toUpperCase() : words)}</a></div>`;
    }
    if (!it.src) return '';                                          // a dropped picture not chosen yet
    const [w, h] = sigPicSize(it, room), [pl, pr] = sigNudgePad(it.dx, room.ax), [pt, pb] = sigNudgePad(it.dy, { top: 'left', middle: 'center', bottom: 'right' }[room.ay]);
    return `<div style="padding:${pt}px ${pr}px ${pb}px ${pl}px"><img src="${it.src}" width="${w}" height="${h}" alt="" style="display:inline-block;width:${w}px;height:${h}px;border:0"></div>`;
  };
  const T = '<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">';
  const xs = [...new Set(d.rects.flatMap((r) => [sigR4(r.x0), sigR4(r.x1)]))].sort((a, b) => a - b);
  const ys = [...new Set(d.rects.flatMap((r) => [sigR4(r.y0), sigR4(r.y1)]))].sort((a, b) => a - b);
  const colW = xs.slice(1).map((x, i) => Math.round(x * SIG_W) - Math.round(xs[i] * SIG_W));
  const idx = (list, v) => list.findIndex((u) => sigNear(u, v));
  const spacer = '<tr>' + colW.map((w) => `<td width="${w}" style="width:${w}px;height:0;padding:0;font-size:0;line-height:0"></td>`).join('') + '</tr>';
  const rows = ys.slice(0, -1).map((y) => '<tr>' + d.rects.filter((r) => sigNear(r.y0, y)).sort((a, b) => a.x0 - b.x0).map((r) => {
    const cs = idx(xs, r.x1) - idx(xs, r.x0), rs = idx(ys, r.y1) - idx(ys, r.y0);
    const w = Math.round(r.x1 * SIG_W) - Math.round(r.x0 * SIG_W), h = Math.round(r.y1 * SIG_H) - Math.round(r.y0 * SIG_H);
    const span = (cs > 1 ? ` colspan="${cs}"` : '') + (rs > 1 ? ` rowspan="${rs}"` : '');
    const c = d.groups[r.g];
    if (sigMain(d, r.g) !== r) return `<td${span} width="${w}" height="${h}" style="width:${w}px;height:${h}px;padding:0">&nbsp;</td>`;
    const room = { ...sigPicBox(c, { w, h }), ax: c.ax, ay: c.ay };   // ax, ay: for a nudged picture
    return `<td${span} width="${w}" height="${h}" align="${c.ax}" valign="${c.ay}" style="width:${w}px;height:${h}px;padding:4px 8px;text-align:${c.ax};vertical-align:${c.ay}">` +
      (c.items.map((it) => piece(it, room, c.ls)).join('') || '&nbsp;') + '</td>';
  }).join('') + '</tr>').join('');
  return T + spacer + rows + '</table>';
}
function sigText(d) {
  return sigOrder(d).flatMap((g) => d.groups[g].items.map((it) => (it.type === 'text' ? it.text?.trim() : it.type === 'link' ? [it.text?.trim(), it.url].filter(Boolean).join(': ') : ''))).filter(Boolean).join('\n');
}


let ownName = null;
function loadOwnName() {
  ownName ||= api('/settings/sendAs').then((r) => (r.sendAs || []).find((x) => x.isPrimary)?.displayName || '').catch(() => '');
  return ownName;
}

async function contactMatches(q) {
  const me = state.me.toLowerCase();
  const seen = new Map();
  const add = (c) => { if (c.addr && !sameMailbox(c.addr, me) && !seen.has(c.addr)) seen.set(c.addr, c); };   // their own comes once, below
  seen.set(me, { name: await loadOwnName(), addr: me, saved: true });
  (await loadContacts()).forEach(add);
  for (const t of [...state.threads.values(), ...state.suggestCache.values()]) (t.senders || []).forEach((p) => add({ name: p.name, addr: p.addr }));
  const lq = q.toLowerCase();
  const score = (c) => {
    const words = c.name.toLowerCase().split(/\s+/);
    if (c.addr.startsWith(lq) || words.some((w) => w.startsWith(lq)) || c.name.toLowerCase().startsWith(lq)) return c.saved ? 0 : 1;
    if (c.addr.includes(lq) || c.name.toLowerCase().includes(lq)) return 2;
    return 9;
  };
  return [...seen.values()].map((c) => [score(c), c]).filter(([n]) => n < 9)
    .sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).slice(0, 8).map(([, c]) => c);
}

// Suggest contacts for the address being typed (after the last comma); picking one adds "Name <addr>, ".
function attachContactSuggest(input) {
  const wrap = el('div', { class: 'to-wrap' });
  input.replaceWith(wrap);
  const panel = el('div', { class: 'suggest', role: 'listbox', hidden: '' });
  wrap.append(input, panel);
  let items = [], active = 0, seq = 0;
  const close = () => { panel.hidden = true; items = []; };
  const current = () => { const parts = input.value.split(','); return parts[parts.length - 1].trim(); };
  const pick = (c) => {
    const parts = input.value.split(',').slice(0, -1).map((x) => x.trim()).filter(Boolean);
    parts.push(c.name ? `${c.name} <${c.addr}>` : c.addr);
    input.value = parts.join(', ') + ', ';
    input.dispatchEvent(new Event('input'));
    close(); input.focus();
  };
  input.addEventListener('input', async () => {
    const q = current(), mine = ++seq;
    if (q.length < 1) { close(); return; }
    const found = await contactMatches(q);
    if (mine !== seq) return;
    items = found; active = 0;
    if (!items.length) { close(); return; }
    panel.replaceChildren(...items.map((c, i) => {
      const r = el('div', { class: 'suggest-item' + (i === active ? ' active' : ''), role: 'option' }, [
        el('span', { class: 'suggest-icon' }, icon('person')),
        el('span', { class: 'suggest-text' }, [el('span', { class: 'suggest-label' }, c.name || c.addr), c.name ? el('span', { class: 'suggest-sub' }, c.addr) : null]),
      ]);
      r.addEventListener('mousedown', (e) => { e.preventDefault(); pick(c); });
      return r;
    }));
    panel.hidden = false;
  });
  input.addEventListener('keydown', (e) => {
    if (panel.hidden || !items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      [...panel.children].forEach((r, i) => r.classList.toggle('active', i === active));
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault(); pick(items[active]);
    } else if (e.key === 'Escape') {
      e.stopPropagation(); close();
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('focus', () => loadContacts());       // start loading early
}

function openCompose(draft = null) {
  flushReplyDraft();
  state.openId = null;
  document.querySelectorAll('.card.open').forEach((c) => c.classList.remove('open'));
  let draftId = draft?.id || null, dirty = false;
  const changed = () => { dirty = true; };
  const to = el('input', { placeholder: 'To', autocomplete: 'off' });
  const cc = el('input', { placeholder: 'Cc', autocomplete: 'off' });
  const bcc = el('input', { placeholder: 'Bcc', autocomplete: 'off' });
  const subject = el('input', { placeholder: 'Subject' });
  for (const f of [to, cc, bcc, subject]) f.addEventListener('input', changed);
  // Cc and Bcc open from their words beside To, as in the reply box (Paul, 2026-12-05)
  // Each address field says on its right which it is, also once filled in (Paul, 2026-12-06).
  const tag = (label) => el('span', { class: 'addr-tag', 'aria-hidden': 'true' }, label);
  const toBox = el('div', { class: 'compose-to-field addr-tagged' }, [to, tag('To')]);   // attachContactSuggest wraps the field in place
  const ccBox = el('div', { class: 'addr-tagged', hidden: '' }, [cc, tag('Cc')]), bccBox = el('div', { class: 'addr-tagged', hidden: '' }, [bcc, tag('Bcc')]);
  const showCc = el('button', { type: 'button', class: 'reply-ccbcc' }, 'Cc'), showBcc = el('button', { type: 'button', class: 'reply-ccbcc' }, 'Bcc');
  const openRow = (b, btn) => { b.hidden = false; btn.hidden = true; b.querySelector('input').focus(); };
  showCc.addEventListener('click', () => openRow(ccBox, showCc));
  showBcc.addEventListener('click', () => openRow(bccBox, showBcc));
  const toRow = el('div', { class: 'compose-to' }, [toBox, el('span', { class: 'reply-ccbcc-wrap' }, [showCc, showBcc])]);
  const rich = richEditor('Message', changed);
  if (draft) {
    to.value = header(draft.message, 'to');
    cc.value = header(draft.message, 'cc');
    bcc.value = header(draft.message, 'bcc');
    subject.value = header(draft.message, 'subject');
    rich.loadDraft(draft.message);
  }
  ccBox.hidden = !cc.value; showCc.hidden = !!cc.value;
  bccBox.hidden = !bcc.value; showBcc.hidden = !!bcc.value;
  const headers = () => ({ To: to.value.trim(), Cc: cc.value.trim(), Bcc: bcc.value.trim(), Subject: subject.value });
  const me = {
    threadId: null,
    pending: () => !!draftId || (dirty && !!(to.value.trim() || cc.value.trim() || bcc.value.trim() || subject.value.trim() || !rich.isEmpty())),
    changed: () => dirty,
    hasDraft: () => !!draftId,
    async discard() { if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' }); draftId = null; },
    async save() {
      if (!dirty) return;
      if (!to.value.trim() && !cc.value.trim() && !bcc.value.trim() && !subject.value.trim() && rich.isEmpty()) {   // emptied: drop the old draft
        if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' });
        return;
      }
      await rich.settled();
      const c = rich.content();
      draftId = await saveDraft(headers(), c.text, null, draftId, { html: c.html, files: c.files });
      dirty = false;
      toast('Draft saved');
    },
  };
  const send = el('button', { type: 'button', class: 'primary' }, 'Send');
  send.addEventListener('click', async () => {
    if (!to.value.trim() && !cc.value.trim() && !bcc.value.trim()) { to.focus(); return; }
    if (rich.notReady()) { toast(rich.notReady()); return; }
    send.disabled = true;
    if (draft || draftId) closeDraftsFolder();      // the draft is done: Drafts closes at Send, not after Undo's wait (Paul, 2026-11-19)
    const c = rich.content(), h = headers();                      // what was there when Send was clicked
    const fields = [to, cc, bcc, subject];
    const unlock = () => {
      rich.editor.contentEditable = 'true';
      fields.forEach((f) => { f.readOnly = false; });
      send.disabled = false;
      send.textContent = 'Send';
    };
    const go = async () => {
      send.textContent = 'Sending…';
      try {
        await shareDriveFiles(rich.driveIds(), h);
        await sendMail(h, c.text, null, { html: c.html, files: c.files });
        if (state.replyDraft === me) state.replyDraft = null;      // sent: nothing to keep
        if (draftId) await api(`/drafts/${draftId}`, { method: 'DELETE' }).catch(() => {});   // gone before the reload below
        if (draft) closeDraftsFolder();
        toast('Sent');
        if (!held) closeReader();
        loadBoard();
      } catch (e) {
        if (!(e instanceof AuthError)) toast('Send failed: ' + e.message);
        if (held) keepAsDraft();                                   // closed already: don't lose it
        else unlock();
      }
    };
    // With Undo send the message closes at once, as if sent, and waits in memory. Undo puts it back as a
    // draft and opens it again, ready to edit (Paul, 2026-11-18).
    const keepAsDraft = async () => {
      try {
        draftId = await saveDraft(h, c.text, null, draftId, { html: c.html, files: c.files });
        const d = await api(`/drafts/${draftId}?format=full`);
        if (draft) closeDraftsFolder();
        openCompose({ id: draftId, message: d.message });
      } catch (e) { if (!(e instanceof AuthError)) toast('Could not bring the message back: ' + e.message); }
    };
    const held = !!undoSendSeconds();
    if (!held) return go();
    if (state.replyDraft === me) state.replyDraft = null;           // closing mustn't save it as a draft
    closeReader();
    toast('Sending…');
    holdSend(go, () => { toast('Not sent: opening it again'); keepAsDraft(); });
  });
  const reader = $('#reader');
  const dictation = dictationTools(rich.editor);
  const box = el('div', { class: 'compose' }, [
    toRow, ccBox, bccBox, el('div', { class: 'compose-subject' }, [subject, textDictation(subject)]), el('div', { class: 'reply-frame' }, [rich.editor, dictation.center]), rich.chips, rich.emojiPop,
    el('div', { class: 'reply-tools' }, [send, el('span', { class: 'sep' }), ...rich.formatTools, dictation.toolbar]), rich.picker,
  ]);
  // Filling in To (with its suggestions) and Subject comes first here, so those leave the big microphone in place.
  rich.takeDrops(box);
  box.addEventListener('pointerdown', (e) => { if (!e.target.closest('input, .to-wrap')) dictation.dismiss(e.target); });
  reader.replaceChildren(readerHead(draft ? 'Draft' : 'New message'), box);
  reader.hidden = false; barMeasure();
  attachContactSuggest(to); attachContactSuggest(cc); attachContactSuggest(bcc);
  state.replyDraft = me;
  (draft && to.value ? rich.editor : to).focus();
}

function closeReader() {
  setReaderPop(false);
  flushReplyDraft();
  const id = state.openId;
  state.openId = null;
  $('#reader').hidden = true;
  $('#reader').replaceChildren();
  document.querySelectorAll('.card.open').forEach((c) => c.classList.remove('open'));
  if (id) document.querySelector(`.card[data-id="${id}"]`)?.focus();
}

// ---------- settings & wiring ----------

// One editable row per column. data-orig remembers the name the column had
// when Settings opened, so a changed name is a rename (label carries over)
// rather than a brand-new column.
function columnRow(name, orig, isInbox) {
  const input = el('input', { 'aria-label': 'Column name', 'data-orig': orig || '' });
  input.value = name;
  const row = el('div', { class: 'col-row' }, [input]);
  if (isInbox) {
    row.classList.add('inbox');
    row.append(el('span', { class: 'hint' }, 'your inbox'));
    return row;
  }
  const btn = (label, text, fn) => {
    const b = el('button', { type: 'button', class: 'icon-btn', title: label, 'aria-label': label }, text);
    b.addEventListener('click', fn);
    return b;
  };
  row.append(
    btn('Move up', '↑', () => {
      const prev = row.previousElementSibling;
      if (prev && !prev.classList.contains('inbox')) prev.before(row);
    }),
    btn('Move down', '↓', () => row.nextElementSibling?.after(row)),
    btn('Remove column', '✕', () => row.remove()),
  );
  return row;
}

// The Apps Script snooze helper was taken out of Settings (Paul, 2026-12-07: nobody could set it up). Helpers
// already installed keep working: same label format as snoozeName()/snoozeDue().

const DEFAULT_BAR = '#373a2b';

// Color the top bar and column headers (and the window's title bar on Windows/Mac via theme-color),
// with light or dark text so it stays readable.
function applyBarColor(hex) {
  const c = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex : DEFAULT_BAR;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.35;     // bright color: dark text
  const root = document.documentElement.style;
  root.setProperty('--bar-bg', c);
  root.setProperty('--bar-text', light ? '#1b1d21' : '#eef0e4');
  root.setProperty('--bar-muted', light ? '#3f444c' : '#c3c7b2');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', c);
}

function openSettings() {
  $('#set-barcolor').value = settings.barColor || DEFAULT_BAR;
  $('#set-undosend').value = String(undoSendSeconds());
  $('#set-theme').value = document.documentElement.classList.contains('light') ? 'light' : 'dark';
  $('#set-columns').replaceChildren(
    columnRow(settings.inboxName, null, true),
    ...settings.columns.map((n) => columnRow(n, n)),
  );
  $('#set-client').value = settings.clientId;
  $('#set-steditask').checked = store.get('stediTaskLink', false);
  $('#set-gtasks').checked = gtasksOn();
  // Gmail → StediSuite (Paul, 2026-12-11): the extension's own choice, kept where its background reads it.
  $('#set-gmail-field').hidden = !window.stediGmailChoice;
  window.stediGmailChoice?.get().then((on) => { $('#set-gmail').checked = on; });
  $('#set-error').textContent = '';
  $('#settings').showModal();
}

// Read and check the form; returns { error } or the new settings.
function readSettingsForm() {
  const rows = [...$('#set-columns').querySelectorAll('input')].map((i) => ({
    name: isOwnLabel(i.dataset.orig) ? i.value.trim() : i.value.replace(/\//g, '-').trim(),
    orig: i.dataset.orig,
  }));
  const [inbox, ...rest] = rows;
  const cols = rest.filter((r) => r.name);
  const names = [inbox.name || settings.inboxName, ...cols.map((r) => r.name)];
  if (names.length > 9) return { error: 'Nine columns at most.' };
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) return { error: 'Two columns have the same name.' };
  return {
    inboxName: names[0],
    cols,
    clientId: $('#set-client').value.trim(),
  };
}

async function renameLabel(oldName, newName) {
  if (columnSorts[oldName]) {
    columnSorts[newName] = columnSorts[oldName];
    delete columnSorts[oldName];
    store.set('sorts', columnSorts);
  }
  let id = state.labelIds[oldName];
  if (!id) {
    const { labels = [] } = await api('/labels');
    id = labels.find((l) => l.name === labelNameOf(oldName))?.id;
  }
  const own = isOwnLabel(oldName);
  if (id) await api(`/labels/${id}`, { method: 'PATCH', body: { name: own ? newName : LABEL_PREFIX + newName } });
  if (own) {
    delete settings.columnLabels[oldName];
    settings.columnLabels[newName] = newName;
    store.set('columnLabels', settings.columnLabels);
  }
  if (!id) return; // label was never created, so there is nothing to carry over
  delete state.labelIds[oldName];
  state.labelIds[newName] = id;
}

// Gmail's rules are its filters; they live in Gmail's own settings (opened for the signed-in account).
function openGmailRules() {
  // Default signed-in account. Tried: ?authuser=<email> lands on the Inbox (drops #settings/filters);
  // /mail/u/<email>/ gives Gmail's "Temporary Error (404)".
  window.open('https://mail.google.com/mail/#settings/filters', '_blank', 'noopener');
}

async function applySettings({ inboxName, cols, clientId }) {
  for (const c of cols) {
    if (!c.orig || c.orig === c.name) continue;
    try {
      await renameLabel(c.orig, c.name);
      renameTaskProject(c.orig, c.name);
      store.set('stediTaskRenames', [...store.get('stediTaskRenames', []), { from: c.orig, to: c.name }]);
    } catch (e) {
      if (!(e instanceof AuthError)) toast(`Could not rename “${c.orig}”: ${e.message}`);
      c.name = c.orig;
    }
  }
  const gone = settings.columns.filter((n) => !cols.some((c) => c.orig === n));
  settings.inboxName = inboxName;
  settings.columns = cols.map((c) => c.name);
  taskBaseColumns();
  store.set('inboxName', settings.inboxName);
  store.set('columns', settings.columns);
  if (clientId && clientId !== settings.clientId) {
    store.set('clientId', clientId);
    location.reload();
    return;
  }
  assign(columns());
  render();
  loadBoard();
  linkStediTask();
  for (const name of gone) await askRemoveTaskProject(name);
  await askColumnTaskProject(cols.filter((c) => !c.orig).map((c) => c.name));
}

// ---------- the StediTask window on this computer (Paul, 2026-11-08) ----------
// Turned on in Settings, for this account. Each column (not the Inbox) gets a project in StediTask, matched
// by name; renames follow. A project made in StediTask that Paul said yes to comes back here as "pending"
// and becomes a column. Off by default so other people's StediMail never knocks on their own computer.
const STEDITASK_URL = 'http://127.0.0.1:8093/api/mail/sync';
const STEDITASK_MS = 10 * 1000;   // 10 s so a change asked for by voice shows quickly (2026-11-20)

let stediTaskBusy = null;   // one sync at a time; a change made during one is sent straight after it
function linkStediTask() {
  if (stediTaskBusy) { stediTaskBusy.again = true; return; }
  stediTaskBusy = { again: false };
  syncStediTask().finally(() => { const again = stediTaskBusy.again; stediTaskBusy = null; if (again) linkStediTask(); });
}

async function syncStediTask() {
  if (!store.get('stediTaskLink', false) || !store.account || !state.token || !settings.columnsSaved) return;
  const renames = store.get('stediTaskRenames', []);
  const done = store.get('stediTaskOpsDone', []);
  try {
    const res = await fetch(STEDITASK_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: store.account, columns: settings.columns, renames, done, tasks: taskSnapshot() }),
    });
    const r = await res.json();
    if (!r.ok) throw new Error(r.message || res.status);
    store.set('stediTaskRenames', store.get('stediTaskRenames', []).slice(renames.length));
    store.set('stediTaskOpsDone', store.get('stediTaskOpsDone', []).filter((d) => !done.some((x) => x.id === d.id)));
    if (r.ops?.length) await applyTaskOps(r.ops);
    const have = [settings.inboxName, ...settings.columns].map((n) => n.toLowerCase());
    for (const name of r.pending || []) {
      if (have.includes(name.toLowerCase())) continue;
      addColumn(name.replace(/\//g, '-'));
      if (settings.columns.some((n) => n.toLowerCase() === name.replace(/\//g, '-').toLowerCase())) toast(`Added the “${name}” column from StediTask.`);
    }
    if (r.created?.length) toast(`New in StediTask: ${r.created.join(', ')}`);
  } catch {}   // the StediTask window isn't running here: try again next time
}

// The tasks as they are shown here, for the StediTask window's helper on this computer (Paul's assistant reads
// them so it sees what Paul sees). fresh = read from Google this session, not just the browser's copy.
function taskSnapshot() {
  const d = tasksData();
  const cols = (name) => d.projects.find((p) => p.name === name)?.columns || TASK_START_COLS;
  return {
    fresh: tasks.synced,
    projects: taskProjects().map((p) => ({ name: p.name, mail: !!p.mail, columns: cols(p.name) })),
    items: d.items.map(({ id, title, notes, due, dueTime, project, col }) => ({ id, title, notes, due, dueTime, project, col })),
  };
}

// Changes queued on this computer by Paul's assistant (Paul, 2026-11-20), done here like any task change so
// they show at once and can be undone: add_project, add_task, finish_task, move_task, edit_task. Each one's
// outcome goes back with the next sync, which is sent straight away.
async function applyTaskOps(ops) {
  if (!tasks.synced) {
    if (!tasksTokenReady()) return;   // not signed in to the tasks file yet: they wait for StediTask to open
    await pullTasks();
    if (!tasks.synced) return;
  }
  const out = [], seen = store.get('stediTaskOpsSeen', []);
  for (const op of ops) {
    if (seen.includes(op.id)) continue;   // done already; its outcome is still on its way back
    seen.push(op.id);
    try { out.push({ id: op.id, ok: true, said: applyTaskOp(op) }); }
    catch (e) { out.push({ id: op.id, ok: false, said: e.message }); }
  }
  store.set('stediTaskOpsSeen', seen.slice(-200));
  if (!out.length) return;
  store.set('stediTaskOpsDone', [...store.get('stediTaskOpsDone', []), ...out]);
  if (tasks.open) renderTasks(); else render();
  linkStediTask();
}

function applyTaskOp(op) {
  const d = tasksData();
  const named = (name) => {
    const want = String(name || '').trim().toLowerCase();
    if (!want || want === GENERAL.toLowerCase()) return GENERAL;
    const p = taskProjects().find((x) => x.name.toLowerCase() === want);
    if (!p) throw new Error(`There is no project called “${name}”.`);
    return p.name;
  };
  const task = () => {
    const t = findTask(op.task);
    if (!t) throw new Error('That task is gone.');
    return t;
  };
  const column = (project, col) => {
    const cols = taskProject(project).columns;
    if (!col) return cols[0];
    const c = cols.find((x) => x.toLowerCase() === String(col).trim().toLowerCase());
    if (!c) throw new Error(`“${project}” has no “${col}” column. Its columns: ${cols.join(', ')}.`);
    return c;
  };
  if (op.op === 'add_project') {
    const name = String(op.name || '').trim().replace(/\s+/g, ' ');
    if (!name) throw new Error('No project name.');
    if (name.toLowerCase() === GENERAL.toLowerCase() || taskProjects().some((p) => p.name.toLowerCase() === name.toLowerCase()))
      throw new Error(`There is already a project called “${name}”.`);
    taskProject(name).own = true;
    saveTasks(`Added the “${name}” project`);
    return `Added the “${name}” project.`;
  }
  if (op.op === 'add_task') {
    const project = named(op.project);
    const title = String(op.title || '').trim();
    if (!title) throw new Error('No task name.');
    insertTaskByDate({ id: crypto.randomUUID(), title, notes: op.notes || '', due: op.due || '', project,
      col: column(project, op.col), added: Date.now() });
    saveTasks(`Added “${title}”`);
    return `Added “${title}” to ${project}.`;
  }
  if (op.op === 'finish_task') {
    const t = task();
    const cols = taskProject(t.project).columns;
    t.col = cols[cols.length - 1];
    saveTasks(`Finished: ${t.title}`);
    return `Finished “${t.title}”.`;
  }
  if (op.op === 'move_task') {
    const t = task();
    t.col = column(t.project, op.col);
    saveTasks(`Moved “${t.title}”`);
    return `Moved “${t.title}” to ${t.col}.`;
  }
  if (op.op === 'edit_task') {
    const t = task();
    for (const k of ['title', 'notes', 'due']) if (typeof op[k] === 'string') t[k] = op[k].trim();
    saveTasks(`Edited “${t.title}”`);
    return `Changed “${t.title}”.`;
  }
  throw new Error(`Unknown change: ${op.op}`);
}

function disarmDelete() {
  if (!state.armedDelete) return;
  clearTimeout(state.armedDelete.timer);
  const card = document.querySelector(`.card[data-id="${state.armedDelete.id}"]`);
  card?.classList.remove('delete-armed');
  card?.querySelector('.delete-hint')?.remove();
  state.armedDelete = null;
}

// ---------- tasks (StediTask inside StediMail) ----------
// A task board next to the mail, opened with the checklist button, laid out like the StediTask window
// (Paul, 2026-11-08): a row of project buttons on top, one per mail column (not the Inbox) plus projects made
// here only, and below them the chosen project's own columns (To do / Doing / Finished to start; the last one
// is where finished tasks go). A project whose mail column is removed keeps its tasks. Saved as one file in the hidden app folder
// of the person's Google Drive (drive.appdata: StediMail can't see their other files), so it follows them to
// other computers; the browser keeps a copy for opening fast.
const TASKS_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const TASKS_FILE = 'steditask.json';
const TASKS_SAVE_MS = 800;
const TASK_DRAG = 'application/x-steditask';
// A new project starts with To do only, and a "Set up workflow columns" button, so people build the steps they
// want instead of deleting ours (Paul, 2026-11-12). Older task files are upgraded to the old three.
const TASK_START_COLS = ['To do'];
const TASK_OLD_COLS = ['To do', 'Doing', 'Finished'];
const TASK_COL_IDEAS = ['Doing', 'Waiting', 'In review', 'Finished'];
const tasksAuth = { token: null, exp: 0, pending: null };
const tasks = {
  open: false,
  data: null,         // { projects: [{ name, columns, own, sorts, collapsed }], hidden: [mail columns with no project], items: [{ id, title, notes, due, project, col, added }] }
  saveTimer: null,
  synced: false,       // read from Google this session
  changingColumns: false,   // a task step is adding or removing a mail column (part of that step)
};

// Undo / redo in StediTask (Paul, 2026-11-08): every task change is a step that keeps the tasks before and
// after it, and the mail columns too when the step made or removed one. Undo goes back a step, redo forward;
// a new change clears the redo steps. Kept while StediMail is open.
const taskHistory = { undo: [], redo: [], base: null };
const TASK_HISTORY_MAX = 50;
const sameCols = (a, b) => JSON.stringify(a.columns) === JSON.stringify(b.columns);

function taskSnap() {
  return { data: JSON.stringify(tasksData()), columns: [...settings.columns], labels: { ...settings.columnLabels } };
}

// The mail columns changed outside StediTask: not a task step.
function taskBaseColumns() {
  if (!taskHistory.base) return;
  taskHistory.base.columns = [...settings.columns];
  taskHistory.base.labels = { ...settings.columnLabels };
}

function recordTask(what) {
  const before = taskHistory.base, after = taskSnap();
  taskHistory.base = after;
  if (!before || (before.data === after.data && sameCols(before, after))) return;
  taskHistory.undo.push({ what, before, after, cols: !sameCols(before, after), at: Date.now() });
  taskHistory.undo.splice(0, Math.max(0, taskHistory.undo.length - TASK_HISTORY_MAX));
  taskHistory.redo = [];
  renderUndo();
}

function applyTaskSnap(snap, cols) {
  tasks.data = upgradeTasks(JSON.parse(snap.data));
  if (cols) {
    settings.columnLabels = { ...snap.labels };
    tasks.changingColumns = true;
    saveColumnList([...snap.columns]);
    tasks.changingColumns = false;
  }
  saveTasks(null);
  if (tasks.open) renderTasks(); else render();   // tasks show in the mail columns too
}

function taskUndo() {
  const step = taskHistory.undo.pop();
  if (!step) { toast('Nothing to undo.'); return; }
  applyTaskSnap(step.before, step.cols);
  step.undoneAt = Date.now();
  taskHistory.redo.push(step);
  renderUndo();
  toast(`Undone: ${step.what}`);
}

function taskRedo() {
  const step = taskHistory.redo.pop();
  if (!step) return;
  applyTaskSnap(step.after, step.cols);
  taskHistory.undo.push(step);
  renderUndo();
  toast(`Redone: ${step.what}`);
}

// A task change's message: its Undo is the same as the Undo button.
function taskToast(msg) { toast(msg, { label: 'Undo', run: taskUndo, stack: false }); }

function tasksData() {
  if (!tasks.data) tasks.data = store.get('tasks', null) || { projects: [], items: [] };
  upgradeTasks(tasks.data);
  if (!taskHistory.base) taskHistory.base = { data: JSON.stringify(tasks.data), columns: [...settings.columns], labels: { ...settings.columnLabels } };
  return tasks.data;
}

// Before 2026-11-08 each project was a single column (its name in t.col) with a done flag.
function upgradeTasks(d) {
  if (!d.projects) {
    d.projects = (d.columns || []).map((name) => ({ name, columns: [...TASK_OLD_COLS], own: true }));
    for (const t of d.items) {
      if (t.project) continue;
      t.project = t.col;
      t.col = t.done ? TASK_OLD_COLS[2] : TASK_OLD_COLS[0];
      delete t.done;
      delete t.doneAt;
    }
  }
  delete d.columns;
  return d;
}

// StediTask's Drive folder (Paul, 2026-11-08: no Google window every time the tasks open). Once it's been
// allowed, Google adds it to the Gmail sign-in, which lasts across reloads and renews quietly, so that is
// used. Only the first time does a Google window ask; its sign-in then also becomes the Gmail one.
function tasksSignIn() {
  if (state.token && Date.now() < state.tokenExp && (state.tokenScopes || '').split(' ').includes(TASKS_SCOPE)) {
    tasksAuth.token = state.token;
    tasksAuth.exp = state.tokenExp;
    return Promise.resolve(state.token);
  }
  if (tasksAuth.token && Date.now() < tasksAuth.exp) return Promise.resolve(tasksAuth.token);
  if (tasksAuth.pending) return tasksAuth.pending;
  // "Save to Google" sets ask: a quiet request can't show Google's window, so when Google wants a click
  // (interaction_required) only a request that's allowed to show it can get through.
  const ask = tasksAuth.ask;
  tasksAuth.ask = false;
  tasksAuth.pending = new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: settings.clientId,
      scope: SCOPE + ' ' + TASKS_SCOPE,
      include_granted_scopes: true,
      callback: (resp) => {
        if (resp.error || !google.accounts.oauth2.hasGrantedAllScopes(resp, TASKS_SCOPE)) {
          reject(new Error('Google Drive permission wasn\'t given'));
          return;
        }
        setToken(resp.access_token, resp.expires_in, resp.scope);
        tasksAuth.token = resp.access_token;
        tasksAuth.exp = state.tokenExp;
        resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(err.type === 'popup_closed'
        ? 'The Google window was closed' : 'Google Drive sign-in failed: ' + err.type)),
    }).requestAccessToken(ask ? { login_hint: state.me } : { login_hint: state.me, prompt: '' });
  }).finally(() => { tasksAuth.pending = null; });
  return tasksAuth.pending;
}

// Is StediTask's Drive folder usable without asking (so saving never pops up a Google window by itself)?
const tasksTokenReady = () => (state.token && Date.now() < state.tokenExp && (state.tokenScopes || '').split(' ').includes(TASKS_SCOPE))
  || (tasksAuth.token && Date.now() < tasksAuth.exp);

async function tasksFetch(url, opts = {}) {
  const token = await tasksSignIn();
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + token } });
  if (!res.ok) throw await driveError(res);
  return res;
}

async function tasksFileId() {
  const id = store.get('tasksFileId', null);
  if (id) return id;
  const q = encodeURIComponent(`name='${TASKS_FILE}'`);
  const { files = [] } = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`)).json();
  if (files[0]) store.set('tasksFileId', files[0].id);
  return files[0]?.id || null;
}

// Changes made here and not yet saved to Google win; otherwise Google's copy (maybe from another computer) wins.
async function pullTasks() {
  try {
    const id = await tasksFileId();
    if (!id) {
      if (tasksData().items.length || tasksData().projects.length) await pushTasks();
    } else if (store.get('tasksDirty', false)) {
      // Changes made here before Google's copy was read are added to it, never put in its place: after a
      // reinstall the copy here starts empty, and one task added then replaced everything in Drive
      // (Paul, 2026-12-07). A task deleted here meanwhile may come back; nothing is lost.
      const remote = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).json();
      tasks.data = mergeTasks(remote, tasksData());
      Object.assign(taskHistory, { undo: [], redo: [], base: null });
      tasksData();
      renderUndo();
      store.set('tasks', tasks.data);
      await pushTasks();
    } else {
      const remote = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).json();
      tasks.data = upgradeTasks({ projects: remote.projects, hidden: remote.hidden || [], columns: remote.columns || [], items: remote.items || [] });
      Object.assign(taskHistory, { undo: [], redo: [], base: null });
      tasksData();
      renderUndo();
      store.set('tasks', tasks.data);
    }
    tasks.synced = true;
    $('#tasks-note').hidden = true;
    if (tasks.open && !$('#tasks').contains(document.activeElement)) renderTasks();
  } catch (e) {
    if (/not found/i.test(e.message) && store.get('tasksFileId', null)) { store.set('tasksFileId', null); return pullTasks(); }
    tasksOffline(e.message);
  }
}

async function pushTasks() {
  clearTimeout(tasks.saveTimer);
  const body = JSON.stringify(tasksData());
  let id = await tasksFileId();
  if (id) {
    await tasksFetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
  } else {
    const form = new FormData();
    form.append('meta', new Blob([JSON.stringify({ name: TASKS_FILE, parents: ['appDataFolder'] })], { type: 'application/json' }));
    form.append('file', new Blob([body], { type: 'application/json' }));
    id = (await (await tasksFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', body: form })).json()).id;
    store.set('tasksFileId', id);
  }
  if (JSON.stringify(tasksData()) === body) store.set('tasksDirty', false);
}

// Google's copy with the changes made here added: projects and tasks only here are added, a task in both
// takes the version made here, and a project's columns are Google's plus any new ones made here.
function mergeTasks(remote, local) {
  const r = upgradeTasks({ projects: remote.projects || [], hidden: remote.hidden || [], columns: remote.columns || [], items: remote.items || [] });
  for (const lp of local.projects || []) {
    const rp = r.projects.find((p) => p.name === lp.name);
    if (!rp) r.projects.push(lp);
    else for (const c of lp.columns || []) if (!rp.columns.includes(c)) rp.columns.push(c);
  }
  const byId = new Map(r.items.map((t) => [t.id, t]));
  for (const t of local.items || []) byId.set(t.id, t);
  r.items = [...byId.values()];
  r.hidden = [...new Set([...(r.hidden || []), ...(local.hidden || [])])];
  return r;
}

// Settings > "Restore an earlier copy" (Paul, 2026-12-07): Drive keeps earlier versions of the task file
// (about 30 days). Offers the two latest that differ from what's here now, so a version from before a
// mistake is in reach even after a few more changes. Restoring saves it as the newest version, so the one
// it replaces stays in Drive's list too.
async function restoreTasksCopy() {
  // Asked first, every time (Paul, 2026-12-07): StediSuite uses your email only with your permission.
  const ok = await askConfirm('To find the earlier copies of your tasks, StediTask uses your email address ' +
    `(${state.me || 'your Google account'}) to look in your Google Drive. Do you give it permission to do that?`,
    'Give permission', { cancelLabel: 'Cancel', danger: false });
  if (!ok) return;
  toast('Looking for earlier copies of your tasks…');
  let found = [];
  try {
    const id = await tasksFileId();
    if (!id) { toast('There are no saved copies of your tasks in Google Drive yet.'); return; }
    const { revisions = [] } = await (await tasksFetch(
      `https://www.googleapis.com/drive/v3/files/${id}/revisions?pageSize=200&fields=revisions(id,modifiedTime)`)).json();
    const now = JSON.stringify(tasksData());
    const seen = new Set([now]);
    for (const rev of revisions.slice(0, -1).reverse().slice(0, 40)) {
      const text = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files/${id}/revisions/${rev.id}?alt=media`)).text();
      let data;
      try { data = upgradeTasks(JSON.parse(text)); } catch { continue; }
      const key = JSON.stringify(data);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ when: new Date(rev.modifiedTime), data });
      if (found.length === 2) break;
    }
  } catch (e) {
    toast('Couldn\u2019t read the earlier copies: ' + e.message);
    return;
  }
  if (!found.length) { toast('Google Drive has no earlier copy that differs from your tasks now.'); return; }
  const count = (d) => `${d.items.length} task${d.items.length === 1 ? '' : 's'}, ${d.projects.length} project${d.projects.length === 1 ? '' : 's'}`;
  const dlg = el('dialog', { class: 'pick-labels', 'aria-label': 'Restore an earlier copy of your tasks' });
  const shut = () => { dlg.close(); dlg.remove(); };
  const rows = found.map(({ when, data }) => {
    const b = el('button', { type: 'button', class: 'primary' }, 'Restore');
    b.addEventListener('click', async () => {
      shut();
      tasks.data = data;
      Object.assign(taskHistory, { undo: [], redo: [], base: null });
      tasksData();
      renderUndo();
      store.set('tasks', tasks.data);
      store.set('tasksDirty', true);
      try {
        await pushTasks();
        tasks.synced = true;
        toast(`Restored your tasks from ${when.toLocaleString()}.`);
      } catch (e) { tasksOffline(e.message); }
      if (tasks.open) renderTasks(true);
    });
    return el('div', { class: 'pick-row' }, [el('span', {}, `${when.toLocaleString()}: ${count(data)}`), b]);
  });
  const cancel = el('button', { type: 'button' }, 'Cancel');
  cancel.addEventListener('click', shut);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); shut(); });
  dlg.append(el('h2', {}, 'Restore an earlier copy of your tasks'),
    el('p', {}, `Your tasks now: ${count(tasksData())}. Pick the copy to go back to. It replaces your tasks now; the copy now stays in Google Drive's list, so you can come back to it here.`),
    el('div', { class: 'pick-list' }, rows), el('div', { class: 'pick-buttons' }, [cancel]));
  document.body.append(dlg);
  dlg.showModal();
}

function tasksOffline(why) {
  const note = $('#tasks-note');
  note.replaceChildren(el('span', {}, `Tasks are saved on this computer only (${why}).`));
  const b = el('button', { type: 'button' }, 'Save to Google');
  b.addEventListener('click', () => { tasksAuth.token = null; tasksAuth.ask = true; pullTasks(); });
  note.append(b);
  note.hidden = false;
}

// Called from clicks, so a Google window for the permission isn't blocked; the upload waits a moment so
// quick changes go up together.
function saveTasks(what = 'change') {
  if (what === null) taskHistory.base = taskSnap(); else { recordTask(what); gtasksSoon(); }
  store.set('tasks', tasksData());
  store.set('tasksDirty', true);
  if (!tasks.synced) return;   // pullTasks() sends it once connected
  const ready = tasksTokenReady() ? Promise.resolve() : tasksSignIn();
  ready.then(() => {
    clearTimeout(tasks.saveTimer);
    tasks.saveTimer = setTimeout(() => pushTasks().catch((e) => tasksOffline(e.message)), TASKS_SAVE_MS);
  }, (e) => tasksOffline(e.message));
}

function openTasks() {
  tasks.open = true;
  document.body.classList.add('tasks-on');
  $('#btn-tasks').setAttribute('aria-pressed', 'true');
  $('#btn-tasks').title = 'Go to StediMail';
  $('#btn-tasks').setAttribute('aria-label', 'Go to StediMail');
  if (!$('#reader').hidden) closeReader();
  renderTasks();
  renderUndo();
  if (!tasks.synced) pullTasks();
  syncGoogleTasks();
  offerGoogleTasks();
}

// The first time StediTask opens, asked once (Paul, 2026-11-19): link to Google Tasks? Off by default (it needs
// Google's Tasks permission and puts lists in Google Tasks); the same switch stays in Settings either way.
async function offerGoogleTasks() {
  if (store.get('gtasksAsked', false) || gtasksOn()) return;
  store.set('gtasksAsked', true);
  const choice = await askChoice('Link StediTask to Google Tasks, so your tasks show in Google Tasks on your phone too?',
    [['no', 'Not now'], ['yes', 'Link to Google Tasks', 'primary']]);
  if (choice !== 'yes') { toast('You can link them any time in Settings'); return; }
  store.set('gtasksLink', true);
  gtasksSignIn().then(() => { toast('Linking StediTask to Google Tasks\u2026'); syncGoogleTasks(); },
    (e) => { store.set('gtasksLink', false); toast('Google Tasks not linked: ' + e.message); });
}

function closeTasks() {
  tasks.open = false;
  document.body.classList.remove('tasks-on');
  $('#btn-tasks').setAttribute('aria-pressed', 'false');
  $('#btn-tasks').title = 'Go to StediTask';
  $('#btn-tasks').setAttribute('aria-label', 'Go to StediTask');
  renderUndo();
  render();
}

function findTask(id) { return tasksData().items.find((t) => t.id === id); }

// A mail column renamed in Settings: its project and tasks follow.
function renameTaskProject(from, to) {
  const d = tasksData();
  let changed = false;
  for (const t of d.items) if (t.project === from) { t.project = to; changed = true; }
  const p = d.projects.find((x) => x.name === from);
  if (p && !d.projects.some((x) => x.name === to)) { p.name = to; changed = true; }
  if (d.hidden?.includes(from)) { d.hidden = d.hidden.map((x) => (x === from ? to : x)); changed = true; }
  if (store.get('taskProject', '') === from) store.set('taskProject', to);
  if (changed) saveTasks(null);
}

// One project per mail column (not the Inbox), then the ones made here only, then any that lost their mail
// column but still have tasks.
// "All projects" and "General" came back from the StediTask window (Paul, 2026-11-08): All shows every project's
// tasks together; General is a standing project for tasks that belong to no mail column.
const ALL_PROJECTS = '*all*';
const GENERAL = 'General';

function taskProjects() {
  const d = tasksData();
  const mail = settings.columns.filter((name) => !(d.hidden || []).includes(name) && name !== GENERAL);
  const list = [{ name: GENERAL, general: true }, ...mail.map((name) => ({ name, mail: true }))];
  const has = (name) => list.some((x) => x.name === name);
  for (const p of d.projects) if (!has(p.name) && (p.own || d.items.some((t) => t.project === p.name))) list.push({ name: p.name });
  for (const t of d.items) if (!has(t.project)) list.push({ name: t.project });
  return list;
}

// A project's own columns; made with the starting ones the first time it's needed.
function taskProject(name) {
  const d = tasksData();
  let p = d.projects.find((x) => x.name === name);
  if (!p) { p = { name, columns: [...TASK_START_COLS] }; d.projects.push(p); }
  if (!p.columns.length) p.columns.push(...TASK_START_COLS);
  return p;
}

function currentTaskProject(list = taskProjects()) {
  const want = store.get('taskProject', ALL_PROJECTS);
  return list.find((p) => p.name === want)?.name || ALL_PROJECTS;
}

function projectColor(name, list = taskProjects()) {
  if (name === GENERAL) return '#808a96';
  const i = list.filter((p) => !p.general).findIndex((p) => p.name === name);
  return TAB_COLORS[Math.max(i, 0) % TAB_COLORS.length];
}

// The last column is where finished tasks go; with only To do, nothing is finished yet.
function isFinishedTask(t) {
  const cols = taskProject(t.project).columns;
  return cols.length > 1 && t.col === cols[cols.length - 1];
}

// Search inside StediTask (Paul, 2026-11-08): the box in the top bar shows only the tasks whose name, outline,
// people or project match, in the board and the Timeline.
function taskMatches(t) {
  const q = ($('#task-search')?.value || '').trim().toLowerCase();
  if (!q) return true;
  return [t.title, t.notes, t.project, ...(t.people || []).flatMap((p) => [p.name, p.addr])].some((x) => (x || '').toLowerCase().includes(q));
}

// While a card is dragged on one project's board, the other cards slide apart to open a gap where it will land
// (Paul, 2026-11-09). The card itself is folded away; the gap shows where it is going.
const taskDrag = { id: null, card: null, ph: el('div', { class: 'task-ph', 'aria-hidden': 'true' }) };
function slideCards(scopes, change, sel = '.task-card') {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cards = scopes.flatMap((s) => (s ? [...s.querySelectorAll(sel)] : []));
  const was = new Map(cards.map((c) => [c, c.getBoundingClientRect().top]));
  change();
  if (reduce) return;
  for (const c of cards) {
    const dy = was.get(c) - c.getBoundingClientRect().top;
    if (Math.abs(dy) > 1) c.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
  }
}
function placeTaskGap(cardsBox, y) {
  const ph = taskDrag.ph;
  const next = [...cardsBox.querySelectorAll('.task-card')].find((c) => c !== taskDrag.card
    && y < c.getBoundingClientRect().top + c.offsetHeight / 2);
  let now = ph.nextElementSibling;
  if (now === taskDrag.card) now = now.nextElementSibling;
  if (ph.parentElement === cardsBox && now === (next || null)) return;   // already there
  const from = ph.parentElement;
  slideCards([from, from === cardsBox ? null : cardsBox], () => cardsBox.insertBefore(ph, next || null));
}
function endTaskDrag() {
  if (!taskDrag.card) return;
  const card = taskDrag.card, from = taskDrag.ph.parentElement;
  taskDrag.card = taskDrag.id = null;
  if (from && card.isConnected) slideCards([from, card.parentElement], () => { taskDrag.ph.remove(); card.style.display = ''; });
  else { taskDrag.ph.remove(); card.style.display = ''; }
}

// Movement on the task board (Paul, 2026-11-09): after each redraw, cards and columns glide from where they were
// to where they are now; new cards fade in. A card that changes column flies above the board so the column's
// scroll box doesn't clip it.
function taskBoardSnapshot(box, key) {
  const cards = new Map(), cols = new Map();
  for (const c of box.querySelectorAll('.task-cols .task-card[data-task]')) {
    const at = c === taskDrag.card && taskDrag.ph.isConnected ? taskDrag.ph : c;   // a dragged card lands from its gap
    cards.set(c.dataset.task, { r: at.getBoundingClientRect(), col: at.closest('.column')?.dataset.col });
  }
  for (const c of box.querySelectorAll('.task-cols .column[data-col]')) cols.set(c.dataset.col, c.getBoundingClientRect());
  return { key, cards, cols };
}
function animateTaskBoard(box, before) {
  if (!before || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const T = { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' };
  for (const c of box.querySelectorAll('.task-cols .column[data-col]')) {
    const was = before.cols.get(c.dataset.col);
    if (!was) continue;
    const r = c.getBoundingClientRect(), dx = was.left - r.left;
    if (Math.abs(dx) > 1) c.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], T);
  }
  for (const c of box.querySelectorAll('.task-cols .task-card[data-task]')) {
    const was = before.cards.get(c.dataset.task);
    const r = c.getBoundingClientRect();
    if (!was) {
      if (before.cards.size) c.animate([{ opacity: 0, transform: 'scale(.92)' }, { opacity: 1, transform: 'none' }], T);
      continue;
    }
    const dx = was.r.left - r.left, dy = was.r.top - r.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    if (was.col === c.closest('.column')?.dataset.col) {
      c.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], T);
      continue;
    }
    // changed column: a copy flies over the board, the real card shows when it lands
    const ghost = c.cloneNode(true);
    Object.assign(ghost.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
      margin: 0, zIndex: 50, pointerEvents: 'none', boxSizing: 'border-box' });
    ghost.removeAttribute('tabindex');
    ghost.setAttribute('aria-hidden', 'true');
    document.body.append(ghost);
    c.style.visibility = 'hidden';
    ghost.animate([{ transform: `translate(${dx}px, ${dy}px)`, boxShadow: '0 10px 28px rgba(0,0,0,.35)' },
      { transform: 'none', boxShadow: '0 10px 28px rgba(0,0,0,0)' }], { ...T, duration: 340 })
      .finished.catch(() => {}).finally(() => { ghost.remove(); c.style.visibility = ''; });
  }
}

function renderTasks(force = false) {
  // Not while a task is being dragged: a redraw (the regular mail and task check) took the gap and the drop away
  // (Paul, 2026-11-09). It redraws when the drag ends.
  if (!force && taskDrag.live) { tasks.redrawLater = true; return; }
  const box = $('#tasks');
  const animKey = store.get('taskView', 'board') + '|' + store.get('taskProject', '');
  const before = box.querySelector('.task-cols') ? taskBoardSnapshot(box, animKey) : null;
  const scrolls = [...box.querySelectorAll('.cards')].map((c) => c.scrollTop);
  const ganttScroll = box.querySelector('.gantt')?.scrollLeft;
  const list = taskProjects();
  const cur = currentTaskProject(list);
  const view = store.get('taskView', 'board');
  for (const b of document.querySelectorAll('#task-views button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  const tabs = el('div', { class: 'task-tabs', role: 'group', 'aria-label': 'Projects' },
    [allProjectsTab(cur === ALL_PROJECTS), ...list.flatMap((p) => projectTab(p, list, p.name === cur)), renderAddProject()]);
  let body;
  if (view === 'timeline') body = renderTimeline(cur === ALL_PROJECTS ? list : list.filter((p) => p.name === cur), list);
  else if (cur === ALL_PROJECTS) body = el('div', { class: 'task-cols' }, renderAllColumns(list));
  else body = el('div', { class: 'task-cols' },
    [...taskProject(cur).columns.map((c, i, all) => renderTaskColumn(cur, c, all.length > 1 && i === all.length - 1)), renderAddTaskColumn(cur)]);
  box.replaceChildren(tabs, body);
  box.querySelectorAll('.cards').forEach((c, i) => { c.scrollTop = scrolls[i] || 0; });
  const gantt = box.querySelector('.gantt');
  if (gantt) { ganttDayNames(gantt); gantt.scrollLeft = ganttScroll ?? Math.max(0, Number(gantt.dataset.today) - 320); }
  // only when the same board is redrawn; switching project or view just shows the new one
  if (before?.key === store.get('taskView', 'board') + '|' + store.get('taskProject', '')) animateTaskBoard(box, before);
}

function setTaskView(view) {
  store.set('taskView', view);
  renderTasks();
}

function allProjectsTab(on) {
  const d = tasksData();
  const open = d.items.filter((t) => !isFinishedTask(t)).length;
  const tab = el('button', { type: 'button', class: 'task-tab all', 'aria-pressed': String(on), title: 'Every project together' },
    ['All projects', el('span', { class: 'count' }, String(open))]);
  tab.addEventListener('click', () => { store.set('taskProject', ALL_PROJECTS); renderTasks(); });
  return tab;
}

// All projects: the columns of every project side by side by name (each project's last, "finished", column at
// the end), each card saying which project it's in. A card moves only to a column its own project has.
function renderAllColumns(list) {
  const middle = [], lasts = [];
  for (const p of list) {
    const cols = taskProject(p.name).columns;
    // a project with one column has no finished column (as isFinishedTask): its To do stays at the front (2026-11-16)
    cols.forEach((c, i) => { const into = cols.length > 1 && i === cols.length - 1 ? lasts : middle; if (!into.includes(c)) into.push(c); });
  }
  const order = [...middle.filter((c) => !lasts.includes(c)), ...lasts];
  const names = list.map((p) => p.name);
  const items = tasksData().items.filter((t) => names.includes(t.project) && taskMatches(t));
  const sorts = store.get('allTaskSorts', {});   // sort per column on All projects (Paul, 2026-11-09)
  return order.map((col) => {
    const sort = TASK_SORTS.find((x) => x.key === sorts[col]) || TASK_SORTS[0];
    let here = items.filter((t) => t.col === col);
    if (sort.cmp) here = [...here].sort(sort.cmp);
    const sortBtn = iconButton(`Sort: ${sort.label}`, 'sort', (b) => openMenu(b, [
      { heading: 'Sort' },
      ...TASK_SORTS.map((x) => ({ label: x.label, checked: x.key === sort.key, run: () => { store.set('allTaskSorts', { ...store.get('allTaskSorts', {}), [col]: x.key }); renderTasks(); } })),
    ]));
    if (sort.key !== 'mine') sortBtn.classList.add('on');
    sortBtn.classList.add('boxed', 'steady-aim-left');
    // green + back in the To do header (Paul, 2026-11-09)
    const plus = col === order[0] ? addTaskButton('Add a task', () => openTaskDialog({ project: GENERAL, col }), 'plus') : null;
    const cards = el('div', { class: 'cards' }, here.map((t) => renderTask(t, isFinishedTask(t), projectColor(t.project, list))));
    const node = el('section', { class: 'column task-col all-col', 'data-col': col }, [
      el('h2', {}, [...(lasts.includes(col) ? finishedTools(here.filter(isFinishedTask)) : []), el('span', { class: 'colname', title: col }, col), el('span', { class: 'count' }, String(here.length)), plus, sortBtn]),
      cards,
    ]);
    node.append(...resizeHandles(node));
    node.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes(TASK_DRAG)) return;
      e.preventDefault();
      node.classList.add('drop');
      if (taskDrag.card && !sort.cmp) placeTaskGap(cards, e.clientY);   // drop it between tasks, not only at the end (Paul, 2026-11-09)
    });
    node.addEventListener('dragleave', (e) => { if (!node.contains(e.relatedTarget)) node.classList.remove('drop'); });
    node.addEventListener('drop', (e) => {
      const id = e.dataTransfer.getData(TASK_DRAG);
      if (!id) return;
      e.preventDefault();
      node.classList.remove('drop');
      const t = findTask(id);
      if (!taskProject(t.project).columns.includes(col)) { toast(`“${t.project}” has no “${col}” column.`); return; }
      const ph = taskDrag.ph;
      if (taskDrag.card && !sort.cmp && ph.parentElement === cards) {   // lands in the gap
        const sib = (dir) => { let n = ph[dir]; while (n && (n === taskDrag.card || !n.dataset?.task)) n = n[dir]; return n; };
        const next = sib('nextElementSibling'), prev = sib('previousElementSibling');
        moveTask(id, col, (next || prev)?.dataset.task, !!next);
        return;
      }
      if (t.col !== col) moveTask(id, col);
    });
    return node;
  });
}

// Timeline, like the StediTask window's: weeks across the top, a line for today, a bar per task from its start
// (or the day it was added) to its due date, grouped by project. Click a task to edit it.
// The week columns resize like the mail columns (Paul, 2026-11-16): drag a week line in the header and every
// week gets that width; double-click one for the usual width. Positions are in days times --gw (one day's
// width), so a drag only changes that one number and nothing is redrawn.
const GANTT_DAY_W = 30, GANTT_DAY_MIN = 15, GANTT_DAY_MAX = 60;
const ganttDayW = () => Math.min(GANTT_DAY_MAX, Math.max(GANTT_DAY_MIN, Number(store.get('ganttDayW', GANTT_DAY_W)) || GANTT_DAY_W));
function ganttResizeHandle(i) {
  const h = el('div', { class: 'gweek-resize', style: `left:calc(${i} * var(--gw))`, title: 'Drag to resize all weeks · double-click for the usual width' });
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    const gantt = h.closest('.gantt');
    const startX = e.clientX, startW = ganttDayW();
    let w = startW;
    h.setPointerCapture(e.pointerId);
    document.body.classList.add('col-resizing');
    const move = (ev) => {
      w = Math.round(Math.min(GANTT_DAY_MAX, Math.max(GANTT_DAY_MIN, (i * startW + ev.clientX - startX) / i)) * 10) / 10;
      gantt.style.setProperty('--gw', w + 'px');
      ganttDayNames(gantt);
    };
    let ended = false;
    const up = () => {
      if (ended) return;
      ended = true;
      h.removeEventListener('pointermove', move);
      document.body.classList.remove('col-resizing');
      store.set('ganttDayW', w);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up, { once: true });
    h.addEventListener('lostpointercapture', up, { once: true });   // also when the Timeline is redrawn mid-drag
  });
  h.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    store.set('ganttDayW', GANTT_DAY_W);
    const gantt = h.closest('.gantt');
    gantt?.style.setProperty('--gw', GANTT_DAY_W + 'px');
    if (gantt) ganttDayNames(gantt);
  });
  return h;
}
// Hovering a task's bar shows its start date, today and its end (due) date (Paul, 2026-11-16).
let ganttTipNode = null;
function ganttTip(bar, t, startIso, todayIso, late) {
  const row = (name, value, cls = '') => el('div', { class: 'gtip-row ' + cls }, [el('span', { class: 'gtip-name' }, name), el('span', {}, value)]);
  const show = (e) => {
    if (!ganttTipNode) { ganttTipNode = el('div', { class: 'gantt-tip', role: 'tooltip' }); document.body.append(ganttTipNode); }
    ganttTipNode.replaceChildren(
      el('div', { class: 'gtip-title' }, t.title),
      row('Start', dueText(startIso)),
      row('Today', dueText(todayIso), 'gtip-today'),
      row('End', t.due ? dueText(t.due) : 'No due date', late ? 'gtip-late' : ''));
    ganttTipNode.hidden = false;
    place(e);
  };
  const place = (e) => {
    if (!ganttTipNode || ganttTipNode.hidden) return;
    const w = ganttTipNode.offsetWidth, h = ganttTipNode.offsetHeight;
    let x = e.clientX + 14, y = e.clientY + 18;
    if (x + w > innerWidth - 8) x = e.clientX - w - 14;
    if (y + h > innerHeight - 8) y = e.clientY - h - 12;
    ganttTipNode.style.left = Math.max(8, x) + 'px';
    ganttTipNode.style.top = Math.max(8, y) + 'px';
  };
  bar.addEventListener('pointerenter', show);
  bar.addEventListener('pointermove', place);
  bar.addEventListener('pointerleave', () => { if (ganttTipNode) ganttTipNode.hidden = true; });
  bar.addEventListener('click', () => { if (ganttTipNode) ganttTipNode.hidden = true; });
}

// The days show when a week is more than twice as wide as its date (the widest one) (Paul, 2026-11-16).
function ganttDayNames(gantt) {
  const dates = [...gantt.querySelectorAll('.ghead .gweek')];
  if (!dates.length) return;
  const range = document.createRange();
  const widest = Math.max(...dates.map((d) => { range.selectNodeContents(d); return range.getBoundingClientRect().width; }));
  const week = 7 * parseFloat(getComputedStyle(gantt).getPropertyValue('--gw'));
  gantt.classList.toggle('show-days', widest > 0 && week > 2 * widest);
}

function renderTimeline(projects, list) {
  const DAY = 864e5, W = ganttDayW();
  const px = (n) => `calc(${n} * var(--gw))`;   // n days
  const iso = (ms) => new Date(ms).toLocaleDateString('en-CA');
  const at = (s) => new Date(s + 'T00:00').getTime();
  const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };   // calendar days, so a clock change doesn't shift them
  const todayIso = iso(Date.now()), today = at(todayIso);
  const startOf = (t) => t.start || (t.added ? iso(t.added) : '') || t.due || todayIso;
  const endOf = (t) => (t.due && t.due >= startOf(t) ? t.due : startOf(t));
  const names = projects.map((p) => p.name);
  const items = tasksData().items.filter((t) => names.includes(t.project) && taskMatches(t) && !isFinishedTask(t));   // no finished tasks (Paul, 2026-11-09)
  const first = Math.min(addDays(today, -7), ...items.map((t) => at(startOf(t))));
  const start = addDays(first, -((new Date(first).getDay() + 6) % 7));   // a Monday
  const last = Math.max(addDays(today, 56), ...items.map((t) => at(endOf(t))));
  const days = Math.ceil((Math.round((last - start) / DAY) + 7) / 7) * 7, width = px(days);   // whole weeks, so the last date isn't cut off
  const dayOf = (s) => Math.round((at(s) - start) / DAY);
  const x = (s) => dayOf(s) * W;
  const weeks = [];
  for (let i = 0; i < days; i += 7) weeks.push(i);
  const grid = () => weeks.map((i) => el('div', { class: 'gday', style: `left:${px(i)}` }));
  const track = (kids) => el('div', { class: 'gtrack', style: `width:${width}` }, [...grid(), el('div', { class: 'gtoday', style: `left:${px(dayOf(todayIso))}`, title: 'Today' }), ...kids]);
  const rows = [el('div', { class: 'grow ghead' }, [el('div', { class: 'glabel' }, 'Pending'),
    el('div', { class: 'gtrack', style: `width:${width}` }, [...grid(), ...weeks.map((i) => el('div', { class: 'gweek', style: `left:${px(i)}` },
      new Date(addDays(start, i)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))),
    // a tick and a short day name for every day, shown once the weeks are wide enough (Paul, 2026-11-16)
    ...Array.from({ length: days }, (_, n) => el('div', { class: 'gdayname', style: `left:${px(n)}` },
      new Date(addDays(start, n)).toLocaleDateString(undefined, { weekday: 'short' }))),
    ...weeks.filter((i) => i > 0).map(ganttResizeHandle), ganttResizeHandle(days)])])];
  let rowN = 0;   // alternate across the whole list, first row grey (Paul, 2026-11-09)
  for (const p of projects) {
    const tasksIn = items.filter((t) => t.project === p.name).sort((a, b) => startOf(a).localeCompare(startOf(b)));
    if (!tasksIn.length) continue;
    const pc = projectColor(p.name, list);
    for (const [i, t] of tasksIn.entries()) {
      const a = dayOf(startOf(t)), b = dayOf(endOf(t)) + 1;
      const done = isFinishedTask(t), late = !done && t.due && t.due < todayIso;
      const label = `${t.title}: ${dueText(startOf(t))}${t.due ? ' to ' + dueText(t.due) : ', no due date'}${late ? ', late' : ''}${done ? ', finished' : ''}`;
      const name = el('button', { type: 'button', class: 'gname' }, t.title);
      const bar = el('button', { type: 'button', class: 'gbar' + (done ? ' done' : '') + (late ? ' late' : '') + (t.due ? '' : ' nodue'),
        style: `left:${px(a)};width:${px(Math.max(b - a, 1))}`, 'aria-label': label });
      for (const n of [name, bar]) n.addEventListener('click', () => editTask(t.id));
      ganttTip(bar, t, startOf(t), todayIso, late);
      rows.push(el('div', { class: 'grow' + (rowN++ % 2 ? '' : ' galt'), style: `--pc:${pc}` }, [el('div', { class: 'glabel' }, name), track([bar])]));
    }
  }
  if (rows.length === 1) rows.push(el('p', { class: 'hint task-empty' }, 'No tasks here yet.'));
  return el('div', { class: 'gantt', 'data-today': String(x(todayIso)), style: `--gw:${W}px` }, rows);
}

const TAB_COLORS = ['#3b82c4', '#9b59b6', '#c8643f', '#2a9d8f', '#b8860b', '#5d8f2f', '#c2417a', '#4b6bd6'];

function projectTab(p, list, on) {
  const d = tasksData();
  const open = d.items.filter((t) => t.project === p.name && !isFinishedTask(t)).length;
  const tab = el('button', { type: 'button', class: 'task-tab', 'aria-pressed': String(on),
    title: p.general ? 'Tasks that belong to no mail column' : p.mail ? 'Also a StediMail column' : 'StediTask only', style: `--tab: ${projectColor(p.name, list)}` },
  [p.name, el('span', { class: 'count' }, String(open))]);
  tab.addEventListener('click', () => { store.set('taskProject', p.name); renderTasks(); });
  if (p.general) return [tab];
  // Every project's ✕ sits inside its button, boxed, all the same size (Paul, 2026-11-08; every tab 2026-12-02).
  tab.classList.replace('task-tab', 'tab-main');
  const remove = el('button', { type: 'button', class: 'add-task-btn tab-x', title: `Remove project “${p.name}”`, 'aria-label': `Remove project “${p.name}”` }, xIcon());
  remove.addEventListener('click', (e) => { e.stopPropagation(); removeTaskProject(p.name); });
  return [el('div', { class: 'task-tab has-x', 'aria-pressed': String(on), style: `--tab: ${projectColor(p.name, list)}` }, [tab, remove])];
}

// A project is going: its unfinished tasks move to General (they show under All projects), into a column
// of the same name if General has one, else its first; finished ones go with the project (Paul, 2026-11-08).
function dropTaskProject(d, name) {
  const g = taskProject(GENERAL);
  let moved = 0;
  for (const t of d.items) {
    if (t.project !== name || isFinishedTask(t)) continue;
    t.project = GENERAL;
    if (!g.columns.includes(t.col)) t.col = g.columns[0];
    moved++;
  }
  d.items = d.items.filter((t) => t.project !== name);
  d.projects = d.projects.filter((p) => p.name !== name);
  return moved;
}

function removeQuestion(name, d, lead) {
  const open = d.items.filter((t) => t.project === name && !isFinishedTask(t)).length;
  const done = d.items.filter((t) => t.project === name && isFinishedTask(t)).length;
  const notes = [
    open ? `Its ${open} unfinished task${open > 1 ? 's' : ''} will be moved to All projects (into General).` : '',
    done ? `Its ${done} finished task${done > 1 ? 's go' : ' goes'} with it.` : '',
  ].filter(Boolean).join(' ');
  return notes ? `${lead}\n\n${notes}` : lead;
}

function renderAddProject() {
  const add = el('button', { type: 'button', class: 'task-tab add-project' }, '+ New project');
  add.addEventListener('click', () => {
    const input = el('input', { class: 'task-tab-input', placeholder: 'Project name, then Enter', 'aria-label': 'New project name' });
    add.replaceWith(input);
    input.focus();
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') { e.preventDefault(); renderTasks(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const name = input.value.trim().replace(/\//g, '-');
      if (!name) { renderTasks(); return; }
      const hid = (tasksData().hidden || []).find((x) => x.toLowerCase() === name.toLowerCase());
      if (hid) {   // its mail column is still there: just bring the project back
        tasksData().hidden = tasksData().hidden.filter((x) => x !== hid);
        store.set('taskProject', hid);
        saveTasks(`Brought back project “${hid}”`);
        renderTasks();
        return;
      }
      if ([settings.inboxName, 'All projects'].some((n) => n.toLowerCase() === name.toLowerCase()) || taskProjects().some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        toast(`There's already a “${name}” project.`); return;
      }
      input.disabled = true;   // its blur would otherwise redraw the board under the question
      const mail = await askConfirm(`Also make a “${name}” column in StediMail?\n\nIts emails would sit in that column. With No, the project is in StediTask only.`,
        'Yes, make a column', { cancelLabel: 'No, StediTask only', danger: false });
      tasks.changingColumns = true;
      if (mail) addColumn(name);
      tasks.changingColumns = false;
      const p = taskProject(name);
      if (!settings.columns.includes(name)) p.own = true;   // No, or the mail column couldn't be made (nine at most)
      store.set('taskProject', name);
      saveTasks(`New project “${name}”`);
      renderTasks();
    });
    input.addEventListener('blur', () => { if (!input.value.trim()) setTimeout(() => { if (input.isConnected) renderTasks(); }); });
  });
  return add;
}

// Removing a project here asks about its mail column, and removing a mail column asks about its project
// (Paul, 2026-11-08). A project kept without its column becomes a StediTask-only one; a mail column kept
// without its project is listed in "hidden" so its button doesn't come back.
async function removeTaskProject(name) {
  const d = tasksData();
  if (!await askConfirm(removeQuestion(name, d, `Close the “${name}” task board?`), 'Close it')) return;
  const moved = dropTaskProject(d, name);
  let said = `Removed project “${name}”${moved ? ` (${moved} task${moved > 1 ? 's' : ''} moved to General)` : ''}`;
  if (settings.columns.includes(name)) {
    renderTasks();
    const mail = await askConfirm(`Also remove the “${name}” column in StediMail?\n\nIts emails keep their label in Gmail. With No, the column stays in StediMail.`,
      'Yes, remove the column', { cancelLabel: 'No, keep the column' });
    if (mail) {   // part of the same step, so one undo brings back both
      tasks.changingColumns = true;
      saveColumnList(settings.columns.filter((n) => n !== name));
      tasks.changingColumns = false;
      said += ' and its StediMail column';
    } else d.hidden = [...new Set([...(d.hidden || []), name])];
  }
  saveTasks(said);
  renderTasks();
  taskToast(said);
}

// A mail column is going: ask about its project, if it has one in use. Returns an undo for what it changed.
async function askRemoveTaskProject(name) {
  const d = tasksData();
  const hidden = (d.hidden || []).includes(name);
  const n = d.items.filter((t) => t.project === name).length;
  const before = JSON.parse(JSON.stringify(d));
  const undo = () => { tasks.data = before; saveTasks(null); if (tasks.open) renderTasks(); };
  if (hidden) {   // its project was already removed: nothing to ask
    d.hidden = d.hidden.filter((x) => x !== name);
    saveTasks(null);
    return undo;
  }
  if (!n && !d.projects.some((p) => p.name === name)) return null;
  const yes = await askConfirm(removeQuestion(name, d, `Also delete the “${name}” project in StediTask?`) + '\n\nWith No, it stays in StediTask as a project of its own.',
    'Yes, delete the project', { cancelLabel: 'No, keep the project' });
  if (yes) dropTaskProject(d, name);
  else taskProject(name).own = true;
  saveTasks(null);
  if (tasks.open) renderTasks();
  return undo;
}

// Task columns work like mail columns (Paul, 2026-11-08): count, sort menu (with Rename), ✕, drag the header to
// move it, double-click to minimize, drag a top corner to resize. The last column (finished) stays last.
const TASK_COL_DRAG = 'application/x-steditask-column';
const TASK_SORTS = [
  { key: 'mine', label: 'My order', cmp: null },
  { key: 'due', label: 'Due date', cmp: (a, b) => (taskMoment(a) ?? Infinity) - (taskMoment(b) ?? Infinity) },
  { key: 'newest', label: 'Newest first', cmp: (a, b) => (b.added || 0) - (a.added || 0) },
  { key: 'oldest', label: 'Oldest first', cmp: (a, b) => (a.added || 0) - (b.added || 0) },
];
const taskSortOf = (p, col) => TASK_SORTS.find((x) => x.key === p.sorts?.[col]) || TASK_SORTS[0];

// Finished tasks can be ticked, one by one or all at once from the column header, and deleted together.
// One Undo brings them all back. The ticks are forgotten when the task is gone.
const pickedTasks = new Set();
function finishedTools(items) {
  const ids = items.map((t) => t.id);
  for (const id of [...pickedTasks]) if (!findTask(id) || !isFinishedTask(findTask(id))) pickedTasks.delete(id);
  const mine = ids.filter((id) => pickedTasks.has(id));
  if (!ids.length) return [];
  const all = el('input', { type: 'checkbox', class: 'pick-all', title: 'Select all finished tasks here', 'aria-label': 'Select all finished tasks in this column' });
  all.checked = mine.length === ids.length;
  all.indeterminate = mine.length > 0 && mine.length < ids.length;
  all.addEventListener('click', (e) => e.stopPropagation());
  all.addEventListener('change', () => { for (const id of ids) all.checked ? pickedTasks.add(id) : pickedTasks.delete(id); renderTasks(); });
  const out = [all];
  if (mine.length) {
    const del = el('button', { type: 'button', class: 'pick-delete danger', title: 'Delete the selected tasks', 'aria-label': `Delete ${mine.length} selected tasks` }, `Delete ${mine.length}`);
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!await askConfirm(`Delete ${mine.length} finished task${mine.length > 1 ? 's' : ''}?`, 'Delete')) return;
      const list = tasksData().items;
      for (const id of mine) { const t = findTask(id); if (t) list.splice(list.indexOf(t), 1); pickedTasks.delete(id); }
      saveTasks(`Deleted ${mine.length} finished task${mine.length > 1 ? 's' : ''}`);
      if (tasks.open) renderTasks(); else render();
      taskToast(`Deleted ${mine.length} finished task${mine.length > 1 ? 's' : ''}`);
    });
    out.push(del);
  }
  return out;
}

function renderTaskColumn(project, col, last) {
  const p = taskProject(project);
  const sort = taskSortOf(p, col);
  let items = tasksData().items.filter((t) => t.project === project && t.col === col && taskMatches(t));
  if (sort.cmp) items = [...items].sort(sort.cmp);
  const sortBtn = iconButton(`Sort: ${sort.label}`, 'sort', (b) => openMenu(b, [
    { heading: 'Sort' },
    ...TASK_SORTS.map((x) => ({ label: x.label, checked: x.key === sort.key, run: () => { p.sorts = { ...p.sorts, [col]: x.key }; saveTasks(`Sorted “${col}” by ${x.label}`); renderTasks(); } })),
    { sep: true },
    { label: 'Rename column', run: () => renameColumnBox(project, col) },
  ]));
  if (sort.key !== 'mine') sortBtn.classList.add('on');
  sortBtn.classList.add('boxed');   // in a box like the add-task ✓ (Paul, 2026-11-08)
  const remove = p.columns.length > 1 ? iconButton(`Remove column “${col}”`, null, () => removeTaskColumn(project, col), xIcon()) : null;
  remove?.classList.add('boxed');
  (remove || sortBtn).classList.add('steady-aim-left');
  const plus = col === p.columns[0] ? addTaskButton(`Add a task to ${project}`, () => openTaskDialog({ project, col }), 'plus') : null;   // green + back (Paul, 2026-11-09)
  const head = el('h2', {}, [...(last ? finishedTools(items) : []), el('span', { class: 'colname', title: col }, col), el('span', { class: 'count' }, String(items.length)), plus, sortBtn, remove]);
  // No "+ Add task" at the bottom of To do any more; the green + in its header adds (Paul, 2026-11-17)
  const collapsed = (p.collapsed || []).includes(col);
  const node = el('section', { class: 'column task-col' + (last ? ' finished-col' : '') + (collapsed ? ' collapsed' : ''), 'data-col': col },
    [head, el('div', { class: 'cards' }, items.map((t) => renderTask(t, last)))]);
  node.append(...resizeHandles(node));
  head.title = 'Double-click to minimize or restore this column';
  onDoubleClick(head, () => { if (!matchMedia('(max-width: 640px)').matches) toggleTaskCollapsed(p, col, node); });
  if (!last) {
    head.draggable = true;
    head.classList.add('grab');
    head.title = 'Drag to move this column · double-click to minimize or restore it';
    head.addEventListener('dragstart', (e) => {
      if (e.target !== head) return;
      e.dataTransfer.setData(TASK_COL_DRAG, col);
      e.dataTransfer.effectAllowed = 'move';
      columnGhost.start(node, e);
      node.classList.add('dragging-col');
    });
    head.addEventListener('dragend', () => node.classList.remove('dragging-col'));
  }
  const clearMarks = () => node.classList.remove('drop', 'insert-before', 'insert-after');
  node.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes(TASK_COL_DRAG)) {
      e.preventDefault();
      const r = node.getBoundingClientRect();
      const after = !last && e.clientX > r.left + r.width / 2;   // nothing goes after the last column
      node.classList.toggle('insert-after', after);
      node.classList.toggle('insert-before', !after);
      return;
    }
    if (!e.dataTransfer.types.includes(TASK_DRAG)) return;
    e.preventDefault();
    node.classList.add('drop');
    if (taskDrag.card && !sort.cmp) placeTaskGap(node.querySelector('.cards'), e.clientY);   // a sorted column decides the place itself
  });
  node.addEventListener('dragleave', (e) => { if (!node.contains(e.relatedTarget)) clearMarks(); });
  node.addEventListener('drop', (e) => {
    const after = node.classList.contains('insert-after');
    clearMarks();
    const moving = e.dataTransfer.getData(TASK_COL_DRAG);
    if (moving) {
      e.preventDefault();
      if (moving !== col) moveTaskColumn(p, moving, col, after);
      return;
    }
    const id = e.dataTransfer.getData(TASK_DRAG);
    if (!id) return;
    e.preventDefault();
    const ph = taskDrag.ph;
    if (taskDrag.card && !sort.cmp && ph.parentElement === node.querySelector('.cards')) {   // lands in the gap
      const sib = (dir) => { let n = ph[dir]; while (n && (n === taskDrag.card || !n.dataset?.task)) n = n[dir]; return n; };
      const next = sib('nextElementSibling'), prev = sib('previousElementSibling');
      moveTask(id, col, (next || prev)?.dataset.task, !!next);
      return;
    }
    const over = sort.cmp ? null : e.target.closest('.card.task');   // a sorted column has no "my order" to drop into
    const before = over && e.clientY < over.getBoundingClientRect().top + over.offsetHeight / 2;
    moveTask(id, col, over?.dataset.task, before);
  });
  return node;
}

function moveTaskColumn(p, from, to, after) {
  const list = p.columns.filter((c) => c !== from);
  list.splice(list.indexOf(to) + (after ? 1 : 0), 0, from);
  if (list[list.length - 1] !== p.columns[p.columns.length - 1]) return;   // the finished column stays last
  p.columns = list;
  saveTasks(`Moved column “${from}”`);
  renderTasks();
}

function toggleTaskCollapsed(p, col, node) {
  const on = !(p.collapsed || []).includes(col);
  p.collapsed = on ? [...(p.collapsed || []), col] : p.collapsed.filter((c) => c !== col);
  saveTasks(`${on ? 'Minimized' : 'Restored'} “${col}”`);
  const from = node.offsetWidth;
  node.classList.toggle('collapsed', on);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const frame = (width) => ({ flex: `0 0 ${width}px`, width: `${width}px`, minWidth: '0', maxWidth: 'none', overflow: 'hidden' });
  node.animate([frame(from), frame(node.offsetWidth)], { duration: 200, easing: 'ease-out' });
}

function renameColumnBox(project, col) {
  const p = taskProject(project);
  const head = [...$('#tasks').querySelectorAll('.task-col')].find((n) => n.dataset.col === col)?.querySelector('h2');
  if (!head) return;
  const input = el('input', { value: col, 'aria-label': `Rename column ${col}` });
  head.draggable = false;
  head.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const to = input.value.trim();
    if (save && to && to !== col) {
      if (p.columns.some((c) => c.toLowerCase() === to.toLowerCase() && c !== col)) toast(`There's already a “${to}” column.`);
      else {
        p.columns[p.columns.indexOf(col)] = to;
        for (const t of tasksData().items) if (t.project === project && t.col === col) t.col = to;
        for (const key of ['sorts']) if (p[key]?.[col]) { p[key][to] = p[key][col]; delete p[key][col]; }
        if (p.collapsed?.includes(col)) p.collapsed = p.collapsed.map((c) => (c === col ? to : c));
        saveTasks(`Renamed “${col}” to “${to}”`);
      }
    }
    renderTasks();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

// Pick the steps after To do: a few common ones, or your own, in order; the last is where finished tasks go.
function setupTaskColumns(project) {
  const dlg = el('dialog', { class: 'pick-labels', 'aria-label': 'Set up workflow columns' });
  const list = el('div', { class: 'pick-list' });
  const addRow = (name, on) => {
    const cb = el('input', { type: 'checkbox', value: name, ...(on ? { checked: '' } : {}) });
    const row = el('label', { class: 'pick-row' }, [cb, el('span', {}, name)]);
    const finished = list.querySelector('input[value="Finished"]')?.closest('.pick-row');
    if (finished) finished.before(row); else list.append(row);      // your own steps go before Finished
    cb.addEventListener('change', show);
  };
  const order = el('p', { class: 'hint' });
  const chosen = () => [...list.querySelectorAll('input:checked')].map((c) => c.value);
  function show() {
    const c = chosen();
    order.textContent = c.length ? `Your columns: To do \u2192 ${c.join(' \u2192 ')}. Finished tasks go in \u201c${c[c.length - 1]}\u201d.`
      : 'Tick the steps your tasks go through, or add your own.';
  }
  TASK_COL_IDEAS.forEach((n) => addRow(n, false));
  const own = el('input', { placeholder: 'Your own column name', 'aria-label': 'Your own column name' });
  const plus = el('button', { type: 'button' }, 'Add');
  const addOwn = () => {
    const name = own.value.trim();
    if (!name) return;
    if (name.toLowerCase() === 'to do' || [...list.querySelectorAll('input')].some((c) => c.value.toLowerCase() === name.toLowerCase())) { toast(`There\u2019s already a \u201c${name}\u201d column.`); return; }
    addRow(name, true); own.value = ''; own.focus(); show();
  };
  plus.addEventListener('click', addOwn);
  own.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addOwn(); } });
  const save = el('button', { type: 'button', class: 'primary' }, 'Use these columns');
  const cancel = el('button', { type: 'button' }, 'Cancel');
  dlg.append(el('h2', {}, `Set up workflow columns for ${project}`),
    el('p', {}, 'Tasks start in To do. Pick the steps that come after it, in order. The last one is where finished tasks go. You can add or remove columns later.'),
    list, el('div', { class: 'pick-own' }, [own, plus]), order, el('div', { class: 'pick-buttons' }, [cancel, save]));
  const shut = () => { dlg.close(); dlg.remove(); };
  cancel.addEventListener('click', shut);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); shut(); });
  save.addEventListener('click', () => {
    const c = chosen();
    if (!c.length) { toast('Tick at least one column, or Cancel.'); return; }
    const p = taskProject(project);
    p.columns = [p.columns[0], ...c];
    saveTasks(`Workflow columns for ${project}`);
    shut();
    renderTasks();
  });
  document.body.append(dlg);
  show();
  dlg.showModal();
}

function renderAddTaskColumn(project) {
  if (taskProject(project).columns.length === 1) {
    const setup = el('button', { type: 'button', class: 'add-task setup-cols' }, 'Set up workflow columns');
    setup.addEventListener('click', () => setupTaskColumns(project));
    return el('section', { class: 'add-task-col' }, [setup]);
  }
  const add = el('button', { type: 'button', class: 'add-task' }, '+ Add column');
  const node = el('section', { class: 'add-task-col' }, [add]);
  add.addEventListener('click', () => {
    const input = el('input', { placeholder: 'Column name, then Enter', 'aria-label': `New column in ${project}` });
    add.replaceWith(input);
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); renderTasks(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const name = input.value.trim();
      if (!name) { renderTasks(); return; }
      const p = taskProject(project);
      if (p.columns.some((c) => c.toLowerCase() === name.toLowerCase())) { toast(`There's already a “${name}” column.`); return; }
      // New columns go before the last one, so finished tasks stay at the end.
      p.columns.splice(Math.max(p.columns.length - 1, 0), 0, name);
      saveTasks(`New column “${name}”`);
      renderTasks();
    });
    input.addEventListener('blur', () => { if (!input.value.trim()) setTimeout(() => { if (input.isConnected) renderTasks(); }); });
  });
  return node;
}

async function removeTaskColumn(project, col) {
  const d = tasksData();
  const p = taskProject(project);
  const inIt = d.items.filter((t) => t.project === project && t.col === col);
  if (!await askConfirm(inIt.length ? `Remove the “${col}” column and its ${inIt.length} task${inIt.length > 1 ? 's' : ''}?` : `Remove the “${col}” column?`, 'Remove')) return;
  p.columns = p.columns.filter((c) => c !== col);
  d.items = d.items.filter((t) => !(t.project === project && t.col === col));
  saveTasks(`Removed column “${col}”`);
  renderTasks();
  taskToast(`Removed column “${col}”`);
}

// A task drag is over: the board may redraw again, and does if something changed meanwhile.
function taskDragDone() {
  if (!taskDrag.live) return;
  taskDrag.live = false;
  state.dragging = false;
  if (tasks.redrawLater) { tasks.redrawLater = false; if (tasks.open) renderTasks(); }
}

function moveTask(id, col, nextTo, before) {
  taskDragDone();
  if (id === nextTo) return;
  const items = tasksData().items;
  const t = findTask(id);
  items.splice(items.indexOf(t), 1);
  t.col = col;
  const at = nextTo ? items.indexOf(findTask(nextTo)) + (before ? 0 : 1) : items.length;
  items.splice(at, 0, t);
  saveTasks(`Moved “${t.title}”`);
  renderTasks();
}

function dueText(due) {
  return new Date(due + 'T00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

// ✓ sends a task to the last column (finished); in the last column, ↺ puts it back in the first.
function renderTask(t, finished, tagColor = null) {
  const finish = el('button', { type: 'button', class: 'task-finish', title: finished ? 'Not finished: put it back' : 'Mark finished',
    'aria-label': (finished ? 'Put back: ' : 'Mark finished: ') + t.title }, finished ? undoIcon() : '✓');
  finish.addEventListener('click', (e) => { e.stopPropagation(); finishTask(t.id, !finished); });
  const card = el('div', { class: 'card task task-card' + (finished ? ' finished' : '') + (t.collapsed ? ' collapsed' : ''), tabindex: '0', role: 'button',
    title: t.collapsed ? 'Double-click to unfold' : 'Double-click to fold to one line',
    'data-task': t.id, draggable: 'true', 'aria-label': `Task: ${t.title}. Open to edit` }, taskCardParts(t, { finished, finish, tagColor }));
  wireTaskCard(card, t);
  if (finished) {
    const pick = el('input', { type: 'checkbox', class: 'task-pick', title: 'Select this task', 'aria-label': 'Select: ' + t.title });
    pick.checked = pickedTasks.has(t.id);
    pick.addEventListener('click', (e) => e.stopPropagation());
    pick.addEventListener('change', () => { pick.checked ? pickedTasks.add(t.id) : pickedTasks.delete(t.id); renderTasks(); });
    card.querySelector('.top')?.prepend(pick);
  }
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(TASK_DRAG, t.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
    taskDrag.live = true;
    state.dragging = true;   // the mail check waits too
    dragGhost.start(e, 'check');   // a see-through checkmark follows the pointer, like the envelope for an email (Paul, 2026-11-09)
    if (!card.closest('.task-col')) return;   // the gap on every task board, All projects too (Paul, 2026-11-09)
    taskDrag.id = t.id; taskDrag.card = card;
    taskDrag.ph.style.height = card.offsetHeight + 'px';
    // after the browser has taken its picture of the card: fold it away, leaving the gap in its place
    setTimeout(() => { if (taskDrag.card === card) { card.before(taskDrag.ph); card.style.display = 'none'; } });
  });
  card.addEventListener('dragend', () => { card.classList.remove('dragging'); endTaskDrag(); taskDragDone(); });
  return card;
}

function finishTask(id, done) {
  const t = findTask(id);
  const cols = taskProject(t.project).columns;
  const from = t.col;
  t.col = done ? cols[cols.length - 1] : cols[0];
  const said = done ? `Finished: ${t.title}` : `Put back: ${t.title}`;
  saveTasks(said);
  renderTasks();
  if (!tasks.open) render();   // from a mail column: the finished task leaves it
  taskToast(said);
}

// ---------- the task dialog (Paul, 2026-11-08) ----------
// One dialog for adding and editing a task, opened from StediTask (+ on To do, "+ Add task", a card) and from
// the ✓ box on every mail column: what it is, an outline, people (suggested from Google contacts), a date and
// time, and an alarm. A new task goes into its column in date order.
const TASK_ALARMS = [[null, 'No alarm'], [0, 'At the time'], [5, '5 minutes before'], [15, '15 minutes before'],
  [30, '30 minutes before'], [60, '1 hour before'], [1440, '1 day before']];
const TASK_DEFAULT_TIME = '09:00';   // an alarm on a task with a date but no time

// When a task is due (ms), or null without a date.
function taskMoment(t) {
  return t.due ? new Date(`${t.due}T${t.dueTime || '00:00'}`).getTime() : null;
}

function taskWhenText(t) {
  if (!t.due) return '';
  const time = t.dueTime ? ', ' + new Date(`${t.due}T${t.dueTime}`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  return dueText(t.due) + time;
}

function peopleText(people) {
  return (people || []).map((p) => p.name || p.addr).join(', ');
}

function parsePeople(text) {
  return text.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = x.match(/^(.*?)\s*<([^>]+)>$/);
    return m ? { name: m[1].replace(/^"|"$/g, ''), addr: m[2] } : { name: '', addr: x };
  });
}

// Where a new task goes in its column: before the first task due later (tasks without a date go last).
function insertTaskByDate(t) {
  const items = tasksData().items;
  const when = taskMoment(t);
  const later = items.findIndex((x) => x.project === t.project && x.col === t.col
    && (when == null ? false : (taskMoment(x) == null || taskMoment(x) > when)));
  if (later < 0) items.push(t); else items.splice(later, 0, t);
}

// A question with several answers, e.g. [['keep', 'Keep editing'], ['save', 'Save', 'primary']]. Esc or a click
// outside it answers with the first one.
// A button's words as a stack (Paul, 2026-11-16): a bold heading (SAVE ON, DELETE FROM) at the top, then the
// boards centred below it. The button needs the class save-to.
function boardButtonLines(head, ...where) {
  return [el('span', { class: 'save-head' }, head),
    el('span', { class: 'save-where' }, where.map((t) => el('span', { class: 'save-line', 'data-line': t }, t)))];
}

function askChoice(message, answers, focus = answers.length - 1, { near = null, right = false } = {}) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: right ? 'ask ask-right' : 'ask', 'aria-label': message });
    let done = false;
    const finish = (key) => { if (done) return; done = true; dlg.close(); dlg.remove(); resolve(key); };
    // An answer without a label gets no button: it's only what Esc or a click outside means.
    const buttons = answers.filter(([, label]) => label).map(([key, label, cls]) => {
      const b = el('button', { type: 'button', class: cls || null }, label);
      b.addEventListener('click', () => finish(key));
      return b;
    });
    dlg.append(el('p', {}, message), el('div', { class: 'ask-buttons' }, buttons));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(answers[0][0]); });
    // Chrome closes a dialog itself on a repeated Esc with no click between, without 'cancel': without this the
    // question never got its answer and every later Esc and ✕ waited on it (Paul, 2026-11-19).
    dlg.addEventListener('close', () => finish(answers[0][0]));
    dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(answers[0][0]); });
    document.body.append(dlg);
    dlg.showModal();
    if (near && near.x >= 0) {                        // just below the pointer, as askConfirm does
      const r = dlg.getBoundingClientRect();
      dlg.classList.add('near');
      dlg.style.left = Math.max(8, Math.min(near.x - r.width / 2, innerWidth - r.width - 8)) + 'px';
      dlg.style.top = Math.max(8, Math.min(near.y + 16, innerHeight - r.height - 8)) + 'px';
    }
    buttons[focus].focus();
  });
}

// opts: { id } to edit, or { project, col } to add (col: the project's first column if left out).
function openTaskDialog(opts = {}) {
  const editing = opts.id ? findTask(opts.id) : null;
  const t = editing || { title: opts.title || '', notes: opts.notes || '', people: [], due: '', dueTime: '', alarm: null, start: '' };   // title, notes: from an email (Add to Tasks)
  const title = el('input', { value: t.title, 'aria-label': 'What is the task?', placeholder: 'What is the task?' });
  // A small square mic inside the name box, right side, as on an email's Subject (Paul, 2026-12-11).
  const titleBox = el('div', { class: 'task-title-box' }, [title, textDictation(title)]);
  const notes = el('textarea', { rows: '3', placeholder: 'Outline: what needs doing', 'aria-label': 'Outline' });
  notes.value = t.notes || '';
  // The outline's links, clickable under the box (a text box can't hold live links) (Paul, 2026-11-08).
  const outlineLinks = el('div', { class: 'outline-links' });
  const showLinks = () => outlineLinks.replaceChildren(...linkify(notes.value).filter((n) => n.nodeName === 'A'));
  notes.addEventListener('input', showLinks);
  showLinks();
  const people = el('input', { placeholder: 'Anyone whose email goes with it', autocomplete: 'off', 'aria-label': 'People' });
  people.value = (t.people || []).map((p) => (p.name ? `${p.name} <${p.addr}>` : p.addr)).join(', ') + ((t.people || []).length ? ', ' : '');
  const peopleBox = el('div', {}, people);
  const due = el('input', { type: 'date', value: t.due || '', 'aria-label': 'Date' });
  const time = el('input', { type: 'time', value: t.dueTime || '', 'aria-label': 'Time' });
  const alarm = el('select', { 'aria-label': 'Alarm' }, TASK_ALARMS.map(([v, label]) =>
    el('option', { value: v == null ? '' : String(v), selected: (t.alarm ?? null) === v ? '' : null }, label)));
  const start = el('input', { type: 'date', value: t.start || '', 'aria-label': 'Start date' });
  const inMailBox = el('input', { type: 'checkbox', checked: t.hideInMail ? null : '' });   // brings back one taken out of the mail
  // Adding too: untick it to put the task on the task board only (Paul, 2026-11-08). Shown only when the
  // task's project has a mail column (General shows in the Inbox).
  const inMailRow = el('label', { class: 'check' }, [inMailBox, 'Show in the StediMail column']);
  // Adding: which project (from All projects or a mail column whose project you may want to change).
  const list = taskProjects();
  // From a StediNote list nothing is chosen: the list could belong anywhere (Paul, 2026-12-10).
  const project = editing ? null : el('select', { 'aria-label': 'Project' }, [
    ...(opts.fromList ? [el('option', { value: '', selected: '', disabled: '' }, 'Choose a project…')] : []),
    ...list.map((p) => el('option', { value: p.name, selected: !opts.fromList && p.name === (opts.project || GENERAL) ? '' : null }, p.name))]);
  const del = editing ? el('button', { type: 'button', class: 'danger' }, 'Delete') : null;
  const cancel = el('button', { type: 'button' }, 'Cancel');
  const save = el('button', { type: 'button', class: 'primary' }, editing ? 'Save' : 'Add task');
  // Adding: two buttons, so where it goes is always asked (Paul, 2026-11-08). It's always on the task board.
  // Each Add button is a stack, centred: "Save to:" on top, then where it goes (Paul, 2026-11-16).
  const saveToLines = (...where) => boardButtonLines('Save on', ...where);
  // SAVE ON Task Board is always the default (blue) button: Enter and "Add task" use it (Paul, 2026-11-16).
  const saveBoard = editing ? null : el('button', { type: 'button', class: 'save-to primary' }, saveToLines('Task Board'));
  const saveDefault = () => (saveBoard && !saveBoard.hidden ? saveBoard : save).click();
  let boardOnly = false;
  saveBoard?.addEventListener('click', () => { boardOnly = true; save.click(); boardOnly = false; });
  const msg = el('p', { class: 'error', role: 'alert' });
  // Changes made here are saved first, then StediNote opens the list (it leaves this page).
  const openList = editing?.list && window.stediOpenList ? el('button', { type: 'button', class: 'open-linked' }, "Open To-Do's") : null;
  openList?.addEventListener('click', () => {
    if (snapshot() !== opened) { save.click(); if (dlg.isConnected) return; } else finish();   // still open: something to fix first
    window.stediOpenList(editing.list);
  });
  const dlg = el('dialog', { class: 'ask task-edit', 'aria-label': editing ? 'Edit task' : 'New task' }, [
    el('h2', {}, editing ? 'Task' : 'New task'),
    // A task with a StediNote to-do list: Open To-Do's right of its name (Paul, 2026-12-11). Extension only.
    editing?.list && window.stediOpenList
      ? el('div', { class: 'field' }, [el('span', {}, 'What is the task?'), el('div', { class: 'title-row' }, [titleBox, openList])])
      : el('label', {}, ['What is the task?', titleBox]),
    // From a StediNote list: the project right away, so it's chosen, not taken as General (Paul, 2026-12-10)
    project && opts.fromList ? el('label', {}, ['Project', project]) : null,
    el('div', { class: 'field' }, [el('span', {}, 'Outline'), el('div', { class: 'outline-wrap' }, [notes, textDictation(notes)]), outlineLinks]),
    el('div', { class: 'field' }, [el('span', {}, 'People'), peopleBox]),
    // Empty means no due date; no button needed for it (Paul, 2026-11-08).
    el('div', { class: 'field' }, [el('span', {}, 'When (leave empty for no due date)'), el('div', { class: 'color-row' }, [due, time])]),
    el('label', {}, ['Alarm', alarm]),
    project && !opts.fromList ? el('label', {}, ['Project', project]) : null,
    editing ? el('div', { class: 'field' }, [el('span', {}, 'Start (for the Timeline)'), start]) : null,
    inMailRow,
    msg,
    el('div', { class: 'ask-buttons' }, [del, el('div', { class: 'spacer' }), cancel, saveBoard, save]),
  ]);
  const finish = () => { dlg.close(); dlg.remove(); };
  cancel.addEventListener('click', finish);
  // Clicking outside the task (or Esc) closes it; with changes made, it asks first (Paul, 2026-11-08).
  const fields = [title, notes, people, due, time, alarm, start, project, inMailBox].filter(Boolean);
  const snapshot = () => fields.map((f) => (f.type === 'checkbox' ? String(f.checked) : f.value)).join('\u0001');
  const opened = snapshot();
  let asking = false;
  const leave = async () => {
    if (asking) return;
    if (snapshot() === opened || (!editing && !title.value.trim() && !notes.value.trim())) { finish(); return; }
    asking = true;
    const choice = await askChoice(editing ? 'Save your changes to this task?' : 'Add this task?', [
      ['keep', 'Keep editing'], ['discard', editing ? "Don't save" : "Don't add"], ['save', editing ? 'Save changes' : 'Add task', 'primary']]);
    asking = false;
    if (choice === 'save') saveDefault();
    else if (choice === 'discard') finish();
  };
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); leave(); });
  let downOutside = false;   // a press and release both outside the dialog box (not a drag out of a field)
  const outside = (e) => { const r = dlg.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
  dlg.addEventListener('pointerdown', (e) => { downOutside = e.target === dlg && outside(e); });
  dlg.addEventListener('click', (e) => { if (downOutside && e.target === dlg && outside(e)) leave(); downOutside = false; });
  const openedAt = Date.now();   // an Enter meant for the box before (or a repeated key) doesn't save it at once
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (Date.now() - openedAt > 1000) saveDefault(); } });
  save.addEventListener('click', () => {
    if (!editing && !saveBoard.hidden) inMailBox.checked = !boardOnly;   // which Add button was pressed
    const name = title.value.trim();
    if (!name) { msg.textContent = 'Say what the task is.'; title.focus(); return; }
    if (project && !project.value) { msg.textContent = 'Choose a project for it.'; project.focus(); return; }
    const a = alarm.value === '' ? null : Number(alarm.value);
    if (a != null && !due.value) { msg.textContent = 'An alarm needs a date.'; due.focus(); return; }
    const fields = { title: name, notes: notes.value.trim(), people: parsePeople(people.value), due: due.value,
      dueTime: due.value ? time.value : '', alarm: a };
    finish();
    if (editing) {
      Object.assign(editing, fields, { start: start.value, hideInMail: !inMailBox.checked });
      saveTasks(`Edited “${name}”`);
    } else {
      const proj = project.value;
      const d = tasksData();
      if ((d.hidden || []).includes(proj)) d.hidden = d.hidden.filter((x) => x !== proj);   // its button comes back
      const p = taskProject(proj);
      const col = p.columns.includes(opts.col) ? opts.col : p.columns[0];
      // list: the StediNote to-do list it goes with, by title (Paul, 2026-12-10: deleting one offers the other)
      const added = { id: crypto.randomUUID(), ...fields, project: proj, col, added: Date.now(), ...(inMailBox.checked ? {} : { hideInMail: true }),
        ...(opts.fromList ? { list: opts.title } : {}) };
      insertTaskByDate(added);
      saveTasks(`Added “${name}”`);
      taskToast(`Added “${name}” to ${proj}`);
      // A new task offers a to-do list in StediNote (Paul, 2026-12-10), unless it was made from one.
      // Only in the extension, where StediNote is.
      if (!opts.fromList && window.stediMakeList)
        askConfirm(`Make a to-do list for “${name}” in StediNote?`, 'Make a list', { cancelLabel: 'No', danger: false })
          .then((yes) => { if (!yes) return; added.list = name; saveTasks(`Linked “${name}” to a to-do list`); window.stediMakeList(name); });
    }
    if (a != null && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    if (tasks.open) renderTasks(); else render();
  });
  del?.addEventListener('click', async () => {
    if (!await askConfirm(`Delete “${editing.title}”?`, 'Delete')) return;
    finish();
    const items = tasksData().items;
    items.splice(items.indexOf(editing), 1);
    saveTasks(`Deleted: ${editing.title}`);
    offerDeleteList(editing);
    if (tasks.open) renderTasks(); else render();
    taskToast(`Deleted: ${editing.title}`);
  });
  const hasMail = (name) => name === GENERAL || settings.columns.includes(name);
  const syncMailRow = () => {
    const mail = hasMail(editing ? editing.project : project.value);
    if (editing) { inMailRow.hidden = !mail; return; }
    inMailRow.hidden = true;   // the two Add buttons say it instead
    saveBoard.hidden = !mail;
    save.classList.add('save-to');
    save.classList.toggle('primary', !mail);   // with two buttons, Task Board only is the blue one
    save.replaceChildren(...(mail ? saveToLines('Task Board', '+', 'Mail Board') : saveToLines('Task Board')));
    if (mail) inMailBox.checked = true;
  };
  project?.addEventListener('change', syncMailRow);
  syncMailRow();
  document.body.append(dlg);
  attachContactSuggest(people);
  dlg.showModal();
  if (project && opts.fromList) project.focus(); else title.focus();
}
const editTask = (id) => openTaskDialog({ id });

// An alarm is set: a flat gray bell, drawn like the app's other icons (Paul, 2026-11-08).
function bellIcon() {
  const b = el('span', { class: 'task-bell', title: 'Alarm set', role: 'img', 'aria-label': 'Alarm set' });
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';
  return b;
}

// The + box in a column's title bar (was a ✓ until 2026-11-09).
function addTaskButton(label, onClick, cls = '') {
  const b = el('button', { type: 'button', class: 'add-task-btn ' + cls, title: label, 'aria-label': label, draggable: 'false' });
  // a + in the column's box, not a ✓ (Paul, 2026-11-09)
  b.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  b.addEventListener('dblclick', (e) => e.stopPropagation());
  return b;
}

// ---------- tasks shown in the mail columns (Paul, 2026-11-08) ----------
// Each mail column shows its project's open tasks as light red cards, in date order among the emails;
// the Inbox shows General's. Click one to open it.
function mailColumnTasks(col) {
  const d = tasks.data || store.get('tasks', null) ? tasksData() : null;
  if (!d) return [];
  const name = col.inbox ? GENERAL : col.name;
  if ((d.hidden || []).includes(name)) return [];
  return d.items.filter((t) => t.project === name && !isFinishedTask(t) && !t.hideInMail);
}

// One task card for the mail columns and StediTask (Paul, 2026-11-08): the task's name big on top with the
// bell and due date, its description below, the people after "CoLab:" one per line, and Delete on the last line.
// Both add the ✓ (finished) at the top right.
// The red ✕ asks first: take the card out of the mail column only (the task stays in StediTask), delete the
// task everywhere, or cancel (Paul, 2026-11-08). A task already out of the mail just asks to delete.
async function askDeleteTask(id) {
  const t = findTask(id);
  const inMail = !t.hideInMail && !isFinishedTask(t) && !(tasksData().hidden || []).includes(t.project)
    && (t.project === GENERAL || settings.columns.includes(t.project));   // its card shows in a mail column
  const choice = await askChoice(`Delete “${t.title}”?`, [
    ['cancel', 'Cancel'],
    // laid out like the New task buttons (Paul, 2026-11-16)
    ...(inMail ? [['mail', boardButtonLines('Delete from', 'Mail Board'), 'save-to delete-from']] : []),
    ['all', inMail ? boardButtonLines('Delete from', 'Task Board', '+', 'Mail Board') : boardButtonLines('Delete from', 'Task Board'), 'save-to delete-from danger'],
  ]);   // the red one (everywhere the task is) is the default Enter presses (Paul, 2026-11-16)
  if (choice === 'all') deleteTask(id);
  else if (choice === 'mail') {
    t.hideInMail = true;
    saveTasks(`Took “${t.title}” out of StediMail`);
    if (tasks.open) renderTasks(); else render();
    taskToast(`“${t.title}” is now in StediTask only`);
  }
}

function deleteTask(id, quiet = false) {
  const items = tasksData().items;
  const t = findTask(id);
  items.splice(items.indexOf(t), 1);
  saveTasks(`Deleted: ${t.title}`);
  if (tasks.open) renderTasks(); else render();
  taskToast(`Deleted: ${t.title}`);
  if (!quiet) offerDeleteList(t);
}

// A task and its StediNote to-do list (Paul, 2026-12-10): deleting one asks about the other. Extension only.
function offerDeleteList(t) {
  if (!t?.list || !window.stediDeleteList) return;
  askConfirm(`Also delete the to-do list “${t.list}” in StediNote?`, 'Delete the list', { cancelLabel: 'Keep the list', danger: false })   // only to Keep's Trash: a plain question, no warning (Paul, 2026-12-11)
    .then((yes) => { if (yes) window.stediDeleteList(t.list); });
}
// StediNote's Open Task (Paul, 2026-12-11): the task that goes with this list, opened. False until the
// tasks are there, so the extension tries again; 'none' when no task has it.
window.stediOpenLinkedTask = (title) => {
  if (!tasks.data && !store.get('tasks', null)) return false;
  const items = tasksData().items;
  const t = items.find((x) => x.list === title) || items.find((x) => x.title === title);
  if (!t) { if (!tasks.synced) return false; taskToast(`No task goes with “${title}”`); return 'none'; }
  editTask(t.id);
  return true;
};
// StediNote's list was deleted and you said to delete its task too: no second question.
window.stediDeleteLinkedTask = (title) => {
  // Only with Google's copy read, or a deleted task could come back with the next sync.
  if (!tasks.synced) { if (!window.__stediPulling && tasksTokenReady()) { window.__stediPulling = true; pullTasks().finally(() => { window.__stediPulling = false; }); } return false; }
  const t = tasksData().items.find((x) => x.list === title) || null;
  if (t) deleteTask(t.id, true);
  return true;
};

// Double-click a task card to fold it to one line (and back), like minimizing a column (Paul, 2026-11-08).
// A single click opens the task once the double-click time has passed with no second click.
function wireTaskCard(card, t) {
  let timer = null;
  card.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (timer) {   // the second click: fold or unfold
      clearTimeout(timer);
      timer = null;
      toggleTaskFold(t.id);
      return;
    }
    timer = setTimeout(() => { timer = null; openTaskDialog({ id: t.id }); }, DOUBLE_CLICK_MS);
  });
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === card) openTaskDialog({ id: t.id }); });
}

function toggleTaskFold(id) {
  const task = findTask(id);
  task.collapsed = !task.collapsed;
  saveTasks(`${task.collapsed ? 'Folded' : 'Unfolded'} “${task.title}”`);
  if (tasks.open) renderTasks(); else render();
}

function taskCardParts(t, { finished = false, finish = null, tagColor = null } = {}) {
  const late = !finished && t.due && taskMoment(t) < Date.now();
  const del = el('button', { type: 'button', class: 'task-delete', title: 'Delete task', 'aria-label': `Delete task: ${t.title}` }, xIcon());
  del.addEventListener('click', (e) => { e.stopPropagation(); askDeleteTask(t.id); });
  if (t.collapsed) {   // one line: the name, the bell, when it's due, ✓ and the red ✕ always there (Paul, 2026-11-08)
    // the name always shows; when there's no room beside it, the date goes underneath (Paul, 2026-11-09)
    return [el('div', { class: 'top' }, [el('div', { class: 'task-line' }, [el('span', { class: 'task-head task-title' }, t.title),
      t.due ? el('time', { class: 'task-when' + (late ? ' late' : '') }, taskWhenText(t)) : null]), t.alarm != null ? bellIcon() : null, finish, del])];
  }
  const desc = t.notes ? el('div', { class: 'task-desc' }, linkify(t.notes)) : null;
  const people = t.people?.length ? el('div', { class: 'task-people' }, [el('span', { class: 'colab' }, 'CoLab:\u00a0\u00a0'),
    el('span', { class: 'colab-list' }, t.people.map((p) => el('span', {}, p.name ? `${p.name} <${p.addr}>` : p.addr)))]) : null;
  const head = el('span', { class: 'task-head task-title' }, t.title);
  finish?.classList.add('task-finish-fixed');   // held in place just left of the ✕ (Paul, 2026-11-08)
  const top = el('div', { class: 'top' + (finish ? ' has-finish' : '') }, [head, finish]);
  const due = t.due ? el('time', { class: 'task-when' + (late ? ' late' : '') }, 'Due ' + taskWhenText(t)) : null;
  // The red ✕ always in the top right corner; the bell, bigger, in the middle of the right side (Paul, 2026-11-08).
  const corner = el('div', { class: 'task-corner' }, del);
  const bell = t.alarm != null ? bellIcon() : null;
  bell?.classList.add('task-bell-side');
  const body = [corner, bell, top, due, desc, people];
  return [tagColor ? el('div', { class: 'task-proj', style: `--tab:${tagColor}` }, t.project) : null, ...body];
}

function renderMailTaskCard(t) {
  // The green ✓ here too, as on StediTask's cards (Paul, 2026-11-18): finished tasks leave the mail column; Undo brings it back.
  const finish = el('button', { type: 'button', class: 'task-finish', title: 'Mark finished', 'aria-label': 'Mark finished: ' + t.title }, '✓');
  finish.addEventListener('click', (e) => { e.stopPropagation(); finishTask(t.id, true); });
  const card = el('article', { class: 'card task-card task-in-mail' + (t.collapsed ? ' collapsed' : ''), tabindex: '0', role: 'button', 'data-task': t.id,
    title: t.collapsed ? 'Double-click to unfold' : 'Double-click to fold to one line',
    'aria-label': `Task: ${t.title}${t.due ? ', due ' + taskWhenText(t) : ''}. Open it` }, taskCardParts(t, { finish }));
  wireTaskCard(card, t);
  return card;
}

// Email cards and task cards together: by date when the column sorts by date, tasks first otherwise.
function withMailTasks(col, ids, nodes, sort) {
  const list = mailColumnTasks(col);
  if (!list.length) return nodes;
  const rows = ids.map((id, k) => ({ time: sortTime(state.threads.get(id)), node: nodes[k] }));
  for (const t of list.sort((a, b) => (taskMoment(a) ?? t0(a)) - (taskMoment(b) ?? t0(b)))) {
    const time = taskMoment(t) ?? t0(t);
    let at = 0;
    if (sort.key === 'newest') at = rows.findIndex((r) => r.time < time);
    else if (sort.key === 'oldest') at = rows.findIndex((r) => r.time > time);
    rows.splice(at < 0 ? rows.length : at, 0, { time, node: renderMailTaskCard(t) });
  }
  return rows.map((r) => r.node);
}
const t0 = (t) => t.added || 0;

// ---------- alarms (Paul, 2026-11-08) ----------
// Checked while StediMail is open; one missed while it was closed goes off when it opens. Each alarm goes off
// once (changing the date, time or alarm sets it again).
const TASK_ALARM_MS = 20 * 1000;

function checkTaskAlarms() {
  if (!tasks.data && !store.get('tasks', null)) return;
  const now = Date.now();
  for (const t of tasksData().items) {
    if (t.alarm == null || !t.due || isFinishedTask(t)) continue;
    const at = new Date(`${t.due}T${t.dueTime || TASK_DEFAULT_TIME}`).getTime() - t.alarm * 60000;
    const key = `${t.due}|${t.dueTime}|${t.alarm}`;
    if (now < at || t.alarmFired === key) continue;
    t.alarmFired = key;
    saveTasks(null);
    soundTaskAlarm(t);
  }
}

function soundTaskAlarm(t) {
  const when = taskWhenText(t);
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification('StediTask alarm', { body: `${t.title}${when ? ' — ' + when : ''}`, tag: 'steditask-' + t.id, requireInteraction: true });
      n.onclick = () => { window.focus(); openTaskDialog({ id: t.id }); n.close(); };
    }
  } catch {}
  try {   // three short beeps
    const ctx = new AudioContext();
    for (let i = 0; i < 3; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, ctx.currentTime + i * 0.35);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.35 + 0.25);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.35);
      o.stop(ctx.currentTime + i * 0.35 + 0.3);
    }
  } catch {}
  toast(`⏰ ${t.title}${when ? ' — ' + when : ''}`, { label: 'Open', run: () => openTaskDialog({ id: t.id }) });
}

// ---------- Google Tasks (Paul, 2026-11-08) ----------
// Turned on in Settings. Both ways: each project is a Google Tasks list (General is the main "My Tasks" list),
// and a task added, changed, finished or deleted in either place follows in the other. Google keeps the title,
// the outline, the due date and done / not done; the time, alarm and CoLab people are written under the
// outline in Google's notes (and read back from there are left out of the outline). Which Google tasks were
// seen at the last sync is kept on this computer, so a task missing on one side was deleted there.
const GTASKS_SCOPE = 'https://www.googleapis.com/auth/tasks';
const GTASKS_API = 'https://www.googleapis.com/tasks/v1';
const GTASKS_SYNC_MS = 60 * 1000;
const GTASKS_FOOTER = '\n\n— StediTask —\n';
const gtasks = { auth: { token: null, exp: 0, pending: null }, timer: null, running: null, again: false };

const gtasksOn = () => store.get('gtasksLink', false);
const gtasksTokenReady = () => state.token && Date.now() < state.tokenExp && (state.tokenScopes || '').split(' ').includes(GTASKS_SCOPE);

// The Google window asks only when called from a click (turning it on, or "Allow" on the note).
function gtasksSignIn() {
  if (gtasksTokenReady()) return Promise.resolve(state.token);
  const a = gtasks.auth;
  if (a.token && Date.now() < a.exp) return Promise.resolve(a.token);
  if (a.pending) return a.pending;
  a.pending = new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: settings.clientId,
      scope: SCOPE + ' ' + GTASKS_SCOPE,
      include_granted_scopes: true,
      callback: (resp) => {
        if (resp.error || !google.accounts.oauth2.hasGrantedAllScopes(resp, GTASKS_SCOPE)) { reject(new Error('Google Tasks permission wasn\'t given')); return; }
        setToken(resp.access_token, resp.expires_in, resp.scope);
        a.token = resp.access_token;
        a.exp = state.tokenExp;
        resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(err.type === 'popup_closed' ? 'The Google window was closed' : 'Google Tasks sign-in failed: ' + err.type)),
    // No prompt: '' here: in the extension that means "don't show the window", and an account that never
    // gave the Tasks permission then just fails (Paul, demo account, 2026-12-05). Google asks only the first time.
    }).requestAccessToken({ login_hint: state.me });
  }).finally(() => { a.pending = null; });
  return a.pending;
}

async function gt(path, { method = 'GET', body } = {}) {
  const token = gtasksTokenReady() ? state.token : gtasks.auth.token;
  if (!token) throw new Error('needs permission');
  const res = await fetch(GTASKS_API + path, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (res.status === 204 || (method === 'DELETE' && res.ok)) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error?.message || res.statusText); e.status = res.status; throw e; }
  return data;
}

async function gtAll(path, key = 'items') {
  const out = [];
  let page = '';
  do {
    const r = await gt(path + (path.includes('?') ? '&' : '?') + 'maxResults=100' + (page ? '&pageToken=' + page : ''));
    out.push(...(r[key] || []));
    page = r.nextPageToken || '';
  } while (page);
  return out;
}

// What Google's notes say: the outline, then the StediTask details.
function gtasksNotes(t) {
  const extra = [];
  if (t.dueTime) extra.push('Time: ' + new Date(`${t.due || '2000-01-01'}T${t.dueTime}`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  if (t.alarm != null) extra.push('Alarm: ' + (TASK_ALARMS.find(([v]) => v === t.alarm)?.[1] || t.alarm + ' minutes before'));
  if (t.people?.length) extra.push('CoLab: ' + t.people.map((p) => (p.name ? `${p.name} <${p.addr}>` : p.addr)).join(', '));
  return (t.notes || '') + (extra.length ? GTASKS_FOOTER + extra.join('\n') : '');
}
const gtasksOutline = (notes) => (notes || '').split(GTASKS_FOOTER)[0].replace(/^\n+|\n+$/g, '');
const gtasksHash = (t) => JSON.stringify([t.title, gtasksNotes(t), t.due || '', isFinishedTask(t)]);
const gtasksBody = (t) => ({ title: t.title, notes: gtasksNotes(t), due: t.due ? `${t.due}T00:00:00.000Z` : null,
  status: isFinishedTask(t) ? 'completed' : 'needsAction', completed: isFinishedTask(t) ? undefined : null });

function gtasksNote(msg, button) {
  const note = $('#tasks-note');
  if (!msg) { if (note.dataset.from === 'gtasks') { note.hidden = true; delete note.dataset.from; } return; }
  note.dataset.from = 'gtasks';
  note.replaceChildren(el('span', {}, msg), button || '');
  note.hidden = false;
}

// One sync at a time; a change made during one is sent straight after.
function syncGoogleTasks() {
  if (!gtasksOn() || !state.token) return;
  if (gtasks.running) { gtasks.again = true; return; }
  if (!gtasksTokenReady() && !(gtasks.auth.token && Date.now() < gtasks.auth.exp)) {
    const b = el('button', { type: 'button' }, 'Allow');
    b.addEventListener('click', () => gtasksSignIn().then(() => { gtasksNote(''); syncGoogleTasks(); }, (e) => gtasksNote(e.message)));
    gtasksNote('Google Tasks needs your permission to stay linked.', b);
    return;
  }
  gtasks.running = runGoogleTasksSync().then(() => gtasksNote(''), (e) => {
    if (/has not been used|is disabled|accessNotConfigured/i.test(e.message)) {
      const a = el('a', { href: 'https://console.cloud.google.com/apis/library/tasks.googleapis.com', target: '_blank', rel: 'noopener' }, 'Turn it on in Google Cloud');
      gtasksNote('The Google Tasks API is off for StediMail.', a);
    } else gtasksNote('Google Tasks: ' + e.message);
  }).finally(() => {
    gtasks.running = null;
    if (gtasks.again) { gtasks.again = false; syncGoogleTasks(); }
  });
}

// Soon after a task change (saveTasks calls this).
function gtasksSoon() {
  if (!gtasksOn()) return;
  clearTimeout(gtasks.timer);
  gtasks.timer = setTimeout(syncGoogleTasks, 1500);
}

async function runGoogleTasksSync() {
  const d = tasksData();
  const seen = store.get('gtasksSeen', { lists: {}, ours: [] });   // list id -> task ids at the last sync
  let changed = false;

  // Lists ↔ projects. General is the default list; one with a project's name is that project's; others become projects.
  const lists = await gtAll('/users/@me/lists');
  const def = await gt('/users/@me/lists/@default');
  const byId = new Map(lists.map((l) => [l.id, l]));
  const projects = taskProjects();
  const listOf = (name) => (name === GENERAL ? def.id : taskProject(name).gList);
  for (const p of projects) {
    const proj = taskProject(p.name);
    if (p.name === GENERAL) { if (proj.gList !== def.id) { proj.gList = def.id; changed = true; } continue; }
    if (proj.gList && byId.has(proj.gList)) {
      if (byId.get(proj.gList).title !== p.name) await gt(`/users/@me/lists/${proj.gList}`, { method: 'PATCH', body: { title: p.name } });   // renamed here
      continue;
    }
    const same = lists.find((l) => l.title === p.name && l.id !== def.id);
    const list = same || await gt('/users/@me/lists', { method: 'POST', body: { title: p.name } });
    if (!same) { lists.push(list); byId.set(list.id, list); }
    proj.gList = list.id;
    seen.ours = [...new Set([...seen.ours, list.id])];
    changed = true;
  }
  // A list StediTask made whose project is gone here: remove it on Google.
  const used = new Set(d.projects.map((p) => p.gList).filter(Boolean));
  for (const id of seen.ours) {
    if (used.has(id) || id === def.id) continue;
    if (byId.has(id)) await gt(`/users/@me/lists/${id}`, { method: 'DELETE' }).catch(() => {});
    byId.delete(id);
    delete seen.lists[id];
  }
  seen.ours = seen.ours.filter((id) => used.has(id));
  // A Google list with no project here (made on Google): a new project.
  for (const l of lists) {
    if (l.id === def.id || used.has(l.id) || !byId.has(l.id)) continue;
    if (Object.prototype.hasOwnProperty.call(seen.lists, l.id)) continue;   // its project was removed here (handled above)
    let name = l.title || 'Google list';
    while (taskProjects().some((p) => p.name.toLowerCase() === name.toLowerCase())) name += ' (Google)';
    const p = taskProject(name);
    p.own = true;
    p.gList = l.id;
    used.add(l.id);
    seen.ours = [...new Set([...seen.ours, l.id])];   // removing its project here removes the list on Google too
    changed = true;
  }

  // Tasks, list by list.
  for (const p of d.projects.filter((x) => x.gList && byId.has(x.gList) || x.name === GENERAL)) {
    const listId = listOf(p.name);
    if (!listId) continue;
    const remote = await gtAll(`/lists/${listId}/tasks?showCompleted=true&showHidden=true`);
    const remoteById = new Map(remote.map((r) => [r.id, r]));
    const before = new Set(seen.lists[listId] || []);
    const local = d.items.filter((t) => t.project === p.name);
    // A task that moved here from another project: off its old list.
    for (const t of local) {
      if (t.gId && t.gList && t.gList !== listId) {
        await gt(`/lists/${t.gList}/tasks/${t.gId}`, { method: 'DELETE' }).catch(() => {});
        delete t.gId; delete t.gHash; delete t.gUpdated;
        changed = true;
      }
    }
    // Deleted on Google: delete here. Deleted here: delete on Google.
    for (const t of [...local]) {
      if (t.gId && before.has(t.gId) && !remoteById.has(t.gId)) {
        d.items.splice(d.items.indexOf(t), 1);
        local.splice(local.indexOf(t), 1);
        changed = true;
      }
    }
    const localIds = new Set(local.map((t) => t.gId).filter(Boolean));
    for (const r of remote) {
      if (before.has(r.id) && !localIds.has(r.id)) {
        await gt(`/lists/${listId}/tasks/${r.id}`, { method: 'DELETE' }).catch(() => {});
        remoteById.delete(r.id);
      }
    }
    // Both sides of every pair, and the new ones.
    const cols = p.columns;
    for (const t of local) {
      const r = t.gId ? remoteById.get(t.gId) : null;
      if (!r) {   // new here (or its Google copy is gone without our knowing): add it on Google
        const made = await gt(`/lists/${listId}/tasks`, { method: 'POST', body: gtasksBody(t) });
        Object.assign(t, { gId: made.id, gList: listId, gUpdated: made.updated, gHash: gtasksHash(t) });
        changed = true;
        continue;
      }
      const localChanged = gtasksHash(t) !== t.gHash;
      const remoteChanged = r.updated !== t.gUpdated;
      if (localChanged) {   // this side wins when both changed
        const upd = await gt(`/lists/${listId}/tasks/${t.gId}`, { method: 'PATCH', body: gtasksBody(t) });
        Object.assign(t, { gUpdated: upd.updated, gHash: gtasksHash(t) });
        changed = true;
      } else if (remoteChanged) {
        t.title = r.title || t.title;
        t.notes = gtasksOutline(r.notes);
        const due = r.due ? r.due.slice(0, 10) : '';
        if (due !== (t.due || '')) { t.due = due; if (!due) { t.dueTime = ''; t.alarm = null; } }
        const done = r.status === 'completed';
        if (done !== isFinishedTask(t)) t.col = done ? cols[cols.length - 1] : cols[0];
        Object.assign(t, { gUpdated: r.updated, gHash: gtasksHash(t) });
        changed = true;
      }
    }
    for (const r of remote) {   // new on Google: add it here
      if (!remoteById.has(r.id) || localIds.has(r.id) || before.has(r.id) || !r.title) continue;
      const t = { id: crypto.randomUUID(), title: r.title, notes: gtasksOutline(r.notes), people: [], due: r.due ? r.due.slice(0, 10) : '',
        dueTime: '', alarm: null, project: p.name, col: r.status === 'completed' ? cols[cols.length - 1] : cols[0], added: Date.now(),
        gId: r.id, gList: listId, gUpdated: r.updated };
      t.gHash = gtasksHash(t);
      insertTaskByDate(t);
      changed = true;
    }
    seen.lists[listId] = d.items.filter((t) => t.project === p.name && t.gId).map((t) => t.gId);
  }
  store.set('gtasksSeen', seen);
  if (changed) {
    saveTasks(null);   // not an undo step
    if (tasks.open) renderTasks(); else render();
  }
}

function onKey(e) {
  // Ctrl+Z: undo the last change (in a text field or while writing, the field's own undo instead).
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z'
      && !e.target.closest?.('input, textarea, [contenteditable], #reader')) {
    e.preventDefault();
    undoLast();
    return;
  }
  // Ctrl+Shift+Z or Ctrl+Y: redo, in StediTask.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && ((e.shiftKey && e.key.toLowerCase() === 'z') || (!e.shiftKey && e.key.toLowerCase() === 'y'))
      && !e.target.closest?.('input, textarea, [contenteditable], #reader')) {
    e.preventDefault();
    redoLast();
    return;
  }
  // Typing in a field ignores shortcuts, except Esc inside the email window: it closes it (drafts are kept).
  const escInReader = e.key === 'Escape' && e.target.closest?.('#reader');
  if (e.target.closest?.('input, textarea, dialog') && !escInReader) return;
  if (e.key === 'Escape' && state.armedDelete) { disarmDelete(); return; }
  if (e.key === 'Escape' && $('#color-pop')) { closeColorPicker(); return; }
  if (e.key === 'Escape' && $('#menu')) { closeMenu(); return; }
  if (e.key === 'Escape' && document.body.classList.contains('reader-pop')) { e.preventDefault?.(); setReaderPop(false); return; }   // back to the side first
  if (e.key === 'Escape' && !$('#reader').hidden) {
    // Asks first while writing. The question opens once Esc is let go: opened during the press, Chrome gave
    // that same Esc to the question and shut it at once (Paul, 2026-11-19: "Esc doesn't work anymore").
    // Esc pressed inside an email's own page comes here as a plain { key, target } (no key events to wait for).
    if (typeof e.preventDefault !== 'function') { leaveThen(closeReader)(); return; }
    e.preventDefault();
    addEventListener('keyup', (u) => { if (u.key === 'Escape') leaveThen(closeReader)(); }, { once: true });
    return;
  }
  if (e.key === 'Escape' && state.selected.size) { clearSelection(); return; }
  // Delete / Backspace: the card under the mouse (highlighted) goes to Trash; else the focused card.
  if ((e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey && !e.altKey
      && !e.target.closest?.('#reader, [contenteditable]')) {        // never while typing a reply or message
    // The card under the pointer right now (":hover" lags after the board redraws, e.g. right after
    // the previous delete moved the next card up under the mouse), else the focused card.
    const under = state.pointer && document.elementFromPoint(state.pointer.x, state.pointer.y)?.closest('.card');
    const target = under || document.activeElement?.closest?.('.card');
    if (target) {
      e.preventDefault();
      // Two presses on purpose: the first marks the card, a second within 3 s moves it to Trash.
      const id = target.dataset.id;
      if (state.armedDelete?.id === id && Date.now() - state.armedDelete.at < 3000) {
        disarmDelete(); trashThread(id);
      } else {
        disarmDelete();
        target.classList.add('delete-armed');
        target.append(el('div', { class: 'delete-hint' }, 'Press Delete again to trash'));
        state.armedDelete = { id, at: Date.now(), timer: setTimeout(disarmDelete, 3000) };
      }
      return;
    }
  }
  const card = document.activeElement?.closest?.('.card');
  if (!card || e.ctrlKey || e.metaKey || e.altKey) return;
  const id = card.dataset.id;
  const col = Number(card.dataset.col);
  if (/^[1-9]$/.test(e.key) && Number(e.key) <= columns().length) {
    e.preventDefault();
    moveWithUndo(id, Number(e.key) - 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    leaveThen(() => openThread(id))();
  } else if (e.key === 'e') {
    archiveThread(id);
  } else if (e.key === 'u') {
    toggleRead(id);
  } else if (e.key === 'x') {
    toggleSelect(id);
  } else if (e.key === 'c') {
    e.preventDefault();
    openColorPicker(card, id);
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling';
    let next = card[step];
    while (next?.hidden) next = next[step];              // past the emails inside a closed nest
    next?.focus();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const target = document.querySelector(`.column[data-col="${col + (e.key === 'ArrowRight' ? 1 : -1)}"] .cards`);
    if (target?.children.length) {
      const idx = [...card.parentNode.children].indexOf(card);
      target.children[Math.min(idx, target.children.length - 1)].focus();
    }
  }
}

// Search suggestions, like Gmail's: with the box empty, recent searches and quick filters (Has attachment,
// Last 7 days, From me); while typing, a grey completion from recent searches (Tab accepts), matching
// emails (loaded ones at once, then Gmail's own search), and "All search results" (Enter).
state.suggestCache = new Map();
const QUICK_FILTERS = [['Has attachment', 'has:attachment'], ['Last 7 days', 'newer_than:7d'], ['From me', 'from:me']];
// Where to look (Paul, 2026-11-05). One at a time, so choosing another replaces it.
const SEARCH_PLACES = [['Search all mail', 'in:anywhere', 'Everything, including Spam and Trash'], ['Search sent', 'in:sent', 'Sent mail'], ['Search trash', 'in:trash', 'Trash']];
const SEARCH_PLACE = /(^|\s)in:(anywhere|sent|trash)(?=\s|$)/gi;

function rememberSearch(q) {
  q = (q || '').trim();
  if (!q) return;
  store.set('recentSearches', [q, ...store.get('recentSearches', []).filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 12));
}

function setupSearchSuggest() {
  const input = $('#search');
  const form = $('#search-form');
  const panel = el('div', { id: 'suggest', class: 'suggest', role: 'listbox', hidden: '' });
  const ghost = el('div', { class: 'search-ghost', 'aria-hidden': 'true' });
  form.append(panel, ghost);
  const cache = state.suggestCache;           // id -> summary for emails found by Gmail search
  let rows = [], active = -1, seq = 0, timer, completion = '';

  const close = () => { panel.hidden = true; rows = []; active = -1; setGhost(''); };
  const go = (q) => { close(); input.value = q; runSearch(q); };
  const setGhost = (rest) => {                // grey completion drawn right after what was typed
    completion = rest;
    if (!rest) { ghost.replaceChildren(); return; }
    const cs = getComputedStyle(input), r = input.getBoundingClientRect(), f = form.getBoundingClientRect();
    Object.assign(ghost.style, { left: r.left - f.left + 'px', top: r.top - f.top + 'px', width: r.width + 'px', height: r.height + 'px',
      font: cs.font, padding: cs.padding, borderWidth: cs.borderWidth, letterSpacing: cs.letterSpacing });
    ghost.replaceChildren(el('span', { class: 'typed' }, input.value), el('span', { class: 'rest' }, rest),
      el('kbd', { class: 'tab-hint' }, 'tab'));
  };
  const highlight = (text, q) => {            // bold the typed words, like Gmail
    const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    return i < 0 ? text : [text.slice(0, i), el('b', {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
  };
  const row = (iconName, main, extra, run) => {
    const r = el('div', { class: 'suggest-item', role: 'option' }, [el('span', { class: 'suggest-icon' }, icon(iconName)), ...[].concat(main), extra]);
    r.addEventListener('mousedown', (e) => { e.preventDefault(); run(); });   // before the box loses focus
    r.run = run;
    rows.push(r);
    return r;
  };
  const draw = (parts) => {
    rows = []; active = -1;
    panel.replaceChildren(...parts());
    panel.hidden = false;
  };
  const chips = () => el('div', { class: 'suggest-chips' }, [...SEARCH_PLACES.map(([label, op, title]) => {
    const b = el('button', { type: 'button', class: 'chip', title }, label);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); go(`${input.value.replace(SEARCH_PLACE, ' ').trim()} ${op}`.trim()); });
    return b;
  }), subjectChip(), ...QUICK_FILTERS.map(([label, op]) => {
    const b = el('button', { type: 'button', class: 'chip' }, label);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); go(`${input.value.trim()} ${op}`.trim()); });
    return b;
  })]);
  // Subject (Paul, 2026-12-09): with words typed, searches for them in subjects only; with the box empty, it
  // starts a subject search and waits for the words.
  const SUBJECT_OP = /(^|\s)subject:/i;
  const subjectChip = () => {
    const b = el('button', { type: 'button', class: 'chip', title: 'Look only in subject lines' }, 'Subject');
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (SUBJECT_OP.test(v)) return;
      const place = (v.match(SEARCH_PLACE) || []).join(' ').trim(), words = v.replace(SEARCH_PLACE, ' ').trim();
      if (words) { go(`subject:(${words}) ${place}`.trim()); return; }
      input.value = `${place} subject:`.trim();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new Event('input'));
    });
    return b;
  };
  const recents = () => store.get('recentSearches', []);
  const emailRow = (t, q) => row('mail',
    el('span', { class: 'suggest-text' }, [el('span', { class: 'suggest-label' }, highlight(t.subject, q)),
      el('span', { class: 'suggest-sub' }, highlight(t.people, q))]),
    el('span', { class: 'suggest-meta' }, [t.attachments ? icon('clip') : null, dateLabel(t.date)]),
    () => { close(); leaveThen(() => openThread(t.id))(); });
  const matches = (t, q) => {
    const subj = q.match(/(?:^|\s)subject:\(?([^)]*)\)?/);                        // a subject search: subjects only
    if (subj) { const words = subj[1].split(/\s+/).filter(Boolean); return !!words.length && words.every((w) => (t.subject || '').toLowerCase().includes(w)); }
    return [t.subject, t.people, t.snippet].some((x) => (x || '').toLowerCase().includes(q));
  };
  const localEmails = (q) => [...state.threads.values(), ...cache.values()].filter((t) => matches(t, q))
    .sort((a, b) => b.date - a.date).filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i).slice(0, 5);

  const showEmpty = () => draw(() => [chips(), ...recents().slice(0, 6).map((r) =>
    row('clock', el('span', { class: 'suggest-label' }, r), null, () => go(r)))]);
  const showTyping = (q, emails) => {
    const lq = q.toLowerCase();
    const recentHits = recents().filter((r) => r.toLowerCase().startsWith(lq) && r.toLowerCase() !== lq).slice(0, 3);
    setGhost(recentHits[0] ? recentHits[0].slice(q.length) : '');
    draw(() => [chips(),
      ...recentHits.map((r) => row('clock', el('span', { class: 'suggest-label' }, [el('b', {}, r.slice(0, q.length)), r.slice(q.length)]), null, () => go(r))),
      ...(emails.length ? [el('div', { class: 'suggest-sep' })] : []), ...emails.map((t) => emailRow(t, q)),
      el('div', { class: 'suggest-sep' }),
      row('search', el('span', { class: 'suggest-label' }, `All search results for “${q}”`), el('span', { class: 'suggest-meta' }, 'Press ENTER'), () => go(q))]);
  };

  input.addEventListener('focus', () => { if (!input.value.trim()) showEmpty(); });
  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearTimeout(timer);
    if (!q) { setGhost(''); showEmpty(); return; }
    const mine = ++seq;
    showTyping(q, localEmails(q.toLowerCase()));
    timer = setTimeout(async () => {                         // then ask Gmail, once typing pauses
      try {
        const r = await api(`/threads?q=${encodeURIComponent(q)}&maxResults=5${searchesSpamTrash(q) ? '&includeSpamTrash=true' : ''}`);
        if (mine !== seq) return;
        const found = [];
        await mapLimit(r.threads || [], 3, async (x) => {
          const t = state.threads.get(x.id) || cache.get(x.id) || summarize(await api(metadataPath(x.id)));
          cache.set(t.id, t); found.push(t);
        });
        if (mine !== seq || input.value.trim() !== q) return;
        const order = (r.threads || []).map((x) => x.id);
        found.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        showTyping(q, [...found, ...localEmails(q.toLowerCase())].filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i).slice(0, 5));
      } catch (e) { if (e instanceof AuthError) close(); }
    }, 300);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && completion) {                     // accept the grey completion
      e.preventDefault();
      input.value += completion;
      input.dispatchEvent(new Event('input'));
      return;
    }
    if (panel.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = rows.length;
      active = e.key === 'ArrowDown' ? (active + 1 >= n ? -1 : active + 1) : (active - 1 < -1 ? n - 1 : active - 1);
      rows.forEach((r, i) => r.classList.toggle('active', i === active));
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault(); rows[active].run();
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation(); close();
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
  form.addEventListener('submit', close);
}

function wireUi() {
  setupSearchSuggest();
  $('#col-picker').addEventListener('click', (e) => { e.stopPropagation(); openColumnPicker(); });
  // phones: folders open below the bar. --bar-bottom: where the bar ends on the page (below StediSuite's account
  // line too), so an open email starts under the bar instead of sliding beneath it (Paul, 2026-12-02).
  new ResizeObserver(barMeasure).observe($('.bar'));
  // Buttons coming and going (Tasks view, Install, Feedback, ...) change the room without resizing the bar.
  new MutationObserver(() => barMeasure()).observe($('.bar'), { subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  new MutationObserver(() => barMeasure()).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  addEventListener('resize', barMeasure);
  document.addEventListener('mousemove', (e) => { state.pointer = { x: e.clientX, y: e.clientY }; }, { passive: true });
  $('#btn-signin').addEventListener('click', signIn);
  $('#banner-btn').addEventListener('click', signIn);
  $('#btn-refresh').addEventListener('click', loadBoard);
  $('#btn-compose').addEventListener('click', leaveThen(() => openCompose()));
  $('#btn-report').addEventListener('click', openReport);
  $('#btn-menu').addEventListener('click', () => setSidebar(!state.sidebarOpen));
  $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch($('#search').value); });
  $('#search').addEventListener('keydown', (e) => { if (e.key === 'Escape') clearSearch(); });
  // The browser's built-in ✕ in the search box empties it without submitting.
  $('#search').addEventListener('search', () => { if (!$('#search').value) clearSearch(); });
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-tasks').addEventListener('click', () => (tasks.open ? closeTasks() : leaveThen(openTasks)()));
  // The app switch's other half: StediNote (Google Keep). The extension brings its window forward;
  // on the web it opens Keep in a tab (Paul, 2026-12-02).
  $('#btn-notes').addEventListener('click', leaveThen(async () => {
    // This page is left for Keep: an email being written whose "Save to drafts?" got Yes is saved first, or it
    // was lost with the page (Paul, 2026-12-09: a new email with only a photo vanished).
    await flushReplyDraft();
    if (window.stediGoNotes) { window.stediGoNotes(); return; }              // inside the StediSuite extension
    if (document.documentElement.dataset.stediSuite) {                        // the website, with StediSuite installed:
      sessionStorage.setItem('stediAway', '1');                               // StediNote in this same window, as in
      location.href = 'https://keep.google.com/#stedi-from-mail';             // StediSuite (Paul, 2026-12-02)
      return;
    }
    window.open('https://keep.google.com/', 'stedinote');
  }));
  $('#settings form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return;
    const result = readSettingsForm();
    if (result.error) {
      e.preventDefault();
      $('#set-error').textContent = result.error;
      return;
    }
    const removing = settings.columns.filter((n) => !result.cols.some((c) => c.orig === n));
    if (removing.length && !e.confirmedRemove) {   // removing columns asks first; then the save carries on
      e.preventDefault();
      askConfirm(`Remove ${removing.length === 1 ? `the “${removing[0]}” column` : `${removing.length} columns (${removing.join(', ')})`}?\n\nTheir emails stay in Gmail.`, 'Remove').then((yes) => {
        if (!yes) return;
        const again = new SubmitEvent('submit', { submitter: e.submitter, cancelable: true });
        again.confirmedRemove = true;
        $('#settings form').dispatchEvent(again);
        $('#settings').close();
      });
      return;
    }
    settings.barColor = $('#set-barcolor').value.toLowerCase() === DEFAULT_BAR ? null : $('#set-barcolor').value;
    store.set('barColor', settings.barColor);
    store.set('undoSend', Number($('#set-undosend').value));
    // Background: one choice for this browser, whoever is signed in (theme.js reads it before the page draws).
    try { localStorage.setItem('stedimail-theme', $('#set-theme').value); } catch {}
    setupChanged();
    document.documentElement.classList.toggle('light', $('#set-theme').value === 'light');
    store.set('stediTaskLink', $('#set-steditask').checked);
    window.stediGmailChoice?.set($('#set-gmail').checked);
    const gWas = gtasksOn();
    store.set('gtasksLink', $('#set-gtasks').checked);
    if ($('#set-gtasks').checked && !gWas) {   // from this click, so Google's window may open to ask
      gtasksSignIn().then(() => { toast('Linking StediTask to Google Tasks…'); syncGoogleTasks(); },
        (e) => { store.set('gtasksLink', false); toast('Google Tasks not linked: ' + e.message); });
    }
    applySettings(result);
  });
  // The color previews live; Cancel (or Esc) puts the saved one back.
  $('#set-barcolor').addEventListener('input', () => applyBarColor($('#set-barcolor').value));
  $('#set-barcolor-reset').addEventListener('click', () => { $('#set-barcolor').value = DEFAULT_BAR; applyBarColor(DEFAULT_BAR); });
  $('#settings').addEventListener('close', () => applyBarColor(settings.barColor));
  // A click outside the Settings window closes it, like Cancel (Paul, 2026-11-18). Only a press that starts
  // outside counts, so dragging out of a text box while selecting doesn't close it.
  $('#settings').addEventListener('pointerdown', (e) => {
    const dlg = $('#settings'), r = dlg.getBoundingClientRect();
    if (e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dlg.close();
  });
  // Enter in a column name would otherwise trigger the form's first button (Cancel).
  $('#set-columns').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  $('#set-add').addEventListener('click', () => {
    const row = columnRow('', null);
    $('#set-columns').append(row);
    row.querySelector('input').focus();
  });
  $('#set-signout').addEventListener('click', () => { $('#settings').close(); signOut(); });
  $('#set-rules').addEventListener('click', openGmailRules);
  $('#set-restore-tasks').addEventListener('click', () => { $('#settings').close(); restoreTasksCopy(); });
  $('#btn-setup-save').addEventListener('click', () => {
    const id = $('#setup-client').value.trim();
    if (!id) return;
    store.set('clientId', id);
    location.reload();
  });
  document.addEventListener('keydown', onKey);
  $('#btn-undo').addEventListener('click', undoLast);
  $('#btn-send-undo').addEventListener('click', undoHeldSend);
  $('#btn-redo').addEventListener('click', redoLast);
  for (const b of document.querySelectorAll('#task-views button')) b.addEventListener('click', () => setTaskView(b.dataset.view));
  $('#task-search').addEventListener('input', () => renderTasks());
  $('#task-search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; renderTasks(); } });
  $('#btn-downloads').addEventListener('click', (e) => { e.stopPropagation(); openDownloads(e.currentTarget); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.lastLoad > 60000) loadBoard();
    else watchMailbox();
  });
  addEventListener('focus', watchMailbox);
  for (const type of ['keydown', 'pointerdown', 'pointermove', 'wheel']) {
    addEventListener(type, () => { state.lastInput = Date.now(); }, { capture: true, passive: true });
  }
  setInterval(() => { if (document.visibilityState === 'visible') loadBoard(); }, REFRESH_MS);
  setInterval(watchMailbox, WATCH_MS);
  setInterval(linkStediTask, STEDITASK_MS);
  setInterval(checkTaskAlarms, TASK_ALARM_MS);
  setInterval(syncGoogleTasks, GTASKS_SYNC_MS);
  setTimeout(syncGoogleTasks, 5000);
  setTimeout(checkTaskAlarms, 3000);
  linkStediTask();
}

// ---------- setup backup ----------

// The person's setup is copied to the same hidden StediMail area of their Google Drive as their tasks, so
// uninstalling and reinstalling (or a new computer) brings it back (Paul, 2026-12-05). Only choices are
// copied, not caches or emails. It never asks Google by itself: it goes up and comes back only when the
// sign-in already includes that Drive area (it does once StediTask has been connected to Google).
const SETUP_FILE = 'stedisuite-setup.json';
const extStorage = () => (location.protocol === 'chrome-extension:' && globalThis.chrome?.storage) || null;

// Picture names in Notes live in the extension's own storage ('img:…' and the waiting list).
async function notesSetup() {
  const st = extStorage();
  if (!st) return null;
  const pick = (all) => Object.fromEntries(Object.entries(all || {}).filter(([k]) => k.startsWith('img:') || k === 'awaiting'));
  return { sync: pick(await st.sync.get(null).catch(() => ({}))), local: pick(await st.local.get(null).catch(() => ({}))) };
}

function setupChanged() {
  if (setupSync.restoring || !store.account || !store.get('setupChecked', false)) return;
  clearTimeout(setupSync.timer);
  setupSync.timer = setTimeout(() => pushSetup().catch(() => {}), SETUP_SAVE_MS);
}

// Picture names changed in Notes (the Keep tab) are sent up too, while StediMail is open.
extStorage()?.onChanged.addListener((ch) => { if (Object.keys(ch).some((k) => k.startsWith('img:'))) setupChanged(); });

async function setupFileId() {
  const id = store.get('setupFileId', null);
  if (id) return id;
  const q = encodeURIComponent(`name='${SETUP_FILE}'`);
  const { files = [] } = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`)).json();
  if (files[0]) store.set('setupFileId', files[0].id);
  return files[0]?.id || null;
}

async function pushSetup() {
  clearTimeout(setupSync.timer);
  if (!tasksTokenReady() || !store.get('setupChecked', false)) return;
  const saved = {};
  for (const k of SETUP_KEYS) {
    const v = localStorage.getItem(store.key(k));
    if (v != null) saved[k] = JSON.parse(v);
  }
  const body = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), settings: saved,
    theme: localStorage.getItem('stedimail-theme'), notes: await notesSetup() });
  let id = await setupFileId();
  if (id) {
    const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`,
      { method: 'PATCH', headers: { Authorization: 'Bearer ' + await tasksSignIn(), 'Content-Type': 'application/json' }, body });
    if (res.status === 404) { store.set('setupFileId', null); id = null; }
    else if (!res.ok) throw await driveError(res);
  }
  if (!id) {
    const form = new FormData();
    form.append('meta', new Blob([JSON.stringify({ name: SETUP_FILE, parents: ['appDataFolder'] })], { type: 'application/json' }));
    form.append('file', new Blob([body], { type: 'application/json' }));
    id = (await (await tasksFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', body: form })).json()).id;
    store.set('setupFileId', id);
  }
}

// At sign-in. A browser that already has this person's setup only sends it up. One with nothing yet (a
// new install or computer) first looks for a saved setup and puts it back; until that check has been
// made, nothing is sent, so an empty new install can't overwrite the saved setup.
// Returns true when a setup was put back (the page then reloads to use it).
async function checkSetup() {
  if (store.get('setupChecked', false)) { pushSetup().catch(() => {}); return false; }
  // Set up before this backup existed: what's here is the setup.
  if (!store.get('setupFresh', false) && store.get('columns', null) != null) {
    store.set('setupChecked', true); pushSetup().catch(() => {}); return false;
  }
  store.set('setupFresh', true);                   // stays new until the check below has been made
  if (!tasksTokenReady()) return false;            // try again at the next sign-in
  try {
    const id = await setupFileId();
    if (!id) { store.set('setupChecked', true); return false; }
    const saved = await (await tasksFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).json();
    setupSync.restoring = true;
    for (const [k, v] of Object.entries(saved.settings || {})) if (SETUP_KEYS.has(k)) store.set(k, v);
    if (saved.theme) try { localStorage.setItem('stedimail-theme', saved.theme); } catch {}
    const st = extStorage();
    if (st && saved.notes) {
      await st.sync.set(saved.notes.sync || {}).catch(() => st.local.set(saved.notes.sync || {}));
      await st.local.set(saved.notes.local || {}).catch(() => {});
    }
    setupSync.restoring = false;
    store.set('setupChecked', true);
    sessionStorage.setItem('setupRestored', '1');
    return true;
  } catch { setupSync.restoring = false; return false; }
}

async function start() {
  // Who actually signed in? A different account than the settings just loaded: load theirs instead, before
  // anything can touch their Gmail. (The sign-in is kept for this tab, so the reload doesn't ask again.)
  let email;
  try {
    email = (await api('/profile')).emailAddress;
  } catch (e) {
    if (!(e instanceof AuthError)) toast(e.message);
    return;
  }
  if (email !== state.me) {
    store.set('email', email);
    if (store.get('email', '') === email) { location.reload(); return; }
    state.me = email;           // this browser isn't saving anything: carry on with an empty board
    settings.columns = [];
    settings.columnLabels = {};
    settings.columnsSaved = false;
  }
  if (await checkSetup()) { location.reload(); return; }
  if (sessionStorage.getItem('setupRestored')) {
    sessionStorage.removeItem('setupRestored');
    setTimeout(() => toast('Your StediMail setup was brought back from your Google account.'), 1500);
  }
  document.title = `StediMail - ${email}`;   // installed windows show this in their title bar
  applyColumnWidth(settings.colWidth);
  applyReaderWidth(settings.readerWidth);
  markDownloads(store.get('downloadsUnseen', false));
  setupReaderResize();
  setupCopyFloat();
  show('board');
  drawSaved();
  // The extension's first start (nothing remembered yet) is slow: say so until the board is in (Paul, 2026-11-16).
  const firstStart = location.protocol === 'chrome-extension:' && !state.threads.size
    ? el('div', { class: 'first-start', role: 'status' }, [
      el('strong', {}, 'Setting up StediMail'),
      el('span', {}, 'The first start-up takes up to 30 seconds while your conversations load. After this it opens in a few seconds.')])
    : null;
  if (firstStart) document.body.append(firstStart);
  try { await loadBoard(); } finally { firstStart?.remove(); }
}

// ---------- auto-update ----------

// deploy.sh stamps index.html with ?v=<version>. Poll for a newer stamp and
// reload when it won't disrupt anything; otherwise offer a Reload button.
const VERSION = /[?&]v=(\d+)/.exec(document.querySelector('script[src*="app.js"]')?.src || '')?.[1];
let updateReady = false;

function canReloadQuietly() {
  if (state.dragging || state.addingColumn || state.typingCardLabel || state.selected.size || state.search) return false;
  if (!$('#reader').hidden || $('#menu') || $('#color-pop') || $('#status').textContent) return false;
  return ![...document.querySelectorAll('input, textarea')].some((f) =>
    (f.type !== 'checkbox' && f.value && f === document.activeElement) || (f.tagName === 'TEXTAREA' && f.value.trim()));
}

async function checkForUpdate() {
  if (!VERSION) return;
  try {
    // cache: 'reload' also refreshes the browser's cached page, so reload() gets the new one.
    const html = await (await fetch('./', { cache: 'reload' })).text();
    const live = /app\.js\?v=(\d+)/.exec(html)?.[1];
    if (!live || live <= VERSION) return;
    if (canReloadQuietly()) { location.reload(); return; }
    if (!updateReady) {
      updateReady = true;
      showUpdateButton();
      setInterval(showUpdateButton, 2000);
    }
  } catch {} // offline or Pages hiccup: try again next time
}

// Stays in the top bar until used, rather than a message that goes away (Paul, 2026-11-05). It waits while
// an email is being written, so a click can't throw away what's in the box.
function isWritingEmail() {
  const reader = $('#reader');
  return [...reader.querySelectorAll('.reply-editor')].some((e) => e.innerText.trim())
    || [...reader.querySelectorAll('.compose input')].some((f) => f.value.trim())
    || !!reader.querySelector('.reply-files .chip');
}

function showUpdateButton() {
  $('#btn-update').hidden = !updateReady || isWritingEmail();
}

function watchForUpdates() {
  // The service worker is what lets the browser offer "Install StediMail".
  navigator.serviceWorker?.register('sw.js').catch(() => {});
  setupInstallButton();
  $('#btn-update').addEventListener('click', () => location.reload());
  if (!VERSION) return;
  setInterval(checkForUpdate, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
  addEventListener('focus', checkForUpdate);
}

// ---------- Guided Inbox Cleanup ----------
// Suggests senders whose Inbox mail looks like bulk junk; nothing is touched until the user chooses and
// confirms. Rules only, no AI (Paul, 2026-11-12: the person reviews each card, so they are the check).
// Each sender group goes through these steps, and each step can only make it safer:
//  1. group the Inbox by sender address
//  2. hard no: replied to, a contact or someone written to (except a no-reply address), on the board,
//     nested, snoozed → the whole sender is left alone
//  3. kept emails: starred, Important (bulk mail: only the last 2 weeks), other labels, attachments,
//     legal/money/medical/travel/security words in the subject, government mail that isn't a
//     subscription, a no-reply contact's last 2 weeks → those emails stay; the rest of the group carries on
//  4. junk score from unsubscribe header, Gmail category, never opened, volume, age; the last week's
//     emails don't count toward it, but go with the sender if it's chosen
//  5. a sender whose name or address sounds sensitive, or is a government address, gets a ⚠ warning,
//     and Trash all skips it
//  6. the user picks Trash, Unsubscribe (also trashes) or Spam per sender, and confirms
// Made more thorough 2026-11-13 (Paul): his scan of 25,503 emails found 5 senders, mostly because Gmail
// marks lots of bulk mail Important and one starred email kept a whole sender out.
// Moved mail gets a hidden label per run, so "Restore all" brings back exactly that run, even later.
const CLEANUP_PREFIX = 'StediSuite/Cleanup/';
const CLEANUP_RECENT_DAYS = 7;
const CLEANUP_KEEP_DAYS = 14;          // bulk mail marked Important, and a no-reply contact's mail: kept this long
const CLEANUP_OLD_DAYS = 90;
const CLEANUP_NOREPLY = /no[-_.]?reply|do[-_.]?not[-_.]?reply/i;
const cleanupNoReply = (addr) => CLEANUP_NOREPLY.test(addr.split('@')[0] || '');
// Automated alert senders (usbank@notifications.usbank.com, alerts@…): bulk mail whose subjects say
// "payment" or "deposit" without being records. Older than a week they can go (Paul, 2026-11-13).
const CLEANUP_ALERTS = /(^|[.@_-])(notifications?|alerts?)([.@_-]|$)/i;
const cleanupAlerts = (addr) => CLEANUP_ALERTS.test(addr);
// …except tax and fraud alerts, which stay for 2 months (Paul, 2026-11-13).
const CLEANUP_ALERT_KEEP = /\b(1098|1099|w-?2|tax|fraud|dispute|legal)/i;
const CLEANUP_ALERT_KEEP_DAYS = 60;
// Newsletters (an unsubscribe link, not an alert sender): only the last month is current; older ones are
// always suggested and start chosen for Trash (Paul, 2026-11-13: "if you see newsletter get rid of it").
const CLEANUP_NEWSLETTER_DAYS = 30;
// An email that says it is itself an ad, usually in its small print. Not "unsubscribe from promotional emails",
// which bills say too.
const CLEANUP_PROMO = /\bthis is an? [^.\n]{0,40}?(promotional|marketing|advertising) (message|e-?mail|communication)|\bthis (e-?mail|message) is an? (advertisement|promotion(al)? (message|e-?mail)|ad)\b/i;
// Automated account-security notices (login alerts, codes, password changes) only matter for a while:
// the last 30 days stay, older ones can go (Paul, 2026-11-13: Facebook's "Did you just log in…").
const CLEANUP_SECURITY = /security code|verification code|confirmation code|login code|one-time|\b2fa\b|\blog ?in|\bsign[- ]?in|password|\bverify|new device|unusual|suspicious|was this you|is this you|\bcode\b/i;
const CLEANUP_SECURITY_DAYS = 30;
const cleanupAutomated = (t) => t.unsub || cleanupNoReply(t.addr) || cleanupAlerts(t.addr) || /^(security|accounts?)[@._-]/i.test(t.addr);
// A medical office's or insurer's emails about paying or seeing a bill: only the last month is kept
// (Paul, 2026-11-13). Their other emails (results, appointments, claims) keep the usual protection.
const CLEANUP_MEDICAL = /health|medical|clinic|hospital|doctor|physician|dental|dentist|pharmacy|psychiatr|therap|patient|mednet|urgent ?care|radiology|labcorp|quest ?diag/i;
const CLEANUP_BILLING = /\b(bill|billing|statement|payment|pay|paid|balance|invoice|charged?|amount due|autopay)\b/i;
const CLEANUP_MEDICAL_BILL_DAYS = 30;
const cleanupMedical = (name, addr) => CLEANUP_MEDICAL.test(`${name} ${addr}`) || CLEANUP_HEALTH_DOMAIN.test(addr);
// Senders where only the newest few matter: those stay, and the rest can go even if marked Important
// or from this week (Paul, 2026-11-13: "in reddit we only need to keep the last five notifications").
// Paul, 2026-11-13: American Express, only the newest 4 (this month's and last month's statement and reminder).
// For these senders subject words stop counting too, except tax forms, anything to sign, fraud and disputes.
// [sender, how many newest to keep, and optionally: only if from the last N days].
// Social media: the newest 2, and only from the last week (Paul, 2026-11-13). A sender counts as social
// media if its address is on this list or Gmail files most of its mail under Social.
const CLEANUP_SOCIAL = /@(.+\.)?(twitter|x|facebook|facebookmail|instagram|threads|linkedin|tiktok|pinterest|reddit|redditmail|snapchat|nextdoor|quora|tumblr|discord|discordapp|bsky|youtube|meetup|flickr|vk|telegram|whatsapp)\.(com|net|org|app|social)$/i;
const CLEANUP_KEEP_NEWEST = [[CLEANUP_SOCIAL, 2, 7], [/@(.+\.)?americanexpress\.com$/i, 4]];
const cleanupKeepNewest = (addr) => CLEANUP_KEEP_NEWEST.find(([re]) => re.test(addr))?.[1] || 0;
const cleanupKeepNewestDays = (addr) => CLEANUP_KEEP_NEWEST.find(([re]) => re.test(addr))?.[2] || 0;
// Senders whose emails carry a due date: the scan reads these emails' text, and one whose due date passed
// more than 30 days ago can go even if its subject sounds important (Paul, 2026-11-13: Paychex).
// One whose due date is closer, or still ahead, is kept.
// A sender silent this long is likely a former provider (Paul, 2026-11-13: Oscar, no longer his insurer): its
// emails are no longer held back by subject words, except tax forms. Current providers keep writing, so stay protected.
const CLEANUP_SILENT_DAYS = 182;
const CLEANUP_TAX_FORMS = /\b(1095|1098|1099|w-?2|tax)/i;
const CLEANUP_DUE_SENDERS = /@(.+\.)?paychex\.com$/i;
const CLEANUP_DUE_PAST_DAYS = 30;
// Those senders' emails older than 30 days can go too, except tax forms and anything to sign (Paul, 2026-11-13).
const CLEANUP_DUE_SENDER_DAYS = 30;
const CLEANUP_KEEP_FOREVER = /\b(w-?2|w-?3|w-?4|1095|1098|1099|form 94[0-5]|tax)\b|\bsign(?![- ]?(in|on|up)\b)|signature|amendment|docusign/i;
const CLEANUP_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// The first due date in an email's text, as ms, or null. A date without a year takes the email's year.
function cleanupDueDate(text, sentAt) {
  const date = '(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?|(\\d{4})-(\\d{2})-(\\d{2})'
    + '|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?';
  const re = new RegExp('\\b(?:(?:due|deadline)(?:\\s+date)?(?:[^.\\n]{0,60}?\\b(?:is|was|of))?|(?:pay|print|submit|complete|file|approve|sign)\\w*[^.\\n]{0,40}?\\bby)'
    + '\\b[\\s:,-]*(?:on\\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?(?:' + date + ')', 'i');
  const m = re.exec(text);
  if (!m) return null;
  const sent = new Date(sentAt);
  let y, mo, d;
  if (m[1]) { mo = +m[1] - 1; d = +m[2]; y = m[3] ? +m[3] : null; }
  else if (m[4]) { y = +m[4]; mo = +m[5] - 1; d = +m[6]; }
  else { mo = CLEANUP_MONTHS.indexOf(m[7].toLowerCase()); d = +m[8]; y = m[9] ? +m[9] : null; }
  if (y != null && y < 100) y += 2000;
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  let due = new Date(y ?? sent.getFullYear(), mo, d).getTime();
  if (y == null && due < sentAt - 180 * 864e5) due = new Date(sent.getFullYear() + 1, mo, d).getTime();   // "due Jan 5" sent in December
  return due;
}
const CLEANUP_MIN_SCORE = 4;
const CLEANUP_PACE_MS = 40;           // 25 emails a second = 7,500 of Gmail's 15,000 units a minute
const CLEANUP_SENSITIVE = new RegExp([
  'invoice', 'receipt', 'statement', 'tax', '1099', 'w-2', 'irs\\b', 'refund', 'payment', 'paid', 'deposit', 'bank',
  'court', 'legal', 'attorney', 'lawyer', 'lawsuit', '\\bv\\.', 'subpoena', 'notice of',
  'medical', 'doctor', 'clinic', 'hospital', 'appointment', 'prescription', 'pharmacy', 'lab result', 'insurance', 'claim', 'medicare',
  'security code', 'verification code', 'verify', 'password', 'sign-in', 'sign in', 'login', '2fa', 'one-time',
  'booking', 'reservation', 'itinerary', 'ticket', 'flight', 'boarding', 'confirmation',
  'order #', 'order number', 'your order', 'shipped', 'delivered',
  'lease', 'contract', 'agreement', 'amendment', 'print and sign', 'signature', 'docusign', 'government', 'dmv', 'social security',
].join('|'), 'i');
// Health insurers whose address doesn't say so.
const CLEANUP_HEALTH_DOMAIN = /@(.+\.)?(hioscar|oscarhealth|anthem|aetna|cigna|uhc|kaiserpermanente|kp|bcbs[a-z]*|humana|centene|ambetter|molinahealthcare|healthnet)\.(com|org)$/i;
// A sender whose name or address sounds like health, insurance, money or legal is still shown, with a warning,
// and the Tick all buttons skip it: it's only ever ticked on purpose (Paul, 2026-11-12: an old insurer is
// fair to clear out). The address counts too: "mercuryinsurance.com", "hioscar.com".
const CLEANUP_SENDER_WORDS = new RegExp(CLEANUP_SENSITIVE.source + '|health|insur|medicaid', 'i');
// A medical-sounding sender whose every email has an unsubscribe link is a marketing list (Hone Health, a
// hospital's newsletter), not a medical office: patient mail doesn't carry one (Paul, 2026-11-13).
const CLEANUP_MEDICAL_WORD = /health|medical|clinic|hospital|doctor|pharmacy|prescription|lab result|appointment/i;
function cleanupWarn(g) {
  const list = g.all.length > 0 && g.all.every((t) => t.unsub);
  if (CLEANUP_HEALTH_DOMAIN.test(g.addr)) return 'Looks like a health insurer.';
  if (cleanupMedical(g.name, g.addr) && !list) return 'Looks like a medical office.';
  if (CLEANUP_SENSITIVE_DOMAIN.test(g.addr.split('@')[1] || '')) return 'A government address.';
  const m = `${g.name} ${g.addr}`.match(CLEANUP_SENDER_WORDS);
  if (m && list && CLEANUP_MEDICAL_WORD.test(m[0])) return null;
  return m ? `The sender mentions \u201c${m[0].toLowerCase()}\u201d.` : null;
}
const CLEANUP_SENSITIVE_DOMAIN = /\.(gov|mil)$|(^|\.)(irs|ssa|courts?|uscourts)\./i;

const cleanup = { scan: null, stopped: false };

const cleanupNever = () => new Set(store.get('cleanupNever', []));
const cleanupRuns = () => store.get('cleanupRuns', []);

// One Gmail call for the scan. If Gmail says "slow down", wait a minute and carry on instead of failing.
async function cleanupApi(path, note) {
  for (let tries = 0; ; tries++) {
    try { return await api(path); } catch (e) {
      if (e instanceof AuthError || tries >= 3 || !/quota|rate limit|too many/i.test(e.message)) throw e;
      note?.('Gmail asked StediMail to slow down. Waiting a minute, then carrying on…');
      await sleep(60_000);
    }
  }
}

function cleanupThread(t) {
  const msgs = t.messages || [];
  const labels = new Set(msgs.flatMap((m) => m.labelIds || []));
  const first = msgs.find((m) => (m.labelIds || []).includes('INBOX')) || msgs[0] || {};
  const from = header(first, 'from');
  const subject = header(msgs[0] || {}, 'subject') || '(no subject)';
  const me = (state.me || '').toLowerCase();
  return {
    id: t.id,
    msgIds: msgs.map((m) => m.id),
    addr: addrOf(from),
    name: displayName(from) || addrOf(from),
    subject,
    date: Math.max(0, ...msgs.map((m) => Number(m.internalDate || 0))),
    labels,
    unsub: msgs.some((m) => header(m, 'list-unsubscribe')),
    unsubWay: (() => { for (const m of msgs) { const l = header(m, 'list-unsubscribe'); if (!l) continue;
      const links = [...l.matchAll(/<([^>]+)>/g)].map((x) => x[1].trim());
      const web = links.find((u) => /^https:\/\//i.test(u)), mail = links.find((u) => /^mailto:/i.test(u));
      if (web || mail) return { web, mail, oneClick: !!web && /one-click/i.test(header(m, 'list-unsubscribe-post')) }; } return null; })(),
    fromMe: msgs.some((m) => (m.labelIds || []).includes('SENT') || sameMailbox(addrOf(header(m, 'from')), me)),
    attachments: msgs.some((m) => /multipart\/mixed/i.test(header(m, 'content-type'))),
    size: msgs.reduce((n, m) => n + (m.sizeEstimate || 0), 0),
    unread: msgs.every((m) => (m.labelIds || []).includes('UNREAD')),
  };
}

// Why a whole sender is left alone (step 2), or null.
function cleanupVeto(t, contacts) {
  const boardIds = new Set(Object.values(state.labelIds || {}));
  if (t.fromMe) return 'you replied';
  // Gmail saves no-reply addresses as contacts too; those senders go on, keeping their last 2 weeks (step 3).
  if (contacts.has(t.addr) && !cleanupNoReply(t.addr)) return 'in your contacts or you’ve emailed them';
  for (const l of t.labels) {
    if (boardIds.has(l)) return 'on your board';
    if (l === state.nestFlagId || state.nestParents?.has(l)) return 'nested';
    if (l === state.snoozeFlagId || state.snoozeIds?.has(l)) return 'snoozed';
  }
  return null;
}

// Why one email stays out of the group (step 3), or null. Emails from the last week that pass this
// don't count toward the junk score but go with the sender if it's chosen (Paul, 2026-11-13).
function cleanupKeep(t, now, contacts, newestOnly = false, silent = false) {
  const age = now - t.date;
  const alerts = cleanupAlerts(t.addr);
  const bulk = t.unsub || cleanupNoReply(t.addr) || alerts;
  const newsletter = t.unsub && !alerts;
  if (t.labels.has('STARRED')) return 'starred';                      // just this email, not the whole sender (Paul, 2026-11-13)
  if (newestOnly) {                                                     // past a keep-the-newest sender's newest few
    if ([...t.labels].some((l) => l.startsWith('Label_'))) return 'has a label';
    if (t.attachments) return 'has an attachment';                     // could be a statement PDF
    if (CLEANUP_KEEP_FOREVER.test(t.subject) || /fraud|dispute/i.test(t.subject)) return 'tax, signing or fraud';
    return null;
  }
  if (CLEANUP_DUE_SENDERS.test(t.addr)) {                              // Paychex
    if ([...t.labels].some((l) => l.startsWith('Label_'))) return 'has a label';
    if (t.attachments) return 'has an attachment';
    if (CLEANUP_KEEP_FOREVER.test(t.subject)) return 'tax form or something to sign';
    if (t.due != null && now - t.due <= CLEANUP_DUE_PAST_DAYS * 864e5) return 'due date not yet 30 days past';
    if (age < CLEANUP_DUE_SENDER_DAYS * 864e5) return 'from the last month';
    return null;
  }
  if (cleanupMedical(t.name || '', t.addr) && CLEANUP_BILLING.test(t.subject)) {
    if (age < CLEANUP_MEDICAL_BILL_DAYS * 864e5) return 'medical bill from the last month';
    if ([...t.labels].some((l) => l.startsWith('Label_'))) return 'has a label';
    if (t.attachments) return 'has an attachment';
    return null;
  }
  if (alerts && age < CLEANUP_RECENT_DAYS * 864e5) return 'alert from the last week';
  if (alerts && age < CLEANUP_ALERT_KEEP_DAYS * 864e5 && CLEANUP_ALERT_KEEP.test(t.subject)) return 'tax or fraud alert, last 2 months';
  if (cleanupAutomated(t) && CLEANUP_SECURITY.test(t.subject)) {
    if (age < CLEANUP_SECURITY_DAYS * 864e5) return 'security notice from the last month';
    if ([...t.labels].some((l) => l.startsWith('Label_'))) return 'has a label';
    return null;
  }
  if (newsletter && age < CLEANUP_NEWSLETTER_DAYS * 864e5) return 'newsletter from the last month';
  if (t.promo) return [...t.labels].some((l) => l.startsWith('Label_')) ? 'has a label' : null;   // says it's an ad
  // Gmail marks lots of bulk mail Important by itself: for bulk mail only the last 2 weeks stay (Paul, 2026-11-13).
  if (t.labels.has('IMPORTANT') && !newestOnly && (!bulk || (!alerts && age < CLEANUP_KEEP_DAYS * 864e5))) return 'marked Important';
  if ([...t.labels].some((l) => l.startsWith('Label_'))) return 'has a label';
  // Newsletters with pictures look like they carry attachments to the metadata StediMail reads (WalletHub).
  if (t.attachments && !newsletter) return 'has an attachment';
  if (silent && CLEANUP_TAX_FORMS.test(t.subject)) return 'tax form';
  const word = !alerts && !silent && t.subject.match(CLEANUP_SENSITIVE);
  if (word) return `looks important (\u201c${word[0].toLowerCase()}\u201d)`;     // the sender's name and address give a warning instead
  // Official government mail stays; their subscription mail (it has an unsubscribe link) doesn't (Paul, 2026-11-13).
  if (CLEANUP_SENSITIVE_DOMAIN.test(t.addr.split('@')[1] || '') && !t.unsub) return 'government sender';
  if (contacts.has(t.addr) && age < CLEANUP_KEEP_DAYS * 864e5) return 'no-reply contact, last 2 weeks';
  return null;
}

// Junk score (step 4) and the plain-words reasons behind it.
function cleanupScore(list, now) {
  const share = (f) => list.filter(f).length / list.length;
  let score = 0;
  const why = [];
  if (share((t) => t.unsub) >= .5) { score += 2; why.push('has an unsubscribe link'); }
  else if (list.length && cleanupAlerts(list[0].addr)) { score += 2; why.push('automated alerts'); }
  const promo = share((t) => t.labels.has('CATEGORY_PROMOTIONS') || t.labels.has('CATEGORY_SOCIAL'));
  const upd = share((t) => t.labels.has('CATEGORY_UPDATES') || t.labels.has('CATEGORY_FORUMS'));
  if (promo >= .5) { score += 2; why.push('Gmail files it as Promotions/Social'); }
  else if (upd >= .5) { score += 1; why.push('Gmail files it as Updates'); }
  const unread = share((t) => t.unread);
  if (unread === 1) { score += 2; why.push(list.length > 1 ? 'you never opened any' : 'never opened'); }
  else if (unread >= .8) { score += 1; why.push('you rarely open them'); }
  if (list.length >= 5) score += 1;
  if (list.length >= 20) { score += 1; why.push('lots of them'); }
  if (share((t) => now - t.date > CLEANUP_OLD_DAYS * 864e5) >= .5) { score += 1; why.push('mostly older than 3 months'); }
  return { score, why };
}

async function cleanupRunScan(note, progress) {
  const now = Date.now();
  const ids = [];
  let page = '';
  do {
    const r = await cleanupApi(`/messages?labelIds=INBOX&maxResults=500${page ? '&pageToken=' + page : ''}`, note);
    for (const m of r.messages || []) ids.push(m.id);
    page = r.nextPageToken || '';
    progress(`Listing your Inbox… ${ids.length.toLocaleString()}`);
  } while (page && !cleanup.stopped);

  // One email at a time (half the Gmail cost of a whole conversation), a few at once, at a steady pace.
  const path = (id) => `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`
    + '&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post&metadataHeaders=Content-Type';
  const threads = [];
  let done = 0, nextSlot = Date.now();
  await mapLimit(ids, 4, async (id) => {
    if (cleanup.stopped) return;
    const wait = nextSlot - Date.now();
    nextSlot = Math.max(nextSlot, Date.now()) + CLEANUP_PACE_MS;
    if (wait > 0) await sleep(wait);
    if (cleanup.stopped) return;
    try {
      const m = await cleanupApi(path(id), note);
      threads.push(cleanupThread({ id: m.threadId, messages: [m] }));
    } catch (e) { if (e instanceof AuthError) throw e; }
    done++;
    if (done % 20 === 0 || done === ids.length) {
      const left = Math.ceil((ids.length - done) * CLEANUP_PACE_MS / 60000);
      progress(`Reading ${done.toLocaleString()} of ${ids.length.toLocaleString()} emails… ${left > 1 ? `about ${left} minutes left` : 'almost done'}`, done / ids.length);
    }
  });

  // Some emails need their text read, not just the subject: a few at once, at half the usual pace.
  const readBodies = async (list, label, use) => {
    let read = 0;
    await mapLimit(list, 4, async (t) => {
      if (cleanup.stopped) return;
      const wait = nextSlot - Date.now();
      nextSlot = Math.max(nextSlot, Date.now()) + CLEANUP_PACE_MS * 2;    // a full email costs twice as much
      if (wait > 0) await sleep(wait);
      try {
        const m = await cleanupApi(`/messages/${t.msgIds[0]}?format=full`, note);
        const plain = findPart(m.payload, 'text/plain'), html = findPart(m.payload, 'text/html');
        const body = plain ? decodePart(plain) : html ? decodeEntities(decodePart(html).replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')) : '';
        use(t, `${t.subject}\n${m.snippet || ''}\n${body}`.replace(/[ \t\u00a0]+/g, ' '));
      } catch (e) { if (e instanceof AuthError) throw e; }
      progress(`${label}… ${++read} of ${list.length}`, read / list.length);
    });
  };

  // Due-date senders: read each email's text for its due date (Paul, 2026-11-13).
  await readBodies(threads.filter((t) => CLEANUP_DUE_SENDERS.test(t.addr)), 'Looking for due dates',
    (t, text) => { t.due = cleanupDueDate(text, t.date); });

  progress('Checking your contacts…');
  const contacts = new Set((await loadContacts()).map((c) => c.addr));
  const never = cleanupNever();

  // Bulk emails held back only by their subject, a picture "attachment" or Gmail's Important mark: read them,
  // and one that calls itself promotional or an advertisement loses that protection (Paul, 2026-11-13: AT&T
  // says "This is an AT&T promotional message." at the bottom).
  const vetoed = new Set(threads.filter((t) => never.has(t.addr) || cleanupVeto(t, contacts)).map((t) => t.addr));
  const soft = /^(looks important|has an attachment|marked Important)/;
  await readBodies(threads.filter((t) => t.unsub && !vetoed.has(t.addr) && soft.test(cleanupKeep(t, now, contacts) || '')),
    'Checking which held-back emails are ads', (t, text) => { t.promo = CLEANUP_PROMO.test(text); });

  const bySender = new Map();
  for (const t of threads) {
    if (!t.addr) continue;
    if (!bySender.has(t.addr)) bySender.set(t.addr, { addr: t.addr, name: t.name, all: [] });
    bySender.get(t.addr).all.push(t);
  }

  const skipped = {};
  const leftAlone = [];                                 // the senders, so the biggest can be shown with their reason
  const skip = (why, g) => {
    skipped[why] = (skipped[why] || 0) + 1;
    if (g) leftAlone.push({ name: g.name, addr: g.addr, n: g.all.length, why });
  };
  const groups = [];
  for (const g of bySender.values()) {
    if (never.has(g.addr)) { skip('you said not trash before', g); continue; }
    const veto = g.all.map((t) => cleanupVeto(t, contacts)).find(Boolean);
    if (veto) { skip(veto, g); continue; }
    g.kept = [];
    g.threads = [];
    g.recent = [];
    const keepWhy = g.keepWhy = {};                      // shown on the card (Paul, 2026-11-13)
    const social = !cleanupKeepNewest(g.addr) && g.all.filter((t) => t.labels.has('CATEGORY_SOCIAL')).length / g.all.length >= .5;
    const newest = social ? 2 : cleanupKeepNewest(g.addr);
    const order = newest ? [...g.all].sort((a, b) => b.date - a.date) : g.all;
    g.silent = now - Math.max(...g.all.map((t) => t.date)) > CLEANUP_SILENT_DAYS * 864e5;
    const newestDays = social ? 7 : cleanupKeepNewestDays(g.addr);
    for (const [i, t] of order.entries()) {
      const fresh = !newestDays || now - t.date < newestDays * 864e5;
      const k = i < newest && fresh ? `one of the newest ${newest}${newestDays ? ` from the last ${newestDays === 7 ? 'week' : newestDays + ' days'}` : ''}`
        : cleanupKeep(t, now, contacts, newest > 0, g.silent);
      if (k) { keepWhy[k] = (keepWhy[k] || 0) + 1; g.kept.push(t); }
      else (now - t.date < CLEANUP_RECENT_DAYS * 864e5 ? g.recent : g.threads).push(t);
    }
    if (!g.threads.length) {
      if (g.recent.length) keepWhy['newer than a week'] = g.recent.length;
      skipped['only recent or important-looking emails'] = (skipped['only recent or important-looking emails'] || 0) + 1;
      leftAlone.push({ name: g.name, addr: g.addr, n: g.all.length, why: 'every email kept out: ' + Object.entries(keepWhy).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n} ${w}`).join(', ') });
      continue;
    }
    const { score, why } = cleanupScore(g.threads, now);
    g.newsletter = !cleanupAlerts(g.addr) && g.threads.filter((t) => t.unsub).length / g.threads.length >= .5;
    g.medicalBills = cleanupMedical(g.name, g.addr) && g.threads.every((t) => CLEANUP_BILLING.test(t.subject));
    if (score < CLEANUP_MIN_SCORE && !g.newsletter && !g.medicalBills) { skip('doesn’t look like bulk mail', g); continue; }
    g.score = score;
    g.warn = cleanupWarn(g);
    g.why = g.silent ? [...why, 'nothing from them in 6 months'] : why;
    g.threads = [...g.threads, ...g.recent].sort((a, b) => b.date - a.date);   // this week's go too if chosen
    groups.push(g);
  }

  // Have you ever written to them? Contacts can be off, so ask Gmail directly for the candidates.
  let n = 0;
  for (const g of [...groups]) {
    if (cleanup.stopped) break;
    progress(`Checking whether you’ve written to them… ${++n} of ${groups.length}`);
    try {
      const r = await cleanupApi(`/messages?maxResults=1&q=${encodeURIComponent(`in:sent to:${g.addr}`)}`, note);
      if (r.messages?.length) { groups.splice(groups.indexOf(g), 1); skip('you’ve emailed them', g); }
    } catch (e) { if (e instanceof AuthError) throw e; groups.splice(groups.indexOf(g), 1); skip('couldn’t check'); }
  }

  groups.sort((a, b) => b.threads.length - a.threads.length);
  leftAlone.sort((a, b) => b.n - a.n);
  return { groups, skipped, leftAlone: leftAlone.slice(0, 40), scanned: threads.length, total: ids.length, partial: cleanup.stopped };
}

async function cleanupLabel() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  const name = `${CLEANUP_PREFIX}${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
  return hiddenLabel(name);
}

// Trash and Spam are one run under one hidden label, so Restore all puts both back.
async function cleanupMove(trash, spam = []) {
  const lab = await cleanupLabel();
  const all = [...trash, ...spam];
  const bytes = all.reduce((n, g) => n + g.threads.reduce((k, t) => k + (t.size || 0), 0), 0);
  store.set('cleanupFreed', store.get('cleanupFreed', 0) + bytes);
  const count = (gs) => gs.reduce((s, g) => s + g.threads.length, 0);
  const run = { id: lab.id, name: lab.name, at: Date.now(), bytes, emails: count(all), spam: count(spam), senders: all.map((g) => g.name) };
  store.set('cleanupRuns', [run, ...cleanupRuns()].slice(0, 30));   // saved first, so a half-done run can still be restored
  for (const [gs, to] of [[trash, 'TRASH'], [spam, 'SPAM']]) {
    const ids = gs.flatMap((g) => g.threads.flatMap((t) => t.msgIds));
    for (let i = 0; i < ids.length; i += 1000) {
      await api('/messages/batchModify', { method: 'POST', body: { ids: ids.slice(i, i + 1000), addLabelIds: [lab.id, to], removeLabelIds: ['INBOX'] } });
    }
  }
  return run;
}

// Put a whole run back: out of Trash and Spam, into the Inbox, then drop its hidden label.
async function cleanupRestore(run) {
  const ids = [];
  let page = '';
  do {
    const r = await api(`/messages?labelIds=${run.id}&includeSpamTrash=true&maxResults=500${page ? '&pageToken=' + page : ''}`);
    for (const m of r.messages || []) ids.push(m.id);
    page = r.nextPageToken || '';
  } while (page);
  for (let i = 0; i < ids.length; i += 1000) {
    await api('/messages/batchModify', { method: 'POST', body: { ids: ids.slice(i, i + 1000), addLabelIds: ['INBOX'], removeLabelIds: ['TRASH', 'SPAM', run.id] } });
  }
  await api(`/labels/${run.id}`, { method: 'DELETE' }).catch(() => {});
  const was = cleanupRuns().find((r) => r.id === run.id);
  if (was?.bytes) store.set('cleanupFreed', Math.max(0, store.get('cleanupFreed', 0) - was.bytes));
  store.set('cleanupRuns', cleanupRuns().filter((r) => r.id !== run.id));
  return ids.length;
}

// How much Google storage mail takes. Gmail gives each email's size (5 units to ask), so these are read at
// the scan's pace. Trash still counts toward the 15 GB that Gmail, Drive and Photos share until it's
// emptied (by Gmail after 30 days, or by hand), so what a clean-up moves is space freed once Trash empties.
const bytesLabel = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : fileSize(n));
async function labelMessageIds(labelId) {
  const ids = [];
  let page = '';
  do {
    const r = await api(`/messages?labelIds=${labelId}&includeSpamTrash=true&maxResults=500${page ? '&pageToken=' + page : ''}`);
    for (const m of r.messages || []) ids.push(m.id);
    page = r.nextPageToken || '';
  } while (page);
  return ids;
}
async function messagesSize(ids, onProgress) {
  let total = 0, done = 0, nextSlot = Date.now();
  await mapLimit(ids, 4, async (id) => {
    const wait = nextSlot - Date.now();
    nextSlot = Math.max(nextSlot, Date.now()) + CLEANUP_PACE_MS;
    if (wait > 0) await sleep(wait);
    try { total += (await cleanupApi(`/messages/${id}?format=minimal`)).sizeEstimate || 0; } catch (e) { if (e instanceof AuthError) throw e; }
    if (++done % 25 === 0) onProgress?.(done / ids.length);
  });
  return total;
}
// A clean-up made before sizes were kept: measure its emails once, and add them to the running total.
async function cleanupRunBytes(run) {
  if (run.bytes != null) return run.bytes;
  const bytes = await messagesSize(await labelMessageIds(run.id));
  store.set('cleanupRuns', cleanupRuns().map((r) => (r.id === run.id ? { ...r, bytes } : r)));
  store.set('cleanupFreed', store.get('cleanupFreed', 0) + bytes);
  run.bytes = bytes;
  return bytes;
}

// Unsubscribe: an email from the user's Gmail when the sender takes one (quiet, no tabs); senders that only
// have a web page are handed back so the user opens each one themselves.
async function cleanupUnsubscribe(groups) {
  const sent = [], web = [], none = [];
  const asked = unsubscribedOn();
  for (const g of groups) {
    const ways = g.threads.map((t) => t.unsubWay).filter(Boolean);
    const u = ways.find((x) => x.mail) || ways[0];
    if (u?.mail) {
      try {
        const url = new URL(u.mail);
        rememberUnsubSent(await sendMail({ To: decodeURIComponent(url.pathname), Subject: url.searchParams.get('subject') || 'unsubscribe' }, url.searchParams.get('body') || 'unsubscribe'));
        sent.push(g);
        asked[g.addr] = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      } catch (e) { if (e instanceof AuthError) throw e; if (u.web) web.push({ g, u }); else none.push(g); }
    } else if (u?.web) web.push({ g, u });
    else none.push(g);
  }
  store.set('unsubscribed', asked);
  return { sent, web, none };
}

// One email, in a window over the clean-up list, to check before ticking. Closing it goes back to the list.
async function cleanupPeek(threadId, subject) {
  const dlg = el('dialog', { class: 'cleanup cleanup-peek wide', 'aria-label': subject });
  const close = el('button', { type: 'button', class: 'icon-btn cleanup-close', 'aria-label': 'Close', title: 'Close' }, '\u2715');
  const body = el('div', { class: 'cleanup-body' }, el('p', { class: 'hint' }, 'Loading\u2026'));
  const done = el('button', { type: 'button', class: 'primary' }, 'Back to the list');
  const shut = () => { dlg.close(); dlg.remove(); };
  close.addEventListener('click', shut);
  done.addEventListener('click', shut);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); shut(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) shut(); });
  dlg.append(el('div', { class: 'cleanup-head' }, [el('h2', {}, subject), close]), body, el('div', { class: 'cleanup-foot' }, done));
  document.body.append(dlg);
  dlg.showModal();
  try {
    const thread = await api(`/threads/${threadId}?format=full`);
    const msgs = (thread.messages || []).filter((m) => !(m.labelIds || []).includes('DRAFT'));
    body.replaceChildren(renderMessages(msgs));
    body.querySelector('details.message:last-of-type')?.setAttribute('open', '');
  } catch (e) {
    if (!(e instanceof AuthError)) body.replaceChildren(el('p', {}, 'Could not open it: ' + e.message));
  }
}

function openCleanup() {
  $('#cleanup')?.remove();
  cleanup.stopped = false;
  const dlg = el('dialog', { id: 'cleanup', class: 'cleanup', 'aria-label': 'Guided Inbox Cleanup' });
  const body = el('div', { class: 'cleanup-body' });
  const foot = el('div', { class: 'cleanup-foot' });
  const close = el('button', { type: 'button', class: 'icon-btn cleanup-close', 'aria-label': 'Close', title: 'Close' }, '✕');
  close.addEventListener('click', () => { cleanup.stopped = true; dlg.close(); dlg.remove(); });
  dlg.addEventListener('cancel', () => { cleanup.stopped = true; dlg.remove(); });
  dlg.append(el('div', { class: 'cleanup-head' }, [el('h2', {}, 'Guided Inbox Cleanup'), close]), body, foot);
  document.body.append(dlg);
  dlg.showModal();

  const button = (text, cls, run) => { const b = el('button', { type: 'button', class: cls }, text); b.addEventListener('click', run); return b; };

  const intro = () => {
    const runs = cleanupRuns();
    const trashBox = el('div', { class: 'cleanup-ai' });
    const showTrash = (n) => {
      const t = store.get('trashSize', null);
      const known = t ? el('span', { class: 'hint' }, `Your Trash holds about ${bytesLabel(t.bytes)} (${t.count.toLocaleString()} emails, measured ${dateLabel(t.at, true)}). `
        + 'It still counts toward your Google storage until it\u2019s emptied: Gmail does that 30 days after each email went in, or you can empty it in Gmail now.') : null;
      const mins = Math.max(1, Math.round(n * CLEANUP_PACE_MS / 60000));
      const measure = button(t ? 'Measure again' : 'Measure its size', '', async () => {
        measure.disabled = true;
        const bar = el('progress', { max: '1' });
        trashBox.replaceChildren(el('span', { class: 'hint' }, `Measuring your Trash (${n.toLocaleString()} emails, about ${mins} minute${mins === 1 ? '' : 's'})…`), bar);
        try {
          const ids = await labelMessageIds('TRASH');
          const bytes = await messagesSize(ids, (f) => { bar.value = f; });
          store.set('trashSize', { bytes, count: ids.length, at: Date.now() });
        } catch (e) { if (!(e instanceof AuthError)) toast('Could not measure Trash: ' + e.message); }
        if (dlg.isConnected) showTrash(n);
      });
      trashBox.replaceChildren(known || el('span', { class: 'hint' }, `Your Trash has ${n.toLocaleString()} emails. They still take up Google storage until Trash is emptied.`), measure);
    };
    trashBox.append(el('span', { class: 'hint' }, 'Checking your Trash…'));
    api('/labels/TRASH').then((l) => showTrash(l.messagesTotal || 0)).catch(() => trashBox.remove());
    body.replaceChildren(
      el('p', {}, 'StediMail looks through your Inbox for senders whose emails look like bulk mail: ads, newsletters, alerts. '
        + 'It shows them as a list. Newsletters older than a month start chosen for Trash; you choose the rest. '
        + 'Nothing happens until you confirm.'),
      el('p', { class: 'hint' }, 'Never suggested: anyone you’ve replied to or emailed, your contacts, '
        + 'board, nested or snoozed mail. Kept out: starred emails, emails with attachments or other labels, emails about money, legal, '
        + 'medical, travel or account security, and official government mail. Emails marked Important are kept out too, '
        + 'except newsletters older than 2 weeks. Automated alerts (like a bank’s notifications address) can go once they’re a week old. '
        + 'Newsletters keep their last month. Choosing any other sender also takes their emails from this week. '
        + 'Chosen emails go to Trash, where Gmail keeps them 30 days, and each clean-up can be restored in one click.'),
      trashBox,
      ...(store.get('cleanupFreed', 0) ? [el('p', { class: 'cleanup-freed' }, `Clean-ups so far have cleared about ${bytesLabel(store.get('cleanupFreed', 0))} of junk from your Google storage (once Trash is emptied).`)] : []),
      ...(runs.length ? [el('h3', {}, 'Earlier clean-ups'), el('div', { class: 'cleanup-runs' }, runs.map((r) => {
        const restore = button('Restore all', '', async () => {
          if (!await askConfirm(`Put ${r.emails.toLocaleString()} emails from this clean-up back in your Inbox?`, 'Restore all', { danger: false })) return;
          restore.disabled = true; restore.textContent = 'Restoring…';
          try { const n = await cleanupRestore(r); toast(`Restored ${n.toLocaleString()} emails to your Inbox`); loadBoard(); intro(); }
          catch (e) { restore.disabled = false; restore.textContent = 'Restore all'; toast('Could not restore: ' + e.message); }
        });
        const size = el('div', { class: 'hint' }, r.bytes != null ? `Frees about ${bytesLabel(r.bytes)} once Trash is emptied` : 'Measuring its size…');
        if (r.bytes == null) cleanupRunBytes(r).then((b) => { size.textContent = `Frees about ${bytesLabel(b)} once Trash is emptied`; }).catch(() => { size.textContent = ''; });
        return el('div', { class: 'cleanup-run' }, [
          el('div', {}, [el('b', {}, dateLabel(r.at, true)), size, el('div', { class: 'hint' },
            `${r.emails.toLocaleString()} emails from ${r.senders.length} sender${r.senders.length === 1 ? '' : 's'}: ${r.senders.slice(0, 4).join(', ')}${r.senders.length > 4 ? '…' : ''}`)]),
          restore]);
      }))] : []));
    foot.replaceChildren(button('Close', '', () => close.click()), button('Look for trash', 'primary', scan));
  };

  const scan = async () => {
    const text = el('p', {}, 'Starting…');
    const note = el('p', { class: 'hint' });
    const bar = el('progress', { max: '1' });
    body.replaceChildren(text, bar, note,
      el('p', { class: 'hint' }, 'This reads your Inbox slowly so Gmail doesn’t block StediMail. A big Inbox takes a few minutes.'));
    const stop = button('Stop and show what’s found', '', () => { cleanup.stopped = true; stop.disabled = true; });
    foot.replaceChildren(stop);
    try {
      cleanup.scan = await cleanupRunScan((t) => { note.textContent = t; },
        (t, f) => { text.textContent = t; if (f != null) bar.value = f; else bar.removeAttribute('value'); });
      results();
    } catch (e) {
      if (e instanceof AuthError) { close.click(); return; }
      body.replaceChildren(el('p', {}, 'Could not finish: ' + e.message));
      foot.replaceChildren(button('Close', '', () => close.click()), button('Try again', 'primary', () => { cleanup.stopped = false; scan(); }));
    }
  };

  const results = () => {
    const { groups, skipped, leftAlone = [], scanned, total, partial } = cleanup.scan;
    dlg.classList.add('wide');
    dlg.querySelector('.cleanup-future')?.remove();
    // Each card has its own choices (Paul, 2026-11-12): Trash, Unsubscribe, Spam. None = left alone.
    // Spam moves them to Gmail's Spam (and Gmail then sends that sender there), so it replaces Trash.
    const choice = new Map();                          // addr -> { trash, unsub, spam }
    const of = (g) => choice.get(g.addr) || { trash: false, unsub: false, spam: false };
    const sum = el('span', { class: 'cleanup-sum' });
    const go = button('Do it', 'danger', () => confirmDo());
    const plan = () => {
      const live = groups.filter((g) => rows.find((r) => r.addr === g.addr)?.isConnected);
      const trash = live.filter((g) => of(g).trash), spam = live.filter((g) => of(g).spam), unsub = live.filter((g) => of(g).unsub);
      return { trash, spam, unsub, n: (gs) => gs.reduce((k, g) => k + g.threads.length, 0) };
    };
    const update = () => {
      const p = plan();
      const parts = [];
      if (p.trash.length) parts.push(`${p.trash.length} to Trash (${p.n(p.trash).toLocaleString()} emails)`);
      if (p.spam.length) parts.push(`${p.spam.length} to Spam (${p.n(p.spam).toLocaleString()} emails)`);
      if (p.unsub.length) parts.push(`${p.unsub.length} unsubscribe`);
      sum.textContent = parts.length ? parts.join(' · ') : 'Nothing chosen';
      go.disabled = !parts.length;
    };
    const rows = groups.map((g) => {
      const btns = {};
      const paint = () => {
        const c = of(g);
        for (const k of ['trash', 'unsub', 'spam']) btns[k].setAttribute('aria-pressed', String(c[k]));
        row.classList.toggle('picked', c.trash || c.unsub || c.spam);
      };
      const set = (k, on) => {
        const c = { ...of(g), [k]: on };
        if (k === 'spam' && on) c.trash = false;
        if (k === 'trash' && on) c.spam = false;
        // Unsubscribing also trashes what's already here, like the Unsubscribe button in an email (Paul,
        // 2026-11-12); Trash can still be switched back off to keep them. Spam already moves them.
        if (k === 'unsub' && on && !c.spam) c.trash = true;
        choice.set(g.addr, c);
        paint(); update();
      };
      for (const [k, label] of [['trash', 'Trash'], ['unsub', 'Unsubscribe'], ['spam', 'Spam']]) {
        btns[k] = button(label, 'cleanup-act cleanup-act-' + k, () => set(k, !of(g)[k]));
      }
      const notTrash = button('Not trash', 'cleanup-never', () => {
        store.set('cleanupNever', [...cleanupNever(), g.addr]);
        choice.delete(g.addr); row.remove(); update();
        toast(`${g.name} won’t be suggested again`);
      });
      const oldest = Math.min(...g.threads.map((t) => t.date));
      const row = el('div', { class: 'cleanup-row' }, [
        el('div', { class: 'cleanup-acts' }, [btns.trash, btns.unsub, btns.spam]),
        el('div', { class: 'cleanup-who' }, [
          el('div', {}, [el('b', {}, g.name), ' ', el('span', { class: 'hint' }, g.addr)]),
          el('div', { class: 'cleanup-count' }, `${g.threads.length.toLocaleString()} email${g.threads.length === 1 ? '' : 's'}`
            + (g.recent.length ? `, ${g.recent.length} from this week` : '')
            + (g.kept.length ? ` (${g.kept.length} kept out)` : '') + ` · since ${dateLabel(oldest)}`),
          ...(g.kept.length ? [el('div', { class: 'cleanup-kept hint' }, 'Kept out: ' + Object.entries(g.keepWhy)
            .filter(([w]) => w !== 'newer than a week').sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n} ${w}`).join(', ') + '.')] : []),
          el('div', { class: 'cleanup-why' }, (g.why.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.')),
          ...(g.warn ? [el('div', { class: 'cleanup-warn' }, `⚠ ${g.warn} Could be important: check before choosing.`)] : []),
          el('ul', { class: 'cleanup-subjects' }, g.threads.slice(0, 3).map((t) => {
            const open = el('button', { type: 'button', class: 'cleanup-subj', title: 'Open this email' }, [el('span', {}, t.subject), el('span', { class: 'cleanup-open' }, ' Open ↗')]);
            open.addEventListener('click', () => cleanupPeek(t.id, t.subject));
            return el('li', {}, open);
          })),
          notTrash,
        ])]);
      row.addr = g.addr;
      row.size = g.threads.length;
      row.warn = !!g.warn;
      row.setTrash = (on) => { if (row.isConnected && of(g).trash !== on) set('trash', on); };
      row.clear = () => { choice.delete(g.addr); paint(); };
      if (g.warn) row.classList.add('warn');
      paint();
      return row;
    });
    const skippedText = Object.entries(skipped).sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`).join(' · ');
    body.replaceChildren(
      el('p', {}, groups.length
        ? `${groups.length} sender${groups.length === 1 ? '' : 's'} look like bulk mail. For each one, choose Trash, Unsubscribe or Spam, or leave it alone.`
        : 'Nothing looks like junk. Your Inbox is in good shape.'),
      el('p', { class: 'hint' }, `Read ${scanned.toLocaleString()} of ${total.toLocaleString()} emails${partial ? ' (stopped early)' : ''}.`),
      ...(rows.length > 1 ? [el('div', { class: 'cleanup-bulk' }, [
        // Red, and asked first: these choose without looking at each card (Paul, 2026-11-12).
        button('Trash all', 'danger', async () => {
          const these = rows.filter((r) => r.isConnected && !r.warn);
          const n = these.reduce((k, r) => k + r.size, 0);
          if (!await askConfirm(`You\u2019re deciding to trash all of these without reviewing them.\n\n${these.length} senders, ${n.toLocaleString()} emails. Cards marked \u26a0 are left out. Nothing moves until you click Do it.\n\nTrashed emails stay in Gmail\u2019s Trash for 30 days, unless you empty it yourself, so you can still get them back until then.`, 'Confirm')) return;
          these.forEach((r) => r.setTrash(true));
        }),
        button('Trash senders with 3 or fewer emails', 'danger', async () => {
          const these = rows.filter((r) => r.isConnected && !r.warn && r.size <= 3);
          const n = these.reduce((k, r) => k + r.size, 0);
          if (!await askConfirm(`You\u2019re deciding to trash all senders with 3 or fewer emails without reviewing them.\n\n${these.length} senders, ${n.toLocaleString()} emails. Cards marked \u26a0 are left out. Nothing moves until you click Do it.\n\nTrashed emails stay in Gmail\u2019s Trash for 30 days, unless you empty it yourself, so you can still get them back until then.`, 'Confirm')) return;
          these.forEach((r) => r.setTrash(true));        // only adds: choices already made on bigger cards stay
        }),
        button('Clear all choices', '', () => { rows.forEach((r) => r.clear()); update(); }),
        ...(rows.some((r) => r.warn) ? [el('span', { class: 'hint' }, 'Cards marked ⚠ are never chosen by these buttons.')] : [])])] : []),
      el('div', { class: 'cleanup-list' }, rows),
      ...(skippedText ? [el('details', { class: 'cleanup-skipped' }, [el('summary', {}, 'Senders left alone, and why'), el('p', { class: 'hint' }, skippedText),
        ...(leftAlone.length ? [el('p', {}, 'The biggest ones:'), el('ul', { class: 'cleanup-alone' }, leftAlone.map((x) =>
          el('li', {}, [el('b', {}, x.name), ` (${x.addr}): ${x.n.toLocaleString()} email${x.n === 1 ? '' : 's'}, ${x.why}`])))] : [])])] : []));
    foot.replaceChildren(sum, button('Close', '', () => close.click()), go);
    rows.forEach((r, i) => { if (groups[i].newsletter && !r.warn) r.setTrash(true); });   // newsletters start chosen
    update();

    async function confirmDo() {
      const p = plan();
      const moved = [...p.trash, ...p.spam];
      const n = p.n(moved);
      const old = moved.some((g) => g.threads.some((t) => Date.now() - t.date > 2 * 365 * 864e5));
      const lines = [];
      if (p.trash.length) lines.push(`Move ${p.n(p.trash).toLocaleString()} emails from ${p.trash.length} sender${p.trash.length === 1 ? '' : 's'} to Trash.`);
      if (p.spam.length) lines.push(`Report ${p.spam.length} sender${p.spam.length === 1 ? '' : 's'} as spam: ${p.n(p.spam).toLocaleString()} emails go to Spam, and Gmail sends their future mail there too.`);
      if (p.unsub.length) lines.push(`Unsubscribe from ${p.unsub.length} sender${p.unsub.length === 1 ? '' : 's'}. That can’t be undone from StediMail.`);
      if (!await askConfirm('Do all of this?\n\n' + lines.join('\n\n')
        + (moved.length ? '\n\nGmail keeps Trash and Spam for 30 days, and Restore all puts this whole clean-up back in one click.' : ''), 'Do it')) return;
      if ((n > 500 || old) && !await askConfirm(`Just checking: ${n > 500 ? `that’s ${n.toLocaleString()} emails` : 'some of these are more than 2 years old'}. Go ahead?`, 'Yes, go ahead')) return;
      go.disabled = true; go.textContent = 'Working…';
      try {
        const run = moved.length ? await cleanupMove(p.trash, p.spam) : null;
        const undo = run && { label: 'Undo', stack: false, run: async () => {
          try { const k = await cleanupRestore(run); toast(`Restored ${k.toLocaleString()} emails`); loadBoard(); } catch (e) { toast('Could not restore: ' + e.message); }
        } };
        if (run) loadBoard();
        const freed = run?.bytes ? ` That’s about ${bytesLabel(run.bytes)} of Google storage, freed once Trash and Spam are emptied.` : '';
        const did = run ? `${p.trash.length ? `Moved ${p.n(p.trash).toLocaleString()} emails to Trash. ` : ''}${p.spam.length ? `Reported ${p.spam.length} sender${p.spam.length === 1 ? '' : 's'} as spam. ` : ''}${freed}` : '';
        if (!p.unsub.length) { dlg.close(); dlg.remove(); toast(did.trim(), undo); return; }
        body.replaceChildren(el('p', {}, `${did} Unsubscribing…`));
        foot.replaceChildren();
        const out = did ? [el('p', {}, did.trim())] : [];
        const r = await cleanupUnsubscribe(p.unsub);
        if (r.sent.length) out.push(el('p', {}, `Unsubscribed from ${r.sent.length} sender${r.sent.length === 1 ? '' : 's'} by email. Some take a few days to stop.`));
        if (r.web.length) out.push(el('p', {}, `${r.web.length} sender${r.web.length === 1 ? ' only unsubscribes' : 's only unsubscribe'} on their website. Open each one to finish:`),
          el('div', { class: 'cleanup-web' }, r.web.map(({ g, u }) => {
            const b = button('Open page', '', () => {
              if (u.oneClick) postOneClick(u.web); else window.open(u.web, '_blank', 'noopener');
              const all = unsubscribedOn(); all[g.addr] = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); store.set('unsubscribed', all);
              b.disabled = true; b.textContent = 'Opened';
            });
            return el('div', { class: 'cleanup-run' }, [el('b', {}, g.name), b]);
          })));
        if (r.none.length) out.push(el('p', { class: 'hint' }, `No unsubscribe option from: ${r.none.map((g) => g.name).join(', ')}. Spam works for those.`));
        body.replaceChildren(...out);
        foot.replaceChildren(...(undo ? [button('Undo the moves', '', async () => { await undo.run(); close.click(); })] : []), button('Done', 'primary', () => close.click()));
      } catch (e) {
        go.disabled = false; go.textContent = 'Do it';
        toast('Something didn’t finish: ' + e.message + '. Anything already moved is under Guided Inbox Cleanup → Restore all.');
      }
    }
  };
  intro();
}

async function boot() {
  wireUi();
  watchForUpdates();
  if (!settings.clientId) { show('setup'); return; }
  try { await waitForGis(); } catch (e) { toast(e.message); return; }
  applyBarColor(settings.barColor);
  initAuth();
  drawSaved();   // the saved board at once, while the sign-in is checked (Paul, 2026-12-02)
  if (restoreToken()) start(); else show('signin');
}

boot();
