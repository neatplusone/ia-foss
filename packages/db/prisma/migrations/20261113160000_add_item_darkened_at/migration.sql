-- Moderation darken marker (HTTP 451 — remove-without-delete, CONTRACT §6 `items.takedown`, D27).
-- null = live; a timestamp = the item is DARKENED: served `451 Unavailable For Legal Reasons` on
-- every ITEMS read path AND excluded from search/browse/collection listings. Set/cleared in the same
-- transaction as the moderation Takedown's uphold/revert (like the reviewCount denormalization).
-- PER-ITEM (D27): keyed on this item's id, never auto-propagated to other items that share an
-- identical payload/blob. Additive, non-breaking: null for every existing row (all items start live).
-- AlterTable
ALTER TABLE "items"."item" ADD COLUMN     "darkenedAt" TIMESTAMP(3);
