'use client';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { savePicture, usePictureSrc } from '../../account/settings/ProfilePicture';

/**
 * The owner's own picture at the top of their profile: click it (or drop an image on it) to change
 * it, as on archive.org. Visitors get the plain picture; this is only rendered for the owner.
 */
export function ProfileAvatarEdit(props: { src: string | null; initial: string }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const pic = usePictureSrc(props.src);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function use(file: File | undefined) {
    if (!file || busy) return;
    setError('');
    setBusy(true);
    const r = await savePicture(file);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    pic.set(r.url);
    router.refresh();
  }

  return (
    <div className="profile-avatar-edit">
      <button
        type="button"
        className="profile-avatar profile-avatar-btn"
        data-over={over ? 'true' : undefined}
        aria-label="Change your profile picture"
        title="Change your profile picture"
        disabled={busy}
        onClick={() => input.current?.click()}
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
        {pic.src ? <img src={pic.src} alt="" onError={pic.onError} /> : <span aria-hidden>{props.initial}</span>}
        <span className="profile-avatar-hint" aria-hidden>
          {busy ? 'Saving…' : 'Change'}
        </span>
      </button>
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
      {error ? (
        <p className="profile-avatar-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
