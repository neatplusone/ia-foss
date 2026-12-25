"""Exclusions: hide (never delete), record who and why, lift keeps the record."""
# ruff: noqa: E501

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from ia_foss_web import app as app_module
from ia_foss_web import exclusions, savepage
from ia_foss_web.models import Capture, Exclusion


@pytest.fixture
def client(ingested) -> TestClient:
    return TestClient(app_module.app)


@pytest.fixture(autouse=True)
def _clean(session):
    yield
    session.rollback()
    session.query(Exclusion).delete()
    session.commit()


def _a_capture(session) -> Capture:
    return session.query(Capture).filter(Capture.visibility == "public").order_by(Capture.urlkey).first()


def _cdx_count(client: TestClient, url: str) -> int:
    return len([ln for ln in client.get("/cdx/search/cdx", params={"url": url}).text.splitlines() if ln])


def test_page_exclusion_hides_and_lifting_restores_keeping_the_record(client, session) -> None:
    cap = _a_capture(session)
    before = _cdx_count(client, cap.original_url)
    assert before > 0
    total = session.query(Capture).count()
    made = client.post(
        "/internal/exclusions",
        json={"scope": "page", "address": cap.original_url, "reason": "owner asked 2026-11-17", "actor": "mod@x"},
    )
    assert made.status_code == 200
    assert _cdx_count(client, cap.original_url) == 0
    assert client.get("/web/excluded", params={"url": cap.original_url}).json() == {"excluded": True, "note": ""}
    assert session.query(Capture).count() == total  # hidden, not deleted
    # the same request again is refused; a reason is required
    again = client.post("/internal/exclusions", json={"scope": "page", "address": cap.original_url, "reason": "x"})
    assert again.status_code == 409
    assert client.post("/internal/exclusions", json={"scope": "page", "address": "a.example/x"}).status_code == 400
    lifted = client.post(f"/internal/exclusions/{made.json()['id']}/lift", json={"actor": "admin@x", "reason": "resolved"})
    assert lifted.status_code == 200 and lifted.json()["lifted"]
    assert _cdx_count(client, cap.original_url) == before
    assert client.get("/web/excluded", params={"url": cap.original_url}).json() == {"excluded": False, "note": ""}
    listed = client.get("/internal/exclusions").json()["exclusions"]
    assert [(e["reason"], e["by"], e["lifted_by"]) for e in listed] == [("owner asked 2026-11-17", "mod@x", "admin@x")]
    assert client.post("/internal/exclusions/nope/lift", json={"reason": "x"}).status_code == 404


def test_site_and_domain_scopes(session) -> None:
    exclusions.add_exclusion(session, "site", "https://Example.org/some/page", "r", "a")
    assert exclusions.is_excluded(session, "http://example.org/")
    assert exclusions.is_excluded(session, "https://www.example.org/deep/path?q=1")
    assert not exclusions.is_excluded(session, "http://sub.example.org/")
    assert not exclusions.is_excluded(session, "http://example.org.evil.test/")
    assert not exclusions.is_excluded(session, "http://examples.org/")
    out = exclusions.add_exclusion(session, "domain", "example.org", "r", "a")
    assert exclusions.is_excluded(session, "http://sub.example.org/x")
    assert not exclusions.is_excluded(session, "http://notexample.org/")
    exclusions.lift_exclusion(session, out["id"], "a", "resolved")
    assert not exclusions.is_excluded(session, "http://sub.example.org/x")
    assert exclusions.is_excluded(session, "http://example.org/")  # the earlier site rule still stands


def test_overlapping_requests_protect_independently(session) -> None:
    site = exclusions.add_exclusion(session, "site", "overlap.example", "first request", "a")
    exclusions.add_exclusion(session, "domain", "overlap.example", "second request", "b")
    with pytest.raises(exclusions.ExclusionError):
        exclusions.add_exclusion(session, "domain", "overlap.example", "again", "b")
    exclusions.lift_exclusion(session, site["id"], "a", "resolved")
    # the domain request still hides the host itself, not only its subdomains
    assert exclusions.is_excluded(session, "http://overlap.example/")
    assert exclusions.is_excluded(session, "http://a.overlap.example/")


