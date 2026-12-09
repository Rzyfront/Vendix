import { readFileSync } from 'fs';
import { resolve } from 'path';
import { PRINT_FORMAT_TYPES } from './print-format.enum';

/**
 * QUI-1199 r8 H27 · the TypeScript list of print formats is the Prisma enum.
 * A value only in TypeScript would reach Postgres and fail on insert; a value
 * only in Prisma would be unreachable from the API (the route pipe rejects it).
 */
function prismaEnumValues(name: string): string[] {
  const schema = readFileSync(resolve(__dirname, '../../../../../prisma/schema.prisma'), 'utf8');
  const block = new RegExp(`enum ${name} \\{([\\s\\S]*?)\\n\\}`).exec(schema);
  if (!block) throw new Error(`enum ${name} not found in schema.prisma`);
  return block[1]
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, '').trim())
    .filter((line) => /^[a-z_]+$/.test(line));
}

describe('PRINT_FORMAT_TYPES (QUI-1199 r8 H27)', () => {
  it('has exactly the values of the Prisma print_format_type_enum', () => {
    expect([...PRINT_FORMAT_TYPES].sort()).toEqual(prismaEnumValues('print_format_type_enum').sort());
  });

  it('has no duplicates', () => {
    expect(new Set(PRINT_FORMAT_TYPES).size).toBe(PRINT_FORMAT_TYPES.length);
  });
});
