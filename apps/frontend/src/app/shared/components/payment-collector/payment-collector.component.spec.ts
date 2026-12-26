import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';
import { signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';

import { PaymentCollectorComponent } from './payment-collector.component';
import { PaymentModalComponent } from './payment-modal.component';
import { PaymentCreditFieldsComponent } from './payment-credit-fields.component';
import { CurrencyFormatService } from '../../pipes/currency';
import { PaymentMethodsCatalogService } from '../../services/payment-methods-catalog.service';
import { PaymentMethodType, type PaymentMethod } from '../../models/payment-method.model';
import type { PaymentSubmit } from './payment-collector.model';

describe('PaymentCollectorComponent — QUI-839 Installment Options Formatting', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const mockCurrencyService = buildMultiCurrencyMock();

  const mockCatalog = {
    getEnabledMethods: () => of([]),
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        // El template importa StoreUserSelectComponent (context 'order' +
        // allowAmountOverride) cuyo StoreUserLookupService inyecta HttpClient
        // (providedIn: 'root'); sin este provider, detectChanges lanza NG0201.
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: mockCurrencyService },
        { provide: PaymentMethodsCatalogService, useValue: mockCatalog },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    // `amount` es un input.required<number>() consumido por effectiveBase()/
    // effectiveTotal(), que a su vez lee un effect() del constructor en cada
    // detectChanges(). Sin setInput aquí, cualquier test de este describe
    // dispara NG0950 aunque no le importe `amount` (vendix-zoneless-signals).
    fixture.componentRef.setInput('amount', 100000);
  });

  describe('cod-auto-invoicing S3 — switchToFreeCredit', () => {
    it('opens the credit plan with «libre» preselected when there is a customer', () => {
      fixture.componentRef.setInput('context', 'pos');
      fixture.componentRef.setInput('allowCredit', true);
      fixture.componentRef.setInput('customer', { id: 7, name: 'Ana' });
      fixture.detectChanges();

      expect(component.switchToFreeCredit()).toBeTrue();
      fixture.detectChanges();

      expect(component.mode()).toBe('credito');
      expect(component.creditTerms()?.type).toBe('free');
    });

    it('changes nothing without a customer (the sale stays contado)', () => {
      fixture.componentRef.setInput('context', 'pos');
      fixture.componentRef.setInput('allowCredit', true);
      fixture.detectChanges();

      expect(component.switchToFreeCredit()).toBeFalse();
      expect(component.mode()).toBe('contado');
    });
  });

  describe('formatInstallmentDate', () => {
    it('formatea fechas UTC en formato dd/MM/yyyy sin desfases de zona horaria', () => {
      expect(component.formatInstallmentDate('2026-10-13T00:00:00.000Z')).toBe('13/10/2026');
      expect(component.formatInstallmentDate('2026-04-05T00:00:00.000Z')).toBe('05/04/2026');
      expect(component.formatInstallmentDate('2026-01-01')).toBe('01/01/2026');
    });

    it('retorna string vacío para fechas nulas o inválidas', () => {
      expect(component.formatInstallmentDate(null)).toBe('');
      expect(component.formatInstallmentDate(undefined)).toBe('');
      expect(component.formatInstallmentDate('invalid-date')).toBe('');
    });
  });

  describe('installmentOptions computed', () => {
    it('formatea cuotas pendientes con Cuota #, fecha dd/MM/yyyy y monto sugerido', () => {
      const mockInstallments = [
        {
          id: 101,
          installment_number: 1,
          due_date: '2026-10-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 50000,
          state: 'pending',
        },
        {
          id: 102,
          installment_number: 2,
          due_date: '2026-11-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 50000,
          state: 'pending',
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const options = component.installmentOptions();
      expect(options.length).toBe(2);
      expect(options[0]).toEqual({
        value: 101,
        label: 'Cuota 1 - 13/10/2026 ($50.000)',
        amount: 50000,
        disabled: false,
      });
      expect(options[1]).toEqual({
        value: 102,
        label: 'Cuota 2 - 13/11/2026 ($50.000)',
        amount: 50000,
        disabled: false,
      });
    });

    it('marca cuotas pagadas como inhabilitadas con sufijo Pagada', () => {
      const mockInstallments = [
        {
          id: 201,
          installment_number: 1,
          due_date: '2026-09-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 0,
          amount_paid: 50000,
          state: 'paid',
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const options = component.installmentOptions();
      expect(options[0]).toEqual({
        value: 201,
        label: 'Cuota 1 - 13/09/2026 ($50.000 - Pagada)',
        amount: 50000,
        disabled: true,
      });
    });

    it('marca cuotas condonadas como inhabilitadas con sufijo Condonada', () => {
      const mockInstallments = [
        {
          id: 301,
          installment_number: 3,
          due_date: '2026-12-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 0,
          state: 'forgiven',
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const options = component.installmentOptions();
      expect(options[0]).toEqual({
        value: 301,
        label: 'Cuota 3 - 13/12/2026 ($50.000 - Condonada)',
        amount: 50000,
        disabled: true,
      });
    });

    it('muestra saldo pendiente sugerido en cuotas parciales', () => {
      const mockInstallments = [
        {
          id: 401,
          installment_number: 2,
          due_date: '2026-10-20T00:00:00.000Z',
          amount: 80000,
          remaining_balance: 30000,
          amount_paid: 50000,
          state: 'partial',
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const options = component.installmentOptions();
      expect(options[0]).toEqual({
        value: 401,
        label: 'Cuota 2 - 20/10/2026 ($30.000 pendiente)',
        amount: 80000,
        disabled: false,
      });
    });

    it('respeta label explícito si el objeto ya lo provee', () => {
      const mockInstallments = [
        {
          id: 501,
          label: 'Etiqueta Personalizada',
          amount: 25000,
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const options = component.installmentOptions();
      expect(options[0].label).toBe('Etiqueta Personalizada');
      expect(options[0].disabled).toBe(false);
    });
  });

  describe('interacción y selección de cuotas', () => {
    it('actualiza el monto de abono al seleccionar una cuota cuando allowAmountOverride es true', () => {
      const mockInstallments = [
        {
          id: 101,
          installment_number: 1,
          due_date: '2026-10-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 35000,
          state: 'partial',
        },
      ];

      fixture.componentRef.setInput('context', 'order');
      fixture.componentRef.setInput('allowAmountOverride', true);
      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      component.onInstallmentChange('101');
      expect(component.selectedInstallmentId()).toBe(101);
      expect(component.amountOverrideControl.value).toBe(35000);
    });

    it('restablece el monto sugerido a null cuando se selecciona la opción "0" (Selecciona una cuota…)', () => {
      const mockInstallments = [
        {
          id: 101,
          installment_number: 1,
          due_date: '2026-10-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 50000,
          state: 'pending',
        },
      ];

      fixture.componentRef.setInput('context', 'order');
      fixture.componentRef.setInput('allowAmountOverride', true);
      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      // Selecciona cuota
      component.onInstallmentChange('101');
      expect(component.selectedInstallmentId()).toBe(101);
      expect(component.amountOverrideControl.value).toBe(50000);

      // Deselecciona cuota
      component.onInstallmentChange('0');
      expect(component.selectedInstallmentId()).toBeNull();
      expect(component.amountOverrideControl.value).toBeNull();
    });

    it('renderiza las opciones estructuradas en el <select> del template con atributos disabled', () => {
      const mockInstallments = [
        {
          id: 10,
          installment_number: 1,
          due_date: '2026-10-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 0,
          state: 'paid',
        },
        {
          id: 20,
          installment_number: 2,
          due_date: '2026-11-13T00:00:00.000Z',
          amount: 50000,
          remaining_balance: 50000,
          state: 'pending',
        },
      ];

      fixture.componentRef.setInput('installments', mockInstallments);
      fixture.detectChanges();

      const selectEl = fixture.debugElement.query(By.css('select[aria-label="Cuota a pagar"]'));
      expect(selectEl).toBeTruthy();

      const optionEls = selectEl.nativeElement.querySelectorAll('option');
      expect(optionEls.length).toBe(3);
      expect(optionEls[0].textContent.trim()).toBe('Selecciona una cuota…');
      expect(optionEls[1].textContent.trim()).toBe('Cuota 1 - 13/10/2026 ($50.000 - Pagada)');
      expect(optionEls[1].disabled).toBe(true);
      expect(optionEls[2].textContent.trim()).toBe('Cuota 2 - 13/11/2026 ($50.000)');
      expect(optionEls[2].disabled).toBe(false);
    });
  });
});

/** Mock espejo del bloque QUI-839 + los miembros que tocan el pipe `currency`
 * (loadCurrency), la directiva de inputs (currencyFormatStyle,
 * currencyDecimals) y el propio componente (currencySymbol). */
function buildMultiCurrencyMock() {
  return {
    format: (amount: number | string | null | undefined) => {
      const num = Number(amount) || 0;
      return `$${num.toLocaleString('es-CO')}`;
    },
    loadCurrency: () => Promise.resolve(null),
    currencySymbol: signal('$'),
    currencyDecimals: signal(0),
    currencyFormatStyle: signal('dot_comma'),
    currentCurrency: signal({
      code: 'COP',
      symbol: '$',
      decimal_places: 0,
      position: 'before',
      format_style: 'dot_comma',
    }),
    resolution: signal('resolved'),
  };
}

const multiCatalogMock = {
  getEnabledMethods: () => of([]),
};

const multiCashMethod: PaymentMethod = {
  id: '1',
  type: PaymentMethodType.CASH,
  name: 'Efectivo',
  icon: 'cash',
  enabled: true,
};

const multiCardMethod: PaymentMethod = {
  id: '2',
  type: PaymentMethodType.CARD,
  name: 'Tarjeta',
  icon: 'credit-card',
  enabled: true,
};

const multiTransferMethod: PaymentMethod = {
  id: '3',
  type: PaymentMethodType.BANK_TRANSFER,
  name: 'Transferencia',
  icon: 'bank',
  enabled: true,
  original: {
    custom_config: {
      accounts: [{ bank_account_id: 7, bank_name: 'Bancolombia', account_number: '123456' }],
    },
  },
};

const multiWalletMethod: PaymentMethod = {
  id: '4', type: PaymentMethodType.WALLET,
  name: 'Saldo Wallet', icon: 'wallet', enabled: true,
};

describe('PaymentCollectorComponent — modo multi «Varios métodos» (Paso 5)', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
    fixture.componentRef.setInput('paymentMethods', [
      multiCashMethod,
      multiCardMethod,
      multiTransferMethod,
    ]);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.detectChanges();
  });

  it('gate: con Σ ≠ total el cobro queda bloqueado y se muestra «Falta»', () => {
    component.setMultiEnabled(true);
    fixture.detectChanges();
    expect(component.legs().length).toBe(1);

    component.setLegAmount(0, 20000);
    component.addLeg();
    component.setLegAmount(1, 79999);
    fixture.detectChanges();

    expect(component.remaining()).toBe(1);
    expect(component.isMultiValid()).toBe(false);
    // canSubmit() es la señal que deshabilita el botón del modal padre.
    expect(component.canSubmit()).toBe(false);
    const balance = fixture.debugElement.query(By.css('.pc-multi-balance'));
    expect(balance).toBeTruthy();
    expect(balance.nativeElement.textContent).toContain('Falta');
  });

  it('Wallet+efectivo usa saldo disponible del cliente y bloquea saldo insuficiente', () => {
    fixture.componentRef.setInput('context', 'pos');
    fixture.componentRef.setInput('customer', { id: 77 });
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiWalletMethod]);
    fixture.componentRef.setInput('walletInfo', { balance: 30000 });
    fixture.detectChanges();
    const lookedUp: Array<number | string> = [];
    const sub = component.walletLookup.subscribe(({ id }) => lookedUp.push(id));
    component.setMultiEnabled(true);
    component.setLegAmount(0, 70000);
    component.addLeg();
    component.setLegMethod(1, multiWalletMethod);
    component.setLegAmount(1, 30000);
    fixture.detectChanges();

    expect(lookedUp).toContain(77);
    expect(component.multiWalletAmount()).toBe(30000);
    expect(component.isMultiValid()).toBeTrue();
    expect(component.canSubmit()).toBeTrue();
    fixture.componentRef.setInput('walletInfo', { balance: 29999 });
    fixture.detectChanges();
    expect(component.canConfirmAmount()).toBeFalse();
    component.flashValidation();
    expect(component.flashMessage()).toContain('saldo Wallet');
    sub.unsubscribe();
  });

  // QUI-576 (P3-3 r3) — 1 → 2 tramos: un solo tramo Wallet cobra el bruto y
  // dos tramos cobran el neto, así que el padre baja el total. El tramo 1 sin
  // editar baja con él.
  it('QUI-576: Wallet → 2 tramos resincroniza el tramo 1 al neto', () => {
    // Wallet solo es método de cobro en el POS (contexto `generic` tiene
    // allowWallet: false y lo saca del catálogo resuelto).
    fixture.componentRef.setInput('context', 'pos');
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiWalletMethod]);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    fixture.detectChanges();
    component.setLegMethod(0, multiWalletMethod);
    fixture.detectChanges();

    component.addLeg();
    fixture.componentRef.setInput('amount', 97310.91);
    fixture.detectChanges();

    expect(component.legs()[0].amount).toBe(97310.91);
  });

  it('QUI-576: con tramo 1 directo un cambio posterior del total lo toma el último tramo sin editar', () => {
    component.setMultiEnabled(true);
    fixture.detectChanges();
    expect(component.legs()[0].methodType).toBe(PaymentMethodType.CASH);

    component.addLeg();
    fixture.componentRef.setInput('amount', 120000);
    fixture.detectChanges();

    expect(component.legs().map((l) => l.amount)).toEqual([100000, 20000]);
  });

  it('Enter no pasa de Método a Monto si una transferencia hace sobrar dinero', () => {
    fixture.componentRef.setInput('layout', 'stepped');
    fixture.detectChanges();
    component.setMultiEnabled(true);
    component.setLegAmount(0, 50000);
    component.addLeg();
    component.setLegAmount(1, 60000);
    component.goToSubStep(component.modoOffset());
    fixture.detectChanges();

    expect(component.remaining()).toBe(-10000);
    component.handleEnter();
    expect(component.subStep()).toBe(component.modoOffset());
    expect(component.flashMessage()).toContain('Sobra');
  });

  it('efectivo ya usado no reaparece en el selector de tramos', () => {
    component.setMultiEnabled(true);
    fixture.detectChanges();
    expect(component.legs()[0].methodType).toBe(PaymentMethodType.CASH);

    expect(component.directMethods().some((m) => m.type === PaymentMethodType.CASH)).toBe(false);

    component.addLeg();
    fixture.detectChanges();
    const selects = fixture.debugElement.queryAll(By.css('select.pc-multi-method'));
    expect(selects.length).toBe(2);
    const secondOptions = Array.from(selects[1].nativeElement.querySelectorAll('option')).map(
      (o) => (o as HTMLElement).textContent?.trim(),
    );
    expect(secondOptions).not.toContain('Efectivo');
    // El tramo propio conserva su efectivo seleccionado.
    expect(
      component.directMethodsForLeg(0).some((m) => m.type === PaymentMethodType.CASH),
    ).toBe(true);
  });

  it('20.000 en efectivo con recibido 50.000 muestra vuelto 30.000', () => {
    component.setMultiEnabled(true);
    component.setLegAmount(0, 20000);
    component.setLegReceived(0, 50000);
    fixture.detectChanges();

    const leg = component.legs()[0];
    expect(leg.methodType).toBe(PaymentMethodType.CASH);
    expect(leg.change).toBe(30000);
    expect(component.legChange(leg)).toBe(30000);
    const changeBox = fixture.debugElement.query(By.css('.change-display'));
    expect(changeBox).toBeTruthy();
    expect(changeBox.nativeElement.textContent).toContain('30.000');
  });

  it('1 tramo emite el payload clásico idéntico, sin `legs`', () => {
    const catalogCash = component
      .resolvedMethods()
      .find((m) => m.type === PaymentMethodType.CASH);
    expect(catalogCash).toBeDefined();
    component.selectMethod(catalogCash!);
    component.cashReceivedControl.setValue(100000);
    fixture.detectChanges();
    expect(component.canSubmit()).toBe(true);
    let singlePayload: PaymentSubmit | undefined;
    const sub1 = component.submit.subscribe((p) => {
      singlePayload = p;
    });
    component.triggerSubmit();
    sub1.unsubscribe();
    expect(singlePayload).toBeDefined();

    component.setMultiEnabled(true);
    fixture.detectChanges();
    expect(component.legs().length).toBe(1);
    expect(component.canSubmit()).toBe(true);
    let multiPayload: PaymentSubmit | undefined;
    const sub2 = component.submit.subscribe((p) => {
      multiPayload = p;
    });
    (component as unknown as { lastSubmitAt: number }).lastSubmitAt = 0; // otro cobro, no un doble toque
    component.triggerSubmit();
    sub2.unsubscribe();

    expect(multiPayload).toBeDefined();
    expect('legs' in multiPayload!).toBe(false);
    expect(multiPayload).toEqual(singlePayload);
  });
});

describe('PaymentCollectorComponent — B15(1) setLegAmount no deja amountReceived obsoleto', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
    fixture.componentRef.setInput('paymentMethods', [
      multiCashMethod,
      multiCardMethod,
      multiTransferMethod,
    ]);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    fixture.detectChanges();
  });

  it('bajar el monto de un tramo en efectivo sin edición manual arrastra el recibido hacia abajo (sin vuelto fantasma)', () => {
    component.setLegAmount(0, 50000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(50000);
    expect(component.legChange(component.legs()[0])).toBe(0);

    // Antes del fix: amountReceived se quedaba en 50000 al bajar el monto,
    // mostrando un vuelto de 30.000 que nunca se entregó.
    component.setLegAmount(0, 20000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(20000);
    expect(component.legChange(component.legs()[0])).toBe(0);
  });

  it('un recibido editado a mano se conserva mientras siga cubriendo el nuevo monto (más bajo)', () => {
    component.setLegAmount(0, 50000);
    component.setLegReceived(0, 80000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(80000);

    component.setLegAmount(0, 30000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(80000);
    expect(component.legChange(component.legs()[0])).toBe(50000);
  });

  it('un recibido editado a mano se sube si el nuevo monto lo supera (nunca queda por debajo)', () => {
    component.setLegAmount(0, 20000);
    component.setLegReceived(0, 25000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(25000);

    component.setLegAmount(0, 60000);
    fixture.detectChanges();
    expect(component.legs()[0].amountReceived).toBe(60000);
    expect(component.legChange(component.legs()[0])).toBe(0);
  });
});

/** V1 — lo que se ESCRIBE en cada medio (formulario, no `setLegAmount`) manda sobre recibido y vuelto. */
describe('PaymentCollectorComponent — recibido y vuelto al escribir el monto de cada medio', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const open = async (inputs: Record<string, unknown>) => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 17900);
    fixture.componentRef.setInput('paymentMethods', [
      multiCashMethod,
      multiCardMethod,
      multiTransferMethod,
    ]);
    fixture.componentRef.setInput('allowMultiTender', true);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    fixture.detectChanges();
  };

  /** Escribe en el campo real de la pantalla, como el cajero. */
  const type = (label: string, value: number, index = 0) => {
    const field: HTMLInputElement = fixture.nativeElement.querySelectorAll(
      `input[aria-label="${label}"]`,
    )[index];
    field.value = String(value);
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };

  const submitted = (): PaymentSubmit => {
    let out: PaymentSubmit | undefined;
    const sub = component.submit.subscribe((p) => (out = p));
    component.triggerSubmit();
    sub.unsubscribe();
    return out!;
  };

  for (const inputs of [
    { context: 'pos', variant: 'pos-flat' },
    { context: 'table' },
    { context: 'order' },
  ]) {
    it(`(${inputs.context}) $10.000 en efectivo y $7.900 en Datáfono: recibido $10.000 y sin vuelto`, async () => {
      await open(inputs);
      component.addLeg(multiCardMethod);
      fixture.detectChanges();
      type('Monto del tramo 1', 10000);
      type('Monto del tramo 2', 7900);
      component.setLegReference(1, 'A1'); // obligatoria fuera del POS

      const out = submitted();
      expect(out.amount).toBe(17900);
      expect(out.legs!.map((l) => l.amount)).toEqual([10000, 7900]);
      expect(out.legs![0].amountReceived).toBe(10000);
      expect(out.legs![0].change).toBe(0);
      expect(out.amountReceived).toBe(10000);
      expect(out.change).toBe(0);
    });
  }

  it('bajar, subir y quitar un medio: el recibido sigue siempre al monto escrito', async () => {
    await open({ context: 'pos', variant: 'pos-flat' });
    component.addLeg(multiCardMethod);
    fixture.detectChanges();
    type('Monto del tramo 1', 5000);
    expect(component.legs()[0].amountReceived).toBe(5000);
    type('Monto del tramo 1', 12000);
    expect(component.legs()[0].amountReceived).toBe(12000);
    component.removeLeg(1);
    fixture.detectChanges();
    type('Monto del tramo 1', 17900);

    const out = submitted();
    expect('legs' in out).toBe(false);
    expect(out.amount).toBe(17900);
    expect(out.amountReceived).toBe(17900);
    expect(out.change).toBe(0);
  });

  it('volver a un solo medio cobra el total con su propio recibido', async () => {
    await open({ context: 'pos', variant: 'pos-flat' });
    type('Monto del tramo 1', 5000);
    component.setMultiEnabled(false);
    component.selectMethod(multiCashMethod);
    fixture.detectChanges();
    component.setCash(20000);

    const out = submitted();
    expect(out.amount).toBe(17900);
    expect(out.amountReceived).toBe(20000);
    expect(out.change).toBe(2100);
  });

  it('el recibido escrito por el cajero se respeta: el vuelto sale de él', async () => {
    await open({ context: 'table' });
    component.addLeg(multiCardMethod);
    fixture.detectChanges();
    type('Efectivo recibido del tramo', 20000);
    type('Monto del tramo 1', 10000);
    type('Monto del tramo 2', 7900);
    component.setLegReference(1, 'A1');

    const out = submitted();
    expect(out.amount).toBe(17900);
    expect(out.amountReceived).toBe(20000);
    expect(out.change).toBe(10000);
  });

  it('un monto mal digitado y corregido no cambia el recibido que escribió el cajero', async () => {
    await open({ context: 'table' });
    component.addLeg(multiCardMethod);
    fixture.detectChanges();
    type('Efectivo recibido del tramo', 20000);
    type('Monto del tramo 1', 100000);
    expect(component.canSubmit()).toBe(false);
    type('Monto del tramo 1', 10000);
    expect(component.legs()[0].amountReceived).toBe(20000);
  });

  it('cambiar el medio del tramo vuelve a seguir al monto', async () => {
    await open({ context: 'table' });
    type('Efectivo recibido del tramo', 50000);
    component.setLegMethod(0, multiCardMethod);
    expect(component.legs()[0].amountReceived).toBeUndefined();
    component.setLegMethod(0, multiCashMethod);
    fixture.detectChanges();
    type('Monto del tramo 1', 8000);
    expect(component.legs()[0].amountReceived).toBe(8000);
  });
});

