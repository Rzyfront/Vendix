import {
  PQR_STORE_RESPONSE_ROLE_NAMES,
  PQR_SUPER_ADMIN_ROLE_NAMES,
  PqrNotificationsListener,
} from './pqr-notifications.listener';

/**
 * F-006 — el listener de PQR matchea los roles canónicos en los 3 sitios.
 *
 * Postgres compara `=` case-sensitive y el canónico (seed +
 * `roles.service.ts`) es `super_admin` en minúsculas: el literal exacto
 * `'SUPER_ADMIN'` no matcheaba a nadie. La rama store de `response_sent`
 * solo matcheaba `'STORE_ADMIN'` mientras `handlePqrCreated` ya avisa a
 * owner/admin/manager.
 */
describe('PqrNotificationsListener — F-006 roles canónicos', () => {
  const makePrisma = () => ({
    users: { findMany: jest.fn().mockResolvedValue([]) },
    support_tickets: { findUnique: jest.fn() },
    notifications: { createMany: jest.fn().mockResolvedValue({}) },
  });
  const makePlatform = () => ({
    notifyPlatform: jest.fn().mockResolvedValue(1),
  });
  // Flujos de la tienda sin configuración: la campana sale como hoy.
  const makeFlowPolicy = (in_app = true, hub_email = false) => ({
    resolveEmission: jest.fn().mockImplementation((_store: number, flow_key: string) =>
      Promise.resolve({ flow_key, in_app, hub_email }),
    ),
  });
  const makeDispatcher = (copies: number[] = []) => ({
    queueBroadcastEmail: jest.fn().mockResolvedValue(1),
    copyRecipients: jest.fn().mockResolvedValue(copies),
  });

  it('los 3 sitios comparten las constantes (misma forma que handlePqrCreated)', () => {
    expect(PQR_SUPER_ADMIN_ROLE_NAMES).toEqual(['super_admin', 'SUPER_ADMIN']);
    expect(PQR_STORE_RESPONSE_ROLE_NAMES).toEqual(
      expect.arrayContaining(['owner', 'admin', 'manager']),
    );
    expect(PQR_STORE_RESPONSE_ROLE_NAMES).toEqual(
      expect.arrayContaining(['STORE_ADMIN', 'store_admin']),
    );
  });

  it('response_sent con tienda avisa a owner/admin/manager (no solo STORE_ADMIN)', async () => {
    const prisma: any = makePrisma();
    prisma.support_tickets.findUnique.mockResolvedValue({
      id: 7,
      ticket_number: 'PQR-7',
      title: 'Consulta',
      store_id: 10,
      organization_id: 1,
    });
    prisma.users.findMany.mockResolvedValue([{ id: 11 }, { id: 12 }]);
    const platform = makePlatform();
    const listener = new PqrNotificationsListener(
      prisma,
      platform as any,
      makeFlowPolicy() as any,
      makeDispatcher() as any,
    );

    await listener.handlePqrResponseSent({ ticket_id: 7 } as any);

    const where = prisma.users.findMany.mock.calls[0][0].where;
    expect(where.user_roles.some.roles.name).toEqual({
      in: PQR_STORE_RESPONSE_ROLE_NAMES,
    });
    expect(where.user_roles.some.roles.name.in).toEqual(
      expect.arrayContaining(['owner', 'admin', 'manager']),
    );
    // Los dos admins reciben su fila con target propio.
    const rows = prisma.notifications.createMany.mock.calls[0][0].data;
    expect(rows.map((r: any) => r.data.target_user_id)).toEqual([11, 12]);
  });

  it('response_sent sin tienda va al feed de plataforma (QUI-658), no a una fila suelta', async () => {
    const prisma: any = makePrisma();
    prisma.support_tickets.findUnique.mockResolvedValue({
      id: 9,
      ticket_number: 'PQR-9',
      title: 'Anónima',
      store_id: null,
      organization_id: null,
    });
    const platform = makePlatform();
    const listener = new PqrNotificationsListener(
      prisma,
      platform as any,
      makeFlowPolicy() as any,
      makeDispatcher() as any,
    );

    await listener.handlePqrResponseSent({ ticket_id: 9 } as any);

    expect(platform.notifyPlatform).toHaveBeenCalledTimes(1);
    const input = platform.notifyPlatform.mock.calls[0][0];
    expect(input.type).toBe('pqr_update');
    expect(input.title).toBe('PQRS PQR-9 respondió (sin tienda)');
    expect(input.body).toBe('Anónima');
    expect(input.data).toEqual({
      kind: 'pqr.response_sent',
      ticket_id: 9,
      ticket_number: 'PQR-9',
      route: '/super-admin/support/pqrs/9',
    });
    // El emisor no elige scope, tienda ni destinatario: lo fija el servicio.
    expect(input).not.toHaveProperty('scope');
    expect(input).not.toHaveProperty('store_id');
    expect(input.data).not.toHaveProperty('target_user_id');
    expect(prisma.notifications.createMany).not.toHaveBeenCalled();
  });

  it('pqr.created sin tienda va al feed de plataforma con el mismo contenido', async () => {
    const prisma: any = makePrisma();
    const platform = makePlatform();
    const listener = new PqrNotificationsListener(
      prisma,
      platform as any,
      makeFlowPolicy() as any,
      makeDispatcher() as any,
    );

    await listener.handlePqrCreated({
      ticket: {
        id: 3,
        ticket_number: 'PQR-3',
        title: 'Cobro duplicado',
        store_id: null,
        organization_id: 5,
      },
      contact: { pqr_type: 'COMPLAINT', name: 'Ana', email: 'ana@x.co' },
    } as any);

    expect(platform.notifyPlatform).toHaveBeenCalledWith({
      type: 'pqr_new',
      title: 'Nueva Queja: PQR-3',
      body: 'Cobro duplicado — pendiente de respuesta del equipo de soporte.',
      data: {
        kind: 'pqr.created',
        ticket_id: 3,
        ticket_number: 'PQR-3',
        organization_id: 5,
        store_id: null,
        pqr_type: 'COMPLAINT',
        route: '/super-admin/support/pqrs/3',
      },
    });
    expect(prisma.notifications.createMany).not.toHaveBeenCalled();
  });

  it('pqr.created con tienda sigue escribiendo filas de tienda (sin pasar por plataforma)', async () => {
    const prisma: any = makePrisma();
    prisma.users.findMany.mockResolvedValue([{ id: 21 }]);
    const platform = makePlatform();
    const listener = new PqrNotificationsListener(
      prisma,
      platform as any,
      makeFlowPolicy() as any,
      makeDispatcher() as any,
    );

    await listener.handlePqrCreated({
      ticket: {
        id: 4,
        ticket_number: 'PQR-4',
        title: 'Consulta',
        store_id: 10,
        organization_id: 1,
      },
      contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
    } as any);

    expect(platform.notifyPlatform).not.toHaveBeenCalled();
    const rows = prisma.notifications.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(1);
    expect(rows[0].store_id).toBe(10);
    expect(rows[0]).not.toHaveProperty('scope');
    expect(rows[0].data.target_user_id).toBe(21);
  });

  describe('QUI-1196: flujos pqr_new / pqr_update de la tienda', () => {
    const storeTicket = { id: 4, ticket_number: 'PQR-4', title: 'Consulta', store_id: 10, organization_id: 1 };

    it('pqr_new con la campana apagada: ni busca administradores ni crea filas', async () => {
      const prisma: any = makePrisma();
      const flowPolicy = makeFlowPolicy(false);
      const listener = new PqrNotificationsListener(prisma, makePlatform() as any, flowPolicy as any, makeDispatcher() as any);
      await listener.handlePqrCreated({
        ticket: storeTicket,
        contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
      } as any);
      expect(flowPolicy.resolveEmission).toHaveBeenCalledWith(10, 'pqr_new');
      expect(prisma.users.findMany).not.toHaveBeenCalled();
      expect(prisma.notifications.createMany).not.toHaveBeenCalled();
    });

    it('pqr_update con la campana apagada: sin filas', async () => {
      const prisma: any = makePrisma();
      prisma.support_tickets.findUnique.mockResolvedValue(storeTicket);
      prisma.users.findMany.mockResolvedValue([{ id: 11 }]);
      const flowPolicy = makeFlowPolicy(false);
      const listener = new PqrNotificationsListener(prisma, makePlatform() as any, flowPolicy as any, makeDispatcher() as any);
      await listener.handlePqrResponseSent({ ticket_id: 4 } as any);
      expect(flowPolicy.resolveEmission).toHaveBeenCalledWith(10, 'pqr_update');
      expect(prisma.notifications.createMany).not.toHaveBeenCalled();
    });

    it('sin configuración no manda correo (como hoy)', async () => {
      const prisma: any = makePrisma();
      prisma.users.findMany.mockResolvedValue([{ id: 21 }]);
      const dispatcher = makeDispatcher();
      const listener = new PqrNotificationsListener(
        prisma,
        makePlatform() as any,
        makeFlowPolicy() as any,
        dispatcher as any,
      );
      await listener.handlePqrCreated({
        ticket: storeTicket,
        contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
      } as any);
      expect(prisma.notifications.createMany).toHaveBeenCalledTimes(1);
      expect(dispatcher.queueBroadcastEmail).not.toHaveBeenCalled();
    });

    // The email of «Nueva PQR» is the one PqrEmailService sends to
    // the store address; the hub never queues a second one.
    it('pqr_new con el correo encendido: solo la campana, el hub no encola otro correo', async () => {
      const prisma: any = makePrisma();
      prisma.users.findMany.mockResolvedValue([{ id: 21 }, { id: 22 }]);
      const dispatcher = makeDispatcher();
      const listener = new PqrNotificationsListener(
        prisma,
        makePlatform() as any,
        makeFlowPolicy(true, true) as any,
        dispatcher as any,
      );
      await listener.handlePqrCreated({
        ticket: storeTicket,
        contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
      } as any);
      expect(prisma.notifications.createMany).toHaveBeenCalledTimes(1);
      expect(dispatcher.queueBroadcastEmail).not.toHaveBeenCalled();
    });

    it('pqr_update con la campana apagada y el correo encendido: sin filas, sale el correo', async () => {
      const prisma: any = makePrisma();
      prisma.support_tickets.findUnique.mockResolvedValue(storeTicket);
      prisma.users.findMany.mockResolvedValue([{ id: 11 }]);
      const dispatcher = makeDispatcher();
      const listener = new PqrNotificationsListener(
        prisma,
        makePlatform() as any,
        makeFlowPolicy(false, true) as any,
        dispatcher as any,
      );
      await listener.handlePqrResponseSent({ ticket_id: 4 } as any);
      expect(prisma.notifications.createMany).not.toHaveBeenCalled();
      expect(dispatcher.queueBroadcastEmail).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'pqr_update', flow_key: 'pqr_update', user_ids: [11] }),
      );
    });

    // The store may add roles or people who also get the notice (S8.4).
    it('pqr_new con copias guardadas: la campana llega también a las copias, una vez cada una', async () => {
      const prisma: any = makePrisma();
      prisma.users.findMany.mockResolvedValue([{ id: 21 }, { id: 22 }]);
      const dispatcher = makeDispatcher([22, 30]);
      const flowPolicy = makeFlowPolicy();
      const listener = new PqrNotificationsListener(prisma, makePlatform() as any, flowPolicy as any, dispatcher as any);
      await listener.handlePqrCreated({
        ticket: storeTicket,
        contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
      } as any);
      expect(dispatcher.copyRecipients).toHaveBeenCalledWith(10, expect.objectContaining({ flow_key: 'pqr_new' }), 'pqr_new');
      const rows = prisma.notifications.createMany.mock.calls[0][0].data;
      expect(rows.map((r: any) => r.data.target_user_id)).toEqual([21, 22, 30]);
    });

    it('pqr_update con copias guardadas: campana y correo también a las copias', async () => {
      const prisma: any = makePrisma();
      prisma.support_tickets.findUnique.mockResolvedValue(storeTicket);
      prisma.users.findMany.mockResolvedValue([{ id: 11 }]);
      const dispatcher = makeDispatcher([30]);
      const listener = new PqrNotificationsListener(
        prisma,
        makePlatform() as any,
        makeFlowPolicy(true, true) as any,
        dispatcher as any,
      );
      await listener.handlePqrResponseSent({ ticket_id: 4 } as any);
      const rows = prisma.notifications.createMany.mock.calls[0][0].data;
      expect(rows.map((r: any) => r.data.target_user_id)).toEqual([11, 30]);
      expect(dispatcher.queueBroadcastEmail).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'pqr_update', user_ids: [11, 30] }),
      );
    });

    it('la PQR sin tienda (feed de plataforma) no consulta flujos de tienda', async () => {
      const prisma: any = makePrisma();
      prisma.users.findMany.mockResolvedValue([{ id: 1 }]);
      const flowPolicy = makeFlowPolicy(false);
      const platform = makePlatform();
      const listener = new PqrNotificationsListener(prisma, platform as any, flowPolicy as any, makeDispatcher() as any);
      await listener.handlePqrCreated({
        ticket: { ...storeTicket, store_id: null },
        contact: { pqr_type: 'PETITION', name: 'Leo', email: 'leo@x.co' },
      } as any);
      expect(flowPolicy.resolveEmission).not.toHaveBeenCalled();
      expect(platform.notifyPlatform).toHaveBeenCalled();
    });
  });

  describe('QUI-1271: PQRS creadas desde panel de tienda vs clientes de storefront', () => {
    it('pqr.created con store_id y source_channel=store_panel avisa al superadmin y no depende del flujo de tienda', async () => {
      const prisma: any = makePrisma();
      const flowPolicy = makeFlowPolicy(false);
      const platform = makePlatform();
      const listener = new PqrNotificationsListener(
        prisma,
        platform as any,
        flowPolicy as any,
        makeDispatcher() as any,
      );

      await listener.handlePqrCreated({
        ticket: {
          id: 42,
          ticket_number: 'PQRS-2-00001',
          title: 'Incidencia en facturación',
          store_id: 10,
          organization_id: 2,
          source_channel: 'store_panel',
        },
        contact: { pqr_type: 'CLAIM', name: 'Admin Tienda', email: 'admin@tienda.co' },
      } as any);

      expect(flowPolicy.resolveEmission).not.toHaveBeenCalled();
      expect(prisma.notifications.createMany).not.toHaveBeenCalled();
      expect(platform.notifyPlatform).toHaveBeenCalledWith({
        type: 'pqr_new',
        title: 'Nueva Reclamo: PQRS-2-00001',
        body: 'Incidencia en facturación — pendiente de respuesta del equipo de soporte.',
        data: {
          kind: 'pqr.created',
          ticket_id: 42,
          ticket_number: 'PQRS-2-00001',
          organization_id: 2,
          store_id: 10,
          pqr_type: 'CLAIM',
          route: '/super-admin/support/pqrs/42',
        },
      });
    });

    it('pqr.created con store_id y source_channel=storefront (cliente final) solo avisa a la tienda y nunca al superadmin', async () => {
      const prisma: any = makePrisma();
      prisma.users.findMany.mockResolvedValue([{ id: 21 }]);
      const flowPolicy = makeFlowPolicy(true);
      const platform = makePlatform();
      const listener = new PqrNotificationsListener(
        prisma,
        platform as any,
        flowPolicy as any,
        makeDispatcher() as any,
      );

      await listener.handlePqrCreated({
        ticket: {
          id: 43,
          ticket_number: 'PQRS-2-00002',
          title: 'Pedido retrasado',
          store_id: 10,
          organization_id: 2,
          source_channel: 'storefront',
        },
        contact: { pqr_type: 'COMPLAINT', name: 'Cliente Final', email: 'cliente@example.com' },
      } as any);

      expect(platform.notifyPlatform).not.toHaveBeenCalled();
      expect(flowPolicy.resolveEmission).toHaveBeenCalledWith(10, 'pqr_new');
      expect(prisma.notifications.createMany).toHaveBeenCalledTimes(1);
    });

    describe('respuesta en una PQRS del panel de tienda: avisa al lado contrario', () => {
      const run = async (actor: 'store' | 'platform', source_channel = 'store_panel') => {
        const prisma: any = makePrisma();
        prisma.support_tickets.findUnique.mockResolvedValue({
          id: 42,
          ticket_number: 'PQRS-2-00001',
          title: 'Incidencia en facturación',
          store_id: 10,
          organization_id: 2,
          source_channel,
        });
        prisma.users.findMany.mockResolvedValue([{ id: 21 }]);
        const platform = makePlatform();
        const listener = new PqrNotificationsListener(
          prisma,
          platform as any,
          makeFlowPolicy() as any,
          makeDispatcher() as any,
        );
        await listener.handlePqrResponseSent({ ticket_id: 42, actor } as any);
        return { prisma, platform };
      };

      it('escribe la tienda: campana del superadmin, no la de la tienda', async () => {
        const { prisma, platform } = await run('store');
        expect(platform.notifyPlatform).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'pqr_update',
            title: 'Nueva réplica en PQRS PQRS-2-00001',
            data: expect.objectContaining({ route: '/super-admin/support/pqrs/42' }),
          }),
        );
        expect(prisma.notifications.createMany).not.toHaveBeenCalled();
      });

      it('escribe Vendix: campana de la tienda, no la del superadmin', async () => {
        const { prisma, platform } = await run('platform');
        expect(prisma.notifications.createMany).toHaveBeenCalledTimes(1);
        expect(platform.notifyPlatform).not.toHaveBeenCalled();
      });

      it('la de un cliente final nunca llega al superadmin', async () => {
        const { platform } = await run('store', 'storefront');
        expect(platform.notifyPlatform).not.toHaveBeenCalled();
      });
    });
  });
});
