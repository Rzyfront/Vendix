import { readFileSync } from 'fs';
import { join } from 'path';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Prisma } from '@prisma/client';

import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  RawQueryClient,
  SourceDocumentResolverService,
} from '../source-documents/source-document-resolver.service';
import { CreateJournalEntryDto, EntryTypeEnum } from './dto/create-journal-entry.dto';
import { MANUAL_ENTRY_MARKS, storedEntryType } from '../source-documents/source-document-registry';
import { entryFilterConditions, findExistingOpenings, JournalEntriesService } from './journal-entries.service';

/**
 * $6 · Como contador, quiero registrar un asiento de «Ajuste» a mano y que
 * quede guardado como nota de contabilidad, con su concepto.
 */
const CTX = {
  organization_id: 1,
  store_id: 70,
  app_type: 'STORE_ADMIN',
  user_id: 9,
  is_super_admin: false,
  is_owner: true,
} as any;

const body = (extra: Record<string, unknown> = {}) => ({
  entry_type: 'adjustment',
  fiscal_period_id: 3,
  entry_date: '2026-12-10',
  description: 'Ajuste de caja',
  lines: [
    { account_id: 1, debit_amount: 100, credit_amount: 0 },
    { account_id: 2, debit_amount: 0, credit_amount: 100 },
  ],
  ...extra,
});

const typeErrors = (entry_type: string) =>
  validateSync(plainToInstance(CreateJournalEntryDto, body({ entry_type }))).filter(
    (e) => e.property === 'entry_type',
  );

/** Valores del enum tal como existen en la base. */
function databaseTypes(): string[] {
  const schema = readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8');
  const block = /enum accounting_entry_type_enum \{([^}]*)\}/.exec(schema)![1];
  return block.split('\n').map((l) => l.trim()).filter(Boolean);
}

function setup() {
  const tx = {
    accounting_entries: { create: jest.fn(async ({ data }: any) => ({ id: 900, ...data })) },
    accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
  };
  const prisma: any = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((cb: any) => cb(tx)),
    withoutScope: () => ({ fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) } }),
    accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    fiscal_periods: {
      findFirst: jest.fn().mockResolvedValue({ id: 3, status: 'open', accounting_entity_id: 25 }),
    },
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, code: '110505', accepts_entries: true },
        { id: 2, code: '429505', accepts_entries: true },
      ]),
    },
  };
  const service = new JournalEntriesService(prisma, {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  } as any);
  jest.spyOn(service, 'findOne').mockResolvedValue({ id: 900 } as any);
  const create = (extra?: Record<string, unknown>) =>
    RequestContextService.run(CTX, () => service.create(body(extra) as any));
  return { create, tx };
}

