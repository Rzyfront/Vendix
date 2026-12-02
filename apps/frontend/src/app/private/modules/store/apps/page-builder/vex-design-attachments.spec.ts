import {
  DESIGN_CHAT_MAX_PHOTOS,
  DESIGN_CHAT_MAX_PHOTO_BYTES,
  mergeDesignChatPhotos,
} from './vex-design-attachments';

const img = (name: string, size = 10) =>
  new File([new Uint8Array(size)], name, { type: 'image/png' });

describe('mergeDesignChatPhotos', () => {
  it('acepta imágenes válidas', () => {
    const r = mergeDesignChatPhotos([], [img('a.png'), img('b.png')]);
    expect(r.accepted.length).toBe(2);
    expect(r.error).toBeNull();
  });

  it('rechaza archivos que no son imagen', () => {
    const doc = new File(['x'], 'doc.pdf', { type: 'application/pdf' });
    const r = mergeDesignChatPhotos([], [doc]);
    expect(r.accepted.length).toBe(0);
    expect(r.error).toContain('doc.pdf');
  });

  it('rechaza imágenes de más de 8 MB', () => {
    const big = img('grande.png', DESIGN_CHAT_MAX_PHOTO_BYTES + 1);
    const r = mergeDesignChatPhotos([], [big]);
    expect(r.accepted.length).toBe(0);
    expect(r.error).toContain('8 MB');
  });

  it('limita a 6 fotos en total', () => {
    const current = Array.from({ length: 5 }, (_, i) => img(`c${i}.png`));
    const r = mergeDesignChatPhotos(current, [img('x.png'), img('y.png')]);
    expect(r.accepted.length).toBe(DESIGN_CHAT_MAX_PHOTOS);
    expect(r.error).toContain('hasta 6 fotos');
  });
});
