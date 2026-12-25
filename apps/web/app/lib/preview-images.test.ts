import { describe, expect, it } from 'vitest';
import { pickAudioCovers, pickImages } from './preview';

describe('the pictures an item shows', () => {
  it('leaves out the smaller copies made from a picture', () => {
    const files = [
      { name: '1-cd-front.jpg', source: 'original' },
      { name: '1-cd-front_thumb.jpg', source: 'derivative' },
      { name: '2-cd-back.jpg', source: 'original' },
      { name: '2-cd-back_thumb.jpg', source: 'derivative' },
      { name: '__ia_thumb.jpg', source: 'original' },
      { name: 'game.zip', source: 'original' },
    ];
    expect(pickImages(files).map((f) => f.name)).toEqual(['1-cd-front.jpg', '2-cd-back.jpg']);
  });
  it('still shows them when the item has no picture of its own', () => {
    const files = [{ name: 'x.thumbs/clip_000001.jpg', source: 'derivative' }, { name: 'clip.mp4', source: 'original' }];
    expect(pickImages(files).map((f) => f.name)).toEqual(['x.thumbs/clip_000001.jpg']);
  });
});

describe('the covers an audio item shows beside its player', () => {
  it('never shows the waveform and spectrogram pictures made of its tracks', () => {
    const files = [
      { name: 'B1_1.flac', source: 'original', format: '24bit Flac' },
      { name: 'B1_1.png', source: 'derivative', format: 'PNG' },
      { name: 'B1_1_spectrogram.png', source: 'derivative', format: 'Spectrogram' },
      { name: '__ia_thumb.jpg', source: 'original', format: 'Item Tile' },
    ];
    expect(pickAudioCovers(files, new Set([files[1]!]))).toEqual([]);
  });
  it('keeps the cover', () => {
    const files = [
      { name: 'a.flac', source: 'original' },
      { name: 'a.png', source: 'derivative', format: 'PNG' },
      { name: 'cover.jpg', source: 'original', format: 'JPEG' },
    ];
    expect(pickAudioCovers(files, new Set([files[1]!])).map((f) => f.name)).toEqual(['cover.jpg']);
  });
});
