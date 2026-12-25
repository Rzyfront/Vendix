import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import type { Request, Response } from 'express';
import { ApproveMcpAuthorizationDto } from '../dto/mcp-connections.dto';
import { McpAuthorizationService } from './mcp-authorization.service';
import { AUTHORIZATIONS_PATH } from './mcp-oauth.metadata';

/**
 * Pantalla «conectar una IA». Fuera de `/store` porque la persona todavía no ha
 * elegido la tienda; exige sesión del panel, y el permiso se revisa contra la
 * tienda elegida.
 */
@Controller(AUTHORIZATIONS_PATH)
export class McpAuthorizationController {
  constructor(
    private readonly authorizations: McpAuthorizationService,
    private readonly response: ResponseService,
  ) {}

  @Get(':uid')
  async describe(
    @Param('uid') uid: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.response.success(
      await this.authorizations.describe(uid, req, res),
    );
  }

  @Post(':uid/approve')
  @HttpCode(200)
  async approve(
    @Param('uid') uid: string,
    @Body() dto: ApproveMcpAuthorizationDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.response.success(
      await this.authorizations.approve(uid, dto, req, res),
    );
  }

  @Post(':uid/deny')
  @HttpCode(200)
  async deny(
    @Param('uid') uid: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.response.success(await this.authorizations.deny(uid, req, res));
  }
}
