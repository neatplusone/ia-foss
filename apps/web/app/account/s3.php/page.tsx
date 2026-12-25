import { redirect } from 'next/navigation';

/** archive.org's address for this page; ours is `/account/s3`. Old links keep working. */
export default function OldKeysAddress() {
  redirect('/account/s3');
}
