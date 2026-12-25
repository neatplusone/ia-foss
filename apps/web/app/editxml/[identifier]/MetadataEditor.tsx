'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, X } from 'lucide-react';
import { COMMON_KEYS, HTML_KEYS, LICENSES, LONG_TEXT_KEYS, isEditableKey } from '../../lib/item-edit';
import { DescriptionEditor } from '../../components/DescriptionEditor';
import { MEDIATYPE_CHOICES } from '../../manage/[identifier]/MediatypeControl';

interface Field {
  /** Stable React key — survives renaming a custom field. */
  uid: number;
  key: string;
  values: string[];
  /** A field the owner added in this session: its name is editable. */
  custom: boolean;
}

const LABELS: Record<string, string> = {
  title: 'Title',
  creator: 'Creator',
  description: 'Description',
  date: 'Date',
  subject: 'Topics',
  language: 'Language',
  licenseurl: 'License',
  collection: 'Collections',
  notes: 'Notes',
  rights: 'Rights',
  contributor: 'Contributor',
  publisher: 'Publisher',
  coverage: 'Coverage',
  identifier: 'Identifier',
  mediatype: 'Media type',
  publicdate: 'Public date',
  addeddate: 'Added date',
  uploader: 'Uploader',
  updater: 'Updater',
  updatedate: 'Update date',
  scanner: 'Scanner',
};
/** The middle "Description" column: what each field is for. */
const DESCRIPTIONS: Record<string, string> = {
  identifier: 'The item’s permanent name in URLs. Cannot be changed.',
  mediatype: 'What kind of item this is; it decides which viewer the item page shows.',
  title: 'The name shown at the top of the item page and in search results.',
  creator: 'Who made the work: a person, band, author or organisation.',
  collection:
    'Collections this item belongs to. One collection identifier per row: a collection you created, or a community collection such as opensource.',
  description: 'What this item is, shown on the item page. Use the buttons for bold, lists, links and text size.',
  date: 'When the work was made or published: YYYY, YYYY-MM or YYYY-MM-DD.',
  subject: 'Topics people might search for. One per row.',
  licenseurl: 'The licence you release this item under, if any.',
  language: 'Language of the content, e.g. eng, lit, or zxx for none.',
  notes: 'Anything else worth recording about the item or how it was made.',
  rights: 'Copyright or usage statement, if a licence alone does not cover it.',
  contributor: 'A person or organisation that supplied or helped with the item.',
  publisher: 'Who originally published the work.',
  coverage: 'The place or period the content is about.',
  publicdate: 'When the item became public.',
  addeddate: 'When the item was created.',
  uploader: 'The account that uploaded the item.',
  updater: 'The account that last changed the item.',
  updatedate: 'When the item was last changed.',
  scanner: 'The tool that created the item.',
};
const OTHER_LICENSE = '__other__';
/** Fields that naturally hold several values get an "add another" button even when empty. */
const MULTI = new Set(['subject', 'collection', 'creator', 'language']);

function readonlyRow(r: { key: string; value: string }) {
  const label = LABELS[r.key] ?? r.key;
  return (
    <div className="me-field" data-readonly key={`ro-${r.key}`}>
      <div className="me-label">
        {label}
        {label !== r.key && <code className="me-rawkey">{r.key}</code>}
      </div>
      <div className="me-desc">{DESCRIPTIONS[r.key] ?? ''}</div>
      <div className="me-values">
        <input className="me-input" type="text" value={r.value} disabled aria-label={label} />
      </div>
    </div>
  );
}

/**
 * The metadata form. Each field is a list of values (metadata is multivalued); clearing every value
 * of a field removes that field on save. Only fields shown here are ever sent, and the server diffs
 * them against the stored metadata, so untouched fields are never rewritten.
 */
