import { readFileSync } from 'fs';
import { join } from 'path';
import { buildMappingKeyCatalog } from './account-mapping.service';

/**
 * r7 H6 — Como contador, quiero encontrar en Mapeos todo concepto que el motor
 * contabiliza (C2): cada clave de `/keys` cae en un grupo de la pantalla. Una
 * clave sin grupo no se lista, pero sí cuenta en el aviso de Partidas por
 * Clasificar. Contrato con `mapping-groups.ts` del frontend (se lee como texto,
 * igual que los specs de migraciones leen su SQL).
 */
describe('Mapeos · toda clave del catálogo tiene grupo en la pantalla (r7 H6)', () => {
  const groups_file = join(
    __dirname,
    '../../../../../../frontend/src/app/private/modules/store/accounting/components/shared/mapping-groups.ts',
  );
  const source = readFileSync(groups_file, 'utf8');
  const prefixes = [...source.matchAll(/prefixes:\s*\[([\s\S]*?)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/'([^']+)'/g)].map((p) => p[1]),
  );

  it('lee los prefijos de los grupos', () => {
    expect(prefixes).toContain('installment_payment.');
    expect(prefixes.length).toBeGreaterThan(20);
  });

  // QUI-1249: la organización de plataforma lista además las `saas_*`.
  it.each([
    ['un comercio', false],
    ['la plataforma (incluye saas_*)', true],
  ])('ninguna clave de /keys queda sin grupo para %s', (_name, is_platform) => {
    const keys = buildMappingKeyCatalog(is_platform, true).map((entry) => entry.key);
    expect(keys.some((key) => key.startsWith('saas_'))).toBe(is_platform);
    const orphans = keys.filter((key) => !prefixes.some((prefix) => key.startsWith(prefix)));
    expect(orphans).toEqual([]);
  });
});
