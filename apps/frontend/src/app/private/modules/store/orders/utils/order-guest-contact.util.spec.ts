import { orderGuestContact } from './order-guest-contact.util';

describe('orderGuestContact', () => {
  const users = {
    first_name: 'Ana',
    last_name: 'Pérez',
    phone: '3001112233',
    email: 'ana@example.com',
  };

  it('returns null without typed contact (logged-in or POS orders)', () => {
    expect(orderGuestContact({ users })).toBeNull();
    expect(orderGuestContact({ users, is_guest_checkout: false })).toBeNull();
    expect(orderGuestContact(null)).toBeNull();
  });

  it('does not flag the phone as different for the +57 prefix or separators', () => {
    const typed = orderGuestContact({ contact_phone: '+57 300 111 2233', is_guest_checkout: true, users });
    expect(typed?.differences).toEqual([]);
  });

  it('shows what was typed with no difference when it matches the profile', () => {
    const typed = orderGuestContact({
      contact_name: ' ana  pérez ',
      contact_phone: '3001112233',
      contact_email: 'ANA@example.com',
      contact_document_type: 'CC',
      contact_document_number: '1.020.304.050',
      is_guest_checkout: true,
      users,
    });
    expect(typed).toEqual({
      name: 'ana  pérez',
      phone: '3001112233',
      email: 'ANA@example.com',
      document: 'CC 1.020.304.050',
      differences: [],
      invoices_to_final_consumer: true,
    });
  });

  it('lists the contact fields that differ from the profile', () => {
    const typed = orderGuestContact({
      contact_name: 'Luis Gómez',
      contact_phone: '3109998877',
      contact_email: 'luis@example.com',
      is_guest_checkout: true,
      users,
    });
    expect(typed?.differences).toEqual(['nombre', 'teléfono', 'correo']);
    expect(typed?.document).toBeNull();
  });

  it('a typed document is contact data only: no document pill, the invoice goes to Consumidor Final', () => {
    const typed = orderGuestContact({
      contact_document_type: 'CC',
      contact_document_number: '1098765432',
      is_guest_checkout: true,
      users,
    });
    expect(typed?.document).toBe('CC 1098765432');
    expect(Object.keys(typed ?? {})).not.toContain('document_differs');
    expect(typed?.invoices_to_final_consumer).toBe(true);
  });

  it('a guest order without typed contact still shows that it invoices to Consumidor Final', () => {
    expect(orderGuestContact({ is_guest_checkout: true, users })?.invoices_to_final_consumer).toBe(true);
  });

  it('typed contact on an order without the guest flag does not claim Consumidor Final', () => {
    expect(orderGuestContact({ contact_name: 'Luis', users })?.invoices_to_final_consumer).toBe(false);
  });
});
