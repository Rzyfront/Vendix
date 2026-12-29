import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { LearnerService, type LearningSessionUser } from '../learner.service';
import {
  LearningCommentDto,
  LearningCommunityQueryDto,
  LearningQuestionDto,
  LearningRatingDto,
} from './dto/learning-community.dto';
import { LearningCommunityService } from './learning-community.service';

interface SessionRequest {
  user: LearningSessionUser;
}

/** Como el resto de la ayuda: toda persona con sesión en la tienda. */
@ApiTags('Store Help - Learning routes community')
@Controller('store/help/learning-routes/:id')
export class LearningCommunityController {
  constructor(
    private readonly community: LearningCommunityService,
    private readonly learners: LearnerService,
    private readonly responses: ResponseService,
  ) {}

  @Get('community')
  @ApiOperation({ summary: 'Rating, comments and answered questions of a route, by alias' })
  async view(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: LearningCommunityQueryDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.community.view(session, id, query.cursor));
  }

  @Put('rating')
  @ApiOperation({ summary: 'Set or change my stars for a route in this store' })
  async rate(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningRatingDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.community.rate(session, id, dto.stars));
  }

  @Post('comments')
  @ApiOperation({ summary: 'Publish a comment under my alias' })
  async comment(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningCommentDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.community.comment(session, id, dto.body));
  }

  @Delete('comments/:publicId')
  @ApiOperation({ summary: 'Delete my own comment' })
  async removeComment(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Param('publicId', ParseUUIDPipe) publicId: string,
  ) {
    const session = await this.learners.session(req.user);
    await this.community.removeComment(session, id, publicId);
    return this.responses.success(null, 'Comentario borrado');
  }

  @Post('questions')
  @ApiOperation({ summary: 'Ask the Vendix team; public by alias once answered' })
  async ask(
    @Req() req: SessionRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LearningQuestionDto,
  ) {
    const session = await this.learners.session(req.user);
    return this.responses.success(await this.community.ask(session, id, dto));
  }
}
