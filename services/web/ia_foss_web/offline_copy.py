"""One archived page as a folder that opens straight from disk (a ZIP): ``index.html`` and the
pictures, styles and fonts it shows, in ``files/``.

What goes in is found as for the WACZ (:func:`ia_foss_web.capture_export.collect`); here the page
is written again so that it is inert and works offline:

* nothing runs: scripts, event handlers, ``javascript:`` addresses, frames, plugins (object, embed,
  applet), forms' destinations, refresh and other ``http-equiv`` directives and SVG animation of
  addresses are dropped; a Content-Security-Policy that forbids scripts, frames, plugins and
  connections is added as a second guard;
* every picture, stylesheet and font the archive holds points at its copy in ``files/`` (fonts are
  put into the stylesheet itself, as ``data:`` addresses, since browsers refuse fonts loaded from
  other files of a folder opened from disk); one it does not hold is removed, so the page never
  reaches out to the live web for it;
* stylesheets are cleaned too (old browsers' ``expression()``, ``behavior`` and ``-moz-binding``
  ran code) and point at their neighbours in ``files/``;
* links to other pages point at their archived copies here when this archive has an address
  (``IA_BASE_URL``), else at the address they had.

``README.txt`` says what it is, when it was captured and what is missing.
"""

from __future__ import annotations

import base64
import html
import mimetypes
import re
import shutil
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from sqlalchemy.orm import Session

from . import capture_export as cx
from .config import settings
from .ids import new_ulid
from .models import Capture
from .replay import CorruptStore, read_identity
from .wacz import TEMP_PREFIX, WaczError, _one_at_a_time, _rules_now
from .warcstore import WarcStoreError

MAX_DECODED_BYTES = 100 * 1024 * 1024  # everything written into the folder
MAX_FILE_BYTES = 15 * 1024 * 1024  # one file of it
MAX_FONT_INLINE = 3 * 1024 * 1024
CSP = (
    "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; "
    "connect-src 'none'; form-action 'none'; base-uri 'none'; manifest-src 'none'"
)

# Dropped with all they hold.
_DROP_ALL = {"script", "template", "iframe", "noembed", "noframes"}
# Dropped, what they hold kept.
_UNWRAP = {"noscript", "form", "object", "applet", "frameset", "base", "meta", "set", "animate",
           "animatemotion", "animatetransform", "embed", "frame", "param", "portal"}
_VOID = {"area", "base", "br", "col", "embed", "frame", "hr", "img", "input", "link", "meta",
         "param", "source", "track", "wbr"}
_DROP_ATTRS = {"srcdoc", "formaction", "action", "ping", "integrity", "nonce", "crossorigin",
               "http-equiv", "manifest", "codebase", "archive", "classid", "dynsrc", "lowsrc"}
_RESOURCE_ATTRS = {"src", "poster", "background", "href", "xlink:href"}
_ACTIVE_URL = re.compile(r"^\s*(?:javascript|vbscript|livescript|data\s*:\s*text/html)", re.I)
_FONT_TYPES = ("font", "woff", "opentype", "truetype", "ms-fontobject")
_FONT_EXT = (".woff2", ".woff", ".ttf", ".otf", ".eot")
_PASSIVE_TYPES = ("image/", "text/css", "video/", "audio/", "font/", "application/font",
                  "application/x-font", "application/vnd.ms-fontobject", "application/octet-stream")
_CSS_REF = re.compile(
    r"""url\(\s*(['"]?)([^'")]*)\1\s*\)|@import\s+(['"])([^'"]*)\3""", re.I
)
_CSS_ACTIVE = re.compile(r"expression\s*\(|-moz-binding|behavior\s*:|javascript\s*:|vbscript\s*:", re.I)
_SVG_ACTIVE = re.compile(
    r"<\s*script|\son[a-z]+\s*=|javascript\s*:|<\s*foreignobject|<\s*(?:set|animate)", re.I
)
_SAFE_DATA = re.compile(r"^\s*data:(?:image/(?!svg)|font/|application/(?:x-)?font)", re.I)


