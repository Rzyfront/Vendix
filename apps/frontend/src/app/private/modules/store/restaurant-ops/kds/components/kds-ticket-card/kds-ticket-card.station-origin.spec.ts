import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket, KitchenTicketItem } from '../../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card.component';

/**
 * QUI-1192 — a station attention fires its account like a table: the KDS card
 * shows "Estación <nombre>" as origin and treats it as a served ticket (no
 * "PARA LLEVAR", delivered by the station staff, not from the board).
 */
describe('KdsTicketCardComponent — origen estación (QUI-1192)', () => {
  const ticket = (over: Partial<KitchenTicket> & { order?: any } = {}): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      table_id: null,
      status: 'ready',
      fired_at: '2026-12-08T13:00:00Z',
      order: {
        order_number: 'SVC-30',
        delivery_type: 'direct_delivery',
        service_session: { id: 30, station: { id: 3, name: 'Billar 2' } },
      },
      items: [{ id: 5, order_item_id: 7, status: 'ready', quantity: 1, order_item: { is_takeaway: false } }],
      ...over,
    }) as unknown as KitchenTicket;

  function render(t: KitchenTicket) {
    TestBed.configureTestingModule({
      imports: [KdsTicketCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) } },
      ],
    });
    const fixture = TestBed.createComponent(KdsTicketCardComponent);
    fixture.componentRef.setInput('ticket', t);
    fixture.componentRef.setInput('now', Date.parse('2026-12-08T13:05:00Z'));
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, c: fixture.componentInstance };
  }

  it('muestra «Estación <nombre>» como origen, igual que el chip de una mesa', () => {
    const { el } = render(ticket());
    expect(el.querySelector('[data-testid="kds-station-origin"]')?.textContent).toContain('Estación Billar 2');
  });

  it('es un ticket servido: sin «PARA LLEVAR» y sin entrega desde el tablero', () => {
    const { c } = render(ticket());
    const item = (ticket().items as KitchenTicketItem[])[0];
    expect(c.isTableTicket()).toBeTrue();
    expect(c.itemDeliveryBadge(item)).toBeNull();
    expect(c.allTakeaway()).toBeFalse();
  });

  it('una mesa sigue mostrando su chip de mesa y no el de estación (sin cambios)', () => {
    const { el } = render(ticket({ table_id: 4, table: { id: 4, name: 'Mesa 4' }, order: { order_number: 'POS-1', delivery_type: 'dine_in' } } as any));
    expect(el.querySelector('.kds-card__table')?.textContent).toContain('Mesa 4');
    expect(el.querySelector('[data-testid="kds-station-origin"]')).toBeNull();
  });

  it('un pedido de mostrador sin estación sigue siendo «PARA LLEVAR» (sin cambios)', () => {
    const { el, c } = render(ticket({ order: { order_number: 'POS-2', delivery_type: 'direct_delivery' } } as any));
    expect(el.querySelector('[data-testid="kds-station-origin"]')).toBeNull();
    expect(c.isTableTicket()).toBeFalse();
    expect(c.itemDeliveryBadge((ticket().items as KitchenTicketItem[])[0])).toBe('PARA LLEVAR');
  });
});
