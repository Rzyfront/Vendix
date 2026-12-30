import { signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { PaymentCollectorComponent } from './payment-collector.component';
import { PaymentModalComponent } from './payment-modal.component';
import type { PaymentSubmit } from './payment-collector.model';
import { CurrencyFormatService } from '../../pipes/currency';
import { PaymentMethodsCatalogService } from '../../services/payment-methods-catalog.service';
import type { PaymentMethod } from '../../models/payment-method.model';

/** Pesos sin centavos en pantalla, como en una tienda colombiana. */
const currency = {
  currencySymbol: signal('$'),
  currencyDecimals: signal(0),
  currencyFormatStyle: signal('dot_comma'),
  currencyCode: signal('COP'),
  loadCurrency: () => Promise.resolve(),
  format: (value: number | string | null | undefined) =>
    '$' + Math.round(Number(value ?? 0)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.'),
};

const method = (id: string, type: string, name: string, custom_config?: unknown): PaymentMethod => ({
  id,
  type,
  name,
  icon: 'banknote',
  enabled: true,
  requiresReference: type === 'card' || type === 'bank_transfer',
  ...(custom_config ? { original: { custom_config } } : {}),
});
const cash = method('1', 'cash', 'Efectivo');
const card = method('2', 'card', 'Tarjeta');
const transfer = method('3', 'bank_transfer', 'Transferencia', {
  accounts: [
    { bank_account_id: 7, bank_name: 'Bancolombia', account_number: '111' },
    { bank_account_id: 8, bank_name: 'Davivienda', account_number: '222' },
  ],
});
const voucher = method('4', 'voucher', 'Datáfono');

const cents = (value: number | undefined) => Math.round(Number(value ?? 0) * 100);
const sumCents = (submit: PaymentSubmit) =>
  (submit.legs ?? []).reduce((sum, leg) => sum + cents(leg.amount), 0);

function configure(): void {
  TestBed.configureTestingModule({
    imports: [PaymentCollectorComponent, PaymentModalComponent],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: CurrencyFormatService, useValue: currency },
      { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([]) } },
    ],
  });
}

