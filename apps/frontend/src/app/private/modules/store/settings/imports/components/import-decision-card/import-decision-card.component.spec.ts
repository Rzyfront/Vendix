import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ChartAccountLookupService } from '../../../../../../../shared/services/chart-account-lookup.service';
import type { ImportDecisionView } from '../../../../../../../shared/constants/imports-contract';
import { importDecisionText, importNeedsTyped, importTypedConsequence } from '../../constants/copy/review';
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

  it('servicio de las reservas futuras: la tarjeta lo nombra, no dice «Columna 1» (u6-11)', () => {
    const named = (details: Record<string, unknown>) =>
      importDecisionText(importDecisionFixture({ kind: 'relation', details }), { sheet: 'Reservas', column: 'Columna 1' }).name;
    expect(named({ service: 'Corte de cabello' })).toBe('Relación de «Corte de cabello»');
    expect(named({})).toBe('Relación de «Columna 1»');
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

  it('teclado, bajo impacto: flechas y Tab recorren sin guardar; Enter sobre la opción guarda (u5-03)', () => {
    const el = show({ suggested: 'keep_first', suggested_by: 'rule' });
    const pill = button(el, 'Quedarme con la primera');
    expect(pill.tagName).toBe('BUTTON');
    expect(pill.type).toBe('button');
    pill.focus();
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Tab', 'Home', 'End']) {
      pill.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      pill.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
      expect(answers).withContext(key).toEqual([]);
    }
    button(el, 'Quedarme con la última').focus();
    expect(answers).toEqual([]);
    // Enter y Espacio son el clic de un botón de verdad.
    pill.click();
    expect(answers).toEqual([{ value: 'keep_first' }]);
  });

  it('mientras guarda, la opción conserva el foco y no se envía dos veces', () => {
    const el = show({});
    const pill = button(el, 'Quedarme con la última');
    pill.focus();
    fixture.componentRef.setInput('busy', true);
    fixture.detectChanges();
    expect(document.activeElement).toBe(pill);
    expect(pill.getAttribute('aria-disabled')).toBe('true');
    pill.click();
    expect(answers).toEqual([]);
  });

  it('segmento: su pregunta, la lista por nombre y se envía el id', () => {
    const el = show({
      kind: 'segment',
      options: [
        { value: '12', label: 'Mayoristas' },
        { value: '7', label: 'Clientes frecuentes' },
      ],
    });
    expect(el.querySelector('h3')!.textContent).toContain('¿A qué segmento entran estos clientes?');
    const names = Array.from(el.querySelectorAll('[role="group"] button')).map((pill) => pill.textContent!.trim());
    expect(names).toEqual(['Clientes frecuentes', 'Mayoristas']);
    button(el, 'Mayoristas').click();
    expect(answers).toEqual([{ value: '12' }]);
  });

  it('PUC: nada marcado, dice que queda aunque deshagas, y la salida se llama por lo que hace', () => {
    const el = show({
      kind: 'puc_seed',
      impact: 'high',
      options: [
        { value: 'seed', label: 'Sembrar el PUC y completarlo' },
        { value: 'exclude', label: 'exclude' },
      ],
    });
    expect(el.querySelectorAll('input:checked').length).toBe(0);
    expect(el.querySelector('[data-testid="lasting"]')!.textContent).toContain('Este cambio queda aunque deshagas la importación');
    expect(el.textContent).toContain('No cargar las tablas contables');
    expect(el.textContent).not.toContain('exclude');
  });

  it('cuentas de resultado: «Excluirlas» y «Corregir el archivo» no piden CARGAR; «Cargar igual» sí', () => {
    const el = show({
      kind: 'result_accounts',
      impact: 'high',
      requires_typed_confirmation: true,
      options: [
        { value: 'exclude', label: 'Excluirlas' },
        { value: 'fix', label: 'Corregir el archivo' },
        { value: 'load_december', label: 'Cargar igual' },
      ],
    });
    const corrected = jasmine.createSpy('correctFile');
    fixture.componentInstance.correctFile.subscribe(corrected);
    const mark = (value: string): void => {
      el.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
      fixture.detectChanges();
    };
    mark('exclude');
    expect(el.querySelector('app-input')).toBeNull();
    button(el, 'Guardar decisión').click();
    expect(answers).toEqual([{ value: 'exclude' }]);

    mark('fix');
    expect(el.querySelector('app-input')).toBeNull();
    button(el, 'Subir versión corregida').click();
    expect(corrected).toHaveBeenCalledTimes(1);

    mark('load_december');
    expect(el.querySelector('app-input')!.textContent).toContain('Escribe CARGAR para confirmar');
    expect(el.querySelector('[data-testid="consequence"]')!.textContent).toContain(
      'Las cuentas de resultado quedarán con saldo en el año nuevo',
    );
    button(el, 'Guardar decisión').click();
    expect(answers.length).toBe(1);
  });

  describe('cuadre de apertura (D16)', () => {
    const plug = (code: string, label: string) => ({ value: `plug:${code}:1000.00:credit`, label: `Cuadrar contra ${label}` });
    let found: { id: number; code: string; name: string };
    let asked: { codePrefixes?: string[] }[];
    const openPlug = (accounts: ImportDecisionView['options']): HTMLElement => {
      asked = [];
      const search = (_term: string, options: { codePrefixes?: string[] }) => {
        asked.push(options);
        return of({ items: [{ ...found, account_type: 'equity', accepts_entries: true }], total: 1, hasMore: false });
      };
      TestBed.overrideProvider(ChartAccountLookupService, { useValue: { search, firstPage: (options: { codePrefixes?: string[] }) => search('', options) } });
      return show({
        kind: 'opening_plug',
        impact: 'high',
        options: [...accounts, { value: 'fix', label: 'Corregir el archivo' }],
        details: { account_code: 'E-1', line: 'Cuadre de apertura', missing_side: 'credit' },
      });
    };
    const mark = (el: HTMLElement, index: number): void => {
      el.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index].click();
      fixture.detectChanges();
    };
    /** Abre la lista de cuentas y elige la única que trae. */
    const pick = async (el: HTMLElement): Promise<void> => {
      el.querySelector<HTMLElement>('app-account-select [role="button"]')!.click();
      fixture.detectChanges();
      await new Promise((resolve) => setTimeout(resolve, 400));
      fixture.detectChanges();
      button(el.querySelector('app-account-select')!, found.name).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      fixture.detectChanges();
    };

    it('dos salidas aunque haya muchas cuentas; la cuenta se busca en el PUC y se guarda la elegida', async () => {
      found = { id: 7, code: 'E-7', name: 'Capital' };
      const el = openPlug(Array.from({ length: 9 }, (_, i) => plug(`E-${i + 1}`, `E-${i + 1} Cuenta ${i + 1}`)));
      expect(el.querySelectorAll('input[type="radio"]').length).toBe(2);
      expect(el.querySelectorAll('input:checked').length).toBe(0);
      expect(el.querySelector('app-account-select')).toBeNull();
      mark(el, 0);
      expect(el.querySelector('app-account-select')!.textContent).toContain('E-1');
      await pick(el);
      expect(asked[0].codePrefixes).toContain('E-7');
      button(el, 'Guardar decisión').click();
      expect(answers).toEqual([{ value: 'plug:E-7:1000.00:credit' }]);
    });

    it('sin tocar la cuenta queda la del mapeo contable; una que el servidor no ofrece se rechaza y no la cambia', async () => {
      found = { id: 9, code: 'E-9', name: 'Otra' };
      const el = openPlug([plug('E-1', 'E-1 Utilidades'), plug('E-2', 'E-2 Capital')]);
      mark(el, 0);
      await pick(el);
      expect(el.querySelector('[data-testid="plug-account"] [role="alert"]')).not.toBeNull();
      button(el, 'Guardar decisión').click();
      expect(answers).toEqual([{ value: 'plug:E-1:1000.00:credit' }]);
    });

    it('«Corregir el archivo» sube la versión corregida, sin cuenta', () => {
      found = { id: 1, code: 'E-1', name: 'x' };
      const el = openPlug([plug('E-1', 'E-1 Utilidades')]);
      const corrected = jasmine.createSpy('correctFile');
      fixture.componentInstance.correctFile.subscribe(corrected);
      mark(el, 1);
      expect(el.querySelector('app-account-select')).toBeNull();
      button(el, 'Subir versión corregida').click();
      expect(corrected).toHaveBeenCalledTimes(1);
      expect(answers).toEqual([]);
    });
  });

  it('cada tarjeta contable tiene su propio título, y el mensaje del servidor manda', () => {
    const kinds: ImportDecisionView['kind'][] = [
      'period', 'balance_columns', 'balance_sign', 'result_accounts', 'opening_plug', 'opening_includes_subledgers', 'opening_includes_advances', 'opening_includes_expenses', 'layaway_stock',
      'opening_double_count', 'opening_exists', 'opening_overlap', 'auto_entries_overlap', 'journal_repeated', 'stock_difference', 'portfolio_overlap', 'puc_seed', 'puc_intermediate',
      'puc_existing_conflict', 'puc_nature_conflict', 'puc_leaf_with_entries', 'puc_leaf_mapped', 'reactivate_inactive',
    ];
    const where = { sheet: '', column: '' };
    const texts = kinds.map((kind) => importDecisionText(importDecisionFixture({ kind, options: [] }), where));
    expect(new Set(texts.map((text) => text.title)).size).toBe(kinds.length);
    expect(new Set(texts.map((text) => text.name)).size).toBe(kinds.length);
    expect(texts.every((text) => text.title !== 'Necesitamos que elijas cómo seguir')).toBeTrue();
    const own = importDecisionFixture({ kind: 'opening_exists', details: { message: 'Ya cargaste saldos al 31/12/2026' } });
    expect(importDecisionText(own, where).title).toBe('Ya cargaste saldos al 31/12/2026');
  });

  describe('asientos históricos (u5-33): CARGAR solo cuando algo queda dos veces o con diferencia', () => {
    const cases: [ImportDecisionView['kind'], string, RegExp | null][] = [
      ['journal_repeated', 'exclude', null],
      ['journal_repeated', 'load_anyway:0a1b2c3d4e5f', /dos veces/],
      ['stock_difference', 'accept:300.00', /diferencia/],
      ['portfolio_overlap', 'included:100.00:100.00', null],
      ['portfolio_overlap', 'included:80.00:100.00', /sin asiento.*diferencia/],
      ['portfolio_overlap', 'post:0.00', null],
      ['portfolio_overlap', 'post:100.00', /los dos valores/],
      ['portfolio_overlap', 'exclude', null],
      ['portfolio_overlap', 'load:1305=100.00/80.00', /los dos valores/],
    ];
    for (const [kind, value, consequence] of cases) {
      it(`${kind} · ${value}`, () => {
        const el = show({ kind, impact: 'high', requires_typed_confirmation: true, options: [{ value, label: 'Esta' }] });
        el.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
        fixture.detectChanges();
        button(el, 'Guardar decisión').click();
        fixture.detectChanges();
        expect(!!el.querySelector('app-input')).toBe(!!consequence);
        expect(answers).toEqual(consequence ? [] : [{ value }]);
        if (consequence) expect(el.querySelector('[data-testid="consequence"]')!.textContent).toMatch(consequence);
      });
    }
  });

  describe('balance y lo ya registrado, por grupo de cuenta (u5-39)', () => {
    const YES = 'Sí: cargar sin asiento';
    const d17 = (column: string, value: string | null, message: string, suggested: string | null) =>
      show({
        kind: 'opening_includes_subledgers', column, impact: 'high', requires_typed_confirmation: true, suggested, suggested_by: 'rule', details: { message },
        options: [...(value ? [{ value, label: YES }] : []), { value: 'no', label: 'No: crear su asiento' }],
      });
    const choose = (el: HTMLElement, label: string): void => {
      Array.from(el.querySelectorAll('label')).find((entry) => entry.textContent!.includes(label))!.querySelector('input')!.click();
      fixture.detectChanges();
      button(el, 'Guardar decisión').click();
      fixture.detectChanges();
    };

    it('inventario, clientes y proveedores: cada una con su título y su nombre', () => {
      const texts = ['stock', 'receivables', 'payables'].map((column) =>
        importDecisionText(importDecisionFixture({ kind: 'opening_includes_subledgers', column, options: [] }), { sheet: '', column: '' }),
      );
      expect(texts.map(({ name }) => name)).toEqual(['Inventario del balance', 'Cartera de clientes del balance', 'Cartera de proveedores del balance']);
      expect(new Set(texts.map(({ title }) => title)).size).toBe(3);
    });

    it('el balance no la trae: no se ofrece «Sí» y se recomienda crear el asiento', () => {
      const el = d17('receivables', null, 'Tu balance no trae saldo en Clientes (1305)', 'no');
      expect(el.querySelector('h3')!.textContent).toContain('no trae saldo');
      expect(el.querySelectorAll('input[type="radio"]').length).toBe(1);
      expect(el.textContent).not.toContain(YES);
      choose(el, 'crear su asiento');
      expect(answers).toEqual([{ value: 'no' }]);
    });

    it('sin permiso de ver los asientos: dice «no coincide» y quién responde, sin montos ni «Sí» (u5-61)', () => {
      // As the server writes it (`subledgersCardOf`).
      const told = '¿Tus saldos contables ya incluyen el inventario? El saldo no coincide con lo que vas a cargar. Lo tiene que responder quien pueda ver los asientos de tu contabilidad: pide ese permiso al administrador, o pide a quien lo tenga que haga esta importación.';
      const el = d17('stock', null, told, null);
      expect(el.querySelector('h3')!.textContent).toContain(told);
      expect(el.textContent).not.toMatch(/\$|Recomendad/);
      expect(el.textContent).not.toContain(YES);
      const radios = el.querySelectorAll<HTMLInputElement>('input[type="radio"]');
      expect([radios.length, radios[0].checked]).toEqual([1, false]);
      button(el, 'Guardar decisión').click();
      fixture.detectChanges();
      expect(answers).toEqual([]);
    });

    it('80 en el balance y 100 por cargar: muestra la diferencia y pide CARGAR', () => {
      const el = d17('receivables', 'yes:80.00:100.00', 'El balance trae $80 y vas a cargar $100. Al balance le faltan $20', null);
      expect(el.querySelector('h3')!.textContent).toContain('le faltan $20');
      expect(el.textContent).not.toContain('Recomendad');
      choose(el, YES);
      expect(answers).toEqual([]);
      expect(el.querySelector('[data-testid="consequence"]')!.textContent).toContain('quedará con esa diferencia');
      const input = el.querySelector<HTMLInputElement>('app-input input')!;
      input.value = 'CARGAR';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      button(el, 'Guardar decisión').click();
      expect(answers).toEqual([{ value: 'yes:80.00:100.00', typed: 'CARGAR' }]);
    });

    it('coinciden: se guarda sin escribir; dos contabilidades que se compensan, no', () => {
      choose(d17('payables', 'yes:100.00:100.00', 'Coinciden en total', 'yes:100.00:100.00'), YES);
      expect(answers).toEqual([{ value: 'yes:100.00:100.00' }]);
      TestBed.resetTestingModule();
      choose(d17('stock', 'yes:80.00:100.00+100.00:80.00', 'Norte y Sur', null), YES);
      expect(answers).toEqual([]);
    });

    it('el «Sí» se lee igual que en el servidor: lo que se carga nunca es negativo (u5-57)', () => {
      const typed = (value: string) => importNeedsTyped({ kind: 'opening_includes_subledgers', requires_typed_confirmation: true }, value);
      expect(['yes:80.00:100.00', 'yes:-5.00:100.00', 'yes:100.00:100.00', 'yes:80.00:-5.00', 'no'].map(typed)).toEqual([true, true, false, false, false]);
    });

    it('la misma cuenta de 4 dígitos con una sola subcuenta: se ofrece y nada queda marcado', () => {
      const el = show({
        kind: 'opening_double_count', impact: 'high', suggested: null,
        details: { account_code: '143505', message: 'Tu archivo no trae 143505, pero sí otra de la 1435', subtree_options: ['143501'] },
        options: [{ value: '143501', label: '143501 Mercancías' }, { value: 'not_in_file', label: 'No está en el archivo' }],
      });
      expect(el.querySelector('h3')!.textContent).toContain('otra de la 1435');
      expect(el.querySelector('[data-testid="origin"]')!.textContent).toContain('Elige tú');
      button(el, 'Guardar decisión').click();
      fixture.detectChanges();
      expect(answers).toEqual([]);
      expect(el.textContent).toContain('Elige una opción');
    });
  });

  it('gastos anteriores al corte (u5-41): dice cuántos y cuánto, explica las dos salidas y no marca ninguna', () => {
    const message =
      'Esta importación trae 12 gastos por $3.400.000 con fecha hasta el 31/12/2026, el corte de tus saldos iniciales. ¿Tus saldos iniciales ya incluyen estos gastos?';
    const el = show({
      kind: 'opening_includes_expenses',
      impact: 'high',
      suggested: null,
      suggested_by: null,
      details: { message, count: 12, amount: 3400000, cutoff_date: '2026-12-31' },
      options: [
        { value: 'included:2026-12-31', label: 'Sí, ya los incluyen', description: 'No se cargan.' },
        { value: 'not_included:2026-12-31', label: 'No, no los incluyen', description: 'Se cargan pendientes.' },
      ],
    });
    expect(el.textContent).toContain(message);
    expect(el.textContent).toContain('Se cargan pendientes.');
    expect(el.textContent).not.toContain('Recomendada');
    expect(el.querySelectorAll('input:checked').length).toBe(0);
    button(el, 'Guardar decisión').click();
    fixture.detectChanges();
    expect(answers).toEqual([]);
    el.querySelector<HTMLInputElement>('input[value="included:2026-12-31"]')!.click();
    fixture.detectChanges();
    button(el, 'Guardar decisión').click();
    expect(answers).toEqual([{ value: 'included:2026-12-31' }]);
  });

  describe('anticipos de clientes (u6-09, §18.6.1)', () => {
    const advances = (balance: number, missing: Record<string, number>, suggested: string | null) => ({
      kind: 'opening_includes_advances' as const,
      impact: 'high' as const,
      requires_typed_confirmation: true,
      suggested,
      suggested_by: 'rule' as const,
      details: { account_code: 'A-1', account_name: 'Anticipos', balance, wallets: 50000, layaway: 120000, total: 170000, difference: balance - 170000, missing },
      options: ['both', 'wallets', 'layaway', 'none'].map((value) => ({ value, label: value })),
    });
    const pick = (el: HTMLElement, value: string): void => {
      el.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
      fixture.detectChanges();
      button(el, 'Guardar decisión').click();
      fixture.detectChanges();
    };

    it('muestra el balance, los saldos, los planes, la suma y la diferencia, con la recomendada sin marcar', () => {
      const el = show(advances(170000, {}, 'both'));
      const rows = Array.from(el.querySelectorAll('app-import-advances-table [data-row] dd')).map((cell) => cell.textContent!.trim());
      expect(rows).toEqual(['$170.000', '$50.000', '$120.000', '$170.000', '$0']);
      expect(el.querySelectorAll('input:checked').length).toBe(0);
      expect(el.querySelector('label')!.textContent).toContain('Recomendada');
      pick(el, 'both');
      expect(answers).toEqual([{ value: 'both' }]);
    });

    it('si el balance trae menos de lo declarado, dice qué pasa y pide CARGAR; «No» no lo pide', () => {
      const el = show(advances(100000, { both: 70000, layaway: 20000 }, null));
      expect(el.querySelector('[data-row="difference"]')!.textContent).toContain('-$70.000');
      expect(el.textContent).not.toContain('Recomendada');
      pick(el, 'both');
      expect(answers).toEqual([]);
      expect(el.querySelector('[data-testid="consequence"]')!.textContent).toContain('trae menos');
      pick(el, 'none');
      expect(answers).toEqual([{ value: 'none' }]);
    });

    it('cada cuenta tiene su nombre; los clientes con saldo de otra apertura, el suyo', () => {
      const where = { sheet: '', column: '' };
      expect(importDecisionText(importDecisionFixture(advances(0, {}, null)), where).name).toBe('Anticipos de clientes en A-1');
      const again = importDecisionFixture({ kind: 'opening_double_count', details: { wallets: 2 } });
      expect(importDecisionText(again, where).name).toBe('Saldos a favor repetidos');
      expect(importTypedConsequence(again)).toBe('Esos clientes quedarán con los dos saldos a favor');
    });
  });

  it('documentos o planes separe repetidos: lo que se acepta con CARGAR habla de ellos, no de inventario', () => {
    const card = (details: Record<string, unknown>) => importDecisionFixture({ kind: 'opening_double_count', details });
    const where = { sheet: '', column: '' };
    expect(importDecisionText(card({ documents: 2 }), where).name).toBe('Documentos repetidos');
    expect(importTypedConsequence(card({ documents: 2 }))).toBe('Esos documentos quedarán dos veces en Cartera');
    expect(importDecisionText(card({ plans: 1 }), where).name).toBe('Planes separe repetidos');
    expect(importTypedConsequence(card({ plans: 1 }))).toContain('Esos planes separe quedarán dos veces');
    expect(importTypedConsequence(card({ sources: ['layaway'] }))).toBe('Lo que ya registraste quedará dos veces en tu contabilidad');
    expect(importDecisionText(card({ count: 3 }), where).name).toBe('Saldos ya registrados');
    expect(importTypedConsequence(card({ count: 3 }))).toBe('Inventario y cartera quedarán dos veces');
  });

  it('compras: proveedor, líneas sin producto y bodega preguntan por la compra; la bodega de un ajuste, por el inventario', () => {
    const ask = (kind: ImportDecisionView['kind'], target: 'purchase_orders' | 'products', details?: Record<string, unknown>) =>
      importDecisionText(importDecisionFixture({ kind, ...(details ? { details } : {}) }), { sheet: '', column: '', target }).title;
    expect(ask('supplier', 'purchase_orders')).toBe('¿Quién es el proveedor de esta factura?');
    expect(ask('purchase_lines', 'purchase_orders', { lines: 3 })).toBe('3 líneas no están en tu catálogo. ¿Qué hacemos con ellas?');
    expect(ask('location', 'purchase_orders')).toBe('¿A qué bodega llega esta compra?');
    expect(ask('location', 'products')).toBe('¿A qué bodega entra este inventario?');
  });

  it('una bodega que el archivo nombra y no existe pregunta si la creamos, no a qué bodega entra (u6-07)', () => {
    const ask = (names: string[]) =>
      importDecisionText(importDecisionFixture({ kind: 'location', column: 'new', details: { names } }), { sheet: '', column: '', target: 'inventory_adjustments' });
    expect(ask(['Norte'])).toEqual({ title: 'No tienes la bodega «Norte». ¿La creamos?', name: 'Bodega nueva' });
    expect(ask(['Norte', 'Sur'])).toEqual({ title: 'Hay 2 bodegas que no tienes. ¿Las creamos?', name: 'Bodegas nuevas' });
  });

  describe('asientos automáticos e inventario inicial (u5-31, §6.5)', () => {
    const MARK = '~a1b2c3d4e5f6';
    const cases: [string, boolean][] = [
      ['import_anyway', true],
      ['keep', true],
      ['import_anyway;keep', true],
      ['exclude;keep', true],
      [`revert=r1s1!${MARK}`, true],
      ['exclude', false],
      [`revert=r1s1${MARK}`, false],
      ['revert=r1s1', false],
    ];
    for (const [value, typed] of cases) {
      it(`${value} ${typed ? 'pide CARGAR y se puede confirmar' : 'no pide CARGAR'}`, () => {
        const el = show({ kind: 'auto_entries_overlap', impact: 'high', requires_typed_confirmation: true, options: [{ value, label: 'Esta' }] });
        el.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
        fixture.detectChanges();
        button(el, 'Guardar decisión').click();
        fixture.detectChanges();
        expect(!!el.querySelector('app-input')).toBe(typed);
        expect(answers).toEqual(typed ? [] : [{ value }]);
        if (!typed) return;
        expect(el.querySelector('[data-testid="consequence"]')!.textContent).toMatch(/dos veces|diferencia/);
        const field = el.querySelector<HTMLInputElement>('app-input input')!;
        field.value = 'CARGAR';
        field.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        button(el, 'Guardar decisión').click();
        expect(answers).toEqual([{ value, typed: 'CARGAR' }]);
      });
    }

    const load = (key: string, patch: object = {}) => ({
      key, label: `Carga ${key}`, store: 'Norte', from: '2026-01-05', to: '2026-01-09', count: 2, amount: '1500000.50', selected: true, blocked: [], ...patch,
    });
    const overlap = (groups: object[], details: object = {}): HTMLElement =>
      show({
        kind: 'auto_entries_overlap',
        impact: 'high',
        requires_typed_confirmation: true,
        options: [
          { value: 'exclude', label: 'Excluir esos periodos' },
          { value: `import_anyway;revert=r1s1${MARK}`, label: 'Importar igual y revertir' },
          { value: 'import_anyway;keep', label: 'Importar igual y cargar todo' },
        ],
        details: { groups, ...details },
      });

    describe('elegir cargas depende del permiso que dice el servidor, no de cómo lo redacta (u5-44)', () => {
      const none = [load('r1s1', { selected: false }), load('d9s2', { selected: false })];
      const cases: [string, boolean, string, object[]][] = [
        ['sin permiso y sin ninguna sugerida', false, 'No tienes permiso para anular asientos: pide a quien lo tenga', none],
        ['sin permiso, con otra redacción', false, 'Pídele a tu contador que revierta la carga inicial', [load('r1s1'), load('d9s2', { selected: false })]],
        ['con permiso y sin ninguna sugerida', true, 'Tu archivo mueve inventario', none],
        ['con permiso, aunque el mensaje traiga la frase', true, 'No tienes permiso para anular asientos', none],
      ];
      for (const [name, can_void, message, loads] of cases) {
        it(`${name}: ${can_void ? 'sale' : 'no sale'} el selector`, () => {
          expect(!!overlap(loads, { message, can_void }).querySelector('app-import-stock-loads-picker')).toBe(can_void);
        });
      }
    });

    it('se eligen otras cargas y se envían sin CARGAR; la que no se puede revertir dice por qué', () => {
      const el = overlap([
        load('r1s1'),
        load('d9s2', { selected: false, other_store: true }),
        load('r3s1', { blocked: [{ entry_number: 'AE-1', message: 'AE-1 está en un periodo cerrado' }] }),
      ]);
      const box = (key: string): HTMLInputElement => el.querySelector(`[data-load="${key}"] input`)!;
      expect([box('r1s1').checked, box('d9s2').checked, box('r3s1').checked]).toEqual([true, false, false]);
      expect(box('r3s1').disabled).toBeTrue();
      expect(el.textContent).toContain('AE-1 está en un periodo cerrado');
      expect(el.textContent).toContain('Es de otra tienda: Norte');
      expect(el.querySelector('[data-load="r1s1"]')!.textContent).toContain('05/01/2026 a 09/01/2026 · 2 asientos · 1.500.000,5 db');
      box('d9s2').click();
      fixture.detectChanges();
      button(el, 'Ver cómo quedaría').click();
      expect(answers).toEqual([{ value: 'import_anyway;revert=d9s2+r1s1' }]);
    });

    it('sin ninguna carga elegida lo dice; las que ya compara una opción solo la marcan', () => {
      const el = overlap([load('r1s1'), load('d9s2', { selected: false })]);
      const box = el.querySelector<HTMLInputElement>('[data-load="r1s1"] input')!;
      box.click();
      fixture.detectChanges();
      button(el, 'Ver cómo quedaría').click();
      fixture.detectChanges();
      expect(el.querySelector('[role="alert"]')!.textContent).toContain('Elige al menos una carga');
      box.click();
      fixture.detectChanges();
      button(el, 'Ver cómo quedaría').click();
      fixture.detectChanges();
      expect(answers).toEqual([]);
      expect(el.querySelector<HTMLInputElement>('input[type="radio"]:checked')!.value).toBe(`import_anyway;revert=r1s1${MARK}`);
    });
  });

  describe('saldos ya registrados (u5-31, §6.5 · §14.5)', () => {
    it('la tabla por cuenta: en el archivo, ya registrado y lo que se carga', () => {
      const el = show({
        kind: 'opening_double_count',
        impact: 'high',
        options: [{ value: 'discount', label: 'Descontar' }, { value: 'load_anyway', label: 'Cargar igual' }],
        details: {
          leaves: [
            { code: 'H-05', file: '120000000.00', recorded: '120000000.00', loads: '0.00', from: ['H'] },
            { code: 'P-05', file: '-100000000.00', recorded: '-120000000.00', loads: '20000000.00', from: ['P-05'] },
          ],
        },
      });
      const cells = (code: string): string[] =>
        Array.from(el.querySelectorAll(`[data-leaf="${code}"] > *`)).map((cell) => cell.textContent!.replace(/\s+/g, ' ').trim());
      expect(Array.from(el.querySelectorAll('thead th')).map((head) => head.textContent)).toEqual(['Cuenta', 'En el archivo', 'Ya registrado', 'Se carga']);
      expect(cells('H-05').filter((_, i) => i !== 2)).toEqual(['H-05', '120.000.000 db', '0']);
      expect(Array.from(el.querySelectorAll('[data-leaf="H-05"] td:nth-child(3) span')).map((line) => line.textContent)).toEqual(['120.000.000 db', 'registrado en H']);
      expect(cells('P-05')).toEqual(['P-05', '100.000.000 cr', '120.000.000 cr', '20.000.000 db']);
    });

    it('la subcuenta se elige en un selector, también con pocas', () => {
      const options = [{ value: 'H-05', label: 'H-05 Mercancías' }, { value: 'not_in_file', label: 'No está en el archivo' }];
      const el = show({
        kind: 'opening_double_count', impact: 'high', column: 'account:H', options,
        details: { account_code: 'H', subtree_options: options.map(({ value, label }) => ({ key: value, label })) },
      });
      expect(el.querySelector('[role="radiogroup"]')).toBeNull();
      expect(el.querySelector('app-selector')!.textContent).toContain('Subcuenta del archivo');
      el.querySelector<HTMLButtonElement>('app-selector button')!.click();
      fixture.detectChanges();
      button(el, 'H-05 Mercancías').click();
      fixture.detectChanges();
      button(el, 'Guardar decisión').click();
      expect(answers).toEqual([{ value: 'H-05' }]);
    });

    it('dos cuentas respondidas se distinguen por su título y por su nombre', () => {
      const text = (account_code: string) =>
        importDecisionText({ kind: 'opening_double_count', options: [], details: { account_code } }, { sheet: '', column: '' });
      expect(text('H-1').name).toBe('Ya registrado en H-1');
      expect(text('H-1').title).toContain('H-1');
      expect(text('H-2').name).not.toBe(text('H-1').name);
      expect(text('H-2').title).not.toBe(text('H-1').title);
      const general = (column: string | null) => importDecisionText({ kind: 'opening_double_count', options: [], column }, { sheet: '', column: '' }).name;
      expect(general('sides')).not.toBe(general(null));
      expect([general('sides'), general(null)]).not.toContain(general('absent'));
    });

    it('cargar una cuenta que quizá quede dos veces pide CARGAR; decir que los lados están bien, no', () => {
      const asks = (value: string) => importNeedsTyped({ kind: 'opening_double_count', requires_typed_confirmation: true }, value);
      expect(['absent_ok:0a1b2c3d', 'load_anyway', 'sides_ok:0a1b2c3d', 'discount'].map(asks)).toEqual([true, true, false, false]);
      expect(importTypedConsequence({ kind: 'opening_double_count' }, 'absent_ok:0a1b2c3d')).toBe('Si es lo mismo, esas cuentas quedarán dos veces');
    });
  });

  it('contabilidad sin configurar y archivo que no se pudo dividir: dicen qué falta y por qué', () => {
    const where = { sheet: '', column: '' };
    const fiscal = importDecisionFixture({ kind: 'fiscal_not_ready', details: { missing: ['Plan de cuentas', 'Periodo abierto'] } });
    expect(importDecisionText(fiscal, where).title).toBe('Antes de cargar contabilidad: Plan de cuentas · Periodo abierto');
    const limit = importDecisionFixture({ kind: 'row_limit', details: { reason: 'un documento queda partido' } });
    expect(importDecisionText(limit, where).title).toBe('No pudimos dividir tu archivo: un documento queda partido');
  });
});
