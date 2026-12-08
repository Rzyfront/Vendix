// The real EmailService pulls in the provider SDKs; the service gets a double.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));

import { PqrEmailService } from './pqr-email.service';
import type { PqrCreatedEvent } from './pqr.service';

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
  return { service: new PqrEmailService(email as never, prisma as never), email };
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