describe('PaymentModalComponent — arbitraje NG8002 allowMultiTender (Paso 5c)', () => {
  let fixture: ComponentFixture<PaymentModalComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentModalComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentModalComponent);
  });

  afterEach(() => fixture.destroy());

  it('compila el binding [allowMultiTender] del modal y lo propaga al collector', () => {
    fixture.componentRef.setInput('amount', 100000);
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod]);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    const collectorEl = fixture.debugElement.query(By.directive(PaymentCollectorComponent));
    expect(collectorEl).toBeTruthy();
    const collector = collectorEl.componentInstance as PaymentCollectorComponent;
    expect(collector.config().allowMultiTender).toBe(true);
  });
});

describe('PaymentCollectorComponent — restaurant tip amount', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 105000); // products net + shipping
    fixture.componentRef.setInput('tipBase', 119000); // products gross, before discount
    fixture.componentRef.setInput('allowTip', true);
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  it('resolves percentage against gross products and charges the resolved money amount', () => {
    component.tipType.set('percentage');
    component.tipControl.setValue(10);
    fixture.detectChanges();

    expect(component.tipAmount()).toBe(11900);
    expect(component.effectiveTotal()).toBe(116900);
    expect(component.quickAmounts()[0]).toBe(116900);
  });

  it('does not add a hidden tip to a credit plan', () => {
    component.mode.set('credito');
    component.tipControl.setValue(5000);
    fixture.detectChanges();

    expect(component.effectiveTotal()).toBe(105000);
    expect(fixture.debugElement.query(By.css('.pc-tip-mode'))).toBeNull();
  });

  it('blocks percentages above 100 and invalid fixed amounts with an explicit message', () => {
    component.selectMethod(multiCashMethod, { advance: false });
    component.cashReceivedControl.setValue(200000);
    component.tipType.set('percentage');
    component.tipControl.setValue(101);
    expect(component.tipValidationError()).toContain('entre 0 y 100');
    expect(component.canSubmit()).toBeFalse();
    expect(component.tipAmount()).toBe(0);

    component.tipType.set('fixed');
    component.tipControl.setValue(-10);
    expect(component.tipValidationError()).toContain('mayor o igual a cero');
    expect(component.canSubmit()).toBeFalse();
    component.tipControl.setValue(Number.POSITIVE_INFINITY);
    expect(component.tipValidationError()).toContain('propina válida');
    expect(component.canSubmit()).toBeFalse();
  });

  it('makes multi-tender legs balance against total including resolved percentage tip', () => {
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod]);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    component.tipType.set('percentage');
    // La propina cambia tras repartir: syncLegsToTip absorbe el delta en el
    // último tramo, así que los tramos siguen cuadrando contra el total con propina.
    component.tipControl.setValue(10);
    expect(component.tipAmount()).toBe(11900);
    expect(component.remaining()).toBe(0);
    expect(component.isMultiValid()).toBeTrue();
    component.setLegAmount(0, 116900);
    expect(component.remaining()).toBe(0);
    expect(component.isMultiValid()).toBeTrue();
  });

  it('QUI-1362: la propina nueva reemplaza la del cobro anulado; sin propina nueva el total no cambia', () => {
    fixture.componentRef.setInput('amount', 110000); // incluye 10.000 del cobro anulado
    fixture.componentRef.setInput('replaceableTip', 10000);
    fixture.detectChanges();
    expect(component.effectiveTotal()).toBe(110000);
    component.tipControl.setValue(4000);
    expect(component.effectiveTotal()).toBe(104000);
    component.tipControl.setValue(0);
    expect(component.effectiveTotal()).toBe(110000);
  });

  it('QUI-1362: sin propina nueva se ve la del cobro anulado, se puede quitar y viaja como quitada', () => {
    fixture.componentRef.setInput('amount', 110000);
    fixture.componentRef.setInput('replaceableTip', 10000);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod]);
    fixture.detectChanges();
    const notice = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="prior-tip"]');
    expect(notice()?.textContent).toContain('de propina que la cuenta ya traía');

    component.setMultiEnabled(true);
    notice()!.querySelector('button')!.click();
    fixture.detectChanges();
    expect(component.effectiveTotal()).toBe(100000);
    expect(component.remaining()).toBe(0);
    const submit = () => (component as unknown as { buildSubmit: () => PaymentSubmit }).buildSubmit();
    expect(submit().removesPriorTip).toBeTrue();
    expect(submit().tip).toBeUndefined();

    // Una propina nueva manda sobre la quitada.
    component.tipControl.setValue(4000);
    fixture.detectChanges();
    expect(component.effectiveTotal()).toBe(104000);
    expect(component.remaining()).toBe(0);
    expect(notice()).toBeNull();
    expect(submit().removesPriorTip).toBeUndefined();

    component.tipControl.setValue(0);
    component.setPriorTipRemoved(false);
    expect(component.effectiveTotal()).toBe(110000);
    expect(component.remaining()).toBe(0);
    expect(submit().removesPriorTip).toBeUndefined();
  });

  it('QUI-1362: sin propina previa no aparece el aviso', () => {
    fixture.componentRef.setInput('amount', 110000);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="prior-tip"]')).toBeNull();
  });

  it('QUI-1362: con varios métodos los tramos siguen el total sin la propina anulada', () => {
    fixture.componentRef.setInput('amount', 110000);
    fixture.componentRef.setInput('replaceableTip', 10000);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod]);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    for (const [tip, total] of [[4000, 104000], [15000, 115000], [0, 110000]]) {
      component.tipControl.setValue(tip);
      expect(component.effectiveTotal()).toBe(total);
      expect(component.remaining()).toBe(0);
    }
  });
});