describe('Cobro en una sola vista — comportamiento', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let c: PaymentCollectorComponent;
  let sent: PaymentSubmit[];

  function mount(inputs: Record<string, unknown> = {}): void {
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    c = fixture.componentInstance;
    sent = [];
    c.submit.subscribe((value) => sent.push(value));
    const all = {
      layout: 'columns',
      context: 'table',
      amount: 249000,
      paymentMethods: [cash, card, transfer, voucher],
      allowMultiTender: true,
      autoSelectMethod: true,
      ...inputs,
    };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  }
  const el = () => fixture.nativeElement as HTMLElement;
  const amounts = () => c.legs().map((leg) => leg.amount);
  /** Escribe en un campo como lo hace la persona. */
  function type(input: HTMLInputElement, text: string): void {
    input.focus();
    input.value = text;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }
  const legInputs = () =>
    Array.from(el().querySelectorAll<HTMLInputElement>('.pc-cols-leg-amount input'));
  const tap = (name: string) => {
    const button = Array.from(el().querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === name,
    );
    if (!button) throw new Error(`No hay botón «${name}»`);
    button.click();
    fixture.detectChanges();
  };

  beforeEach(configure);

  it('6 · abre en efectivo con el recibido lleno: un solo toque cobra', () => {
    mount();
    expect(c.selectedMethod()?.id).toBe('1');
    expect(c.cashReceived()).toBe(249000);
    c.triggerSubmit();
    expect(sent.length).toBe(1);
    expect(sent[0]).toEqual(
      jasmine.objectContaining({ storePaymentMethodId: 1, amount: 249000, amountReceived: 249000, change: 0 }),
    );
  });

  it('6 · el cambio se calcula y el teclado reemplaza el valor prellenado', () => {
    mount({ showKeypad: true });
    for (const digit of [3, 0, 0, 0, 0, 0]) c.appendDigit(digit);
    fixture.detectChanges();
    expect(c.cashReceived()).toBe(300000);
    expect(c.change()).toBe(51000);
    expect(el().querySelector('.pc-cols-change')?.textContent).toContain('$51.000');
  });

  it('6 · sin efectivo abre en el primer método de caja; nunca en Wallet, Wompi o contra entrega', () => {
    mount({
      context: 'order',
      allowWallet: true,
      allowWompi: true,
      paymentMethods: [method('8', 'wallet', 'Wallet'), method('9', 'wompi', 'Wompi'), method('6', 'cash_on_delivery', 'Contra entrega'), card],
    });
    expect(c.selectedMethod()?.id).toBe('2');
  });

  describe('QUI-1519 · abre con lo que avisaron', () => {
    const preset = (storePaymentMethodId: number, amount: number, reference?: string) => ({ storePaymentMethodId, amount, reference });

    it('un aviso por toda la cuenta queda como pago único, con su referencia', () => {
      mount({ presetLegs: [preset(3, 249000, 'REF-9')] });
      expect(c.selectedMethod()?.id).toBe('3');
      expect(c.multiEnabled()).toBeFalse();
      c.triggerSubmit();
      expect(sent[0]).toEqual(jasmine.objectContaining({ storePaymentMethodId: 3, amount: 249000, reference: 'REF-9' }));
    });

    it('un pago mixto abre con cada método y su monto, y se confirma tal cual', () => {
      mount({ presetLegs: [preset(3, 200000, 'REF-1'), preset(1, 49000)] });
      expect(amounts()).toEqual([200000, 49000]);
      c.triggerSubmit();
      expect(sent[0].legs?.map((leg) => [leg.storePaymentMethodId, leg.amount, leg.reference])).toEqual([
        [3, 200000, 'REF-1'],
        [1, 49000, undefined],
      ]);
    });

    it('lo que no se avisó no se inventa: no deja cobrar hasta completar', () => {
      mount({ presetLegs: [preset(3, 200000)] });
      expect(amounts()).toEqual([200000]);
      expect(c.canSubmit()).toBeFalse();
      expect(c.missingHint()).not.toBeNull();
    });

    it('caja puede cambiar el método: vale lo que confirma', () => {
      mount({ presetLegs: [preset(3, 249000, 'REF-9')] });
      c.selectMethod(cash);
      fixture.detectChanges();
      c.triggerSubmit();
      expect(sent[0].storePaymentMethodId).toBe(1);
      expect(sent[0].reference).toBeFalsy();
    });

    it('un aviso que llega después del cobro abierto también se pone, una sola vez', () => {
      mount();
      fixture.componentRef.setInput('presetLegs', [preset(4, 249000)]);
      fixture.detectChanges();
      expect(c.selectedMethod()?.id).toBe('4');
      c.selectMethod(cash);
      fixture.componentRef.setInput('presetLegs', [preset(4, 249000)]);
      fixture.detectChanges();
      expect(c.selectedMethod()?.id).toBe('1');
    });

    it('un aviso que llega con el cobro ya tocado se ofrece, no lo cambia; «Usar lo avisado» lo pone', () => {
      mount();
      const host = fixture.nativeElement as HTMLElement;
      const offer = () => host.querySelector<HTMLElement>('[data-testid="preset-offer"]');
      c.selectMethod(cash);
      host.click();
      fixture.componentRef.setInput('presetLegs', [preset(3, 200000, 'REF-1'), preset(4, 49000)]);
      fixture.detectChanges();
      expect(c.selectedMethod()?.id).toBe('1');
      expect(offer()).not.toBeNull();
      offer()!.querySelector('button')!.click();
      fixture.detectChanges();
      expect(offer()).toBeNull();
      expect(amounts()).toEqual([200000, 49000]);
    });

    it('si cambian los avisos ya puestos, los ofrece', () => {
      mount({ presetLegs: [preset(3, 249000)] });
      expect(c.presetOffered()).toBeFalse();
      fixture.componentRef.setInput('presetLegs', [preset(4, 249000)]);
      fixture.detectChanges();
      expect(c.selectedMethod()?.id).toBe('3');
      expect(c.presetOffered()).toBeTrue();
    });
  });

  it('2 · la referencia nunca bloquea; escrita viaja, vacía no', () => {
    for (const m of [card, transfer, voucher]) {
      mount();
      c.selectMethod(m);
      fixture.detectChanges();
      expect(c.canSubmit()).withContext(m.name).toBeTrue();
      expect(c.missingHint()).toBeNull();
      c.triggerSubmit();
      expect('reference' in sent[0]).toBeFalse();
    }
    mount();
    c.selectMethod(card);
    c.referenceControl.setValue(' A-1 ');
    c.triggerSubmit();
    expect(sent[0].reference).toBe('A-1');
  });

  it('2 · en varios métodos la referencia tampoco bloquea y viaja si se escribe', () => {
    mount();
    c.setMultiEnabled(true);
    c.setLegAmount(0, 40000);
    c.addLeg(card);
    expect(c.canSubmit()).toBeTrue();
    c.setLegReference(1, 'V-9');
    c.triggerSubmit();
    expect(sent[0].legs?.map((l) => l.reference)).toEqual([undefined, 'V-9']);
  });

  it('3 · la cuenta bancaria llega elegida en pantalla y se puede cambiar', () => {
    mount();
    tap('Transferencia');
    const select = el().querySelector<HTMLSelectElement>('[data-testid="payment-detail"] select')!;
    expect(select.value).toBe('id:7');
    select.value = 'id:8';
    select.dispatchEvent(new Event('change'));
    c.triggerSubmit();
    expect(sent[0].bankAccountId).toBe(8);
  });

  it('3 · la cuenta del cliente manda sobre la primera; sin cuentas sale el aviso de hoy', () => {
    mount();
    c.selectMethod(transfer, { bankAccountId: 8 });
    expect(c.selectedBankAccountId()).toBe(8);
    c.selectMethod(method('5', 'bank_transfer', 'Otra'));
    fixture.detectChanges();
    expect(c.canSubmit()).toBeFalse();
    expect(el().textContent).toContain('Sin cuentas configuradas. Contacta al administrador.');
  });

  it('3 · cada tramo con transferencia nace con su cuenta', () => {
    mount();
    tap('Varios métodos');
    tap('Transferencia');
    expect(c.legs()[1].bankAccountId).toBe(7);
    expect(el().querySelector<HTMLSelectElement>('[data-testid="payment-split"] select')!.value).toBe('id:7');
  });

  it('4 · $249.000: efectivo $40.000 → $209.000; efectivo $50.000 → $199.000', () => {
    mount();
    tap('Varios métodos');
    type(legInputs()[0], '40000');
    tap('Tarjeta');
    expect(amounts()).toEqual([40000, 209000]);
    type(legInputs()[0], '50000');
    expect(amounts()).toEqual([50000, 199000]);
    expect(legInputs()[1].value).toBe('199.000');
    expect(el().querySelectorAll('.pc-cols-auto').length).toBe(1);
    expect(el().textContent).toContain('Cubre el total');
  });

  it('4 · también al revés: escribir el segundo descuenta del primero', () => {
    mount();
    tap('Varios métodos');
    tap('Tarjeta');
    type(legInputs()[1], '209000');
    expect(amounts()).toEqual([40000, 209000]);
    expect(c.legs()[0].amountReceived).toBe(40000);
  });

  it('4 · propina, cupón y quitar un método recalculan solo lo no editado', () => {
    mount();
    c.setMultiEnabled(true);
    c.setLegAmount(0, 40000);
    c.addLeg(card);
    c.addLeg(transfer);
    c.tipControl.setValue(10000);
    fixture.detectChanges();
    expect(amounts()).toEqual([40000, 209000, 10000]);
    fixture.componentRef.setInput('amount', 200000);
    fixture.detectChanges();
    expect(amounts()).toEqual([40000, 170000, 0]);
    c.removeLeg(2);
    c.tipControl.setValue(0);
    fixture.detectChanges();
    expect(amounts()).toEqual([40000, 160000]);
    c.addLeg(voucher);
    c.setLegAmount(2, 60000);
    c.removeLeg(2);
    expect(amounts()).toEqual([40000, 160000]);
  });

  it('4 · si los dos se editaron y no cuadran dice cuánto falta o sobra, y no cobra', () => {
    mount();
    tap('Varios métodos');
    type(legInputs()[0], '40000');
    tap('Tarjeta');
    type(legInputs()[1], '200000');
    expect(el().querySelector('[data-testid="payment-split"]')?.textContent).toContain('Falta $9.000');
    type(legInputs()[1], '210000');
    expect(el().querySelector('[data-testid="payment-split"]')?.textContent).toContain('Sobra $1.000');
    expect(c.canSubmit()).toBeFalse();
  });

  it('se puede repetir un método (dos tarjetas)', () => {
    mount();
    c.setMultiEnabled(true);
    c.setLegMethod(0, card);
    c.setLegAmount(0, 100000);
    c.addLeg(card);
    c.triggerSubmit();
    expect(sent[0].legs?.map((l) => [l.storePaymentMethodId, l.amount])).toEqual([[2, 100000], [2, 149000]]);
  });

  describe('5 · totales con centavos ($11.933,33)', () => {
    const total = 11933.33;

    it('M14: 5.000 + 6.933 escritos a mano cubren el total exacto', () => {
      mount({ amount: total });
      tap('Varios métodos');
      type(legInputs()[0], '5000');
      tap('Tarjeta');
      type(legInputs()[1], '6933');
      expect(el().textContent).toContain('Cubre el total');
      expect(el().textContent).not.toContain('Falta $0');
      expect(c.canSubmit()).toBeTrue();
      c.triggerSubmit();
      expect(sumCents(sent[0])).toBe(1193333);
      // El efectivo queda como se contó; los centavos van al otro método.
      expect(sent[0].legs?.map((l) => l.amount)).toEqual([5000, 6933.33]);
      expect(cents(sent[0].amount)).toBe(1193333);
    });

    it('en tres métodos, escritos o calculados, suma exacto', () => {
      mount({ amount: total });
      c.setMultiEnabled(true);
      c.setLegAmount(0, 4000);
      c.addLeg(card);
      c.setLegAmount(1, 4000);
      c.addLeg(transfer);
      expect(c.canSubmit()).toBeTrue();
      c.setLegAmount(2, 3933);
      expect(c.remaining()).toBe(0);
      c.triggerSubmit();
      expect(sumCents(sent[0])).toBe(1193333);
    });

    it('con propina, en dos y tres métodos', () => {
      for (const count of [2, 3]) {
        mount({ amount: total, tipBase: total });
        c.setTipType('percentage');
        c.tipControl.setValue(10);
        fixture.detectChanges();
        c.setMultiEnabled(true);
        c.setLegAmount(0, 4000);
        c.addLeg(card);
        if (count === 3) {
          c.setLegAmount(1, 4000);
          c.addLeg(transfer);
        }
        c.setLegAmount(count - 1, Math.floor(c.legs()[count - 1].amount));
        expect(c.canSubmit()).toBeTrue();
        c.triggerSubmit();
        expect(sent[0].tip).toBe(1193.33);
        expect(sumCents(sent[0])).toBe(1312666);
      }
    });

    it('V24: propina que deja centavos; ni «Sobra $0» ni deuda de centavos', () => {
      for (const second of [10667, 10666]) {
        mount({ amount: 30666.81 });
        c.setMultiEnabled(true);
        c.setLegAmount(0, 20000);
        c.addLeg(voucher);
        c.setLegAmount(1, second);
        fixture.detectChanges();
        expect(el().textContent).not.toMatch(/(Falta|Sobra) \$0(?!\d)/);
        expect(c.canSubmit()).toBeTrue();
        c.triggerSubmit();
        expect(sumCents(sent[0])).toBe(3066681);
      }
    });

    it('solo efectivo en un tramo y otro: el recibido nunca queda por debajo de lo cobrado', () => {
      mount({ amount: total });
      c.setMultiEnabled(true);
      c.setLegAmount(0, 11933);
      expect(c.canSubmit()).toBeTrue();
      c.triggerSubmit();
      expect(sent[0]).toEqual(jasmine.objectContaining({ amount: total, amountReceived: total, change: 0 }));
    });

    it('un método: 11.933 u 11.934 recibidos son el total; 12.000 da cambio', () => {
      for (const [received, change] of [[11933, 0], [11934, 0], [12000, 66.67]]) {
        mount({ amount: total });
        c.cashReceivedControl.setValue(received);
        fixture.detectChanges();
        expect(c.canSubmit()).toBeTrue();
        c.triggerSubmit();
        expect(sent[0].change).toBe(change);
        expect(cents(sent[0].amountReceived)).toBe(1193333 + cents(change));
      }
    });

    it('un tramo que la pantalla muestra en $0 no se cobra', () => {
      mount({ amount: total });
      c.setMultiEnabled(true);
      c.setLegAmount(0, 11933);
      c.addLeg(card);
      expect(c.canSubmit()).toBeFalse();
      c.removeLeg(1);
      expect(c.canSubmit()).toBeTrue();
    });

    it('el monto escrito igual al saldo en pantalla cobra el saldo completo', () => {
      mount({ context: 'order', allowAmountOverride: true, remainingBalance: total });
      c.amountOverrideControl.setValue(11933);
      expect(c.effectiveBase()).toBe(total);
      c.amountOverrideControl.setValue(5000);
      expect(c.effectiveBase()).toBe(5000);
    });

    it('Punto de Venta: 11.933 con tarjeta es el total, no un abono', () => {
      mount({ context: 'pos', variant: 'pos-flat', layout: 'flat', allowPartial: true, autoSelectMethod: false, amount: total });
      c.selectMethod(card);
      c.cashReceivedControl.setValue(11933);
      expect(c.isPartialPayment()).toBeFalse();
      expect(c.nonCashOverTotal()).toBeFalse();
      c.cashReceivedControl.setValue(11000);
      expect(c.isPartialPayment()).toBeTrue();
    });

    it('con moneda de dos decimales un centavo de diferencia sí se avisa', () => {
      mount({ amount: 10.05, currencyDecimals: 2 });
      c.setMultiEnabled(true);
      c.setLegAmount(0, 5);
      c.addLeg(card);
      c.setLegAmount(1, 5.04);
      expect(c.remaining()).toBe(0.01);
      expect(c.canSubmit()).toBeFalse();
    });
  });

  describe('7 · un cobro es un cobro', () => {
    it('doble toque y Enter sostenido emiten una sola vez', () => {
      mount();
      c.triggerSubmit();
      c.triggerSubmit();
      c.handleEnter(new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
      expect(sent.length).toBe(1);
    });

    it('mientras responde el servidor no se vuelve a cobrar; si falla, se puede reintentar', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 0, 1));
      try {
        mount();
        c.triggerSubmit();
        fixture.componentRef.setInput('isProcessing', true);
        fixture.detectChanges();
        jasmine.clock().tick(5000);
        c.triggerSubmit();
        c.handleEnter();
        expect(sent.length).toBe(1);
        fixture.componentRef.setInput('isProcessing', false);
        fixture.detectChanges();
        c.triggerSubmit();
        expect(sent.length).toBe(2);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('Enter no cobra si falta algo: lo dice', () => {
      mount();
      c.cashReceivedControl.setValue(1000);
      c.handleEnter();
      fixture.detectChanges();
      expect(sent.length).toBe(0);
      expect(el().querySelector('[role="alert"]')?.textContent).toContain('no cubre el total');
    });
  });

  it('8 · abono a crédito: transferencia con cuenta, cuota elegida y reparto que no pasa del saldo', () => {
    mount({
      context: 'order',
      creditAbono: true,
      allowAmountOverride: true,
      remainingBalance: 100000,
      amount: 100000,
      installments: [{ id: 5, amount: 30000, remaining_balance: 30000 }],
    });
    c.onInstallmentChange('5');
    c.setMultiEnabled(true);
    fixture.detectChanges();
    expect(amounts()).toEqual([30000]);
    c.setLegAmount(0, 10000);
    c.addLeg(transfer);
    expect(amounts()).toEqual([10000, 20000]);
    c.triggerSubmit();
    expect(sent[0]).toEqual(jasmine.objectContaining({ amount: 30000, installmentId: 5 }));
    expect(sent[0].legs?.[1].bankAccountId).toBe(7);
    c.setLegAmount(1, 95000);
    fixture.detectChanges();
    expect(c.canSubmit()).toBeFalse();
    expect(el().textContent).toContain('superan el saldo pendiente en $5.000');
  });

  it('propina a un toque: sin propina, la sugerida y otro monto', () => {
    mount({
      tipPolicy: { manualEnabled: true, suggested: { type: 'percentage', value: 10 } },
      amount: 226000,
      tipBase: 226000,
    });
    const choices = () => Array.from(el().querySelectorAll<HTMLButtonElement>('.pc-cols-choice'));
    expect(choices().map((b) => b.textContent?.trim())).toEqual(['Sin propina', '$22.600', 'Otro monto']);
    expect(choices()[0].getAttribute('aria-pressed')).toBe('true');
    choices()[1].click();
    fixture.detectChanges();
    expect(c.effectiveTotal()).toBe(248600);
    expect(c.cashReceived()).toBe(248600);
    expect(el().querySelector('.pc-cols-total')?.textContent).toContain('Cuenta $226.000 · Propina $22.600');
    choices()[2].click();
    fixture.detectChanges();
    expect(el().querySelector('#pc-tip-fields-columns')).toBeTruthy();
    choices()[0].click();
    fixture.detectChanges();
    expect(c.effectiveTotal()).toBe(226000);
  });

  it('9 · todo campo y botón de la vista tiene nombre para el lector de pantalla', () => {
    mount({ showKeypad: true });
    const check = () => {
      for (const node of Array.from(el().querySelectorAll<HTMLElement>('input, select, button'))) {
        const name =
          node.getAttribute('aria-label') || node.closest('label')?.textContent?.trim() || node.textContent?.trim();
        expect(name).withContext(node.outerHTML).toBeTruthy();
      }
    };
    check();
    tap('Varios métodos');
    tap('Transferencia');
    check();
  });
});

