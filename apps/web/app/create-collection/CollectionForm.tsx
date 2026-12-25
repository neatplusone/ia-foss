'use client';
import { useState, type CSSProperties } from 'react';
import Link from 'next/link';
import { DescriptionEditor } from '../components/DescriptionEditor';
import {
  IMAGE_ACCEPT,
  MAX_TITLE_LENGTH,
  identifierProblem,
  imageProblem,
  suggestIdentifier,
} from '../lib/collection-create';

/**
 * The "Create a collection" form (client): title, identifier (suggested from the title until the
 * member types their own), description and an optional picture. Posts to the same-origin
 * `/api/collections`; styled with the shared form classes the upload form uses.
 */
interface CreateResult {
  ok: boolean;
  identifier?: string;
  detailsUrl?: string;
  error?: string;
}

const hintStyle: CSSProperties = { fontWeight: 400, fontSize: 12, color: 'var(--ia-muted)' };

export function CollectionForm({ profileHref }: { profileHref: string | null }) {
  const [title, setTitle] = useState('');
  const [identifier, setIdentifier] = useState('');
  /** Once the member edits the identifier it stops following the title. */
  const [identifierTouched, setIdentifierTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [image, setImage] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CreateResult | null>(null);

  const shownIdentifier = identifierTouched ? identifier : suggestIdentifier(title);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (!title.trim()) {
      setError('Give your collection a title.');
      return;
    }
    const id = shownIdentifier.trim();
    const problem = id ? identifierProblem(id) : 'Enter an identifier for your collection.';
    if (problem) {
      setError(problem);
      return;
    }
    if (image) {
      const bad = imageProblem(image);
      if (bad) {
        setError(bad);
        return;
      }
    }
    const fd = new FormData();
    fd.set('title', title);
    fd.set('identifier', id);
    fd.set('description', description);
    if (image) fd.set('image', image);
    setBusy(true);
    try {
      const res = await fetch('/api/collections', { method: 'POST', body: fd });
      let body: CreateResult;
      try {
        body = (await res.json()) as CreateResult;
      } catch {
        body = { ok: false, error: 'The archive gave an unexpected answer. Please try again.' };
      }
      if (body.ok || body.detailsUrl) setResult(body);
      else setError(body.error || 'Your collection could not be created. Please try again.');
    } catch {
      setError('The archive could not be reached. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  if (result?.detailsUrl) {
    return (
      <section className="upload-card" role="status">
        <h2>Collection created</h2>
        {result.ok ? (
          <p>
            Your collection <code>{result.identifier}</code> is ready. To put one of your items in
            it, open the item, choose Edit, and add <code>{result.identifier}</code> under
            Collections. New uploads can name it in the Collection field of the upload form.
          </p>
        ) : (
          <p>{result.error}</p>
        )}
        <div className="form-actions">
          <Link href={result.detailsUrl} className="btn btn-primary">
            View collection
          </Link>
          <Link
            href={`/upload?collection=${encodeURIComponent(result.identifier ?? '')}`}
            className="btn"
          >
            Upload into it
          </Link>
          {profileHref ? (
            <Link href={profileHref} className="btn">
              My collections
            </Link>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <form className="form-card" onSubmit={submit} noValidate>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <label>
        Title
        <input
          type="text"
          value={title}
          maxLength={MAX_TITLE_LENGTH}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Old Radio Shows"
          required
        />
      </label>

      <label>
        Identifier
        <input
          type="text"
          value={shownIdentifier}
          maxLength={100}
          onChange={(e) => {
            setIdentifierTouched(true);
            setIdentifier(e.target.value);
          }}
          placeholder="e.g. old-radio-shows"
          spellCheck={false}
          autoCapitalize="none"
        />
        <span style={hintStyle}>
          The collection&rsquo;s permanent name in its address. It cannot be changed later.
          Letters, digits, dots, hyphens and underscores; at least 3 characters.
        </span>
      </label>

      <div className="desc-field">
        <span id="collection-description-label">Description</span>
        <DescriptionEditor
          value={description}
          onChange={setDescription}
          labelledBy="collection-description-label"
          placeholder="What belongs in this collection?"
        />
      </div>

      <label>
        Image <span style={hintStyle}>(optional)</span>
        <input
          type="file"
          accept={IMAGE_ACCEPT}
          onChange={(e) => setImage(e.target.files?.[0] ?? null)}
        />
        <span style={hintStyle}>
          Shown as the collection&rsquo;s picture. JPEG, PNG, GIF or WebP, up to 10 MB.
        </span>
      </label>

      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Creating…' : 'Create collection'}
        </button>
        <Link href="/upload" className="btn">
          Cancel
        </Link>
      </div>
    </form>
  );
}
