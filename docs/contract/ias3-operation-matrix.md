# ias3 / IA API operation matrix

**Status:** DRAFT · supports CONTRACT.md §7 (D22) · Updated 2026-11-12

This is the exact operation matrix the TS **ITEMS** engine must implement so the unmodified
`internetarchive` **5.12.1** Python lib / `ia` CLI work against an IA-FOSS instance under the tiered-compat
decision (D22). Every row is cited to the **installed lib source** inspected in the project's dev container,
in the installed `internetarchive` package (version pinned by `_version.py` →
`5.12.1`). Citations are `file.py:line`, relative to that package. Where a claim comes from IA public docs rather
than the source, it is marked **[IA-docs]**.

---

## 0. Three findings that change the brief's assumptions

Read these first; the rest of the matrix depends on them.

1. **The client builds only `LOW access:secret`. It never builds AWS SigV2 or SigV4.** A full-tree grep for
   `x-amz`, `aws4`, `hmac`, `signature`, `sigv`, `boto` returns nothing. The only auth handlers are
   `auth.S3Auth` (header `Authorization: LOW {access}:{secret}`, `auth.py:73-74`) and `auth.S3PostAuth` (appends
   `&access=…&secret=…` to the form body, `auth.py:92-97`). IA-S3 *the server* also accepts SigV2/V4 from other
   tools (boto/s3cmd), and D24 still requires `secret_enc` for that, but **nothing in this lib exercises it**. For
   the `ia`/`internetarchive` compat target we must accept `LOW` on every authed endpoint; SigV2/V4 is only needed
   if we also want non-`ia` S3 clients (out of scope for this matrix — note it, don't block on it).

2. **The lib does NOT do S3 multipart upload.** Every upload is a single `PUT` of the whole body to
   `s3.us.archive.org/{identifier}/{key}` (`item.py:1360-1435`). No `uploadId`, no `partNumber`, no
   `CompleteMultipartUpload`, no `x-amz-*`. Resumability on the *download* side is a client-side HTTP `Range`
   loop (`files.py:360-371`), not S3 multipart. So "the multipart-upload flow" the brief asks for **is not a flow
   this client uses** — §6 documents the single-PUT flow we must support, and flags multipart as a server feature
   we may add later for *other* clients but that `ia` never needs.

3. **`/account/s3.php` is never called by the lib.** It appears only in docstrings (`files.py:124`,
   `item.py:193-194`) as the browser page where a human copies their S3 keys. Programmatic key issuance happens at
   `/services/xauthn/` (`op=login`, `config.py:54`). So `/account/s3.php` is a **Tier-A human HTML page**, not a
   wire endpoint `ia` depends on. CONTRACT §7 / D21 list it; we only need it as a page that renders the caller's
   keys, not as an API.

---

## 1. Host-binding and protocol model

`internetarchive` resolves two independent host values. Getting this split right is the whole basis of D22
Tier B (the confined DNS/TLS profile), because **host config does not redirect uploads**.

| Symbol | Value | Source |
|---|---|---|
| `{host}` | `general.host` config, default `archive.org`. If the configured value does **not** contain the substring `archive.org`, the lib appends `.archive.org`. | `session.py:131-133` |
| `{protocol}` | `https:` unless `general.secure=false` → `http:` | `session.py:130, 134` |
| S3 host | **hardcoded** `s3.us.archive.org` (not derived from `{host}`) | `item.py:1360`, `files.py:555`, `session.py:503` |

**Endpoints that honor `{host}` (configurable):** `/metadata/{id}` (GET+POST), `/download/{id}/{file}`,
`/services/tasks.php`, `/services/check_identifier.php`, `/services/reviews.php`, `/services/flags/admin.php`,
`/services/search/v1/scrape`, `/advancedsearch.php`, `/services/xauthn/`.

**Endpoints hardcoded to a literal host (config cannot move them):**

| Endpoint | Hardcoded host | Source |
|---|---|---|
| ias3 upload `PUT` | `{protocol}//s3.us.archive.org` | `item.py:1360` |
| ias3 delete `DELETE` | `{protocol}//s3.us.archive.org` | `files.py:555` |
| S3 overload check `?check_limit=1` | `{protocol}//s3.us.archive.org` | `session.py:503` |
| key/auth check `?check_auth=1` | `https://s3.us.archive.org` (always https) | `api.py:640` |
| `whoami()` | `https://archive.org/services/user.php` (always https, literal `archive.org`) | `session.py:372` |
| full-text search | `{protocol}//be-api.us.archive.org/ia-pub-fts-api` | `search.py:97` |

Consequences for D22:
- **Tier B** must DNS/host-map **both** `archive.org` (and anything the user set as `{host}`) **and**
  `s3.us.archive.org` to the instance, plus `be-api.us.archive.org` if full-text search is in scope.
  `session.py:372` and `api.py:640` are pinned to `https://` and literal hosts, so a `secure=false` config can
  **not** downgrade them — the confined profile needs working TLS (a profile-scoped CA), confirming D22's "never
  disable TLS verify".
- `rebuild_auth` is overridden so the `Authorization`/`LOW` header is **retained across redirects** whose target
  host ends in `archive.org` (`session.py:239-253`). Do not bounce `ia` between hosts expecting auth to survive
  only on same-origin; it survives to any `*.archive.org`. Conversely, per D22 "don't redirect signed uploads",
  we should serve the signed `PUT` at the host it was signed for rather than 3xx it.
- The retry adapter is mounted on `{protocol}//archive.org` **only, never on `s3.us.archive.org`**
  (`session.py:296-298`); uploads use a bespoke 503 retry loop (§6).

### 1.1 Auth schemes the lib produces

| Scheme | Wire form | Built by | Used on |
|---|---|---|---|
| IA-S3 `LOW` | `Authorization: LOW {access}:{secret}` | `auth.S3Auth` (`auth.py:73-74`) | ias3 PUT/DELETE, `/metadata` GET (if keys set), tasks.php, reviews.php, search (scrape+advancedsearch if keys set), user.php, s3.us check_auth |
| IA-S3 POST-form | body suffix `&access={access}&secret={secret}`, `Content-Type: application/x-www-form-urlencoded` | `auth.S3PostAuth` (`auth.py:92-97`) | `/metadata/{id}` **POST** (metadata write) |
| none / cookies | `logged-in-user` + `logged-in-sig` cookies (domain default `.archive.org`) | `session.py:117-128` | flags/admin.php, check_identifier.php, xauthn (login/account) — these send no `LOW` header |

Credentials are read from `[s3] access/secret` in the ini, overridable by env `IA_ACCESS_KEY_ID` /
`IA_SECRET_ACCESS_KEY` (both-or-neither, `config.py:240-254`). The **access key is also embedded in every
User-Agent** string (`session.py:235`) — useful as a secondary identity signal but never as an authenticator.

**`LOW` verification semantics we must implement:** `S3Auth.__call__` raises client-side only when a key is
*missing* (`auth.py:58-71`); it does **no** signing. The server must therefore treat `LOW {access}:{secret}` as a
bearer pair: look up `access`, compare `secret` against `items.keypair.secret_hash` (D24). A mismatch returns the
IA S3 XML error shape (§7), which the client surfaces via `get_s3_xml_text` (`utils.py:290-321`).

---

## 2. ias3 S3 endpoints — host `s3.us.archive.org`

### 2.1 `PUT /{identifier}/{key}` — upload a file (create item if absent)

- **Host/method/path:** `PUT {protocol}//s3.us.archive.org/{identifier}/{quote(key)}` — `item.py:1360-1361`.
  `key` is URL-quoted UTF-8, leading `/` stripped, OS separators normalized to `/` (`norm_filepath`,
  `utils.py:130-144`).
- **Auth:** `LOW` via `S3Request(..., access_key, secret_key)` → `S3Auth` (`iarequest.py:69`, `item.py:1425-1435`).
- **Body:** raw file bytes, single PUT, `stream=True`. **Chunked transfer-encoding is explicitly deleted** before
  send — IA-S3 rejects it (`item.py:1478-1479`). Empty files send `Content-Length: 0` (`item.py:1350-1351`).
- **Request headers** (built in `S3PreparedRequest.prepare_headers`, `iarequest.py:122-148`):

| Header | Value / rule | Source |
|---|---|---|
| `Authorization` | `LOW {access}:{secret}` | `auth.py:73` |
| `x-archive-auto-make-bucket` | `setdefault('1')` — auto-create the item/bucket on first upload | `iarequest.py:130` |
| `x-archive-queue-derive` | `'0'` if `queue_derive is False` else `'1'` | `iarequest.py:131` |
| `x-archive-size-hint` | `str(size)` of this file, or the recursive total for the whole upload set; honors a caller `--size-hint` | `item.py:1353-1354, 1681-1682` |
| `x-archive-meta{NN}-{key}` | item metadata; **`NN` is a zero-padded 2-digit index** per value, `_`→`--` in key | `iarequest.py:145` |
| `x-archive-filemeta{NN}-{key}` | file-level metadata, same encoding | `iarequest.py:134,145` |
| `Content-MD5` | hex md5 of the body — **only** when `--verify` or `--delete` (delete implies checksum) | `item.py:1384-1388` |
| `Content-Length` | `0` for empty file; otherwise set by requests | `item.py:1351` |
| any caller `-H` header | merged verbatim over session defaults | `item.py:1338-1339` |

- **`x-archive-meta*` value encoding (the `uri(...)` rule):** for each metadata key `k` with value(s) `v`, the lib
  emits one header per list element: `x-archive-meta00-k: v0`, `x-archive-meta01-k: v1`, … Empty values are
  skipped. If the value is a `str` that `needs_quote` (contains non-ASCII **or** whitespace,
  `utils.py:115-127`), it is wrapped as **`uri({percent-encoded value})`** via `urllib.parse.quote`
  (`iarequest.py:146-148`). Underscores in the metadata key become **double-dashes** (`_`→`--`,
  `iarequest.py:145`). The server must reverse both: strip `uri(...)`→percent-decode, and map `--`→`_` on the key.
  Example: `title="Hello World"` → header `x-archive-meta00-title: uri(Hello%20World)`;
  `subject=["a","b"]` → `x-archive-meta00-subject: a` + `x-archive-meta01-subject: b`;
  `last_updated` key → header name `...-last--updated`.
- **Identifier validation** (client-side, only if `--validate-identifier`): 3–100 chars, `[A-Za-z0-9._-]`, may not
  start with `.`/`_`/`-`, may start with `@` for user items (`utils.py:75-112`). Server should enforce the same.
- **Response:** success `200` (empty body is normal; `delete` acts on `200`, `item.py:1501`). Overload `503`
  (§6). Errors → IA S3 XML (§7). The lib parses only status + XML text; it does **not** read a success body.

### 2.2 `DELETE /{identifier}/{key}` — delete a file

- **Host/method/path:** `DELETE {protocol}//s3.us.archive.org/{identifier}/{quote(name)}` — `files.py:555`.
- **Auth:** `LOW` via `S3Request` (`files.py:559-565`).
- **Headers:** `x-archive-cascade-delete: '1'|'0'` (default `'0'`; `'1'` also removes derivatives + original),
  settable, `files.py:544,552-553`. Plus any caller headers.
- **Retry:** a one-shot adapter is mounted on `s3.us.archive.org` with `status_forcelist=[503]` for this call,
  then **unmounted in `finally`** so uploads keep their custom retry path (`files.py:556-558, 585-592`).
- **Response:** `200` on success; IA S3 XML error otherwise (same `get_s3_xml_text` path). `_meta.xml` and other
  system files cannot be deleted (server-enforced) — **[IA-docs]**, consistent with `api.delete` docstring.

### 2.3 `GET /` with control query params (same S3 host, no object path)

| Call | Request | Response shape | Source |
|---|---|---|---|
| S3 overload probe | `GET {protocol}//s3.us.archive.org/?check_limit=1&accesskey={k}&bucket={id}` (no `LOW` header) | JSON; lib reads `over_limit` (truthy≠0 ⇒ overloaded). Non-JSON ⇒ treated as overloaded | `session.py:503-514` |
| key/auth check | `GET https://s3.us.archive.org/?check_auth=1` with `LOW` auth | JSON; `{"error": "..."}` ⇒ raise `AuthenticationError`, else returns user info dict (expected `username`) | `api.py:640-648` |

`check_limit` JSON must at minimum carry `over_limit` (0 = ok). `check_auth` JSON must carry `username` on success
and `error` on failure. These gate upload retry and `ia configure`/`get_username` respectively.

---

## 3. Metadata API — host `{host}` (default `archive.org`)

### 3.1 `GET /metadata/{identifier}` — read item

- **Request:** `GET {protocol}//{host}/metadata/{identifier}`, timeout 12s, `auth=S3Auth` **iff** both keys are
  set else no auth (`session.py:423-431`). `.raise_for_status()`; returns `resp.json()`.
- **Response body (JSON object).** The lib `setattr`s every top-level key onto the Item, and specifically relies
  on these (`item.py:94-111`, `files.py:71-99`):

```jsonc
{
  "metadata":  { "identifier": "...", "mediatype": "...", "collection": [...], "title": "...", ... },
  "files":     [ /* see field list below */ ],
  "files_count": 123,
  "item_size": 456789,            // integer bytes
  "server":    "ia600000.us.archive.org",
  "d1": "ia600000.us.archive.org",
  "d2": "ia800000.us.archive.org",
  "dir": "/N/items/<identifier>",
  "workable_servers": ["ia600000.us.archive.org", "..."],
  "created": 1680000000,
  "uniq":    123456789,
  "updated": 1680000000,
  "reviews": [ ... ],             // optional
  "is_dark": true,               // present/true for darked items
  "tasks":   null                 // or a list; checked truthy before checksum-skip (item.py:1367)
}
```

- **`files[]` entry field names** (what the client reads — `files.py:81-99`; a `File` is matched by `name`):
  `name` (string, **the logical path/key**, used verbatim in the download URL), `source`
  (`original|derivative|metadata`), `format` (e.g. `"JPEG"`, `"Metadata"`), `size` (string of bytes → `int`),
  `md5` (**hex**), `sha1` (**hex**), `crc32` (hex), `mtime` (string unix seconds → float). The dict is stored
  **losslessly** (`setattr` over all keys, `files.py:93-97`), so IA's extra per-file fields (`original`,
  `rotation`, `length`, `height`, `width`, `btih`, `private`, `summation`, `title`, …) pass through untouched and
  must be preserved on round-trip. Digest encodings here are **hex** (matches CONTRACT §1: ias3/`/metadata` =
  hex md5 + hex sha1). On-the-fly derivatives (EPUB/MOBI/DAISY/MARCXML) are **synthesized client-side**, not in
  the response (`item.py:718-726`).
