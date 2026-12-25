/** The A-S4-sandboxed replay `<iframe>` — the single source of truth for the isolation posture
 *  (CONTRACT §5 / replay-security §3). Shared by the single-capture {@link ReplayFrame} shell and the
 *  side-by-side diff view so neither can drift from the other.
 *
 *  SECURITY — do not weaken:
 *  - `sandbox` deliberately OMITS `allow-same-origin`, forcing the framed document into an opaque
 *    origin: hostile archived JS can't touch replay-origin cookies/storage or reach the parent frame.
 *    `allow-scripts` is required for faithful replay; the two are only dangerous TOGETHER WITH
 *    `allow-same-origin`, which is never granted.
 *  - `allow-downloads`: a link in an archived page to a file browsers save (.rar, .exe, .avi)
 *    downloads it, as on web.archive.org; without it the click silently does nothing.
 *  - `referrerPolicy="no-referrer"` so the app URL never leaks to archived subresource fetches.
 *  - `key={src}` remounts the frame per capture: on a soft (client-side) nav React would otherwise
 *    reuse the same DOM node and a bare `src` change doesn't reliably reload a sandboxed frame.
 *  Nothing here reaches into the framed document. The single-capture shell listens to what the
 *  frame reports about its own address (ReplayShell); that is the only cross-frame traffic.
 */

const SANDBOX = 'allow-scripts allow-forms allow-popups allow-pointer-lock allow-presentation allow-downloads';

export function ReplaySandboxFrame({
  src,
  title,
  className = 'wb-replay-frame',
  frameRef,
}: {
  src: string;
  title: string;
  className?: string;
  frameRef?: React.Ref<HTMLIFrameElement>;
}) {
  return (
    <iframe
      ref={frameRef}
      key={src}
      className={className}
      src={src}
      title={title}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      allow="autoplay; fullscreen"
    />
  );
}
