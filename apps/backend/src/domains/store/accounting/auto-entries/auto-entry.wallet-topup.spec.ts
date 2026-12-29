import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/**
 * Como dueño de una tienda, quiero que la recarga de saldo a favor quede en la
 * cuenta donde entró el dinero: transferencia en Bancos y efectivo en Caja.
 */
describe('recarga de saldo a favor · el asiento usa el medio de pago', () => {
  const CODES: Record<string, string> = {
    'wallet.topup.cash_bank': '110505',
    'wallet.topup.customer_advance': '280505',
    'payment.received.cash': '110505',
    'payment.received.bank': '111005',
  };

  /** El evento pasa por el oyente de verdad; devuelve las líneas del asiento. */
  const post = async (
    payment_method?: string,
    topup: { origin: 'system' | 'user'; code: string } = { origin: 'system', code: '110505' },
    payment_parts?: Array<{ payment_method?: string; amount: number }>,
  ) => {
    const configured = async (_org: number, key: string) =>
      key === 'wallet.topup.cash_bank'
        ? { account_code: topup.code, origin: topup.origin }
        : { account_code: CODES[key], origin: 'system' };
    const recordSkip = jest.fn();
    const service = new AutoEntryService(
      {} as any,
      { resolveForPosting: configured, configuredMapping: configured } as any,
      {} as any,
      {} as any,
      { recordFailure: jest.fn(), recordSkip } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    const listener = Object.assign(Object.create(AccountingEventsListener.prototype), {
      auto_entry_service: service,
      logger: { log: jest.fn(), error: jest.fn() },
      isFlowEnabled: jest.fn().mockResolvedValue(true),
    }) as AccountingEventsListener;
    await listener.handleWalletCredited({
      wallet_id: 21,
      wallet_transaction_id: 500,
      store_id: 10,
      organization_id: 1,
      amount: 100000,
      reference_type: payment_parts ? 'scheduled_order_cancellation' : 'topup',
      payment_method,
      payment_parts,
    });
    // QUI-1499: el asiento es de la recarga, no de la billetera.
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ source_type: 'wallet_transaction.credited', source_id: 500 });
    const lines = create.mock.calls[0][0].lines as any[];
    const debits = lines.slice(0, -1).map((line) => [line.account_code, line.debit_amount]);
    expect(debits.reduce((sum, [, amount]) => sum + amount, 0)).toBe(100000);
    expect(lines.at(-1)).toMatchObject({ account_code: '280505', debit_amount: 0, credit_amount: 100000 });
    return { account: debits[0][0], debits, recordSkip, description: create.mock.calls[0][0].description };
  };

  it.each([
    ['bank_transfer', '111005'],
    ['cash', '110505'],
    [undefined, '110505'],
  ])('%s → %s', async (method, code) => {
    const { account, recordSkip } = await post(method);
    expect(account).toBe(code);
    expect(recordSkip).not.toHaveBeenCalled();
  });

  it('un medio que no se reconoce va a Bancos y deja aviso en la bandeja', async () => {
    const { account, recordSkip } = await post('como siempre');
    expect(account).toBe('111005');
    expect(recordSkip).toHaveBeenCalledTimes(1);
  });

  it('respeta la cuenta que la tienda eligió para las recargas', async () => {
    const { account } = await post('bank_transfer', { origin: 'user', code: '111010' });
    expect(account).toBe('111010');
  });

  it('el saldo que deja una cancelación vuelve a la cuenta de cada pago, en un solo asiento', async () => {
    const { debits } = await post(undefined, undefined, [
      { payment_method: 'bank_transfer', amount: 60000 },
      { payment_method: 'cash', amount: 40000 },
    ]);
    expect(debits).toEqual([['111005', 60000], ['110505', 40000]]);
  });

  it('una cancelación no usa la cuenta que la tienda eligió para las recargas', async () => {
    const { debits, description } = await post(undefined, { origin: 'user', code: '111010' }, [
      { payment_method: 'cash', amount: 70000 },
      { payment_method: 'bank_transfer', amount: 30000 },
    ]);
    expect(debits).toEqual([['110505', 70000], ['111005', 30000]]);
    // Lo lee el dueño: no es una recarga ni lleva un código técnico.
    expect(description).toBe('Saldo a favor por cancelación - billetera #21');
  });

  it('una recarga en efectivo sí usa la cuenta que la tienda eligió', async () => {
    const { account } = await post('cash', { origin: 'user', code: '111010' });
    expect(account).toBe('111010');
  });
});
