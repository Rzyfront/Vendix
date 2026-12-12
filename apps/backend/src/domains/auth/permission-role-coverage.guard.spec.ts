import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import {
  scanPermissionDecorators,
  PermissionUse,
} from '../../testing/permission-decorator-scan';
import {
  AllowlistEntry,
  NO_BASE_ROLE_ALLOWLIST,
  NOT_IN_SEED_ALLOWLIST,
  PENDING_DECISION,
} from './permission-role-decisions';

/**
 * GUARD DE CI (permisos F3, 12-dic-2026) — job «Backend Guard Specs».
 *
 * Como desarrollador que agrega o cambia un `@Permissions('x')`, quiero que CI
 * me frene si el permiso no está en el seed o si ningún rol base lo recibe sin
 * una decisión escrita, para que ningún permiso quede solo en manos de
 * super_admin/owner/admin sin que alguien lo haya decidido.
 *
 * Límite: si `manager` (u otro rol base) recibe el permiso, por ejemplo por su
 * filtro de prefijo, este guard pasa aunque cajero, mesero o empleado no lo
 * tengan. La decisión por rol la cubren el paso a del checklist y el spec que
 * fija la matriz (patrón role-permission-gaps-f2.spec.ts), no este guard.
 *
 * Escanea estáticamente `src/**\/*.ts` (sin levantar Nest), corre el seed REAL
 * con el cliente falso y exige para cada permiso usado:
 *  1. que exista en el seed (o esté en NOT_IN_SEED_ALLOWLIST);
 *  2. que lo tenga algún rol base distinto de super_admin/owner/admin, o que
 *     esté en PENDING_DECISION o en NO_BASE_ROLE_ALLOWLIST.
 * Las allowlists son la foto de la deuda al 12-dic-2026: una entrada que ya no
 * hace falta también falla, para que la lista solo se achique.
 */
const SKILL =
  'skills/vendix-permissions/SKILL.md («Adding Or Changing A Permission»)';
const DECISIONS = 'apps/backend/src/domains/auth/permission-role-decisions.ts';
const ADMIN_ROLES = new Set(['super_admin', 'owner', 'admin']);

function failWith(title: string, lines: string[], todo: string[]): void {
  if (lines.length === 0) return;
  throw new Error(
    [
      title,
      ...lines.map((l) => `  - ${l}`),
      '',
      'Qué hacer:',
      ...todo.map((t, i) => `  ${i + 1}. ${t}`),
      `Checklist completo: ${SKILL}.`,
    ].join('\n'),
  );
}

