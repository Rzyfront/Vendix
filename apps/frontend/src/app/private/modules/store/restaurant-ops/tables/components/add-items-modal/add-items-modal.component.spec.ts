import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  OptionGroupsLoadError,
  PosOptionSelection,
  PosProductOptionGroup,
  PosProductOptionsService,
} from '../../../../pos/services/pos-product-options.service';
import { SellableProductOption, TableSessionAddItem } from '../../interfaces';
import {
  AddItemsModalComponent,
  estimatePromotionDiscounts,
  keyboardInsetPx,
} from './add-items-modal.component';
import { ProductsService } from '../../../../products/services/products.service';
import { CategoriesService } from '../../../../products/services/categories.service';
import { TablesService } from '../../services/tables.service';
import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

// Pinchos de pollo (Pollo Árabe): 30.000 con INC 8 % incluido, promo 30 %.
const PINCHO_PROMO = {
  id: 61,
  name: '-30% En pincho pollo',
  type: 'percentage',
  discount_percentage: 30,
  promotional_price: 21000,
  badge_label: '-30%',
  max_discount_amount: null,
  min_purchase_amount: null,
};
const CAPPED_PROMO = { ...PINCHO_PROMO, id: 62, max_discount_amount: 9000 };
const FIXED_PROMO = {
  id: 63,
  name: '$5.000 OFF',
  type: 'fixed_amount',
  discount_amount: 5000,
  promotional_price: 25000,
  max_discount_amount: null,
  min_purchase_amount: null,
};
const MIN_PURCHASE_PROMO = { ...PINCHO_PROMO, id: 64, min_purchase_amount: 100000 };

const pincho = (overrides: Record<string, unknown> = {}): any => ({
  id: 4273,
  name: 'Pinchos de pollo',
  base_price: 27777.78,
  final_price: 30000,
  active_promotion: PINCHO_PROMO,
  ...overrides,
});

describe('estimatePromotionDiscounts — misma regla que el motor (total del alcance)', () => {
  const line = (promo: unknown, gross = 60000, key = 1): any => ({ key, gross, promo });

  it('monto fijo: se descuenta UNA vez, no por unidad', () => {
    expect(estimatePromotionDiscounts([line(FIXED_PROMO)]).get(1)).toBe(5000);
  });

  it('porcentaje con tope: el tope es del alcance completo', () => {
    expect(estimatePromotionDiscounts([line(CAPPED_PROMO)]).get(1)).toBe(9000);
  });

  it('porcentaje sin tope: proporcional al total', () => {
    expect(estimatePromotionDiscounts([line(PINCHO_PROMO)]).get(1)).toBe(18000);
  });

  it('dos productos de la misma promo comparten un solo monto fijo', () => {
    const discounts = estimatePromotionDiscounts([
      line(FIXED_PROMO, 30000, 1),
      line(FIXED_PROMO, 10000, 2),
    ]);
    expect(discounts.get(1)).toBe(3750);
    expect(discounts.get(2)).toBe(1250);
  });

  it('compra mínima no alcanzada: sin descuento; alcanzada con lo que ya hay en la cuenta: sí', () => {
    expect(estimatePromotionDiscounts([line(MIN_PURCHASE_PROMO)]).size).toBe(0);
    const withAccount = estimatePromotionDiscounts(
      [line(MIN_PURCHASE_PROMO)],
      [{ product_id: 9, list_total: 40000, has_discount: false }],
    );
    expect(withAccount.get(1)).toBe(18000);
  });

  it('monto fijo ya consumido por una línea de la cuenta: agregar más no descuenta de nuevo', () => {
    const discounts = estimatePromotionDiscounts(
      [line(FIXED_PROMO, 30000)],
      [{ product_id: 4273, list_total: 30000, has_discount: true }],
      () => FIXED_PROMO as any,
    );
    expect(discounts.size).toBe(0);
  });

  it('tope parcialmente consumido en la cuenta: solo el descuento adicional', () => {
    // Tope 9.000; la cuenta ya tiene 20.000 (6.000 de descuento) → quedan 3.000.
    const discounts = estimatePromotionDiscounts(
      [line(CAPPED_PROMO, 30000)],
      [{ product_id: 4273, list_total: 20000, has_discount: true }],
      () => CAPPED_PROMO as any,
    );
    expect(discounts.get(1)).toBe(3000);
  });

  it('cuenta con descuentos de productos desconocidos: monto fijo/tope no se estiman; porcentaje simple sí', () => {
    const account = [{ product_id: 999, list_total: 30000, has_discount: true }];
    expect(estimatePromotionDiscounts([line(FIXED_PROMO)], account).size).toBe(0);
    expect(estimatePromotionDiscounts([line(CAPPED_PROMO)], account).size).toBe(0);
    expect(estimatePromotionDiscounts([line(PINCHO_PROMO)], account).get(1)).toBe(18000);
  });

  it('sin reglas informadas por el backend o promo por cantidad: no se estima', () => {
    const legacy = { id: 70, type: 'percentage', discount_percentage: 30, promotional_price: 21000 };
    const tiered = { ...PINCHO_PROMO, id: 71, is_quantity_tiered: true };
    expect(estimatePromotionDiscounts([line(legacy)]).size).toBe(0);
    expect(estimatePromotionDiscounts([line(tiered)]).size).toBe(0);
    expect(estimatePromotionDiscounts([line(null)]).size).toBe(0);
  });
});

describe('AddItemsModalComponent — precio con promo y total', () => {
  let fixture: ComponentFixture<AddItemsModalComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([]) } },
        { provide: TablesService, useValue: {} },
        { provide: ToastService, useValue: { warning: () => {}, error: () => {} } },
      ],
    })
      .overrideComponent(AddItemsModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
  });

  afterEach(() => fixture.destroy());

  const select = (row: any, qty: number): AddItemsModalComponent => {
    const c = fixture.componentInstance;
    c.productById.set(new Map([[row.id, row]]));
    c.selectedQty.set(new Map([[row.id, qty]]));
    return c;
  };

  it('muestra precio de lista y precio con promo, con la etiqueta de la promo', () => {
    const c = fixture.componentInstance;
    const row = pincho();
    expect(c.rowDisplayPrice(row)).toBe(30000);
    expect(c.rowPromoPrice(row)).toBe(21000);
    expect(c.rowPromotion(row)?.id).toBe(61);
    expect(c.promotionLabel(row)).toBe('-30% En pincho pollo');
  });

  it('promo 30 % sin tope, 2 unidades de 30.000 → 42.000 (más un producto sin promo)', () => {
    const c = fixture.componentInstance;
    const row = pincho();
    const gaseosa: any = { id: 4310, name: 'Gaseosa 1.5 Lts', final_price: 10800, active_promotion: null };
    c.productById.set(new Map([[row.id, row], [gaseosa.id, gaseosa]]));
    c.selectedQty.set(new Map([[row.id, 2]]));
    expect(c.totalPreview()).toBe(42000);
    c.selectedQty.set(new Map([[row.id, 2], [gaseosa.id, 1]]));
    expect(c.totalPreview()).toBe(42000 + 10800);
  });

  it('promo de monto fijo 5.000, 2 unidades de 30.000 → 55.000 (no 50.000)', () => {
    const row = pincho({ active_promotion: FIXED_PROMO });
    const c = select(row, 2);
    expect(c.totalPreview()).toBe(55000);
    // El precio de la fila cuenta la misma historia que el total.
    expect(c.rowPromoPrice(row)).toBe(27500);
  });

  it('promo 30 % con tope 9.000, 2 unidades de 30.000 → 51.000 (no 42.000)', () => {
    const row = pincho({ active_promotion: CAPPED_PROMO });
    const c = select(row, 2);
    expect(c.totalPreview()).toBe(51000);
    expect(c.rowPromoPrice(row)).toBe(25500);
  });

  it('compra mínima no alcanzada → sin promo ni precio promocional en el selector', () => {
    const row = pincho({ active_promotion: MIN_PURCHASE_PROMO });
    const c = select(row, 2);
    expect(c.rowPromotion(row)).toBeNull();
    expect(c.rowPromoPrice(row)).toBeNull();
    expect(c.rowChargedPrice(row)).toBe(30000);
    expect(c.totalPreview()).toBe(60000);
  });

  it('compra mínima alcanzada con la selección → la promo aparece', () => {
    const row = pincho({ active_promotion: MIN_PURCHASE_PROMO });
    const c = select(row, 4);
    expect(c.rowPromoPrice(row)).toBe(21000);
    expect(c.totalPreview()).toBe(84000);
  });

  it('la cuenta ya consumió el monto fijo → agregar otra unidad cobra el precio de lista', () => {
    const row = pincho({ active_promotion: FIXED_PROMO });
    fixture.componentRef.setInput('accountLines', [
      { product_id: row.id, list_total: 30000, has_discount: true },
    ]);
    const c = select(row, 1);
    expect(c.rowPromotion(row)).toBeNull();
    expect(c.totalPreview()).toBe(30000);
  });

  it('variante más cara: el tope no se sobreestima', () => {
    const variant: any = { id: 9, final_price: 40000 };
    const row = pincho({ active_promotion: CAPPED_PROMO, product_variants: [variant] });
    const c = fixture.componentInstance;
    // 30 % de 40.000 serían 12.000, pero el tope es 9.000.
    expect(c.variantPromoPrice(variant, row)).toBe(31000);
  });

  it('variante de una promo sin reglas informadas o por cantidad: no pinta promo', () => {
    const variant: any = { id: 9, final_price: 40000 };
    const c = fixture.componentInstance;
    const legacy = { id: 70, type: 'percentage', discount_percentage: 30, promotional_price: 21000 };
    const tiered = { ...PINCHO_PROMO, id: 71, is_quantity_tiered: true };
    expect(c.variantPromoPrice(variant, pincho({ active_promotion: legacy }))).toBeNull();
    expect(c.variantPromoPrice(variant, pincho({ active_promotion: tiered }))).toBeNull();
  });

  it('QUI-1170 no regresión: por defecto es la mesa, sin filtro y con sus textos de siempre', () => {
    const c = fixture.componentInstance;
    const rows: any[] = [pincho(), { id: 5, name: 'Lavado', product_type: 'service' }];
    c.currentProducts.set(rows);
    expect(c.context()).toBe('table');
    expect(c.isStation()).toBeFalse();
    expect(c.visibleProducts()).toEqual(rows);
    expect(c.subtitleText()).toBe('Selecciona los productos y cantidades para esta mesa');
    expect(c.searchPlaceholder()).toBe('Buscar plato…');
  });

  it('QUI-1170: en una estación aplica el filtro del dueño y cambia los textos a la atención', () => {
    const c = fixture.componentInstance;
    fixture.componentRef.setInput('context', 'station');
    fixture.componentRef.setInput('productFilter', (row: any) => row.product_type !== 'service' || row.id === 5);
    c.currentProducts.set([
      pincho(),
      { id: 5, name: 'Lavado', product_type: 'service' },
      { id: 6, name: 'Pulido', product_type: 'service' },
    ] as any[]);
    expect(c.isStation()).toBeTrue();
    expect(c.visibleProducts().map((row) => row.id)).toEqual([4273, 5]);
    expect(c.subtitleText()).toBe('Selecciona los productos o servicios para esta atención');
    expect(c.searchPlaceholder()).toBe('Buscar producto o servicio…');
  });

  it('producto sin promo queda con su precio de lista', () => {
    const c = fixture.componentInstance;
    const row = pincho({ id: 4274, name: 'Pinchos de pollo - cerdo', active_promotion: null });
    expect(c.rowPromoPrice(row)).toBeNull();
    expect(c.rowChargedPrice(row)).toBe(30000);
  });
});

