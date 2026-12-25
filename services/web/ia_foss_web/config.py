"""Runtime configuration for the WEB engine.

Loaded from environment (prefix ``IA_FOSS_WEB_``) or a local ``.env`` file.
No business logic here — this is scaffolding plus the public-mode origin
invariant enforced at import (``validate_public_origins``).
"""

from __future__ import annotations

from urllib.parse import urlsplit

from publicsuffix2 import PublicSuffixList
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

# Bundled, offline Public Suffix List snapshot (publicsuffix2 ships the PSL as a
# package data file — no network fetch at boot). Instantiated once; used to
# compute each origin's registrable domain (eTLD+1) for the distinctness check.
_PSL = PublicSuffixList()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="IA_FOSS_WEB_",
        env_file=".env",
        extra="ignore",
        populate_by_name=True,  # allow setting `ia_mode` by field name as well as the IA_MODE alias
    )

    # Postgres DSN for the WEB engine's own role. The engine owns only the
    # `web` schema and must authorize requests without the ITEMS DB (CONTRACT §0).
    database_url: str = "postgresql+psycopg://web:web@localhost:5432/ia_foss"
    # Connections this engine may hold at once: replay asks for the index and the bytes of every
    # picture, stylesheet and script of a page together, while imports and saves keep theirs.
    db_pool_size: int = 10
    db_max_overflow: int = 20

    # Postgres schema this engine owns. Kept configurable for test isolation,
    # but the contract fixes it to `web`.
    db_schema: str = "web"

    service_name: str = "ia-foss-web"

    # Root directory of the local-FS WarcStore: storage_object.storage_key resolves to a
    # file under here (ranged reads for raw `id_` replay). None → raw replay unavailable
    # (503). An S3 adapter is a future drop-in behind the same interface.
    warc_store_dir: str | None = None
    # Where finished WARC files live: "local" = warc_store_dir itself; "s3" = the bucket below
    # (warc_store_dir is then only the place a capture is written before it is copied there).
    # The S3_* names are the same ones the ITEMS API reads, so one bucket can serve both.
    warc_backend: str = Field(
        default="local", validation_alias=AliasChoices("IA_WARC_BACKEND", "IA_FOSS_WEB_WARC_BACKEND")
    )
    warc_s3_prefix: str = "warc/"
    s3_endpoint: str | None = Field(
        default=None, validation_alias=AliasChoices("S3_ENDPOINT", "IA_FOSS_WEB_S3_ENDPOINT")
    )
    s3_region: str | None = Field(
        default=None, validation_alias=AliasChoices("S3_REGION", "IA_FOSS_WEB_S3_REGION")
    )
    s3_bucket: str | None = Field(
        default=None, validation_alias=AliasChoices("S3_BUCKET", "IA_FOSS_WEB_S3_BUCKET")
    )
    s3_access_key_id: str | None = Field(
        default=None, validation_alias=AliasChoices("S3_ACCESS_KEY_ID", "IA_FOSS_WEB_S3_ACCESS_KEY_ID")
    )
    s3_secret_access_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("S3_SECRET_ACCESS_KEY", "IA_FOSS_WEB_S3_SECRET_ACCESS_KEY"),
    )
    s3_force_path_style: bool = Field(
        default=True, validation_alias=AliasChoices("S3_FORCE_PATH_STYLE", "IA_FOSS_WEB_S3_FORCE_PATH_STYLE")
    )
    # Limits on ONE import from web.archive.org started from the web app (backfill_jobs.py), so a
    # single request cannot fill the WARC volume. Env: IA_FOSS_WEB_BACKFILL_MAX_CAPTURES / _MAX_BYTES
    # / _MIN_FREE_BYTES.
    backfill_max_captures: int = 50_000
    backfill_max_bytes: int = 5 * 1024**3
    backfill_min_free_bytes: int = 2 * 1024**3

    # Save Page Now jobs (savejobs.py). Pages a page links to ("Save outlinks"): how many of them
    # one save may add (0 = the option is not offered), how long one such save may keep going, and
    # the pause between two pages fetched from the same site.
    save_outlinks_max: int = 100
    save_outlinks_seconds: int = 1800
    save_outlinks_delay: float = 2.0
    # The packaged copy of a save (WACZ): the largest that is built, and for how many days after
    # the save finished it can still be downloaded.
    # WARC files sent over from items (sources.py, CONTRACT §11.1): the shared secret the items
    # service sends with them (unset = no check, for a development copy only), the largest file
    # taken, and how long shown pages stay up without the items service confirming them.
    internal_token: str | None = Field(
        default=None, validation_alias=AliasChoices("IA_FOSS_INTERNAL_TOKEN", "IA_FOSS_WEB_INTERNAL_TOKEN")
    )
    upload_max_bytes: int = 100 * 1024**3
    # What an uploaded file may unpack to (gzip, and the WARC files in a WACZ): at most this many
    # times its own size (never less than 1 GiB) and never more than the cap; and how many records
    # it may hold. A file past either is refused instead of keeping the worker busy for days.
    upload_max_expansion: int = 100
    upload_max_expanded_bytes: int = 1024**4
    upload_max_records: int = 10_000_000
    source_lease_seconds: int = 600
    save_wacz_max_bytes: int = 1024**3
    save_wacz_days: int = 7
    # Saves per account and 24 hours that may ask for an email when they finish.
    save_mail_daily: int = 50
    # The optional screenshot service (shotgate.py + services/shot): where the engine reaches its
    # gate, and the secret the two share. Both unset = no screenshots, and the option is hidden.
    shot_url: str | None = Field(
        default=None, validation_alias=AliasChoices("IA_SHOT_URL", "IA_FOSS_WEB_SHOT_URL")
    )
    shot_token: str | None = Field(
        default=None, validation_alias=AliasChoices("IA_SHOT_TOKEN", "IA_FOSS_WEB_SHOT_TOKEN")
    )
    # Address ranges (comma-separated CIDR) this engine answers nothing to. The screenshot gate's
    # network goes here: the engine calls the gate, never the other way round.
    deny_clients: str | None = None

    # The THREE distinct replay origins (CONTRACT §5 / docs/contract/replay-security.md §1,§4).
    # Read from the SAME env the Caddy edge and the ITEMS/TS core use — IA_BASE_URL (app),
    # IA_REPLAY_BASE_URL (replay), IA_DOWNLOAD_BASE_URL (download) — and ALSO accept the
    # engine's own IA_FOSS_WEB_* prefixed names. Only consulted/required in public mode
    # (validate_public_origins); self-host leaves them unset and runs single-origin.
    app_base_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IA_BASE_URL", "IA_FOSS_WEB_APP_BASE_URL"),
    )
    replay_base_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IA_REPLAY_BASE_URL", "IA_FOSS_WEB_REPLAY_BASE_URL"),
    )
    download_base_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IA_DOWNLOAD_BASE_URL", "IA_FOSS_WEB_DOWNLOAD_BASE_URL"),
    )

    # Public (hardened multi-tenant) mode. Raw `id_` replay and rewritten replay require three
    # distinct-site origins (APP/REPLAY/DOWNLOAD) over HTTPS per CONTRACT §5 / replay-security.md
    # §1,§4. Two switches request it: the WEB-service flag AND the deployment-wide `IA_MODE=public`
    # (.env.example / packages/core) — either one counts, and a false service flag cannot override a
    # global `IA_MODE=public`.
    public_mode: bool = False
    ia_mode: str | None = Field(default=None, validation_alias="IA_MODE")

    # `site` (default) = three distinct registrable domains. `subdomain` = the archive.org layout
    # (archive.example + web.archive.example): three distinct HOSTS that may share a registrable
    # domain — an explicit operator opt-in, mirrored in packages/core `originIsolation`. Any other
    # value is refused at boot (fail closed).
    origin_isolation: str = Field(default="site", validation_alias="IA_ORIGIN_ISOLATION")

    # Whether visitors may download a capture as the original file ("export"). The people running
    # the archive can switch it off entirely (IA_CAPTURE_EXPORT=off); framed replay is unaffected.
    capture_export: bool = Field(default=True, validation_alias="IA_CAPTURE_EXPORT")

    # Public mode: raw downloads one visitor may ask for per minute (0 = no limit).
    capture_export_per_minute: int = Field(default=60, validation_alias="IA_CAPTURE_EXPORT_PER_MINUTE")

    def download_host(self) -> str | None:
        """``host[:port]`` of the download address, lower-case, or None when it is not set."""
        from urllib.parse import urlsplit

        netloc = urlsplit(self.download_base_url or "").netloc.lower()
        return netloc or None

    def public_requested(self) -> bool:
        """True if EITHER switch asks for public mode (fail-closed: OR, never AND)."""
        return bool(self.public_mode) or (self.ia_mode or "").strip().lower() == "public"


