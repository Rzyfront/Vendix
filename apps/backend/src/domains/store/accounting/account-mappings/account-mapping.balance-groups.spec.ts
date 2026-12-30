import { readFileSync } from 'fs';
import { join } from 'path';
import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  MAPPING_BALANCE_GROUPS,
  canonicalMappingKey,
  deriveBalanceGroupRows,
  mappingBalanceGroup,
} from '../../../../common/services/data/default-account-mappings.data';
import { SYSTEM_ACCOUNT_MEANINGS } from '../../../../common/services/data/system-account-meanings.data';
import { AccountMappingService } from './account-mapping.service';

/**
 * #1836 r13 H2 — one balance, one account. The keys that create and drain the
 * receivables (CxC) or payables (CxP) resolve the account of ONE canonical key
 * (`payment.received.accounts_receivable`, `ap.payment.accounts_payable`).
 * Remapping any single key remaps the group; a legacy separated row only
 * produces a notice.
 */
type Row = Record<string, any>;
const ENTITY = 25;
const CXC = 'payment.received.accounts_receivable';
const CXP = 'ap.payment.accounts_payable';

const plan: Row[] = [
  ['130505', 'Clientes nacionales', 'asset', 'debit'],
  ['130510', 'Clientes del exterior', 'asset', 'debit'],
  ['130515', 'Clientes varios', 'asset', 'debit'],
  ['220505', 'Proveedores nacionales', 'liability', 'credit'],
  ['220510', 'Proveedores del exterior', 'liability', 'credit'],
  ['280505', 'Anticipos y avances recibidos', 'liability', 'credit'],
  ['280510', 'Anticipos de clientes en billetera', 'liability', 'credit'],
  ['240802', 'IVA generado', 'liability', 'credit'],
  ['240805', 'IVA generado servicios', 'liability', 'credit'],
  ['370505', 'Utilidades Acumuladas', 'equity', 'credit'],
  ['370510', 'Saldos de apertura', 'equity', 'credit'],
].map(([code, name, account_type, nature], i) => ({
  id: i + 1,
  organization_id: 1,
  accounting_entity_id: ENTITY,
  code,
  name,
  account_type,
  nature,
  is_active: true,
  accepts_entries: true,
}));
const idOf = (code: string) => plan.find((a) => a.code === code)!.id as number;

function build(initial: Array<{ mapping_key: string; code: string }> = []) {
  let next = 100;
  const rows: Row[] = initial.map((r) => ({
    id: next++,
    organization_id: 1,
    store_id: null,
    is_active: true,
    origin: 'user',
    mapping_key: r.mapping_key,
    account_id: idOf(r.code),
    account: plan.find((a) => a.code === r.code),
  }));
  const base: Row = {
    platform_settings: { findUnique: jest.fn().mockResolvedValue(null) },
    organizations: { findUnique: jest.fn().mockResolvedValue({ is_platform: false }) },
    accounting_account_mappings: {
      findFirst: jest.fn(async ({ where }: Row) =>
        rows.find((r) => matchesWhere(r, where)) ?? null,
      ),
      findMany: jest.fn(async ({ where }: Row) =>
        rows.filter((r) => matchesWhere(r, where)),
      ),
      create: jest.fn(async ({ data }: Row) => {
        const row = {
          id: next++,
          is_active: true,
          ...data,
          account: plan.find((a) => a.id === data.account_id),
        };
        rows.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: Row) => {
        const gone = rows.filter((r) => matchesWhere(r, where));
        for (const r of gone) rows.splice(rows.indexOf(r), 1);
        return { count: gone.length };
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, data, {
          account: plan.find((a) => a.id === data.account_id),
        });
        return row;
      }),
    },
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }: Row) =>
        plan.filter((a) => matchesWhere(a, where)),
      ),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const prisma: any = {
    withoutScope: jest.fn().mockReturnValue(base),
    chart_of_accounts: base.chart_of_accounts,
  };
  const store = new Map<string, unknown>();
  const cache: any = {
    get: jest.fn(async (k: string) => store.get(k)),
    set: jest.fn(async (k: string, v: unknown) => void store.set(k, v)),
  };
  const redis: any = { keys: jest.fn().mockResolvedValue([]), del: jest.fn() };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: ENTITY }),
  };
  const service = new AccountMappingService(prisma, cache, redis, fiscalScope);
  return { service, rows, base };
}