describe('Asiento manual de tipo «Ajuste» ($6)', () => {
  it('el servidor acepta «Ajuste» y «Manual»', () => {
    expect(typeErrors('adjustment')).toHaveLength(0);
    expect(typeErrors('manual')).toHaveLength(0);
  });

  it('todo tipo que acepta el servidor se guarda con un valor que existe en la base', () => {
    const types = databaseTypes();
    for (const type of Object.values(EntryTypeEnum)) expect(types).toContain(storedEntryType(type));
  });

  it('se guarda en borrador, como ajuste y marcado como hecho a mano', async () => {
    const { create, tx } = setup();
    await create();
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entry_type: 'adjustment',
        status: 'draft',
        source_type: 'manual_journal_entry',
        source_id: null,
      }),
    });
  });

  it('sin documento ni concepto → 400, igual que «Manual»', async () => {
    const { create, tx } = setup();
    const error: any = await create({ description: '  ' }).catch((e) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_NOTE_CONCEPT_REQUIRED');
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('se muestra y se filtra como «Manual», nunca como «Sin documento origen»', async () => {
    const resolver = new SourceDocumentResolverService();
    const entry = {
      id: 1,
      entry_type: 'adjustment',
      source_type: 'manual_journal_entry',
      source_id: null,
    };
    const db = { $queryRaw: () => Promise.resolve([]) } as unknown as RawQueryClient;
    const described = await resolver.describeEntries(db, 1, [entry] as any);
    expect(described.get(1)).toEqual(expect.objectContaining({ status: 'manual', display: 'Manual' }));

    // El conteo «Sin documento origen» lo deja fuera…
    const [direct] = (resolver.withoutSourceWhere() as any).OR;
    expect(direct.OR[1].source_type.notIn).toContain('manual_journal_entry');
    // …y el filtro «Manual» lo trae.
    expect(resolver.manualWhere().OR).toContainEqual({
      source_type: { in: ['manual_journal_entry', 'manual_opening', 'manual_closing'] },
    });
  });

  it('un saldo inicial escrito como «Ajuste» lo sigue viendo el importador', async () => {
    const queryRaw = jest.fn().mockResolvedValue([]);
    await findExistingOpenings({ $queryRaw: queryRaw } as any, {
      organization_id: 1,
      accounting_entity_id: 25,
    });
    const query = queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(query.sql).toMatch(/e\.source_type = \? AND e\.entry_type = 'adjustment'/);
    expect(query.values).toContain('manual_journal_entry');
  });
});

describe.each([
  ['opening', 'manual_opening', 'Apertura'],
  ['closing', 'manual_closing', 'Cierre'],
])('Asiento manual de tipo «%s» (QUI-1420)', (type, mark, label) => {
  it('se acepta y se guarda en borrador con su marca', async () => {
    expect(typeErrors(type)).toHaveLength(0);
    const { create, tx } = setup();
    await create({ entry_type: type });
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entry_type: 'manual',
        status: 'draft',
        source_type: mark,
        source_id: null,
      }),
    });
  });

  it('exige concepto, igual que «Manual»', async () => {
    const { create, tx } = setup();
    const error: any = await create({ entry_type: type, description: ' ' }).catch((e) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_NOTE_CONCEPT_REQUIRED');
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('se ve con su nombre y con origen «Manual»', async () => {
    const resolver = new SourceDocumentResolverService();
    const db = { $queryRaw: () => Promise.resolve([]) } as unknown as RawQueryClient;
    const entry = { id: 1, entry_type: 'manual', source_type: mark, source_id: null };
    const [shown] = await resolver.decorateEntries(db, 1, [entry]);
    expect(shown.entry_type_label).toBe(label);
    expect(shown.source).toEqual(expect.objectContaining({ status: 'manual', display: 'Manual' }));
  });

  it('se filtra por su nombre, y «Manual» no lo trae', async () => {
    const resolver = new SourceDocumentResolverService();
    const conditions = (entry_type: string) =>
      entryFilterConditions(resolver, {} as RawQueryClient, { organization_id: 1, store_id: 70 }, {
        entry_type,
      } as any);
    expect(await conditions(type)).toEqual([{ source_type: mark }]);
    expect(await conditions('manual')).toEqual([
      {
        OR: [
          { source_type: null },
          { source_type: { notIn: Object.values(MANUAL_ENTRY_MARKS) } },
        ],
      },
    ]);
    expect(await conditions('auto_invoice')).toEqual([]);
  });
});

describe('Saldo inicial guardado como «Apertura» (QUI-1420)', () => {
  it('el importador lo cuenta sin mirar su forma; un «Cierre» no', async () => {
    const queryRaw = jest.fn().mockResolvedValue([]);
    await findExistingOpenings({ $queryRaw: queryRaw } as any, {
      organization_id: 1,
      accounting_entity_id: 25,
    });
    const query = queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(query.sql).toMatch(/HAVING e\.source_type IN \(\?, \?\)/);
    expect(query.values.filter((v) => v === 'manual_opening')).toHaveLength(2);
    expect(query.values).not.toContain('manual_closing');
  });
});
