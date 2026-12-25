"""A page as a folder that opens from disk, made inert (offline_copy.py)."""
# ruff: noqa: E501
from __future__ import annotations

import io
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import ia_foss_web.app as app_module
from ia_foss_web import capture_export, offline_copy
from ia_foss_web.app import app
from ia_foss_web.config import settings

FIXTURE_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "synth"
T1 = "20260102030405"
SITE = "https://example-archive.test"
PAGE = "https://site.test/dir/page.html"

db = pytest.mark.skipif(
    not settings.database_url.rstrip("/").endswith("_test"),
    reason="no *_test database configured (set IA_FOSS_WEB_DATABASE_URL)",
)


def _folder(bodies: dict[str, tuple[bytes, str]]) -> offline_copy._Folder:
    bundle = SimpleNamespace(found={}, led_to={}, missing=[], limit="", root=None)
    folder = offline_copy._Folder(None, None, bundle)
    folder._body = lambda url: bodies.get(url)
    return folder


def _render(markup: str, bodies: dict[str, tuple[bytes, str]], monkeypatch=None) -> tuple[str, offline_copy._Folder]:
    folder = _folder(bodies)
    return offline_copy.rewrite(folder, markup, PAGE, T1), folder


def test_nothing_on_the_page_can_run(monkeypatch) -> None:
    monkeypatch.setattr(settings, "app_base_url", None)
    out, _ = _render(
        """<html><head><script>alert(1)</script><meta http-equiv="refresh" content="0;url=https://evil.test">
        <base href="https://elsewhere.test/"></head>
        <body onload="x()"><a href="javascript:alert(1)">j</a><a href="other.html" onclick="y()">o</a>
        <iframe src="https://evil.test/"></iframe><object data="x.swf"><embed src="x.swf"></object>
        <form action="https://evil.test/post"><input name="q"><button formaction="https://evil.test">b</button></form>
        <svg><a xlink:href="javascript:alert(1)"><text>t</text></a><set attributeName="href" to="javascript:alert(1)"/></svg>
        <!--[if IE]><script>bad()</script><![endif]--><noscript><p>shown</p></noscript>
        <img src="data:text/html,<script>alert(1)</script>"><div style="width:expression(go())">d</div>
        <script src="https://site.test/a.js"></script><p>&lt;b&gt; &amp; text</p></body></html>""",
        {},
    )
    low = out.lower()
    for bad in ("<script", "alert", "onload", "onclick", "javascript:", "<iframe", "<object", "<embed",
                "action=", "formaction", "refresh", "evil.test", "<set", "expression(", "<base", "[if ie]"):
        assert bad not in low, bad
    assert "<p>shown</p>" in out and '<input name="q">' in out
    assert "&lt;b&gt; &amp; text" in out
    assert "Content-Security-Policy" in out and "script-src 'none'" in out
    # links go where they went, resolved against the page's <base>, and open nothing of ours
    assert 'href="https://elsewhere.test/other.html"' in out and 'rel="noopener noreferrer"' in out


def test_links_go_to_the_archived_copy_when_the_archive_has_an_address(monkeypatch) -> None:
    monkeypatch.setattr(settings, "app_base_url", "https://archive.test/")
    out, _ = _render('<a href="/other">o</a><a href="#top">t</a>', {})
    assert f'href="https://archive.test/web/{T1}/https://site.test/other"' in out
    assert 'href="#top"' in out


