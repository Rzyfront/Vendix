import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { PrintFormatDefinition } from '../../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import { PrintColumnsEditorComponent } from './print-columns-editor.component';

function definition(): PrintFormatDefinition {
  return {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
    sections: [{ id: 'items', type: 'items_table', title: 'Productos', enabled: true, order: 1 }],
    columns: [
      { id: 'col_desc', key: 'description', label: 'Descripción', enabled: true, width_percent: 60, align: 'left' },
      { id: 'col_total', key: 'total', label: 'Total', enabled: true, width_percent: 30, align: 'right' },
    ],
  } as unknown as PrintFormatDefinition;
}

/** QUI-1199 r1 H5: the columns of a read-only template can be read, never changed. */
describe('PrintColumnsEditorComponent (QUI-1199 r1 H5)', () => {
  let fixture: ComponentFixture<PrintColumnsEditorComponent>;
  let draft: ReturnType<typeof signal<PrintFormatDefinition | null>>;
  let updates: number;

  beforeEach(async () => {
    draft = signal<PrintFormatDefinition | null>(definition());
    updates = 0;
    const facade = {
      draftDefinition: draft,
      updateDraftDefinition: (updater: (current: PrintFormatDefinition) => PrintFormatDefinition) => {
        updates++;
        draft.set(updater(JSON.parse(JSON.stringify(draft()))));
      },
    };
    await TestBed.configureTestingModule({
      imports: [PrintColumnsEditorComponent],
      providers: [{ provide: PrintFormatsFacade, useValue: facade }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintColumnsEditorComponent);
    await settle();
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const body = () => fixture.nativeElement.querySelector('[data-testid="print-columns-editor"]') as HTMLFieldSetElement;

  it('editable: cambiar una columna actualiza el borrador', async () => {
    expect(body().disabled).toBeFalse();
    fixture.componentInstance.updateAlign('col_desc', 'center');
    await settle();
    expect(updates).toBe(1);
    expect(draft()!.columns![0].align).toBe('center');
  });

  it('solo lectura: todo el editor queda deshabilitado y ningún método cambia el borrador', async () => {
    fixture.componentRef.setInput('readOnly', true);
    await settle();
    const controls = Array.from(body().querySelectorAll<HTMLInputElement>('input, button, select'));

    expect(body().disabled).toBeTrue();
    expect(controls.length).toBeGreaterThan(0);

    const editor = fixture.componentInstance;
    editor.toggleColumn('col_desc', { target: { checked: false } } as unknown as Event);
    editor.updateLabel('col_desc', 'Otro');
    editor.updateWidth('col_desc', 10);
    editor.updateAlign('col_desc', 'right');
    editor.toggleItemDetail('show_sku', { target: { checked: true } } as unknown as Event);
    editor.autoBalanceColumns();

    expect(updates).toBe(0);
    expect(draft()).toEqual(definition());
  });
});
