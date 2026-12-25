import type { Readable } from 'node:stream';
import type { DeriveContext, DeriveInput, DerivedOutput, Deriver } from '@ia-foss/core';

/**
 * What the derive runner offers a deriver beyond the core port (`@ia-foss/core` `derive.ts`). Both
 * are optional extras: a deriver written against the core port alone keeps working, and a deriver
 * that knows these still runs under a plain core context (in a unit test, say).
 */

/**
 * The runner's context: the core one plus the original as a STREAM. A deriver for large files (a
 * FLAC album track is hundreds of MB) reads it this way and never holds the whole file in memory.
 */
export interface StreamingDeriveContext extends DeriveContext {
  /** Open the ORIGINAL's bytes as a stream (from the content-addressed blob store). */
  openOriginal(): Promise<Readable>;
}

/**
 * A deriver that can say, without reading any bytes, which files it would write for an input. When
 * every one of them is already there (and is not due a {@link RefreshableOutput.refresh}) the runner
 * skips the deriver outright: no task row, no read of the original, no decoding. That is what makes
 * an item imported from archive.org, which arrives with its own made files, cost nothing.
 *
 * Only for derivers whose outputs are plain or `refresh`: the skip does not know the core `replace`
 * rule (the item thumbnail follows a different file each time), so such a deriver must not declare
 * this.
 */
export interface PlanningDeriver extends Deriver {
  outputNames?(input: DeriveInput): readonly string[];
}

/**
 * An output that follows its own original. With `refresh`, an existing derivative of this name is
 * superseded when it was made here from an EARLIER REVISION OF THE SAME FILE (the file was replaced
 * with new bytes). Unlike the core `replace` it never takes the place of a file made from a
 * different original (two uploads sharing a stem), nor of one that came with an import.
 */
export interface RefreshableOutput extends DerivedOutput {
  refresh?: boolean;
}
