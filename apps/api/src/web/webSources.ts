import { Readable } from 'node:stream';
import { ACCESS_RESTRICTED_KEY, ADMIN_ROLES, isRestrictedValue, LOCKED_FILE_KEY } from '@ia-foss/core';
import type { Prisma, PrismaClient } from '@ia-foss/db';
import type { BlobStore } from '../storage/blobStore.js';

/**
 * WARC files in items, shown in the web archive (CONTRACT §11.1).
 *
 * This side decides, again at every pass, which WARC files may be shown, and tells the web archive:
 * a file may be shown when it is the current version of a `.warc`, `.warc.gz` or `.wacz` file, sent by an
 * account trusted to add to the web archive (owner/admin, or given the import permission — checked
 * now, so taking the permission away takes the pages down), in an item that is live, not darkened,
 * and the file is not locked. A private, unlisted or login-only item's pages are not shown to
 * visitors.
 *
 * Every change of what is wanted raises the file's `generation`; the web archive never acts on an
 * older generation after a newer one, so a late message cannot bring back what was taken down.
 * Shown pages must be confirmed within the web archive's lease (10 minutes): if this service stops
 * answering, they go out of view by themselves.
 */

const WARC_NAME = /\.(warc(\.gz)?|wacz)$/i;
const PASS_EVERY_MS = 15_000;
/** Confirm shown files again well within the web archive's 10-minute lease. */
const RENEW_AFTER_MS = 4 * 60_000;
const MAX_SEND_TRIES = 3;
/** After the tries are used up (the web archive kept failing, not refusing), try once an hour. */
const RETRY_LATER_MS = 60 * 60_000;
/** A send with no bytes moving for this long is broken off. */
const SEND_STALL_MS = 2 * 60_000;
/** After the last byte: time for the web archive to check and keep a large file. */
const SEND_ANSWER_MS = 30 * 60_000;

type Desired = 'publish' | 'withdraw' | 'forget';
type Vis = 'public' | 'unlisted' | 'private';

export interface WebSourceDeps {
  prisma: PrismaClient;
  blobStore: BlobStore;
  /** The web archive's internal address, e.g. http://web-engine:8081. */
  webBase: string;
  /** Shared secret sent as `x-ia-internal-token` (unset: none sent; for a development copy). */
  token?: string | undefined;
  fetchImpl?: typeof fetch;
  /** How long a send may go without a byte moving, and wait for the answer after the last one
   *  (defaults SEND_STALL_MS, SEND_ANSWER_MS; shorter in tests). */
  sendStallMs?: number;
  sendAnswerMs?: number;
  log: { info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void };
}

interface Candidate {
  fileId: string;
  itemId: string;
  filename: string;
  revisionId: string;
  sha256: string;
  size: bigint;
  uploadedById: string | null;
  state: string;
  visibility: Vis;
  darkenedAt: Date | null;
}

/** What the item allows now: shown (with this visibility) or not. */
export interface Eligibility {
  revisionId: string;
  itemId: string;
  fileId: string;
  sha256: string;
  size: bigint;
  visibility: Vis;
  filename: string;
}

/**
 * The WARC files that may be shown right now, by revision id. Everything not in here is to be
 * withdrawn (or forgotten, when the revision is no longer the file's current one).
 */
