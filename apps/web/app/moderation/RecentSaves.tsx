import { LocalTime } from '../components/LocalTime';
import Link from 'next/link';

export interface SaveRecord {
  at: string;
  actor: string | null;
  url: string;
  outcome: number;
  timestamp: string | null;
  bytes: number | null;
  note: string | null;
}


/**
 * "Recently saved pages": who asked for which web page to be saved, and what came of it —
 * including requests that were refused, which leave no capture behind. For moderators and
 * administrators only (the page checks the role before this is rendered).
 */
export function RecentSaves({
  saves,
  people,
}: {
  saves: SaveRecord[];
  people: Record<string, { name: string; username: string | null }>;
}) {
  return (
    <section className="upload-card" style={{ marginTop: 22 }}>
      <h2>Recently saved pages</h2>
      <p className="upload-foot">
        Every request to save a web page, newest first, with the account that made it. To keep an address out of the archive, add it under &quot;Web archive
        exclusions&quot; above.
      </p>
      {saves.length === 0 ? (
        <p className="notice">No pages have been saved yet.</p>
      ) : (
        <div className="saves-scroll">
          <table className="meta-table saves-table">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">Address</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {saves.map((s, i) => {
                const person = s.actor ? people[s.actor] : undefined;
                return (
                  <tr key={`${s.at}-${i}`}>
                    <td className="saves-when">
                      <LocalTime at={s.at} />
                    </td>
                    <td>
                      {person ? (
                        person.username ? (
                          <Link href={`/details/@${person.username}`}>{person.name}</Link>
                        ) : (
                          person.name
                        )
                      ) : s.actor?.startsWith('visitor:') ? (
                        `Visitor without an account (${s.actor.slice(8).replace('::/64', ':…')})`
                      ) : s.actor ? (
                        'Unknown account'
                      ) : (
                        'Not recorded'
                      )}
                    </td>
                    <td className="saves-url">
                      {s.outcome === 200 && s.timestamp ? (
                        <Link href={`/web/${s.timestamp}/${s.url}`}>{s.url}</Link>
                      ) : (
                        s.url || '(no address)'
                      )}
                    </td>
                    <td>
                      {s.outcome === 200
                        ? 'Saved'
                        : s.outcome === 102
                          ? 'In progress'
                          : `${s.outcome >= 500 ? 'Failed' : 'Refused'}${s.note ? `: ${s.note}` : ''}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
