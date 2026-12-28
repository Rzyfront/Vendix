jest.mock('./payment-check.service', () => ({ PaymentCheckService: class {} }));

import { RequestContextService } from '../../../../common/context/request-context.service';
import { PAYMENT_CHECK_SETTLED_EVENT } from '../contracts/payment-check.contract';
import { PaymentCheckFollowUpProcessor } from './payment-check-follow-up.processor';

const DATA = { check_id: 9, store_id: 1, organization_id: 3, user_id: 7, round: 1 };
const row = { user_id: 7, channel: 'whatsapp' };

function build(follow: Record<string, unknown>) {
  const seen: unknown[] = [];
  const followUp = jest.fn(async () => {
    const context = RequestContextService.getContext();
    seen.push([context?.store_id, context?.permissions]);
    return { settled: false, waiting: false, answer: null, row, ...follow };
  });
  const add = jest.fn();
  const emitAsync = jest.fn().mockResolvedValue([]);
  const processor = new PaymentCheckFollowUpProcessor({ followUp } as never, { add } as never, { emitAsync } as never);
  return { run: (data = DATA, attemptsMade = 0) => processor.process({ data, attemptsMade } as never), followUp, add, emitAsync, seen };
}

describe('PaymentCheckFollowUpProcessor', () => {
  it('mientras espera vuelve a mirar, en la tienda de la consulta y sin permisos', async () => {
    const t = build({ waiting: true });
    expect(await t.run()).toEqual({ status: 'waiting' });
    expect(t.add).toHaveBeenCalledWith({ ...DATA, round: 2 });
    expect(t.emitAsync).not.toHaveBeenCalled();
    expect(t.seen).toEqual([[1, undefined]]);
  });

  it('no espera para siempre', async () => {
    const t = build({ waiting: true });
    await t.run({ ...DATA, round: 100 });
    expect(t.add).not.toHaveBeenCalled();
  });

  it('al terminar avisa una vez, y un reintento vuelve a intentarlo', async () => {
    const answer = { outcome: 'answered', status: 'confirmed' };
    const t = build({ settled: true, answer });
    expect(await t.run()).toEqual({ status: 'settled' });
    expect(t.emitAsync).toHaveBeenCalledWith(PAYMENT_CHECK_SETTLED_EVENT, { check_id: 9, store_id: 1, user_id: 7, channel: 'whatsapp', answer });
    t.emitAsync.mockRejectedValueOnce(new Error('sin red'));
    await expect(t.run()).rejects.toThrow('sin red');
    await t.run(DATA, 1);
    expect(t.followUp).toHaveBeenLastCalledWith(9, true);
  });
});
