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
  findShortColumns: (
    rows: Array<{ table_name: string; column_name: string; character_maximum_length: number | null }>,
  ) => string[];
  REQUIRED_MIN_COLUMN_LENGTHS: Record<string, number>;
};

describe('assert-schema-columns: largo del asunto (QUI-1198 r7 N4)', () => {
  const subject = (length: number | null) => [
    { table_name: 'crm_messages', column_name: 'subject', character_maximum_length: length },
  ];

  it('exige crm_messages.subject de al menos 998 (migración 20270304090400)', () => {
    expect(gate.REQUIRED_MIN_COLUMN_LENGTHS).toEqual({ 'crm_messages.subject': 998 });
  });

  it('la columna todavía en VARCHAR(200) hace fallar el deploy y dice cuánto mide', () => {
    expect(gate.findShortColumns(subject(200))).toEqual([
      'columna crm_messages.subject mide 200, el código espera al menos 998',
    ]);
  });

  it('998, más o sin límite: pasa; una columna ausente la reporta REQUIRED_COLUMNS, no esta regla', () => {
    expect(gate.findShortColumns(subject(998))).toEqual([]);
    expect(gate.findShortColumns(subject(2000))).toEqual([]);
    expect(gate.findShortColumns(subject(null))).toEqual([]);
    expect(gate.findShortColumns([])).toEqual([]);
  });
});

describe('assert-schema-columns: índices CONCURRENTLY válidos (QUI-1198 r5 H14)', () => {
  it('vigila los índices CONCURRENTLY de la Bandeja y del usuario de WhatsApp', () => {
    expect(gate.REQUIRED_VALID_INDEXES).toHaveLength(11);
    expect(gate.REQUIRED_VALID_INDEXES).toContain('store_users_store_id_whatsapp_username_key');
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
