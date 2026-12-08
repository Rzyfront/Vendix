jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { PqrEmailService } from './pqr-email.service';

/**
 * QUI-1196 · «PQR resuelta o cerrada» is a customer flow the store can switch
 * off or replace with its template; platform tickets (no store) and the
 * legal acknowledgement and response (locked) are not affected.
 */
function build(opts: { store_id: number | null; sendDefault: boolean | null }) {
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
            email: null,
            whatsapp: null,
          }),
        };
  const service = new PqrEmailService(
    emailService as never,
    globalPrisma as never,
    customerFlows as never,
  );
  return { service, emailService, customerFlows };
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
