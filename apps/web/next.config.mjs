import { execFileSync } from 'node:child_process';

/** One line from git, or '' where there is no git (a Docker build has no .git). */
function git(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // DEV ONLY: the local dev server is reached over a loopback proxy (e.g. a port forward),
  // so the browser's origin is 127.0.0.1/localhost rather than the server's own host. Next 16
  // blocks cross-origin requests to /_next/* dev resources (HMR, client chunks) by default, which
  // silently breaks client-component hydration. Allow the loopback hosts so dev hydration works.
  // Ignored in production (`next start`/standalone), where assets are same-origin.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  // Self-contained server build for the production Docker image (apps/web/Dockerfile):
  // emits .next/standalone with a minimal node_modules + server.js. The app is
  // server-rendered (force-dynamic) and reads IA_* env at runtime.
  output: 'standalone',
  // The workspace root is above apps/web; point tracing there so standalone output
  // traces the pnpm-linked deps correctly in the monorepo. (Top-level key since Next 15.)
  outputFileTracingRoot: new URL('../../', import.meta.url).pathname,
  // Keep the native Argon2id addon (@node-rs/argon2, used server-side to hash/verify ias3
  // keypair secrets in app/lib/keypair.ts) OUT of the server bundle: it is a prebuilt `.node`
  // binary the bundler cannot parse. This leaves it as a runtime require from node_modules and lets
  // the standalone output trace it. (Top-level key since Next 15; was experimental.serverComponentsExternalPackages.)
  serverExternalPackages: ['@node-rs/argon2'],
  // archive.org's book addresses (`/details/{item}/page/n15/mode/2up`) open the item page; the
  // reader itself reads the page and view out of the address (app/lib/reader-address.ts).
  async rewrites() {
    // Only the reader's own shapes: `/details/{item}/page/clip.mp4` is still a file of the item.
    const leaf = ':leaf(n?\\d{1,6})';
    const mode = ':mode(1up|2up|thumb)';
    return [
      { source: `/details/:identifier/page/${leaf}`, destination: '/details/:identifier' },
      { source: `/details/:identifier/page/${leaf}/mode/${mode}`, destination: '/details/:identifier' },
      { source: `/details/:identifier/mode/${mode}`, destination: '/details/:identifier' },
    ];
  },
  // `env` values are inlined when the image is BUILT. That is exactly what these three are for
  // (which build this is), and NOTHING else may go here: an address put here once froze at its
  // localhost default and made the production web app call 127.0.0.1 instead of the api service.
  // Everything a deployment sets is read from process.env at run time.
  env: {
    IA_BUILD_TIME: new Date().toISOString(),
    IA_BUILD_COMMIT: process.env.IA_BUILD_COMMIT || git('rev-parse', '--short=12', 'HEAD'),
    IA_BUILD_COMMIT_TIME: process.env.IA_BUILD_COMMIT_TIME || git('log', '-1', '--format=%cI'),
  },
};

export default nextConfig;
