import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ResponseService } from '@common/responses/response.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { RolesGuard } from '../../auth/guards/roles.guard';
import {
  CreateLearningRouteDto,
  LearningRouteQueryDto,
  LearningRouteRevisionDto,
  PublishLearningRouteDto,
  SaveLearningRouteDto,
} from './dto/learning-route.dto';
import { LearningRoutesAdminService } from './learning-routes-admin.service';

interface SessionRequest {
  user: { id: number };
}

@Controller('superadmin/learning-routes')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class LearningRoutesAdminController {
  constructor(
    private readonly routes: LearningRoutesAdminService,
    private readonly responses: ResponseService,
  ) {}

  @Get()
  async findAll(@Query() query: LearningRouteQueryDto) {
    const { data, total, page, limit } = await this.routes.findAll(query);
    return this.responses.paginated(data, total, page, limit);
  }

  @Post()
  async create(@Req() req: SessionRequest, @Body() dto: CreateLearningRouteDto) {
    return this.responses.success(await this.routes.create(req.user.id, dto), 'Ruta creada');
  }

  @Post('upload-image')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  async uploadImage(@UploadedFile() file: Express.Multer.File) {
    return this.responses.success(await this.routes.uploadImage(file), 'Imagen subida');
  }

  @Get(':id')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responses.success(await this.routes.findOne(id));
  }

  @Put(':id/draft')
  async saveDraft(@Param('id', ParseIntPipe) id: number, @Body() dto: SaveLearningRouteDto) {
    return this.responses.success(await this.routes.saveDraft(id, dto), 'Borrador guardado');
  }

  @Post(':id/duplicate')
  async duplicate(@Req() req: SessionRequest, @Param('id', ParseIntPipe) id: number) {
    return this.responses.success(await this.routes.duplicate(req.user.id, id), 'Ruta duplicada');
  }

  @Post(':id/publish')
  async publish(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PublishLearningRouteDto,
  ) {
    return this.responses.success(
      await this.routes.publish(req.user.id, id, dto),
      'Ruta publicada',
    );
  }

  @Post(':id/unpublish')
  async unpublish(@Param('id', ParseIntPipe) id: number) {
    return this.responses.success(await this.routes.unpublish(id), 'Ruta despublicada');
  }

  @Get(':id/versions')
  async versions(@Param('id', ParseIntPipe) id: number) {
    return this.responses.success(await this.routes.versions(id));
  }

  @Post(':id/versions/:version/restore')
  async restore(
    @Param('id', ParseIntPipe) id: number,
    @Param('version', ParseIntPipe) version: number,
    @Body() dto: LearningRouteRevisionDto,
  ) {
    return this.responses.success(
      await this.routes.restore(id, version, dto.revision),
      'Versión restaurada en el borrador',
    );
  }
}
