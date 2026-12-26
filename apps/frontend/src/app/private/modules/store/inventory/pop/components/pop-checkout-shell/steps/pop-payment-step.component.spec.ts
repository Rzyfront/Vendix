import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PopPaymentStepComponent } from './pop-payment-step.component';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';

const buildCurrencyStub = () =>
  ({
    format: (n: number | string | null | undefined) =>
      `$${Number(n ?? 0).toFixed(2)}`,
    loadCurrency: () => undefined,
    // Los `app-input` de moneda del template (montado en los casos QUI-713)
    // leen estas señales en writeValue.
    currencyFormatStyle: () => 'comma_dot' as const,
    currencyDecimals: () => 2,
  }) as unknown as CurrencyFormatService;

const buildSettingsStub = () =>
  ({
    settings: () => ({ general: { timezone: 'America/Bogota' } }),
  }) as unknown as StoreSettingsFacade;

/**
 * Contrato del paso Pago del wizard POP — Bug #2.
 *
 * Reproduce el bug original: el puente `formStatus = toSignal(form.statusChanges)`
 * deduplicaba por `Object.is` y la `computed` `plan()` quedaba congelada en
 * `payment_plan: 'immediate'` aunque el operador eligiera 'partial', 'deferred'
 * o 'installments'. El control `mode` no tiene validadores, por lo que
 * `setValue` no emite en `statusChanges`. El puente `valueChanges`-tick
 * garantiza un valor distinto por emisión — los casos (b)-(d) abajo fallan
 * contra el código viejo y pasan con el fix.
 */
