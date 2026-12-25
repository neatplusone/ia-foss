/** Header that names the visitor to the items service; it believes it only from our own network. */
export const VISITOR_HEADER = 'x-ia-client-ip';

const ADDRESS = /^[0-9a-fA-F:.]{2,45}$/;

/**
 * The visitor's address as the edge proxy reported it. The proxy sets `x-ia-client-ip` itself
 * (overwriting anything the visitor sent), so that is preferred; without the proxy (development)
 * the usual forwarding headers are the best available. Anything that is not an address is ignored.
 */
export function visitorAddress(h: { get(name: string): string | null }): string | undefined {
  const candidates = [
    h.get(VISITOR_HEADER),
    h.get('x-forwarded-for')?.split(',')[0],
    h.get('x-real-ip'),
  ];
  for (const c of candidates) {
    const v = c?.trim();
    if (v && ADDRESS.test(v)) return v;
  }
  return undefined;
}

/** The visitor behind the request being handled, or undefined outside a request. */
export async function currentVisitor(): Promise<string | undefined> {
  try {
    // Loaded on demand so modules shared with the browser can import this file safely.
    const { headers } = await import('next/headers');
    return visitorAddress(await headers());
  } catch {
    return undefined; // not handling a request (start-up, background work)
  }
}

/**
 * `fetch` for the items service that says which visitor the call is made for, so the service can
 * hold each visitor to their own request allowance. Every call the web app makes while answering
 * a visitor MUST go through this; a call that names no visitor is treated as the archive's own
 * housekeeping and is not limited.
 */
export async function itemsFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const visitor = await currentVisitor();
  if (!visitor) return fetch(input, init);
  const merged = new Headers(init.headers);
  merged.set(VISITOR_HEADER, visitor);
  return fetch(input, { ...init, headers: merged });
}
