import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { CreateIssuerDto, UpdateIssuerDto } from '../dto/loyalty-issuer.dto';
import { LOYALTY_ADMIN_PERMISSION } from '../loyalty.constants';
import { IssuersService } from './issuers.service';

/** Vendix administra las cuentas con que se guardan tarjetas en Google Wallet. */
@Controller('superadmin/loyalty/issuers')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Permissions(LOYALTY_ADMIN_PERMISSION)
export class LoyaltyIssuersController {
  constructor(
    private readonly issuers: IssuersService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  async list() {
    return this.response.success(await this.issuers.list());
  }

  @Post()
  async create(@Body() dto: CreateIssuerDto) {
    return this.response.created(await this.issuers.create(dto, currentUser()), 'Emisor guardado');
  }

  @Patch(':id')
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateIssuerDto) {
    return this.response.updated(
      await this.issuers.update(id, dto, currentUser()),
      'Emisor guardado',
    );
  }

  @Post(':id/test')
  @HttpCode(200)
  async test(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.issuers.test(id));
  }

  @Post(':id/activate')
  @HttpCode(200)
  async activate(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(
      await this.issuers.activate(id, currentUser()),
      'Emisor activado',
    );
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  async deactivate(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(
      await this.issuers.deactivate(id, currentUser()),
      'Emisor desactivado',
    );
  }
}

function currentUser(): number | null {
  return RequestContextService.getContext()?.user_id ?? null;
}
