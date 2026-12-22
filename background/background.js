/**
 * Background service worker.
 *
 * Owns orchestration, network fetches, disk writes and the update check. It
 * knows nothing about SiteGiant's DOM or ProfitLens's DOM — that lives in the
 * two content scripts. Keeping that boundary is what makes this maintainable
 * when either site is redesigned.
 */

// lib/diagnostics.js builds the report the Options page copies. A plain script
// attaching to self, not a module, because this worker is not one.
importScripts('../lib/diagnostics.js');
const Diagnostics = self.SGD_Diagnostics;

const SITEGIANT = 'https://sitegiant.co';
const ORDERS_URL = `${SITEGIANT}/orders`;
const ORDERS_QUEUE_URL = `${SITEGIANT}/orders/export`;
const BATCH_EDIT_URL = `${SITEGIANT}/items/batch-edit`;
const RETURNS_URL = `${SITEGIANT}/marketplaces/marketplace-order-return`;
const RETURNS_QUEUE_URL = `${RETURNS_URL}/export`;
const ROOT_FOLDER = 'SiteGiant';

/** ProfitLens's multer limit. Anything larger is refused before it is sent. */
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const REPORTS = [
  {
    id: 'orders',
    label: 'Orders',
    endpoint: '/api/import/orders',
    marker: 'Orders_',
  },
  {
    id: 'stockcost',
    label: 'Stock & Cost',
    endpoint: '/api/import/products',
    marker: 'batch_edit_basic_info_all_',
  },
  {
    // Customer Return and Refund, "with products" (iSKU, returned and restored
    // quantity). An .xlsx, not a zip - see exportTimeMs.
    id: 'returns',
    label: 'Returns',
    endpoint: '/api/import/sitegiant-returns',
    marker: 'Customer_Return_Refund_',
  },
  {
    // Failed Delivery and Return, the tab beside it (17 Nov 2026): parcels that
    // never reached the buyer and should come back. Same page, dialog and queue;
    // ProfitLens takes it at the returns address and tells the two apart.
    id: 'failedDelivery',
    label: 'Failed deliveries',
    endpoint: '/api/import/sitegiant-returns',
    marker: 'Failed_Delivery_Return_',
  },
];

/**
 * The failed delivery export filters on the ORDER date, and a parcel is listed
 * as failed one to three weeks after it was ordered, so a week of orders would
 * miss most of them. One export covers a month; the picker reaches about three
 * months back (18 Aug on 17 Nov 2026), so each run asks for three months, one
 * export each. A parcel still not back is re-read for three months, and one
 * that never came back stays visible in ProfitLens after that (Anson, 17 Nov:
 * 586618726206899461, ordered 16 Oct, was missed by the 30-day window).
 */
const FAILED_DELIVERY_DAYS = 30;
const FAILED_DELIVERY_WINDOWS = 3;

const DEFAULTS = {
  // ProfitLens is live at profitlens.my since 2026-08-13 (Synology NAS behind a
  // Cloudflare tunnel). The public address is the default because that is the
  // only one that works from every machine — a laptop in a cafe has no
  // localhost:3000. See MIGRATIONS below for installs that predate the launch.
  profitLensOrigin: 'https://profitlens.my',
  days: 7,
  minDays: 7,
  /**
   * SiteGiant refuses an orders export spanning more than about one month.
   * Confirmed on the live picker 2026-08-06: with a start of 2025-08-07 every
   * end date after 2025-09-07 renders as `ant-picker-cell-disabled`.
   *
   * So this is THEIR limit, not ours, and no upload-size reasoning can raise
   * it — 730 was briefly allowed here on the strength of file sizes alone,
   * which produced an export that could never be selected. 31 is the honest
   * ceiling; a longer backfill needs several exports, one month at a time.
   */
  maxDays: 31,
  push: true,
  updateSource: { owner: 'anson81', repo: 'SiteGiant-Downloader', branch: 'main' },
  // The daily run (v1.16.0): every report, once a day, without anyone pressing
  // Sync. Local time of this computer (Malaysia on the office PC).
  autoSync: true,
  autoSyncTime: '06:30',
};

/* ------------------------------------------------------------------ *
 * State.
 * ------------------------------------------------------------------ */
let state = {
  running: false,
  cancelled: false,
  startedAt: null,
  finishedAt: null,
  folder: null,
  lastDownloadId: null,
  // Set instead of lastDownloadId when the file was written into the seller's
  // chosen folder, where there is no download to point Chrome at.
  lastOutputPath: null,
  results: {},
};

function blankResults(ids) {
  const out = {};
  for (const id of ids) out[id] = { status: 'waiting', message: '' };
  return out;
}

function setResult(id, patch) {
  state.results[id] = { ...(state.results[id] || {}), ...patch };
  persist();
}

function persist() {
  chrome.storage.local.set({ state }).catch(() => {});
  setBadge();
}

function setBadge() {
  const values = Object.values(state.results);
  if (state.running) {
    chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    chrome.action.setBadgeText({ text: '...' });
    return;
  }
  if (values.some((r) => r.status === 'error')) {
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    chrome.action.setBadgeText({ text: '!' });
    return;
  }
  if (values.length && values.every((r) => r.status === 'done')) {
    chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    chrome.action.setBadgeText({ text: 'OK' });
    return;
  }
  chrome.action.setBadgeText({ text: '' });
}

/* ------------------------------------------------------------------ *
 * Settings.
 * ------------------------------------------------------------------ */
async function getSettings() {
  const stored = await chrome.storage.local.get([
    'profitLensOrigin',
    'days',
    'push',
    'updateSource',
    'lastSuccessfulPush',
    'lastOrdersExport',
    'lastReturnsExport',
    'lastFailedDeliveryExport',
    'autoSync',
    'autoSyncTime',
  ]);
  return {
    profitLensOrigin: stored.profitLensOrigin || DEFAULTS.profitLensOrigin,
    days: Number(stored.days) || DEFAULTS.days,
    push: stored.push !== false,
    updateSource: stored.updateSource || DEFAULTS.updateSource,
    lastSuccessfulPush: stored.lastSuccessfulPush || null,
    lastOrdersExport: stored.lastOrdersExport || null,
    lastReturnsExport: stored.lastReturnsExport || null,
    lastFailedDeliveryExport: stored.lastFailedDeliveryExport || null,
    autoSync: stored.autoSync !== false,
    autoSyncTime: /^\d{2}:\d{2}$/.test(stored.autoSyncTime || '') ? stored.autoSyncTime : DEFAULTS.autoSyncTime,
  };
}

/**
 * The address every install carried before ProfitLens went live.
 *
 * Changing DEFAULTS alone would move nobody: the old default was written into
 * chrome.storage the first time the options page was saved, and a stored value
 * always wins. So installs that still hold the pre-launch address — and only
 * that exact address — are moved to the public one on update. A deliberately
 * chosen origin (a different port, a LAN IP) is left alone, because it cannot
 * be told apart from the old default by anything except its exact value.
 */
const PRE_LAUNCH_ORIGIN = 'http://localhost:3000';

async function migrateSettings() {
  const { profitLensOrigin } = await chrome.storage.local.get('profitLensOrigin');
  if (profitLensOrigin !== PRE_LAUNCH_ORIGIN) return;
  await chrome.storage.local.set({ profitLensOrigin: DEFAULTS.profitLensOrigin });
}

/* ------------------------------------------------------------------ *
 * Dates.
 * ------------------------------------------------------------------ */
const pad = (n) => String(n).padStart(2, '0');

