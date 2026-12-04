import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ApiKeyAuth } from '../../store/integrations/api-keys/api-key-auth.decorator';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import { principalOf } from '../fiscal/api-v1-fiscal.util';
import { validateV1Body } from '../fiscal/api-v1-validation';
import {
  V1CreateWebhookDto,
  V1UpdateWebhookDto,
  V1WebhookDeliveriesQueryDto,
} from './api-v1-webhook.dto';
import { ApiV1WebhooksService } from './api-v1-webhooks.service';
import {
  WEBHOOK_CREATE_EXAMPLE,
  WEBHOOK_CREATED_RESPONSE_EXAMPLE,
  WEBHOOK_DELIVERIES_EXAMPLE,
  WEBHOOK_ERROR_RESPONSES,
} from './api-v1-webhook.openapi';

const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

type V1Request = { apiKey?: ApiKeyPrincipal };

function parseId(raw: string): number {
  const id = /^\d{1,9}$/.test(raw ?? '') ? Number(raw) : NaN;
  if (!Number.isInteger(id) || id <= 0) {
    throw new VendixHttpException(ErrorCodes.WEBHOOK_NOT_FOUND);
  }
  return id;
}

/**
 * `/api/v1/webhooks`: subscriptions of the key's store to document events
 * (post-piloto F4). The store and the environment ALWAYS come from the key:
 * a `vdx_test_` key manages and receives only test subscriptions (simulated
 * events, `test: true`); a `vdx_live_` key only live ones. Writes need
 * `fiscal:documents:write`; reads accept read or write.
 */
@ApiTags('Webhooks')
@ApiBearerAuth('api-key')
@WEBHOOK_ERROR_RESPONSES()
@Controller('v1/webhooks')
@ApiKeyAuth()
export class ApiV1WebhooksController {
  constructor(
    private readonly webhooks: ApiV1WebhooksService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Crear una suscripción de webhooks',
    description:
      'Registra una URL https pública y los eventos que quiere recibir. La respuesta trae `secret` (`whsec_…`) UNA sola vez: guárdalo para verificar `X-Vendix-Signature`. Con llave de prueba la suscripción es de prueba y solo recibe eventos simulados. Máximo 10 activas por comercio y ambiente. Scope: fiscal:documents:write.',
  })
  @ApiBody({ schema: { type: 'object' }, examples: { suscripcion: { value: WEBHOOK_CREATE_EXAMPLE } } })
  @ApiResponse({ status: 201, content: { 'application/json': { example: WEBHOOK_CREATED_RESPONSE_EXAMPLE } } })
  @Post()
  @Permissions(WRITE)
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() req: V1Request, @Body() body: Record<string, unknown>) {
    const principal = principalOf(req);
    const dto = await validateV1Body(V1CreateWebhookDto, body);
    return this.responseService.created(
      await this.webhooks.create(principal, dto),
      'Suscripción creada. Guarda el secreto: no se vuelve a mostrar.',
    );
  }

  @ApiOperation({ summary: 'Listar las suscripciones del comercio (sin secretos)' })
  @Get()
  @Permissions(READ, WRITE)
  async list(@Req() req: V1Request) {
    return this.responseService.success(
      await this.webhooks.list(principalOf(req)),
    );
  }

  @ApiOperation({ summary: 'Consultar una suscripción (sin secreto)' })
  @Get(':id')
  @Permissions(READ, WRITE)
  async get(@Req() req: V1Request, @Param('id') rawId: string) {
    return this.responseService.success(
      await this.webhooks.get(principalOf(req), parseId(rawId)),
    );
  }

  @ApiOperation({
    summary: 'Editar una suscripción',
    description: 'Campos opcionales: `url`, `events`, `is_active`, `description`. El secreto no cambia. Scope: fiscal:documents:write.',
  })
  @ApiBody({ schema: { type: 'object' }, examples: { pausar: { value: { is_active: false } } } })
  @Patch(':id')
  @Permissions(WRITE)
  async update(
    @Req() req: V1Request,
    @Param('id') rawId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const principal = principalOf(req);
    const id = parseId(rawId);
    const dto = await validateV1Body(V1UpdateWebhookDto, body);
    return this.responseService.success(
      await this.webhooks.update(principal, id, dto),
      'Suscripción actualizada.',
    );
  }

  @ApiOperation({
    summary: 'Eliminar una suscripción',
    description: 'Deja de recibir eventos de inmediato; las entregas pendientes se cancelan. Scope: fiscal:documents:write.',
  })
  @Delete(':id')
  @Permissions(WRITE)
  async remove(@Req() req: V1Request, @Param('id') rawId: string) {
    return this.responseService.success(
      await this.webhooks.remove(principalOf(req), parseId(rawId)),
      'Suscripción eliminada.',
    );
  }

  @ApiOperation({
    summary: 'Últimas entregas de una suscripción',
    description: 'Estado de cada evento (`pending`, `processing`, `delivered`, `failed` = se reintentará en `next_attempt_at`, `dead` = agotado) y `attempt_log` con los últimos 10 intentos. Query: limit (máx. 50, por defecto 20).',
  })
  @ApiResponse({ status: 200, content: { 'application/json': { example: WEBHOOK_DELIVERIES_EXAMPLE } } })
  @Get(':id/deliveries')
  @Permissions(READ, WRITE)
  async deliveries(
    @Req() req: V1Request,
    @Param('id') rawId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const principal = principalOf(req);
    const id = parseId(rawId);
    const q = await validateV1Body(V1WebhookDeliveriesQueryDto, query ?? {});
    return this.responseService.success(
      await this.webhooks.deliveries(principal, id, q.limit),
    );
  }
}