def _safe_name(n: int, url: str, ctype: str) -> str:
    base = urlsplit(url).path.rsplit("/", 1)[-1] or "file"
    stem, dot, ext = base.rpartition(".")
    if not dot:
        stem, ext = base, ""
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", stem)[:40].strip("_") or "file"
    ext = re.sub(r"[^A-Za-z0-9]", "", ext)[:8].lower()
    if not ext:
        guess = mimetypes.guess_extension((ctype or "").split(";")[0].strip()) or ""
        ext = guess.lstrip(".")
    return f"{n:03d}-{stem}" + (f".{ext}" if ext else "")


class _Folder:
    """The files written so far, and the archive they come from."""

    def __init__(self, session: Session, store, bundle: cx.Bundle) -> None:
        self.session = session
        self.store = store
        self.bundle = bundle
        self.files: dict[str, bytes] = {}  # name in files/ -> bytes
        self.named: dict[str, str | None] = {}  # address -> name in files/ (None: not here)
        self.fonts: dict[str, str | None] = {}  # address -> data: address
        self.total = 0
        self.missing: list[str] = []
        self.dropped: set[str] = set()
        self.count = 0

    def _capture(self, url: str) -> Capture | None:
        for _ in range(cx.MAX_HOPS + 1):
            cid = self.bundle.found.get(url)
            if cid is not None:
                cap = self.session.get(Capture, cid)
                if cap is not None and cap.status is not None and 300 <= cap.status < 400:
                    nxt = self.bundle.led_to.get(url)
                    if nxt is None:
                        return None
                    url = nxt
                    continue
                return cap
            nxt = self.bundle.led_to.get(url)
            if nxt is None:
                return None
            url = nxt
        return None

    def _body(self, url: str) -> tuple[bytes, str] | None:
        cap = self._capture(url)
        if cap is None:
            return None
        try:
            ident = read_identity(self.session, self.store, cap)
        except (CorruptStore, WarcStoreError):
            return None
        if ident is None or (ident.status is not None and ident.status >= 300):
            return None
        raw = cx._decoded(ident.body, ident.content_encoding, MAX_FILE_BYTES + 1)
        if raw is None or len(raw) > MAX_FILE_BYTES or self.total + len(raw) > MAX_DECODED_BYTES:
            return None
        return raw, (ident.content_type or cap.mime or "").lower()

    def font(self, url: str) -> str | None:
        """A font as a ``data:`` address."""
        if url not in self.fonts:
            got = self._body(url)
            ok = got is not None and len(got[0]) <= MAX_FONT_INLINE
            if ok:
                ctype = got[1].split(";")[0].strip()
                if not any(t in ctype for t in _FONT_TYPES):
                    ctype = "font/" + (urlsplit(url).path.rsplit(".", 1)[-1].lower() or "woff")
                    ctype = re.sub(r"[^a-z0-9/+.-]", "", ctype)
                self.total += len(got[0])
                self.fonts[url] = f"data:{ctype};base64,{base64.b64encode(got[0]).decode()}"
            else:
                self.fonts[url] = None
                self.missing.append(url)
        return self.fonts[url]

    def file(self, url: str) -> str | None:
        """The name in ``files/`` of the copy of ``url`` (written now if need be)."""
        if url in self.named:
            return self.named[url]
        self.named[url] = None  # a stylesheet that imports itself stops here
        got = self._body(url)
        if got is None:
            self.missing.append(url)
            return None
        raw, ctype = got
        if not any(ctype.startswith(t) for t in _PASSIVE_TYPES) and ctype:
            self.dropped.add(url)  # a page, a script: never part of the offline copy
            return None
        if "svg" in ctype or urlsplit(url).path.lower().endswith(".svg"):
            if _SVG_ACTIVE.search(raw.decode("utf-8", "replace")):
                self.dropped.add(url)
                return None
        self.count += 1
        name = _safe_name(self.count, url, ctype)
        if "css" in ctype:
            text = cx._text(raw, ctype)
            raw = self.css(text, url, here="").encode("utf-8")
        self.total += len(raw)
        self.files[name] = raw
        self.named[url] = name
        return name

    def css(self, text: str, base: str, here: str) -> str:
        """``text`` with its addresses pointing at the copies (``here``: the folder the copies are
        in, as seen from where the stylesheet is) and anything that ran code removed."""
        text = _CSS_ACTIVE.sub("/*removed*/", text)

        def swap(m: re.Match) -> str:
            ref = m.group(2) if m.group(2) is not None else m.group(4)
            is_import = m.group(4) is not None
            ref = (ref or "").strip()
            if not ref:
                return "none" if not is_import else ""
            if ref.lower().startswith("data:"):
                return m.group(0) if _SAFE_DATA.match(ref) else "none"
            try:
                url = urljoin(base, ref).split("#", 1)[0]
            except ValueError:
                return "none" if not is_import else ""
            if not url.startswith(("http://", "https://")):
                return "none" if not is_import else ""
            if not is_import and urlsplit(url).path.lower().endswith(_FONT_EXT):
                data = self.font(url)
                return f'url("{data}")' if data else "none"
            name = self.file(url)
            if name is None:
                return "none" if not is_import else ""
            return f'@import "{here}{name}"' if is_import else f'url("{here}{name}")'

        return _CSS_REF.sub(swap, text)


