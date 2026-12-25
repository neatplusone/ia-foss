import { redirect } from 'next/navigation';

/** archive.org's address for this page; ours is `/forgot-password`. */
export default function OldAddress() {
  redirect('/forgot-password');
}
