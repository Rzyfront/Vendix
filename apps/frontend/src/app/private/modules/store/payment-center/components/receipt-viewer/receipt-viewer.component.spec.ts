import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ReceiptViewerComponent, receiptKind } from './receipt-viewer.component';

@Component({
  standalone: true,
  imports: [ReceiptViewerComponent],
  template: `<app-receipt-viewer [url]="url()" [downloadUrl]="downloadUrl()" [contentType]="contentType()" />`,
})
class HostComponent {
  readonly url = signal('https://bucket.s3.amazonaws.com/r/foto.png?sig=1');
  readonly downloadUrl = signal<string | null>('https://bucket.s3.amazonaws.com/r/foto.png?sig=2');
  readonly contentType = signal<string | null>(null);
}

describe('ReceiptViewerComponent (QUI-1197: descargar y HEIC)', () => {
  function setup() {
    TestBed.configureTestingModule({ imports: [HostComponent] });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('receiptKind: el Content-Type manda sobre la extensión', () => {
    expect(receiptKind('https://x/r/sin-extension?sig=1', 'application/pdf')).toBe('pdf');
    expect(receiptKind('https://x/r/sin-extension?sig=1', 'image/heic')).toBe('image');
    expect(receiptKind('https://x/r/a.pdf?sig=1', null)).toBe('pdf');
    expect(receiptKind('https://x/r/a.bin?sig=1', null)).toBe('other');
  });

  it('con enlace de descarga muestra «Descargar»; sin él, no', () => {
    const { fixture, el } = setup();
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="receipt-download"]');
    expect(link?.href).toContain('sig=2');
    fixture.componentInstance.downloadUrl.set(null);
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="receipt-download"]')).toBeNull();
  });

  it('PDF: muestra «Descargar» junto a abrir', () => {
    const { fixture, el } = setup();
    fixture.componentInstance.url.set('https://bucket.s3.amazonaws.com/r/comprobante.pdf?sig=1');
    fixture.detectChanges();
    expect(el.textContent).toContain('Descargar');
    expect(el.querySelector('object')).not.toBeNull();
  });

  it('imagen que el navegador no pinta (HEIC): pide descargarla', () => {
    const { fixture, el } = setup();
    fixture.componentInstance.url.set('https://bucket.s3.amazonaws.com/r/IMG_0001.heic?sig=1');
    fixture.detectChanges();
    el.querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(el.textContent).toContain('Descárgala para verla');
    expect(el.querySelector('[data-testid="receipt-download"]')).not.toBeNull();
  });

  it('sin pedirlo, la imagen conserva ancho completo, pantalla completa y pestaña nueva (QUI-1369)', () => {
    const { el } = setup();
    expect(el.querySelector('img')!.style.width).toBe('100%');
    expect(el.querySelector('[aria-label="Ver en pantalla completa"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Abrir en una pestaña nueva"]')).not.toBeNull();
    el.querySelector('img')!.dispatchEvent(new Event('error'));
    expect(el.querySelector('[data-testid="receipt-retry"]')).toBeNull();
  });
});
