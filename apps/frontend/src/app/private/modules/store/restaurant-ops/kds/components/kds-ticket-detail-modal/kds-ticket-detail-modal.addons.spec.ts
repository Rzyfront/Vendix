import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../../recipes/services/recipes.service';
import { UomService } from '../../../../inventory/services/uom.service';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import type { KitchenTicket, KitchenTicketAddon } from '../../interfaces';
import { KdsTicketDetailModalComponent } from './kds-ticket-detail-modal.component';

/**
 * QUI-1000 — la receta de una adición-preparación se muestra escalada a lo que
 * se sirve (`addonRecipeComponentQty`), convirtiendo unidades con la cantidad
 * que el backend ya pasó a la unidad del rendimiento (`served_in_yield_unit`),
 * y advirtiendo cuando no se puede.
 *
 * QUI-1000 R2 — el rol kitchen NO tiene `inventory:read`: `GET /store/uom`
 * le responde 403. El `UomService` de este spec simula ese 403 y el modal no
 * debe llamarlo nunca.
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
    // Rol kitchen: sin `store:inventory:inventory:read` el catálogo da 403.
    const getCatalog = jasmine
      .createSpy('getCatalog')
      .and.returnValue(throwError(() => ({ status: 403, error: { message: 'Forbidden' } })));
    const getById = jasmine
      .createSpy('getById')
      .and.callFake(() => of(recipe(opts.yieldQty, opts.yieldUnit)));
    TestBed.configureTestingModule({
      imports: [KdsTicketDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: {} },
        {
          provide: RecipesService,
          useValue: {
            recipeChanged$: new Subject(),
            getById,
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
    return { fixture, component: fixture.componentInstance, addon: a, getCatalog, getById };
  }

  it('Ganache 250 g sobre receta de 1000 g: 500 g de chocolate se leen ×125', () => {
    const { component, addon: a, getCatalog } = setup({ yieldQty: '1000.0000', yieldUnit: 'g' });

    expect(component.addonRecipeComponentQty(a, '500.0000')).toBe(125);
    expect(component.addonRecipeUnitWarning(a)).toBeNull();
    // El catálogo de UoM no se usa nunca.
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

  it('rol kitchen (403 en /store/uom): 250 g sobre receta en kg convierte con el valor del backend', () => {
    const { component, addon: a, getCatalog } = setup({
      yieldQty: 1,
      yieldUnit: 'kg',
      addon: addon({ served_in_yield_unit: { quantity: 0.25, unit: 'kg' } }),
    });

    expect(component.addonRecipeComponentQty(a, 500)).toBe(125);
    expect(component.addonRecipeUnitWarning(a)).toBeNull();
    // El modal ya no depende del catálogo de UoM (que a kitchen le da 403).
    expect(getCatalog).not.toHaveBeenCalled();
  });

  it('segunda apertura con la receta ya en caché: sigue convirtiendo', () => {
    // Primer ticket: misma unidad (kg sobre receta en kg): la receta queda en
    // caché sin que haga falta convertir nada.
    const { fixture, component, getById, getCatalog } = setup({ yieldQty: 1, yieldUnit: 'kg', addon: addon({ uom: 'kg', quantity: 0.5 }) });
    expect(component.addonRecipeComponentQty(addon({ uom: 'kg', quantity: 0.5 }), 500)).toBe(250);

    // Se cierra y se abre otro ticket con la MISMA receta, ahora en g.
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    const second = addon({ id: 2, served_in_yield_unit: { quantity: 0.25, unit: 'kg' } });
    fixture.componentRef.setInput('ticket', ticketWith(second));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();

    // La receta salió de la caché (una sola carga)…
    expect(getById).toHaveBeenCalledTimes(1);
    // …y aun así 250 g sobre la receta de 1 kg se escala, sin falso aviso.
    expect(component.addonRecipeComponentQty(second, 500)).toBe(125);
    expect(component.addonRecipeUnitWarning(second)).toBeNull();
    expect(getCatalog).not.toHaveBeenCalled();
  });

  it('unidades realmente incompatibles (und vs g): valor crudo y advertencia', () => {
    const { component, addon: a } = setup({
      yieldQty: 1000,
      yieldUnit: 'g',
      addon: addon({ uom: 'und', quantity: 1, served_in_yield_unit: null }),
    });

    expect(component.addonRecipeComponentQty(a, 500)).toBe(500);
    expect(component.addonRecipeUnitWarning(a)).toBe('Receta completa (rinde en g; la adición está en und).');
  });

  it('unidades no convertibles: valor crudo y advertencia', () => {
    const { component, addon: a } = setup({ yieldQty: 4, yieldUnit: 'porción', addon: addon({ served_in_yield_unit: null }) });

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
