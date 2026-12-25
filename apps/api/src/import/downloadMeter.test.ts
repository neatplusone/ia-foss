import { describe, expect, it } from 'vitest';
import { DownloadMeter } from './downloadMeter.js';

describe('DownloadMeter', () => {
  it('shows each file in progress, how much is here and how fast it comes', () => {
    let now = 0;
    const m = new DownloadMeter(new Map([['big.mp4', 10_000_000], ['small.txt', 100]]), () => now);
    m.bytes('big.mp4', 1000);
    now = 2000;
    m.bytes('big.mp4', 200_000);
    expect(m.active()).toEqual([{ name: 'big.mp4', size: 10_000_000, got: 201_000, bps: 100_000 }]);
    m.bytes('small.txt', 100);
    m.done('small.txt');
    expect(m.active().map((a) => a.name)).toEqual(['big.mp4']);
  });

  it('does not count a part kept from before as speed', () => {
    let now = 0;
    const m = new DownloadMeter(new Map([['f', 1000]]), () => now);
    m.bytes('f', 900); // the part already on disk
    now = 1000;
    m.bytes('f', 10);
    expect(m.active()[0]).toMatchObject({ got: 910, bps: 10 });
  });

  it('lets the speed fall while nothing arrives, and starts over cleanly', () => {
    let now = 0;
    const m = new DownloadMeter(new Map(), () => now);
    m.bytes('f', 1);
    now = 1000;
    m.bytes('f', 1000);
    now = 21_000;
    expect(m.active()[0]!.bps).toBe(0);
    m.bytes('f', -1001);
    expect(m.active()).toEqual([]);
  });

  it('after a try that was cut, the part carried on from is not taken for speed', () => {
    let now = 0;
    const m = new DownloadMeter(new Map([['f', 10_000]]), () => now);
    m.bytes('f', 1);
    now = 1000;
    m.bytes('f', 999);
    m.bytes('f', -1000); // cut off; the part stays on disk
    now = 1500;
    m.bytes('f', 1000); // the next try counts the part again, all at once
    now = 2500;
    m.bytes('f', 100);
    expect(m.active()[0]).toMatchObject({ got: 1100, bps: 100 });
  });
});
