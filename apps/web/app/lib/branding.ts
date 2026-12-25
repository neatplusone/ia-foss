/** Instance branding for a self-hosted / public IA-FOSS deployment. An operator white-labels
 *  their instance through env — the name in the top bar, an optional logo image, and the footer
 *  tagline + note — without touching code. Read SERVER-SIDE only (it reads `process.env`); the
 *  resolved, plain-string object is passed as props into the header/footer (the header is a
 *  client component, so it must receive branding as data, never import this module).
 *
 *  Runtime vs build: the root layout renders dynamically (see layout.tsx), so these are read per
 *  request — change the env and restart the instance, no rebuild. AGPL-3.0 note: operators may
 *  change the footer, but the default keeps the license line and the not-affiliated disclaimer;
 *  removing the source-offer is the operator's own legal responsibility, not something we enforce. */

/** An operator's own donation link (Liberapay, Ko-fi, Buy Me a Coffee, …) shown on /donate. */
export interface DonateLink {
  label: string;
  url: string;
}

export interface Branding {
  /** Wordmark shown next to the logo in the top bar. */
  siteName: string;
  /** Optional logo image URL. When absent, the built-in columns mark is used. */
  logoUrl?: string;
  /** Footer lead line, after the site name. */
  tagline: string;
  /** Footer second line (license / affiliation note). */
  footerNote: string;
  /** Operator's own donation links (empty unless the operator sets IA_DONATE_LINKS). */
  donateLinks: DonateLink[];
  /** Optional lead text for the operator-donation section on /donate. */
  donateIntro?: string;
}

/**
 * Parse `IA_DONATE_LINKS`: `|`- or newline-separated `Label=URL` entries, e.g.
 * `Ko-fi=https://ko-fi.com/op | Liberapay=https://liberapay.com/op`. Only http(s) URLs are
 * accepted (an operator-set value rendered as a link — reject `javascript:` etc. defensively);
 * malformed entries are dropped.
 */
export function parseDonateLinks(raw: string | undefined): DonateLink[] {
  if (!raw) return [];
  const out: DonateLink[] = [];
  for (const entry of raw.split(/[|\n]/)) {
    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const label = entry.slice(0, eq).trim();
    const url = entry.slice(eq + 1).trim();
    if (!label || !url) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    out.push({ label, url });
  }
  return out;
}

const DEFAULTS = {
  siteName: 'IA FOSS',
  tagline: 'a self-hostable web archive & file library',
  footerNote: 'AGPL-3.0-or-later · not affiliated with the Internet Archive',
} as const;

const clean = (v: string | undefined): string => (v ?? '').trim();

export function getBranding(env: NodeJS.ProcessEnv = process.env): Branding {
  const logoUrl = clean(env.IA_SITE_LOGO_URL);
  const donateIntro = clean(env.IA_DONATE_INTRO);
  return {
    siteName: clean(env.IA_SITE_NAME) || DEFAULTS.siteName,
    ...(logoUrl ? { logoUrl } : {}),
    tagline: clean(env.IA_SITE_TAGLINE) || DEFAULTS.tagline,
    footerNote: clean(env.IA_FOOTER_NOTE) || DEFAULTS.footerNote,
    donateLinks: parseDonateLinks(env.IA_DONATE_LINKS),
    ...(donateIntro ? { donateIntro } : {}),
  };
}
