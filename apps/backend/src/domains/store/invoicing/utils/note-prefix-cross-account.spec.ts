import {
  checkNotePrefix,
  derivedInternalSeriesPrefixes,
  pickInternalSeriesPrefix,
} from './resolution-selection.util';

/**
 * QUI-1431 · Una tienda demo (organización 94, entidad 5, tienda 138) emite con
 * el NIT de la plataforma, igual que Super Admin (organización 1, entidad 1).
 */
const PLATFORM_NIT = '902056589';

type Entity = {
  id: number;
  organization_id: number;
  tax_id: string | null;
  nit?: string;
};
type Series = {
  id: number;
  accounting_entity_id: number;
  organization_id: number;
  document_type: string;
  prefix: string;
};

const DEMO: Entity = { id: 5, organization_id: 94, tax_id: '800111222', nit: PLATFORM_NIT };
const PLATFORM: Entity = { id: 1, organization_id: 1, tax_id: PLATFORM_NIT };
const OWN_NIT: Entity = { id: 9, organization_id: 95, tax_id: '901777888' };

const series = (over: Partial<Series> = {}): Series => ({
  id: 70,
  accounting_entity_id: 1,
  organization_id: 1,
  document_type: 'credit_note',
  prefix: 'NCVS',
  ...over,
});

function clientWith(entities: Entity[], rows: Series[]) {
  const shape = (e: Entity) => ({
    ...e,
    dian_configurations: e.nit ? [{ nit: e.nit }] : [],
  });
  const matches = (r: Series, where: any): boolean => {
    const entity = where.accounting_entity_id;
    if (entity?.in ? !entity.in.includes(r.accounting_entity_id) : entity !== undefined && entity !== r.accounting_entity_id) {
      return false;
    }
    if (where.organization_id !== undefined && where.organization_id !== r.organization_id) return false;
    if (where.document_type !== undefined && where.document_type !== r.document_type) return false;
    if (typeof where.prefix === 'string') return where.prefix === r.prefix;
    if (where.prefix?.in) {
      return where.prefix.in.some((p: string) => p.toUpperCase() === r.prefix.toUpperCase());
    }
    return true;
  };
  return {
    accounting_entities: {
      findFirst: async ({ where }: any) => {
        const e = entities.find((x) => x.id === where.id);
        return e ? shape(e) : null;
      },
      findMany: async ({ where }: any) =>
        entities
          .map(shape)
          .filter((e) =>
            where.OR
              ? where.OR.some((c: any) =>
                  c.tax_id
                    ? (e.tax_id ?? '').startsWith(c.tax_id.startsWith)
                    : e.dian_configurations.some((d) =>
                        d.nit.startsWith(c.dian_configurations.some.nit.startsWith),
                      ),
                )
              : e.organization_id === where.organization_id,
          ),
    },
    invoice_resolutions: {
      findFirst: async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null,
      findMany: async ({ where }: any) => rows.filter((r) => matches(r, where)),
    },
  };
}

const pick = (client: any, entity: Entity, over: Record<string, unknown> = {}) =>
  pickInternalSeriesPrefix(client, {
    accounting_entity_id: entity.id,
    document_type: 'credit_note',
    default_prefix: 'NCVS',
    scope: {
      store_id: 138,
      organization_entity: false,
      sole_store_of_entity: true,
      organization_id: entity.organization_id,
    },
    ...over,
  });

describe('QUI-1431 · prefijo de notas entre cuentas con el mismo NIT', () => {
  const derived = derivedInternalSeriesPrefixes('credit_note', 138);

  describe('prefijo por defecto', () => {
    it('Super Admin ya usa NCVS: la tienda demo recibe otro, sin exponer el id ajeno', async () => {
      const client = clientWith([DEMO, PLATFORM], [series()]);
      await expect(pick(client, DEMO)).resolves.toEqual({
        prefix: derived[0],
        derived: true,
        occupying_id: null,
      });
    });

    it('el derivado tampoco repite uno que esa cuenta ya usa', async () => {
      const client = clientWith([DEMO, PLATFORM], [series(), series({ id: 71, prefix: derived[0] })]);
      await expect(pick(client, DEMO)).resolves.toMatchObject({ prefix: derived[1] });
    });

    it.each([
      ['debit_note', 'NDVS'],
      ['support_adjustment_note', 'NASVS'],
      ['equivalent_adjustment_note', 'NAEVS'],
    ])('aplica igual a %s (%s)', async (document_type, default_prefix) => {
      const client = clientWith([DEMO, PLATFORM], [series({ document_type, prefix: default_prefix })]);
      await expect(pick(client, DEMO, { document_type, default_prefix })).resolves.toMatchObject({
        prefix: derivedInternalSeriesPrefixes(document_type, 138)[0],
        derived: true,
      });
    });

    it('Super Admin usa otro prefijo: la tienda demo conserva NCVS', async () => {
      const client = clientWith([DEMO, PLATFORM], [series({ prefix: 'NCPL' })]);
      await expect(pick(client, DEMO)).resolves.toEqual({
        prefix: 'NCVS',
        derived: false,
        occupying_id: null,
      });
    });

    it('una tienda con NIT propio sigue abriendo NCVS aunque Super Admin lo use', async () => {
      const client = clientWith([OWN_NIT, PLATFORM], [series()]);
      await expect(pick(client, OWN_NIT)).resolves.toEqual({
        prefix: 'NCVS',
        derived: false,
        occupying_id: null,
      });
    });
  });

  describe('aviso al crear la serie a mano', () => {
    const check = (client: any, entity: Entity, over: Record<string, unknown> = {}) =>
      checkNotePrefix(client, {
        accounting_entity_id: entity.id,
        document_type: 'credit_note',
        prefix: 'NCVS',
        store_id: 138,
        ...over,
      });
    const FREE = { used_elsewhere: false, suggested_prefix: null };

    it('avisa y propone un prefijo libre, sin importar mayúsculas ni espacios', async () => {
      const client = clientWith([DEMO, PLATFORM], [series()]);
      await expect(check(client, DEMO, { prefix: ' ncvs ' })).resolves.toEqual({
        used_elsewhere: true,
        suggested_prefix: derived[0],
      });
    });

    it('avisa también a Super Admin cuando el prefijo lo usa una tienda demo', async () => {
      const client = clientWith(
        [DEMO, PLATFORM],
        [series({ accounting_entity_id: 5, organization_id: 94 })],
      );
      await expect(check(client, PLATFORM, { store_id: null })).resolves.toEqual({
        used_elsewhere: true,
        suggested_prefix: derivedInternalSeriesPrefixes('credit_note', PLATFORM.id)[0],
      });
    });

    it('no avisa con NIT propio, prefijo libre, otro tipo de nota ni en facturas', async () => {
      const client = clientWith([DEMO, PLATFORM, OWN_NIT], [series()]);
      await expect(check(client, OWN_NIT)).resolves.toEqual(FREE);
      await expect(check(client, DEMO, { prefix: 'NCVE' })).resolves.toEqual(FREE);
      await expect(check(client, DEMO, { document_type: 'debit_note' })).resolves.toEqual(FREE);
      await expect(check(client, DEMO, { document_type: 'sales_invoice' })).resolves.toEqual(FREE);
    });

    it('su propia serie no la hace avisar', async () => {
      const client = clientWith(
        [DEMO, PLATFORM],
        [series({ accounting_entity_id: 5, organization_id: 94 })],
      );
      await expect(check(client, DEMO)).resolves.toEqual(FREE);
    });
  });
});