class _Rewriter(HTMLParser):
    """The page written again, inert, pointing at the copies."""

    def __init__(self, folder: _Folder, base: str, ts: str) -> None:
        super().__init__(convert_charrefs=False)
        self.folder = folder
        self.base = base
        self.ts = ts
        self.out: list[str] = []
        self.skip: list[str] = []  # the elements being dropped with what they hold
        self.in_style = False
        self.head_done = False

    # -- addresses
    def _url(self, ref: str) -> str | None:
        ref = (ref or "").strip()
        if not ref or _ACTIVE_URL.match(ref):
            return None
        try:
            url = urljoin(self.base, ref).split("#", 1)[0]
        except ValueError:
            return None
        return url if url.startswith(("http://", "https://")) else None

    def _local(self, ref: str) -> str | None:
        if ref.strip().lower().startswith("data:"):
            return ref if _SAFE_DATA.match(ref) else None
        url = self._url(ref)
        if url is None:
            return None
        name = self.folder.file(url)
        return f"files/{name}" if name else None

    def _link(self, ref: str) -> str | None:
        ref = (ref or "").strip()
        if ref.startswith("#"):
            return ref
        url = self._url(ref)
        if url is None:
            return None
        if settings.app_base_url:
            return f"{settings.app_base_url.rstrip('/')}/web/{self.ts}/{url}"
        return url

    def _srcset(self, value: str) -> str:
        kept = []
        for part in value.split(","):
            bits = part.strip().split(None, 1)
            if not bits:
                continue
            local = self._local(bits[0])
            if local:
                kept.append(" ".join([local, *bits[1:]]))
        return ", ".join(kept)

    # -- elements
    def _start(self, tag: str, attrs: list[tuple[str, str | None]], closed: bool) -> None:
        if self.skip:
            if tag == self.skip[-1] and not closed:
                self.skip.append(tag)
            return
        if tag in _DROP_ALL:
            if not closed and tag not in _VOID:
                self.skip.append(tag)
            return
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "meta" and a.get("name", "").lower() == "viewport" and "content" in a:
            self.out.append(f'<meta name="viewport" content="{html.escape(a["content"], quote=True)}">')
            return
        if tag in _UNWRAP:
            return
        if tag == "link":
            rel = a.get("rel", "").lower().split()
            if "stylesheet" not in rel and "icon" not in rel:
                return
            local = self._local(a.get("href", ""))
            if local is None:
                return
            a = {"rel": a.get("rel", ""), "href": local} | {
                k: a[k] for k in ("media", "type", "sizes") if k in a
            }
        else:
            kept: dict[str, str] = {}
            for k, v in a.items():
                if k.startswith("on") or k in _DROP_ATTRS or _ACTIVE_URL.match(v):
                    continue
                if k in ("href", "xlink:href") and tag in ("a", "area"):
                    link = self._link(v)
                    if link is None:
                        continue
                    kept[k] = link
                    kept["rel"] = "noopener noreferrer"
                    continue
                if k in _RESOURCE_ATTRS:
                    local = self._local(v)
                    if local is None:
                        continue
                    kept[k] = local
                    continue
                if k in ("srcset", "imagesrcset"):
                    v = self._srcset(v)
                    if not v:
                        continue
                elif k == "style":
                    v = self.folder.css(v, self.base, here="files/")
                elif k == "data" or k == "target":
                    continue
                kept[k] = v
            a = kept
        text = "".join(f' {k}="{html.escape(v, quote=True)}"' for k, v in a.items() if _ok_name(k))
        self.out.append(f"<{tag}{text}{' /' if closed else ''}>")
        if tag == "head" and not self.head_done:
            self._head()
        if tag == "style" and not closed:
            self.in_style = True

    def _head(self) -> None:
        self.head_done = True
        self.out.append(
            '<meta charset="utf-8">'
            f'<meta http-equiv="Content-Security-Policy" content="{CSP}">'
        )

    def handle_starttag(self, tag, attrs):
        self._start(tag, attrs, False)

    def handle_startendtag(self, tag, attrs):
        self._start(tag, attrs, True)

    def handle_endtag(self, tag):
        if self.skip:
            if tag == self.skip[-1]:
                self.skip.pop()
            return
        if tag in _DROP_ALL or tag in _UNWRAP or tag in _VOID:
            return
        if tag == "style":
            self.in_style = False
        self.out.append(f"</{tag}>")

    def handle_data(self, data):
        if self.skip:
            return
        if self.in_style:
            data = self.folder.css(data, self.base, here="files/").replace("</", "<\\/")
        else:
            data = data.replace("<", "&lt;")
        self.out.append(data)

    def handle_entityref(self, name):
        if not self.skip:
            self.out.append(f"&{name};")

    def handle_charref(self, name):
        if not self.skip:
            self.out.append(f"&#{name};")

    def handle_decl(self, decl):
        if decl.lower().startswith("doctype"):
            self.out.append(f"<!{decl}>")

    def handle_comment(self, data):  # conditional comments held scripts: none are kept
        return

    def handle_pi(self, data):
        return

    def unknown_decl(self, data):
        return

    def page(self) -> str:
        text = "".join(self.out)
        if not self.head_done:  # no <head>: the guard goes first
            text = (
                '<meta charset="utf-8">'
                f'<meta http-equiv="Content-Security-Policy" content="{CSP}">' + text
            )
        return text


