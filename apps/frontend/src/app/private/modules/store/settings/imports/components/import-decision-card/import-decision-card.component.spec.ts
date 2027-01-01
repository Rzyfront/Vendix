import { type ComponentFixture, TestBed } from '@angular/core/testing';

import type { ImportDecisionView } from '../../../../../../../shared/constants/imports-contract';
import { importDecisionText } from '../../constants/copy/review';
import { importDecisionFixture, importReviewProviders } from '../../pages/run/review/review.testing';
import { ImportDecisionCardComponent, type ImportDecisionAnswer } from './import-decision-card.component';

describe('ImportDecisionCard (u5-03a, §14.5)', () => {
  let fixture: ComponentFixture<ImportDecisionCardComponent>;
  let answers: ImportDecisionAnswer[];

  const show = (patch: Partial<ImportDecisionView>): HTMLElement => {
    TestBed.configureTestingModule({ providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportDecisionCardComponent);
    const decision = importDecisionFixture(patch);
    fixture.componentRef.setInput('decision', decision);
    fixture.componentRef.setInput('title', importDecisionText(decision, { sheet: 'Hoja1', column: 'Cantidad' }).title);
    answers = [];
    fixture.componentInstance.answer.subscribe((answer) => answers.push(answer));
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const button = (el: HTMLElement, label: string): HTMLButtonElement =>
    Array.from(el.querySelectorAll('button')).find((entry) => entry.textContent?.includes(label))!;
  const many = (n: number): ImportDecisionView['options'] =>
    Array.from({ length: n }, (_, i) => ({ value: `${i + 1}`, label: `Opción ${i + 1}` }));

  it('bajo impacto: pastillas que guardan al pulsar, con la sugerida primero', () => {
    const el = show({ suggested: 'keep_first', suggested_by: 'rule', details: { keys: 7 } });
    expect(el.querySelector('h3')!.textContent).toContain('7 registros se repiten en el archivo');
    expect(el.querySelector('[data-testid="origin"]')!.textContent).toContain('Lo reconocimos');
    const pills = Array.from(el.querySelectorAll('[role="group"] button'));
    expect(pills[0].textContent!.replace(/\s+/g, ' ').trim()).toBe('Quedarme con la primera · Sugerida');
    expect(pills.every((pill) => pill.hasAttribute('aria-pressed'))).toBeTrue();
    button(el, 'Quedarme con la última').click();
    expect(answers).toEqual([{ value: 'keep_last' }]);
  });

  it('quién sugirió: recordado, IA o nadie', () => {
    expect(show({ suggested: 'keep_last', suggested_by: 'cache' }).textContent).toContain('Recordado');
    TestBed.resetTestingModule();
    expect(show({ suggested: 'keep_last', suggested_by: 'classifier' }).textContent).toContain('Sugerido por IA');
    TestBed.resetTestingModule();
    expect(show({}).textContent).toContain('Elige tú');
  });

  it('más de 6 opciones de bajo impacto: 3 probables y «Otro…»', () => {
    const el = show({ kind: 'target', options: many(9) });
    expect(el.querySelector('h3')!.textContent).toContain('¿Qué datos tiene «Hoja1»?');
    expect(el.querySelectorAll('[role="group"] button').length).toBe(3);
    el.querySelector<HTMLButtonElement>('app-selector button')!.click();
    fixture.detectChanges();
    button(el, 'Opción 8').click();
    expect(answers).toEqual([{ value: '8' }]);
  });

  it('alto impacto: nada marcado; sin elegir dice «Elige una opción» y no guarda', () => {
    const el = show({
      kind: 'movement',
      impact: 'high',
      suggested: 'initial_stock',
      suggested_by: 'rule',
      options: [
        { value: 'initial_stock', label: 'initial_stock' },
        { value: 'stock_count', label: 'stock_count' },
      ],
    });
    expect(el.querySelector('h3')!.textContent).toContain('¿Qué hacemos con estas cantidades?');
    expect(el.textContent).toContain('Conteo: reemplaza tu stock por esta cantidad');
    expect(el.textContent).not.toContain('stock_count');
    expect(el.textContent).toContain('Recomendada');
    const group = el.querySelector('[role="radiogroup"]')!;
    expect(group.querySelectorAll('input:checked').length).toBe(0);
    expect(button(el, 'Guardar decisión').disabled).toBeFalse();
    button(el, 'Guardar decisión').click();
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('Elige una opción');
    expect(group.contains(document.activeElement)).toBeTrue();
    expect(answers).toEqual([]);
    group.querySelectorAll<HTMLInputElement>('input')[1].click();
    fixture.detectChanges();
    expect(answers).toEqual([]);
    button(el, 'Guardar decisión').click();
    expect(answers).toEqual([{ value: 'stock_count' }]);
  });

  it('bodegas: con muchas, un selector por nombre que se guarda con el botón', () => {
    const el = show({ kind: 'location', impact: 'high', options: many(8) });
    expect(el.querySelector('h3')!.textContent).toContain('¿A qué bodega entra este inventario?');
    expect(el.querySelector('[role="radiogroup"]')).toBeNull();
    el.querySelector<HTMLButtonElement>('app-selector button')!.click();
    fixture.detectChanges();
    button(el, 'Opción 5').click();
    fixture.detectChanges();
    expect(answers).toEqual([]);
    button(el, 'Guardar decisión').click();
    expect(answers).toEqual([{ value: '5' }]);
  });

  it('confirmación escrita: sin CARGAR no guarda; en minúsculas sirve', () => {
    const el = show({ kind: 'movement', impact: 'high', requires_typed_confirmation: true, options: many(2) });
    el.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    fixture.detectChanges();
    button(el, 'Guardar decisión').click();
    fixture.detectChanges();
    expect(answers).toEqual([]);
    expect(el.querySelector('app-input')!.textContent).toContain('Escribe CARGAR para confirmar');
    const typed = el.querySelector<HTMLInputElement>('app-input input')!;
    typed.value = 'cargar';
    typed.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button(el, 'Guardar decisión').click();
    expect(answers).toEqual([{ value: '1', typed: 'cargar' }]);
  });

  // Como dueño de una quesería, en Revisar, quiero ver cómo entran 12,375 kg
  // antes de confirmar, para no cargar un inventario ni un costo equivocados.
  describe('productos que se venden por peso (u5-55)', () => {
    const example = {
      name: 'Queso costeño', quantity: 12.375, unit: 'kg', stock_quantity: 12375, stock_unit: 'g',
      price: 32000, price_unit: 'kg', cost: 21000, stock_cost: 21, stock_value: 259875, exact: true,
    };
    const card = (examples: object[]): Partial<ImportDecisionView> => ({
      kind: 'format', column: 'measure', impact: 'high',
      options: [
        { value: 'measure:kg/', label: 'Sí, se venden por peso', description: 'Queso costeño: 12,375 kg entran como 12.375 g.' },
        { value: 'unit', label: 'No, se venden por unidad' },
      ],
      details: { message: '1 producto trae una cantidad con decimales. ¿Se vende por peso?', rows: 1, examples },
    });
    const value = (el: HTMLElement, row: string): string =>
      el.querySelector(`[data-testid="measure-example"] [data-row="${row}"] dd`)!.textContent!.replace(/\s+/g, ' ').trim();

    it('se ve la conversión, con precio, costo y valor, y se confirma con el botón', () => {
      const el = show(card([example]));
      expect(el.querySelector('h3')!.textContent).toContain('¿Se vende por peso?');
      expect(value(el, 'quantity')).toBe('12,375 kg = 12.375 g');
      expect(value(el, 'price')).toBe('$32.000 / kg');
      expect(value(el, 'cost')).toBe('$21.000 / kg');
      expect(value(el, 'stock_cost')).toBe('$21 / g');
      expect(value(el, 'value')).toBe('$259.875');
      expect(el.querySelector('[data-testid="measure-inexact"]')).toBeNull();
      expect(el.querySelectorAll('input:checked').length).toBe(0);
      el.querySelector<HTMLInputElement>('input[value="measure:kg/"]')!.click();
      expect(answers).toEqual([]);
      fixture.detectChanges();
      button(el, 'Guardar decisión').click();
      expect(answers).toEqual([{ value: 'measure:kg/' }]);
    });

    it('sin unidad en el archivo, al marcar una opción se ve su conversión antes de guardar', () => {
      const open = card([]);
      const el = show({
        ...open,
        options: [{ value: 'measure:/kg', label: 'Sí, en kilos' }, { value: 'measure:/lb', label: 'Sí, en libras' }, { value: 'unit', label: 'No, se venden por unidad' }],
        details: { ...open.details, examples_by_option: { 'measure:/kg': [example], 'measure:/lb': [{ ...example, unit: 'lb', price_unit: 'lb' }] } },
      });
      const mark = (option: string) => {
        el.querySelector<HTMLInputElement>(`input[value="${option}"]`)!.click();
        fixture.detectChanges();
      };
      expect(el.querySelector('[data-testid="measure-example"]')).toBeNull();
      mark('measure:/kg');
      expect([value(el, 'price'), value(el, 'value')]).toEqual(['$32.000 / kg', '$259.875']);
      mark('measure:/lb');
      expect(value(el, 'price')).toBe('$32.000 / lb');
      mark('unit');
      expect(el.querySelector('[data-testid="measure-example"]')).toBeNull();
      expect(answers).toEqual([]);
    });

    it('si el costo no da exacto lo dice; sin costo no inventa uno', () => {
      expect(show(card([{ ...example, exact: false }])).querySelector('[data-testid="measure-inexact"]')!.textContent).toContain('no da exacto');
      TestBed.resetTestingModule();
      const el = show(card([{ ...example, cost: null, stock_cost: null, stock_value: null }]));
      expect(el.querySelector('[data-row="cost"], [data-row="stock_cost"], [data-row="value"]')).toBeNull();
    });
  });

  it('solo lectura: no se puede guardar', () => {
    const el = show({ kind: 'location', impact: 'high', options: many(2) });
    fixture.componentRef.setInput('readOnly', true);
    fixture.detectChanges();
    expect(button(el, 'Guardar decisión')).toBeUndefined();
    expect(el.querySelectorAll('input:not([disabled])').length).toBe(0);
  });

  it('formato y desactivados preguntan en palabras simples', () => {
    const format = (value: string): string =>
      importDecisionText(importDecisionFixture({ kind: 'format', options: [{ value, label: value }] }), {
        sheet: '',
        column: 'Fecha',
      }).title;
    expect(format('dmy')).toBe('¿Cómo vienen las fechas de «Fecha»?');
    expect(format('comma')).toBe('¿Cómo vienen los decimales de «Fecha»?');
    expect(format('split')).toBe('¿Partimos la columna «Fecha»?');
    expect(format('strip')).toBe('¿Quitamos la unidad de «Fecha»?');
  });

  it('aprobación de ajustes: dice cuántas filas, qué hace cada respuesta y nada viene marcado (u6-18)', () => {
    const decision = importDecisionFixture({
      kind: 'approval',
      impact: 'high',
      options: [
        { value: 'request', label: 'Solicitar aprobación para las 12 filas' },
        { value: 'exclude', label: 'Excluir conteos y ajustes' },
      ],
      details: { governed: 12, message: 'Esta tienda exige aprobación para ajustes de inventario: 12 filas' },
    });
    expect(importDecisionText(decision, { sheet: '', column: '' }).title).toBe(
      'Esta tienda exige aprobación para ajustes de inventario: 12 filas',
    );
    const card = TestBed.createComponent(ImportDecisionCardComponent);
    card.componentRef.setInput('decision', decision);
    card.componentRef.setInput('title', 'x');
    const answers: unknown[] = [];
    card.componentInstance.answer.subscribe((value) => answers.push(value));
    card.detectChanges();
    const el: HTMLElement = card.nativeElement;
    expect(el.querySelectorAll('input:checked').length).toBe(0);
    expect(el.textContent).toContain('La carga espera a que los aprueben y sigue sola');
    expect(el.textContent).toContain('Ese inventario queda como está; lo demás se carga');
    el.querySelector<HTMLInputElement>('input[value="exclude"]')!.click();
    card.componentInstance.save();
    expect(answers).toEqual([{ value: 'exclude' }]);
  });
});
