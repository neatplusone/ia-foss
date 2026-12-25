# WEB engine — Replay & Download Security Contract

**Status:** DRAFT for CONTRACT 0.2 · Realizes **D15 / D15′** and CONTRACT §5 · Updated 2026-11-12

This pins the complete security contract for replaying archived (untrusted) web content and for downloading
raw archived files. The threat we are defending against is **hostile archived JavaScript / markup executing in
the replay viewport** and using the app's trust (origin, cookies, same-site) to read the operator app, the
viewer's app session, or *other captures* it was not granted. This is the top public-mode risk.

**pywb runs as its own WSGI/gevent process** (confirmed by spike, D21/D15; pywb 2.11 is not ASGI). We **wrap**
that process; we do not fork its rewriting. Everything below is therefore a contract on (a) how we route
requests to pywb across three origins, (b) which headers we add/strip at our edge, and (c) the small set of
pywb client assets we must replace (the frame shell + `wb_frame.js`).

### Source basis
Primary source is pywb **2.11.0** as installed in the dev container, in the installed `pywb`
package. File references below are relative to that `pywb/`
root. Where a claim rests on the published docs
(<https://pywb.readthedocs.io/en/latest/manual/configuring.html>) rather than source, it is marked **[docs]**;
otherwise it is **[source]** with the file and symbol. Behaviors we *add* (not in pywb) are marked **[OURS]**.

---

## 1. Origin topology

Three **distinct sites** (distinct eTLD+1, not merely distinct hosts or paths). D15′ is explicit that *a frame
alone is not isolation*: an `<iframe>` whose `src` is same-site with the parent shares the Same-Origin Policy
boundary for anything that defeats `sandbox` (e.g. `document.domain`, named-window reach, cookie jar, CSP
`'self'`). Isolation must be a **browser site boundary**, so that the Same-Origin Policy, `SameSite` cookies,
`Cross-Origin-Opener-Policy`, and storage partitioning all work *for* us instead of against us.

| Token | Trust | Serves | eTLD+1 rule |
|---|---|---|---|
| **APP_ORIGIN** | Trusted | App UI, auth, the **frame-shell HTML** + banner, CDX/calendar JSON, all state-changing routes | the operator's app site, e.g. `app.example.org` |
| **REPLAY_ORIGIN** | Isolated / semi-hostile | All **rewritten** archived content + its subresources (every embed modifier) | a **different registrable domain**, e.g. `replay.example-cdn.net` — *not* a subdomain of APP_ORIGIN |
| **DOWNLOAD_ORIGIN** | Untrusted | **Raw/identity** bytes (`id_`/`ir_`) and `/download/{id}/{file}` of active types | a **third** registrable domain, e.g. `files.example-cdn.net` — distinct from both above |

Why distinct **sites** and not subdomains:

- **Cookies.** A host-only cookie on `app.example.org` is not sent to `replay.example-cdn.net`. A cookie with
  `Domain=example.org` *would* leak to `replay.example.org`. Using a separate registrable domain makes cookie
  leakage structurally impossible, not merely policy-dependent.
- **`document.domain` / scripting reach.** Two pages on sibling subdomains of one eTLD+1 can, in legacy modes,
  cooperate via `document.domain`. Cross-site they cannot.
- **Storage/cache partitioning.** Modern browsers partition storage and HTTP cache by top-level site; cross-site
  replay content lands in its own partition, so an archived page cannot probe the app's cache.
- **`sandbox` escape surface.** A sandboxed iframe that is *same-site* can still be reached by name
  (`window.open`/`frames[]`) and shares the opener relationship; cross-site + `sandbox` removes that reach.

**Enforcement.** `validateConfig` (public mode) MUST error at boot unless `eTLD+1(APP_ORIGIN)`,
`eTLD+1(REPLAY_ORIGIN)`, `eTLD+1(DOWNLOAD_ORIGIN)` are three **different** registrable domains (compute via the
Public Suffix List). [OURS — CONTRACT §5 "error in public mode".] A single-origin dev profile is allowed only
when public mode is off, and must print a loud warning.

One pywb WSGI process can still back all three: we front it with a reverse proxy that maps each hostname to the
pywb collection route and injects/strips the headers in §4. pywb builds replay URLs from `HTTP_HOST` /
`X-Forwarded-Proto` (`get_host_prefix`, `prepare_env` in `apps/rewriterapp.py`), so per-origin host headers make
pywb emit per-origin absolute URLs without code changes — **except** the frame shell, which we override (§3).

---

## 2. Routing table — every pywb replay modifier

pywb encodes the modifier in the archival URL path: `/{coll}/{timestamp}{mod}/{url}` parsed by
`WbUrl` (`rewrite/wburl.py`, `REPLAY_REGEX = ^(\d*)([a-z]+_|[$]...)?/{1,3}(.+)$`). The modifier selects how
content is rewritten and which client role the response plays. The authoritative classification used below:

- **Embed test** — `WbUrl.is_embed` (`rewrite/wburl.py`): true when `mod` is set and **not** in
  `('id_','mp_','tf_','bn_')`.
- **Identity (raw) test** — `RewriteInfo.is_identity()` (`rewrite/content_rewriter.py`): `mod in ('id_','ir_')`
  ⇒ **no content rewrite**.
- **URL-rewrite test** — `RewriteInfo.is_url_rw()`: false when `mod in ('id_','bn_','wkrf_')`.
- **CSP injection** — `RewriterApp.add_csp_header` (`apps/rewriterapp.py`): pywb adds its CSP **only** when
  `wb_url.mod == self.replay_mod`, i.e. only for `mp_` (framed default). *Every other modifier gets no CSP from
  pywb* — a gap we close at the edge (§4).
- **Framed default** (`apps/rewriterapp.py` `__init__`): with `framed_replay: true` (default **[docs]**),
  `frame_mod = ''` (outer shell) and `replay_mod = 'mp_'` (content in the iframe).

Tag→modifier assignment is from `rewrite/html_rewriter.py` (`REWRITE_TAGS`, `PRELOAD_TYPES`, `_rewrite_link_href`).

| Mod | pywb meaning (source) | Rewritten? | Role / what it is | **Origin** | Delivery |
|---|---|---|---|---|---|
| `''` (empty) | **Framed replay top frame**; `is_framed_replay` true (`frame_mod=''`). Returns `frame_insert.html`, not archived bytes. | N/A (our shell) | Trusted frame shell + banner | **APP_ORIGIN** | HTML, framed; shell is **OURS**, embeds a REPLAY_ORIGIN `mp_` iframe |
| `mp_` | **Main page** rewritten content loaded inside the iframe. `replay_mod`. HTML/JS/CSS rewritten; head-insert (wombat) injected. | Yes | Primary archived document | **REPLAY_ORIGIN** | Rendered in sandboxed iframe |
| `if_` | **Nested iframe** document (`<iframe src>`); rewritten like a page but **no top-frame banner**. | Yes | Archived sub-document | **REPLAY_ORIGIN** | Nested iframe content |
| `fr_` | **`<frame>`** document (framesets). Non-embed per `is_embed`, treated frame-like. | Yes | Archived frameset child | **REPLAY_ORIGIN** | Frame content |
| `im_` | **Image** (`img/@src,@srcset`, `body@background`, `input@src`, `image`). Not url-rewritten as doc; served as image bytes with rewritten headers. | Headers only | Image subresource | **REPLAY_ORIGIN** | Raw image, inline |
| `js_` | **Script** (`script@src`, worker, preload `as=script`). JS rewritten (wombat proxy). | Yes | Script subresource | **REPLAY_ORIGIN** | `application/javascript`, inline |
| `cs_` | **Stylesheet** (`link rel=stylesheet`, `style`). CSS url()s rewritten. | Yes | Style subresource | **REPLAY_ORIGIN** | `text/css`, inline |
| `oe_` | **Other embed** — fonts, `object/embed/@data`, `source`, `video@src`, `link@href`, `param`, `applet`. Most common embed mod. | Headers/CSS as applicable | Generic subresource | **REPLAY_ORIGIN** | Inline per type |
| `esm_` | **ES module** script (`type="module"`), assigned client-side by wombat (`static/wombat.js`). Module-graph rewriting. | Yes | Module script | **REPLAY_ORIGIN** | `text/javascript`, inline |
| `oe_`/`vi_` | `vi_` = **video-info** JSON (`VIDEO_INFO_CONTENT_TYPE`, youtube-dl formats). Rare. | Yes (json) | Media metadata | **REPLAY_ORIGIN** | JSON, inline |
| `sw_` | **Service worker** script. Header rewriter adds `Service-Worker-Allowed` (`rewrite/header_rewriter.py`). | Yes | SW script | **REPLAY_ORIGIN** | JS, inline; SW scope confined to replay origin |
| `wkr_` / `wkrm_` | **Web worker** (classic / module), assigned by wombat for `new Worker()`. | Yes | Worker script | **REPLAY_ORIGIN** | JS, inline |
| `wkrf_` | **Worker fetch** mod; `is_url_rw()` false for it (worker-side fetch path). | special | Worker subresource path | **REPLAY_ORIGIN** | JS, inline |
| `ws_` | **WebSocket** URL rewrite marker emitted by wombat (`wb_info.wombat_ts+"ws_"`). | URL only | WS endpoint rewrite | **REPLAY_ORIGIN** | n/a (URL token) |
| `bn_` | **Banner-only** insert; `is_banner_only`. Content passes through with only banner head-insert; `is_url_rw()` false. | banner only | frameless banner mode | **REPLAY_ORIGIN** | We do not use frameless; see §3 |
| `uo_` | **URL-rewrite-only** (`is_url_rewrite_only`); rewrite links, no other rewriting. | URL only | niche | **REPLAY_ORIGIN** | inline |
| `tf_` | Non-embed, top-frame-ish marker (in `is_embed` exclusion list). Rare. | varies | niche | **REPLAY_ORIGIN** | inline |
| `id_` | **Identity** — *raw archived bytes, no rewriting at all* (`is_identity()`; `IdentityUrlRewriter`). **No CSP added.** `Content-Disposition` is **kept** from the archive, not forced (`header_rewriter.py`: `content-disposition: keep`). | **No** | Raw original bytes | **DOWNLOAD_ORIGIN** | **`Content-Disposition: attachment`, `nosniff`**, never app context |
| `ir_` | **Identity raw**, like `id_` (`prefer_mod 'raw'`, `is_identity()` includes `ir_`). | **No** | Raw original bytes | **DOWNLOAD_ORIGIN** | same as `id_` |

Routing summary (what our edge enforces, **[OURS]** on top of pywb):

- `GET {APP}/web/{ts}/{url}` (empty mod) → **our** frame-shell HTML (trusted), served from APP_ORIGIN, embedding
  a `{REPLAY}/web/{ts}mp_/{url}` iframe. The shell carries the banner UI.
- `GET {APP}/web/*/{url}` → calendar / capture-list, data from the CDX projection, **authz- and
  exclusion-filtered before paging** (CONTRACT §4 / D16′). Pure APP JSON; never serves archived bytes.
- Every **embed/rewritten** modifier (`mp_ if_ fr_ im_ js_ cs_ oe_ esm_ vi_ sw_ wkr_ wkrm_ wkrf_ ws_ bn_ uo_
  tf_`) → **REPLAY_ORIGIN** only. The edge rejects these paths on APP_ORIGIN (404) and on DOWNLOAD_ORIGIN (404).
- Every **identity/raw** modifier (`id_ ir_`) and any raw active file → **DOWNLOAD_ORIGIN** only, as an
  attachment. The edge rejects `id_`/`ir_` on APP_ORIGIN and REPLAY_ORIGIN.
- **Default-deny.** A modifier not in this table is treated as REPLAY_ORIGIN rewritten content **only if** pywb
  rewrites it (`is_identity()` false); if identity, DOWNLOAD_ORIGIN. The edge must not pass an unknown raw mod to
  the app or replay origins.

---

## 3. Framed-replay mechanics and where the shell lives

**How pywb does framed replay (source).**

1. Request for empty mod (`/{coll}/{ts}/{url}`) hits `RewriterApp.render_content` →
   `handle_custom_response` → `is_framed_replay(wb_url)` true (`apps/rewriterapp.py`).
2. `TopFrameView.get_top_frame` (`rewrite/templateview.py`) renders `templates/frame_insert.html`. It computes
   `embed_url = wb_url.to_str(mod=replay_mod)` (i.e. the `mp_` URL) and passes `wb_prefix`, `host_prefix`,
   `inject_scripts`, and the rendered **banner** (`banner.html`) as `banner_html`.
3. `frame_insert.html` ships `static/wb_frame.js` (the `ContentFrame` class), a Vue banner UI, and an empty
   `<iframe id="replay_iframe">`. `ContentFrame` sets `iframe.src` to `make_url(url, ts, content_url=true)`
   which forces `mod='mp_'` and `prefix=content_prefix`.
4. The **`mp_` document** is rewritten by `BaseContentRewriter` (`rewrite/content_rewriter.py`): the HTML
   rewriter inserts the head-insert (wombat.js client library) and the CSP header is appended (§4).

**Banner / template injection points (source).**

- Framed mode: banner is in the **top frame** (`frame_insert.html` → `banner.html`), *outside* the content
  iframe. The archived document never contains the banner DOM, so hostile page JS cannot read/forge it from
  inside the iframe (this is pywb's stated reason to prefer framed mode **[docs]**: frameless exposes the banner
  to tampering).
- Frameless/`bn_` mode: banner would be injected *into* the archived document head (`head_insert.html` +
  `custom_banner.html`). **We do not use frameless mode in public replay** — it collapses the content and banner
  into one document and defeats isolation.

**Where we host the shell (the deviation — [OURS]).** Native pywb serves the top frame **and** the `mp_` content
from the *same* origin. That is exactly the non-isolation D15′ forbids. We split them:

- The frame shell HTML is served from **APP_ORIGIN** (trusted), so the banner, its controls, and any app
  actions run with app trust.
- The content iframe `src` points at **REPLAY_ORIGIN**.

`ContentFrame` already supports split prefixes: `extract_prefix()` honors
`content_info.app_prefix` and `content_info.content_prefix` independently (`static/wb_frame.js`). So our shell
template pins:

```
app_prefix     = https://APP_ORIGIN/web/        // top-frame history URLs stay on APP
content_prefix = https://REPLAY_ORIGIN/web/     // iframe src + in-iframe navigation stay on REPLAY
```

We therefore ship **our own `frame_insert.html` and our own hardened `wb_frame.js`** (see §5) rather than
pywb's defaults, because (a) pywb's `extract_prefix` otherwise derives a single prefix from
`window.location` — which is cross-origin-wrong once shell and content differ — and (b) pywb's `wb_frame.js`
uses `postMessage(..., '*')` with no origin validation (§5). The pywb `mp_` content itself is served unmodified
from REPLAY_ORIGIN; only the shell + frame glue are ours.

**Top-frame history.** `ContentFrame.set_url` calls `history.replaceState` to keep the APP_ORIGIN address bar in
sync as the user navigates inside the iframe; the new URL is built with `app_prefix` (APP), the iframe keeps
loading from `content_prefix` (REPLAY). No archived bytes are ever served from APP_ORIGIN.

---

## 4. Concrete HTTP headers

All three origins are served over **HTTPS only** (so `Secure` cookies and `wss:` survive; pywb's cookie
rewriter strips `Secure` on plain HTTP — `cookie_rewriter.py` `_filter_morsel`).

### 4a. APP_ORIGIN (trusted)

```
Content-Security-Policy:
  default-src 'self';
  script-src 'self';
  style-src 'self' 'unsafe-inline';
  img-src 'self' data: https://REPLAY_ORIGIN;
  frame-src https://REPLAY_ORIGIN;        /* only the replay iframe may be framed */
  connect-src 'self';
  form-action 'self';
  frame-ancestors 'self';                 /* app UI itself is not embeddable elsewhere */
  base-uri 'self';
  object-src 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: SAMEORIGIN               /* legacy backup for frame-ancestors */
Cross-Origin-Opener-Policy: same-origin
Referrer-Policy: strict-origin-when-cross-origin
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
```

- Cookies: **host-only**, `Secure; HttpOnly; SameSite=Lax` (or `Strict` for pure state changes), **no `Domain`
  attribute** — so they are never sent to REPLAY/DOWNLOAD. Session + CSRF cookies live only here.
- CSRF: all state-changing app routes (POST/PUT/PATCH/DELETE) require a double-submit or synchronizer token
  **and** an `Origin`/`Sec-Fetch-Site: same-origin` check. The replay iframe is cross-site, so a compromised
  archived page cannot ride app cookies into a state change (cookies don't even travel cross-site with
  `SameSite=Lax`).
- CORS: APP_ORIGIN does **not** reflect arbitrary `Origin`. CDX/calendar JSON consumed by our own shell is
  same-origin; no `Access-Control-Allow-Origin` is emitted for it. (Contrast pywb's
  `WbResponse.add_access_control_headers`, which reflects `Origin` + `Allow-Credentials: true` — we must ensure
  that path is off for app routes; see 4b.)

### 4b. REPLAY_ORIGIN (isolated archived content)

The iframe tag in the shell (OURS):

```html
<iframe id="replay_iframe"
        src="https://REPLAY_ORIGIN/web/{ts}mp_/{url}"
        sandbox="allow-scripts allow-forms allow-popups allow-pointer-lock allow-presentation allow-downloads"
        referrerpolicy="no-referrer"
        allow="autoplay; fullscreen"></iframe>
```

- **`sandbox` MUST NOT include `allow-same-origin`.** Omitting it forces the framed document into an *opaque
  origin*, so even same-site tricks fail and archived JS cannot touch REPLAY_ORIGIN cookies/storage or reach the
  parent. We allow `allow-scripts` (faithful replay needs JS) and knowingly accept the residual risk in §8. We
  do **not** add `allow-top-navigation` (archived page cannot navigate the APP top frame) or
  `allow-modals`. `allow-downloads` IS granted: an archived link to a file the browser cannot show (a
  `.rar`, an `.exe`, an `.avi`) is saved, as on web.archive.org; without it the click does nothing. The file
  lands in the visitor's downloads with the browser's own checks, which is what the original site offered;
  it cannot run or reach any origin from there. A capture that is such a file, opened directly, is not framed at
  all: the shell describes it and downloads it from DOWNLOAD_ORIGIN (`id_`, attachment). *Note: `allow-scripts` + `allow-same-origin`
  together is forbidden — it would let the content remove its own sandbox.*
- Response headers we add/force at the edge **[OURS]** (pywb only adds CSP for `mp_`, and none for other mods —
  `add_csp_header`; we add to every REPLAY response):

```
Content-Security-Policy:
  default-src 'none';
  script-src 'unsafe-inline' 'unsafe-eval' https://REPLAY_ORIGIN;
  style-src  'unsafe-inline' https://REPLAY_ORIGIN;
  img-src    https://REPLAY_ORIGIN data: blob:;
  media-src  https://REPLAY_ORIGIN data: blob:;
  font-src   https://REPLAY_ORIGIN data:;
  connect-src https://REPLAY_ORIGIN;          /* archived fetch/XHR confined to replay origin */
  frame-src  https://REPLAY_ORIGIN;
  worker-src https://REPLAY_ORIGIN blob:;
  frame-ancestors https://APP_ORIGIN;          /* only our shell may embed replay content */
  form-action https://REPLAY_ORIGIN;
  base-uri 'none'
X-Content-Type-Options: nosniff
Cross-Origin-Resource-Policy: cross-origin     /* the sandboxed page has an opaque origin: same-site would block its own subresources */
Referrer-Policy: no-referrer
Cache-Control: private                          /* authz-scoped captures; see §6 */
```

  This is deliberately tighter than pywb's permissive default
  `default-src 'unsafe-eval' 'unsafe-inline' 'self' data: blob: mediastream: ws: wss:; form-action 'self'`
  (`RewriterApp.DEFAULT_CSP`), whose scheme-sources `ws:`/`wss:` allow archived JS to open a socket to *any*
  host. We pin hosts to REPLAY_ORIGIN so archived JS **cannot exfiltrate to or beacon a third party** (egress
  containment). `frame-ancestors https://APP_ORIGIN` replaces the archived page's `X-Frame-Options` (which pywb
  already neutralizes by prefixing it to `X-Archive-Orig-X-Frame-Options` — `header_rewriter.py`
  `x-frame-options: prefix`).
