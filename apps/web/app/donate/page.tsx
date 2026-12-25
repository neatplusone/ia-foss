import { pageMetadata, pageTitle } from '../lib/page-title';
import Link from 'next/link';
import { HeartIcon } from '../components/icons';
import { getBranding } from '../lib/branding';

export function generateMetadata() {
  return pageMetadata(pageTitle('Support'));
}

/** Support page (archive.org-style /donate). IA-FOSS is free software, so "support" means
 *  contributing, self-hosting, and sustaining the upstream projects — plus an honest pointer to
 *  the real Internet Archive for donations toward global web preservation. An instance operator
 *  can add their OWN donation links (Liberapay/Ko-fi/…) via IA_DONATE_LINKS, shown first. */
export default function DonatePage() {
  const { siteName, donateLinks, donateIntro } = getBranding();
  return (
    <main className="content">
      <div className="container prose-wrap">
        {donateLinks.length > 0 && (
          <section className="donate-operator">
            <h1 className="prose-title">
              <HeartIcon size={22} style={{ color: 'var(--ia-red-bright)' }} aria-hidden /> Support{' '}
              {siteName}
            </h1>
            <p>{donateIntro || `Help keep this ${siteName} instance running:`}</p>
            <div className="donate-links">
              {donateLinks.map((d) => (
                <a
                  key={d.url}
                  href={d.url}
                  className="donate-link"
                  target="_blank"
                  rel="noopener noreferrer nofollow external"
                >
                  {d.label}
                </a>
              ))}
            </div>
            <p className="prose-note" style={{ marginTop: 18 }}>
              These links go to the people who run this archive, not to the IA-FOSS project or the Internet Archive.
            </p>
            <hr style={{ border: 0, borderTop: '1px solid var(--ia-border)', margin: '28px 0' }} />
          </section>
        )}
        <h1 className="prose-title">
          <HeartIcon size={22} style={{ color: 'var(--ia-red-bright)' }} aria-hidden /> Support
          IA-FOSS
        </h1>
        <p>
          IA-FOSS is free, open-source software (AGPL-3.0-or-later). It has no company behind it and
          collects no money. The best ways to support it:
        </p>
        <ul className="prose-list">
          <li>
            <b>Run an instance.</b> Every self-hosted archive makes the ecosystem more resilient.
          </li>
          <li>
            <b>Contribute.</b> Code, bug reports, docs, and translations are all welcome.
          </li>
          <li>
            <b>Sustain the upstreams.</b> IA-FOSS is built on other open-source projects —
            supporting them supports IA-FOSS.
          </li>
        </ul>

        <p className="prose-note">
          IA-FOSS is <b>not affiliated with the Internet Archive</b>. If you want to fund the
          preservation of the world&apos;s web, books, and media at scale, donate to the{' '}
          <a href="https://archive.org/donate">Internet Archive</a> — the non-profit whose work
          inspired this project.
        </p>

        <p>
          <Link href="/about">About IA-FOSS</Link> · <Link href="/upload">Upload</Link> ·{' '}
          <Link href="/search">Search</Link>
        </p>
      </div>
    </main>
  );
}