describe('PaymentCollectorComponent — collapsed optional tip section', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
    fixture.componentRef.setInput('allowTip', true);
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  function renderTipLayout(layout: 'flat' | 'stepped'): void {
    fixture.componentRef.setInput('layout', layout);
    fixture.detectChanges();
    if (layout === 'stepped') {
      // La propina vive en el paso Método (antes de repartir el total).
      component.goToSubStep(component.modoOffset());
      fixture.detectChanges();
    }
  }

  for (const layout of ['flat', 'stepped'] as const) {
    it(`starts collapsed, preserves the tip submission, and resets closed in ${layout} layout`, () => {
      renderTipLayout(layout);

      let toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '.pc-tip-toggle',
      );
      expect(toggle).toBeTruthy();
      expect(toggle?.textContent).toContain('Agregar propina');
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(toggle?.classList.contains('pc-tip-toggle--collapsed')).toBeTrue();
      expect(toggle?.querySelector('.pc-tip-add-icon')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeNull();
      expect(fixture.nativeElement.querySelector('[aria-label="Mesero que recibe la propina"]'))
        .toBeNull();

      toggle?.click();
      fixture.detectChanges();
      toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '.pc-tip-toggle',
      );
      expect(toggle?.textContent).toContain('Propina (opcional)');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(toggle?.classList.contains('pc-tip-toggle--collapsed')).toBeFalse();
      expect(toggle?.querySelector('.pc-tip-add-icon')).toBeNull();
      expect(toggle?.querySelector('.section-indicator')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeTruthy();
      expect(fixture.nativeElement.querySelector('[aria-label="Mesero que recibe la propina"]'))
        .toBeTruthy();

      component.tipControl.setValue(5000);
      component.selectMethod(multiCashMethod, { advance: false });
      fixture.detectChanges();
      expect(component.effectiveTotal()).toBe(105000);

      const submitted = jasmine.createSpy('submitted');
      component.submit.subscribe(submitted);
      component.triggerSubmit();
      expect(submitted).toHaveBeenCalledWith(jasmine.objectContaining({
        tip: 5000,
        tipType: 'fixed',
        tipValue: 5000,
      }));

      toggle?.click();
      fixture.detectChanges();
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(toggle?.classList.contains('pc-tip-toggle--collapsed')).toBeTrue();
      expect(toggle?.querySelector('.pc-tip-add-icon')).toBeTruthy();
      expect(toggle?.textContent).toContain('Propina');
      expect(toggle?.textContent).toContain('5.000');
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeNull();

      fixture.componentRef.setInput('paymentResetKey', 1);
      fixture.detectChanges();
      renderTipLayout(layout);
      toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '.pc-tip-toggle',
      );
      expect(component.tipExpanded()).toBeFalse();
      expect(component.tipControl.value).toBe(0);
      expect(toggle?.textContent).toContain('Agregar propina');
    });

    it(`does not render the tip section when allowTip is false in ${layout} layout`, () => {
      renderTipLayout(layout);
      fixture.componentRef.setInput('allowTip', false);
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('.pc-tip-toggle')).toBeNull();
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeNull();
      expect(fixture.nativeElement.querySelector('[aria-label="Mesero que recibe la propina"]'))
        .toBeNull();
    });

    it(`expands the tip section when validation feedback targets it in ${layout} layout`, () => {
      renderTipLayout(layout);
      const toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '.pc-tip-toggle',
      );
      expect(toggle).toBeTruthy();
      toggle?.click();
      fixture.detectChanges();
      component.tipType.set('percentage');
      component.tipControl.setValue(101);
      fixture.detectChanges();
      toggle?.click();
      fixture.detectChanges();

      expect(component.tipExpanded()).toBeFalse();
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeNull();
      component.flashValidation();
      fixture.detectChanges();

      expect(component.flashSection()).toBe('tip');
      expect(component.tipExpanded()).toBeTrue();
      expect(fixture.nativeElement.querySelector('[aria-label="Monto o porcentaje de propina"]'))
        .toBeTruthy();
      expect(fixture.nativeElement.textContent).toContain('El porcentaje de propina debe estar entre 0 y 100.');
    });
  }
});

