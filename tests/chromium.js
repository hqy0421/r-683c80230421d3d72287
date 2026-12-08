import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { listenLocal } from '../ssr/server.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidence = process.argv[2];
const paths = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome'
].filter(Boolean);

async function discover() {
  for (const path of paths) {
    try {
      await access(path);
      return path;
    } catch {
      if (process.env.CHROME_PATH) throw new Error('CHROME_PATH is not readable');
    }
  }
  throw new Error('Set CHROME_PATH to the local Chrome or Edge executable');
}

async function eventually(label, condition, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await condition();
    if (result) return result;
    await delay(24);
  }
  throw new Error('Timed out: ' + label);
}

class Browser {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.pending = new Map();
    this.events = [];
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (!message.id) {
        this.events.push(message);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Chromium connection closed'));
      }
      this.pending.clear();
    });
  }

  command(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('No Chromium reply for ' + method));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }

  async click(selector) {
    const script = "(() => {const b = document.querySelector(" + JSON.stringify(selector)
      + ").getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2};})()";
    const point = await this.evaluate(script);
    await this.command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }

  async navigate(url) {
    const id = (await this.command('Page.navigate', { url })).loaderId;
    await eventually('page load', () => this.events.some(event =>
      event.method === 'Page.lifecycleEvent' && event.params.name === 'load' && event.params.loaderId === id));
  }
}

async function connect(profile) {
  const port = await eventually('DevTools port', async () => {
    try {
      const value = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      return Number(value.split('\n')[0]);
    } catch {
      return false;
    }
  });
  const debug = 'http://127.0.0.1:' + port;
  const metadata = await (await fetch(debug + '/json/version')).json();
  const tabs = await (await fetch(debug + '/json/list')).json();
  const socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await eventually('DevTools WebSocket', () => socket.readyState === WebSocket.OPEN);
  return { browser: new Browser(socket), metadata };
}

