import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { InventoryService } from '../../../inventory/services/inventory.service';
import type {
  CreateReturnDecisionRequest,
  Order,
  RefundCalculationResult,
  RefundRecord,
  ReturnDecisionResult,
  ReturnLineOptions,
  ReturnOptions,
} from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { OrderRefundModalComponent } from './order-refund-modal.component';

/**
 * QUI-1402 — Como cajero, después de elegir los productos quiero decidir en una sola
 * pantalla qué se hace con la devolución, para que el pedido, el dinero y el inventario
 * digan lo que de verdad pasó.
 */
describe('OrderRefundModalComponent — ¿Qué hacemos con esta devolución? (QUI-1402)', () => {
  let fixture: ComponentFixture<OrderRefundModalComponent>;
  let answers: {
    refunds: Subject<RefundRecord[]>;
    options: Subject<ReturnOptions>;
    methods: Subject<unknown>;
    locations: Subject<unknown>;
    preview: Subject<RefundCalculationResult>;
    decide: Subject<ReturnDecisionResult>;
  };
  let api: Record<string, jasmine.Spy>;
  let submitted: (string | undefined)[];
  let failed: string[];
  let recorded: string[];

  const line = (extra: Partial<ReturnLineOptions> = {}): ReturnLineOptions => ({
    order_item_id: 1, available: 1, returnable: 1, decidable: 1, held: 1, pending_replacement: 0,
    is_delivered: true, replaceable: 5, is_serialized: false, serials_per_unit: 0,
    sold_serials: [], available_serials: [], ...extra,
  });

  beforeEach(async () => {
    answers = {
      refunds: new Subject(), options: new Subject(), methods: new Subject(),
      locations: new Subject(), preview: new Subject(), decide: new Subject(),
    };
    api = {
      getOrderRefunds: jasmine.createSpy().and.returnValue(answers.refunds),
      getReturnOptions: jasmine.createSpy().and.returnValue(answers.options),
      getAvailableRefundMethods: jasmine.createSpy().and.returnValue(answers.methods),
      previewRefund: jasmine.createSpy().and.returnValue(answers.preview),
      decideReturn: jasmine.createSpy().and.returnValue(answers.decide),
      getMoneyRefundOptions: jasmine.createSpy().and.returnValue(new Subject()),
    };
    await TestBed.configureTestingModule({
      imports: [OrderRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: api },
        { provide: InventoryService, useValue: { getLocations: () => answers.locations } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => Promise.resolve(null),
            format: (value: number) => `$${value}`,
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OrderRefundModalComponent);
    document.body.appendChild(fixture.nativeElement);
    submitted = [];
    failed = [];
    recorded = [];
    fixture.componentInstance.refundSubmitted.subscribe((state) => submitted.push(state));
    fixture.componentInstance.moneyFailed.subscribe((message) => failed.push(message));
    fixture.componentInstance.alreadyRecorded.subscribe((message) => recorded.push(message));
  });

  afterEach(() => {
    fixture.destroy();
    fixture.nativeElement.remove();
  });

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const find = (id: string, root: ParentNode = document) =>
    root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const tap = async (id: string, root: ParentNode = document) => {
    const target = find(id, root)!;
    (target.querySelector('button') ?? target).click();
    await settle();
  };
  const summary = () => find('return-summary')?.textContent?.replace(/\s+/g, ' ') ?? '';
  const sent = () =>
    api['decideReturn'].calls.mostRecent().args[1] as CreateReturnDecisionRequest;

  /** Abre, elige todos los productos, escribe el motivo y pasa a la decisión. */
  async function reach(
    lines: ReturnLineOptions[],
    { reason = 'Producto en mal estado', order = {} as object } = {},
  ): Promise<OrderRefundModalComponent> {
    fixture.componentRef.setInput('order', {
      id: 42, customer_id: 5, ...order,
      order_items: lines.map(({ order_item_id, available }) => ({
        id: order_item_id, product_name: `Camisa ${order_item_id}`, quantity: available,
        unit_price: 1000, total_price: 1000 * available, products: { product_type: 'physical' },
      })),
    } as unknown as Order);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    answers.locations.next({ data: [{ id: 7, name: 'Principal', code: 'MAIN', is_default: true }] });
    answers.refunds.next([]);
    answers.options.next({ version: '3:9', is_open: true, lines });
    answers.methods.next({
      methods: [
        { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
        { value: 'store_credit', label: 'Billetera', icon: 'wallet', available: true },
      ],
      bank_accounts: [],
    });
    const modal = fixture.componentInstance;
    modal.toggleSelectAll();
    modal.pickReason(reason);
    modal.nextStep();
    await settle();
    return modal;
  }

  /** Lo que respondió el servidor al escribir cuánto se devuelve. */
  const quotePart = (modal: OrderRefundModalComponent) => {
    const now = { total: 1000, paid: 1000, balance: 0 };
    modal.partial.preview.set({
      now, owed: now, discount: now, cash: 400,
      discount_blocked_reason: null, discount_closes_order: false,
    });
  };

  it('pregunta con cuatro opciones, ninguna marcada', async () => {
    await reach([line()]);
    const options = Array.from(document.querySelectorAll('[data-testid^="return-choice-"]'));
    expect(options.map((option) => option.textContent!.trim())).toEqual([
      'Devolver el dinero', 'Reponer el producto', 'Dejar saldo a favor', 'El cliente lo asume',
    ]);
    expect(options.every((option) => option.getAttribute('aria-checked') === 'false')).toBeTrue();
    expect(fixture.componentInstance.canAdvance()).toBeFalse();
  });

  for (const reason of ['Producto en mal estado', 'Cliente cambió de opinión', 'Demora']) {
    it(`el motivo «${reason}» no marca ni bloquea ninguna opción`, async () => {
      await reach([line()], { reason });
      for (const choice of ['refund', 'replace', 'store_credit', 'customer_assumes']) {
        expect(find(`return-choice-${choice}`)!.disabled).withContext(choice).toBeFalse();
        await tap(`return-choice-${choice}`);
        expect(find(`return-choice-${choice}`)!.getAttribute('aria-checked')).toBe('true');
      }
    });
  }

  it('reponer: antes de confirmar dice que no sale dinero, qué se repone y quién lo asume', async () => {
    const modal = await reach([line()]);
    await tap('return-choice-replace');
    expect(modal.canAdvance()).withContext('falta decir qué pasa con el producto').toBeFalse();
    await tap('return-product-write_off');
    modal.nextStep();
    await settle();
    expect(api['previewRefund']).not.toHaveBeenCalled();
    expect(summary()).toContain('No sale dinero.');
    expect(summary()).toContain('Se repone: 1 × Camisa 1.');
    expect(summary()).toContain('está dañado');
    expect(summary()).toContain('La tienda asume el costo de reponer.');
    expect(summary()).toContain('Queda igual');
    modal.submitRefund();
    modal.submitRefund();
    expect(api['decideReturn']).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(jasmine.objectContaining({
      expected_version: '3:9', reason: 'Producto en mal estado',
    }));
    expect(sent().money).toBeUndefined();
    expect(sent().request_key).toBeTruthy();
    expect(sent().lines).toEqual([
      jasmine.objectContaining({
        order_item_id: 1, quantity: 1, decision: 'replace', inventory_action: 'write_off', location_id: 7,
      }),
    ]);
    answers.decide.next({ is_repeated: false, money_error: null, decisions: [], refunds: [] });
    expect(submitted).toEqual(['settled']);
  });

  it('el cliente lo asume: se elige si se lo queda, y no sale dinero', async () => {
    const modal = await reach([line()]);
    await tap('return-choice-customer_assumes');
    expect(find('return-product-no_return')!.textContent).toContain('Se lo queda el cliente');
    await tap('return-product-no_return');
    modal.nextStep();
    await settle();
    expect(summary()).toContain('El cliente asume: 1 × Camisa 1.');
    expect(modal.canSubmit()).toBeTrue();
  });

  it('sin existencias lo dice y deja reponer cuando llegue o elegir otra opción', async () => {
    const modal = await reach([line({ replaceable: 0 })]);
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    expect(find('return-short')!.textContent).toContain('No hay existencias');
    expect(modal.canAdvance()).toBeFalse();
    await tap('return-later');
    expect(modal.canAdvance()).toBeTrue();
    modal.nextStep();
    await settle();
    expect(summary()).toContain('Queda por reponer: 1 × Camisa 1.');
    modal.submitRefund();
    expect(sent().lines[0].replace_later).toBeTrue();
  });

  it('si el servidor dice que no alcanza, vuelve a la decisión sin perder lo elegido', async () => {
    const modal = await reach([line({ replaceable: null })]);
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    modal.nextStep();
    api['decideReturn'].and.returnValue(
      throwError(() => Object.assign(new Error('No hay existencias'), {
        errorCode: 'RET_DECISION_STOCK_001', details: { order_item_id: 1 },
      })),
    );
    modal.submitRefund();
    await settle();
    expect(modal.currentStep()).toBe(1);
    expect(find('return-later')).not.toBeNull();
    expect(find('return-choice-replace')!.getAttribute('aria-checked')).toBe('true');
  });

  it('a crédito sin pagos no hay dinero por devolver, pero se puede reponer', async () => {
    fixture.componentRef.setInput('moneyBlockedReason', 'El pedido no tiene dinero por devolver.');
    await reach([line()]);
    expect(find('return-choice-refund')!.disabled).toBeTrue();
    expect(find('return-choice-store_credit')!.disabled).toBeTrue();
    expect(find('return-choice-refund')!.textContent).toContain('no tiene dinero por devolver');
    expect(find('return-choice-replace')!.disabled).toBeFalse();
  });

  it('lo que no se ha entregado solo se devuelve en dinero', async () => {
    await reach([line({ is_delivered: false })]);
    expect(find('return-choice-replace')!.disabled).toBeTrue();
    expect(find('return-choice-customer_assumes')!.disabled).toBeTrue();
    expect(find('return-choice-refund')!.disabled).toBeFalse();
  });

  it('lo que no se ha entregado no puede «no volver» al devolver todo su dinero', async () => {
    const modal = await reach([line({ is_delivered: false })]);
    await tap('return-choice-store_credit');
    expect(find('return-product-no_return')!.disabled).toBeTrue();
    await tap('return-product-restock');
    expect(modal.canAdvance()).toBeTrue();
  });

  it('una decisión por producto: el dinero, el saldo a favor y lo repuesto van en un solo envío', async () => {
    const modal = await reach([line(), line({ order_item_id: 2 }), line({ order_item_id: 3 })]);
    await tap('return-per-product');
    for (const [id, choice, action] of [
      [1, 'refund', 'restock'], [2, 'store_credit', 'write_off'], [3, 'replace', 'no_return'],
    ] as const) {
      await tap(`return-choice-${choice}`, find(`return-group-${id}`)!);
      await tap(`return-product-${action}`, find(`return-group-${id}`)!);
    }
    const credit = new Subject<RefundCalculationResult>();
    api['previewRefund'].and.returnValues(answers.preview, credit);
    modal.nextStep();
    const quote = {
      items: [], subtotal_refund: 1000, tax_refund: 0, shipping_refund: 0, total_refund: 1000,
      is_full_refund: false, already_refunded: 0, max_refundable: 3000,
    } as RefundCalculationResult;
    answers.preview.next(quote);
    expect(modal.canSubmit()).withContext('falta el saldo a favor').toBeFalse();
    credit.next(quote);
    await settle();
    expect(summary()).toContain('Se devuelven $1000 en efectivo.');
    expect(summary()).toContain('Quedan $1000 a favor del cliente.');
    expect(summary()).toContain('Se repone: 1 × Camisa 3.');
    modal.submitRefund();
    expect(sent().lines.map((row) => row.decision)).toEqual(['refund', 'store_credit', 'replace']);
    expect(sent().money).toEqual(jasmine.objectContaining({ refund_method: 'cash' }));
  });

  it('si falla el cálculo tras agregar un producto, no muestra el valor anterior ni deja confirmar', async () => {
    const modal = await reach([line(), line({ order_item_id: 2 })]);
    modal.prevStep();
    modal.toggleItem(1);
    modal.nextStep();
    await settle();
    const decideMoney = async () => {
      await tap('return-choice-refund');
      await tap('return-whole');
      await tap('return-product-restock');
    };
    await decideMoney();
    const quote = (total: number) => ({
      items: [], subtotal_refund: total, tax_refund: 0, shipping_refund: 0, total_refund: total,
      is_full_refund: false, already_refunded: 0, max_refundable: 2000,
    }) as unknown as RefundCalculationResult;
    const [second, retry] = [new Subject<RefundCalculationResult>(), new Subject<RefundCalculationResult>()];
    api['previewRefund'].and.returnValues(answers.preview, second, retry);
    modal.nextStep();
    answers.preview.next(quote(1000));
    await settle();
    expect(summary()).toContain('Se devuelven $1000 en efectivo.');
    expect(modal.canSubmit()).toBeTrue();

    modal.prevStep();
    modal.prevStep();
    modal.toggleItem(1);
    modal.nextStep();
    await settle();
    await decideMoney();
    modal.nextStep();
    second.error(new Error('Sin conexión'));
    await settle();
    expect(modal.previewError()).toBe('Sin conexión');
    expect(find('return-summary')).toBeNull();
    expect(modal.canSubmit()).toBeFalse();
    modal.submitRefund();
    expect(api['decideReturn']).not.toHaveBeenCalled();

    modal.loadPreview();
    retry.next(quote(2000));
    await settle();
    expect(summary()).toContain('Se devuelven $2000 en efectivo.');
    expect(modal.canSubmit()).toBeTrue();
  });

  it('si falla solo el saldo a favor, no resume la mitad ni deja confirmar', async () => {
    const modal = await reach([line(), line({ order_item_id: 2 })]);
    await tap('return-per-product');
    for (const [id, choice] of [[1, 'refund'], [2, 'store_credit']] as const) {
      await tap(`return-choice-${choice}`, find(`return-group-${id}`)!);
      await tap('return-product-restock', find(`return-group-${id}`)!);
    }
    const credit = new Subject<RefundCalculationResult>();
    api['previewRefund'].and.returnValues(answers.preview, credit);
    modal.nextStep();
    answers.preview.next({
      items: [], subtotal_refund: 1000, tax_refund: 0, shipping_refund: 0, total_refund: 1000,
      is_full_refund: false, already_refunded: 0, max_refundable: 2000,
    } as unknown as RefundCalculationResult);
    await settle();
    expect(find('return-summary')).withContext('falta el saldo a favor').toBeNull();
    credit.error(new Error('Sin conexión'));
    await settle();
    expect(find('return-summary')).toBeNull();
    expect(modal.canSubmit()).toBeFalse();
  });

  it('dinero y saldo a favor: pregunta qué volvió con la ruta y dice si juntos cierran el pedido', async () => {
    const modal = await reach([line(), line({ order_item_id: 2 })]);
    await tap('return-per-product');
    for (const [id, choice] of [[1, 'refund'], [2, 'store_credit']] as const) {
      await tap(`return-choice-${choice}`, find(`return-group-${id}`)!);
      await tap('return-product-restock', find(`return-group-${id}`)!);
    }
    const quote = {
      items: [], subtotal_refund: 1000, tax_refund: 0, shipping_refund: 0, total_refund: 1000,
      is_full_refund: false, already_refunded: 0, max_refundable: 2000,
    } as unknown as RefundCalculationResult;
    const credit = new Subject<RefundCalculationResult>();
    api['previewRefund'].and.returnValues(answers.preview, credit);
    modal.nextStep();
    answers.preview.next(quote);
    credit.next({
      ...quote,
      items: [{ order_item_id: 2, product_name: 'Camisa 2', quantity: 1, route_return: { min: 0, max: 1 } }],
    } as unknown as RefundCalculationResult);
    await settle();
    expect(modal.canSubmit()).withContext('falta decir si volvió con la ruta').toBeFalse();
    modal.setRouteReturn(2, '1');
    await settle();
    expect(modal.canSubmit()).toBeTrue();
    expect(summary()).toContain('Queda reembolsado por completo.');
    modal.submitRefund();
    expect(sent().lines.map((row) => row.route_returned_quantity)).toEqual([undefined, 1]);
  });

  describe('dinero y saldo a favor con envío', () => {
    const both = async (max_refundable: number) => {
      const modal = await reach([line(), line({ order_item_id: 2 })], { order: { shipping_cost: 200 } });
      await tap('return-per-product');
      for (const [id, choice] of [[1, 'refund'], [2, 'store_credit']] as const) {
        await tap(`return-choice-${choice}`, find(`return-group-${id}`)!);
        await tap('return-product-restock', find(`return-group-${id}`)!);
      }
      modal.includeShipping.set(true);
      const credit = new Subject<RefundCalculationResult>();
      api['previewRefund'].and.returnValues(answers.preview, credit);
      modal.nextStep();
      const quote = {
        items: [], subtotal_refund: 1000, tax_refund: 0, shipping_refund: 100, total_refund: 1100,
        is_full_refund: false, already_refunded: 0, max_refundable,
      } as unknown as RefundCalculationResult;
      answers.preview.next(quote);
      credit.next(quote);
      await settle();
      return modal;
    };

    it('cada parte lleva el envío de sus productos y se ve el total', async () => {
      const modal = await both(2200);
      expect(api['previewRefund'].calls.allArgs().map(([, dto]) => dto.include_shipping))
        .toEqual([true, true]);
      expect(find('credit-shipping')!.textContent).toContain('100');
      expect(find('total-shipping')!.textContent).toContain('200');
      expect(summary()).toContain('Se devuelven $1100 en efectivo.');
      expect(summary()).toContain('Quedan $1100 a favor del cliente.');
      expect(modal.canSubmit()).toBeTrue();
      modal.submitRefund();
      expect(sent().money!.include_shipping).toBeTrue();
    });

    it('si juntas pasan de lo que queda por devolver, lo dice antes de sacar dinero', async () => {
      const modal = await both(2100);
      expect(find('both-exceed-paid')).not.toBeNull();
      expect(modal.canSubmit()).toBeFalse();
    });
  });

  it('si todo está por reponer, lo dice en vez de «ya fueron reembolsadas»', async () => {
    const modal = await reach([line({ available: 0, pending_replacement: 1 })]);
    // El ayudante avanza; con la ventana vacía la persona se queda en el primer paso.
    modal.prevStep();
    await settle();
    expect(document.body.textContent).toContain('está por reponer');
    expect(document.body.textContent).not.toContain('ya fueron reembolsadas');
  });

  it('reponer sin que vuelva pide decir cuál serial se repone', async () => {
    const serials = [{ id: 10, serial_number: 'SN-10' }, { id: 11, serial_number: 'SN-11' }];
    const modal = await reach([line({
      is_serialized: true, serials_per_unit: 1, sold_serials: serials,
      available_serials: [{ id: 40, serial_number: 'SN-40' }],
    })]);
    await tap('return-choice-replace');
    await tap('return-product-no_return');
    expect(find('return-serials-returnedSerialIds')!.textContent).toContain('Seriales que se reponen');
    modal.refundItems.update((rows) => rows.map((row) => ({ ...row, replacementSerialIds: [40] })));
    expect(modal.canAdvance()).toBeFalse();
    modal.refundItems.update((rows) => rows.map((row) => ({ ...row, returnedSerialIds: [11] })));
    expect(modal.canAdvance()).toBeTrue();
  });

  it('cambiar qué pasa con el producto quita «reponer cuando llegue»', async () => {
    const modal = await reach([line({ replaceable: 0 })]);
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    modal.refundItems.update((rows) => rows.map((row) => ({ ...row, replaceLater: true })));
    await tap('return-product-no_return');
    expect(modal.refundItems()[0].replaceLater).toBeFalse();
  });

  it('«Una parte» hace la pregunta de siempre: si queda debiendo o como descuento', async () => {
    const modal = await reach([line()]);
    await tap('return-choice-refund');
    await tap('return-product-restock');
    expect(modal.canAdvance()).withContext('falta decir si es todo o una parte').toBeFalse();
    await tap('return-part');
    modal.nextStep();
    await settle();
    expect(api['getMoneyRefundOptions']).toHaveBeenCalledOnceWith('42');
    expect(api['previewRefund']).not.toHaveBeenCalled();
    const money = { total: 1000, paid: 1000, balance: 0 };
    modal.partial.options.set({ now: money, payments: [
      { id: 7, label: 'Efectivo', available: 1000, original_whole_only: false, methods: [] },
    ], blocked_reason: null, debts: [] });
    modal.partial.paymentId.set(7);
    modal.partial.amount.set(400);
    modal.partial.method.set('cash');
    modal.partial.preview.set({
      now: money, owed: { total: 1000, paid: 600, balance: 400 },
      discount: { total: 600, paid: 600, balance: 0 }, cash: 400,
      discount_blocked_reason: null, discount_closes_order: false,
    });
    await settle();
    expect(find('money-refund-effect-owed')!.getAttribute('aria-checked')).toBe('false');
    expect(find('money-refund-effect-discount')!.getAttribute('aria-checked')).toBe('false');
    expect(modal.canSubmit()).toBeFalse();
    await tap('money-refund-effect-discount');
    expect(summary()).toContain('Se devuelven $400 en efectivo.');
    expect(summary()).toContain('Queda en $600, con saldo de $0.');
    modal.submitRefund();
    expect(sent().lines[0].decision).toBe('partial_refund');
    expect(sent().partial).toEqual({
      amount: 400, payment_id: 7, refund_method: 'cash', order_effect: 'discount', expected_paid: 1000,
    });
    expect(sent().money).toBeUndefined();
  });

  it('«Una parte» de algo sin entregar: el producto sigue en el pedido y no puede volver', async () => {
    const modal = await reach([line({ is_delivered: false })]);
    quotePart(modal);
    await tap('return-choice-refund');
    await tap('return-product-restock');
    await tap('return-part');
    expect(modal.refundItems()[0].inventoryAction).toBeNull();
    expect(find('return-product-restock')!.disabled).toBeTrue();
    expect(find('return-product-write_off')!.disabled).toBeTrue();
    expect(find('return-product-no_return')!.textContent).toContain('Sigue en el pedido');
    expect(modal.canAdvance()).toBeFalse();
    await tap('return-product-no_return');
    expect(modal.canAdvance()).toBeTrue();
    expect(modal['buildDecision']().lines[0]).toEqual(jasmine.objectContaining({
      decision: 'partial_refund', inventory_action: 'no_return', location_id: undefined,
    }));
    // Con todo el dinero o con otra opción se vuelve a preguntar qué pasa con el producto.
    await tap('return-choice-store_credit');
    expect(modal.canAdvance()).toBeFalse();
    await tap('return-choice-refund');
    await tap('return-product-no_return');
    await tap('return-whole');
    expect(modal.canAdvance()).toBeFalse();
    expect(find('return-product-restock')!.disabled).toBeFalse();
  });

  it('«Una parte» de lo que ya volvió con una remisión no lo suma otra vez', async () => {
    const modal = await reach([line({ decidable: 0, held: 0 })]);
    await tap('return-choice-refund');
    await tap('return-part');
    expect(find('return-product-restock')!.disabled).toBeTrue();
    expect(find('return-product-no_return')!.textContent).toContain('Ya está en la tienda');
    await tap('return-product-no_return');
    expect(modal.canAdvance()).toBeTrue();
  });

  describe('varias unidades y una ya había vuelto a la tienda', () => {
    const mixed = (extra: Partial<ReturnLineOptions> = {}) =>
      line({ available: 2, returnable: 1, decidable: 2, held: 1, ...extra });
    const actions = ['restock', 'write_off', 'no_return'];
    const text = (id: string) => find(id)!.textContent!.replace(/\s+/g, ' ').trim();

    for (const choice of ['refund', 'store_credit', 'customer_assumes', 'replace']) {
      it(`«${choice}» no deja seguir con las dos juntas y dice cuántas están y cuántas faltan`, async () => {
        const modal = await reach([mixed()]);
        await tap(`return-choice-${choice}`);
        if (choice === 'refund') await tap('return-whole');
        for (const action of actions) {
          expect(find(`return-product-${action}`)!.disabled).withContext(action).toBeTrue();
        }
        expect(text('return-split')).toContain('1 ya está en la tienda y 1 falta por volver');
        expect(modal.canAdvance()).toBeFalse();
      });
    }

    it('sigue con la que falta y la envía a bodega; la otra queda para la siguiente', async () => {
      const modal = await reach([mixed()]);
      await tap('return-choice-refund');
      await tap('return-whole');
      expect(text('return-split')).toContain('ahora lo que falta por volver');
      await tap('return-split-now');
      expect(find('return-split')).toBeNull();
      expect(modal.canAdvance()).withContext('nada viene marcado').toBeFalse();
      expect(text('return-product-no_return')).toBe('No vuelve ahora');
      await tap('return-product-restock');
      expect(modal.canAdvance()).toBeTrue();
      expect(modal['buildDecision']().lines).toEqual([
        jasmine.objectContaining({ quantity: 1, decision: 'refund', inventory_action: 'restock', location_id: 7 }),
      ]);
    });

    it('en la siguiente, la que ya estaba solo deja «Ya está en la tienda»', async () => {
      const modal = await reach([line({ returnable: 0, held: 0 })]);
      await tap('return-choice-refund');
      await tap('return-whole');
      expect(find('return-split')).toBeNull();
      expect(find('return-product-restock')!.disabled).toBeTrue();
      expect(text('return-product-no_return')).toBe('Ya está en la tienda');
      await tap('return-product-no_return');
      expect(modal.canAdvance()).toBeTrue();
    });

    it('al reponer va primero la que ya está en la tienda, sin volver a entrarla', async () => {
      const modal = await reach([mixed()]);
      await tap('return-choice-replace');
      expect(text('return-split')).toContain('ahora lo que ya está en la tienda');
      await tap('return-split-now');
      expect(modal.canAdvance()).toBeTrue();
      expect(modal['buildDecision']().lines).toEqual([
        jasmine.objectContaining({ quantity: 1, decision: 'replace', inventory_action: 'no_return' }),
      ]);
    });

    it('dice cuántas van en la siguiente, y solo pide otra devolución cuando hace falta', async () => {
      await reach([mixed({ available: 4, decidable: 4, returnable: 1, held: 1 })]);
      await tap('return-choice-replace');
      expect(text('return-split')).toContain('después otra solo por 1.');
      await tap('return-choice-refund');
      expect(text('return-split')).toContain('después otra solo por 3.');
      await tap('return-part');
      expect(text('return-split')).toContain('Sigue solo con lo que falta por volver.');
      await tap('return-choice-customer_assumes');
      expect(text('return-split')).toContain('Sigue solo con lo que falta por volver.');
      expect(text('return-split')).not.toContain('dos devoluciones');
    });

    for (const [type, is_shown] of [['wompi', true], ['cash', false]] as const) {
      it(`pago con ${type}: ${is_shown ? 'dice' : 'no habla de'} cómo devolver todo a la tarjeta`, async () => {
        const modal = await reach([mixed()], {
          order: { payments: [{ state: 'succeeded', store_payment_method: { system_payment_method: { type } } }] },
        });
        modal.availableMethods.update((methods) => [
          ...methods, { value: 'original_payment', label: 'Pago original', icon: 'rotate-ccw', available: true },
        ]);
        await tap('return-choice-refund');
        expect(find('return-split-card') !== null).toBe(is_shown);
        await tap('return-choice-store_credit');
        expect(find('return-split-card')).toBeNull();
      });
    }

    const card = async (lines: ReturnLineOptions[]) => {
      const modal = await reach(lines, {
        order: { payments: [{ state: 'succeeded', store_payment_method: { system_payment_method: { type: 'wompi' } } }] },
      });
      modal.availableMethods.update((methods) => [
        ...methods, { value: 'original_payment', label: 'Pago original', icon: 'rotate-ccw', available: true },
      ]);
      return modal;
    };

    it('con tarjeta, si lo que falta no va a volver, devuelve todo junto sin entrar nada a bodega', async () => {
      const modal = await card([mixed()]);
      await tap('return-choice-refund');
      await tap('return-whole');
      expect(modal.canAdvance()).withContext('hay que decirlo').toBeFalse();
      await tap('return-split-lost');
      expect(find('return-split')).toBeNull();
      expect(text('return-lost')).toContain('1 ya está en la tienda y 1 no va a volver');
      expect(text('return-product-no_return')).toBe('No vuelve nada más');
      expect(find('return-product-restock')!.disabled).toBeTrue();
      expect(modal.canAdvance()).toBeTrue();
      expect(modal['buildDecision']().lines).toEqual([
        jasmine.objectContaining({ quantity: 2, decision: 'refund', inventory_action: 'no_return' }),
      ]);
    });

    it('se puede deshacer, y cambiar la decisión, la parte o la cantidad obliga a decirlo otra vez', async () => {
      const modal = await card([mixed()]);
      const lose = async () => {
        await tap('return-choice-refund');
        await tap('return-whole');
        await tap('return-split-lost');
        expect(modal.canAdvance()).toBeTrue();
      };
      await lose();
      await tap('return-lost-undo');
      expect(find('return-split')).not.toBeNull();
      expect(modal.selectedItems()[0].inventoryAction).toBeNull();
      await lose();
      await tap('return-choice-store_credit');
      expect(find('return-split')).not.toBeNull();
      expect(modal.canAdvance()).toBeFalse();
      await lose();
      await tap('return-part');
      expect(find('return-split')).not.toBeNull();
      expect(find('return-split-lost')).toBeNull();
      expect(modal.canAdvance()).toBeFalse();
      await lose();
      modal.decrementQuantity(1);
      await settle();
      expect(modal.canAdvance()).toBeFalse();
      modal.incrementQuantity(1);
      await settle();
      expect(find('return-split')).not.toBeNull();
    });

    for (const choice of ['refund', 'store_credit'] as const) {
      it(`«${choice}» sin tarjeta: si lo que falta no va a volver, sale todo junto y nada entra a bodega`, async () => {
        const modal = await reach([mixed()]);
        await tap(`return-choice-${choice}`);
        if (choice === 'refund') await tap('return-whole');
        expect(text('return-split')).toContain('Si lo que falta no va a volver, dilo aquí');
        expect(modal.canAdvance()).withContext('hay que decirlo').toBeFalse();
        await tap('return-split-lost');
        expect(find('return-split')).toBeNull();
        expect(text('return-lost')).toContain('1 ya está en la tienda y 1 no va a volver');
        expect(find('return-product-restock')!.disabled).toBeTrue();
        expect(find('return-product-write_off')!.disabled).toBeTrue();
        expect(modal.canAdvance()).toBeTrue();
        expect(modal['buildDecision']().lines).toEqual([
          jasmine.objectContaining({ quantity: 2, decision: choice, inventory_action: 'no_return' }),
        ]);
        await tap('return-lost-undo');
        expect(find('return-split')).not.toBeNull();
        expect(modal.canAdvance()).toBeFalse();
      });
    }

    it('si no sale todo el dinero, no ofrece «Lo que falta no va a volver»', async () => {
      await reach([mixed()]);
      for (const choice of ['replace', 'customer_assumes']) {
        await tap(`return-choice-${choice}`);
        expect(find('return-split')).not.toBeNull();
        expect(find('return-split-lost')).withContext(choice).toBeNull();
      }
    });

    it('reponer varios con uno repartido lleva a decidir por producto, también si se baja la cantidad', async () => {
      const modal = await reach([mixed(), line({ order_item_id: 2 })]);
      const isStopped = () => {
        expect(find('return-split-now')).toBeNull();
        expect(find('return-mixed')).not.toBeNull();
        expect(find('return-product-restock')!.disabled).toBeTrue();
        expect(modal.canAdvance()).toBeFalse();
      };
      await tap('return-choice-replace');
      isStopped();
      modal.decrementQuantity(1);
      await settle();
      isStopped();
      modal.incrementQuantity(1);
      await tap('return-mixed-split');
      const [a, b] = [find('return-group-1')!, find('return-group-2')!];
      await tap('return-split-now', a);
      await tap('return-product-restock', b);
      expect(modal.canAdvance()).toBeTrue();
      expect(modal['buildDecision']().lines.map((row) => [row.quantity, row.inventory_action])).toEqual([
        [1, 'no_return'], [1, 'restock'],
      ]);
      // Volver a una sola respuesta no deja entrar otra vez la que ya estaba.
      await tap('return-per-product');
      await tap('return-choice-replace');
      isStopped();
    });

    for (const choice of ['replace', 'customer_assumes']) {
      it(`«${choice}» con más de las que se pueden decidir no ofrece separar ni deja seguir`, async () => {
        const modal = await reach([mixed({ decidable: 1 })]);
        modal.decrementQuantity(1);
        await settle();
        await tap(`return-choice-${choice}`);
        await tap('return-product-restock');
        expect(modal.canAdvance()).toBeTrue();
        modal.incrementQuantity(1);
        await settle();
        expect(find('return-split')).toBeNull();
        expect(find(`return-choice-${choice}`)!.textContent).toContain('Ya volvió con una remisión');
        expect(modal.canAdvance()).toBeFalse();
      });
    }

    it('al reponer con serial lo que ya está en la tienda no pregunta por los del cliente', async () => {
      const serial = (id: number) => ({ id, serial_number: `S-${id}` });
      const modal = await reach([mixed({
        available: 3, decidable: 3, returnable: 2, held: 2, is_serialized: true, serials_per_unit: 1,
        sold_serials: [serial(2), serial(3)], available_serials: [serial(8), serial(9)],
      })]);
      await tap('return-choice-replace');
      await tap('return-split-now');
      expect(find('return-serials-returnedSerialIds')).toBeNull();
      find('return-serials-replacementSerialIds')!.querySelectorAll('button')[0].click();
      await settle();
      expect(modal.canAdvance()).toBeTrue();
      const [sent_line] = modal['buildDecision']().lines;
      expect(sent_line.returned_serial_ids).toBeUndefined();
      expect(sent_line.replacement_serial_ids).toEqual([8]);
      // Si vuelve uno del cliente, sí pregunta cuál.
      await tap('return-product-restock');
      expect(find('return-serials-returnedSerialIds')!.textContent).toContain('(0/1)');
      expect(modal.canAdvance()).toBeFalse();
    });

    it('«Una parte» también se separa', async () => {
      const modal = await reach([mixed()]);
      quotePart(modal);
      await tap('return-choice-refund');
      await tap('return-part');
      expect(find('return-split')).not.toBeNull();
      await tap('return-split-now');
      await tap('return-product-restock');
      expect(modal['buildDecision']().lines).toEqual([
        jasmine.objectContaining({ quantity: 1, decision: 'partial_refund', inventory_action: 'restock' }),
      ]);
    });

    it('con varios productos en una sola decisión solo cambia el que está repartido', async () => {
      const modal = await reach([mixed(), line({ order_item_id: 2, available: 3, returnable: 3, decidable: 3, held: 3 })]);
      await tap('return-choice-refund');
      await tap('return-whole');
      expect(document.querySelectorAll('[data-testid="return-split"]').length).toBe(1);
      expect(modal.canAdvance()).toBeFalse();
      modal.changeItems({ id: null, patch: { inventoryAction: 'restock' } });
      await tap('return-split-now');
      expect(modal.selectedItems().map((item) => item.inventoryAction)).toEqual([null, null]);
      await tap('return-product-restock');
      expect(modal.canAdvance()).toBeTrue();
      expect(modal['buildDecision']().lines.map((row) => [row.quantity, row.inventory_action])).toEqual([
        [1, 'restock'], [3, 'restock'],
      ]);
    });

    it('si la cantidad cabe toda en lo que ya está en la tienda, no pide separarla', async () => {
      const modal = await reach([line({ available: 3, returnable: 1, decidable: 3, held: 1 })]);
      modal.decrementQuantity(1);
      await tap('return-choice-refund');
      await tap('return-whole');
      expect(find('return-split')).toBeNull();
      expect(find('return-product-restock')!.disabled).toBeTrue();
      await tap('return-product-no_return');
      expect(modal.canAdvance()).toBeTrue();
    });

    for (const [name, returnable, label] of [
      ['ninguna había vuelto', 2, 'No volvió'], ['ya habían vuelto todas', 0, 'Ya está en la tienda'],
    ] as const) {
      it(`${name}: igual que siempre`, async () => {
        const modal = await reach([mixed({ returnable, held: returnable })]);
        await tap('return-choice-refund');
        await tap('return-whole');
        expect(find('return-split')).toBeNull();
        expect(find('return-product-restock')!.disabled).toBe(returnable === 0);
        expect(text('return-product-no_return')).toBe(label);
        await tap('return-product-no_return');
        expect(modal.canAdvance()).toBeTrue();
        expect(modal['buildDecision']().lines[0].quantity).toBe(2);
      });
    }
  });

  describe('un producto ya está en la tienda y otro vuelve hoy, con una decisión para todo', () => {
    const pair = () => [line({ returnable: 0, held: 0 }), line({ order_item_id: 2 })];

    for (const choice of ['refund', 'store_credit', 'customer_assumes']) {
      it(`«${choice}» no deja una misma respuesta y lleva a decidir por producto`, async () => {
        const modal = await reach(pair());
        await tap(`return-choice-${choice}`);
        if (choice === 'refund') await tap('return-whole');
        expect(find('return-mixed')).not.toBeNull();
        for (const action of ['restock', 'write_off', 'no_return']) {
          expect(find(`return-product-${action}`)!.disabled).withContext(action).toBeTrue();
        }
        modal.changeItems({ id: null, patch: { inventoryAction: 'no_return' } });
        expect(modal.canAdvance()).toBeFalse();
        modal.changeItems({ id: null, patch: { inventoryAction: null } });
        await settle();

        await tap('return-mixed-split');
        expect(find('return-mixed')).toBeNull();
        await tap('return-product-no_return', find('return-group-1')!);
        await tap('return-product-restock', find('return-group-2')!);
        expect(modal.canAdvance()).toBeTrue();
        expect(modal['buildDecision']().lines.map((row) => [row.order_item_id, row.inventory_action])).toEqual([
          [1, 'no_return'], [2, 'restock'],
        ]);
      });
    }

    it('en «Una parte» pide dejar solo los que faltan, sin cambiar a devolver todo', async () => {
      const modal = await reach(pair());
      await tap('return-choice-refund');
      await tap('return-part');
      expect(find('return-mixed')!.textContent).toContain('deja solo los que faltan por volver');
      expect(find('return-mixed-split')).toBeNull();
      expect(modal.canAdvance()).toBeFalse();
    });

    for (const returnable of [0, 1]) {
      it(`si ${returnable ? 'ninguno había vuelto' : 'todos ya están en la tienda'}, no aparece`, async () => {
        const modal = await reach([1, 2].map((id) => line({ order_item_id: id, returnable, held: returnable })));
        await tap('return-choice-refund');
        await tap('return-whole');
        expect(find('return-mixed')).toBeNull();
        await tap('return-product-no_return');
        expect(modal.canAdvance()).toBeTrue();
      });
    }
  });

  it('«Una parte» con varios seriales pregunta cuál volvió', async () => {
    const modal = await reach([line({
      is_serialized: true, serials_per_unit: 1,
      sold_serials: [{ id: 1, serial_number: 'S-1' }, { id: 2, serial_number: 'S-2' }],
    })]);
    quotePart(modal);
    await tap('return-choice-refund');
    await tap('return-part');
    await tap('return-product-restock');
    expect(modal.canAdvance()).toBeFalse();
    find('return-serials-returnedSerialIds')!.querySelectorAll('button')[1].click();
    await settle();
    expect(modal.canAdvance()).toBeTrue();
    expect(modal['buildDecision']().lines[0].returned_serial_ids).toEqual([2]);
  });

  it('volver a «Reponer» quita el aviso viejo de que no había existencias', async () => {
    const modal = await reach([line({ replaceable: null })]);
    await tap('return-choice-replace');
    modal.refundItems.update((rows) => rows.map((row) => ({ ...row, isOutOfStock: true })));
    await tap('return-choice-refund');
    await tap('return-choice-replace');
    expect(find('return-short')).toBeNull();
  });

  it('si el envío anterior sí había quedado, dice qué quedó y no que se hizo lo último elegido', async () => {
    const modal = await reach([line()]);
    await tap('return-choice-replace');
    await tap('return-product-no_return');
    modal.nextStep();
    modal.submitRefund();
    answers.decide.next({
      is_repeated: true, money_error: null,
      decisions: [{
        quantity: 1, decision: 'refund', replacement_status: null, refunds: { state: 'completed' },
        order_items: { product_name: 'Camisa 1', variant_sku: null },
      }] as unknown as ReturnDecisionResult['decisions'],
      refunds: [{ id: 9, amount: '1000', state: 'completed' }],
    });
    expect(recorded).toEqual(['1 × Camisa 1: Se devolvió el dinero. Dinero: $1000.']);
    expect(submitted).toEqual([]);
    expect(failed).toEqual([]);
  });

  it('con seriales se elige cuál se entrega y cuál volvió', async () => {
    const serial = (id: number) => ({ id, serial_number: `S-${id}` });
    const modal = await reach([line({
      is_serialized: true, serials_per_unit: 1, replaceable: 2,
      sold_serials: [serial(1), serial(2)], available_serials: [serial(8), serial(9)],
    })]);
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    expect(modal.canAdvance()).toBeFalse();
    find('return-serials-returnedSerialIds')!.querySelectorAll('button')[1].click();
    await settle();
    find('return-serials-replacementSerialIds')!.querySelectorAll('button')[0].click();
    await settle();
    expect(modal.canAdvance()).toBeTrue();
    modal.nextStep();
    modal.submitRefund();
    expect(sent().lines[0]).toEqual(jasmine.objectContaining({
      returned_serial_ids: [2], replacement_serial_ids: [8],
    }));
  });

  it('si alguien más decidió primero, relee el pedido y muestra lo que queda', async () => {
    const modal = await reach([line({ available: 2, returnable: 2, decidable: 2, held: 2 })]);
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    modal.nextStep();
    api['decideReturn'].and.returnValue(
      throwError(() => Object.assign(new Error('El pedido cambió'), { errorCode: 'RET_DECISION_CHANGED_001' })),
    );
    modal.submitRefund();
    expect(api['getReturnOptions']).toHaveBeenCalledTimes(2);
    answers.refunds.next([]);
    answers.options.next({ version: '4:9', is_open: true, lines: [line()] });
    expect(modal.currentStep()).toBe(0);
    expect(modal.refundItems()[0]).toEqual(jasmine.objectContaining({ quantity: 1, decision: 'replace' }));
    expect(modal['buildDecision']().expected_version).toBe('4:9');
  });

  it('si la devolución quedó pero el dinero no salió, lo avisa aparte', async () => {
    const modal = await reach([line()]);
    await tap('return-choice-replace');
    await tap('return-product-no_return');
    modal.nextStep();
    modal.submitRefund();
    answers.decide.next({
      is_repeated: false, money_error: 'La pasarela no aceptó.', decisions: [], refunds: [],
    });
    expect(failed).toEqual(['La pasarela no aceptó.']);
    expect(submitted).toEqual([]);
  });

  /** QUI-1398 — intereses de una venta a crédito que se devuelve. */
  describe('intereses de una venta a crédito', () => {
    const credit = { payment_form: '2', total_with_interest: 1100, interest_rate: 0.1 };
    const quoted = (interest: object | null) =>
      ({
        items: [], subtotal_refund: 1000, tax_refund: 0, shipping_refund: 0, total_refund: 1000,
        is_full_refund: true, already_refunded: 0, max_refundable: 1000,
        ...(interest && {
          interest: {
            owed: 0, paid: 0, forgiven: 0, kept_owed: 0, refunded: 0, kept_paid: 0,
            balance: 60, balance_after: 60, customer_refund: 1000, ...interest,
          },
        }),
      }) as unknown as RefundCalculationResult;

    /** Llega a la decisión de devolver el dinero, con los intereses que dijo el servidor. */
    const ask = async (interest: object | null, order: object = credit) => {
      const modal = await reach([line()], { order });
      await tap('return-choice-refund');
      await tap('return-whole');
      await tap('return-product-restock');
      answers.preview.next(quoted(interest));
      await settle();
      return modal;
    };

    it('hace cada pregunta solo si aplica, sin nada marcado, y no avanza sin respuesta', async () => {
      const modal = await ask({ owed: 60, paid: 40 });
      const choices = Array.from(document.querySelectorAll('[data-testid^="return-interest-"][role="radio"]'));
      expect(choices.map((choice) => choice.textContent!.trim())).toEqual([
        'Quitarlos', 'Que los siga debiendo', 'Devolverlos', 'Que la tienda los conserve',
      ]);
      expect(choices.every((choice) => choice.getAttribute('aria-checked') === 'false')).toBeTrue();
      expect(modal.canAdvance()).toBeFalse();
      await tap('return-interest-owed-forgive');
      expect(modal.canAdvance()).withContext('falta la otra').toBeFalse();
      await tap('return-interest-paid-refund');
      expect(modal.canAdvance()).toBeTrue();
    });

    it('si solo debe, no pregunta por los pagados; y al revés', async () => {
      await ask({ owed: 60 });
      expect(find('return-interest-owed')).not.toBeNull();
      expect(find('return-interest-paid')).toBeNull();
      answers.preview.next(quoted({ paid: 40 }));
      await settle();
      expect(find('return-interest-owed')).toBeNull();
      expect(find('return-interest-paid')).not.toBeNull();
    });

    it('antes de confirmar muestra los montos del servidor y envía la respuesta', async () => {
      const modal = await ask({ owed: 60, paid: 40 });
      await tap('return-interest-owed-forgive');
      await tap('return-interest-paid-refund');
      modal.nextStep();
      await settle();
      expect(api['previewRefund'].calls.mostRecent().args[1]).toEqual(
        jasmine.objectContaining({ interest_owed: 'forgive', interest_paid: 'refund' }),
      );
      // Un valor que la pantalla no podría sacar de otra cuenta.
      answers.preview.next(quoted({
        owed: 60, paid: 40, forgiven: 60, refunded: 40, balance_after: 7, customer_refund: 1043,
      }));
      await settle();
      expect(summary()).toContain('Se devuelven $1043 en efectivo.');
      expect(summary()).toContain('Se le quitan: $60.');
      expect(summary()).toContain('Se le devuelven: $40.');
      expect(summary()).toContain('El cliente queda debiendo $7.');
      modal.submitRefund();
      expect(sent().money).toEqual(jasmine.objectContaining({
        interest_owed: 'forgive', interest_paid: 'refund', interest_seen: { owed: 60, paid: 40 },
      }));
    });

    it('si los intereses cambiaron, vuelve a preguntar', async () => {
      const modal = await ask({ owed: 60 });
      await tap('return-interest-owed-keep');
      modal.nextStep();
      await settle();
      answers.preview.next(quoted({ owed: 60, kept_owed: 60 }));
      await settle();
      api['decideReturn'].and.returnValue(
        throwError(() => Object.assign(new Error('Los intereses cambiaron'), {
          errorCode: 'REFUND_INTEREST_CHANGED_001',
        })),
      );
      modal.submitRefund();
      await settle();
      expect(modal.currentStep()).toBe(1);
      expect(modal.interestOwed()).toBeNull();
      expect(modal.canAdvance()).toBeFalse();
    });

    it('sin intereses la ventana queda igual: ni preguntas ni consulta antes de confirmar', async () => {
      const modal = await ask(null, {});
      expect(api['previewRefund']).not.toHaveBeenCalled();
      expect(document.querySelector('app-return-interest-questions')).toBeNull();
      expect(modal.canAdvance()).toBeTrue();
    });
  });
});
