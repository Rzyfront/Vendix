import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import {
  LearningAnswerDto,
  LearningCommentQueryDto,
  LearningQuestionQueryDto,
  LearningRouteCommentsQueryDto,
} from './dto/learning-community-admin.dto';
import { LearningCommunityAdminService } from './learning-community-admin.service';

interface SessionRequest {
  user: { id: number };
}

/**
 * Comunidad de las rutas en Súper Admin. Se registra ANTES que
 * `LearningRoutesAdminController`: si no, Nest lee `questions` como un `:id`.
 */
@Controller('superadmin/learning-routes')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class LearningCommunityAdminController {
  constructor(
    private readonly community: LearningCommunityAdminService,
    private readonly responses: ResponseService,
  ) {}

  @Get('questions/summary')
  async summary() {
    return this.responses.success(await this.community.summary());
  }

  @Get('questions')
  async questions(@Query() query: LearningQuestionQueryDto) {
    const { data, total, page, limit } = await this.community.questions(query);
    return this.responses.paginated(data, total, page, limit);
  }

  @Post('questions/:publicId/answer')
  @HttpCode(200)
  async answer(
    @Req() req: SessionRequest,
    @Param('publicId', ParseUUIDPipe) publicId: string,
    @Body() dto: LearningAnswerDto,
  ) {
    return this.responses.success(
      await this.community.answer(req.user.id, publicId, dto),
      'Respuesta publicada',
    );
  }

  /** Propone un texto; no guarda ni envía. */
  @Post('questions/:publicId/draft')
  @HttpCode(200)
  async draft(@Req() req: SessionRequest, @Param('publicId', ParseUUIDPipe) publicId: string) {
    return this.responses.success(await this.community.draftAnswer(req.user.id, publicId));
  }

  @Post('questions/:publicId/hide')
  @HttpCode(200)
  async hideQuestion(@Param('publicId', ParseUUIDPipe) publicId: string) {
    return this.responses.success(await this.community.hideQuestion(publicId), 'Pregunta oculta');
  }

  @Post('questions/:publicId/show')
  @HttpCode(200)
  async showQuestion(@Param('publicId', ParseUUIDPipe) publicId: string) {
    return this.responses.success(await this.community.showQuestion(publicId), 'Pregunta visible');
  }

  @Get('comments')
  async comments(@Query() query: LearningCommentQueryDto) {
    const { data, total, page, limit } = await this.community.comments(query);
    return this.responses.paginated(data, total, page, limit);
  }

  @Get(':id/comments')
  async routeComments(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: LearningRouteCommentsQueryDto,
  ) {
    const { data, total, page, limit } = await this.community.comments({ ...query, route_id: id });
    return this.responses.paginated(data, total, page, limit);
  }

  @Post('comments/:publicId/hide')
  @HttpCode(200)
  async hideComment(
    @Req() req: SessionRequest,
    @Param('publicId', ParseUUIDPipe) publicId: string,
  ) {
    return this.responses.success(
      await this.community.setCommentHidden(req.user.id, publicId, true),
      'Comentario oculto',
    );
  }

  @Post('comments/:publicId/show')
  @HttpCode(200)
  async showComment(
    @Req() req: SessionRequest,
    @Param('publicId', ParseUUIDPipe) publicId: string,
  ) {
    return this.responses.success(
      await this.community.setCommentHidden(req.user.id, publicId, false),
      'Comentario visible',
    );
  }
}
