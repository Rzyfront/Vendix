import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CrmMessageMedia } from '../crm-inbox.interface';
import { MessageMediaComponent } from './message-media.component';
import {
  MediaView,
  clock,
  documentIcon,
  keepSignedUrl,
  mediaKind,
  mediaName,
} from './message-media.utils';

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const BROKEN = 'data:image/gif;base64,AAAA';

const file = (extra: Partial<CrmMessageMedia>): CrmMessageMedia => ({
  type: 'image',
  mime: null,
  filename: null,
  url: PIXEL,
  error: null,
  ...extra,
});

/** Silent WAV of the given length. */
function wavUrl(seconds: number): string {
  const rate = 8000;
  const size = rate * seconds;
  const view = new DataView(new ArrayBuffer(44 + size));
  const text = (at: number, value: string) =>
    [...value].forEach((char, i) => view.setUint8(at + i, char.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, 'data');
  view.setUint32(40, size, true);
  new Uint8Array(view.buffer, 44).fill(128);
  return URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }));
}

describe('MessageMediaComponent (QUI-1524)', () => {
  let fixture: ComponentFixture<MessageMediaComponent>;
  let host: HTMLElement;
  let views: MediaView[];

  async function render(media: CrmMessageMedia): Promise<void> {
    TestBed.configureTestingModule({
      imports: [MessageMediaComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(MessageMediaComponent);
    fixture.componentRef.setInput('media', media);
    views = [];
    fixture.componentInstance.view.subscribe((view) => views.push(view));
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const el = (testid: string) => host.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

  async function until(done: () => boolean): Promise<void> {
    const limit = Date.now() + 4000;
    while (!done()) {
      if (Date.now() > limit) throw new Error('It never happened');
      await new Promise((resolve) => setTimeout(resolve, 20));
      fixture.detectChanges();
    }
  }

  it('a photo shows the thumbnail and opens the original', async () => {
    const download_url = 'https://files.example/a.jpg?attachment';
    await render(file({ thumb_url: `${PIXEL}#thumb`, filename: 'camisa.jpg', download_url }));
    const image = el('media-image')?.querySelector('img') as HTMLImageElement;
    expect(image.getAttribute('src')).toBe(`${PIXEL}#thumb`);
    el('media-image')?.click();
    expect(views).toEqual([
      {
        kind: 'image',
        url: PIXEL,
        downloadUrl: download_url,
        name: 'camisa.jpg',
        poster: `${PIXEL}#thumb`,
      },
    ]);
  });

  it('without a thumbnail, or with one that does not load, the photo shows the original', async () => {
    await render(file({}));
    const src = () => el('media-image')?.querySelector('img')?.getAttribute('src');
    expect(src()).toBe(PIXEL);
    fixture.componentRef.setInput('media', file({ thumb_url: BROKEN }));
    fixture.detectChanges();
    expect(src()).toBe(BROKEN);
    await until(() => src() === PIXEL);
  });

  it('a photo that does not load offers the download instead of a broken image', async () => {
    await render(file({ url: BROKEN }));
    await until(() => !!el('media-failed'));
    expect(el('media-image')).toBeNull();
    const button = [...(el('media-failed')?.querySelectorAll('button') ?? [])].find((item) =>
      item.textContent?.includes('Descargar'),
    );
    const open = spyOn(window, 'open');
    button?.click();
    expect(open).toHaveBeenCalledOnceWith(BROKEN, '_blank', 'noopener');
  });

  it('«Reintentar» shows the file again with the last URL signed', async () => {
    const signed = (sig: number, body = PIXEL) => `${body}?sig=${sig}`;
    await render(file({ url: signed(1, BROKEN) }));
    await until(() => !!el('media-failed'));
    // A refresh of the chat alone does not bring it back.
    fixture.componentRef.setInput('media', file({ url: signed(2, BROKEN) }));
    fixture.detectChanges();
    expect(el('media-failed')).not.toBeNull();
    el('media-retry')?.click();
    fixture.detectChanges();
    expect(el('media-failed')).toBeNull();
    expect(el('media-image')?.querySelector('img')?.getAttribute('src')).toBe(signed(2, BROKEN));
  });

  it('a sticker is an image that does not open anything', async () => {
    await render(file({ type: 'sticker' }));
    expect(el('media-sticker')?.tagName).toBe('IMG');
    el('media-sticker')?.click();
    expect(views).toEqual([]);
  });

  it('a video shows its preview with a play button and opens in the viewer', async () => {
    await render(file({ type: 'video', thumb_url: PIXEL, url: 'data:video/mp4;base64,AAAA' }));
    el('media-video')?.click();
    expect(views[0].kind).toBe('video');
    expect(views[0].poster).toBe(PIXEL);
  });

  it('an audio reads its length from the file, plays, pauses and moves', async () => {
    const url = wavUrl(3);
    await render(file({ type: 'audio', mime: 'audio/wav', url }));
    const time = () => el('audio-time')?.textContent?.trim();
    await until(() => time() === '0:00 / 0:03');

    const audio = host.querySelector('audio') as HTMLAudioElement;
    const range = el('audio-progress') as HTMLInputElement;
    range.value = '2';
    range.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(audio.currentTime).toBeCloseTo(2, 1);
    expect(time()).toBe('0:02 / 0:03');

    // Without a gesture the browser may refuse to play: the events are what counts.
    const play = spyOn(audio, 'play').and.resolveTo();
    el('audio-toggle')?.click();
    expect(play).toHaveBeenCalled();
    audio.dispatchEvent(new Event('play'));
    fixture.detectChanges();
    expect(el('audio-toggle')?.getAttribute('aria-label')).toBe('Pausar audio');
    audio.dispatchEvent(new Event('ended'));
    fixture.detectChanges();
    expect(el('audio-toggle')?.getAttribute('aria-label')).toBe('Reproducir audio');
    expect(time()).toBe('0:00 / 0:03');

    const pause = spyOn(audio, 'pause');
    fixture.destroy();
    expect(pause).toHaveBeenCalled();
    URL.revokeObjectURL(url);
  });

  it('a PDF shows name, type and size and opens in the viewer', async () => {
    await render(
      file({
        type: 'document',
        mime: 'application/pdf',
        filename: 'cotizacion.pdf',
        url: 'https://files.example/a.pdf?sig=1',
        size_bytes: 1536,
      }),
    );
    expect(el('document-name')?.textContent).toBe('cotizacion.pdf');
    expect(el('document-detail')?.textContent?.trim()).toBe('PDF · 1,5 KB');
    (host.querySelector('[aria-label^="Ver documento"]') as HTMLElement).click();
    expect(views[0].kind).toBe('pdf');
  });

  it('another document opens in a new window; without a size it shows only the type', async () => {
    await render(
      file({
        type: 'document',
        mime: 'application/vnd.ms-excel',
        filename: 'pedido.xlsx',
        url: 'https://files.example/a.xlsx?sig=1',
      }),
    );
    const link = host.querySelector('a') as HTMLAnchorElement;
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(link.href).toBe('https://files.example/a.xlsx?sig=1');
    expect(el('document-detail')?.textContent?.trim()).toBe('XLSX');
  });

  it('downloads in a new window, so a failure does not replace the inbox', async () => {
    const url = 'https://files.example/1.bin?sig=1';
    const download_url = 'https://files.example/1.bin?attachment=pedido.xlsx';
    await render(file({ type: 'document', filename: 'pedido.xlsx', url, download_url }));
    const open = spyOn(window, 'open');
    const follow = spyOn(HTMLAnchorElement.prototype, 'click');
    el('media-download')?.click();
    expect(open).toHaveBeenCalledOnceWith(download_url, '_blank', 'noopener');
    expect(follow).not.toHaveBeenCalled();

    // An API not updated yet does not send it.
    open.calls.reset();
    fixture.componentRef.setInput('media', file({ type: 'document', url }));
    fixture.detectChanges();
    el('media-download')?.click();
    expect(open).toHaveBeenCalledOnceWith(url, '_blank', 'noopener');
  });

  it('a file that never arrived says so quietly, even without a type', async () => {
    await render(file({ type: 'audio', url: null, error: 'download_failed' }));
    expect(el('media-unavailable')?.textContent).toContain('Audio no disponible');
    fixture.componentRef.setInput('media', file({ type: null, url: null }));
    fixture.detectChanges();
    expect(el('media-unavailable')?.textContent).toContain('Archivo no disponible');
  });

  it('a refresh that signs the same file again does not reload it', async () => {
    const signed = (sig: number) => `${PIXEL}?sig=${sig}`;
    await render(file({ url: signed(1) }));
    fixture.componentRef.setInput('media', file({ url: signed(2) }));
    fixture.detectChanges();
    const image = () => el('media-image')?.querySelector('img')?.getAttribute('src');
    expect(image()).toBe(signed(1));
    el('media-image')?.click();
    // The viewer gets the newest signature.
    expect(views[0].url).toBe(signed(2));
  });
});

describe('message-media utils (QUI-1524)', () => {
  it('tells how to show each file', () => {
    expect(mediaKind(file({ type: 'voice' }))).toBe('audio');
    expect(mediaKind(file({ type: null, mime: 'video/mp4' }))).toBe('video');
    expect(mediaKind(file({ type: 'document', mime: 'application/pdf' }))).toBe('pdf');
    expect(mediaKind(file({ type: 'document', filename: 'A.PDF' }))).toBe('pdf');
    expect(mediaKind(file({ type: 'document', mime: 'text/html', filename: 'a.pdf' }))).toBe('document');
  });

  it('names a file that came without a name', () => {
    expect(mediaName(file({ url: 'https://files.example/x/123.jpg?sig=a.b' }))).toBe('Foto.jpg');
    expect(mediaName(file({ type: 'document', url: 'https://files.example/123.bin' }))).toBe('Documento');
    expect(documentIcon(file({ type: 'document', filename: 'lista.csv' }))).toBe('file-spreadsheet');
  });

  it('keeps the signed URL only while it is the same file', () => {
    expect(keepSignedUrl('https://a/1?s=2', 'https://a/1?s=1')).toBe('https://a/1?s=1');
    expect(keepSignedUrl('https://a/2?s=2', 'https://a/1?s=1')).toBe('https://a/2?s=2');
    expect(keepSignedUrl(null, 'https://a/1?s=1')).toBeNull();
  });

  it('writes the time of an audio', () => {
    expect(clock(75.4)).toBe('1:15');
    expect(clock(null)).toBe('--:--');
    expect(clock(Infinity)).toBe('--:--');
  });
});