// QUI-1159 — el abono de una venta a crédito por transferencia pide la cuenta
// de destino; sin cuentas avisa y no deja confirmar. Efectivo y tarjeta igual.
describe('PaymentCollectorComponent — QUI-1159 abono inicial a crédito', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const twoAccountTransfer: PaymentMethod = {
    ...multiTransferMethod,
    original: {
      custom_config: {
        accounts: [
          { bank_account_id: 7, bank_name: 'Bancolombia', account_number: '123456' },
          { bank_account_id: 8, bank_name: 'Davivienda', account_number: '987654' },
          // Entrada legado sin FK (la que dejó la migración de QUI-728).
          { bank_name: 'Legado', account_number: '000', legacy: true },
        ],
      },
    },
  };
  const legacyOnlyTransfer: PaymentMethod = {
    ...multiTransferMethod,
    id: '6',
    original: {
      custom_config: {
        accounts: [{ bank_name: 'Banco Legado', account_number: '555', legacy: true }],
      },
    },
  };
  const noAccountTransfer: PaymentMethod = {
    ...multiTransferMethod,
    id: '5',
    original: { custom_config: { accounts: [] } },
  };

  const credit = () =>
    fixture.debugElement.query(By.directive(PaymentCreditFieldsComponent))
      .componentInstance as PaymentCreditFieldsComponent;

  const openFreeCredit = (methods: PaymentMethod[]) => {
    fixture.componentRef.setInput('paymentMethods', methods);
    fixture.componentRef.setInput('context', 'pos');
    fixture.componentRef.setInput('allowCredit', true);
    fixture.componentRef.setInput('customer', { id: 7, name: 'Ana' });
    fixture.detectChanges();
    expect(component.switchToFreeCredit()).toBeTrue();
    fixture.detectChanges();
  };

  const abono = (amount: number, method: PaymentMethod) => {
    credit().initialPaymentControl.setValue(amount);
    fixture.detectChanges();
    credit().selectInitialMethod(method);
    fixture.detectChanges();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
  });

  it('ofrece medios directos para el abono (sin Wallet) y las mismas cuentas que el cobro normal', () => {
    openFreeCredit([multiCashMethod, multiCardMethod, twoAccountTransfer, multiWalletMethod]);

    expect(credit().paymentMethods().map((m) => m.id)).toEqual(['1', '2', '3']);
    expect(component.creditBankAccountsByMethod()['3'].map((a) => a.key))
      .toEqual(['id:7', 'id:8', 'legacy:2']);
    expect(component.creditBankAccountsByMethod()['3'].map((a) => a.id)).toEqual([7, 8, null]);
  });

  it('transferencia con varias cuentas: llega elegida la primera y se puede cambiar', () => {
    openFreeCredit([multiCashMethod, twoAccountTransfer]);

    abono(40000, twoAccountTransfer);

    const host = fixture.nativeElement as HTMLElement;
    const select = host.querySelector<HTMLSelectElement>('#credit-initial-bank-account');
    expect(select).toBeTruthy();
    expect(host.textContent).toContain('La cuenta a la que el cliente transfirió el abono');
    expect(select!.value).toBe('id:7');
    expect(component.creditTerms()?.initialPaymentBankAccountId).toBe(7);
    expect(component.canSubmit()).toBeTrue();

    select!.value = 'id:8';
    select!.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(component.creditTerms()).toEqual(jasmine.objectContaining({
      type: 'free',
      initialPayment: 40000,
      initialPaymentMethodId: 3,
      initialPaymentBankAccountId: 8,
    }));
    expect(component.canSubmit()).toBeTrue();
  });

  it('POS: el abono por transferencia admite una referencia opcional que viaja en los términos', () => {
    openFreeCredit([multiCashMethod, multiTransferMethod]);
    abono(40000, multiTransferMethod);

    const input = (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLInputElement>('#credit-initial-reference');
    expect(input).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('Referencia (opcional)');
    // Optional: the plan is already usable without it.
    expect(component.canSubmit()).toBeTrue();
    expect(component.creditTerms()?.initialPaymentReference).toBeUndefined();

    input!.value = '  TRX-12345 ';
    input!.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(component.creditTerms()?.initialPaymentReference).toBe('TRX-12345');
    expect(component.canSubmit()).toBeTrue();
  });

  it('POS: el abono en efectivo no pide referencia y no la envía', () => {
    openFreeCredit([multiCashMethod, multiTransferMethod]);
    abono(40000, multiCashMethod);

    expect((fixture.nativeElement as HTMLElement).querySelector('#credit-initial-reference')).toBeNull();
    expect(component.creditTerms()?.initialPaymentReference).toBeUndefined();
  });

  it('transferencia con una sola cuenta: queda preseleccionada', () => {
    openFreeCredit([multiCashMethod, multiTransferMethod]);

    abono(40000, multiTransferMethod);

    expect(component.creditTerms()?.initialPaymentBankAccountId).toBe(7);
    expect(component.canSubmit()).toBeTrue();
  });

  // Revisión P1-2: la tienda migrada solo con cuentas legado no queda bloqueada.
  it('transferencia con cuenta legado: la deja elegir, avisa que queda sin asignar y confirma sin id', () => {
    openFreeCredit([multiCashMethod, legacyOnlyTransfer]);

    abono(40000, legacyOnlyTransfer);

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#credit-initial-bank-account')).toBeTruthy();
    expect(host.textContent).not.toContain('No hay cuentas bancarias configuradas');
    expect(host.textContent).toContain('Esta cuenta no está vinculada a una cuenta bancaria.');
    expect(component.creditTerms()).toEqual(jasmine.objectContaining({
      type: 'free', initialPayment: 40000, initialPaymentMethodId: 6,
    }));
    expect(component.creditTerms()?.initialPaymentBankAccountId).toBeUndefined();
    expect(component.canSubmit()).toBeTrue();
  });

  it('transferencia con cuentas vinculadas y legado: elegir la legado viaja sin id', () => {
    openFreeCredit([multiCashMethod, twoAccountTransfer]);

    abono(40000, twoAccountTransfer);
    const select = (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLSelectElement>('#credit-initial-bank-account')!;
    select.value = 'legacy:2';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(component.creditTerms()).not.toBeNull();
    expect(component.creditTerms()?.initialPaymentBankAccountId).toBeUndefined();
    expect(component.canSubmit()).toBeTrue();
  });

  // Revisión P3: la pantalla exige el medio del abono antes de confirmar.
  it('abono sin medio de pago: lo pide y no deja confirmar', () => {
    openFreeCredit([multiCashMethod, multiCardMethod]);

    credit().initialPaymentControl.setValue(40000);
    fixture.detectChanges();

    expect(component.creditTerms()).toBeNull();
    expect(component.canSubmit()).toBeFalse();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'Elige el medio de pago del abono.',
    );

    credit().selectInitialMethod(multiCardMethod);
    fixture.detectChanges();

    expect(component.creditTerms()?.initialPaymentMethodId).toBe(2);
    expect(component.canSubmit()).toBeTrue();
  });

  it('sin abono no pide medio de pago (sin regresión)', () => {
    openFreeCredit([multiCashMethod]);

    expect(component.creditTerms()).toEqual(jasmine.objectContaining({
      type: 'free', initialPayment: 0,
    }));
    expect(component.canSubmit()).toBeTrue();
  });

  it('transferencia sin cuentas: aviso con enlace a configurarlas y no deja confirmar', () => {
    openFreeCredit([multiCashMethod, noAccountTransfer]);

    abono(40000, noAccountTransfer);

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#credit-initial-bank-account')).toBeNull();
    expect(host.textContent).toContain(
      'No hay cuentas bancarias configuradas para recibir transferencias.',
    );
    const link = host.querySelector<HTMLAnchorElement>('.credit-account-link');
    expect(link?.getAttribute('href')).toBe('/admin/settings/payments');
    expect(component.creditTerms()).toBeNull();
    expect(component.canSubmit()).toBeFalse();
  });

  it('efectivo como abono: no pide cuenta y el plan queda listo (sin regresión)', () => {
    openFreeCredit([multiCashMethod, twoAccountTransfer]);

    abono(40000, multiCashMethod);

    expect((fixture.nativeElement as HTMLElement)
      .querySelector('#credit-initial-bank-account')).toBeNull();
    expect(component.creditTerms()).toEqual(jasmine.objectContaining({
      type: 'free', initialPayment: 40000, initialPaymentMethodId: 1,
    }));
    expect(component.creditTerms()?.initialPaymentBankAccountId).toBeUndefined();
    expect(component.canSubmit()).toBeTrue();
  });

  it('un abono igual al total cierra el plan y lo explica', () => {
    openFreeCredit([multiCashMethod]);

    abono(100000, multiCashMethod);

    expect(component.creditTerms()).toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'El pago inicial debe ser menor que el total de la venta.',
    );
  });
});

