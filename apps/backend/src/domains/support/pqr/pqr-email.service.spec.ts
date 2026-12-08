jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { PqrEmailService } from './pqr-email.service';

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
    });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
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

// QUI-1196 r2 H4: the email to the store address is the email of «Nueva PQR».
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
