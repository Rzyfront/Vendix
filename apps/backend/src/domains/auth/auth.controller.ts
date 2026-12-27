import {
  Controller,
  Post,
  Put,
  Patch,
  Get,
  Delete,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  Param,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { EnvironmentSwitchService } from './environment-switch.service';
import { StreamTicketService } from './stream-ticket.service';
import { LoginDto } from './dto/login.dto';
import { LoginCustomerDto } from './dto/login-customer.dto';
import { RegisterOwnerDto, IntendedPlanDto } from './dto/register-owner.dto';
import { IntendedPlanService } from './services/intended-plan.service';
import { RegisterCustomerDto } from './dto/register-customer.dto';
import { RegisterStaffDto } from './dto/register-staff.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { extractClientIpOptional } from '@common/utils/client-ip.util';
import {
  ChangePasswordDto,
  ForgotPasswordDto,
  ForgotPasswordCustomerDto,
  ResetPasswordDto,
} from './dto/password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { SwitchEnvironmentDto } from './dto/switch-environment.dto';
import { MarkPanelUiSeenDto } from './dto/mark-panel-ui-seen.dto';
import { SaveBannerDismissalsDto } from './dto/save-banner-dismissals.dto';
import { SaveReadingPreferencesDto } from './dto/save-reading-preferences.dto';
import { SaveVexPreferencesDto } from './dto/save-vex-preferences.dto';
import { SavePanelOrderDto } from './dto/save-panel-order.dto';
import { SavePanelHiddenDto } from './dto/save-panel-hidden.dto';
import { SaveStartMenuDto } from './dto/save-start-menu.dto';
import { Public } from './decorators/public.decorator';
import { Roles } from './decorators/roles.decorator';
import { RolesGuard } from './guards/roles.guard';
import { UserRole } from './enums/user-role.enum';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly environmentSwitchService: EnvironmentSwitchService,
    private readonly streamTicketService: StreamTicketService,
    private readonly responseService: ResponseService,
    private readonly intendedPlanService: IntendedPlanService,
  ) {}

  @Post('register-owner')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  async registerOwner(
    @Body() registerOwnerDto: RegisterOwnerDto,
    @Req() request: Request,
  ) {
    const user_agent = request.get('user-agent') || '';
    const client_info = {
      // `extractClientIp` y NO `x-forwarded-for` a mano: esa cabecera la
      // escribe el cliente, así que leer su primer elemento dejaba envenenar
      // el registro de auditoría con la IP que se quisiera. Express ya
      // descarta los saltos de confianza y deja el valor bueno en `req.ip`
      // (ver `resolveTrustProxySetting`).
      ip_address: extractClientIpOptional(request),
      user_agent: user_agent || undefined,
    };
    try {
      const result = await this.authService.registerOwner(
        registerOwnerDto,
        client_info,
      );

      if (result.wasExistingUser) {
        return this.responseService.error(
          'Ya tienes un registro pendiente. Completa tu onboarding.',
          'Existing user registration pending',
        );
      }

      return this.responseService.success(
        result,
        'Bienvenido a Vendix! Tu organización ha sido creada.',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al registrar el propietario',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Post('register-customer')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  async registerCustomer(
    @Body() registerCustomerDto: RegisterCustomerDto,
    @Req() request: Request,
  ) {
    const user_agent = request.get('user-agent') || '';
    const client_info = {
      // `extractClientIp` y NO `x-forwarded-for` a mano: esa cabecera la
      // escribe el cliente, así que leer su primer elemento dejaba envenenar
      // el registro de auditoría con la IP que se quisiera. Express ya
      // descarta los saltos de confianza y deja el valor bueno en `req.ip`
      // (ver `resolveTrustProxySetting`).
      ip_address: extractClientIpOptional(request),
      user_agent: user_agent || undefined,
    };

    // Sin try/catch: el AllExceptionsFilter global
    // (common/filters/http-exception.filter.ts) detecta VendixHttpException y
    // propaga `error_code` al body automáticamente. Capturar la excepción aquí
    // perdería el error_code (vive en exception.errorCode), impidiendo que el
    // frontend distinga AUTH_CUSTOMER_CLAIMABLE_001 para ofrecer el CTA de
    // recuperación en vez de un 409 genérico.
    const result = await this.authService.registerCustomer(
      registerCustomerDto,
      client_info,
    );
    return this.responseService.success(
      result,
      'Cliente registrado exitosamente en la tienda.',
    );
  }

  @Post('register-staff')
  @HttpCode(HttpStatus.CREATED)
  async registerStaff(
    @Body() registerStaffDto: RegisterStaffDto,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const result = await this.authService.registerStaff(
        registerStaffDto,
        req.user.id,
      );
      return this.responseService.success(result.user, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al registrar el personal',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Public() // ✅ Permitir acceso sin autenticación
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() loginDto: LoginDto, @Req() request: Request) {
    const user_agent = request.get('user-agent') || '';
    const client_info = {
      // `extractClientIp` y NO `x-forwarded-for` a mano: esa cabecera la
      // escribe el cliente, así que leer su primer elemento dejaba envenenar
      // el registro de auditoría con la IP que se quisiera. Express ya
      // descarta los saltos de confianza y deja el valor bueno en `req.ip`
      // (ver `resolveTrustProxySetting`).
      ip_address: extractClientIpOptional(request),
      user_agent: user_agent || undefined,
    };

    try {
      const result = await this.authService.login(loginDto, client_info);
      return this.responseService.success(result, 'Login exitoso');
    } catch (error) {
      // QUI-1093: el tope de sesiones viaja con su código y, para el owner, la
      // lista de sesiones (`details.sessions`) para que elija cuál cerrar. El
      // AllExceptionsFilter lo entrega con su status (403/409); devolverlo
      // como `responseService.error` lo perdería.
      if (isSessionLimitError(error) || isLoginLockedError(error)) {
        throw error;
      }
      return this.responseService.error(
        error.message || 'Error al iniciar sesión',
        error.response?.message || error.message,
        error.status || 401,
      );
    }
  }

  @Public()
  @Post('login-customer')
  @HttpCode(HttpStatus.OK)
  async loginCustomer(
    @Body() loginCustomerDto: LoginCustomerDto,
    @Req() request: Request,
  ) {
    const user_agent = request.get('user-agent') || '';
    const client_info = {
      // `extractClientIp` y NO `x-forwarded-for` a mano: esa cabecera la
      // escribe el cliente, así que leer su primer elemento dejaba envenenar
      // el registro de auditoría con la IP que se quisiera. Express ya
      // descarta los saltos de confianza y deja el valor bueno en `req.ip`
      // (ver `resolveTrustProxySetting`).
      ip_address: extractClientIpOptional(request),
      user_agent: user_agent || undefined,
    };

    try {
      const result = await this.authService.loginCustomer(
        loginCustomerDto,
        client_info,
      );
      return this.responseService.success(result, 'Login de cliente exitoso');
    } catch (error) {
      if (isLoginLockedError(error)) {
        throw error;
      }
      return this.responseService.error(
        error.message || 'Error al iniciar sesión como cliente',
        error.response?.message || error.message,
        error.status || 401,
      );
    }
  }

  @Public() // ✅ Permitir renovar token sin autenticación previa
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refreshToken(
    @Body() refreshTokenDto: RefreshTokenDto,
    @Req() request: Request,
  ) {
    const user_agent = request.get('user-agent') || '';
    const client_info = {
      // `extractClientIp` y NO `x-forwarded-for` a mano: esa cabecera la
      // escribe el cliente, así que leer su primer elemento dejaba envenenar
      // el registro de auditoría con la IP que se quisiera. Express ya
      // descarta los saltos de confianza y deja el valor bueno en `req.ip`
      // (ver `resolveTrustProxySetting`).
      ip_address: extractClientIpOptional(request),
      user_agent: user_agent || undefined,
    };

    try {
      const result = await this.authService.refreshToken(
        refreshTokenDto,
        client_info,
      );
      return this.responseService.success(
        result,
        'Token refrescado exitosamente',
      );
    } catch (error) {
      // QUI-1093: la sesión cerrada por el owner, la que perdió su cupo por el
      // tope y la de una tienda inactiva salen con su código para que el
      // cliente explique el motivo en vez de un fallo genérico de token.
      if (isRefreshEndReasonError(error)) {
        throw error;
      }
      return this.responseService.error(
        error.message || 'Error al refrescar el token',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('profile')
  async getProfile(@Req() req: AuthenticatedRequest) {
    try {
      // QUI-72: `store_id` del token = tienda activa de la sesión. Los roles
      // del perfil se resuelven contra ella (org-wide + los de esa tienda).
      const profile = await this.authService.getProfile(
        req.user.id,
        req.user.store_id ?? null,
      );
      return this.responseService.success(
        profile,
        'Perfil obtenido exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener el perfil',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Put('profile')
  @UseGuards(RolesGuard)
  async updateProfile(
    @Req() req: AuthenticatedRequest,
    @Body() updateProfileDto: UpdateProfileDto,
  ) {
    try {
      const result = await this.authService.updateProfile(
        req.user.id,
        updateProfileDto,
        req.user.store_id ?? null,
      );
      return this.responseService.success(
        result,
        'Perfil actualizado exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al actualizar el perfil',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('settings')
  async getSettings(@Req() req: AuthenticatedRequest) {
    try {
      const settings = await this.authService.getSettings(
        req.user.id,
        req.user.store_id ?? null,
      );
      return this.responseService.success(
        settings,
        'Configuración obtenida exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener la configuración',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Put('settings')
  async updateSettings(
    @Req() req: AuthenticatedRequest,
    @Body() updateSettingsDto: any, // Use dedicated DTO if strict typing is needed here
  ) {
    try {
      const result = await this.authService.updateSettings(
        req.user.id,
        updateSettingsDto,
      );
      return this.responseService.success(
        result,
        'Configuración actualizada exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al actualizar la configuración',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  /**
   * QUI-1395 · Pantalla de inicio y favoritos de quien inició sesión. El usuario
   * sale del token: nadie los cambia a otra persona.
   */
  @Put('settings/start-menu')
  @ApiOperation({ summary: 'Guardar mi pantalla de inicio y mis favoritos' })
  @ApiBearerAuth()
  async saveStartMenu(
    @Req() req: AuthenticatedRequest,
    @Body() body: SaveStartMenuDto,
  ) {
    const start_menu = await this.authService.saveStartMenu(req.user.id, body);
    return this.responseService.success({ start_menu }, 'Inicio y menú guardados');
  }

  /**
   * QUI-1286 · Decisiones sobre banners informativos del panel ("recordar
   * más tarde" / "no volver a mostrar"), guardadas en la cuenta del usuario.
   */
  @Put('banner-dismissals')
  @ApiOperation({
    summary: 'Guardar la decisión sobre un banner informativo',
    description:
      'Guarda en la configuración del usuario cuándo recordarle un banner o que no se le vuelva a mostrar, por tienda u organización.',
  })
  @ApiBearerAuth()
  async saveBannerDismissals(
    @Req() req: AuthenticatedRequest,
    @Body() body: SaveBannerDismissalsDto,
  ) {
    try {
      const banner_dismissals = await this.authService.saveBannerDismissals(
        req.user.id,
        body.items,
      );
      return this.responseService.success(
        { banner_dismissals },
        'Preferencia del aviso guardada',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al guardar la preferencia del aviso',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  /**
   * QUI-1395 · Listas, formato de hora, contraste y movimiento de quien inició
   * sesión. El usuario sale del token: nadie cambia los de otra persona.
   */
  @Patch('reading-preferences')
  @ApiOperation({ summary: 'Guardar mis preferencias de lectura' })
  @ApiBearerAuth()
  async saveReadingPreferences(
    @Req() req: AuthenticatedRequest,
    @Body() body: SaveReadingPreferencesDto,
  ) {
    const reading = await this.authService.saveReadingPreferences(req.user.id, body);
    return this.responseService.success({ reading }, 'Preferencias guardadas');
  }

  /**
   * QUI-1446 · Tamaño y voz del muñequito de Vex para quien inició sesión. El
   * usuario sale del token: nadie cambia los de otra persona.
   */
  @Patch('vex-preferences')
  @ApiOperation({ summary: 'Guardar cómo veo y oigo a Vex' })
  @ApiBearerAuth()
  async saveVexPreferences(
    @Req() req: AuthenticatedRequest,
    @Body() body: SaveVexPreferencesDto,
  ) {
    const vex = await this.authService.saveVexPreferences(req.user.id, body);
    return this.responseService.success({ vex }, 'Preferencias guardadas');
  }

  /**
   * QUI-1392 · Orden del panel de quien inició sesión. El usuario sale del
   * token: nadie ordena el panel de otro por aquí, ni enciende o apaga módulos.
   */
  @Put('panel-order')
  @ApiOperation({ summary: 'Guardar el orden de mi panel' })
  @ApiBearerAuth()
  async savePanelOrder(
    @Req() req: AuthenticatedRequest,
    @Body() body: SavePanelOrderDto,
  ) {
    const panel_order = await this.authService.savePanelOrder(req.user.id, body);
    return this.responseService.success({ panel_order }, 'Orden del panel guardado');
  }

  /**
   * QUI-1392 · Lo que oculta de su propio menú quien inició sesión. El usuario
   * sale del token y solo se resta de lo que ya ve: no enciende ni da permisos.
   */
  @Put('panel-hidden')
  @ApiOperation({ summary: 'Guardar lo que oculto de mi panel' })
  @ApiBearerAuth()
  async savePanelHidden(
    @Req() req: AuthenticatedRequest,
    @Body() body: SavePanelHiddenDto,
  ) {
    const panel_hidden = await this.authService.savePanelHidden(req.user, body);
    return this.responseService.success({ panel_hidden }, 'Tu panel quedó guardado');
  }

  @Put('intended-plan')
  async saveIntendedPlan(
    @Req() req: AuthenticatedRequest,
    @Body() dto: IntendedPlanDto,
  ) {
    try {
      const intent = await this.intendedPlanService.save(req.user.id, dto);
      return this.responseService.success(
        intent,
        'Plan elegido guardado exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al guardar el plan elegido',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('intended-plan')
  async getIntendedPlan(@Req() req: AuthenticatedRequest) {
    try {
      const intent = await this.intendedPlanService.get(req.user.id);
      return this.responseService.success(
        intent,
        'Plan elegido obtenido exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener el plan elegido',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('intended-plan/stores')
  async listIntendedPlanStores(@Req() req: AuthenticatedRequest) {
    try {
      const roles = (req.user.user_roles ?? [])
        .map((ur) => ur.roles?.name)
        .filter((name): name is string => !!name);
      const stores = await this.intendedPlanService.listPurchaseStores(
        req.user.id,
        roles,
      );
      return this.responseService.success(
        stores,
        'Tiendas obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener las tiendas',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Delete('intended-plan')
  @HttpCode(HttpStatus.OK)
  async clearIntendedPlan(@Req() req: AuthenticatedRequest) {
    try {
      await this.intendedPlanService.clear(req.user.id);
      return this.responseService.success(
        null,
        'Plan elegido eliminado exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al eliminar el plan elegido',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() req: AuthenticatedRequest,
    @Body() body?: { refresh_token?: string; all_sessions?: boolean },
  ) {
    try {
      const result = await this.authService.logout(
        req.user.id,
        body?.refresh_token,
        body?.all_sessions,
      );
      return this.responseService.success(result.data, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al cerrar sesión',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('me')
  async getCurrentUser(@Req() req: AuthenticatedRequest) {
    try {
      const user = await this.authService.getCurrentUser(
        req.user.id,
        req.user.store_id ?? null,
      );
      if (!user) {
        return this.responseService.error(
          'Usuario no encontrado',
          'User not found',
          404,
        );
      }
      return this.responseService.success(
        user,
        'Usuario actual obtenido exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener el usuario actual',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  // ===== RUTAS DE VERIFICACIÓN DE EMAIL =====

  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() verifyEmailDto: { token: string }) {
    try {
      const result = await this.authService.verifyEmail(verifyEmailDto.token);
      return this.responseService.success(result, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al verificar el email',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Public()
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  async resendVerification(@Body() resendDto: { email: string }) {
    try {
      const result = await this.authService.resendEmailVerification(
        resendDto.email,
      );
      return this.responseService.success(result, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al reenviar la verificación',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Public()
  @Post('check-verification-status')
  @HttpCode(HttpStatus.OK)
  async checkVerificationStatus(@Body() dto: { email: string }) {
    try {
      const result = await this.authService.checkEmailVerificationStatus(
        dto.email,
      );
      return this.responseService.success(
        result,
        'Estado de verificación obtenido',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al verificar estado',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  // ===== RUTAS DE RECUPERACIÓN DE CONTRASEÑA =====

  @Public()
  @Post('forgot-owner-password')
  @HttpCode(HttpStatus.OK)
  async forgotOwnerPassword(@Body() forgotDto: ForgotPasswordDto) {
    try {
      const result = await this.authService.forgotPassword(
        forgotDto.email,
        forgotDto.organization_slug,
      );
      return this.responseService.success(result, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al solicitar recuperación de contraseña',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Public()
  @Post('reset-owner-password')
  @HttpCode(HttpStatus.OK)
  async resetOwnerPassword(@Body() resetDto: ResetPasswordDto) {
    // QUI-1044: no try/catch. An invalid, expired or used link must reach the
    // global filter as a real 4xx; `responseService.error` answered 200 and
    // the frontend showed "success" while the password never changed.
    const result = await this.authService.resetPassword(
      resetDto.token,
      resetDto.new_password,
    );
    return this.responseService.success(result, result.message);
  }

  @Public()
  @Post('forgot-customer-password')
  @HttpCode(HttpStatus.OK)
  async forgotCustomerPassword(@Body() forgotDto: ForgotPasswordCustomerDto) {
    try {
      const result = await this.authService.forgotPasswordCustomer(
        forgotDto.email,
        forgotDto.store_id,
      );
      return this.responseService.success(result, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al solicitar recuperación de contraseña',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Public()
  @Post('reset-customer-password')
  @HttpCode(HttpStatus.OK)
  async resetCustomerPassword(@Body() resetDto: ResetPasswordDto) {
    // QUI-1044: same as reset-owner-password, errors reach the global filter.
    const result = await this.authService.resetCustomerPassword(
      resetDto.token,
      resetDto.new_password,
      resetDto.store_id,
    );
    return this.responseService.success(result, result.message);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @Req() req: AuthenticatedRequest,
    @Body() changeDto: ChangePasswordDto,
  ) {
    try {
      const result = await this.authService.changePassword(
        req.user.id,
        changeDto.current_password,
        changeDto.new_password,
      );
      return this.responseService.success(result, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al cambiar la contraseña',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('sessions')
  async getUserSessions(@Req() req: AuthenticatedRequest) {
    try {
      const sessions = await this.authService.getUserSessions(
        req.user.id,
        req.user.session_key,
      );
      return this.responseService.success(
        sessions,
        'Sesiones obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener las sesiones',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.OK)
  async revokeSession(
    @Req() req: AuthenticatedRequest,
    @Param('sessionId', ParseIntPipe) session_id: number,
  ) {
    try {
      const result = await this.authService.revokeUserSession(
        req.user.id,
        session_id,
      );
      return this.responseService.success(result.data, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al revocar la sesión',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  // ===== RUTAS DE SUPER ADMIN =====

  @Post('super-admin/verify-email/:userId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verificar email de usuario como Super Admin',
    description:
      'Permite a un super administrador marcar el email de cualquier usuario como verificado',
  })
  @ApiBearerAuth()
  @ApiResponse({
    status: 200,
    description: 'Email verificado exitosamente',
  })
  @ApiResponse({
    status: 401,
    description: 'No autorizado - se requiere rol de super admin',
  })
  @ApiResponse({
    status: 404,
    description: 'Usuario no encontrado',
  })
  @ApiResponse({
    status: 400,
    description: 'El email ya está verificado',
  })
  async verifyUserEmailAsSuperAdmin(
    @Param('userId', ParseIntPipe) userId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const result = await this.authService.verifyUserEmailAsSuperAdmin(
        userId,
        req.user.id,
      );
      return this.responseService.success(result.user, result.message);
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al verificar el email',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  // ===== RUTAS DE CAMBIO DE ENTORNO =====

  @Post('switch-environment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cambiar entre entornos de administración',
    description: 'Permite a los usuarios cambiar entre ORG_ADMIN y STORE_ADMIN',
  })
  @ApiBearerAuth()
  @ApiResponse({
    status: 200,
    description: 'Cambio de entorno exitoso',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', example: true },
        message: { type: 'string', example: 'Entorno cambiado exitosamente' },
        data: {
          type: 'object',
          properties: {
            user: { type: 'object' },
            tokens: {
              type: 'object',
              properties: {
                accessToken: { type: 'string' },
                refreshToken: { type: 'string' },
              },
            },
            permissions: { type: 'array', items: { type: 'string' } },
            roles: { type: 'array', items: { type: 'string' } },
            updatedEnvironment: { type: 'string' },
          },
        },
      },
    },
  })
  async switchEnvironment(
    @Req() req: AuthenticatedRequest,
    @Body() switchDto: SwitchEnvironmentDto,
  ) {
    const expressReq = req as any;
    const user_agent = expressReq.get('user-agent') || '';
    const client_info = {
      ip_address: extractClientIpOptional(expressReq),
      user_agent: user_agent || undefined,
    };

    try {
      const result = await this.environmentSwitchService.switchEnvironment(
        req.user.id,
        switchDto.target_environment as
          | 'ORG_ADMIN'
          | 'STORE_ADMIN'
          | 'STORE_DELIVERY'
          | 'API_PARTNER_ADMIN',
        switchDto.store_slug,
        client_info,
        {
          close_session_ids: switchDto.close_session_ids,
          current_session_key: req.user.session_key ?? null,
        },
      );
      return this.responseService.success(
        result,
        'Entorno cambiado exitosamente',
      );
    } catch (error) {
      // QUI-1093: el tope de sesiones viaja con su código y la lista de
      // sesiones (`details`) para que el owner elija cuál cerrar.
      if (isSessionLimitError(error) || isLoginLockedError(error)) {
        throw error;
      }
      return this.responseService.error(
        error.message || 'Error al cambiar de entorno',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @Get('switch-environment/stores')
  @ApiOperation({
    summary: 'Tiendas a las que puede entrar la persona',
    description:
      'Tiendas activas de su organización, con la misma regla de POST switch-environment. No da acceso.',
  })
  @ApiBearerAuth()
  async listEnterableStores(@Req() req: AuthenticatedRequest) {
    return this.responseService.success(
      await this.environmentSwitchService.listEnterableStores(req.user.id),
      'Tiendas obtenidas exitosamente',
    );
  }

  // ===== PANEL UI — BADGE "NUEVO" =====

  @Post('panel-ui/mark-seen')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Marcar un módulo del sidebar como visto',
    description:
      'Remueve un módulo del badge "Nuevo" del sidebar para el usuario actual. Idempotente — no falla si la key ya estaba marcada.',
  })
  @ApiBearerAuth()
  @ApiResponse({
    status: 200,
    description: 'Key marcada como vista exitosamente',
  })
  async markPanelUiSeen(
    @Req() req: AuthenticatedRequest,
    @Body() body: MarkPanelUiSeenDto,
  ) {
    try {
      const config = await this.authService.markPanelUiSeen(
        req.user.id,
        body.keys ?? [body.key!],
        body.app_type,
        req.user.store_id ?? null,
      );
      return this.responseService.success(
        { config },
        'Módulo marcado como visto',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al marcar el módulo como visto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  // ===== SSE STREAM TICKET (QUI-1040) =====

  @Post('stream-ticket')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Emitir ticket efímero de un solo uso para streams SSE',
    description:
      'Genera un ticket opaco válido por 60 segundos y de un solo uso para autenticar conexiones EventSource sin exponer el JWT en la URL.',
  })
  @ApiBearerAuth()
  @ApiResponse({
    status: 200,
    description: 'Ticket SSE emitido exitosamente',
  })
  async issueStreamTicket(@Req() req: AuthenticatedRequest) {
    const authHeader = (req as unknown as Request).headers?.authorization;
    const match =
      typeof authHeader === 'string'
        ? authHeader.match(/^Bearer\s+(.+)$/i)
        : null;
    const jwt = match?.[1]?.trim();

    if (!jwt) {
      throw new VendixHttpException(ErrorCodes.AUTH_TOKEN_001);
    }

    const result = await this.streamTicketService.issueTicket(jwt);
    return this.responseService.success(
      result,
      'Ticket de stream generado exitosamente',
    );
  }
}

/** QUI-1093: errors of the session cap that must keep their code and details. */
const SESSION_LIMIT_CODES: string[] = [
  ErrorCodes.AUTH_SESSION_LIMIT_001.code,
  ErrorCodes.AUTH_SESSION_LIMIT_OWNER_001.code,
];

/** QUI-1093: reasons a refresh ends the session that the client must show. */
const REFRESH_END_REASON_CODES: string[] = [
  ErrorCodes.AUTH_SESSION_CLOSED_001.code,
  ErrorCodes.AUTH_SESSION_CLOSED_002.code,
  ErrorCodes.AUTH_SESSION_LIMIT_001.code,
  ErrorCodes.AUTH_STORE_INACTIVE_001.code,
];

function isSessionLimitError(error: unknown): error is VendixHttpException {
  return (
    error instanceof VendixHttpException &&
    SESSION_LIMIT_CODES.includes(error.errorCode)
  );
}

/** QUI-1264: sale con su código (423) para que la pantalla muestre la guía. */
function isLoginLockedError(error: unknown): error is VendixHttpException {
  return (
    error instanceof VendixHttpException &&
    error.errorCode === ErrorCodes.AUTH_ACCOUNT_LOCKED_001.code
  );
}

function isRefreshEndReasonError(
  error: unknown,
): error is VendixHttpException {
  return (
    error instanceof VendixHttpException &&
    REFRESH_END_REASON_CODES.includes(error.errorCode)
  );
}