describe('PaymentCollectorComponent — QUI-1160 venta sin nada que cobrar', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const emitted = (): PaymentSubmit | undefined => {
    let payload: PaymentSubmit | undefined;
    const sub = component.submit.subscribe((p) => (payload = p));
    component.triggerSubmit();
    sub.unsubscribe();
    return payload;
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('context', 'pos');
    fixture.componentRef.setInput('layout', 'stepped');
    fixture.componentRef.setInput('allowCredit', true);
    fixture.componentRef.setInput('requireCustomer', false);
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod]);
    fixture.componentRef.setInput('amount', 0);
  });

  it('total $0 permitido: un solo paso «Sin costo» y finaliza sin método de pago', () => {
    fixture.componentRef.setInput('allowNoCharge', true);
    fixture.detectChanges();

    expect(component.noChargeActive()).toBeTrue();
    expect(component.subSteps()).toEqual([{ label: 'Sin costo' }]);
    expect(component.montoIndex()).toBe(0);
    expect(component.canConfirmAmount()).toBeTrue();
    expect(component.canSubmit()).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('No hay nada que cobrar');
    expect(emitted()).toEqual(
      jasmine.objectContaining({
        noCharge: true,
        storePaymentMethodId: null,
        amount: 0,
        mode: 'contado',
      }),
    );
  });

  it('el cliente obligatorio se sigue exigiendo al finalizar, no al confirmar', () => {
    fixture.componentRef.setInput('allowNoCharge', true);
    fixture.componentRef.setInput('requireCustomer', true);
    fixture.detectChanges();

    expect(component.canConfirmAmount()).toBeTrue();
    expect(component.canSubmit()).toBeFalse();
  });

  it('un reinicio a crédito vuelve a contado en el paso «Sin costo»', () => {
    fixture.componentRef.setInput('allowNoCharge', true);
    fixture.componentRef.setInput('initialMode', 'credito');
    fixture.detectChanges();

    expect(component.mode()).toBe('contado');
    expect(component.subStep()).toBe(0);
  });

  it('sin permiso del padre, el total $0 sigue pidiendo método (sin regresión)', () => {
    fixture.detectChanges();

    expect(component.noChargeActive()).toBeFalse();
    expect(component.subSteps().map((s) => s.label)).toEqual(['Forma de pago', 'Método', 'Monto']);
    expect(component.canSubmit()).toBeFalse();
  });

  it('con valor a cobrar no hay paso «Sin costo» aunque el padre lo permita', () => {
    fixture.componentRef.setInput('allowNoCharge', true);
    fixture.componentRef.setInput('amount', 1000);
    fixture.detectChanges();

    expect(component.noChargeActive()).toBeFalse();
    expect(component.canSubmit()).toBeFalse();
  });
});

