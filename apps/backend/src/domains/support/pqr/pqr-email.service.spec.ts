jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { PqrEmailService } from './pqr-email.service';
import type { PqrCreatedEvent } from './pqr.service';

/**
 * QUI-1196 · «PQR resuelta o cerrada» is a customer flow the store can switch
 * off or replace with its template; platform tickets (no store) are not
 * affected. The legal acknowledgement and response (locked) always go out:
 * as the store template when it carries the PQR data (§4.5, D39), otherwise
 * as the default email.
 */
function build(opts: {
  store_id: number | null;
  sendDefault: boolean | null;
  templateSent?: boolean;
  pqrNewEmail?: boolean;
}) {
  const emailService = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
  const globalPrisma = {
    support_tickets: {
      findFirst: jest.fn().mockResolvedValue({ store_id: opts.store_id, organization_id: 2 }),
    },
    stores: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sol', organization_id: 2 }),
    },
    users: { findFirst: jest.fn().mockResolvedValue({ email: 'admin@sol.co' }) },
  };
  const customerFlows =
    opts.sendDefault === null
      ? undefined
      : {
          send: jest.fn().mockResolvedValue({
            send_default_email: opts.sendDefault,
            email:
              opts.templateSent === undefined
                ? null
                : { sent: opts.templateSent, channel: 'email' },
            whatsapp: null,
          }),
        };
  const flowPolicy = {
    resolveFlow: jest.fn().mockResolvedValue({ email_enabled: opts.pqrNewEmail ?? true }),
  };
  const service = new PqrEmailService(
    emailService as never,
    globalPrisma as never,
    customerFlows as never,
    flowPolicy as never,
  );
  return { service, emailService, customerFlows, flowPolicy };
}

const resolved = {
  ticket_id: 1,
  ticket_number: 'PQR-1',
  description: '**Nombre:** Ana Ruiz\n**Email:** ana@shop.co',
  old_status: 'OPEN',
  new_status: 'RESOLVED',
  resolution_summary: 'Listo',
};

