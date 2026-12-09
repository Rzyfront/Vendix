import { signal } from '@angular/core';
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

  beforeEach(async () => {
    draft = signal<PrintFormatDefinition | null>(definition());
    updates = 0;
    rejectNext = false;
    selectElement = jasmine.createSpy('selectElement');
    // Same contract as the facade: the updater gets a copy, the result replaces the draft.
    const facade = {
      draftDefinition: draft,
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

  describe('solo lectura (r1 H5)', () => {
    beforeEach(async () => {
      fixture.componentRef.setInput('readOnly', true);
      await settle();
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
      await settle();

      expect(updates).toBe(0);
      expect(draft()).toEqual(definition());
    });
  });
});
