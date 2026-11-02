/** Background dependency checks; HTTP probes never initiate upstream work. */
export class ReadinessMonitor {
  private healthy = false;
  private checkedAt: number | undefined;
  private running = false;
  private pending: Promise<void> | undefined;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly probe: () => Promise<void>, private readonly now = Date.now,
    private readonly timeoutMs = 5000, private readonly staleMs = 25000) {}

  status() {
    return !this.stopped && this.healthy && this.checkedAt !== undefined &&
      this.now() >= this.checkedAt && this.now() - this.checkedAt < this.staleMs;
  }
  async check() {
    if (this.running || this.stopped) return;
    this.running = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // Retain the slot until all actual work settles, even if the deadline fires.
    const work = Promise.resolve().then(this.probe).finally(() => { this.running = false; });
    this.pending = work;
    try {
      await Promise.race([work, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('READINESS_TIMEOUT')), this.timeoutMs);
      })]);
      this.healthy = true;
    } catch { this.healthy = false; }
    finally { clearTimeout(timeout); this.checkedAt = this.now(); }
  }
  async start() {
    await this.check();
    if (!this.stopped) {
      this.timer = setInterval(() => { void this.check(); }, 10000);
      this.timer.unref();
    }
  }
  async close() {
    this.stop();
    try { await this.pending; } catch { /* Probe failures are already reflected in readiness. */ }
  }
  stop() { this.stopped = true; this.healthy = false; clearInterval(this.timer); }
}