async function runBrowser() {
  const exe = await discover();
  const profile = await mkdtemp(join(root, '.browser-'));
  const server = await listenLocal(0);
  const host = 'http://127.0.0.1:' + server.address().port;
  const launchArgs = [
    '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
    '--disable-background-networking', '--no-first-run', '--no-default-browser-check', 'about:blank'
  ];
  if (process.platform !== 'win32') {
    launchArgs.push('--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage');
  }
  const child = spawn(exe, launchArgs, { windowsHide: true, stdio: 'ignore' });
  let browser;
  try {
    const connected = await connect(profile);
    browser = connected.browser;
    await browser.command('Page.enable');
    await browser.command('Page.setLifecycleEventsEnabled', { enabled: true });
    await browser.command('Runtime.enable');
    await browser.command('Network.enable');
    await browser.command('Network.setCacheDisabled', { cacheDisabled: true });
    await browser.command('Emulation.setDeviceMetricsOverride', {
      width: 1200, height: 720, deviceScaleFactor: 1, mobile: false
    });

    const begin = profile => host + '/begin?route=gallery&profile=' + profile;
    await browser.command('Emulation.setScriptExecutionDisabled', { value: true });
    await browser.navigate(begin('field'));
    const ssr = await browser.evaluate("({reading:document.querySelector('[data-reading]').textContent, ready:!document.querySelector('[data-submit]').disabled, runtime:!!window.hydrateLens})");
    assert.deepEqual(ssr, { reading: '11 人', ready: false, runtime: false });
    await browser.command('Emulation.setScriptExecutionDisabled', { value: false });

    await browser.navigate(begin('training'));
    const report = () => browser.evaluate('window.hydrateLens?.report()');
    await eventually('foyer in import', () => browser.evaluate("document.querySelector('#stop-foyer').dataset.phase === 'loading'"));
    await browser.click('#stop-foyer [data-key="up"]');
    await eventually('queued input', async () => (await report())?.inputs.pending === 1);
    assert.equal(await browser.evaluate("document.querySelector('#stop-foyer [data-reading]').textContent"), '11 人');

    const cold = await eventually('first paint and editor bind', async () => {
      const state = await report();
      if (state?.browser.fcp !== null && state?.areas[0].confirmed !== null) return state;
    });
    const foothold = cold.areas[0];
    const editors = data => data.browser.files.filter(file => /^islands\/(count|check|grade)\.js$/.test(file.path));
    assert.deepEqual(editors(cold).map(file => file.path), ['islands/count.js']);
    assert.ok(editors(cold)[0].transfer > 0);
    assert.ok(foothold.confirmed > cold.browser.fcp);
    assert.ok(foothold.bindMs >= 500);
    assert.equal(cold.review.ready, false);
    assert.equal(foothold.replay, 1);
    assert.equal(cold.review.records.foyer.value, 12);
    await browser.click('#stop-foyer [data-key="up"]');
    await eventually('live use', async () => (await report()).review.records.foyer.value === 13);

    async function advance(id) {
      await browser.evaluate('document.querySelector("#stop-' + id + '").scrollIntoView({block:"center"})');
      await eventually(id + ' bound', async () => (await report()).areas.find(row => row.id === id).confirmed !== null);
    }
    await advance('paper');
    await advance('aisle');
    await advance('annex');
    const reviewed = await eventually('synced handoff', async () => {
      const state = await report();
      return state.review.ready && await browser.evaluate("!document.querySelector('[data-submit]').disabled") ? state : false;
    });
    assert.equal(editors(reviewed).filter(file => file.path === 'islands/count.js').length, 1);
    assert.ok(reviewed.boundaries.reused.includes('annex'));
    assert.equal(reviewed.review.records.foyer.replayed, 1);
    assert.equal(reviewed.review.records.foyer.actions, 2);

    await browser.evaluate("document.querySelector('#experiment').open = true; document.querySelector('[data-save-sample]').click()");
    await eventually('input evidence and timeline', () => browser.evaluate(
      "document.querySelectorAll('[data-action-rows] tr').length === 2 && document.querySelectorAll('[data-trace] .trace-lane').length === 4"));
    assert.equal(await browser.evaluate("document.querySelector('[data-round-progress] progress').value"), 3);
    await browser.command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: profile });
    await browser.evaluate("document.querySelector('[data-export-experiment]').click()");
    const exportFile = 'hydrate-lens-gallery-' + (reviewed.round.slice(0, 8)) + '.json';
    const exported = await eventually('downloaded experiment evidence', async () => {
      try {
        return JSON.parse(await readFile(join(profile, exportFile), 'utf8'));
      } catch {
        return false;
      }
    });
    assert.equal(exported.format, 'hydratelens-experiment-v1');
    assert.equal(exported.takeover.summary.replay, 1);
    assert.equal(exported.sample.route, 'gallery');
    await browser.evaluate("document.querySelector('[data-sync-inspector]').open = true; document.querySelector('[data-sync-inspector] button').click()");
    await eventually('service state aligned', () => browser.evaluate("document.querySelector('[data-inspection-status]').textContent.includes('一致')"));
    await browser.evaluate("document.querySelector('[data-submit]').click()");
    await eventually('browser seal', async () => (await report()).closed);
    const sealed = await report();
    const roundUrl = await browser.evaluate('location.href');
    const sheetResponse = await fetch(roundUrl + '/duties.txt');
    assert.equal(sheetResponse.status, 200);
    const sheet = await sheetResponse.text();
    assert.match(sheet, /安排分流，当前13 人/);
    assert.equal(await browser.evaluate("document.querySelector('#stop-foyer fieldset').disabled"), true);
    assert.match(await (await fetch(roundUrl)).text(), /已交班/);

    // 延时演练的每区容量：超出的输入打开录入缺口，旧输入作废，现场重核后才放行交班。
    await browser.navigate(begin('training'));
    const gapReport = () => browser.evaluate('window.hydrateLens?.report()');
    await eventually('gap round foyer loading', () => browser.evaluate("document.querySelector('#stop-foyer').dataset.phase === 'loading'"));
    for (let n = 0; n < 5; n++) {
      await browser.click('#stop-foyer [data-key="up"]');
      await delay(15);
    }
    await eventually('foyer gap opened', async () => {
      const state = await gapReport();
      const row = state?.areas.find(area => area.id === 'foyer');
      return row?.gapOpened !== null && row?.gapReconfirmed === null;
    });
    const gapped = await gapReport();
    const gapRow = gapped.areas.find(area => area.id === 'foyer');
    assert.ok(gapRow.overflow >= 2, '容量外输入必须显式计入溢出，不能悄悄忽略');
    assert.equal(gapRow.dropped, 3, '缺口打开时排队的旧输入应作废');
    assert.equal(gapped.inputs.overflow >= 2, true);
    assert.equal(gapped.inputs.dropped, 3);
    assert.equal(gapped.review.ready, false, '未闭合缺口必须阻断交班');
    assert.deepEqual(gapped.review.gaps, ['foyer']);
    assert.equal(await browser.evaluate("document.querySelector('#stop-foyer').dataset.phase"), 'breached');
    assert.equal(await browser.evaluate("!document.querySelector('#stop-foyer [data-reconfirm]').hidden"), true);
    assert.equal(await browser.evaluate("document.querySelector('#stop-foyer [data-reading]').textContent"), '11 人');
    // 同页其他区域继续接管，不受缺口影响。
    await browser.evaluate('document.querySelector("#stop-paper").scrollIntoView({block:"center"})');
    await eventually('paper unaffected', async () => (await gapReport()).areas.find(area => area.id === 'paper').confirmed !== null);
    await eventually('foyer editor bound while gap stays open', async () => {
      const state = await gapReport();
      const row = state.areas.find(area => area.id === 'foyer');
      return row.bound !== null && row.gapReconfirmed === null;
    });
    // 回到受影响区域，以现场读数重核闭合，旧输入零补算。
    await browser.evaluate('document.querySelector("#stop-foyer").scrollIntoView({block:"center"})');
    await delay(120);
    await browser.click('#stop-foyer [data-reconfirm]');
    await eventually('foyer gap reconfirmed', async () => (await gapReport()).areas.find(area => area.id === 'foyer').gapReconfirmed !== null);
    const closedGap = await gapReport();
    assert.equal(closedGap.review.records.foyer.replayed, 0, '作废的旧输入不得在重核后补算');
    assert.equal(closedGap.review.gaps.length, 0);
    assert.equal(await browser.evaluate("document.querySelector('#stop-foyer').dataset.phase"), 'live');
    const gapValue = closedGap.review.records.foyer.value;
    await browser.click('#stop-foyer [data-key="up"]');
    await eventually('fresh input after reconfirm', async () => (await gapReport()).review.records.foyer.value === gapValue + 1);
    await browser.evaluate('document.querySelector("#stop-aisle").scrollIntoView({block:"center"})');
    await eventually('aisle bound in gap round', async () => (await gapReport()).areas.find(area => area.id === 'aisle').confirmed !== null);
    const gapReady = await eventually('gap round handoff released', async () => {
      const state = await gapReport();
      return state.review.ready && await browser.evaluate("!document.querySelector('[data-submit]').disabled") ? state : false;
    });
    assert.equal(gapReady.summary.breached.length, 0);
    await browser.evaluate("document.querySelector('[data-submit]').click()");
    await eventually('gap round sealed', async () => (await gapReport()).closed);
    const gapSealed = await gapReport();

    await browser.navigate(begin('field'));
    const fast = await eventually('field first stop', async () => {
      const state = await report();
      if (state?.browser.fcp !== null && state?.areas[0].confirmed !== null) return state;
    });
    await browser.evaluate("document.querySelector('#experiment').open = true");
    await eventually('comparison sample visible', () => browser.evaluate("document.querySelector('[data-comparison]').textContent.includes('training')"));
    const tell = await browser.evaluate("document.querySelector('[data-comparison]').textContent");
    const localRequests = browser.events.filter(item => item.method === 'Network.requestWillBeSent')
      .map(({ params }) => ({ method: params.request.method, url: params.request.url, type: params.type }))
      .filter(item => item.url.startsWith(host + '/'));
    const errors = browser.events.filter(item => item.method === 'Runtime.exceptionThrown');
    assert.deepEqual(errors, []);
    return {
      executable: exe,
      browser: connected.metadata.Browser,
      userAgent: connected.metadata['User-Agent'],
      viewport: { width: 1200, height: 720, scale: 1 },
      origin: host,
      conditions: { cacheDisabled: true, noScript: ssr },
      trainingInitial: cold,
      trainingReady: reviewed,
      trainingSealed: { closed: sealed.closed, readback: sealed.review.records, sheet },
      gapRound: { overflow: gapSealed.inputs.overflow, dropped: gapSealed.inputs.dropped, sealed: gapSealed.closed },
      fieldInitial: fast,
      comparison: tell,
      exportedEvidence: { format: exported.format, replayed: exported.takeover.summary.replay, entries: exported.traffic.entries.length },
      localRequests,
      checks: 6,
      scenarioGroups: ['SSR without JavaScript', 'cold visible boundary and queued click',
        'live click and same-kind module reuse', 'server state, handoff and duty sheet',
        'per-area replay limit opens an input gap until field reconfirmation',
        'compare browser observations across both profiles']
    };
  } finally {
    if (browser) {
      await browser.command('Browser.close').catch(() => {});
      browser.socket.close();
    }
    if (globalThis.process.exitCode === null && globalThis.process.signalCode === null) {
      const exited = once(child, 'exit');
      if (!child.killed) child.kill();
      await exited;
    }
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}

const result = await runBrowser();
if (evidence) await writeFile(resolve(evidence), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({
  browser: result.browser,
  origin: result.origin,
  scenarios: result.checks,
  coldFcp: result.trainingInitial.browser.fcp,
  coldFirstConfirmed: result.trainingInitial.areas[0].confirmed,
  delayedEditor: result.trainingInitial.browser.files.find(file => file.path === 'islands/count.js'),
  fieldFcp: result.fieldInitial.browser.fcp,
  fieldFirstConfirmed: result.fieldInitial.areas[0].confirmed,
  replay: result.trainingReady.inputs.replay,
  live: result.trainingReady.inputs.live,
  sealed: result.trainingSealed.closed
}));
