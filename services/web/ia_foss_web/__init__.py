"""IA-FOSS WEB engine (Wayback clone control/index API).

Owns the Postgres ``web`` schema (CONTRACT §3). Separate service from the
ITEMS (TypeScript) engine; it never reads ITEMS tables (CONTRACT §0, D13′).
"""

__version__ = "0.1.0"
