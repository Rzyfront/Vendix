---
name: vendix-permissions
description: >
  Backend RBAC: permission rows, @Permissions decorators, PermissionsGuard, and the MANDATORY checklist to grant base roles (seed + data migration + spec) whenever a permission is added or changed.
  Trigger: When adding or changing permissions or @Permissions decorators, granting base roles, writing role_permissions migrations, fixing 403s of base roles, or when the permission-role-coverage guard fails.
license: MIT
metadata:
  author: rzyfront
  version: "2.2"
  scope: [root]
  auto_invoke:
    - "Adding backend permissions"
    - "Editing @Permissions decorators"
    - "Working with permissions-roles seed"
    - "Distinguishing panel_ui visibility from backend authorization"
    - "Adding or changing a permission (mandatory base-role checklist)"
    - "Granting a permission to base roles (cashier, supervisor, employee, waiter, fiscal_supervisor...)"
    - "Writing a role_permissions data migration"
    - "Fixing a 403 or a false «not configured» message for a base role"
    - "permission-role-coverage.guard.spec.ts failing in CI (Backend Guard Specs)"
    - "Editing PENDING_DECISION or the permission allowlists"
    - "permission-catalog.guard.spec.ts failing, or classifying a permission for the roles screen"
---

# Vendix Permissions

## Purpose

Use this skill for backend authorization. Permissions protect API operations; they do not control sidebar visibility.

## Current Guard Behavior

`PermissionsGuard` authorizes when either route/method permission or named permission matches.

Real behavior:

- Super admin role bypasses permission checks.
- JWT user permissions are objects with `name`, `path`, `method`, and `status`.
- Route/method match passes only when `permission.path === currentPath` **exactly** (the Nest route pattern, e.g. `/api/store/products/:id`), method matches or is `ALL`, and status is `active`. No prefix match; `*` wildcards in seed paths do not match by route (those rows authorize only by name). Adding wildcard support widens access and needs an explicit decision.
- Named match passes when any required `@Permissions(...)` name exists in active user permissions.
- The guard uses OR semantics: route/method match OR named permission match.

Key files:

- `apps/backend/src/domains/auth/guards/permissions.guard.ts`
- `apps/backend/src/domains/auth/decorators/permissions.decorator.ts`
- `apps/backend/src/domains/auth/strategies/jwt.strategy.ts`
- `apps/backend/prisma/seeds/permissions-roles.seed.ts`

## Permission Rows

`permissions` rows have both name and route metadata:

```typescript
{
  name: 'store:products:create',
  description: 'Create product',
  path: '/api/store/products',
  method: 'POST',
  status: 'active'
}
```

Database constraints include unique `name` and unique `[path, method]`.

## Naming Reality

Existing permissions use mixed historical formats:

- `store:products:create`
- `organization:users:update`
- `superadmin:subscriptions:plans:read`
- `subscriptions:read`
- `auth.login`
- `auth:sessions`

Prefer `domain:resource:action` or `domain:resource:subresource:action` for new permissions unless updating an existing domain with a local convention.

## System Permissions

`is_system_permission = true` is the barrier that stops an organization role from receiving platform permissions: `organization/roles` rejects assigning or removing them (`ORG_PERM_001`).

- The seed sets it at create time (create-only) for `superadmin:*`, `platform:*`, `system.*`, `security.*`, `rate.limiting.*` and names containing `super_admin`. Note `superadmin:` has no underscore (QUI-771).
- `createDefaultOrgAdminRole` (onboarding) copies every system permission to the new `ORG_ADMIN` EXCEPT `platform:*` and `superadmin:*`. A new platform-only prefix must be excluded there too.
- Changing the flag on existing rows needs a data migration; remove the grants from non-platform roles first, because once flagged they can no longer be removed through `organization/roles`.

## Adding Or Changing A Permission (MANDATORY checklist)

Every new or changed `@Permissions(...)` closes the whole loop in the SAME PR: decorator, seed row, base-role grants, data migration, spec, and front behavior. Editing only the decorator and the seed row is the bug F1/F2 fixed (screens the panel shows answering 403, the K&K cashier seeing «No hay configuración DIAN activa» when the real cause was a missing permission). CI enforces part of this: `apps/backend/src/domains/auth/permission-role-coverage.guard.spec.ts` (job **Backend Guard Specs**) fails when a used permission is missing from the seed, or when no base role other than super_admin/owner/admin holds it and no decision is written down.

### a. Decide the base roles explicitly — never «nobody»