describe('PqrEmailService — PQR resuelta o cerrada (QUI-1196)', () => {
  it('ticket de una tienda: pregunta a su flujo y sale el correo de siempre si está encendido', async () => {
    const { service, emailService, customerFlows } = build({ store_id: 7, sendDefault: true });
    await service.handlePqrStatusChanged(resolved as never);
    expect(customerFlows!.send).toHaveBeenCalledWith({
      storeId: 7,
      flow_key: 'pqr_status',
      recipient: { email: 'ana@shop.co', name: 'Ana Ruiz' },
      // The template gets the ticket, its new status and the summary.
      context: { extra: { pqr: { ticket_number: 'PQR-1', status: 'resuelta', resolution_summary: 'Listo' } } },
      outbound_log: { origin: 'notification', origin_key: 'pqr_status' },
    });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('una PQR cerrada sin resumen le pasa a la plantilla el estado «cerrada» y un resumen vacío', async () => {
    const { service, customerFlows } = build({ store_id: 7, sendDefault: false });
    await service.handlePqrStatusChanged({ ...resolved, new_status: 'CLOSED', resolution_summary: undefined } as never);
    expect(customerFlows!.send).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { extra: { pqr: { ticket_number: 'PQR-1', status: 'cerrada', resolution_summary: '' } } },
      }),
    );
  });

  it('flujo apagado (o plantilla enviada): sin el correo de siempre', async () => {
    const { service, emailService } = build({ store_id: 7, sendDefault: false });
    await service.handlePqrStatusChanged(resolved as never);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('ticket de plataforma (sin tienda): no hay flujo y el correo sale como hoy', async () => {
    const { service, emailService, customerFlows } = build({ store_id: null, sendDefault: false });
    await service.handlePqrStatusChanged(resolved as never);
    expect(customerFlows!.send).not.toHaveBeenCalled();
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });
});

const created = {
  ticket: {
    id: 1,
    ticket_number: 'PQR-1',
    title: 'Pedido incompleto',
    description: '',
    category: 'PQR',
    organization_id: 2,
    store_id: 7 as number | null,
  },
  contact: { name: 'Ana Ruiz', email: 'ana@shop.co', pqr_type: 'CLAIM' as const },
  ip: '127.0.0.1',
};

const response = {
  ticket_id: 1,
  ticket_number: 'PQR-1',
  description: '',
  comment_content: 'Ya hicimos el reembolso.',
  author_name: 'Soporte',
  requester_email: 'ana@shop.co',
  requester_name: 'Ana Ruiz',
};

const toRequester = (emailService: { sendEmail: jest.Mock }) =>
  emailService.sendEmail.mock.calls.filter(([to]) => to === 'ana@shop.co');

describe('PqrEmailService — acuse y respuesta con plantilla de la tienda (QUI-1196 §4.5)', () => {
  it('acuse: la plantilla de la tienda con el radicado reemplaza el correo; el aviso al admin sigue', async () => {
    const { service, emailService, customerFlows } = build({
      store_id: 7,
      sendDefault: false,
      templateSent: true,
    });
    await service.handlePqrCreated(created as never);
    expect(customerFlows!.send).toHaveBeenCalledWith({
      storeId: 7,
      flow_key: 'pqr_received',
      recipient: { email: 'ana@shop.co', name: 'Ana Ruiz' },
      context: { extra: { pqr: { ticket_number: 'PQR-1' } } },
      // QUI-1198: the template email is recorded in the store inbox like the default one.
      outbound_log: {
        origin: 'notification',
        origin_key: 'pqr_received',
        business_ref: { type: 'pqr', id: 1 },
      },
    });
    expect(toRequester(emailService)).toHaveLength(0);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('acuse: sin plantilla (o sin el radicado) sale el correo de siempre', async () => {
    const { service, emailService } = build({ store_id: 7, sendDefault: true, templateSent: false });
    await service.handlePqrCreated(created as never);
    expect(toRequester(emailService)).toHaveLength(1);
    expect(toRequester(emailService)[0][1]).toBe('Recibimos tu PQRS #PQR-1 — Tienda Sol');
  });

  it('acuse de un ticket de plataforma: no consulta flujos', async () => {
    const { service, emailService, customerFlows } = build({ store_id: null, sendDefault: false });
    await service.handlePqrCreated({ ...created, ticket: { ...created.ticket, store_id: null } } as never);
    expect(customerFlows!.send).not.toHaveBeenCalled();
    expect(toRequester(emailService)).toHaveLength(1);
  });

  it('respuesta: la plantilla recibe el radicado y el texto de la respuesta', async () => {
    const { service, emailService, customerFlows } = build({
      store_id: 7,
      sendDefault: false,
      templateSent: true,
    });
    await service.handlePqrResponseSent(response as never);
    expect(customerFlows!.send).toHaveBeenCalledWith({
      storeId: 7,
      flow_key: 'pqr_response',
      recipient: { email: 'ana@shop.co', name: 'Ana Ruiz' },
      context: {
        extra: { pqr: { ticket_number: 'PQR-1', response: 'Ya hicimos el reembolso.' } },
      },
      outbound_log: { origin: 'notification', origin_key: 'pqr_response' },
    });
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('respuesta: si la plantilla no salió, sale el correo de siempre con la respuesta', async () => {
    const { service, emailService } = build({ store_id: 7, sendDefault: true, templateSent: false });
    await service.handlePqrResponseSent(response as never);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail.mock.calls[0][2]).toContain('Ya hicimos el reembolso.');
  });
});

// QUI-1196: the email to the store address is the email of «Nueva PQR».
describe('PqrEmailService — «Nueva PQR» al correo de la tienda', () => {
  const toStore = (emailService: { sendEmail: jest.Mock }) =>
    emailService.sendEmail.mock.calls.filter(([to]) => to !== 'ana@shop.co');

  it('con el flujo (y su correo) encendido sale como hoy', async () => {
    const { service, emailService, flowPolicy } = build({ store_id: 7, sendDefault: true });
    await service.handlePqrCreated(created as never);
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(7, 'pqr_new');
    expect(toStore(emailService)).toHaveLength(1);
  });

  it('con «Nueva PQR» apagado o sin correo no sale; el acuse al cliente sigue', async () => {
    const { service, emailService } = build({ store_id: 7, sendDefault: true, pqrNewEmail: false });
    await service.handlePqrCreated(created as never);
    expect(toStore(emailService)).toHaveLength(0);
    expect(toRequester(emailService)).toHaveLength(1);
  });

  it('ticket de plataforma: no consulta el flujo y el correo sale', async () => {
    const { service, emailService, flowPolicy } = build({ store_id: null, sendDefault: false, pqrNewEmail: false });
    await service.handlePqrCreated({ ...created, ticket: { ...created.ticket, store_id: null } } as never);
    expect(flowPolicy.resolveFlow).not.toHaveBeenCalled();
    expect(toStore(emailService)).toHaveLength(1);
  });
});

// QUI-1198: inbox record of the default PQR emails.
describe('PqrEmailService — bandeja (QUI-1198)', () => {
  function build(ticketStoreId: number | null) {
    const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    const prisma = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Uno', organization_id: 3 }),
      },
      users: { findFirst: jest.fn().mockResolvedValue({ email: 'dueno@tienda.co' }) },
      organizations: { findUnique: jest.fn().mockResolvedValue({ email: 'org@tienda.co' }) },
      support_tickets: {
        findFirst: jest.fn().mockResolvedValue({
          id: 31,
          store_id: ticketStoreId,
          organization_id: 3,
          requester_email: 'ana@correo.co',
          requester_first_name: 'Ana',
          requester_last_name: null,
        }),
      },
    };
    // QUI-1196: no store template, every flow on: the default emails go out.
    const customerFlows = {
      send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }),
    };
    const flowPolicy = { resolveFlow: jest.fn().mockResolvedValue({ enabled: true, email_enabled: true }) };
    return {
      service: new PqrEmailService(
        email as never,
        prisma as never,
        customerFlows as never,
        flowPolicy as never,
      ),
      email,
    };
  }

  const created = (storeId: number | null): PqrCreatedEvent => ({
    ticket: {
      id: 31,
      ticket_number: 'PQR-31',
      title: 'Cobro doble',
      description: 'Me cobraron dos veces',
      category: 'billing',
      organization_id: 3,
      store_id: storeId,
    },
    contact: { name: 'Ana', email: 'ana@correo.co', pqr_type: 'CLAIM' },
    ip: '1.1.1.1',
  });

  /** The email sent to the requester (the admin notice goes elsewhere). */
  const requesterCall = (email: { sendEmail: jest.Mock }) =>
    email.sendEmail.mock.calls.find(([to]) => to === 'ana@correo.co');

  describe('PqrEmailService inbox record (QUI-1198)', () => {
    it('records the acknowledgement of a store PQR in that store inbox', async () => {
      const { service, email } = build(7);
      await service.handlePqrCreated(created(7));
      expect(requesterCall(email)?.[5]).toEqual({
        outbound_log: {
          store_id: 7,
          origin: 'notification',
          origin_key: 'pqr_received',
          business_ref: { type: 'pqr', id: 31 },
        },
      });
    });

    it('never records the admin notice', async () => {
      const { service, email } = build(7);
      await service.handlePqrCreated(created(7));
      const admin = email.sendEmail.mock.calls.find(([to]) => to !== 'ana@correo.co');
      expect(admin).toBeDefined();
      expect(admin?.[5]).toBeUndefined();
    });

    it('a PQR without a store is a Vendix lead: marked internal, never recorded', async () => {
      const { service, email } = build(null);
      await service.handlePqrCreated(created(null));
      expect(requesterCall(email)?.[5]).toEqual({ outbound_log: null });
    });

    it('records the response and the final status with their keys', async () => {
      const { service, email } = build(7);
      await service.handlePqrResponseSent({
        ticket_id: 31,
        ticket_number: 'PQR-31',
        description: '',
        comment_content: 'Ya lo revisamos',
        author_name: 'Equipo',
        requester_email: 'ana@correo.co',
        requester_name: 'Ana',
      });
      await service.handlePqrStatusChanged({
        ticket_id: 31,
        ticket_number: 'PQR-31',
        description: '',
        old_status: 'OPEN' as never,
        new_status: 'RESOLVED' as never,
      });
      const keys = email.sendEmail.mock.calls.map((call) => call[5]?.outbound_log?.origin_key);
      expect(keys).toEqual(['pqr_response', 'pqr_status']);
      expect(email.sendEmail.mock.calls[1][5].outbound_log).toMatchObject({
        store_id: 7,
        business_ref: { type: 'pqr', id: 31 },
      });
    });

    it('r7 H4: a response written by a person is a direct message with its author, never «Automático»', async () => {
      const { service, email } = build(7);
      await service.handlePqrResponseSent({
        ticket_id: 31,
        ticket_number: 'PQR-31',
        description: '',
        comment_content: 'Ya lo revisamos',
        author_name: 'Laura Asesora',
        author_user_id: 15,
        requester_email: 'ana@correo.co',
        requester_name: 'Ana',
      });
      expect(email.sendEmail.mock.calls[0][5]).toEqual({
        outbound_log: {
          store_id: 7,
          origin: 'direct',
          origin_key: 'pqr_response',
          sent_by_user_id: 15,
          business_ref: { type: 'pqr', id: 31 },
        },
      });
    });

    it('r7 H4: the response of a PQR without a store is still never recorded', async () => {
      const { service, email } = build(null);
      await service.handlePqrResponseSent({
        ticket_id: 31,
        ticket_number: 'PQR-31',
        description: '',
        comment_content: 'Ya lo revisamos',
        author_name: 'Equipo Vendix',
        author_user_id: 1,
        requester_email: 'ana@correo.co',
        requester_name: 'Ana',
      });
      expect(email.sendEmail.mock.calls[0][5]).toEqual({ outbound_log: null });
    });
  });
});

