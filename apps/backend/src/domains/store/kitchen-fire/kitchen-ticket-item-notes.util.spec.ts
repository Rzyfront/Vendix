import { stripTicketItemBookingMarkers } from './kitchen-ticket-item-notes.util';

describe('kitchen-ticket-item-notes.util (QUI-1152: comandas viejas sin el JSON de la reserva)', () => {
  const marker = '[BOOKING:{"date":"2026-12-12","start_time":"09:00","provider_name":"Ana Gómez","notes":"a}]b"}]';

  it('deja en cada ítem solo el texto de la persona, en un ticket y en una lista', () => {
    const one: any = { id: 1, items: [{ id: 10, notes: `Sin cebolla ${marker}` }] };
    stripTicketItemBookingMarkers(one);
    expect(one.items[0].notes).toBe('Sin cebolla');

    const list: any[] = [
      { id: 2, items: [{ id: 20, notes: marker }] },
      { id: 3, items: [{ id: 30, notes: `${marker} Bien cocido` }] },
    ];
    stripTicketItemBookingMarkers(list);
    expect(list[0].items[0].notes).toBeNull();
    expect(list[1].items[0].notes).toBe('Bien cocido');
  });

  it('no toca notas sin reserva, ítems sin nota ni tickets sin ítems', () => {
    const ticket: any = {
      id: 4,
      order: { notes: 'Alergia al maní' },
      items: [{ id: 40, notes: '  Término 3/4  ' }, { id: 41, notes: null }, { id: 42 }, null],
    };
    stripTicketItemBookingMarkers(ticket);
    expect(ticket.items[0].notes).toBe('  Término 3/4  ');
    expect(ticket.items[1].notes).toBeNull();
    expect('notes' in ticket.items[2]).toBe(false);
    expect(ticket.order.notes).toBe('Alergia al maní');

    expect(() => stripTicketItemBookingMarkers({ id: 5 })).not.toThrow();
    expect(() => stripTicketItemBookingMarkers(null)).not.toThrow();
    expect(() => stripTicketItemBookingMarkers([])).not.toThrow();
  });
});
