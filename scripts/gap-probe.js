import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { listenLocal } from '../ssr/server.js';

async function eventually(label, condition, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await condition();
    if (result) return result;
    await delay(30);
  }
  throw new Error('Timed out: ' + label);
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.pending = new Map();
    this.events = [];
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (!message.id) { this.events.push(message); return; }
      const job = this.pending.get(message.id);
      if (!job) return;
      this.pending.delete(message.id);
      clearTimeout(job.timer);
      if (message.error) job.reject(new Error(message.error.message));
      else job.resolve(message.result);
    });
  }
  command(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => reject(new Error('timeout ' + method)), 10000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }
  async click(selector) {
    const point = await this.evaluate("(()=>{const b=document.querySelector(" + JSON.stringify(selector)
      + ").getBoundingClientRect();return{x:b.left+b.width/2,y:b.top+b.height/2};})()");
    await this.command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async navigate(url) {
    const id = (await this.command('Page.navigate', { url })).loaderId;
    await eventually('load', () => this.events.some(e =>
      e.method === 'Page.lifecycleEvent' && e.params.name === 'load' && e.params.loaderId === id));
  }
}

const profile = await mkdtemp(join(tmpdir(), 'hl-gap-'));
const server = await listenLocal(0);
const host = 'http://127.0.0.1:' + server.address().port;
const exe = '/usr/bin/chromium';
const child = spawn(exe, [
  '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-sandbox', '--disable-background-networking', '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });

let stderr = '';
child.stderr.on('data', d => { stderr += d; });
try {
  const port = await eventually('devtools port', async () => {
    try {
      return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    } catch { return false; }
  });
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const socket = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await eventually('ws open', () => socket.readyState === WebSocket.OPEN);
  const browser = new Cdp(socket);
  await browser.command('Page.enable');
  await browser.command('Page.setLifecycleEventsEnabled', { enabled: true });
  await browser.command('Runtime.enable');
  await browser.command('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });

  await browser.navigate(host + '/begin?route=gallery&profile=training');
  const report = () => browser.evaluate('window.hydrateLens?.report()');
  await eventually('foyer loading', () => browser.evaluate("document.querySelector('#stop-foyer').dataset.phase === 'loading'"));

  // 容量为 3：在 foyer 编辑器载入期间连点 5 次 +1。
  for (let i = 0; i < 5; i++) {
    await browser.click('#stop-foyer [data-key="up"]');
    await delay(15);
  }
  await eventually('gap opens', async () => (await report())?.areas.find(a => a.id === 'foyer')?.gapOpened !== null &&
    (await report())?.areas.find(a => a.id === 'foyer')?.gapReconfirmed === null);
  let state = await report();
  const foyerRow = state.areas.find(a => a.id === 'foyer');
  console.log('after overflow → phase:', await browser.evaluate("document.querySelector('#stop-foyer').dataset.phase"));
  console.log('overflow:', foyerRow.overflow, 'dropped:', foyerRow.dropped, 'journal:', JSON.stringify(state.inputs));
  assert.equal(foyerRow.overflow >= 2, true, '容量外输入必须计入溢出');
  assert.equal(foyerRow.dropped, 3, '排队的 3 条旧输入应作废');
  assert.equal(state.inputs.overflow >= 2, true);
  assert.equal(state.inputs.dropped, 3);
  assert.equal(state.review.gaps.includes('foyer'), true);
  assert.equal(state.review.ready, false, '有未闭合缺口时交班不得放行');
  // 重核按钮可见，且读数没有被旧输入改成 14/16（仍是初值 11，旧输入未补算）。
  assert.equal(await browser.evaluate("!document.querySelector('#stop-foyer [data-reconfirm]').hidden"), true);
  assert.equal(await browser.evaluate("document.querySelector('#stop-foyer [data-reading]').textContent"), '11 人');

  // 同页其他区域不受影响：滚动到 paper 正常接管。
  await browser.evaluate('document.querySelector("#stop-paper").scrollIntoView({block:"center"})');
  await eventually('paper bound', async () => (await report()).areas.find(a => a.id === 'paper').confirmed !== null);
  const paper = (await report()).areas.find(a => a.id === 'paper');
  assert.equal(paper.confirmed !== null, true, '同页其他区域应能继续接管');

  // foyer 编辑器应已挂载但仍停在缺口态（不自动确认）。
  await eventually('foyer editor bound but breached', async () => {
    const s = await report();
    const row = s.areas.find(a => a.id === 'foyer');
    return row.bound !== null && row.gapReconfirmed === null;
  });
  assert.equal(await browser.evaluate("document.querySelector('#stop-foyer').dataset.phase"), 'breached');

  // 巡检员直接点现场重核：以当前现场读数（初值 11）闭合缺口，旧输入不补算。
  await browser.evaluate('document.querySelector("#stop-foyer").scrollIntoView({block:"center"})');
  await delay(150);
  await browser.click('#stop-foyer [data-reconfirm]');
  await eventually('gap closed', async () => (await report()).areas.find(a => a.id === 'foyer').gapReconfirmed !== null);
  const after = await report();
  const closed = after.areas.find(a => a.id === 'foyer');
  console.log('after reconfirm → phase:', await browser.evaluate("document.querySelector('#stop-foyer').dataset.phase"),
    'value:', after.review.records.foyer.value, 'replayed:', after.review.records.foyer.replayed);
  assert.equal(closed.gapReconfirmed !== null, true);
  assert.equal(after.review.records.foyer.replayed, 0, '旧输入不得在重核后补算');
  assert.equal(after.review.gaps.includes('foyer'), false);

  // 闭合后新输入被正常接受为现场结果（11 → 12 → 13）。
  const before = after.review.records.foyer.value;
  await browser.click('#stop-foyer [data-key="up"]');
  await eventually('live input accepted', async () => (await report()).review.records.foyer.value === before + 1);
  await browser.click('#stop-foyer [data-key="up"]');
  await eventually('second live input', async () => (await report()).review.records.foyer.value === before + 2);
  assert.equal((await report()).review.records.foyer.value, 13);

  // 完成其余必巡点后交班放行。
  await browser.evaluate('document.querySelector("#stop-aisle").scrollIntoView({block:"center"})');
  await eventually('aisle bound', async () => (await report()).areas.find(a => a.id === 'aisle').confirmed !== null);
  const ready = await eventually('handoff ready', async () => {
    const s = await report();
    return s.review.ready && await browser.evaluate("!document.querySelector('[data-submit]').disabled") ? s : false;
  });
  assert.equal(ready.summary.breached.length, 0);
  await browser.evaluate("document.querySelector('[data-submit]').click()");
  await eventually('sealed', async () => (await report()).closed);
  const sealed = await report();
  console.log('sealed:', sealed.closed, '| final gaps in report:', JSON.stringify(sealed.summary.breached),
    '| overflow total:', sealed.inputs.overflow, '| dropped total:', sealed.inputs.dropped);
  assert.equal(sealed.closed, true);
  console.log('GAP FLOW OK');
} catch (error) {
  console.error('PROBE FAILED:', error.message);
  console.error(stderr.split('\n').slice(-15).join('\n'));
  process.exitCode = 1;
} finally {
  child.kill();
  await once(child, 'exit').catch(() => {});
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
