import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  DEFAULT_VEX_PREFERENCES,
  VexAvatarSize,
  VexPreferencesService,
} from '../../../../../../core/services/vex-preferences.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { VexFabClearanceService } from '../../../../../../shared/components/vex-floating-avatar/vex-fab-clearance.service';
import { VexFabPositionService } from '../../../../../../shared/components/vex-floating-avatar/vex-fab-position.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ProductsService } from '../../../products/services/products.service';
import { WithholdingTaxService } from '../../../withholding-tax/services/withholding-tax.service';
import { InventoryService } from '../../services/inventory.service';
import { SuppliersService } from '../../services/suppliers.service';
import { UomService } from '../../services/uom.service';
import { cartToPurchaseOrderRequest } from '../interfaces/pop-order.interface';
import { PopCartService } from '../services/pop-cart.service';
import { PopBulkDataModalComponent } from './pop-bulk-data-modal.component';
import { PopCartComponent } from './pop-cart.component';
import { PopDocumentHeaderComponent } from './pop-document-header.component';
import {
  PopDocumentSearchComponent,
  PopSearchProduct,
  canAddWithoutConfig,
} from './pop-document-search.component';
import { PopDocumentComponent } from './pop-document.component';
import { PopHeaderComponent } from './pop-header.component';
import { PopOrderConfigModalComponent } from './pop-order-config-modal.component';
import { PopProductConfigModalComponent } from './pop-product-config-modal.component';
import { PopProductSelectionComponent } from './pop-product-selection.component';

/**
 * QUI-1224 — Como encargado de compras, quiero armar la compra como un documento
 * con los ítems en tabla, y que la orden guardada sea la misma de siempre.
 */
const RICE: PopSearchProduct = {
  id: 1, name: 'Arroz', sku: 'ARR-1', barcode: '770001', cost_price: 2500, price: 4000, stock_quantity: 8,
};
const OIL: PopSearchProduct = {
  id: 2, name: 'Aceite', sku: 'ACE-1', barcode: '770002', cost_price: 9000, price: 12000, stock_quantity: 3,
};
const SHIRT: PopSearchProduct = {
  id: 3, name: 'Camisa', sku: 'CAM', cost_price: 30000,
  product_variants: [{ id: 31, sku: 'CAM-S', barcode: '770003' }],
};

@Component({
  standalone: true,
  imports: [PopDocumentHeaderComponent, PopDocumentSearchComponent, PopDocumentComponent],
  template: `
    <app-pop-document-header></app-pop-document-header>
    <app-pop-document-search></app-pop-document-search>
    <app-pop-document
      (createAndReceive)="created = created + 1; onAction('recibir')"
      (saveDraft)="onAction('borrador')"
      (submitOrder)="onAction('crear')"
      (codeScanned)="search().readCode($event)"
    ></app-pop-document>
  `,
})
class PurchaseHost {
  readonly header = viewChild(PopHeaderComponent);
  readonly selection = viewChild(PopProductSelectionComponent);
  readonly cart = viewChild(PopCartComponent);
  readonly search = viewChild.required(PopDocumentSearchComponent);
  readonly document = viewChild.required(PopDocumentComponent);
  created = 0;
  onAction: (action: string) => void = () => undefined;
}

