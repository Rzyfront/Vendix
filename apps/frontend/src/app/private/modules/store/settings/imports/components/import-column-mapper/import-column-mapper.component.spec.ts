import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { importColumnsFixture, importDecisionFixture, importReviewProviders } from '../../pages/run/review/review.testing';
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

  it('dice cuántas reconoció y el estado de cada una', async () => {
    await open();
    expect(fixture.nativeElement.textContent).toContain('Reconocí 1 de 3 columnas');
    const states = ['0', '1', '2'].map((column) => line(column).querySelector('[data-state]')!.textContent!.trim());
    expect(states).toEqual(['Se importa', 'No se importa', 'Falta elegir']);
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
});
