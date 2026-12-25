# Security policy

IA-FOSS archives and replays arbitrary web content: it ingests files and captures you have not
seen, and it serves archived pages, scripts and bytes back to browsers. Much of its design
exists to keep that safe — three isolated origins, non-disclosing errors, forced downloads,
digest verification — so reports about these areas are especially welcome.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting for this repository
(**Security → Report a vulnerability**). Please do not open a public issue for anything you
believe is exploitable.

Include what you can of: the affected component (web UI, items API, web-archive engine,
replay, deploy), the IA mode and origins involved, a proof of concept or reproduction steps,
and the impact you see. A hostile-capture example (`test-with-pywb` / a `.warc` snippet) is
ideal for anything on the replay path.

If a report needs more than text and files, say so in your first message and a private channel
can be arranged.

## What happens next

You will get an acknowledgement as soon as possible, followed by updates while the report is
assessed and a fix is prepared. Credit is given in the fix's changelog entry unless you prefer
otherwise. Please keep the report private until a fix is released; coordinated disclosure is
appreciated.

## Scope

In scope: this repository's code and its Compose/Caddy deployment as documented in
`deploy/`. Out of scope: vulnerabilities in the underlying upstream software (pywb, Postgres,
Next.js, Fastify, …) — please report those to their maintainers, and let us know if a fix
needs coordination on the IA-FOSS side.

## Supported versions

There are no versioned releases; only the latest `main` is supported. Please confirm a bug
against current `main` before reporting.