- **CORS off.** We must **strip** any `Access-Control-Allow-Origin` / `Access-Control-Allow-Credentials: true` /
  `Cross-Origin-Resource-Policy: cross-origin` that pywb's proxy-mode helper emits
  (`WbResponse.add_access_control_headers`, triggered when `is_proxy and HTTP_ORIGIN`). We run pywb in **framed,
  non-proxy** mode, where that path is not taken (`render_content`: `if is_proxy and environ.get('HTTP_ORIGIN')`),
  but the edge strips these defensively so a reflected-origin-with-credentials response can never reach a client.
  One exception: font files (`.woff`, `.woff2`, `.ttf`, `.otf`, `.eot`) get `Access-Control-Allow-Origin: *`
  (never with credentials). Browsers load fonts in CORS mode, and the sandboxed page's origin is opaque, so
  without it every font, icon fonts included, is refused.
- **Cookies.** No app cookie is ever accepted or set here. Archived `Set-Cookie` is host-scoped to
  REPLAY_ORIGIN and path-scoped by pywb's `HostScopeCookieRewriter` (`cookie_rewriter.py`), made session-only
  (`_remove_age_opts` drops `expires`/`max-age`). These replay cookies are untrusted and partitioned from the
  app by the site boundary; we treat them as disposable per replay session (§6).

