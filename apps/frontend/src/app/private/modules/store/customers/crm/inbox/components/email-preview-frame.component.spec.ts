import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailPreview } from '../crm-inbox.interface';
import { EmailPreviewFrameComponent } from './email-preview-frame.component';

/**
 * QUI-1198 r2 H7/H11: the email HTML only lives in the `srcdoc` of an iframe
 * with a `sandbox` without scripts nor same-origin (opaque origin), never in
 * the app DOM,
 * and its remote images stay blocked until the advisor asks for them.
 */
describe('EmailPreviewFrameComponent', () => {
  const MARKER = 'contenido-del-correo-7f3a';
  const preview = (extra: Partial<CrmEmailPreview> = {}): CrmEmailPreview => ({
    html: `<html><head><title>x</title></head><body><p>${MARKER}</p><img src="https://tracker.example/p.gif"><script>parent.alert(1)</script></body></html>`,
    inline_image_origins: ['https://s3.test'],
    remote_images: true,
    ...extra,
  });

  async function setup(response: ReturnType<CrmEmailsService['preview']>) {
    const emails = { preview: jasmine.createSpy('preview').and.returnValue(response) };
    TestBed.configureTestingModule({
      imports: [EmailPreviewFrameComponent],
      providers: [provideZonelessChangeDetection(), { provide: CrmEmailsService, useValue: emails }],
    });
    // Shared building blocks are stubs here: the spec is about the frame.
    TestBed.overrideComponent(EmailPreviewFrameComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture: ComponentFixture<EmailPreviewFrameComponent> =
      TestBed.createComponent(EmailPreviewFrameComponent);
    fixture.componentRef.setInput('messageId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, emails, host: fixture.nativeElement as HTMLElement };
  }

  const frame = (host: HTMLElement) => host.querySelector('iframe') as HTMLIFrameElement;

  it('mounts the email in a sandboxed iframe without scripts nor same-origin, never in the app DOM', async () => {
    const { host, emails } = await setup(of(preview()));
    expect(emails.preview).toHaveBeenCalledWith(7);
    const iframe = frame(host);
    expect(iframe).not.toBeNull();
    expect(iframe.hasAttribute('sandbox')).toBeTrue();
    // r6 H7: only popups that escape the sandbox (links open in a new tab).
    expect(iframe.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(iframe.sandbox.contains('allow-scripts')).toBeFalse();
    expect(iframe.sandbox.contains('allow-same-origin')).toBeFalse();
    expect(iframe.sandbox.contains('allow-forms')).toBeFalse();
    expect(iframe.sandbox.contains('allow-top-navigation')).toBeFalse();
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.hasAttribute('src')).toBeFalse();
    expect(iframe.srcdoc).toContain(MARKER);
    // The email markup is not part of the app document.
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent ?? '').not.toContain(MARKER);
  });

  it('blocks remote images by default with a CSP that only allows its own inline images (r2 H11)', async () => {
    const { host } = await setup(of(preview()));
    const srcdoc = frame(host).srcdoc;
    // At the very start of the document since r4 H6 (the parser moves it into <head>).
    expect(srcdoc.startsWith('<meta http-equiv="Content-Security-Policy"')).toBeTrue();
    expect(srcdoc).toContain("default-src 'none'; img-src data: https://s3.test;");
    expect(host.textContent).toContain('Las imágenes externas están ocultas');
  });

  it('r6 H7: links open in a new tab without a referrer, with or without the image policy', async () => {
    const { fixture, host } = await setup(of(preview()));
    const blocked = new DOMParser().parseFromString(frame(host).srcdoc, 'text/html');
    expect(blocked.head.firstElementChild?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(blocked.querySelector('base')?.getAttribute('target')).toBe('_blank');
    expect(blocked.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer');

    (host.querySelector('[data-testid="show-remote-images"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    const shown = new DOMParser().parseFromString(frame(host).srcdoc, 'text/html');
    expect(shown.querySelector('base')?.getAttribute('target')).toBe('_blank');
  });

  it('r6 H2: Vendix public email images are allowed by exact path, not by their whole origin', async () => {
    const { host } = await setup(
      of(preview({ inline_image_origins: ['https://s3.test', 'https://vendix.com/api/public/email-assets'] })),
    );
    expect(frame(host).srcdoc).toContain(
      "img-src data: https://s3.test https://vendix.com/api/public/email-assets;",
    );
  });

  it('«Mostrar imágenes» renders the email as it was sent', async () => {
    const { fixture, host } = await setup(of(preview()));
    (host.querySelector('[data-testid="show-remote-images"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frame(host).srcdoc).not.toContain('Content-Security-Policy');
    expect(host.querySelector('[data-testid="show-remote-images"]')).toBeNull();
  });

  it('r5 H2: without detected remote images there is no notice, but the policy still applies', async () => {
    const { host } = await setup(of(preview({ remote_images: false })));
    expect(frame(host).srcdoc).toContain("default-src 'none'");
    expect(host.querySelector('[data-testid="show-remote-images"]')).toBeNull();
  });

  it('r5 H2: a remote <link> stylesheet or an @import the server missed stays blocked', async () => {
    const html =
      '<html><head><link rel="stylesheet" href="https://fonts.example/css">' +
      '<style>@import "https://tracker.example/a.css";</style></head><body>hola</body></html>';
    const { host } = await setup(of(preview({ html, remote_images: false })));
    const doc = new DOMParser().parseFromString(frame(host).srcdoc, 'text/html');
    const meta = doc.head.firstElementChild as HTMLMetaElement;
    expect(meta.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    // style-src only allows inline styles: no remote sheet, no remote @import.
    expect(meta.content).toContain("default-src 'none'");
    expect(meta.content).toContain("style-src 'unsafe-inline'");
    expect(meta.content).not.toContain('https://fonts.example');
    expect(meta.content).not.toContain('https://tracker.example');
  });

  it('shows the error state with a retry when the preview cannot be read', async () => {
    const { host } = await setup(throwError(() => new Error('down')));
    expect(frame(host)).toBeNull();
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No pudimos cargar la vista previa');
  });
});