/**
 * How old an export is, read from its own filename.
 *
 * SiteGiant ends every export name with the Unix time it was requested —
 * `batch_edit_basic_info_all_04-08-2026-1785830507.zip` is 2026-08-04 16:01:47,
 * which matches that row's "Time Requested" exactly. Verified against two real
 * rows, so this is read, not guessed.
 */
/**
 * When SiteGiant built an export, read from the epoch in its own filename
 * (`..._13-08-2026-1786587745.zip`). 0 when a name does not carry one.
 *
 * Checked against the live list: the stamp matches the row's Time Requested to
 * the second, so SiteGiant's clock and this machine's agree.
 */
function exportTimeMs(name) {
  // `.xlsx` as well as `.zip`: the returns export is a spreadsheet, and without
  // this it would read as infinitely old and could never prove it was new.
  const match = /-(\d{10})\.(?:zip|xlsx)$/i.exec(String(name || ''));
  return match ? Number(match[1]) * 1000 : 0;
}

function exportAgeMs(name) {
  const built = exportTimeMs(name);
  return built ? Date.now() - built : Infinity;
}

/** Room for the two clocks to disagree, without letting yesterday through. */
const CLOCK_SLACK_MS = 5 * 60 * 1000;

/**
 * Reuse exists ONLY to stop a double-click or an immediate retry building two
 * identical exports. It is deliberately short.
 *
 * It started as same-day, which was plainly wrong — a 9pm press got a 2pm file.
 * Fifteen minutes was still too long in practice: pressing the button and
 * watching it skip Generate reads as a failure, and the data is not what you
 * asked for. Pressing the button should mean "go and get it".
 */
const REUSE_WINDOW_MS = 3 * 60 * 1000;

function addDays(d, n) {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function dateFolder(d) {
  return `${pad(d.getDate())}${pad(d.getMonth() + 1)}${d.getFullYear()}-${DAY_NAMES[d.getDay()]}`;
}

/**
 * How many days of orders to ask for.
 *
 * Defaults to the configured window, but widens to cover any gap since the
 * last successful push — miss twelve days and it fetches twelve, so a skipped
 * week does not leave a permanent hole. Clamped at both ends: never less than
 * the window, never more than maxDays (the 15 MB upload cap is the real
 * ceiling).
 */
function windowDays(settings) {
  // Clamped at BOTH ends here, not only on the gap-widening path below. A
  // setting stored while the cap was higher (365 was briefly allowed) would
  // otherwise sail straight through the early return and ask SiteGiant for a
  // span it refuses.
  const base = Math.min(Math.max(settings.days, DEFAULTS.minDays), DEFAULTS.maxDays);
  if (!settings.lastSuccessfulPush) return base;

  const since = new Date(settings.lastSuccessfulPush);
  if (Number.isNaN(since.getTime())) return base;

  const elapsed = Math.ceil((Date.now() - since.getTime()) / 86400000);
  return Math.min(Math.max(base, elapsed + 1), DEFAULTS.maxDays);
}

/* ------------------------------------------------------------------ *
 * Tabs.
 * ------------------------------------------------------------------ */
async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

async function awaitTabLoad(tabId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  // Give the navigation a moment to actually start before sampling status.
  await new Promise((r) => setTimeout(r, 400));
  for (;;) {
    const tab = await getTab(tabId);
    if (!tab) throw new Error('The SiteGiant tab was closed');
    if (tab.status === 'complete') return tab;
    if (Date.now() > deadline) throw new Error('SiteGiant took too long to load');
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url, active: true });
  await awaitTabLoad(tabId);
  await waitForContentScript(tabId);
}

/**
 * Waits for the tab to actually land on a URL.
 *
 * Needed because submitting the orders dialog is a form POST that navigates,
 * and a navigation does not start the instant the button is clicked. Sampling
 * tab.status alone would see the OLD page still sitting at 'complete' and
 * charge ahead — then poll the wrong page for a queue that isn't there.
 */
async function waitForUrl(tabId, pattern, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await getTab(tabId);
    if (!tab) throw new Error('The SiteGiant tab was closed');
    if (pattern.test(tab.url || '') && tab.status === 'complete') return tab;
    if (Date.now() > deadline) {
      throw new Error('SiteGiant did not open the export list after submitting');
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function sendToContent(tabId, msg) {
  const res = await chrome.tabs.sendMessage(tabId, msg);
  if (res && res.error) throw new Error(res.error);
  return res;
}

/**
 * Pings until the content script answers, injecting it if it is not there.
 *
 * The injection is not belt-and-braces, it is required. Chrome only
 * auto-injects declared content scripts into pages loaded AFTER the extension
 * starts, so every tab that was already open when the extension was installed
 * or reloaded has no script in it — and answers with "Receiving end does not
 * exist". Telling the user to refresh every tab is not a fix; injecting is.
 */
async function waitForContentScript(tabId, file = 'content/sitegiant.js', timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let injected = false;

  for (;;) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'ping' });
      if (res && res.ok) return true;
    } catch (_) {
      /* not ready — fall through to injection */
    }

    if (!injected) {
      injected = true;
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
      } catch (err) {
        // A restricted page (chrome://, the Web Store) can never take a script.
        const tab = await getTab(tabId);
        throw new Error(
          `Could not run on ${tab?.url || 'that tab'} — ${err?.message || err}`
        );
      }
    }

    if (Date.now() > deadline) throw new Error('The page did not respond');
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function ensureSiteGiantTab() {
  const tabs = await chrome.tabs.query({ url: `${SITEGIANT}/*` });
  if (tabs.length > 0) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    // An already-open tab may predate the extension and hold no script.
    await waitForContentScript(tabs[0].id);
    return tabs[0].id;
  }
  const tab = await chrome.tabs.create({ url: ORDERS_QUEUE_URL, active: true });
  await awaitTabLoad(tab.id);
  await waitForContentScript(tab.id);
  return tab.id;
}

/* ------------------------------------------------------------------ *
 * Waiting for an export to finish.
 *
 * A Pending row has NO download link and an EMPTY File Name, so a new link
 * appearing is the only honest "ready" signal. Matching on "is there a
 * Download button" would be true the moment the table renders.
 *
 * Observed on the live site: orders complete in about a second, Basic Info in
 * under ten. A 2s poll is generous for both.
 *
 * "A name I had not seen" is NOT on its own proof of a new export. The list
 * does not always render every row at once, so a row can be new to us and a
 * week old in fact — on 13 Aug that handed a run a 6 Aug stock file, which was
 * then filed under today and pushed as today's costs. Each candidate must also
 * say, in its own filename, that it was built after we pressed the button.
 * ------------------------------------------------------------------ */