- **Dark/absent items:** a dark item yields metadata the client can't patch; `modify_metadata` raises
  `ItemLocateError` when `source_metadata['metadata']` is missing (`iarequest.py:374-378`).

### 3.2 `POST /metadata/{identifier}` — write item metadata (JSON-PATCH)

- **Request:** `POST {protocol}//{host}/metadata/{identifier}`, `MetadataRequest` (`item.py:1147-1166`).
- **Auth:** `S3PostAuth` — credentials are appended to the **form body**, not a header; body content-type forced
  to `application/x-www-form-urlencoded` (`iarequest.py:189`, `auth.py:92-97`).
- **Body = URL-encoded form.** Two shapes:
  - **Single target** (`iarequest.py:399-403`): fields
    `-patch=<json>`, `-target=<target>` (default `"metadata"`), `priority=<int, default -5>`,
    then `&access=…&secret=…` appended by `S3PostAuth`.
  - **Multi target** (metadata is a list, or any key contains `/`, or all values are dicts —
    `iarequest.py:300-310, 326-331`): fields `-changes=<json array of {"target":..,"patch":..}>`,
    `priority` (default `-5`).
  - Optional header `X-Accept-Reduced-Priority: 1` when `reduced_priority` (`iarequest.py:249-251`).
- **Patch semantics (we must evaluate these server-side):** the patch is **JSON-Patch draft-02**
  (`item.py:1096-1098`) produced by `jsonpatch.make_patch(source, destination)` (`iarequest.py:443`). The client
  computes the destination by merging the caller's changes onto the item's **current** metadata (fetched via a
  plain `GET /metadata/{id}` if `source_metadata` wasn't supplied — `iarequest.py:296-298`). Modes:
  - default = replace a field; `append=True` = string-concat `"{old} {new}"` (`iarequest.py:580-588`);
    `append_list=True` = append to multivalue, **no duplicates** (`iarequest.py:574-579`);
    `insert=True` = positional insert via `subject[0]`-style indexed keys (`iarequest.py:591-670`);
    value `"REMOVE_TAG"` = delete that element/field (`iarequest.py:442, 646-648`).
  - `expect={...}` prepends JSON-Patch **`test`** ops (`{"op":"test","path":"/k","value":v}`,
    `iarequest.py:448-458`) — the server must evaluate `test` and fail the whole patch on mismatch.
  - Targets: `"metadata"` (default), `"files/{name}"` (patches that file's dict, `iarequest.py:379-388, 498-523`),
    or an arbitrary nested path like `"metadata/collection"` (`iarequest.py:461-495`).
- **Response:** IA Metadata-Write JSON. The client returns the raw `Response` and (unless `debug`) then re-`GET`s
  metadata to refresh (`item.py:1172-1176`). Observed server contract **[IA-docs]**:
  `{"success": true, "task_id": <int>, "log": "..."}` on success, `{"success": false, "error": "..."}` on
  failure. Writes are asynchronous (a catalog task is created at the given `priority`).

---

## 4. Download — host `{host}`

### `GET /download/{identifier}/{file}`

- **Request:** `GET {protocol}//{host}/download/{identifier}/{quote(name)}` (`files.py:137-143`).
- **Auth:** `S3Auth` **iff** keys set, else anonymous (`files.py:144-149`). (Auth lets you fetch your own
  private/dark items.)
- **Default query param:** `cnt=0` is injected so downloads don't count as views; `--count-views`/`count_views`
  omits it; an explicit `cnt` in `params` wins (`files.py:230-232`).
- **Partial fetch:** a caller `Range: bytes=START-END` header does an intentional partial GET and **suppresses**
  auto-resume and full-file checksum validation (`files.py:241, 360-371`). Auto-resume (no explicit range) sends
  `Range: bytes={local_size}-` to continue a partial local file, then verifies whole-file md5 vs `files[].md5`
  (`files.py:360-371, 450-463`). `ia download --range` (stdout only) issues one GET per range and concatenates
  raw (`item.py:747-801`).
- **Response:** `200` (or `206` for range); streamed. `416` on an unsatisfiable explicit range is **fatal, not
  retried** (`files.py:473-476, 488-495`). `Last-Modified` is honored to set mtime and to skip re-download when
  size+mtime match (`files.py:382-410`). Transient errors retry `retries` times (default 2, `files.py:226`).

---

## 5. Services & search endpoints

All on `{host}` unless noted. Auth column: **LOW** = `S3Auth` header, **cookie** = session cookies only,
**LOW-if-keys** = `S3Auth` attached only when both keys set.

| Endpoint | Method | Auth | Request params / body | Source |
|---|---|---|---|---|
| `/services/tasks.php` | `GET` | LOW | query: task query params (`identifier`, `catalog`, `history`, `summary`, `limit`, `cursor`, `task_id`, `task_log`, `rate_limits`, `cmd`, `submitter`, …) | `catalog.py:132,170-179` |
| `/services/tasks.php` | `POST` | LOW | JSON body `{cmd, identifier, args:{comment?}, priority?}` | `catalog.py:299-311` |
| `/services/check_identifier.php` | `GET` | cookie | `?output=json&identifier={id}` | `item.py:287-291` |
| `/services/reviews.php` | `GET`/`PUT`/`POST`/`DELETE` | LOW | `?identifier={id}`; POST json `{title,body,stars?}`; PUT/DELETE form `{username\|screenname\|itemname, noindex?}` | `item.py:557-663` |
| `/services/flags/admin.php` | `GET`/`PUT`/`DELETE` | cookie | `?identifier=&category=&user=`; header **`Accept: text/json`** (required) | `item.py:1193-1229` |
| `/services/search/v1/scrape` | `POST` | LOW-if-keys | query: `q`, `count`, `fields`, `sorts`, `cursor`, `total_only`, `scope` | `search.py:98,163-196` |
| `/advancedsearch.php` | `GET` | LOW-if-keys | query: `q`, `fl[N]`, `sort[N]`, `rows`, `page`, `output=json`, `user_aggs?` | `search.py:101,140-161` |
| `/services/user.php` | `GET` | LOW (keys, not cookies) | `?op=whoami` — **host hardcoded `archive.org`** | `session.py:372-381` |
| `/services/xauthn/` | `POST` | none (credentials in body) | `?op=login|info|lock_unlock` + form body | `config.py:54`, `account.py:54-56` |
| `be-api.us.archive.org/ia-pub-fts-api` | `POST` | LOW-if-keys | json `{q,size,from,scroll,scope?}` — **separate host** | `search.py:97,198-225` |

### 5.1 Tasks API (`/services/tasks.php`) response shapes

- **GET list / history** (`catalog=1`/`history=1`, `limit=0`): the body is **newline-delimited JSON** — one task
  object per line — which the client parses char-by-char on `\n` (`catalog.py:252-264`). For
  summary/catalog/cursor flows it is a **single JSON object**:
  `{"success": true, "value": {"summary": {...}, "catalog": [ {task}, ... ], "history": [ {task}, ... ],
  "cursor": "<opaque>"}}` (`catalog.py:148-157, 193-202`). Paging: if `value.cursor` is present, the client
  re-requests with `cursor=` appended until it's absent (`catalog.py:200-202`).
- **summary** (`summary=1`): `value.summary` is a dict of per-status counts (keyed `queued/running/error/paused`);
  `no_tasks_pending` treats all-zero as idle (`catalog.py:148-157`, `item.py:317-319`).
- **task object fields** the client reads: `identifier`, `task_id`, `server`, `cmd`, `submitter`, `color`,
  `status` (`running|queued|paused|error|null`), `submittime` (`"%Y-%m-%d %H:%M:%S[.%f]"`, used to sort)
  (`catalog.py:84-90, 327-335, 468`).
- **submit** (POST): success returns JSON the server defines; the client only `raise_for_status()`es and, on
  HTTP error, reads `j['error']` for the message (`catalog.py:173-178`). **[IA-docs]** success body is
  `{"success": true, "value": {"task_id": <int>}}`.
- **task_log** (`?task_log={id}`): body is the **raw log text** (not JSON), decoded `utf-8/surrogateescape`;
  `Last-Modified` + `If-Modified-Since`/`304` are honored for follow mode (`catalog.py:357-416, 547-559`).
- **rate_limits** (`?rate_limits=1&cmd={cmd}`): newline-delimited JSON tasks then a final JSON object returned
  verbatim (`catalog.py:204-224`).

### 5.2 Scrape API (`/services/search/v1/scrape`) — the default `ia search` backend

- Chosen when the query has **neither** `page` nor `rows` (`search.py:111-124, 227-235`). Default `count=10000`.
- **POST**, params in the **query string** (not body): `q`, `count`, `fields` (CSV), `sorts` (CSV), `cursor`,
  `total_only` (`search.py:163-176, 266-270`).
- **Response:** `{"items": [ {doc}, ... ], "total": <int>, "cursor": "<opaque>"}` (`search.py:181-190`). The
  client pages by resending with `cursor` until no `cursor` key remains; if the running count ≠ `total` at that
  point it raises a timeout (`search.py:186-196`). `total_only=true` ⇒ body carries `total` only
  (`search.py:266-273`).
- **Error:** `{"error": "<msg>"}`; an invalid-secret error is special-cased to a `ia configure` hint
  (`search.py:178-179, 286-294`).

### 5.3 Advanced Search (`/advancedsearch.php`) — paged / Solr-style

- Chosen when `page` (or `rows`) is present (`search.py:112-124, 232-234`).
- **GET**, `output=json` forced, fields as repeated `fl[0]`,`fl[1]`,… and sorts as `sort[0]`,`sort[1]`,…;
  `identifier` is always added to `fl` (`search.py:140-154`).
- **Response (Solr shape):** `{"response": {"numFound": <int>, "start": <int>, "docs": [ {..}, .. ]},
  "responseHeader": {...}}` (`search.py:155-161, 262`). `user_aggs` variant reads
  `response.aggregations` (`search.py:237-250`). `numFound` drives `len()` (`search.py:252-262`).
- **Error:** top-level `{"error": "..."}` is yielded as a result row (`search.py:159-160`).

### 5.4 Full-text search (`be-api.us.archive.org/ia-pub-fts-api`)

- **POST json** `{q, size:"10000", from:"0", scroll:"true", scope?}`; response is Elasticsearch-style
  `{"_scroll_id": "...", "hits": {"total": <int>, "hits": [ {.., "fields":{"identifier":[...]}} ]}}`; paged by
  resending `scroll_id` until `hits` empty (`search.py:198-225`). Beta; Tier A nice-to-have, not required for
  core `ia search`.

### 5.5 xauthn (`/services/xauthn/`) — login + account admin

- **`op=login`** (used by `ia configure` / `configure()`): `POST https://{host}/services/xauthn/?op=login` with
  form `{email, password}` (`config.py:54-57`). Response:
  `{"success": true, "values": {"s3": {"access","secret"}, "cookies": {"logged-in-user","logged-in-sig"},
  "screenname": "..."}}` on success; on failure `{"success": false, "values": {"reason": "account_not_found" |
  "account_bad_password" | ...}}` or `{"error": "..."}` (`config.py:59-85`). **This is the real S3-key issuance
  path** we must implement for `ia configure` (not `/account/s3.php`).
- **`op=info`** (used by `ia account`): `POST` form `{email|screenname|itemname: value}`,
  header `Content-Type: application/x-www-form-urlencoded`. Response `{"values": { locked, verified, email,
  canonical_email, itemname, screenname, notifications[], has_disability_access, lastlogin, createdate }}` or
  `{"error": ...}` (`account.py:119-186`). Requires admin.
- **`op=lock_unlock`**: `POST` form `{itemname, is_lock: '1'|'0', comments?}` (`account.py:197-224`). Requires admin.

---

## 6. Upload flow (single-PUT) + retry — what we must accept end to end

The lib has **no multipart**. `Item.upload()` iterates files and calls `upload_file()` once per file
(`item.py:1600-1768`). Per file:

1. Open body, compute `size`; set `x-archive-size-hint` (per-file in `upload_file`; the whole-batch total is set
   once by `upload()` via `recursive_file_count_and_size`, `item.py:1675-1682`).
2. If `--checksum`/`--delete`: md5 the body; if the item has no pending `tasks` **and** a same-named file with an
   equal md5 already exists, **skip** (`item.py:1364-1382`).
3. If `--verify`/`--delete`: attach `Content-MD5: {hex md5}` (`item.py:1385-1388`). The server is expected to
   verify the received body against this and against the eventual whole-file md5/sha1 (D19/D24) — the ETag alone
   is not a substitute (CONTRACT §7).
4. `PUT` the body with the headers in §2.1; strip any `transfer-encoding: chunked` (`item.py:1478-1479`).
5. **Derive batching:** `x-archive-queue-derive` is `1` **only on the last file** of the batch and `0` on the
   rest, so derive is queued once after the final upload (`item.py:1700-1703, 1737-1740`). `--no-derive` forces
   `0` throughout.
6. **503 retry loop** (not the session adapter): on `503`, unless the body contains `appears to be spam`, sleep
   `retries_sleep` (default 30s) and retry up to `retries`; before each retry it probes
   `s3.us.archive.org/?check_limit=1` (§2.3) and waits while overloaded (`item.py:1443-1499`). So our instance
   should return `503` (with an XML `SlowDown`-style body) under backpressure and honor `check_limit`.
7. On `HTTPError`, the body is parsed as IA S3 XML (`item.py:1578-1596`, §7).

`ia upload --status-check` just calls `s3_is_overloaded()` (§2.3) and exits (`ia_upload.py:243`).
Multipart completion / whole-file md5+sha1 (CONTRACT §7) is a **server-side** obligation we add for integrity; it
is not visible in this client's wire traffic.

---

## 7. Status codes & error body shapes

- **ias3 (S3 host):** errors are **IA/S3 XML**. The client extracts `<Message>` and `<Resource>` text
  (`utils.py:290-321`), i.e. the body must look like:
  ```xml
  <?xml version="1.0" encoding="UTF-8"?>
  <Error><Code>SignatureDoesNotMatch</Code><Message>...</Message><Resource>...</Resource>
         <RequestId>...</RequestId></Error>
  ```
  Status codes the client treats specially: `200` success; `503` overload/slowdown (spam-detected body ends the
  loop); `416` range-not-satisfiable (download, fatal); other `4xx/5xx` → `raise_for_status` then XML message.
  Invalid XML on a 5xx is reported as a server-side error (`item.py:1581-1589`). Retried statuses at the session
  layer: `429,500,501,502,503,504` (`session.py:279`).
- **Native JSON APIs** (`/metadata` POST, tasks.php, scrape, advancedsearch, xauthn, check_*): errors are JSON
  with an **`error`** field (and usually `success:false`). Specific readers: `catalog.py:176` (`j['error']`),
  `search.py:178,287` (`error`), `config.py:59-71` (`success`/`values.reason`/`error`),
  `api.py:645-646` (`error` ⇒ `AuthenticationError`), `account.py:130-131` (`error`/missing `values`).
  This matches CONTRACT §1 "native JSON APIs → error envelope"; note IA uses a bare `error` string here, not the
  `{"error":{"code","message"}}` shape IA-FOSS uses on its *own* native APIs — on the **compat** surface we must
  emit IA's bare-`error` form so `ia` parses it.
- **check_identifier** returns `{"code": "available" | "<other>"}`; the client only checks `code=='available'`
  (`item.py:290`).

---

## 8. Per-command matrix → endpoints → minimum to implement, by tier

Tiers per D22/CONTRACT §9: **Tier A** = IA-compatible APIs on operator-owned domains (normal TLS/config); **Tier
B** = unmodified `ia` via the confined DNS/TLS profile mapping `archive.org` + `s3.us.archive.org` (+
`be-api.us.archive.org`) to the instance. A command that only touches `{host}` endpoints works in Tier A with a
configured `general.host`; a command that touches the **hardcoded** `s3.us.archive.org` needs Tier B (or the
`archive.org`-substring host hack, which D22 says not to rely on).

| `ia` command | Endpoints hit (method · host) | Tier | Minimum to implement |
|---|---|---|---|
| `ia configure` | `POST /services/xauthn/?op=login` · `{host}` (`config.py:54`) | **A** | xauthn `op=login` returning `values.s3.{access,secret}` + `cookies` + `screenname`. This is the gate for every authed command. |
| `ia upload` | `GET /?check_limit=1` · s3 (status-check/retry); `PUT /{id}/{key}` · s3 (`item.py:1360`); optionally `GET /metadata/{id}` · `{host}` when `--checksum`/`--delete` or `get_item` (`item.py:1366`) | **B** (upload is hardcoded to s3 host) | ias3 `PUT` with `x-archive-auto-make-bucket`, `x-archive-queue-derive`, `x-archive-size-hint`, `x-archive-meta*`/`filemeta*` incl. `uri()` decode + `--`→`_`, `Content-MD5`, single-PUT (no multipart), reject chunked, `503`+`check_limit` backpressure, IA XML errors. **This is Tier B confined-profile upload.** |
| `ia download` | `GET /metadata/{id}` · `{host}` (`session.py:423`); `GET /download/{id}/{file}` · `{host}` (`files.py:143`) | **A** | `/metadata` GET with correct `files[]` (name/size/md5/sha1/source/format/mtime); `/download` GET with `cnt=0`, `Range`/`206`, `Last-Modified`, `416`. Anonymous works; `LOW` needed only for private/dark. |
| `ia metadata` (read / `--exists` / `--formats`) | `GET /metadata/{id}` · `{host}` (`session.py:423`, `ia_metadata.py:338-348`) | **A** | `/metadata` GET JSON (same as download). `--exists` just checks truthy body. |
| `ia metadata --modify/--append/--target/--remove` | `POST /metadata/{id}` · `{host}` (`item.py:1147`) + a refresh `GET` | **A** | `/metadata` POST: parse form `-patch`/`-target`/`-changes`/`priority` + body `&access&secret`, evaluate JSON-Patch draft-02 incl. `test` ops, enqueue async write task, return `{success,task_id}`; then servable via GET refresh. |
| `ia search` (default) | `POST /services/search/v1/scrape` · `{host}` (`search.py:98`) | **A** | scrape POST: `q`,`count`,`fields`,`sorts`,`cursor`,`total_only` → `{items,total,cursor}`; `error` on bad auth. |
| `ia search --page/--rows` | `GET /advancedsearch.php` · `{host}` (`search.py:101`) | **A** | advancedsearch GET: `q`,`fl[N]`,`sort[N]`,`rows`,`page`,`output=json` → `{response:{numFound,docs}}`. |
| `ia search --fts` | `POST be-api.us.archive.org/ia-pub-fts-api` (`search.py:97`) | **B** (separate host) | FTS POST scroll API; optional/beta — only if full-text is in scope. |
| `ia tasks` / `--get-task-log` / `--follow` | `GET /services/tasks.php` · `{host}` (`catalog.py:132`); submit = `POST` same | **A** | tasks.php GET (NDJSON lines + `{value:{catalog,history,summary,cursor}}`), `?task_log=` raw text + `Last-Modified`/`304`, `?summary=1`, `?rate_limits=1&cmd=`; POST submit `{cmd,identifier,args,priority}`. All `LOW`-authed. |
| `ia delete` | `DELETE /{id}/{file}` · s3 (`files.py:555`) | **B** (hardcoded s3 host) | ias3 `DELETE` with `x-archive-cascade-delete`, `LOW`, IA XML errors; protect system files. |
| `ia account` (admin) | `POST /services/xauthn/?op=info|lock_unlock` · `{host}` (`account.py:54`) | **A** | xauthn `op=info`/`op=lock_unlock`; admin-gated. Lower priority. |
| `ia list` | `GET /metadata/{id}` · `{host}` | **A** | subset of `/metadata` GET (`files[]`). |
| `ia review` / `ia flag` | `/services/reviews.php` (`LOW`), `/services/flags/admin.php` (cookie, `Accept: text/json`) · `{host}` (`item.py:557,1193`) | **A** | Lower priority; implement only if review/flag workflows are in scope. |

**Minimum viable `ia` drop-in (per D22 acceptance gate, CONTRACT §10):**
Tier A core = `xauthn op=login`, `GET/POST /metadata/{id}`, `GET /download/{id}/{file}`,
`POST /services/search/v1/scrape`, `GET/POST /services/tasks.php`.
Tier B adds the two hardcoded-`s3.us.archive.org` operations that make unmodified upload/delete work:
`PUT /{id}/{key}` + `GET /?check_limit=1` (and `DELETE /{id}/{key}`), reachable only via the confined
DNS/TLS profile.

---

## 9. What I did not verify

- **Response bodies marked [IA-docs]** (metadata-write `{success,task_id,log}`, tasks-submit
  `{value:{task_id}}`, S3 XML `<Code>` values, system-file delete protection) are **not** fully determined by the
  client source — the client only reads the fields cited. They should be confirmed against a live `ia`↔IA capture
  or IA's `services/docs` before freeze; the client will tolerate extra fields but needs the cited keys present.
- I did not run `ia` against a live or mock instance; everything here is read from source, not executed.
- SigV2/SigV4 server verification (D24 `secret_enc`) is **out of this client's path** — included only as a note;
  if non-`ia` S3 clients become a target, that needs its own matrix.
- Exact `priority` numeric ranges and server-side rate-limit thresholds are IA-operational, not in the client.
