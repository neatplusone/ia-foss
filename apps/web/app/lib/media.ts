/** Media types IA-FOSS serves (CONTRACT §6: mediatype domain). Drives the homepage
 *  tiles, search tabs, and item glyphs. Colors are CSS vars from globals.css; icons
 *  come from the lucide pack for cross-platform consistency. */
import {
  BookOpen,
  Database,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  type LucideIcon,
  Music,
  Save,
} from 'lucide-react';

export interface MediaType {
  key: string;
  label: string;
  color: string;
  Icon: LucideIcon;
}

export const MEDIA_TYPES: MediaType[] = [
  { key: 'web', label: 'Web', color: 'var(--mt-web)', Icon: Globe },
  { key: 'texts', label: 'Texts', color: 'var(--mt-texts)', Icon: BookOpen },
  { key: 'movies', label: 'Video', color: 'var(--mt-movies)', Icon: Film },
  { key: 'audio', label: 'Audio', color: 'var(--mt-audio)', Icon: Music },
  { key: 'software', label: 'Software', color: 'var(--mt-software)', Icon: Save },
  { key: 'image', label: 'Images', color: 'var(--mt-image)', Icon: ImageIcon },
  { key: 'data', label: 'Data', color: 'var(--mt-data)', Icon: Database },
  { key: 'collection', label: 'Collections', color: 'var(--mt-collection)', Icon: FolderOpen },
];

export function mediaType(key: string | undefined): MediaType {
  return MEDIA_TYPES.find((m) => m.key === key) ?? MEDIA_TYPES[MEDIA_TYPES.length - 1]!;
}
