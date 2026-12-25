/**
 * The name visitors see for a collection this archive holds no page for. Items brought over from
 * archive.org say which collections they were in there (`opensource_audio`); the collection itself
 * is usually not brought over, so its title is unknown here. These are archive.org's own titles for
 * the collections almost every upload lands in. Anything else is shown as it was written.
 */
const KNOWN: Record<string, string> = {
  opensource: 'Community Texts',
  opensource_audio: 'Community Audio',
  opensource_movies: 'Community Video',
  opensource_media: 'Community Data',
  opensource_image: 'Community Images',
  open_source_software: 'Community Software',
  community: 'Community Collections',
  cdrom_contributions: 'CD-ROM User Contributions',
  cdromimages: 'CD-ROM Images',
  cdromsoftware: 'CD-ROM Software Library',
  softwarelibrary: 'Software Library',
  folkscanomy: 'Folkscanomy: A Library of Books',
  etree: 'Live Music Archive',
  librivoxaudio: 'The LibriVox Free Audiobook Collection',
  prelinger: 'Prelinger Archives',
  hifidelity: 'The High Fidelity Emporium and Orchestrion',
  hifidelity_potpourri: 'The High Fidelity Emporium and Orchestrion Potpourri',
};

export function collectionName(identifier: string): string {
  const key = identifier.trim().toLowerCase();
  return Object.hasOwn(KNOWN, key) ? KNOWN[key]! : identifier;
}
