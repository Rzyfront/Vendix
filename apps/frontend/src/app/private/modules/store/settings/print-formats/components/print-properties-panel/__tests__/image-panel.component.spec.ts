import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import type {
  PrintFormatDefinition,
  PrintFormatType,
  PrintImageBlock,
  PrintSectionDefinition,
} from '../../../../../../../../core/models/print-formats.model';
import { PrintImageItem, PrintImagesService } from '../../../services/print-images.service';
import { PrintImagePanelComponent } from '../image-panel.component';

const SIGNATURE: PrintImageItem = {
  id: 7,
  alt: 'Firma del representante',
  mime_type: 'image/png',
  size_bytes: 20480,
  width: 600,
  height: 200,
  created_at: '2026-12-09T00:00:00.000Z',
  url: 'https://s3.example/firma.png?sig=1',
  thumb_url: 'https://s3.example/firma-thumb.png?sig=1',
  in_use: [],
};

function imageSection(id: string, image: PrintImageBlock, order = 3): PrintSectionDefinition {
  return { id, type: 'image', title: 'Firma', enabled: true, order, image };
}

function definition(
  sections: PrintSectionDefinition[],
  paper: Partial<PrintFormatDefinition['paper']> = { format: 'letter', width_mm: 216, is_roll: false },
): PrintFormatDefinition {
  return {
    paper: { copies: 1, ...paper },
    sections: [
      { id: 'sec_header', type: 'header', title: 'Encabezado', enabled: true, order: 1 },
      { id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 2 },
      ...sections,
    ],
  } as unknown as PrintFormatDefinition;
}

/**
 * QUI-1200 P9 (S3, S5, S7) · Historia: como dueño, en el editor de un formato
 * de impresión abro el bloque «Imagen», elijo la firma de la galería (o subo
 * una), le doy ancho en mm, alineación y opacidad, o la vuelvo contramarca en
 * la posición que quiera; lo que veo en el panel es lo que imprime.
 */
