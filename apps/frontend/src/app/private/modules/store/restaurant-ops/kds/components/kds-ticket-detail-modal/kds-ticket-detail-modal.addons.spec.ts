import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../../recipes/services/recipes.service';
import { UomService } from '../../../../inventory/services/uom.service';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import type { KitchenTicket, KitchenTicketAddon } from '../../interfaces';
import { KdsTicketDetailModalComponent } from './kds-ticket-detail-modal.component';

/**
 * QUI-1000 — la receta de una adición-preparación se muestra escalada a lo que
 * se sirve (`addonRecipeComponentQty`), convirtiendo unidades con el catálogo
 * de UoM cuando la adición y el rendimiento difieren, y advirtiendo cuando no
 * se puede.
 */
describe('KdsTicketDetailModalComponent — receta de adiciones (QUI-1000)', () => {
  const RECIPE_ID = 77;

  const addon = (overrides: Partial<KitchenTicketAddon> = {}): KitchenTicketAddon => ({
    id: 1,
    group_name: 'Cubierta',
    name: 'Ganache',
    quantity: 250,
    uom: 'g',
    note: null,
    component_type: 'recipe',
    component_product_id: 900,
    component_variant_id: null,
    image_url: null,
    recipe_id: RECIPE_ID,
    ...overrides,
  });

  const ticketWith = (a: KitchenTicketAddon): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      status: 'pending',
      fired_at: '2026-11-30T13:00:00Z',
      items: [
        {
          id: 1,
          kitchen_ticket_id: 1,
          order_item_id: 10,
          product_id: 333,
          quantity: 1,
          status: 'pending',
          addons: [a],
        },
      ],
    }) as unknown as KitchenTicket;

  const recipe = (yield_quantity: number | string, yield_unit: string) => ({
    id: RECIPE_ID,
    yield_quantity,
    yield_unit,
    items: [{ id: 1, component_product_id: 500, quantity: '500.0000' }],
  });

  function setup(opts: { yieldQty: number | string; yieldUnit: string; addon?: KitchenTicketAddon }) {
    const getCatalog = jasmine.createSpy('getCatalog').and.returnValue(
      of({
        success: true,
        data: [
          { id: 1, code: 'g', name: 'Gramo', dimension: 'mass', is_base: true, factor_to_base: '1.000000', is_active: true },
          { id: 2, code: 'kg', name: 'Kilogramo', dimension: 'mass', is_base: false, factor_to_base: '1000.000000', is_active: true },
        ],
      }),
    );
    TestBed.configureTestingModule({
      imports: [KdsTicketDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: {} },
        {
          provide: RecipesService,
          useValue: {
            recipeChanged$: new Subject(),
            getById: () => of(recipe(opts.yieldQty, opts.yieldUnit)),
            getByProduct: () => of(null),
          },
        },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: UomService, useValue: { getCatalog } },
      ],
    }).overrideComponent(KdsTicketDetailModalComponent, { set: { template: '', imports: [] } });

    const fixture = TestBed.createComponent(KdsTicketDetailModalComponent);
    const a = opts.addon ?? addon();
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('ticket', ticketWith(a));
    fixture.detectChanges();
    return { component: fixture.componentInstance, addon: a, getCatalog };
  }

  it('Ganache 250 g sobre receta de 1000 g: 500 g de chocolate se leen ×125', () => {
    const { component, addon: a, getCatalog } = setup({ yieldQty: '1000.0000', yieldUnit: 'g' });

    expect(component.addonRecipeComponentQty(a, '500.0000')).toBe(125);
    expect(component.addonRecipeUnitWarning(a)).toBeNull();
    // Misma unidad: no hace falta el catálogo de UoM.
    expect(getCatalog).not.toHaveBeenCalled();
  });

  it('per_unit ya multiplicado (2 × 250 g = 500 g) escala a ×250', () => {
    const { component, addon: a } = setup({
      yieldQty: 1000,
      yieldUnit: 'g',
      addon: addon({ quantity: 500 }),
    });
    expect(component.addonRecipeComponentQty(a, 500)).toBe(250);
  });

  it('redondea a 2 decimales', () => {
    const { component, addon: a } = setup({ yieldQty: 300, yieldUnit: 'g', addon: addon({ quantity: 100 }) });
    expect(component.addonRecipeComponentQty(a, 10)).toBe(3.33);
  });

  for (const yieldQty of [0, 'abc'] as const) {
    it(`rendimiento ${JSON.stringify(yieldQty)}: muestra el valor crudo sin Infinity/NaN`, () => {
      const { component, addon: a } = setup({ yieldQty, yieldUnit: 'g' });
      expect(component.addonRecipeComponentQty(a, 500)).toBe(500);
    });
  }

  it('adición en g y receta en kg: convierte con el catálogo de UoM', () => {
    const { component, addon: a, getCatalog } = setup({ yieldQty: 1, yieldUnit: 'kg' });

    expect(getCatalog).toHaveBeenCalledTimes(1);
    expect(component.addonRecipeComponentQty(a, 500)).toBe(125);
    expect(component.addonRecipeUnitWarning(a)).toBeNull();
  });

  it('unidades no convertibles: valor crudo y advertencia', () => {
    const { component, addon: a } = setup({ yieldQty: 4, yieldUnit: 'porción' });

    expect(component.addonRecipeComponentQty(a, 500)).toBe(500);
    expect(component.addonRecipeUnitWarning(a)).toContain('porción');
  });

  it('etiqueta de cantidad: «×250 g», y nada para 1 sin unidad', () => {
    const { component } = setup({ yieldQty: 1000, yieldUnit: 'g' });
    expect(component.addonQuantityLabel(addon())).toBe('×250 g');
    expect(component.addonQuantityLabel(addon({ quantity: 0.5, uom: 'kg' }))).toBe('×0.5 kg');
    expect(component.addonQuantityLabel(addon({ quantity: 1, uom: null }))).toBeNull();
  });
});
