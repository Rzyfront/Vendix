import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService as StoreJournalEntriesService } from '../../../store/accounting/journal-entries/journal-entries.service';
import { CreateJournalEntryDto } from '../../../store/accounting/journal-entries/dto/create-journal-entry.dto';
import { OrgQueryJournalEntryDto } from './dto/org-query-journal-entry.dto';
import { OrgJournalEntriesService } from './journal-entries.service';

/**
 * F9 · T9.3 (F9-R4): the organization picks the establishment of a manual
 * entry. «Sin establecimiento (organización)» writes it without a store and
 * without a pivot store; a store writes it in that store. F9-R2: the journal
 * lists by establishment.
 */

const ORG_CTX = {
  user_id: 9,
  organization_id: 1,
  app_type: 'ORG_ADMIN',
  is_owner: true,
  is_super_admin: false,
} as any;
const asOrg = <T>(fn: () => Promise<T>) => RequestContextService.run({ ...ORG_CTX }, fn);

const DTO = {
  fiscal_period_id: 5,
  entry_date: '2026-11-20',
  description: 'Arriendo bodega central',
  lines: [
    { account_id: 1, debit_amount: 100, credit_amount: 0 },
    { account_id: 2, debit_amount: 0, credit_amount: 100 },
  ],
};

type FindManyArgs = { where: Record<string, unknown> };

function firstFindManyWhere(findMany: jest.Mock<Promise<unknown[]>, [FindManyArgs]>) {
  const call = findMany.mock.calls[0];
  if (!call) throw new Error('findMany was not called');
  return call[0].where;
}

function build(fiscal_scope: 'ORGANIZATION' | 'STORE' = 'ORGANIZATION') {
  const seenStore: Array<number | undefined> = [];
  const storeJournal = {
    create: jest.fn(async (dto: any) => {
      seenStore.push(RequestContextService.getContext()?.store_id);
      return { id: 70, store_id: dto.store_id };
    }),
    update: jest.fn(async () => ({ id: 70 })),
    remove: jest.fn(async () => undefined),
  };
  const flow = {
    post: jest.fn(async () => {
      seenStore.push(RequestContextService.getContext()?.store_id);
      return { id: 70, status: 'posted' };
    }),
    void: jest.fn(async () => ({ id: 70 })),
  };
  const orgScope = {
    requireOrgId: jest.fn(() => 1),
    assertStoreInOrg: jest.fn(async (id: number) => {
      if (id === 555) throw new Error('Store does not belong to the current organization');
      return { id, name: id === 11 ? 'Tienda Norte' : 'Tienda Sur' };
    }),
    runWithStoreContext: jest.fn(async (id: number, cb: () => Promise<unknown>) => {
      const ctx = RequestContextService.getContext()!;
      const previous = ctx.store_id;
      ctx.store_id = id;
      try {
        return await cb();
      } finally {
        ctx.store_id = previous;
      }
    }),
    getStoreIdsForOrg: jest.fn(async () => [11, 12]),
    resolveEffectiveFiscalScope: jest.fn(async () => ({ store_id: 11 })),
  };
  const orgPrisma = {
    accounting_entries: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 70 ? { id: 70, store_id: null } : where.id === 71 ? { id: 71, store_id: 12 } : null,
      ),
      findMany: jest.fn(async (_args: FindManyArgs): Promise<unknown[]> => []),
      count: jest.fn(async () => 0),
    },
  };
  const fiscalScope = { requireFiscalScope: jest.fn(async () => fiscal_scope) };
  const service = new OrgJournalEntriesService(
    orgPrisma as any,
    orgScope as any,
    storeJournal as any,
    flow as any,
    fiscalScope as any,
  );
  return { service, storeJournal, flow, orgScope, orgPrisma, seenStore };
}

