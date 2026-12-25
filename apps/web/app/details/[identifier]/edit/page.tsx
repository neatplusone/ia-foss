import { redirect } from 'next/navigation';

/** Old location of the owner edit page — it now lives at archive.org's URL, `/edit/{identifier}`. */
export default async function Moved({ params }: { params: Promise<{ identifier: string }> }) {
  redirect(`/edit/${encodeURIComponent(decodeURIComponent((await params).identifier))}`);
}
