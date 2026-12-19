import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Observable, Subject, of, throwError } from 'rxjs';

import { MenusPageComponent } from './menus-page.component';
import { CatalogService, MenuItem } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { WishlistService } from '../../services/wishlist.service';
import { StoreUiService } from '../../services/store-ui.service';
import { TableContextService } from '../../services/table-context.service';
import { StoreSeoService } from '../../services/store-seo';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

function makeItem(id: number, overrides: Partial<MenuItem> = {}): MenuItem {
  return {
    id,
    product_id: id * 10,
    sort_order: 0,
    is_available_now: true,
    next_available: null,
    product: {
      id: id * 10,
      name: `Plato ${id}`,
      slug: `plato-${id}`,
      base_price: 10000,
      sale_price: null,
      is_on_sale: false,
      is_combo: false,
      has_variants: false,
      variant_count: 0,
      image_url: null,
    },
    ...overrides,
  };
}

/**
 * QUI-1290 — página /cartas: el botón del plato agrega sin abrir el detalle, o
 * abre el selector (variantes / adiciones) ahí mismo.
 */
describe('MenusPageComponent — botón «Agregar» de los platos (QUI-1290)', () => {
  let component: MenusPageComponent;
  let navigate: jasmine.Spy;
  let addProduct: jasmine.Spy;
  let hasOptions: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let toastError: jasmine.Spy;
  const isOpenTab = signal(false);
  const isActive = signal(false);
  const isAddingOrder = signal(false);
  const hideDineInPurchase = signal(false);

  beforeEach(() => {
    isOpenTab.set(false);
    isActive.set(false);
    isAddingOrder.set(false);
    hideDineInPurchase.set(false);
    toastError = jasmine.createSpy('error');
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    addProduct = jasmine.createSpy('addProduct').and.returnValue(of({ success: true }));
    hasOptions = jasmine.createSpy('hasOptions').and.returnValue(false);
    toastSuccess = jasmine.createSpy('success');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: { navigate } },
        { provide: CatalogService, useValue: {} },
        { provide: CartService, useValue: { addProduct } },
        { provide: EcommerceProductOptionsService, useValue: { hasOptions } },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: StoreUiService, useValue: {} },
        {
          provide: TableContextService,
          useValue: { isOpenTab, isActive, isAddingOrder, hideDineInPurchase },
        },
        {
          provide: StoreSeoService,
          useValue: { listingPage: () => null, apply: () => undefined, release: () => undefined },
        },
        { provide: AuthFacade, useValue: {} },
        { provide: TenantFacade, useValue: {} },
        { provide: ToastService, useValue: { success: toastSuccess, error: toastError } },
      ],
    });
    component = TestBed.runInInjectionContext(() => new MenusPageComponent());
  });

  it('el texto es «Agregar a la orden» (y «Agregar a mi cuenta» en la mesa por QR)', () => {
    expect(component.quickLabel()).toBe('Agregar a la orden');
    isOpenTab.set(true);
    expect(component.quickLabel()).toBe('Agregar a mi cuenta');
  });

  it('plato simple: agrega y confirma sin abrir el detalle', () => {
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(navigate).not.toHaveBeenCalled();
    expect(component.selectorSlug()).toBeNull();
    expect(toastSuccess).toHaveBeenCalledWith('Plato agregado a la orden');
  });

  it('mesa activa sin cuenta abierta (addProduct no agrega): no confirma', () => {
    isActive.set(true);
    addProduct.and.returnValue(undefined);
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('mesa con cuenta abierta: envía el pedido una vez y deja el aviso a addProduct', () => {
    isOpenTab.set(true);
    isActive.set(true);
    let sent = 0;
    addProduct.and.returnValue(
      new Observable((observer) => {
        sent++;
        observer.next({ success: true });
        observer.complete();
      }),
    );
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(sent).toBe(1);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('mesa: mientras se envía un plato, los demás botones esperan; fuera de la mesa no', () => {
    isAddingOrder.set(true);
    expect(component.quickAddBusy()).toBeFalse();
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(1);

    isOpenTab.set(true);
    isActive.set(true);
    expect(component.quickAddBusy()).toBeTrue();
    const click = new Event('click', { cancelable: true });
    component.onQuickAdd(click, makeItem(2));
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(click.defaultPrevented).toBeTrue(); // tampoco abre el detalle

    isAddingOrder.set(false);
    component.onQuickAdd(new Event('click'), makeItem(2));
    expect(addProduct).toHaveBeenCalledTimes(2);
  });

  it('si el servidor rechaza, avisa el error y no confirma', () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(toastError).toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('plato con variantes: abre el selector, no agrega ni navega', () => {
    const item = makeItem(2);
    item.product!.has_variants = true;
    expect(component.needsSelector(item)).toBeTrue();
    component.onQuickAdd(new Event('click'), item);
    expect(component.selectorSlug()).toBe('plato-2');
    expect(addProduct).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('plato con adiciones obligatorias: abre el selector para elegirlas', () => {
    hasOptions.and.returnValue(true);
    component.onQuickAdd(new Event('click'), makeItem(3));
    expect(hasOptions).toHaveBeenCalledWith(30);
    expect(component.selectorSlug()).toBe('plato-3');
    expect(addProduct).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('plato agotado o fuera de horario: no se agrega ni abre el selector', () => {
    component.onQuickAdd(new Event('click'), makeItem(4, { is_sold_out: true } as Partial<MenuItem>));
    component.onQuickAdd(new Event('click'), makeItem(5, { is_available_now: false }));
    expect(addProduct).not.toHaveBeenCalled();
    expect(component.selectorSlug()).toBeNull();
  });

  it('QUI-1309: tocar la tarjeta de un plato simple agrega y confirma sin abrir el detalle', () => {
    expect(component.dishCardLabel(makeItem(1))).toBe('Agregar a la orden: Plato 1');
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(toastSuccess).toHaveBeenCalledWith('Plato agregado a la orden');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: tocar la tarjeta de un plato con adiciones abre el selector en la lista', () => {
    hasOptions.and.returnValue(true);
    component.onCardClick(new Event('click'), makeItem(3));
    expect(component.selectorSlug()).toBe('plato-3');
    expect(addProduct).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: un doble toque mientras se agrega no agrega dos veces', () => {
    const pending = new Subject<{ success: boolean }>();
    addProduct.and.returnValue(pending.asObservable());

    component.onCardClick(new Event('click'), makeItem(1));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(component.quickAddBusy()).toBeTrue();

    pending.next({ success: true });
    pending.complete();
    expect(component.quickAddBusy()).toBeFalse();
    expect(toastSuccess).toHaveBeenCalledTimes(1);

    addProduct.and.returnValue(of({ success: true }));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(2);
  });

  it('QUI-1309: si el agregado falla, el plato vuelve a quedar disponible', () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(toastError).toHaveBeenCalled();
    expect(component.quickAddBusy()).toBeFalse();
  });

  it('QUI-1309: abrir el detalle (respaldo de la tarjeta) no agrega', () => {
    component.onViewDetail(new Event('click'), makeItem(2));
    expect(navigate).toHaveBeenCalledOnceWith(['/products', 'plato-2']);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: plato fuera de horario o mesa sin compra: la tarjeta abre el detalle, no agrega', () => {
    component.onCardClick(new Event('click'), makeItem(5, { is_available_now: false }));
    expect(navigate).toHaveBeenCalledWith(['/products', 'plato-5']);

    hideDineInPurchase.set(true);
    expect(component.dishCardLabel(makeItem(6))).toBe('Ver detalle de Plato 6');
    component.onCardClick(new Event('click'), makeItem(6));
    expect(navigate).toHaveBeenCalledWith(['/products', 'plato-6']);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: plato agotado: la tarjeta no agrega ni abre el detalle (como antes)', () => {
    const item = makeItem(4, { is_sold_out: true } as Partial<MenuItem>);
    component.onCardClick(new Event('click'), item);
    component.onViewDetail(new Event('click'), item);
    expect(addProduct).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: cuenta de mesa por QR: la tarjeta abre el detalle y no envía el plato; el botón sí lo agrega', () => {
    isOpenTab.set(true);
    isActive.set(true);
    const simple = makeItem(1);
    expect(component.canQuickAdd(simple)).toBeFalse();
    expect(component.dishCardLabel(simple)).toBe('Ver detalle de Plato 1');

    component.onCardClick(new Event('click'), simple);
    expect(navigate).toHaveBeenCalledOnceWith(['/products', 'plato-1']);
    expect(addProduct).not.toHaveBeenCalled();

    // Con algo por elegir, la tarjeta tampoco abre el selector: va al detalle.
    hasOptions.and.returnValue(true);
    component.onCardClick(new Event('click'), makeItem(2));
    expect(component.selectorSlug()).toBeNull();
    expect(navigate).toHaveBeenCalledWith(['/products', 'plato-2']);
    expect(addProduct).not.toHaveBeenCalled();

    // Agregar sigue siendo explícito con «Agregar a mi cuenta».
    hasOptions.and.returnValue(false);
    component.onQuickAdd(new Event('click'), simple);
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
  });

  it('tras agregar desde el selector: lo cierra y confirma (en la mesa avisa el carrito)', () => {
    component.selectorSlug.set('plato-2');
    component.onSelectorAdded();
    expect(component.selectorSlug()).toBeNull();
    expect(toastSuccess).toHaveBeenCalledTimes(1);

    isOpenTab.set(true);
    component.selectorSlug.set('plato-2');
    component.onSelectorAdded();
    expect(component.selectorSlug()).toBeNull();
    expect(toastSuccess).toHaveBeenCalledTimes(1);
  });
});