async function pollForNewExport(tabId, { command, before, refresh, since, timeoutMs = 120000, listedAbove = null, noRowMs = 20000, noRowMessage = '', marker = null }) {
  const deadline = Date.now() + timeoutMs;
  const noRowBy = Date.now() + noRowMs;
  const notBefore = (since || Date.now()) - CLOCK_SLACK_MS;

  for (;;) {
    if (state.cancelled) throw new Error('Cancelled');

    const { rows } = await sendToContent(tabId, { type: command });
    const fresh = rows.find((r) => {
      if (before.has(r.name)) return false;
      const built = exportTimeMs(r.name);
      // A name with no stamp cannot be judged; unseen is all we have.
      return !built || built >= notBefore;
    });
    if (fresh) return fresh;

    // `listedAbove`: the highest row number in the export list before we
    // pressed Export. SiteGiant lists a request at once, as Pending, so a run
    // that sees no higher number soon has nothing to wait for. Before 22 Dec
    // 2026 this case reloaded the page for two minutes and then said "still
    // building", for an export that was never made.
    if (listedAbove !== null) {
      const { rows: listed } = await sendToContent(tabId, { type: 'exportList' });
      const added = listed.filter((r) => r.no > listedAbove);
      if (!added.length && Date.now() > noRowBy) throw new Error(noRowMessage || 'SiteGiant made no export');
      const done = added.length && added.every((r) => r.name);
      if (done && marker && !added.some((r) => r.name.includes(marker))) {
        throw new Error(
          `SiteGiant made a different export (${added.map((r) => r.name).join(', ')}) instead of the ${marker.replace(/_+$/, '').replace(/_/g, ' ')} file`
        );
      }
    }

    if (Date.now() > deadline) {
      throw new Error('SiteGiant is still building the export — try again in a minute');
    }

    await new Promise((r) => setTimeout(r, 2000));

    if (refresh === 'button') {
      await sendToContent(tabId, { type: 'batchRefresh' });
    } else {
      // The orders queue has no refresh control; a reload is how you check it.
      await chrome.tabs.reload(tabId);
      await awaitTabLoad(tabId);
      await waitForContentScript(tabId);
    }
  }
}

/* ------------------------------------------------------------------ *
 * The two reports.
 * ------------------------------------------------------------------ */

/**
 * Orders.
 *
 * Reuse rule: only reuse a same-day export that THIS extension created for the
 * same window. The queue shows a request date but not the range a file covers,
 * so reusing an arbitrary same-day file could import the wrong period — a
 * manual export Anson made for one day would silently stand in for seven.
 */
/**
 * The Malaysian calendar month `2026-07` as a start/end pair.
 *
 * A calendar month is never more than 31 days, so it always fits SiteGiant's
 * span limit — which is why picking a month is a better way to reach history
 * than asking for "the last N days" and hoping N is small enough.
 */
function monthRange(month) {
  const [year, m] = String(month).split('-').map(Number);
  if (!year || !m || m < 1 || m > 12) return null;

  // LOCAL dates, deliberately. The extension runs in the seller's browser, which
  // is already on Malaysian time, and the content script reads the calendar with
  // getFullYear/getMonth/getDate. Converting through UTC here would shift the
  // first and last of the month by eight hours and pick the wrong days.
  const start = new Date(year, m - 1, 1);
  // Day 0 of the next month is the last day of this one, whatever its length.
  const end = new Date(year, m, 0);
  return { start, end, label: `${year}-${String(m).padStart(2, '0')}` };
}

async function runOrders(tabId, settings, { month } = {}) {
  await navigate(tabId, ORDERS_QUEUE_URL);

  const range = month ? monthRange(month) : null;
  if (month && !range) throw new Error(`"${month}" is not a month I understand`);

  const days = range ? null : windowDays(settings);
  const { rows } = await sendToContent(tabId, { type: 'ordersQueue' });
  const remembered = settings.lastOrdersExport;

  // Only an export this extension made, for this same window, minutes ago.
  // The queue shows a request time but not the range a file covers, so a
  // manual one-day export must never stand in for seven — and a rolling
  // seven-day file must never stand in for a specific month.
  if (
    remembered &&
    remembered.days === days &&
    remembered.month === (range?.label ?? null) &&
    exportAgeMs(remembered.name) < REUSE_WINDOW_MS &&
    rows.some((r) => r.name === remembered.name)
  ) {
    const row = rows.find((r) => r.name === remembered.name);
    return { ...row, reused: true, days, month: range?.label ?? null };
  }

  const before = new Set(rows.map((r) => r.name));

  const end = range ? range.end : new Date();
  const start = range ? range.start : addDays(end, -(days - 1));

  await navigate(tabId, ORDERS_URL);

  const since = Date.now();

  // Submitting is a form POST that NAVIGATES. The page can tear down before it
  // acknowledges the message, so a closed port here means the click landed —
  // not that it failed. Any other error is real and must surface.
  try {
    await sendToContent(tabId, {
      type: 'ordersSubmit',
      startISO: start.toISOString(),
      endISO: end.toISOString(),
    });
  } catch (err) {
    const message = err?.message || String(err);
    const navigatedAway = /message port closed|Receiving end does not exist|Extension context/i.test(
      message
    );
    if (!navigatedAway) throw err;
  }

  await waitForUrl(tabId, /\/orders\/export/);
  await waitForContentScript(tabId);

  // A 7-day export finishes in about a second; a busy month is a bigger job.
  // Scaled by the days actually asked for, not by the setting.
  const spanDays = Math.round((end - start) / 86400000) + 1;
  const row = await pollForNewExport(tabId, {
    command: 'ordersQueue',
    before,
    refresh: 'reload',
    since,
    timeoutMs: Math.min(120000 + spanDays * 1000, 600000),
  });

  await chrome.storage.local.set({
    lastOrdersExport: { name: row.name, days, month: range?.label ?? null },
  });
  return { ...row, reused: false, days, month: range?.label ?? null };
}

/**
 * Customer Return and Refund (Orders -> Order Return -> Marketplace -> Manage).
 *
 * Same shape as orders - a date range, a queue, an export built in seconds -
 * and the same reuse rule: only an export this extension made for this window.
 * The range is the same days as orders. Unlike orders there is no month mode:
 * the returns report only ever follows the rolling window.
 *
 * Whether submitting navigates to the queue is not known, so after the click we
 * go to the queue ourselves rather than waiting to land there.
 */
async function runReturns(tabId, settings) {
  const synced = await syncReturnsOnce(tabId, 'returns');
  await navigate(tabId, RETURNS_QUEUE_URL);

  const days = windowDays(settings);
  const { rows } = await sendToContent(tabId, { type: 'returnsQueue' });
  const remembered = settings.lastReturnsExport;

  if (
    !syncChanged(synced) &&
    remembered &&
    remembered.days === days &&
    exportAgeMs(remembered.name) < REUSE_WINDOW_MS &&
    rows.some((r) => r.name === remembered.name)
  ) {
    const row = rows.find((r) => r.name === remembered.name);
    return { ...row, reused: true, days };
  }

  const before = new Set(rows.map((r) => r.name));
  const end = new Date();
  const start = addDays(end, -(days - 1));

  await navigate(tabId, RETURNS_URL);
  const since = Date.now();

  try {
    await sendToContent(tabId, {
      type: 'returnsSubmit',
      startISO: start.toISOString(),
      endISO: end.toISOString(),
    });
  } catch (err) {
    const message = err?.message || String(err);
    const navigatedAway = /message port closed|Receiving end does not exist|Extension context/i.test(
      message
    );
    if (!navigatedAway) throw err;
  }

  await navigate(tabId, RETURNS_QUEUE_URL);

  const row = await pollForNewExport(tabId, {
    command: 'returnsQueue',
    before,
    refresh: 'reload',
    since,
    timeoutMs: 120000,
  });

  await chrome.storage.local.set({ lastReturnsExport: { name: row.name, days } });
  return { ...row, reused: false, days };
}

/**
 * Presses SiteGiant's "Sync Customer Return Order" once per run, before the
 * first returns export, so the file holds what Shopee and TikTok know now
 * (Anson, 17 Nov 2026). A sync that fails does not stop the export: SiteGiant
 * syncs on its own too, and the file is still worth having.
 */
async function syncReturnsOnce(tabId, reportId) {
  if (state.returnsSynced) return state.returnsSynced;
  setResult(reportId, { status: 'exporting', message: 'Syncing returns in SiteGiant…' });
  await navigate(tabId, RETURNS_URL);
  try {
    const res = await sendToContent(tabId, { type: 'returnsSync' });
    state.returnsSynced = res && !res.error ? res : { ok: false, error: res?.error };
  } catch (err) {
    state.returnsSynced = { ok: false, error: err?.message || String(err) };
  }
  setResult(reportId, { status: 'exporting', message: 'Asking SiteGiant…' });
  return state.returnsSynced;
}