export async function eligibleWarcs(prisma: PrismaClient | Prisma.TransactionClient): Promise<Map<string, Eligibility>> {
  const rows = await prisma.$queryRaw<Candidate[]>`
    SELECT f.id AS "fileId", f."itemId", f.filename, r.id AS "revisionId", r."payloadSha256" AS sha256,
           r.size, r."uploadedById", i.state::text AS state, i.visibility::text AS visibility, i."darkenedAt"
      FROM "items"."item_file" f
      JOIN "items"."file_revision" r ON r.id = f."currentRevisionId"
      JOIN "items"."item" i ON i.id = f."itemId"
     WHERE r.source = 'original' AND r.state = 'complete'
       AND f.filename ~* '\\.(warc(\\.gz)?|wacz)$'`;
  const out = new Map<string, Eligibility>();
  if (rows.length === 0) return out;

  const uploaders = [...new Set(rows.map((r) => r.uploadedById).filter((x): x is string => !!x))];
  const trusted = new Set(
    uploaders.length === 0
      ? []
      : (
          await prisma.user.findMany({
            where: { id: { in: uploaders } },
            select: { id: true, role: true, mayImport: true },
          })
        )
          .filter((u) => (ADMIN_ROLES as readonly string[]).includes(u.role) || u.mayImport === true)
          .map((u) => u.id),
  );
  const itemIds = [...new Set(rows.map((r) => r.itemId))];
  const meta = await prisma.metadataField.findMany({
    where: { itemId: { in: itemIds }, key: { in: [LOCKED_FILE_KEY, ACCESS_RESTRICTED_KEY] } },
    select: { itemId: true, key: true, value: true },
  });
  const locked = new Map<string, Set<string>>();
  const restricted = new Set<string>();
  for (const m of meta) {
    if (m.key === LOCKED_FILE_KEY) {
      const set = locked.get(m.itemId) ?? new Set<string>();
      set.add(m.value);
      locked.set(m.itemId, set);
    } else if (isRestrictedValue(m.value)) restricted.add(m.itemId);
  }

  for (const r of rows) {
    if (!WARC_NAME.test(r.filename)) continue;
    // Who sent it must be trusted now. Revisions from before the sender was recorded are not shown:
    // whose they are cannot be told, and sending the file again records it.
    if (!r.uploadedById || !trusted.has(r.uploadedById)) continue;
    if (r.state !== 'active' || r.darkenedAt) continue;
    if (locked.get(r.itemId)?.has(r.filename)) continue;
    const visibility: Vis = restricted.has(r.itemId) ? 'private' : r.visibility;
    out.set(r.revisionId, {
      revisionId: r.revisionId,
      itemId: r.itemId,
      fileId: r.fileId,
      sha256: r.sha256,
      size: BigInt(r.size),
      visibility,
      filename: r.filename,
    });
  }
  return out;
}

