import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import type { KitchenTicket, KitchenTicketItem } from '../interfaces';
import { KdsSseService } from '../services/kds-sse.service';
import { KitchenTicketsService } from '../services/kitchen-tickets.service';
import { KdsSessionStatusBarComponent } from './kds-session-status-bar/kds-session-status-bar.component';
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
        dish(6, { status: 'pending', is_delivery_only: true }),
      ]),
    );
    const opened = jasmine.createSpy('cardClicked');
    fixture.componentInstance.cardClicked.subscribe(opened);
    const el = fixture.nativeElement as HTMLElement;

    expect(all(el, 'kds-card-progress')[0].textContent).toContain('3 de 5 listos');
    // R48: las dos entregas de la estación van primero; después, los platos.
    const pressed = all(el, 'kds-item-toggle').map((b) => b.getAttribute('aria-pressed'));
    expect(pressed).toEqual(['true', 'false', 'true', 'false']);
    const dishToggles = () => all(el, 'kds-item-toggle').slice(2);
    const toggles = dishToggles();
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
    dishToggles()[1].click();
    expect(toggled).toEqual([1, 2]);
    dishToggles()[0].click();
    expect(toggled).toEqual([1, 2, 1]);

    fixture.componentRef.setInput('isMutating', true);
    fixture.detectChanges();
    dishToggles()[0].click();
    expect(toggled).toEqual([1, 2, 1]);
  });

  it('tarjeta: pendiente se puede marcar con o sin receta; cerrado, nunca', () => {
    const count = (t: KitchenTicket) =>
      all(render(KdsTicketCardComponent, t).fixture.nativeElement, 'kds-item-toggle').length;
    const pending = dish(1, { status: 'pending' });
    const noRecipe = dish(2, { status: 'pending', product: { id: 302, name: 'Sin receta' } });

    expect(count(ticket([pending, dish(3, { status: 'pending' })], 'pending'))).toBe(2);
    expect(count(ticket([pending, noRecipe], 'pending'))).toBe(2);
    for (const status of ['delivered', 'cancelled', 'expired'] as const) {
      expect(count(ticket([dish(1, { status: 'ready' })], status))).toBe(0);
    }
  });

  it('QUI-1521: un plato sin receta se inicia desde la tarjeta y el detalle; «Sin receta» solo informa', () => {
    const t = ticket(
      [dish(1, { status: 'pending', product: { id: 301, name: 'Ajiaco' } })],
      'pending',
    );
    for (const type of [KdsTicketCardComponent, KdsTicketDetailModalComponent]) {
      const { fixture } = render<KdsTicketCardComponent | KdsTicketDetailModalComponent>(type, t);
      const started = jasmine.createSpy('startClicked');
      fixture.componentInstance.startClicked.subscribe(started);
      const isCard = type === KdsTicketCardComponent;
      const root: ParentNode = isCard ? fixture.nativeElement : document;
      const start = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Iniciar',
      )!;
      expect(start.disabled).toBeFalse();
      start.click();
      expect(started).toHaveBeenCalledTimes(1);
      if (isCard) {
        expect(root.textContent).not.toContain('Falta receta');
        expect(root.textContent).not.toContain('Crear receta');
      }
      fixture.destroy();
    }
  });

  it('QUI-1521: el atraso se ve aunque el plato no tenga receta', () => {
    const late = ticket([dish(1, { product: { id: 301, name: 'Ajiaco' } })]);
    const { fixture } = render(KdsTicketCardComponent, late);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Vencido');
    expect(all(el, 'kds-item-no-recipe').length).toBe(0);

    fixture.componentRef.setInput('ticket', { ...late, fired_at: new Date().toISOString() });
    fixture.detectChanges();
    expect(all(el, 'kds-item-no-recipe')[0].textContent).toContain('Sin receta');
  });

  it('un solo plato vivo: la tarjeta no muestra marca por plato (Rafael 31-dic)', () => {
    const count = (t: KitchenTicket) =>
      all(render(KdsTicketCardComponent, t).fixture.nativeElement, 'kds-item-toggle').length;
    expect(count(ticket([dish(1)], 'in_preparation'))).toBe(0);
    expect(count(ticket([dish(1)], 'pending'))).toBe(0);
    expect(count(ticket([dish(1), dish(2, { status: 'cancelled' })], 'in_preparation'))).toBe(0);
    expect(count(ticket([dish(1), dish(2)], 'in_preparation'))).toBe(2);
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

  describe('QUI-1366: lo que se entrega por KDS (cerveza en Barra)', () => {
    const beer = (status: KitchenTicketItem['status'], order_item?: KitchenTicketItem['order_item']) =>
      dish(1, { status, is_delivery_only: true, order_item });
    const bar = (item: KitchenTicketItem, servedInPlace: boolean) => ({
      ...ticket([item], item.status as KitchenTicket['status']),
      order: { served_in_place: servedInPlace } as KitchenTicket['order'],
    });
    const deliverable = (t: KitchenTicket) =>
      render(KdsTicketCardComponent, t).fixture.componentInstance.canDeliverItem(t.items![0]);

    it('pendiente ofrece «Listo» en la tarjeta y en el detalle, sin «Entregar»', () => {
      const t = bar(beer('pending'), true);
      for (const [type, id] of [
        [KdsTicketCardComponent, 'kds-delivery-ready'],
        [KdsTicketDetailModalComponent, 'kds-detail-delivery-ready'],
      ] as const) {
        const { fixture } = render<KdsTicketCardComponent | KdsTicketDetailModalComponent>(type, t);
        const ready: unknown[] = [];
        fixture.componentInstance.readyClicked.subscribe((e: unknown) => ready.push(e));
        const button = all(document, id)[0] ?? all(fixture.nativeElement, id)[0];
        expect(button.textContent).withContext(id).toContain('Listo');
        // Un solo «Listo» por acción: el del pie ya cubre la comanda de puras entregas.
        expect(all(fixture.nativeElement, 'kds-item-delivery-ready').length).withContext(id).toBe(0);
        const target = button.querySelector('button')!;
        // R48: la acción principal nunca queda aplastada por el texto de ayuda.
        expect(target.scrollWidth).withContext(id).toBeLessThanOrEqual(target.clientWidth + 1);
        expect(target.getBoundingClientRect().height).withContext(id).toBeGreaterThanOrEqual(44);
        target.click();
        expect(ready.length).withContext(id).toBe(1);
        expect(fixture.componentInstance.canDeliverItem(t.items![0])).withContext(id).toBeFalse();
        fixture.destroy();
      }
    });

    it('lista y con mesa abierta la entrega el mesero; sin mesa o para llevar, la barra', () => {
      const table = bar(beer('ready'), true);
      const el = render(KdsTicketCardComponent, table).fixture.nativeElement as HTMLElement;
      expect(all(el, 'kds-delivery-ready').length).toBe(0);
      expect(all(el, 'kds-delivery-cancel-hint')[0].textContent).toContain(
        'El mesero lo entrega a la mesa.',
      );
      expect(all(el, 'kds-item-deliver').length).toBe(0);
      // R48: atenuado, sin tachar ni resaltar.
      expect(el.querySelector('.kds-card--waiting')).not.toBeNull();
      expect(el.querySelector('.kds-card--dispatch, .kds-card__item--done')).toBeNull();
      expect(deliverable(table)).toBeFalse();
      expect(deliverable(bar(beer('ready'), false))).toBeTrue();
      expect(deliverable(bar(beer('ready', { is_takeaway: true } as any), true))).toBeTrue();
      expect(deliverable(bar(beer('pending'), false))).toBeFalse();
    });
  });

  it('QUI-1396: «Entregar» espera a que se confirme el «Listo» de esa bebida, en la tarjeta y en el detalle', () => {
    const t = ticket([dish(1), dish(2, { status: 'ready', is_delivery_only: true })]);
    for (const [type, id] of [
      [KdsTicketCardComponent, 'kds-item-deliver'],
      [KdsTicketDetailModalComponent, 'kds-detail-item-deliver'],
    ] as const) {
      const { fixture } = render<KdsTicketCardComponent | KdsTicketDetailModalComponent>(type, t);
      const delivered: number[] = [];
      fixture.componentInstance.deliverItemClicked.subscribe((it) => delivered.push(it.id));
      const button = () =>
        (all(fixture.nativeElement, id)[0] ?? all(document, id)[0]).querySelector('button')!;

      fixture.componentRef.setInput('mutatingItemIds', new Set([2]));
      fixture.detectChanges();
      expect(button().disabled).withContext(id).toBeTrue();
      fixture.componentInstance.onDeliverItem(t.items![1]);
      expect(delivered).withContext(id).toEqual([]);

      fixture.componentRef.setInput('mutatingItemIds', new Set());
      // Toque en camino sin petición «ocupada»: el aviso en vivo llegó antes que la respuesta.
      fixture.componentRef.setInput('deliverLockedItemIds', new Set([2]));
      fixture.detectChanges();
      expect(button().disabled).withContext(id).toBeTrue();
      fixture.componentInstance.onDeliverItem(t.items![1]);
      expect(delivered).withContext(id).toEqual([]);

      fixture.componentRef.setInput('deliverLockedItemIds', new Set());
      fixture.detectChanges();
      button().click();
      expect(delivered).withContext(id).toEqual([2]);
      fixture.destroy();
    }
  });

  it('R48: lo que la Barra puede entregar va primero y con botón grande; lo que espera al mesero, al final', () => {
    const t: KitchenTicket = {
      ...ticket([
        dish(1, { status: 'ready', is_delivery_only: true }),
        dish(2),
        dish(3, { status: 'ready', is_delivery_only: true, order_item: { is_takeaway: true } as any }),
        dish(4, { status: 'pending', is_delivery_only: true }),
      ]),
      order: { served_in_place: true } as KitchenTicket['order'],
    };
    const card = render(KdsTicketCardComponent, t);
    const opened = jasmine.createSpy('cardClicked');
    card.fixture.componentInstance.cardClicked.subscribe(opened);
    const el = card.fixture.nativeElement as HTMLElement;
    const names = Array.from(el.querySelectorAll('.kds-card__name')).map((n) => n.textContent!.trim());
    expect(names).toEqual(['Plato 3', 'Plato 4', 'Plato 2', 'Plato 1']);
    expect(el.querySelector('.kds-card--dispatch')).not.toBeNull();
    const deliver = all(el, 'kds-item-deliver')[0].querySelector('button')!;
    expect(deliver.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);

    // En una comanda con platos, solo la bebida sin despachar lleva «Listo» grande.
    const readyButtons = all(el, 'kds-item-delivery-ready');
    expect(readyButtons.length).toBe(1);
    const ready = readyButtons[0].querySelector('button')!;
    expect(ready.textContent).toContain('Listo');
    expect(ready.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    ready.click();
    expect(card.toggled).toEqual([4]);
    expect(opened).not.toHaveBeenCalled();

    const { fixture } = render(KdsTicketDetailModalComponent, t);
    expect(fixture.componentInstance.orderedItems().map((it) => it.id)).toEqual([3, 4, 2, 1]);
    fixture.destroy();
  });

  it('QUI-1368: al cerrar la mesa, el aviso cambia la tarjeta a «Entregar» sin refrescar', async () => {
    let source: { onmessage?: (e: { data: string }) => void; close(): void } | undefined;
    const original = globalThis.EventSource;
    (globalThis as any).EventSource = function (this: any) {
      this.close = () => undefined;
      source = this;
    };
    const sse = TestBed.inject(KdsSseService);
    spyOn(TestBed.inject(StreamTicketService), 'streamUrl').and.resolveTo('/stream');
    try {
      const beer = (served_in_place: boolean): KitchenTicket => ({
        ...ticket([dish(1, { status: 'ready', is_delivery_only: true })], 'ready'),
        // Cerrar la mesa no toca el ticket: llega con la misma fecha.
        updated_at: '2026-12-20T13:05:00Z',
        order: { served_in_place } as KitchenTicket['order'],
      });
      const send = (event: unknown) => source!.onmessage!({ data: JSON.stringify(event) });
      sse.connect();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      send({ type: 'snapshot', tickets: [beer(true)] });
      const { fixture } = render(KdsTicketCardComponent, sse.tickets()[0]);
      expect(all(fixture.nativeElement, 'kds-item-deliver').length).toBe(0);

      send({ type: 'ticket.updated', ticket: beer(false) });
      fixture.componentRef.setInput('ticket', sse.tickets()[0]);
      fixture.detectChanges();
      expect(all(fixture.nativeElement, 'kds-item-deliver').length).toBe(1);
      expect(all(fixture.nativeElement, 'kds-item-waiting-waiter').length).toBe(0);
    } finally {
      sse.disconnect();
      globalThis.EventSource = original;
    }
  });

  // 264px = tarjeta dentro de la columna en un celular de 390px; 155px, con letra «muy grande».
  for (const width of [155, 236, 264, 380]) {
    it(`QUI-1368: a ${width}px ningún rótulo ni nombre se sale de la tarjeta`, () => {
      const { fixture } = render(KdsTicketCardComponent, {
        ...ticket([
          dish(1, {
            status: 'pending',
            is_delivery_only: true,
            cancelled_quantity: 2,
            order_item: { is_takeaway: true } as any,
            product: { id: 301, name: 'Cerveza Club Colombia Dorada 330ml', recipes: recipe },
          }),
          dish(2, { product: { id: 302, name: 'Micheladaconmaracuyáymuchohielo', recipes: recipe } }),
        ]),
        order: { served_in_place: true } as KitchenTicket['order'],
      });
      const el = fixture.nativeElement as HTMLElement;
      el.style.width = `${width}px`;
      const text = el.textContent!;
      expect(text).toContain('PARA LLEVAR');
      expect(text).toContain('Por entregar');
      const right = el.querySelector('.kds-card')!.getBoundingClientRect().right;
      for (const node of Array.from(el.querySelectorAll('.kds-card__name, .kds-card__tags app-badge > span'))) {
        const box = node.getBoundingClientRect();
        expect(box.right).withContext(node.textContent!.trim()).toBeLessThanOrEqual(right);
        expect(node.scrollWidth).withContext(node.textContent!.trim()).toBeLessThanOrEqual(node.clientWidth + 1);
      }
    });
  }

  it('QUI-1368: los botones del pie de una comanda con platos se tocan con el dedo', () => {
    for (const status of ['pending', 'in_preparation', 'ready'] as const) {
      // De mostrador: la cocina lo entrega y «Listos» también tiene sus dos botones.
      const { fixture } = render(KdsTicketCardComponent, {
        ...ticket([dish(1, { status })], status),
        order: { delivery_type: 'direct_delivery' } as KitchenTicket['order'],
      });
      const el = fixture.nativeElement as HTMLElement;
      el.style.width = '264px';
      const buttons = Array.from(el.querySelectorAll<HTMLElement>('.kds-card__actions button'));
      expect(buttons.length).withContext(status).toBe(2);
      for (const button of buttons) {
        expect(button.getBoundingClientRect().height).withContext(status).toBeGreaterThanOrEqual(44);
        expect(button.scrollWidth).withContext(status).toBeLessThanOrEqual(button.clientWidth + 1);
      }
      fixture.destroy();
    }
  });

  it('QUI-1368: la barra de turno dice la hora una vez y sus botones se tocan con el dedo', () => {
    for (const held of [false, true]) {
      const fixture = TestBed.createComponent(KdsSessionStatusBarComponent);
      fixture.componentRef.setInput('session', { opened_at: '2026-12-20T13:00:00Z' });
      fixture.componentRef.setInput('canExitFullscreen', true);
      fixture.componentRef.setInput('heldByOther', held);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent!.match(/desde/g)?.length).withContext(`${held}`).toBe(1);
      for (const button of Array.from(el.querySelectorAll('button'))) {
        expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      }
      fixture.destroy();
    }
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