**The `sent` collection.** pywb serves a second collection, `/sent/{ts}mp_/{url}`, opened from the app as
`/web/{ts}nr_/{url}` ("Show the page it sent"). Its index (`/internal/cdx-as-sent`, `sent_page.py`) is the
ordinary public-only feed, except that a redirect whose body is at least 1 KiB is listed as that page: its
stored record is rebuilt with status 200 and without `Location` (other headers and the body unchanged, a
deterministic record id) and served as `as-sent~<capture>.warc.gz`, after the same published/public/exclusion
checks. It runs under the same replay-origin headers and framing as `/web/`. The edge refuses its raw
(`id_`/`ir_`), `cdx` and `timemap` paths and sends its unframed pages to the app.

### 4c. DOWNLOAD_ORIGIN (untrusted raw bytes)

For `id_`/`ir_` and `/download/{id}/{file}` of active types. pywb keeps the archived `Content-Disposition`
untouched (`content-disposition: keep`) and does **not** force an attachment — we force it at the edge:

```
Content-Disposition: attachment; filename="<sanitized>"
X-Content-Type-Options: nosniff
Content-Security-Policy: default-src 'none'; sandbox
Cross-Origin-Resource-Policy: same-origin
Cross-Origin-Opener-Policy: same-origin
Referrer-Policy: no-referrer
Cache-Control: private
```

