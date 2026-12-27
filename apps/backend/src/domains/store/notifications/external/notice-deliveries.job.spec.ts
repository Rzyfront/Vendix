import { NoticeDeliveriesJob } from './notice-deliveries.job';

const row = (id: number, attempts = 1) => ({ id, attempts, store_id: 5, flow_key: 'demo', source_id: 9 });

function setup(rows: unknown[], deliver: jest.Mock) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]),
    notice_recipient_deliveries: { updateMany },
  };
  const job = new NoticeDeliveriesJob(prisma as never, { deliver } as never);
  const written = (id: number) => updateMany.mock.calls.find(([arg]) => arg.where.id === id)?.[0].data;
  return { job, written };
}

describe('NoticeDeliveriesJob (QUI-1379)', () => {
  it('guarda lo enviado', async () => {
    const { job, written } = setup([row(1)], jest.fn().mockResolvedValue({ status: 'sent', provider_message_id: 'w1' }));
    await job.handle();
    expect(written(1)).toMatchObject({ status: 'sent', provider_message_id: 'w1', error: null });
  });

  it('un fallo pasajero se reintenta; el quinto queda fallido', async () => {
    const { job, written } = setup([row(1, 1), row(2, 5)], jest.fn().mockResolvedValue({ status: 'error', reason: 'x', retryable: true }));
    await job.handle();
    expect(written(1).status).toBeUndefined();
    expect(written(1).next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    expect(written(2)).toEqual({ status: 'failed', error: 'x' });
  });

  it('un fallo definitivo no se reintenta', async () => {
    const { job, written } = setup([row(1)], jest.fn().mockResolvedValue({ status: 'error', reason: 'x', retryable: false }));
    await job.handle();
    expect(written(1)).toEqual({ status: 'failed', error: 'x' });
  });

  it('una excepción en uno no detiene a los demás', async () => {
    const deliver = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ status: 'sent' });
    const { job, written } = setup([row(1), row(2)], deliver);
    await job.handle();
    expect(written(1).error).toBe('No se pudo preparar el envío.');
    expect(written(2).status).toBe('sent');
  });
});
