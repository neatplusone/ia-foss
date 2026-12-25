import { redirect } from 'next/navigation';

/** Old location of the owner history page — it now lives at archive.org's URL, `/history/{identifier}`. */
export default async function Moved({ params }: { params: Promise<{ identifier: string }> }) {
  redirect(`/history/${encodeURIComponent(decodeURIComponent((await params).identifier))}`);
}
