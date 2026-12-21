import {
  GUEST_CONTACT_STORAGE_KEY,
  GUEST_DRAFT_STORAGE_KEY,
  describeGuestContact,
  forgetGuestContact,
  readGuestContact,
  readGuestDraft,
  rememberGuestContact,
  rememberGuestDraft,
} from './guest-contact-memory.util';

/**
 * Como comprador invitado en un celular que también usa otra persona, quiero
 * que lo recordado sea SOLO lo que yo escribí, para que mi pedido nunca quede
 * con el correo o el apellido de quien compró antes (PR #2011 r4 M1).
 */
describe('guest-contact-memory · datos recordados del invitado', () => {
  beforeEach(() => localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY));
  afterEach(() => localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY));

  it('la segunda persona reemplaza todo: no hereda correo ni apellido de la primera', () => {
    rememberGuestContact({ first_name: 'Ana', last_name: 'Pérez', phone: '3001111111', email: 'a@x.com' });
    rememberGuestContact({ first_name: 'Beto', phone: '3002222222', email: '  ', last_name: '' });

    expect(readGuestContact()).toEqual({ first_name: 'Beto', phone: '3002222222' });
  });

  it('la misma persona que vuelve a escribir sus datos queda con lo último que escribió', () => {
    rememberGuestContact({ first_name: 'Ana', phone: '3001111111', email: 'a@x.com' });
    rememberGuestContact({ first_name: 'Ana', phone: '3001111111', email: 'ana@nuevo.com' });

    expect(readGuestContact()).toEqual({ first_name: 'Ana', phone: '3001111111', email: 'ana@nuevo.com' });
  });

  it('si no se escribió nada utilizable, lo recordado no se toca', () => {
    rememberGuestContact({ first_name: 'Ana', phone: '3001111111' });
    rememberGuestContact({ first_name: '  ', phone: '' });
    rememberGuestContact(null);

    expect(readGuestContact()).toEqual({ first_name: 'Ana', phone: '3001111111' });
  });

  it('nunca guarda documento ni consentimientos', () => {
    rememberGuestContact({
      first_name: 'Ana',
      phone: '3001111111',
      document_number: '123',
      contact_consent: true,
    });
    const raw = JSON.parse(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY) ?? '{}');
    expect(Object.keys(raw).sort()).toEqual(['first_name', 'phone', 'saved_at']);
  });

  it('la descripción muestra todo lo que viajaría, enmascarado', () => {
    expect(
      describeGuestContact({ first_name: 'Ana', last_name: 'Pérez', phone: '3001234567', email: 'ana@correo.com' }),
    ).toBe('Ana Pérez · 300•••4567 · a•••@correo.com');
    expect(describeGuestContact({ first_name: 'Ana', email: 'sin-arroba' })).toBe('Ana');
  });

  /**
   * E2E D1 · Como invitado que escribe «Tus datos» en el checkout y vuelve
   * sin pulsar «Continuar», quiero que la ventana de WhatsApp los traiga
   * escritos, sin que queden para otra persona del mismo equipo.
   */
  describe('borrador de la pestaña (E2E D1)', () => {
    beforeEach(() => sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY));
    afterEach(() => sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY));

    it('vive solo en sessionStorage, nunca en lo recordado de 90 días, y sin documento', () => {
      rememberGuestDraft({ first_name: 'Sara', phone: '3005556677', document_number: '123' });
      expect(readGuestDraft()).toEqual({ first_name: 'Sara', phone: '3005556677' });
      expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
    });

    it('borrar lo escrito borra el borrador', () => {
      rememberGuestDraft({ first_name: 'Sara' });
      rememberGuestDraft({ first_name: '  ', phone: '' });
      expect(sessionStorage.getItem(GUEST_DRAFT_STORAGE_KEY)).toBeNull();
    });

    it('confirmar los datos o olvidarlos (sesión, «No soy yo») borra el borrador', () => {
      rememberGuestDraft({ first_name: 'Sara', phone: '3005556677' });
      rememberGuestContact({ first_name: 'Sara', phone: '3005556677' });
      expect(readGuestDraft()).toEqual({});

      rememberGuestDraft({ first_name: 'Beto' });
      forgetGuestContact();
      expect(readGuestDraft()).toEqual({});
    });
  });
});
