import { pageMetadata, pageTitle } from '../lib/page-title';

/** The page itself runs in the browser, so its tab title is declared here. */
export function generateMetadata() {
  return pageMetadata(pageTitle('Advanced Search'));
}

export default function AdvancedSearchLayout({ children }: { children: React.ReactNode }) {
  return children;
}
