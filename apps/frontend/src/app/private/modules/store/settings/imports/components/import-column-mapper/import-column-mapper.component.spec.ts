import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { importColumnsFixture, importDecisionFixture, importReviewProviders, importRowFixture } from '../../pages/run/review/review.testing';
import type { ImportLayoutOp } from '../../services/review.api';
import { ImportColumnMapperComponent, type ImportColumnChoice } from './import-column-mapper.component';

const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('ImportColumnMapper (u5-03a, §14.4 «Columnas», D20)', () => {
  let fixture: ComponentFixture<ImportColumnMapperComponent>;
  let choices: ImportColumnChoice[];

  const columns = importColumnsFixture({
    columns: [
      { column: '0', header: 'Producto', samples: ['Camisa', 'Gorra', 'Falda'], field: 'name', decided_by: 'rule' },
      { column: '1', header: 'Obs', samples: [], field: null, decided_by: 'user' },
      { column: '2', header: '', samples: ['CA-1'], field: null, decided_by: 'none' },
    ],
    required_missing: ['sku'],
  });

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportColumnMapperComponent);
    fixture.componentRef.setInput('columns', columns);
    fixture.componentRef.setInput('decisions', [importDecisionFixture({ kind: 'column', column: '2' })]);
    choices = [];
    fixture.componentInstance.fieldChange.subscribe((choice) => choices.push(choice));
    document.body.appendChild(fixture.nativeElement);
  });

  const line = (column: string): HTMLElement => fixture.nativeElement.querySelector(`[data-column="${column}"]`);
  const pick = (column: string, label: string): void => {
    line(column).querySelector<HTMLButtonElement>('app-selector button')!.click();
    fixture.detectChanges();
    Array.from(line(column).querySelectorAll('button'))
      .find((button) => button.textContent?.includes(label))!
      .click();
    fixture.detectChanges();
  };
  const open = async (column: string | null = null): Promise<void> => {
    fixture.componentRef.setInput('focusColumn', column);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await settle();
  };

  it('cada columna con sus muestras y su dato; la pendiente no dice que se ignora', async () => {
    await open();
    expect(line('0').textContent).toContain('Camisa · Gorra · Falda');
    expect(line('0').querySelector('app-selector button')!.textContent).toContain('Nombre');
    expect(line('1').textContent).toContain('Sin datos en las primeras filas');
    expect(line('1').querySelector('app-selector button')!.textContent).toContain('No importar esta columna');
    expect(line('2').textContent).toContain('Columna 3');
    expect(line('2').querySelector('app-selector button')!.textContent).toContain('Elige un dato');
    expect(fixture.nativeElement.querySelector('[data-testid="missing-field"]').textContent).toContain(
      'Falta elegir la columna de «SKU»',
    );
  });

  it('el botón final es el principal (u5-55)', async () => {
    await open();
    const solid = Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('app-button[variant="primary"]'));
    expect(solid.map((button) => button.textContent!.trim())).toEqual(['Listo']);
  });

  it('se mapea a mano o se deja sin importar', async () => {
    await open();
    pick('2', 'SKU');
    pick('0', 'No importar esta columna');
    expect(choices).toEqual([
      { column: '2', field: 'sku' },
      { column: '0', field: null },
    ]);
  });

  it('nada entre el selector y la ventana recorta su lista, tampoco en la última fila', async () => {
    await open();
    line('2').querySelector<HTMLButtonElement>('app-selector button')!.click();
    fixture.detectChanges();
    const clips: string[] = [];
    let box: HTMLElement | null = line('2').querySelector<HTMLElement>('app-selector');
    // El cuerpo de la ventana sí se desplaza: con él se llega al resto de la lista.
    for (; box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY + box.className); box = box.parentElement) {
      if (/(hidden|clip)/.test(getComputedStyle(box).overflowY) || box.classList.contains('overflow-hidden')) clips.push(box.className);
    }
    expect(box).not.toBeNull();
    expect(clips).toEqual([]);
  });

  it('si el dato estaba en otra columna, avisa cuál queda sin importar', async () => {
    await open();
    pick('2', 'Nombre');
    expect(fixture.nativeElement.querySelector('[role="status"]').textContent).toContain('«Nombre» estaba en otra columna');
  });

  it('«Elegir» abre con el foco en esa columna', async () => {
    await open('2');
    expect(line('2').contains(document.activeElement)).toBeTrue();
  });

  it('formato y cantidad se responden en la línea de su columna', async () => {
    const format = importDecisionFixture({
      id: '91',
      kind: 'format',
      column: '0',
      options: [
        { value: 'dmy', label: 'Día/mes/año' },
        { value: 'mdy', label: 'Mes/día/año' },
      ],
    });
    fixture.componentRef.setInput('decisions', [format]);
    const decided = jasmine.createSpy('decide');
    fixture.componentInstance.decide.subscribe(decided);
    await open();
    expect(line('0').textContent).toContain('¿Cómo vienen las fechas de «Producto»?');
    expect(line('1').querySelector('app-import-decision-card')).toBeNull();
    Array.from(line('0').querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Mes/día/año'))!
      .click();
    expect(decided).toHaveBeenCalledOnceWith({ decision: format, answer: { value: 'mdy' } });
  });

  describe('ajustes de la forma de la tabla (u5-03, §14.4 «Columnas» · §7.6)', () => {
    let ops: ImportLayoutOp[];
    const say = (label: string, scope: ParentNode = fixture.nativeElement): HTMLButtonElement | undefined =>
      Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.replace(/\s+/g, ' ').includes(label));
    beforeEach(() => {
      ops = [];
      fixture.componentInstance.adjust.subscribe((op) => ops.push(op));
    });

    it('sin IA, «Partir…» por « talla » enseña las 2 partes antes de guardar', async () => {
      fixture.componentRef.setInput('columns', {
        ...columns,
        columns: [{ ...columns.columns[0], samples: ['Camisa azul talla M', 'Gorra Talla U', 'Falda'] }, ...columns.columns.slice(1)],
      });
      await open();
      say('Partir…', line('0'))!.click();
      fixture.detectChanges();
      const panel = line('0').querySelector<HTMLElement>('app-import-column-split')!;
      expect(panel.querySelector('[data-testid="split-preview"]')!.textContent).toContain('Con ese separador la columna queda igual');
      const by = panel.querySelector('select')!;
      by.selectedIndex = Array.from(by.options).findIndex((option) => option.text.trim() === 'Otro texto…');
      by.dispatchEvent(new Event('change'));
      fixture.detectChanges();
      say('Partir columna', panel)!.click();
      fixture.detectChanges();
      expect(ops).toEqual([]);
      expect(panel.textContent).toContain('Escribe el texto que separa');

      const text = panel.querySelector<HTMLInputElement>('app-input input')!;
      text.value = ' talla ';
      text.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      const parts = Array.from(panel.querySelectorAll('[data-testid="split-preview"] li')).map((sample) =>
        Array.from(sample.querySelectorAll('span')).map((part) => part.textContent!.trim()),
      );
      expect(parts).toEqual([['Camisa azul', 'M'], ['Gorra', 'U'], ['Falda']]);
      say('Partir columna', panel)!.click();
      expect(ops).toEqual([{ op: 'split', col: 0, separator: { text: ' talla ' } }]);
    });

    it('una columna partida ofrece «Volver a unir» y sus partes no se parten otra vez', async () => {
      fixture.componentRef.setInput('columns', {
        ...columns,
        columns: [columns.columns[0], { ...columns.columns[1], column: '~0' }],
        layout_ops: [{ op: 'split', col: 0, separator: '  ' }],
      });
      const joined: number[] = [];
      fixture.componentInstance.undoSplit.subscribe((index) => joined.push(index));
      await open();
      expect(say('Partir…')).toBeUndefined();
      say('Volver a unir', line('0'))!.click();
      expect(joined).toEqual([0]);
    });

    it('«Unir con la siguiente», encabezados y quitar filas solo en una tabla cuya forma se adivinó', async () => {
      const rows = [importRowFixture(1), importRowFixture(2)];
      fixture.componentRef.setInput('rows', rows);
      await open();
      expect(say('Unir con la siguiente')).toBeUndefined();
      expect(say('Usar esta fila como encabezados')).toBeUndefined();

      fixture.componentRef.setInput('columns', { ...columns, structural: true });
      fixture.detectChanges();
      say('Unir con la siguiente', line('0'))!.click();
      // La última no tiene con quién unirse.
      expect(say('Unir con la siguiente', line('2'))).toBeUndefined();
      say('Usar esta fila como encabezados')!.click();
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('input[aria-label="Marcar la fila 2 para quitarla"]')!.click();
      fixture.detectChanges();
      say('Quitar esta fila')!.click();
      expect(ops).toEqual([
        { op: 'merge', cols: [0, 1] },
        { op: 'header_row', row_ref: rows[0].row_ref },
        { op: 'drop_rows', row_refs: [rows[1].row_ref] },
      ]);
    });

    it('los datos que nombran algo de otra lista van al final y lo dicen; «Mejorar con IA» solo donde se puede', async () => {
      fixture.componentRef.setInput('columns', {
        ...columns,
        fields: [{ key: 'category_names', label: 'Categoría', required: false }, ...columns.fields],
      });
      await open();
      const labels = fixture.componentInstance.options().map((option) => option.label);
      expect(labels.slice(-2)).toEqual(['Categoría', 'No importar esta columna']);
      expect(fixture.componentInstance.options().find((option) => option.value === 'category_names')!.description).toBe(
        'Se relaciona con Categorías',
      );
      expect(say('Mejorar con IA')).toBeUndefined();
      fixture.componentRef.setInput('canImprove', true);
      fixture.detectChanges();
      expect(say('Mejorar con IA')).toBeDefined();
    });
  });
});