/** QUI-1277 — el mesero elige adiciones al agregar a una cuenta abierta. */
describe('AddItemsModalComponent — adiciones en mesa (QUI-1277)', () => {
  let fixture: ComponentFixture<AddItemsModalComponent>;
  const getGroupsForProduct = jasmine.createSpy('getGroupsForProduct');
  const pizza: any = { id: 70, name: 'Pizza', final_price: 45000, active_promotion: null };
  const groups: any = [{ id: 1, name: 'Ingredientes', min_select: 0, max_select: 2, is_required: false, scope: 'per_unit', options: [{ id: 11, name: 'Tocineta', price_delta: 5000 }] }];
  const selection = (ids: number[]): any => ({
    option_ids: ids,
    labels: ids.map((id) => `Ingrediente ${id}`),
    delta: 5000 * ids.length,
    delta_parts: { per_unit: 5000 * ids.length, per_line: 0 },
  });

  beforeEach(async () => {
    getGroupsForProduct.calls.reset();
    getGroupsForProduct.and.returnValue(of(groups));
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([]) } },
        { provide: TablesService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct } },
        { provide: ToastService, useValue: { warning: () => {}, error: () => {}, info: () => {} } },
      ],
    })
      .overrideComponent(AddItemsModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
  });
  afterEach(() => fixture.destroy());

  const add = (ids: number[]): void => {
    const c = fixture.componentInstance;
    c.onRowBodyClick(pizza);
    expect(c.optionSelector()?.product.id).toBe(70);
    c.onOptionsConfirmed(selection(ids));
  };

  it('dos pizzas con ingredientes distintos salen en dos líneas y el total las suma', () => {
    const c = fixture.componentInstance;
    const sent: any[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    add([11, 12]);
    add([13]);
    add([13]);
    expect(c.quantityOf(70)).toBe(3);
    expect(c.totalPreview()).toBe(55000 + 2 * 50000);
    c.onSubmit();
    expect(sent.map((i) => [i.quantity, i.option_ids])).toEqual([[1, [11, 12]], [2, [13]]]);
    expect(getGroupsForProduct).toHaveBeenCalledTimes(1);
  });

  it('cerrar el selector no agrega nada; bajar la cantidad quita la última combinación', () => {
    const c = fixture.componentInstance;
    c.onRowBodyClick(pizza);
    c.onOptionSelectorClosed();
    expect(c.quantityOf(70)).toBe(0);
    add([11]);
    add([12]);
    c.setQty(pizza, 1);
    expect(c.optionLinesOf(70).map((l) => l.selection.option_ids)).toEqual([[11]]);
    c.removeOptionLine(pizza, c.optionLinesOf(70)[0].key);
    expect(c.quantityOf(70)).toBe(0);
    expect(c.hasItems()).toBeFalse();
  });

  it('un producto sin adiciones entra directo, como siempre', () => {
    getGroupsForProduct.and.returnValue(of([]));
    const c = fixture.componentInstance;
    c.onRowBodyClick(pizza);
    expect(c.optionSelector()).toBeNull();
    expect(c.quantityOf(70)).toBe(1);
  });

  it('QUI-1362: sin adiciones la mesa manda option_ids vacío, para que el servidor exija las obligatorias', () => {
    getGroupsForProduct.and.returnValue(of([]));
    const c = fixture.componentInstance;
    const sent: any[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    c.onRowBodyClick(pizza);
    c.onSubmit();
    expect(sent.length).toBe(1);
    expect(sent[0].option_ids).toEqual([]);
  });

  it('la cuenta de una estación de servicio no pregunta adiciones', () => {
    fixture.componentRef.setInput('context', 'station');
    const c = fixture.componentInstance;
    const sent: any[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    c.onRowBodyClick(pizza);
    expect(getGroupsForProduct).not.toHaveBeenCalled();
    expect(c.quantityOf(70)).toBe(1);
    c.onSubmit();
    expect('option_ids' in sent[0]).toBeFalse();
  });

  it('si las adiciones no cargan, no agrega el producto, avisa y el siguiente toque reintenta', () => {
    const error = spyOn(TestBed.inject(ToastService) as any, 'error');
    getGroupsForProduct.and.returnValue(throwError(() => new OptionGroupsLoadError()));
    const c = fixture.componentInstance;
    c.onRowBodyClick(pizza);
    expect(c.quantityOf(70)).toBe(0);
    expect(c.optionSelector()).toBeNull();
    expect(error).toHaveBeenCalledWith(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
    getGroupsForProduct.and.returnValue(of([]));
    c.onRowBodyClick(pizza);
    expect(getGroupsForProduct).toHaveBeenCalledTimes(2);
    expect(c.quantityOf(70)).toBe(1);
  });

  it('escribir una cantidad mayor en un producto con adiciones abre su selector con esa cantidad', () => {
    const c = fixture.componentInstance;
    c.setQty(pizza, 3);
    expect(c.optionSelector()?.product.id).toBe(70);
    expect(c.optionSelector()?.quantity).toBe(3);
    expect(c.quantityOf(70)).toBe(0);
    c.onOptionsConfirmed({ ...selection([11]), quantity: 3 });
    expect(c.quantityOf(70)).toBe(3);
    expect(c.optionLinesOf(70).map((l) => [l.quantity, l.selection.option_ids])).toEqual([[3, [11]]]);
    expect('quantity' in c.optionLinesOf(70)[0].selection).toBeFalse();
  });
});

/** M5 — con señal lenta cada toque cuenta, y nada entra sin que el mesero lo vea. */
describe('AddItemsModalComponent — toques con internet lento (M5)', () => {
  let fixture: ComponentFixture<AddItemsModalComponent>;
  let c: AddItemsModalComponent;
  let error: jasmine.Spy;
  let answers: Map<number, Subject<PosProductOptionGroup[]>>;
  const lookup = jasmine.createSpy('getGroupsForProduct');
  const soda: any = { id: 71, name: 'Gaseosa', final_price: 5000, active_promotion: null, product_type: 'physical' };
  const soup: any = { id: 72, name: 'Sopa', final_price: 8000, active_promotion: null, product_type: 'prepared' };
  const groups: any = [{ id: 1, name: 'Ingredientes', min_select: 0, max_select: 2, is_required: false, scope: 'per_unit', options: [{ id: 11, name: 'Tocineta', price_delta: 0 }] }];
  const chosen = (quantity: number): any => ({
    option_ids: [11], labels: ['Tocineta'], delta: 0, delta_parts: { per_unit: 0, per_line: 0 }, quantity,
  });

  beforeEach(async () => {
    answers = new Map();
    lookup.calls.reset();
    lookup.and.callFake((id: number) => {
      answers.set(id, new Subject());
      return answers.get(id)!;
    });
    error = jasmine.createSpy('error');
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [soda, soup] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([]) } },
        { provide: TablesService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct: lookup } },
        { provide: ToastService, useValue: { warning: () => {}, error, info: () => {} } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (n: number) => `$${n}`, loadCurrency: () => Promise.resolve(), currencyCode: signal('COP') },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
    c = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    c.currentProducts.set([soda, soup]);
    await fixture.whenStable();
  });
  afterEach(() => fixture.destroy());

  const answer = async (id: number, value: PosProductOptionGroup[]) => {
    answers.get(id)!.next(value);
    answers.get(id)!.complete();
    await fixture.whenStable();
  };
  const row = (name: string): HTMLElement =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('app-quantity-control'))
      .map((control) => control.parentElement!.parentElement!)
      .find((el) => el.textContent!.includes(name))!;
  /** Los toques van seguidos, sin esperar a que la pantalla se repinte. */
  const tap = (name: string, signs: string): void => {
    const buttons = row(name).querySelectorAll<HTMLButtonElement>('app-quantity-control button');
    for (const sign of signs) buttons[sign === '+' ? buttons.length - 1 : 0].click();
  };
  const submitted = (): any[] => {
    const sent: any[] = [];
    const sub = c.addItems.subscribe((items) => sent.push(...items));
    c.onSubmit();
    sub.unsubscribe();
    return sent;
  };

  it('tres toques en «+» son tres, con una sola consulta', async () => {
    tap('Gaseosa', '+++');
    await fixture.whenStable();
    expect(row('Gaseosa').querySelector<HTMLInputElement>('app-quantity-control input')?.value).toBe('3');
    expect(lookup).toHaveBeenCalledTimes(1);
    await answer(71, []);
    expect(c.quantityOf(71)).toBe(3);
    expect(submitted().map((i) => [i.product_id, i.quantity])).toEqual([[71, 3]]);
  });

  it('«+» y «−» mezclados dan la cuenta exacta, y volver a cero no agrega', async () => {
    // «−» se habilita al repintar: entre signo y signo hay una pantalla.
    for (const sign of '++-+') {
      tap('Gaseosa', sign);
      await fixture.whenStable();
    }
    for (const sign of '+-') {
      tap('Sopa', sign);
      await fixture.whenStable();
    }
    await answer(71, []);
    await answer(72, []);
    expect(c.quantityOf(71)).toBe(2);
    expect(c.quantityOf(72)).toBe(0);
    expect(c.hasPendingAdds()).toBeFalse();
  });

  it('dos productos a la vez no se mezclan aunque respondan al revés', async () => {
    tap('Gaseosa', '++');
    tap('Sopa', '+++');
    await answer(72, []);
    await answer(71, []);
    expect([c.quantityOf(71), c.quantityOf(72)]).toEqual([2, 3]);
  });

  it('mientras consulta no se puede agregar a la mesa: nada queda por fuera ni sale dos veces', async () => {
    tap('Gaseosa', '++');
    await fixture.whenStable();
    expect(submitted()).toEqual([]);
    await answer(71, []);
    expect(submitted().map((i) => i.quantity)).toEqual([2]);
  });

  it('si pide adiciones abre una sola ventana con lo tocado y no suma nada hasta confirmar', async () => {
    tap('Gaseosa', '+++');
    await answer(71, groups);
    expect(c.optionSelector()?.product.id).toBe(71);
    expect(c.optionSelector()?.quantity).toBe(3);
    expect(c.quantityOf(71)).toBe(0);
    expect(c.shownQuantityOf(71)).toBe(0);
    c.onOptionSelectorClosed();
    expect(c.optionSelector()).toBeNull();
    expect(c.quantityOf(71)).toBe(0);
  });

  it('dos productos con adiciones: la segunda ventana sale al cerrar la primera', async () => {
    tap('Gaseosa', '+');
    tap('Sopa', '++');
    await answer(71, groups);
    await answer(72, groups);
    expect(c.optionSelector()?.product.id).toBe(71);
    c.onOptionsConfirmed(chosen(1));
    expect(c.optionSelector()?.product.id).toBe(72);
    expect(c.optionSelector()?.quantity).toBe(2);
    c.onOptionSelectorClosed();
    expect([c.quantityOf(71), c.quantityOf(72)]).toEqual([1, 0]);
    expect(c.hasPendingAdds()).toBeFalse();
  });

  it('si la consulta falla, avisa una vez, la fila vuelve a cero y el siguiente toque reintenta', async () => {
    tap('Gaseosa', '+++');
    await fixture.whenStable();
    answers.get(71)!.error(new OptionGroupsLoadError());
    await fixture.whenStable();
    expect(error).toHaveBeenCalledOnceWith(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
    expect(row('Gaseosa').querySelector<HTMLInputElement>('app-quantity-control input')?.value).toBe('0');
    tap('Gaseosa', '+');
    await answer(71, []);
    expect(c.quantityOf(71)).toBe(1);
  });

  it('una consulta colgada se corta a los 15 segundos y avisa', () => {
    jasmine.clock().install();
    try {
      c.setQty(soda, 2);
      jasmine.clock().tick(15_001);
      expect(error).toHaveBeenCalledTimes(1);
      expect(c.shownQuantityOf(71)).toBe(0);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('cerrar mientras consulta no agrega, no abre ventanas ni avisa después', async () => {
    tap('Gaseosa', '++');
    tap('Sopa', '+');
    fixture.componentRef.setInput('isOpen', false);
    await fixture.whenStable();
    await answer(71, groups);
    answers.get(72)!.error(new OptionGroupsLoadError());
    await fixture.whenStable();
    expect(c.optionSelector()).toBeNull();
    expect(c.quantityOf(71)).toBe(0);
    expect(c.hasPendingAdds()).toBeFalse();
    expect(error).not.toHaveBeenCalled();
  });

  it('M7: el tipo se lee en español, también uno desconocido', () => {
    expect(row('Gaseosa').querySelector('.type')?.textContent?.trim()).toBe('Producto');
    expect(row('Sopa').querySelector('.type')?.textContent?.trim()).toBe('Preparado');
    expect(['service', 'manufactured', 'semi_finished', 'otro'].map((t) => c.productTypeLabel(t))).toEqual([
      'Servicio', 'Fabricado', 'Semielaborado', 'Producto',
    ]);
  });
});

/** Fila del modal (el tipo interno no se exporta). */
type RowOption = Parameters<AddItemsModalComponent['openVariantModal']>[0];

describe('AddItemsModalComponent — «+» con variantes o adiciones abre su selector (FIX1)', () => {
  let fixture: ComponentFixture<AddItemsModalComponent>;
  const getGroupsForProduct = jasmine.createSpy('getGroupsForProduct');
  const groups: PosProductOptionGroup[] = [
    {
      id: 1,
      name: 'Ingredientes',
      min_select: 0,
      max_select: 2,
      is_required: false,
      scope: 'per_unit',
      options: [{ id: 11, name: 'Tocineta', price_delta: 5000 }],
    } as PosProductOptionGroup,
  ];
  const tocineta: PosOptionSelection = {
    option_ids: [11],
    labels: ['Tocineta'],
    delta: 5000,
    delta_parts: { per_unit: 5000, per_line: 0 },
  };
  const burger = {
    id: 80,
    name: 'Hamburguesa',
    final_price: 20000,
    active_promotion: null,
    product_variants: [
      { id: 1, name: 'Sencilla', final_price: 20000 },
      { id: 2, name: 'Doble', final_price: 28000 },
    ],
  } as unknown as SellableProductOption;
  const soda = { id: 81, name: 'Gaseosa', final_price: 5000, active_promotion: null } as SellableProductOption;

  beforeEach(async () => {
    getGroupsForProduct.calls.reset();
    getGroupsForProduct.and.returnValue(of([]));
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([]) } },
        { provide: TablesService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct } },
        { provide: ToastService, useValue: { warning: () => {}, error: () => {}, info: () => {} } },
      ],
    })
      .overrideComponent(AddItemsModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
  });
  afterEach(() => fixture.destroy());

  const pickVariant = (variantId: number, quantity: number): void => {
    const c = fixture.componentInstance;
    c.chooseVariant(variantId);
    c.setVariantModalQty(quantity);
    c.confirmVariant();
  };

  it('variantes: el «+» no suma a ciegas, abre el selector de variante y cantidad', () => {
    const c = fixture.componentInstance;
    c.setQty(burger, 1);
    expect(c.quantityOf(80)).toBe(0);
    expect(c.variantModal()?.product.id).toBe(80);
    expect(c.variantModal()?.variantId).toBeNull();
    expect(c.variantModal()?.quantity).toBe(1);

    // Sin variante elegida, «Agregar» no hace nada.
    c.confirmVariant();
    expect(c.variantModal()).not.toBeNull();
    expect(c.quantityOf(80)).toBe(0);

    pickVariant(2, 3);
    expect(c.variantModal()).toBeNull();
    expect(c.quantityOf(80)).toBe(3);
    expect(c.optionLinesOf(80).map((l) => [l.variantId, l.quantity])).toEqual([[2, 3]]);
    expect(c.totalPreview()).toBe(84000);
  });

  it('tocar la fila de un producto con variantes también abre el selector', () => {
    const c = fixture.componentInstance;
    c.onRowBodyClick(burger);
    expect(c.variantModal()?.product.id).toBe(80);
    expect(c.quantityOf(80)).toBe(0);
  });

  it('cada variante es su propia línea en el detalle y en lo que se envía a la cuenta', () => {
    const c = fixture.componentInstance;
    const sent: TableSessionAddItem[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    c.setQty(burger, 1);
    pickVariant(1, 2);
    c.setQty(burger, 3);
    pickVariant(2, 1);
    c.setQty(burger, 4);
    pickVariant(1, 1);

    expect(c.quantityOf(80)).toBe(4);
    expect(c.detailSheetLines().map((l) => [l.view.variantLabel, l.view.quantity, l.view.lineTotal])).toEqual([
      ['Sencilla', 3, 60000],
      ['Doble', 1, 28000],
    ]);
    expect(c.totalPreview()).toBe(88000);
    expect(c.hasMissingVariant()).toBeFalse();
    expect(c.selectedVariantLabel(burger)).toBe('Sencilla, Doble');

    c.onSubmit();
    expect(sent).toEqual([
      { product_id: 80, quantity: 3, product_variant_id: 1, option_ids: [] },
      { product_id: 80, quantity: 1, product_variant_id: 2, option_ids: [] },
    ]);
  });

  it('variante con adiciones: tras la variante abre el selector de adiciones con su precio y cantidad', () => {
    getGroupsForProduct.and.returnValue(of(groups));
    const c = fixture.componentInstance;
    const sent: TableSessionAddItem[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    c.setQty(burger, 1);
    pickVariant(2, 2);
    expect(c.quantityOf(80)).toBe(0);
    expect(c.optionSelector()?.variantId).toBe(2);
    expect(c.optionSelector()?.quantity).toBe(2);
    expect(c.optionSelector()?.basePrice).toBe(28000);

    c.onOptionsConfirmed({ ...tocineta, quantity: 2 });
    expect(c.quantityOf(80)).toBe(2);
    expect(c.totalPreview()).toBe(2 * (28000 + 5000));
    const [line] = c.detailSheetLines();
    expect(line.view.variantLabel).toBe('Doble');
    expect(line.view.addOns).toEqual(['Tocineta']);
    // El total de la línea incluye sus adiciones (suma de líneas = subtotal sin promo).
    expect(line.view.lineTotal).toBe(66000);

    c.onSubmit();
    expect(sent).toEqual([
      { product_id: 80, quantity: 2, product_variant_id: 2, option_ids: [11] },
    ]);
  });

  it('producto simple: el «+» suma directo, sin selector', () => {
    const c = fixture.componentInstance;
    c.setQty(soda, 1);
    c.setQty(soda, 2);
    expect(c.variantModal()).toBeNull();
    expect(c.optionSelector()).toBeNull();
    expect(c.quantityOf(81)).toBe(2);
  });

  it('en «Tu pedido», el «+» de una línea con variante/adiciones suma esa combinación sin reabrir el selector', () => {
    getGroupsForProduct.and.returnValue(of(groups));
    const c = fixture.componentInstance;
    c.setQty(burger, 1);
    pickVariant(2, 1);
    c.onOptionsConfirmed(tocineta);
    getGroupsForProduct.calls.reset();

    const key = c.detailSheetLines()[0].key;
    c.onDetailQuantity({ key, quantity: 2 });
    expect(c.optionSelector()).toBeNull();
    expect(c.variantModal()).toBeNull();
    expect(getGroupsForProduct).not.toHaveBeenCalled();
    expect(c.quantityOf(80)).toBe(2);
    expect(c.optionLinesOf(80).map((l) => [l.variantId, l.quantity])).toEqual([[2, 2]]);

    c.onDetailQuantity({ key, quantity: 1 });
    expect(c.quantityOf(80)).toBe(1);
    c.onDetailRemove(key);
    expect(c.quantityOf(80)).toBe(0);
    expect(c.optionLinesOf(80)).toEqual([]);
  });

  it('una sola variante llega marcada: solo falta la cantidad', () => {
    const single = { ...burger, id: 82, product_variants: [{ id: 5, name: 'Única', final_price: 15000 }] } as unknown as SellableProductOption;
    const c = fixture.componentInstance;
    c.setQty(single, 2);
    expect(c.variantModal()?.variantId).toBe(5);
    expect(c.variantModal()?.quantity).toBe(2);
    c.confirmVariant();
    expect(c.quantityOf(82)).toBe(2);
  });

  it('Escape cierra solo lo que está encima (selector de variante, cajón), no el modal de la mesa', () => {
    const c = fixture.componentInstance;
    expect(c.modalEscapeSuspended()).toBeFalse();
    c.setQty(burger, 1);
    expect(c.modalEscapeSuspended()).toBeTrue();
    c.onEscape();
    expect(c.variantModal()).toBeNull();
    expect(c.modalEscapeSuspended()).toBeFalse();

    c.setQty(soda, 1);
    c.detailsOpen.set(true);
    expect(c.detailsVisible()).toBeTrue();
    expect(c.modalEscapeSuspended()).toBeTrue();
    c.onEscape();
    expect(c.detailsVisible()).toBeFalse();
    expect(c.quantityOf(81)).toBe(1);
    expect(c.modalEscapeSuspended()).toBeFalse();
  });

  // FIX2 — confirmar una variante mientras cargan sus adiciones no se pierde.
  describe('variante con adiciones mientras cargan los grupos (FIX2)', () => {
    let pending: Subject<PosProductOptionGroup[]>;
    let toastError: jasmine.Spy;

    beforeEach(() => {
      pending = new Subject<PosProductOptionGroup[]>();
      getGroupsForProduct.and.returnValue(pending.asObservable());
      toastError = spyOn(TestBed.inject(ToastService), 'error');
    });

    it('el selector sigue abierto cargando, otro «+» no lo reabre y al llegar los grupos abre las adiciones', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 2);
      const modal = c.variantModal();
      expect(modal?.variantId).toBe(2);
      expect(modal?.quantity).toBe(2);
      expect(c.confirmingVariantFor()).toBe(80);

      // «+» de la fila y otro «Agregar» mientras carga: no pasa nada.
      c.setQty(burger, 1);
      c.confirmVariant();
      expect(c.variantModal()).toBe(modal);
      expect(getGroupsForProduct).toHaveBeenCalledTimes(1);

      pending.next(groups);
      expect(c.variantModal()).toBeNull();
      expect(c.confirmingVariantFor()).toBeNull();
      expect(c.optionSelector()?.variantId).toBe(2);
      expect(c.optionSelector()?.quantity).toBe(2);
    });

    it('si la consulta falla: toast y el selector sigue abierto con la variante y la cantidad intactas', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 3);
      pending.error(new OptionGroupsLoadError());

      expect(toastError).toHaveBeenCalledWith(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
      expect(c.variantModal()?.variantId).toBe(2);
      expect(c.variantModal()?.quantity).toBe(3);
      expect(c.confirmingVariantFor()).toBeNull();
      expect(c.quantityOf(80)).toBe(0);

      // Reintento: «Agregar» otra vez.
      getGroupsForProduct.and.returnValue(of(groups));
      c.confirmVariant();
      expect(c.variantModal()).toBeNull();
      expect(c.optionSelector()?.variantId).toBe(2);
      expect(c.optionSelector()?.quantity).toBe(3);
    });

    it('mientras carga, la variante y la cantidad quedan fijas y un solo toque basta (FIX3)', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 2);
      // Toques sobre las opciones o la cantidad mientras carga: no cambian nada.
      c.chooseVariant(1);
      c.setVariantModalQty(5);
      expect(c.variantModal()?.variantId).toBe(2);
      expect(c.variantModal()?.quantity).toBe(2);

      pending.next(groups);
      expect(c.confirmingVariantFor()).toBeNull();
      expect(c.variantModal()).toBeNull();
      expect(c.optionSelector()?.variantId).toBe(2);
      expect(c.optionSelector()?.quantity).toBe(2);
    });

    it('cerrado y reabierto con «Variante» mientras cargaba: el nuevo «Agregar» espera la misma consulta y responde al primer toque (FIX3)', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 2);
      c.closeVariantModal();
      expect(c.confirmingVariantFor()).toBeNull();

      c.openVariantModal(burger as RowOption);
      pickVariant(1, 3);
      expect(c.confirmingVariantFor()).toBe(80);
      expect(getGroupsForProduct).toHaveBeenCalledTimes(1);

      pending.next(groups);
      expect(c.confirmingVariantFor()).toBeNull();
      expect(c.variantModal()).toBeNull();
      expect(c.optionSelector()?.variantId).toBe(1);
      expect(c.optionSelector()?.quantity).toBe(3);
    });

    it('cerrado y reabierto sin confirmar: la respuesta vieja no agrega ni cierra nada (FIX3)', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 2);
      c.closeVariantModal();
      c.openVariantModal(burger as RowOption);
      pending.next(groups);
      expect(c.variantModal()?.product.id).toBe(80);
      expect(c.optionSelector()).toBeNull();
      expect(c.quantityOf(80)).toBe(0);
    });

    it('«Agregar a la cuenta» cerrado y reabierto mientras cargaba: la variante no queda bloqueada (REV-r4)', async () => {
      const c = fixture.componentInstance;
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      c.setQty(burger, 1);
      pickVariant(2, 2);
      expect(c.confirmingVariantFor()).toBe(80);

      fixture.componentRef.setInput('isOpen', false);
      await fixture.whenStable();
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      expect(c.confirmingVariantFor()).toBeNull();

      c.openVariantModal(burger as RowOption);
      c.chooseVariant(1);
      expect(c.variantModal()?.variantId).withContext('las opciones responden').toBe(1);
      pending.next(groups);
      expect(c.confirmingVariantFor()).toBeNull();
      expect(c.variantModal()?.variantId).withContext('la respuesta vieja no cierra el selector nuevo').toBe(1);
      expect(c.optionSelector()).toBeNull();
    });

    it('abrir otro selector de variante descarta una confirmación pendiente (REV-r4)', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(2, 2);
      c.openVariantModal(burger as RowOption);
      expect(c.confirmingVariantFor()).toBeNull();
    });

    it('cerrado mientras cargaba: no abre las adiciones ni agrega nada', () => {
      const c = fixture.componentInstance;
      c.setQty(burger, 1);
      pickVariant(1, 1);
      c.onEscape();
      expect(c.variantModal()).toBeNull();
      pending.next(groups);
      expect(c.optionSelector()).toBeNull();
      expect(c.quantityOf(80)).toBe(0);
    });
  });

  it('«Tu pedido (N productos)» cuenta unidades, como la tienda en línea (FIX3)', () => {
    const c = fixture.componentInstance;
    c.setQty(burger, 1);
    pickVariant(1, 2);
    c.setQty(burger, 3);
    pickVariant(2, 1);
    c.setQty(soda, 1);
    // 3 líneas (Sencilla, Doble, Gaseosa) con 4 unidades: dice «4 productos».
    expect(c.detailSheetLines().length).toBe(3);
    expect(c.detailItemCount()).toBe(4);
  });

  it('el rótulo accesible de la fila dice «Elegir adiciones» cuando ya se sabe que las tiene (FIX3)', () => {
    getGroupsForProduct.and.returnValue(of(groups));
    const c = fixture.componentInstance;
    const row = soda as RowOption;
    expect(c.rowAriaLabel(row)).toBe('Agregar uno de Gaseosa');
    c.setQty(soda, 1);
    expect(c.rowAriaLabel(row)).toBe('Elegir adiciones de Gaseosa');
    expect(c.rowAriaLabel(burger as RowOption)).toBe('Elegir variante de Hamburguesa');
  });

  it('QUI-1535: sin elegir, la fila muestra «desde» la variante más barata', () => {
    const c = fixture.componentInstance;
    const row = { ...burger, variants_price: { price: 20000, regular_price: 20000, from: true } } as RowOption;
    expect(c.rowListPrice(row)).toBe(20000);
    expect(c.rowPriceIsFrom(row)).toBeTrue();
    c.setQty(burger, 1);
    pickVariant(2, 1);
    expect(c.rowListPrice(row)).toBe(28000);
    expect(c.rowPriceIsFrom(row)).toBeFalse();
  });

  it('dos variantes distintas: precio de la fila «desde» la menor; los totales no cambian (FIX2)', () => {
    const c = fixture.componentInstance;
    c.setQty(burger, 1);
    pickVariant(2, 1);
    expect(c.rowPriceIsFrom(burger)).toBeFalse();
    expect(c.rowListPrice(burger)).toBe(28000);
    c.setQty(burger, 2);
    pickVariant(1, 1);
    expect(c.rowPriceIsFrom(burger)).toBeTrue();
    expect(c.rowListPrice(burger)).toBe(20000);
    expect(c.totalPreview()).toBe(48000);
  });
});

