import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card.component';

/** QUI-1525: la tarjeta dice quién creó el pedido, también si no tiene mesa ni cobro. */
describe('KdsTicketCardComponent — quién creó el pedido', () => {
  type Creator = NonNullable<KitchenTicket['order']>['users_orders_created_by'];

  function waiterOf(users_orders_created_by: Creator): string | null {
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
    fixture.componentRef.setInput('ticket', {
      id: 1,
      store_id: 10,
      order_id: 2,
      table_id: null,
      status: 'pending',
      fired_at: '2026-12-30T13:00:00Z',
      order: { order_number: 'POS-0002', delivery_type: 'direct_delivery', users_orders_created_by },
      items: [],
    } as unknown as KitchenTicket);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return el.querySelector('[data-testid="kds-waiter"]')?.textContent?.trim() ?? null;
  }

  it('muestra nombre y apellido', () => {
    expect(waiterOf({ first_name: 'Carlos', last_name: 'Ruiz' })).toBe('Mesero: Carlos Ruiz');
  });

  it('con un solo dato no deja «undefined» ni «null»', () => {
    expect(waiterOf({ first_name: 'Carlos', last_name: null })).toBe('Mesero: Carlos');
  });

  it('sin usuario conocido no muestra el rótulo', () => {
    expect(waiterOf(null)).toBeNull();
  });
});
