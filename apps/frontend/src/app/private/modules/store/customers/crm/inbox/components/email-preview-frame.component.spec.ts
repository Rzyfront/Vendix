import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailPreview } from '../crm-inbox.interface';
import { EmailPreviewFrameComponent } from './email-preview-frame.component';

/**
 * QUI-1198 r2 H7/H11: the email HTML only lives in the `srcdoc` of an iframe
 * with an empty `sandbox` (no scripts, opaque origin), never in the app DOM,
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

  it('mounts the email in an iframe with an empty sandbox, never in the app DOM', async () => {
    const { host, emails } = await setup(of(preview()));
    expect(emails.preview).toHaveBeenCalledWith(7);
    const iframe = frame(host);
    expect(iframe).not.toBeNull();
    expect(iframe.hasAttribute('sandbox')).toBeTrue();
    expect(iframe.getAttribute('sandbox')).toBe('');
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
    expect(srcdoc).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(srcdoc).toContain("default-src 'none'; img-src data: https://s3.test;");
    expect(host.textContent).toContain('Las imágenes externas están ocultas');
  });

  it('«Mostrar imágenes» renders the email as it was sent', async () => {
    const { fixture, host } = await setup(of(preview()));
    (host.querySelector('[data-testid="show-remote-images"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frame(host).srcdoc).not.toContain('Content-Security-Policy');
    expect(host.querySelector('[data-testid="show-remote-images"]')).toBeNull();
  });

  it('without remote images there is no notice and no policy', async () => {
    const { host } = await setup(of(preview({ remote_images: false })));
    expect(frame(host).srcdoc).not.toContain('Content-Security-Policy');
    expect(host.querySelector('[data-testid="show-remote-images"]')).toBeNull();
  });

  it('shows the error state with a retry when the preview cannot be read', async () => {
    const { host } = await setup(throwError(() => new Error('down')));
    expect(frame(host)).toBeNull();
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No pudimos cargar la vista previa');
  });
});
