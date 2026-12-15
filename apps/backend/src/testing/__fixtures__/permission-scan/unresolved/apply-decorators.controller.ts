import { applyDecorators } from '@nestjs/common';
import { Permissions } from '../../../../domains/auth/decorators/permissions.decorator';

const CanApply = () => applyDecorators(Permissions('fx:apply-decorators'));

export class ApplyDecoratorsController {
  @CanApply()
  handler(): void {}
}