- `super_admin` gets everything; `owner` and `admin` get almost everything through dynamic filters (exclusions: `superadmin:*`, `platform:*`, …). They do not count as a decision.
- For every other system role (`organization_id IS NULL`): `manager`, `supervisor`, `cashier`, `employee`, `waiter`, `kitchen`, `receptionist`, `housekeeper`, `carrier`, `customer`, `fiscal_supervisor`, `plant_manager`, `production_planner`, `production_operator`, ask: **does this role's default panel (`panel_ui`, see `vendix-panel-ui`) show the screen or button that calls this endpoint?** If yes, either grant it, or write it in `PENDING_DECISION` (`apps/backend/src/domains/auth/permission-role-decisions.ts`) with a comment stating the risk (money, price, configuration, fiscal, personal data, «read» that writes).
- Check the role's filter in `permissions-roles.seed.ts` before assuming: `manager` takes `store:*` by prefix with explicit exclusions; most other roles use explicit lists (`*_GAPS_F2`, `LODGING_ROLE_PERMISSIONS`, `MANUFACTURING_READ_GAPS_F2`).
- Write the decision (role → granted / pending + why) in the PR description.
- `NO_BASE_ROLE_ALLOWLIST` (same file) is only for platform surface (`superadmin:*`, `platform:*`) or an owner/admin-only exclusion already decided by the business (with `since` date and `reason`). Never add an entry just to make the guard pass.

### b. Seed

1. Add or update `@Permissions('permission:name')` on the handler (literal or a `const` the guard can resolve; the guard fails on arguments it cannot evaluate).
2. Add the row to `apps/backend/prisma/seeds/permissions-roles.seed.ts`: `path` = full Nest route pattern (`/api/...` with `:params`), `method` = HTTP verb (`ALL` only when intentional). `[path, method]` is unique: a colliding row is skipped silently (P2002), so pick an unused pair.
3. Grant it to the roles decided in step a, with a comment saying why (which screen of their panel calls it). For roles built from explicit lists, add it to the list; for `manager`, confirm the prefix filter includes it or add an exclusion with its reason.
4. The seed is create-only and additive: it never updates an existing permission row and never revokes a grant. Revoking or changing an existing row is a data change (`vendix-prisma-migrations`, Rule 7).

### c. Data migration (mandatory)

How production really runs (`.github/workflows/deploy-backend-ec2.yml`): `prisma migrate deploy` runs **first**, before the new API starts; `seed-production.ts` (which includes `seedPermissionsAndRoles`) runs **after** the new API is already serving. The seed DOES add missing grants to existing system roles on every deploy (`findOrCreateSystemRole` returns the existing role, then `syncRolePermissions` inserts what is missing). The migration is still mandatory because:

- between the API switch and the end of the seeds there is a window where the endpoint answers 403;
- `seed-production.ts` logs a failing seed and keeps going (exit 1 only at the end, with the new API already live), so grants can be missing silently;
- DB changes go through versioned migrations (`CLAUDE.md`, «Base de datos (inviolable)»): traceable in `_prisma_migrations`, reproducible in local/staging DBs that only migrate.

Rules for the migration (copy `20270313090000_role_permission_gaps_f2`, load `vendix-prisma-migrations` first):

- New folder with a timestamp later than the last one in `origin/develop` (`ls apps/backend/prisma/migrations | sort | tail -1`).
- Header with `-- DATA IMPACT:` (tables, expected inserts per role, no destructive ops, idempotency, approval) and `SET LOCAL lock_timeout = '5s';`.
- **New permission:** the migration runs BEFORE the seed creates the row, so a grant-only `INSERT … SELECT` would join nothing and insert nothing. Insert the `permissions` row first with the same `name`, `description`, `path`, `method` and `is_system_permission` as the seed, `ON CONFLICT DO NOTHING` (covers both `name` and `[path, method]` uniques). The seed then finds it by name and skips it.
- Grants: `INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at") SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP FROM (VALUES ('role', 'permission'), …) AS g ("role_name", "permission_name") JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL JOIN "permissions" p ON p."name" = g."permission_name" ON CONFLICT ("role_id", "permission_id") DO NOTHING;`
- Only `INSERT`. No `UPDATE`/`DELETE`/`TRUNCATE`/`DROP`. Organization-specific roles (`organization_id NOT NULL`, custom roles) are never touched: their owner assigns permissions from `organization/roles`.
- Commit and PR carry the migration alert (`git-workflow`).

### d. Spec that pins the matrix

Add or extend a spec (pattern: `apps/backend/src/domains/auth/role-permission-gaps-f2.spec.ts`) that runs the REAL seed with `fakeSeedClient()` and asserts:

- each decided role holds the permission, and each `PENDING_DECISION` role does not;
- the permission is used by a real `@Permissions`;
- the migration grants exactly the same `(role, permission)` pairs as the seed, only to `organization_id IS NULL`, only with `INSERT … ON CONFLICT DO NOTHING`, with `lock_timeout` and `DATA IMPACT`.

