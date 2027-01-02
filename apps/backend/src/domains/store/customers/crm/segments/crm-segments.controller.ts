import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { AgentImportGuard } from '../../../imports/vex/agent-import.guard';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegmentMembersService } from './crm-segment-members.service';
import {
  CreateCrmSegmentDto,
  CrmSegmentCustomersQueryDto,
  CrmSegmentMembersBulkDto,
  FreezeCrmSegmentDto,
  ImportCrmSegmentMembersDto,
  PreviewCrmSegmentDto,
  UpdateCrmSegmentDto,
} from './dto/crm-segments.dto';

/**
 * Saved customer segments (PLAN-CRM §4.5).
 *
 *   POST /:id/members          adds customers by hand, in bulk
 *   POST /:id/members/remove   removes their manual rows, in bulk
 *   POST /:id/members/import   adds the customers of a file (email/document/phone)
 *   POST /:id/freeze           copies its members now into a new manual segment
 */
@Controller('store/customers/crm/segments')
@UseGuards(PermissionsGuard)
export class CrmSegmentsController {
  constructor(
    private readonly service: CrmSegmentsService,
    private readonly members: CrmSegmentMembersService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('store:customers:read')
  async list() {
    return this.response.success(await this.service.list());
  }

  /** Cities of the store customers, for the guided «Vive en» condition. */
  @Get('options/cities')
  @Permissions('store:customers:read')
  async cities() {
    return this.response.success(await this.service.cities());
  }

  @Post('preview')
  @Permissions('store:customers:read')
  async preview(@Body() dto: PreviewCrmSegmentDto) {
    return this.response.success(await this.service.preview(dto.filter));
  }

  @Post()
  @Permissions('store:crm_segments:manage')
  async create(@Body() dto: CreateCrmSegmentDto) {
    return this.response.success(
      await this.service.create(dto),
      'Segmento creado',
    );
  }

  @Get(':id')
  @Permissions('store:customers:read')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.get(id));
  }

  @Get(':id/customers')
  @Permissions('store:customers:read')
  async customers(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: CrmSegmentCustomersQueryDto,
  ) {
    const result = await this.service.customers(id, query);
    return this.response.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
      undefined,
      undefined,
      {
        segment_total: result.meta.segment_total,
        ...(result.outside && { outside: result.outside }),
      },
    );
  }

  @Patch(':id')
  @Permissions('store:crm_segments:manage')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmSegmentDto,
  ) {
    return this.response.success(
      await this.service.update(id, dto),
      'Segmento actualizado',
    );
  }

  @Post(':id/members')
  @Permissions('store:crm_segments:manage')
  async addMembers(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CrmSegmentMembersBulkDto,
  ) {
    return this.response.success(
      await this.members.addMany(id, dto.customer_ids),
      'Clientes agregados al segmento',
    );
  }

  @Post(':id/members/remove')
  @Permissions('store:crm_segments:manage')
  async removeMembers(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CrmSegmentMembersBulkDto,
  ) {
    return this.response.success(
      await this.members.removeMany(id, dto.customer_ids),
      'Clientes quitados del segmento',
    );
  }

  @Post(':id/members/import')
  @AgentImportGuard('file', { context: 'crm_segment_members' })
  @Permissions('store:crm_segments:manage')
  async importMembers(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ImportCrmSegmentMembersDto,
  ) {
    return this.response.success(
      await this.members.importIdentifiers(id, dto.identifiers),
      'Importación terminada',
    );
  }

  @Post(':id/freeze')
  @Permissions('store:crm_segments:manage')
  async freeze(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: FreezeCrmSegmentDto,
  ) {
    return this.response.success(
      await this.service.freeze(id, dto),
      'Segmento congelado',
    );
  }

  @Delete(':id')
  @Permissions('store:crm_segments:manage')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.remove(id),
      'Segmento eliminado',
    );
  }
}