/** Whether the sync brought anything in: then an export made before it is out of date. */
const syncChanged = (synced) => Boolean(synced && (synced.inserted > 0 || synced.updated > 0));

/** One line for the popup: what the sync did. */
function syncNote(synced) {
  if (!synced) return '';
  if (!synced.ok) return ' · SiteGiant sync did not run';
  return ` · synced first: ${synced.inserted} new, ${synced.updated} updated`;
}

/** Failed Delivery and Return: the same steps as Customer Return and Refund, on the other tab. */
async function runFailedDelivery(tabId, settings) {
  const synced = await syncReturnsOnce(tabId, 'failedDelivery');
  const windows = [];
  for (let i = 0; i < FAILED_DELIVERY_WINDOWS; i += 1) {
    try {
      windows.push(await exportFailedWindow(tabId, settings, i, synced));
    } catch (err) {
      // The newest month is the one that matters; an older one failing is said, not fatal.
      if (i === 0) throw err;
      windows.push({ error: err?.message || String(err), index: i });
    }
  }
  return { windows, days: FAILED_DELIVERY_DAYS * FAILED_DELIVERY_WINDOWS };
}

/** A date as YYYY-MM-DD on the browser's own (Malaysian) calendar. */
function localISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** One month of orders, `index` months back (0 = the last 30 days, ending today). */
async function exportFailedWindow(tabId, settings, index, synced) {
  await navigate(tabId, RETURNS_QUEUE_URL);

  const days = FAILED_DELIVERY_DAYS;
  const { rows } = await sendToContent(tabId, { type: 'failedQueue' });
  const remembered = index === 0 ? settings.lastFailedDeliveryExport : null;
  if (
    !syncChanged(synced) &&
    remembered &&
    remembered.days === days &&
    exportAgeMs(remembered.name) < REUSE_WINDOW_MS &&
    rows.some((r) => r.name === remembered.name)
  ) {
    const row = rows.find((r) => r.name === remembered.name);
    return { ...row, reused: true, days, index };
  }

  const before = new Set(rows.map((r) => r.name));
  const { top: listedAbove } = await sendToContent(tabId, { type: 'exportList' });
  const end = addDays(new Date(), -index * days);
  const start = addDays(end, -(days - 1));

  await navigate(tabId, RETURNS_URL);
  const since = Date.now();

  let submitted = null;
  try {
    submitted = await sendToContent(tabId, { type: 'failedSubmit', startISO: start.toISOString(), endISO: end.toISOString() });
  } catch (err) {
    const message = err?.message || String(err);
    if (!/message port closed|Receiving end does not exist|Extension context/i.test(message)) throw err;
  }
  if (submitted?.empty) return { empty: true, days, index };

  await navigate(tabId, RETURNS_QUEUE_URL);
  // The queue has its own Refresh button, which re-reads the list in place;
  // no more reloading the whole tab every two seconds.
  const row = await pollForNewExport(tabId, {
    command: 'failedQueue',
    before,
    refresh: 'button',
    since,
    timeoutMs: 120000,
    listedAbove,
    noRowMs: 20000,
    marker: 'Failed_Delivery_Return_',
    noRowMessage:
      `SiteGiant made no Failed Delivery export for orders ${localISO(start)} to ${localISO(end)} ` +
      '(no new row in its Exported list), so the extension stopped instead of waiting',
  });
  if (index === 0) await chrome.storage.local.set({ lastFailedDeliveryExport: { name: row.name, days } });
  return { ...row, reused: false, days, index };
}

/**
 * Failed deliveries come as up to three files (one per month of orders). Each
 * is saved and sent like any report; the counts are added up into one line.
 * Returns whether anything reached ProfitLens.
 */
async function saveAndPushWindows(report, run, settings) {
  const total = { created: 0, updated: 0, unchanged: 0 };
  const notes = [];
  let pushedAny = false;
  for (const w of run.windows) {
    const label = w.index === 0 ? 'last 30 days' : `${w.index * 30}–${w.index * 30 + 29} days back`;
    if (w.error) { notes.push(`${label}: ${w.error}`); continue; }
    if (w.empty) continue;
    setResult(report.id, { status: 'downloading', message: `Downloading orders of the ${label}…`, filename: w.name });
    const { base64, size } = await fetchZip(w.url);
    await saveFile(base64, w.name);
    if (!settings.push) continue;
    if (size > MAX_UPLOAD_BYTES) { notes.push(`${label}: file too big for ProfitLens (${(size / 1048576).toFixed(1)} MB)`); continue; }
    setResult(report.id, { status: 'pushing', message: `Sending orders of the ${label} to ProfitLens…`, filename: w.name });
    const pushed = await pushToProfitLens(report, w.name, base64, settings);
    pushedAny = true;
    total.created += pushed.created ?? 0;
    total.updated += pushed.updated ?? 0;
    total.unchanged += pushed.unchanged ?? 0;
  }
  const files = run.windows.filter((w) => !w.empty && !w.error).length;
  const message =
    files === 0
      ? `SiteGiant has none for orders of the last ${run.days} days`
      : settings.push
        ? `${total.created} new · ${total.updated} updated · ${total.unchanged} unchanged · orders of the last ${run.days} days (${files} file${files === 1 ? '' : 's'})`
        : `Saved ${files} file${files === 1 ? '' : 's'} · orders of the last ${run.days} days`;
  setResult(report.id, {
    status: notes.length && files === 0 ? 'error' : 'done',
    message: message + syncNote(state.returnsSynced) + (notes.length ? ` · not read: ${notes.join('; ')}` : ''),
    counts: total,
  });
  return pushedAny;
}

/**
 * Stock & Cost (Batch Edit -> Basic Info -> All).
 *
 * No date range exists for this export: it is always a full snapshot of every
 * SKU. So any same-day file is equivalent to one we would create, and reuse is
 * unconditional — unlike orders.
 */
async function runStockCost(tabId) {
  await navigate(tabId, BATCH_EDIT_URL);

  const { rows } = await sendToContent(tabId, { type: 'batchQueue' });

  // Newest first, but sort explicitly rather than trusting the table's order.
  const newest = rows.slice().sort((a, b) => exportAgeMs(a.name) - exportAgeMs(b.name))[0];
  if (newest && exportAgeMs(newest.name) < REUSE_WINDOW_MS) {
    return { ...newest, reused: true };
  }

  const before = new Set(rows.map((r) => r.name));
  const since = Date.now();
  await sendToContent(tabId, { type: 'batchGenerate' });

  const row = await pollForNewExport(tabId, {
    command: 'batchQueue',
    before,
    refresh: 'button',
    since,
  });

  return { ...row, reused: false };
}

/* ------------------------------------------------------------------ *
 * Fetching and saving.
 *
 * The CDN links carry no token and need no cookie, so the worker can fetch
 * them directly. (Worth knowing: that also means anyone holding a link can
 * retrieve the file. SiteGiant's design, not ours.)
 * ------------------------------------------------------------------ */
async function fetchZip(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const buffer = await res.arrayBuffer();

  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return { base64: btoa(binary), size: bytes.length };
}

/**
 * downloads.download({filename}) is a SUGGESTION, not an instruction — another
 * extension listening on onDeterminingFilename can override it, which is how
 * files ended up loose in Downloads on the Shopee twin. We re-assert our path
 * through the same listener. Saves are serial, so one pending path is enough.
 */
