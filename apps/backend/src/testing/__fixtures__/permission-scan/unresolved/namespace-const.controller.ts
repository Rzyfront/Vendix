import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';
import * as C from '../consts/perms';

export class NamespaceConstController {
  @Permissions(C.ONE)
  handler(): void {}
}
