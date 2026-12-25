import { createDeriverRegistry, type Deriver, type DeriverRegistry } from '@ia-foss/core';
import { thumbnailDeriver } from './derivers/thumbnail.js';
import { fulltextDeriver } from './derivers/fulltext.js';
import { waveformDeriver } from './derivers/waveform.js';

/**
 * The default deriver set the worker runs (CONTRACT §8). Registration order is the run order the
 * registry preserves. Importing this module pulls in `sharp` (via the thumbnail deriver), so it is
 * imported only by the worker + its tests — not by the HTTP server or the pure runner logic.
 */
export const defaultDerivers: readonly Deriver[] = [thumbnailDeriver, fulltextDeriver, waveformDeriver];

/** Build a registry over {@link defaultDerivers}. */
export function createDefaultDeriverRegistry(): DeriverRegistry {
  return createDeriverRegistry(defaultDerivers);
}
