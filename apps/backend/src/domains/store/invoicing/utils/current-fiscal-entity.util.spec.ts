import {
  currentFiscalEntityId,
  isNoteSourceEntityOfStore,
} from './current-fiscal-entity.util';

/**
 * QUI-1451 — una factura anterior al cambio se reenvía y se corrige con una nota
 * después de pasar al modo de la organización. NIT inventados.
 */
const entities = [
  { id: 10, organization_id: 1, store_id: 5, scope: 'STORE', fiscal_scope: 'STORE', tax_id: '900111222', dian_configurations: [] },
  { id: 11, organization_id: 1, store_id: 6, scope: 'STORE', fiscal_scope: 'STORE', tax_id: '800333444', dian_configurations: [] },
  { id: 20, organization_id: 1, store_id: null, scope: 'ORGANIZATION', fiscal_scope: 'ORGANIZATION', tax_id: '900111222', dian_configurations: [] },
];
const client = (fiscal_scope: string) => ({
  organizations: { findUnique: async () => ({ fiscal_scope }) },
  accounting_entities: {
    findUnique: async ({ where }: any) => entities.find((e) => e.id === where.id) ?? null,
    findFirst: async ({ where }: any) =>
      entities.find((e) => (where.id ? e.id === where.id : e.store_id === null)) ?? null,
    findMany: async () => entities,
  },
});
const current = (mode: string, accounting_entity_id: number) =>
  currentFiscalEntityId(client(mode), { organization_id: 1, accounting_entity_id });

describe('currentFiscalEntityId', () => {
  it('tras el cambio, un documento de la tienda usa la numeración de la organización', async () => {
    expect(await current('ORGANIZATION', 10)).toBe(20);
  });

  it('en modo por tienda nada cambia', async () => {
    expect(await current('STORE', 10)).toBe(10);
  });

  it('nunca pasa a la organización un documento con otro NIT', async () => {
    expect(await current('ORGANIZATION', 11)).toBe(11);
  });
});

describe('isNoteSourceEntityOfStore', () => {
  const canCorrect = (mode: string, store_id: number, source_entity_id: number) =>
    isNoteSourceEntityOfStore(client(mode), {
      organization_id: 1,
      store_id,
      source_entity_id,
      current_entity_id: 20,
    });

  it('la tienda corrige su factura anterior al cambio', async () => {
    expect(await canCorrect('ORGANIZATION', 5, 10)).toBe(true);
  });

  it('no corrige la de otra tienda ni la de otro NIT', async () => {
    expect(await canCorrect('ORGANIZATION', 6, 10)).toBe(false);
    expect(await canCorrect('ORGANIZATION', 6, 11)).toBe(false);
  });
});
