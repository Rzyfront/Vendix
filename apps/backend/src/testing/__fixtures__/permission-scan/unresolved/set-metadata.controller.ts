import { SetMetadata } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../../../domains/auth/decorators/permissions.decorator';

export class SetMetadataController {
  @SetMetadata(PERMISSIONS_KEY, ['fx:set-metadata'])
  handler(): void {}
}
