'use client';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { MAX_PICTURE_BYTES, PICTURE_SIDE } from '../../lib/picture';

/** Crop the middle square of a chosen image, scale it down, and return it as a small JPEG. */
export async function squareJpeg(file: File): Promise<Blob | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null; // not an image the browser can read
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = PICTURE_SIDE;
  canvas.height = PICTURE_SIDE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#fff'; // a see-through PNG gets a white background, not black
  ctx.fillRect(0, 0, PICTURE_SIDE, PICTURE_SIDE);
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, PICTURE_SIDE, PICTURE_SIDE);
  bitmap.close();
  for (const quality of [0.86, 0.7, 0.5]) {
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality));
    if (blob && blob.size <= MAX_PICTURE_BYTES) return blob;
  }
  return null;
}

/** Shrink a chosen picture and save it as the signed-in person's own. Shared with their profile page. */
export async function savePicture(file: File): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const blob = await squareJpeg(file);
  if (!blob) return { ok: false, error: 'That file could not be used. Choose a JPEG, PNG or WebP picture.' };
  const res = await fetch('/api/profile/picture', {
    method: 'POST',
    headers: { 'content-type': 'image/jpeg' },
    body: blob,
  }).catch(() => null);
  const data = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }) : {};
  if (!res || !res.ok || !data.ok) {
    return { ok: false, error: data.error || 'The picture could not be saved right now. Please try again.' };
  }
  // A data: URL, not a blob: one: the site's Content-Security-Policy allows `img-src data:` but
  // not `blob:`, so a blob: picture would not load and its alt text would show in the circle.
  const url = await new Promise<string | null>((done) => {
    const reader = new FileReader();
    reader.onload = () => done(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => done(null);
    reader.readAsDataURL(blob);
  });
  return { ok: true, url: url ?? '' };
}

/**
 * The picture shown in a round frame: `local` (just chosen, before the page reloads) wins, then the
 * server's address; a picture that does not load falls back to the initial instead of alt text.
 */
export function usePictureSrc(serverSrc: string | null) {
  const [local, setLocal] = useState<string | null | undefined>(undefined);
  const [broken, setBroken] = useState<string | null>(null);
  const [lastServer, setLastServer] = useState(serverSrc);
  if (serverSrc !== lastServer) {
    // The page was refreshed with a new server address: use it from now on.
    setLastServer(serverSrc);
    setLocal(undefined);
  }
  const src = local === undefined ? serverSrc : local;
  return {
    src: src && src !== broken ? src : null,
    has: Boolean(src),
    set: (url: string | null) => {
      setLocal(url || null);
      setBroken(null);
    },
    onError: () => setBroken(src),
  };
}

/**
 * "Change Profile Picture" (archive.org's wording and layout): the round picture, a drop target
 * on it, and "select an image to upload". The picture is cropped and shrunk here in the browser,
 * so the original file never leaves the computer.
 */
export function ProfilePicture(props: { src: string | null; initial: string }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const pic = usePictureSrc(props.src);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function use(file: File | undefined) {
    if (!file) return;
    setError('');
    setBusy(true);
    const r = await savePicture(file);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    pic.set(r.url);
    router.refresh();
  }

  async function remove() {
    setError('');
    setBusy(true);
    const res = await fetch('/api/profile/picture', { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) return setError('The picture could not be removed right now. Please try again.');
    pic.set(null);
    router.refresh();
  }

  return (
    <div className="acct-field">
      <span className="acct-h">Change Profile Picture</span>
      <div className="acct-pic-row">
        <div
          className="acct-pic"
          data-over={over ? 'true' : undefined}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            void use(e.dataTransfer.files[0]);
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {pic.src ? (
            <img src={pic.src} alt="Your profile picture" onError={pic.onError} />
          ) : (
            <span aria-hidden>{props.initial}</span>
          )}
        </div>
        <div className="acct-pic-text">
          <span>
            Drop a new image onto
            <br />
            your picture here or
          </span>
          <button type="button" className="acct-link" disabled={busy} onClick={() => input.current?.click()}>
            {busy ? 'Saving…' : 'select an image to upload'}
          </button>
          {pic.has ? (
            <button type="button" className="acct-link" disabled={busy} onClick={remove}>
              remove picture
            </button>
          ) : null}
        </div>
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          hidden
          aria-label="Profile picture"
          onChange={(e) => {
            void use(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