// QUI-1271: the store's team wrote to Vendix from its panel, so Vendix answers.
describe('PqrEmailService — solicitud del panel de tienda dirigida a Vendix (QUI-1271)', () => {
  const VENDIX = 'admin@vendix.online';
  const REQUESTER = 'equipo@tienda.co';
  const VENDIX_SENDER = { name: 'Equipo Vendix', email: VENDIX };

  function build(source_channel = 'store_panel') {
    const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    const prisma = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Uno', organization_id: 3 }),
      },
      users: { findFirst: jest.fn().mockResolvedValue({ email: 'dueno@tienda.co' }) },
      support_tickets: {
        findFirst: jest.fn().mockResolvedValue({
          id: 31,
          title: 'Cobro doble',
          store_id: 7,
          organization_id: 3,
          source_channel,
          requester_email: REQUESTER,
          requester_first_name: 'Ana',
          requester_last_name: null,
        }),
      },
    };
    const customerFlows = {
      send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }),
    };
    // The store switched its «Nueva PQR» email off: Vendix still gets it.
    const flowPolicy = { resolveFlow: jest.fn().mockResolvedValue({ email_enabled: false }) };
    const service = new PqrEmailService(
      email as never,
      prisma as never,
      customerFlows as never,
      flowPolicy as never,
    );
    return { service, email, customerFlows, flowPolicy };
  }

  const response = (actor: 'store' | 'platform', comment_content = 'Ya lo revisamos') => ({
    ticket_id: 31,
    ticket_number: 'PQR-31',
    description: '',
    comment_content,
    author_name: 'Laura Ruiz',
    actor,
    requester_email: REQUESTER,
    requester_name: 'Ana',
  });

  it('aviso inicial al buzón de Vendix y acuse firmado por Vendix', async () => {
    const { service, email, customerFlows, flowPolicy } = build();
    await service.handlePqrCreated({
      ticket: {
        id: 31,
        ticket_number: 'PQR-31',
        title: 'Cobro doble',
        description: 'Me cobraron dos veces',
        category: 'CLAIM',
        organization_id: 3,
        store_id: 7,
        source_channel: 'store_panel',
      },
      contact: { name: 'Ana', email: REQUESTER, pqr_type: 'CLAIM' },
      ip: '1.1.1.1',
    });
    const [notice, ack] = email.sendEmail.mock.calls;
    expect(notice[0]).toBe(VENDIX);
    expect(notice[1]).toContain('Tienda Uno');
    expect(ack[0]).toBe(REQUESTER);
    expect(ack[3]).toContain('— Equipo Vendix');
    expect(ack[3]).not.toContain('Tienda Uno');
    expect(ack[4]).toEqual(VENDIX_SENDER);
    expect(ack[5]).toEqual({ outbound_log: null });
    expect(customerFlows.send).not.toHaveBeenCalled();
    expect(flowPolicy.resolveFlow).not.toHaveBeenCalled();
  });

  it('respuesta y cierre de Vendix: firma y Reply-To de Vendix, sin plantilla de la tienda', async () => {
    const { service, email, customerFlows } = build();
    await service.handlePqrResponseSent(response('platform'));
    await service.handlePqrStatusChanged({
      ticket_id: 31,
      ticket_number: 'PQR-31',
      description: '',
      old_status: 'OPEN' as never,
      new_status: 'CLOSED' as never,
    });
    expect(email.sendEmail).toHaveBeenCalledTimes(2);
    for (const [to, , , text, sender, log] of email.sendEmail.mock.calls) {
      expect(to).toBe(REQUESTER);
      expect(text).toContain('— Equipo Vendix');
      expect(sender).toEqual(VENDIX_SENDER);
      expect(log).toEqual({ outbound_log: null });
    }
    expect(customerFlows.send).not.toHaveBeenCalled();
  });

  it.each([
    ['store_panel', 'platform'],
    ['store_panel', 'store'],
    ['storefront', 'store'],
  ] as const)('cierre sin resumen (%s, %s): no sale un correo de respuesta vacío', async (channel, actor) => {
    const { service, email, customerFlows } = build(channel);
    await service.handlePqrResponseSent(response(actor, '  '));
    expect(email.sendEmail).not.toHaveBeenCalled();
    expect(customerFlows.send).not.toHaveBeenCalled();
  });

  it('réplica de la tienda: va a Vendix y no vuelve al solicitante', async () => {
    const { service, email } = build();
    await service.handlePqrResponseSent(response('store', 'Adjunto más datos'));
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    const [to, , , text, sender] = email.sendEmail.mock.calls[0];
    expect(to).toBe(VENDIX);
    expect(text).toContain('Adjunto más datos');
    expect(sender.email).toBe(REQUESTER);
  });

  it('la de un cliente final la sigue firmando la tienda', async () => {
    const { service, email } = build('storefront');
    await service.handlePqrResponseSent(response('store'));
    const [to, , , text, sender] = email.sendEmail.mock.calls[0];
    expect(to).toBe(REQUESTER);
    expect(text).toContain('— Equipo de Tienda Uno');
    expect(sender).toEqual({ name: 'Tienda Uno', email: 'dueno@tienda.co' });
  });
});
