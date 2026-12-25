import { redirect } from 'next/navigation';

/** Old location of the owner manage page — it now lives at archive.org's URL, `/manage/{identifier}`. */
export default async function Moved({ params }: { params: Promise<{ identifier: string }> }) {
  redirect(`/manage/${encodeURIComponent(decodeURIComponent((await params).identifier))}`);
}
