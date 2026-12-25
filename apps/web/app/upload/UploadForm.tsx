'use client';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { CirclePlus, CircleX, File as FileIcon } from 'lucide-react';
import Link from 'next/link';
import { DescriptionEditor } from '../components/DescriptionEditor';
import {
  MEDIATYPES,
  VISIBILITIES,
  type UploadPreset,
  type UploadVisibility,
} from '../lib/upload-preset';
import { mediaType } from '../lib/media';
import { communityCollectionFor } from '../lib/collection-create';
import { slugify } from '../lib/slug';
import { CollectionPicker, type CollectionChoice } from './CollectionPicker';
import { LICENSES } from '../lib/item-edit';

/**
 * Browser upload form (client). The archive.org 2013 beta-uploader "preset metadata" surface:
 * a metadata form whose fields are seeded from URL-query presets (parsed server-side and passed in
 * as `preset`), plus a file picker. On submit it POSTs a multipart form to the same-origin
 * `/api/upload` proxy — which recovers the user's ias3 secret server-side and performs the real
 * `LOW`-authed PUT — then links to the created item's `/details/{id}` page. No secret ever touches
 * the browser; this component only drives a same-origin, cookie-authenticated POST.
 *
 * Styling reuses the shared globals.css form classes (`form-card`, `form-row`, `btn`, …); the few
 * bits those classes don't cover (textarea, repeatable rows, progress bar) use inline styles,
 * keeping all changes inside the upload slice (globals.css is out of scope).
 */

interface UploadResult {
  ok: boolean;
  identifier?: string;
  detailsUrl?: string;
  error?: string;
  /** The address is taken by an item this person may change: where its files are added. */
  editUrl?: string;
}

const hintStyle: CSSProperties = { fontWeight: 400, fontSize: 12, color: 'var(--ia-muted)' };
const inputStyle: CSSProperties = {
  border: '1px solid var(--ia-border)',
  borderRadius: 7,
  padding: '9px 12px',
  fontSize: 15,
  fontWeight: 400,
  background: '#fff',
  color: 'var(--ia-text)',
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
};

function fileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u += 1;
  }
  return `${u === 0 ? n : n.toFixed(1)} ${units[u]}`;
}

function Hint({ children }: { children: React.ReactNode }) {
  return <span style={hintStyle}>{children}</span>;
}

/** Repeatable text-list field (subject/collection): seeded from the preset, add/remove rows. */
function ListField(props: {
  legend: string;
  hint: string;
  placeholder: string;
  values: string[];
  onChange: (values: string[]) => void;
  /** Values to suggest while typing (the value is what is stored, the label explains it). */
  options?: readonly { value: string; label: string }[];
  /** Extra line under the rows. */
  note?: React.ReactNode;
  /** Inside a labelled row: no heading of its own. */
  bare?: boolean;
}) {
  const listId = props.options?.length ? `upload-${props.legend.toLowerCase()}-options` : undefined;
  const rows = props.values.length ? props.values : [''];
  const set = (i: number, v: string) => props.onChange(rows.map((r, j) => (j === i ? v : r)));
  const add = () => props.onChange([...rows, '']);
  const remove = (i: number) =>
    props.onChange(rows.length <= 1 ? [''] : rows.filter((_, j) => j !== i));
  return (
    <fieldset
      aria-label={props.bare ? props.legend : undefined}
      style={{ border: 'none', padding: 0, margin: 0, display: 'grid', gap: 6, minWidth: 0 }}
    >
      {props.bare ? null : (
        <legend style={{ fontSize: 13, fontWeight: 600, color: '#444', padding: 0 }}>{props.legend}</legend>
      )}
      {rows.map((value, i) => (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }} key={i}>
          <input
            type="text"
            value={value}
            placeholder={props.placeholder}
            onChange={(e) => set(i, e.target.value)}
            style={props.bare ? undefined : inputStyle}
            list={listId}
            aria-label={rows.length > 1 ? `${props.legend} ${i + 1}` : props.legend}
          />
          {props.bare && rows.length === 1 && !value ? null : (
            <button
              type="button"
              className={props.bare ? 'upload-list-remove' : 'btn'}
              onClick={() => remove(i)}
              aria-label={`Remove ${props.legend.toLowerCase()} ${i + 1}`}
            >
              {props.bare ? <CircleX size={15} aria-hidden /> : '−'}
            </button>
          )}
        </div>
      ))}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" className={props.bare ? 'upload-list-add' : 'btn'} onClick={add}>
          + Add {props.bare ? 'another' : props.legend.toLowerCase()}
        </button>
        <Hint>{props.hint}</Hint>
      </div>
      {listId ? (
        <datalist id={listId}>
          {props.options!.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </datalist>
      ) : null}
      {props.note ? <Hint>{props.note}</Hint> : null}
    </fieldset>
  );
}

