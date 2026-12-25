import { Table } from '../interfaces';
import { FloorChanges, touchedTableIds } from './floor-changes.util';

const mesa = (id: number, occupied = true): Table =>
  ({
    id,
    name: `Mesa ${id}`,
    active_session: occupied ? { id: id * 10, order_id: id * 100 } : null,
  }) as unknown as Table;

describe('floor-changes.util · QUI-1396 (qué mesas releer)', () => {
  const floor = [mesa(1), mesa(2), mesa(3, false)];
  const after = (events: unknown[], reading = false) => {
    const changes = new FloorChanges();
    for (const data of events) changes.add(data);
    return touchedTableIds(changes.take(), floor, reading);
  };

  it('ubica la mesa por su id, su cuenta o su orden, sin repetirla', () => {
    expect(after([{ table_id: 3, session_id: 30 }])).toEqual([3]);
    expect(after([{ table_session_id: 10 }, { order_id: 100 }, { order_id: '200' }])).toEqual([1, 2]);
  });

  it('un cambio de mesa relee el origen y el destino', () => {
    expect(
      after([{ source_table_id: 1, target_table_id: 3, source_session_id: 10, target_session_id: null }]),
    ).toEqual([1, 3]);
  });

  it('una venta sin mesa no relee nada, salvo que la mesa pueda estar llegando', () => {
    expect(after([{ order_id: 999 }])).toEqual([]);
    expect(after([{ order_id: 999 }], true)).toBe('all');
  });

  it('ante la duda, todo el plano: sin ids, o con una mesa o cuenta desconocida', () => {
    expect(after([])).toBe('all');
    expect(after([{}])).toBe('all');
    expect(after([null])).toBe('all');
    expect(after([{ table_id: 9 }])).toBe('all');
    expect(after([{ session_id: 90 }])).toBe('all');
  });

  it('entregar lo pendiente lo vacía y una lectura fallida lo devuelve', () => {
    const changes = new FloorChanges();
    changes.add({ table_id: 1 });
    const taken = changes.take();
    changes.add({ table_id: 2 });
    changes.restore(taken);
    expect(touchedTableIds(changes.take(), floor)).toEqual([2, 1]);
  });
});
