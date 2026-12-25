# Adding web pages you captured yourself

Besides **Save Page Now** and copying a site from web.archive.org, the Wayback can take pages
you recorded elsewhere. Add the file as it is, in any of these formats:

- **`.wacz`**, from ArchiveWeb.page, Browsertrix or ReplayWeb.page;
- **`.warc`** or **`.warc.gz`**, from wget, Heritrix, warcprox and similar tools.

Go to **Import → Websites → From your computer** and drop the files there. This needs an owner or
administrator account, or one an administrator has allowed to import.

## Where the file goes

That depends on how the archive is set up (`IA_WEB_FILE_IMPORT`, see below):

- **`wayback`** (the default): the pages go straight into the Wayback and no item is made. The
  import page lists every file added this way, with how many pages it brought and from which
  sites. **Remove** takes a file and its pages out again.
- **`item`**: the file is kept in a new item named after it, or in one of yours. Its pages show in
  the Wayback while the file is there. Deleting the file, locking it or making the item private
  takes them down.

A `.warc` or `.wacz` that an owner, an administrator or an account allowed to import uploads to an
item goes into the Wayback the same way. Anyone else's stays an ordinary file.

## Choosing a tool

| You want | Use |
| --- | --- |
| A few pages, exactly as you see them, including pages behind your own sign-in | **[ArchiveWeb.page](https://archiveweb.page)**, a Chrome extension. Start recording, browse, stop, download the `.wacz`. |
| Many pages or a whole site, unattended | **[Browsertrix Crawler](https://crawler.docs.browsertrix.com)**, a crawler that runs a real browser in Docker and writes a `.wacz` |
| Simple pages without scripts | `wget --warc-file=name --page-requisites URL`, which writes `name.warc.gz` |

## Tips for a complete capture

- **Open everything before you stop recording.** Most sites load content only when you reach it:
  "load more comments", "more replies", image galleries, tabs, infinite scroll. What was never on
  screen is not in the file. Browsertrix scrolls pages by itself, but it does not click every
  button.
- **Use a real browser for sites that block scripts.** Many sites answer plain requests, such as
  wget or curl, with an error or an empty page, but serve a real browser normally. ArchiveWeb.page
  and Browsertrix are real browsers.
- **Prefer `.wacz`.** It bundles the records with a page list and screenshots, and is what the
  browser-based tools make. A `.wacz` and the `.warc` files inside it give the same pages.
- **One file per job is fine.** A file can hold many pages and sites. The import page links to
  each site it found.
- **Unfinished downloads are skipped.** Only names ending in `.warc`, `.warc.gz` or `.wacz` are
  taken, so a `.part`, `.partial` or `.crdownload` file is left out. When copying a folder with
  rclone, add `--exclude "*.partial"`.

## Pages behind a sign-in

Some sites show content only to signed-in visitors. For example, Reddit serves `old.reddit.com`
(all comments in plain HTML) only to signed-in accounts that kept the old design. Logged out, the
normal `www.reddit.com` page still works in a real browser, but shows only the first comments.

You can record such pages signed in, by browsing them with ArchiveWeb.page or with a Browsertrix
sign-in profile (below). **Before you add a signed-in capture to an archive others can see:**

1. **Your session may be in the file.** Recorded requests can carry the site's sign-in cookie.
   Anyone who has the file could then use your account on that site. **Sign out of the site as
   soon as you finish recording**: this ends the session, so a copy left in the file no longer
   works.
2. **The pages show your account.** Your username, notification counts, private messages in the
   menu, and settings you chose appear on every captured page.
3. **A separate account avoids both.** Make an account used only for capturing, with nothing
   private in it.
4. **Start private if you're unsure.** Choose *private* under "Who can see the pages" when you add
   the file. Make it public once you've looked at what it shows.

Never give your password to someone else, or to an automated tool, so they can capture for you.
Sign in yourself.

### A Browsertrix sign-in profile

Browsertrix can open a browser for you to sign in yourself, save that session, and reuse it to
crawl a list of addresses. Here is an outline; see the Browsertrix documentation on browser
profiles for the details.

```sh
# 1. Open a browser at the sign-in page, sign in through http://localhost:9223, then save.
docker run -p 6080:6080 -p 9223:9223 -v $PWD/crawls/profiles:/crawls/profiles -it \
  webrecorder/browsertrix-crawler create-login-profile --url "https://old.reddit.com/login"

# 2. Crawl with that session (urls.txt: one address per line).
docker run -v $PWD/crawls:/crawls webrecorder/browsertrix-crawler crawl \
  --profile /crawls/profiles/profile.tar.gz --seedFile /crawls/urls.txt \
  --scopeType page --generateWACZ --collection my-capture
```

The saved profile file (`profile.tar.gz`) holds a live sign-in. Keep it private and delete it when
you're done, then sign out of the site so the session ends.

## For operators

- `IA_WEB_FILE_IMPORT=wayback|item` (website): where files added on the import page go, as
  described above. The default is `wayback`.
- `IA_FOSS_WEB_UPLOAD_MAX_BYTES` (web engine): the largest file taken, counted after a `.wacz` is
  unpacked. The default is 100 GiB.
- What a file may unpack to once un-gzipped (web engine): at most `IA_FOSS_WEB_UPLOAD_MAX_EXPANSION`
  times its own size (default 100, never less than 1 GiB) and never more than
  `IA_FOSS_WEB_UPLOAD_MAX_EXPANDED_BYTES` (default 1 TiB); and at most
  `IA_FOSS_WEB_UPLOAD_MAX_RECORDS` records (default 10 million). A file past these is refused with
  the reason, instead of keeping the archive busy.
- `IA_FOSS_INTERNAL_TOKEN`: one long random secret, the same on the website, the items API and the
  web engine. The web engine takes files and removals only from a caller that sends it.
- The web engine needs a WARC store, a local folder or S3, to keep added files.
