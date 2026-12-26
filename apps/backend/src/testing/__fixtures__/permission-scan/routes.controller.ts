import { Controller, Get, Post } from '@nestjs/common';
import { Permissions } from '../../../domains/auth/decorators/permissions.decorator';

@Controller('fx/things')
@Permissions('fx:routes:class')
export class RoutesController {
  @Get()
  list(): void {}

  @Get(':id')
  one(): void {}

  @Post(':id/copy')
  @Permissions('fx:routes:method')
  copy(): void {}
}
