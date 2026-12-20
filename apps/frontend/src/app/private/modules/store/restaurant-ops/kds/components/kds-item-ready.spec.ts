import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import type { KitchenTicket, KitchenTicketItem } from '../interfaces';
import { KitchenTicketsService } from '../services/kitchen-tickets.service';
import { KdsTicketCardComponent } from './kds-ticket-card/kds-ticket-card.component';
import { KdsTicketDetailModalComponent } from './kds-ticket-detail-modal/kds-ticket-detail-modal.component';

/** QUI-1327 — marcar plato por plato como listo dentro de un ticket. */
describe('KDS — plato por plato', () => {
  const recipe = [{ id: 1, is_active: true, product_variant_id: null }];
  const dish = (id: number, over: Partial<KitchenTicketItem> = {}): KitchenTicketItem => ({
    id,
    kitchen_ticket_id: 1,
    order_item_id: id + 10,
    product_id: 300 + id,
    quantity: 1,
    status: 'in_preparation',
    product: { id: 300 + id, name: `Plato ${id}`, recipes: recipe },
    ...over,
  });
  const ticket = (
    items: KitchenTicketItem[],
    status: KitchenTicket['status'] = 'in_preparation',
  ): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status,
    fired_at: '2026-12-20T13:00:00Z',
    items,
  });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AuthFacade,
          useValue: { userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) },
        },
        {
          provide: RecipesService,
          useValue: {
            recipeChanged$: new Subject(),
            getById: () => of(null),
            getByProduct: () => of(null),
          },
        },
        { provide: ToastService, useValue: {} },
      ],
    });
  });

  function render<T extends KdsTicketCardComponent | KdsTicketDetailModalComponent>(
    type: Type<T>,
    t: KitchenTicket,
  ) {
    const fixture = TestBed.createComponent(type);
    if ((type as unknown) === KdsTicketDetailModalComponent) {
      fixture.componentRef.setInput('isOpen', true);
    }
    fixture.componentRef.setInput('ticket', t);
    fixture.detectChanges();
    const toggled: number[] = [];
    fixture.componentInstance.toggleItemClicked.subscribe((it) => toggled.push(it.id));
    return { fixture, toggled };
  }
  const all = (root: ParentNode, id: string) =>
    Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));

  it('tarjeta: tocar un plato lo emite sin abrir el detalle, con contador y área para el dedo', () => {
    const { fixture, toggled } = render(
      KdsTicketCardComponent,
      ticket([
        dish(1, { status: 'ready' }),
        dish(2),
        dish(3, { status: 'cancelled' }),
        dish(4, { status: 'delivered' }),
        dish(5, { status: 'ready', is_delivery_only: true }),
      ]),
    );
    const opened = jasmine.createSpy('cardClicked');
    fixture.componentInstance.cardClicked.subscribe(opened);
    const el = fixture.nativeElement as HTMLElement;

    expect(all(el, 'kds-card-progress')[0].textContent).toContain('2 de 3 listos');
    const toggles = all(el, 'kds-item-toggle');
    expect(toggles.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(toggles[1].textContent).toContain('Plato 2');
    expect(toggles[1].getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(
      getComputedStyle(toggles[0].querySelector('.kds-card__name')!).textDecorationLine,
    ).toContain('line-through');

    toggles[0].click();
    toggles[1].click();
    expect(toggled).toEqual([1, 2]);
    expect(opened).not.toHaveBeenCalled();

    // Una marca en vuelo bloquea solo su plato.
    fixture.componentRef.setInput('mutatingItemIds', new Set([2]));
    fixture.detectChanges();
    all(el, 'kds-item-toggle')[1].click();
    expect(toggled).toEqual([1, 2]);
    all(el, 'kds-item-toggle')[0].click();
    expect(toggled).toEqual([1, 2, 1]);

    fixture.componentRef.setInput('isMutating', true);
    fixture.detectChanges();
    all(el, 'kds-item-toggle')[0].click();
    expect(toggled).toEqual([1, 2, 1]);
  });

  it('tarjeta: pendiente se puede marcar salvo que falte una receta; cerrado, nunca', () => {
    const count = (t: KitchenTicket) =>
      all(render(KdsTicketCardComponent, t).fixture.nativeElement, 'kds-item-toggle').length;
    const pending = dish(1, { status: 'pending' });
    const noRecipe = dish(2, { status: 'pending', product: { id: 302, name: 'Sin receta' } });

    expect(count(ticket([pending, dish(3, { status: 'pending' })], 'pending'))).toBe(2);
    expect(count(ticket([pending, noRecipe], 'pending'))).toBe(0);
    for (const status of ['delivered', 'cancelled', 'expired'] as const) {
      expect(count(ticket([dish(1, { status: 'ready' })], status))).toBe(0);
    }
  });

  it('ticket listo: la tarjeta no desmarca, el detalle sí', () => {
    const ready = ticket([dish(1, { status: 'ready' }), dish(2, { status: 'ready' })], 'ready');
    const card = render(KdsTicketCardComponent, ready).fixture;
    expect(all(card.nativeElement, 'kds-item-toggle').length).toBe(0);

    const { fixture, toggled } = render(KdsTicketDetailModalComponent, ready);
    all(document, 'kds-detail-item-toggle')[0].click();
    expect(toggled).toEqual([1]);
    fixture.destroy();
  });

  it('detalle: mismo contador y botón por plato', () => {
    const { fixture, toggled } = render(
      KdsTicketDetailModalComponent,
      ticket([dish(1, { status: 'ready' }), dish(2)]),
    );
    expect(all(document, 'kds-detail-progress')[0].textContent).toContain('1 de 2 listos');
    const toggles = all(document, 'kds-detail-item-toggle');
    expect(toggles.map((b) => b.textContent!.trim())).toEqual([
      'Listo · toca para desmarcar',
      'Marcar listo',
    ]);
    toggles[1].click();
    expect(toggled).toEqual([2]);
    fixture.destroy();
  });

  it('servicio: marcar y desmarcar llaman al endpoint del plato', () => {
    const service = TestBed.inject(KitchenTicketsService);
    const http = TestBed.inject(HttpTestingController);
    const confirmed = ticket([dish(2, { status: 'ready' })], 'ready');
    let result: KitchenTicket | undefined;

    service.setItemReady(2, true).subscribe((t) => (result = t));
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/kitchen-fire/ticket-items/2/ready'))
      .flush({ success: true, data: confirmed });
    expect(result).toEqual(confirmed);

    service.setItemReady(2, false).subscribe();
    http
      .expectOne((r) => r.url.endsWith('/kitchen-fire/ticket-items/2/undo-ready'))
      .flush({ success: true, data: confirmed });
    http.verify();
  });
});