let pendingPath = null;

/* ------------------------------------------------------------------ *
 * Surviving the service worker
 *
 * `pendingPath` and `state.folder` lived only in this worker's memory, and
 * MV3 stops an idle worker — which a run spends minutes being, while it waits
 * on SiteGiant to generate an export. When the worker came back for the
 * download event both were gone, no name was suggested, and Chrome fell back
 * to its own: "download.zip". The extension then correctly reported that
 * something had overridden it, and pointed at other extensions, when the name
 * had in fact been dropped here.
 *
 * storage.session holds this across worker restarts without touching disk,
 * and Chrome clears it on exit, so a stale run cannot outlive the browser.
 * ------------------------------------------------------------------ */
function persistRun() {
  return chrome.storage.session
    .set({
      runtimeState: {
        running: state.running,
        folder: state.folder,
        pendingPath,
      },
    })
    .catch(() => {});
}

async function hydrateRun() {
  if (state.running) return;
  try {
    const { runtimeState } = await chrome.storage.session.get('runtimeState');
    if (runtimeState && runtimeState.running) {
      state.running = true;
      state.folder = runtimeState.folder;
      if (!pendingPath) pendingPath = runtimeState.pendingPath || null;
    }
  } catch (_) {
    /* nothing worth restoring */
  }
}

// Started at module evaluation, so a woken worker is already catching up
// before the download event it was woken for is handled. `hydrated` flips once
// it has settled, which is what lets the filename listener answer without
// waiting — see the listener for why that decides where the file lands.
let hydrated = false;
const hydrating = hydrateRun().then(() => {
  hydrated = true;
});

/**
 * A run waits minutes on SiteGiant, and Chrome stops an idle worker after
 * about 30 seconds. Any extension API call resets that timer; hydrateRun() is
 * the safety net for when this is not enough.
 */
let keepAliveTimer = null;

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

/**
 * The path this download should take, or null to leave it to Chrome.
 *
 * Deliberately synchronous: it only reads what is already in memory.
 */
function decideDownloadPath(item) {
  if (!pendingPath) return null;
  if (item.byExtensionId !== chrome.runtime.id) return null;
  return pendingPath;
}

/* ------------------------------------------------------------------ *
 * Who else is answering Chrome about downloads.
 *
 * Chrome asks every extension holding the downloads permission about every
 * download in the browser, and hands us the asking extension's id. We abstain
 * on those - see the listener below - but the id is worth keeping, because it
 * is the single fact that would have ended the August 2026 filename hunt in
 * minutes rather than a fortnight. It costs nothing and needs no permission;
 * asking Chrome the same question means declaring "management", which changes
 * the install warning to say this extension reads the list of installed
 * extensions.
 *
 * In memory only, and deliberately not persisted. A sighting matters while the
 * worker that saw it is alive - which is exactly the run being diagnosed - and
 * writing to storage from this listener would mean doing work before it
 * returns, which is the mistake this file has already made twice.
 * ------------------------------------------------------------------ */
const otherDownloaders = new Map();

function noteOtherDownloader(id, at) {
  if (!id) return;
  const seen = otherDownloaders.get(id) || { id, count: 0, lastAt: 0 };
  seen.count += 1;
  seen.lastAt = at;
  otherDownloaders.set(id, seen);
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // SAY NOTHING ABOUT DOWNLOADS THAT ARE NOT OURS.
  //
  // Calling suggest() with no argument is still an ANSWER, and Chrome gives
  // the final word to the most recently installed extension that answers. So
  // this listener, by politely saying "no opinion" about every download in the
  // browser, was overriding whoever did have an opinion — including the Shopee
  // twin, whose files then landed in plain Downloads under Chrome's own names.
  //
  // That is the whole reason "download (2).zip" kept coming back. It was never
  // a stranger's download manager: it was these two extensions taking turns.
  // Each release made one of them the newest, and the newest silenced the
  // other. The dates line up exactly — Shopee v1.14.4 shipped 14 Aug and
  // SiteGiant broke on the 15th; SiteGiant v1.11.0 went on on 17 Aug and
  // Shopee broke the same afternoon.
  //
  // Returning without touching suggest() is a real abstention: Chrome does not
  // count this extension for this download at all. And byExtensionId is known
  // synchronously from the event itself, so this needs no stored state and is
  // correct even on a worker that has just woken up.
  if (item.byExtensionId !== chrome.runtime.id) {
    // Wrapped, and nothing else. If this ever threw, the listener would leave
    // without answering AND without abstaining cleanly, which is the exact
    // failure the guard above exists to prevent. A dropped sighting costs a
    // line in a diagnostics report; a thrown listener costs the file.
    try { noteOtherDownloader(item.byExtensionId, Date.now()); } catch (_) { /* never worth a download */ }
    return;
  }

  // ANSWER SYNCHRONOUSLY WHENEVER POSSIBLE.
  //
  // This listener used to await hydration on every download, even a warm
  // worker mid-run with the path sitting in memory. That looked correct and
  // was not: an answer that arrives after Chrome has settled on a filename is
  // the same as no answer at all, and Chrome falls back to its own name —
  // "download.zip", then "download (1).zip" for the second file of the run.
  // It is a race, so it passed here and failed on a slower machine, which is
  // the worst way for a bug to behave. The Shopee twin lost a whole run to
  // this on 10 Aug and has answered synchronously ever since.
  //
  // On a worker that is already awake — which the keep-alive exists to ensure
  // during a run — everything needed is in memory, so this is decided before
  // the listener returns.
  // `pendingPath` in memory is authoritative — hydration only ever fills a
  // blank one — so it is as good a reason to answer at once as hydration is.
  // NEVER ANSWER BLANK ABOUT OUR OWN FILE.
  //
  // suggest() with no arguments is not silence. Chrome's own documentation:
  // listeners may call suggest without arguments "in order to allow the
  // download to use downloadItem.filename" — that is the tentative name Chrome
  // invented from the URL, and our zip comes from a data: URL with no name in
  // it, so that name is "download.zip". Answering blank therefore throws away
  // the path we passed to downloads.download() and asks for the bad name by
  // hand. Returning instead is a true abstention: Chrome is not counted for
  // this download at all, and the path we asked for stands.
  if (hydrated || pendingPath) {
    const path = decideDownloadPath(item);
    if (path) suggest({ filename: path, conflictAction: 'overwrite' });
    return;
  }

  // A worker woken by this very event, with nothing in memory yet.
  //
  // This used to return true and answer after hydration. That was a bad trade
  // once the mechanics were checked properly:
  //
  //   - Returning true obliges us to call suggest(), or the download stalls
  //     for ever. So the failure path is forced to answer blank...
  //   - ...and blank means "use downloadItem.filename", which is Chrome's
  //     guess from the URL. Our zip is a data: URL with no name in it, so the
  //     guess is "download.zip". The gamble's losing side WAS the bug.
  //   - Abstaining costs nothing here, because the path was already passed to
  //     downloads.download() and stands unless someone overrides it. The
  //     listener is only ever a backstop for this extension.
  //
  // The Shopee twin cannot do this — its downloads are started by Shopee's own
  // page, so its listener is the only thing that can place them, and it has to
  // take the gamble. Ours does not.
  return;
});

/** Waits for Chrome to finish writing, so "saved" is a fact and not a hope. */
async function verifyDownload(downloadId, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!item) throw new Error('Chrome lost track of the download');
    if (item.state === 'complete') return item;
    if (item.state === 'interrupted') {
      throw new Error(`Chrome could not save the file: ${item.error || 'interrupted'}`);
    }
    if (Date.now() > deadline) throw new Error('The download did not finish');
    await new Promise((r) => setTimeout(r, 400));
  }
}