- `Content-Disposition: attachment` + `nosniff` means the browser downloads rather than renders — an archived
  `text/html` or `image/svg+xml` with embedded script never executes in a document context on this origin.
- `Content-Security-Policy: sandbox` with no allow-tokens makes any accidental rendering inert (no scripts, no
  same-origin).
- No cookies, no CORS, distinct site: even if a user force-opens a raw file, it cannot reach the app or other
  captures.
- `wacz_` (`/web/{ts}wacz_/{url}`, `services/web/ia_foss_web/capture_export.py`) is served here too, with the
  same headers: a page with the captures it shows (found by reading its HTML and CSS, each resolved nearest to
  the page's moment by the replay rules, public only), as an `application/wacz` attachment. It counts as 10
  raw downloads against the visitor's pace, one is built at a time, and its search is capped (500 lookups,
  250 records, 50 MiB, 30 s); what is missing and any cap hit are listed in `datapackage.json` as `ia_foss`.
- `zip_` (`/web/{ts}zip_/{url}`, `offline_copy.py`): the same page as a ZIP that opens from disk. The page is
  re-serialized inert: scripts, handlers, `javascript:`/`vbscript:`/`data:text/html` URLs, frames, plugins,
  form targets, every `<meta>` but viewport, `<base>`, comments and SVG `set`/`animate` are dropped; a meta
  CSP forbids scripts, frames, plugins and connections. Resources point at `files/` copies (fonts inlined
  as `data:`), unsaved ones are removed (no live-web fetches), CSS is cleaned (`expression()`, `behavior`,
  `-moz-binding`), only passive types are written and an SVG with active content is left out. Same caps and
  pace cost as `wacz_`, plus 100 MiB written in all and 15 MiB a file.

