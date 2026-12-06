import { orderGuestContact } from './order-guest-contact.util';

describe('orderGuestContact', () => {
  const users = {
    first_name: 'Ana',
    last_name: 'Pérez',
    phone: '3001112233',
    email: 'ana@example.com',
    document_type: 'CC',
    document_number: '1020304050',
  };

  it('returns null without typed contact (logged-in or POS orders)', () => {
    expect(orderGuestContact({ users })).toBeNull();
    expect(orderGuestContact(null)).toBeNull();
  });

  it('shows what was typed with no pill when it matches the profile', () => {
    const typed = orderGuestContact({
      contact_name: ' ana  pérez ',
      contact_phone: '3001112233',
      contact_email: 'ANA@example.com',
      contact_document_type: 'CC',
      contact_document_number: '1.020.304.050',
      users,
    });
    expect(typed).toEqual({
      name: 'ana  pérez',
      phone: '3001112233',
      email: 'ANA@example.com',
      document: 'CC 1.020.304.050',
      differences: [],
      document_differs: false,
      document_used_for_invoice: false,
    });
  });

  it('lists the contact fields that differ from the profile', () => {
    const typed = orderGuestContact({
      contact_name: 'Luis Gómez',
      contact_phone: '3109998877',
      contact_email: 'luis@example.com',
      users,
    });
    expect(typed?.differences).toEqual(['nombre', 'teléfono', 'correo']);
    expect(typed?.document).toBeNull();
    expect(typed?.document_differs).toBe(false);
  });

  it('flags a typed document different from the one on the profile', () => {
    const typed = orderGuestContact({
      contact_document_type: 'CC',
      contact_document_number: '1098765432',
      users,
    });
    expect(typed?.document).toBe('CC 1098765432');
    expect(typed?.document_differs).toBe(true);
    expect(typed?.document_used_for_invoice).toBe(false);
  });

  it('marks the typed document as the invoice one when the profile has none', () => {
    const typed = orderGuestContact({
      contact_document_type: 'CC',
      contact_document_number: '1098765432',
      users: { ...users, document_type: null, document_number: null },
    });
    expect(typed?.document_differs).toBe(false);
    expect(typed?.document_used_for_invoice).toBe(true);
  });

  it('without a linked customer the typed document is only shown', () => {
    const typed = orderGuestContact({ contact_document_number: '1098765432', users: null });
    expect(typed?.document).toBe('1098765432');
    expect(typed?.document_used_for_invoice).toBe(false);
  });
  it('a NIT with its verification digit glued on the profile is the same document', () => {
    const typed = orderGuestContact({
      contact_document_type: 'NIT',
      contact_document_number: '900123456',
      users: { ...users, document_type: 'NIT', document_number: '9001234568' },
    });
    expect(typed?.document_differs).toBe(false);
  });

  it('a different NIT still differs', () => {
    const typed = orderGuestContact({
      contact_document_type: 'NIT',
      contact_document_number: '900123456',
      users: { ...users, document_type: 'NIT', document_number: '8001234561' },
    });
    expect(typed?.document_differs).toBe(true);
  });

  it('a CC one digit longer is a different document', () => {
    const typed = orderGuestContact({
      contact_document_type: 'CC',
      contact_document_number: '109876543',
      users: { ...users, document_number: '1098765432' },
    });
    expect(typed?.document_differs).toBe(true);
  });
});