describe('balance groups · catalog invariant', () => {
  it('every .accounts_receivable / .accounts_payable key belongs to its group', () => {
    const keys = Object.keys(DEFAULT_ACCOUNT_MAPPINGS);
    const cxc = MAPPING_BALANCE_GROUPS.find((g) => g.id === 'receivable')!;
    const cxp = MAPPING_BALANCE_GROUPS.find((g) => g.id === 'payable')!;
    for (const key of keys.filter((k) => k.endsWith('.accounts_receivable'))) {
      expect([cxc.canonical_key, ...cxc.member_keys]).toContain(key);
    }
    for (const key of keys.filter((k) => k.endsWith('.accounts_payable'))) {
      expect([cxp.canonical_key, ...cxp.member_keys]).toContain(key);
    }
    expect(cxc.canonical_key).toBe(CXC);
    expect(cxp.canonical_key).toBe(CXP);
    expect(cxc.member_keys).toEqual(
      expect.arrayContaining([
        'invoice.validated.accounts_receivable',
        'credit_sale.created.accounts_receivable',
        'installment_payment.received.accounts_receivable',
        'credit_note.accepted.accounts_receivable',
        'ar.write_off.accounts_receivable',
      ]),
    );
    expect(cxp.member_keys).toEqual(
      expect.arrayContaining([
        'expense.approved.accounts_payable',
        'purchase_order.received.accounts_payable',
        'purchase_order.payment.accounts_payable',
        'ap.write_off.accounts_payable',
      ]),
    );
    expect(canonicalMappingKey('invoice.validated.revenue')).toBe(
      'invoice.validated.revenue',
    );
  });
});

describe('remapeo de una sola · resolveForPosting', () => {
  it('remapear solo «Factura validada · CxC» mueve también el cobro y el resto de CxC', async () => {
    const { service } = build();
    await service.upsertMapping(1, 'invoice.validated.accounts_receivable', idOf('130510'));
    const group = MAPPING_BALANCE_GROUPS.find((g) => g.id === 'receivable')!;
    for (const key of [group.canonical_key, ...group.member_keys]) {
      const r = await service.resolveForPosting(1, key);
      expect(r).toMatchObject({ account_code: '130510', source: 'organization', origin: 'user' });
    }
  });

  it('CxP: remapear «OC recibida · CxP» mueve el pago, el gasto y el castigo', async () => {
    const { service, rows } = build();
    await service.upsertMapping(1, 'purchase_order.received.accounts_payable', idOf('220510'));
    expect(rows.map((r) => r.mapping_key)).toEqual([CXP]);
    for (const key of [
      CXP,
      'expense.paid.accounts_payable',
      'purchase_order.payment.accounts_payable',
      'ap.write_off.accounts_payable',
    ]) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({ account_code: '220510' });
    }
  });

  it('sin fila canónica un miembro resuelve el default canónico, ignorando su fila propia', async () => {
    const { service } = build([
      { mapping_key: 'invoice.validated.accounts_receivable', code: '130510' },
    ]);
    expect(
      await service.resolveForPosting(1, 'invoice.validated.accounts_receivable'),
    ).toMatchObject({
      account_code: DEFAULT_ACCOUNT_MAPPINGS[CXC].code,
      source: 'default',
    });
  });

  it('no toca las llaves fuera de los grupos', async () => {
    const { service } = build();
    await service.upsertMapping(1, CXC, idOf('130510'));
    expect(
      await service.resolveForPosting(1, 'invoice.validated.revenue'),
    ).toMatchObject({ source: 'default' });
  });
});

