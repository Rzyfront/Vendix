import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  ActivateConfirmedDto,
  ActivateOfficialFiscalVersionDto,
  CreateOfficialFiscalVersionDto,
  UpdateOfficialFiscalVersionDto,
  WithdrawOfficialFiscalVersionDto,
} from './dto';
import { OfficialFiscalService } from './official-fiscal.service';

/** QUI-1208 — tabla oficial fiscal: retenciones, salarios, tarifas y categorías. */
@Controller('superadmin/official-fiscal/versions')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class OfficialFiscalController {
  constructor(
    private readonly officialFiscal: OfficialFiscalService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  async findAll() {
    return this.responseService.success(await this.officialFiscal.findAll());
  }

  @Post()
  async create(@Body() dto: CreateOfficialFiscalVersionDto) {
    return this.responseService.success(
      await this.officialFiscal.create(dto, this.userId()),
    );
  }

  @Post('activate-confirmed')
  async activateConfirmed(@Body() dto: ActivateConfirmedDto) {
    return this.responseService.success(
      await this.officialFiscal.activateConfirmed(
        dto.kind,
        dto.reviewed,
        this.userId(),
      ),
    );
  }

  @Patch(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOfficialFiscalVersionDto,
  ) {
    return this.responseService.success(
      await this.officialFiscal.update(id, dto, this.userId()),
    );
  }

  @Post(':id/activate')
  async activate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ActivateOfficialFiscalVersionDto,
  ) {
    return this.responseService.success(
      await this.officialFiscal.activate(id, dto.reviewed, this.userId()),
    );
  }

  @Post(':id/withdraw')
  async withdraw(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: WithdrawOfficialFiscalVersionDto,
  ) {
    return this.responseService.success(
      await this.officialFiscal.withdraw(id, dto.reason, this.userId()),
    );
  }

  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.officialFiscal.remove(id));
  }

  private userId(): number | null {
    return RequestContextService.getContext()?.user_id ?? null;
  }
}