describe('guard de CI · cobertura de permisos por rol base (permisos F3)', () => {
  let uses: PermissionUse[];
  let unresolved: string[];
  let seeded: Set<string>;
  let holders: Map<string, string[]>;
  const firstUse = (name: string) =>
    uses.find((u) => u.name === name)?.where ?? '?';

  beforeAll(async () => {
    ({ uses, unresolved } = scanPermissionDecorators(
      resolve(__dirname, '..', '..'),
    ));
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    seeded = new Set(fake.permissions.map((p) => p.name as string));
    holders = new Map();
    for (const role of fake.roles.filter(
      (r) => (r.organization_id ?? null) === null,
    )) {
      for (const name of fake.permissionNamesOf(role.name)) {
        holders.set(name, [...(holders.get(name) ?? []), role.name as string]);
      }
    }
  });

  const used = () => [...new Set(uses.map((u) => u.name))].sort();
  const inSeedGap = (name: string) => !seeded.has(name);
  const noBaseRole = (name: string) =>
    seeded.has(name) &&
    !(holders.get(name) ?? []).some((r) => !ADMIN_ROLES.has(r));
  const pending = new Set(Object.values(PENDING_DECISION).flat());

  it('el escaneo encuentra los decoradores y resuelve todos sus argumentos', () => {
    // Sanidad: si el escáner se rompe y no encuentra nada, el guard pasaría en falso.
    expect(used().length).toBeGreaterThan(500);
    failWith(
      'No se pudo resolver estáticamente el argumento de estos @Permissions:',
      unresolved,
      [
        "Usa un literal ('store:x:read') o una constante `const X = '...'` (o un array/objeto literal) declarada en el archivo o importada por ruta relativa.",
        'No se soportan: `enum`, `import * as C` (`C.X` o `@C.Permissions`), plantillas con `${}`, condicionales, `import { Permissions as Otro }`, `SetMetadata(PERMISSIONS_KEY, …)`, `applyDecorators(Permissions(…))` ni `@Permissions()` sin argumentos.',
      ],
    );
  });

  it('todo permiso usado en @Permissions existe en el seed', () => {
    const missing = used().filter(
      (n) => inSeedGap(n) && !(n in NOT_IN_SEED_ALLOWLIST),
    );
    failWith(
      'Permisos usados en @Permissions que NO existen en apps/backend/prisma/seeds/permissions-roles.seed.ts:',
      missing.map((n) => `${n} (usado en ${firstUse(n)})`),
      [
        'Agrega la fila al seed (name, description, path = ruta Nest completa /api/..., method).',
        'Asígnalo a los roles base que lo necesitan (paso a del checklist) y crea la migración de datos que inserta la fila y las asignaciones.',
      ],
    );
  });

  it('todo permiso usado lo tiene un rol base distinto de super_admin/owner/admin o tiene decisión escrita', () => {
    const undecided = used().filter(
      (n) => noBaseRole(n) && !pending.has(n) && !(n in NO_BASE_ROLE_ALLOWLIST),
    );
    failWith(
      'Permisos que ningún rol base (manager, supervisor, cashier, employee, waiter, kitchen, receptionist, housekeeper, carrier, fiscal_supervisor, roles de planta…) recibe y que no tienen decisión escrita:',
      undecided.map(
        (n) =>
          `${n} (usado en ${firstUse(n)}; hoy solo: ${(holders.get(n) ?? []).join(', ') || 'nadie'})`,
      ),
      [
        'Por cada rol base cuyo panel por defecto (panel_ui) muestra la pantalla que llama al endpoint: asígnaselo en el seed con un comentario de por qué.',
        'Crea la migración de datos (INSERT … SELECT … ON CONFLICT DO NOTHING sobre roles de sistema) y el spec que fija la matriz (patrón role-permission-gaps-f2.spec.ts).',
        `Si toca dinero, precio, configuración, fiscal o la «lectura» escribe/exporta: anótalo en PENDING_DECISION de ${DECISIONS} con el riesgo en un comentario.`,
        `Solo superficie de plataforma o una exclusión de negocio ya decidida va a NO_BASE_ROLE_ALLOWLIST (${DECISIONS}) con fecha y motivo.`,
      ],
    );
  });

  it('cada entrada de las allowlists sigue haciendo falta y tiene fecha y motivo', () => {
    const live = new Set(used());
    const stale = (
      list: Record<string, AllowlistEntry>,
      stillNeeded: (n: string) => boolean,
    ) => Object.keys(list).filter((n) => !live.has(n) || !stillNeeded(n));
    failWith(
      'Entradas de allowlist que ya no hacen falta (el permiso ya no se usa, ya está en el seed o ya lo tiene un rol base):',
      [
        ...stale(NOT_IN_SEED_ALLOWLIST, inSeedGap).map(
          (n) => `NOT_IN_SEED_ALLOWLIST · ${n}`,
        ),
        ...stale(NO_BASE_ROLE_ALLOWLIST, noBaseRole).map(
          (n) => `NO_BASE_ROLE_ALLOWLIST · ${n}`,
        ),
      ],
      [`Bórralas de ${DECISIONS}: la deuda solo se achica.`],
    );
    const malformed = Object.entries({
      ...NOT_IN_SEED_ALLOWLIST,
      ...NO_BASE_ROLE_ALLOWLIST,
    })
      .filter(
        ([, e]) =>
          !/^\d{4}-\d{2}-\d{2}$/.test(e.since) || e.reason.trim().length < 20,
      )
      .map(([n]) => n);
    failWith(
      'Entradas de allowlist sin fecha AAAA-MM-DD o sin motivo:',
      malformed,
      [
        'Pon `since` (fecha de alta) y un `reason` que diga por qué ningún rol base lo recibe.',
      ],
    );
  });
});