_NAME = re.compile(r"^[a-z_:][a-z0-9_:.-]*$", re.I)


def _ok_name(name: str) -> bool:
    return bool(_NAME.match(name))


def _base_of(text: str, url: str) -> str:
    m = re.search(r"<base\s[^>]*href\s*=\s*['\"]?([^'\" >]+)", text, re.I)
    if m:
        try:
            return urljoin(url, html.unescape(m.group(1)))
        except ValueError:
            return url
    return url


def render(session: Session, store, bundle: cx.Bundle) -> tuple[str, _Folder]:
    """The page and the folder of what it shows."""
    folder = _Folder(session, store, bundle)
    root_url = bundle.root.original_url
    page = folder._capture(root_url)
    root = bundle.root
    if page is None and root.status is not None and 300 <= root.status < 400:
        # A redirect to a page this archive does not hold: what it sent with it, if a page
        page = root
    if page is None:
        raise WaczError("This page is not in the archive.", 404)
    try:
        ident = read_identity(session, store, page)
    except (CorruptStore, WarcStoreError):
        raise WaczError("A saved file could not be read.", 500) from None
    if ident is None:
        raise WaczError("This page is not in the archive.", 404)
    if "html" not in (ident.content_type or page.mime or "").lower():
        raise WaczError("This capture is not a page: download the file itself.", 404)
    raw = cx._decoded(ident.body, ident.content_encoding, MAX_FILE_BYTES)
    if raw is None:
        raise WaczError("This page could not be read.", 500)
    ctype = ident.content_type or ""
    if "charset" not in ctype.lower():
        m = re.search(rb"<meta[^>]+charset\s*=\s*[\"']?([\w.:-]+)", raw[:4096], re.I)
        if m:
            ctype = f"text/html; charset={m.group(1).decode('ascii', 'replace')}"
    return rewrite(folder, cx._text(raw, ctype), page.original_url, page.timestamp), folder