/**
 * T143 — «eso en todos los modales y sitios de cobro»: sin montos rápidos, teclado
 * solo si lo pide quien cobra y «Otro monto» en dinero, en las cuatro distribuciones.
 */
describe('T143 — todas las distribuciones del cobro', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let c: PaymentCollectorComponent;
  let sent: PaymentSubmit[];
  const el = () => fixture.nativeElement as HTMLElement;
  const suggested = { manualEnabled: true, suggested: { type: 'percentage' as const, value: 10 } };

  function mount(inputs: Record<string, unknown>): void {
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    c = fixture.componentInstance;
    sent = [];
    c.submit.subscribe((value) => sent.push(value));
    const all = { amount: 50000, tipBase: 50000, paymentMethods: [cash, card], allowMultiTender: true, ...inputs };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  }
  /** Elige efectivo tocando su botón, si la ventana no lo trae ya elegido. */
  function pickCash(): void {
    if (c.selectedMethod()) return;
    Array.from(el().querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Efectivo'))!
      .click();
    fixture.detectChanges();
  }

  const LAYOUTS = [
    { name: 'Punto de Venta', inputs: { context: 'pos', layout: 'flat', variant: 'pos-flat' } },
    { name: 'columnas', inputs: { context: 'table', layout: 'columns', autoSelectMethod: true } },
    { name: 'clásica', inputs: { context: 'order', layout: 'flat' } },
    { name: 'por pasos', inputs: { context: 'order', layout: 'stepped' } },
  ];

  beforeEach(configure);

  for (const { name, inputs } of LAYOUTS) {
    describe(name, () => {
      it('sin montos rápidos y con el recibido lleno: cobrar exacto no pide nada más', () => {
        mount(inputs);
        pickCash();
        expect(c.cashReceived()).toBe(50000);
        const received = Array.from(el().querySelectorAll('input')).map((i) => i.value);
        expect(received).toContain('50.000');
        expect(el().querySelector('.quick-amounts, .quick-btn')).toBeNull();
        const loose = Array.from(el().querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
        expect(loose.filter((label) => /^\$[\d.]+$/.test(label))).toEqual([]);
        c.triggerSubmit();
        expect(sent).toEqual([jasmine.objectContaining({ amount: 50000, amountReceived: 50000, change: 0 })]);
      });

      it('el teclado sale solo si quien cobra lo pide', () => {
        for (const showKeypad of [undefined, false, true]) {
          mount({ ...inputs, showKeypad });
          pickCash();
          expect(el().querySelectorAll('.keypad').length).withContext(String(showKeypad)).toBe(showKeypad ? 1 : 0);
          expect(!!el().querySelector('.has-keypad, .pc-stepped-grid--with-keypad'))
            .withContext(String(showKeypad))
            .toBe(!!showKeypad && inputs.layout !== 'flat');
          fixture.destroy();
        }
      });

      describe('propina «Otro monto»', () => {
        const field = () =>
          el().querySelector<HTMLInputElement>('[aria-label="Monto o porcentaje de propina"]');
        const toggle = () => {
          el().querySelector<HTMLButtonElement>('button[aria-controls^="pc-tip-fields"]')!.click();
          fixture.detectChanges();
        };
        const mode = (percent: boolean) => {
          Array.from(
            el().querySelectorAll<HTMLButtonElement>('.pc-tip-mode button, .pc-cols-tip-edit .pc-cols-seg button'),
          )[percent ? 1 : 0].click();
          fixture.detectChanges();
        };
        const isMoney = () => {
          const [money, percent] = Array.from(
            el().querySelectorAll('.pc-tip-mode button, .pc-cols-tip-edit .pc-cols-seg button'),
          );
          const on = (b: Element) => (b.getAttribute('aria-selected') ?? b.getAttribute('aria-pressed')) === 'true';
          return on(money) && !on(percent);
        };
        const write = (text: string) => {
          const input = field()!;
          input.value = text;
          input.dispatchEvent(new Event('input'));
          fixture.detectChanges();
        };
        const open = (extra: Record<string, unknown> = {}) =>
          mount({ ...inputs, allowTip: true, tipPolicy: suggested, ...extra });

        it('abre en dinero con lo que vale la sugerida; abrir y cerrar la deja con su porcentaje', () => {
          open();
          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          expect(c.effectiveTotal()).toBe(55000);
          for (let i = 0; i < 2; i++) {
            toggle();
            expect(isMoney()).toBeTrue();
            expect(field()!.value).toBe('5.000');
            expect(c.effectiveTotal()).toBe(55000);
            expect(c.tipFromSuggested()).toBeTrue();
            toggle();
            expect(field()).toBeNull();
          }
          c.selectMethod(cash, { advance: false });
          c.triggerSubmit();
          expect(sent).toEqual([
            jasmine.objectContaining({ tip: 5000, tipType: 'percentage', tipValue: 10, tipFromSuggested: true }),
          ]);
        });

        it('sin propina puesta también abre en dinero, y lo escrito es dinero', () => {
          open();
          toggle();
          expect(isMoney()).toBeTrue();
          write('3000');
          expect(c.effectiveTotal()).toBe(53000);
          c.selectMethod(cash, { advance: false });
          c.triggerSubmit();
          expect(sent[0]).toEqual(jasmine.objectContaining({ tip: 3000, tipType: 'fixed', tipValue: 3000 }));
          expect('tipFromSuggested' in sent[0]).toBeFalse();
        });

        it('«%» sigue a un toque: muestra el porcentaje puesto y volver a dinero no mueve el total', () => {
          open();
          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          toggle();
          mode(true);
          expect(isMoney()).toBeFalse();
          expect(field()!.value).toBe('10,00');
          expect(c.effectiveTotal()).toBe(55000);
          mode(false);
          expect(field()!.value).toBe('5.000');
          expect(c.effectiveTotal()).toBe(55000);
          expect(c.tipFromSuggested()).toBeTrue();
        });

        it('al reabrir vuelve a dinero, salvo el porcentaje que la persona escribió', () => {
          open();
          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          toggle();
          mode(true);
          toggle();
          toggle();
          expect(isMoney()).withContext('solo tocó «%»').toBeTrue();

          mode(true);
          write('15');
          expect(c.effectiveTotal()).toBe(57500);
          toggle();
          toggle();
          expect(isMoney()).withContext('escribió 15 %').toBeFalse();
          expect(field()!.value).toBe('15,00');

          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          toggle();
          expect(isMoney()).withContext('volvió a la sugerida').toBeTrue();
          expect(field()!.value).toBe('5.000');

          mode(true);
          write('15');
          fixture.componentRef.setInput('paymentResetKey', 1);
          fixture.detectChanges();
          toggle();
          expect(isMoney()).withContext('ventana nueva').toBeTrue();
        });

        it('con centavos: se ve el valor redondeado y se cobra el mismo total', () => {
          open({ amount: 11933.33, tipBase: 11933.33 });
          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          const total = c.effectiveTotal();
          toggle();
          expect(field()!.value).toBe('1.193');
          expect(c.effectiveTotal()).toBe(total);
        });

        it('si cambia la cuenta con el campo abierto, la sugerida la sigue como hoy', () => {
          open();
          c.onSuggestedTipToggle(true);
          fixture.detectChanges();
          toggle();
          fixture.componentRef.setInput('amount', 40000);
          fixture.componentRef.setInput('tipBase', 40000);
          fixture.detectChanges();
          expect(field()!.value).toBe('4.000');
          expect(c.effectiveTotal()).toBe(44000);
        });

        it('un porcentaje inválido reabre como porcentaje para corregirlo', () => {
          open();
          toggle();
          mode(true);
          write('150');
          toggle();
          c.flashValidation();
          fixture.detectChanges();
          expect(isMoney()).toBeFalse();
          expect(field()!.value).toBe('150,00');
        });
      });
    });
  }

  it('columnas sin teclado: el recibido y el cambio usan todo el ancho', () => {
    mount({ context: 'table', layout: 'columns', autoSelectMethod: true, showKeypad: false });
    const width = (selector: string) => el().querySelector(selector)!.getBoundingClientRect().width;
    const full = width('.pc-cols-cash');
    expect(full).toBeGreaterThan(0);
    expect(width('.pc-cols-cash-main')).toBeCloseTo(full, 0);
    expect(width('.pc-cols-cash .pc-input')).toBeCloseTo(full, 0);
    expect(width('.pc-cols-change')).toBeCloseTo(full, 0);
  });
});

describe('Ventana de cobro — PaymentModalComponent', () => {
  beforeEach(configure);

  it('abre lista para cobrar y cada apertura empieza de cero', () => {
    const fixture = TestBed.createComponent(PaymentModalComponent);
    const set = (inputs: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
    };
    const sent: PaymentSubmit[] = [];
    fixture.componentInstance.submit.subscribe((value) => sent.push(value));
    set({ context: 'table', amount: 50000, paymentMethods: [cash, card], allowMultiTender: true, open: true });

    const cobrar = () =>
      document.querySelector<HTMLButtonElement>('.payment-actions-submit button')!;
    expect(cobrar().textContent).toContain('Cobrar $50.000');
    expect(cobrar().disabled).toBeFalse();
    cobrar().click();
    expect(sent.length).toBe(1);

    const collector = () =>
      (fixture.componentInstance as unknown as { collectorRef: () => PaymentCollectorComponent }).collectorRef();
    collector().tipControl.setValue(5000);
    collector().setMultiEnabled(true);
    set({ open: false });
    set({ open: true });
    fixture.detectChanges();
    expect(collector().multiEnabled()).toBeFalse();
    expect(collector().tipAmount()).toBe(0);
    expect(collector().selectedMethod()?.id).toBe('1');
    expect(collector().cashReceived()).toBe(50000);
    fixture.destroy();
  });
});
