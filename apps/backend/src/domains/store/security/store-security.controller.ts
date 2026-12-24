import {
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { extractClientIpOptional } from '@common/utils/client-ip.util';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../subscriptions/decorators/skip-subscription-gate.decorator';
import { QueryStoreAuditDto, SecurityPageDto } from './dto';
import {
  SECURITY_CLOSE_PERMISSION,
  SECURITY_READ_PERMISSION,
} from './store-security.constants';
import {
  ClientInfo,
  CloseSessionsResult,
  SecurityActor,
  StoreSecurityService,
} from './store-security.service';

type StaffRequest = Request & { user: SecurityActor };

/**
 * QUI-1228 · Sesiones, accesos y auditoría de la tienda del token.
 * Cerrar un acceso ajeno es seguridad: funciona aunque el plan esté vencido.
 */
@SkipSubscriptionGate()
@Controller('store/security')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class StoreSecurityController {
  constructor(
    private readonly security: StoreSecurityService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('sessions')
  @Permissions(SECURITY_READ_PERMISSION)
  async sessions(@Req() req: StaffRequest, @Query() query: SecurityPageDto) {
    const r = await this.security.sessions(req.user, query);
    return this.responseService.paginated(
      r.data,
      r.total,
      r.page,
      r.limit,
      undefined,
      undefined,
      { location_source: r.location_source, may_close: r.may_close },
    );
  }

  @Get('login-attempts')
  @Permissions(SECURITY_READ_PERMISSION)
  async loginAttempts(
    @Req() req: StaffRequest,
    @Query() query: SecurityPageDto,
  ) {
    const r = await this.security.accessAttempts(req.user, query);
    return this.responseService.paginated(
      r.data,
      r.total,
      r.page,
      r.limit,
      undefined,
      undefined,
      { lock_rule: r.lock_rule, location_source: r.location_source },
    );
  }

  @Get('audit')
  @Permissions(SECURITY_READ_PERMISSION)
  async audit(@Req() req: StaffRequest, @Query() query: QueryStoreAuditDto) {
    const r = await this.security.auditTrail(req.user, query);
    return this.responseService.paginated(r.data, r.total, r.page, r.limit);
  }

  @Get('people')
  @Permissions(SECURITY_READ_PERMISSION)
  async people(@Req() req: StaffRequest) {
    return this.responseService.success(await this.security.people(req.user));
  }

  @Delete('sessions')
  @Permissions(SECURITY_CLOSE_PERMISSION)
  async closeOthers(@Req() req: StaffRequest) {
    return this.closed(
      await this.security.closeOtherSessions(req.user, this.client(req)),
    );
  }

  @Delete('sessions/user/:userId')
  @Permissions(SECURITY_CLOSE_PERMISSION)
  async closeUser(
    @Req() req: StaffRequest,
    @Param('userId', ParseIntPipe) userId: number,
  ) {
    return this.closed(
      await this.security.closeUserSessions(req.user, userId, this.client(req)),
    );
  }

  @Delete('sessions/:id')
  @Permissions(SECURITY_CLOSE_PERMISSION)
  async closeOne(
    @Req() req: StaffRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.closed(
      await this.security.closeSession(req.user, id, this.client(req)),
    );
  }

  private closed(result: CloseSessionsResult) {
    return this.responseService.success(result, 'Sesiones cerradas');
  }

  private client(req: Request): ClientInfo {
    return {
      ip_address: extractClientIpOptional(req),
      user_agent: req.get('user-agent') || undefined,
    };
  }
}
