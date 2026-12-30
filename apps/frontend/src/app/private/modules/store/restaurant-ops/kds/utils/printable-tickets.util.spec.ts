import { printableKitchenTicketIds } from './printable-tickets.util';

describe('printableKitchenTicketIds (QUI-1518)', () => {
  const row = (kitchen_ticket_id: number, is_delivery_only = false, status = 'pending') => ({
    kitchen_ticket_items: [{ kitchen_ticket_id, is_delivery_only, status }],
  });

  it('en híbrida deja fuera lo que solo está en la pantalla y suma las hojas de papel', () => {
    expect(printableKitchenTicketIds([row(1), row(2, true)], [], true)).toEqual([1]);
    expect(printableKitchenTicketIds([row(1), row(2, true)], [3, 1], true)).toEqual([1, 3]);
  });

  it('en híbrida, si solo hay algo de la pantalla, no hay comanda para imprimir', () => {
    expect(printableKitchenTicketIds([row(2, true)], undefined, true)).toEqual([]);
  });

  it('en los demás modos no cambia, y lo cancelado nunca cuenta', () => {
    expect(printableKitchenTicketIds([row(1), row(2, true)], null, false)).toEqual([1, 2]);
    expect(printableKitchenTicketIds([row(1, false, 'cancelled')], null, false)).toEqual([]);
  });
});
