import {
  Body,
  Controller,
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
import { CreateOfficialUvtDto, UpdateOfficialUvtDto } from './dto';
import { OfficialUvtService } from './official-uvt.service';

/** QUI-1207 — UVT oficial por año, heredada por todas las organizaciones. */
@Controller('superadmin/official-uvt')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class OfficialUvtController {
  constructor(
    private readonly officialUvt: OfficialUvtService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  async findAll() {
    return this.responseService.success(await this.officialUvt.findAll());
  }

  @Post()
  async create(@Body() dto: CreateOfficialUvtDto) {
    return this.responseService.success(
      await this.officialUvt.create(dto, this.userId()),
      `UVT ${dto.year} registrada`,
    );
  }

  @Patch(':year')
  async update(
    @Param('year', ParseIntPipe) year: number,
    @Body() dto: UpdateOfficialUvtDto,
  ) {
    return this.responseService.success(
      await this.officialUvt.update(year, dto, this.userId()),
      `UVT ${year} actualizada`,
    );
  }

  private userId(): number | null {
    return RequestContextService.getContext()?.user_id ?? null;
  }
}
