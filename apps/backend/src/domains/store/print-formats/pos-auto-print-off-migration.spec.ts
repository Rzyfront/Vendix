import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  SYSTEM_PRINT_TEMPLATES,
  seedDefinitionFor,
} from '../../../../prisma/seeds/print-templates.seed';

/**
 * pos-venta-completada R5 b — contrato estático de la migración que apaga la
 * impresión automática del ticket POS y la FE POS en todas las tiendas. Solo
 * `jsonb_set` de `paper.auto_print`, solo esos dos tipos, idempotente.
 */
const NAME = '20270306090000_pos_print_formats_auto_print_off';
const sql = readFileSync(
  resolve(__dirname, `../../../../prisma/migrations/${NAME}/migration.sql`),
  'utf8',
);
const executable = sql.replace(/--[^\n]*/g, '');
const statements = executable
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);

describe(`migration ${NAME}`, () => {
  it('declara su impacto y nunca borra, trunca, altera ni hace cascada', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(executable).not.toMatch(/\b(?:DROP|TRUNCATE|DELETE|ALTER|INSERT)\b/i);
    expect(executable).not.toMatch(/CASCADE/i);
  });

  it('actualiza plantillas y formatos personalizados de las tiendas, en ese orden', () => {
    expect(statements).toHaveLength(2);
    const tables = (executable.match(/UPDATE\s+(\w+)/gi) ?? []).map((u) => u.split(/\s+/)[1]);
    expect(tables).toEqual(['print_templates', 'store_print_format_configs']);
  });

  it('cada UPDATE solo toca ticket POS y FE POS, solo la llave paper.auto_print a false, y es idempotente', () => {
    for (const statement of statements) {
      expect(statement).toMatch(/WHERE\s+format_type\s+IN\s+\('pos_sale_ticket',\s*'pos_electronic_invoice'\)/);
      expect(statement).toMatch(/jsonb_set\(\w+::jsonb, '\{paper,auto_print\}', 'false'::jsonb, true\)/);
      expect(statement).toMatch(/jsonb_typeof\(\w+::jsonb -> 'paper'\) = 'object'/);
      expect(statement).toMatch(/-> 'auto_print'\) IS DISTINCT FROM 'false'::jsonb/);
      // Ningún otro campo del JSON se reescribe.
      expect(statement.match(/jsonb_set/g)).toHaveLength(1);
      expect(statement).not.toMatch(/auto_print_after_pos_sale|dispatch_ticket|kitchen_ticket/);
    }
  });

  it('los overrides NULL no se tocan (heredan de la plantilla)', () => {
    expect(statements[1]).toMatch(/overrides IS NOT NULL/);
  });

  it('R5 a: el seed siembra ticket y FE POS con auto_print=false y no toca los demás formatos', () => {
    for (const tpl of SYSTEM_PRINT_TEMPLATES) {
      const seeded = seedDefinitionFor(tpl);
      if (tpl.format_type === 'pos_sale_ticket' || tpl.format_type === 'pos_electronic_invoice') {
        expect(seeded.paper.auto_print).toBe(false);
        expect({ ...seeded, paper: { ...seeded.paper, auto_print: undefined } }).toEqual({
          ...tpl.definition,
          paper: { ...tpl.definition.paper, auto_print: undefined },
        });
      } else {
        expect(seeded).toBe(tpl.definition);
      }
    }
    expect(SYSTEM_PRINT_TEMPLATES.some((t) => t.format_type === 'pos_electronic_invoice')).toBe(true);
  });
});