describe('bulkUpsertMappings · un grupo, una cuenta', () => {
  it('dos llaves de CxC con cuentas distintas → 400 en español y no escribe', async () => {
    const { service, base } = build();
    await expect(
      service.bulkUpsertMappings(1, [
        { mapping_key: 'invoice.validated.accounts_receivable', account_id: idOf('130510') },
        { mapping_key: CXC, account_id: idOf('130505') },
      ]),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.stringContaining(
          'Las cuentas por cobrar se crean y se cobran con la misma cuenta: elige una sola.',
        ),
      }),
    });
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
    expect(base.accounting_account_mappings.update).not.toHaveBeenCalled();
  });

  it('CxP equivalente', async () => {
    const { service } = build();
    await expect(
      service.bulkUpsertMappings(1, [
        { mapping_key: 'expense.paid.accounts_payable', account_id: idOf('220505') },
        { mapping_key: 'ap.write_off.accounts_payable', account_id: idOf('220510') },
      ]),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.stringContaining(
          'Las cuentas por pagar se crean y se pagan con la misma cuenta: elige una sola.',
        ),
      }),
    });
  });

  it('la misma cuenta repetida se guarda una sola vez, en la fila canónica', async () => {
    const { service, rows } = build();
    await service.bulkUpsertMappings(1, [
      { mapping_key: 'invoice.validated.accounts_receivable', account_id: idOf('130510') },
      { mapping_key: 'credit_sale.created.accounts_receivable', account_id: idOf('130510') },
      { mapping_key: 'invoice.validated.revenue', account_id: idOf('130515') },
    ].filter((m) => m.mapping_key.endsWith('receivable')));
    expect(rows.map((r) => [r.mapping_key, r.account_id])).toEqual([
      [CXC, idOf('130510')],
    ]);
  });
});

describe('getMappings · aviso cuando el comercio separó las llaves', () => {
  it('los miembros siguen a la canónica y avisan de la cuenta propia heredada', async () => {
    const { service } = build([
      { mapping_key: 'invoice.validated.accounts_receivable', code: '130510' },
      { mapping_key: CXC, code: '130505' },
    ]);
    const rows = await service.getMappings(1, 'invoice.validated.');
    const row = rows.find((r) => r.mapping_key === 'invoice.validated.accounts_receivable')!;
    expect(row).toMatchObject({
      account_code: '130505',
      account_status: 'ok',
      follows_key: CXC,
      follows_label: 'Pago recibido · Cuentas por Cobrar',
    });
    expect(row.follows_notice).toContain('Tenías otra cuenta aquí (130510)');
    expect(row.follows_notice).toContain('las cuentas por cobrar se crean y se cobran con la cuenta de «');
    expect(row.reason_text).toBeUndefined();
    // The canonical row itself carries no `follows_*`.
    const canonical = (await service.getMappings(1, 'payment.received.')).find(
      (r) => r.mapping_key === CXC,
    )!;
    expect(canonical.follows_key).toBeUndefined();
    expect(canonical.reason_text).toBeUndefined();
  });

  it('sin separación no hay aviso, solo follows_*', async () => {
    const { service } = build([{ mapping_key: CXC, code: '130510' }]);
    const rows = await service.getMappings(1, 'invoice.validated.');
    const row = rows.find((r) => r.mapping_key === 'invoice.validated.accounts_receivable')!;
    expect(row).toMatchObject({ account_code: '130510', follows_key: CXC });
    expect(row.reason_text).toBeUndefined();
    expect(row.follows_notice).toBeUndefined();
  });
});

describe('deriveBalanceGroupRows · cobertura del estado fiscal', () => {
  it('los miembros toman la fila canónica y descartan la propia', () => {
    const out = deriveBalanceGroupRows([
      { mapping_key: 'invoice.validated.accounts_receivable', code: '130510', origin: 'user' },
      { mapping_key: CXC, code: '130515', origin: 'user' },
      { mapping_key: 'invoice.validated.revenue', code: '413505', origin: 'user' },
    ]);
    const by = new Map(out.map((r) => [r.mapping_key, r]));
    expect(by.get('invoice.validated.accounts_receivable')).toMatchObject({ code: '130515', origin: 'user' });
    expect(by.get('ar.write_off.accounts_receivable')).toMatchObject({ code: '130515' });
    expect(by.get('invoice.validated.revenue')).toMatchObject({ code: '413505' });
    expect(by.get('expense.paid.accounts_payable')).toMatchObject({
      code: DEFAULT_ACCOUNT_MAPPINGS[CXP].code,
      origin: 'system',
    });
  });
});

