import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { QueryAccountDto } from './dto/query-account.dto';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * r13 H1 — the super-admin Mapeos override picker sends `code_prefixes`; the
 * global ValidationPipe uses `forbidNonWhitelisted`, so the DTO must declare it
 * or the picker gets a 400 and shows no account.
 */
describe('Super-admin chart of accounts · code_prefixes (r13 H1)', () => {
  const parse = (raw: Record<string, unknown>) => {
    const dto = plainToInstance(QueryAccountDto, raw);
    return { dto, errors: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }) };
  };

  it('el DTO acepta code_prefixes (lista, exclusiones) y rechaza basura', () => {
    const ok = parse({ code_prefixes: '41,42,!4175' });
    expect(ok.errors).toHaveLength(0);
    expect(ok.dto.code_prefixes).toEqual(['41', '42', '!4175']);
    expect(parse({ code_prefixes: '5,abc' }).errors.map((e) => e.property)).toContain(
      'code_prefixes',
    );
  });

  const build = () => {
    const prisma: any = {
      withoutScope: () => ({
        chart_of_accounts: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
      }),
    };
    const db = prisma.withoutScope();
    prisma.withoutScope = () => db;
    const platform: any = {
      requirePlatformContext: jest
        .fn()
        .mockResolvedValue({ organization_id: 1, accounting_entity_id: 5 }),
    };
    return { service: new ChartOfAccountsService(prisma, platform), db };
  };

  it('el filtro llega a la consulta y al conteo, junto con la búsqueda', async () => {
    const { service, db } = build();
    await service.findAll({ search: 'luz', code_prefixes: ['5', '6'], limit: 5 } as any);
    const where = db.chart_of_accounts.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { OR: [{ code: { startsWith: '5' } }, { code: { startsWith: '6' } }] },
    ]);
    expect(where.OR).toHaveLength(2);
    expect(where.organization_id).toBe(1);
    expect(db.chart_of_accounts.count.mock.calls[0][0].where).toEqual(where);
  });

  it('la hidratación por ids ignora los prefijos', async () => {
    const { service, db } = build();
    await service.findAll({ ids: [9], code_prefixes: ['5'] } as any);
    const where = db.chart_of_accounts.findMany.mock.calls[0][0].where;
    expect(where.AND).toBeUndefined();
    expect(where.id).toEqual({ in: [9] });
  });

  it('sin code_prefixes la consulta es la de siempre', async () => {
    const { service, db } = build();
    await service.findAll({ search: 'luz' } as any);
    expect(db.chart_of_accounts.findMany.mock.calls[0][0].where.AND).toBeUndefined();
  });
});
