import { mapMetaErrorCode } from '../../../../messaging/providers/meta-cloud.provider';
import { applyNoticeWhatsappStatus } from './notice-delivery-status';

const AT = new Date('2026-12-24T18:00:00Z');

function setup(attempts = 1, resent = 0) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    notice_recipient_deliveries: {
      findFirst: jest.fn().mockResolvedValue({ id: 7, attempts, recipient_id: 1, flow_key: 'demo', source_id: 9 }),
      count: jest.fn().mockResolvedValue(resent),
      updateMany,
    },
  };
  const fail = (code: number) =>
    applyNoticeWhatsappStatus(prisma as never, 5, 'w1', 'failed', AT, mapMetaErrorCode(code).retryable);
  return { prisma, updateMany, fail };
}

describe('applyNoticeWhatsappStatus (QUI-1379)', () => {
  it('un fallo pasajero de Meta vuelve a la cola, y solo si no había llegado', async () => {
    const { fail, updateMany } = setup(2);
    expect(await fail(131016)).toBe(true);
    const [{ where, data }] = updateMany.mock.calls[0];
    expect(where).toEqual({ id: 7, status: 'sent', delivered_at: null });
    expect(data.status).toBe('pending');
    expect(data.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  it.each([
    ['es definitivo', setup(1), 131026],
    ['ya gastó sus intentos', setup(5), 131016],
    ['alguien ya lo reenvió', setup(1, 1), 131016],
  ])('no se reintenta si %s', async (_case, { fail, updateMany }, code) => {
    await fail(code);
    expect(updateMany.mock.calls[0][0]).toMatchObject({ where: { status: 'sent' }, data: { status: 'failed' } });
  });

  it('si al final llegó, queda entregado aunque estuviera por reintentar', async () => {
    const { prisma, updateMany } = setup();
    await applyNoticeWhatsappStatus(prisma as never, 5, 'w1', 'delivered', AT);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 7, delivered_at: null },
      data: { status: 'sent', delivered_at: AT, error: null },
    });
  });
});
