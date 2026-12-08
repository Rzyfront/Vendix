/**
 * QUI-1198 r5 H14 · el deploy (`prisma/assert-schema-columns.js`) falla si un
 * índice CONCURRENTLY de la Bandeja quedó INVALID por una construcción
 * interrumpida: el reintento con IF NOT EXISTS lo saltaría en silencio.
 */
// A module (not a global script): its `gate` must not clash with the other
// gate spec's top-level constant.
export {};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const gate = require('../../../prisma/assert-schema-columns.js') as {
  findInvalidIndexes: (
    rows: Array<{ indexname: string; indisvalid: boolean }>,
    required?: string[],
  ) => { failing: string[]; warnings: string[] };
  REQUIRED_VALID_INDEXES: string[];
};

describe('assert-schema-columns: índices CONCURRENTLY válidos (QUI-1198 r5 H14)', () => {
  it('vigila los nueve índices CONCURRENTLY de la Bandeja', () => {
    expect(gate.REQUIRED_VALID_INDEXES).toHaveLength(9);
    expect(gate.REQUIRED_VALID_INDEXES).toContain('crm_messages_email_subject_trgm_idx');
    expect(gate.REQUIRED_VALID_INDEXES).toContain('crm_messages_store_id_channel_direction_created_at_idx');
    expect(gate.REQUIRED_VALID_INDEXES).toContain('users_email_idx');
  });

  it('todos válidos: no falla ni avisa', () => {
    const rows = gate.REQUIRED_VALID_INDEXES.map((indexname) => ({ indexname, indisvalid: true }));
    expect(gate.findInvalidIndexes(rows)).toEqual({ failing: [], warnings: [] });
  });

  it('uno de la lista INVALID: el deploy falla nombrando el índice y cómo reconstruirlo', () => {
    const { failing, warnings } = gate.findInvalidIndexes([
      { indexname: 'crm_messages_store_id_status_created_at_idx', indisvalid: false },
      { indexname: 'users_email_idx', indisvalid: true },
    ]);
    expect(failing).toEqual([
      'índice crm_messages_store_id_status_created_at_idx INVALID (construcción CONCURRENTLY interrumpida): DROP INDEX CONCURRENTLY "crm_messages_store_id_status_created_at_idx" y volver a crearlo',
    ]);
    expect(warnings).toEqual([]);
  });

  it('un índice INVALID ajeno a la lista solo se avisa: el deploy de otras tablas no cambia', () => {
    expect(gate.findInvalidIndexes([{ indexname: 'otro_idx', indisvalid: false }])).toEqual({
      failing: [],
      warnings: ['otro_idx'],
    });
  });
});