def test_a_site_rule_covers_every_port_but_no_other_host(session) -> None:
    exclusions.add_exclusion(session, "site", "ports.example", "r", "a")
    assert exclusions.is_excluded(session, "http://ports.example:8080/secret")
    assert exclusions.is_excluded(session, "https://ports.example:8443/")
    assert not exclusions.is_excluded(session, "http://ports.example.other.test:8080/")
    assert not exclusions.is_excluded(session, "http://portsXexample:8080/")


def test_save_skips_excluded_resources_and_refuses_excluded_redirects() -> None:
    import io

    def fake(pages):
        def fetch(target, _timeout):
            return pages[target.url]

        return fetch

    def resolver(_h, _p):
        return ["93.184.216.34"]

    html = b'<html><img src="http://blocked.example/a.png"><img src="http://ok.example/b.png"></html>'
    pages = {
        "http://ok.example/": savepage.Got(200, [("content-type", "text/html")], html),
        "http://ok.example/b.png": savepage.Got(200, [("content-type", "image/png")], b"png"),
        "http://ok.example/go": savepage.Got(302, [("location", "http://blocked.example/")], b""),
    }
    blocked = lambda u: "blocked.example" in u  # noqa: E731
    out = savepage.capture("http://ok.example/", io.BytesIO(), fetch=fake(pages), resolver=resolver, excluded=blocked)
    assert (out.resources, out.failed) == (1, 1)  # the excluded image was never requested
    with pytest.raises(savepage.SaveError) as err:
        savepage.capture("http://ok.example/go", io.BytesIO(), fetch=fake(pages), resolver=resolver, excluded=blocked)
    assert err.value.status == 451


@pytest.mark.parametrize("bad", ["", "   ", "localhost", "two words.example", "x" * 2001])
def test_bad_addresses_are_refused(session, bad) -> None:
    with pytest.raises(exclusions.ExclusionError):
        exclusions.add_exclusion(session, "site", bad, "r", "a")
    with pytest.raises(exclusions.ExclusionError):
        exclusions.add_exclusion(session, "everything", "example.org", "r", "a")


def test_an_excluded_address_is_not_saved_again(session, tmp_path, monkeypatch) -> None:
    from ia_foss_web.config import settings

    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(savepage, "resolve_public", lambda u, *_a, **_k: SimpleNamespace(url=u))
    monkeypatch.setattr(savepage, "capture", lambda *_a, **_k: pytest.fail("must not fetch"))
    exclusions.add_exclusion(session, "site", "blocked.example", "r", "a")
    with pytest.raises(savepage.SaveError) as err:
        savepage.save_page(session, "https://blocked.example/page")
    assert err.value.status == 451
    assert list(tmp_path.iterdir()) == []


def test_visitors_see_only_the_sentence_written_for_them(client, session) -> None:
    exclusions.add_exclusion(
        session, "site", "noted.example", "asked by jane@corp.example on the phone", "mod@x",
        public_note="  Removed at the\n request of the site's owner. ",
    )
    exclusions.add_exclusion(session, "site", "silent.example", "internal only", "mod@x")
    noted = client.get("/web/excluded", params={"url": "http://noted.example/a/b"}).json()
    assert noted == {"excluded": True, "note": "Removed at the request of the site's owner."}
    assert "jane" not in str(noted) and "mod@x" not in str(noted)
    assert client.get("/web/excluded", params={"url": "http://silent.example/"}).json() == {
        "excluded": True, "note": "",
    }
    assert client.get("/web/excluded", params={"url": "http://other.example/"}).json() == {
        "excluded": False, "note": "",
    }
    with pytest.raises(exclusions.ExclusionError):
        exclusions.add_exclusion(session, "page", "long.example/x", "r", "a", public_note="x" * 301)


def test_lifting_needs_a_reason_and_keeps_it(session) -> None:
    out = exclusions.add_exclusion(session, "page", "lift.example/p", "r", "a", public_note="n")
    with pytest.raises(exclusions.ExclusionError):
        exclusions.lift_exclusion(session, out["id"], "b", "   ")
    assert exclusions.is_excluded(session, "http://lift.example/p")
    done = exclusions.lift_exclusion(session, out["id"], "b", "the request was withdrawn")
    assert done["lifted"] and done["lift_reason"] == "the request was withdrawn"
    assert not exclusions.is_excluded(session, "http://lift.example/p")
    assert exclusions.public_note_for(session, "http://lift.example/p") == ""


