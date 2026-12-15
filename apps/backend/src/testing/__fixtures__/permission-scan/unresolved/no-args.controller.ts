import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';

export class NoArgsController {
  @Permissions()
  handler(): void {}
}