describe('OrgJournalEntriesService.create · establishment (F9-R4)', () => {
  it('«Sin establecimiento (organización)»: no store, no pivot store, entity of the organization', async () => {
    const { service, storeJournal, orgScope, seenStore } = build();
    await asOrg(() => service.create({ ...DTO, store_id: null } as any));

    expect(storeJournal.create).toHaveBeenCalledWith(expect.objectContaining({ store_id: null }));
    expect(orgScope.runWithStoreContext).not.toHaveBeenCalled();
    expect(orgScope.getStoreIdsForOrg).not.toHaveBeenCalled();
    expect(seenStore).toEqual([undefined]);
  });

  it('«Tienda Sur»: written in Sur, under Sur', async () => {
    const { service, storeJournal, orgScope, seenStore } = build();
    await asOrg(() => service.create({ ...DTO, store_id: 12 } as any));

    expect(orgScope.runWithStoreContext).toHaveBeenCalledWith(12, expect.any(Function));
    expect(storeJournal.create).toHaveBeenCalledWith(expect.objectContaining({ store_id: 12 }));
    expect(seenStore).toEqual([12]);
  });

  it('without an establishment the organization is asked to pick one (no silent first store)', async () => {
    const { service, storeJournal } = build();
    await expect(asOrg(() => service.create({ ...DTO } as any))).rejects.toThrow(
      'Elige el establecimiento del asiento: una tienda o «Sin establecimiento (organización)».',
    );
    expect(storeJournal.create).not.toHaveBeenCalled();
  });

  it('fiscal_scope STORE: «Sin establecimiento» is refused, every entry belongs to a store', async () => {
    const { service, storeJournal } = build('STORE');
    await expect(asOrg(() => service.create({ ...DTO, store_id: null } as any))).rejects.toThrow(
      'Con contabilidad por tienda cada asiento es de una tienda: elige el establecimiento.',
    );
    expect(storeJournal.create).not.toHaveBeenCalled();
  });

  it('fiscal_scope STORE with a single store: that store, as before', async () => {
    const { service, storeJournal } = build('STORE');
    await asOrg(() => service.create({ ...DTO } as any));
    expect(storeJournal.create).toHaveBeenCalledWith(expect.objectContaining({ store_id: 11 }));
  });
});

describe('OrgJournalEntriesService · mutations of an existing entry (F9-R4)', () => {
  it('an entry of the organization is posted without a pivot store', async () => {
    const { service, flow, orgScope, seenStore } = build();
    await asOrg(() => service.post(70));
    expect(flow.post).toHaveBeenCalledWith(70);
    expect(orgScope.runWithStoreContext).not.toHaveBeenCalled();
    expect(orgScope.getStoreIdsForOrg).not.toHaveBeenCalled();
    expect(seenStore).toEqual([undefined]);
  });

  it('an entry of Sur is posted under Sur', async () => {
    const { service, orgScope, seenStore } = build();
    await asOrg(() => service.post(71));
    expect(orgScope.runWithStoreContext).toHaveBeenCalledWith(12, expect.any(Function));
    expect(seenStore).toEqual([12]);
  });
});

describe('OrgJournalEntriesService.findAll · libro diario by establishment (F9-R2)', () => {
  it('«Sin establecimiento»: entries with a line without store on either side', async () => {
    const { service, orgPrisma } = build();
    const result = await asOrg(() => service.findAll({ store_id: 'none' } as any));
    const where = firstFindManyWhere(orgPrisma.accounting_entries.findMany);
    // FT2: la tienda de la línea va en el mismo `some` que cuenta y tercero.
    expect(where.AND).toContainEqual({
      accounting_entry_lines: { some: { store_id: null, entry: { store_id: null } } },
    });
    expect(result.meta).toMatchObject({
      establishment: 'none',
      store_name: null,
      scope_label: 'Sin establecimiento (organización)',
    });
  });

  it('a store: entries with a line of that store (COALESCE), labelled by name', async () => {
    const { service, orgPrisma } = build();
    const result = await asOrg(() => service.findAll({ store_id: 11 } as any));
    const where = firstFindManyWhere(orgPrisma.accounting_entries.findMany);
    expect(where.AND).toContainEqual({
      accounting_entry_lines: { some: { OR: [{ store_id: 11 }, { store_id: null, entry: { store_id: 11 } }] } },
    });
    expect(result.meta).toMatchObject({ establishment: 'store', scope_label: 'Tienda Norte' });
  });

  it('«Todos»: no establishment filter', async () => {
    const { service, orgPrisma } = build();
    const result = await asOrg(() => service.findAll({} as any));
    expect(firstFindManyWhere(orgPrisma.accounting_entries.findMany)).not.toHaveProperty(
      'accounting_entry_lines',
    );
    expect(result.meta.scope_label).toBe('Todos (consolidado)');
  });

  it('a store of another organization is refused', async () => {
    const { service } = build();
    await expect(asOrg(() => service.findAll({ store_id: 555 } as any))).rejects.toThrow(
      'Store does not belong to the current organization',
    );
  });
});

