import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';

/**
 * permisos-cajero (hotfix 12-dic-2026).
 *
 * Como cajero en el POS de una tienda con facturación electrónica, quiero
 * cerrar la venta y pulsar «Factura» (y usar promociones, listas de precios,
 * opciones de producto, billetera y programación) para cobrar sin
 * pedirle al dueño que lo haga por mí.
 *
 * Fija la lista explícita de permisos del flujo de caja que el rol de sistema
 * `cashier` recibe del seed, que la migración de datos da exactamente los
 * nuevos a los roles existentes, y que el cajero NO recibe permisos de
 * configuración fiscal.
 */
const CASH_FLOW_PERMISSIONS = [
  // POS y venta
  'store:pos:access',
  'store:orders:create',
  'store:orders:read',
  'store:orders:order_flow:create',
  'store:orders:order_flow:read',
  'store:products:read',
  'store:inventory:stock_levels:read',
  'store:inventory:serial_numbers:read',
  'store:product_options:read',
  // Caja
  'store:cash_registers:read',
  'store:cash_registers:open_session',
  'store:cash_registers:close_session',
  'store:cash_registers:movements',
  'store:cash_registers:reports',
  // Clientes
  'store:customers:read',
  'store:customers:create',
  // Pagos, descuentos y precios
  'store:settings:read',
  'store:coupons:validate',
  'store:promotions:read',
  'store:wallets:read',
  // Facturación electrónica (leer config DIAN; emitir va por store:pos:access)
  'invoicing:read',
  // Programación, reservas y remisiones
  'store:scheduled_orders:create',
  'store:scheduled_orders:read',
  'store:reservations:read',
  'store:reservations:create',
  'store:dispatch_notes:create',
  'store:dispatch_notes:deliver',
  'store:dispatch_notes:print',
];

/** Agregados por este hotfix: los que la migración da a los roles de prod. */
const ADDED_BY_HOTFIX = [
  'invoicing:read',
  'store:promotions:read',
  'store:product_options:read',
  'store:wallets:read',
  'store:scheduled_orders:read',
];

/**
 * Fuera de este hotfix («Para decidir»): se conserva el comportamiento de prod.
 */
const NOT_GRANTED_PENDING_DECISION = [
  // Sin store:products:apply_pricing_tier, el cobro de una presentación
  // pistoleada (applied_price_tier_id) falla con 403
  // PRICING_TIER_PERMISSION_DENIED. Hoy el 403 de lectura deja la línea como
  // unidad suelta y la venta pasa.
  'store:price-tiers:read',
  // LayawayService.create acepta unit_price/discount_amount del cliente sin
  // validarlos ni exigir store:pos:price_override, y sin store:layaway:read
  // el POS cae en una lista vacía tras crear el separado.
  'store:layaway:create',
];

/** Configuración / administración: el cajero solo opera. */
const FORBIDDEN_FOR_CASHIER = [
  'invoicing:write',
  'invoicing:delete',
  'invoicing:profiles:write',
  'invoicing:profiles:delete',
  'invoicing:received:read',
  'invoicing:received:connections:configure',
  'store:pos:price_override',
  'store:wallets:topup',
  'store:wallets:adjust',
  'store:reservations:update',
  'store:dispatch_notes:void',
];

const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270312090000_cashier_cash_flow_permissions/migration.sql',
);

describe('permisos-cajero · rol de sistema cashier', () => {
  let cashier: string[];

  beforeAll(async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    cashier = fake.permissionNamesOf('cashier');
  });

  it.each(CASH_FLOW_PERMISSIONS)('el seed da %s al cajero', (permission) => {
    expect(cashier).toContain(permission);
  });

  it.each(NOT_GRANTED_PENDING_DECISION)(
    'el seed NO da %s al cajero (Para decidir)',
    (permission) => {
      expect(cashier).not.toContain(permission);
    },
  );

  it.each(FORBIDDEN_FOR_CASHIER)('el seed NO da %s (configuración) al cajero', (permission) => {
    expect(cashier).not.toContain(permission);
  });

  it('el cajero no recibe ningún permiso de recepción ni de perfiles fiscales', () => {
    expect(
      cashier.filter(
        (n) => n.startsWith('invoicing:') && n !== 'invoicing:read',
      ),
    ).toEqual([]);
  });

  it('la migración da a los roles existentes exactamente los permisos agregados, solo al cashier de sistema y solo con INSERT', () => {
    const executable = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const list = /p\."name" IN \(([^)]*)\)/.exec(executable)?.[1] ?? '';
    const granted = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();

    expect(granted).toEqual([...ADDED_BY_HOTFIX].sort());
    expect(granted).toHaveLength(5);
    for (const pending of NOT_GRANTED_PENDING_DECISION) {
      expect(granted).not.toContain(pending);
    }
    expect(executable).toContain(`r."name" = 'cashier'`);
    expect(executable).toContain(`r."organization_id" IS NULL`);
    expect(executable).toContain('ON CONFLICT ("role_id", "permission_id") DO NOTHING');
    expect(executable).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP)\b/i);
  });
});
