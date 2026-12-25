import { notFound, redirect } from 'next/navigation';

/**
 * archive.org addresses one file of an item as `/details/{identifier}/{file name}` — the item page
 * with that file selected in the player. Here the selection travels as `?file=`, so this route only
 * forwards: `/details/{id}/{a}/{b.mp4}` → `/details/{id}?file=a/b.mp4`. The item page ignores a name
 * it cannot match (or one the viewer may not see) and opens on the first video.
 *
 * The item's own sub-pages (`edit`, `history`, `manage`) are fixed routes and take precedence.
 */
export default async function ItemFilePage({
  params,
}: {
  params: Promise<{ identifier: string; file: string[] }>;
}) {
  const { identifier, file } = await params;
  let id: string;
  let name: string;
  try {
    id = decodeURIComponent(identifier);
    name = file.map((segment) => decodeURIComponent(segment)).join('/');
  } catch {
    notFound();
  }
  redirect(`/details/${encodeURIComponent(id)}?file=${encodeURIComponent(name)}`);
}
