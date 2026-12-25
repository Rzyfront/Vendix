import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { scanPermissionDecorators } from '../../testing/permission-decorator-scan';

/**
 * GUARD DE CI (QUI-1393) — job «Backend Guard Specs».
 *
 * La pantalla de permisos de un rol se arma con el catálogo escrito a mano del
 * frontend. Este guard frena si un permiso del seed no está clasificado o si
 * uno marcado «solo ver» protege algo que no es una lectura.
 */
interface CatalogPlace {
  module: string;
  theme: string;
  entry: {
    name: string;
    label: string;
    viewOnly: boolean;
    sensitive: boolean;
  };
}
interface Catalog {
  PERMISSION_THEMES: ReadonlyArray<{
    module: string;
    theme: string;
    permissions: CatalogPlace['entry'][];
  }>;
}

const CATALOG_PATH =
  'apps/frontend/src/app/shared/constants/permission-catalog';
const SKILL = 'skills/vendix-permissions/SKILL.md, paso f';

/** POST que solo calculan, validan o muestran un ejemplo: no guardan nada. */
const REVIEWED_POSTS = new Set([
  '/store/orders/:orderId/flow/refund/preview',
  '/store/orders/purchase-orders/cost-preview',
  '/store/orders/purchase-orders/new-item-conflicts',
  '/store/kitchen-fire/preview',
  '/store/brands/:id/products/preview',
  '/store/dispatch-notes/from-orders/validate',
  '/store/promotions/validate-code',
  '/store/accounting/bank-reconciliation/transactions/import/preview',
  '/store/print-formats/:formatType/preview',
  '/store/email-template-library/preview',
  '/store/email-template-library/:id/preview',
  '/store/templates/variables/sample',
  '/store/templates/variables/validate',
  '/organization/domains/validate-hostname',
  '/store/invoicing/profiles/:id/preview',
  '/organization/withholding-tax/calculate',
  '/store/taxes/ica/calculate',
  '/organization/taxes/ica/calculate',
  '/superadmin/subscriptions/fiscal/profiles/:id/preview',
]);

/** Abren un archivo adjunto o una plantilla vacía; no exportan datos en masa. */
const REVIEWED_DOWNLOADS = new Set([
  '/store/record-documents/purchase_order/:id/files/:fileId/download',
  '/store/record-documents/supplier/:id/files/:fileId/download',
  '/store/record-documents/expense/:id/files/:fileId/download',
  '/store/inventory/adjustments/bulk/template/download',
  '/store/official-fiscal/documents/:id/download',
  '/store/documents/files/:id/download',
]);
const DOWNLOAD = /export|download|\.zip|xlsx|csv|flat-?file/i;

describe('guard de CI · catálogo de permisos (QUI-1393)', () => {
  let places: CatalogPlace[];
  let rows: Map<string, { path: string; method: string }>;
  let routes: Map<string, Set<string>>;

  beforeAll(async () => {
    const repo = resolve(__dirname, '../../../../..');
    // Read at runtime: the backend has no build dependency on the frontend.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const catalog = require(
      resolve(repo, CATALOG_PATH, 'permission-catalog.ts'),
    ) as Catalog;
    places = catalog.PERMISSION_THEMES.flatMap(
      ({ module, theme, permissions }) =>
        permissions.map((entry) => ({ module, theme, entry })),
    );

    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    rows = new Map(
      fake.permissions.map((row) => [
        row.name as string,
        { path: row.path as string, method: row.method as string },
      ]),
    );

    routes = new Map();
    for (const use of scanPermissionDecorators(resolve(__dirname, '../..'))
      .uses) {
      const found = routes.get(use.name) ?? new Set<string>();
      use.routes.forEach((route) => found.add(route));
      routes.set(use.name, found);
    }
  });

  it('clasifica todos los permisos del seed, una sola vez y sin sobrantes', () => {
    const names = places.map(({ entry }) => entry.name);
    const classified = new Set(names);
    expect(rows.size).toBeGreaterThan(700);
    expect({
      [`sin clasificar: agrégalos en ${CATALOG_PATH} (${SKILL})`]: [
        ...rows.keys(),
      ].filter((name) => !classified.has(name)),
      'clasificados que ya no están en el seed': names.filter(
        (name) => !rows.has(name),
      ),
      repetidos: names.filter((name, index) => names.indexOf(name) !== index),
    }).toEqual({
      [`sin clasificar: agrégalos en ${CATALOG_PATH} (${SKILL})`]: [],
      'clasificados que ya no están en el seed': [],
      repetidos: [],
    });
  });

  it('da a cada permiso un nombre claro, que no se repite en su módulo', () => {
    const seen = new Set<string>();
    const wrong = places.filter(({ module, entry }) => {
      const key = `${module}|${entry.label}`;
      const repeated = seen.has(key);
      seen.add(key);
      // Un nombre técnico delata que se copió la clave: `store:x`, `read_all`.
      return (
        repeated || !/^[A-ZÁÉÍÓÚ]/.test(entry.label) || /[:_]/.test(entry.label)
      );
    });
    expect(wrong.map(({ entry }) => `${entry.name}: ${entry.label}`)).toEqual(
      [],
    );
  });

  it('«solo ver» solo protege lecturas', () => {
    const wrong = places
      .filter(({ entry }) => entry.viewOnly)
      .flatMap(({ entry: { name } }) => {
        const row = rows.get(name);
        // La fila también autoriza por ruta y verbo, aunque ningún decorador
        // nombre el permiso.
        const own = row
          ? [`${row.method} ${row.path.replace(/^\/api/, '')}`]
          : [];
        return [...own, ...(routes.get(name) ?? [])]
          .filter((route) => {
            const [verb, path] = route.split(' ');
            if (verb === 'POST') return !REVIEWED_POSTS.has(path);
            if (verb !== 'GET' && verb !== 'SSE') return true;
            return DOWNLOAD.test(path) && !REVIEWED_DOWNLOADS.has(path);
          })
          .map((route) => `${name} → ${route}`);
      });
    expect(wrong).toEqual([]);
  });

  it('lo que borra, anula, paga o devuelve dinero nunca es «solo ver» y es delicado', () => {
    const risky =
      /:(delete|admin_delete|void|write_off|refund|payment|pay|approve)$/;
    const wrong = places.filter(
      ({ entry }) =>
        risky.test(entry.name) && (entry.viewOnly || !entry.sensitive),
    );
    expect(wrong.map(({ entry }) => entry.name)).toEqual([]);
  });

  it.each([
    'store:orders:read',
    'store:products:read',
    'store:customers:read',
    'store:settings:read',
    'store:payroll:read',
    'store:analytics:read',
    'organization:audit:read',
    'invoicing:read',
  ])('%s parece una lectura, pero también exporta o cambia algo', (name) => {
    const place = places.find(({ entry }) => entry.name === name);
    expect(place?.entry.viewOnly).toBe(false);
  });
});
