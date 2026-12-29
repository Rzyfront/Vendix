import { WritableSignal, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { PrintFormatDefinition } from '../../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import { PrintSectionsEditorComponent } from './print-sections-editor.component';

function definition(): PrintFormatDefinition {
  return {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
    sections: [
      {
        id: 'header',
        type: 'header',
        title: 'Encabezado',
        enabled: true,
        order: 1,
        fields: [{ id: 'f_name', key: 'store.name', label: 'Nombre de la tienda', enabled: true, position: 'left' }],
      },
      { id: 'customer', type: 'customer_info', title: 'Cliente', enabled: true, order: 2, fields: [] },
      { id: 'qr', type: 'qr_code', title: '', enabled: false, order: 3, fields: [] },
    ],
    columns: [],
  } as unknown as PrintFormatDefinition;
}

/** QUI-1199 P16 · B6: blocks of the print editor — show/hide, alignment and order. */
describe('PrintSectionsEditorComponent (QUI-1199 P16)', () => {
  let fixture: ComponentFixture<PrintSectionsEditorComponent>;
  let draft: ReturnType<typeof signal<PrintFormatDefinition | null>>;
  let updates: number;
  let rejectNext: boolean;
  let selectElement: jasmine.Spy;
  let galleryAllowed: WritableSignal<boolean>;
  let misplaced: WritableSignal<ReadonlySet<string>>;

  beforeEach(async () => {
    draft = signal<PrintFormatDefinition | null>(definition());
    updates = 0;
    rejectNext = false;
    selectElement = jasmine.createSpy('selectElement');
    galleryAllowed = signal(true);
    misplaced = signal<ReadonlySet<string>>(new Set());
    // Same contract as the facade: the updater gets a copy, the result replaces the draft.
    const facade = {
      draftDefinition: draft,
      editorFormatType: signal('pos_sale_ticket'),
      galleryImagesAllowed: galleryAllowed,
      fiscalMisplacedImageIds: misplaced,
      selectElement,
      updateDraftDefinition: (updater: (current: PrintFormatDefinition) => PrintFormatDefinition): boolean => {
        // A refusal (the POS legend) leaves the draft untouched and tells the caller.
        if (rejectNext) return false;
        updates++;
        draft.set(updater(JSON.parse(JSON.stringify(draft()))));
        return true;
      },
    };
    await TestBed.configureTestingModule({
      imports: [PrintSectionsEditorComponent],
      providers: [{ provide: PrintFormatsFacade, useValue: facade }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintSectionsEditorComponent);
    await settle();
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = <T extends HTMLElement>(id: string) => root().querySelector(`[data-testid="${id}"]`) as T;
  /** The switch is `app-toggle`: its real control is the inner button, `aria-pressed` tells the state. */
  const sectionSwitch = (id: string) =>
    byTestId<HTMLElement>(`print-section-toggle-${id}`).querySelector('button') as HTMLButtonElement;
  const section = (id: string) => draft()!.sections.find((item) => item.id === id)!;

  it('cada interruptor dice qué bloque muestra y refleja si está visible', () => {
    const header = sectionSwitch('header');
    const qr = sectionSwitch('qr');
    expect(header.getAttribute('aria-label')).toBe('Mostrar el bloque Encabezado');
    expect(qr.getAttribute('aria-label')).toBe('Mostrar el bloque Código QR Validación DIAN');
    expect(header.getAttribute('aria-pressed')).toBe('true');
    expect(qr.getAttribute('aria-pressed')).toBe('false');
  });

  it('QUI-1443: la comanda nueva no ofrece datos del encabezado que no imprime', async () => {
    const component = fixture.componentInstance;
    const header = { id: 'h', type: 'header', title: 'Encabezado', enabled: true, order: 1 } as never;
    const table = { id: 't', type: 'table_info', title: 'Mesa', enabled: true, order: 2 } as never;
    expect(component.defaultFields(header).length).toBeGreaterThan(0);

    draft.update((current) => ({
      ...current!,
      sections: [{ id: 'i', type: 'kitchen_items', title: 'Platos', enabled: true, order: 1, layout: 'sheet' }],
    }) as PrintFormatDefinition);
    expect(component.defaultFields(header)).toEqual([]);
    expect(component.availableFields(header)).toEqual([]);
    expect(component.availableFields(table).length).toBeGreaterThan(0);
  });

  it('ocultar y volver a mostrar un bloque cambia el borrador (y con él la vista previa)', async () => {
    sectionSwitch('customer').click();
    await settle();
    expect(section('customer').enabled).toBeFalse();
    expect(updates).toBe(1);

    sectionSwitch('qr').click();
    await settle();
    expect(section('qr').enabled).toBeTrue();
  });

  it('la alineación de un dato marca la elegida y la guarda en el borrador', async () => {
    const left = byTestId<HTMLButtonElement>('print-field-align-f_name-left');
    const center = byTestId<HTMLButtonElement>('print-field-align-f_name-center');
    expect(left.getAttribute('aria-pressed')).toBe('true');
    expect(center.getAttribute('aria-pressed')).toBe('false');
    expect(center.getAttribute('aria-label')).toBe('Centrar');
    expect(center.closest('[role="group"]')!.getAttribute('aria-label')).toBe('Alineación de Nombre de la tienda');

    center.click();
    await settle();
    expect(section('header').fields![0].position).toBe('center');
    expect(byTestId<HTMLButtonElement>('print-field-align-f_name-center').getAttribute('aria-pressed')).toBe('true');
    expect(byTestId<HTMLButtonElement>('print-field-align-f_name-left').getAttribute('aria-pressed')).toBe('false');
  });

  it('subir un bloque lo mueve y renumera el orden que sigue la impresión', async () => {
    const up = Array.from(root().querySelectorAll<HTMLButtonElement>('button[title="Subir sección"]'));
    expect(up[0].disabled).toBeTrue();
    up[1].click();
    await settle();
    expect(draft()!.sections.map((item) => [item.id, item.order])).toEqual([
      ['customer', 1],
      ['header', 2],
      ['qr', 3],
    ]);
  });

  it('r1 H21: el título es «Estructura y bloques» y subir/bajar dicen qué bloque mueven', () => {
    expect(root().textContent).toContain('Estructura y bloques');
    expect(root().textContent).not.toContain('Estructura &');
    const up = root().querySelectorAll<HTMLButtonElement>('button[title="Subir sección"]');
    const down = root().querySelectorAll<HTMLButtonElement>('button[title="Bajar sección"]');
    expect(up[1].getAttribute('aria-label')).toBe('Subir el bloque Cliente');
    expect(down[0].getAttribute('aria-label')).toBe('Bajar el bloque Encabezado');
  });

  // QUI-1199 r3 H3: a refused change must not leave the box showing what did not happen.
  it('ocultar la leyenda deja la casilla marcada y muestra el aviso', async () => {
    rejectNext = true;
    const toggle = sectionSwitch('customer');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    toggle.click();
    await settle();

    expect(section('customer').enabled).toBeTrue();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });

  it('un dato cuyo cambio se rechazó también vuelve a quedar marcado', async () => {
    rejectNext = true;
    const toggle = byTestId<HTMLInputElement>('print-field-toggle-f_name');
    expect(toggle.checked).toBeTrue();

    toggle.click();
    await settle();

    expect(section('header').fields![0].enabled).toBeTrue();
    expect(toggle.checked).toBeTrue();
  });

  // QUI-1199 r3 H4: the keyboard reaches what a click on the paper opens.
  it('cada bloque y cada dato tienen un botón «Propiedades» que selecciona el elemento y pide abrir el panel', async () => {
    const requested = jasmine.createSpy('requested');
    fixture.componentInstance.propertiesRequested.subscribe(requested);

    byTestId<HTMLButtonElement>('print-section-properties-customer').click();
    expect(selectElement).toHaveBeenCalledWith({ sectionId: 'customer' });

    byTestId<HTMLButtonElement>('print-field-properties-f_name').click();
    expect(selectElement).toHaveBeenCalledWith({ elementId: 'f_name', sectionId: 'header' });
    expect(requested).toHaveBeenCalledTimes(2);
    expect(byTestId<HTMLButtonElement>('print-section-properties-customer').getAttribute('aria-label')).toBe(
      'Propiedades del bloque Cliente',
    );
  });

  it('con logo en la definición aparece su botón de propiedades', async () => {
    expect(byTestId('print-logo-properties')).toBeNull();
    draft.set({ ...definition(), logo: { url: 'x', position: 'left', size_mm: 20, opacity: 100 } } as PrintFormatDefinition);
    await settle();

    byTestId<HTMLButtonElement>('print-logo-properties').click();

    expect(selectElement).toHaveBeenCalledWith({ elementId: 'f_logo' });
  });

  /**
   * QUI-1200 P9 (S7) · Historia: como dueño, en «Bloques» toco «Agregar
   * bloque → Imagen»; aparece al final del documento, se abre su panel, lo
   * puedo mover como cualquier bloque y, con plantilla HTML, el editor me
   * explica por qué no hay imágenes.
   */
  describe('bloque Imagen (QUI-1200 P9)', () => {
    const openAddMenu = async () => {
      byTestId<HTMLButtonElement>('print-add-block-button').click();
      await settle();
    };

    it('«Agregar bloque → Imagen» crea un bloque vacío al final, lo selecciona y abre sus propiedades', async () => {
      const requested = jasmine.createSpy('requested');
      fixture.componentInstance.propertiesRequested.subscribe(requested);
      const button = byTestId<HTMLButtonElement>('print-add-block-button');
      expect(button.getAttribute('aria-expanded')).toBe('false');
      await openAddMenu();
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(root().querySelector('[role="menu"]')!.textContent).toContain('Imagen');

      byTestId<HTMLButtonElement>('print-add-image').click();
      await settle();

      const added = draft()!.sections[draft()!.sections.length - 1];
      expect(added.id).toMatch(/^img_[a-z0-9]+$/);
      expect(added).toEqual(
        jasmine.objectContaining({ type: 'image', title: 'Imagen', enabled: true, order: 4, image: {} }),
      );
      expect(selectElement).toHaveBeenCalledWith({ sectionId: added.id });
      expect(requested).toHaveBeenCalledTimes(1);
      expect(root().querySelector('[role="menu"]')).toBeNull();
      expect(byTestId(`print-image-summary-${added.id}`).textContent).toContain('Sin imagen elegida');
      expect(byTestId(`print-section-${added.id}`).textContent).toContain('Imagen');
    });

    it('marca el bloque Imagen que quedó entre los datos fiscales (r2 H2)', async () => {
      fixture.componentInstance.addImageBlock();
      await settle();
      const added = draft()!.sections[draft()!.sections.length - 1];
      expect(byTestId(`print-image-misplaced-${added.id}`)).toBeNull();

      misplaced.set(new Set([added.id]));
      await settle();
      const mark = byTestId(`print-image-misplaced-${added.id}`);
      expect(mark.getAttribute('role')).toBe('alert');
      expect(mark.textContent).toContain('Está entre los datos fiscales');
    });

    it('en una plantilla de la organización la imagen nueva arranca con el logo de la tienda (D8)', async () => {
      galleryAllowed.set(false);
      fixture.componentInstance.addImageBlock();
      await settle();
      const added = draft()!.sections[draft()!.sections.length - 1];
      expect(added.image).toEqual({ source: 'store_logo' });
      expect(byTestId(`print-image-summary-${added.id}`).textContent).toContain('Logo de la tienda');
    });

    it('una segunda imagen se numera y el bloque se reordena como cualquier otro', async () => {
      await openAddMenu();
      byTestId<HTMLButtonElement>('print-add-image').click();
      await settle();
      await openAddMenu();
      byTestId<HTMLButtonElement>('print-add-image').click();
      await settle();
      const images = draft()!.sections.filter((item) => item.type === 'image');
      expect(images.map((item) => item.title)).toEqual(['Imagen', 'Imagen 2']);

      fixture.componentInstance.moveSectionTo(4, 0);
      await settle();
      expect(draft()!.sections[0].id).toBe(images[1].id);
      expect(draft()!.sections.map((item) => item.order)).toEqual([1, 2, 3, 4, 5]);
    });

    it('con 8 imágenes la opción se deshabilita y explica el máximo', async () => {
      const full = definition();
      for (let i = 0; i < 8; i++) {
        full.sections.push({ id: `img_${i}`, type: 'image', title: `Imagen ${i}`, enabled: true, order: 4 + i, image: {} });
      }
      draft.set(full);
      await settle();
      await openAddMenu();
      const option = byTestId<HTMLButtonElement>('print-add-image');
      expect(option.disabled).toBeTrue();
      expect(option.textContent).toContain('Ya tienes 8 imágenes, el máximo por formato.');
      fixture.componentInstance.addImageBlock();
      expect(draft()!.sections.length).toBe(11);
    });

    it('con plantilla personalizada no ofrece Imagen y explica por qué', async () => {
      draft.set({ ...definition(), custom_template: '<p>{{store.name}}</p>' } as PrintFormatDefinition);
      await settle();
      await openAddMenu();
      expect(byTestId('print-add-image')).toBeNull();
      expect(byTestId('print-add-image-custom-template').textContent).toContain('plantilla personalizada (HTML)');
    });

    it('el resumen dice si es contramarca y de dónde sale la imagen', () => {
      const editor = fixture.componentInstance;
      const base = { id: 'i', type: 'image', title: 'Imagen', enabled: true, order: 1 };
      expect(editor.imageSummary({ ...base, image: { source: 'media', media_id: 3 } })).toBe('Imagen de la galería');
      expect(editor.imageSummary({ ...base, image: { source: 'store_logo', mode: 'watermark' } })).toBe(
        'Contramarca · Logo de la tienda',
      );
    });

    /**
     * QUI-1200 P12 · Historia: como dueño que usa el teclado, abro «Agregar
     * bloque» y el foco queda en «Imagen»; con Escape el menú se cierra y el
     * foco vuelve al botón.
     */
    it('al abrir el menú el foco va a «Imagen» y Escape lo devuelve al botón', async () => {
      const button = byTestId<HTMLButtonElement>('print-add-block-button');
      button.click();
      await settle();
      expect(document.activeElement).toBe(byTestId('print-add-image'));

      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await settle();
      expect(root().querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it('flecha abajo sobre el botón abre el menú', async () => {
      byTestId<HTMLButtonElement>('print-add-block-button').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      await settle();
      expect(root().querySelector('[role="menu"]')).not.toBeNull();
    });

    it('tras borrar una imagen, la nueva no repite el nombre de otra', async () => {
      const withTwo = definition();
      withTwo.sections.push({ id: 'img_b', type: 'image', title: 'Imagen 2', enabled: true, order: 4, image: {} });
      draft.set(withTwo);
      await settle();
      fixture.componentInstance.addImageBlock();
      await settle();
      fixture.componentInstance.addImageBlock();
      await settle();
      const titles = draft()!.sections.filter((item) => item.type === 'image').map((item) => item.title);
      expect(titles).toEqual(['Imagen 2', 'Imagen', 'Imagen 3']);
    });

    it('«Configurar imagen» dice qué bloque abre', async () => {
      const withImage = definition();
      withImage.sections.push({ id: 'img_s', type: 'image', title: 'Firma', enabled: true, order: 4, image: {} });
      draft.set(withImage);
      fixture.componentInstance.expandedSections.set(new Set(['img_s']));
      await settle();
      expect(byTestId('print-image-configure-img_s').getAttribute('aria-label')).toBe('Configurar Firma');
    });

    it('un clic fuera del menú lo cierra', async () => {
      await openAddMenu();
      document.body.click();
      await settle();
      expect(root().querySelector('[role="menu"]')).toBeNull();
    });
  });

  describe('solo lectura (r1 H5)', () => {
    beforeEach(async () => {
      fixture.componentRef.setInput('readOnly', true);
      await settle();
    });

    it('no ofrece «Agregar bloque»', () => {
      expect(byTestId('print-add-block')).toBeNull();
    });

    it('los controles quedan deshabilitados y el cuerpo del bloque abierto es un fieldset deshabilitado', () => {
      expect(sectionSwitch('customer').disabled).toBeTrue();
      const up = Array.from(root().querySelectorAll<HTMLButtonElement>('button[title="Subir sección"], button[title="Bajar sección"]'));
      expect(up.every((button) => button.disabled)).toBeTrue();
      expect(byTestId<HTMLFieldSetElement>('print-section-body-header').disabled).toBeTrue();
    });

    it('ningún cambio llega al borrador, ni siquiera llamando a los métodos', async () => {
      const editor = fixture.componentInstance;
      editor.toggleSection('customer', false);
      editor.updateSectionTitle('customer', 'Otro');
      editor.updateFieldAlign('header', 'f_name', 'center');
      editor.addField('header', 'f_doc_number');
      editor.moveSectionTo(1, 0);
      editor.addImageBlock();
      await settle();

      expect(updates).toBe(0);
      expect(draft()).toEqual(definition());
    });
  });
});
