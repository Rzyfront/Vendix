import * as auth from '../../../../domains/auth/decorators/permissions.decorator';

export class NamespaceDecoratorController {
  @auth.Permissions('fx:namespace-decorator')
  handler(): void {}
}
