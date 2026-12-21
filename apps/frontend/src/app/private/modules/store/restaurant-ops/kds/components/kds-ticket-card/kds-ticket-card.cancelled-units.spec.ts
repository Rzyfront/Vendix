import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card.component';

/**
 * QUI-1333 — como cocinero, cuando desde la orden cancelan 2 de 4 platos, la
 * tarjeta del KDS muestra en vivo «×2» y la marca «−2 canceladas».
 */
describe('KdsTicketCardComponent — QUI-1333 unidades canceladas', () => {
  const ticket = (items: Array<Record<string, unknown>>): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      status: 'pending',
      fired_at: '2026-12-21T13:00:00Z',
      order: { order_number: 'POS-0002', notes: null },
      items: items.map((over, i) => ({
        id: i + 1,
        kitchen_ticket_id: 1,
        order_item_id: 10 + i,
        product_id: 333 + i,
        quantity: 1,
        status: 'pending',
        notes: null,
        product: { id: 333 + i, name: `Plato ${i + 1}` },
        ...over,
      })),
    }) as unknown as KitchenTicket;

  function render(t: KitchenTicket): HTMLElement {
    TestBed.configureTestingModule({
      imports: [KdsTicketCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: { userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) },
        },
      ],
    });
    const fixture = TestBed.createComponent(KdsTicketCardComponent);
    fixture.componentRef.setInput('ticket', t);
    fixture.componentRef.setInput('now', Date.parse('2026-12-21T13:05:00Z'));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const badges = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('[data-testid="kds-item-cancelled-units"]')).map((b) =>
      b.textContent?.replace(/\s+/g, ' ').trim(),
    );

  it('muestra la cantidad nueva y «−N canceladas»; en singular con una', () => {
    const el = render(ticket([
      { quantity: 2, cancelled_quantity: 2 },
      { quantity: 3, cancelled_quantity: 1 },
    ]));
    expect(Array.from(el.querySelectorAll('.kds-card__qty')).map((q) => q.textContent?.trim())).toEqual(['×2', '×3']);
    expect(badges(el)).toEqual(['−2 canceladas', '−1 cancelada']);
  });

  it('sin unidades canceladas (o línea ya cancelada entera) no muestra la marca', () => {
    const el = render(ticket([
      { quantity: 1 },
      { quantity: 2, cancelled_quantity: 2, status: 'cancelled' },
    ]));
    expect(badges(el)).toEqual([]);
  });
});