describe('PaymentCollectorComponent — POS flat variant (S7/S10 cobro unificado)', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const posCard: PaymentMethod = { ...multiCardMethod, requiresReference: true };

  const mount = (extra: Record<string, unknown> = {}) => {
    fixture.componentRef.setInput('context', 'pos');
    fixture.componentRef.setInput('layout', 'flat');
    fixture.componentRef.setInput('variant', 'pos-flat');
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('paymentMethods', [
      multiCashMethod,
      posCard,
      multiTransferMethod,
      multiWalletMethod,
    ]);
    for (const [k, v] of Object.entries(extra)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
  });

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('S10: header has «Contado | Crédito» and «Pago único | Multimétodo» segmented controls', () => {
    mount({ allowCredit: true });
    const labels = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.pf-seg-btn'),
    ).map((b) => b.textContent?.trim());
    expect(labels).toEqual(['Contado', 'Crédito', 'Pago único', 'Multimétodo']);
    expect(text()).not.toContain('Varios métodos');
  });

  it('S10: both segmented controls share one nowrap row container', () => {
    mount({ allowCredit: true });
    const modes = (fixture.nativeElement as HTMLElement).querySelector('.pf-modes');
    expect(modes?.querySelectorAll('.pf-seg').length).toBe(2);
  });

  it('S10: every enabled method is its own button in one row, with no «Más» menu', () => {
    mount();
    const buttons = (fixture.nativeElement as HTMLElement).querySelectorAll('.pf-mets .pf-met');
    expect(buttons.length).toBe(component.allCards().length);
    expect(buttons.length).toBe(4);
    expect(text()).not.toMatch(/\bMás\b/);
  });

  // Rafael: «Transferencia Bancaria» se salía del botón. Ningún nombre, por
  // largo que sea, desborda su botón; el nombre completo queda en el title.
  for (const width of [360, 520, 760, 1100]) {
    it(`a ${width}px ningún botón de método desborda con nombres largos`, () => {
      const longName = 'Transferencia Bancaria Interbancaria Internacionalizada de Prueba';
      const host = fixture.nativeElement as HTMLElement;
      host.style.display = 'block';
      host.style.width = `${width}px`;
      mount({
        paymentMethods: [
          multiCashMethod,
          posCard,
          { ...multiTransferMethod, name: 'Transferencia Bancaria' },
          { ...multiTransferMethod, id: '77', name: longName },
          multiWalletMethod,
        ],
      });

      const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.pf-mets .pf-met'));
      expect(buttons.length).toBe(5);
      for (const b of buttons) {
        expect(b.scrollWidth).withContext(b.title).toBeLessThanOrEqual(b.clientWidth);
        for (const label of Array.from(b.querySelectorAll<HTMLElement>('.pf-met-long, .pf-met-short'))) {
          if (label.offsetParent === null) continue;
          expect(label.getBoundingClientRect().right)
            .withContext(`${b.title} · ${label.className}`)
            .toBeLessThanOrEqual(b.getBoundingClientRect().right + 0.5);
        }
      }
      expect(buttons.some((b) => b.title === longName)).toBeTrue();
      if (width === 360) {
        // Botón angosto: usa el nombre corto en vez de cortar el largo.
        const transfer = buttons.find((b) => b.title === 'Transferencia Bancaria')!;
        const visible = Array.from(transfer.querySelectorAll<HTMLElement>('.pf-met-long, .pf-met-short'))
          .filter((l) => l.offsetParent !== null);
        expect(visible.map((l) => l.textContent?.trim())).toEqual(['Transf.']);
      }
    });
  }

  it('S10: no quick-amount buttons in POS flat; non-POS flat keeps them', () => {
    mount();
    component.selectMethod(multiCashMethod, { advance: false });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.quick-btn')).toBeNull();
    expect(text()).not.toContain('Exacto');
    expect(text()).toContain('Cambio a entregar');

    // Regression: the classic flat layout in another context still shows them.
    const other = TestBed.createComponent(PaymentCollectorComponent);
    other.componentRef.setInput('amount', 100000);
    other.componentRef.setInput('context', 'order');
    other.componentRef.setInput('paymentMethods', [multiCashMethod]);
    other.detectChanges();
    other.componentInstance.selectMethod(multiCashMethod);
    other.detectChanges();
    expect((other.nativeElement as HTMLElement).querySelector('.quick-btn')).not.toBeNull();
  });

  it('S10: the single amount input is labelled «Recibido» for cash and «Monto» otherwise', () => {
    mount();
    component.selectMethod(multiCashMethod, { advance: false });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.pf-label')?.textContent).toContain('Recibido');
    component.selectMethod(posCard, { advance: false });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.pf-label')?.textContent).toContain('Monto');
  });

  it('S10: the amount is prefilled with the total', () => {
    mount();
    component.selectMethod(posCard, { advance: false });
    expect(component.cashReceivedControl.value).toBe(100000);
    expect(component.canSubmit()).toBeTrue();
  });

  it('S10: the payment reference is optional in POS (card never blocks on it)', () => {
    mount();
    component.selectMethod(posCard, { advance: false });
    expect(component.needsReference()).toBeTrue();
    expect(component.canSubmit()).toBeTrue();
  });

  it('outside POS the reference is optional too', () => {
    fixture.componentRef.setInput('context', 'order');
    fixture.componentRef.setInput('paymentMethods', [posCard]);
    fixture.detectChanges();
    component.selectMethod(posCard);
    expect(component.canSubmit()).toBeTrue();
  });

  it('S10/L12: a transfer comes with its account; without one the hint names it', () => {
    mount();
    component.selectMethod(multiTransferMethod, { advance: false });
    expect(component.selectedBankAccountKey()).toBe(component.bankAccounts()[0].key);
    expect(component.canSubmit()).toBeTrue();
    component.selectedBankAccountKey.set(null);
    expect(component.canSubmit()).toBeFalse();
    expect(component.bankAccountHint()).toBe('Elige la cuenta de destino de la transferencia');
    const acc = component.bankAccounts()[0];
    component.selectedBankAccountKey.set(acc.key);
    component.selectedBankAccountId.set(acc.id);
    expect(component.canSubmit()).toBeTrue();
    expect(component.bankAccountHint()).toBeNull();
  });

  it('S10/L12: every transfer leg in multi comes with its account and still needs one', () => {
    mount();
    component.setMultiEnabled(true);
    component.setLegAmount(0, 50000);
    component.toggleLegMethod(multiTransferMethod);
    fixture.detectChanges();
    expect(component.legs().length).toBe(2);
    expect(component.remaining()).toBe(0);
    expect(component.canSubmit()).toBeTrue();
    component.setLegBankAccount(1, null);
    expect(component.canSubmit()).toBeFalse();
    expect(component.bankAccountHint()).toBe('Elige la cuenta de destino de la transferencia');
    component.setLegBankAccount(1, component.legBankAccounts(1)[0].key);
    expect(component.canSubmit()).toBeTrue();
  });

  it('S10: in multi, tapping a method adds its leg prefilled with the remaining and tapping again removes it', () => {
    mount();
    component.setMultiEnabled(true);
    component.setLegAmount(0, 30000);
    component.toggleLegMethod(posCard);
    expect(component.legs().length).toBe(2);
    expect(component.legs()[1].amount).toBe(70000);
    component.toggleLegMethod(posCard);
    expect(component.legs().length).toBe(1);
  });

  it('S10: multi caps at 5 legs', () => {
    const extra = (id: string, type: PaymentMethodType): PaymentMethod => ({
      ...multiCardMethod, id, type, name: 'M' + id,
    });
    mount({
      paymentMethods: [
        multiCashMethod,
        posCard,
        multiTransferMethod,
        extra('7', PaymentMethodType.VOUCHER),
        extra('8', PaymentMethodType.PAYPAL),
        extra('9', PaymentMethodType.PAYPAL),
      ],
    });
    component.setMultiEnabled(true);
    for (const m of component.allCards()) component.toggleLegMethod(m);
    expect(component.legs().length).toBe(5);
  });

  it('S7: without allowPartial a payment below the total stays blocked', () => {
    mount();
    component.selectMethod(multiCashMethod, { advance: false });
    component.cashReceivedControl.setValue(40000);
    expect(component.isPartialPayment()).toBeFalse();
    expect(component.canSubmit()).toBeFalse();
  });

  it('S7: with allowPartial, cash below the total is an abono (single leg, partial=true)', () => {
    mount({ allowPartial: true });
    component.selectMethod(multiCashMethod, { advance: false });
    component.cashReceivedControl.setValue(40000);
    fixture.detectChanges();
    expect(component.isPartialPayment()).toBeTrue();
    expect(component.canSubmit()).toBeTrue();
    let emitted: PaymentSubmit | null = null;
    component.submit.subscribe((s) => (emitted = s));
    component.triggerSubmit();
    expect(emitted).not.toBeNull();
    const s = emitted as unknown as PaymentSubmit;
    expect(s.partial).toBeTrue();
    expect(s.paidAmount).toBe(40000);
    expect(s.legs?.length).toBe(1);
    expect(s.legs?.[0].amount).toBe(40000);
  });

  it('S7: a non-cash method may be partial but never above the total', () => {
    mount({ allowPartial: true });
    component.selectMethod(posCard, { advance: false });
    component.cashReceivedControl.setValue(25000);
    expect(component.isPartialPayment()).toBeTrue();
    expect(component.canSubmit()).toBeTrue();
    component.cashReceivedControl.setValue(120000);
    expect(component.nonCashOverTotal()).toBeTrue();
    expect(component.canSubmit()).toBeFalse();
  });

  it('S7: zero paid is never an abono', () => {
    mount({ allowPartial: true });
    component.selectMethod(multiCashMethod, { advance: false });
    component.cashReceivedControl.setValue(0);
    expect(component.isPartialPayment()).toBeFalse();
    expect(component.canSubmit()).toBeFalse();
  });

  it('S7: multimétodo below the total is an abono; wallet legs are not partial-capable', () => {
    mount({ allowPartial: true, customer: { id: 5 }, walletInfo: { balance: 90000 } });
    component.setMultiEnabled(true);
    component.setLegAmount(0, 30000);
    component.toggleLegMethod(posCard);
    component.setLegAmount(1, 20000);
    expect(component.isPartialPayment()).toBeTrue();
    expect(component.paidAmount()).toBe(50000);
    expect(component.canSubmit()).toBeTrue();
    component.setLegMethod(1, multiWalletMethod);
    expect(component.canSubmit()).toBeFalse();
  });

  it('S7: credit mode is never an abono', () => {
    mount({ allowPartial: true, allowCredit: true, customer: { id: 3 } });
    component.setMode('credito');
    expect(component.partialAllowed()).toBeFalse();
    expect(component.isPartialPayment()).toBeFalse();
  });

  it('regression: exact-total contado still emits no partial flag', () => {
    mount({ allowPartial: true });
    component.selectMethod(multiCashMethod, { advance: false });
    let emitted: PaymentSubmit | null = null;
    component.submit.subscribe((s) => (emitted = s));
    component.triggerSubmit();
    const s = emitted as unknown as PaymentSubmit;
    expect(s.partial).toBeUndefined();
    expect(s.amount).toBe(100000);
    expect(s.legs).toBeUndefined();
  });

  describe('Propina en un chip compacto (Rafael 15:41)', () => {
    const suggestedPolicy = { manualEnabled: true, suggested: { type: 'percentage' as const, value: 10 } };
    const host = () => fixture.nativeElement as HTMLElement;
    const chip = () => host().querySelector<HTMLElement>('[data-testid="pos-tip-chip"]');
    const check = () => chip()!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const editBtn = () => chip()!.querySelector<HTMLButtonElement>('.pf-tip-chip-btn');
    const removeBtn = () => chip()!.querySelector<HTMLButtonElement>('[aria-label="Quitar propina"]');
    const tipInput = () => host().querySelector<HTMLInputElement>('[aria-label="Monto o porcentaje de propina"]');
    const capture = () => {
      let emitted: PaymentSubmit | null = null;
      component.submit.subscribe((v) => (emitted = v));
      return () => emitted as unknown as PaymentSubmit;
    };
    const mountWide = (extra: Record<string, unknown>) => {
      host().style.display = 'block';
      host().style.width = '900px';
      mount(extra);
    };

    it('el encabezado del pago ya no tiene el botón «Propina»', () => {
      mountWide({ tipPolicy: suggestedPolicy, tipBase: 100000 });
      const head = host().querySelector('.pf-head')!;
      expect(head.querySelector('.pf-tip')).toBeNull();
      expect(head.textContent).not.toContain('Propina');
    });

    it('con sugerida es un solo chip de 40 a 60 px: casilla con % y monto, «Otro monto»', () => {
      mountWide({ tipPolicy: suggestedPolicy, tipBase: 100000 });

      expect(host().querySelectorAll('[data-testid="pos-tip-chip"]').length).toBe(1);
      expect(chip()!.matches('section.pc-card.pc-tip-card')).toBeTrue();
      expect(chip()!.textContent).toContain('Incluir propina');
      expect(chip()!.textContent).toContain('10 %');
      expect(check()!.checked).toBeFalse();
      expect(editBtn()!.textContent).toContain('Otro monto');
      expect(removeBtn()).toBeNull();
      const h = chip()!.getBoundingClientRect().height;
      expect(h).toBeGreaterThanOrEqual(40);
      expect(h).toBeLessThanOrEqual(60);
    });

    it('incluida directo: la casilla suma la sugerida al total y al cobro, sin abrir el editor', () => {
      mountWide({ tipPolicy: suggestedPolicy, tipBase: 100000 });
      component.selectMethod(multiCashMethod, { advance: false });
      check()!.click();
      fixture.detectChanges();

      expect(component.tipAmount()).toBe(10000);
      expect(component.effectiveTotal()).toBe(110000);
      expect(tipInput()).toBeNull();
      expect(removeBtn()).not.toBeNull();
      const h = chip()!.getBoundingClientRect().height;
      expect(h).toBeLessThanOrEqual(60);

      const emitted = capture();
      component.cashReceivedControl.setValue(110000);
      component.triggerSubmit();
      expect(emitted().tip).toBe(10000);
      expect(emitted().tipFromSuggested).toBeTrue();
    });

    it('otro monto: se edita en línea, Enter lo confirma y cierra; desmarca la sugerida', () => {
      mountWide({ tipPolicy: suggestedPolicy, tipBase: 100000 });
      component.selectMethod(multiCashMethod, { advance: false });
      check()!.click();
      fixture.detectChanges();

      editBtn()!.click();
      fixture.detectChanges();
      expect(tipInput()).not.toBeNull();
      component.setTipType('fixed');
      component.tipControl.setValue(7000);
      fixture.detectChanges();
      tipInput()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      fixture.detectChanges();

      expect(tipInput()).toBeNull();
      expect(check()!.checked).toBeFalse();
      expect(editBtn()!.textContent).toContain('Otro monto · ');
      expect(editBtn()!.classList).toContain('is-on');
      expect(component.effectiveTotal()).toBe(107000);
      expect(chip()!.getBoundingClientRect().height).toBeLessThanOrEqual(60);

      const emitted = capture();
      component.cashReceivedControl.setValue(107000);
      component.triggerSubmit();
      expect(emitted().tip).toBe(7000);
      expect(emitted().tipFromSuggested).toBeUndefined();
    });

    it('quitar: la propina vuelve a cero y el cobro sale sin propina', () => {
      mountWide({ tipPolicy: suggestedPolicy, tipBase: 100000 });
      component.selectMethod(multiCashMethod, { advance: false });
      check()!.click();
      fixture.detectChanges();
      expect(component.effectiveTotal()).toBe(110000);

      removeBtn()!.click();
      fixture.detectChanges();

      expect(component.tipAmount()).toBe(0);
      expect(component.effectiveTotal()).toBe(100000);
      expect(check()!.checked).toBeFalse();
      expect(removeBtn()).toBeNull();
      const emitted = capture();
      component.cashReceivedControl.setValue(100000);
      component.triggerSubmit();
      expect(emitted().tip).toBeUndefined();
      expect(emitted().amount).toBe(100000);
    });

    it('sin sugerida: «Agregar propina» abre el editor y el % se calcula sobre la base', () => {
      mountWide({ tipPolicy: { manualEnabled: true, suggested: null }, tipBase: 100000 });

      expect(chip()).not.toBeNull();
      expect(check()).toBeNull();
      expect(editBtn()!.textContent).toContain('Agregar propina');
      editBtn()!.click();
      fixture.detectChanges();
      host().querySelectorAll<HTMLButtonElement>('.pf-tip-edit .pc-tip-mode-btn')[1].click();
      component.tipControl.setValue(10);
      fixture.detectChanges();
      expect(component.tipAmount()).toBe(10000);

      host().querySelector<HTMLButtonElement>('.pf-tip-done')!.click();
      fixture.detectChanges();
      expect(tipInput()).toBeNull();
      expect(editBtn()!.textContent).toContain('Propina · ');
    });

    it('un porcentaje inválido no cierra el editor', () => {
      mountWide({ tipPolicy: { manualEnabled: true, suggested: null }, tipBase: 100000 });
      editBtn()!.click();
      fixture.detectChanges();
      component.setTipType('percentage');
      component.tipControl.setValue(150);
      fixture.detectChanges();

      expect(host().querySelector<HTMLButtonElement>('.pf-tip-done')!.disabled).toBeTrue();
      component.confirmTipEdit();
      fixture.detectChanges();
      expect(tipInput()).not.toBeNull();
      expect(host().textContent).toContain('El porcentaje de propina debe estar entre 0 y 100.');
    });

    it('fuera del POS (órdenes, mesas) la tarjeta de propina sigue igual', () => {
      mountWide({ variant: 'default', tipPolicy: suggestedPolicy, tipBase: 100000 });
      expect(chip()).toBeNull();
      const card = host().querySelector('section.pc-tip-card')!;
      expect(card.querySelector('.pc-tip-check-title')?.textContent).toContain('Pago incluye propina');
      expect(card.querySelector('.pc-tip-toggle')?.textContent).toContain('Otro monto');
    });

    it('solo sugerida (sin propina manual): casilla sin «Otro monto»', () => {
      mountWide({ tipPolicy: { manualEnabled: false, suggested: { type: 'fixed' as const, value: 5000 } }, tipBase: 100000 });
      expect(check()).not.toBeNull();
      expect(editBtn()).toBeNull();
      check()!.click();
      fixture.detectChanges();
      expect(component.tipAmount()).toBe(5000);
    });
  });

  describe('R6 · referencia opcional en Datáfono', () => {
    const datafono: PaymentMethod = {
      id: '9', type: PaymentMethodType.VOUCHER, name: 'Datáfono', icon: 'credit-card', enabled: true,
      requiresReference: false,
    };

    it('al elegir Datáfono pide «Referencia (opcional)» y cobra sin ella', () => {
      mount({ paymentMethods: [multiCashMethod, datafono] });
      component.selectMethod(datafono, { advance: false });
      fixture.detectChanges();

      const ref = (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLInputElement>('.pf-pay input[aria-label="Referencia (opcional)"]');
      expect(ref).not.toBeNull();
      expect(component.canSubmit()).toBeTrue();
      let emitted: PaymentSubmit | null = null;
      component.submit.subscribe((v) => (emitted = v));
      component.triggerSubmit();
      expect((emitted as unknown as PaymentSubmit).reference).toBeUndefined();
    });

    it('la referencia escrita viaja en el pago', () => {
      mount({ paymentMethods: [multiCashMethod, datafono] });
      component.selectMethod(datafono, { advance: false });
      component.referenceControl.setValue(' 123456 ');
      let emitted: PaymentSubmit | null = null;
      component.submit.subscribe((v) => (emitted = v));
      component.triggerSubmit();
      expect((emitted as unknown as PaymentSubmit).reference).toBe('123456');
    });

    it('fuera del POS la referencia de Datáfono tampoco es obligatoria y su rótulo lo dice', () => {
      fixture.componentRef.setInput('context', 'order');
      fixture.componentRef.setInput('paymentMethods', [datafono]);
      fixture.detectChanges();
      component.selectMethod(datafono, { advance: false });
      fixture.detectChanges();

      expect(component.needsReference()).toBeTrue();
      expect(component.referenceLabel()).toContain('(opcional)');
    });

    it('fuera del POS la referencia de tarjeta también se rotula opcional', () => {
      fixture.componentRef.setInput('context', 'order');
      fixture.componentRef.setInput('paymentMethods', [posCard]);
      fixture.detectChanges();
      component.selectMethod(posCard, { advance: false });
      fixture.detectChanges();

      expect(component.canSubmit()).toBeTrue();
      expect(component.referenceLabel()).toContain('(opcional)');
    });

    it('multipago: el tramo de Datáfono pide la referencia opcional y cobra sin ella', () => {
      fixture.componentRef.setInput('context', 'order');
      fixture.componentRef.setInput('amount', 100000);
      fixture.componentRef.setInput('allowMultiTender', true);
      fixture.componentRef.setInput('paymentMethods', [multiCashMethod, datafono]);
      fixture.detectChanges();
      component.setMultiEnabled(true);
      component.setLegAmount(0, 40000);
      component.addLeg();
      component.setLegMethod(1, datafono);
      component.setLegAmount(1, 60000);
      fixture.detectChanges();

      expect(component.legs().length).toBe(2);
      const leg = component.legs()[1];
      expect(leg.methodType).toBe(PaymentMethodType.VOUCHER);
      expect(component.legNeedsReference(leg)).toBeTrue();
      expect(component.legReferenceLabel(leg)).toContain('(opcional)');
      // The empty Datáfono reference never blocks its leg.
      expect(component['isLegValid'](leg)).toBeTrue();
    });
  });

  it('L14: the touch keypad is off by default in POS flat', () => {
    mount();
    component.selectMethod(multiCashMethod, { advance: false });
    fixture.detectChanges();
    // The step passes showKeypad=false unless the store enables it.
    fixture.componentRef.setInput('showKeypad', false);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.pf-keypad')).toBeNull();
    fixture.componentRef.setInput('showKeypad', true);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.pf-keypad')).not.toBeNull();
  });
});

