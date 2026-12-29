import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type { PrintPreviewMode } from '../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade, type PrintPreviewLogo } from '../../print-formats/services/print-formats.facade';
import { PrintPaperPreviewComponent } from './print-paper-preview.component';

interface Paper {
  format: string;
  is_roll: boolean;
  orientation?: 'portrait' | 'landscape';
}

/** The facade signals the paper reads, set by each test. */
function fakeFacade() {
  const facade = {
    draftDefinition: signal<{ paper: Paper } | null>({ paper: { format: 'thermal_80', is_roll: true } }),
    zoomLevel: signal(100),
    openToken: signal(0),
    previewMode: signal<PrintPreviewMode>('dummy'),
    previewConfigError: signal<string | null>(null),
    previewError: signal<string | null>(null),
    isPreviewScheduled: signal(false),
    printableHtml: signal(''),
    refreshPreview: jasmine.createSpy('refreshPreview'),
    safePreviewHtml: signal<SafeHtml | null>(null),
    isPreviewLoading: signal(false),
    previewPrintableWidthMm: signal<number | null>(null),
    previewIsRoll: signal(true),
    previewWidthMm: signal(80),
    previewLogo: signal<PrintPreviewLogo | null>(null),
    setZoom: jasmine.createSpy('setZoom'),
    setPreviewMode: jasmine.createSpy('setPreviewMode'),
    selectElement: jasmine.createSpy('selectElement'),
  };
  facade.setZoom.and.callFake((level: number) => facade.zoomLevel.set(Math.min(200, Math.max(25, level))));
  return facade;
}

