import { redirect } from 'next/navigation';

/** archive.org's address for this page; ours is `/signup`. Old links keep working, and whatever
 *  followed the "?" (such as where to go afterwards) is carried along. */
export default async function OldAddress({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries((await searchParams) ?? {})) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== undefined) query.append(key, v);
    }
  }
  const qs = query.toString();
  redirect(qs ? `/signup?${qs}` : '/signup');
}