/** The picker's value for "a licence not in the list"; never stored. */
const OTHER_LICENSE = '__other__';

const VISIBILITY_NOTE: Record<UploadVisibility, string> = {
  public: 'Public: listed in search and open to everyone.',
  unlisted: 'Unlisted: not in search or collections; anyone with the link can open it.',
  private: 'Private: only you can open it.',
};

export function UploadForm({
  preset,
  visibilities = VISIBILITIES,
  collectionChoices = [],
}: {
  preset: UploadPreset;
  /** The visibilities this archive lets people choose (the first is the default). */
  visibilities?: readonly UploadVisibility[];
  /** Collections offered in the Collection search (the server checks the choice again). */
  collectionChoices?: readonly CollectionChoice[];
}) {
  const [title, setTitle] = useState(preset.title);
  const [identifier, setIdentifier] = useState(preset.identifier);
  const [description, setDescription] = useState(preset.description);
  const [creator, setCreator] = useState(preset.creator);
  const [date, setDate] = useState(preset.date);
  const [mediatype, setMediatype] = useState(preset.mediatype || 'data');
  const [licenseurl, setLicenseurl] = useState(preset.licenseurl);
  // Licence picker, as in the metadata editor: a listed licence, none, or another licence's address.
  const [otherLicense, setOtherLicense] = useState(
    () => preset.licenseurl.trim() !== '' && !LICENSES.some((l) => l.url === preset.licenseurl.trim()),
  );
  const [language, setLanguage] = useState(preset.language);
  const [visibility, setVisibility] = useState<UploadVisibility>(preset.visibility);
  const [subjects, setSubjects] = useState<string[]>(preset.subjects);
  const [collections, setCollections] = useState<string[]>(preset.collections);
  const [files, setFiles] = useState<File[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** archive.org shows only the drop area until files are chosen; the details come after. Once
   *  shown they stay, so removing the last file does not hide what was typed. */
  const [started, setStarted] = useState(false);
  /** Where the item's page will be, shown in front of the identifier (known in the browser only). */
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);

  /** Add chosen or dropped files; a file with a name already in the list replaces that one. */
  function addFiles(added: File[]): void {
    if (added.length === 0) return;
    setStarted(true);
    setFiles((all) => [...all.filter((f) => !added.some((a) => a.name === f.name)), ...added]);
    // archive.org fills the title from the first file's name when none was typed yet.
    if (!title.trim() && !identifier.trim() && files.length === 0) {
      setTitle(added[0]!.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim());
    }
  }

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [errorLink, setErrorLink] = useState('');
  const [result, setResult] = useState<UploadResult | null>(null);

  function buildFormData(): FormData {
    const fd = new FormData();
    fd.set('title', title);
    if (identifier.trim()) fd.set('identifier', identifier.trim());
    fd.set('description', description);
    fd.set('creator', creator);
    fd.set('date', date);
    fd.set('mediatype', mediatype);
    fd.set('licenseurl', licenseurl);
    fd.set('language', language);
    fd.set('visibility', visibility);
    for (const s of subjects) if (s.trim()) fd.append('subject', s.trim());
    for (const c of collections) if (c.trim()) fd.append('collection', c.trim());
    for (const file of files) fd.append('file', file);
    return fd;
  }

  // XMLHttpRequest (not fetch) so we can show real upload progress. Same-origin POST ⇒ the session
  // cookie flows automatically; we never set an Authorization header here.
  function send(fd: FormData): Promise<UploadResult & { status: number }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');
      xhr.responseType = 'text';
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) setProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        let body: UploadResult;
        try {
          body = JSON.parse(xhr.responseText) as UploadResult;
        } catch {
          body = { ok: false, error: `Unexpected server response (HTTP ${xhr.status}).` };
        }
        resolve({ ...body, status: xhr.status });
      };
      xhr.onerror = () => reject(new Error('Network error during upload.'));
      xhr.send(fd);
    });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setErrorLink('');
    setResult(null);
    if (files.length === 0) {
      setError('Choose at least one file to upload.');
      return;
    }
    if (date.trim() && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(date.trim())) {
      setError('Write the date as YYYY-MM-DD (a year alone, or a year and month, also works).');
      return;
    }
    if (!title.trim() && !identifier.trim()) {
      setError('Enter a title (or an explicit identifier) for your item.');
      return;
    }
    setBusy(true);
    setProgress(0);
    try {
      const r = await send(buildFormData());
      setBusy(false);
      if (!r.ok) {
        setError(r.error || `Upload failed (HTTP ${r.status}).`);
        if (r.editUrl?.startsWith('/edit/')) setErrorLink(r.editUrl);
        return;
      }
      setResult(r);
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Upload failed.');
    }
  }

  if (result?.ok && result.detailsUrl) {
    return (
      <section className="upload-card upload-done" role="status">
        <h2>Item created</h2>
        <p>
          Your item <code>{result.identifier}</code> was created and your files were uploaded.
        </p>
        <div className="form-actions">
          <Link href={result.detailsUrl} className="btn btn-primary">
            View item
          </Link>
          <button
            type="button"
            className="btn"
            onClick={() => {
              // A new item starts from what the page was opened with, not from the last one: a
              // kept identifier would send the next files into the item just made.
              setTitle(preset.title);
              setIdentifier(preset.identifier);
              setDescription(preset.description);
              setCreator(preset.creator);
              setDate(preset.date);
              setMediatype(preset.mediatype || 'data');
              setLicenseurl(preset.licenseurl);
              setOtherLicense(
                preset.licenseurl.trim() !== '' && !LICENSES.some((l) => l.url === preset.licenseurl.trim()),
              );
              setLanguage(preset.language);
              setVisibility(preset.visibility);
              setSubjects(preset.subjects);
              setCollections(preset.collections);
              setError('');
              setResult(null);
              setFiles([]);
              setProgress(0);
              setStarted(false);
            }}
          >
            Upload another
          </button>
        </div>
      </section>
    );
  }

  const dropHandlers = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(true);
    },
    onDragLeave: () => setDragOver(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      addFiles(Array.from(e.dataTransfer.files));
    },
  };
  const picker = (
    <input
      ref={fileInput}
      type="file"
      multiple
      hidden
      aria-label="Files to upload"
      onChange={(e) => {
        addFiles(e.target.files ? Array.from(e.target.files) : []);
        e.target.value = ''; // so choosing the same file again is noticed
      }}
    />
  );
  const problem = error ? (
    <p className="form-error" role="alert">
      {error}
      {errorLink ? (
        <>
          {' '}
          <Link href={errorLink}>Add files to that item</Link>
        </>
      ) : null}
    </p>
  ) : null;

  // archive.org's first step: a heading, a few lines, and one large area to drop files on.
  if (!started) {
    return (
      <form className="upload-start" onSubmit={submit} noValidate>
        <h1 className="upload-start-title">Upload files</h1>
        <p className="upload-start-lead">
          Add your files, describe them, choose who can see them, and publish.
          <br />
          Your item gets its own page and shows up in <Link href="/search">Search</Link>.
        </p>
        {problem}
        <div className="upload-drop" data-over={dragOver ? 'true' : undefined} {...dropHandlers}>
          <p className="upload-drop-lead">Drag &amp; Drop files here or</p>
          <button type="button" className="upload-drop-btn" onClick={() => fileInput.current?.click()}>
            Choose files to upload
          </button>
          {picker}
        </div>
      </form>
    );
  }

  const row = (label: string, field: React.ReactNode, opts: { required?: boolean; done?: boolean } = {}) => (
    <div className="upload-row">
      <span className="upload-row-label" data-required={opts.required ? '' : undefined}>
        {label}
        {opts.required ? <b aria-hidden> *</b> : null}
      </span>
      <div className="upload-row-field">{field}</div>
      <span className="upload-row-tick" data-done={opts.done ? '' : undefined} aria-hidden>
        ✓
      </span>
    </div>
  );
  const slug = identifier.trim();

  // The second step, laid out as archive.org's: what describes the item on the left, in three
  // panels; the files on the right, in a panel that takes more files.
  return (
    <form className="upload-form" onSubmit={submit} noValidate>
      <h1 className="sr-only">Upload files</h1>
      {problem}
      <div className="upload-cols">
        <div className="upload-info">
          <section className="upload-panel">
            <h2>Required Information</h2>
            {row(
              'Item Title',
              <input
                type="text"
                aria-label="Item title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="My item's title"
                autoFocus
              />,
              { required: true, done: title.trim() !== '' || slug !== '' },
            )}
            {row(
              'Page URL',
              <span className="upload-url">
                <span className="upload-url-base">{origin}/details/</span>
                <input
                  type="text"
                  aria-label="Identifier: the last part of the item's address"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  // As on archive.org, the address made from the title shows until one is typed.
                  placeholder={slugify(title) || 'made from the title'}
                />
              </span>,
              { required: true, done: title.trim() !== '' || slug !== '' },
            )}
            {row(
              'Description',
              <DescriptionEditor
                value={description}
                onChange={setDescription}
                placeholder="Add a description of the item page"
              />,
              { done: description.trim() !== '' },
            )}
            {row(
              'Subject Tags',
              <ListField
                bare
                legend="Subject"
                hint="Keywords / tags — one per row"
                placeholder="e.g. history"
                values={subjects}
                onChange={setSubjects}
              />,
              { done: subjects.some((v) => v.trim() !== '') },
            )}
            {row(
              'Collection',
              <>
                <CollectionPicker
                  choices={collectionChoices}
                  values={collections}
                  onChange={setCollections}
                  placeholder="Search for a collection"
                />
                <Hint>
                  Leave this empty and your item goes into {communityCollectionFor(mediatype).title}.{' '}
                  <Link href="/create-collection">Create a collection</Link>
                </Hint>
              </>,
              { done: collections.some((v) => v.trim() !== '') },
            )}
          </section>

          <section className="upload-panel" data-tone="soft">
            <h2>Recommended Information</h2>
            {row(
              'Creator',
              <input type="text" aria-label="Creator" value={creator} onChange={(e) => setCreator(e.target.value)} placeholder="Creator of the content" />,
              { done: creator.trim() !== '' },
            )}
            {row(
              'Date',
              // A text box, not the browser's date picker: that shows the visitor's own date order
              // (often mm/dd/yyyy), and a year alone or a year and month are valid dates here too.
              <input
                type="text"
                aria-label="Date the work was created or published, YYYY-MM-DD"
                inputMode="numeric"
                placeholder="YYYY-MM-DD (a year alone also works)"
                pattern="\d{4}(-\d{2}(-\d{2})?)?"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />,
              { done: date.trim() !== '' },
            )}
            {row(
              'Language',
              <input type="text" aria-label="Language of the work" value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="Language of the work, e.g. eng" />,
              { done: language.trim() !== '' },
            )}
            {row(
              'License',
              <>
                <select
                  aria-label="License"
                  value={otherLicense ? OTHER_LICENSE : licenseurl}
                  onChange={(e) => {
                    const v = e.target.value;
                    setOtherLicense(v === OTHER_LICENSE);
                    setLicenseurl(v === OTHER_LICENSE ? '' : v);
                  }}
                >
                  <option value="">No license selected</option>
                  {LICENSES.map((l) => (
                    <option key={l.url} value={l.url}>
                      {l.label}
                    </option>
                  ))}
                  <option value={OTHER_LICENSE}>Other (enter its web address)</option>
                </select>
                {otherLicense ? (
                  <input
                    type="url"
                    aria-label="Web address of the license"
                    value={licenseurl}
                    onChange={(e) => setLicenseurl(e.target.value)}
                    placeholder="https://…"
                    autoFocus
                  />
                ) : null}
              </>,
              { done: licenseurl.trim() !== '' },
            )}
          </section>

          <section className="upload-panel" data-tone="soft">
            <h2>Additional Information</h2>
            {row(
              'Media type',
              <select aria-label="Media type" value={mediatype} onChange={(e) => setMediatype(e.target.value)}>
                {MEDIATYPES.map((m) => (
                  <option key={m} value={m}>
                    {mediaType(m).label}
                  </option>
                ))}
              </select>,
              { done: true },
            )}
            {row(
              'Visibility',
              visibilities.length > 1 ? (
                <>
                  <select aria-label="Visibility" value={visibility} onChange={(e) => setVisibility(e.target.value as UploadVisibility)}>
                    {visibilities.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <Hint>{VISIBILITY_NOTE[visibility]}</Hint>
                </>
              ) : (
                <span>
                  {VISIBILITY_NOTE[visibility]} Everything on this archive is {visibility}.
                </span>
              ),
              { done: true },
            )}
          </section>
        </div>

        <aside className="upload-files-panel" data-over={dragOver ? 'true' : undefined} {...dropHandlers}>
          <p className="upload-files-head">
            Drag and Drop More Files Here or{' '}
            <button type="button" className="upload-files-add" onClick={() => fileInput.current?.click()}>
              <CirclePlus size={14} aria-hidden /> Select files to add
            </button>
          </p>
          {picker}
          <table className="upload-files" aria-label="Files to upload">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Size</th>
                <th scope="col">
                  <span aria-hidden>x</span>
                  <span className="sr-only">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {files.length === 0 ? (
                <tr>
                  <td colSpan={3} className="upload-files-none">
                    No files yet.
                  </td>
                </tr>
              ) : (
                files.map((f) => (
                  <tr key={f.name}>
                    <td className="upload-file-name">
                      <FileIcon size={13} aria-hidden /> {f.name}
                    </td>
                    <td className="upload-file-size">{fileSize(f.size)}</td>
                    <td>
                      <button type="button" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => setFiles((all) => all.filter((x) => x !== f))}>
                        <CircleX size={15} aria-hidden />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </aside>
      </div>

      {busy ? (
        <div className="upload-progress" aria-live="polite">
          <div className="upload-progress-bar">
            <div style={{ width: `${progress}%` }} />
          </div>
          <Hint>{progress < 100 ? `Uploading… ${progress}%` : 'Finishing on the server…'}</Hint>
        </div>
      ) : null}

      <div className="upload-go">
        <button type="submit" className="upload-go-btn" disabled={busy}>
          {busy ? 'Uploading…' : 'Upload and Create Your Item'}
        </button>
        <Link href="/">Cancel</Link>
      </div>
    </form>
  );
}
