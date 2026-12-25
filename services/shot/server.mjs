// IA-FOSS screenshot worker: a headless Chromium that takes one picture at a time.
//
// This container has NO network of its own. It sits on an internal network with the screenshot
// gate and nothing else; every request the browser makes goes to the gate's proxy, which lets it
// reach public web addresses only (services/web/ia_foss_web/shotgate.py). Nothing in this file
// is what keeps the browser away from internal addresses: the network and the gate do that, and
// they would still do it if a page took over the browser. What this file adds:
//
//   - a new browser process with a new, empty profile for every picture, closed afterwards
//     (nothing is kept from one capture to the next: no cookies, cache, storage or workers);
//   - Chromium's own sandbox stays on;
//   - the browser resolves no names itself and has no way round the proxy it is given
//     (host-resolver rule, no QUIC, no WebRTC outside the proxy, loopback proxied too);
//   - only http and https, no downloads, no service workers, no permissions, pop-ups closed;
//   - limits: one capture at a time, a hard time limit, a fixed width and a largest height.
//
// POST /shot {url, block_ads, width, max_height, proxy:{server, username, password}}
//   -> 200 {ok:true, png:<base64>, width, height, final_url, visited:[...], requested:[...]}
//   -> 4xx/5xx {ok:false, error}
// GET /healthz -> {ok, blocker}

import http from 'node:http';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.SHOT_PORT ?? 9223);
const HOST = process.env.SHOT_BIND ?? '0.0.0.0';
const HARD_MS = Number(process.env.SHOT_HARD_MS ?? 30000); // one capture, everything included
const NAV_MS = 18000; // until the page's load event
const SETTLE_MS = 3500; // a little time for late images and scripts
const MAX_BODY = 16 * 1024;
const DEFAULT_WIDTH = 1280;
const DEFAULT_MAX_HEIGHT = 4000;
const MIN_HEIGHT = 600;
// The engine keeps a picture only if every address on these two lists may be kept, so the lists
// must be whole: a page that goes beyond either gets no picture at all.
const MAX_VISITED = 50; // addresses the page itself went through
const MAX_REQUESTED = 2000; // everything else it asked for (frames, images, scripts, ...)
const MAX_URL = 2000;
// Chromium's sandbox is on unless the operator says it cannot work on this host.
const SANDBOX = (process.env.SHOT_CHROMIUM_SANDBOX ?? 'on').toLowerCase() !== 'off';
const EXECUTABLE = process.env.SHOT_CHROMIUM_PATH || undefined;