describe('PaymentCreditFieldsComponent — número de cuotas (L-cuotas)', () => {
  let fixture: ComponentFixture<PaymentCreditFieldsComponent>;
  let component: PaymentCreditFieldsComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCreditFieldsComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCreditFieldsComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('financeBase', 120000);
    fixture.detectChanges();
  });

  const input = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('input[aria-label="Número de cuotas"]')!;

  it('is a numeric input where any number can be typed', () => {
    expect(input().type).toBe('number');
    expect(input().min).toBe('1');
    expect(input().max).toBe('60');
    component.onNumInstallments('18');
    fixture.detectChanges();
    expect(component.numInstallmentsError()).toBeNull();
    expect(component.terms()?.numInstallments).toBe(18);
  });

  it('shows an inline message instead of clamping above the backend cap (60)', () => {
    component.onNumInstallments('61');
    fixture.detectChanges();
    expect(component.numInstallments()).toBe(61);
    expect(component.terms()).toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('El máximo es 60 cuotas');
  });

  it('rejects 0 and decimals with a message, and keeps the schedule live for valid counts', () => {
    component.onNumInstallments('0');
    fixture.detectChanges();
    expect(component.numInstallmentsError()).toContain('mínimo 1');
    component.onNumInstallments('2.5');
    expect(component.numInstallmentsError()).not.toBeNull();
    component.onNumInstallments('4');
    fixture.detectChanges();
    expect(component.terms()?.numInstallments).toBe(4);
  });
});

