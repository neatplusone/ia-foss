/**
 * The files of an import that are downloading right now: how much of each has arrived and how
 * fast it is coming, for the import page ("slow" told from "stuck" at a glance).
 */

export interface ActiveFile {
  name: string;
  /** archive.org's size for it, when it gives one. */
  size: number | null;
  /** Bytes of it here so far (a part kept from an earlier try included). */
  got: number;
  /** Bytes per second lately; null until there is enough to tell. */
  bps: number | null;
}

interface Track {
  size: number | null;
  got: number;
  /** When and at how many bytes the speed was last worked out. */
  at: number;
  gotAt: number;
  bps: number | null;
}

/** Shortest stretch the speed is worked out over: shorter ones only show the bursts. */
const MIN_SPAN_MS = 1000;

export class DownloadMeter {
  private readonly files = new Map<string, Track>();

  constructor(
    private readonly sizes: ReadonlyMap<string, number | null>,
    private readonly now: () => number = Date.now,
  ) {}

  /** `delta` bytes of `name` arrived (negative: handed back, the file ended or starts over). */
  bytes(name: string, delta: number): void {
    let t = this.files.get(name);
    const now = this.now();
    if (!t) {
      // What arrives first may be a part already on disk: the speed counts from after it.
      t = { size: this.sizes.get(name) ?? null, got: 0, at: now, gotAt: Math.max(0, delta), bps: null };
      this.files.set(name, t);
    }
    t.got = Math.max(0, t.got + delta);
    if (delta < 0) {
      // Handed back: the file ended or starts over. What arrives next (perhaps all of a part kept
      // on disk at once) is a new start, not speed.
      if (t.got === 0) this.files.delete(name);
      else {
        t.at = now;
        t.gotAt = t.got;
        t.bps = null;
      }
      return;
    }
    const span = now - t.at;
    if (span >= MIN_SPAN_MS) {
      const rate = ((t.got - t.gotAt) * 1000) / span;
      // Smoothed, so one slow second does not make it look stuck.
      t.bps = t.bps == null ? rate : t.bps * 0.6 + rate * 0.4;
      t.at = now;
      t.gotAt = t.got;
    }
  }

  /** The file is finished (stored, refused or given up on). */
  done(name: string): void {
    this.files.delete(name);
  }

  /** What is downloading now, by name; the speed drops towards 0 while nothing arrives. */
  active(): ActiveFile[] {
    const now = this.now();
    return [...this.files.entries()]
      .map(([name, t]) => {
        const quiet = now - t.at;
        // Nothing for a while: what came in the last stretch is all that can be said.
        const bps = t.bps == null ? null : quiet > 5000 ? ((t.got - t.gotAt) * 1000) / quiet : t.bps;
        return { name, size: t.size, got: t.got, bps: bps == null ? null : Math.round(bps) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
