import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Static contract of the QUI-458 data migration (decision 13A): existing rows of
 * `marketing_ad_image_generator` get the prompt_template that #1587 put in the
 * seed, but only while the stored text is still exactly a seed-written text.
 * Nothing here touches a database.
 */
const MIGRATION = '20270123100000_qui458_marketing_ad_image_prompt_refresh';
const sql = readFileSync(
  resolve(
    __dirname,
    `../../../../prisma/migrations/${MIGRATION}/migration.sql`,
  ),
  'utf8',
);
const executable = sql.replace(/^--.*$/gm, '').trim();
const literals = new Map(
  [...executable.matchAll(/\$(\w+)\$([\s\S]*?)\$\1\$/g)].map((m) => [
    m[1],
    m[2],
  ]),
);
const skeleton = executable.replace(/\$(\w+)\$[\s\S]*?\$\1\$/g, '<$1>');

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * SHA-256 (UTF-8) of every prompt_template the seed ever wrote for the key, taken
 * verbatim from git: `git show <commit>:apps/backend/prisma/seeds/ai-engine-apps.seed.ts`.
 * 293d6b6d7 is the text right before #1587 (identical at 922a8a976^).
 */
const OLD_SEED_TEXTS = {
  seed_293d6b6d7: {
    sha256: 'f65262d7221accb20359da3413db5551f3134f2ea0a1b7bb2eb497e483b401b6',
    bytes: 1153,
  },
  seed_13b76d0e7: {
    sha256: '70dc0aa0255173ba2b111356614acc6405a563ea1d3a6e8baae8ac168802b541',
    bytes: 908,
  },
  seed_75c37aae6: {
    sha256: '765efc28c791ec7f3e907a3c889f6866a157088329f9b2c947d028b6b711e06d',
    bytes: 777,
  },
} as const;

/**
 * prompt_template the seed writes for `key`, read from the seed source. Importing
 * the seed would make ts-jest type-check the whole generated Prisma client (OOM on
 * a 16 GB dev machine), so the template literal is sliced from the file instead.
 * The literal must carry no `${}` nor backslash escapes, so its source text is
 * exactly the runtime string the seed stores.
 */
function seededPromptTemplate(key: string): string {
  const seed = readFileSync(
    resolve(__dirname, '../../../../prisma/seeds/ai-engine-apps.seed.ts'),
    'utf8',
  );
  const app = seed.indexOf(`key: '${key}'`);
  const nextApp = seed.indexOf(`key: '`, app + 1);
  const open = seed.indexOf('prompt_template: `', app);
  if (app < 0 || open < 0 || (nextApp >= 0 && open > nextApp)) {
    throw new Error(`prompt_template of ${key} not found in the seed`);
  }
  const start = open + 'prompt_template: `'.length;
  const text = seed.slice(start, seed.indexOf('`', start));
  if (text.includes('${') || text.includes('\\')) {
    throw new Error(
      `prompt_template of ${key} is not a plain template literal`,
    );
  }
  return text;
}

describe(`migration ${MIGRATION}`, () => {
  it('declares its data impact and never alters schema, deletes, truncates or cascades', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(skeleton).not.toMatch(
      /\b(?:DROP|TRUNCATE|DELETE|INSERT|ALTER|CREATE)\b/i,
    );
    expect(skeleton).not.toMatch(/CASCADE/i);
  });

  it('is one UPDATE of prompt_template on the marketing_ad_image_generator row, only while it holds a seed text', () => {
    expect(skeleton).toBe(
      [
        'UPDATE "ai_engine_applications"',
        'SET "prompt_template" = <qui458_new>,',
        '    "updated_at" = NOW()',
        `WHERE "key" = 'marketing_ad_image_generator'`,
        '  AND "prompt_template" IN (',
        '    <seed_293d6b6d7>,',
        '    <seed_13b76d0e7>,',
        '    <seed_75c37aae6>',
        '  );',
      ].join('\n'),
    );
  });

  it('writes exactly the prompt_template the seed creates for marketing_ad_image_generator', () => {
    expect(literals.get('qui458_new')).toBe(
      seededPromptTemplate('marketing_ad_image_generator'),
    );
  });

  it('matches the literal pre-#1587 seed text (922a8a976^) and the two earlier seed texts, byte for byte', () => {
    for (const [tag, expected] of Object.entries(OLD_SEED_TEXTS)) {
      const text = literals.get(tag);
      expect({
        tag,
        sha256: text && sha256(text),
        bytes: text && Buffer.byteLength(text, 'utf8'),
      }).toEqual({
        tag,
        ...expected,
      });
    }
    // Readable anchor of the pre-#1587 rule that #1587 replaced.
    expect(literals.get('seed_293d6b6d7')).toContain(
      '- Si hay un QR seleccionado (inventario SI), no intentes dibujarlo ni recrearlo; deja una zona limpia para componerlo despues como overlay exacto.\n',
    );
  });

  it('is idempotent: the new text is none of the texts it matches, so a re-run changes no row', () => {
    const next = literals.get('qui458_new') as string;

    expect(next).toContain(
      '- Nunca dibujes codigos QR, codigos de barras ni rotulos que apunten a un QR',
    );
    expect(next).toContain(
      'el inventario indica la esquina y el tamano exactos del overlay',
    );
    for (const tag of Object.keys(OLD_SEED_TEXTS)) {
      expect(literals.get(tag)).not.toBe(next);
    }
  });
});
