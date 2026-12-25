/**
 * Moderation workflow — SERVER ONLY (imports the Prisma client). The queue + the three actions a
 * moderator/admin performs on a reported item (a `Takedown`, created open by the `/api/flag` flow):
 *
 *   - UPHOLD  → sustain the report (`Takedown.status = upheld`), which DARKENS the item.
 *   - REJECT  → dismiss an OPEN report (`Takedown.status = rejected`); the item stays LIVE.
 *   - REVERT  → lift a sustained report (`Takedown.status = rejected`), which may un-darken the item.
 *
 * THE INVARIANT (the one rule everything else is derived from):
 *
 *     item.darkenedAt is non-null  ⟺  the item has ≥1 UPHELD takedown.
 *
 * Every action runs in ONE interactive transaction that (1) locks the target item row FOR UPDATE —
 * serialising all moderation on that item — then the takedown row, (2) RE-READS the takedown status
 * under the lock (never trusting a stale pre-transaction read), (3) applies an explicit transition
 * table, then (4) RECOMPUTES darkenedAt from the invariant: set the marker iff ≥1 upheld report
 * remains, else clear it. Deriving the darken state from a COUNT (not from the single action) is what
 * makes it multi-report-safe by construction — reverting one upheld report leaves the item darkened
 * while another upheld report still covers it, and an illegal reject-of-upheld can never orphan a
 * darken. A darkened item then returns HTTP 451 on every ITEMS read path and drops out of search +
 * has its writes frozen (enforced in apps/api). Repeats on a matching/terminal state are idempotent
 * no-ops (no status write, no timestamp churn, no duplicate audit row).
 *
 * D27 — darken is PER-ITEM. Every darken/un-darken write is scoped to the takedown's OWN `item.id`
 * (`where: { id: itemId }`) and the upheld count is filtered by that same `itemId`; nothing here reads
 * or writes a payload/blob digest or any sibling item, so darkening item A can never auto-darken an
 * item B that shares A's identical payload.
 *
 * Audit trail: the `Takedown` row (status + actor + createdAt) is the primary trail (CONTRACT §6);
 * each real transition ALSO appends an immutable `AuditLog` row so the "who did what when" survives
 * even a later revert overwriting the Takedown status. This REVERT path (direct `item.darkenedAt`
 * write) is the SOLE writer allowed to mutate a darkened item — the apps/api repo write-freeze
 * (ItemDarkenedError) blocks every other mutation while the marker is set.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';

export type ModerationAction = 'uphold' | 'reject' | 'revert';
export const MODERATION_ACTIONS: readonly ModerationAction[] = ['uphold', 'reject', 'revert'];

export function isModerationAction(v: unknown): v is ModerationAction {
  return typeof v === 'string' && (MODERATION_ACTIONS as readonly string[]).includes(v);
}

export type ModerationOutcome =
  | 'upheld'
  | 'rejected'
  | 'reverted'
  | 'not-found' // no such takedown id
  | 'no-item' // takedown has no associated item to darken
  | 'invalid'; // illegal transition (e.g. revert on a non-upheld takedown)

/** One row of the moderation queue: a takedown plus its target item's current darken state. */
export interface TakedownRow {
  id: string;
  itemId: string | null;
  /** The reported item's identifier (the `Takedown.target`, or the joined item identifier). */
  identifier: string;
  reason: string;
  reporterEmail: string | null;
  status: 'open' | 'upheld' | 'rejected';
  /** House date rule: `YYYY-MM-DD HH:MM` UTC (24-hour). */
  createdAt: string;
  /** Whether the target item is CURRENTLY darkened (served 451). */
  darkened: boolean;
}

