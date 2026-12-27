import type { Table } from '../../restaurant-ops/tables/interfaces';
import { groupPickerTables, pickerAccountOf, pickerZones, searchPickerTables, tableLabelOf, toPickerTables } from './pos-table-picker.util';

const NOW = Date.parse('2026-12-25T20:00:00.000Z');
const CLOCK = '2026-12-25T15:00';

let nextId = 1;
function table(name: string, status: string, extra: Record<string, unknown> = {}): Table {
  return { id: nextId++, name, zone: 'Salón', capacity: 4, status, effective_status: status, ...extra } as unknown as Table;
}
const booking = (date: string, start: string, end: string) => ({ id: 1, date, start_time: start, end_time: end, customer: null });
const picker = (tables: Table[]) => toPickerTables(tables, NOW, CLOCK);
const titles = (items: { title: string }[]) => items.map((item) => item.title);

describe('pos-table-picker.util (QUI-1434)', () => {
  it('separa por estado y conserva dentro de cada grupo el orden del plano', () => {
    const groups = groupPickerTables(
      picker([
        table('Mesa 1', 'occupied'),
        table('Mesa 2', 'available'),
        table('Mesa 3', 'cleaning'),
        table('Mesa 10', 'available'),
        table('Mesa 4', 'reserved', { zone: 'Terraza' }),
        table('Mesa 5', 'available', { zone: 'Terraza' }),
      ]),
    );
    expect(titles(groups.available)).toEqual(['Mesa 2', 'Mesa 10', 'Mesa 5']);
    expect(titles(groups.cleaning)).toEqual(['Mesa 3']);
    expect(titles(groups.unavailable)).toEqual(['Mesa 1', 'Mesa 4']);
  });

  it('la cuenta abierta manda sobre el estado guardado', () => {
    const [item] = picker([table('Mesa 1', 'available', { effective_status: 'occupied' })]);
    expect(item.selectable).toBeFalse();
  });

  it('dice el motivo: tiempo ocupada u hora de la reserva', () => {
    const items = picker([
      table('Mesa 1', 'occupied', { active_session: { opened_at: '2026-12-25T19:25:00.000Z' } }),
      table('Mesa 2', 'occupied', { active_session: { opened_at: '2026-12-25T18:40:00.000Z' } }),
      table('Mesa 3', 'reserved', { pending_bookings: [booking('2026-12-25', '20:30', '22:00')] }),
      table('Mesa 4', 'reserved', { pending_bookings: [booking('2026-12-26', '20:30', '22:00')] }),
    ]);
    expect(items.map((item) => `${item.lead} ${item.detail}`)).toEqual([
      'Ocupada · 35 min',
      'Ocupada · 1 h 20',
      'Reserva 8:30 p. m.',
      'Reserva mañana 8:30 p. m.',
    ]);
  });

  it('sin hora ni reserva deja solo el estado', () => {
    const items = picker([table('Mesa 1', 'occupied'), table('Mesa 2', 'reserved', { pending_bookings: [] })]);
    expect(items.map((item) => [item.lead, item.detail])).toEqual([['Ocupada', null], ['Reservada', null]]);
  });

  it('arma «Mesa 7 · Salón · 4 puestos» con lo que haya', () => {
    const items = picker([
      table('Mesa 7', 'available'),
      table('7', 'available', { capacity: 1 }),
      table('Barra', 'available', { zone: ' ', capacity: null }),
    ]);
    expect(items.map((item) => item.summary)).toEqual(['Mesa 7 · Salón · 4 puestos', 'Mesa 7 · Salón · 1 puesto', 'Barra']);
    expect(items[0].ariaLabel).toBe('Mesa 7, Disponible, Salón, 4 puestos');
  });

  it('cada zona cuenta solo sus disponibles y «Sin zona» va al final', () => {
    const zones = pickerZones(
      picker([
        table('Mesa 1', 'available', { zone: null }),
        table('Mesa 2', 'available'),
        table('Mesa 3', 'cleaning'),
        table('Mesa 4', 'occupied', { zone: 'Terraza' }),
      ]),
    );
    expect(zones.map((z) => [z.label, z.available])).toEqual([['Salón', 1], ['Terraza', 0], ['Sin zona', 1]]);
  });

  it('busca por número o por zona, con la mesa exacta de primera', () => {
    const items = picker([
      table('Mesa 11', 'available'),
      table('Mesa 21', 'available'),
      table('Mesa 1', 'available', { zone: 'Terraza' }),
      table('Mesa 5', 'available', { zone: 'Terraza' }),
    ]);
    expect(titles(searchPickerTables(items, '1'))[0]).toBe('Mesa 1');
    expect(titles(searchPickerTables(items, 'terraza'))).toEqual(['Mesa 1', 'Mesa 5']);
    expect(titles(searchPickerTables(items, 'terraza 5'))).toEqual(['Mesa 5']);
    expect(searchPickerTables(items, 'patio')).toEqual([]);
    expect(searchPickerTables(items, ' ').length).toBe(4);
  });

  it('nombra la mesa igual en todas partes', () => {
    expect(tableLabelOf({ name: '7', zone: ' Sala ' })).toBe('Mesa 7 · Sala');
    expect(tableLabelOf({ name: 'Barra', zone: null })).toBe('Barra');
  });

  it('dice de quién es la cuenta y cuánto debe; sin permiso de montos, nada de dinero', () => {
    const due = (balance: number, payment_state: string, extra: Record<string, unknown> = {}) => {
      const found = pickerAccountOf(
        table('1', 'occupied', {
          active_session: {
            id: 5, opened_at: '2026-12-25T19:25:00.000Z', closed_at: null, customer_label: 'Ana',
            account: { item_count: 1, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
              money: { grand_total: 100, balance_due: balance, payment_state } },
            ...extra,
          },
        }),
        (n) => `$${n}`,
      )!;
      return [found.who, found.due, found.owes];
    };
    expect(due(100, 'unpaid')).toEqual(['Ana', 'Debe $100', true]);
    expect(due(40, 'partial')).toEqual(['Ana', 'Debe $40', true]);
    expect(due(0, 'paid')).toEqual(['Ana', 'Ya está pagada', false]);
    expect(due(100, 'credit')).toEqual(['Ana', 'Venta a crédito', true]);
    expect(due(0, 'unpaid', { customer_label: null })).toEqual(['Consumidor final', 'No debe nada', false]);
    expect(due(100, 'unpaid', { account: { item_count: 1, money: null } })).toEqual(['Ana', null, null]);
    expect(pickerAccountOf(table('1', 'occupied'), String)).toBeNull();
  });
});