settings = Settings()


def _registrable_domain(host: str) -> str:
    """Return the registrable domain (eTLD+1) of ``host`` via the bundled PSL.

    ``get_sld`` (non-strict) returns the eTLD+1 for a known public suffix
    (``app.example.org`` → ``example.org``; ``foo.github.io`` → ``foo.github.io``
    because ``github.io`` is itself a public suffix). For a host whose TLD is not
    in the PSL it falls back to the final label, which is conservative: distinct
    subdomains of an unknown TLD collapse to the same value and so FAIL the
    distinctness check (fail-safe, never fail-open).
    """
    return _PSL.get_sld(host) or host


def validate_public_origins(s: Settings = settings) -> None:
    """Enforce the three-distinct-origin invariant in public mode (fail closed).

    Self-host (``public_requested()`` false) imposes no origin requirement — single
    origin is allowed, with the loud runtime warning emitted in ``app.py``.

    In public mode ALL of the following must hold, or this raises ``RuntimeError`` at
    import so uvicorn refuses to boot (CONTRACT §5, docs/contract/replay-security.md §1,§4):

      * all three origins (IA_BASE_URL / IA_REPLAY_BASE_URL / IA_DOWNLOAD_BASE_URL) are set,
      * each is an absolute ``https://`` URL (plaintext http is rejected: ``Secure`` cookies
        and ``wss:`` depend on HTTPS — replay-security §4), and
      * the three resolve to THREE DISTINCT registrable domains (eTLD+1) computed with a real
        Public Suffix List. Sibling subdomains of one registrable domain, or multiple ports of
        one host, share an eTLD+1 and are REJECTED (a ``Domain=`` cookie would leak across the
        app and the untrusted archived content — a frame is not isolation).
    """
    if not s.public_requested():
        return

    origins = [
        ("app", "IA_BASE_URL", s.app_base_url),
        ("replay", "IA_REPLAY_BASE_URL", s.replay_base_url),
        ("download", "IA_DOWNLOAD_BASE_URL", s.download_base_url),
    ]

    missing = [env for _, env, url in origins if not (url and url.strip())]
    if missing:
        raise RuntimeError(
            "public mode requires three distinct HTTPS replay origins, but these are unset: "
            + ", ".join(missing)
            + ". Set IA_BASE_URL (app), IA_REPLAY_BASE_URL (replay) and IA_DOWNLOAD_BASE_URL "
            "(download) to three distinct registrable domains served over HTTPS "
            "(CONTRACT §5 / replay-security §1,§4)."
        )

    parsed: list[tuple[str, str, str, str, str]] = []  # (label, env, url, scheme, host)
    for label, env, url in origins:
        url = url.strip()
        split = urlsplit(url)
        host = split.hostname
        if not split.scheme or not host:
            raise RuntimeError(
                f"public mode: {env} (the {label} origin) is not a valid absolute URL: {url!r}. "
                "Expected e.g. https://app.example.org."
            )
        parsed.append((label, env, url, split.scheme.lower(), host))

    # Rule 1 — HTTPS only.
    non_https = [(label, env, url) for label, env, url, scheme, _ in parsed if scheme != "https"]
    if non_https:
        details = "; ".join(f"{env} ({label})={url}" for label, env, url in non_https)
        raise RuntimeError(
            "public mode requires all three origins to use https:// — plaintext http is refused "
            f"(Secure cookies and wss: depend on HTTPS, replay-security §4). Offending: {details}."
        )

    isolation = (s.origin_isolation or "site").strip().lower()
    if isolation not in ("site", "subdomain"):
        raise RuntimeError(
            f"IA_ORIGIN_ISOLATION must be 'site' or 'subdomain', not {s.origin_isolation!r}."
        )
    if isolation == "subdomain":
        # Operator opt-in (archive.org layout): distinct HOSTS suffice. Ports are ignored on purpose
        # — cookies are not port-scoped, so two ports of one host are the same host.
        hosts = [(label, env, url, host.lower().rstrip(".")) for label, env, url, _, host in parsed]
        for i in range(1, len(hosts)):
            li, ei, ui, hi = hosts[i]
            for lj, ej, uj, hj in hosts[:i]:
                if hi == hj:
                    raise RuntimeError(
                        "IA_ORIGIN_ISOLATION=subdomain still requires three DIFFERENT hostnames, "
                        f"but the {li} origin ({ei}={ui}) and the {lj} origin ({ej}={uj}) are the "
                        f"same host '{hi}' — archived content would run with the app's own cookies."
                    )
        return

    # Rule 2 — three DISTINCT registrable domains (eTLD+1, real PSL).
    domains = [
        (label, env, url, _registrable_domain(host)) for label, env, url, _, host in parsed
    ]
    for i in range(1, len(domains)):
        li, ei, ui, di = domains[i]
        for lj, ej, uj, dj in domains[:i]:
            if di == dj:
                raise RuntimeError(
                    "public mode requires three DISTINCT registrable domains (eTLD+1), but the "
                    f"{li} origin ({ei}={ui}) and the {lj} origin ({ej}={uj}) share the "
                    f"registrable domain '{di}'. Give app, replay and download three different "
                    "registrable domains — not sibling subdomains or ports of one host "
                    "(a Domain= cookie would leak; a frame is not isolation, CONTRACT §5)."
                )
