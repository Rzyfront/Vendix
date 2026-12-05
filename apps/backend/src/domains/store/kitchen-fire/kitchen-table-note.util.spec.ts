import {
  LATEST_TABLE_SESSION_NOTE_SELECT,
  projectTicketTableNotes,
  tableNoteFrom,
} from './kitchen-table-note.util';

describe('kitchen-table-note.util (QUI-898: la nota informal de la mesa llega a cocina)', () => {
  it('lee solo la nota de la última sesión de la orden', () => {
    expect(LATEST_TABLE_SESSION_NOTE_SELECT).toEqual({
      select: { informal_notes: true },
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
      order: { notes: 'Alergia', table_sessions: [{ informal_notes: ' Cumpleaños ' }] },
    };
    projectTicketTableNotes(one);
    expect(one.order).toEqual({ notes: 'Alergia', table_note: 'Cumpleaños' });

    const list: any[] = [
      { id: 2, order: { table_sessions: [] } },
      { id: 3, order: { table_sessions: [{ informal_notes: 'Ventana' }] } },
    ];
    projectTicketTableNotes(list);
    expect(list.map((t) => t.order)).toEqual([{ table_note: null }, { table_note: 'Ventana' }]);
  });

  it('no toca tickets sin orden ni órdenes leídas sin la relación', () => {
    const noOrder: any = { id: 4, order: null };
    const noRelation: any = { id: 5, order: { notes: 'x' } };
    projectTicketTableNotes([noOrder, noRelation, null]);
    expect(noOrder.order).toBeNull();
    expect(noRelation.order).toEqual({ notes: 'x' });
  });
});