/** QUI-1318 — alto que el teclado del celular tapa debajo de lo visible. */
describe('keyboardInsetPx (QUI-1318)', () => {
  it('sin teclado no hay nada tapado', () => {
    expect(keyboardInsetPx(800, { height: 800, offsetTop: 0, scale: 1 })).toBe(0);
  });

  it('con el teclado abierto devuelve el alto que tapa abajo', () => {
    expect(keyboardInsetPx(800, { height: 500, offsetTop: 0, scale: 1 })).toBe(300);
  });

  it('si Safari desplazó la vista hacia arriba, descuenta lo que quedó arriba', () => {
    expect(keyboardInsetPx(800, { height: 450, offsetTop: 50, scale: 1 })).toBe(300);
  });

  it('con zoom de dedos no es teclado: no infla el pie', () => {
    expect(keyboardInsetPx(800, { height: 400, offsetTop: 100, scale: 2 })).toBe(0);
  });

  it('una diferencia de redondeo de un píxel o menos se ignora', () => {
    expect(keyboardInsetPx(800, { height: 799.4, offsetTop: 0, scale: 1 })).toBe(0);
  });
});

/** QUI-1318 — el resumen del pie, con la plantilla real del modal. */
describe('AddItemsModalComponent — resumen del pie (QUI-1318)', () => {
  class FakeViewport extends EventTarget {
    height = window.innerHeight;
    offsetTop = 0;
    scale = 1;
  }

  let fixture: ComponentFixture<AddItemsModalComponent>;
  let viewport: FakeViewport;
  const pizza: any = { id: 70, name: 'Pizza', final_price: 45000, active_promotion: null };
  const soda: any = { id: 71, name: 'Gaseosa', final_price: 5000, active_promotion: null };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([]) } },
        { provide: TablesService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct: () => of([]) } },
        { provide: ToastService, useValue: { warning: () => {}, error: () => {}, info: () => {} } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (n: number) => `$${n}`, loadCurrency: () => Promise.resolve(), currencyCode: signal('COP') },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
    viewport = new FakeViewport();
    spyOn<any>(fixture.componentInstance, 'readVisualViewport').and.returnValue(viewport);
  });
  afterEach(() => fixture.destroy());

  const open = async (): Promise<HTMLElement> => {
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  };
  const choose = async (picks: Array<[any, number]>): Promise<void> => {
    const c = fixture.componentInstance;
    c.productById.set(new Map(picks.map(([row]) => [row.id, row])));
    c.selectedQty.set(new Map(picks.map(([row, qty]) => [row.id, qty])));
    await fixture.whenStable();
  };
  const byTestId = <T extends HTMLElement = HTMLElement>(host: HTMLElement, id: string): T | null =>
    host.querySelector<T>(`[data-testid="${id}"]`);
  const text = (host: HTMLElement, id: string): string =>
    (byTestId(host, id)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const submitButton = (host: HTMLElement): HTMLButtonElement =>
    host.querySelector('[data-testid="add-items-submit"] button') as HTMLButtonElement;

  it('sin selección: subtotal en cero, invita a elegir y no deja agregar', async () => {
    const host = await open();
    expect(byTestId(host, 'add-items-summary')).not.toBeNull();
    expect(text(host, 'add-items-subtotal')).toBe('$0');
    expect(text(host, 'add-items-items')).toBe('Elige productos de la lista');
    expect(byTestId(host, 'add-items-count')).toBeNull();
    expect(text(host, 'add-items-submit')).toBe('Agregar a la mesa');
    expect(submitButton(host).disabled).toBeTrue();
    expect(byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.disabled).toBeTrue();
  });

  it('con selección: cuenta los productos, destaca el subtotal y el botón los envía a la mesa', async () => {
    const host = await open();
    const sent: any[] = [];
    fixture.componentInstance.addItems.subscribe((items) => sent.push(...items));
    await choose([[pizza, 2], [soda, 1]]);

    expect(text(host, 'add-items-count')).toBe('2');
    expect(text(host, 'add-items-items')).toBe('2 productos');
    expect(text(host, 'add-items-subtotal')).toBe('$95000');
    expect(submitButton(host).disabled).toBeFalse();

    submitButton(host).click();
    expect(sent).toEqual([
      { product_id: 70, quantity: 2, option_ids: [] },
      { product_id: 71, quantity: 1, option_ids: [] },
    ]);
  });

  it('QUI-1362: una adición obligatoria bloquea «Agregar» hasta elegirla', async () => {
    spyOn(TestBed.inject(PosProductOptionsService), 'getGroupsForProduct').and.returnValue(of([{
      id: 2, name: 'Término de la carne', min_select: 0, max_select: 1, is_required: true, scope: 'per_unit',
      options: [{ id: 21, name: 'Tres cuartos', price_delta: 0 }],
    } as PosProductOptionGroup]));
    const host = await open();
    const c = fixture.componentInstance;
    c.onRowBodyClick(pizza);
    await fixture.whenStable();
    const selector = host.querySelector<HTMLElement>('app-pos-option-selector')!;
    const add = () => Array.from(selector.querySelectorAll('button')).pop() as HTMLButtonElement;
    expect(add().disabled).toBeTrue();
    expect(selector.textContent).toContain('Elige 1 opción en Término de la carne');
    expect(c.quantityOf(70)).toBe(0);

    selector.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click();
    await fixture.whenStable();
    expect(add().disabled).toBeFalse();
    add().click();
    const sent: any[] = [];
    c.addItems.subscribe((items) => sent.push(...items));
    c.onSubmit();
    expect(sent.map((i) => i.option_ids)).toEqual([[21]]);
  });

  it('«Ver detalle» abre el cajón «Tu pedido» de la tienda con las líneas y los montos de siempre', async () => {
    const host = await open();
    await choose([[{ ...pizza, image_url: 'https://cdn/pizza.jpg' }, 2]]);
    const toggle = byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!;
    expect(text(host, 'add-items-items')).toBe('1 producto');

    toggle.click();
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const sheet = byTestId(host, 'add-items-details')!;
    const drawer = sheet.querySelector('.sheet-drawer')!;
    expect(drawer).not.toBeNull();
    expect(sheet.querySelector('.sheet-overlay')).not.toBeNull();
    const title = (drawer.querySelector('.sheet-title')!.textContent ?? '').replace(/\s+/g, ' ').trim();
    // Como en la tienda, el cajón cuenta unidades (2 pizzas); el pie sigue con productos distintos.
    expect(title).toBe('Tu pedido (2 productos)');
    const lines = drawer.querySelectorAll('app-order-line-item');
    expect(lines.length).toBe(1);
    const line = lines[0] as HTMLElement;
    expect(line.querySelector('h4')!.textContent!.trim()).toBe('Pizza');
    expect(line.querySelector('img')!.getAttribute('src')).toBe('https://cdn/pizza.jpg');
    expect(line.textContent).toContain('$45000 c/u');
    expect(line.textContent).toContain('$90000');
    expect(line.querySelector('[aria-label="Aumentar cantidad"]')).not.toBeNull();
    expect(line.querySelector('[aria-label="Eliminar Pizza"]')).not.toBeNull();
    expect(text(host, 'order-sheet-total')).toBe('$90000');
    expect(text(host, 'order-sheet-cta')).toBe('Agregar a la mesa');

    // Cerrar con la X del cajón.
    (drawer.querySelector('.sheet-close') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).toBeNull();
    expect(toggle.textContent!.trim()).toBe('Ver detalle');

    // Y también al tocar fuera (velo) o con el mismo botón del pie.
    toggle.click();
    await fixture.whenStable();
    (host.querySelector('.sheet-overlay') as HTMLElement).click();
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).toBeNull();
  });

  it('en el cajón, −/+ cambian la cantidad de la selección y eliminar la quita (se cierra al quedar vacía)', async () => {
    const host = await open();
    await choose([[pizza, 2], [soda, 1]]);
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();
    const c = fixture.componentInstance;
    const lineOf = (name: string): HTMLElement =>
      Array.from(host.querySelectorAll<HTMLElement>('.sheet-drawer app-order-line-item')).find(
        (el) => el.querySelector('h4')!.textContent!.trim() === name,
      )!;

    (lineOf('Pizza').querySelector('[aria-label="Aumentar cantidad"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(c.quantityOf(70)).toBe(3);
    expect(text(host, 'add-items-subtotal')).toBe('$140000');
    expect(text(host, 'order-sheet-total')).toBe('$140000');

    (lineOf('Pizza').querySelector('[aria-label="Disminuir cantidad"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(c.quantityOf(70)).toBe(2);

    (lineOf('Gaseosa').querySelector('[aria-label="Eliminar Gaseosa"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(c.quantityOf(71)).toBe(0);
    expect(host.querySelectorAll('.sheet-drawer app-order-line-item').length).toBe(1);

    (lineOf('Pizza').querySelector('[aria-label="Eliminar Pizza"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).toBeNull();
    expect(c.detailsOpen()).toBeFalse();
  });

  it('el cajón muestra variante, adiciones, nota y «Para llevar» de la línea', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const burger = {
      id: 72,
      name: 'Hamburguesa',
      final_price: 20000,
      active_promotion: null,
      product_variants: [{ id: 9, name: 'Doble', final_price: 20000, attributes: [] }],
    } as unknown as SellableProductOption;
    const queso: PosOptionSelection = {
      labels: ['Queso extra'],
      option_ids: [1],
      delta: 3000,
      delta_parts: { per_unit: 3000, per_line: 0 },
    };
    await choose([[burger, 2]]);
    c.takeawayIds.set(new Set([72]));
    c.notesByProduct.set(new Map([[72, 'sin cebolla']]));
    c.optionLinesByProduct.set(
      new Map([[72, [{ key: 'k', quantity: 2, variantId: 9, selection: queso }]]]),
    );
    await fixture.whenStable();
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();
    const line = host.querySelector('.sheet-drawer app-order-line-item') as HTMLElement;
    expect(line.textContent).toContain('Doble');
    expect(line.textContent).toContain('+ Queso extra');
    // El total de la línea incluye las adiciones: 2 × (20.000 + 3.000).
    expect(line.textContent).toContain('$46000');
    expect(line.textContent).toContain('sin cebolla');
    expect(line.textContent).toContain('Para llevar');
  });

  it('Escape con el cajón abierto cierra solo el cajón y conserva la selección', async () => {
    const host = await open();
    const closed: boolean[] = [];
    fixture.componentInstance.isOpenChange.subscribe((open) => closed.push(open));
    await choose([[pizza, 2]]);
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).toBeNull();
    expect(closed).toEqual([]);
    expect(fixture.componentInstance.quantityOf(70)).toBe(2);
  });

  it('cada línea de «Tu pedido» lleva el precio con sus adiciones y las líneas suman el total (E2E D3)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const horno = { id: 80, name: 'Pizza Horno', final_price: 45000, active_promotion: null };
    const burger = { id: 81, name: 'Hamburguesa Clásica', final_price: 20000, active_promotion: null };
    const lasana = { id: 82, name: 'Lasaña', final_price: 30000, active_promotion: null };
    const quesoTocineta: PosOptionSelection = {
      labels: ['Extra queso', 'Extra tocineta'],
      option_ids: [1, 2],
      delta: 11000,
      delta_parts: { per_unit: 11000, per_line: 0 },
    };
    const conQueso: PosOptionSelection = {
      labels: ['Con queso'],
      option_ids: [3],
      delta: 3000,
      delta_parts: { per_unit: 3000, per_line: 0 },
    };
    await choose([[horno, 1], [burger, 1], [lasana, 1]]);
    c.optionLinesByProduct.set(
      new Map([
        [80, [{ key: 'a', quantity: 1, selection: quesoTocineta }]],
        [81, [{ key: 'b', quantity: 1, selection: conQueso }]],
      ]),
    );
    await fixture.whenStable();
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();

    const lines = Array.from(host.querySelectorAll<HTMLElement>('.sheet-drawer app-order-line-item'));
    expect(lines.map((line) => line.querySelector('h4')!.textContent!.trim())).toEqual([
      'Pizza Horno',
      'Hamburguesa Clásica',
      'Lasaña',
    ]);
    expect(lines[0].textContent).toContain('$56000');
    expect(lines[0].textContent).not.toContain('$45000');
    expect(lines[1].textContent).toContain('$23000');
    expect(lines[1].textContent).not.toContain('$20000');
    expect(lines[2].textContent).toContain('$30000');
    const sum = c.detailSheetLines().reduce((acc, line) => acc + line.view.lineTotal, 0);
    expect(sum).toBe(109000);
    expect(text(host, 'order-sheet-total')).toBe('$109000');
  });

  describe('alto del cajón «Tu pedido» en pantalla real (E2E D2)', () => {
    let frame: HTMLIFrameElement | null = null;
    afterEach(() => {
      frame?.remove();
      frame = null;
    });

    interface SheetLayout {
      drawerTop: number;
      linesHeight: number;
      linesScrollable: boolean;
      lastLineReachable: boolean;
      totalInsideDrawer: boolean;
      totalAboveCta: boolean;
      ctaOnScreen: boolean;
      handle: { width: number; height: number };
    }

    /** Copia el modal abierto (con el cajón) a un iframe del tamaño pedido y lo mide. */
    const measure = async (host: HTMLElement, width: number, height: number): Promise<SheetLayout> => {
      frame?.remove();
      frame = document.createElement('iframe');
      frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;height:${height}px;border:0`;
      document.body.appendChild(frame);
      const doc = frame.contentDocument!;
      doc.open();
      // `data-ui-scale` como en el panel: activa los mínimos táctiles de 44 px.
      doc.write('<!doctype html><html data-ui-scale><head></head><body style="margin:0"></body></html>');
      doc.close();
      const loads: Promise<unknown>[] = [];
      document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
        const clone = node.cloneNode(true) as HTMLElement;
        if (node instanceof HTMLLinkElement) {
          (clone as HTMLLinkElement).href = node.href;
          loads.push(new Promise((done) => (clone.onload = clone.onerror = done)));
        }
        doc.head.appendChild(clone);
      });
      const still = doc.createElement('style');
      still.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
      doc.head.appendChild(still);
      doc.body.appendChild(doc.importNode(host.querySelector('[data-vendix-modal-wrapper]')!, true));
      await Promise.all(loads);
      await new Promise((done) => setTimeout(done, 50));

      const drawer = doc.querySelector('.sheet-drawer') as HTMLElement;
      const lines = doc.querySelector('.sheet-lines') as HTMLElement;
      const total = doc.querySelector('[data-testid="order-sheet-total"]') as HTMLElement;
      const cta = doc.querySelector('[data-testid="order-sheet-cta"]') as HTMLElement;
      const handle = doc.querySelector('.sheet-handle') as HTMLElement;
      const box = drawer.getBoundingClientRect();
      const totalBox = total.getBoundingClientRect();
      const ctaBox = cta.getBoundingClientRect();
      lines.scrollTop = lines.scrollHeight;
      const all = lines.querySelectorAll('app-order-line-item');
      const last = all[all.length - 1].getBoundingClientRect();
      const linesBox = lines.getBoundingClientRect();
      const handleBox = handle.getBoundingClientRect();
      return {
        drawerTop: Math.round(box.top),
        linesHeight: Math.round(linesBox.height),
        linesScrollable:
          lines.scrollHeight <= lines.clientHeight + 1 ||
          frame.contentWindow!.getComputedStyle(lines).overflowY === 'auto',
        lastLineReachable: last.bottom <= linesBox.bottom + 1,
        totalInsideDrawer: totalBox.top >= box.top - 1 && totalBox.bottom <= box.bottom + 1,
        totalAboveCta: totalBox.bottom <= ctaBox.top + 1,
        ctaOnScreen: ctaBox.bottom <= Math.min(box.bottom, height) + 1,
        handle: { width: Math.round(handleBox.width), height: Math.round(handleBox.height) },
      };
    };

    const openWithLines = async (count: number): Promise<HTMLElement> => {
      const host = await open();
      const dishes = Array.from({ length: count }, (_, i) => ({
        id: 300 + i,
        name: `Plato ${i + 1}`,
        final_price: 9000,
        active_promotion: null,
      }));
      // Solo la selección, sin filas en la lista: el panel queda bajito, como
      // al buscar un producto y abrir «Ver detalle» (lo que vio el E2E).
      await choose(dishes.map((dish): [any, number] => [dish, 1]));
      byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
      await fixture.whenStable();
      return host;
    };

    const sizes: Array<[number, number]> = [
      [1280, 800],
      [1366, 768],
      [768, 1024],
      [360, 800],
      [375, 667],
      [390, 844],
      [412, 915],
    ];
    for (const [width, height] of sizes) {
      it(`${width}×${height}: total y «Agregar a la mesa» siempre a la vista; las líneas se desplazan`, async () => {
        const host = await openWithLines(6);
        const layout = await measure(host, width, height);
        expect(layout.drawerTop).withContext('el cajón cabe en la pantalla').toBeGreaterThanOrEqual(0);
        expect(layout.totalInsideDrawer).withContext('«Subtotal estimado» dentro del cajón').toBeTrue();
        expect(layout.totalAboveCta).withContext('el total va sobre el botón').toBeTrue();
        expect(layout.ctaOnScreen).withContext('el botón dentro del cajón y de la pantalla').toBeTrue();
        expect(layout.linesScrollable).withContext('las líneas que no caben se desplazan').toBeTrue();
        expect(layout.lastLineReachable).withContext('se llega a la última línea').toBeTrue();
        // Al menos dos líneas compactas a la vista (~70 px cada una).
        expect(layout.linesHeight).withContext('alto de las líneas').toBeGreaterThanOrEqual(140);
      });
    }

    it('con 3 productos en 1280×800 se ven las 3 líneas y el total (caso del E2E)', async () => {
      const host = await openWithLines(3);
      const layout = await measure(host, 1280, 800);
      expect(layout.totalInsideDrawer).toBeTrue();
      expect(layout.ctaOnScreen).toBeTrue();
      expect(layout.linesHeight).toBeGreaterThanOrEqual(3 * 60);
    });

    it('el asa es la barrita de la tienda (44×5), no un círculo de 44 px', async () => {
      const host = await openWithLines(1);
      const layout = await measure(host, 390, 844);
      expect(layout.handle).toEqual({ width: 44, height: 5 });
    });
  });

  it('el botón del cajón cierra el detalle y agrega a la cuenta', async () => {
    const host = await open();
    const sent: any[] = [];
    fixture.componentInstance.addItems.subscribe((items) => sent.push(...items));
    await choose([[pizza, 2]]);
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();

    byTestId<HTMLButtonElement>(host, 'order-sheet-cta')!.click();
    await fixture.whenStable();
    expect(sent).toEqual([{ product_id: 70, quantity: 2, option_ids: [] }]);
    expect(byTestId(host, 'add-items-details')).toBeNull();
  });

  it('en una estación de servicio conserva el rótulo corto «Agregar»', async () => {
    fixture.componentRef.setInput('context', 'station');
    const host = await open();
    expect(text(host, 'add-items-submit')).toBe('Agregar');
  });

  it('con el teclado abierto el pie sube por encima; al cerrar el modal vuelve a cero', async () => {
    const host = await open();
    const summary = byTestId(host, 'add-items-summary')!;
    expect(summary.style.getPropertyValue('--add-items-keyboard-inset')).toBe('0px');

    viewport.height = window.innerHeight - 300;
    viewport.dispatchEvent(new Event('resize'));
    await fixture.whenStable();
    expect(summary.style.getPropertyValue('--add-items-keyboard-inset')).toBe('300px');
    expect(getComputedStyle(summary).paddingBottom).toBe('300px');

    fixture.componentRef.setInput('isOpen', false);
    await fixture.whenStable();
    expect(fixture.componentInstance.keyboardInset()).toBe(0);
    // Cerrado ya no escucha al viewport.
    viewport.dispatchEvent(new Event('resize'));
    expect(fixture.componentInstance.keyboardInset()).toBe(0);
  });

  /** Simula el teclado del celular: `px` de alto tapado abajo (0 = cerrado). */
  const keyboard = async (px: number): Promise<void> => {
    viewport.height = window.innerHeight - px;
    viewport.dispatchEvent(new Event('resize'));
    await fixture.whenStable();
  };
  const searchInput = (host: HTMLElement): HTMLInputElement =>
    host.querySelector('.search-bar input') as HTMLInputElement;

  it('con el teclado abierto oculta el detalle para no tapar el buscador; al cerrarlo vuelve', async () => {
    const host = await open();
    await choose([[pizza, 2]]);
    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();
    expect(byTestId(host, 'add-items-details')).not.toBeNull();

    await keyboard(300);
    expect(byTestId(host, 'add-items-details')).toBeNull();
    expect(text(host, 'add-items-details-toggle')).toBe('Ver detalle');

    await keyboard(0);
    expect(byTestId(host, 'add-items-details')).not.toBeNull();
  });

  it('tocar «Ver detalle» con el teclado abierto cierra el teclado para mostrar el detalle', async () => {
    const host = await open();
    await choose([[pizza, 2]]);
    const input = searchInput(host);
    input.focus();
    expect(document.activeElement).toBe(input);
    await keyboard(300);

    byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!.click();
    await fixture.whenStable();
    expect(document.activeElement).not.toBe(input);
    expect(fixture.componentInstance.detailsOpen()).toBeTrue();

    // iOS baja el teclado al perder el foco: el detalle aparece.
    await keyboard(0);
    expect(byTestId(host, 'add-items-details')).not.toBeNull();
  });

  it('cuando el teclado agranda el pie, trae a la vista el campo enfocado del cuerpo', async () => {
    const host = await open();
    const input = searchInput(host);
    const reveal = spyOn(input, 'scrollIntoView');
    input.focus();

    await keyboard(300);
    expect(reveal).toHaveBeenCalledOnceWith({ block: 'nearest' });

    // Si el teclado se achica, el cuerpo crece: no hace falta desplazar.
    reveal.calls.reset();
    await keyboard(250);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('con el foco en el pie no desplaza nada al abrir el teclado', async () => {
    const host = await open();
    await choose([[pizza, 1]]);
    const toggle = byTestId<HTMLButtonElement>(host, 'add-items-details-toggle')!;
    const reveal = spyOn(toggle, 'scrollIntoView');
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    await keyboard(300);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('el resumen vive en el pie del modal, fuera del cuerpo que se desplaza', async () => {
    const host = await open();
    const summary = byTestId(host, 'add-items-summary')!;
    const body = host.querySelector('.search-bar')!.closest('.overflow-y-auto');
    expect(body).not.toBeNull();
    expect(body!.contains(summary)).toBeFalse();
    expect(summary.closest('.overflow-y-auto')).toBeNull();

    // El pie es el hermano que sigue al cuerpo y no se encoge.
    const footer = summary.parentElement!;
    expect(footer.previousElementSibling).toBe(body);
    expect(getComputedStyle(footer).flexShrink).toBe('0');
  });

  it('con el teclado abierto el pie se compacta y deja alto a la lista; al cerrarlo vuelve completo', async () => {
    const host = await open();
    await choose([[pizza, 2], [soda, 1]]);
    const shown = (el: Element | null): boolean =>
      !!el && getComputedStyle(el).display !== 'none';
    const label = host.querySelector('.order-summary__label');
    const cancel = host.querySelector('.order-summary__cancel');
    const items = byTestId(host, 'add-items-items');
    const info = host.querySelector('.order-summary__info') as HTMLElement;
    const fullHeight = info.getBoundingClientRect().height;
    expect([shown(label), shown(items), shown(cancel)]).toEqual([true, true, true]);

    await keyboard(300);
    // Etiqueta, «N productos» y «Cancelar» (también en la ✕) ceden su alto.
    expect([shown(label), shown(items), shown(cancel)]).toEqual([false, false, false]);
    expect(info.getBoundingClientRect().height).toBeLessThan(fullHeight);
    // Lo esencial sigue a mano: contador, monto, detalle y el botón principal.
    expect(shown(byTestId(host, 'add-items-count'))).toBeTrue();
    expect(shown(byTestId(host, 'add-items-subtotal'))).toBeTrue();
    expect(shown(byTestId(host, 'add-items-details-toggle'))).toBeTrue();
    expect(shown(submitButton(host))).toBeTrue();
    expect(submitButton(host).disabled).toBeFalse();

    await keyboard(0);
    expect([shown(label), shown(items), shown(cancel)]).toEqual([true, true, true]);
    expect(info.getBoundingClientRect().height).toBe(fullHeight);
  });

  it('con el teclado abierto el lector de pantalla oye el resumen completo, sin cambio visual (QUI-1322)', async () => {
    const host = await open();
    await choose([[pizza, 2], [soda, 1]]);
    const amount = byTestId(host, 'add-items-subtotal')!;
    const totals = host.querySelector('.order-summary__totals') as HTMLElement;
    expect(byTestId(host, 'add-items-spoken')).toBeNull();
    expect(amount.hasAttribute('aria-hidden')).toBeFalse();

    await keyboard(300);
    const spoken = byTestId(host, 'add-items-spoken')!;
    expect(text(host, 'add-items-spoken')).toBe('Subtotal estimado, 2 productos, $95000');
    expect(spoken.closest('[aria-hidden="true"]')).toBeNull();
    // Una sola frase: el monto visible no se repite.
    expect(amount.getAttribute('aria-hidden')).toBe('true');
    // Al explorar tocando el monto, bajo el dedo está la frase.
    amount.scrollIntoView({ block: 'center' });
    const box = amount.getBoundingClientRect();
    const touched = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    expect(touched).toBe(spoken);
    // Sigue en el árbol de accesibilidad, pero no se ve ni ocupa espacio.
    const style = getComputedStyle(spoken);
    expect([style.display, style.visibility, style.opacity]).toEqual(['block', 'visible', '0']);
    const size = (): number[] => [totals.offsetWidth, totals.offsetHeight];
    const withSpoken = size();
    spoken.style.display = 'none';
    expect(size()).toEqual(withSpoken);
    spoken.style.display = '';

    await choose([[pizza, 1]]);
    expect(text(host, 'add-items-spoken')).toBe('Subtotal estimado, 1 producto, $45000');

    await keyboard(0);
    expect(byTestId(host, 'add-items-spoken')).toBeNull();
    expect(amount.hasAttribute('aria-hidden')).toBeFalse();
  });

  it('selector de variante: el foco entra al diálogo, Tab gira dentro y al cerrar vuelve al botón que lo abrió (FIX2)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const burger: any = {
      id: 90,
      name: 'Hamburguesa',
      final_price: 20000,
      active_promotion: null,
      product_variants: [
        { id: 1, name: 'Sencilla', final_price: 20000 },
        { id: 2, name: 'Doble', final_price: 28000 },
      ],
    };
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    try {
      c.openVariantModal(burger);
      await fixture.whenStable();
      const dialog = host.querySelector('[data-testid="variant-modal"] [role="dialog"]') as HTMLElement;
      expect(dialog).not.toBeNull();
      const buttons = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled])'));
      expect(document.activeElement).toBe(buttons[0]);

      // Tab en el último control vuelve al primero sin llegar al trap de `app-modal`.
      const docListener = jasmine.createSpy('docKeydown');
      document.addEventListener('keydown', docListener);
      buttons[buttons.length - 1].focus();
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(tab);
      document.removeEventListener('keydown', docListener);
      expect(tab.defaultPrevented).toBeTrue();
      expect(document.activeElement).toBe(buttons[0]);
      expect(docListener).not.toHaveBeenCalled();

      c.closeVariantModal();
      await fixture.whenStable();
      expect(host.querySelector('[data-testid="variant-modal"]')).toBeNull();
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('dos variantes distintas del mismo plato: la fila muestra «desde» la menor sin cambiar el total (FIX2)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const burger: any = {
      id: 90,
      name: 'Hamburguesa',
      final_price: 15000,
      active_promotion: null,
      product_variants: [
        { id: 1, name: 'Sencilla', final_price: 20000 },
        { id: 2, name: 'Doble', final_price: 28000 },
      ],
    };
    c.currentProducts.set([burger]);
    c.productById.set(new Map([[90, burger]]));
    c.setQty(burger, 1);
    c.chooseVariant(2);
    c.confirmVariant();
    await fixture.whenStable();
    expect(text(host, 'add-items-row-price')).toBe('$28000');

    c.setQty(burger, 2);
    c.chooseVariant(1);
    c.confirmVariant();
    await fixture.whenStable();
    expect(text(host, 'add-items-row-price')).toBe('desde $20000');
    expect(c.totalPreview()).toBe(48000);
  });

  it('el botón «Variante» de la fila suma otra variante: lo dice y muestra las elegidas aparte (REV-r4)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const burger: any = {
      id: 91,
      name: 'Hamburguesa',
      final_price: 20000,
      active_promotion: null,
      product_variants: [
        { id: 1, name: 'Sencilla', final_price: 20000 },
        { id: 2, name: 'Doble', final_price: 28000 },
      ],
    };
    c.currentProducts.set([burger]);
    c.productById.set(new Map([[91, burger]]));
    await fixture.whenStable();
    expect(text(host, 'add-items-variant-button')).toBe('Elegir variante');
    expect(text(host, 'add-items-variant-chosen')).toBe('Variante');

    c.setQty(burger, 1);
    c.chooseVariant(1);
    c.confirmVariant();
    await fixture.whenStable();
    expect(text(host, 'add-items-variant-chosen')).toBe('Sencilla');
    expect(text(host, 'add-items-variant-button')).toBe('+ Otra variante');
  });

  it('«+» con variantes y cerrar el selector sin agregar: la fila vuelve a 0 y el siguiente «+» abre con 1 (DV1)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    const burger: any = {
      id: 92,
      name: 'Hamburguesa',
      final_price: 20000,
      active_promotion: null,
      product_variants: [
        { id: 1, name: 'Sencilla', final_price: 20000 },
        { id: 2, name: 'Doble', final_price: 28000 },
      ],
    };
    c.currentProducts.set([burger]);
    c.productById.set(new Map([[92, burger]]));
    await fixture.whenStable();
    const rowQty = (): HTMLInputElement =>
      host.querySelector('.qty-controls input[aria-label="Cantidad"]') as HTMLInputElement;
    const rowPlus = (): HTMLButtonElement =>
      host.querySelector('.qty-controls button[aria-label="Aumentar cantidad"]') as HTMLButtonElement;

    rowPlus().click();
    await fixture.whenStable();
    expect(c.variantModal()?.quantity).toBe(1);
    // Con el selector abierto la fila no marca 1 detrás: aún no hay nada.
    expect(rowQty().value).toBe('0');

    (host.querySelector('.variant-modal__close') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(c.variantModal()).toBeNull();
    expect(c.quantityOf(92)).toBe(0);
    expect(rowQty().value).toBe('0');

    rowPlus().click();
    await fixture.whenStable();
    expect(c.variantModal()?.quantity).toBe(1);
    expect(rowQty().value).toBe('0');
  });

  it('producto simple: el «+» y el «−» de la fila siguen sumando y restando directo (DV1)', async () => {
    const host = await open();
    const c = fixture.componentInstance;
    c.currentProducts.set([soda]);
    c.productById.set(new Map([[soda.id, soda]]));
    await fixture.whenStable();
    const rowQty = (): HTMLInputElement =>
      host.querySelector('.qty-controls input[aria-label="Cantidad"]') as HTMLInputElement;
    const rowButton = (label: string): HTMLButtonElement =>
      host.querySelector(`.qty-controls button[aria-label="${label}"]`) as HTMLButtonElement;

    rowButton('Aumentar cantidad').click();
    await fixture.whenStable();
    rowButton('Aumentar cantidad').click();
    await fixture.whenStable();
    expect(c.quantityOf(soda.id)).toBe(2);
    expect(rowQty().value).toBe('2');

    rowButton('Disminuir cantidad').click();
    await fixture.whenStable();
    expect(c.quantityOf(soda.id)).toBe(1);
    expect(rowQty().value).toBe('1');
  });
});

/**
 * QUI-1321 — «Buscar productos por categorías» (restaurant.table_search_by_categories).
 * Flag apagado: todo igual (busca y lista productos). Flag encendido: el modal
 * abre en la lista de categorías → productos de la categoría → vuelve a
 * categorías; la cabecera de la categoría trae flecha atrás.
 */
describe('AddItemsModalComponent — búsqueda por categorías (QUI-1321)', () => {
  let fixture: ComponentFixture<AddItemsModalComponent>;
  let getProducts: jasmine.Spy;
  let getAllCategories: jasmine.Spy;

  const pizza: any = { id: 70, name: 'Pizza', final_price: 45000, active_promotion: null };
  const soda: any = { id: 71, name: 'Gaseosa', final_price: 5000, active_promotion: null };
  const categories: any[] = [
    { id: 1, name: 'Bebidas', slug: 'bebidas', product_count: 3 },
    { id: 2, name: 'Postres', slug: 'postres', product_count: 1 },
    { id: 9, name: 'Vacía', slug: 'vacia', product_count: 0 },
  ];

  beforeEach(async () => {
    getProducts = jasmine.createSpy('getProducts').and.returnValue(
      of({ data: [pizza, soda], pagination: { limit: 30, hasNext: false } }),
    );
    getAllCategories = jasmine.createSpy('getAllCategories').and.returnValue(of(categories));
    await TestBed.configureTestingModule({
      imports: [AddItemsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { getProducts } },
        { provide: CategoriesService, useValue: { getAllCategories } },
        { provide: TablesService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct: () => of([]) } },
        { provide: ToastService, useValue: { warning: () => {}, error: () => {}, info: () => {} } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (n: number) => `$${n}`, loadCurrency: () => Promise.resolve() },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AddItemsModalComponent);
  });
  afterEach(() => fixture.destroy());

  const open = async (searchByCategories: boolean, searchTerm = ''): Promise<HTMLElement> => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('searchByCategories', searchByCategories);
    if (searchTerm) fixture.componentInstance.searchTerm.set(searchTerm);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  };
  const categoriesList = (host: HTMLElement): HTMLElement | null =>
    host.querySelector('[data-testid="add-items-categories"]');
  const backButton = (host: HTMLElement): HTMLButtonElement | null =>
    host.querySelector('[data-testid="add-items-back"]');
  const productRows = (host: HTMLElement): HTMLElement[] =>
    Array.from(host.querySelectorAll('.product-row'));
  const categoryRows = (host: HTMLElement): HTMLButtonElement[] =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('.category-row'));

  it('con el flag apagado no pide categorías y lista productos como siempre', async () => {
    const host = await open(false);
    expect(getAllCategories).not.toHaveBeenCalled();
    expect(categoriesList(host)).toBeNull();
    expect(backButton(host)).toBeNull();
    expect(getProducts).toHaveBeenCalled();
    expect(productRows(host).length).toBe(2);
  });

  it('QUI-1535: la lista general y la búsqueda se piden de menor a mayor precio', async () => {
    await open(false);
    expect(getProducts.calls.mostRecent().args[0].sort_by).toBe('price_asc');
    expect(getProducts.calls.mostRecent().args[0].featured_first).toBeUndefined();
    fixture.componentInstance.onSearchChange('pizza');
    expect(getProducts.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ search: 'pizza', sort_by: 'price_asc' }),
    );
  });

  it('con el flag encendido abre en la lista de categorías (solo las que tienen productos)', async () => {
    const host = await open(true);
    expect(getAllCategories).toHaveBeenCalledTimes(1);
    expect(getProducts).not.toHaveBeenCalled();
    expect(categoriesList(host)).not.toBeNull();
    expect(productRows(host).length).toBe(0);
    const rows = categoryRows(host);
    expect(rows.map((row) => row.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'Bebidas 3 productos',
      'Postres 1 producto',
    ]);
  });

  it('tocar una categoría lista sus productos filtrados y muestra la flecha atrás', async () => {
    const host = await open(true);
    categoryRows(host)[0].click();
    await fixture.whenStable();

    expect(getProducts).toHaveBeenCalled();
    expect(getProducts.calls.mostRecent().args[0].category_id).toBe(1);
    expect(getProducts.calls.mostRecent().args[0].sort_by).toBe('price_asc');
    expect(categoriesList(host)).toBeNull();
    expect(productRows(host).length).toBe(2);
    expect(backButton(host)).not.toBeNull();
  });

  it('agregar un producto se queda en la lista de productos de la categoría (con la selección)', async () => {
    const host = await open(true);
    categoryRows(host)[0].click();
    await fixture.whenStable();
    productRows(host)[0].click();
    await fixture.whenStable();

    const c = fixture.componentInstance;
    expect(c.quantityOf(pizza.id)).toBe(1);
    expect(categoriesList(host)).toBeNull();
    expect(productRows(host).length).toBe(2);
    expect(backButton(host)).not.toBeNull();
  });

  it('la flecha atrás de la cabecera vuelve a la lista de categorías', async () => {
    const host = await open(true);
    categoryRows(host)[1].click();
    await fixture.whenStable();
    expect(backButton(host)).not.toBeNull();

    backButton(host)!.click();
    await fixture.whenStable();
    expect(categoriesList(host)).not.toBeNull();
    expect(backButton(host)).toBeNull();
  });

  it('escribir en el buscador busca productos por texto y al limpiar vuelve a las categorías', async () => {
    const host = await open(true);
    const c = fixture.componentInstance;

    c.onSearchChange('pizza');
    await fixture.whenStable();
    expect(categoriesList(host)).toBeNull();
    expect(backButton(host)).toBeNull();
    const query = getProducts.calls.mostRecent().args[0];
    expect(query.search).toBe('pizza');
    expect(query.category_id).toBeUndefined();
    expect(productRows(host).length).toBe(2);

    c.onSearchChange('');
    await fixture.whenStable();
    expect(categoriesList(host)).not.toBeNull();
    expect(productRows(host).length).toBe(0);
  });

  /**
   * FIX3 P0 — «parte de abajo del listado en blanco» en celular. Copia el
   * modal real (con los estilos que inyecta Karma: Tailwind + SCSS del
   * componente) a un iframe de 360×800 y mide: la lista ocupa todo el cuerpo,
   * no tiene scroll propio (antes: tope de 50vh) y el cuerpo llega hasta la
   * última fila con el pie fijo.
   */
  it('QUI-1224: con el POS en tabla las filas llevan código y no foto; en gráfico, como siempre', async () => {
    const host = await open(false);
    expect(host.querySelectorAll('.product-row .product-thumb').length).toBe(productRows(host).length);
    expect(host.querySelector('[data-testid=add-items-row-code]')).toBeNull();
    fixture.componentRef.setInput('tableLayout', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(productRows(host).length).toBeGreaterThan(0);
    expect(host.querySelector('.product-thumb')).toBeNull();
    expect(host.querySelectorAll('[data-testid=add-items-row-code]').length).toBe(productRows(host).length);
  });

  describe('en un celular de 360×800 (FIX3)', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i,
      name: `Categoría ${String(i + 1).padStart(2, '0')}`,
      slug: `c${i}`,
      product_count: 3,
    }));
    const dishes = Array.from({ length: 25 }, (_, i) => ({
      id: 500 + i,
      name: `Plato ${i + 1}`,
      final_price: 10000,
      active_promotion: null,
    }));
    let frame: HTMLIFrameElement | null = null;
    afterEach(() => {
      frame?.remove();
      frame = null;
    });

    interface PhoneLayout {
      rows: number;
      bodyScrolls: boolean;
      listScrollsItself: boolean;
      blankBelowList: number;
      lastRowReachable: boolean;
      footerOnScreen: boolean;
    }

    const layoutOnPhone = async (host: HTMLElement, rowSelector: string): Promise<PhoneLayout> => {
      frame?.remove();
      frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:360px;height:800px;border:0';
      document.body.appendChild(frame);
      const doc = frame.contentDocument!;
      doc.open();
      doc.write('<!doctype html><html><head></head><body style="margin:0"></body></html>');
      doc.close();
      const loads: Promise<unknown>[] = [];
      document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
        const clone = node.cloneNode(true) as HTMLElement;
        if (node instanceof HTMLLinkElement) {
          (clone as HTMLLinkElement).href = node.href;
          loads.push(new Promise((done) => (clone.onload = clone.onerror = done)));
        }
        doc.head.appendChild(clone);
      });
      doc.body.appendChild(doc.importNode(host.querySelector('[data-vendix-modal-wrapper]')!, true));
      await Promise.all(loads);
      await new Promise((done) => setTimeout(done, 50));

      const win = frame.contentWindow!;
      const body = doc.querySelector('.search-bar')!.parentElement as HTMLElement;
      const list = doc.querySelector('.category-list, .product-list') as HTMLElement;
      const rows = Array.from(doc.querySelectorAll<HTMLElement>(rowSelector));
      const blankBelowList = Math.max(
        0,
        body.getBoundingClientRect().bottom - parseFloat(win.getComputedStyle(body).paddingBottom) -
          list.getBoundingClientRect().bottom,
      );
      // El cuerpo trae `scroll-behavior: smooth`: aquí se salta la animación.
      body.style.scrollBehavior = 'auto';
      body.scrollTop = body.scrollHeight;
      const last = rows[rows.length - 1].getBoundingClientRect();
      const bodyBox = body.getBoundingClientRect();
      const footer = body.nextElementSibling as HTMLElement;
      return {
        rows: rows.length,
        bodyScrolls: win.getComputedStyle(body).overflowY === 'auto',
        listScrollsItself: list.scrollHeight > list.clientHeight + 1,
        blankBelowList: Math.round(blankBelowList),
        lastRowReachable: last.top >= bodyBox.top - 1 && last.bottom <= bodyBox.bottom + 1,
        footerOnScreen: footer.getBoundingClientRect().bottom <= 801,
      };
    };

    const fillsThePhone = (layout: PhoneLayout, rows: number): void => {
      expect(layout.bodyScrolls).withContext('el cuerpo del modal es el scroller (Tailwind cargado)').toBeTrue();
      expect(layout.rows).toBe(rows);
      expect(layout.listScrollsItself).withContext('sin scroll interno de 50vh').toBeFalse();
      expect(layout.blankBelowList).withContext('px en blanco bajo la lista').toBe(0);
      expect(layout.lastRowReachable).withContext('se desplaza hasta la última fila').toBeTrue();
      expect(layout.footerOnScreen).withContext('pie fijo en pantalla').toBeTrue();
    };

    it('muestra todas las categorías, sin espacio en blanco, y se desplaza hasta la última', async () => {
      getAllCategories.and.returnValue(of(many));
      const host = await open(true);
      fillsThePhone(await layoutOnPhone(host, '.category-row'), 20);
    });

    it('al entrar a una categoría y al volver, igual: lista completa hasta el final', async () => {
      getAllCategories.and.returnValue(of(many));
      getProducts.and.returnValue(of({ data: dishes, pagination: { limit: 30, hasNext: false } }));
      const host = await open(true);
      categoryRows(host)[3].click();
      await fixture.whenStable();
      fillsThePhone(await layoutOnPhone(host, '.product-row'), 25);

      backButton(host)!.click();
      await fixture.whenStable();
      fillsThePhone(await layoutOnPhone(host, '.category-row'), 20);
    });
  });
});
