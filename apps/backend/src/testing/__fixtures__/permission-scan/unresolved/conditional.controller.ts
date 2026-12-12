import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';

const STRICT = process.env.FX_STRICT === '1';

export class ConditionalController {
  @Permissions(STRICT ? 'fx:strict' : 'fx:lax')
  handler(): void {}
}
