import { RewardNoticesService } from './reward-notices.service';

const REWARD = {
  id: 1,
  store_id: 5,
  store_name: 'Tienda <Centro>',
  summary: '15 días más del plan Pro',
  reason: 'Recomendó Vendix',
};

function setup(opts: { on?: boolean; approved?: boolean; phones?: number[]; email?: string | null } = {}) {
  const user = (id: number, role: string) => ({
    id,
    email: `persona${id}@example.com`,
    user_roles: [{ roles: { name: role } }],
  });
  const prisma = {
    stores: {
      findUnique: jest.fn(async () => ({
        organization_id: 1,
        organizations: { email: opts.email === undefined ? 'negocio@example.com' : opts.email },
      })),
    },
    users: { findMany: jest.fn(async () => [user(1, 'admin'), user(2, 'owner')]) },
  };
  const email = { sendEmail: jest.fn(async (..._args: any[]) => ({ success: true })) };
  const sender = { sendNotice: jest.fn(async (..._args: any[]) => ({ status: 'sent' })) };
  const links = {
    receivingLink: jest.fn(async (id: number) =>
      (opts.phones ?? [1, 2]).includes(id) ? { id: id * 10, phone: `57300000000${id}` } : null,
    ),
  };
  const service = new RewardNoticesService(
    prisma as any,
    email as any,
    { isOn: jest.fn(async () => opts.on ?? true) } as any,
    { isSendable: jest.fn(async () => opts.approved ?? true) } as any,
    links as any,
    sender as any,
  );
  return { service, email, sender };
}

describe('RewardNoticesService (QUI-1531)', () => {
  it('avisa a Vendix y a la tienda con la recompensa, el motivo y el agradecimiento', async () => {
    const t = setup();
    expect(await t.service.send(REWARD)).toEqual({
      admin_email_status: 'sent',
      store_email_status: 'sent',
      whatsapp_status: 'sent',
    });
    const [admin, store] = ['admin@vendix.online', 'negocio@example.com'].map(
      (to) => t.email.sendEmail.mock.calls.find((call) => call[0] === to)!,
    );
    for (const mail of [admin, store]) {
      expect(mail[2]).toContain('15 días más del plan Pro');
      expect(mail[2]).toContain('Recomendó Vendix');
      expect(mail[2]).toContain('Tienda &lt;Centro&gt;');
      expect(mail[2]).not.toContain('<Centro>');
    }
    expect(store[2]).toContain('Gracias por ser un buen cliente');
  });

  it('un solo WhatsApp, primero a quien es dueño', async () => {
    const t = setup();
    await t.service.send(REWARD);
    expect(t.sender.sendNotice).toHaveBeenCalledTimes(1);
    expect(t.sender.sendNotice.mock.calls[0][0]).toMatchObject({
      reference: 'reward:1',
      user_id: 2,
      link_id: 20,
      template: 'reward',
      outside_store_limit: true,
      variables: ['Tienda <Centro>', '15 días más del plan Pro', 'Recomendó Vendix'],
    });
  });

  it.each([
    [{ on: false }, 'off'],
    [{ approved: false }, 'template_pending'],
    [{ phones: [] }, 'not_linked'],
  ])('deja escrito por qué no salió el WhatsApp %#', async (opts, status) => {
    const t = setup(opts);
    expect((await t.service.send(REWARD)).whatsapp_status).toBe(status);
    expect(t.sender.sendNotice).not.toHaveBeenCalled();
  });

  it('sin correo del negocio escribe a quien es dueño, y un fallo no frena lo demás', async () => {
    const t = setup({ email: null });
    t.email.sendEmail.mockImplementation(async (to: string) => {
      if (to === 'admin@vendix.online') throw new Error('sin red');
      return { success: true };
    });
    expect(await t.service.send(REWARD)).toEqual({
      admin_email_status: 'failed',
      store_email_status: 'sent',
      whatsapp_status: 'sent',
    });
    expect(t.email.sendEmail.mock.calls.map((call) => call[0])).toContain('persona2@example.com');
  });
});
