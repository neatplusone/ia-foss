import { pageMetadata, pageTitle } from '../lib/page-title';
import Link from 'next/link';

export function generateMetadata() {
  return pageMetadata(pageTitle('About'));
}

/** About page (archive.org-style /about). Describes what this instance is; linked from the
 *  footer. Static content — no data access. */
export default function AboutPage() {
  return (
    <main className="content">
      <div className="container prose-wrap">
        <h1 className="prose-title">About IA-FOSS</h1>
        <p>
          IA-FOSS is a self-hostable library for the web, modeled on the Internet Archive. It pairs
          a <b>Wayback-style web archive</b> — capture, index, and replay pages at a point in time —
          with an <b>archive.org-style item store</b> for texts, video, audio, software, images, and
          data. Anyone can run their own copy, at home or for the public.
        </p>

        <h2>What you can do here</h2>
        <ul className="prose-list">
          <li>
            <b>Browse saved web pages</b> — see how a page looked on a given day in the{' '}
            <Link href="/web">Wayback Machine</Link>, and save a copy of a page as it is now.
          </li>
          <li>
            <b>Read, watch and listen</b> — books, video, audio, software and images, each with its
            own page and files you can download. <Link href="/search">Search the library</Link> or{' '}
            <Link href="/upload">add something of your own</Link>.
          </li>
        </ul>

        <h2>Open source</h2>
        <p>
          IA-FOSS is free software under the <b>AGPL-3.0-or-later</b> license, built on other open
          projects. Everything stored here is kept in standard, open formats, so an archive can
          always be copied out and moved elsewhere.
        </p>

        <p className="prose-note">
          IA-FOSS is an independent project and is <b>not affiliated with the Internet Archive</b> or
          archive.org. To support preservation of the world&apos;s web and media at scale, consider{' '}
          donating to the <a href="https://archive.org/donate">Internet Archive</a> directly.
        </p>

        <p>
          <Link href="/search">Search the library</Link> · <Link href="/web">Wayback Machine</Link> ·{' '}
          <Link href="/donate">Support IA-FOSS</Link>
        </p>
      </div>
    </main>
  );
}
