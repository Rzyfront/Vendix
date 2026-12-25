import { signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import {
  importColumnsFixture,
  importReviewProviders,
  importRowFixture,
  importRowsFixture,
} from '../../pages/run/review/review.testing';
import type { ImportReviewRow } from '../../services/review.api';
import { ImportTableEditorComponent } from './import-table-editor.component';
import { IMPORT_WIDE_SCREEN, type ImportCellsEdit } from './table-editor-model';

const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('ImportTableEditor (u5-03a, §14.4 «Tabla» · §14.8)', () => {
  let fixture: ComponentFixture<ImportTableEditorComponent>;
  let edits: ImportCellsEdit[];
  const wide = signal(true);

  const show = (rows: ImportReviewRow[], page = 1, total = rows.length): HTMLElement => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), ...importReviewProviders(), { provide: IMPORT_WIDE_SCREEN, useValue: wide }],
    });
    fixture = TestBed.createComponent(ImportTableEditorComponent);
    fixture.componentRef.setInput('page', importRowsFixture(rows, { page, total }));
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: [
          ...importColumnsFixture().columns,
          { column: '3', header: 'Interno', samples: [], field: null, decided_by: 'user' },
        ],
      }),
    );
    fixture.componentRef.setInput('target', 'products');
    fixture.componentRef.setInput('label', 'Productos');
    edits = [];
    fixture.componentInstance.cellsEdited.subscribe((edit) => edits.push(edit));
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const cell = (r: number, c: number): HTMLElement =>
    fixture.nativeElement.querySelector(`[data-r="${r}"][data-c="${c}"]`);
  const press = async (key: string, init: KeyboardEventInit = {}): Promise<void> => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    await settle();
    fixture.detectChanges();
  };
  const broken = importRowFixture(3, {
    action: 'error',
    status: 'error',
    cells: [
      { column: '0', value: 'Camisa Roja L' },
      { column: '1', value: '', error: { code: 'required', message: 'Falta el SKU: escríbelo o excluye la fila' } },
      { column: '2', value: '52000' },
    ],
    issues: [{ field: 'sku', code: 'required', message: 'Falta el SKU: escríbelo o excluye la fila', severity: 'error' }],
  });

  beforeEach(() => wide.set(true));

  it('es una cuadrícula con sus totales, una sola celda en el orden de Tab y sin la columna que no se importa', () => {
    const el = show([importRowFixture(52), importRowFixture(53)], 2, 52);
    const grid = el.querySelector('table')!;
    expect(grid.getAttribute('role')).toBe('grid');
    expect(grid.getAttribute('aria-rowcount')).toBe('53');
    expect(grid.getAttribute('aria-colcount')).toBe('6');
    expect(grid.querySelector('tbody tr')!.getAttribute('aria-rowindex')).toBe('52');
    expect(grid.querySelectorAll('[tabindex="0"]').length).toBe(1);
    expect(grid.textContent).toContain('← «Código»');
    expect(grid.textContent).not.toContain('Interno');
  });

  it('flechas, Inicio y Fin mueven el foco; Enter corrige y guarda; Esc cancela', async () => {
    show([importRowFixture(2), importRowFixture(3)]);
    cell(1, 1).focus();
    await press('ArrowDown');
    expect(document.activeElement).toBe(cell(2, 1));
    await press('End');
    expect(document.activeElement).toBe(cell(2, 5));
    await press('Home');
    expect(document.activeElement).toBe(cell(2, 0));
    await press('ArrowRight');
    await press('F2');
    const editor = (): HTMLInputElement => fixture.nativeElement.querySelector('[data-editor]');
    expect(document.activeElement).toBe(editor());
    expect(editor().getAttribute('aria-label')).toBe('Nombre, fila 3');
    editor().value = 'Otro';
    editor().dispatchEvent(new Event('input'));
    await press('Escape');
    expect(edits).toEqual([]);
    expect(document.activeElement).toBe(cell(2, 1));
    await press('Enter');
    editor().value = 'Gorra';
    editor().dispatchEvent(new Event('input'));
    await press('Enter');
    expect(edits.map((edit) => [edit.row.row_ref, edit.cells])).toEqual([['Productos!3', { '0': 'Gorra' }]]);
    expect(document.activeElement).toBe(cell(2, 1));
  });

  it('celda con error: aria-invalid y su mensaje debajo; el mensaje no se repite en «Qué hacer»', () => {
    const el = show([broken]);
    const wrong = cell(1, 2);
    expect(wrong.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(wrong.getAttribute('aria-describedby')!)!.textContent).toContain('Falta el SKU');
    expect(el.querySelector('[data-choice]')!.textContent).toContain('Con error');
    expect(el.textContent!.match(/Falta el SKU/g)!.length).toBe(1);
  });

  it('SKU tomado del código de barras: lleva su aviso y se corrige en la celda', async () => {
    TestBed.resetTestingModule();
    show([importRowFixture(2)]);
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: [importColumnsFixture().columns[0]],
        derived_columns: [{ column: 'sku', header: 'SKU', field: 'sku' }],
      }),
    );
    fixture.componentRef.setInput(
      'page',
      importRowsFixture([
        importRowFixture(2, {
          cells: [
            { column: '0', value: 'Camisa' },
            { column: 'sku', value: '7701234567890', derived: true },
          ],
          issues: [{ code: 'derived_key', message: 'La fila no trae SKU…', severity: 'warning' }],
        }),
      ]),
    );
    fixture.detectChanges();
    expect(cell(1, 2).textContent).toContain('Usamos el código de barras como SKU');
    cell(1, 2).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    fixture.detectChanges();
    const editor = fixture.nativeElement.querySelector('[data-editor]') as HTMLInputElement;
    editor.value = 'CA-9';
    editor.dispatchEvent(new Event('input'));
    await press('Enter');
    expect(edits[0].cells).toEqual({ sku: 'CA-9' });
  });

  it('actualización: el valor de antes tachado y el nuevo', () => {
    show([
      importRowFixture(2, {
        action: 'update',
        cells: [
          { column: '0', value: 'Camisa' },
          { column: '1', value: 'CA-1' },
          { column: '2', value: '48000', before: '45000' },
        ],
      }),
    ]);
    expect(cell(1, 3).querySelector('.line-through')!.textContent).toBe('45000');
    expect(cell(1, 3).textContent).toContain('48000');
  });

  it('excluir, incluir y Alt+↓', async () => {
    const el = show([importRowFixture(2), importRowFixture(3, { excluded: true, status: 'excluded' })]);
    const changes: [string, boolean][] = [];
    fixture.componentInstance.excludedChange.subscribe((change) => changes.push([change.row.row_ref, change.excluded]));
    const next = jasmine.createSpy('nextPending');
    fixture.componentInstance.nextPending.subscribe(next);
    el.querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 2"]')!.click();
    el.querySelector<HTMLButtonElement>('button[aria-label="Incluir Producto 3"]')!.click();
    expect(changes).toEqual([
      ['Productos!2', true],
      ['Productos!3', false],
    ]);
    cell(1, 1).focus();
    await press('ArrowDown', { altKey: true });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('si la fila corregida se va con su filtro, el foco queda en la que ocupa su lugar', async () => {
    show([broken, importRowFixture(4)]);
    cell(1, 2).focus();
    fixture.componentRef.setInput('page', importRowsFixture([importRowFixture(4)]));
    fixture.detectChanges();
    await settle();
    expect(document.activeElement).toBe(cell(1, 2));
  });

  it('más de una página: se pide la siguiente al servidor', () => {
    const el = show([importRowFixture(2)], 1, 120);
    const pages: number[] = [];
    fixture.componentInstance.pageChange.subscribe((page) => pages.push(page));
    const button = Array.from(el.querySelectorAll('app-pagination button')).find((entry) => entry.textContent?.trim() === '2');
    (button as HTMLButtonElement).click();
    expect(pages).toEqual([2]);
  });

  it('en el teléfono: una tarjeta por fila y «Corregir» abre todos sus datos', async () => {
    wide.set(false);
    const el = show([broken]);
    expect(el.querySelector('table')).toBeNull();
    const card = el.querySelector<HTMLElement>('[role="list"] [role="listitem"]')!;
    expect(card.textContent).toContain('Camisa Roja L');
    expect(card.textContent).toContain('Falta el SKU: escríbelo o excluye la fila');
    el.querySelector<HTMLButtonElement>('button[aria-label="Corregir Camisa Roja L"]')!.click();
    await settle();
    fixture.detectChanges();
    await settle();
    const form = el.querySelector<HTMLElement>('app-import-row-form')!;
    const inputs = form.querySelectorAll('input');
    expect(inputs.length).toBe(3);
    inputs[1].value = 'CR-L';
    inputs[1].dispatchEvent(new Event('input'));
    fixture.detectChanges();
    Array.from(form.querySelectorAll('button'))
      .find((entry) => entry.textContent?.includes('Guardar cambios'))!
      .click();
    expect(edits.map((edit) => edit.cells)).toEqual([{ '1': 'CR-L' }]);
  });

  it('solo lectura: se recorre pero no se corrige ni se excluye', async () => {
    const el = show([importRowFixture(2)]);
    fixture.componentRef.setInput('readOnly', true);
    fixture.detectChanges();
    cell(1, 1).focus();
    await press('Enter');
    expect(el.querySelector('[data-editor]')).toBeNull();
    expect(cell(1, 1).getAttribute('aria-readonly')).toBe('true');
    expect(el.querySelector('button[aria-label^="Excluir"]')).toBeNull();
  });
});