def rewrite(folder: _Folder, text: str, url: str, ts: str) -> str:
    """The page ``text`` (archived at ``url``) written again, inert, pointing at the copies."""
    rw = _Rewriter(folder, _base_of(text, url), ts)
    try:
        rw.feed(text)
        rw.close()
    except Exception:  # noqa: BLE001 — a malformed page keeps what was written of it
        pass
    return rw.page()


def _readme(bundle: cx.Bundle, folder: _Folder) -> str:
    root = bundle.root
    when = f"{root.timestamp[:4]}-{root.timestamp[4:6]}-{root.timestamp[6:8]} " \
           f"{root.timestamp[8:10]}:{root.timestamp[10:12]}:{root.timestamp[12:14]} UTC"
    lines = [
        f"{root.original_url}",
        f"as captured {when}",
        "",
        "Open index.html in a web browser. The page works without a network connection:",
        "the pictures, styles and fonts it shows that were saved are in files/.",
        "Scripts, frames, forms and other interactive parts were removed, so the page",
        "looks as it did but anything that needed a script does nothing.",
    ]
    missing = list(dict.fromkeys(bundle.missing + folder.missing))
    if missing:
        lines += ["", f"Not saved, so missing ({len(missing)}):", *(f"  {u}" for u in missing[:1000])]
    if bundle.limit:
        lines += ["", f"The search for what the page shows stopped early: {bundle.limit}."]
    return "\n".join(lines) + "\n"


def folder_name(bundle: cx.Bundle) -> str:
    return cx.file_name(bundle).removesuffix(".wacz")


def build(session: Session, store, target: str, ts: str) -> tuple[Path, cx.Bundle]:
    """Build the ZIP; returns the temporary file (THE CALLER REMOVES IT) and what was found."""
    if not _one_at_a_time.acquire(blocking=False):
        raise WaczError("Another download is being prepared. Try again in a moment.", 429)
    try:
        for _attempt in (1, 2):
            before = _rules_now(session)
            path, bundle = _build_once(session, store, target, ts)
            session.rollback()
            if _rules_now(session) == before:
                return path, bundle
            path.unlink(missing_ok=True)
        raise WaczError("The download could not be prepared right now. Try again in a moment.", 503)
    finally:
        _one_at_a_time.release()
        session.rollback()


def _build_once(session: Session, store, target: str, ts: str) -> tuple[Path, cx.Bundle]:
    work = cx._work_dir()
    if shutil.disk_usage(work).free < settings.backfill_min_free_bytes + 2 * MAX_DECODED_BYTES:
        raise WaczError("There is not enough room to prepare the download right now.", 507)
    bundle = cx.collect(session, store, target, ts)
    page, folder = render(session, store, bundle)
    top = folder_name(bundle)
    final = work / f"{TEMP_PREFIX}offline-{new_ulid()}.zip"
    try:
        with zipfile.ZipFile(final, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(f"{top}/index.html", page)
            zf.writestr(f"{top}/README.txt", _readme(bundle, folder))
            for name, data in folder.files.items():
                zf.writestr(f"{top}/files/{name}", data)
        return final, bundle
    except BaseException:
        final.unlink(missing_ok=True)
        raise

