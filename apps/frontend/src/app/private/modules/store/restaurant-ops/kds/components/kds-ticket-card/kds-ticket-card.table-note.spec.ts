import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketCardComponent } from './kds-ticket-card.component';

/**
 * QUI-898 + decisión 2026-12-04: la nota informal de la mesa llega a la
 * tarjeta del KDS como píldora corta con tooltip, aparte de la nota de la orden.
 */
describe('KdsTicketCardComponent — nota informal de la mesa', () => {
  const ticket = (tableNote: string | null): KitchenTicket =>
    ({
      id: 1,
      store_id: 10,
      order_id: 2,
      table_id: 7,
      table: { id: 7, name: '4' },
      status: 'pending',
      fired_at: '2026-12-04T13:00:00Z',
      order: { order_number: 'POS-0002', notes: 'Alergia al maní', table_note: tableNote },
      items: [],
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
    fixture.componentRef.setInput('now', Date.parse('2026-12-04T13:05:00Z'));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la píldora con la nota de la mesa en la cabecera, junto a la nota de la orden', () => {
    const el = render(ticket('Cumpleaños: vela en el postre'));
    const pill = el.querySelector('.kds-card__meta [data-testid="table-note-pill"]');
    expect(pill?.textContent).toContain('Mesa: Cumpleaños: vela en el…');
    expect(pill?.getAttribute('aria-label')).toBe('Nota de la mesa: Cumpleaños: vela en el postre');
    expect(el.textContent).toContain('Alergia al maní');
  });

  it('sin nota de la mesa no hay píldora', () => {
    const el = render(ticket(null));
    expect(el.querySelector('[data-testid="table-note-pill"]')).toBeNull();
  });
});