describe('PopPaymentStepComponent — payment plan reactive bridge', () => {
  let fixture: ComponentFixture<PopPaymentStepComponent>;
  let component: PopPaymentStepComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PopPaymentStepComponent],
      providers: [
        { provide: CurrencyFormatService, useFactory: buildCurrencyStub },
        { provide: StoreSettingsFacade, useFactory: buildSettingsStub },
      ],
    });
    fixture = TestBed.createComponent(PopPaymentStepComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('cartState', {
      summary: { total: 300000 },
    } as any);
    fixture.detectChanges();
  });

  function setMode(
    mode: 'immediate' | 'partial' | 'deferred' | 'installments',
  ): void {
    component.form.controls.mode.setValue(mode);
    fixture.detectChanges();
  }

  it('(a) initial plan es immediate con down_payment_amount=0 y sin cuotas', () => {
    expect(component.plan().payment_plan).toBe('immediate');
    expect(component.plan().down_payment_amount).toBe(0);
    expect(component.plan().payment_installments).toEqual([]);
  });

  it('(b) plan refleja "deferred" tras setValue y refleja la fecha', () => {
    setMode('deferred');
    expect(component.plan().payment_plan).toBe('deferred');
    component.form.controls.dueDate.setValue('2099-01-15');
    fixture.detectChanges();
    expect(component.plan().payment_due_date).toBe('2099-01-15');
    expect(component.plan().down_payment_amount).toBe(0);
    expect(component.plan().payment_installments).toEqual([]);
  });

  it('(c) plan refleja "installments" con N cuotas generadas', () => {
    setMode('installments');
    component.generateInstallments();
    fixture.detectChanges();
    expect(component.plan().payment_plan).toBe('installments');
    expect(component.plan().payment_installments.length).toBe(2);
    const sum = component.plan().payment_installments.reduce(
      (s, i) => s + Number(i.amount ?? 0),
      0,
    );
    expect(Math.abs(sum - 300000)).toBeLessThanOrEqual(0.01);
  });

  it('(d) plan refleja "partial" con down_payment_amount>0', () => {
    setMode('partial');
    component.form.controls.downPayment.setValue(50000);
    fixture.detectChanges();
    expect(component.plan().payment_plan).toBe('partial');
    expect(component.plan().down_payment_amount).toBe(50000);
    expect(component.plan().payment_installments).toEqual([]);
  });

  it('(e) isValid() bloquea "deferred" sin fecha y desbloquea con fecha', () => {
    setMode('deferred');
    expect(component.isValid()).toBe(false);
    component.form.controls.dueDate.setValue('2099-01-15');
    fixture.detectChanges();
    expect(component.isValid()).toBe(true);
  });

  it('(f) installmentsBalanced() en vivo: cuadre se actualiza al editar monto', () => {
    setMode('installments');
    component.generateInstallments();
    fixture.detectChanges();
    expect(component.installmentsBalanced()).toBe(true);
    const groups = component.form.controls.installments.controls;
    const ctrl = groups[0].controls['amount'];
    ctrl.setValue(Number(ctrl.value) + 1000);
    fixture.detectChanges();
    expect(component.installmentsBalanced()).toBe(false);
  });

  // QUI-713 — cambiar CUOTAS / CADA (DÍAS) recalcula sin pulsar "Generar".
  // El bloque `@if (installments)` del template lee `form.controls.mode.value`
  // (no signal) y en zoneless no se re-renderiza tras `setValue`; se invoca el
  // handler del `(change)` con un evento falso, igual que el binding del template.
  function commitInput(field: 'count' | 'everyDays', value: number): void {
    const event = { target: { value: String(value) } } as unknown as Event;
    component.onInstallmentParamsChange(event, field);
    fixture.detectChanges();
  }

  it('(g) QUI-713: cambiar CUOTAS a 4 regenera 4 filas que cuadran con el saldo', () => {
    setMode('installments');
    component.generateInstallments();
    fixture.detectChanges();
    expect(component.form.controls.installments.length).toBe(2);

    commitInput('count', 4);

    const rows = component.plan().payment_installments;
    expect(rows.length).toBe(4);
    const sum = rows.reduce((s, i) => s + Number(i.amount ?? 0), 0);
    expect(Math.abs(sum - component.pendingBalance())).toBeLessThanOrEqual(0.01);
    const dates = rows.map((r) => r.scheduled_date);
    expect(new Set(dates).size).toBe(4);
    expect([...dates].sort()).toEqual(dates);
  });

  it('(h) QUI-713: cambiar CADA (DÍAS) regenera las fechas con el nuevo intervalo', () => {
    setMode('installments');
    component.generateInstallments();
    fixture.detectChanges();
    const before = component.plan().payment_installments.map((r) => r.scheduled_date);

    commitInput('everyDays', 10);

    const after = component.plan().payment_installments.map((r) => r.scheduled_date);
    expect(after.length).toBe(2);
    expect(after).not.toEqual(before);
    const diffDays = Math.round(
      (Date.parse(after[1]) - Date.parse(after[0])) / 86_400_000,
    );
    expect(diffDays).toBe(10);
  });

  it('(i) QUI-713: fuera de modo installments el change no genera filas', () => {
    setMode('installments');
    commitInput('count', 3);
    setMode('partial');
    expect(component.form.controls.installments.length).toBe(3);
    component.form.controls.installments.clear();
    component.onInstallmentParamsChange(
      { target: { value: '5' } } as unknown as Event,
      'count',
    );
    expect(component.form.controls.installments.length).toBe(0);
  });

  function inputEl(value: string): HTMLInputElement {
    const el = document.createElement('input');
    el.type = 'number';
    el.value = value;
    return el;
  }

  // QUI-713 sobre el DOM real: el botón «Crédito con cuotas» monta la sección
  // y se usan los `<input class="gen-input">` del template, así un `(input)`
  // que normalice mientras se escribe (el bug) hace fallar estos casos.
  function openInstallmentsSection(): [HTMLInputElement, HTMLInputElement] {
    const btn = fixture.nativeElement.querySelector(
      'button[aria-label="Crédito con cuotas"]',
    ) as HTMLButtonElement;
    btn.click();
    fixture.detectChanges();
    const inputs = Array.from(
      fixture.nativeElement.querySelectorAll('input.gen-input'),
    ) as HTMLInputElement[];
    expect(inputs.length).toBe(2);
    return [inputs[0], inputs[1]];
  }

  function type(el: HTMLInputElement, value: string): void {
    el.value = value;
    el.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }

  function commit(el: HTMLInputElement, value: string): void {
    el.value = value;
    el.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  }

  it('(j) QUI-713 H1: borrar CUOTAS y teclear 4 deja 4 cuotas (no 14)', () => {
    const [countInput] = openInstallmentsSection();
    expect(countInput.value).toBe('2');
    expect(component.plan().payment_installments.length).toBe(2);

    // Backspace: el campo queda vacío; nada se normaliza ni recalcula.
    type(countInput, '');
    expect(countInput.value).toBe('');
    expect(component.installmentCount()).toBe(2);
    expect(component.plan().payment_installments.length).toBe(2);

    type(countInput, '4');
    expect(countInput.value).toBe('4');
    expect(component.installmentCount()).toBe(2);

    commit(countInput, '4');
    expect(countInput.value).toBe('4');
    expect(component.installmentCount()).toBe(4);
    expect(component.plan().payment_installments.length).toBe(4);
  });

  it('(j2) QUI-713 H1: borrar CADA (DÍAS) 30 y teclear 15 da 15 (no 3015)', () => {
    const [, daysInput] = openInstallmentsSection();
    expect(daysInput.value).toBe('30');

    type(daysInput, '');
    expect(daysInput.value).toBe('');
    expect(component.installmentEveryDays()).toBe(30);

    // Tecla a tecla: ni el campo ni el signal cambian hasta confirmar.
    type(daysInput, '1');
    expect(daysInput.value).toBe('1');
    expect(component.installmentEveryDays()).toBe(30);
    type(daysInput, '15');
    expect(daysInput.value).toBe('15');
    expect(component.installmentEveryDays()).toBe(30);

    commit(daysInput, '15');
    expect(daysInput.value).toBe('15');
    expect(component.installmentEveryDays()).toBe(15);
    const dates = component.plan().payment_installments.map((r) => r.scheduled_date);
    expect(dates.length).toBe(2);
    expect(Math.round((Date.parse(dates[1]) - Date.parse(dates[0])) / 86_400_000)).toBe(15);
  });

  it('(j3) QUI-713: confirmar 0 deja 1 y un texto no numérico conserva el valor previo', () => {
    const [countInput, daysInput] = openInstallmentsSection();
    commit(countInput, '0');
    expect(countInput.value).toBe('1');
    expect(component.plan().payment_installments.length).toBe(1);

    // `type=number` descarta "abc" (value === ''): se conserva el anterior.
    commit(daysInput, 'abc');
    expect(daysInput.value).toBe('30');
    expect(component.installmentEveryDays()).toBe(30);
    expect(component.plan().payment_installments.length).toBe(1);
  });

  it('(j4) QUI-713: Enter en CUOTAS / CADA (DÍAS) recalcula sin perder el foco y el change posterior es no-op', () => {
    const [countInput, daysInput] = openInstallmentsSection();
    const generate = spyOn(component, 'generateInstallments').and.callThrough();

    countInput.focus();
    countInput.value = '5';
    countInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    fixture.detectChanges();
    expect(document.activeElement).toBe(countInput);
    expect(component.installmentCount()).toBe(5);
    expect(component.plan().payment_installments.length).toBe(5);
    expect(generate).toHaveBeenCalledTimes(1);
    const rowsAfterEnter = [...component.form.controls.installments.controls];

    // El `change` que el navegador emite luego (blur/Enter) no recalcula otra vez.
    commit(countInput, countInput.value);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(component.form.controls.installments.controls).toEqual(rowsAfterEnter);

    daysInput.focus();
    daysInput.value = '10';
    daysInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    fixture.detectChanges();
    expect(document.activeElement).toBe(daysInput);
    expect(component.installmentEveryDays()).toBe(10);
    const dates = component.plan().payment_installments.map((r) => r.scheduled_date);
    expect(dates.length).toBe(5);
    expect(Math.round((Date.parse(dates[1]) - Date.parse(dates[0])) / 86_400_000)).toBe(10);
    expect(generate).toHaveBeenCalledTimes(2);
    commit(daysInput, daysInput.value);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('(j5) QUI-713: confirmar el mismo valor efectivo no borra cuotas editadas a mano', () => {
    const [countInput, daysInput] = openInstallmentsSection();
    const amount = component.form.controls.installments.at(0).controls['amount'];
    amount.setValue(1000);
    fixture.detectChanges();

    commit(countInput, '');
    commit(countInput, '2.5');
    commit(daysInput, '30');
    expect(component.form.controls.installments.length).toBe(2);
    expect(amount.value).toBe(1000);
    expect(component.form.controls.installments.at(0).controls['amount']).toBe(amount);
  });

  it('(j6) QUI-713: un intervalo fuera del rango de fechas conserva el plan anterior', () => {
    const [, daysInput] = openInstallmentsSection();
    const before = component.plan().payment_installments;
    expect(() => commit(daysInput, '100000000')).not.toThrow();
    expect(component.plan().payment_installments).toEqual(before);
    expect(component.form.controls.installments.length).toBe(2);
    // El campo y el valor usado vuelven al anterior: nunca muestran algo que el plan no usa.
    expect(daysInput.value).toBe('30');
    expect(component.installmentEveryDays()).toBe(30);
  });

  it('(j7) QUI-713: CUOTAS se regenera si no coincide con las filas y no si ya coincide', () => {
    const [countInput] = openInstallmentsSection();
    // Quitó una fila a mano: CUOTAS muestra 2 y hay 1 fila → reconfirmar 2 regenera.
    component.removeInstallment(1);
    fixture.detectChanges();
    expect(component.form.controls.installments.length).toBe(1);
    commit(countInput, '2');
    expect(component.form.controls.installments.length).toBe(2);
    expect(component.installmentsBalanced()).toBeTrue();

    // Agregó una fila a mano y edita un monto: confirmar 3 (= filas) las conserva.
    component.addInstallmentRow();
    const amount = component.form.controls.installments.at(0).controls['amount'];
    amount.setValue(1000);
    fixture.detectChanges();
    commit(countInput, '3');
    expect(component.installmentCount()).toBe(3);
    expect(component.form.controls.installments.length).toBe(3);
    expect(component.form.controls.installments.at(0).controls['amount']).toBe(amount);
    expect(amount.value).toBe(1000);
  });

  it('(j7b) QUI-713: borrar CUOTAS y salir con filas agregadas a mano no regenera', () => {
    const [countInput] = openInstallmentsSection();
    // CUOTAS sigue en 2, pero hay 3 filas: «Agregar cuota» no toca el campo.
    component.addInstallmentRow();
    const amount = component.form.controls.installments.at(2).controls['amount'];
    amount.setValue(1000);
    fixture.detectChanges();
    const rows = [...component.form.controls.installments.controls];
    const generate = spyOn(component, 'generateInstallments').and.callThrough();

    type(countInput, '');
    commit(countInput, '');

    expect(generate).not.toHaveBeenCalled();
    expect(countInput.value).toBe('2');
    expect(component.installmentCount()).toBe(2);
    expect(component.form.controls.installments.controls).toEqual(rows);
    expect(component.form.controls.installments.at(2).controls['amount']).toBe(amount);
    expect(amount.value).toBe(1000);
  });

  it('(j6b) QUI-713: CUOTAS que lleva la última fecha más allá del año 9999 conserva el plan', () => {
    const [countInput] = openInstallmentsSection();
    const before = component.plan().payment_installments;
    // 100000 cuotas cada 30 días → año ~10240; se revierte sin crear filas.
    expect(() => commit(countInput, '100000')).not.toThrow();
    expect(component.form.controls.installments.length).toBe(2);
    expect(component.plan().payment_installments).toEqual(before);
    expect(countInput.value).toBe('2');
    expect(component.installmentCount()).toBe(2);
  });

  it('(j6c) QUI-713: CADA (DÍAS) 99000000 (fecha válida en año 273000) conserva el plan', () => {
    const [countInput, daysInput] = openInstallmentsSection();
    commit(countInput, '1');
    const before = component.plan().payment_installments;
    expect(before.length).toBe(1);
    expect(() => commit(daysInput, '99000000')).not.toThrow();
    expect(component.plan().payment_installments).toEqual(before);
    expect(daysInput.value).toBe('30');
    expect(component.installmentEveryDays()).toBe(30);
    for (const row of component.plan().payment_installments) {
      expect(row.scheduled_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('(j8) QUI-713: "1e3" en CUOTAS se confirma como 1000 cuotas que cuadran', () => {
    const [countInput] = openInstallmentsSection();
    commit(countInput, '1e3');
    expect(countInput.value).toBe('1000');
    expect(component.installmentCount()).toBe(1000);
    expect(component.form.controls.installments.length).toBe(1000);
    expect(component.installmentsBalanced()).toBeTrue();
  });

  it('(j9) QUI-713: negativos en CUOTAS / CADA (DÍAS) del DOM real quedan en 1', () => {
    const [countInput, daysInput] = openInstallmentsSection();
    commit(countInput, '-3');
    expect(countInput.value).toBe('1');
    expect(component.plan().payment_installments.length).toBe(1);
    commit(daysInput, '-10');
    expect(daysInput.value).toBe('1');
    expect(component.installmentEveryDays()).toBe(1);
    expect(component.plan().payment_installments.length).toBe(1);
  });

  // QUI-713 (QA prod H1/H2/H4) — el campo no se autorrellena al borrarlo, el
  // conteo decimal no descuadra y el input muestra el valor realmente usado.
  it('(k) QUI-713 H1: confirmar CUOTAS / CADA vacíos conserva el valor previo', () => {
    setMode('installments');
    component.generateInstallments();
    fixture.detectChanges();
    const count = inputEl('');
    component.onInstallmentParamsChange({ target: count } as unknown as Event, 'count');
    const days = inputEl('');
    component.onInstallmentParamsChange({ target: days } as unknown as Event, 'everyDays');
    expect(component.installmentCount()).toBe(2);
    expect(component.installmentEveryDays()).toBe(30);
    expect(count.value).toBe('2');
    expect(days.value).toBe('30');
    expect(component.plan().payment_installments.length).toBe(2);
  });

  it('(l) QUI-713 H2: CUOTAS decimal (2.5) se trunca a 2 cuotas que cuadran', () => {
    setMode('installments');
    const el = inputEl('2.5');
    component.onInstallmentParamsChange({ target: el } as unknown as Event, 'count');
    fixture.detectChanges();
    const rows = component.plan().payment_installments;
    expect(rows.length).toBe(2);
    expect(rows.map((r) => r.amount)).toEqual([150000, 150000]);
    const sum = rows.reduce((s, i) => s + Number(i.amount ?? 0), 0);
    expect(sum).toBe(component.pendingBalance());
    expect(el.value).toBe('2');
    expect(component.installmentsBalanced()).toBeTrue();
  });

  it('(l2) QUI-713: reparto no divisible (100 en 7) suma exactamente el saldo', () => {
    fixture.componentRef.setInput('cartState', { summary: { total: 100 } } as any);
    fixture.detectChanges();
    const [countInput] = openInstallmentsSection();
    commit(countInput, '7');
    const amounts = component.plan().payment_installments.map((r) => r.amount);
    expect(amounts.length).toBe(7);
    expect(amounts.slice(0, 6).every((a) => a === 14.29)).toBeTrue();
    expect(amounts[6]).toBe(14.26);
    expect(Math.round(amounts.reduce((s, a) => s + a, 0) * 100)).toBe(10000);
    expect(component.installmentsTotal()).toBe(100);
    expect(component.pendingBalance()).toBe(100);
    expect(component.installmentsBalanced()).toBeTrue();
    expect(component.isValid()).toBeTrue();
  });

  it('(n) QUI-713: el botón «Generar» llama al wrapper void y regenera la plantilla', () => {
    const [countInput] = openInstallmentsSection();
    commit(countInput, '3');
    component.removeInstallment(0);
    fixture.detectChanges();
    expect(component.form.controls.installments.length).toBe(2);
    // El template debe invocar el wrapper `void`, no `generateInstallments()`
    // (que devuelve boolean): si el binding volviera al método booleano, este
    // spy no se llamaría.
    const wrapper = spyOn(component, 'onGenerateClick').and.callThrough();
    const gen = spyOn(component, 'generateInstallments').and.callThrough();
    const btn = fixture.nativeElement.querySelector('button.gen-btn') as HTMLButtonElement;
    btn.click();
    fixture.detectChanges();
    expect(wrapper).toHaveBeenCalledTimes(1);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(component.form.controls.installments.length).toBe(3);
  });

  it('(m) QUI-713 H4: valores negativos se normalizan a 1 y el input lo muestra', () => {
    setMode('installments');
    const count = inputEl('-3');
    component.onInstallmentParamsChange({ target: count } as unknown as Event, 'count');
    const days = inputEl('-10');
    component.onInstallmentParamsChange({ target: days } as unknown as Event, 'everyDays');
    expect(count.value).toBe('1');
    expect(days.value).toBe('1');
    expect(component.installmentCount()).toBe(1);
    expect(component.installmentEveryDays()).toBe(1);
  });

  describe('QUI-1224: condiciones de pago de la compra', () => {
    const withTerms = (paymentTerms?: string, orderDate = new Date(2099, 0, 10)) => {
      fixture.componentRef.setInput('cartState', { summary: { total: 300000 }, paymentTerms, orderDate } as any);
      fixture.detectChanges();
    };

    it('«30 Días» propone pago diferido con su fecha y deja avanzar', () => {
      withTerms('30 Días');
      expect(component.plan().payment_plan).toBe('deferred');
      expect(component.plan().payment_due_date).toBe('2099-02-09');
      expect(component.isValid()).toBeTrue();
      const date = fixture.nativeElement.querySelector('input[type=date]') as HTMLInputElement;
      expect(date.value).toBe('2099-02-09');
    });

    it('sin plazo (sin definir, inmediato o texto libre) sigue en pago inmediato', () => {
      for (const terms of [undefined, 'Pago Inmediato', 'Contra entrega']) {
        withTerms(terms);
        expect(component.plan().payment_plan).withContext(String(terms)).toBe('immediate');
      }
    });

    it('un plazo ya vencido propone hoy, que el paso acepta', () => {
      withTerms('15 Días', new Date(2020, 0, 1));
      expect(component.plan().payment_due_date).toBe(component.todayISO());
      expect(component.isValid()).toBeTrue();
    });

    it('al pasar a pago inmediato no viaja el vencimiento; en abono sí', () => {
      withTerms('30 Días');
      setMode('immediate');
      expect(component.plan().payment_due_date).toBeUndefined();
      setMode('partial');
      expect(component.plan().payment_due_date).toBe('2099-02-09');
    });

    it('no cambia lo que el operador ya eligió, y en cuotas no viaja la fecha propuesta', () => {
      withTerms('30 Días');
      const option = (Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[])
        .find((button) => button.textContent?.includes('Crédito con cuotas'))!;
      option.click();
      fixture.detectChanges();
      withTerms('60 Días');
      expect(component.plan().payment_plan).toBe('installments');
      expect(component.plan().payment_due_date).toBeUndefined();
    });
  });
});
