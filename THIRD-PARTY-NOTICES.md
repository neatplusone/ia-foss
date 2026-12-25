# Third-party notices

IA-FOSS is licensed under AGPL-3.0-or-later (see `LICENSE`). A few files in this repository are
copied from, or based on, other projects. They keep their original licenses, listed here.
Dependencies installed by the package managers (`pnpm-lock.yaml`, `services/*/requirements.lock`)
are not part of this repository and carry their own license files.

## PDF.js (Mozilla Foundation) — Apache-2.0

- `apps/web/public/pdf.worker.min.mjs` is an unmodified copy of `build/pdf.worker.min.mjs` from
  `pdfjs-dist` 4.10.38. Its license header is kept in the file.
- The text-layer rules in `apps/web/app/globals.css` (marked "adapted from pdf.js
  web/pdf_viewer.css") are adapted from PDF.js.

Copyright Mozilla Foundation. License text: [`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt).
Source: https://github.com/mozilla/pdf.js

## pywb (Webrecorder) — GPL-3.0

- `deploy/compose/pywb-templates/head_insert.html` is pywb 2.11's own `templates/head_insert.html`
  with an added block, marked in the file with an `IA-FOSS:` comment.

Copyright the pywb authors (Webrecorder). License text: [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt).
Source: https://github.com/webrecorder/pywb

## Docker / Moby default seccomp profile — Apache-2.0

- `deploy/compose/chromium-seccomp.json` is based on Docker's default seccomp profile, with the
  extra system calls Chromium's sandbox needs to create its own namespaces.

Copyright Docker, Inc. and the Moby project contributors. License text:
[`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt). Source: https://github.com/moby/profiles