describe('Compra en tabla (QUI-1224)', () => {
  let getProducts: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;

  const page = (items: PopSearchProduct[]) =>
    of({ data: items, pagination: { total: items.length } });
  const catalog = ({ search }: { search?: string }): Observable<unknown> =>
    page(
      [RICE, OIL, SHIRT].filter((product) =>
        !search
          ? true
          : [product.name, product.sku, product.barcode, product.product_variants?.[0]?.barcode]
              .some((value) => value?.toLowerCase().includes(search.toLowerCase())),
      ),
    );

  function configure(): void {
    localStorage.clear();
    getProducts = jasmine.createSpy('getProducts').and.callFake(catalog);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        PopCartService,
        { provide: ProductsService, useValue: { getProducts } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        { provide: AuthFacade, useValue: { activeFiscalAreas: () => [], storeSupportsIngredients: () => false, userStore: () => ({ id: 1 }) } },
        { provide: UomService, useValue: { getCatalog: () => of({ data: [] }) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => Promise.resolve(null),
            format: (value: number) => `$${value}`,
            currencyDecimals: () => 0,
            currentCurrency: signal(null),
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'dot_comma',
          },
        },
        { provide: StoreSettingsFacade, useValue: { settings: signal({ inventory: {} }), pos: () => ({}) } },
        {
          provide: SuppliersService,
          useValue: {
            getSuppliers: () => of({ success: true, data: [{ id: 5, name: 'Molinos SAS', code: 'P5', tax_id: '900123456-1' }] }),
          },
        },
        { provide: InventoryService, useValue: { getLocations: () => of({ success: true, data: [{ id: 9, name: 'Bodega 1', is_active: true }] }) } },
      ],
    });
    // Las ventanas tienen sus propias pruebas: aquí solo importa que abran.
    for (const modal of [PopProductConfigModalComponent, PopBulkDataModalComponent, PopOrderConfigModalComponent]) {
      TestBed.overrideComponent(modal, { set: { template: '', imports: [], providers: [] } });
    }
    TestBed.overrideComponent(PopProductSelectionComponent, { set: { template: '', imports: [] } });
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    for (let i = 0; i < 5; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
  }

  async function mount(): Promise<{ fixture: ComponentFixture<PurchaseHost>; host: PurchaseHost; el: HTMLElement; cart: PopCartService }> {
    const fixture = TestBed.createComponent(PurchaseHost);
    await settle(fixture);
    return { fixture, host: fixture.componentInstance, el: fixture.nativeElement, cart: TestBed.inject(PopCartService) };
  }

  function scan(search: PopDocumentSearchComponent, code: string): void {
    search.onInlineText(code);
    search.onSearchEnter();
  }

  beforeEach(configure);
  afterEach(() => localStorage.clear());

  it('la pantalla encuentra las piezas nuevas donde ya buscaba las de siempre', async () => {
    const { host } = await mount();
    expect(host.header()).toBeInstanceOf(PopDocumentHeaderComponent);
    expect(host.selection()).toBeInstanceOf(PopDocumentSearchComponent);
    expect(host.cart()).toBeInstanceOf(PopDocumentComponent);
  });

  it('elegir varios productos a la vez deja la MISMA orden que agregarlos en la vista gráfica', async () => {
    const request = (cart: PopCartService) => {
      const { order_date: _date, ...body } = cartToPurchaseOrderRequest(cart.currentState, 1) as unknown as Record<string, unknown>;
      return body;
    };
    const table = await mount();
    const search = table.host.search();
    search.openPicker();
    search.setPicked(RICE, 3);
    search.setPicked(OIL, 2);
    search.confirmPicked();
    await settle(table.fixture);
    const fromTable = request(table.cart);

    TestBed.resetTestingModule();
    configure();
    const graphic = TestBed.createComponent(PopProductSelectionComponent).componentInstance;
    // Lo que entrega «Configurar producto» al confirmar sin cambiar nada más que la cantidad.
    for (const [product, quantity] of [[RICE, 3], [OIL, 2]] as const) {
      graphic.onAddToCart(product);
      graphic.onProductConfigConfirmed({
        quantity,
        unit_cost: Number(product.cost_price),
        pricing_type: 'unit',
        lot_info: undefined,
        purchase_uom_id: null,
        stock_uom_id: null,
        contentPerPackage: undefined,
        purchase_to_stock_factor: null,
      });
    }
    // El encabezado propone la bodega de la tienda en las dos vistas.
    TestBed.inject(PopCartService).setLocation(9);
    const fromGraphic = request(TestBed.inject(PopCartService));

    expect((fromTable['items'] as unknown[]).length).toBe(2);
    expect(fromTable).toEqual(fromGraphic);
  });

  it('lo que necesita decisiones (variantes, lote, peso, unidades, insumo) pasa por su ventana, de a uno', async () => {
    expect(canAddWithoutConfig(RICE)).toBeTrue();
    for (const extra of [
      { requires_batch_tracking: true },
      { pricing_type: 'weight' },
      { stock_uom_id: 4 },
      { purchase_uom_id: 4 },
      { is_ingredient: true, is_sellable: false },
      { product_variants: [{ sku: 'X' }] },
    ]) {
      expect(canAddWithoutConfig({ ...RICE, ...extra })).withContext(JSON.stringify(extra)).toBeFalse();
    }
    const { fixture, host, cart } = await mount();
    const search = host.search();
    search.setPicked(SHIRT, 4);
    search.setPicked(RICE, 1);
    expect(search.pickedQuantity(SHIRT)).toBe(1);
    search.confirmPicked();
    await settle(fixture);
    expect(cart.currentState.items.map((item) => item.product.name)).toEqual(['Arroz']);
    expect(search.configModalOpen()).toBeTrue();
    expect(search.configModalProduct().id).toBe(SHIRT.id);
  });

  it('el lector agrega directo, y dos lecturas seguidas entran las dos', async () => {
    const { fixture, host, cart } = await mount();
    const answers: Array<{ search?: string; reply: Subject<unknown> }> = [];
    getProducts.and.callFake(({ search }: { search?: string }) => {
      const reply = new Subject<unknown>();
      answers.push({ search, reply });
      return reply;
    });
    scan(host.search(), '770001');
    scan(host.search(), '770002');
    expect(answers.map((a) => a.search)).toEqual(['770001']);
    answers[0].reply.next({ data: [RICE] });
    expect(answers[1].search).toBe('770002');
    answers[1].reply.next({ data: [OIL] });
    await settle(fixture);
    expect(cart.currentState.items.map((item) => [item.product.id, item.quantity])).toEqual([[2, 1], [1, 1]]); // la última que entra va arriba
    expect(host.search().pickerOpen()).toBeFalse();
    expect(host.search().configModalOpen()).toBeFalse();
  });

  it('código desconocido avisa; un nombre con varias coincidencias no agrega el primero', async () => {
    const { fixture, host, cart, el } = await mount();
    scan(host.search(), 'zzz');
    await settle(fixture);
    expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('zzz'));
    scan(host.search(), 'a');
    await settle(fixture);
    expect(cart.currentState.items.length).toBe(0);
    expect(el.querySelectorAll('.doc-search__suggestion').length).toBe(3);
  });

  it('si la búsqueda falla no agrega nada y deja el código para reintentar', async () => {
    const { fixture, host, cart } = await mount();
    getProducts.and.returnValue(throwError(() => new Error('sin red')));
    scan(host.search(), '770001');
    expect(host.search().term()).toBe('770001');
    getProducts.and.callFake(catalog);
    host.search().onSearchEnter();
    await settle(fixture);
    expect(cart.currentState.items.length).toBe(1);
  });

  it('la tabla muestra código, costo, impuesto y subtotal, y el costo se edita en la línea', async () => {
    const { fixture, host, el, cart } = await mount();
    scan(host.search(), '770001');
    await settle(fixture);
    const headers = [...Array.from(el.querySelectorAll('.lines__head [role=columnheader]'))].map((h) => h.textContent?.trim());
    expect(headers).toEqual(['#', 'Código', 'Producto', 'Cantidad y unidad', 'Costo unitario', 'Descuento', 'Impuesto', 'Subtotal', 'Quitar']);
    const line = el.querySelector('.line') as HTMLElement;
    expect(line.querySelector('.line__code')?.textContent?.trim()).toBe('ARR-1');
    const cost = line.querySelector('.line__price input') as HTMLInputElement;
    const type = async (text: string) => {
      cost.dispatchEvent(new Event('focus'));
      cost.value = text;
      cost.dispatchEvent(new Event('input'));
      cost.dispatchEvent(new Event('blur'));
      await settle(fixture);
    };
    await type('');
    expect(cart.currentState.items[0].unit_cost).toBe(2500);
    expect(cost.value).toBe('2.500');
    await type('3000');
    expect(cart.currentState.items[0].unit_cost).toBe(3000);
    expect(el.querySelector('.line__total')?.textContent).toContain('3000');
  });

  it('encabezado: NIT del proveedor, condiciones de pago, notas y resumen plegado', async () => {
    const { fixture, host, el, cart } = await mount();
    const header = host.header() as PopDocumentHeaderComponent;
    header.onSupplierChange(5);
    header.onPaymentTermChange('net_30');
    header.headerOpen.set(false);
    cart.setNotes('Entregar temprano');
    await settle(fixture);
    expect(header.supplierDocument()).toBe('900123456-1');
    expect(cart.currentState.paymentTerms).toBe('30 Días');
    const resume = el.querySelector('[data-testid=purchase-resume]')?.textContent ?? '';
    for (const text of ['Molinos SAS', '900123456-1', '30 Días', 'Entregar temprano']) expect(resume).toContain(text);
    header.onPaymentTermChange('custom');
    expect(header.paymentTermPreset()).toBe('custom');
    expect(cart.currentState.paymentTerms).toBe('30 Días');
  });

  it('teclado: F8 va a la cantidad, Supr quita la línea y F9 crea y recibe', async () => {
    const { fixture, host, cart, el } = await mount();
    scan(host.search(), '770001');
    scan(host.search(), '770002');
    await settle(fixture);
    const doc = host.document();
    const press = (key: string) => doc.handleShortcut(new KeyboardEvent('keydown', { key }));
    document.body.appendChild(el);
    press('F8');
    expect((document.activeElement as HTMLElement)?.closest('.line__qty')).not.toBeNull();
    (document.activeElement as HTMLElement).blur();
    press('ArrowDown');
    expect(press('Delete')).toBeTrue();
    expect(cart.currentState.items.length).toBe(1);
    press('F9');
    expect(host.created).toBe(1);
    expect(press('a')).toBeFalse();
    el.remove();
  });

  it('«Borrador», «Crear orden» y «Crear + Recibir» llevan el costo recién escrito sin salir de la celda', async () => {
    const { fixture, host, cart, el } = await mount();
    scan(host.search(), '770001');
    await settle(fixture);
    document.body.appendChild(el);
    const seen: [string, number][] = [];
    host.onAction = (action) => seen.push([action, cart.currentState.items[0].unit_cost]);
    for (const [label, cost] of [['Borrador', '3000'], ['Crear orden', '3100'], ['Crear + Recibir', '3200']]) {
      const cell = el.querySelector('.line__price input') as HTMLInputElement;
      cell.focus();
      cell.value = cost;
      cell.dispatchEvent(new Event('input'));
      expect(document.activeElement).toBe(cell);
      const button = Array.from(el.querySelectorAll<HTMLButtonElement>('.doc__actions button')).find(
        (candidate) => candidate.textContent?.trim() === label,
      );
      button?.click();
      await settle(fixture);
    }
    expect(seen).toEqual([['borrador', 3000], ['crear', 3100], ['recibir', 3200]]);
    el.remove();
  });

  /**
   * El detector separa lector y persona por el tiempo entre teclas. Las pruebas
   * marcan ese tiempo ellas mismas: con el real, un equipo cargado se pasaba de
   * los 50 ms y la lectura parecía escrita a mano.
   */
  let keyClock = 0;
  function readerKey(key: string): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    keyClock += 5;
    Object.defineProperty(event, 'timeStamp', { value: keyClock });
    return event;
  }
  /** Teclea como un lector: seguido, y cada tecla escribe solo si el campo la deja. */
  function readInto(cell: HTMLInputElement, text: string): void {
    for (const key of [...text, 'Enter']) {
      const event = readerKey(key);
      const allowed = cell.dispatchEvent(event);
      if (!allowed || key.length > 1) continue;
      cell.value = cell.value + key;
      cell.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  const pause = () => {
    keyClock += 80;
    return new Promise((resolve) => setTimeout(resolve, 80));
  };

  it('leer con el cursor en la cantidad o el costo agrega el producto y no cambia la celda', async () => {
    const { fixture, host, cart, el } = await mount();
    document.body.appendChild(el);
    scan(host.search(), '770001');
    await settle(fixture);
    const rice = () => cart.currentState.items.find((item) => item.product.id === 1)!;
    const field = (cell: string) =>
      el.querySelector(`[data-line-id="${rice().id}"] ${cell} input`) as HTMLInputElement;

    host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F8' }));
    const quantity = document.activeElement as HTMLInputElement;
    quantity.value = '';
    readInto(quantity, '3');
    await settle(fixture);
    expect(rice().quantity).toBe(3);
    expect(document.activeElement).toBe(document.body);

    quantity.focus();
    await pause();
    readInto(quantity, '770002');
    await settle(fixture);
    expect(rice().quantity).toBe(3);
    expect(cart.currentState.items.map((item) => item.product.name)).toEqual(['Aceite', 'Arroz']);

    const cost = field('.line__price');
    cost.focus();
    cost.value = '3000';
    cost.dispatchEvent(new Event('input', { bubbles: true }));
    await pause();
    readInto(cost, '770002');
    await settle(fixture);
    expect(rice().unit_cost).toBe(3000);
    expect(field('.line__price').value).toBe('3.000');
    expect(cart.currentState.items.map((item) => item.quantity)).toEqual([2, 3]);
    el.remove();
  });

  it('leer con el cursor en el descuento general no lo cambia y agrega el producto', async () => {
    const { fixture, host, cart, el } = await mount();
    document.body.appendChild(el);
    scan(host.search(), '770001');
    await settle(fixture);
    const discount = el.querySelector('input[data-scan-guard]') as HTMLInputElement;
    discount.focus();
    discount.value = '500';
    discount.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    const before = cart.currentState.summary.total;
    await pause();
    readInto(discount, '770002');
    await settle(fixture);
    expect(discount.value).toBe('500');
    expect(host.document().discountAmount()).toBe(500);
    expect(cart.currentState.items.map((item) => item.product.name)).toEqual(['Aceite', 'Arroz']);
    expect(cart.currentState.summary.total).toBeGreaterThan(before);
    el.remove();
  });

  it('por peso: un código que empieza en 0 no borra la línea ni cambia su cantidad', async () => {
    const { fixture, host, cart, el } = await mount();
    document.body.appendChild(el);
    host.search().onAddToCart({ ...RICE, pricing_type: 'weight' });
    host.search().onProductConfigConfirmed({ quantity: 2.5, unit_cost: 2500, pricing_type: 'weight' });
    await settle(fixture);
    const cell = el.querySelector('.line__qty input') as HTMLInputElement;
    cell.focus();
    await pause();
    const code = '0770002';
    cell.dispatchEvent(readerKey('0'));
    cell.value = '0'; // seleccionada: el primer dígito reemplaza el valor
    cell.dispatchEvent(new Event('input', { bubbles: true }));
    readInto(cell, code.slice(1));
    await settle(fixture);
    expect(cart.currentState.items.map((item) => Number(item.quantity))).toEqual([2.5]);
    cell.focus();
    cell.value = '';
    cell.dispatchEvent(new Event('input', { bubbles: true }));
    cell.blur();
    await settle(fixture);
    expect(cell.value).toBe('2.5');
    expect(cart.currentState.items.length).toBe(1);
    el.remove();
  });

  it('leer el código de una variante abre su ventana con esa variante elegida', async () => {
    const { fixture, host } = await mount();
    const search = host.search();
    scan(search, '770003');
    await settle(fixture);
    expect(search.configModalOpen()).toBeTrue();
    expect(search.configModalVariant()?.id).toBe(31);
    search.configModalOpen.set(false);
    scan(search, 'CAM');
    await settle(fixture);
    expect(search.configModalOpen()).toBeTrue();
    expect(search.configModalVariant()).toBeNull();
  });

  it('Supr sostenida borra una sola línea', async () => {
    const { fixture, host, el, cart } = await mount();
    for (const code of ['770001', '770002']) {
      scan(host.search(), code);
      await settle(fixture);
    }
    expect(el.querySelectorAll('.line').length).toBe(2);
    const doc = host.document();
    doc.handleShortcut(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    doc.handleShortcut(new KeyboardEvent('keydown', { key: 'Delete' }));
    expect(doc.handleShortcut(new KeyboardEvent('keydown', { key: 'Delete', repeat: true }))).toBeTrue();
    expect(cart.currentState.items.length).toBe(1);
  });

  it('volver a leer un producto suma cantidad y conserva el costo escrito a mano', async () => {
    const { fixture, host, cart } = await mount();
    const search = host.search();
    scan(search, '770001');
    await settle(fixture);
    host.document().updateCost(cart.currentState.items[0].id, 3000);
    scan(search, '770001');
    await settle(fixture);
    search.setPicked(RICE, 4);
    search.confirmPicked();
    await settle(fixture);
    expect(cart.currentState.items.map((item) => [item.quantity, item.unit_cost])).toEqual([[6, 3000]]);
    expect(cart.currentState.items[0].subtotal).toBe(18000);
  });

  it('repetir una variante conserva su costo, salvo que se escriba otro en su ventana', async () => {
    const { host, cart } = await mount();
    const search = host.search();
    const variant = { id: 31, sku: 'CAM-S', cost_price: 30000 };
    const add = (unit_cost: number, single = false) => {
      search.onAddToCart(SHIRT);
      search.onProductConfigConfirmed({
        quantity: 1, unit_cost, pricing_type: 'unit', ...(single ? { variant } : { variants: [variant] }),
      });
    };
    add(30000);
    host.document().updateCost(cart.currentState.items[0].id, 28000);
    add(30000);
    expect(cart.currentState.items.map((item) => [item.quantity, item.unit_cost])).toEqual([[2, 28000]]);
    add(31000, true);
    expect(cart.currentState.items[0].unit_cost).toBe(31000);
  });

  it('sin costo de catálogo: nunca usa el precio de venta, entra marcado y avisa', async () => {
    const bread: PopSearchProduct = { id: 4, name: 'Pan', sku: 'PAN-1', barcode: '770004', cost_price: null, price: 4000 };
    const { fixture, host, el, cart } = await mount();
    getProducts.and.callFake(() => page([bread]));
    host.search().onInlineText('pan');
    host.search().onTermSearch();
    await settle(fixture);
    expect(el.querySelector('.doc-search__price')?.textContent?.trim()).toBe('Sin costo');
    scan(host.search(), '770004');
    await settle(fixture);
    expect(cart.currentState.items[0].unit_cost).toBe(0);
    expect(el.querySelector('.line__pending')?.textContent).toBe('Sin costo');
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('Pan no tiene costo'));
    host.document().updateCost(cart.currentState.items[0].id, 1500);
    scan(host.search(), '770004');
    await settle(fixture);
    expect(cart.currentState.items.map((item) => [item.quantity, item.unit_cost])).toEqual([[2, 1500]]);
    expect(el.querySelector('.line__pending')).toBeNull();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    // Con ventana (lote): tampoco propone el precio de venta.
    host.search().onAddToCart({ ...bread, id: 5, requires_batch_tracking: true });
    expect(host.search().configModalProduct().cost).toBe(0);
  });

  describe('el muñequito de Vex no tapa los botones de la compra (QUI-1446)', () => {
    // La pantalla de compra: el documento dentro de su tarjeta, con el margen del panel.
    const PAGE = 'position:fixed;inset:0;padding:12px;z-index:1;background:#fff';
    const frame = window.frameElement as HTMLElement | null;
    let frameStyle = '';
    let page: HTMLElement;
    const preferences = signal(DEFAULT_VEX_PREFERENCES);

    beforeEach(() => {
      frameStyle = frame?.getAttribute('style') ?? '';
      page = document.createElement('div');
      page.setAttribute('style', PAGE);
      document.body.appendChild(page);
      TestBed.overrideProvider(VexPreferencesService, { useValue: { preferences } });
    });
    afterEach(() => {
      page.remove();
      frame?.setAttribute('style', frameStyle);
    });

    const paint = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        TestBed.tick();
      }
    };

    async function open(width: number, height: number, size: VexAvatarSize) {
      frame?.setAttribute('style', `width:${width}px;height:${height}px;border:0`);
      expect([window.innerWidth, window.innerHeight]).toEqual([width, height]);
      preferences.set({ ...DEFAULT_VEX_PREFERENCES, size_desktop: size, size_mobile: size });
      const purchase = await mount();
      const { el, fixture, host } = purchase;
      el.className = `h-full flex flex-col overflow-y-auto ${width >= 1024 ? 'overflow-hidden' : ''}`;
      const doc = el.querySelector<HTMLElement>('app-pop-document')!;
      doc.style.flex = '1 1 0%';
      if (width >= 1024) doc.style.minHeight = '0';
      page.appendChild(el);
      const vex = TestBed.inject(VexFabPositionService);
      vex.restore();
      for (const code of ['770001', '770002']) {
        scan(host.search(), code);
        await settle(fixture);
      }
      await paint();
      return { ...purchase, vex };
    }

    const covered = (el: HTMLElement, vex: VexFabPositionService): string[] => {
      const { x, y } = vex.position();
      const size = vex.size();
      return Array.from(el.querySelectorAll<HTMLElement>('.doc__actions button, .doc__totals-box input'))
        .filter((control) => {
          const box = control.getBoundingClientRect();
          return box.right > x && box.left < x + size && box.bottom > y && box.top < y + size;
        })
        .map((control) => control.textContent?.trim() || control.tagName);
    };

    for (const [device, width, height] of [
      ['celular', 390, 844],
      ['tableta', 820, 1180],
      ['computador', 1440, 900],
    ] as const) {
      for (const size of ['medium', 'xlarge'] as const) {
        it(`${device}, ${size}: ni al abrir ni al bajar hasta el final`, async () => {
          const { el, vex, fixture } = await open(width, height, size);
          expect(covered(el, vex)).toEqual([]);
          for (const box of [el, el.querySelector('app-pop-document')!]) box.scrollTop = box.scrollHeight;
          await paint();
          const create = Array.from(el.querySelectorAll('.doc__actions button')).at(-1)!;
          // Los botones de verdad están a la vista: la prueba no pasa por estar fuera de pantalla.
          expect(create.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
          expect(create.getBoundingClientRect().top).toBeGreaterThan(0);
          expect(covered(el, vex)).toEqual([]);
          fixture.destroy();
          expect(TestBed.inject(VexFabClearanceService).height()).toBe(0);
        });
      }
    }

    it('en el celular vuelve a su esquina mientras los botones están fuera de la pantalla', async () => {
      const { el, vex, fixture } = await open(390, 500, 'xlarge');
      const corner = vex.position().y;
      expect(TestBed.inject(VexFabClearanceService).height()).toBe(0);
      for (const box of [el, el.querySelector('app-pop-document')!]) box.scrollTop = box.scrollHeight;
      await paint();
      expect(vex.position().y).toBeLessThan(corner);
      expect(covered(el, vex)).toEqual([]);
      for (const box of [el, el.querySelector('app-pop-document')!]) box.scrollTop = 0;
      await paint();
      expect(vex.position().y).toBe(corner);
      fixture.destroy();
    });
  });
});
