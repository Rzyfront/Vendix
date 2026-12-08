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

  beforeEach(async () => {
    draft = signal<PrintFormatDefinition | null>(definition());
    updates = 0;
    // Same contract as the facade: the updater gets a copy, the result replaces the draft.
    const facade = {
      draftDefinition: draft,
      updateDraftDefinition: (updater: (current: PrintFormatDefinition) => PrintFormatDefinition) => {
        updates++;
        draft.set(updater(JSON.parse(JSON.stringify(draft()))));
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
  const section = (id: string) => draft()!.sections.find((item) => item.id === id)!;

  it('cada interruptor dice qué bloque muestra y refleja si está visible', () => {
    const header = byTestId<HTMLInputElement>('print-section-toggle-header');
    const qr = byTestId<HTMLInputElement>('print-section-toggle-qr');
    expect(header.getAttribute('aria-label')).toBe('Mostrar el bloque Encabezado');
    expect(qr.getAttribute('aria-label')).toBe('Mostrar el bloque Código QR Validación DIAN');
    expect(header.checked).toBeTrue();
    expect(qr.checked).toBeFalse();
  });

  it('ocultar y volver a mostrar un bloque cambia el borrador (y con él la vista previa)', async () => {
    const toggle = byTestId<HTMLInputElement>('print-section-toggle-customer');
    toggle.click();
    await settle();
    expect(section('customer').enabled).toBeFalse();
    expect(updates).toBe(1);

    byTestId<HTMLInputElement>('print-section-toggle-qr').click();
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

  describe('solo lectura (r1 H5)', () => {
    beforeEach(async () => {
      fixture.componentRef.setInput('readOnly', true);
      await settle();
    });

    it('los controles quedan deshabilitados y el cuerpo del bloque abierto es un fieldset deshabilitado', () => {
      expect(byTestId<HTMLInputElement>('print-section-toggle-customer').disabled).toBeTrue();
      const up = Array.from(root().querySelectorAll<HTMLButtonElement>('button[title="Subir sección"], button[title="Bajar sección"]'));
      expect(up.every((button) => button.disabled)).toBeTrue();
      expect(byTestId<HTMLFieldSetElement>('print-section-body-header').disabled).toBeTrue();
    });

    it('ningún cambio llega al borrador, ni siquiera llamando a los métodos', async () => {
      const editor = fixture.componentInstance;
      editor.toggleSection('customer', { target: { checked: false } } as unknown as Event);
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
