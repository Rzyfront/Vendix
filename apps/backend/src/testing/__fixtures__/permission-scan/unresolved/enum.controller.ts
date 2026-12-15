import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';

enum Perm {
  A = 'fx:enum',
}

export class EnumController {
  @Permissions(Perm.A)
  handler(): void {}
}
