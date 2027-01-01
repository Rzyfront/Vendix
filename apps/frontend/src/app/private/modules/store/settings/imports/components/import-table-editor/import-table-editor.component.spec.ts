import { Component, type WritableSignal, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import {
  importColumnsFixture,
  importRepeatedFixture,
  importReviewProviders,
  importRowFixture,
  importRowsFixture,
  useImportChoices,
} from '../../pages/run/review/review.testing';
import type { ImportReviewRow } from '../../services/review.api';
import { ImportTableEditorComponent } from './import-table-editor.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { IMPORT_WIDE_SCREEN, type ImportCellsEdit } from './table-editor-model';

/** Como lo usa Revisar: una elección por fila repetida y otra para todas. */
@Component({
  standalone: true,
  imports: [ImportTableEditorComponent],
  template: `
    <app-import-table-editor [page]="page" [tableColumns]="columns" target="products" label="Productos">
      <p choiceForAll>Para todos</p>
      <ng-template #rowChoice let-row><button type="button" aria-pressed="false" tabindex="-1">Elegir {{ row.row_number }}</button
        ><button type="button" aria-pressed="true" tabindex="-1">Dejar {{ row.row_number }}</button></ng-template
      >
    </app-import-table-editor>
  `,
})
class ChoiceHostComponent {
  readonly columns = importColumnsFixture();
  readonly page = importRowsFixture([
    importRowFixture(2),
    importRepeatedFixture(3),
  ]);
}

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
    expect(cell(1, 3).querySelector('.line-through')!.textContent).toBe('$45.000');
    expect(cell(1, 3).textContent).toContain('$48.000');
  });

  it('el dinero y las cantidades se leen con sus miles; se corrige el valor tal cual y el código no se toca', async () => {
    const cells = ['48000', '12.5', '1.000', '28000', 'abc'].map((value, i) => ({ column: String(i), value }));
    show([importRowFixture(2, { cells })]);
    const fields = ['base_price', 'cost_price', 'base_price', 'sku', 'stock_quantity'];
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: cells.map(({ column }, i) => ({ column, header: `C${i}`, samples: [], field: fields[i], decided_by: 'rule' })),
      }),
    );
    fixture.detectChanges();
    const shown = [1, 2, 3, 4, 5].map((c) => cell(1, c).textContent!.trim());
    // «1.000» se carga como mil: así se lee.
    expect(shown).toEqual(['$48.000', '$12,5', '$1.000', '28000', 'abc']);
    cell(1, 1).focus();
    await press('Enter');
    expect((fixture.nativeElement.querySelector('[data-editor]') as HTMLInputElement).value).toBe('48000');
  });

  it('el símbolo va donde lo pone la tienda', () => {
    show([importRowFixture(2, { cells: [{ column: '2', value: '-48000' }] })]);
    expect(cell(1, 3).textContent!.trim()).toBe('-$48.000');
    const position = TestBed.inject(CurrencyFormatService).currencyPosition as unknown as WritableSignal<string>;
    position.set('after');
    fixture.detectChanges();
    expect(cell(1, 3).textContent!.trim()).toBe('-48.000$');
  });

  it('tres decimales: se leen como se cargan, y mientras se pregunta por ellos quedan como vinieron', () => {
    const read = (value: string, before?: string): string => {
      fixture.componentRef.setInput(
        'page',
        importRowsFixture([importRowFixture(2, { cells: [{ column: '2', value, ...(before ? { before } : {}) }] })]),
      );
      fixture.detectChanges();
      return cell(1, 3).textContent!.replace(/\s+/g, ' ').trim();
    };
    show([importRowFixture(2)]);
    expect(read('833.333')).toBe('$833.333');
    // El servidor agrega un cuarto decimal cuando de verdad son decimales.
    expect(read('833.3330')).toBe('$833,333');
    expect(read('0.125')).toBe('$0,125');
    expect(read('0012')).toBe('0012');
    // Lo que ya está guardado nunca trae miles.
    expect(read('900', '833.333')).toContain('$833,333');
    fixture.componentRef.setInput('undecided', new Set(['2']));
    expect(read('833.333')).toBe('833.333');
  });

  it('categoría y marca que se crean: lo dice su celda con el nombre; sin esa columna, lo dice la fila', () => {
    const creates = (field: string, noun: string, name: string) => ({
      field,
      code: 'will_create_reference',
      message: `Se creará la ${noun} «${name}».`,
      severity: 'warning' as const,
    });
    const el = show([
      importRowFixture(2, {
        cells: [
          { column: '0', value: 'Queso' },
          { column: '1', value: 'Lacteos' },
          { column: '2', value: 'Aseo, Granos, Hogar' },
        ],
        issues: [
          creates('category_names', 'categoría', 'Lacteos'),
          creates('tags', 'categoría', 'Aseo'),
          creates('tags', 'categoría', 'Hogar'),
          creates('brand_name', 'marca', 'Prueba'),
        ],
      }),
    ]);
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: ['name', 'category_names', 'tags'].map((field, i) => ({
          column: String(i),
          header: field,
          samples: [],
          field,
          decided_by: 'rule',
        })),
      }),
    );
    fixture.detectChanges();
    const note = (c: number): string => document.getElementById(cell(1, c).getAttribute('aria-describedby')!)!.textContent!.trim();
    expect(note(2)).toBe('Nueva: se crea al cargar');
    expect(note(3)).toBe('Nuevas: «Aseo» y «Hogar» se crean al cargar');
    const choice = el.querySelector('[data-choice]')!.textContent!;
    expect(choice).toContain('Se creará la marca «Prueba».');
    expect(choice).not.toContain('Lacteos');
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

  it('si la persona pulsa un lugar vacío, la siguiente lectura no le devuelve el foco a la celda', async () => {
    show([importRowFixture(2), importRowFixture(3)]);
    cell(1, 1).focus();
    cell(1, 1).blur();
    await settle();
    fixture.componentRef.setInput('page', importRowsFixture([importRowFixture(2)]));
    fixture.detectChanges();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  describe('elegir qué hacer con los repetidos (u6-18, §18.4.3)', () => {
    useImportChoices();
    const host = (isWide: boolean): HTMLElement => {
      wide.set(isWide);
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [provideRouter([]), ...importReviewProviders(), { provide: IMPORT_WIDE_SCREEN, useValue: wide }],
      });
      const created = TestBed.createComponent(ChoiceHostComponent);
      document.body.appendChild(created.nativeElement);
      created.detectChanges();
      return created.nativeElement;
    };

    it('recibe la elección por fila repetida y la de todas, en la cuadrícula y en el teléfono', () => {
      for (const isWide of [true, false]) {
        const el = host(isWide);
        expect(el.textContent).toContain('Para todos');
        expect(el.textContent).toContain('Elegir 3');
        expect(el.textContent).not.toContain('Elegir 2');
        expect(el.querySelector('[data-testid="match-choice"]')).toBeNull();
        // En el teléfono la elección vive dentro de la tarjeta de su fila.
        if (!isWide) expect(el.querySelector('[role="listitem"][data-row="Productos!3"]')!.textContent).toContain('Elegir 3');
      }
    });

    it('teclado: Enter entra a la opción marcada, izquierda y derecha las recorren, Esc vuelve y abajo sigue', () => {
      const el = host(true);
      const choice = el.querySelector<HTMLElement>('[data-row="Productos!3"] [data-choice]')!;
      const key = (name: string): void => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      };
      choice.focus();
      key('Enter');
      expect(document.activeElement!.textContent).toContain('Dejar 3');
      key('ArrowLeft');
      expect(document.activeElement!.textContent).toContain('Elegir 3');
      key('ArrowRight');
      key('ArrowRight');
      expect(document.activeElement!.textContent).toContain('Dejar 3');
      key('Escape');
      expect(document.activeElement).toBe(choice);
      key('Enter');
      key('ArrowUp');
      expect((document.activeElement as HTMLElement).dataset['r']).toBe('1');
    });

    it('el estado de la fila dice la opción elegida', () => {
      const badge = (row: ImportReviewRow): string => {
        TestBed.resetTestingModule();
        return show([row]).querySelector('[data-choice] app-badge')!.textContent!.trim();
      };
      expect(badge(importRepeatedFixture(2, { action: 'update', existing_choice: 'update' }))).toBe('Se actualiza');
      expect(badge(importRepeatedFixture(2, { action: 'update', existing_choice: 'replace' }))).toBe('Se reemplaza');
      expect(badge(importRepeatedFixture(2, { action: 'error', status: 'error', existing_choice: 'create_separate' }))).toBe('Falta un código propio');
      expect(badge(importRepeatedFixture(2, { action: 'update', existing_choice: 'update', match: { by: 'document', other_store: true } }))).toBe(
        'Se agrega a tu tienda',
      );
    });
  });

  it('en el teléfono: «Ver N campos más» también cuando se puede corregir; una fila excluida solo se lee', async () => {
    wide.set(false);
    const cells = Array.from({ length: 6 }, (_, i) => ({ column: String(i), value: `v${i}` }));
    const el = show([importRowFixture(2, { cells, excluded: true, status: 'excluded' })]);
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: cells.map(({ column }) => ({
          column,
          header: `Dato ${column}`,
          samples: [],
          field: column === '0' ? 'name' : `f${column}`,
          decided_by: 'rule',
        })),
      }),
    );
    fixture.detectChanges();
    const more = el.querySelector<HTMLButtonElement>('[data-more] button')!;
    expect(more.textContent).toContain('Ver 2 campos más');
    more.click();
    await settle();
    fixture.detectChanges();
    const form = el.querySelector<HTMLElement>('app-import-row-form')!;
    expect(form.querySelectorAll('input').length).toBe(6);
    expect(form.textContent).not.toContain('Guardar cambios');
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

  it('en el teléfono: ningún aviso de una celda se queda por fuera de la tarjeta', () => {
    wide.set(false);
    const created = (field: string, noun: string, name: string) => ({
      field,
      code: 'will_create_reference',
      message: `Se creará la ${noun} «${name}».`,
      severity: 'warning' as const,
    });
    const el = show([
      importRowFixture(2, {
        cells: [
          { column: '0', value: 'Queso' },
          { column: '1', value: '7701', derived: true },
          { column: '2', value: 'x', error: { code: 'invalid', message: 'Escribe un número' } },
          { column: '3', value: 'Queso' },
          { column: '4', value: 'Alpina' },
          { column: '5', value: 'Nota' },
        ],
        issues: [created('category_names', 'categoría', 'Queso'), created('brand_name', 'marca', 'Alpina')],
      }),
    ]);
    fixture.componentRef.setInput(
      'tableColumns',
      importColumnsFixture({
        columns: ['name', 'sku', 'base_price', 'category_names', 'brand_name', 'description'].map((field, i) => ({
          column: String(i),
          header: field,
          samples: [],
          field,
          decided_by: 'rule',
        })),
      }),
    );
    fixture.detectChanges();
    const card = el.querySelector('[role="listitem"]')!;
    expect(card.querySelectorAll('dt').length).toBe(4);
    expect(card.textContent!.match(/Nueva: se crea al cargar/g)!.length).toBe(2);
    expect(card.textContent).toContain('Ver 1 campo más');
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