Then run it plus the guard, one at a time, from the repo root:

```bash
npm run test:path -w apps/backend -- --config jest.isolated.config.js src/domains/auth/<spec>.spec.ts
npm run test:path -w apps/backend -- --config jest.isolated.config.js src/domains/auth/permission-role-coverage.guard.spec.ts
```

Always with `jest.isolated.config.js`: both specs import the real seed and the Prisma client, and ts-jest type-checking them exhausts the heap (`buildcheck:test` and plain `test:path` die with `Reached heap limit`); types stay covered by `buildcheck:types` in the Backend Build job.

### e. A «read» that writes or exports is not a read

Before granting a `*:read` permission to a base role, list every handler it protects (all verbs, all controllers). If any GET generates and persists files, uploads to S3, changes state, or exports in bulk, it is not «read only»: put the role in `PENDING_DECISION` or split the endpoint behind its own permission. Lessons from the F2 review:

- invoice PDF: generates and stores the PDF in S3 + `invoices.pdf_url` the first time;
- payroll runs: `GET runs/:id/dian-status` changes the run state and posts withholdings; `pila/generate` and `pila/flat-file` void the current PILA;
- exógena: the first `reports/:id/download` uploads to S3 and saves `file_key`;
- `store:analytics:read` also protects bulk XLSX exports; `store:reservations:read` exports up to 10,000 reservations with phone numbers.

### f. Front: missing permission is shown as missing permission

If a role can see the screen but lacks the permission, the button is hidden, or the 403 is shown as «you do not have permission», never as «not configured» or an empty list.

- POS: `notConfiguredReason` = `'no_permission'` (`apps/frontend/src/app/private/modules/store/pos/components/pos-order-confirmation.component.ts`, `invoicing.selectors.ts`) instead of «No hay configuración DIAN activa».
- Cash register open modal: `loadError() === 'forbidden'` on 403 (`pos-session-open-modal.component.ts`) instead of an empty register list.
- Frontend changes load `vendix-zoneless-signals`.

### g. Classify it in the catalog of the roles screen (QUI-1393)

The store and organization role screens (`app-role-permissions-editor`) show permissions by module and theme from ONE hand-written catalog: `apps/frontend/src/app/shared/constants/permission-catalog/` (`store-permissions.ts` for `store:*`, `organization-permissions.ts`, `platform-permissions.ts`). It only describes: it never decides who may do what. Every new permission gets one line, inside the theme of its module, with the helper that says what it is:

| Helper | «Solo ver» switches it on | Appears in «Delicados» |
| --- | --- | --- |
| `view(name, label, words)` | yes | no |
| `viewSensitive(...)` | yes | yes (salaries, bank or legal data, security) |
| `act(...)` | no | no |
| `actSensitive(...)` | no | yes (money, deletes, settings, sensitive data) |

- **«Solo ver» is a review, not a guess from the name or the verb.** List every handler it protects (step e). Downloading does NOT rule it out: the main lists (orders, products, invoices, reports) must open with «Solo ver». Read each GET down to the service: if it changes, sends, generates or moves something of the business it is `act`/`actSensitive`. A technical trace (default row, cached PDF, audit line, overdue mark by date) does not count. One reviewed exception stays «solo ver»: `store:cash_registers:read`, whose SSE writes the AI summary of a closed shift. **When in doubt, it is not «solo ver»**.
- Label: plain Spanish, what the person can do («Devolver dinero», «Ver y descargar órdenes»), unique in its module. If one permission covers several actions, name them all, deletions included. A «Ver…» that is not view only is listed on its card as «Solo ver no incluye», so its name must say what else it does («Ver clientes y atender la fila»). Words: everyday synonyms people would type.
- Changing a handler (new verb, new export under an existing `*:read`) means reviewing its line again.
- `apps/backend/src/domains/auth/permission-catalog.guard.spec.ts` (CI) fails when a seed permission is missing or repeated, a «solo ver» protects something other than a GET/SSE, or a permission with a DELETE is not sensitive. A POST that only calculates goes to `REVIEWED_ROUTES`, and a DELETE that only discards a draft to `REVIEWED_DELETES`, after reading its code. It cannot see a GET that writes: that is your review.
- On screen, a permission the catalog does not know appears in «Otros» with its description and is kept on save.

### h. PR checklist (copy and paste)