describe('DTOs (F9-R2, F9-R4)', () => {
  it('CreateJournalEntryDto keeps an explicit null store (Sin establecimiento)', () => {
    const dto = plainToInstance(CreateJournalEntryDto, { ...DTO, store_id: null });
    expect(dto.store_id).toBeNull();
    expect(validateSync(dto)).toEqual([]);
  });

  it('OrgQueryJournalEntryDto accepts a store, «none» or nothing, and refuses the rest', () => {
    const ok = (raw: Record<string, unknown>) =>
      validateSync(plainToInstance(OrgQueryJournalEntryDto, raw));
    expect(plainToInstance(OrgQueryJournalEntryDto, { store_id: '12' }).store_id).toBe(12);
    expect(ok({ store_id: 'none' })).toEqual([]);
    expect(ok({})).toEqual([]);
    expect(ok({ store_id: 'otra' })).toHaveLength(1);
  });
});

describe('Store JournalEntriesService.create · store of the entry (F9-R4, store side)', () => {
  const buildStore = () => {
    const tx = {
      accounting_entries: { create: jest.fn(async ({ data }: any) => ({ id: 80, ...data })) },
      accounting_entry_lines: { createMany: jest.fn() },
    };
    const prisma = {
      fiscal_periods: { findFirst: jest.fn(async () => ({ id: 5, status: 'open', accounting_entity_id: 10 })) },
      chart_of_accounts: {
        findMany: jest.fn(async () => [
          { id: 1, code: '5120', accepts_entries: true },
          { id: 2, code: '1105', accepts_entries: true },
        ]),
      },
      accounting_entries: {
        findFirst: jest.fn(async ({ where }: any) => (where.entry_number ? null : { id: 80 })),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn(async () => ({ id: 10 })),
      getFiscalScope: jest.fn(async () => 'ORGANIZATION'),
    };
    const service = new StoreJournalEntriesService(prisma as any, fiscalScope as any);
    return { service, tx, fiscalScope };
  };

  it('organization with null: the entry and its lines carry no store, entity resolved without a store', async () => {
    const { service, tx, fiscalScope } = buildStore();
    await asOrg(() => service.create({ ...DTO, store_id: null } as any));
    expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
      organization_id: 1,
      store_id: null,
    });
    expect(tx.accounting_entries.create.mock.calls[0][0].data.store_id).toBeNull();
    expect(
      tx.accounting_entry_lines.createMany.mock.calls[0][0].data.map((l: any) => l.store_id),
    ).toEqual([null, null]);
  });

  it('a store user: the store of the context always wins (previous behavior)', async () => {
    const { service, tx } = buildStore();
    await RequestContextService.run(
      { ...ORG_CTX, app_type: 'STORE_ADMIN', store_id: 11 },
      () => service.create({ ...DTO, store_id: null } as any),
    );
    expect(tx.accounting_entries.create.mock.calls[0][0].data.store_id).toBe(11);
    expect(
      tx.accounting_entry_lines.createMany.mock.calls[0][0].data.map((l: any) => l.store_id),
    ).toEqual([11, 11]);
  });
});
