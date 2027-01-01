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
const SKILL = 'skills/vendix-permissions/SKILL.md, paso g';

/**
 * Rutas que no son GET, leídas una por una: calculan, validan, muestran un
 * ejemplo o anotan un dato técnico. Ninguna cambia algo del negocio.
 */
const REVIEWED_ROUTES = new Set([
  // QUI-1465: anota en Redis, por cinco minutos, qué equipo ya dijo el pago.
  'POST /store/payment-voice/claim',
  // Anota en Redis, por un día, qué equipo ya sacó el ticket del cobro; reimprimir no lo mira.
  'POST /store/orders/:id/sale-ticket/claim',
  'POST /store/orders/:orderId/flow/refund/money/preview',
  'POST /store/orders/:orderId/flow/refund/preview',
  'POST /store/orders/bulk/export',
  'POST /store/orders/purchase-orders/cost-preview',
  'POST /store/orders/purchase-orders/new-item-conflicts',
  'POST /store/kitchen-fire/preview',
  'POST /store/brands/:id/products/preview',
  'POST /store/dispatch-notes/from-orders/validate',
  'POST /store/promotions/validate-code',
  'POST /store/promotions/quote-automatic',
  // QUI-1492: cuántos sellos daría la venta; no crea ni aparta nada.
  'POST /store/loyalty/preview',
  'POST /store/accounting/bank-reconciliation/transactions/import/preview',
  'POST /store/print-formats/:formatType/preview',
  'POST /store/print-formats/render',
  'POST /store/print-formats/resolve-for-document',
  'POST /store/email-template-library/preview',
  'POST /store/email-template-library/:id/preview',
  'POST /store/email-templates/:eventType/preview',
  'POST /store/templates/variables/sample',
  'POST /store/templates/variables/validate',
  'POST /organization/domains/validate-hostname',
  'POST /store/invoicing/profiles/:id/preview',
  'POST /organization/withholding-tax/calculate',
  'POST /store/withholding-tax/calculate',
  'POST /store/withholding-tax/preview',
  'POST /store/taxes/ica/calculate',
  'POST /organization/taxes/ica/calculate',
  'POST /superadmin/subscriptions/fiscal/profiles/:id/preview',
  'POST /store/payroll/employees/:id/fiscal-profile/calculate-semester-rate',
  // La fila del permiso dice POST, pero los controladores solo tienen GET.
  'POST /store/exogenous/preview/:year/:format_code',
  'POST /organization/exogenous/preview/:year/:format_code',
  // Anota qué resultado de la búsqueda se eligió.
  'POST /store/products/search-selections',
  // Lee un aviso en voz alta.
  'POST /store/kds/voice',
  // Fija un embudo solo para la persona que lo pide.
  'PUT /store/customers/crm/pipelines/pin',
  // QUI-1519: avisar un pago no cobra ni mueve caja o saldo. El permiso de ver solo abre
  // la cuenta: el servicio exige el ajuste de la tienda, apagado de fábrica, y un rol elegido.
  'POST /store/orders/:orderId/reported-payments',
  'PATCH /store/orders/:orderId/reported-payments/:paymentId',
  'DELETE /store/orders/:orderId/reported-payments/:paymentId',
]);

/** DELETE que solo descartan un borrador o quitan una etiqueta. */
const REVIEWED_DELETES = new Set([
  'DELETE /store/products/bulk/session/:id',
  'DELETE /store/products/bulk-images/session/:id',
  'DELETE /store/inventory/adjustments/bulk/session/:id',
  'DELETE /store/customers/:customerId/crm/segments/:segmentId',
  // Solo su autor y antes de cargar: un archivo o una fila escrita a mano.
  'DELETE /store/imports/:public_id/sources/:source_id',
  'DELETE /store/imports/:public_id/tables/:table_id/rows/:row_ref',
  // QUI-1519: retira un aviso que caja no ha registrado; queda en el historial de la orden.
  'DELETE /store/orders/:orderId/reported-payments/:paymentId',
]);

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

  /** Rutas de sus decoradores y la de su fila, que también autoriza. */
  const routesOf = (name: string): string[] => {
    const row = rows.get(name);
    return [
      ...(row ? [`${row.method} ${row.path.replace(/^\/api/, '')}`] : []),
      ...(routes.get(name) ?? []),
    ];
  };

  it('«solo ver» solo protege lecturas y descargas', () => {
    const wrong = places
      .filter(({ entry }) => entry.viewOnly)
      .flatMap(({ entry: { name } }) =>
        routesOf(name)
          .filter(
            (route) =>
              !/^(GET|SSE) /.test(route) && !REVIEWED_ROUTES.has(route),
          )
          .map((route) => `${name} → ${route}`),
      );
    expect(wrong).toEqual([]);
  });

  it('un permiso con el que se puede borrar siempre es delicado', () => {
    const wrong = places
      .filter(({ entry }) => !entry.sensitive)
      .flatMap(({ entry: { name } }) =>
        routesOf(name)
          .filter(
            (route) =>
              route.startsWith('DELETE ') && !REVIEWED_DELETES.has(route),
          )
          .map((route) => `${name} → ${route}`),
      );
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

  // «Solo ver» tiene que dejar abrir las listas principales.
  it.each([
    'store:orders:read',
    'store:products:read',
    'store:cash_registers:read',
    'store:analytics:read',
    'store:settings:read',
    'invoicing:read',
    'organization:invoicing:read',
  ])('%s es «solo ver», aunque también descargue', (name) => {
    const place = places.find(({ entry }) => entry.name === name);
    expect(place?.entry.viewOnly).toBe(true);
  });

  // Su GET cambia, envía o genera algo, y eso no se ve en el verbo de la ruta.
  it.each([
    ['store:customers:read', 'atiende y saca gente de la fila'],
    ['store:reservations:read', 'genera y guarda el prediagnóstico con IA'],
    ['store:payroll:runs:read', 'registra la planilla PILA'],
    ['store:attendance:read', 'cierra turnos vencidos'],
    ['store:weekly_report:read', 'genera el resumen y avisa'],
    ['store:domains:read', 'prepara dominios'],
    ['organization:domains:read', 'activa un dominio y desactiva los demás'],
    ['subscriptions:read', 'confirma recargas pendientes'],
  ])('%s parece una lectura, pero %s', (name) => {
    const place = places.find(({ entry }) => entry.name === name);
    expect(place?.entry.viewOnly).toBe(false);
    // La tarjeta avisa de los «Ver…» que «Solo ver» deja apagados.
    expect(place?.entry.label).toMatch(/^Ver /);
  });
});
