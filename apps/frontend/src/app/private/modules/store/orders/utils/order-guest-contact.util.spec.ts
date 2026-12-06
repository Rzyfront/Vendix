import { orderGuestContactLine } from './order-guest-contact.util';

describe('orderGuestContactLine', () => {
  const users = { first_name: 'Ana', last_name: 'Pérez', phone: '3001112233' };

  it('returns null without typed contact (logged-in or POS orders)', () => {
    expect(orderGuestContactLine({ users })).toBeNull();
    expect(orderGuestContactLine(null)).toBeNull();
  });

  it('returns null when the typed contact matches the profile', () => {
    expect(
      orderGuestContactLine({ contact_name: ' ana  pérez ', contact_phone: '3001112233', users }),
    ).toBeNull();
  });

  it('shows the typed name and phone when they differ from the profile', () => {
    expect(
      orderGuestContactLine({ contact_name: 'Luis Gómez', contact_phone: '3109998877', users }),
    ).toBe('Luis Gómez · 3109998877');
  });

  it('shows the typed phone when the profile has none', () => {
    expect(
      orderGuestContactLine({ contact_name: 'Ana Pérez', contact_phone: '3109998877', users: { ...users, phone: null } }),
    ).toBe('Ana Pérez · 3109998877');
  });
});
