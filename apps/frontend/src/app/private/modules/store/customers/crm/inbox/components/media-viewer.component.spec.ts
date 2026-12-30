import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MediaViewerComponent } from './media-viewer.component';
import { MediaView } from './message-media.utils';

/** 200 x 100 image. */
const PHOTO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>',
)}`;

describe('MediaViewerComponent (QUI-1524)', () => {
  let fixture: ComponentFixture<MediaViewerComponent>;
  let host: HTMLElement;
  let closed: number;

  const el = <T extends HTMLElement>(testid: string) =>
    host.querySelector(`[data-testid="${testid}"]`) as T;
  const dialog = () => el<HTMLDialogElement>('media-viewer');
  const image = () => el<HTMLImageElement>('viewer-image');

  async function until(done: () => boolean): Promise<void> {
    const limit = Date.now() + 4000;
    while (!done()) {
      if (Date.now() > limit) throw new Error('It never happened');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function render(extra: Partial<MediaView> = {}): Promise<void> {
    TestBed.configureTestingModule({
      imports: [MediaViewerComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(MediaViewerComponent);
    const view: MediaView = {
      kind: 'image',
      url: PHOTO,
      downloadUrl: null,
      name: 'camisa.jpg',
      poster: null,
      ...extra,
    };
    fixture.componentRef.setInput('view', view);
    closed = 0;
    fixture.componentInstance.closed.subscribe(() => closed++);
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
  }

  it('opens in full screen with the original photo, its name and the actions', async () => {
    await render();
    expect(dialog().matches(':modal')).toBeTrue();
    expect(dialog().getAttribute('aria-label')).toBe('camisa.jpg');
    expect(image().getAttribute('src')).toBe(PHOTO);
    expect(el<HTMLAnchorElement>('viewer-open').target).toBe('_blank');
    expect(el('viewer-download')).not.toBeNull();
  });

  it('downloads by the URL signed as attachment', async () => {
    const downloadUrl = 'https://files.example/a.jpg?attachment=camisa.jpg';
    await render({ downloadUrl });
    const followed: string[] = [];
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      followed.push(this.href);
    });
    el('viewer-download').click();
    expect(followed).toEqual([downloadUrl]);
  });

  it('closes with the X and with a click outside, not with a click on the photo', async () => {
    await render();
    image().click();
    expect(dialog().open).toBeTrue();
    el('viewer-stage').click();
    await until(() => closed === 1);
    dialog().showModal();
    el('viewer-close').click();
    await until(() => closed === 2);
    expect(dialog().open).toBeFalse();
  });

  it('zooms in and out with the buttons and with a double click', async () => {
    await render();
    await until(() => image().clientWidth > 0);
    const fitted = image().clientWidth;
    expect(el<HTMLButtonElement>('viewer-zoom-out').disabled).toBeTrue();
    el('viewer-zoom-in').click();
    fixture.detectChanges();
    expect(image().clientWidth).toBeCloseTo(fitted * 1.5, -1);
    el('viewer-zoom-out').click();
    fixture.detectChanges();
    expect(image().clientWidth).toBe(fitted);
    image().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    fixture.detectChanges();
    expect(image().clientWidth).toBeCloseTo(fitted * 2, -1);
  });

  it('a video plays with its controls; there is no zoom', async () => {
    await render({ kind: 'video', url: 'blob:none', name: 'Video.mp4' });
    expect(el('viewer-zoom-in')).toBeNull();
    // An unreadable one says so and keeps the download.
    await until(() => {
      fixture.detectChanges();
      return !!host.querySelector('[role="alert"]');
    });
    expect(el('viewer-download')).not.toBeNull();
  });

  it('a PDF goes in a frame; an address that is not a web one is not framed', async () => {
    await render({ kind: 'pdf', url: 'about:blank', name: 'a.pdf' });
    expect(el('viewer-pdf')).toBeNull();
    const url = `${location.origin}/no-existe.pdf`;
    fixture.componentRef.setInput('view', {
      kind: 'pdf',
      url,
      downloadUrl: null,
      name: 'a.pdf',
      poster: null,
    });
    fixture.detectChanges();
    expect(el<HTMLIFrameElement>('viewer-pdf').getAttribute('src')).toBe(url);
  });

  it('being removed while open leaves no dialog behind', async () => {
    await render();
    const node = dialog();
    fixture.destroy();
    expect(node.open).toBeFalse();
  });
});