describe('resetMapping · una llave, misma fila que escribe upsertMapping', () => {
  it('restablecer un miembro borra la fila canónica: todo el grupo vuelve al sistema', async () => {
    const { service, rows } = build([{ mapping_key: CXC, code: '130510' }]);
    await expect(
      service.resetMapping(1, 'invoice.validated.accounts_receivable'),
    ).resolves.toBe(1);
    expect(rows.filter((r) => r.mapping_key === CXC)).toHaveLength(0);
    const row = await service.resolveForPosting(1, 'invoice.validated.accounts_receivable');
    expect(row).toMatchObject({ account_code: '130505', source: 'default' });
  });

  it('sin fila guardada devuelve 0 y no borra otras llaves', async () => {
    const { service, rows } = build([{ mapping_key: 'invoice.validated.revenue', code: '130515' }]);
    await expect(service.resetMapping(1, CXP)).resolves.toBe(0);
    expect(rows).toHaveLength(1);
  });
});

/**
 * #1836 r14 H2 — every real create/drain pair of the catalog is a group, not
 * only the ones named `*.accounts_receivable` / `*.accounts_payable`.
 */
describe('r14 H2 · parejas que crean y drenan el mismo saldo', () => {
  const groupOf = (id: string) => MAPPING_BALANCE_GROUPS.find((g) => g.id === id)!;
  const keysOf = (id: string) => [groupOf(id).canonical_key, ...groupOf(id).member_keys];

  it('invariante: todo miembro existe, está en un solo grupo y nace con la cuenta de su canónica', () => {
    const seen = new Map<string, string>();
    for (const g of MAPPING_BALANCE_GROUPS) {
      expect(DEFAULT_ACCOUNT_MAPPINGS[g.canonical_key]).toBeDefined();
      for (const key of [g.canonical_key, ...g.member_keys]) {
        expect({ key, exists: !!DEFAULT_ACCOUNT_MAPPINGS[key] }).toEqual({ key, exists: true });
        expect({ key, group: seen.get(key) ?? g.id }).toEqual({ key, group: g.id });
        seen.set(key, g.id);
        expect({ key, code: DEFAULT_ACCOUNT_MAPPINGS[key].code }).toEqual({
          key,
          code: DEFAULT_ACCOUNT_MAPPINGS[g.canonical_key].code,
        });
      }
    }
  });

  it('las dos llaves *.receivable que castigan o cruzan la CxC siguen a la canónica', () => {
    expect(groupOf('receivable').member_keys).toEqual(
      expect.arrayContaining(['lodging.folio_settlement.receivable', 'saas_bad_debt.receivable']),
    );
  });

  it('anticipos: un grupo por familia; crear y drenar quedan juntos y las familias separadas', () => {
    expect(keysOf('customer_advance_layaway').sort()).toEqual(
      [
        'layaway.payment.customer_advance',
        'layaway.completed.customer_advance',
        'layaway.cancelled.advance',
      ].sort(),
    );
    expect(keysOf('customer_advance_lodging').sort()).toEqual(
      [
        'lodging.folio_payment.customer_advance',
        'lodging.deposit.customer_advance',
        'lodging.deposit_retained.customer_advance',
        'lodging.folio_settlement.customer_advance',
      ].sort(),
    );
    expect(keysOf('customer_advance_wallet').sort()).toEqual(
      [
        'wallet.topup.customer_advance',
        'wallet.debit.customer_advance',
        'refund.completed.store_credit',
        'layaway.cancelled.refund_wallet',
        'service_deposit.customer_advance',
      ].sort(),
    );
    expect(groupOf('customer_advance_layaway').canonical_key).toBe('layaway.completed.customer_advance');
    expect(groupOf('customer_advance_lodging').canonical_key).toBe('lodging.folio_settlement.customer_advance');
    expect(groupOf('customer_advance_wallet').canonical_key).toBe('wallet.debit.customer_advance');
  });

  it('impuestos, liquidación, aliados y depreciación: parejas con su canónica', () => {
    expect(groupOf('vat_generated').canonical_key).toBe('vat.declaration.settled.iva_generated');
    expect(keysOf('vat_generated')).toEqual(
      expect.arrayContaining([
        'invoice.validated.vat_payable',
        'invoice.validated.iva_payable',
        'payment.received.vat_payable',
        'credit_sale.created.vat_payable',
        'refund.completed.vat_payable',
        'credit_note.accepted.iva_payable',
      ]),
    );
    expect(keysOf('vat_generated')).not.toContain('vat.declaration.settled.vat_payable');
    expect(keysOf('vat_deductible')).toEqual(
      expect.arrayContaining([
        'vat.declaration.settled.iva_deductible',
        'purchase.vat_recognized.iva_deductible',
        'support_document.accepted.iva_deductible',
        'support_document.accepted.vat_deductible',
      ]),
    );
    expect(keysOf('settlement_payable').sort()).toEqual(
      ['settlement.approved.salaries_payable', 'settlement.paid.salaries_payable'].sort(),
    );
    expect(keysOf('partner_payable').sort()).toEqual(
      ['saas_partner_payout.commissions_payable', 'saas_revenue.partner_payable'].sort(),
    );
    expect(keysOf('accumulated_depreciation').sort()).toEqual(
      [
        'depreciation.monthly.accumulated_depreciation',
        'disposal.fixed_asset.accumulated_depreciation',
      ].sort(),
    );
    expect(keysOf('inc_payable')).toEqual(
      expect.arrayContaining(['invoice.validated.inc_payable', 'credit_note.accepted.inc_payable']),
    );
    expect(keysOf('ica_payable')).toEqual(
      expect.arrayContaining(['invoice.validated.ica_payable', 'refund.completed.ica_payable']),
    );
  });

  it('lo que crea y drena con la MISMA llave, o nadie drena, no se agrupa', () => {
    for (const key of [
      'payment.received.tip_payable',
      'purchase_order.payment.supplier_advance',
      'payroll.approved.salaries_payable',
      'payroll.approved.health_payable',
      'vat.declaration.settled.vat_payable',
      'commission.calculated.payable',
      'credit_note.accepted.customer_refund_payable',
      'purchase_order.received.inventory',
      'order.completed.inventory',
    ]) {
      expect({ key, group: mappingBalanceGroup(key)?.id ?? null }).toEqual({ key, group: null });
    }
  });

  it('remapear una sola llave del anticipo de separé mueve crear y drenar, y no toca billetera ni alojamiento', async () => {
    const { service } = build();
    await service.upsertMapping(1, 'layaway.payment.customer_advance', idOf('280510'));
    for (const key of keysOf('customer_advance_layaway')) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({
        account_code: '280510',
        origin: 'user',
      });
    }
    for (const key of [...keysOf('customer_advance_wallet'), ...keysOf('customer_advance_lodging')]) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({
        account_code: DEFAULT_ACCOUNT_MAPPINGS[key].code,
        source: 'default',
      });
    }
  });

  it('billetera: la recarga, el reembolso a saldo y el consumo resuelven la misma cuenta', async () => {
    const { service } = build();
    await service.upsertMapping(1, 'wallet.topup.customer_advance', idOf('280510'));
    for (const key of keysOf('customer_advance_wallet')) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({ account_code: '280510' });
    }
  });

  it('L14: el anticipo de estación (service_deposit) se crea y se drena con la cuenta de la billetera', async () => {
    const { service } = build();
    expect(mappingBalanceGroup('service_deposit.customer_advance')?.id).toBe('customer_advance_wallet');
    expect(canonicalMappingKey('service_deposit.customer_advance')).toBe('wallet.debit.customer_advance');
    await service.upsertMapping(1, 'wallet.debit.customer_advance', idOf('280510'));
    expect(await service.resolveForPosting(1, 'service_deposit.customer_advance')).toMatchObject({
      account_code: '280510',
    });
  });

  it('CxC: el cruce de folio y el castigo SaaS siguen a la canónica remapeada', async () => {
    const { service } = build();
    await service.upsertMapping(1, CXC, idOf('130510'));
    for (const key of ['lodging.folio_settlement.receivable', 'saas_bad_debt.receivable']) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({ account_code: '130510' });
    }
  });

  it('IVA generado: la factura y la declaración no se separan (400 con el texto del grupo)', async () => {
    const { service, base } = build();
    await expect(
      service.bulkUpsertMappings(1, [
        { mapping_key: 'invoice.validated.vat_payable', account_id: idOf('240802') },
        { mapping_key: 'vat.declaration.settled.iva_generated', account_id: idOf('240805') },
      ]),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.stringContaining(
          'Las cuentas del IVA generado se causan y se declaran con la misma cuenta: elige una sola.',
        ),
      }),
    });
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
  });

  it('deriveBalanceGroupRows: las filas propias de los miembros nuevos se ignoran', () => {
    const rows = deriveBalanceGroupRows([
      { mapping_key: 'layaway.completed.customer_advance', code: '280510', origin: 'user' as const },
      { mapping_key: 'layaway.payment.customer_advance', code: '280505', origin: 'user' as const },
      { mapping_key: 'wallet.debit.customer_advance', code: '280505', origin: 'system' as const },
    ]);
    const code = (key: string) => rows.find((r) => r.mapping_key === key)?.code;
    expect(code('layaway.payment.customer_advance')).toBe('280510');
    expect(code('layaway.cancelled.advance')).toBe('280510');
    expect(code('wallet.topup.customer_advance')).toBe('280505');
  });
});

