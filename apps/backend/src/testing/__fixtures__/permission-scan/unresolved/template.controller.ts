import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';

const MODULE = 'menus';

export class TemplateController {
  @Permissions(`store:${MODULE}:read`)
  handler(): void {}
}
