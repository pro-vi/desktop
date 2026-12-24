// A clock for one fake app, so that its pauses take no real time.
//
// The app pauses with setTimeout and measures with Date.now. What runs inside
// clock.run() gets both from the clock. It stands still until the event loop has
// gone round once, and then moves to the timer that is due first. So pauses keep
// their length and their order, on a slow machine too, and nobody waits for them.
//
// A timer of LIMIT_FROM_MS or more is a limit on work, not a pause. The clock
// reaches it when a pause lasts that long, but does not move to it when nothing
// else is due: the work can be reading a file. A test that has made the work hang
// calls passLimits(). Everything outside clock.run() takes real time, and so do
// setInterval, AbortSignal.timeout and a timers/promises sleep that is given options.
import { AsyncLocalStorage } from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';
import timersPromises from 'node:timers/promises';

// The longest pause is the check's 6 s, and the shortest limit a page load's 30 s.
const LIMIT_FROM_MS = 10_000;
// Far more than any wait reads the clock before it pauses.
const READS_WITHOUT_PAUSE = 100_000;
const running = new AsyncLocalStorage();
const real = { now: Date.now, setTimeout, clearTimeout, sleep: timersPromises.setTimeout };

class Timer {
  constructor(cancel) { this.cancel = cancel; }
  ref() { return this; }
  unref() { return this; }
}

const firstDue = (timers) => [...timers].sort((a, b) => a.due - b.due)[0];

export class AppClock {
  #start = real.now();
  #now = this.#start;
  #reads = 0;
  #pauses = new Set();
  #limits = new Set();
  #turning = false;
  #hungFor = 0;

  run(work) { return running.run(this, work); }

  // For the message of a test that has waited too long.
  toString() {
    const left = (timers) => [...timers].map((timer) => `${timer.due - this.#now} ms`).join(', ') || 'none';
    return `the app's clock stands at ${this.#now - this.#start} ms; pauses left: ${left(this.#pauses)}; limits left: ${left(this.#limits)}`;
  }

  now() {
    // The clock stands still for a loop that never pauses, so the loop would not end.
    this.#reads += 1;
    if (this.#reads > READS_WITHOUT_PAUSE) throw new Error('a loop reads the clock and never pauses');
    return Math.floor(this.#now);
  }

  setTimeout(end, ms = 0) {
    const timer = { due: this.#now + Math.max(1, ms), end };
    if (ms < LIMIT_FROM_MS || ms <= this.#hungFor) return this.#pause(timer);
    this.#limits.add(timer);
    // Does not keep a test file open that has nothing else to wait for.
    const fallback = real.setTimeout(() => this.#end(timer), ms).unref();
    timer.stop = () => real.clearTimeout(fallback);
    return new Timer(() => this.#remove(timer));
  }

  // The work hangs for `ms`: ends the limits due by then. With `later` also each
  // limit of that length or less that is set from now on; without it, work that has
  // no such limit would hang for good. The message is a code, so a report shows it.
  passLimits(ms, { later = false } = {}) {
    const until = this.#now + ms;
    const due = [...this.#limits].filter((limit) => limit.due <= until);
    if (later) this.#hungFor = ms;
    else if (!due.length) throw new Error(`no_limit_within_${ms}_ms`);
    for (const limit of due) this.#end(limit);
  }

  #pause(timer) {
    this.#pauses.add(timer);
    this.#turn();
    return new Timer(() => this.#remove(timer));
  }

  #remove(timer) {
    this.#pauses.delete(timer);
    this.#limits.delete(timer);
    timer.stop?.();
  }

  #end(timer) {
    this.#remove(timer);
    this.#now = Math.max(this.#now, timer.due);
    timer.end();
  }

  #turn() {
    if (this.#turning || !this.#pauses.size) return;
    this.#turning = true;
    setImmediate(() => {
      this.#turning = false;
      this.#reads = 0;
      if (this.#pauses.size) this.#end(firstDue([...this.#limits, ...this.#pauses]));
      this.#turn();
    });
  }
}

Date.now = () => running.getStore()?.now() ?? real.now();
globalThis.setTimeout = (callback, ms, ...args) => (
  running.getStore()?.setTimeout(() => callback(...args), ms) ?? real.setTimeout(callback, ms, ...args)
);
globalThis.clearTimeout = (timer) => (timer instanceof Timer ? timer.cancel() : real.clearTimeout(timer));
timersPromises.setTimeout = (ms, value, options) => (
  running.getStore() && !options ? new Promise((resolve) => { setTimeout(resolve, ms, value); }) : real.sleep(ms, value, options)
);
syncBuiltinESMExports();