/**
 * u3-10 (Perla, 2026-12-23, importador-universal.md §18.6.1): one opening
 * account. The stock's initial load follows «Apertura: patrimonio».
 */
describe('u3-10 · una sola cuenta de apertura', () => {
  const CANONICAL = 'opening_balance.equity';
  const DERIVED = 'inventory.initial_load.equity';
  const MIGRATION = readFileSync(
    join(__dirname, '../../../../../prisma/migrations/20270606090000_opening_equity_mapping_copy/migration.sql'),
    'utf8',
  );

  it('el grupo tiene solo esas dos llaves y las dos significan lo mismo', () => {
    const group = MAPPING_BALANCE_GROUPS.find((g) => g.id === 'opening_equity')!;
    expect([group.canonical_key, ...group.member_keys]).toEqual([CANONICAL, DERIVED]);
    expect(DEFAULT_ACCOUNT_MAPPINGS[CANONICAL]).toEqual({ code: '370505', description: 'Apertura: patrimonio' });
    expect(DEFAULT_ACCOUNT_MAPPINGS[DERIVED].code).toBe(DEFAULT_ACCOUNT_MAPPINGS[CANONICAL].code);
    expect(SYSTEM_ACCOUNT_MEANINGS['370505']).toMatchObject({ account_type: 'equity', nature: 'credit' });
  });

  it('cambiar la canónica mueve la carga inicial de inventario y la apertura', async () => {
    const { service } = build();
    await service.upsertMapping(1, CANONICAL, idOf('370510'));
    for (const key of [CANONICAL, DERIVED]) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({ account_code: '370510', origin: 'user' });
    }
  });

  it('guardar la de inventario guarda la canónica', async () => {
    const { service, rows } = build();
    await service.upsertMapping(1, DERIVED, idOf('370510'));
    expect(rows.map((r) => [r.mapping_key, r.account_id])).toEqual([[CANONICAL, idOf('370510')]]);
  });

  it('una elección anterior a la migración conserva su cuenta con la fila copiada', async () => {
    const before = [{ mapping_key: DERIVED, code: '370510' }];
    expect(await build(before).service.resolveForPosting(1, DERIVED)).toMatchObject({ account_code: '370505' });
    const { service } = build([...before, { mapping_key: CANONICAL, code: '370510' }]);
    for (const key of [CANONICAL, DERIVED]) {
      expect(await service.resolveForPosting(1, key)).toMatchObject({ account_code: '370510', origin: 'user' });
    }
  });

  it('la migración solo inserta, solo copia elecciones de una persona y no pisa la canónica', () => {
    const sql = MIGRATION.replace(/--[^\n]*/g, '');
    expect(sql).toMatch(/INSERT INTO "accounting_account_mappings"/);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
    expect(sql).toMatch(/"origin" = 'user'/);
    expect(sql).toMatch(/"is_active" = true/);
    expect(sql).toMatch(/NOT EXISTS/);
    expect(sql).toMatch(/"store_id" IS NOT DISTINCT FROM/);
    for (const header of ['DATA IMPACT:', 'Approval:', 'Snapshot:']) expect(MIGRATION).toContain(header);
  });
});
