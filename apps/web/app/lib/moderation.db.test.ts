import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ia-foss/db';
import { listTakedowns, moderateTakedown } from './moderation';

/**
 * DB-backed proof for the moderation workflow (slice g; CONTRACT §6 `items.takedown`, D27). Drives
 * the plain `moderateTakedown` / `listTakedowns` functions the role-gated `/api/moderation` route
 * calls, against Postgres:
 *   - UPHOLD darkens the item (`darkenedAt` set) + `Takedown.status=upheld` + records the actor,
 *   - REJECT marks the report rejected and leaves the item LIVE,
 *   - REVERT un-darkens an upheld takedown (clears `darkenedAt`),
 *   - illegal transitions / unknown ids / item-less reports return the expected outcome,
 *   - D27: upholding item A's takedown does NOT darken item B that shares A's identical blob.
 *
 * Gated on `ITEMS_TEST_DATABASE_URL` exactly like the other DB suites: unset ⇒ skipped so the default
 * (no-DB) `vitest run` stays green; set ⇒ a hard guard refuses any DB not ending in `_test`.
 *
 * Run (inside the project's dev container):
 *   ITEMS_TEST_DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items_test" \
 *     pnpm exec vitest run app/lib/moderation.db.test.ts
 */
const TEST_DB_URL = process.env.ITEMS_TEST_DATABASE_URL;