function basename(p) {
  return String(p || '').split(/[\\/]/).pop();
}

/* ------------------------------------------------------------------ *
 * Writing the file ourselves
 *
 * The download route cannot guarantee a filename — see offscreen/offscreen.js
 * for why. When the seller has chosen an output folder we write the file
 * directly and Chrome's naming never enters into it; otherwise we fall back to
 * downloads.download() and behave exactly as before.
 * ------------------------------------------------------------------ */
let offscreenReady = null;

async function ensureOffscreen() {
  // createDocument() throws if one already exists, and there is no "get or
  // create". Asking Chrome what is open is the only race-free way to do this.
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;

  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: 'offscreen/offscreen.html',
        // The nearest true reason Chrome offers. There is no "FILE_SYSTEM"
        // reason; this document exists to turn base64 into bytes on disk.
        reasons: ['BLOBS'],
        justification: 'Write report files into the folder the seller chose',
      })
      .finally(() => {
        offscreenReady = null;
      });
  }
  await offscreenReady;
}

/**
 * Writes through the chosen folder. Returns null when that is not possible, so
 * the caller can fall back rather than fail.
 */
async function saveToChosenFolder(base64, filename) {
  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({
      target: 'offscreen-writer',
      segments: [ROOT_FOLDER, state.folder],
      filename,
      base64,
    });

    if (reply?.ok) return reply;

    // Not an error worth stopping for: no folder chosen yet, or the permission
    // lapsed. Both are settled in Options, and the download fallback still
    // produces the file meanwhile.
    if (reply?.reason) lastFolderIssue = reply.reason;
    return null;
  } catch (_) {
    return null;
  }
}

/** Why the last folder write was skipped, surfaced in the popup. */
let lastFolderIssue = null;

async function saveFile(base64, filename) {
  const written = await saveToChosenFolder(base64, filename);
  if (written) {
    // Nothing to verify: the bytes are on disk under this exact name, because
    // we put them there.
    state.lastDownloadId = null;
    state.lastOutputPath = written.path;
    persist();
    return { downloadId: null, path: written.path, viaFolder: true };
  }

  const path = `${ROOT_FOLDER}/${state.folder}/${filename}`;
  pendingPath = path;
  // Awaited, not fired and forgotten: the download starts on the next line and
  // the listener may be reading this back from a worker that restarted since.
  await persistRun();

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: `data:${
        /\.xlsx$/i.test(filename)
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/zip'
      };base64,${base64}`,
      filename: path,
      conflictAction: 'overwrite',
      saveAs: false,
    });
  } finally {
    // Cleared on a beat: onDeterminingFilename fires just after download()
    // resolves, so releasing it immediately would race the listener.
    setTimeout(() => {
      pendingPath = null;
      persistRun();
    }, 5000);
  }

  const item = await verifyDownload(downloadId);

  state.lastDownloadId = downloadId;
  persist();

  // A NAME IS NOT WORTH THE RUN.
  //
  // If Chrome saved it under another name, something else on this machine
  // holds the downloads permission and overrode us. That used to throw, which
  // ended the report — and with it the ProfitLens import, which never needed
  // the file at all: the bytes go up from memory, and this copy on disk is for
  // the seller's records. Trading a whole import for the name of a spare copy
  // is the wrong way round. Report it and carry on.
  const saved = basename(item.filename);
  return {
    downloadId,
    path: item.filename,
    misnamed: saved && saved !== filename ? saved : null,
  };
}

/* ------------------------------------------------------------------ *
 * Pushing into ProfitLens.
 * ------------------------------------------------------------------ */
/**
 * Finds a ProfitLens tab we can actually run in.
 *
 * Two traps, both hit in practice:
 *  - Chrome match patterns cannot contain a port, so `http://localhost:3000/*`
 *    matches nothing. Origins are compared in JS instead, which keeps the port
 *    meaningful when choosing a tab while the manifest stays portless.
 *  - The first matching tab is not necessarily a usable one. A discarded
 *    (memory-saved) or errored tab reports the right URL but cannot be
 *    scripted at all. So every candidate is tried, and if none answer, a fresh
 *    tab is opened — a new load auto-injects the declared content script.
 */
async function ensureProfitLensTab(origin) {
  const all = await chrome.tabs.query({});
  const candidates = all.filter(
    (t) => t.url && (t.url === origin || t.url.startsWith(`${origin}/`))
  );

  for (const tab of candidates) {
    if (tab.discarded) continue;
    try {
      await waitForContentScript(tab.id, 'content/profitlens.js', 6000);
      return tab.id;
    } catch (_) {
      /* unusable — try the next one */
    }
  }

  const tab = await chrome.tabs.create({ url: origin, active: false });
  await awaitTabLoad(tab.id);
  await waitForContentScript(tab.id, 'content/profitlens.js');
  return tab.id;
}

async function pushToProfitLens(report, filename, base64, settings) {
  const origin = settings.profitLensOrigin.replace(/\/+$/, '');

  let tabId;
  try {
    tabId = await ensureProfitLensTab(origin);
  } catch (err) {
    // Chrome withholding host access is a settings problem, not a code one,
    // and the raw message gives no clue what to do about it.
    if (/Cannot access contents|must request permission/i.test(err?.message || '')) {
      throw new Error(
        `Chrome is blocking access to ${origin}. Open chrome://extensions → ` +
          'SiteGiant Downloader → Details → Site access → "On all sites". ' +
          'The file is saved either way.'
      );
    }
    throw err;
  }

  const res = await chrome.tabs.sendMessage(tabId, {
    type: 'push',
    endpoint: report.endpoint,
    filename,
    base64,
  });

  if (res && res.error) {
    if (res.error === 'NOT_LOGGED_IN') {
      throw new Error('Not logged in to ProfitLens — the file is saved, log in and press Push');
    }
    throw new Error(res.error);
  }
  return res;
}

/* ------------------------------------------------------------------ *
 * The run.
 * ------------------------------------------------------------------ */
