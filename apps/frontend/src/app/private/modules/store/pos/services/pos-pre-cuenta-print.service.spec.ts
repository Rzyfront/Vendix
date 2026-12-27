import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { PosPreCuentaPrintService } from './pos-pre-cuenta-print.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { CartState } from './pos-cart.service';
import { PosTicketService } from './pos-ticket.service';
import type { TicketData } from '../models/ticket.model';

/**
 * QUI-1080 — la pre-cuenta imprime la línea pesada en su unidad ("300 g")
 * y la línea por unidad igual que siempre ("2").
 *
 * QUI-1324 — el carrito sin orden imprime el TIQUETE POS «Pre-cuenta»
 * (`PosTicketService.printPreBillTicket`); con orden, el tiquete de la orden.
 */
describe('PosPreCuentaPrintService — cantidad por línea (QUI-1080)', () => {
  let service: PosPreCuentaPrintService;
  let posTicket: jasmine.SpyObj<PosTicketService>;
  let tipPolicy: ReturnType<typeof signal<unknown>>;

  beforeEach(() => {
    posTicket = jasmine.createSpyObj<PosTicketService>('PosTicketService', ['printOrderTicket', 'printPreBillTicket']);
    posTicket.printPreBillTicket.and.resolveTo();
    posTicket.printOrderTicket.and.resolveTo({ documents: 1, pages: 1, copies: 1, format: 'thermal_80' });
    tipPolicy = signal<unknown>({ suggested: null });
    TestBed.configureTestingModule({
      providers: [
        PosPreCuentaPrintService,
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
        { provide: DocumentPrintService, useValue: { print: () => Promise.resolve() } },
        { provide: AuthFacade, useValue: { user: signal({ first_name: 'Ana', last_name: 'Pérez' }) } },
        { provide: StoreSettingsFacade, useValue: { tipPolicy } },
        { provide: PosTicketService, useValue: posTicket },
      ],
    });
    service = TestBed.inject(PosPreCuentaPrintService);
  });

  const cart = (items: unknown[], extra: Record<string, unknown> = {}): CartState =>
    ({
      items,
      customer: null,
      summary: { subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0 },
      linkedOrderId: null,
      ...extra,
    }) as unknown as CartState;

  /** Cantidad tal como la imprime el renderer del tiquete POS. */
  const qtyOf = (ticket: TicketData): string[] =>
    ticket.items.map((item) =>
      item.saleUnitCode && item.saleQuantity != null
        ? `${item.saleQuantity.toLocaleString('es-CO', { maximumFractionDigits: 3 })} ${item.saleUnitCode}`
        : String(item.quantity),
    );

  const qtyCells = (html: string): string[] => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(doc.querySelectorAll('td.qty')).map((td) => td.textContent!.trim());
  };

  it('línea pesada en gramos: "300 g" con precio por kg', () => {
    const ticket = service.buildTicketData(
      cart([
        {
          product: { name: 'Carne' },
          quantity: 300,
          sale_unit_code: 'g',
          stock_units_per_sale_unit: 1,
          price_unit_code: 'kg',
          totalPrice: 7500,
        },
      ]),
    );
    expect(qtyOf(ticket)).toEqual(['300 g']);
    expect(ticket.items[0].priceUnitCode).toBe('kg');
  });

  it('28A: 2 docenas se imprimen "2 docena", no "24"', () => {
    const ticket = service.buildTicketData(
      cart([
        {
          product: { name: 'Huevos' },
          quantity: 24,
          sale_unit_code: 'docena',
          stock_units_per_sale_unit: 12,
          sale_unit_dimension: 'count',
          totalPrice: 12000,
        },
      ]),
    );
    expect(qtyOf(ticket)).toEqual(['2 docena']);
  });

  it('QUI-1096: producto de balanza antiguo pesado 0,3 kg imprime "0,3 kg", no "1"', () => {
    const ticket = service.buildTicketData(
      cart([
        {
          product: { name: 'Queso' },
          quantity: 1,
          is_weight_product: true,
          weight: 0.3,
          weight_unit: 'kg',
          totalPrice: 7500,
        },
      ]),
    );
    expect(qtyOf(ticket)).toEqual(['0,3 kg']);
  });

  it('línea por unidad: "2", igual que antes', () => {
    const ticket = service.buildTicketData(
      cart([{ product: { name: 'Gaseosa' }, quantity: 2, totalPrice: 6000 }]),
    );
    expect(qtyOf(ticket)).toEqual(['2']);
    expect(ticket.items[0].saleUnitCode).toBeUndefined();
  });

  describe('QUI-1324 — Imprimir ticket', () => {
    const items = [
      {
        id: 'l1',
        product: { name: 'Hamburguesa', sku: 'HB-1' },
        quantity: 2,
        finalPrice: 29750,
        totalPrice: 59500,
        taxAmount: 9500,
        option_labels: ['Sin cebolla'],
      },
    ];
    const summary = { subtotal: 50000, discountAmount: 2000, taxAmount: 9500, total: 57500, withholdingAmount: 0 };

    it('carrito sin orden: imprime el tiquete POS «Pre-cuenta» con los datos del carrito', async () => {
      await service.printTicket(cart(items, { summary }));

      expect(posTicket.printOrderTicket).not.toHaveBeenCalled();
      expect(posTicket.printPreBillTicket).toHaveBeenCalledTimes(1);
      const ticket = posTicket.printPreBillTicket.calls.mostRecent().args[0];
      expect(ticket.preBill).toBeTrue();
      expect(ticket.id).toBe('');
      expect(ticket.electronicInvoice).toBeUndefined();
      expect(ticket.items[0]).toEqual(jasmine.objectContaining({
        name: 'Hamburguesa', sku: 'HB-1', quantity: 2, unitPrice: 29750, totalPrice: 59500, tax: 9500,
      }));
      expect(ticket.subtotal).toBe(50000);
      expect(ticket.discount).toBe(2000);
      expect(ticket.tax).toBe(9500);
      expect(ticket.total).toBe(57500);
      expect(ticket.cashier).toBe('Ana Pérez');
      expect(ticket.customer?.name).toBe('Consumidor Final');
      expect(ticket.suggestedTip).toBeUndefined();
      expect(ticket.withholding).toBeUndefined();
    });

    it('carrito espejo de una orden: imprime por el camino del detalle de la orden', async () => {
      await service.printTicket(cart(items, { summary, linkedOrderId: 4312 }));

      expect(posTicket.printOrderTicket).toHaveBeenCalledOnceWith(4312);
      expect(posTicket.printPreBillTicket).not.toHaveBeenCalled();
    });

    it('carrito espejo con cambios sin guardar: imprime la pre-cuenta del carrito, no la orden guardada', async () => {
      const edited = [{ ...items[0], quantity: 3, totalPrice: 89250 }];
      await service.printTicket(cart(edited, { summary, linkedOrderId: 4312, hasUnsavedChanges: true }));

      expect(posTicket.printOrderTicket).not.toHaveBeenCalled();
      expect(posTicket.printPreBillTicket).toHaveBeenCalledTimes(1);
      const ticket = posTicket.printPreBillTicket.calls.mostRecent().args[0];
      expect(ticket.preBill).toBeTrue();
      expect(ticket.items[0]).toEqual(
        jasmine.objectContaining({ name: 'Hamburguesa', quantity: 3, totalPrice: 89250 }),
      );
    });

    it('carrito espejo guardado (hasUnsavedChanges false): imprime la orden', async () => {
      await service.printTicket(cart(items, { summary, linkedOrderId: 4312, hasUnsavedChanges: false }));

      expect(posTicket.printOrderTicket).toHaveBeenCalledOnceWith(4312);
      expect(posTicket.printPreBillTicket).not.toHaveBeenCalled();
    });

    it('mantiene la propina sugerida sobre productos brutos (subtotal + impuestos)', () => {
      tipPolicy.set({ suggested: { type: 'percentage', value: 10 } });
      const ticket = service.buildTicketData(cart(items, { summary }));
      expect(ticket.suggestedTip).toEqual({ label: 'Propina sugerida (10%)', amount: 5950 });
    });

    it('con descuento, la propina sugerida sale del bruto antes del descuento, como el cobro', () => {
      tipPolicy.set({ suggested: { type: 'percentage', value: 10 } });
      const discounted = {
        subtotal: 35000, taxAmount: 5130, discountAmount: 3000, grossBeforeDiscount: 40700, total: 37130, itemCount: 2, totalItems: 4,
      };
      const ticket = service.buildTicketData(cart(items, { summary: discounted }));
      expect(ticket.suggestedTip).toEqual({ label: 'Propina sugerida (10%)', amount: 4070 });
    });

    it('orden guardada con cambios sin guardar: la propina sugerida usa el IVA ya rebajado, como su cobro', () => {
      tipPolicy.set({ suggested: { type: 'percentage', value: 10 } });
      const discounted = {
        subtotal: 30000, taxAmount: 5130, discountAmount: 3000, grossBeforeDiscount: 35700, total: 32130, itemCount: 1, totalItems: 3,
      };
      const ticket = service.buildTicketData(cart(items, { linkedOrderId: 7, summary: discounted }));
      expect(ticket.suggestedTip).toEqual({ label: 'Propina sugerida (10%)', amount: 3513 });
    });

    it('descuenta la retención del TOTAL y la imprime aparte', () => {
      const ticket = service.buildTicketData(
        cart(items, { summary: { ...summary, withholdingAmount: 1250 } }),
      );
      expect(ticket.withholding).toBe(1250);
      expect(ticket.total).toBe(56250);
    });

    it('lleva el cliente y su documento', () => {
      const ticket = service.buildTicketData(
        cart(items, { summary, customer: { name: 'Laura Gómez', document_number: '1020' } }),
      );
      expect(ticket.customer).toEqual({ name: 'Laura Gómez', taxId: '1020' });
    });

    it('lleva las adiciones de la línea', () => {
      const ticket = service.buildTicketData(cart(items, { summary }));
      expect(ticket.items[0].addons).toEqual(['Sin cebolla']);
    });
  });

  it('la pre-cuenta de estaciones imprime la cantidad numérica', async () => {
    const spy = spyOn(TestBed.inject(DocumentPrintService), 'print').and.resolveTo(
      undefined as never,
    );
    await service.printPreCuentaDoc({
      lines: [{ qty: 3, name: 'Arepa', total: 9000 }],
      subtotal: 9000,
      discount: 0,
      taxAmount: 0,
      withholding: 0,
      total: 9000,
    });
    const body = String(spy.calls.mostRecent().args[0].body);
    expect(qtyCells(body)).toEqual(['3 x']);
  });

  it('en 58 mm los montos de millones no se salen del papel ni se parten', async () => {
    const spy = spyOn(TestBed.inject(DocumentPrintService), 'print').and.resolveTo(undefined as never);
    spyOn(TestBed.inject(CurrencyFormatService), 'format').and.callFake(
      (n) => `$${Number(n).toLocaleString('es-CO')}`,
    );
    const render = async (amount: number): Promise<HTMLElement> => {
      await service.printPreCuentaDoc({
        lines: [{ qty: 1, name: 'Botella de aguardiente antioqueño', total: amount }],
        subtotal: amount,
        discount: amount,
        taxAmount: 0,
        withholding: 0,
        total: amount,
        payments: [{ label: 'Anticipo', method: 'Transferencia', amount }],
        due: amount,
      });
      const job = spy.calls.mostRecent().args[0];
      const host = document.createElement('div');
      host.style.width = '48mm';
      host.innerHTML = `<style>${job.styles}</style>${job.body}`;
      document.body.appendChild(host);
      return host;
    };
    for (const amount of [26000, 9999999, 99999999]) {
      const host = await render(amount);
      const right = host.getBoundingClientRect().right + 0.5;
      const cells = Array.from(host.querySelectorAll<HTMLElement>('td.amount'));
      expect(cells.length).toBe(7);
      for (const cell of cells) {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const rects = Array.from(range.getClientRects());
        expect(rects.length).withContext(`${amount}`).toBe(1);
        expect(rects[0].right).withContext(`${amount}`).toBeLessThanOrEqual(right);
      }
      // El nombre conserva espacio para leerse.
      const name = host.querySelector<HTMLElement>('td.qty + td')!;
      expect(name.offsetWidth).withContext(`${amount}`).toBeGreaterThanOrEqual(60);
      host.remove();
    }
  });

  describe('QUI-1169 — anticipo, abonos y saldo', () => {
    const printed = async (extra: Record<string, unknown>): Promise<string> => {
      const spy = spyOn(TestBed.inject(DocumentPrintService), 'print').and.resolveTo(undefined as never);
      await service.printPreCuentaDoc({
        lines: [{ qty: 1, name: 'Botella', total: 500000 }],
        subtotal: 500000,
        discount: 0,
        taxAmount: 0,
        withholding: 0,
        total: 500000,
        ...extra,
      });
      return String(spy.calls.mostRecent().args[0].body);
    };

    it('imprime el anticipo con su método, el abono y el saldo por pagar', async () => {
      const body = await printed({
        payments: [
          { label: 'Anticipo', method: 'Nequi', amount: 200000 },
          { label: 'Abono', method: 'Efectivo', amount: 50000 },
        ],
        due: 250000,
      });
      expect(body).toContain('Anticipo (Nequi)');
      expect(body).toContain('-$200000');
      expect(body).toContain('Abono (Efectivo)');
      expect(body).toContain('SALDO POR PAGAR');
      expect(body).toContain('$250000');
      expect(body).not.toContain('PAGADO<');
    });

    it('con todo pagado dice «PAGADO»', async () => {
      const body = await printed({ payments: [{ label: 'Anticipo', method: 'Efectivo', amount: 500000 }], due: 0 });
      expect(body).toContain('>PAGADO<');
      expect(body).not.toContain('SALDO POR PAGAR');
    });

    it('no regresión: sin pagos ni saldo (POS y mesa) no agrega el bloque', async () => {
      const body = await printed({});
      expect(body).not.toContain('SALDO POR PAGAR');
      expect(body).not.toContain('PAGADO');
    });
  });
});