if (TEST_DB_URL) {
  const name = new URL(TEST_DB_URL).pathname.replace(/^\//, '').replace(/\?.*$/, '');
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive DB tests against "${name}": the database name must end in _test.`,
    );
  }
}

const describeDb = TEST_DB_URL ? describe : describe.skip;
const ACTOR = 'mod-actor-1';

describeDb('moderation workflow (slice g, D27)', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE items.item, items.item_file, items.file_revision, items.metadata_field, ' +
        'items.takedown, items.audit_log RESTART IDENTITY CASCADE;',
    );
  });

  /** Create a public item with one complete file revision pointing at `sha256`. Returns the item id. */
  async function makeItem(identifier: string, sha256: string): Promise<string> {
    const item = await prisma.item.create({
      data: { identifier, mediatype: 'data', state: 'active', visibility: 'public' },
    });
    const file = await prisma.itemFile.create({ data: { itemId: item.id, filename: 'f.bin' } });
    const rev = await prisma.fileRevision.create({
      data: {
        itemId: item.id,
        fileId: file.id,
        revision: 1,
        source: 'original',
        payloadSha256: sha256,
        md5: 'm',
        sha1: 's',
        size: 10n,
        state: 'complete',
      },
    });
    await prisma.itemFile.update({ where: { id: file.id }, data: { currentRevisionId: rev.id } });
    return item.id;
  }

  async function makeTakedown(itemId: string | null, target: string): Promise<string> {
    const t = await prisma.takedown.create({
      data: { itemId, target, reason: 'copyright', status: 'open' },
    });
    return t.id;
  }

  async function darkenedAt(identifier: string): Promise<Date | null> {
    const row = await prisma.item.findUniqueOrThrow({ where: { identifier }, select: { darkenedAt: true } });
    return row.darkenedAt;
  }

  it('UPHOLD darkens the item + sets status=upheld + records the actor + writes an audit log', async () => {
    const itemId = await makeItem('up-item', 'sha-up');
    const tId = await makeTakedown(itemId, 'up-item');

    expect(await moderateTakedown(tId, 'uphold', ACTOR, prisma)).toBe('upheld');

    expect(await darkenedAt('up-item')).toBeInstanceOf(Date);
    const t = await prisma.takedown.findUniqueOrThrow({ where: { id: tId } });
    expect(t.status).toBe('upheld');
    expect(t.actor).toBe(ACTOR);
    const log = await prisma.auditLog.findFirst({ where: { action: 'takedown.uphold', target: 'up-item' } });
    expect(log?.actor).toBe(ACTOR);
  });

  it('REJECT marks the report rejected and leaves the item LIVE', async () => {
    const itemId = await makeItem('rej-item', 'sha-rej');
    const tId = await makeTakedown(itemId, 'rej-item');

    expect(await moderateTakedown(tId, 'reject', ACTOR, prisma)).toBe('rejected');

    expect(await darkenedAt('rej-item')).toBeNull(); // still live
    const t = await prisma.takedown.findUniqueOrThrow({ where: { id: tId } });
    expect(t.status).toBe('rejected');
    expect(t.actor).toBe(ACTOR);
  });

  it('REVERT un-darkens an upheld takedown (clears darkenedAt)', async () => {
    const itemId = await makeItem('rev-item', 'sha-rev');
    const tId = await makeTakedown(itemId, 'rev-item');
    await moderateTakedown(tId, 'uphold', ACTOR, prisma);
    expect(await darkenedAt('rev-item')).toBeInstanceOf(Date);

    expect(await moderateTakedown(tId, 'revert', 'mod-2', prisma)).toBe('reverted');
    expect(await darkenedAt('rev-item')).toBeNull(); // restored
    const t = await prisma.takedown.findUniqueOrThrow({ where: { id: tId } });
    expect(t.status).toBe('rejected');
    expect(t.actor).toBe('mod-2');
  });

  it('REVERT on a non-upheld takedown is an invalid transition (item untouched)', async () => {
    const itemId = await makeItem('open-item', 'sha-open');
    const tId = await makeTakedown(itemId, 'open-item');
    expect(await moderateTakedown(tId, 'revert', ACTOR, prisma)).toBe('invalid');
    expect(await darkenedAt('open-item')).toBeNull();
  });

  it('an unknown takedown id → not-found; an item-less report cannot be upheld → no-item', async () => {
    expect(await moderateTakedown('does-not-exist', 'uphold', ACTOR, prisma)).toBe('not-found');
    const urlOnly = await makeTakedown(null, 'http://example.test/page');
    expect(await moderateTakedown(urlOnly, 'uphold', ACTOR, prisma)).toBe('no-item');
  });

  it('D27 — upholding item A does NOT darken item B that shares A’s identical blob', async () => {
    const SHARED = 'sha-shared-blob';
    await makeItem('item-a', SHARED);
    await makeItem('item-b', SHARED); // SAME payloadSha256 → identical payload/blob
    const tA = await makeTakedown((await prisma.item.findUniqueOrThrow({ where: { identifier: 'item-a' } })).id, 'item-a');

    expect(await moderateTakedown(tA, 'uphold', ACTOR, prisma)).toBe('upheld');

    expect(await darkenedAt('item-a')).toBeInstanceOf(Date); // A darkened
    expect(await darkenedAt('item-b')).toBeNull(); // B — same blob — stays LIVE (no propagation)
  });

  it('INVARIANT: item stays darkened while ANY upheld report remains (multi-report uphold + revert)', async () => {
    // Two independent reports on the SAME item, both upheld → the item is darkened. Reverting ONE must
    // NOT un-darken the item while the OTHER upheld report still covers it; only reverting the LAST
    // upheld report clears the marker. This is the darkenedAt-iff-≥1-upheld invariant in action.
    const itemId = await makeItem('multi', 'sha-multi');
    const t1 = await makeTakedown(itemId, 'multi');
    const t2 = await makeTakedown(itemId, 'multi');

    expect(await moderateTakedown(t1, 'uphold', ACTOR, prisma)).toBe('upheld');
    const firstStamp = await darkenedAt('multi');
    expect(firstStamp).toBeInstanceOf(Date);

    // Second uphold: still darkened, and the marker's timestamp is STABLE (not re-stamped).
    expect(await moderateTakedown(t2, 'uphold', 'mod-2', prisma)).toBe('upheld');
    expect((await darkenedAt('multi'))!.getTime()).toBe(firstStamp!.getTime());

    // Revert the FIRST: one upheld report (t2) still remains → item STAYS darkened, same timestamp.
    expect(await moderateTakedown(t1, 'revert', 'mod-3', prisma)).toBe('reverted');
    expect((await darkenedAt('multi'))!.getTime()).toBe(firstStamp!.getTime());
    expect((await prisma.takedown.findUniqueOrThrow({ where: { id: t2 } })).status).toBe('upheld');

    // Revert the LAST upheld report → no upheld remains → item is finally un-darkened.
    expect(await moderateTakedown(t2, 'revert', 'mod-3', prisma)).toBe('reverted');
    expect(await darkenedAt('multi')).toBeNull();
  });

  it('transition table: uphold-on-rejected and reject-on-upheld are invalid (no orphaned darken)', async () => {
    const itemId = await makeItem('trans', 'sha-trans');

    // reject-on-upheld is refused — otherwise it would dismiss the report while leaving the item
    // darkened (an orphaned darken). An upheld report is lifted with REVERT, never reject.
    const tUp = await makeTakedown(itemId, 'trans');
    await moderateTakedown(tUp, 'uphold', ACTOR, prisma);
    expect(await moderateTakedown(tUp, 'reject', ACTOR, prisma)).toBe('invalid');
    expect(await darkenedAt('trans')).toBeInstanceOf(Date); // still darkened; still upheld
    expect((await prisma.takedown.findUniqueOrThrow({ where: { id: tUp } })).status).toBe('upheld');

    // uphold-on-rejected is refused — 'rejected' is terminal, a dismissed report cannot be re-upheld.
    const tRej = await makeTakedown(itemId, 'trans');
    await moderateTakedown(tRej, 'reject', ACTOR, prisma);
    expect(await moderateTakedown(tRej, 'uphold', ACTOR, prisma)).toBe('invalid');
    expect((await prisma.takedown.findUniqueOrThrow({ where: { id: tRej } })).status).toBe('rejected');
  });

  it('idempotent repeat: re-upholding an upheld report is a no-op (stable timestamp, no duplicate audit)', async () => {
    const itemId = await makeItem('idem', 'sha-idem');
    const tId = await makeTakedown(itemId, 'idem');

    expect(await moderateTakedown(tId, 'uphold', ACTOR, prisma)).toBe('upheld');
    const stamp = await darkenedAt('idem');
    const auditsAfterFirst = await prisma.auditLog.count({ where: { action: 'takedown.uphold', target: 'idem' } });
    expect(auditsAfterFirst).toBe(1);

    // Re-uphold: same outcome, NO timestamp churn, and NO second audit row (a true no-op).
    expect(await moderateTakedown(tId, 'uphold', 'mod-2', prisma)).toBe('upheld');
    expect((await darkenedAt('idem'))!.getTime()).toBe(stamp!.getTime());
    expect(await prisma.auditLog.count({ where: { action: 'takedown.uphold', target: 'idem' } })).toBe(1);
  });

  it('listTakedowns splits open vs upheld (rejected are omitted from the live queue)', async () => {
    const a = await makeItem('q-a', 'sha-a');
    const b = await makeItem('q-b', 'sha-b');
    const c = await makeItem('q-c', 'sha-c');
    const tOpen = await makeTakedown(a, 'q-a');
    const tUp = await makeTakedown(b, 'q-b');
    const tRej = await makeTakedown(c, 'q-c');
    await moderateTakedown(tUp, 'uphold', ACTOR, prisma);
    await moderateTakedown(tRej, 'reject', ACTOR, prisma);

    const { open, upheld } = await listTakedowns(prisma);
    expect(open.map((r) => r.id)).toEqual([tOpen]);
    expect(upheld.map((r) => r.id)).toEqual([tUp]);
    expect(upheld[0]!.darkened).toBe(true);
    expect(open[0]!.identifier).toBe('q-a');
  });
});
