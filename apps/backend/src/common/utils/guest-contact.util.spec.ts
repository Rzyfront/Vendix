import { toGuestContactColumns } from './guest-contact.util';

describe('toGuestContactColumns', () => {
  it('joins first and last name, strips phone spaces and normalizes the email', () => {
    expect(
      toGuestContactColumns({
        first_name: ' Ana ',
        last_name: 'Pérez',
        phone: '300 123 4567',
        email: ' Ana@Example.com ',
      }),
    ).toEqual({
      contact_name: 'Ana Pérez',
      contact_phone: '3001234567',
      contact_email: 'ana@example.com',
    });
  });

  it('accepts a single name field (guest booking form)', () => {
    expect(toGuestContactColumns({ name: 'Ana  María', phone: '311' })).toEqual({
      contact_name: 'Ana María',
      contact_phone: '311',
      contact_email: null,
    });
  });

  it('returns null when nothing was typed', () => {
    expect(toGuestContactColumns(null)).toBeNull();
    expect(toGuestContactColumns({ first_name: ' ', phone: '' })).toBeNull();
  });

  it('cuts values to the column limits', () => {
    const result = toGuestContactColumns({ name: 'a'.repeat(300), phone: '1'.repeat(60) });
    expect(result?.contact_name).toHaveLength(200);
    expect(result?.contact_phone).toHaveLength(40);
  });
});
