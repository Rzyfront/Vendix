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
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '../../../common/responses/response.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { AIApiKeysService } from './ai-api-keys.service';
import {
  AssignAIApiKeyDto,
  CreateAIApiKeyDto,
  UpdateAIApiKeyDto,
} from './dto';

/**
 * QUI-1479 — saved API keys. Same guard and role as the rest of
 * `superadmin/ai-engine/*`. No response ever carries the key itself.
 */
@ApiTags('Admin AI API Keys')
@Controller('superadmin/ai-engine/api-keys')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class AIApiKeysController {
  constructor(
    private readonly apiKeys: AIApiKeysService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List the saved keys, masked, and their models' })
  async list() {
    return this.responseService.success(
      await this.apiKeys.list(),
      'AI API keys retrieved',
    );
  }

  @Get(':id/models')
  @ApiOperation({ summary: 'Models of the provider and the key each one uses' })
  async models(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.apiKeys.listModels(id),
      'AI models retrieved',
    );
  }

  @Post()
  @ApiOperation({ summary: 'Save a key' })
  async create(@Body() dto: CreateAIApiKeyDto) {
    return this.responseService.created(
      await this.apiKeys.create(dto, this.userId()),
      'AI API key saved',
    );
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change the name, value, expiry or default mark' })
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateAIApiKeyDto,
  ) {
    return this.responseService.updated(
      await this.apiKeys.update(id, dto, this.userId()),
      'AI API key updated',
    );
  }

  @Post(':id/assign')
  @ApiOperation({ summary: 'Connect several models to the key' })
  async assign(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignAIApiKeyDto,
  ) {
    return this.responseService.success(
      await this.apiKeys.assign(id, dto.config_ids, this.userId()),
      'AI API key assigned',
    );
  }

  @Post(':id/test')
  @ApiOperation({ summary: 'Test the key once for all its models' })
  async test(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.apiKeys.test(id),
      'AI API key tested',
    );
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a key no model uses' })
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.apiKeys.remove(id, this.userId());
    return this.responseService.deleted('AI API key deleted');
  }

  private userId(): number | null {
    return RequestContextService.getUserId() ?? null;
  }
}