async function runReports(ids, { month, trigger = 'manual' } = {}) {
  if (state.running) return publicState();

  const settings = await getSettings();

  // A month can only mean orders. SiteGiant's Batch Edit exports the stock and
  // cost as they are RIGHT NOW — there is no historical version to ask for, so
  // running it for July would quietly file today's stock under July.
  const wanted = month ? ids.filter((id) => id === 'orders') : ids;
  const selected = REPORTS.filter((r) => wanted.includes(r.id));

  if (selected.length === 0) {
    return publicState();
  }

  state = {
    running: true,
    cancelled: false,
    startedAt: Date.now(),
    finishedAt: null,
    // A month's export is filed under that month, not under today. Twelve
    // backfill runs would otherwise all land in one folder named for the day
    // they happened to be fetched, which tells you nothing about what is in it.
    folder: month ? `${month}-monthly` : dateFolder(new Date()),
    lastDownloadId: null,
    lastOutputPath: null,
    results: blankResults(selected.map((r) => r.id)),
  };
  persist();
  persistRun();
  startKeepAlive();

  let tabId;
  try {
    tabId = await ensureSiteGiantTab();
    const login = await sendToContent(tabId, { type: 'checkLogin' });
    if (!login.ok) throw new Error('Please log in to SiteGiant first');
  } catch (err) {
    for (const r of selected) setResult(r.id, { status: 'error', message: err.message });
    state.running = false;
    state.finishedAt = Date.now();
    persist();
    persistRun();
    stopKeepAlive();
    return publicState();
  }

  let anyPushed = false;

  for (const report of selected) {
    if (state.cancelled) {
      setResult(report.id, { status: 'error', message: 'Cancelled' });
      continue;
    }

    try {
      setResult(report.id, { status: 'exporting', message: 'Asking SiteGiant…' });

      const row =
        report.id === 'orders'
          ? await runOrders(tabId, settings, { month })
          : report.id === 'returns'
            ? await runReturns(tabId, settings)
            : report.id === 'failedDelivery'
              ? await runFailedDelivery(tabId, settings)
              : await runStockCost(tabId);

      if (row.windows) {
        anyPushed = (await saveAndPushWindows(report, row, settings)) || anyPushed;
        continue;
      }

      if (row.empty) {
        setResult(report.id, { status: 'done', message: `SiteGiant has none for orders of the last ${row.days} days` });
        continue;
      }

      // Say WHY a file was reused. "Reusing today's export" looked like a
      // failure to generate — the age is the whole explanation.
      const ageMin = Math.max(0, Math.round(exportAgeMs(row.name) / 60000));
      setResult(report.id, {
        status: 'downloading',
        message: row.reused
          ? `Reusing the export from ${ageMin} min ago`
          : 'Built a fresh export · downloading…',
        filename: row.name,
      });

      const { base64, size } = await fetchZip(row.url);
      const { misnamed } = await saveFile(base64, row.name);

      // Appended to whatever the report ends up saying, so the seller can find
      // the file. Naming it is the point: "download (4).zip" in plain
      // Downloads is otherwise impossible to connect to this report.
      const nameNote = misnamed
        ? ` · saved as "${misnamed}" — another extension on this computer renamed it. ` +
          'Set a reports folder in Options and this extension writes the file itself.'
        : '';

      setResult(report.id, {
        status: settings.push ? 'pushing' : 'done',
        message: settings.push
          ? 'Sending to ProfitLens…'
          : `Saved (${Math.round(size / 1024)} KB)${nameNote}`,
        filename: row.name,
        size,
      });

      if (settings.push) {
        // Designed from the start, but only written once a backfill made it
        // reachable. multer rejects anything over 15 MB, and its error says
        // nothing about what to do next.
        if (size > MAX_UPLOAD_BYTES) {
          throw new Error(
            `That export is ${(size / 1048576).toFixed(1)} MB and ProfitLens accepts 15 MB. ` +
              'The file is saved — lower "days of orders" in Settings and run again.'
          );
        }

        const pushed = await pushToProfitLens(report, row.name, base64, settings);
        anyPushed = true;
        setResult(report.id, {
          status: 'done',
          message:
            `${pushed.created} new · ${pushed.updated} updated · ${pushed.unchanged} unchanged` +
            (row.reused ? ` · from a ${ageMin} min old export` : '') +
            (report.id === 'returns' || report.id === 'failedDelivery' ? syncNote(state.returnsSynced) : '') +
            nameNote,
          counts: pushed,
        });
      }
    } catch (err) {
      setResult(report.id, { status: 'error', message: err?.message || String(err) });
    }
  }

  if (anyPushed) {
    await chrome.storage.local.set({ lastSuccessfulPush: new Date().toISOString() });
  }

  await recordHistory({ month, days: month ? null : windowDays(settings), selected, trigger });

  state.running = false;
  state.finishedAt = Date.now();
  persist();
  persistRun();
  stopKeepAlive();
  return publicState();
}

/** How many past runs to keep. Enough to answer "did I already do June?". */
const HISTORY_LIMIT = 60;

/**
 * Appends this run to the history the popup shows.
 *
 * Exists because of the month picker: pulling a past month creates a permanent
 * export on SiteGiant's side, so "have I already done June?" is a question worth
 * being able to answer without going and looking at their Exported list.
 *
 * Records what was ASKED FOR and what came back, including failures — a run that
 * errored is exactly the one you need to see again.
 */
async function recordHistory({ month, days, selected, trigger = 'manual' }) {
  const entry = {
    at: Date.now(),
    trigger,
    month: month ?? null,
    days: days ?? null,
    folder: state.folder,
    reports: selected.map((report) => {
      const result = state.results[report.id] ?? {};
      return {
        id: report.id,
        label: report.label,
        status: result.status ?? 'unknown',
        filename: result.filename ?? null,
        message: result.message ?? '',
        counts: result.counts
          ? {
              created: result.counts.created ?? 0,
              updated: result.counts.updated ?? 0,
              unchanged: result.counts.unchanged ?? 0,
            }
          : null,
      };
    }),
  };

  const { history = [] } = await chrome.storage.local.get('history');
  history.unshift(entry);
  await chrome.storage.local.set({ history: history.slice(0, HISTORY_LIMIT) });
}

function publicState() {
  return {
    running: state.running,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    folder: state.folder,
    results: state.results,
    reports: REPORTS.map((r) => ({ id: r.id, label: r.label })),
  };
}

