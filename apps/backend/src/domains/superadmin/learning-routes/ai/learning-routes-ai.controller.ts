import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseArrayPipe,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { LEARNING_LIMITS } from '../../../../common/learning-routes/learning-routes.contract';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { LearningAiRequestDto, LearningMediaRequestDto } from './dto/learning-ai.dto';
import { LearningRouteDesignerService } from './learning-route-designer.service';
import { LearningRouteMediaJobsService } from './learning-route-media-jobs.service';

interface SessionRequest {
  user: { id: number };
}

/** Voz e imagen de cada diapositiva. */
const MAX_PIECES = LEARNING_LIMITS.slides * 2;

/** «Diseñar con Vex» de las rutas. Solo Súper Admin; ningún endpoint publica. */
@Controller('superadmin/learning-routes/:id/ai')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class LearningRoutesAiController {
  constructor(
    private readonly designer: LearningRouteDesignerService,
    private readonly media: LearningRouteMediaJobsService,
    private readonly responses: ResponseService,
  ) {}

  @Post('propose')
  @HttpCode(HttpStatus.ACCEPTED)
  async propose(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningAiRequestDto,
  ) {
    return this.responses.success(await this.designer.enqueue(id, req.user.id, dto));
  }

  @Get('propose/:jobId')
  async proposal(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Param('jobId') jobId: string,
  ) {
    return this.responses.success(await this.designer.status(id, req.user.id, jobId));
  }

  @Post('media')
  @HttpCode(HttpStatus.ACCEPTED)
  async requestMedia(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body(
      new ParseArrayPipe({
        items: LearningMediaRequestDto,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    items: LearningMediaRequestDto[],
  ) {
    if (!items.length || items.length > MAX_PIECES)
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `Pide entre 1 y ${MAX_PIECES} voces o imágenes a la vez.`,
      );
    return this.responses.success(await this.media.request(id, req.user.id, items));
  }

  /** Se deshizo la propuesta que la pidió: la imagen ya no se pone sola. */
  @Delete('media/:slideKey/image')
  async releaseImage(
    @Param('id', ParseIntPipe) id: number,
    @Param('slideKey', ParseUUIDPipe) slideKey: string,
  ) {
    await this.media.releaseImage(id, slideKey);
    return this.responses.success(null);
  }

  @Get('media')
  async listMedia(@Param('id', ParseIntPipe) id: number) {
    return this.responses.success(await this.media.list(id));
  }
}
