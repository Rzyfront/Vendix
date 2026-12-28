import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { AutoEntryService } from './auto-entry.service';

/**
 * r2 H5 — Como contador de una organización con varias tiendas, quiero que la
 * cuenta por cobrar intercompañía que queda registrada en la transferencia sea
 * exactamente la que usó el asiento de envío, para que el saldo pendiente y el
 * mayor coincidan aunque Mapeos o el plan cambien después.
 * Pasos: completar una transferencia entre tiendas de distinta contabilidad →
 * el asiento de envío debita la CxC (o su equivalente, o la transitoria) → la
 * transacción intercompañía apunta a esa misma cuenta.
 */
describe('AutoEntryService · CxC intercompañía leída del asiento (r2 H5)', () => {
  const build = (
    posted_line: { account_id: number; debit_amount?: number } | null,
    enabled: (store_id: number) => boolean = () => true,
  ) => {
    const tx = {
      $executeRaw: jest.fn(),
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, source_type: 'intercompany_transfer.shipped', store_id: 2 },
          { id: 11, source_type: 'intercompany_transfer.received', store_id: 4 },
        ]),
      },
      accounting_entry_lines: { findFirst: jest.fn().mockResolvedValue(posted_line) },
      intercompany_transactions: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })),
      },
      chart_of_accounts: { findFirst: jest.fn() },
      stores: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Bogota' }) },
      stock_transfers: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          organization_id: 1,
          transfer_number: 'TR-7',
          from_location_id: 70,
          stock_transfer_items: [{ product_id: 1, quantity_received: 6 }],
        }),
      },
      inventory_transactions: {
        findMany: jest.fn().mockResolvedValue([
          { product_id: 1, product_variant_id: null, quantity_change: -10, total_cost: 1000 },
        ]),
      },
      stock_levels: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const db = { ...tx, $transaction: jest.fn((run: any) => run(tx)) };
    const prisma = { withoutScope: () => db };
    const mapping = {
      resolve: jest.fn(),
      ensureSuspenseAccount: jest.fn(),
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      {} as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn(async (_org: number, store_id: number) => enabled(store_id)),
      } as any,
      failures as any,
    );
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (...args: any[]) => ({
        account_code: '9',
        description: args[2],
        debit_amount: args[3],
        credit_amount: args[4],
      }));
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockImplementation(async (e: any) =>
        ({ id: e.source_type.endsWith('shipped') ? 10 : 11, accounting_entity_id: 3 }) as any,
      );
    return { service, db, mapping, failures, createAutoEntry };
  };
  const complete = (service: AutoEntryService, total_cost = 500) =>
    (service as any).onIntercompanyStockTransferCompleted({
      transfer_id: 7,
      transfer_number: 'TR-7',
      organization_id: 1,
      from_store_id: 2,
      to_store_id: 4,
      total_cost,
    });

  it('usa la cuenta de la línea débito del asiento de envío, sin volver a resolver el mapeo', async () => {
    const { service, db, mapping } = build({ account_id: 55, debit_amount: 500 });
    const result = await complete(service);
    expect(db.accounting_entry_lines.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { entry_id: 10, debit_amount: { gt: 0 } } }),
    );
    expect(db.intercompany_transactions.create.mock.calls[0][0].data).toMatchObject({
      entry_id: 10,
      counterpart_entry_id: 11,
      account_id: 55,
      from_store_id: 2,
      to_store_id: 4,
    });
    expect(result.intercompany_transaction.account_id).toBe(55);
    expect(mapping.resolve).not.toHaveBeenCalled();
    expect(mapping.ensureSuspenseAccount).not.toHaveBeenCalled();
    expect(db.chart_of_accounts.findFirst).not.toHaveBeenCalled();
  });

  it('si el asiento no tiene línea débito, falla en vez de registrar otra cuenta', async () => {
    const { service, db, failures } = build(null);
    await expect(complete(service)).rejects.toThrow('Intercompany receivable line not found in entry #10');
    expect(db.intercompany_transactions.create).not.toHaveBeenCalled();
    // QUI-1400: queda pendiente; reintentarla solo completa el saldo.
    expect(failures.recordFailure).toHaveBeenCalledTimes(1);
  });

  describe('QUI-1400 · cada tienda registra lo suyo', () => {
    it('cada asiento corre en el contexto de su tienda, no en el de quien completó el traslado', async () => {
      const { service, createAutoEntry } = build({ account_id: 55, debit_amount: 500 });
      const seen: unknown[] = [];
      createAutoEntry.mockImplementation(async (e: any) => {
        seen.push([e.source_type, e.store_id, RequestContextService.getStoreId()]);
        return { id: 1 } as any;
      });
      await RequestContextService.runIsolated(
        { organization_id: 1, is_super_admin: false, is_owner: true },
        () => complete(service),
      );
      expect(seen).toEqual([
        ['intercompany_transfer.shipped', 2, 2],
        ['intercompany_transfer.received', 4, 4],
      ]);
    });

    it('si falla el asiento de una tienda, el de la otra se registra igual', async () => {
      const { service, db, failures, createAutoEntry } = build({ account_id: 55 });
      createAutoEntry.mockRejectedValueOnce(new Error('periodo cerrado'));
      await expect(complete(service)).rejects.toThrow('periodo cerrado');
      expect(createAutoEntry.mock.calls.map(([e]) => e.store_id)).toEqual([2, 4]);
      expect(failures.recordFailure).toHaveBeenCalledWith(
        expect.objectContaining({ source_type: 'intercompany_transfer.shipped', store_id: 2 }),
        expect.any(Error),
      );
      expect(db.intercompany_transactions.create).not.toHaveBeenCalled();
    });

    it('ninguna de las dos lleva contabilidad: no se registra ni queda pendiente', async () => {
      const { service, failures, createAutoEntry } = build(null, () => false);
      expect(await complete(service)).toBeNull();
      expect(createAutoEntry).not.toHaveBeenCalled();
      expect(failures.recordSkip).not.toHaveBeenCalled();
    });

    it('sin costo: queda pendiente en las dos, sin asiento en cero', async () => {
      const { service, failures, createAutoEntry } = build(null);
      expect(await complete(service, 0)).toBeNull();
      expect(createAutoEntry).not.toHaveBeenCalled();
      expect(
        failures.recordSkip.mock.calls.map(([s]: any[]) => [s.store_id, s.cause]),
      ).toEqual([
        [2, 'SKIPPED_ZERO_AMOUNT'],
        [4, 'SKIPPED_ZERO_AMOUNT'],
      ]);
      // El pendiente nombra el traslado: Vexi lee este número.
      expect(
        failures.recordSkip.mock.calls.map(([s]: any[]) => s.event_payload.document_number),
      ).toEqual(['TR-7', 'TR-7']);
    });

    it('sin costo y con una tienda apagada: también le queda su pendiente a la apagada', async () => {
      const { service, failures } = build(null, (store_id) => store_id === 2);
      expect(await complete(service, 0)).toBeNull();
      expect(failures.recordSkip.mock.calls.map(([s]: any[]) => s.store_id)).toEqual([2, 4]);
    });
  });

  describe('QUI-1400 · reintentar un pendiente', () => {
    const entry_date = new Date('2026-11-30T00:00:00.000Z');
    const pending = (over = {}) => ({
      source_type: 'intercompany_transfer.received',
      source_id: 7,
      organization_id: 1,
      store_id: 4,
      description: 'Transferencia intercompany recibida TR-7',
      lines: [],
      entry_date,
      ...over,
    });
    const setup = (counterpart: number | null) => {
      const built = build(null);
      built.db.accounting_entry_lines.findFirst.mockResolvedValue(
        counterpart === null ? null : ({ debit_amount: counterpart } as any),
      );
      const post = jest
        .spyOn(built.service, 'postAutoEntry')
        .mockResolvedValue({ id: 11 } as any);
      const link = jest
        .spyOn(built.service, 'linkIntercompanyTransfer')
        .mockResolvedValue(null);
      return { ...built, post, link };
    };
    const amounts = (event: any) =>
      event.lines.map((l: any) => [l.debit_amount, l.credit_amount]);

    it('vuelve a armar las líneas que faltaban, por lo recibido y con la fecha del traslado', async () => {
      const { service, post, link } = setup(null);
      expect(await service.retryIntercompanyTransfer(pending())).toEqual({ id: 11 });
      expect(amounts(post.mock.calls[0][0])).toEqual([[600, 0], [0, 600]]);
      expect(post.mock.calls[0][0].entry_date).toEqual(entry_date);
      expect(link).toHaveBeenCalledWith({
        organization_id: 1,
        transfer_id: 7,
        source_type: 'intercompany_transfer.received',
      });
    });

    it('usa el valor que ya registró la otra tienda', async () => {
      const { service, post } = setup(550);
      await service.retryIntercompanyTransfer(pending());
      expect(amounts(post.mock.calls[0][0])).toEqual([[550, 0], [0, 550]]);
    });

    it('QUI-1451: si la otra tienda lo registró en su libro, va al de la suya aunque ya rija el de la organización', async () => {
      const { service, db, post } = setup(null);
      db.accounting_entry_lines.findFirst.mockResolvedValue({
        debit_amount: 550,
        entry: { accounting_entity: { scope: 'STORE' } },
      } as any);
      const findFirst = jest.fn().mockResolvedValue({ id: 44 });
      (db as any).accounting_entities = { findFirst };
      await service.retryIntercompanyTransfer(pending());
      expect(findFirst.mock.calls[0][0].where).toMatchObject({ store_id: 4, scope: 'STORE' });
      expect(post.mock.calls[0][0].accounting_entity_id).toBe(44);
    });

    it('si todavía no hay costo, sigue pendiente y sin asiento', async () => {
      const { service, db, failures, post } = setup(null);
      db.inventory_transactions.findMany.mockResolvedValue([]);
      expect(await service.retryIntercompanyTransfer(pending())).toBeNull();
      expect(post).not.toHaveBeenCalled();
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ store_id: 4, cause: 'SKIPPED_ZERO_AMOUNT' }),
      );
    });

    it('si el mes del traslado ya se cerró, lo registra con la fecha de hoy', async () => {
      const { service, post } = setup(null);
      post.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.FISCAL_PERIOD_CLOSED));
      expect(await service.retryIntercompanyTransfer(pending())).toEqual({ id: 11 });
      expect(post.mock.calls.map(([e]) => e.entry_date)).toEqual([entry_date, undefined]);
    });

    it('otro error no cambia la fecha: se propaga para el siguiente intento', async () => {
      const { service, post } = setup(null);
      post.mockRejectedValueOnce(new Error('base caída'));
      await expect(service.retryIntercompanyTransfer(pending())).rejects.toThrow('base caída');
      expect(post).toHaveBeenCalledTimes(1);
    });
  });
});
