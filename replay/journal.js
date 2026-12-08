export class InputJournal {
  constructor(areas, limit = null) {
    this.limit = Number.isSafeInteger(limit) && limit > 0 ? limit : null;
    this.queues = new Map(areas.map(area => [area.id, []]));
    this.lastSerial = 0;
    this.results = [];
    this.totals = { replay: 0, live: 0 };
    this.overflow = new Map(areas.map(area => [area.id, 0]));
    this.dropped = new Map(areas.map(area => [area.id, 0]));
  }

  append(input) {
    const queue = this.queues.get(input.area);
    if (!queue || !Number.isSafeInteger(input.serial) || input.serial <= this.lastSerial) {
      return 'rejected';
    }
    this.lastSerial = input.serial;
    if (this.limit !== null && queue.length >= this.limit) {
      this.overflow.set(input.area, (this.overflow.get(input.area) ?? 0) + 1);
      return 'overflow';
    }
    queue.push({ ...input });
    return 'accepted';
  }

  // 缺口打开后，本区已排队的旧输入一律作废，不允许随后补算。
  discard(id) {
    const queue = this.queues.get(id);
    if (!queue) throw new Error('无法作废未知区域的输入');
    const count = queue.length;
    queue.length = 0;
    if (count) this.dropped.set(id, (this.dropped.get(id) ?? 0) + count);
    return count;
  }

  // 缺口期间到达的输入同样无法保存，计入溢出但不进入队列。
  noteOverflow(id) {
    if (!this.overflow.has(id)) throw new Error('无法记录未知区域的溢出');
    this.overflow.set(id, (this.overflow.get(id) ?? 0) + 1);
  }

  drain(id, mode, consume) {
    const queue = this.queues.get(id);
    if (!queue) throw new Error('无法投递未知区域');
    let count = 0;
    while (queue.length) {
      const item = queue[0];
      consume(item);
      queue.shift();
      this.totals[mode]++;
      this.results.push({
        area: id,
        serial: item.serial,
        at: item.at,
        verb: item.verb,
        key: item.key,
        mode
      });
      if (this.results.length > 96) this.results.shift();
      count++;
    }
    return count;
  }

  count(id) {
    return this.queues.get(id)?.length ?? 0;
  }

  overflowCount(id) {
    return this.overflow.get(id) ?? 0;
  }

  droppedCount(id) {
    return this.dropped.get(id) ?? 0;
  }

  totalPending() {
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  report() {
    let overflow = 0;
    let dropped = 0;
    for (const area of this.overflow.keys()) {
      overflow += this.overflow.get(area);
      dropped += this.dropped.get(area);
    }
    return {
      replay: this.totals.replay,
      live: this.totals.live,
      pending: this.totalPending(),
      overflow,
      dropped,
      recent: this.results.map(item => ({ ...item }))
    };
  }
}
