import {
  Permissions,
  RequirePermissions,
} from '../../../domains/auth/decorators/permissions.decorator';
import { BARREL_PERM, COMPUTED_PERMS, RENAMED_PERM } from './consts';

const SPREAD = ['fx:spread:a', 'fx:spread:b'] as const;
const OBJ = { READ: 'fx:obj:read' } as const;
const NESTED = { inner: { WRITE: 'fx:obj:nested' } } as const;

@Permissions('fx:class')
export class ResolvedController {
  @Permissions('fx:method')
  literal(): void {}

  @RequirePermissions(BARREL_PERM)
  barrel(): void {}

  @Permissions(RENAMED_PERM)
  renamedReExport(): void {}

  @Permissions(...SPREAD)
  spread(): void {}

  @Permissions(OBJ.READ)
  objKey(): void {}

  @Permissions(NESTED.inner.WRITE)
  objNestedKey(): void {}

  @Permissions(...COMPUTED_PERMS)
  computed(): void {}
}