describe('PaymentCollectorComponent — abono a crédito con varios métodos (QUI-1287)', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;
  const wompi: PaymentMethod = {
    id: '9', type: PaymentMethodType.WOMPI, name: 'Wompi', icon: 'globe', enabled: true,
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        provideHttpClient(),
        { provide: CurrencyFormatService, useValue: buildMultiCurrencyMock() },
        { provide: PaymentMethodsCatalogService, useValue: multiCatalogMock },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 100000);
    fixture.componentRef.setInput('remainingBalance', 100000);
    fixture.componentRef.setInput('paymentMethods', [
      multiCashMethod,
      multiCardMethod,
      multiWalletMethod,
      wompi,
    ]);
    fixture.componentRef.setInput('allowMultiTender', true);
    fixture.componentRef.setInput('allowWompi', true);
    fixture.componentRef.setInput('allowWallet', true);
    fixture.componentRef.setInput('creditAbono', true);
    fixture.detectChanges();
    component.setMultiEnabled(true);
    component.addLeg();
    fixture.detectChanges();
  });

  it('acepta una suma menor al saldo y muestra cuánto queda', () => {
    component.setLegAmount(0, 20000);
    component.setLegAmount(1, 30000);
    component.setLegReference(1, 'REF-1');
    fixture.detectChanges();
    expect(component.isMultiValid()).toBeTrue();
    expect(component.chargeTotal()).toBe(50000);
    expect(text()).toContain('Saldo después de este abono: $50.000');
  });

  it('bloquea una suma mayor al saldo con un mensaje claro', () => {
    component.setLegAmount(0, 80000);
    component.setLegAmount(1, 30000);
    fixture.detectChanges();
    expect(component.isMultiValid()).toBeFalse();
    expect(text()).toContain('Los métodos superan el saldo pendiente en $10.000');
  });

  it('ofrece Wallet y Wompi; Wompi exige completar sus datos', () => {
    const types = component.directMethodsForLeg(1).map((m) => m.type);
    expect(types).toContain(PaymentMethodType.WALLET);
    expect(types).toContain(PaymentMethodType.WOMPI);

    component.setLegMethod(1, wompi);
    component.setLegAmount(0, 20000);
    component.setLegAmount(1, 30000);
    fixture.detectChanges();
    expect(component.isMultiValid()).toBeFalse();

    component.wompiSlice.set({ subMethod: 'NEQUI', payload: { type: 'NEQUI' } } as never);
    expect(component.isMultiValid()).toBeTrue();
  });

  it('quitar otro método conserva los datos de Wompi; quitar uno anterior o Wompi los borra', () => {
    const slice = { subMethod: 'NEQUI', payload: { type: 'NEQUI' } } as never;
    component.setLegMethod(1, multiCardMethod);
    component.setLegMethod(0, wompi);
    fixture.detectChanges();
    component.wompiSlice.set(slice);
    component.removeLeg(1);
    expect(component.wompiSlice()).toEqual(slice);

    component.addLeg(multiCashMethod);
    component.removeLeg(0);
    expect(component.wompiSlice()).toBeNull();

    component.addLeg(wompi);
    fixture.detectChanges();
    component.wompiSlice.set(slice);
    component.removeLeg(0);
    expect(component.wompiSlice()).toBeNull();
  });

  it('no ofrece Contra entrega en el abono, con uno ni con varios métodos; de contado sí sigue', () => {
    const cod = { id: '9', name: 'Contra entrega', type: 'cash_on_delivery', icon: 'truck', enabled: true };
    fixture.componentRef.setInput('paymentMethods', [multiCashMethod, multiCardMethod, cod]);
    fixture.detectChanges();
    const cards = () => component.allCards().map((m) => m.type);
    expect(cards()).not.toContain(PaymentMethodType.CASH_ON_DELIVERY);
    expect(component.directMethodsForLeg(1).map((m) => m.type)).not.toContain(
      PaymentMethodType.CASH_ON_DELIVERY,
    );
    fixture.componentRef.setInput('creditAbono', false);
    fixture.detectChanges();
    expect(cards()).toContain(PaymentMethodType.CASH_ON_DELIVERY);
  });

  it('sin abono a crédito Wompi no puede ser un tramo', () => {
    fixture.componentRef.setInput('creditAbono', false);
    fixture.detectChanges();
    expect(component.directMethodsForLeg(1).map((m) => m.type)).not.toContain(
      PaymentMethodType.WOMPI,
    );
  });
});
