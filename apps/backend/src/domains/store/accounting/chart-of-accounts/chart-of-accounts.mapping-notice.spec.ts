import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { mappingConceptLabel } from '../account-mappings/account-mapping.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * L19 (r13 H4) — al renombrar una cuenta, el aviso `mapping_notice` lista
 * exactamente los conceptos que el motor contabiliza en ella (lo que devuelve
 * `AccountMappingService.getMappings` en el ámbito fiscal de la petición).
 */
const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);

type MappingRow = {
  mapping_key: string;
  account_id?: number;
  account_code: string;
  effective_account_code?: string;
};

function build(getMappings: jest.Mock) {
  const account = {
    id: 10,
    code: '130505',
    name: 'Clientes',
    level: 4,
    parent_id: 5,
    accounting_entity_id: 25,
    children: [],
  };
  const prisma: any = {
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) => (where.id === 10 ? account : null)),
      update: jest.fn(async ({ data }: any) => ({ ...account, ...data })),
    },
    accounting_entry_lines: { count: jest.fn().mockResolvedValue(0) },
    withholding_concepts: { findMany: jest.fn().mockResolvedValue([]) },
    expense_categories: { findMany: jest.fn().mockResolvedValue([]) },
    categories: { findMany: jest.fn().mockResolvedValue([]) },
    fixed_asset_categories: { findMany: jest.fn().mockResolvedValue([]) },
    products: { count: jest.fn().mockResolvedValue(0) },
    product_variants: { count: jest.fn().mockResolvedValue(0) },
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  return new ChartOfAccountsService(prisma, fiscalScope, { getMappings } as any);
}

const rename = (service: ChartOfAccountsService) =>
  run(() => service.update(10, { name: 'Clientes nacionales' } as any)) as Promise<any>;

describe('ChartOfAccountsService · aviso de mapeos al renombrar (L19)', () => {
  const rows: MappingRow[] = [
    // by id of the account
    { mapping_key: 'invoice.validated.accounts_receivable', account_id: 10, account_code: '130505' },
    // by configured code
    { mapping_key: 'credit_sale.created.accounts_receivable', account_code: '130505' },
    // the engine really uses this account as the equivalent of another code
    { mapping_key: 'ar.write_off.accounts_receivable', account_code: '1305', effective_account_code: '130505' },
    // other accounts: NOT in the notice
    { mapping_key: 'invoice.validated.revenue', account_id: 99, account_code: '413505' },
    { mapping_key: 'payment.received.cash_bank', account_code: '110505' },
  ];
  const expected = [
    'invoice.validated.accounts_receivable',
    'credit_sale.created.accounts_receivable',
    'ar.write_off.accounts_receivable',
  ]
    .sort()
    .map((k) => `«${mappingConceptLabel(k)}»`);

  it('fiscal STORE: lista exactamente los conceptos de las filas de la tienda que usan la cuenta', async () => {
    const getMappings = jest.fn().mockResolvedValue(rows);
    const result = await rename(build(getMappings));
    expect(getMappings).toHaveBeenCalledWith(1);
    expect(result.mapping_notice).toContain('La cuenta 130505 la usan estos conceptos');
    for (const label of expected) expect(result.mapping_notice).toContain(label);
    expect(result.mapping_notice).not.toContain(mappingConceptLabel('invoice.validated.revenue'));
    expect(result.mapping_notice).not.toContain(mappingConceptLabel('payment.received.cash_bank'));
  });

  it('fiscal ORGANIZATION: solo los conceptos que el ámbito de la organización contabiliza en la cuenta', async () => {
    const org_rows: MappingRow[] = [
      { mapping_key: 'payment.received.accounts_receivable', account_id: 10, account_code: '130505' },
      { mapping_key: 'invoice.validated.revenue', account_code: '413505' },
    ];
    const result = await rename(build(jest.fn().mockResolvedValue(org_rows)));
    expect(result.mapping_notice).toContain('La cuenta 130505 la usan este concepto');
    expect(result.mapping_notice).toContain(`«${mappingConceptLabel('payment.received.accounts_receivable')}»`);
    expect(result.mapping_notice).not.toContain(mappingConceptLabel('invoice.validated.revenue'));
    expect(result.mapping_notice).not.toContain(mappingConceptLabel('credit_sale.created.accounts_receivable'));
  });

  it('sin conceptos que la usen: no hay aviso', async () => {
    const result = await rename(
      build(jest.fn().mockResolvedValue([{ mapping_key: 'invoice.validated.revenue', account_code: '413505' }])),
    );
    expect(result.mapping_notice).toBeUndefined();
  });

  it('fiscal STORE con varias tiendas y sin tienda en la petición: avisa que depende de cada tienda', async () => {
    const result = await rename(build(jest.fn().mockRejectedValue(new BadRequestException('x'))));
    expect(result.mapping_notice).toContain('con contabilidad por tienda depende de cada tienda');
  });
});