async function revealFolder() {
  if (state.lastDownloadId != null) {
    try {
      await chrome.downloads.show(state.lastDownloadId);
      return { ok: true };
    } catch (_) {
      /* fall through */
    }
  }

  // Written into the seller's own folder, so there is no download to reveal and
  // no extension API that opens an arbitrary directory. Saying where the file
  // is beats opening the Downloads folder, which is the one place it is NOT.
  if (state.lastOutputPath) {
    return { ok: true, folder: state.lastOutputPath };
  }

  chrome.downloads.showDefaultFolder();
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * Update check.
 *
 * The worker only CHECKS. Installing writes to the extension's own folder,
 * which only the options page can do (it needs a user-granted directory
 * handle), so that half lives there.
 * ------------------------------------------------------------------ */
function currentVersion() {
  return chrome.runtime.getManifest().version;
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function rawUrl(cfg, file) {
  return `https://raw.githubusercontent.com/${cfg.owner}/${cfg.repo}/${cfg.branch}/${file}`;
}

async function checkUpdate() {
  const settings = await getSettings();
  const cfg = settings.updateSource;

  try {
    const res = await fetch(`${rawUrl(cfg, 'update.json')}?t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();

    const available = compareVersions(manifest.version, currentVersion()) > 0;
    const info = {
      checkedAt: Date.now(),
      available,
      latest: manifest.version,
      current: currentVersion(),
      notes: manifest.notes || [],
    };
    await chrome.storage.local.set({ updateInfo: info });
    return info;
  } catch (err) {
    const info = {
      checkedAt: Date.now(),
      available: false,
      current: currentVersion(),
      error: err?.message || String(err),
    };
    await chrome.storage.local.set({ updateInfo: info });
    return info;
  }
}

/* ------------------------------------------------------------------ *
 * The daily run (v1.16.0, 30 Nov 2026).
 *
 * Every report, once a day at autoSyncTime, in this Chrome — the one that holds
 * the SiteGiant login — without anyone pressing Sync. chrome.alarms is the only
 * timer that survives the service worker going to sleep. Chrome may drop alarms
 * when it restarts, so the alarm is re-armed on every start, and a start after
 * the time on a day that has not run yet runs it then (Chrome was closed at
 * 06:30, or the PC was off).
 *
 * The run is the same runReports a click starts, so the reuse rules (a recent
 * export is reused, not rebuilt) and ProfitLens's own de-duplication hold.
 * Afterwards it tells ProfitLens how it went; a failed scheduled run — SiteGiant
 * logged out, above all — goes to the seller on Telegram from there. When
 * ProfitLens itself is logged out the report cannot be sent, and ProfitLens's
 * 08:00 check notices that no orders arrived instead.
 * ------------------------------------------------------------------ */
const DAILY_ALARM = 'dailySync';
const CATCH_UP_ALARM = 'dailySyncCatchUp';
const RETRY_ALARM = 'dailySyncRetry';

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The next time of day `hh:mm` from `now`, local time. */
function nextDailyAt(time, now = new Date()) {
  const [h, m] = time.split(':').map(Number);
  const t = new Date(now);
  t.setHours(h, m, 0, 0);
  if (t <= now) t.setDate(t.getDate() + 1);
  return t.getTime();
}

/** Today's run time has passed and today has not run: a start should catch up. */
function dueToday(settings, lastAutoSyncDay, now = new Date()) {
  if (!settings.autoSync || lastAutoSyncDay === localDay(now)) return false;
  const [h, m] = settings.autoSyncTime.split(':').map(Number);
  const t = new Date(now);
  t.setHours(h, m, 0, 0);
  return now >= t;
}

async function scheduleDaily({ catchUp = false } = {}) {
  const settings = await getSettings();
  await chrome.alarms.clear(DAILY_ALARM);
  await chrome.alarms.clear(CATCH_UP_ALARM);
  if (!settings.autoSync) {
    await chrome.storage.local.set({ nextAutoSync: null });
    return null;
  }
  const when = nextDailyAt(settings.autoSyncTime);
  chrome.alarms.create(DAILY_ALARM, { when, periodInMinutes: 24 * 60 });
  await chrome.storage.local.set({ nextAutoSync: when });
  if (catchUp) {
    const { lastAutoSyncDay } = await chrome.storage.local.get('lastAutoSyncDay');
    // A minute's grace so Chrome and the SiteGiant session are up first.
    if (dueToday(settings, lastAutoSyncDay)) chrome.alarms.create(CATCH_UP_ALARM, { delayInMinutes: 1 });
  }
  return when;
}

/** Tells ProfitLens how a run went. Never throws: a failed report is logged in history only. */
async function reportRun(settings, run) {
  try {
    const tabId = await ensureProfitLensTab(settings.profitLensOrigin.replace(/\/+$/, ''));
    const res = await chrome.tabs.sendMessage(tabId, { type: 'reportRun', run });
    return res && !res.error ? { ok: true, ...res } : { ok: false, error: res?.error || 'no answer' };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * The scheduled run. `force` (Options → Run it now) runs even if today already
 * ran, so the whole path — export, push, report — can be tried on demand.
 */
async function runScheduled({ force = false } = {}) {
  const settings = await getSettings();
  if (!settings.autoSync && !force) return { skipped: 'off' };
  const today = localDay();
  const { lastAutoSyncDay } = await chrome.storage.local.get('lastAutoSyncDay');
  if (!force && lastAutoSyncDay === today) return { skipped: 'already ran today' };
  if (state.running) {
    // Someone pressed Sync at the same moment: try again in ten minutes.
    chrome.alarms.create(RETRY_ALARM, { delayInMinutes: 10 });
    return { skipped: 'busy' };
  }
  // Marked before running, so a crash mid-run is not repeated every start.
  await chrome.storage.local.set({ lastAutoSyncDay: today });
  const startedAt = new Date().toISOString();
  await runReports(REPORTS.map((r) => r.id), { trigger: 'scheduled' });
  const results = Object.entries(state.results).map(([id, r]) => ({ id, status: r.status, message: r.message || '' }));
  const reported = settings.push
    ? await reportRun(settings, { trigger: 'scheduled', version: currentVersion(), startedAt, results })
    : { ok: false, error: 'push to ProfitLens is off' };
  const lastAutoSync = {
    at: Date.now(),
    ok: results.every((r) => r.status === 'done'),
    failed: results.filter((r) => r.status !== 'done').map((r) => `${r.id}: ${r.message}`),
    reported: reported.ok,
    reportError: reported.ok ? null : reported.error,
    alerted: reported.alerted === true,
  };
  await chrome.storage.local.set({ lastAutoSync });
  return lastAutoSync;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (![DAILY_ALARM, CATCH_UP_ALARM, RETRY_ALARM].includes(alarm.name)) return;
  runScheduled().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  scheduleDaily({ catchUp: true }).catch(() => {});
});

/* ------------------------------------------------------------------ *
 * Messages.
 * ------------------------------------------------------------------ */
async function handle(msg) {
  switch (msg.type) {
    case 'ping':
      return { ok: true };
    case 'getState':
      return publicState();
    case 'run':
      return runReports(msg.ids && msg.ids.length ? msg.ids : REPORTS.map((r) => r.id), {
        month: msg.month ?? null,
      });
    case 'cancel':
      state.cancelled = true;
      return { ok: true };
    case 'openFolder':
      return revealFolder();
    case 'openOptions':
      chrome.runtime.openOptionsPage();
      return { ok: true };
    case 'checkUpdate':
      return checkUpdate();
    case 'getHistory': {
      const { history = [] } = await chrome.storage.local.get('history');
      return { history };
    }

    // Everything the Options page needs for "Copy diagnostics", gathered here
    // because the worker is the only side that can see the run history and the
    // sightings above. The formatting lives in lib/diagnostics.js so it can be
    // tested without a browser.
    case 'getDiagnostics': {
      const settings = await getSettings();
      const stored = await chrome.storage.local.get(['history', 'updateInfo']);
      return {
        ok: true,
        report: Diagnostics.buildReport({
          now: Date.now(),
          extension: {
            name: chrome.runtime.getManifest().name,
            version: currentVersion(),
            id: chrome.runtime.id
          },
          browser: navigator.userAgent,
          platform: (navigator.userAgentData && navigator.userAgentData.platform) || '',
          folder: {
            chosen: msg.reportsFolder === true,
            name: msg.reportsFolderName || '',
            extensionFolderGranted: msg.extensionFolderGranted === true
          },
          updateSource: settings.updateSource || null,
          updateInfo: stored.updateInfo || null,
          otherExtensions: Array.from(otherDownloaders.values())
            .sort((a, b) => b.lastAt - a.lastAt),
          history: stored.history || [],
          historyLimit: 5,
          notes: [
            'ProfitLens origin: ' + (settings.profitLensOrigin || '(default)'),
            'Push to ProfitLens: ' + (settings.push ? 'on' : 'off')
          ]
        })
      };
    }
    case 'clearHistory':
      await chrome.storage.local.remove('history');
      return { ok: true };
    case 'getSettings':
      return getSettings();
    case 'saveSettings':
      await chrome.storage.local.set(msg.values || {});
      await scheduleDaily();
      return getSettings();
    case 'getAutoSync': {
      const settings = await getSettings();
      const stored = await chrome.storage.local.get(['nextAutoSync', 'lastAutoSync', 'lastAutoSyncDay']);
      return { enabled: settings.autoSync, time: settings.autoSyncTime, ...stored };
    }
    case 'runScheduledNow':
      // Answer at once; the run takes a few minutes and reports in getAutoSync.
      runScheduled({ force: true }).catch(() => {});
      return { started: true };
    default:
      return { error: `Unknown command: ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Addressed to the offscreen writer, not to us. Without this the two would
  // both answer and whichever replied first would win — and this listener
  // replies to anything, so it would usually be this one, with an error for an
  // unknown message type while the file was being written perfectly well.
  if (msg?.target === 'offscreen-writer') return undefined;

  handle(msg)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ error: err?.message || String(err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get('state').then(({ state: saved }) => {
    if (saved) state = { ...saved, running: false };
    setBadge();
  });
  migrateSettings().catch(() => {});
  checkUpdate();
  // After an install or update: arm the daily run, and catch today up if its
  // time has passed (so installing it doubles as its first run).
  scheduleDaily({ catchUp: true }).catch(() => {});
});
