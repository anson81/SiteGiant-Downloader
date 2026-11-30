/**
 * The daily run (v1.16.0): every report once a day, by itself, in the Chrome
 * that holds the SiteGiant login — re-armed on every start, caught up when
 * Chrome was closed at the time, never twice a day, and always reported to
 * ProfitLens so a logged-out SiteGiant reaches the seller on Telegram.
 *
 * Boots background.js against a stub `chrome` (as test-filename-listener.js
 * does) and swaps the two functions that would touch SiteGiant and ProfitLens.
 *
 * Run:  node tools/test-daily-sync.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = path.join(__dirname, '..', 'background', 'background.js');

function boot(stored = {}) {
  const listeners = {};
  const event = (name) => ({ addListener: (fn) => (listeners[name] = listeners[name] || []).push(fn), removeListener() {}, hasListener: () => false });
  const local = JSON.parse(JSON.stringify(stored));
  const alarms = new Map();
  const sent = [];
  const chrome = {
    runtime: {
      id: 'x', getManifest: () => ({ version: '1.16.0', name: 'SiteGiant Downloader' }), getContexts: () => Promise.resolve([]),
      sendMessage: () => Promise.resolve({}), openOptionsPage() {}, reload() {},
      onInstalled: event('installed'), onMessage: event('message'), onStartup: event('startup'),
    },
    action: { setBadgeText: () => Promise.resolve(), setBadgeBackgroundColor: () => Promise.resolve(), setTitle: () => Promise.resolve() },
    downloads: { download: () => Promise.resolve(1), search: () => Promise.resolve([]), onDeterminingFilename: event('df'), onCreated: event('dc'), onChanged: event('dch') },
    storage: {
      local: {
        get: (keys) => Promise.resolve(Object.fromEntries((Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(local)).map((k) => [k, local[k]]))),
        set: (o) => { Object.assign(local, JSON.parse(JSON.stringify(o))); return Promise.resolve(); },
        remove: () => Promise.resolve(),
      },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() },
      onChanged: event('sc'),
    },
    scripting: { executeScript: () => Promise.resolve([]) },
    tabs: {
      create: () => Promise.resolve({ id: 1 }), get: () => Promise.resolve({ id: 1 }), query: () => Promise.resolve([]),
      sendMessage: (_id, msg) => { sent.push(msg); return Promise.resolve({ recorded: true, alerted: true }); },
      onUpdated: event('tu'), onRemoved: event('tr'),
    },
    alarms: {
      create: (name, info) => alarms.set(name, info),
      clear: (name) => Promise.resolve(alarms.delete(name)),
      onAlarm: event('alarm'),
    },
    offscreen: { createDocument: () => Promise.resolve(), closeDocument: () => Promise.resolve() },
    permissions: { contains: () => Promise.resolve(true) },
  };
  const sandbox = {
    chrome, console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder,
    fetch: () => Promise.reject(new Error('no network in tests')), navigator: { userAgent: 'test' },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    structuredClone: (v) => JSON.parse(JSON.stringify(v)), addEventListener() {}, removeEventListener() {},
    importScripts(...paths) {
      for (const rel of paths) {
        const file = path.resolve(path.dirname(SOURCE), rel);
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
      }
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), sandbox, { filename: SOURCE });
  const evaluate = (expr) => vm.runInContext(expr, sandbox);

  // Stand-ins for the parts that would drive SiteGiant and ProfitLens.
  const runs = [];
  sandbox.__runs = runs;
  sandbox.__outcome = 'done';
  evaluate(`
    runReports = async (ids, opts) => {
      __runs.push({ ids, opts });
      state.results = Object.fromEntries(ids.map((id) => [id, __outcome === 'done'
        ? { status: 'done', message: '1 new' }
        : { status: 'error', message: 'Please log in to SiteGiant first' }]));
      return publicState();
    };
    ensureProfitLensTab = async () => 7;
  `);
  return { listeners, local, alarms, sent, runs, evaluate, sandbox };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

(async () => {
  await test('works out the next 06:30, today or tomorrow', () => {
    const w = boot();
    const at = (s) => new Date(s);
    assert.strictEqual(new Date(w.evaluate(`nextDailyAt('06:30', new Date(${+at('2026-12-01T05:00:00')}))`)).toString(), at('2026-12-01T06:30:00').toString());
    assert.strictEqual(new Date(w.evaluate(`nextDailyAt('06:30', new Date(${+at('2026-12-01T07:00:00')}))`)).toString(), at('2026-12-02T06:30:00').toString());
  });

  await test('arms a daily alarm on install, and catches today up when its time has passed', async () => {
    const w = boot();
    w.evaluate(`dueToday = () => true`);
    w.listeners.installed.forEach((fn) => fn({ reason: 'update' }));
    await flush();
    assert.ok(w.alarms.has('dailySync'), 'daily alarm armed');
    assert.strictEqual(w.alarms.get('dailySync').periodInMinutes, 1440);
    assert.ok(w.alarms.has('dailySyncCatchUp'), 'catch-up armed');
  });

  await test('re-arms on every Chrome start (Chrome may drop alarms on restart)', async () => {
    const w = boot();
    w.local.lastAutoSyncDay = w.evaluate('localDay()');
    w.listeners.startup.forEach((fn) => fn());
    await flush();
    assert.ok(w.alarms.has('dailySync'));
    assert.ok(!w.alarms.has('dailySyncCatchUp'), 'no catch-up when today already ran');
  });

  await test('the alarm runs every report once, reports it to ProfitLens, and not twice a day', async () => {
    const w = boot();
    w.listeners.alarm.forEach((fn) => fn({ name: 'dailySync' }));
    await flush();
    assert.strictEqual(w.runs.length, 1);
    assert.deepStrictEqual(Array.from(w.runs[0].ids), ['orders', 'stockcost', 'returns', 'failedDelivery']);
    assert.strictEqual(w.runs[0].opts.trigger, 'scheduled');
    const report = w.sent.find((m) => m.type === 'reportRun');
    assert.ok(report, 'reported to ProfitLens');
    assert.strictEqual(report.run.trigger, 'scheduled');
    assert.strictEqual(report.run.results.length, 4);
    assert.strictEqual(w.local.lastAutoSync.ok, true);
    w.listeners.alarm.forEach((fn) => fn({ name: 'dailySyncCatchUp' }));
    await flush();
    assert.strictEqual(w.runs.length, 1, 'second alarm the same day does nothing');
  });

  await test('a logged-out SiteGiant is reported as a failure (ProfitLens alerts on Telegram)', async () => {
    const w = boot();
    w.sandbox.__outcome = 'loggedOut';
    await w.evaluate(`runScheduled()`);
    const report = w.sent.find((m) => m.type === 'reportRun');
    assert.ok(report.run.results.every((r) => r.status === 'error' && /log in to SiteGiant/.test(r.message)));
    assert.strictEqual(w.local.lastAutoSync.ok, false);
    assert.strictEqual(w.local.lastAutoSync.alerted, true);
  });

  await test('"Run it now" runs even when today already ran; switched off, the alarm is cleared', async () => {
    const w = boot();
    await w.evaluate(`runScheduled()`);
    await w.evaluate(`runScheduled({ force: true })`);
    assert.strictEqual(w.runs.length, 2);
    w.local.autoSync = false;
    await w.evaluate(`scheduleDaily()`);
    assert.ok(!w.alarms.has('dailySync'));
  });

  console.log(`\n${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