export class WebSourceRunner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private passing: Promise<void> | null = null;
  private again = false;
  private sending = false;
  /** The send loop under way, if any (awaited by tests via quiet()). */
  private sendLoop: Promise<void> | null = null;
  /** The file being sent right now, if any. */
  private inFlight: string | null = null;
  /** When each file was last sent (this process only; a restart may try once more). */
  private readonly lastTry = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: WebSourceDeps) {}

  start(): void {
    this.stopped = false;
    this.kick();
    this.timer = setInterval(() => this.kick(), PASS_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Run a pass now, or right after the one under way (which may have read the item too early). */
  kick(): void {
    if (this.stopped) return;
    if (this.passing) {
      this.again = true;
      return;
    }
    this.passing = this.pass()
      .catch((err) => this.deps.log.warn({ err: String(err) }, 'web sources pass failed'))
      .finally(() => {
        this.passing = null;
        if (this.again) {
          // Not back to back: a long upload asks for a pass with every file.
          this.again = false;
          setTimeout(() => this.kick(), 2_000).unref?.();
        }
      });
  }

  /** One pass: work out what is wanted, tell the web archive what changed, send missing files. */
  async pass(): Promise<void> {
    // Deciding what is wanted happens under one lock: a pass that read the items earlier can never
    // write its older view over a newer pass's (a takedown undone by a stale pass).
    await this.deps.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ia-foss:web-sources'))`;
        await this.decide(tx);
      },
      { timeout: 120_000, maxWait: 120_000 },
    );
    await this.tell();
  }

  private async decide(prisma: Prisma.TransactionClient): Promise<void> {
    const eligible = await eligibleWarcs(prisma);
    const rows = await prisma.webSource.findMany();
    const byRevision = new Map(rows.map((r) => [r.revisionId, r]));

    // New files to show.
    for (const e of eligible.values()) {
      if (byRevision.has(e.revisionId)) continue;
      await prisma.webSource.create({
          data: {
            itemId: e.itemId,
            fileId: e.fileId,
            revisionId: e.revisionId,
            sha256: e.sha256,
            size: e.size,
            visibility: e.visibility,
          },
        });
    }

    // What is wanted now for every file already known.
    const known = await prisma.webSource.findMany();
    const current = known.length
      ? new Set(
          (
            await prisma.itemFile.findMany({
              where: { currentRevisionId: { in: known.map((r) => r.revisionId) } },
              select: { currentRevisionId: true },
            })
          ).map((f) => f.currentRevisionId),
        )
      : new Set<string | null>();
    for (const row of known) {
      const e = eligible.get(row.revisionId);
      let desired: Desired;
      let visibility = row.visibility as Vis;
      if (e) {
        desired = 'publish';
        visibility = e.visibility;
      } else {
        desired = current.has(row.revisionId) ? 'withdraw' : 'forget';
      }
      if (row.desired === 'forget') desired = 'forget'; // a forgotten revision never comes back
      if (desired !== row.desired || visibility !== row.visibility) {
        await prisma.webSource.updateMany({
          where: { id: row.id, generation: row.generation },
          data: { desired, visibility, generation: { increment: 1 }, ...(desired === 'publish' ? {} : { sendTries: 0 }) },
        });
      }
    }

  }

  /** Tell the web archive what changed, and confirm the shown ones whose lease is getting old. */
  private async tell(): Promise<void> {
    const { prisma } = this.deps;
    const now = Date.now();
    const toSync = (await prisma.webSource.findMany()).filter(
      (r) =>
        r.ackGeneration !== r.generation ||
        // Asked again until it answers "gone": it lets go of the file on its own next sweep.
        r.desired === 'forget' ||
        (r.desired === 'publish' && (!r.ackAt || now - r.ackAt.getTime() > RENEW_AFTER_MS)) ||
        ['missing', 'receiving', 'stored', 'indexing', 'unreached'].includes(r.webState),
    );
    const missing: string[] = [];
    for (let at = 0; at < toSync.length; at += 200) {
      const batch = toSync.slice(at, at + 200);
      const answer = await this.call('POST', '/internal/sources/sync', {
        rows: batch.map((r) => ({ id: r.id, generation: r.generation, desired: r.desired, visibility: r.visibility })),
      });
      if (!answer.ok) {
        this.deps.log.warn({ status: answer.status }, 'web archive did not take the sync');
        return;
      }
      const answered = (answer.body as { rows?: Array<Record<string, unknown>> }).rows ?? [];
      for (const a of answered) {
        const id = typeof a.id === 'string' ? a.id : null;
        const row = id ? batch.find((r) => r.id === id) : undefined;
        if (!row || typeof a.state !== 'string') continue;
        if (a.state === 'gone' && row.desired === 'forget') {
          await prisma.webSource.deleteMany({ where: { id: row.id, generation: row.generation } });
          continue;
        }
        const stats = (a.stats ?? {}) as Record<string, unknown>;
        const pages = typeof stats.captures_written === 'number' ? stats.captures_written : undefined;
        await prisma.webSource.updateMany({
          where: { id: row.id, generation: row.generation },
          data: {
            webState: row.webState === 'failed' && a.state === 'missing' ? 'failed' : a.state,
            ackGeneration: row.generation,
            ackAt: new Date(),
            ...(typeof a.note === 'string' ? { note: a.note.slice(0, 500) } : a.state === 'published' ? { note: null } : {}),
            ...(pages !== undefined ? { pages } : {}),
          },
        });
        // "receiving" with nothing on its way from here: a send that broke off (a restart on
        // either side). A new send takes over from it.
        const lost = a.state === 'receiving' && this.inFlight !== row.id;
        // A file the web archive refused (not a WARC, too large) stays refused: this revision is
        // never sent again. Failures on the way (it was down, a send broke off) are tried again.
        const refused = row.webState === 'failed' && a.state === 'missing';
        const mayTry =
          row.sendTries < MAX_SEND_TRIES || now - (this.lastTry.get(row.id) ?? 0) > RETRY_LATER_MS;
        if ((a.state === 'missing' || lost) && !refused && row.desired === 'publish' && mayTry) missing.push(row.id);
      }
    }
    if (missing.length > 0) this.sendFiles(missing);
  }

  /** Send the files the web archive does not have yet, one at a time (they can be large). */
  private sendFiles(ids: string[]): void {
    if (this.sending) return;
    this.sending = true;
    // Awaited by tests (quiet()); here the loop's own errors are logged, never left unhandled.
    this.sendLoop = this.sendAll(ids)
      .catch((err) => this.deps.log.warn({ err: String(err) }, 'the web-source send loop stopped unexpectedly'))
      .finally(() => {
        this.sending = false;
        this.sendLoop = null;
      });
  }

  private async sendAll(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (this.stopped) break;
      const row = await this.deps.prisma.webSource.findUnique({ where: { id } });
      if (!row || row.desired !== 'publish') continue;
      this.inFlight = id;
      try {
        await this.sendFile(row);
      } finally {
        this.inFlight = null;
      }
    }
  }

  /** For tests: wait until no send is under way — including one a just-awaited pass kicked. */
  async quiet(): Promise<void> {
    for (;;) {
      const loop = this.sendLoop;
      if (!loop) return;
      await loop.catch(() => undefined);
    }
  }

  private async sendFile(row: {
    id: string;
    generation: number;
    sha256: string;
    size: bigint;
    visibility: string;
    itemId: string;
    fileId: string;
    sendTries: number;
  }): Promise<void> {
    const { prisma, blobStore } = this.deps;
    this.lastTry.set(row.id, Date.now());
    // The row can be gone (its file replaced, the item deleted) or re-decided between the pass and
    // this send: mark by id + generation, so a send that read the row earlier cannot write over a
    // newer pass's decision, and a vanished row is a silent no-op instead of an unhandled rejection.
    await prisma.webSource.updateMany({
      where: { id: row.id, generation: row.generation },
      data: { sendTries: row.sendTries >= MAX_SEND_TRIES ? MAX_SEND_TRIES : { increment: 1 }, webState: 'receiving' },
    });
    const [item, file] = await Promise.all([
      prisma.item.findUnique({ where: { id: row.itemId }, select: { identifier: true } }),
      prisma.itemFile.findUnique({ where: { id: row.fileId }, select: { filename: true } }),
    ]);
    const q = new URLSearchParams({
      generation: String(row.generation),
      identifier: item?.identifier ?? '',
      filename: file?.filename ?? '',
      visibility: row.visibility,
    });
    let status = 0;
    let note: string | null = null;
    // Broken off when no bytes move for a while, or the answer takes too long after the last one,
    // so one stuck send never holds up the others.
    const stallMs = this.deps.sendStallMs ?? SEND_STALL_MS;
    const answerMs = this.deps.sendAnswerMs ?? SEND_ANSWER_MS;
    const abort = new AbortController();
    let timer = setTimeout(() => abort.abort(), stallMs);
    const restart = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), ms);
    };
    try {
      const source = await blobStore.get(row.sha256);
      source.on('data', () => restart(stallMs));
      source.on('end', () => restart(answerMs));
      const body = Readable.toWeb(source) as ReadableStream;
      const res = await (this.deps.fetchImpl ?? fetch)(
        `${this.deps.webBase}/internal/sources/${encodeURIComponent(row.id)}/file?${q}`,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': row.size.toString(),
            'x-sha256': row.sha256,
            ...(this.deps.token ? { 'x-ia-internal-token': this.deps.token } : {}),
          },
          body,
          duplex: 'half',
          signal: abort.signal,
        } as RequestInit,
      );
      status = res.status;
      const out = (await res.json().catch(() => ({}))) as { state?: string; error?: string };
      if (res.ok && out.state) {
        await prisma.webSource.updateMany({ where: { id: row.id, generation: row.generation }, data: { webState: out.state, note: null } });
        return;
      }
      note = out.error ?? `the web archive answered ${res.status}`;
    } catch (err) {
      note = abort.signal.aborted
        ? 'sending the file to the web archive stopped moving'
        : `could not reach the web archive (${err instanceof Error ? err.message : String(err)})`;
    } finally {
      clearTimeout(timer);
    }
    this.deps.log.warn({ id: row.id, status, note }, 'sending a WARC to the web archive failed');
    await prisma.webSource.updateMany({
      where: { id: row.id, generation: row.generation },
      data: { webState: status === 400 || status === 413 ? 'failed' : 'missing', note: note?.slice(0, 500) ?? null },
    });
  }

  private async call(method: string, path: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
    try {
      const res = await (this.deps.fetchImpl ?? fetch)(`${this.deps.webBase}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(this.deps.token ? { 'x-ia-internal-token': this.deps.token } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
    } catch {
      return { ok: false, status: 0, body: {} };
    }
  }
}