/** `YYYY-MM-DD HH:MM` (UTC, 24-hour) — the house timestamp format. */
function fmt(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function toRow(t: {
  id: string;
  itemId: string | null;
  target: string;
  reason: string;
  reporterEmail: string | null;
  status: string;
  createdAt: Date;
  item: { identifier: string; darkenedAt: Date | null } | null;
}): TakedownRow {
  return {
    id: t.id,
    itemId: t.itemId,
    identifier: t.item?.identifier ?? t.target,
    reason: t.reason,
    reporterEmail: t.reporterEmail,
    status: t.status as TakedownRow['status'],
    createdAt: fmt(t.createdAt),
    darkened: t.item?.darkenedAt != null,
  };
}

/**
 * The moderation queue, split into the OPEN reports awaiting triage (uphold/reject) and the UPHELD
 * ones whose item is darkened (available to revert). Newest first. Rejected takedowns are a terminal
 * state and omitted from the live queue.
 */
export async function listTakedowns(
  prisma: PrismaClient = getPrisma(),
): Promise<{ open: TakedownRow[]; upheld: TakedownRow[] }> {
  const rows = await prisma.takedown.findMany({
    where: { status: { in: ['open', 'upheld'] } },
    orderBy: { createdAt: 'desc' },
    include: { item: { select: { identifier: true, darkenedAt: true } } },
  });
  const mapped = rows.map(toRow);
  return {
    open: mapped.filter((r) => r.status === 'open'),
    upheld: mapped.filter((r) => r.status === 'upheld'),
  };
}

type Status = 'open' | 'upheld' | 'rejected';

/**
 * Apply a moderation `action` to a takedown as `actorId` (the acting moderator/admin, already
 * role-authorized by the caller). Runs the whole decision in ONE interactive transaction under a
 * `SELECT … FOR UPDATE` lock on the item row (then the takedown row), re-reads the status under that
 * lock, applies the transition table, and recomputes `darkenedAt` from THE INVARIANT (see the module
 * header). Returns an outcome the route maps to an HTTP status; never throws for an expected "bad
 * input" case. Lock ORDER is fixed (item row, then takedown row) so concurrent moderators acting on
 * the same item serialise without deadlocking.
 */
export async function moderateTakedown(
  takedownId: string,
  action: ModerationAction,
  actorId: string,
  prisma: PrismaClient = getPrisma(),
): Promise<ModerationOutcome> {
  // Snapshot read (NO lock) used ONLY to discover the target item id for lock ordering + the audit
  // target; the authoritative status + darken decision are taken under the row locks below, so this
  // value is never trusted for the transition itself.
  const pre = await prisma.takedown.findUnique({
    where: { id: takedownId },
    select: { itemId: true, target: true, item: { select: { id: true, identifier: true } } },
  });
  if (!pre) return 'not-found';
  const itemId = pre.item?.id ?? null;
  const target = pre.item?.identifier ?? pre.target;

  return prisma.$transaction(async (tx): Promise<ModerationOutcome> => {
    // (1) Lock the ITEM row first (fixed global order → no deadlock), reading its CURRENT darken
    //     state under the lock. All moderation on an item funnels through this row lock, which the
    //     invariant recompute below depends on for correctness under concurrency.
    let itemDarkenedAt: Date | null = null;
    if (itemId) {
      const locked = await tx.$queryRaw<Array<{ darkenedAt: Date | null }>>`
        SELECT "darkenedAt" FROM "items"."item" WHERE "id" = ${itemId} FOR UPDATE`;
      if (locked.length === 0) return 'no-item'; // item vanished between the snapshot read and the lock
      itemDarkenedAt = locked[0].darkenedAt;
    }
    // (2) Lock the TAKEDOWN row and RE-READ its status under the lock (defeats a stale pre-tx read).
    const lockedT = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT "status" FROM "items"."takedown" WHERE "id" = ${takedownId} FOR UPDATE`;
    if (lockedT.length === 0) return 'not-found'; // deleted between the snapshot read and the lock
    const status = lockedT[0].status as Status;

    // (3) Explicit transition table — evaluated on the RE-READ status. A matching/terminal repeat is
    //     an idempotent no-op (newStatus stays null ⇒ no status write, no audit, no timestamp churn);
    //     a genuinely illegal transition returns 'invalid'.
    let newStatus: Status | null = null;
    let auditAction: string | null = null;
    let outcome: ModerationOutcome;
    if (action === 'uphold') {
      if (!itemId) return 'no-item';
      if (status === 'open') {
        newStatus = 'upheld';
        auditAction = 'takedown.uphold';
      } else if (status !== 'upheld') {
        return 'invalid'; // 'rejected' is terminal — a dismissed report cannot be upheld
      }
      outcome = 'upheld';
    } else if (action === 'reject') {
      if (status === 'open') {
        newStatus = 'rejected';
        auditAction = 'takedown.reject';
      } else if (status !== 'rejected') {
        // An UPHELD report must be lifted with REVERT, never reject: rejecting it here while the
        // invariant recompute cleared the darken would leave no sustained report, and rejecting it
        // WITHOUT recompute would orphan the darken. Disallow it outright.
        return 'invalid';
      }
      outcome = 'rejected';
    } else {
      // revert: lift a sustained takedown — only legal from 'upheld'.
      if (!itemId) return 'no-item';
      if (status !== 'upheld') return 'invalid';
      newStatus = 'rejected';
      auditAction = 'takedown.revert';
      outcome = 'reverted';
    }

    if (newStatus) {
      await tx.takedown.update({ where: { id: takedownId }, data: { status: newStatus, actor: actorId } });
    }

    // (4) THE INVARIANT: darkenedAt is non-null IFF ≥1 UPHELD takedown remains for THIS item. The
    //     count runs AFTER the status write above, so it already reflects this action. Only touch the
    //     marker when it actually needs to change — keep the existing timestamp otherwise (stable).
    //     D27: filtered by THIS itemId only — never a payload/blob digest or a sibling item.
    if (itemId) {
      const upheld = await tx.takedown.count({ where: { itemId, status: 'upheld' } });
      if (upheld > 0 && itemDarkenedAt == null) {
        await tx.item.update({ where: { id: itemId }, data: { darkenedAt: new Date() } });
      } else if (upheld === 0 && itemDarkenedAt != null) {
        await tx.item.update({ where: { id: itemId }, data: { darkenedAt: null } });
      }
    }

    if (auditAction) {
      await tx.auditLog.create({
        data: { actor: actorId, action: auditAction, target, detail: { takedownId } },
      });
    }
    return outcome;
  });
}
