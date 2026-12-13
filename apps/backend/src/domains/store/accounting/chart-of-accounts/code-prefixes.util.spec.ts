import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { QueryAccountDto } from './dto/query-account.dto';
import { codePrefixesWhere } from './code-prefixes.util';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * r2 H3 — selectors that only accept some PUC classes (expense category:
 * 5/6/7; fixed-asset category: 1592/1597/5160…) ask the server to filter by
 * code prefix, so the first page and `total` are those of the allowed accounts
 * instead of 5 cash accounts filtered to nothing on the client.
 */
describe('code_prefixes en el listado del PUC (r2 H3)', () => {
  const parse = (raw: Record<string, unknown>) => {
    const dto = plainToInstance(QueryAccountDto, raw);
    return { dto, errors: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }) };
  };

  it('acepta una lista separada por comas de prefijos numéricos', () => {
    const { dto, errors } = parse({ code_prefixes: '5, 6,7' });
    expect(errors).toHaveLength(0);
    expect(dto.code_prefixes).toEqual(['5', '6', '7']);
  });

  it('rechaza prefijos que no son dígitos', () => {
    const { errors } = parse({ code_prefixes: '5,abc' });
    expect(errors.map((e) => e.property)).toContain('code_prefixes');
  });

  it('arma un OR de startsWith y no filtra sin prefijos', () => {
    expect(codePrefixesWhere(['5', '1592'])).toEqual({
      OR: [{ code: { startsWith: '5' } }, { code: { startsWith: '1592' } }],
    });
    expect(codePrefixesWhere(undefined)).toBeNull();
    expect(codePrefixesWhere([])).toBeNull();
  });

  it('r3 H8/H10: «!prefijo» excluye dentro de lo permitido', () => {
    const { dto, errors } = parse({ code_prefixes: '5,6,7,!54,!59' });
    expect(errors).toHaveLength(0);
    expect(dto.code_prefixes).toEqual(['5', '6', '7', '!54', '!59']);
    expect(parse({ code_prefixes: '!!5' }).errors.map((e) => e.property)).toContain('code_prefixes');
    expect(codePrefixesWhere(['41', '42', '!4175'])).toEqual({
      OR: [{ code: { startsWith: '41' } }, { code: { startsWith: '42' } }],
      NOT: [{ code: { startsWith: '4175' } }],
    });
  });
});

describe('ChartOfAccountsService.findAllPaginated · code_prefixes (r2 H3)', () => {
  const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
  const build = () => {
    const prisma: any = {
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const fiscalScope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
    };
    return { service: new ChartOfAccountsService(prisma, fiscalScope, { getMappings: jest.fn().mockResolvedValue([]) } as any), prisma };
  };

  it('el filtro llega a la consulta y al conteo, combinado con la búsqueda', async () => {
    const { service, prisma } = build();
    await RequestContextService.run(CTX, () =>
      service.findAllPaginated({ search: 'luz', code_prefixes: ['5', '6'], limit: 5 } as any),
    );
    const where = prisma.chart_of_accounts.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { OR: [{ code: { startsWith: '5' } }, { code: { startsWith: '6' } }] },
    ]);
    expect(where.OR).toHaveLength(2); // search code/name
    expect(prisma.chart_of_accounts.count.mock.calls[0][0].where).toEqual(where);
  });

  it('la hidratación por ids ignora los prefijos', async () => {
    const { service, prisma } = build();
    await RequestContextService.run(CTX, () =>
      service.findAllPaginated({ ids: [9], code_prefixes: ['5'] } as any),
    );
    const where = prisma.chart_of_accounts.findMany.mock.calls[0][0].where;
    expect(where.AND).toBeUndefined();
    expect(where.id).toEqual({ in: [9] });
  });
});