---

## 5. `postMessage` contract (banner ⇄ framed content)

**The pywb default is unsafe for cross-origin use and we replace it.** In `static/wb_frame.js`
(`ContentFrame.handle_event` / `outer_hash_changed` / `set_url`), pywb:

- validates only `event.source` (`event.source === window.parent` or `=== frame_win`), and
- **re-posts with target origin `'*'`** (`frame_win.postMessage(event.data, '*')`,
  `window.parent.postMessage(event.data, '*')`).

Wildcard `'*'` leaks every forwarded message to whatever origin currently occupies the frame, and accepting by
`source` alone is weak once we deliberately run shell and content cross-site. Our hardened `wb_frame.js`
(**[OURS]**, shipped from APP_ORIGIN) enforces **both** source and origin on receipt, and names the exact target
origin on send:

Receiving in the shell (top frame on APP_ORIGIN):

```js
const REPLAY_ORIGIN = "https://REPLAY_ORIGIN";
window.addEventListener("message", (event) => {
  // 1. source must be our content iframe's window
  if (event.source !== replayIframe.contentWindow) return;
  // 2. origin must be exactly the replay origin
  if (event.origin !== REPLAY_ORIGIN) return;
  // 3. shape allow-list: only known wb_type messages
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (!["load","replace-url","hashchange","title"].includes(msg.wb_type)) return;
  handleReplayMessage(msg);   // update banner + history only
});
```