/** The bundled list of advertising and tracking hosts (one per line, `#` comments). */
export function loadBlocklist(path) {
  try {
    return new Set(
      readFileSync(path, 'utf8')
        .split('\n')
        .map((l) => l.replace(/#.*/, '').trim().toLowerCase())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/** True when `host` is on the list or is a name under one that is. */
export function isBlocked(list, host) {
  let h = String(host || '').toLowerCase().replace(/\.$/, '');
  while (h) {
    if (list.has(h)) return true;
    const dot = h.indexOf('.');
    if (dot < 0) return false;
    h = h.slice(dot + 1);
  }
  return false;
}

const BLOCKLIST = loadBlocklist(
  process.env.SHOT_BLOCKLIST || fileURLToPath(new URL('./blocklist.txt', import.meta.url)),
);

export function chromiumArgs(proxyHost) {
  return [
    // The browser resolves nothing itself: names go to the proxy as names, and the gate resolves
    // and checks them. Anything that tried to look a name up directly gets "not found". The one
    // exception is the proxy's own address (a number, so nothing is looked up for it either).
    `--host-resolver-rules=MAP * ~NOTFOUND${proxyHost ? ` , EXCLUDE ${proxyHost}` : ''}`,
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-extensions',
    '--no-pings',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--deny-permission-prompts',
    '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,DialMediaRouteProvider,WebBluetooth,WebUSB',
    '--js-flags=--max-old-space-size=512',
  ];
}

function isWeb(url) {
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/** The proxy by address, so the browser never needs a name server at all. */
async function proxyByAddress(server) {
  const u = new URL(server);
  const { address } = await dns.lookup(u.hostname);
  const host = address.includes(':') ? `[${address}]` : address;
  return { host, server: `http://${host}:${u.port || 80}` };
}

export async function shoot(ask) {
  const width = Number.isInteger(ask.width) && ask.width >= 320 && ask.width <= 1920 ? ask.width : DEFAULT_WIDTH;
  const maxHeight =
    Number.isInteger(ask.max_height) && ask.max_height >= MIN_HEIGHT && ask.max_height <= 8000
      ? ask.max_height
      : DEFAULT_MAX_HEIGHT;
  if (!isWeb(ask.url)) throw Object.assign(new Error('only http and https'), { status: 400 });
  if (!ask.proxy || typeof ask.proxy.server !== 'string') {
    throw Object.assign(new Error('no way out was given'), { status: 400 });
  }
  const blockAds = ask.block_ads !== false && BLOCKLIST.size > 0;
  const proxy = await proxyByAddress(ask.proxy.server);
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: SANDBOX,
    executablePath: EXECUTABLE,
    args: chromiumArgs(proxy.host),
    proxy: {
      server: proxy.server,
      username: String(ask.proxy.username ?? ''),
      password: String(ask.proxy.password ?? ''),
    },
    timeout: 15000,
  });
  try {
    const context = await browser.newContext({
      viewport: { width, height: 800 },
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
      acceptDownloads: false,
      permissions: [],
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    context.setDefaultTimeout(10000);
    const page = await context.newPage();
    const visited = [];
    const requested = new Set();
    let tooMuch = false; // one of the two lists could not hold everything
    let frozen = false; // from here on the page may not go anywhere else
    let moved = false; // ... and it tried to
    const note = (u) => {
      if (!isWeb(u) || visited[visited.length - 1] === u) return;
      if (visited.length >= MAX_VISITED || u.length > MAX_URL) tooMuch = true;
      else visited.push(u);
    };
    // Every request the page makes is written down, each step of a redirect included (a
    // redirect is followed by the browser without asking the handler below again).
    context.on('request', (req) => {
      const url = req.url();
      if (!isWeb(url)) return;
      let top = false;
      try {
        top = req.isNavigationRequest() && req.frame() === page.mainFrame();
      } catch {
        top = false; // a request without a frame (a worker): not the page itself
      }
      if (top) {
        if (frozen) moved = true;
        else note(url);
      } else if (!requested.has(url)) {
        if (requested.size >= MAX_REQUESTED) tooMuch = true;
        else requested.add(url);
      }
    });
    await context.route('**/*', (route) => {
      const req = route.request();
      const url = req.url();
      if (!isWeb(url)) return route.abort('blockedbyclient');
      const top = req.isNavigationRequest() && req.frame() === page.mainFrame();
      // Once the page is being pictured it may not go anywhere else; and a page that asks for
      // more than can be written down gets nothing more.
      if (top ? frozen : tooMuch) return route.abort('blockedbyclient');
      if (!top && blockAds && isBlocked(BLOCKLIST, new URL(url).hostname)) return route.abort('blockedbyclient');
      return route.continue();
    });
    context.on('page', (other) => {
      if (other !== page) other.close().catch(() => {});
    });
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) note(f.url());
    });

    let loaded = true;
    try {
      await page.goto(ask.url, { waitUntil: 'load', timeout: NAV_MS });
    } catch (err) {
      loaded = false;
      // Slow to finish loading is still a page worth a picture; anything else is not.
      if (!/Timeout/i.test(String(err && err.message)) || !isWeb(page.url())) {
        console.error(`could not open the page: ${String(err && err.message).split('\n')[0]}`);
        throw Object.assign(new Error('the page could not be opened'), { status: 502 });
      }
    }
    if (loaded) await page.waitForLoadState('networkidle', { timeout: SETTLE_MS }).catch(() => {});
    // The picture must be of the page whose address is reported with it: from here until the
    // picture is taken the page may not go to another, and if it tries there is no picture.
    frozen = true;
    const finalUrl = page.url();
    if (!isWeb(finalUrl)) throw Object.assign(new Error('the page went somewhere else'), { status: 502 });

    // As tall as the page, within limits. The number comes from the page, so it is only ever
    // used clamped.
    const wanted = await page
      .evaluate(() => Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0))
      .catch(() => 0);
    const height = Math.min(maxHeight, Math.max(MIN_HEIGHT, Number.isFinite(wanted) ? Math.floor(wanted) : 0));
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300);
    const png = await page.screenshot({
      type: 'png',
      fullPage: false,
      animations: 'disabled',
      caret: 'hide',
      timeout: 8000,
    });
    note(finalUrl);
    if (moved || page.url() !== finalUrl) {
      throw Object.assign(new Error('the page went somewhere else while its picture was taken'), { status: 502 });
    }
    if (tooMuch || finalUrl.length > MAX_URL) {
      throw Object.assign(new Error('the page asks for too much to be pictured'), { status: 502 });
    }
    return {
      ok: true,
      png: png.toString('base64'),
      width,
      height,
      final_url: finalUrl,
      visited,
      requested: [...requested].map((u) => u.slice(0, MAX_URL)),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

let busy = false;
let ready = false;

function send(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, connection: 'close' });
  res.end(data);
}

export function createServer() {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      return send(res, ready ? 200 : 503, { ok: ready, blocker: BLOCKLIST.size > 0 });
    }
    if (req.method !== 'POST' || req.url !== '/shot') return send(res, 404, { ok: false, error: 'not found' });
    if (busy) return send(res, 429, { ok: false, error: 'busy' });
    busy = true;
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    let ended = false;
    req.on('close', () => {
      if (!ended) busy = false; // the request was cut short (or was too large): nothing was started
    });
    req.on('end', async () => {
      ended = true;
      // A capture that does not finish in time takes the whole process with it: the container
      // is started again with nothing left over from the page that would not let go.
      const hard = setTimeout(() => {
        console.error('capture did not finish in time; restarting');
        process.exit(1);
      }, HARD_MS + 8000);
      try {
        const ask = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await Promise.race([
          shoot(ask),
          new Promise((_, reject) =>
            setTimeout(() => reject(Object.assign(new Error('took too long'), { status: 504 })), HARD_MS),
          ),
        ]);
        send(res, 200, result);
      } catch (err) {
        send(res, err && err.status ? err.status : 500, { ok: false, error: String((err && err.message) || err).slice(0, 200) });
        if (err && err.status === 504) setTimeout(() => process.exit(1), 200); // the browser is still open
      } finally {
        clearTimeout(hard);
        busy = false;
      }
    });
  });
}

/** Start a browser once, to know that one can be started here at all. */
async function selfTest() {
  try {
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: SANDBOX,
      executablePath: EXECUTABLE,
      args: chromiumArgs(),
      timeout: 20000,
    });
    await browser.close();
    ready = true;
  } catch (err) {
    console.error(`the browser could not be started: ${String(err && err.message).split('\n')[0]}`);
    ready = false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  createServer().listen(PORT, HOST, () => {
    console.log(`screenshot worker listening on ${HOST}:${PORT} (sandbox ${SANDBOX ? 'on' : 'OFF'}, ${BLOCKLIST.size} blocked hosts)`);
  });
  await selfTest();
  setInterval(() => {
    if (!ready && !busy) selfTest();
  }, 30000).unref();
}