def test_what_the_page_shows_points_at_the_copies() -> None:
    css = b"@import 'more.css'; body{background:url(bg.png)} @font-face{src:url(/f/font.woff2)} .x{background:url(https://gone.test/x.png)}"
    bodies = {
        "https://site.test/dir/s.css": (css, "text/css"),
        "https://site.test/dir/more.css": (b"h1{background:url('/i/h.gif')}", "text/css"),
        "https://site.test/dir/bg.png": (b"PNG", "image/png"),
        "https://site.test/i/h.gif": (b"GIF", "image/gif"),
        "https://site.test/f/font.woff2": (b"FONT", "font/woff2"),
        "https://site.test/dir/logo.png": (b"LOGO", "image/png"),
        "https://site.test/dir/2x.png": (b"2X", "image/png"),
        "https://site.test/dir/page2.html": (b"<p>page</p>", "text/html"),
        "https://site.test/dir/icon.svg": (b"<svg onload='x()'/>", "image/svg+xml"),
    }
    out, folder = _render(
        """<head><link rel="stylesheet" href="s.css"><link rel="preload" href="s.css"><link rel="icon" href="icon.svg"></head>
        <img src="logo.png" srcset="logo.png 1x, 2x.png 2x, gone.png 3x"><img src="https://gone.test/a.png" alt="gone">
        <img src="page2.html"><p style="background:url(bg.png)">p</p><style>div{background:url("logo.png")}</style>""",
        bodies,
    )
    names = folder.files
    by_body = {data: name for name, data in names.items()}
    logo, two = by_body[b"LOGO"], by_body[b"2X"]
    assert f'src="files/{logo}"' in out and f'srcset="files/{logo} 1x, files/{two} 2x"' in out
    assert '<img alt="gone">' in out  # not saved: no address to reach out to
    assert "page2" not in out and "icon.svg" not in out  # a page, and an svg that runs code
    assert "preload" not in out
    assert f'url(&quot;files/{by_body[b"PNG"]}&quot;)' in out  # in a style attribute
    (sheet,) = [n for n, d in names.items() if d.startswith(b"@import")]
    text = names[sheet].decode()
    assert f'url("{by_body[b"PNG"]}")' in text  # neighbours in files/
    assert "url(\"data:font/woff2;base64,Rk9OVA==\")" in text  # the font goes inside
    assert "gone.test" not in text and "background:none" in text
    more = [n for n, d in names.items() if d.startswith(b"h1")][0]
    assert f'@import "{more}"' in text and by_body[b"GIF"] in names[more].decode()
    assert "https://gone.test/a.png" in folder.missing
    for name in names:
        assert "/" not in name and "\\" not in name and not name.startswith(".")


def test_a_stylesheet_that_imports_itself_ends() -> None:
    bodies = {"https://site.test/dir/a.css": (b"@import 'a.css'; p{color:red}", "text/css")}
    out, folder = _render('<link rel="stylesheet" href="a.css">', bodies)
    assert len(folder.files) == 1


@pytest.fixture
def client(monkeypatch, tmp_path) -> TestClient:
    monkeypatch.setattr(settings, "warc_store_dir", str(FIXTURE_DIR))
    monkeypatch.setattr(app_module, "_warc_store", None)
    monkeypatch.setattr(capture_export, "_work_dir", lambda: tmp_path)
    return TestClient(app)


@db
def test_the_download(ingested, client) -> None:
    resp = client.get(f"/web/{T1}zip_/example-archive.test/")
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"] == "application/zip"
    top = f"example-archive.test-{T1}"
    assert resp.headers["content-disposition"] == f'attachment; filename="{top}.zip"'
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        names = sorted(zf.namelist())
        assert names == sorted([f"{top}/index.html", f"{top}/README.txt", f"{top}/files/001-style.css", f"{top}/files/002-image.png"])
        page = zf.read(f"{top}/index.html").decode()
        files = [n for n in names if "/files/" in n]
        assert len(files) == 2  # the stylesheet and the picture, not the linked page
        for f in files:
            assert f.split("/", 1)[1] in page
        assert "Synthetic Archive" in page
        assert f"{SITE}/" in zf.read(f"{top}/README.txt").decode()


@db
def test_a_file_that_is_not_a_page_has_no_offline_copy(ingested, client) -> None:
    assert client.get(f"/web/{T1}zip_/example-archive.test/image.png").status_code == 404
