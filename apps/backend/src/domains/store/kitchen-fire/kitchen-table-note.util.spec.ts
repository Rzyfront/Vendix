import {
  LATEST_TABLE_SESSION_NOTE_SELECT,
  projectTicketTableNotes,
  tableNoteFrom,
} from './kitchen-table-note.util';

describe('kitchen-table-note.util (QUI-898: la nota informal de la mesa llega a cocina)', () => {
  it('lee solo la nota de la última sesión de la orden', () => {
    expect(LATEST_TABLE_SESSION_NOTE_SELECT).toEqual({
      select: { informal_notes: true, closed_at: true },
      orderBy: { opened_at: 'desc' },
      take: 1,
    });
  });

  it('tableNoteFrom recorta la nota y devuelve null si no hay sesión o está vacía', () => {
    expect(tableNoteFrom([{ informal_notes: '  Sin afán  ' }])).toBe('Sin afán');
    expect(tableNoteFrom([{ informal_notes: '   ' }])).toBeNull();
    expect(tableNoteFrom([{ informal_notes: null }])).toBeNull();
    expect(tableNoteFrom([])).toBeNull();
    expect(tableNoteFrom(undefined)).toBeNull();
  });

  it('aplana order.table_sessions a order.table_note en un ticket y en una lista', () => {
    const one: any = {
      id: 1,
      order: { notes: 'Alergia', table_sessions: [{ informal_notes: ' Cumpleaños ', closed_at: null }] },
    };
    projectTicketTableNotes(one);
    expect(one.order).toEqual({ notes: 'Alergia', table_note: 'Cumpleaños', served_in_place: true });

    const list: any[] = [
      { id: 2, order: { table_sessions: [] } },
      { id: 3, order: { table_sessions: [{ informal_notes: 'Ventana', closed_at: new Date() }] } },
    ];
    projectTicketTableNotes(list);
    expect(list.map((t) => t.order)).toEqual([
      { table_note: null, served_in_place: false },
      { table_note: 'Ventana', served_in_place: false },
    ]);
  });

  it('QUI-1366: una atención de estación activa también la entrega el mesero; cerrada, no', () => {
    const at = (status: string): any => ({
      order: { table_sessions: [], service_session: { status } },
    });
    const active = at('open');
    const closed = at('closed');
    projectTicketTableNotes([active, closed]);
    expect(active.order.served_in_place).toBe(true);
    expect(closed.order.served_in_place).toBe(false);
  });

  it('QUI-1505: dice si el pedido es programado; una agenda cancelada ya no cuenta', () => {
    const at = (fulfillment_schedule: unknown): any => ({
      order: { table_sessions: [], fulfillment_schedule },
    });
    const list = [at({ status: 'scheduled' }), at({ status: 'cancelled' }), at(null)];
    projectTicketTableNotes(list);
    expect(list.map((t) => t.order.is_scheduled)).toEqual([true, false, false]);
    expect(list[0].order).not.toHaveProperty('fulfillment_schedule');
  });

  it('no toca tickets sin orden ni órdenes leídas sin la relación', () => {
    const noOrder: any = { id: 4, order: null };
    const noRelation: any = { id: 5, order: { notes: 'x' } };
    projectTicketTableNotes([noOrder, noRelation, null]);
    expect(noOrder.order).toBeNull();
    expect(noRelation.order).toEqual({ notes: 'x' });
  });
});
