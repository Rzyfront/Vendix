import {
  declaredEntityIds,
  entityIdFilter,
  undocumentedSaleDeclaredElsewhere,
} from './declared-entities.util';

/**
 * QUI-1451 — la declaración de la organización incluye las facturas y notas que
 * quedaron en la entidad de una tienda con el mismo NIT. NIT inventados.
 */
const entity = (id: number, tax_id: string) => ({
  id,
  organization_id: 1,
  tax_id,
  dian_configurations: [],
});
const ENTITIES = [entity(20, '900111222'), entity(10, '900111222'), entity(11, '800333444')];
const PERIOD = {
  period_start: new Date('2027-02-01T00:00:00Z'),
  period_end: new Date('2027-02-28T23:59:59Z'),
};

function setup(declared: number[] = []) {
  const client = {
    accounting_entities: {
      findFirst: jest.fn(async ({ where }: any) => ENTITIES.find((e) => e.id === where.id)),
      findMany: jest.fn(async () => ENTITIES),
    },
    tax_declaration_drafts: {
      findMany: jest.fn(async (_args: any) =>
        declared.map((accounting_entity_id) => ({ accounting_entity_id })),
      ),
    },
  };
  const ids = (fiscal_scope: string, accounting_entity_id: number) =>
    declaredEntityIds(client as any, {
      organization_id: 1,
      accounting_entity_id,
      fiscal_scope,
      declaration_type: 'vat',
      ...PERIOD,
    });
  return { client, ids };
}

describe('declaredEntityIds', () => {
  it('en modo organización suma las tiendas del mismo NIT, nunca las de otro', async () => {
    expect(await setup().ids('ORGANIZATION', 20)).toEqual([20, 10]);
  });

  it('en modo por tienda declara solo lo suyo, sin consultar nada', async () => {
    const { client, ids } = setup();
    expect(await ids('STORE', 10)).toEqual([10]);
    expect(client.accounting_entities.findFirst).not.toHaveBeenCalled();
  });

  it('no declara dos veces lo que la tienda ya presentó en ese periodo', async () => {
    const { client, ids } = setup([10]);
    expect(await ids('ORGANIZATION', 20)).toEqual([20]);
    expect(client.tax_declaration_drafts.findMany.mock.calls[0][0].where).toMatchObject({
      declaration_type: 'vat',
      status: { in: ['approved', 'submitted', 'accepted', 'paid'] },
      period_start: { lte: PERIOD.period_end },
      period_end: { gte: PERIOD.period_start },
    });
  });
});

describe('undocumentedSaleDeclaredElsewhere', () => {
  const BEFORE = new Date('2027-02-05T15:00:00Z');
  const AFTER = new Date('2027-02-20T15:00:00Z');
  const change = (previous_value: string, new_value: string, day: string) => ({
    previous_value,
    new_value,
    changed_at: new Date(`2027-02-${day}T05:00:00Z`),
  });
  const BOOKS = [
    { id: 20, store_id: null },
    { id: 10, store_id: 1 },
  ];
  const read = (accounting_entity_id: number, declared: number[], changes: object[]) => {
    const { client } = setup(declared);
    return undocumentedSaleDeclaredElsewhere(
      {
        ...client,
        accounting_entities: {
          ...client.accounting_entities,
          findMany: jest.fn(async ({ where }: any) =>
            where.id?.in ? BOOKS.filter((book) => where.id.in.includes(book.id)) : ENTITIES,
          ),
        },
        fiscal_scope_audit_log: { findMany: async () => changes },
      } as any,
      { organization_id: 1, accounting_entity_id, declaration_type: 'vat', ...PERIOD },
    );
  };
  const up = change('STORE', 'ORGANIZATION', '10');

  it('la organización no repite lo que la tienda ya declaró antes del cambio', async () => {
    const declared = await read(20, [10], [up]);
    expect(declared(1, BEFORE)).toBe(true);
    // Lo posterior es de la organización, y otra tienda no ha declarado.
    expect(declared(1, AFTER)).toBe(false);
    expect(declared(2, BEFORE)).toBe(false);
  });

  it('de vuelta, la tienda no repite lo que declaró la organización', async () => {
    const declared = await read(10, [20], [
      change('STORE', 'ORGANIZATION', '01'),
      change('ORGANIZATION', 'STORE', '10'),
    ]);
    expect(declared(1, BEFORE)).toBe(true);
    expect(declared(1, AFTER)).toBe(false);
  });

  it('sin declaración presentada, o sin cambio de modo, se declara todo', async () => {
    expect((await read(20, [], [up]))(1, BEFORE)).toBe(false);
    expect((await read(20, [10], []))(1, BEFORE)).toBe(false);
  });
});

it('una sola entidad se filtra como siempre', () => {
  expect(entityIdFilter([7])).toBe(7);
  expect(entityIdFilter([7, 8])).toEqual({ in: [7, 8] });
});
