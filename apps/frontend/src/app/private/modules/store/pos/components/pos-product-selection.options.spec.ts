import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  OptionGroupsLoadError,
} from '../services/pos-product-options.service';
import { PosProductSelectionComponent } from './pos-product-selection.component';

/** QUI-1277 — el selector de adiciones también atiende la cuenta de una mesa. */
describe('PosProductSelectionComponent — adiciones en mesa (QUI-1277)', () => {
  const groups = [{ id: 1, name: 'Base', min_select: 1, max_select: 1, is_required: true, scope: 'per_unit', options: [{ id: 11 }] }];
  const pizza = { id: 70, name: 'Pizza', final_price: 45000 };

  function build(opts: { linkedOrderId: number | null; session: unknown }): any {
    const c = Object.create(PosProductSelectionComponent.prototype);
    Object.assign(c, {
      productOptionsEnabled: signal(true),
      menuFilter: { industryAllowsModule: () => true },
      productOptionsService: { getGroupsForProduct: () => of(groups) },
      restaurantIntegration: { currentTableSession: signal(opts.session) },
      cartService: { cartState: signal({ linkedOrderId: opts.linkedOrderId }) },
      toastService: { error: jasmine.createSpy('error') },
      optionSelector: signal(null),
    });
    return c;
  }

  it('con una mesa abierta ofrece las adiciones', async () => {
    const c = build({ linkedOrderId: null, session: { id: 1, order_id: 100 } });
    expect(await c.openOptionSelectorIfNeeded(pizza, null)).toBeTrue();
    expect(c.optionSelector().groups).toBe(groups);
  });

  it('también cuando el carrito está editando la cuenta de esa mesa', async () => {
    const c = build({ linkedOrderId: 100, session: { id: 1, order_id: 100 } });
    expect(await c.openOptionSelectorIfNeeded(pizza, null)).toBeTrue();
    expect(c.optionSelector()).not.toBeNull();
  });

  it('un pedido guardado que no es de la mesa sigue sin recibir adiciones nuevas', async () => {
    const c = build({ linkedOrderId: 200, session: { id: 1, order_id: 100 } });
    expect(await c.openOptionSelectorIfNeeded(pizza, null)).toBeTrue();
    expect(c.optionSelector()).toBeNull();
    expect(c.toastService.error).toHaveBeenCalled();
  });

  it('si las adiciones no cargan, no agrega el producto y avisa que se intente de nuevo', async () => {
    const c = build({ linkedOrderId: null, session: { id: 1, order_id: 100 } });
    c.productOptionsService = {
      getGroupsForProduct: () => throwError(() => new OptionGroupsLoadError()),
    };
    expect(await c.openOptionSelectorIfNeeded(pizza, null)).toBeTrue();
    expect(c.optionSelector()).toBeNull();
    expect(c.toastService.error).toHaveBeenCalledWith(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
  });

  describe('código de una presentación escaneado (QUI-1277 / QUI-648)', () => {
    const scanned = { ...pizza, price: 45000, scanned_price_tier_id: 5 };
    const selection = { option_ids: [11], labels: ['Base: 11'], delta: 0, delta_parts: { per_unit: 0, per_line: 0 } };

    function scanBuild(session: unknown = null): any {
      const c = build({ linkedOrderId: session ? 100 : null, session });
      const addToCart = jasmine.createSpy('addToCart').and.returnValue(of({}));
      const addItemsToTableSession = jasmine.createSpy('addItemsToTableSession').and.returnValue(of({}));
      Object.assign(c, {
        blockedWithoutRegister: () => false,
        emitSearchSelection: () => {},
        addingToCart: new Set(),
        destroyRef: { onDestroy: () => () => {} },
        warnIfOversold: () => {},
        productAddedToCart: { emit: () => {} },
        toastService: { error: jasmine.createSpy('error'), success: () => {} },
      });
      c.cartService = { ...c.cartService, addToCart, adoptOrder: () => of({}) };
      c.restaurantIntegration = { ...c.restaurantIntegration, addItemsToTableSession };
      return c;
    }

    it('con un grupo obligatorio abre el selector y, al confirmar, la línea sale con la presentación escaneada', async () => {
      const c = scanBuild();
      await c.onAddToCart(scanned);
      expect(c.optionSelector()?.product).toBe(scanned);
      expect(c.cartService.addToCart).not.toHaveBeenCalled();
      c.onOptionsConfirmed(selection);
      expect(c.cartService.addToCart).toHaveBeenCalledTimes(1);
      expect(c.cartService.addToCart.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ option_ids: [11], scannedPriceTierId: 5 }),
      );
    });

    it('al confirmar, la línea lleva las adiciones y conserva la presentación escaneada', async () => {
      const c = scanBuild();
      await c.onAddToCart(scanned);
      c.onOptionsConfirmed(selection);
      const request = c.cartService.addToCart.calls.mostRecent().args[0];
      expect(request.option_ids).toEqual([11]);
      expect(request.scannedPriceTierId).toBe(5);
    });

    it('en la cuenta abierta de una mesa avisa: allí la caja se guardaría como una unidad', async () => {
      const c = scanBuild({ id: 1, order_id: 100 });
      c.toastService.warning = jasmine.createSpy('warning');
      await c.onAddToCart(scanned);
      c.onOptionsConfirmed(selection);
      expect(c.restaurantIntegration.addItemsToTableSession).not.toHaveBeenCalled();
      expect(c.toastService.warning).toHaveBeenCalledTimes(1);
    });

    it('con variantes, elegir la variante agrega la caja leída y no una unidad', async () => {
      const c = scanBuild();
      c.openOptionSelectorIfNeeded = async () => false;
      const variant = { id: 8, attributes: [] };
      await c.onVariantSelected(variant, { ...scanned, has_variants: true, product_variants: [variant] });
      expect(c.cartService.addToCart).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ variant, quantity: 1, scannedPriceTierId: 5 }),
      );
    });
  });
});
