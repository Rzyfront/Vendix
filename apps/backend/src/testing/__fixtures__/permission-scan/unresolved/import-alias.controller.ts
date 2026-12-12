import { Permissions as Perm } from '../../../../domains/auth/decorators/permissions.decorator';

export class ImportAliasController {
  @Perm('fx:import-alias')
  handler(): void {}
}
