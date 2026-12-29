import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';
import type { KitchenTicket, KitchenTicketItem } from '../../interfaces';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import type { KdsConfirmAction, KdsStatusConfirmation } from '../../utils/kds-status-confirm.util';
import { KdsStatusConfirmModalComponent } from './kds-status-confirm-modal.component';

/** QUI-1457 / QUI-1504 — revisar el ticket antes de cambiar su estado. */
describe('KdsStatusConfirmModalComponent', () => {
  const dish = (id: number, over: Partial<KitchenTicketItem> = {}): KitchenTicketItem => ({
    id,
    kitchen_ticket_id: 1,
    order_item_id: id + 10,
    product_id: id,
    quantity: 1,
    status: 'in_preparation',
    product: { id, name: `Plato ${id}` },
    ...over,
  });
  const ticket = (
    status: KitchenTicket['status'],
    items: KitchenTicketItem[],
    order?: Partial<NonNullable<KitchenTicket['order']>>,
  ): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    daily_number: 148,
    table: { id: 5, name: 'Mesa 12' },
    table_id: 5,
    status,
    fired_at: new Date().toISOString(),
    items,
    order: { order_number: 'A-1', delivery_type: 'dine_in', ...order },
  });
  const verification = {
    order_id: 2,
    skipped_item_ids: [],
    items: [
      {
        order_item_id: 11,
        product_id: 1,
        product_name: 'Plato 1',
        quantity: 2,
        notes: null,
        has_active_recipe: true,
        excluded_component_ids: [71],
        excluded_components: [{ component_product_id: 71, name: 'Chicharrón' }],
        components: [
          { component_product_id: 70, name: 'Fríjoles', sku: null, stock_unit: 'g', quantity: 400, depth: 1, path_recipe_ids: [], removed: false },
          { component_product_id: 71, name: 'Chicharrón', sku: null, stock_unit: 'unidad', quantity: 2, depth: 1, path_recipe_ids: [], removed: true },
        ],
      },
    ],
  };

  let answer: Observable<unknown>;
  let fixture: ComponentFixture<KdsStatusConfirmModalComponent>;
  let sent: KdsStatusConfirmation[];
  let dismissed: number;

  beforeEach(() => {
    answer = of(verification);
    sent = [];
    dismissed = 0;
    TestBed.configureTestingModule({
      imports: [KdsStatusConfirmModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: KitchenTicketsService, useValue: { getTicketVerification: () => answer } },
      ],
    });
  });

  async function open(
    action: KdsConfirmAction,
    current: KitchenTicket,
    inputs: Record<string, unknown> = {},
  ) {
    fixture = TestBed.createComponent(KdsStatusConfirmModalComponent);
    fixture.componentRef.setInput('ticket', current);
    fixture.componentRef.setInput('action', action);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.componentInstance.confirmed.subscribe((c) => sent.push(c));
    fixture.componentInstance.dismissed.subscribe(() => (dismissed += 1));
    await fixture.whenStable();
  }
  const all = (id: string) =>
    [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
  const one = (id: string) => all(id)[0];
  const text = () => (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
  const tap = async (element: HTMLElement) => {
    element.click();
    await fixture.whenStable();
  };
  const update = async (name: string, value: unknown) => {
    fixture.componentRef.setInput(name, value);
    await fixture.whenStable();
  };

  it('«Iniciar» muestra a dónde va, las notas, las adiciones y la receta con lo quitado', async () => {
    await open(
      'start',
      ticket(
        'pending',
        [
          dish(1, {
            status: 'pending',
            quantity: 2,
            notes: 'La salsa aparte',
            exclusions: [{ component_product_id: 71, path_recipe_ids: [] }],
            addons: [
              { id: 1, group_name: 'Extras', name: 'Huevo extra', quantity: 1, uom: null, note: null, component_type: 'product', component_product_id: 9, component_variant_id: null, image_url: null, recipe_id: null },
              { id: 2, group_name: 'Término', name: 'Tres cuartos', quantity: 1, uom: null, note: null, component_type: 'product', component_product_id: 9, component_variant_id: null, image_url: null, recipe_id: null },
            ],
          }),
        ],
        { notes: 'Todo junto', users_orders_created_by: { first_name: 'Ana', last_name: null } },
      ),
    );
    for (const expected of ['Mesa 12', 'Comanda #148', 'Mesero: Ana', 'Todo junto', '2 platos', '+ Huevo extra', 'Término tres cuartos', 'La salsa aparte', 'SIN Chicharrón', 'Receta para 2', '400 g']) {
      expect(text()).toContain(expected);
    }
    expect(one('kds-confirm-recipe').querySelector('.is-removed')!.textContent).toContain('Chicharrón');
    // Sin foto no queda un hueco.
    expect(fixture.nativeElement.querySelector('img')).toBeNull();

    await tap(one('kds-confirm-recipe-toggle'));
    expect(one('kds-confirm-recipe')).toBeUndefined();
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([{ kind: 'ticket' }]);
  });

  it('«Listo»: los ya marcados salen marcados y solo se envía lo que cambió', async () => {
    await open('ready', ticket('in_preparation', [dish(1, { status: 'ready' }), dish(2), dish(3)]));
    expect(one('kds-confirm-count').textContent).toContain('1 de 3 marcados');
    expect((one('kds-confirm-go') as HTMLButtonElement).disabled).toBeTrue();

    const second = all('kds-confirm-check')[1];
    await tap(second);
    await tap(second); // doble toque: no lo desmarca
    expect(one('kds-confirm-go').textContent).toContain('Marcar 2 listos');
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([{ kind: 'items', changes: [{ itemId: 2, ready: true }] }]);
  });

  it('envía primero los desmarcados y después los marcados', async () => {
    await open('ready', ticket('in_preparation', [dish(1), dish(2, { status: 'ready' }), dish(3)]));
    fixture.componentInstance['marks'].set(new Map([[1, true], [2, false]]));
    await fixture.whenStable();
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([
      { kind: 'items', changes: [{ itemId: 2, ready: false }, { itemId: 1, ready: true }] },
    ]);
  });

  it('«Marcar todos» confirma el ticket entero', async () => {
    await open('ready', ticket('in_preparation', [dish(1), dish(2)]));
    await tap(one('kds-confirm-all'));
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([{ kind: 'ticket' }]);
  });

  it('si cancelan un plato, desaparece y lo avisa sin perder lo marcado', async () => {
    await open('ready', ticket('in_preparation', [dish(1), dish(2), dish(3)]));
    await tap(all('kds-confirm-check')[0]);
    await update('ticket', ticket('in_preparation', [dish(1), dish(2, { status: 'cancelled' }), dish(3)]));
    expect(all('kds-confirm-dish').length).toBe(2);
    expect(one('kds-confirm-cancelled').textContent).toContain('1 × Plato 2');
    expect(one('kds-confirm-count').textContent).toContain('1 de 2 marcados');
  });

  it('si otra pantalla ya cambió el ticket, lo avisa y no deja confirmarlo otra vez', async () => {
    await open('start', ticket('pending', [dish(1, { status: 'pending' })]));
    await update('ticket', ticket('in_preparation', [dish(1)]));
    expect(one('kds-confirm-moved').textContent).toContain('En preparación');
    expect(one('kds-confirm-go')).toBeUndefined();
    await tap(one('kds-confirm-back'));
    expect(dismissed).toBe(1);
    expect(sent).toEqual([]);
  });

  it('«Listo» de un pendiente va plato por plato: así también se inicia y sale su comanda', async () => {
    await open('ready', ticket('pending', [dish(1, { status: 'pending' })]), {
      initialMarks: [{ itemId: 1, ready: true }],
    });
    expect(all('kds-confirm-check')[0].getAttribute('aria-checked')).toBe('true');
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([{ kind: 'items', changes: [{ itemId: 1, ready: true }] }]);
  });

  it('«Entregar» muestra lo que falta por entregar, sin casillas, y confirma el ticket', async () => {
    await open('deliver', ticket('ready', [dish(1, { status: 'ready' }), dish(2, { status: 'delivered' })]));
    expect(all('kds-confirm-dish').length).toBe(1);
    expect(all('kds-confirm-check').length).toBe(0);
    expect(text()).toContain('Entregado');
    expect(one('kds-confirm-go').textContent!.trim()).toBe('Entregar');
    await tap(one('kds-confirm-go'));
    expect(sent).toEqual([{ kind: 'ticket' }]);
  });

  it('entregar una sola línea muestra solo esa; si otra pantalla la entregó, lo avisa', async () => {
    const beer = (status: KitchenTicketItem['status']) => dish(2, { status, is_delivery_only: true });
    await open('deliver', ticket('in_preparation', [dish(1), beer('ready')]), { itemId: 2 });
    expect(all('kds-confirm-dish').length).toBe(1);
    expect(one('kds-confirm-dish').textContent).toContain('Plato 2');
    await update('ticket', ticket('in_preparation', [dish(1), beer('delivered')]));
    expect(one('kds-confirm-moved').textContent).toContain('Entregado');
    expect(one('kds-confirm-go')).toBeUndefined();
  });

  it('devolver dice a qué paso vuelve; con «Entregas automáticas» un entregado vuelve a prepararse', async () => {
    const delivered = ticket('delivered', [dish(1, { status: 'delivered' })]);
    await open('revert', delivered);
    expect(one('kds-confirm-go').textContent).toContain('Devolver a Listo');
    await update('autoDelivery', true);
    expect(one('kds-confirm-go').textContent).toContain('Devolver a En preparación');
    await update('ticket', { ...delivered, status: 'ready' });
    expect(one('kds-confirm-moved')).toBeDefined();
  });

  it('si no carga lo que le quitaron a un plato, lo dice y deja reintentar', async () => {
    answer = throwError(() => 'sin red');
    await open(
      'start',
      ticket('pending', [
        dish(1, { status: 'pending', quantity: 2, exclusions: [{ component_product_id: 71, path_recipe_ids: [] }] }),
      ]),
    );
    expect(text()).toContain('le quitaron ingredientes');
    answer = of(verification);
    fixture.componentInstance.loadRecipes();
    await fixture.whenStable();
    expect(text()).toContain('SIN Chicharrón');
  });

  describe('le quitaron una preparación por lotes', () => {
    const line = (id: number, name: string, quantity: number, removed: boolean) => ({
      component_product_id: id, name, sku: null, stock_unit: 'g', quantity, depth: 1, path_recipe_ids: [], removed,
    });
    const burger = (excluded: Array<{ component_product_id: number; name: string }>) => ({
      ...verification,
      items: [
        {
          ...verification.items[0],
          quantity: 1,
          excluded_component_ids: [80, 81],
          excluded_components: excluded,
          components: [
            line(90, 'Tomate', 50, false),
            line(81, 'Cebolla', 20, true),
            line(90, 'Tomate', 30, true),
            line(91, 'Ají', 5, true),
          ],
        },
      ],
    });
    const current = () =>
      ticket('pending', [
        dish(1, {
          status: 'pending',
          exclusions: [80, 81].map((component_product_id) => ({ component_product_id, path_recipe_ids: [] })),
        }),
      ]);

    it('la nombra y tacha solo lo que sale de ella', async () => {
      answer = of(burger([{ component_product_id: 80, name: 'Salsa BBQ' }, { component_product_id: 81, name: 'Cebolla' }]));
      await open('start', current());
      expect(text()).toContain('SIN Salsa BBQ');
      expect(text()).toContain('SIN Cebolla');
      expect(text()).not.toContain('le quitaron');
      const lines = [...one('kds-confirm-recipe').querySelectorAll('li')].map((li) => [
        [...li.children].map((part) => part.textContent!.trim()).join(' '),
        li.classList.contains('is-removed'),
      ]);
      expect(lines).toEqual([
        ['Tomate 50 g', false],
        ['Cebolla 20 g', true],
        ['Tomate 30 g', true],
        ['Ají 5 g', true],
      ]);
    });

    it('si falta el nombre de uno solo, también lo avisa', async () => {
      answer = of(burger([{ component_product_id: 81, name: 'Cebolla' }]));
      await open('start', current());
      expect(text()).toContain('SIN Cebolla');
      expect(text()).toContain('le quitaron algo más');
    });
  });

  it('el diálogo se anuncia con el destino del ticket', async () => {
    await open('start', ticket('pending', [dish(1, { status: 'pending' })]));
    const dialog = (fixture.nativeElement as HTMLElement).querySelector('[role="dialog"]')!;
    const title = document.getElementById(dialog.getAttribute('aria-labelledby')!);
    expect(title!.textContent).toContain('Mesa 12');
  });

  it('Escape cierra sin cambiar nada', async () => {
    await open('start', ticket('pending', [dish(1, { status: 'pending' })]));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(dismissed).toBe(1);
    expect(sent).toEqual([]);
  });
});
