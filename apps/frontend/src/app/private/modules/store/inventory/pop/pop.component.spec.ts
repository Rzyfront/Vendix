import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';

import { PopComponent } from './pop.component';
import { PopCartService } from './services/pop-cart.service';
import { PurchaseOrdersService } from '../services';
import { ProductsService } from '../../products/services/products.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PurchaseTaxConfirmService } from '../../../../../shared/components/purchase-tax-confirm-modal';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { VexiUiHostRegistry } from '../../../../../core/services/vexi-ui-host.registry';
import { BulkUploadLogService } from '../../bulk-uploads/services/bulk-upload-log.service';
import { UomService } from '../services/uom.service';
import type {
  InvoiceMatchResult,
  InvoiceScanResult,
  MatchedLineItem,
} from './interfaces/invoice-scanner.interface';

/**
 * QUI-855 — puntos de entrada reales de `PopComponent`, con el carrito, el
 * backend y el toast sustituidos. Se ejecutan los métodos del componente; el
 * template no se monta.
 */
describe('PopComponent — QUI-855 puntos de entrada', () => {
  let cart: any;
  let poService: { createPurchaseOrder: jasmine.Spy };
  let toast: { success: jasmine.Spy; warning: jasmine.Spy; error: jasmine.Spy; info: jasmine.Spy };
  let component: PopComponent;
  let bulkLog: { register: jasmine.Spy };
  let taxConfirm: { askHasVat: jasmine.Spy };

  function makeState(over: Record<string, unknown> = {}): any {
    return {
      items: [{ id: 'a', tax_rate: null, tax_needs_review: true }],
      has_vat: true,
      supplierId: 1,
      locationId: 1,
      ...over,
    };
  }

  beforeEach(() => {
    cart = {
      currentState: makeState(),
      cartState$: of(makeState()),
      setDiscountAmount: jasmine.createSpy('setDiscountAmount'),
      setScanAttachment: jasmine.createSpy('setScanAttachment'),
      setHasVat: jasmine.createSpy('setHasVat'),
      setSupplier: jasmine.createSpy('setSupplier'),
      setOrderDate: jasmine.createSpy('setOrderDate'),
      setNotes: jasmine.createSpy('setNotes'),
      addToCart: jasmine.createSpy('addToCart').and.returnValue(of(null)),
    };
    poService = { createPurchaseOrder: jasmine.createSpy('createPurchaseOrder').and.returnValue(of({})) };
    toast = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    taxConfirm = { askHasVat: jasmine.createSpy('askHasVat').and.returnValue(of(null)) };
    bulkLog = { register: jasmine.createSpy('register').and.returnValue(of(true)) };
    TestBed.configureTestingModule({
      providers: [
        { provide: PopCartService, useValue: cart },
        { provide: PurchaseOrdersService, useValue: poService },
        { provide: ProductsService, useValue: {} },
        { provide: ActivatedRoute, useValue: { paramMap: of({ get: () => null }) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: PurchaseTaxConfirmService, useValue: taxConfirm },
        { provide: AuthFacade, useValue: { getUserId: () => 1 } },
        { provide: StoreSettingsFacade, useValue: { settings: () => null } },
        { provide: DispatchNotesService, useValue: {} },
        { provide: VexiUiHostRegistry, useValue: { register: () => undefined, unregister: () => undefined } },
        { provide: BulkUploadLogService, useValue: bulkLog },
        // QUI-1017 — catálogo UoM del bloqueo de «Crear + Recibir».
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
      ],
    });
    TestBed.overrideComponent(PopComponent, { set: { template: '', imports: [] } });
    component = TestBed.createComponent(PopComponent).componentInstance;
  });

  describe('bloqueo por impuesto sin confirmar (has_vat)', () => {
    it('onOrderConfirmed no llama al backend y avisa «Confirma el impuesto de 1 línea»', () => {
      component.onOrderConfirmed();
      expect(poService.createPurchaseOrder).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith('Confirma el impuesto de 1 línea');
      expect(component.isProcessingOrder()).toBeFalse();
    });

    it('con varias líneas pluraliza', () => {
      cart.currentState = makeState({
        items: [
          { id: 'a', tax_needs_review: true },
          { id: 'b', tax_error: 'combinación inválida' },
          { id: 'c' },
        ],
      });
      component.onOrderConfirmed();
      expect(toast.warning).toHaveBeenCalledWith('Confirma el impuesto de 2 líneas');
    });

    it('«Crear orden» y «Crear + Recibir» no abren el wizard', () => {
      component.onSubmitOrder();
      component.onCreateAndReceive();
      expect(component.showOrderConfirmModal()).toBeFalse();
      expect(toast.warning).toHaveBeenCalledTimes(2);
    });

    it('onSaveAsDraft con línea sin confirmar no crea la OC y avisa', () => {
      component.onSaveAsDraft();
      expect(poService.createPurchaseOrder).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith('Confirma el impuesto de 1 línea');
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('onSaveAsDraft con has_vat apagado sí crea el borrador', () => {
      cart.currentState = makeState({
        has_vat: false,
        orderDate: new Date('2026-09-20'),
        summary: { subtotal: 10, taxAmount: 0, tax_amount: 0, total: 10, grandTotal: 10 },
        items: [
          {
            id: 'a',
            product: { id: 1 },
            quantity: 1,
            unit_cost: 10,
            tax_rate: null,
            tax_needs_review: true,
          },
        ],
      });
      cart.clearCart = jasmine.createSpy('clearCart').and.returnValue(of(null));
      component.onSaveAsDraft();
      expect(poService.createPurchaseOrder).toHaveBeenCalledTimes(1);
    });

    it('declarada sin IVA NO bloquea: el wizard abre sin preguntar', () => {
      cart.currentState = makeState({ has_vat: false, vat_declared: true });
      component.onSubmitOrder();
      expect(component.showOrderConfirmModal()).toBeTrue();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(taxConfirm.askHasVat).not.toHaveBeenCalled();
    });

    describe('nadie dijo si lleva IVA', () => {
      beforeEach(() => {
        cart.currentState = makeState({ has_vat: false });
        cart.setHasVat.and.callFake((v: boolean) => {
          cart.currentState = { ...cart.currentState, has_vat: v, vat_declared: true };
        });
      });

      it('«Crear orden» y «Crear + Recibir» preguntan; cerrar sin responder no avanza', () => {
        component.onSubmitOrder();
        component.onCreateAndReceive();
        expect(taxConfirm.askHasVat).toHaveBeenCalledTimes(2);
        expect(cart.setHasVat).not.toHaveBeenCalled();
        expect(component.showOrderConfirmModal()).toBeFalse();
      });

      it('confirmar el wizard también pregunta y no crea la orden', () => {
        component.onOrderConfirmed();
        expect(taxConfirm.askHasVat).toHaveBeenCalledTimes(1);
        expect(poService.createPurchaseOrder).not.toHaveBeenCalled();
      });

      it('«No lleva IVA» lo guarda y abre el wizard', () => {
        taxConfirm.askHasVat.and.returnValue(of(false));
        component.onSubmitOrder();
        expect(cart.setHasVat).toHaveBeenCalledOnceWith(false);
        expect(component.showOrderConfirmModal()).toBeTrue();
      });

      it('«Sí» con líneas sin tasa pide la tasa; con tasa, abre el wizard', () => {
        taxConfirm.askHasVat.and.returnValue(of(true));
        component.onSubmitOrder();
        expect(component.showOrderConfirmModal()).toBeFalse();
        expect(toast.warning).toHaveBeenCalledOnceWith('Confirma el impuesto de 1 línea');

        cart.currentState = makeState({ has_vat: false, items: [{ id: 'a', tax_rate: 19 }] });
        component.onSubmitOrder();
        expect(component.showOrderConfirmModal()).toBeTrue();
      });

      it('en celular, «Sí» con líneas sin tasa abre el carrito', () => {
        // Vista gráfica en celular: el carrito vive en su propia ventana.
        Object.defineProperty(component, 'usesMobileCart', { value: () => true });
        taxConfirm.askHasVat.and.returnValue(of(true));
        component.onSubmitOrder();
        expect(component.showCartModal()).toBeTrue();
      });
    });

    it('sin líneas pendientes no bloquea aunque has_vat esté encendido', () => {
      cart.currentState = makeState({ items: [{ id: 'a', tax_rate: 19 }] });
      component.onSubmitOrder();
      expect(component.showOrderConfirmModal()).toBeTrue();
    });
  });

  describe('descuento general de la precarga → carrito', () => {
    const scan = (over: Partial<InvoiceScanResult> = {}): InvoiceScanResult =>
      ({
        supplier: { name: 'P' },
        invoice_number: 'F1',
        invoice_date: '2026-09-20',
        prices_include_tax: true,
        line_items: [],
        subtotal: 0,
        tax_amount: 0,
        total: 0,
        confidence: 1,
        discount_amount: 10000,
        discount_amount_printed: 11900,
        ...over,
      }) as InvoiceScanResult;
    const taxedLine = {
      description: 'x',
      quantity: 1,
      unit_price: 100000,
      unit_price_gross: 119000,
      total: 119000,
      tax_rate: 0.19,
      taxes: [{ tax_type: 'iva', tax_rate: 19, calc_mode: 'percent', fixed_amount_per_unit: null, amount_override: null }],
      match_status: 'new',
      candidates: [],
    } as unknown as MatchedLineItem;
    const confirm = (s: InvoiceScanResult) =>
      component.onInvoiceScanConfirmed({
        scanResult: s,
        matchResult: {} as InvoiceMatchResult,
        editedItems: [taxedLine],
      });

    it('línea multi-impuesto: el carrito recibe el impreso (11.900), la misma cifra del modal', () => {
      confirm(scan());
      expect(cart.setDiscountAmount).toHaveBeenCalledOnceWith(11900);
    });

    it('descuento editado a 0: el carrito recibe 0 (no los 10.000 netos)', () => {
      confirm(scan({ discount_amount: 0, discount_amount_printed: 0 }));
      expect(cart.setDiscountAmount).toHaveBeenCalledOnceWith(0);
    });

    it('escaneo sin descuento (cifras null): no pisa el descuento tecleado en el carrito', () => {
      confirm(scan({ discount_amount: null, discount_amount_printed: null }));
      expect(cart.setDiscountAmount).not.toHaveBeenCalled();
    });
  });

  /**
   * QUI-845 (devolución QA, punto 3) — el proveedor recién creado desde el
   * quick-create del escáner debe aparecer con su nombre en el selector del
   * POP sin recargar; uno que el header ya conoce no se duplica.
   */
  describe('QUI-845 — proveedor del escáner en el header del POP', () => {
    let header: {
      suppliers: jasmine.Spy;
      addSupplier: jasmine.Spy;
      refreshSuppliers: jasmine.Spy;
    };
    const confirmWith = (supplierId: number | null, supplier?: { id: number; name: string; code?: string } | null) =>
      component.onInvoiceScanConfirmed({
        scanResult: { line_items: [] } as unknown as InvoiceScanResult,
        matchResult: {} as InvoiceMatchResult,
        editedItems: [],
        supplierId,
        supplier,
      });

    beforeEach(() => {
      header = {
        suppliers: jasmine.createSpy('suppliers').and.returnValue([{ id: 7, name: 'Existente' }]),
        addSupplier: jasmine.createSpy('addSupplier'),
        refreshSuppliers: jasmine.createSpy('refreshSuppliers').and.returnValue(of(undefined)),
      };
      spyOnProperty(component, 'header', 'get').and.returnValue(header as any);
    });

    it('proveedor recién creado en el escáner: el header lo agrega y refresca, y el carrito queda con él', () => {
      confirmWith(131, { id: 131, name: 'QA845 SAS', code: 'QA845' });
      expect(header.addSupplier).toHaveBeenCalledOnceWith({ id: 131, name: 'QA845 SAS', code: 'QA845' });
      expect(header.refreshSuppliers).toHaveBeenCalledTimes(1);
      expect(cart.setSupplier).toHaveBeenCalledOnceWith(131);
    });

    it('proveedor existente en el header: no se agrega ni se duplica', () => {
      confirmWith(7, { id: 7, name: 'Existente' });
      expect(header.addSupplier).not.toHaveBeenCalled();
      expect(header.refreshSuppliers).not.toHaveBeenCalled();
      expect(cart.setSupplier).toHaveBeenCalledOnceWith(7);
    });

    it('sin proveedor (quick-create cancelado): no toca el header ni el carrito', () => {
      confirmWith(null, null);
      expect(header.addSupplier).not.toHaveBeenCalled();
      expect(header.refreshSuppliers).not.toHaveBeenCalled();
      expect(cart.setSupplier).not.toHaveBeenCalled();
    });
  });

  /**
   * QUI-942 — carga masiva con costos en 0: la OC sale con total 0 y el pago
   * inmediato se enviaba con `amount: 0` (400). El fallo dejaba el modal en
   * blanco con «Confirmar» habilitado y el carrito vacío, y el segundo clic
   * creaba una OC sin proveedor/bodega/líneas (otro 400).
   */
  describe('QUI-942 — compra de total 0 y resultado parcial', () => {
    let po: Record<string, jasmine.Spy>;

    function lineState(total: number): any {
      return makeState({
        has_vat: false,
        vat_declared: true,
        orderDate: new Date('2026-10-13'),
        summary: { subtotal: total, tax_amount: 0, total },
        items: [{ id: 'a', product: { id: 7 }, quantity: 3, unit_cost: total / 3, tax_rate: 0 }],
      });
    }

    function confirmCreateAndPay(): void {
      component.confirmOrderAction = 'create-receive';
      component.ackReceive.set(false);
      component.paymentPlan.set({
        payment_plan: 'immediate',
        down_payment_amount: 0,
        payment_installments: [],
      });
      component.onOrderConfirmed();
    }

    beforeEach(() => {
      po = poService as unknown as Record<string, jasmine.Spy>;
      cart.clearCart = jasmine.createSpy('clearCart').and.returnValue(of(null));
      po['createPurchaseOrder'].and.returnValue(
        of({ success: true, data: { id: 774, order_number: 'PO-774', total_amount: 0, status: 'draft' } }),
      );
      po['approvePurchaseOrder'] = jasmine
        .createSpy('approvePurchaseOrder')
        .and.callFake((id: number) => of({ success: true, data: { id, order_number: 'PO-774', total_amount: 0, status: 'approved' } }));
      po['registerPurchaseOrderPayment'] = jasmine
        .createSpy('registerPurchaseOrderPayment')
        .and.returnValue(of({ success: true, data: {} }));
      po['getPurchaseOrderById'] = jasmine
        .createSpy('getPurchaseOrderById')
        .and.returnValue(of({ success: true, data: { status: 'approved' } }));
    });

    it('T37.5: avisa cuando la compra no cambió impuestos de productos', () => {
      const tax_warning = 'La compra no cambió los impuestos de «Arroz»';
      po['createPurchaseOrder'].and.returnValue(
        of({ success: true, data: { id: 774, order_number: 'PO-774', total_amount: 0, status: 'draft', tax_warning } }),
      );
      cart.currentState = lineState(0);
      confirmCreateAndPay();

      expect(toast.warning).toHaveBeenCalledWith(tax_warning);
      expect(component.orderResult()?.id).toBe(774);
    });

    it('total 0 con pago inmediato: no registra pago, termina con éxito y marca el pago como omitido', () => {
      cart.currentState = lineState(0);
      confirmCreateAndPay();

      expect(po['createPurchaseOrder']).toHaveBeenCalledTimes(1);
      expect(po['registerPurchaseOrderPayment']).not.toHaveBeenCalled();
      const result = component.orderResult();
      expect(result?.id).toBe(774);
      expect(result?.failedStage).toBeUndefined();
      expect(result?.stages?.find((s) => s.name === 'pay')?.status).toBe('skipped');
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith(
        'La orden quedó con total $0: no se registró ningún pago.',
        undefined,
        6000,
      );
      expect(result?.notice).toBe('La orden quedó con total $0: no se registró ningún pago.');
      expect(component.isProcessingOrder()).toBeFalse();
    });

    it('total > 0 con pago inmediato: sigue registrando el pago por el total (comportamiento previo)', () => {
      cart.currentState = lineState(30000);
      po['approvePurchaseOrder'].and.callFake((id: number) =>
        of({ success: true, data: { id, order_number: 'PO-775', total_amount: 30000, status: 'approved' } }),
      );
      confirmCreateAndPay();

      expect(po['registerPurchaseOrderPayment']).toHaveBeenCalledTimes(1);
      expect(po['registerPurchaseOrderPayment'].calls.mostRecent().args[0]).toBe(774);
      expect(po['registerPurchaseOrderPayment'].calls.mostRecent().args[1].amount).toBe(30000);
      expect(component.orderResult()?.stages?.find((s) => s.name === 'pay')?.status).toBe('success');
      expect(component.orderResult()?.notice).toBeUndefined();
    });

    it('carrito vacío: avisa y no envía una OC sin proveedor, bodega ni líneas', () => {
      cart.currentState = makeState({ items: [], supplierId: null, locationId: null });
      confirmCreateAndPay();

      expect(po['createPurchaseOrder']).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith(
        'El pedido está vacío: agrega productos antes de crear la orden.',
      );
      expect(component.isProcessingOrder()).toBeFalse();
    });

    it('cerrar el checkout tras un resultado parcial lo limpia para la próxima apertura', () => {
      component.orderResult.set({ id: 774, total: 0, orderNumber: 'PO-774', failedStage: 'pay' });
      component.orderError.set('x');
      component.showOrderConfirmModal.set(true);

      component.onCheckoutCancelled();

      expect(component.showOrderConfirmModal()).toBeFalse();
      expect(component.orderResult()).toBeNull();
      expect(component.orderError()).toBeNull();
    });

    it('«Ver orden» tras fallar la recepción vacía el carrito y suelta la OC pendiente (sin segunda OC)', () => {
      const router = TestBed.inject(Router);
      const navigate = spyOn(router, 'navigate').and.returnValue(Promise.resolve(true));
      component.pendingReceptionOrder.set({ id: 774 } as any);
      component.orderResult.set({ id: 774, total: 0, orderNumber: 'PO-774', failedStage: 'receive' });

      component.onPartialViewOrder();

      expect(cart.clearCart).toHaveBeenCalledTimes(1);
      expect(component.pendingReceptionOrder()).toBeNull();
      expect(navigate).toHaveBeenCalledWith(['/admin/orders/purchase-orders', 774]);
    });

    it('«Ver orden» tras fallar el pago navega igual que antes (el carrito ya se vació al crear)', () => {
      const router = TestBed.inject(Router);
      const navigate = spyOn(router, 'navigate').and.returnValue(Promise.resolve(true));
      component.orderResult.set({ id: 774, total: 0, orderNumber: 'PO-774', failedStage: 'pay' });
      component.onPartialViewOrder();
      expect(navigate).toHaveBeenCalledWith(['/admin/orders/purchase-orders', 774]);
      expect(cart.clearCart).not.toHaveBeenCalled();
    });

    it('cerrar el checkout NO borra un éxito pleno (lo muestra su propio modal)', () => {
      component.orderResult.set({ id: 774, total: 0, orderNumber: 'PO-774' });
      component.onCheckoutCancelled();
      expect(component.orderResult()?.id).toBe(774);
    });
  });

  /**
   * ia-cargas F3 — una factura de más de 100 líneas nuevas se precarga
   * completa y la OC sale ENTERA: las líneas se resuelven con `resolve-lines`
   * de a 100 en serie y `create` recibe todas con su product_id.
   */
  describe('ia-cargas F3 — factura de más de 100 líneas', () => {
    const N = 130;
    const scanLine = (i: number) =>
      ({
        description: `Producto ${i + 1}`,
        quantity: 1,
        unit_price: 1000,
        total: 1000,
        tax_rate: 0,
        match_status: 'new',
        candidates: [],
      }) as unknown as MatchedLineItem;
    const cartLine = (i: number) => ({
      id: `n${i}`,
      product: { id: 0, name: `Producto ${i + 1}`, code: '' },
      quantity: 1,
      unit_cost: 1000,
      tax_rate: 0,
      is_prebulk: true,
      prebulk_data: { name: `Producto ${i + 1}`, code: '' },
    });

    it('la precarga agrega las 130 líneas al carrito como productos nuevos', () => {
      component.onInvoiceScanConfirmed({
        scanResult: { line_items: [] } as unknown as InvoiceScanResult,
        matchResult: {} as InvoiceMatchResult,
        editedItems: Array.from({ length: N }, (_, i) => scanLine(i)),
      });
      expect(cart.addToCart).toHaveBeenCalledTimes(N);
      expect(cart.addToCart.calls.allArgs().every(([req]: any[]) => req.is_prebulk === true)).toBeTrue();
    });

    it('el borrador resuelve 100 + 30 con resolve-lines y crea UNA OC con las 130', () => {
      const po = poService as unknown as Record<string, jasmine.Spy>;
      cart.clearCart = jasmine.createSpy('clearCart').and.returnValue(of(null));
      cart.currentState = makeState({
        has_vat: false,
        vat_declared: true,
        orderDate: new Date('2026-11-20'),
        summary: { subtotal: N * 1000, tax_amount: 0, total: N * 1000 },
        items: Array.from({ length: N }, (_, i) => cartLine(i)),
      });
      let nextId = 5000;
      po['resolveLines'] = jasmine.createSpy('resolveLines').and.callFake((body: any) =>
        of({
          success: true,
          data: {
            items: body.items.map((_: unknown, index: number) => ({
              index,
              product_id: nextId++,
              product_variant_id: null,
            })),
          },
        }),
      );
      po['createPurchaseOrder'].and.returnValue(
        of({ success: true, data: { id: 900, order_number: 'PO-900', status: 'draft' } }),
      );

      component.onSaveAsDraft();

      expect(po['resolveLines']).toHaveBeenCalledTimes(2);
      expect(po['resolveLines'].calls.allArgs().map(([b]: any[]) => b.items.length)).toEqual([100, 30]);
      expect(po['createPurchaseOrder']).toHaveBeenCalledTimes(1);
      const sent = po['createPurchaseOrder'].calls.mostRecent().args[0];
      expect(sent.items.length).toBe(N);
      expect(sent.items.every((it: any) => typeof it.product_id === 'number' && it.product_id >= 5000)).toBeTrue();
      expect(sent.items.some((it: any) => 'product_name' in it)).toBeFalse();
    });
  });

  describe('QUI-1004 — varias cargas masivas en el mismo carrito', () => {
    const row = (name: string, sku: string) => ({ name, sku, quantity: 2, cost: 1000 });
    const upload = (file_name: string, file_hash: string, rows: object[], failed_rows = 0) => ({
      items: rows,
      summary: { file_name, file_hash, total_rows: rows.length + failed_rows, failed_rows },
    });

    beforeEach(() => {
      cart.addPrebulkItems = jasmine.createSpy('addPrebulkItems').and.returnValue(of(null));
    });

    it('dos archivos antes de crear la OC quedan ambos registrados contra la misma orden', () => {
      component.onBulkDataReceived(upload('a.xlsx', 'a'.repeat(64), [row('Uno', 'U1'), row('Dos', 'D2')], 1));
      component.onBulkDataReceived(upload('b.xlsx', 'b'.repeat(64), [row('Tres', 'T3')]));

      const summary = (component as any)._recordBulkUpload({ order_number: 'PO-900' });

      expect(bulkLog.register).toHaveBeenCalledTimes(2);
      const [first, second] = bulkLog.register.calls.allArgs().map((args) => args[0]);
      expect(first).toEqual(jasmine.objectContaining({
        file_name: 'a.xlsx', total_rows: 3, successful_rows: 2, failed_rows: 1, result_reference: 'PO-900',
      }));
      expect(second).toEqual(jasmine.objectContaining({
        file_name: 'b.xlsx', total_rows: 1, successful_rows: 1, failed_rows: 0, result_reference: 'PO-900',
      }));
      expect(summary).toBe('Carga masiva: 3 cargadas · 1 con error · 0 omitidas · orden PO-900.');
      // Registra una sola vez por carga.
      expect((component as any)._recordBulkUpload({ order_number: 'PO-901' })).toBeNull();
      expect(bulkLog.register).toHaveBeenCalledTimes(2);
    });
  });
});