export function MetadataEditor({
  identifier,
  initial,
  readonlyTop = [],
  readonlyBottom = [],
  mediatype,
}: {
  identifier: string;
  initial: { key: string; values: string[] }[];
  /** System fields shown greyed above / below the editable ones. Never submitted. */
  readonlyTop?: { key: string; value: string }[];
  readonlyBottom?: { key: string; value: string }[];
  /** The item's media type when it may be changed here (not a collection); saved through
   *  `/api/items/mediatype`, which checks the uploader or staff role itself. */
  mediatype?: string;
}) {
  const router = useRouter();
  const [fields, setFields] = useState<Field[]>(() =>
    initial.map((f, i) => ({
      uid: i,
      key: f.key,
      values: f.values.length > 0 ? f.values : [''],
      custom: false,
    })),
  );
  const [nextUid, setNextUid] = useState(initial.length);
  // Licence picker: "other" = a URL that is not one of the listed licences, edited as free text.
  const [otherLicense, setOtherLicense] = useState(() => {
    const v = initial.find((f) => f.key === 'licenseurl')?.values[0] ?? '';
    return v !== '' && !LICENSES.some((l) => l.url === v);
  });
  const [kind, setKind] = useState(mediatype ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const update = (uid: number, fn: (f: Field) => Field) => {
    setSaved('');
    setFields((fs) => fs.map((f) => (f.uid === uid ? fn(f) : f)));
  };

  // Client-side problems that would make the save fail — shown before the request is made.
  const problem = useMemo(() => {
    const seen = new Set<string>();
    for (const f of fields) {
      const key = f.key.trim();
      const hasValue = f.values.some((v) => v.trim());
      if (f.custom && !key && !hasValue) continue; // an untouched blank row is ignored
      if (!key) return 'Give every new field a name.';
      if (!isEditableKey(key)) {
        return `"${key}" can't be used as a field name (lowercase letters, digits, "_" and "-"; some names are reserved).`;
      }
      if (seen.has(key)) return `The "${key}" field appears twice.`;
      seen.add(key);
    }
    return '';
  }, [fields]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (saving || problem) return;
    setSaving(true);
    setError('');
    setSaved('');
    const metadata: Record<string, string[]> = {};
    for (const f of fields) {
      const key = f.key.trim();
      if (!key) continue;
      metadata[key] = f.values.map((v) => v.trim()).filter(Boolean);
    }
    try {
      let kindChanged = false;
      if (mediatype && kind && kind !== mediatype) {
        const mres = await fetch('/api/items/mediatype', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identifier, mediatype: kind }),
        });
        if (mres.status === 401) {
          window.location.assign(`/login?next=${encodeURIComponent(`/editxml/${identifier}`)}`);
          return;
        }
        const mdata = (await mres.json().catch(() => ({}))) as { ok?: boolean; error?: string; changed?: boolean };
        if (!mres.ok || !mdata.ok) {
          setError(mdata.error || `Could not change the media type (HTTP ${mres.status}).`);
          return;
        }
        kindChanged = Boolean(mdata.changed);
      }
      const res = await fetch('/api/items/metadata', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, metadata }),
      });
      if (res.status === 401) {
        window.location.assign(`/login?next=${encodeURIComponent(`/editxml/${identifier}`)}`);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        changed?: number;
      };
      if (!res.ok || !data.ok) {
        setError(
          (kindChanged ? 'The media type was saved, but the other fields were not: ' : '') +
            (data.error || `Could not save (HTTP ${res.status}).`),
        );
        if (kindChanged) router.refresh();
        return;
      }
      const n = (data.changed ?? 0) + (kindChanged ? 1 : 0);
      setSaved(
        n ? `Saved — ${n} ${n === 1 ? 'field' : 'fields'} updated.` : 'Nothing to save — no fields were changed.',
      );
      // Re-read the server state so the form (and its custom-field flags) match what is stored.
      router.refresh();
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  // The media type is a choice, not free text: a list of the kinds an item can be filed as.
  const renderTop = (r: { key: string; value: string }) => {
    if (r.key !== 'mediatype' || !mediatype) return readonlyRow(r);
    return (
      <div className="me-field" key="mediatype">
        <div className="me-label">
          {LABELS.mediatype ?? 'Media type'}
          <code className="me-rawkey">mediatype</code>
        </div>
        <div className="me-desc">{DESCRIPTIONS.mediatype ?? ''}</div>
        <div className="me-values">
          <select
            className="me-input"
            value={kind}
            aria-label="Media type"
            onChange={(e) => {
              setSaved('');
              setKind(e.target.value);
            }}
          >
            {(MEDIATYPE_CHOICES.some((c) => c.key === mediatype)
              ? MEDIATYPE_CHOICES
              : [{ key: mediatype, label: mediatype }, ...MEDIATYPE_CHOICES]
            ).map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  };

  return (
    <form className="meta-editor" onSubmit={save}>
      <div className="me-head" aria-hidden>
        <span>Field</span>
        <span>Description</span>
        <span>Value</span>
      </div>
      {readonlyTop.map((r) => renderTop(r))}
      {fields.map((f) => {
        const long = LONG_TEXT_KEYS.has(f.key);
        const license = f.key === 'licenseurl' && f.values.length <= 1;
        const multi =
          !license &&
          (MULTI.has(f.key) || f.values.length > 1 || (!COMMON_KEYS.includes(f.key) && !long));
        const label = LABELS[f.key] ?? f.key;
        return (
          <div className="me-field" key={f.uid} role="group" aria-labelledby={`me-l-${f.uid}`}>
            <div className="me-label" id={`me-l-${f.uid}`}>
              {f.custom ? (
                <input
                  className="me-input me-key"
                  type="text"
                  value={f.key}
                  placeholder="field name"
                  aria-label="Field name"
                  onChange={(e) =>
                    update(f.uid, (x) => ({ ...x, key: e.target.value.toLowerCase() }))
                  }
                />
              ) : (
                <>
                  {label}
                  {label !== f.key && <code className="me-rawkey">{f.key}</code>}
                </>
              )}
            </div>
            <div className="me-desc">{DESCRIPTIONS[f.key] ?? ''}</div>
            <div className="me-values">
              {license && (
                <select
                  className="me-input"
                  aria-label="License"
                  value={otherLicense ? OTHER_LICENSE : (f.values[0] ?? '')}
                  onChange={(e) => {
                    const v = e.target.value;
                    setOtherLicense(v === OTHER_LICENSE);
                    update(f.uid, (x) => ({ ...x, values: [v === OTHER_LICENSE ? '' : v] }));
                  }}
                >
                  <option value="">None</option>
                  {LICENSES.map((l) => (
                    <option key={l.url} value={l.url}>
                      {l.label}
                    </option>
                  ))}
                  <option value={OTHER_LICENSE}>Other (enter a URL)</option>
                </select>
              )}
              {(license && !otherLicense ? [] : f.values).map((v, i) => (
                <div className="me-value" key={i}>
                  {HTML_KEYS.has(f.key) ? (
                    <DescriptionEditor
                      value={v}
                      label={`${label} ${f.values.length > 1 ? i + 1 : ''}`.trim()}
                      onChange={(stored) =>
                        update(f.uid, (x) => ({
                          ...x,
                          values: x.values.map((old, k) => (k === i ? stored : old)),
                        }))
                      }
                    />
                  ) : long ? (
                    <textarea
                      className="me-input"
                      rows={6}
                      value={v}
                      aria-label={`${label} ${f.values.length > 1 ? i + 1 : ''}`.trim()}
                      onChange={(e) =>
                        update(f.uid, (x) => ({
                          ...x,
                          values: x.values.map((old, k) => (k === i ? e.target.value : old)),
                        }))
                      }
                    />
                  ) : (
                    <input
                      className="me-input"
                      type="text"
                      value={v}
                      placeholder={license ? 'https://…' : undefined}
                      aria-label={`${label} ${f.values.length > 1 ? i + 1 : ''}`.trim()}
                      onChange={(e) =>
                        update(f.uid, (x) => ({
                          ...x,
                          values: x.values.map((old, k) => (k === i ? e.target.value : old)),
                        }))
                      }
                    />
                  )}
                  {(f.values.length > 1 || f.custom) && (
                    <button
                      type="button"
                      className="me-icon-btn"
                      aria-label={`Remove this ${label} value`}
                      title="Remove"
                      onClick={() => {
                        if (f.values.length > 1) {
                          update(f.uid, (x) => ({ ...x, values: x.values.filter((_, k) => k !== i) }));
                        } else {
                          setFields((fs) => fs.filter((x) => x.uid !== f.uid)); // drop the new field
                        }
                      }}
                    >
                      <X size={15} aria-hidden />
                    </button>
                  )}
                </div>
              ))}
              {multi && (
                <button
                  type="button"
                  className="me-add"
                  onClick={() => update(f.uid, (x) => ({ ...x, values: [...x.values, ''] }))}
                >
                  <Plus size={14} aria-hidden /> Add another
                </button>
              )}
            </div>
          </div>
        );
      })}

      {readonlyBottom.map((r) => readonlyRow(r))}

      <button
        type="button"
        className="me-add me-add-field"
        onClick={() => {
          setFields((fs) => [...fs, { uid: nextUid, key: '', values: [''], custom: true }]);
          setNextUid((n) => n + 1);
        }}
      >
        <Plus size={14} aria-hidden /> Add a field
      </button>

      <div className="me-actions">
        <button type="submit" className="me-save" disabled={saving || Boolean(problem)}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
        {problem && <span className="me-problem">{problem}</span>}
        {error && (
          <span className="me-problem" role="alert">
            {error}
          </span>
        )}
        {saved && (
          <span className="me-saved" role="status">
            {saved}
          </span>
        )}
      </div>
      <p className="me-hint">
        Clearing every value of a field removes it. The media type decides how the item page shows
        the files and where the item is listed. Greyed fields are set by the system and cannot be
        edited.
      </p>
    </form>
  );
}
