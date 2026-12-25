import { savedPages } from '../lib/save-jobs';
import { SavedPagesList } from './SavedPagesList';

/**
 * "My web archive": the pages a signed-in person saved with "Save also in my web archive" ticked.
 * Shown on their own profile's "Web archives" tab and to nobody else: `userId` must be the
 * signed-in account (the caller checks that the profile is the viewer's own).
 */
export async function MyWebArchive({ userId }: { userId: string }) {
  const list = await savedPages(userId);
  if (!list) {
    return <p className="profile-empty">Your list of saved pages cannot be shown right now. Please try again in a moment.</p>;
  }
  if (list.pages.length === 0) {
    return (
      <p className="profile-empty">
        No saved pages yet. When you <a href="/save">save a page</a> with &ldquo;Save also in my web archive&rdquo;
        ticked, it is listed here.
      </p>
    );
  }
  return <SavedPagesList initial={list.pages} next={list.next} />;
}
