import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Type, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import type { KitchenOrderDeliveryType, KitchenTicket, KitchenTicketItem } from '../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card/kds-ticket-card.component';
import { KdsTicketDetailModalComponent } from './kds-ticket-detail-modal/kds-ticket-detail-modal.component';

/** QUI-1505 — qué pedidos entrega la cocina, en la tarjeta y en el detalle. */
type Order = NonNullable<KitchenTicket['order']>;

const line = (
  id: number,
  is_takeaway: boolean,
  extra: Partial<KitchenTicketItem> = {},
): KitchenTicketItem => ({
  id,
  kitchen_ticket_id: 1,
  order_item_id: id + 10,
  product_id: 300 + id,
  quantity: 1,
  status: 'ready',
  order_item: { is_takeaway },
  product: {
    id: 300 + id,
    name: `Plato ${id}`,
    recipes: [{ id: 1, is_active: true, product_variant_id: null }],
  },
  ...extra,
});

const ticket = (
  items: KitchenTicketItem[],
  order: Partial<Order>,
  extra: Partial<KitchenTicket> = {},
): KitchenTicket => ({
  id: 1,
  store_id: 10,
  order_id: 2,
  status: 'ready',
  fired_at: '2026-12-29T13:00:00Z',
  order: { order_number: 'A-1', served_in_place: false, ...order } as Order,
  items,
  ...extra,
});

const TABLE: Partial<KitchenTicket> = { table_id: 4, table: { id: 4, name: 'Mesa 4' } };

const SCREENS: ReadonlyArray<Type<KdsTicketCardComponent | KdsTicketDetailModalComponent>> = [
  KdsTicketCardComponent,
  KdsTicketDetailModalComponent,
];

describe('QUI-1505 — qué pedidos entrega la cocina', () => {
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
          useValue: { recipeChanged$: new Subject(), getById: () => of(null), getByProduct: () => of(null) },
        },
        { provide: ToastService, useValue: {} },
      ],
    });
  });

  /** Lo que ve la persona en una pantalla: ¿puede tocar «Entregar»? */
  function look(
    screen: Type<KdsTicketCardComponent | KdsTicketDetailModalComponent>,
    t: KitchenTicket,
    inputs: Record<string, unknown> = {},
  ): { deliver: boolean; text: string } {
    const fixture = TestBed.createComponent(screen);
    if ((screen as unknown) === KdsTicketDetailModalComponent) fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('ticket', t);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    const roots = new Set<ParentNode>([fixture.nativeElement as HTMLElement, document.body]);
    const buttons = [...roots].flatMap((root) => Array.from(root.querySelectorAll('button')));
    const deliver = buttons.some((b) => b.textContent!.trim() === 'Entregar' && !b.disabled);
    const text = [...roots].map((root) => (root as HTMLElement).textContent ?? '').join(' ');
    fixture.destroy();
    return { deliver, text };
  }

  const offers = (t: KitchenTicket, inputs?: Record<string, unknown>) =>
    SCREENS.map((screen) => look(screen, t, inputs).deliver);

  describe('sin tocar la configuración, cada pedido se comporta igual que antes', () => {
    // [tipo, plato sin marcar, plato marcado para llevar, bebida sin marcar]
    const withoutTable: ReadonlyArray<[KitchenOrderDeliveryType, boolean, boolean, boolean]> = [
      ['direct_delivery', true, true, true],
      ['home_delivery', true, true, true],
      ['pickup', false, true, true],
      ['other', false, true, true],
      ['dine_in', false, true, true],
    ];
    const drink = (takeaway: boolean) => line(1, takeaway, { is_delivery_only: true });

    for (const [delivery_type, dish, takeaway, bebida] of withoutTable) {
      it(`${delivery_type} sin mesa abierta`, () => {
        expect(offers(ticket([line(1, false)], { delivery_type }))).toEqual([dish, dish]);
        expect(offers(ticket([line(1, true)], { delivery_type }))).toEqual([takeaway, takeaway]);
        expect(offers(ticket([drink(false)], { delivery_type }))).toEqual([bebida, bebida]);
      });

      it(`${delivery_type} con mesa abierta: solo lo marcado para llevar`, () => {
        const open = { delivery_type, served_in_place: true };
        expect(offers(ticket([line(1, false)], open, TABLE))).toEqual([false, false]);
        expect(offers(ticket([line(1, true)], open, TABLE))).toEqual([true, true]);
        expect(offers(ticket([drink(false)], open, TABLE))).toEqual([false, false]);
        expect(offers(ticket([drink(true)], open, TABLE))).toEqual([true, true]);
      });

      it(`${delivery_type} programado: igual que sin programar`, () => {
        const scheduled = { delivery_type, is_scheduled: true } as Partial<Order>;
        expect(offers(ticket([line(1, false)], scheduled))).toEqual([dish, dish]);
        expect(offers(ticket([line(1, true)], scheduled))).toEqual([takeaway, takeaway]);
        expect(offers(ticket([drink(false)], scheduled))).toEqual([bebida, bebida]);
      });
    }

    it('una estación se atiende como una mesa', () => {
      const station = {
        delivery_type: 'direct_delivery' as const,
        served_in_place: true,
        service_session: { id: 5, station: { id: 1, name: 'Billar 2' } },
      };
      expect(offers(ticket([line(1, false)], station))).toEqual([false, false]);
      expect(offers(ticket([line(1, true)], station))).toEqual([true, true]);
    });

    it('una comanda con platos de mesa y para llevar no se entrega completa', () => {
      const open = { delivery_type: 'dine_in' as const, served_in_place: true };
      expect(offers(ticket([line(1, true), line(2, false)], open, TABLE))).toEqual([false, false]);
    });
  });
});
