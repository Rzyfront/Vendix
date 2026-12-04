import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card.component';

/**
 * Regla de producto: las notas de la orden y de cada producto se ven SIEMPRE
 * en la tarjeta del KDS, venga el pedido de POS, e-commerce, mesa o agenda.
 */
describe('KdsTicketCardComponent — notas siempre visibles', () => {
  const ticket = (orderNotes: string | null, itemNotes: string | null): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      status: 'pending',
      fired_at: '2026-12-03T13:00:00Z',
      order: { order_number: 'ECO-0002', notes: orderNotes },
      items: [
        {
          id: 1,
          kitchen_ticket_id: 1,
          order_item_id: 10,
          product_id: 333,
          quantity: 1,
          status: 'pending',
          notes: itemNotes,
          product: { id: 333, name: 'Hamburguesa' },
        },
      ],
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
    fixture.componentRef.setInput('now', Date.parse('2026-12-03T13:05:00Z'));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la nota de la orden y la nota del producto cuando existen', () => {
    const el = render(ticket('  Cliente celíaco  ', 'Sin cebolla'));

    const orderNote = el.querySelector('.kds-card__order-note');
    expect(orderNote?.textContent).toContain('Nota de la orden');
    expect(orderNote?.textContent).toContain('Cliente celíaco');
    // La nota ya se lee en el bloque; un tooltip solo la repetiría.
    expect(orderNote?.hasAttribute('title')).toBeFalse();
    expect(el.querySelector('.kds-card__notes')?.textContent).toContain('Sin cebolla');
  });

  it('sin notas no deja bloques vacíos', () => {
    const el = render(ticket(null, null));
    expect(el.querySelector('.kds-card__order-note')).toBeNull();
    expect(el.querySelector('.kds-card__notes')).toBeNull();
  });
});