Sending from shell to content:

```js
replayIframe.contentWindow.postMessage(message, REPLAY_ORIGIN);  // never "*"
```

Rules:

- **Receipt requires `event.origin === REPLAY_ORIGIN` AND `event.source === replayIframe.contentWindow`.** Both,
  not either. The banner never trusts a message whose origin is not exactly the replay origin.
- **Send targets the exact origin string** (`REPLAY_ORIGIN` from the content frame's side targets `APP_ORIGIN`).
  No `'*'`.
- **Message allow-list.** Only the small set of `wb_type` control messages (`load`, `replace-url`, `hashchange`,
  `title`) is honored; anything else is dropped. The banner acts only on navigation/metadata — it exposes **no
  privileged app API** over `postMessage`, so a hostile page can at most spoof the displayed URL/timestamp, never
  call an app action. (Residual spoofing risk noted in §8.)
- We do **not** forward arbitrary messages between parent-of-parent and the iframe (pywb's `handle_event` relays
  `window.parent` ↔ iframe for nested embedding; our shell is the top document, so there is no outer parent, and
  we drop any message whose source is not the content iframe).

**As built (2026-11-19).** The shell listens and never sends (`apps/web/app/components/ReplayShell.tsx`,
`apps/web/app/lib/replay-message.ts`). Two differences from the sketch above, both forced by the sandbox:

- The content frame is always sandboxed without `allow-same-origin`, so its origin is opaque and `event.origin`
  reads the string `"null"`, never the replay origin. Receipt therefore requires
  `event.source === replayIframe.contentWindow` **and** `event.origin === "null"`.
- The frame cannot name the app origin either, so pywb's own `load` / `replace-url` notes arrive posted to `'*'`.
  They carry only the archived address and capture time, which the app address already shows.

Only `load` and `replace-url` are honoured, and only their `ts` (14 digits) and `url` (absolute http(s), no
credentials, at most 2,000 characters). They select which capture the bar describes: the address field, the
browser's address (`history.replaceState` to `/web/<ts>/<url>`, always same-origin), and the capture facts fetched
from `/api/web/replay-info`, which answers what the page at that address would. The frame is not reloaded. The
"not in this archive" page (`pywb-templates/not_found.html`) sends the same note for the missing address.

---

## 6. Private / unlisted captures — per-capture signed capability

D15′/CONTRACT §5: authorization is **per-capture, not collection-wide**. A collection-scoped bearer token handed
to the replay origin would be readable by hostile archived JS (it rides in the request the page can observe) and
would unlock *sibling* captures. So:

**What is signed.** A short-lived capability (signed JWT/PASETO, key held only by the app/auth service) whose
claims are the *minimum* needed to authorize exactly one capture's byte tree:

```
sub      = viewer session id (binds the token to this logged-in viewer)
cap      = capture_id (ULID)            // ONE capture, not a collection
surt     = urlkey of the capture        // exact SURT the token unlocks
ts       = 14-digit timestamp
scope    = "replay"                      // replay vs download are separate tokens
aud      = REPLAY_ORIGIN                 // or DOWNLOAD_ORIGIN for raw
iat/exp  = issued / expiry (short, e.g. 60–120s)
jti      = unique id (revocation + replay-detection)
```

The token authorizes the **one** capture named by `(cap, surt, ts)`. Subresources are authorized by their *own*
captures (below), each re-checked against the same session — never by a single reusable key.

**Lifetime.** 60–120 s, enough to start a replay; the replay session (not the archived page) silently refreshes
via the app. Darkened/excluded content: because exclusions are applied **before** any index read (D16′) and
tokens are per-capture and short, the revocation window is bounded by `exp`; presigned-GET revocation delay for
raw bytes on DOWNLOAD_ORIGIN is documented as the residual lag (CONTRACT §5, "presigned GET revocation
delay").

**How subresources / redirects / caches carry authorization without exposing a reusable token to archived JS.**
The problem: archived JS can read any URL it fetches, any cookie it can see, and `document.referrer`. So the
authorization channel must be one the *browser* attaches automatically and the *page script cannot read or
forward usefully*:

1. **Isolated private replay session = partitioned, `HttpOnly` replay cookie.** On opening a private capture,
   the app redirects the iframe through a one-time, per-capture **session-init** endpoint on REPLAY_ORIGIN that
   verifies the signed capability (passed once, in that redirect) and sets a **`HttpOnly; Secure;
   SameSite=None; Partitioned`** replay-session cookie scoped to REPLAY_ORIGIN. Because it is `HttpOnly`, archived
   JS **cannot read it**; because it is `Partitioned` (CHIPS, keyed to the APP top-level site), it does not bleed
   into other top-level contexts; because it is per replay-session it is not a stable cross-capture key.
2. **Server-side scope check on every byte read.** The replay-session cookie identifies the session; pywb's
   warcserver read is wrapped so that **each** capture/subresource fetch re-validates: "is *this* `(surt, ts,
   capture_id)` authorized for *this* session?" against `web.capture.visibility` + membership — authz filtered
   **before** index/collapse/paging (D16′). A session that was authorized for capture A does **not** get capture
   B unless B is independently authorized for that viewer. This is the structural guarantee that one hostile page
   cannot read siblings: the cookie is not a capability for the *collection*, it is an identifier the server joins
   against per-capture ACLs.
3. **Redirects** stay within REPLAY_ORIGIN (pywb `location: url-rewrite` keeps them rewritten); the partitioned
   cookie rides each hop automatically, and each hop is re-checked server-side.
4. **Caches.** Private responses are `Cache-Control: private` (no shared caching). Any server/edge cache key for
   authorized bytes includes the session/authorization dimension so an authorized response is never served to an
   unauthorized session. Public captures may be cached by `(surt, ts)` alone.

**Why archived JS gets nothing reusable:** the only credential present is an `HttpOnly`, `Partitioned`,
session-scoped cookie it cannot read; the signed capability is consumed once at session-init and never re-exposed
to the page; and every subresource is authorized per-capture server-side. There is no bearer token in a URL,
header, or JS-readable cookie that would unlock a second capture. A page that tries `fetch('/web/{ts}mp_/{other}')`
reaches REPLAY_ORIGIN but the server rejects it because `{other}` is not authorized for the session.

Anonymous CDX/replay excludes private/unlisted captures entirely (CONTRACT §4) — they are filtered out of the
index, not merely hidden in the UI.

---

## 7. `/download/{id}/{file}` of active types

Raw file download of active types (`text/html`, `image/svg+xml`, `application/xml`, `text/xml`,
`application/xhtml+xml`, anything that can script or be sniffed into one) is an ITEMS-engine route, but it shares
this contract because it serves **untrusted raw bytes**:

- Served from **DOWNLOAD_ORIGIN** (the third site), never from APP or REPLAY.
- `Content-Disposition: attachment; filename="<sanitized>"` — forces download, no in-browser rendering.
- `X-Content-Type-Options: nosniff` — the declared `Content-Type` is honored; no MIME up-sniff into HTML/JS.
- `Content-Security-Policy: default-src 'none'; sandbox` — inert even if opened.
- `Cross-Origin-Resource-Policy: same-origin`, no cookies, no CORS.
- Private items reuse the §6 scheme with `scope="download"`, `aud=DOWNLOAD_ORIGIN`, a separate per-file/per-
  revision capability, and a DOWNLOAD_ORIGIN-scoped `HttpOnly; Partitioned` session cookie. A download token
  never authorizes replay and vice-versa (`aud` + `scope` differ).

Inactive/inert types (plain images already covered by `im_`, audio/video, PDFs rendered inert, octet-stream) may
be served inline from DOWNLOAD_ORIGIN, still with `nosniff` and no cookies, but the default is attachment unless
an allow-list marks the MIME inert.

---

## 8. Residual risks — accept vs mitigate

Faithful replay requires running untrusted archived JS (`sandbox allow-scripts`). We cannot both execute it and
guarantee it is harmless; the contract **contains** it rather than eliminating it.

| Risk | Mitigation | Accepted residue |
|---|---|---|
| Hostile archived JS runs in the iframe | Opaque-origin sandbox (no `allow-same-origin`), cross-site REPLAY_ORIGIN, host-pinned CSP, no app cookies reachable | JS **does** run; it can consume CPU, open allowed popups, render deceptive UI inside its own frame |
| Exfiltration / beaconing to attacker host | CSP `connect-src`/`img-src`/`script-src` pinned to REPLAY_ORIGIN (tighter than pywb's `ws:`/`wss:` default) | A determined page can still exfiltrate *within* replay-origin-visible channels (e.g. navigation of its own frame, DNS prefetch if not blocked); mitigate further with `Permissions-Policy` and no-referrer |
| Reading **other captures** | Per-capture signed capability + per-capture server-side authz on every byte; no reusable token; `HttpOnly`+`Partitioned` session cookie | None by design: an authorized session cannot fetch an unauthorized capture; **this is the DONE-WHEN guarantee** |
| App-cookie theft / CSRF via archived page | Separate sites + host-only `SameSite` cookies + `Sec-Fetch-Site`/Origin checks + CSRF tokens on state-changing routes | Lax cookies still ride top-level GET navigations the user initiates; state changes are POST+token only |
| Banner spoofing via `postMessage` | Exact `origin`+`source` validation, message allow-list, banner exposes no privileged API | A page can spoof the *displayed* URL/timestamp in the banner (cosmetic); it cannot invoke app actions |
| Clickjacking of the app by archived content | `frame-ancestors`: APP framed only by itself; REPLAY framed only by APP; `allow-top-navigation` withheld | Archived page can clickjack *within its own frame* only |
| Raw active file rendered as a document | DOWNLOAD_ORIGIN + attachment + nosniff + `CSP sandbox` | User may still deliberately save and open locally — outside our boundary |
| Service workers / cache poisoning across captures | `sw_` scope confined to REPLAY_ORIGIN; storage/cache partitioned by top-level site; private responses `Cache-Control: private` with authz in cache key | A SW can cache within the replay origin partition; cleared per replay session |
| Presigned-GET revocation lag for darkened raw bytes | Short token `exp`; exclusions applied before index read | Bounded window equal to token lifetime (documented, CONTRACT §5) |

**Acceptance-suite hooks (D20 / §10).** These must be executable gates: (a) a capture whose archived JS attempts
`fetch`/`XHR`/`<img>` to a foreign host is blocked by CSP (observe report-only in a test harness); (b) a private
capture's archived JS attempting to load a sibling capture receives a 403 from REPLAY_ORIGIN; (c) `id_`/`/download`
of an HTML/SVG file returns `attachment` + `nosniff` and does not execute; (d) app cookies are absent from every
REPLAY/DOWNLOAD request; (e) a forged `postMessage` from a non-replay origin is ignored by the banner.

---

### Open questions

- **Permissions-Policy** exact directive set for the replay iframe (camera/mic/geolocation/payment all `()`),
  and whether to add `Cross-Origin-Embedder-Policy` (COEP `require-corp`) on APP_ORIGIN — COEP interacts with
  the cross-site iframe and may need `credentialless`; needs a browser test before pinning.
- Whether `Partitioned` (CHIPS) cookies are an acceptable baseline given browser support, or whether private
  replay should instead use a per-request signed subresource scheme (edge-signed URLs) — tradeoff is revocation
  latency vs. complexity.
- Confirm we fork **only** `frame_insert.html` + `wb_frame.js` and otherwise run stock pywb `mp_` rewriting; the
  `services/web/**` scaffold (parallel agent) should expose a hook to override these two assets and to inject the
  per-origin edge headers.

### Verified vs. not verified
- **Verified by reading pywb 2.11.0 source** (in-container): the modifier set and semantics (`rewrite/wburl.py`,
  `rewrite/content_rewriter.py`, `rewrite/html_rewriter.py`), framed-replay flow + `embed_url`/prefixes
  (`apps/rewriterapp.py`, `rewrite/templateview.py`, `templates/frame_insert.html`), the default CSP string and
  that CSP is added only for `mp_` (`RewriterApp.DEFAULT_CSP`, `add_csp_header`), header rewriting incl.
  `x-frame-options`/`content-security-policy`/`content-disposition` handling (`rewrite/header_rewriter.py`),
  cookie host-scoping (`rewrite/cookie_rewriter.py`), the `postMessage '*'` + source-only pattern
  (`static/wb_frame.js`), and the reflect-origin+credentials CORS helper
  (`apps/wbrequestresponse.py add_access_control_headers`).
- **From docs only [docs]:** framed replay is the default and is recommended over frameless for security; the
  docs do **not** document `csp-header`, the `Prefer`/`enable_prefer` header, or the full modifier set — those
  are source-derived.
- **NOT verified (design, not yet tested in a browser):** that the specific `sandbox`, CSP, COOP/COEP, and
  `Partitioned`-cookie combination replays representative captures faithfully; that `ContentFrame`'s split
  `app_prefix`/`content_prefix` behaves correctly once shell and content are genuinely cross-site; and the exact
  edge wiring that makes one pywb process answer on three hostnames. These need the Phase-0.5 spike.
