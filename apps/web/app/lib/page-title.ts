import type { Metadata } from 'next';
import { getBranding } from './branding';

/**
 * Browser-tab titles and link-preview text. Every page names what it shows, then this archive's
 * own name (the operator's `IA_SITE_NAME`), so tabs, bookmarks, history, search engines and shared
 * links are distinguishable — archive.org does the same ("Title : Creator : … : Internet Archive").
 */
export function pageTitle(...parts: Array<string | undefined>): string {
  const site = getBranding().siteName;
  const named = parts
    .map((p) => (p ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((p) => (p.length > 120 ? `${p.slice(0, 117)}…` : p));
  return named.length > 0 ? `${named.join(' : ')} — ${site}` : site;
}

/** Plain text from a description that may carry HTML, cut to a preview length. */
export function previewText(html: string | undefined, max = 200): string | undefined {
  const text = (html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Title + description, mirrored into the link-preview (Open Graph) fields. */
export function pageMetadata(title: string, description?: string): Metadata {
  return {
    title,
    ...(description ? { description } : {}),
    openGraph: { title, ...(description ? { description } : {}), siteName: getBranding().siteName },
  };
}