def test_part_of_a_site_can_be_hidden_and_the_rest_stays(session) -> None:
    exclusions.add_exclusion(session, "folder", "shop.example/orders/", "labels leaked", "a")
    rules = exclusions.Rules(session)
    assert rules.hidden("http://shop.example/orders/label-123.pdf")
    assert rules.hidden("https://shop.example/orders/2024/a?x=1")
    assert not rules.hidden("http://shop.example/")
    assert not rules.hidden("http://shop.example/orders-archive/x")
    assert rules.hidden("http://shop.example/orders")  # the folder's own address
    assert rules.hidden("http://shop.example/orders?customer=123")  # … also with a query string
    assert rules.hidden("http://shop.example/orders/?customer=123")
    exclusions.add_exclusion(session, "folder", "shop.example/files/label-", "r", "a")
    starts = exclusions.Rules(session)
    assert starts.hidden("http://shop.example/files/label-77.pdf")
    assert not starts.hidden("http://shop.example/files/manual.pdf")
    assert not rules.hidden("http://other.example/orders/label-123.pdf")
    # nothing new is saved there either
    assert rules.covers("http://shop.example/orders/new.pdf") and not rules.covers("http://shop.example/a")
    for bad in ("shop.example", "shop.example/", "https://shop.example"):
        with pytest.raises(exclusions.ExclusionError):
            exclusions.add_exclusion(session, "folder", bad, "r", "a")


def test_stop_saving_keeps_showing_what_is_saved(client, session) -> None:
    cap = _a_capture(session)
    before = _cdx_count(client, cap.original_url)
    assert before > 0
    made = exclusions.add_exclusion(session, "page", cap.original_url, "owner asked", "a", effect="block")
    assert made["effect"] == "block"
    rules = exclusions.Rules(session)
    assert rules.covers(cap.original_url) and rules.refuses(cap.original_url)
    assert not rules.hidden(cap.original_url)
    assert _cdx_count(client, cap.original_url) == before  # still listed and replayable
    assert client.get("/web/excluded", params={"url": cap.original_url}).json() == {"excluded": False, "note": ""}
    # the same address can additionally be hidden: a separate rule
    exclusions.add_exclusion(session, "page", cap.original_url, "now hide too", "a")
    assert _cdx_count(client, cap.original_url) == 0


def test_an_allow_list_limits_saving_and_hides_nothing(client, session) -> None:
    cap = _a_capture(session)
    before = _cdx_count(client, cap.original_url)
    rules = exclusions.Rules(session)
    assert rules.allowed("http://anything.example/") and not rules.has_allow_list
    exclusions.add_exclusion(session, "domain", "wanted.example", "our subject", "a", effect="allow")
    exclusions.add_exclusion(session, "folder", "big.example/docs/", "only the docs", "a", effect="allow")
    exclusions.add_exclusion(session, "page", "wanted.example/private", "not this one", "a", effect="block")
    rules = exclusions.Rules(session)
    assert rules.has_allow_list
    assert not rules.refuses("https://www.wanted.example/page")
    assert not rules.refuses("http://big.example/docs/a.html")
    assert rules.refuses("http://big.example/other")
    assert rules.refuses("http://elsewhere.example/")
    assert rules.refuses("http://wanted.example/private")  # a block rule wins over the list
    assert _cdx_count(client, cap.original_url) == before  # an allow list never hides
    with pytest.raises(exclusions.ExclusionError):
        exclusions.add_exclusion(session, "site", "x.example", "r", "a", effect="everything")


def test_a_save_is_refused_off_the_allow_list_and_for_a_stopped_address(session, tmp_path, monkeypatch) -> None:
    from ia_foss_web.config import settings

    monkeypatch.setattr(settings, "warc_store_dir", str(tmp_path))
    monkeypatch.setattr(savepage, "resolve_public", lambda u, *_a, **_k: SimpleNamespace(url=u))
    monkeypatch.setattr(savepage, "capture", lambda *_a, **_k: pytest.fail("must not fetch"))
    exclusions.add_exclusion(session, "site", "listed.example", "r", "a", effect="allow")
    exclusions.add_exclusion(session, "folder", "listed.example/no/", "r", "a", effect="block")
    with pytest.raises(savepage.SaveError) as off:
        savepage.save_page(session, "http://unlisted.example/")
    assert off.value.status == 403 and "list" in str(off.value)
    with pytest.raises(savepage.SaveError) as stopped:
        savepage.save_page(session, "http://listed.example/no/page")
    assert stopped.value.status == 451 and "not being saved" in str(stopped.value)


