import { InputJournal } from '../replay/journal.js';
import { AreaOwner } from '../replay/owner.js';
import { EditorLibrary } from './loader.js';
import { VisibleQueue } from './scheduler.js';
import { ViewportWatch } from './viewport.js';
import { ReviewDesk, reviewRound } from './review.js';
import { RoundChannel } from '../protocol/channel.js';
import { HandoffTimeline } from '../observatory/timeline.js';
import { BrowserMeasurement } from '../observatory/performance.js';
import { ExperimentPanel } from '../observatory/panel.js';
import { analyzeBoundaries } from '../observatory/boundaries.js';
import { RouteIndex } from './route-index.js';
import { SyncInspector } from './sync-inspector.js';
import { progressSnapshot } from '../model/route-progress.js';
import { ProgressView } from './progress-view.js';
import { SessionClock } from '../observatory/session-clock.js';

export class RoundStation {
  constructor(view, input) {
    this.view = view;
    this.input = input;
    this.frame = null;
    this.locking = false;
    this.closed = false;
    this.owners = new Map();
    for (const area of view.route.sections) {
      const root = document.getElementById('stop-' + area.id);
      if (!root || root.dataset.area !== area.id) throw new Error('巡检点与页面不一致');
      this.owners.set(area.id, new AreaOwner(area, view.records[area.id], root));
    }
    this.journal = new InputJournal(view.route.sections, view.settings.replayLimit);
    this.timeline = new HandoffTimeline(view.route.sections);
    this.library = new EditorLibrary(view.settings.delay);
    this.channel = new RoundChannel(view, () => this.invalidate());
    this.measure = new BrowserMeasurement(performance, location.origin, () => this.invalidate());
    this.clock = new SessionClock(window, document);
    this.scheduler = new VisibleQueue(
      view.settings.parallel,
      id => this.activate(id),
      (id, phase) => this.announce(id, phase)
    );
    this.viewport = new ViewportWatch(this.owners, (...args) => this.visibility(...args));
    this.desk = new ReviewDesk(() => this.followNext(), () => this.channel.flush(), () => this.submit());
    this.panel = new ExperimentPanel(view, () => this.report());
    this.index = new RouteIndex(document.querySelector('.stop-index'), this.owners);
    this.inspector = new SyncInspector(view, () => this.review().records);
    this.progress = new ProgressView(document.querySelector('[data-round-progress]'));
    for (const owner of this.owners.values()) {
      owner.reconfirmButton?.addEventListener('click', () => this.reconfirm(owner.area.id));
    }
  }

