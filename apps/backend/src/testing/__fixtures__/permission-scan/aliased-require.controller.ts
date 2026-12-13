// Supported alias already used in src: `RequirePermissions as Permissions`.
import { RequirePermissions as Permissions } from '../../../domains/auth/decorators/permissions.decorator';

export class AliasedRequireController {
  @Permissions('fx:alias-require')
  handler(): void {}
}
