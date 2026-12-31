import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import Decimal from 'decimal.js';
import { of, throwError } from 'rxjs';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { DispatchNote } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import type { Order } from '../../orders/interfaces/order.interface';
import { DispatchTicketData } from '../models/dispatch-ticket-data.model';
import type { CartItem } from '../../pos/models/cart.model';
import { cartDispatchLineTexts, dispatchTicketLineTexts } from '../utils/dispatch-ticket-line.util';
import { orderDispatchTicketData } from '../utils/dispatch-ticket-data.util';
import {
  DispatchTicketPrintService,
  PosDispatchPrintContext,
  saleTicketOnceId,
} from './dispatch-ticket-print.service';

describe('DispatchTicketPrintService POS auto-print policy', () => {
  let service: DispatchTicketPrintService;
  let documentPrint: jasmine.SpyObj<DocumentPrintService>;
  let gateway: jasmine.SpyObj<PrintGatewayClientService>;
  let detail: any;
  let toast: jasmine.SpyObj<ToastService>;
  let orders: jasmine.SpyObj<StoreOrdersService>;
  const settings = signal<any>(null);

  const data: DispatchTicketData = {
    orderId: 41,
    orderNumber: 'POS-41',
    dateFormatted: '10/10/2026',
    storeName: 'Tienda',
    customer: { name: 'Cliente', addressLine1: 'Calle 1' },
    items: [],
  };
  const printResult = {
    documents: 1,
    pages: 1,
    copies: 1,
    format: 'thermal_80',
  } as any;

  const makeDetail = (options: {
    is_active?: boolean;
    auto_print?: boolean;
    auto_print_after_pos_sale?: boolean;
  } = {}) => ({
    is_active: options.is_active ?? true,
    definition: {
      paper: {
        auto_print: options.auto_print,
        ...(options.auto_print_after_pos_sale !== undefined
          ? { auto_print_after_pos_sale: options.auto_print_after_pos_sale }
          : {}),
      },
    },
  });

  const makeContext = (
    overrides: Partial<PosDispatchPrintContext> = {},
  ): PosDispatchPrintContext => {
    const { order, ...context } = overrides;
    return {
      origin: 'sale_completed',
      counterEnabled: false,
      ...context,
      order: {
        id: 41,
        state: 'finished',
        status: 'finished',
        payment_status: 'paid',
        delivery_type: 'home_delivery',
        grand_total: '119.25',
        total_paid: '119.25',
        remaining_balance: '0',
        ...order,
      },
    };
  };

  beforeEach(() => {
    detail = makeDetail({ auto_print_after_pos_sale: true });
    documentPrint = jasmine.createSpyObj<DocumentPrintService>(
      'DocumentPrintService',
      ['printViaGateway'],
    );
    documentPrint.printViaGateway.and.returnValue(Promise.resolve(printResult));
    gateway = jasmine.createSpyObj<PrintGatewayClientService>(
      'PrintGatewayClientService',
      ['getFormatDetail'],
    );
    gateway.getFormatDetail.and.callFake(() => of(detail));

    localStorage.removeItem('vendix_dispatch_ticket_printed');
    settings.set(null);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'show', 'dismiss']);
    toast.show.and.returnValue('toast-1');

    orders = jasmine.createSpyObj<StoreOrdersService>('StoreOrdersService', ['getOrderById']);

    TestBed.configureTestingModule({
      providers: [
        DispatchTicketPrintService,
        { provide: DocumentPrintService, useValue: documentPrint },
        { provide: PrintGatewayClientService, useValue: gateway },
        { provide: ToastService, useValue: toast },
        { provide: StoreOrdersService, useValue: orders },
        { provide: StoreSettingsFacade, useValue: { settings } },
      ],
    });
    service = TestBed.inject(DispatchTicketPrintService);
  });

  it('prints the fully settled POS snapshot for counter, pickup, delivery and table sales', async () => {
    const fulfillmentTypes = [
      'direct_delivery',
      'pickup',
      'home_delivery',
      'dine_in',
    ];

    for (const [index, delivery_type] of fulfillmentTypes.entries()) {
      const orderId = 41 + index;
      await service.printFromPos(
        { ...data, orderId },
        makeContext({ order: { id: orderId, delivery_type } }),
      );
    }

    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(fulfillmentTypes.length);
    expect(gateway.getFormatDetail).toHaveBeenCalledWith('dispatch_ticket');
    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(fulfillmentTypes.length);
  });

  it('uses exact decimal comparisons without rounding large settlement amounts', async () => {
    const exact = '9007199254740993.25';

    await service.printFromPos(
      data,
      makeContext({
        order: {
          grand_total: exact,
          total_paid: '9007199254740993',
          remaining_balance: '0',
        },
      }),
    );
    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();

    await service.printFromPos(
      data,
      makeContext({
        order: {
          grand_total: exact,
          total_paid: exact,
          remaining_balance: new Decimal('0').toString(),
        },
      }),
    );

    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(1);
  });

  it('does not print partial payments or credit sales with a remaining balance', async () => {
    const cases = [
      { total_paid: '119.24', remaining_balance: '0' },
      { total_paid: '119.25', remaining_balance: '0.01' },
    ];

    for (const settlement of cases) {
      await service.printFromPos(data, makeContext({ order: settlement }));
    }

    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('fails closed when a settlement amount is absent, non-decimal, non-finite or negative', async () => {
    const invalidValues: unknown[] = [
      undefined,
      null,
      true,
      [],
      {},
      '',
      'NaN',
      'Infinity',
      '0x10',
      '1e2',
      '-1',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
    ];

    for (const field of ['grand_total', 'total_paid', 'remaining_balance'] as const) {
      for (const value of invalidValues) {
        await service.printFromPos(
          data,
          makeContext({ order: { [field]: value } }),
        );
      }
    }

    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('rejects unpaid and cancelled order/payment states even with zero balance', async () => {
    const rejectedOrderStates = [
      'draft',
      'created',
      'pending_payment',
      'cancelled',
      'refunded',
    ];
    const rejectedPaymentStates = [
      'pending',
      'processing',
      'failed',
      'authorized',
      'refunded',
      'cancelled',
      'canceled',
      'partially_refunded',
      'unknown',
    ];

    for (const state of rejectedOrderStates) {
      await service.printFromPos(data, makeContext({ order: { state } }));
      await service.printFromPos(data, makeContext({ order: { status: state } }));
    }
    for (const payment_status of rejectedPaymentStates) {
      await service.printFromPos(data, makeContext({ order: { payment_status } }));
    }

    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('requires a document ID and never treats missing snapshot data as zero', async () => {
    await service.printFromPos(
      { ...data, orderId: '' },
      makeContext({ order: { id: undefined } }),
    );
    await service.printFromPos(
      data,
      makeContext({ order: { grand_total: undefined } }),
    );

    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('requires matching canonical positive order and document IDs for the opt-in path', async () => {
    const invalidIds: Array<number | string> = [
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      '0',
      '-1',
      '01',
      '1.0',
      'order-41',
      '9007199254740993',
      ' 41 ',
    ];

    for (const id of invalidIds) {
      await service.printFromPos(data, makeContext({ order: { id } }));
      await service.printFromPos({ ...data, orderId: id }, makeContext());
    }
    await service.printFromPos(
      { ...data, orderId: 42 },
      makeContext({ order: { id: 41 } }),
    );

    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('allows absent payment_status when all settlement amounts prove full payment', async () => {
    await service.printFromPos(
      data,
      makeContext({ order: { payment_status: undefined } }),
    );
    await service.printFromPos(
      { ...data, orderId: 42 },
      makeContext({ order: { id: 42, payment_status: null } }),
    );

    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(2);
  });

  it('does not consult POS receipt settings as a prerequisite', async () => {
    await service.printFromPos(data, makeContext());

    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(1);
    expect(gateway.getFormatDetail).toHaveBeenCalledWith('dispatch_ticket');
    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(1);
  });

  it('reads the master format policy fresh on every decision', async () => {
    detail = makeDetail({ auto_print_after_pos_sale: true });
    await service.printFromPos(
      data,
      makeContext({
        counterEnabled: false,
        order: { delivery_type: 'direct_delivery' },
      }),
    );
    detail = makeDetail({ auto_print_after_pos_sale: false });
    await service.printFromPos(
      { ...data, orderId: 42 },
      makeContext({
        counterEnabled: false,
        order: { id: 42, delivery_type: 'direct_delivery' },
      }),
    );

    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(2);
    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(1);
  });

  it('requires an active format and master auto-print enabled', async () => {
    detail = makeDetail({ is_active: false, auto_print_after_pos_sale: true });
    await service.printFromPos(data, makeContext());
    detail = makeDetail({ auto_print: false, auto_print_after_pos_sale: true });
    await service.printFromPos(data, makeContext());

    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(2);
    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('fails closed on a format lookup error', async () => {
    gateway.getFormatDetail.and.returnValue(throwError(() => new Error('offline')));

    const result = await service.printFromPos(data, makeContext());

    expect(result).toBeNull();
    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('preserves the legacy delivery eligibility when the opt-in is false or absent', async () => {
    for (const [index, auto_print_after_pos_sale] of [false, undefined].entries()) {
      detail = makeDetail({ auto_print_after_pos_sale });
      const orderId = 41 + index;
      await service.printFromPos(
        { ...data, orderId },
        makeContext({
          counterEnabled: false,
          order: {
            id: orderId,
            delivery_type: 'home_delivery',
            total_paid: '0',
            remaining_balance: '119.25',
          },
        }),
      );
    }

    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(2);
  });

  it('preserves the legacy counter switch and does not apply the new settlement gate', async () => {
    detail = makeDetail({ auto_print_after_pos_sale: false });
    await service.printFromPos(
      data,
      makeContext({
        counterEnabled: true,
        order: {
          delivery_type: 'direct_delivery',
          total_paid: '0',
          remaining_balance: '119.25',
        },
      }),
    );

    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(1);
  });

  it('suppresses the confirmation origin when POS settlement auto-print is enabled', async () => {
    const result = await service.printFromPos(
      data,
      makeContext({ origin: 'confirmation' }),
    );

    expect(result).toBeNull();
    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(1);
    expect(documentPrint.printViaGateway).not.toHaveBeenCalled();
  });

  it('recuerda que el tiquete de la venta ya salió, aunque pasen los 30 segundos', async () => {
    expect(service.saleTicketPrinted(data.orderId)).toBeFalse();
    await service.printFromPos(data, makeContext());
    expect(service.saleTicketPrinted(data.orderId)).toBeTrue();
  });

  it('deduplicates repeated automatic prints but still allows explicit reprints', async () => {
    await service.printFromPos(data, makeContext());
    const duplicate = await service.printFromPos(data, makeContext());

    expect(duplicate).toBeNull();
    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(1);

    await service.printDispatchTicket(data, 'explicit');
    await service.printDispatchTicket(data, 'explicit');
    expect(documentPrint.printViaGateway).toHaveBeenCalledTimes(3);
  });

  it('serializes explicit reprints through the existing FIFO queue', async () => {
    let releaseFirst: ((value: any) => void) | undefined;
    let calls = 0;
    documentPrint.printViaGateway.and.callFake(() => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(printResult);
    });

    const first = service.printDispatchTicket(data, 'explicit');
    const second = service.printDispatchTicket({ ...data, orderId: 42 }, 'explicit');
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    releaseFirst?.(printResult);
    await Promise.all([first, second]);

    expect(calls).toBe(2);
    expect(documentPrint.printViaGateway.calls.allArgs().map((args) => args[0].documentId))
      .toEqual([41, 42]);
  });

  it('el respaldo local dice variante, caja, adición, nota y peso (V17)', async () => {
    const line = (item: Parameters<typeof dispatchTicketLineTexts>[0]) => ({
      sku: '',
      productName: 'Producto',
      orderedQty: Number(item.quantity),
      dispatchedQty: Number(item.quantity),
      ...dispatchTicketLineTexts(item),
    });
    await service.printDispatchTicket({
      ...data,
      items: [
        line({ quantity: 2, stock_units_consumed: 12 }),
        line({
          quantity: 1,
          variant_attributes: '"Talla: M"',
          order_item_options: [{ option_name: 'Tocineta', note: '<b>poca</b>' }],
          notes: 'Regalo',
        }),
        line({ quantity: 750, products: { stock_uom: { code: 'g', dimension: 'mass' } } }),
      ],
    });
    const body = documentPrint.printViaGateway.calls.mostRecent().args[0].fallbackRequest!.body;
    expect(body).toContain('<div>2 cajas ×6 (12 unidades)</div>');
    expect(body).toContain('<div>Talla: M</div>');
    expect(body).toContain('<div>+ Tocineta — &lt;b&gt;poca&lt;/b&gt;</div>');
    expect(body).toContain('<div>Nota: Regalo</div>');
    expect(body).toContain('>750 g</td>');
  });

  it('el respaldo local de una línea reducida dice la cantidad actual, no la vendida (V17)', () => {
    const grams = { stock_uom: { code: 'g', dimension: 'mass' } };
    const pieces = { stock_uom: { code: 'unit', dimension: 'count' } };
    expect(
      dispatchTicketLineTexts({
        quantity: 500,
        sale_unit_code_snapshot: 'g',
        sale_quantity_snapshot: '750',
        products: grams,
      }).quantityText,
    ).toBe('500 g');
    expect(
      dispatchTicketLineTexts({
        quantity: 12,
        sale_unit_code_snapshot: 'doc',
        sale_quantity_snapshot: '2',
        products: pieces,
      }).quantityText,
    ).toBeUndefined();
  });

  it('el respaldo local recién cobrado no dice docenas con decimales', () => {
    const textOf = (line: Partial<CartItem>) =>
      cartDispatchLineTexts(line as CartItem).quantityText;
    const dozen = {
      sale_unit_code: 'doc',
      sale_unit_dimension: 'count',
      stock_units_per_sale_unit: 12,
    };
    expect(textOf({ ...dozen, quantity: 30 })).toBeUndefined();
    expect(textOf({ ...dozen, quantity: 24 })).toBe('2 doc');
    expect(
      textOf({
        quantity: 250,
        sale_unit_code: 'lb',
        sale_unit_dimension: 'mass',
        stock_units_per_sale_unit: 500,
      }),
    ).toBe('0,5 lb');
  });

  it('el respaldo local de un producto simple sale como siempre (V17)', async () => {
    const simple = { sku: 'A-1', productName: 'Gorra', orderedQty: 1000, dispatchedQty: 1000 };
    await service.printDispatchTicket({ ...data, items: [simple] });
    await service.printDispatchTicket({
      ...data,
      items: [{ ...simple, ...dispatchTicketLineTexts({ quantity: 1000 }) }],
    });
    const [before, after] = documentPrint.printViaGateway.calls
      .allArgs()
      .map(([params]) => params.fallbackRequest!.body);
    expect(after).toBe(before);
    expect(after).toContain('>1000</td>');
  });

  /** Industria → Despachos decide en los envíos; lo demás sigue con el formato. */
  describe('despacho rápido', () => {
    const order = (over: Partial<Order> = {}): Order =>
      ({
        id: 41,
        order_number: 'ORD-41',
        state: 'processing',
        delivery_type: 'home_delivery',
        order_items: [],
        ...over,
      }) as unknown as Order;
    const choose = (ticket_print: string | null, kitchen_mode = 'virtual') =>
      settings.set({ dispatch: { ticket_print }, restaurant: { kitchen_mode } });
    const prints = () => documentPrint.printViaGateway.calls.allArgs().map(([params]) => params);
    /** Contra entrega: con elección, el tiquete no espera el pago. */
    const unpaid = { payment_status: 'pending', total_paid: '0', remaining_balance: '119.25' };

    it('al vender imprime solo con «Al vender» y «Ambos», aunque el formato diga lo contrario', async () => {
      detail = makeDetail({ auto_print: false });
      const orderIds = { never: 1, on_sale: 2, on_dispatch: 3, both: 4 };
      for (const [choice, id] of Object.entries(orderIds)) {
        choose(choice);
        await service.printFromPos({ ...data, orderId: id }, makeContext({ order: { id, ...unpaid } }));
      }
      expect(prints().map((p) => p.documentId)).toEqual([2, 4]);
    });

    it('«Al vender» lleva el mismo identificador desde el POS y desde el detalle; con otro total, otro', async () => {
      choose('on_sale');
      const context = makeContext({ order: unpaid });
      service.holdForSale(data, context);
      // Todavía espera al ticket: cobrar desde otra pantalla no lo adelanta.
      expect(service.saleTicketPrinted(41)).toBeTrue();
      await service.releaseSale(41);
      expect(service.saleTicketPrinted(41)).toBeTrue();
      const { onceId } = prints()[0];
      expect(onceId).toMatch(/^[0-9a-f]{8}-0000-4000-8000-[0-9a-f]{12}$/);
      // La orden releída trae el total como texto o número.
      expect(saleTicketOnceId('41', 119.25)).toBe(onceId);
      expect(saleTicketOnceId(41, '130')).not.toBe(onceId);
      expect(saleTicketOnceId(41, undefined)).toBeUndefined();
      // Cobrarla después con propina no la vuelve otra venta.
      expect(saleTicketOnceId(41, '129.25', '10')).toBe(onceId);
    });

    it('que el de la venta ya salió sobrevive a recargar y no cuenta como el del despacho', async () => {
      choose('both');
      await service.autoPrintDispatchTicket(data, { decided: true, saleTotal: '119.25' });
      const reloaded = TestBed.runInInjectionContext(() => new DispatchTicketPrintService());
      expect(reloaded.saleTicketPrinted(41)).toBeTrue();
      expect(reloaded.dispatchTicketPrinted(41)).toBeFalse();
    });

    it('no imprime una venta anulada ni con el formato inactivo', async () => {
      choose('on_sale');
      await service.printFromPos(data, makeContext({ order: { state: 'cancelled' } }));
      detail = makeDetail({ is_active: false });
      await service.printFromPos(data, makeContext());
      expect(prints()).toEqual([]);
    });

    it('la elección no toca mostrador, recogida ni mesas', async () => {
      choose('never');
      for (const [index, delivery_type] of ['direct_delivery', 'pickup', 'dine_in'].entries()) {
        const id = 41 + index;
        await service.printFromPos({ ...data, orderId: id }, makeContext({ order: { id, delivery_type } }));
      }
      expect(prints().length).toBe(3);
    });

    it('al despachar imprime una vez por remisión, con el nombre del domiciliario', async () => {
      choose('on_dispatch');
      const dispatched = { orderId: 41, noteId: 9, courierName: ' Juan ', order: order() };
      await Promise.all([service.printOnDispatch(dispatched), service.printOnDispatch(dispatched)]);
      expect(prints().length).toBe(1);
      expect(toast.success).toHaveBeenCalledOnceWith('Tiquete de despacho enviado a imprimir');
    });

    it('al despachar pide el tiquete de esa remisión; a mano, el de la orden', async () => {
      choose('on_dispatch');
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      await service.printDispatchTicket(data, 'explicit');
      expect(prints().map((p) => p.documentId)).toEqual(['41:note:9', 41]);
    });

    it('al confirmar la remisión sale su tiquete una vez, con su domiciliario', async () => {
      choose('on_dispatch');
      orders.getOrderById.and.returnValue(of(order()) as never);
      const note = { id: 9, order_id: 41, status: 'confirmed', courier_name: 'Juan' } as DispatchNote;
      await Promise.all([service.printOnConfirm(note), service.printOnConfirm(note)]);
      expect(prints().map((p) => p.documentId)).toEqual(['41:note:9']);
    });

    it('un borrador, una entrada, una reposición anexa o una remisión sin orden no imprimen', async () => {
      choose('on_dispatch');
      const note = { id: 9, order_id: 41, status: 'confirmed' } as DispatchNote;
      const others: Partial<DispatchNote>[] = [
        { status: 'draft' },
        { direction: 'inbound' },
        { reason: 'replacement_shipment', related_dispatch_id: 3 },
        { order_id: undefined },
      ];
      for (const over of others) await service.printOnConfirm({ ...note, ...over });
      expect(orders.getOrderById).not.toHaveBeenCalled();
      expect(prints().length).toBe(0);
    });

    it('varias confirmadas de una vez: un tiquete por remisión', async () => {
      choose('on_dispatch');
      orders.getOrderById.and.callFake((id: string) => of(order({ id: Number(id) as never })) as never);
      await service.printConfirmed([{ id: 9, order_id: 41 }, { id: 10, order_id: 42 }]);
      await service.printConfirmed(undefined);
      expect(prints().map((p) => p.documentId)).toEqual(['41:note:9', '42:note:10']);
    });

    it('repetir «Enviar a despacho» tras recargar no repite el que ya salió, y saca el que faltó', async () => {
      choose('on_dispatch');
      orders.getOrderById.and.returnValue(of(order()) as never);
      await service.printConfirmed([{ id: 9, order_id: 41 }]);
      const reloaded = TestBed.runInInjectionContext(() => new DispatchTicketPrintService());
      await reloaded.printConfirmed([{ id: 9, order_id: 41 }, { id: 10, order_id: 41 }]);
      expect(prints().map((p) => p.documentId)).toEqual(['41:note:9', '41:note:10']);
    });

    it('con el formato apagado no promete el tiquete; sin poder consultarlo, sí', async () => {
      choose('on_dispatch');
      await service.checkFormat();
      expect(service.announcesOnDispatch(order())).toBeTrue();
      detail = makeDetail({ is_active: false });
      await service.checkFormat();
      expect(service.announcesOnDispatch(order())).toBeFalse();
      gateway.getFormatDetail.and.returnValue(throwError(() => ({ status: 0 })));
      await service.checkFormat();
      expect(service.announcesOnDispatch(order())).toBeTrue();
    });

    it('recuerda el tiquete del despacho solo si salió, también al recargar', async () => {
      choose('on_dispatch');
      documentPrint.printViaGateway.and.rejectWith(new Error('Impresora desconectada'));
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      expect(service.dispatchTicketPrinted(41)).toBeFalse();

      documentPrint.printViaGateway.and.resolveTo(printResult);
      await service.printOnDispatch({ orderId: '41', noteId: 10, order: order() });
      await service.autoPrintDispatchTicket({ ...data, orderId: 42 }, { onDispatch: true });
      await service.autoPrintDispatchTicket({ ...data, orderId: 43 });
      const reloaded = TestBed.runInInjectionContext(() => new DispatchTicketPrintService());
      expect([41, 42, 43].map((id) => reloaded.dispatchTicketPrinted(id))).toEqual([true, true, false]);
    });

    it('una remisión no lleva respaldo local: diría las cantidades de toda la orden', async () => {
      choose('on_dispatch');
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      await service.printDispatchTicket(data);
      expect(prints()[0].fallbackRequest).toBeUndefined();
      expect(prints()[1].fallbackRequest).toBeDefined();
    });

    it('«Ambos» desde el detalle: el del despacho sale aunque el de la venta acabe de salir', async () => {
      choose('both');
      await service.autoPrintDispatchTicket(data, { decided: true });
      await service.autoPrintDispatchTicket(data, { decided: true, onDispatch: true });
      await service.autoPrintDispatchTicket(data, { decided: true, onDispatch: true });
      expect(prints().length).toBe(2);
    });

    it('el respaldo escapa el nombre del domiciliario', async () => {
      await service.printDispatchTicket(
        orderDispatchTicketData(order(), { courierName: 'Juan <b>& Cía' }),
      );
      expect(prints()[0].fallbackRequest!.body).toContain('Domiciliario: Juan &lt;b&gt;&amp; Cía</p>');
    });

    it('sin elección, al despachar imprime solo en cocina física', async () => {
      choose(null, 'virtual');
      await service.printOnDispatch({ orderId: 41, noteId: 1, order: order() });
      expect(prints().length).toBe(0);
      choose(null, 'physical');
      await service.printOnDispatch({ orderId: 41, noteId: 2, order: order() });
      expect(prints().length).toBe(1);
    });

    it('«Nunca», «Al vender» y una recogida no imprimen al despachar', async () => {
      const load = jasmine.createSpy('load').and.resolveTo(order());
      choose('never');
      await service.printOnDispatch({ orderId: 41, noteId: 1, order: load });
      choose('on_sale');
      await service.printOnDispatch({ orderId: 41, noteId: 2, order: load });
      expect(load).not.toHaveBeenCalled();
      choose('both');
      await service.printOnDispatch({ orderId: 41, noteId: 3, order: order({ delivery_type: 'pickup' }) });
      expect(prints().length).toBe(0);
    });

    it('«Ambos»: despachar enseguida saca los dos, primero el de la venta', async () => {
      choose('both');
      service.holdForSale(data, makeContext());
      const dispatched = service.printOnDispatch({
        orderId: 41,
        noteId: 9,
        courierName: 'Juan',
        order: order(),
      });
      await Promise.resolve();
      expect(prints().length).toBe(0);
      await service.releaseSale(41, { afterReceipt: true });
      await dispatched;
      expect(prints().length).toBe(2);
      expect(prints().map((p) => p.documentId)).toEqual([41, '41:note:9']);
      expect(new Set(prints().map((p) => p.occasion)).size).toBe(2);
    });

    it('un fallo no lanza y «Reimprimir» lo vuelve a intentar', async () => {
      choose('on_dispatch');
      documentPrint.printViaGateway.and.rejectWith(new Error('Impresora desconectada'));
      await service.printOnDispatch({ orderId: 41, noteId: 9, courierName: 'Juan', order: order() });
      const shown = toast.show.calls.mostRecent().args[0] as {
        action: { label: string; onClick: () => void };
      };
      expect(shown.action.label).toBe('Reimprimir');

      documentPrint.printViaGateway.and.resolveTo(printResult);
      shown.action.onClick();
      await new Promise((resolve) => setTimeout(resolve));
      expect(toast.dismiss).toHaveBeenCalledOnceWith('toast-1');
      expect(prints().at(-1)!.trigger).toBe('explicit');
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    const reprintAction = () =>
      (toast.show.calls.mostRecent().args[0] as { action: { label: string; onClick: () => void } })
        .action;
    const tick = () => new Promise((resolve) => setTimeout(resolve));

    it('«Reimprimir» el de la venta cuenta como el suyo: cobrarla después no saca otro', async () => {
      choose('on_sale');
      const attempts = [
        async () => {
          service.holdForSale(data, makeContext());
          await service.releaseSale(41, { afterReceipt: true });
        },
        () =>
          service
            .autoPrintDispatchTicket(data, { decided: true, saleTotal: '119.25' })
            .catch(() => undefined),
      ];
      for (const attempt of attempts) {
        localStorage.clear();
        documentPrint.printViaGateway.and.rejectWith(new Error('Impresora desconectada'));
        await attempt();
        expect(service.saleTicketPrinted(41)).toBeFalse();
        documentPrint.printViaGateway.and.resolveTo(printResult);
        reprintAction().onClick();
        await tick();
        expect(prints().at(-1)!.trigger).toBe('explicit');
        expect(service.saleTicketPrinted(41)).toBeTrue();
      }
    });

    it('si la impresión no devuelve nada ofrece «Reimprimir», también al reimprimir', async () => {
      choose('on_dispatch');
      documentPrint.printViaGateway.and.resolveTo(null);
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      expect(reprintAction().label).toBe('Reimprimir');
      reprintAction().onClick();
      await tick();
      expect(toast.show).toHaveBeenCalledTimes(2);
      expect(prints().length).toBe(2);
    });

    it('sin red para consultar el formato también avisa; con 403 calla', async () => {
      choose('on_dispatch');
      documentPrint.printViaGateway.and.resolveTo(null);
      gateway.getFormatDetail.and.returnValue(throwError(() => ({ status: 0 })));
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      expect(toast.show).toHaveBeenCalledTimes(1);

      gateway.getFormatDetail.and.returnValue(throwError(() => ({ status: 403 })));
      await service.printOnDispatch({ orderId: 41, noteId: 10, order: order() });
      expect(toast.show).toHaveBeenCalledTimes(1);
      expect(prints().length).toBe(1);
    });

    it('la memoria del despacho va por remisión; finalizar sigue mirando la orden', async () => {
      choose('on_dispatch');
      await service.printOnDispatch({ orderId: 41, noteId: 9, order: order() });
      expect(service.dispatchTicketPrinted(41, 9)).toBeTrue();
      expect(service.dispatchTicketPrinted(41, 10)).toBeFalse();
      expect(service.dispatchTicketPrinted(41)).toBeTrue();
    });

    it('si nadie suelta la venta, su tiquete sale solo', async () => {
      choose('on_sale');
      jasmine.clock().install();
      try {
        service.holdForSale(data, makeContext());
        jasmine.clock().tick(59_999);
        expect(service.hasHeldSale(41)).toBeTrue();
        jasmine.clock().tick(1);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(prints().length).toBe(1);
      } finally {
        jasmine.clock().uninstall();
      }
    });
  });
});