  open() {
    this.measure.observe();
    this.clock.observe();
    this.input.attach(item => this.receive(item));
    this.viewport.start();
    this.index.start();
    this.refresh();
    window.addEventListener('pagehide', event => {
      if (event.persisted) this.scheduler.pause();
      else this.stop();
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted && !this.closed) this.scheduler.resume();
    });
  }

  announce(id, phase) {
    const owner = this.owners.get(id);
    if (owner.phase === 'breached') return;
    owner.transition(phase);
    if (phase === 'loading') this.timeline.mark(id, 'loading');
    this.invalidate();
  }

  visibility(id, visible, distance, stamp) {
    this.timeline.visibility(id, visible, stamp);
    this.scheduler.update(id, visible, distance);
    this.invalidate();
  }

  receive(item) {
    if (this.closed || this.locking) return;
    const owner = this.owners.get(item.area);
    // 已打开缺口的区域：旧输入一律不再接受，直到巡检员现场重核闭合。
    if (owner.phase === 'breached') {
      this.journal.noteOverflow(item.area);
      this.timeline.gap(item.area, { overflow: 1 });
      this.invalidate();
      return;
    }
    const outcome = this.journal.append(item);
    if (outcome === 'rejected') return;
    if (outcome === 'overflow') {
      this.openGap(owner, item);
      this.invalidate();
      return;
    }
    if (owner.phase === 'live') {
      this.applyPending(owner, false);
      this.channel.stage(item.area, owner.snapshot());
    }
    owner.activity(this.journal.count(item.area));
    this.invalidate();
  }

  openGap(owner, item) {
    const dropped = this.journal.discard(owner.area.id);
    owner.openGap({
      serial: item.serial,
      overflow: this.journal.overflowCount(owner.area.id),
      dropped
    });
    this.timeline.gap(owner.area.id, {
      overflow: 1,
      dropped
    });
  }

  applyPending(owner, replay) {
    return this.journal.drain(owner.area.id, replay ? 'replay' : 'live', item => {
      owner.consume(item, replay);
      this.timeline.input(item, replay);
    });
  }

  async activate(id) {
    const owner = this.owners.get(id);
    const wasBreached = owner.phase === 'breached';
    try {
      const editor = await this.library.bind(owner);
      if (wasBreached || owner.phase === 'breached') {
        // 缺口未闭合前只挂上编辑器，不重放、不自动确认，等待巡检员现场重核。
        owner.bindOnly(editor);
        this.timeline.mark(id, 'bound');
        this.invalidate();
        return;
      }
      owner.connect(editor);
      this.timeline.mark(id, 'bound');
      this.applyPending(owner, true);
      owner.confirm();
      this.timeline.mark(id, 'confirmed');
      this.channel.stage(id, owner.snapshot());
    } catch (error) {
      owner.fail(error);
      this.timeline.failed(id, error);
    }
    this.invalidate();
  }

  async reconfirm(id) {
    const owner = this.owners.get(id);
    if (!owner || owner.phase !== 'breached' || this.locking || this.closed) return;
    try {
      if (!owner.editor) {
        const editor = await this.library.bind(owner);
        owner.bindOnly(editor);
        this.timeline.mark(id, 'bound');
      }
      const snapshot = owner.reconfirm();
      this.timeline.gapClosed(id);
      this.timeline.mark(id, 'confirmed');
      this.channel.stage(id, snapshot);
    } catch (error) {
      owner.fail(error);
      this.timeline.failed(id, error);
    }
    this.invalidate();
  }

  review() {
    return reviewRound(this.view.route, this.owners, this.journal, this.channel);
  }

  invalidate() {
    if (this.frame != null || this.closed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.refresh();
    });
  }

  refresh() {
    if (this.closed) return;
    this.desk.render(this.review(), this.owners, this.channel, this.locking);
    this.progress.render(progressSnapshot(this.view.route, this.owners, this.journal));
    this.panel.render();
  }

  followNext() {
    const id = this.review().next;
    if (!id) return;
    const root = this.owners.get(id).root;
    root.scrollIntoView({ block: 'center', behavior: 'instant' });
  }

  async submit() {
    const review = this.review();
    if (!review.ready || this.locking || this.closed) return;
    this.locking = true;
    this.input.pause(true);
    this.scheduler.pause();
    this.refresh();
    try {
      const receipt = await this.channel.handoff(review.records);
      this.closed = true;
      this.viewport.stop();
      this.index.stop();
      for (const owner of this.owners.values()) {
        owner.root.querySelector('fieldset').disabled = true;
      }
      this.desk.sealed(receipt);
      this.panel.render();
    } catch (error) {
      this.desk.error(error.message);
      this.input.pause(false);
      this.scheduler.resume();
    } finally {
      this.locking = false;
      this.invalidate();
    }
  }

  report() {
    const browser = this.measure.snapshot();
    const areas = this.timeline.rows();
    return {
      round: this.view.id,
      route: this.view.route.id,
      profile: this.view.profile,
      browser,
      documentLifecycle: this.clock.report(),
      areas,
      boundaries: analyzeBoundaries(browser, areas),
      events: this.timeline.events(),
      summary: this.timeline.summary(browser.fcp),
      inputs: this.journal.report(),
      review: this.review(),
      progress: progressSnapshot(this.view.route, this.owners, this.journal),
      wire: this.channel.status(),
      closed: this.closed
    };
  }

  stop() {
    this.viewport.stop();
    this.inspector.cancel();
    this.index.stop();
    this.scheduler.pause();
    this.measure.close();
    this.clock.stop();
    if (this.frame != null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
}
