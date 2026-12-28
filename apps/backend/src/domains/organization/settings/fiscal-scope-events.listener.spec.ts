// Dependencias sustituidas: el proveedor de correo y el hub de notificaciones.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('../../store/notifications/notifications.service', () => ({
  NotificationsService: class {},
}));

import { FiscalScopeEventsListener } from './fiscal-scope-events.listener';

/**
 * QUI-1196 — el cambio de alcance fiscal avisa en la campana de cada tienda
 * (pasa por el gate del hub) y manda un correo a los administradores de la
 * organización. El correo respeta el flujo `fiscal_scope_changed`: sale salvo
 * que todas las tiendas activas lo hayan apagado.
 */
describe('FiscalScopeEventsListener — correo según el flujo de las tiendas', () => {
  const EVENT = {
    organization_id: 5,
    previous_fiscal_scope: 'STORE' as const,
    new_fiscal_scope: 'ORGANIZATION' as const,
  };

  function setup(stores: { id: number; email_enabled: boolean }[]) {
    const prisma = {
      organizations: { findUnique: jest.fn().mockResolvedValue({ id: 5, name: 'Org', slug: 'org' }) },
      stores: { findMany: jest.fn().mockResolvedValue(stores.map((s) => ({ id: s.id, name: `T${s.id}` }))) },
      users: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            {
              id: 1,
              email: 'admin@org.co',
              first_name: 'Ana',
              username: 'ana',
              user_settings: { app_type: 'ORG_ADMIN' },
              user_roles: [{ roles: { name: 'owner' } }],
            },
          ]),
      },
    };
    const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(null) };
    const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    const flowPolicy = {
      resolveFlow: jest.fn((store_id: number) =>
        Promise.resolve({ email_enabled: stores.find((s) => s.id === store_id)?.email_enabled }),
      ),
    };
    const listener = new FiscalScopeEventsListener(
      prisma as any,
      notifications as any,
      email as any,
      flowPolicy as any,
    );
    return { listener, notifications, email, flowPolicy };
  }

  it('sin configuración: campana en cada tienda y correo a los administradores (como hoy)', async () => {
    const { listener, notifications, email, flowPolicy } = setup([
      { id: 10, email_enabled: true },
      { id: 11, email_enabled: true },
    ]);
    await listener.handleFiscalScopeChanged(EVENT);
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(10, 'fiscal_scope_changed');
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    expect(email.sendEmail.mock.calls[0][0]).toBe('admin@org.co');
  });

  it('basta una tienda con el correo encendido para que salga', async () => {
    const { listener, email } = setup([
      { id: 10, email_enabled: false },
      { id: 11, email_enabled: true },
    ]);
    await listener.handleFiscalScopeChanged(EVENT);
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('todas las tiendas con el correo apagado: sin correo, la campana sigue su flujo', async () => {
    const { listener, notifications, email } = setup([
      { id: 10, email_enabled: false },
      { id: 11, email_enabled: false },
    ]);
    await listener.handleFiscalScopeChanged(EVENT);
    expect(email.sendEmail).not.toHaveBeenCalled();
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
  });

  it('organización sin tiendas activas: el correo sale como hoy', async () => {
    const { listener, email, flowPolicy } = setup([]);
    await listener.handleFiscalScopeChanged(EVENT);
    expect(flowPolicy.resolveFlow).not.toHaveBeenCalled();
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });

  // QUI-1451 — el programado se aplica de madrugada: el aviso dice qué queda por hacer.
  it('al aplicarse, la campana y el correo dicen lo que falta', async () => {
    const { listener, notifications, email } = setup([{ id: 10, email_enabled: true }]);
    const pending = ['Asignar una numeración a «Sur».'];
    await listener.handleFiscalScopeChanged({
      ...EVENT,
      pending,
      applied_at: '2027-02-01T05:15:00.000Z',
    });
    expect(notifications.createAndBroadcast.mock.calls[0][3]).toContain(pending[0]);
    expect(email.sendEmail.mock.calls[0][2]).toContain(pending[0]);
    expect(email.sendEmail.mock.calls[0][3]).toContain(pending[0]);
    for (const text of email.sendEmail.mock.calls[0].slice(2, 4)) {
      expect(text).toContain('1 de febrero de 2027, 00:15 (hora de Colombia)');
    }
  });

  // QUI-1451 — el cambio programado se avisa un día antes y si algo lo impide.
  it.each([
    ['reminder' as const, 'Mañana cambia la forma de facturar', 'El 1 de febrero de 2027'],
    ['failed' as const, 'El cambio de facturación no se hizo', 'todo sigue igual'],
  ])('aviso «%s» del cambio programado: campana y correo con lo que falta', async (kind, title, text) => {
    const { listener, notifications, email } = setup([{ id: 10, email_enabled: true }]);
    await listener.handleScheduleNotice({
      kind,
      organization_id: 5,
      scheduled_for: '2027-02-01',
      pending: ['Hay 2 asientos por contabilizar.'],
      afterwards: [],
    });
    const [store_id, type, sent_title, body] = notifications.createAndBroadcast.mock.calls[0];
    expect([store_id, type, sent_title]).toEqual([10, 'fiscal_scope_changed', title]);
    expect(body).toContain(text);
    expect(body).toContain('Hay 2 asientos por contabilizar.');
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('cambio programado con el correo apagado en todas las tiendas: solo campana', async () => {
    const { listener, notifications, email, flowPolicy } = setup([
      { id: 10, email_enabled: false },
      { id: 11, email_enabled: false },
    ]);
    await listener.handleScheduleNotice({
      kind: 'scheduled',
      organization_id: 5,
      scheduled_for: '2027-02-01',
      pending: [],
      afterwards: [],
    });
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(10, 'fiscal_scope_changed');
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
    expect(email.sendEmail).not.toHaveBeenCalled();
  });
});
