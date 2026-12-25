# After install: your first hour

This page is for whoever runs the archive day to day. It assumes the services are already up
(see [README.md](README.md) for that). Addresses below are relative to your archive's own address.

## 1. Make your account

A new archive has no accounts. Create the first one on the server, once:

```sh
cd deploy/compose
docker compose -f docker-compose.prod.yml --profile tools run --rm create-admin you@example.org
```

It prints a password a single time. Sign in at `/login`, then change the password on
`/account/settings`. The same command with `--reset-password` replaces a lost password, and with
`--role moderator` gives a second person moderation rights.

## 2. Give the archive its name

In `deploy/compose/.env`:

| Setting | What visitors see |
| --- | --- |
| `IA_SITE_NAME` | the name in the header, in browser tabs and in link previews |
| `IA_SITE_TAGLINE` | the short line in the footer |
| `IA_FOOTER_NOTE` | the note on the right of the footer |
| `IA_SITE_LOGO_URL` | your own logo instead of the default one |
| `IA_DONATE_LINKS`, `IA_DONATE_INTRO` | the links and text on `/donate` |

Restart the `web` service after changing them.

## 3. Add something

- **Files** — `/upload`: drop the files, describe them, choose who can see them.
- **A web page as it looks today** — `/web`, "Save a page".
- **A whole site's history from the Wayback Machine** — `/import` (administrators only). Start with
  one small site; the page estimates the size before anything is copied.
- **From a script** — your upload key and a ready-made example are on `/account/settings`.

## 4. Know where the controls are

| Where | What it is for |
| --- | --- |
| `/moderation` | reports from visitors, and web addresses to keep out of the web archive |
| an item's page → Edit / Manage | change its description, hide it, lock or delete files |
| `/details/@your-name` | everything you uploaded, your lists and favorites |

Hiding an item or excluding a web address never deletes the stored copy; it stops showing it.

## 5. Before you rely on it

- **Back it up.** The archive is the database plus the stored files; one without the other is not a
  backup. Follow "Backups & restore" in the README, and restore once to a spare machine to be sure.
- **Mail.** Password-reset and address-confirmation mail needs the `SMTP_*` settings. An archive
  where you create every account yourself can leave them empty.
- **Home network only?** Keep it behind your VPN and leave sign-up closed ("VPN-only self-host" in
  the README).
- **Open to the internet?** Read "Public mode" in the README first: it needs three separate
  addresses and real certificates, and you become the person who answers removal requests. Decide
  who may sign up, who may save pages, and how people can reach you.
