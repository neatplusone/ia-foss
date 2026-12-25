"""Rules about addresses, set by the people running the archive.

Three kinds (``effect``), each recorded with who, why and when, and lifted rather than deleted:

* ``hide``  — stop showing what is saved for the address AND save nothing new (an "exclusion").
* ``block`` — save nothing new, but keep showing what is already saved.
* ``allow`` — the allow list: as soon as one such rule exists, only addresses on the list can be
  saved or imported. It never hides anything and never overrides a ``hide`` or ``block`` rule.

An exclusion HIDES captures; it never deletes them. The captures and their files stay stored, the
rule records who asked for what and why, and lifting a rule keeps that record too (``lifted_at``).
While a rule is active the address is absent from every listing, search and replay, and nothing new
is saved or imported for it.

Three scopes, chosen by the person handling the request:

* ``page``   — one address (``surt_exact``)
* ``site``   — one host and everything under it (``surt_prefix`` of ``host)/``)
* ``domain`` — a host and all of its subdomains (two ``surt_prefix`` rules created together)
* ``folder`` — one part of a site: every address that starts with the one given
  (``example.com/orders/`` covers ``example.com/orders/label-123.pdf``; the rest of the site stays)
"""

from __future__ import annotations

import datetime as _dt

from sqlalchemy.orm import Session

from .cdx import _host_of, _host_surt, _surt_target
from .ids import new_ulid
from .models import Exclusion

SCOPES = ("page", "folder", "site", "domain")
EFFECTS = ("hide", "block", "allow")
MAX_REASON = 2000
MAX_PUBLIC_NOTE = 300


