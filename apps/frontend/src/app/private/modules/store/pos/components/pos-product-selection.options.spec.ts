import { signal } from '@angular/core';
import { of } from 'rxjs';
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
});
