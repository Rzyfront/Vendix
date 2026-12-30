import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { LearningRouteExamDto } from './dto/learning-route-exam.dto';
import { LearningRouteProgressDto } from './dto/learning-route-progress.dto';
import { LearnerService, type LearningSessionUser } from './learner.service';
import { LearningRoutesService } from './learning-routes.service';

interface SessionRequest {
  user: LearningSessionUser;
}

/**
 * Ayuda › Rutas de aprendizaje, por diapositivas (QUI-1503). Como el resto de la
 * ayuda, la ve toda persona con sesión en la tienda. Crear y editar vive aparte, en
 * `superadmin/learning-routes`.
 */
@ApiTags('Store Help - Learning routes')
@Controller('store/help/learning-routes')
export class LearningRoutesController {
  constructor(
    private readonly routes: LearningRoutesService,
    private readonly learners: LearnerService,
    private readonly responses: ResponseService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Published routes grouped by role, industry and the rest' })
  async list(@Req() req: SessionRequest) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.routes.list(session));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Published version of a route, with my progress in this store' })
  async getOne(@Req() req: SessionRequest, @Param('id', ParseIntPipe) id: number) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.routes.getOne(session, id));
  }

  @Put(':id/progress')
  @ApiOperation({ summary: 'Save my last slide and second in this store' })
  async saveProgress(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningRouteProgressDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.routes.saveProgress(session, id, dto));
  }

  @Post(':id/exam')
  @HttpCode(200)
  @ApiOperation({ summary: 'Grade my answers so far; with all of them, keep my result' })
  async answerExam(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningRouteExamDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.routes.answerExam(session, id, dto));
  }
}