def test_staff_see_every_site_held_with_its_state(client, session) -> None:
    cap = _a_capture(session)
    host = cap.original_url.split("//", 1)[-1].split("/", 1)[0]
    all_sites = client.get("/internal/sites").json()
    row = next(s for s in all_sites["sites"] if s["site"] == host)
    assert row["captures"] >= 1 and row["addresses"] >= 1 and len(row["first"]) == 14
    assert row["hidden"] is False and all_sites["allow_list"] is False
    exclusions.add_exclusion(session, "site", host, "r", "a")
    again = client.get("/internal/sites", params={"q": host.split(".")[0]}).json()
    row = next(s for s in again["sites"] if s["site"] == host)
    assert row["hidden"] is True and row["saving_stopped"] is True  # hidden sites stay in the staff view
    assert client.get("/internal/sites", params={"q": "zz-no-such-site"}).json()["sites"] == []
    # the whole name as people write it, and paging done by the database
    assert any(s["site"] == host for s in client.get("/internal/sites", params={"q": host}).json()["sites"])
    everything = client.get("/internal/sites").json()
    one = client.get("/internal/sites", params={"limit": 1}).json()
    assert len(one["sites"]) == 1 and one["total"] == everything["total"]
    assert client.get("/internal/sites", params={"limit": 1, "offset": everything["total"]}).json()["sites"] == []
    assert client.get("/internal/sites", params={"q": "100%_"}).json()["sites"] == []
    # the other orders, and how many captures there are in all
    assert everything["captures"] >= sum(s["captures"] for s in everything["sites"]) >= 1
    names = [s["site"] for s in client.get("/internal/sites", params={"sort": "name", "limit": 200}).json()["sites"]]
    assert len(names) == min(everything["total"], 200)
    lasts = [s["last"] for s in client.get("/internal/sites", params={"sort": "recent", "limit": 200}).json()["sites"]]
    assert lasts == sorted(lasts, reverse=True)
    firsts = [s["first"] for s in client.get("/internal/sites", params={"sort": "oldest", "limit": 200}).json()["sites"]]
    assert firsts == sorted(firsts)
    assert client.get("/internal/sites", params={"sort": "no-such-order"}).json()["total"] == everything["total"]


def test_staff_can_list_only_the_sites_that_came_one_way(client, session) -> None:
    everything = client.get("/internal/sites", params={"limit": 200}).json()
    per_origin = {}
    for origin in exclusions.SITE_ORIGINS:
        got = client.get("/internal/sites", params={"origin": origin, "limit": 200}).json()
        per_origin[origin] = got
        for s in got["sites"]:
            # only such captures are counted, and every listed site has some
            assert s["captures"] == s["from"][origin] >= 1
            assert all(v == 0 for k, v in s["from"].items() if k != origin)
    held = {s["site"]: s for s in everything["sites"]}
    for s in held.values():
        assert sum(s["from"].values()) == s["captures"]  # every source is one of the three
        for origin, got in per_origin.items():
            assert (s["from"][origin] > 0) == any(o["site"] == s["site"] for o in got["sites"])
    assert sum(g["captures"] for g in per_origin.values()) == everything["captures"]
    # an unknown one is no filter
    assert client.get("/internal/sites", params={"origin": "nope"}).json()["total"] == everything["total"]


def test_a_rule_with_an_underscore_is_literal_in_listings_too(client, session) -> None:
    """"_" is a wildcard to the database; a rule for /a_b/ must not hide /aXb/."""
    cap = _a_capture(session)
    before = _cdx_count(client, cap.original_url)
    host = cap.original_url.split("//", 1)[-1].split("/", 1)[0]
    # same length as the real host with one letter swapped for "_": matches only as a wildcard
    wild = host[:-1] + "_"
    exclusions.add_exclusion(session, "site", wild, "r", "a")
    assert _cdx_count(client, cap.original_url) == before


def test_a_listed_page_cannot_redirect_the_save_off_the_list() -> None:
    import io

    def fetch(target, _timeout):
        return savepage.Got(302, [("Location", "http://outside.example/secret")], b"")

    allowed = lambda u: "listed.example" in u  # noqa: E731
    with pytest.raises(savepage.SaveError) as err:
        savepage.capture(
            "http://listed.example/go", io.BytesIO(), fetch=fetch,
            resolver=lambda host, port: ["93.184.216.34"], page_allowed=allowed,
        )
    assert err.value.status == 403
