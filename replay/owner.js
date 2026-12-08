import { applyAction, normalizeReading } from '../model/readings.js';

const FLOW = {
  readable: new Set(['queued', 'breached']),
  queued: new Set(['readable', 'loading', 'breached']),
  loading: new Set(['binding', 'failed', 'breached']),
  binding: new Set(['live', 'failed', 'breached']),
  live: new Set(['failed', 'breached']),
  breached: new Set(['binding', 'failed']),
  failed: new Set()
};

const PHASE_LABEL = {
  readable: '服务端视图',
  queued: '等待编辑器',
  loading: '正在载入编辑器',
  binding: '正在接管',
  live: '现场可编辑',
  breached: '录入缺口 · 待现场重核',
  failed: '接管中止'
};

export class AreaOwner {
  constructor(area, record, root) {
    this.area = area;
    this.root = root;
    this.row = structuredClone(record);
    this.row.value = normalizeReading(area, record.value);
    this.phase = 'readable';
    this.editor = null;
    this.error = '';
    this.phaseLabel = root.querySelector('[data-phase]');
    this.activityLabel = root.querySelector('[data-activity]');
    this.reconfirmButton = root.querySelector('[data-reconfirm]');
    this.gap = null;
  }

  transition(phase) {
    if (!FLOW[this.phase]?.has(phase)) {
      throw new Error('无效的接管转换 ' + this.phase + ' → ' + phase);
    }
    this.phase = phase;
    this.root.dataset.phase = phase;
    this.phaseLabel.textContent = PHASE_LABEL[phase];
    if (this.reconfirmButton) this.reconfirmButton.hidden = phase !== 'breached';
  }

  bindOnly(editor) {
    this.editor = editor;
    this.editor.paint(this.row.value);
  }

  connect(editor) {
    this.transition('binding');
    this.editor = editor;
    this.editor.paint(this.row.value);
  }

  consume(action, replay) {
    if (!this.editor || !['binding', 'live'].includes(this.phase)) {
      throw new Error('编辑器尚未取得操作所有权');
    }
    const value = applyAction(this.area, this.row.value, action);
    this.editor.paint(value);
    this.row.value = value;
    this.row.actions++;
    this.row.revision++;
    if (replay) this.row.replayed++;
  }

  confirm() {
    this.transition('live');
    this.row.confirmed = true;
    this.row.revision++;
    this.activity(0);
  }

  // 存不下的输入不能被悄悄忽略：打开一处有记录的录入缺口。
  openGap(detail) {
    const previous = this.phase;
    this.gap = {
      openedAt: performance.now(),
      fromPhase: previous,
      overflow: detail.overflow,
      dropped: detail.dropped,
      firstOverflowSerial: detail.serial,
      reconfirmedAt: null
    };
    this.transition('breached');
    this.activityLabel.textContent =
      '录入缺口：' + detail.overflow + ' 次输入未能保存 · 请到现场重新确认读数';
  }

  // 巡检员按现场情况重新确认：以当前读数结束缺口，旧输入不再补算。
  reconfirm() {
    if (this.phase !== 'breached') throw new Error('该区域没有待闭合的录入缺口');
    if (!this.editor) throw new Error('编辑器尚未就绪，无法现场重核');
    this.gap.reconfirmedAt = performance.now();
    this.editor.paint(this.row.value);
    this.transition('binding');
    this.confirm();
    return this.snapshot();
  }

  activity(pending) {
    const text = pending
      ? '待重放 ' + pending + ' 次'
      : '已操作 ' + this.row.actions + ' 次 · 重放 ' + this.row.replayed + ' 次';
    this.activityLabel.textContent = text;
  }

  fail(error) {
    this.error = error.message;
    this.transition('failed');
    this.phaseLabel.textContent = '接管中止 · ' + this.error;
  }

  snapshot() {
    return structuredClone(this.row);
  }
}
