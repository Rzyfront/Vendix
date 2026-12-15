# syncRolePermissions

Location: `apps/backend/prisma/seeds/shared/sync-role-permissions.ts`.

## Behaviour (current code)

- Dedupes `allowedPermissionIds`, then `role_permissions.createMany({ data, skipDuplicates: true })` against `@@unique([role_id, permission_id])`. Re-runs never duplicate rows.
- Additive-only: no `deleteMany`; existing assignments are never revoked. `revoked` is always `0`. (An earlier version revoked via `deleteMany({ permission_id: { notIn } })`; that was removed. The header doc comment in the file still describes revocation; trust the function body.)
- Logs `🔄 Synced <label>: +N added (canonical=K, additive-only)` only when rows were added.
- Accepts `PrismaClient` or `Prisma.TransactionClient`.
- Runs for existing system roles too: `findOrCreateSystemRole` returns the existing row and the sync inserts what is missing. In production this happens in `seed-production.ts`, which the deploy runs AFTER `prisma migrate deploy` and after the new API is already serving.

## It does not replace the data migration

A grant added to the seed still needs, in the same PR, a data migration (`INSERT … SELECT … ON CONFLICT DO NOTHING` on system roles; for a NEW permission also the `permissions` row, because the migration runs before the seed creates it) and a spec that pins the matrix. Reasons and template: `skills/vendix-permissions/SKILL.md` («Adding Or Changing A Permission», steps c–d). CI enforces the role decision with `apps/backend/src/domains/auth/permission-role-coverage.guard.spec.ts`.

## Example (from `permissions-roles.seed.ts`)

```typescript
const managerPermissions = allPermissions.filter(/* canonical filter */);
const managerSync = await syncRolePermissions(
  client,
  managerRole.id,
  managerPermissions.map((p) => p.id),
  'STORE_ADMIN (manager)',
);
assignmentsCreated += managerSync.added;
```