/** QUI-1199 P16 · B6: the print paper at its real size, with zoom and margins. */
describe('PrintPaperPreviewComponent (QUI-1199 P16)', () => {
  let fixture: ComponentFixture<PrintPaperPreviewComponent>;
  let facade: ReturnType<typeof fakeFacade>;

  beforeEach(async () => {
    facade = fakeFacade();
    await TestBed.configureTestingModule({
      imports: [PrintPaperPreviewComponent],
      providers: [{ provide: PrintFormatsFacade, useValue: facade }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintPaperPreviewComponent);
    await settle();
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = (id: string) => root().querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const frame = () => root().querySelector('.paper-frame') as HTMLElement;
  const paper = () => root().querySelector('.paper') as HTMLElement;

  async function usePaper(value: Paper): Promise<void> {
    facade.draftDefinition.set({ paper: value });
    facade.previewWidthMm.set(value.format === 'thermal_58' ? 58 : 80);
    await settle();
  }

  const cases: ReadonlyArray<{ paper: Paper; label: string; width: string; height: string; band: number }> = [
    { paper: { format: 'thermal_80', is_roll: true }, label: 'Rollo de 80 mm', width: '80mm', height: '0mm', band: 4 },
    { paper: { format: 'thermal_58', is_roll: true }, label: 'Rollo de 58 mm', width: '58mm', height: '0mm', band: 5 },
    { paper: { format: 'letter', is_roll: false }, label: 'Hoja de 216 mm', width: '216mm', height: '279mm', band: 0 },
    { paper: { format: 'half_letter', is_roll: false }, label: 'Hoja de 216 mm', width: '216mm', height: '140mm', band: 0 },
  ];

  // QUI-1199 r3 H15: a paper wider than its column opens fitted, once per editor opened.
  it('al abrir un editor con la hoja más ancha que la columna, ajusta el zoom al ancho (y no vuelve a ajustar al redimensionar)', async () => {
    await usePaper({ format: 'letter', is_roll: false });
    root().style.display = 'block';
    root().style.width = '420px';

    facade.openToken.set(1);
    await settle();

    expect(facade.setZoom).toHaveBeenCalledTimes(1);
    const level = facade.setZoom.calls.mostRecent().args[0] as number;
    expect(level).toBeLessThan(100);
    expect(level).toBeGreaterThanOrEqual(30);

    root().style.width = '300px';
    await settle();
    expect(facade.setZoom).toHaveBeenCalledTimes(1);
  });

  it('r7 H14 · una hoja carta cabe en la columna de un celular de 360 px, sin scroll horizontal', async () => {
    await usePaper({ format: 'letter', is_roll: false });
    root().style.display = 'block';
    root().style.width = '340px';
    facade.openToken.set(1);
    await settle();
    const level = facade.setZoom.calls.mostRecent().args[0] as number;
    expect(level).toBeLessThan(50);
    expect(facade.zoomLevel()).toBe(level);
    const viewport = root().querySelector('[data-testid="print-preview-viewport"]') as HTMLElement | null;
    if (viewport) expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
  });

  for (const sample of cases) {
    it(`${sample.paper.format}: el papel va a su tamaño real, con sus márgenes y la franja no imprimible del rollo`, async () => {
      await usePaper(sample.paper);
      expect(byTestId('print-preview-paper').textContent).toContain(sample.label);
      expect(frame().style.width).toBe(sample.width);
      expect(paper().style.minHeight).toBe(sample.height);
      expect(paper().classList.contains('is-roll')).toBe(sample.paper.is_roll);

      const margins = byTestId('print-preview-margins');
      expect(parseFloat(margins.style.left)).toBeGreaterThan(0);
      expect(parseFloat(margins.style.right)).toBeGreaterThan(0);
      expect(root().textContent).toContain('Márgenes');

      expect(root().querySelectorAll('.nonprintable').length).toBe(sample.band ? 2 : 0);
      if (sample.band) {
        // QUI-1508: el papel deja 1,5 mm entre el borde imprimible y el texto.
        expect(parseFloat(margins.style.right)).toBe(sample.band + 1.5);
        expect(root().textContent).toContain(`No imprimible (${sample.band} mm por lado)`);
      }
    });
  }

  it('media carta en horizontal toma el ancho como alto', async () => {
    await usePaper({ format: 'half_letter', is_roll: false, orientation: 'landscape' });
    expect(paper().style.minHeight).toBe('216mm');
  });

  it('el zoom va de 25 % a 200 %: botones, barra y volver al 100 %', async () => {
    const zoomIn = byTestId('print-preview-zoom-in').querySelector('button') as HTMLButtonElement;
    const zoomOut = byTestId('print-preview-zoom-out').querySelector('button') as HTMLButtonElement;

    zoomIn.click();
    await settle();
    expect(facade.setZoom).toHaveBeenCalledWith(110);
    expect(frame().style.zoom).toBe('1.1');
    expect(byTestId('print-preview-zoom-reset').textContent).toContain('110 %');

    const range = byTestId('print-preview-zoom') as HTMLInputElement;
    range.value = '200';
    range.dispatchEvent(new Event('input'));
    await settle();
    expect(facade.zoomLevel()).toBe(200);
    expect(zoomIn.disabled).toBeTrue();

    facade.zoomLevel.set(25);
    await settle();
    expect(zoomOut.disabled).toBeTrue();
    expect(byTestId('print-preview-zoom-reset').getAttribute('aria-label')).toBe('Zoom al 25 %. Volver al 100 %');

    byTestId('print-preview-zoom-reset').click();
    await settle();
    expect(facade.zoomLevel()).toBe(100);
  });

  it('mientras genera muestra la carga y luego pinta el HTML del backend en un iframe aislado', async () => {
    expect(root().textContent).toContain('Generando la vista previa…');
    expect(byTestId('print-preview-iframe')).toBeNull();

    const sanitizer = TestBed.inject(DomSanitizer);
    facade.safePreviewHtml.set(sanitizer.bypassSecurityTrustHtml('<p>Ticket</p>'));
    await settle();
    const iframe = byTestId('print-preview-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('srcdoc')).toBe('<p>Ticket</p>');
    expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(iframe.title).toBe('Vista previa del documento');
  });

  it('r4 H12 · regla, guías y resaltado usan los colores del tema, no colores fijos', async () => {
    const css = ((PrintPaperPreviewComponent as unknown as { ɵcmp: { styles: string[] } }).ɵcmp.styles ?? []).join('\n');
    expect(css).toContain('var(--color-border)');
    expect(css).toContain('var(--color-primary-rgb)');
    for (const fixed of ['#cbd5e1', '#94a3b8', '#3b82f6', '59, 130, 246', '100, 116, 139']) {
      expect(css).not.toContain(fixed);
    }

    root().style.setProperty('--color-primary', 'rgb(1, 2, 3)');
    const sanitizer = TestBed.inject(DomSanitizer);
    facade.safePreviewHtml.set(sanitizer.bypassSecurityTrustHtml('<p data-section-id="a">Ticket</p>'));
    await settle();
    const iframe = byTestId('print-preview-iframe') as HTMLIFrameElement;
    await new Promise<void>((resolve) => {
      if (iframe.contentDocument?.readyState === 'complete' && iframe.contentDocument.body?.childElementCount) resolve();
      else iframe.addEventListener('load', () => resolve(), { once: true });
    });
    (fixture.componentInstance as unknown as { onIframeLoad(event: Event): void }).onIframeLoad({ target: iframe } as unknown as Event);
    const injected = Array.from(iframe.contentDocument!.querySelectorAll('style')).map((style) => style.textContent).join('');
    expect(injected).toContain('outline: 1.5px dashed rgb(1, 2, 3)');
  });

  it('QUI-1442 · lee los píxeles reales del logo del papel para saber si saldrá borroso', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 60;
    const html = `<div class="store-logo"><img src="${canvas.toDataURL('image/png')}" /></div>`;
    facade.safePreviewHtml.set(TestBed.inject(DomSanitizer).bypassSecurityTrustHtml(html));
    await settle();
    const iframe = byTestId('print-preview-iframe') as HTMLIFrameElement;
    if (!iframe.contentDocument?.querySelector('.store-logo img')) {
      await new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
    }
    await iframe.contentDocument!.querySelector('img')!.decode();
    (fixture.componentInstance as unknown as { onIframeLoad(event: Event): void }).onIframeLoad({ target: iframe } as unknown as Event);

    expect(facade.previewLogo()).toEqual({ width_px: 120, height_px: 60, own: true, vector: false });
  });

  it('QUI-1442 · distingue el logo de Vendix y un SVG; una imagen sin cargar no cuenta', () => {
    const read = (src: string, naturalWidth = 300) =>
      (fixture.componentInstance as unknown as { readLogo(doc: unknown): void }).readLogo({
        querySelector: () => ({ src, naturalWidth, naturalHeight: 100 }),
      });

    read('https://s3.test/logo.png', 0);
    expect(facade.previewLogo()).toBeNull();
    read('https://vendix.com/vlogomono.png');
    expect(facade.previewLogo()).toEqual({ width_px: 300, height_px: 100, own: false, vector: false });
    read('https://s3.test/logo.SVG?X-Amz-Signature=x');
    expect(facade.previewLogo()).toEqual({ width_px: 300, height_px: 100, own: true, vector: true });
  });

  /**
   * r7 H4 · Historia: en el Ticket POS de 80 mm oculto «Totales» y el rollo en
   * pantalla se acorta al largo que se imprime, sin una cola en blanco.
   */
  it('r7 H4 · el rollo se encoge cuando el contenido se acorta, en el mismo iframe', async () => {
    const sanitizer = TestBed.inject(DomSanitizer);
    const render = async (lines: number): Promise<HTMLIFrameElement> => {
      const html = `<html><body style="margin:0">${'<p style="margin:0;height:20px">línea</p>'.repeat(lines)}</body></html>`;
      facade.safePreviewHtml.set(sanitizer.bypassSecurityTrustHtml(html));
      await settle();
      const iframe = byTestId('print-preview-iframe') as HTMLIFrameElement;
      await new Promise<void>((resolve) => {
        if (iframe.contentDocument?.body?.childElementCount === lines) resolve();
        else iframe.addEventListener('load', () => resolve(), { once: true });
      });
      (fixture.componentInstance as unknown as { onIframeLoad(event: Event): void }).onIframeLoad({ target: iframe } as unknown as Event);
      return iframe;
    };

    const long = await render(40);
    expect(parseInt(long.style.height, 10)).toBe(800);
    const short = await render(10);
    expect(short).toBe(long); // reused, as in the editor
    expect(parseInt(short.style.height, 10)).toBe(200);
  });

  it('un error de configuración se avisa y se mantiene el último estado válido', async () => {
    facade.previewConfigError.set('El margen supera el papel.');
    await settle();
    const alert = byTestId('print-preview-config-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('El margen supera el papel. La vista previa muestra el último estado válido.');
  });

  it('alterna «Ver impresión» y «Ver variables»', async () => {
    (byTestId('print-preview-mode-tokenized').querySelector('button') as HTMLButtonElement).click();
    await settle();
    expect(facade.setPreviewMode).toHaveBeenCalledOnceWith('tokenized');
  });

  // QUI-1199 r5 H4: a failed preview is said on the paper, with a way to try again.
  it('r5 H4: un fallo de la vista previa se avisa con «Reintentar» y la primera carga fallida no queda en «Generando…»', async () => {
    facade.previewError.set('Error interno');
    await settle();

    expect(byTestId('print-preview-error').textContent).toContain('No pudimos actualizar la vista previa: Error interno');
    expect(root().textContent).not.toContain('Generando la vista previa');
    expect(byTestId('print-preview-empty')).not.toBeNull();

    (byTestId('print-preview-retry').querySelector('button') as HTMLButtonElement).click();
    expect(facade.refreshPreview).toHaveBeenCalledOnceWith(undefined, true);
  });
});