```markdown
### Permisos
- [ ] Permiso(s): `...` — endpoint(s): `VERBO /api/...`
- [ ] Roles base decididos (panel por defecto que muestra la pantalla): rol → concedido / PENDING_DECISION (riesgo)
- [ ] Seed: fila del permiso + asignación a esos roles con comentario de por qué
- [ ] Migración de datos: INSERT fila de `permissions` (si es nuevo) + `role_permissions` … ON CONFLICT DO NOTHING, solo `organization_id IS NULL`, DATA IMPACT, `SET LOCAL lock_timeout = '5s'`, timestamp > último de develop
- [ ] Spec que fija la matriz y que seed = migración (patrón role-permission-gaps-f2.spec.ts)
- [ ] Ningún GET concedido escribe, sube a S3, cambia estado ni exporta en masa (o va a PENDING_DECISION)
- [ ] Front: sin permiso → botón oculto o aviso de permiso faltante, nunca «no configurado»/vacío
- [ ] Catálogo de la pantalla de roles: módulo, tema, nombre claro, palabras, «solo ver» revisado a mano, delicado
- [ ] Guards verdes: `permission-role-coverage.guard.spec.ts` y `permission-catalog.guard.spec.ts`
```

### Running the seed locally and pitfalls

Editing the seed does not grant anything until it runs against the DB. Locally, after the migration:

```bash
# Standalone module run (preferred — avoids touching users/orgs/etc.)
docker exec -e NODE_OPTIONS="--max-old-space-size=4096" vendix_backend \
  npx ts-node -e "import('./prisma/seeds/permissions-roles.seed').then(m => m.seedPermissionsAndRoles())"

# Full seed (idempotent but heavier)
docker exec vendix_backend npm run db:seed
```

- **No re-login required.** `JwtStrategy.validate()` re-reads `user.permissions` from the DB on every request.
- **403 right after adding a permission, even for owner:** the row exists in code but not in the DB (seed/migration not applied). `PermissionsGuard` matches against DB permissions loaded by `JwtStrategy`. Apply the migration / run the seed, then retry.
- Removing a row from the seed revokes nothing in existing DBs.

### The guard (what CI enforces)

`permission-role-coverage.guard.spec.ts` scans every `@Permissions`/`@RequirePermissions` under `apps/backend/src` statically (`src/testing/permission-decorator-scan.ts`, resolves literals, constants, arrays, spreads and imports) and runs the real seed with the fake client. It fails when:

1. a used permission has no seed row and is not in `NOT_IN_SEED_ALLOWLIST`;
2. no base role other than super_admin/owner/admin holds it and it is neither in `PENDING_DECISION` nor in `NO_BASE_ROLE_ALLOWLIST`;
3. an allowlist entry is no longer needed (the debt only shrinks) or lacks `since`/`reason`;
4. a decorator argument cannot be resolved, or `Permissions`/`RequirePermissions`/`PERMISSIONS_KEY` is used in a form the scan cannot read (`enum`, `import * as C`, templates with `${}`, conditionals, `import { Permissions as Other }`, `SetMetadata(PERMISSIONS_KEY, …)`, `applyDecorators(Permissions(…))`, `@Permissions()` with no arguments). Only the decorator definition, the guard and the metadata readers (`METADATA_FILES` in the scanner) are exempt.

What it does NOT catch:

- If `manager` (or any other base role) receives the permission, for example through its prefix filter, rule 2 passes even when cashier, waiter or employee lack it. The decision for those roles is covered by checklist step a and the matrix spec (step d), not by the guard.
- Permissions checked inside services (`permissions.includes(...)`, e.g. `tier-snapshot.util.ts`, `overbooking-permission.ts`) are not decorators: the guard does not see them. Seed, grant and pin them by hand following the same checklist.

The scanner itself is pinned by `src/testing/permission-decorator-scan.spec.ts` (fixtures in `src/testing/__fixtures__/permission-scan/`, skipped by the real-tree scan). Both run in **Backend Guard Specs**.

The allowlists are the debt snapshot of 2026-12-12 (permisos F3). Fix the cause (seed + migration + spec) instead of adding entries.

## panel_ui Is Not Authorization

| System | Purpose |
| --- | --- |
| `panel_ui` | Shows or hides sidebar/menu modules |
| Permissions | Allows or denies backend API operations |
| Roles | Group permissions and enable superadmin bypass |
| Subscription gates | Block store writes/features by plan/state |

Never rely on hidden frontend UI as a security boundary. The reverse also holds: a module the default `panel_ui` shows to a role must have its permissions decided for that role (checklist step a).

## Related Skills

- `vendix-backend-auth` - Global JWT auth and public routes
- `vendix-panel-ui` - Sidebar visibility
- `vendix-backend` - Controller patterns
- `vendix-prisma-seed` - Seed safety patterns, `syncRolePermissions`
- `vendix-prisma-migrations` - Data migration rules (DATA IMPACT, lock_timeout, no destructive ops)
- `vendix-zoneless-signals` - Front changes for the missing-permission message
