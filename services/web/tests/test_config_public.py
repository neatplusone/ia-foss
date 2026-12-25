"""Public-mode origin enforcement (``config.validate_public_origins``).

Pure, DB-free unit tests: in public mode the WEB engine must BOOT with three
distinct HTTPS registrable-domain origins and FAIL CLOSED (RuntimeError at import)
on any violation — non-HTTPS, missing origins, or any two origins sharing a
registrable domain (sibling subdomains or ports of one host). Self-host mode keeps
its single-origin behaviour with no hard check. See CONTRACT §5 /
docs/contract/replay-security.md §1,§4.

Every Settings is built with explicit kwargs (the init source wins over ambient
env/.env in pydantic-settings), so the matrix is deterministic regardless of the
container's environment.
"""

from __future__ import annotations

import pytest

from ia_foss_web.config import Settings, validate_public_origins


def _public(
    app: str | None = "https://archive.example.org",
    replay: str | None = "https://replay.example.net",
    download: str | None = "https://dl.example.com",
    *,
    via_ia_mode: bool = False,
) -> Settings:
    """A Settings that requests public mode via one of the two switches."""
    return Settings(
        public_mode=not via_ia_mode,
        ia_mode="public" if via_ia_mode else None,
        app_base_url=app,
        replay_base_url=replay,
        download_base_url=download,
    )


# --- public mode: valid config BOOTS -----------------------------------------


def test_three_distinct_https_domains_boots() -> None:
    # The three distinct-origin shared vector (parity with packages/core config.test.ts).
    validate_public_origins(_public())  # must not raise


def test_public_requested_via_ia_mode_also_enforced() -> None:
    # IA_MODE=public alone (service flag false) still triggers enforcement and boots clean.
    validate_public_origins(_public(via_ia_mode=True))
    with pytest.raises(RuntimeError):
        validate_public_origins(
            _public(replay="https://replay.example.org", via_ia_mode=True)
        )


def test_real_psl_accepts_multi_label_tld_siblings() -> None:
    # a.example.co.uk / b.other.co.uk / c.third.com → registrable domains
    # example.co.uk / other.co.uk / third.com — all distinct under a REAL PSL.
    # (A naive last-two-labels heuristic would wrongly collapse the first two to co.uk.)
    validate_public_origins(
        _public(
            app="https://a.example.co.uk",
            replay="https://b.other.co.uk",
            download="https://c.third.com",
        )
    )


# --- public mode: violations FAIL CLOSED -------------------------------------


def test_same_registrable_domain_subdomains_raise() -> None:
    with pytest.raises(RuntimeError, match=r"registrable domain 'example\.org'"):
        validate_public_origins(
            _public(
                app="https://archive.example.org",
                replay="https://replay.example.org",
                download="https://dl.example.com",
            )
        )


def test_download_sharing_app_site_raises() -> None:
    # Shared vector: download shares the app's registrable domain.
    with pytest.raises(RuntimeError, match="registrable domain"):
        validate_public_origins(
            _public(
                app="https://archive.example.org",
                replay="https://replay.example.net",
                download="https://dl.example.org",
            )
        )


def test_ports_of_one_host_raise() -> None:
    # Three ports of ONE host → one registrable domain → rejected.
    with pytest.raises(RuntimeError, match="registrable domain"):
        validate_public_origins(
            _public(
                app="https://example.org:8001",
                replay="https://example.org:8002",
                download="https://example.org:8003",
            )
        )


def test_http_origin_in_public_mode_raises() -> None:
    with pytest.raises(RuntimeError, match="https"):
        validate_public_origins(
            _public(
                app="http://archive.example.org",
                replay="https://replay.example.net",
                download="https://dl.example.com",
            )
        )


def test_missing_origin_in_public_mode_raises() -> None:
    with pytest.raises(RuntimeError, match="unset"):
        validate_public_origins(_public(replay=None))


def test_malformed_origin_in_public_mode_raises() -> None:
    with pytest.raises(RuntimeError, match="not a valid absolute URL"):
        validate_public_origins(_public(app="not-a-url"))


# --- self-host mode: NO hard origin check ------------------------------------


def _selfhost(**kw: str | None) -> Settings:
    return Settings(public_mode=False, ia_mode=None, **kw)


def test_self_host_with_no_origins_boots() -> None:
    validate_public_origins(_selfhost())  # single origin / unset → fine


def test_self_host_ignores_same_site_and_http_origins() -> None:
    # Even a wildly unsafe origin set is accepted in self-host — the check is public-only.
    validate_public_origins(
        _selfhost(
            app_base_url="http://localhost:3000",
            replay_base_url="http://localhost:3000",
            download_base_url="http://localhost:3000",
        )
    )


# --- env alias wiring (reads the same names as Caddy / TS core) ---------------


def test_reads_ia_base_url_aliases_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("IA_MODE", "public")
    monkeypatch.setenv("IA_BASE_URL", "https://archive.example.org")
    monkeypatch.setenv("IA_REPLAY_BASE_URL", "https://replay.example.net")
    monkeypatch.setenv("IA_DOWNLOAD_BASE_URL", "https://dl.example.com")
    monkeypatch.delenv("IA_FOSS_WEB_PUBLIC_MODE", raising=False)
    s = Settings(_env_file=None)
    assert s.public_requested()
    assert s.app_base_url == "https://archive.example.org"
    assert s.replay_base_url == "https://replay.example.net"
    assert s.download_base_url == "https://dl.example.com"
    validate_public_origins(s)  # must not raise


# --- IA_ORIGIN_ISOLATION=subdomain (archive.org layout, operator opt-in) -------


def _sub(app: str, replay: str, download: str, isolation: str = "subdomain") -> Settings:
    return Settings(
        public_mode=True,
        app_base_url=app,
        replay_base_url=replay,
        download_base_url=download,
        origin_isolation=isolation,
    )


_LAYOUT = ("https://archive.example", "https://web.archive.example", "https://dl.archive.example")


def test_subdomain_layout_needs_the_opt_in() -> None:
    with pytest.raises(RuntimeError):
        validate_public_origins(_sub(*_LAYOUT, isolation="site"))
    validate_public_origins(_sub(*_LAYOUT))  # opted in → boots


def test_subdomain_layout_still_refuses_one_host() -> None:
    for replay, download in [
        ("https://archive.example", "https://dl.archive.example"),
        ("https://web.archive.example", "https://ARCHIVE.example:8443"),
        ("https://web.archive.example", "https://web.archive.example."),
    ]:
        with pytest.raises(RuntimeError, match="same host"):
            validate_public_origins(_sub("https://archive.example", replay, download))


def test_subdomain_layout_still_requires_https() -> None:
    with pytest.raises(RuntimeError, match="https"):
        validate_public_origins(_sub("https://archive.example", "http://web.archive.example", _LAYOUT[2]))


def test_unknown_isolation_value_fails_closed() -> None:
    with pytest.raises(RuntimeError, match="IA_ORIGIN_ISOLATION"):
        validate_public_origins(_sub(*_LAYOUT, isolation="none"))