describe('PrintImagePanelComponent (QUI-1200 P9)', () => {
  let fixture: ComponentFixture<PrintImagePanelComponent>;
  let emitted: PrintFormatDefinition[];
  let uploadResult: () => Observable<PrintImageItem>;
  let uploads: File[];

  async function setup(
    def: PrintFormatDefinition,
    sectionId = 'img_a',
    formatType: PrintFormatType | null = 'quotation',
    galleryAllowed = true,
  ): Promise<void> {
    emitted = [];
    uploads = [];
    uploadResult = () => of(SIGNATURE);
    const images: Partial<PrintImagesService> = {
      known: (id: number | null | undefined) => (id === SIGNATURE.id ? SIGNATURE : null),
      warmUp: () => undefined,
      list: () => of({ data: [SIGNATURE], total: 1, page: 1, limit: 24 }),
      uploadChecked: (file: File) => {
        uploads.push(file);
        return uploadResult();
      },
    };
    await TestBed.configureTestingModule({
      imports: [PrintImagePanelComponent],
      providers: [{ provide: PrintImagesService, useValue: images }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintImagePanelComponent);
    fixture.componentRef.setInput('definition', def);
    fixture.componentRef.setInput('sectionId', sectionId);
    fixture.componentRef.setInput('formatType', formatType);
    fixture.componentRef.setInput('galleryAllowed', galleryAllowed);
    fixture.componentInstance.definitionChanged.subscribe((next) => {
      emitted.push(next);
      fixture.componentRef.setInput('definition', next);
    });
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = <T extends HTMLElement>(id: string) =>
    root().querySelector(`[data-testid="${id}"]`) as T | null;
  const lastImage = (id = 'img_a') =>
    emitted[emitted.length - 1].sections.find((s) => s.id === id)!.image!;
  const setRange = async (id: string, value: string) => {
    const input = byTestId<HTMLInputElement>(id)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };

  it('un bloque nuevo muestra los defectos con los que imprime: 40 mm, centro y 100 %', async () => {
    await setup(definition([imageSection('img_a', {})]));
    expect(byTestId('print-image-width-value')!.textContent!.trim()).toBe('40 mm');
    expect(byTestId('print-image-opacity-value')!.textContent!.trim()).toBe('100 %');
    expect(byTestId('print-image-align-center')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-source-media')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-current')!.textContent).toContain('Sin imagen');
    expect(byTestId('print-image-clear')).toBeNull();
  });

  it('con una imagen de la galería muestra su miniatura y su tamaño en píxeles', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]));
    const thumb = byTestId('print-image-current')!.querySelector('img')!;
    expect(thumb.getAttribute('src')).toBe(SIGNATURE.thumb_url!);
    expect(thumb.getAttribute('alt')).toBe('Firma del representante');
    expect(byTestId('print-image-current')!.textContent).toContain('600 × 200 px');
    expect(byTestId('print-image-open-library')!.textContent!.trim()).toBe('Cambiar');
  });

  it('elegir de la galería guarda el media_id (nunca una URL) y toma su texto alternativo', async () => {
    await setup(definition([imageSection('img_a', {})]));
    fixture.componentInstance.pick(SIGNATURE);
    await settle();
    expect(lastImage()).toEqual({ source: 'media', media_id: 7, alt: 'Firma del representante' });
    expect(JSON.stringify(emitted[emitted.length - 1])).not.toContain('s3.example');
  });

  it('subir una imagen la deja elegida en el bloque', async () => {
    await setup(definition([imageSection('img_a', {})]));
    const input = byTestId<HTMLInputElement>('print-image-upload-input')!;
    const file = new File(['png'], 'firma.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    await settle();
    expect(uploads).toEqual([file]);
    expect(lastImage().media_id).toBe(7);
  });

  it('mientras sube muestra la misma barra de progreso que la galería (r2 N3)', async () => {
    await setup(definition([imageSection('img_a', {})]));
    const pending = new Subject<PrintImageItem>();
    uploadResult = () => pending;
    const input = byTestId<HTMLInputElement>('print-image-upload-input')!;
    Object.defineProperty(input, 'files', { value: [new File(['png'], 'firma.png', { type: 'image/png' })], configurable: true });
    input.dispatchEvent(new Event('change'));
    await settle();
    const bar = byTestId('print-image-upload-progress')!;
    expect(bar.getAttribute('role')).toBe('progressbar');
    expect(bar.querySelector('.vx-upload-bar')).not.toBeNull();
    pending.error(new Error('x'));
    await settle();
    expect(byTestId('print-image-upload-progress')).toBeNull();
  });

  it('una subida rechazada muestra el motivo y no cambia el bloque', async () => {
    await setup(definition([imageSection('img_a', {})]));
    uploadResult = () => throwError(() => new Error('Solo PNG, JPG o WebP de hasta 5 MB.'));
    const input = byTestId<HTMLInputElement>('print-image-upload-input')!;
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.gif', { type: 'image/gif' })], configurable: true });
    input.dispatchEvent(new Event('change'));
    await settle();
    expect(byTestId('print-image-upload-error')!.textContent).toContain('Solo PNG, JPG o WebP de hasta 5 MB.');
    expect(emitted.length).toBe(0);
  });

  it('el logo de la tienda no guarda referencia a la galería', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7, width_mm: 30 })]));
    byTestId<HTMLButtonElement>('print-image-source-store_logo')!.click();
    await settle();
    expect(lastImage()).toEqual({ source: 'store_logo', width_mm: 30 });
    expect(byTestId('print-image-store-logo-note')).not.toBeNull();
  });

  it('el ancho se guarda en mm y se acota al ancho de contenido del rollo de 58 mm (45 mm)', async () => {
    await setup(
      definition([imageSection('img_a', { source: 'media', media_id: 7 })], {
        format: 'thermal_58',
        width_mm: 58,
        is_roll: true,
      }),
    );
    const range = byTestId<HTMLInputElement>('print-image-width-range')!;
    expect(range.max).toBe('45');
    expect(byTestId('print-image-width-note')!.textContent).toContain('45 mm');

    await setRange('print-image-width-range', '25');
    expect(lastImage().width_mm).toBe(25);

    fixture.componentInstance.setWidth(120);
    expect(lastImage().width_mm).toBe(45);
    fixture.componentInstance.setWidth(1);
    expect(lastImage().width_mm).toBe(5);
  });

  it('las cuatro alineaciones se marcan con aria-pressed y «Ancho» deshabilita el ancho en mm', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]));
    for (const align of ['left', 'center', 'right'] as const) {
      byTestId<HTMLButtonElement>(`print-image-align-${align}`)!.click();
      await settle();
      expect(lastImage().align).toBe(align);
      expect(byTestId(`print-image-align-${align}`)!.getAttribute('aria-pressed')).toBe('true');
    }
    byTestId<HTMLButtonElement>('print-image-align-full')!.click();
    await settle();
    expect(lastImage().align).toBe('full');
    expect(byTestId<HTMLInputElement>('print-image-width-range')!.disabled).toBeTrue();
    expect(byTestId('print-image-width-value')!.textContent!.trim()).toBe('Ancho completo');
  });

  it('la opacidad en línea va de 5 a 100 %', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]));
    await setRange('print-image-opacity-range', '60');
    expect(lastImage().opacity).toBe(60);
    fixture.componentInstance.setOpacity(0);
    expect(lastImage().opacity).toBe(5);
  });

  it('volverla contramarca la centra al 10 % y limita la opacidad a 30 %', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7, opacity: 80, align: 'left' })]));
    byTestId('print-image-watermark-toggle')!.querySelector('button')!.click();
    await settle();
    // The inline alignment is dropped: a watermark is placed by its position.
    expect(lastImage()).toEqual({
      source: 'media',
      media_id: 7,
      mode: 'watermark',
      watermark_position: 'center',
      opacity: 10,
    });
    expect(byTestId<HTMLInputElement>('print-image-opacity-range')!.max).toBe('30');
    expect(byTestId('print-image-position-center')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-watermark-note')!.textContent).toContain('se repite en cada página');

    fixture.componentInstance.setOpacity(90);
    expect(lastImage().opacity).toBe(30);
  });

  it('una imagen con «Ancho» vuelta contramarca obedece el ancho en mm', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7, align: 'full' })]));
    fixture.componentInstance.setWatermark(true);
    await settle();
    expect(lastImage().align).toBeUndefined();
    expect(byTestId<HTMLInputElement>('print-image-width-range')!.disabled).toBe(false);
    fixture.componentInstance.setWidth(60);
    expect(lastImage().width_mm).toBe(60);
  });

  it('la contramarca toma cualquiera de las 7 posiciones o una personalizada en %', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7, mode: 'watermark' })]));
    for (const position of ['top_left', 'top', 'top_right', 'center', 'bottom_left', 'bottom', 'bottom_right'] as const) {
      byTestId<HTMLButtonElement>(`print-image-position-${position}`)!.click();
      await settle();
      expect(lastImage().watermark_position).toBe(position);
    }
    byTestId<HTMLButtonElement>('print-image-position-custom')!.click();
    await settle();
    expect(lastImage()).toEqual(
      jasmine.objectContaining({ watermark_position: 'custom', watermark_x_pct: 50, watermark_y_pct: 50 }),
    );
    await setRange('print-image-x', '20');
    await setRange('print-image-y', '85');
    expect(lastImage()).toEqual(jasmine.objectContaining({ watermark_x_pct: 20, watermark_y_pct: 85 }));

    byTestId<HTMLButtonElement>('print-image-position-bottom')!.click();
    await settle();
    expect(lastImage().watermark_x_pct).toBeUndefined();
    expect(lastImage().watermark_y_pct).toBeUndefined();
  });

  it('en rollo la contramarca avisa que cubre el tiquete en escala de grises', async () => {
    await setup(
      definition([imageSection('img_a', { source: 'media', media_id: 7, mode: 'watermark' })], {
        format: 'thermal_80',
        width_mm: 80,
        is_roll: true,
      }),
    );
    expect(byTestId('print-image-watermark-note')!.textContent).toContain('escala de grises');
  });

  it('apagar la contramarca la devuelve a imagen en línea al 100 %', async () => {
    await setup(
      definition([
        imageSection('img_a', { source: 'media', media_id: 7, mode: 'watermark', opacity: 12, watermark_position: 'top' }),
      ]),
    );
    byTestId('print-image-watermark-toggle')!.querySelector('button')!.click();
    await settle();
    expect(lastImage()).toEqual({ source: 'media', media_id: 7, mode: 'inline' });
    expect(byTestId('print-image-opacity-value')!.textContent!.trim()).toBe('100 %');
  });

  it('solo una contramarca por formato: la segunda imagen no puede activarla', async () => {
    await setup(
      definition([
        imageSection('img_a', { source: 'media', media_id: 7 }),
        imageSection('img_b', { source: 'store_logo', mode: 'watermark' }, 4),
      ]),
    );
    expect(byTestId('print-image-watermark-taken')!.textContent).toContain('Solo se permite una');
    fixture.componentInstance.setWatermark(true);
    expect(emitted.length).toBe(0);
  });

  it('en un documento fiscal la contramarca llega como máximo a 15 % y lo explica', async () => {
    await setup(
      definition([imageSection('img_a', { source: 'media', media_id: 7, mode: 'watermark' })]),
      'img_a',
      'fiscal_electronic_invoice',
    );
    expect(byTestId<HTMLInputElement>('print-image-opacity-range')!.max).toBe('15');
    expect(byTestId('print-image-fiscal-note')!.textContent).toContain('máximo al 15 %');
    expect(byTestId('print-image-fiscal-note')!.textContent).toContain('CUFE, el QR');
    fixture.componentInstance.setOpacity(30);
    expect(lastImage().opacity).toBe(15);
  });

  it('en un documento fiscal la imagen en línea avisa que no va entre los datos fiscales', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]), 'img_a', 'pos_electronic_invoice');
    expect(byTestId('print-image-fiscal-note')!.textContent).toContain('nunca en medio');
  });

  it('en un documento fiscal, la imagen puesta entre los datos fiscales dice que no se imprime ni deja guardar (r2 H2)', async () => {
    const between = definition([
      { id: 'sec_items', type: 'items_table', title: 'Ítems', enabled: true, order: 10 } as PrintSectionDefinition,
      imageSection('img_a', { source: 'media', media_id: 7 }, 1),
    ]);
    await setup(between, 'img_a', 'fiscal_electronic_invoice');
    expect(byTestId('print-image-misplaced')!.textContent).toContain('no se imprime y no podrás guardar');

    fixture.componentRef.setInput('formatType', 'quotation');
    await settle();
    expect(byTestId('print-image-misplaced')).toBeNull();
  });

  it('un documento no fiscal no muestra avisos fiscales', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]), 'img_a', 'pos_sale_ticket');
    expect(byTestId('print-image-fiscal-note')).toBeNull();
  });

  it('en factura y nota crédito avisa que en el PDF la imagen de arriba va bajo el encabezado', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]), 'img_a', 'fiscal_electronic_invoice');
    expect(byTestId('print-image-pdf-order-note')!.textContent).toContain('bajo el encabezado');
    expect(byTestId('print-image-pdf-order-note')!.textContent).not.toContain('al final');
  });

  it('en la remisión avisa además que las del medio van al final del PDF', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]), 'img_a', 'dispatch_note');
    expect(byTestId('print-image-pdf-order-note')!.textContent).toContain('las del medio, al final');
  });

  it('un documento sin PDF propio (cotización) y la contramarca no muestran el aviso del PDF', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]));
    expect(byTestId('print-image-pdf-order-note')).toBeNull();
    fixture.componentRef.setInput('formatType', 'dispatch_note');
    fixture.componentInstance.setWatermark(true);
    await settle();
    expect(byTestId('print-image-pdf-order-note')).toBeNull();
  });

  it('en una plantilla de la organización solo ofrece el logo de la tienda y explica por qué (D8)', async () => {
    await setup(definition([imageSection('img_a', { source: 'store_logo' })]), 'img_a', 'quotation', false);
    expect(byTestId<HTMLButtonElement>('print-image-source-media')!.disabled).toBe(true);
    expect(byTestId('print-image-source-store_logo')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-org-template-note')!.textContent).toContain('solo puede llevar el logo');
    expect(byTestId('print-image-open-library')).toBeNull();
  });

  it('en una plantilla de la organización un bloque sin origen se muestra con el logo de la tienda', async () => {
    await setup(definition([imageSection('img_a', {})]), 'img_a', 'quotation', false);
    expect(byTestId('print-image-source-store_logo')!.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('print-image-store-logo-note')).not.toBeNull();
  });

  it('el texto alternativo se guarda recortado y vacío lo quita', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7 })]));
    const alt = byTestId<HTMLInputElement>('print-image-alt')!;
    expect(alt.getAttribute('maxlength')).toBe('120');
    alt.value = '  Sello de la tienda  ';
    alt.dispatchEvent(new Event('change'));
    await settle();
    expect(lastImage().alt).toBe('Sello de la tienda');
    fixture.componentInstance.setAlt('   ');
    expect('alt' in lastImage()).toBeFalse();
  });

  it('renombrar el bloque lo guarda; dejarlo vacío no lo guarda y vuelve a mostrar el nombre', async () => {
    await setup(definition([imageSection('img_a', {})]));
    const field = root().querySelector<HTMLInputElement>('#print-image-title')!;
    field.value = '  Sello  ';
    field.dispatchEvent(new Event('change'));
    await settle();
    expect(emitted[emitted.length - 1].sections.find((s) => s.id === 'img_a')!.title).toBe('Sello');

    const before = emitted.length;
    field.value = '   ';
    field.dispatchEvent(new Event('change'));
    await settle();
    expect(emitted.length).toBe(before);
    expect(field.value).toBe('Sello');
  });

  it('quitar la imagen deja el bloque sin media_id', async () => {
    await setup(definition([imageSection('img_a', { source: 'media', media_id: 7, width_mm: 30 })]));
    byTestId<HTMLButtonElement>('print-image-clear')!.click();
    await settle();
    expect(lastImage()).toEqual({ source: 'media', width_mm: 30 });
  });

  it('eliminar el bloque (tras confirmar) lo saca, renumera el orden y cierra su panel', async () => {
    await setup(
      definition([
        imageSection('img_a', { source: 'media', media_id: 7 }, 3),
        imageSection('img_b', { source: 'store_logo' }, 4),
      ]),
    );
    byTestId<HTMLButtonElement>('print-image-remove-block')!.click();
    await settle();
    expect(emitted.length).toBe(0);
    const removed = jasmine.createSpy('removed');
    fixture.componentInstance.removed.subscribe(removed);
    fixture.componentInstance.removeBlock();
    expect(removed).toHaveBeenCalledTimes(1);
    const sections = emitted[emitted.length - 1].sections;
    expect(sections.map((s) => [s.id, s.order])).toEqual([
      ['sec_header', 1],
      ['sec_footer', 2],
      ['img_b', 3],
    ]);
  });
});
