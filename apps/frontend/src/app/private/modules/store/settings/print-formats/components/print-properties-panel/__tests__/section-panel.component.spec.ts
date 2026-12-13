import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { PrintFormatDefinition } from '../../../../../../../../core/models/print-formats.model';
import { PrintSectionPanelComponent } from '../section-panel.component';

function definition(): PrintFormatDefinition {
  return {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
    sections: [
      { id: 'a', type: 'header', title: 'Cabecera', enabled: true, order: 1 },
      { id: 'b', type: 'custom_text', title: 'Notas', enabled: true, order: 2 },
      { id: 'c', type: 'footer', title: 'Pie', enabled: true, order: 3 },
    ],
    columns: [],
  } as unknown as PrintFormatDefinition;
}

/**
 * QUI-1199 r3 (H4, H16) · Panel de un bloque: tamaño y peso propios, «Ocultar»
 * en los formatos de la tienda y «Eliminar» con confirmación en las plantillas.
 */
describe('PrintSectionPanelComponent (QUI-1199 r3)', () => {
  let fixture: ComponentFixture<PrintSectionPanelComponent>;
  let emitted: PrintFormatDefinition[];
  let input: PrintFormatDefinition;

  async function setup(removal: 'hide' | 'delete' = 'delete', sectionId = 'b'): Promise<void> {
    input = definition();
    emitted = [];
    await TestBed.configureTestingModule({ imports: [PrintSectionPanelComponent] }).compileComponents();
    fixture = TestBed.createComponent(PrintSectionPanelComponent);
    fixture.componentRef.setInput('definition', input);
    fixture.componentRef.setInput('sectionId', sectionId);
    fixture.componentRef.setInput('removal', removal);
    fixture.componentInstance.definitionChanged.subscribe((next) => emitted.push(next));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = <T extends HTMLElement>(id: string) => root().querySelector(`[data-testid="${id}"]`) as T | null;
  const last = () => emitted[emitted.length - 1];

  it('en un formato de la tienda «Eliminar» se vuelve «Ocultar» y apaga el bloque sin quitarlo', async () => {
    await setup('hide');
    expect(byTestId('print-section-remove')).toBeNull();

    byTestId<HTMLButtonElement>('print-section-hide')!.click();

    expect(last().sections.map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['b', false],
      ['c', true],
    ]);
  });

  it('en una plantilla de la biblioteca «Eliminar» pide confirmación antes de quitar el bloque', async () => {
    await setup('delete');
    expect(byTestId('print-section-hide')).toBeNull();

    byTestId<HTMLButtonElement>('print-section-remove')!.click();
    fixture.detectChanges();
    expect(emitted).toEqual([]);

    fixture.componentInstance.remove();
    expect(last().sections.map((s) => s.id)).toEqual(['a', 'c']);
    // Numbered like the document was (from 1), without touching the draft objects.
    expect(last().sections.map((s) => s.order)).toEqual([1, 2]);
    expect(input.sections.map((s) => s.order)).toEqual([1, 2, 3]);
  });

  it('duplicar clona los bloques, numera como el documento y no muta el borrador', async () => {
    await setup('delete', 'a');

    fixture.componentInstance.duplicate();

    expect(last().sections.map((s) => s.order)).toEqual([1, 2, 3, 4]);
    expect(last().sections[1].title).toBe('Cabecera (copia)');
    expect(input.sections.map((s) => s.order)).toEqual([1, 2, 3]);
    expect(last().sections[1]).not.toBe(input.sections[0]);
  });

  it('tamaño y peso de letra se guardan en section.style y al vaciarlos el bloque queda como antes', async () => {
    await setup();
    // The editor page feeds the panel with what it emitted; so does this helper.
    const change = (control: HTMLInputElement | HTMLSelectElement, value: string) => {
      control.value = value;
      control.dispatchEvent(new Event('change'));
      fixture.componentRef.setInput('definition', last());
      fixture.detectChanges();
    };
    const size = () => byTestId<HTMLInputElement>('print-section-font-size')!;
    const weight = () => byTestId<HTMLSelectElement>('print-section-font-weight')!;

    change(size(), '12');
    expect(last().sections[1].style).toEqual({ font_size_pt: 12 });

    change(weight(), 'bold');
    expect(last().sections[1].style).toEqual({ font_size_pt: 12, font_weight: 'bold' });

    change(size(), '');
    expect(last().sections[1].style).toEqual({ font_weight: 'bold' });

    change(weight(), '');
    expect('style' in last().sections[1]).toBeFalse();
    expect(last().sections[1]).toEqual(input.sections[1]);
  });

  it('un tamaño fuera de rango se lleva a 6–24 pt', async () => {
    await setup();
    const size = byTestId<HTMLInputElement>('print-section-font-size')!;

    size.value = '90';
    size.dispatchEvent(new Event('change'));

    expect(last().sections[1].style?.font_size_pt).toBe(24);
    expect(size.value).toBe('24');
  });
});