class ExclusionError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _stamp(t: _dt.datetime | None) -> str | None:
    return t.astimezone(_dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def _rules_for(scope: str, raw: str) -> tuple[str, list[tuple[str, str]]]:
    """(the address as it will be shown, [(type, target), ...])."""
    address = (raw or "").strip()
    if not address or len(address) > 2000 or any(c.isspace() for c in address):
        raise ExclusionError("Enter a web address, e.g. example.com/page")
    host = _host_of(address)
    if "." not in host:
        raise ExclusionError("Enter a web address, e.g. example.com/page")
    if scope == "page":
        return address, [("surt_exact", _surt_target(address if "//" in address else "http://" + address))]
    if scope == "folder":
        full = address if "//" in address else "http://" + address
        path = full.split("//", 1)[1].partition("/")[2].split("?")[0].split("#")[0]
        if not path.strip("/"):
            raise ExclusionError(
                "Give the part of the site to cover, e.g. example.com/orders/ — "
                "for a whole site choose \"A whole site\"."
            )
        # Cut at the path: a query string or fragment is not part of "everything under here".
        bare = full.split("?")[0].split("#")[0]
        key = _surt_target(bare)
        if not bare.endswith("/"):
            # "example.com/orders/label-" — every address that starts like this
            return address, [("surt_prefix", key)]
        # A folder: the folder's own address and everything inside it, and nothing that merely
        # begins with the same letters ("/orders/" must not cover "/orders-archive/"). The key
        # form drops a trailing slash, so it is put back for the "inside it" part.
        # The folder's own address also exists with a query string ("/orders?customer=1").
        folder = key.rstrip("/")
        return address, [
            ("surt_exact", folder),
            ("surt_prefix", folder + "/"),
            ("surt_prefix", folder + "?"),
        ]
    key = _host_surt(host)
    if not key:
        raise ExclusionError("Enter a web address, e.g. example.com/page")
    # After the host key a capture's key continues with ")" (default port), ":" (another port) or
    # "," (a subdomain) — so these prefixes cannot spill onto a different host.
    if scope == "site":
        return host, [("surt_prefix", key + ")"), ("surt_prefix", key + ":")]
    if scope == "domain":
        return host, [("surt_prefix", key + ")"), ("surt_prefix", key + ":"), ("surt_prefix", key + ",")]
    raise ExclusionError("Choose what to exclude: one page, a site, or a whole domain.")


def serialize(rows: list[Exclusion]) -> dict:
    first = rows[0]
    audit = first.audit or {}
    return {
        "id": audit.get("group") or first.id,
        "scope": audit.get("scope") or first.type,
        "effect": _effect(first),
        "address": audit.get("address") or first.target,
        "reason": first.reason or "",
        "public_note": audit.get("public_note") or "",
        "lift_reason": audit.get("lift_reason") or "",
        "by": first.actor or "",
        "created": _stamp(first.created_at),
        "lifted": _stamp(first.lifted_at),
        "lifted_by": first.lifted_by or "",
    }


def list_exclusions(session: Session, limit: int = 500) -> list[dict]:
    rows = session.query(Exclusion).order_by(Exclusion.created_at.desc(), Exclusion.id).limit(limit * 2).all()
    groups: dict[str, list[Exclusion]] = {}
    for r in rows:
        groups.setdefault((r.audit or {}).get("group") or r.id, []).append(r)
    return [serialize(g) for g in groups.values()][:limit]


def _effect(e: Exclusion) -> str:
    v = (e.audit or {}).get("effect")
    return v if v in EFFECTS else "hide"


def add_exclusion(
    session: Session,
    scope: str,
    raw: str,
    reason: str,
    actor: str,
    public_note: str = "",
    effect: str = "hide",
) -> dict:
    """``reason`` is the internal record (who asked, their details) and is never shown outside
    the staff pages. ``public_note`` is the short sentence visitors are told instead; optional."""
    reason = (reason or "").strip()
    public_note = " ".join((public_note or "").split())
    if len(public_note) > MAX_PUBLIC_NOTE:
        raise ExclusionError("The note for the public is too long.")
    if not reason:
        raise ExclusionError("Say why this is being excluded (who asked, and when).")
    if len(reason) > MAX_REASON:
        raise ExclusionError("The reason is too long.")
    effect = effect or "hide"
    if effect not in EFFECTS:
        raise ExclusionError("Choose what the rule does: hide, stop saving, or allow.")
    if effect != "hide":
        public_note = ""  # only a hidden address has a notice to put it on
    address, rules = _rules_for(scope, raw)
    # Each request keeps ALL of its own rules, even where another request already covers part of
    # it: lifting one request must never uncover what another still asks to hide.
    for e in session.query(Exclusion).filter(Exclusion.lifted_at.is_(None)).all():
        audit = e.audit or {}
        if audit.get("scope") == scope and audit.get("address") == address and _effect(e) == effect:
            raise ExclusionError("There is already such a rule for that address.", 409)
    group = new_ulid()
    made = []
    for kind, target in rules:
        row = Exclusion(
            id=new_ulid(), type=kind, target=target, reason=reason, actor=(actor or "")[:255],
            audit={
                "group": group, "scope": scope, "address": address,
                "public_note": public_note, "effect": effect,
            },
        )
        session.add(row)
        made.append(row)
    session.commit()
    return serialize(made)


def lift_exclusion(session: Session, group: str, actor: str, why: str = "") -> dict:
    """Lifting needs a reason too: bringing pages back is as much a decision as hiding them."""
    why = (why or "").strip()
    if not why:
        raise ExclusionError("Say why this exclusion is being lifted.")
    if len(why) > MAX_REASON:
        raise ExclusionError("The reason is too long.")
    rows = [
        e for e in session.query(Exclusion).all() if ((e.audit or {}).get("group") or e.id) == group
    ]
    if not rows:
        raise ExclusionError("No such exclusion.", 404)
    now = _dt.datetime.now(_dt.UTC)
    for e in rows:
        if e.lifted_at is None:
            e.lifted_at = now
            e.lifted_by = (actor or "")[:255]
            e.audit = {**(e.audit or {}), "lift_reason": why}
    session.commit()
    return serialize(rows)


class Rules:
    """The active address rules, read once: every question costs no database round trip.

    * ``covers(url)``  — nothing new may be saved for it (a ``hide`` or a ``block`` rule).
    * ``hidden(url)``  — what is saved for it is not shown (a ``hide`` rule).
    * ``allowed(url)`` — it is on the allow list, or there is no allow list.
    * ``refuses(url)`` — a save or import of this address must not happen.
    """

    def __init__(self, session: Session) -> None:
        rows = session.query(Exclusion).filter(Exclusion.lifted_at.is_(None)).all()
        pick = lambda effects, kind: [e.target for e in rows if _effect(e) in effects and e.type == kind]  # noqa: E731
        self._block_exact = set(pick(("hide", "block"), "surt_exact"))
        self._block_prefixes = tuple(pick(("hide", "block"), "surt_prefix"))
        self._hide_exact = set(pick(("hide",), "surt_exact"))
        self._hide_prefixes = tuple(pick(("hide",), "surt_prefix"))
        self._allow_exact = set(pick(("allow",), "surt_exact"))
        self._allow_prefixes = tuple(pick(("allow",), "surt_prefix"))

    def __bool__(self) -> bool:
        return bool(self._block_exact or self._block_prefixes or self.has_allow_list)

    @property
    def has_allow_list(self) -> bool:
        return bool(self._allow_exact or self._allow_prefixes)

    @staticmethod
    def _key(raw_url: str) -> str | None:
        try:
            return _surt_target(raw_url.strip())
        except Exception:  # noqa: BLE001 — an address that cannot be keyed matches no rule
            return None

    @staticmethod
    def _hit(key: str | None, exact: set, prefixes: tuple) -> bool:
        return key is not None and (key in exact or (bool(prefixes) and key.startswith(prefixes)))

    def covers(self, raw_url: str) -> bool:
        return self._hit(self._key(raw_url), self._block_exact, self._block_prefixes)

    def hidden(self, raw_url: str) -> bool:
        return self._hit(self._key(raw_url), self._hide_exact, self._hide_prefixes)

    def allowed(self, raw_url: str) -> bool:
        if not self.has_allow_list:
            return True
        return self._hit(self._key(raw_url), self._allow_exact, self._allow_prefixes)

    def refuses(self, raw_url: str) -> bool:
        return self.covers(raw_url) or not self.allowed(raw_url)


def _host_from_key(host_key: str) -> str:
    """``com,example,www`` (optionally ``…:8080``) → ``www.example.com[:8080]``."""
    name, _, port = host_key.partition(":")
    host = ".".join(reversed([p for p in name.split(",") if p]))
    return f"{host}:{port}" if port else host


# Where captures came from, as the staff view groups them (Capture.source).
SITE_ORIGINS = {
    "wayback": ("backfill",),  # copied from the Internet Archive's Wayback Machine
    "uploaded": ("import_warc", "import_har", "import_dir"),  # files added by the archive's staff
    "saved": ("native",),  # saved from the live web by this archive (Save Page Now)
}


def list_sites(
    session: Session, q: str = "", limit: int = 50, offset: int = 0, sort: str = "captures",
    origin: str = "",
) -> dict:
    """STAFF VIEW: the sites this archive holds captures of — hidden ones included — with how
    many, from when to when, and which rules apply to the site as a whole. Largest first.

    Groups by the host part of each capture's key. Counting captures per site is one pass over
    the captures in the database; only the page asked for is brought back. For the people running
    the archive, never for visitors.

    ``origin`` (a key of :data:`SITE_ORIGINS`) keeps only the captures that came that way: the
    sites, counts and dates are then those of such captures alone. Each site also says how many of
    its captures came each way.
    """
    from sqlalchemy import func

    from .models import Capture

    host = func.split_part(Capture.urlkey, ")", 1)
    grouped = session.query(
        host.label("host"),
        func.count().label("captures"),
        func.count(func.distinct(Capture.urlkey)).label("addresses"),
        func.min(Capture.timestamp).label("first"),
        func.max(Capture.timestamp).label("last"),
        *(
            func.count().filter(Capture.source.in_(sources)).label(key)
            for key, sources in SITE_ORIGINS.items()
        ),
    ).group_by(host)
    if origin in SITE_ORIGINS:
        grouped = grouped.filter(Capture.source.in_(SITE_ORIGINS[origin]))
    # The key stores a host label by label, reversed ("com,example,www"), so a search for
    # "example.com" is: every part typed appears in it. Done in the database, as is the paging.
    needle = "".join(c for c in (q or "").lower() if c.isalnum() or c in ".-")[:100]
    for part in [p for p in needle.split(".") if p]:
        grouped = grouped.having(host.contains(part, autoescape=True))
    limit = max(1, min(limit, 200))
    offset = max(0, offset)
    sub = grouped.subquery()
    total = session.query(func.count()).select_from(sub).scalar() or 0
    # Largest first unless asked otherwise: by name, or by when something was last saved.
    order = {
        # The key reads from the ending inwards (com,example,www), so this groups a domain with its
        # subdomains, ending first.
        "name": (sub.c.host,),
        "recent": (sub.c.last.desc(), sub.c.host),
        "oldest": (sub.c.first, sub.c.host),
    }.get(sort, (sub.c.captures.desc(), sub.c.host))
    rows = session.query(sub).order_by(*order).limit(limit).offset(offset).all()
    captures_total = session.query(func.coalesce(func.sum(sub.c.captures), 0)).scalar() or 0
    rules = Rules(session)
    out = []
    for key, captures, addresses, first, last, *by_origin in rows:
        name = _host_from_key(key)
        probe = "http://" + name + "/"
        out.append(
            {
                "site": name,
                "captures": int(captures),
                "addresses": int(addresses),
                "first": first,
                "last": last,
                "hidden": rules.hidden(probe),
                "saving_stopped": rules.covers(probe),
                "on_allow_list": rules.has_allow_list and rules.allowed(probe),
                "from": {k: int(v) for k, v in zip(SITE_ORIGINS, by_origin, strict=True)},
            }
        )
    return {
        "total": int(total),
        "captures": int(captures_total),
        "allow_list": rules.has_allow_list,
        "sites": out,
    }


def public_note_for(session: Session, raw_url: str) -> str:
    """What visitors are told about why this address is excluded ('' when nothing was written).
    Only ever the note written FOR the public — never the internal reason or who asked."""
    try:
        key = _surt_target(raw_url.strip())
    except Exception:  # noqa: BLE001
        return ""
    rows = session.query(Exclusion).filter(Exclusion.lifted_at.is_(None)).order_by(Exclusion.created_at).all()
    for e in rows:
        if _effect(e) != "hide":
            continue
        hit = (e.type == "surt_exact" and key == e.target) or (
            e.type == "surt_prefix" and key.startswith(e.target)
        )
        note = (e.audit or {}).get("public_note") or ""
        if hit and note:
            return str(note)[:MAX_PUBLIC_NOTE]
    return ""


def is_excluded(session: Session, raw_url: str) -> bool:
    """Whether what is saved for this address is hidden by an active rule."""
    return Rules(session).hidden(raw_url)
