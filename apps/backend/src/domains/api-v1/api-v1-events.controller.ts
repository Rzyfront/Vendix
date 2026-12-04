import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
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
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ApiKeyAuth } from '../store/integrations/api-keys/api-key-auth.decorator';
import type { ApiKeyPrincipal } from '../store/integrations/api-keys/api-key-auth.service';
import { ApiV1EventsService } from './fiscal/api-v1-events.service';
import { principalOf } from './fiscal/api-v1-fiscal.util';
import { ApiV1ErrorResponses } from './openapi/api-v1-openapi.decorators';
import {
  EVENT_CLAIM_REQUEST_EXAMPLE,
  EVENT_DUPLICATE_EXAMPLE,
  EVENT_REQUEST_EXAMPLE,
  EVENT_RESPONSE_EXAMPLE,
  EVENT_TACIT_REQUEST_EXAMPLE,
  EVENT_TEST_RESPONSE_EXAMPLE,
  liveAndTest,
} from './openapi/api-v1-openapi.examples';

const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

type V1Request = { apiKey?: ApiKeyPrincipal };

/**
 * `/api/v1/invoices/{id}/events`: RADIAN events (Res. 000085/2022) of an
 * invoice of the key's store (post-pilot F3). Same codes, rules and statuses
 * as the store panel (`DianEventsService`).
 */
@ApiTags('Eventos RADIAN')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/invoices')
@ApiKeyAuth()
export class ApiV1EventsController {
  constructor(
    private readonly events: ApiV1EventsService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Listar los eventos RADIAN de una factura',
    description:
      'Eventos registrados para la factura, del más reciente al más antiguo, con su estado (`pending`, `accepted`, `rejected` por la DIAN o `error` si la DIAN no respondió) y su CUDE. Una factura de otro comercio responde 404. Con llave de prueba, sobre una factura simulada (`test_…`) la lista viene vacía: los eventos simulados no se guardan. Scope: fiscal:documents:read.',
  })
  @Get(':id/events')
  @Permissions(READ, WRITE)
  async list(@Req() req: V1Request, @Param('id') id: string) {
    return this.responseService.success(await this.events.list(principalOf(req), id));
  }

  @ApiOperation({
    summary: 'Registrar un evento RADIAN sobre una factura',
    description:
      'Registra el evento ante la DIAN con el mismo motor del ERP. Códigos (`event_code`): 030 acuse de recibo, 031 reclamo (envía `description`), 032 recibo del bien o servicio, 033 aceptación expresa, 034 aceptación tácita, y los de circulación de la factura como título valor (035 a 051) que ya soporta el ERP; los que exigen tipo de operación, datos de negociación o endosatario los piden por nombre (422 `DIAN_EVENT_005`). La factura debe estar aceptada por la DIAN y tener CUFE (409 `DIAN_EVENT_001`). La tienda necesita la integración directa con la DIAN (software propio) activa (412 `DIAN_EVENT_004`). Un evento ya aceptado para la factura responde 409 `DIAN_EVENT_003` (no se duplica); un intento rechazado o fallido se puede reintentar y reutiliza su consecutivo. El resultado viaja en `status` (accepted, rejected o error). Con llave de producción exige configuración DIAN de producción (409 `API_V1_LIVE_KEY_*`). Con llave de prueba, sobre una factura simulada, valida igual y responde un evento simulado (`test: true`, id `test_evt_…`, CUDE `TEST…`): no se firma, no se guarda, no consume consecutivo ni se envía. Scope: fiscal:documents:write.',
  })
  @ApiBody({
    schema: { type: 'object' },
    examples: {
      acuse: { summary: 'Acuse de recibo (030)', value: EVENT_REQUEST_EXAMPLE },
      reclamo: { summary: 'Reclamo (031)', value: EVENT_CLAIM_REQUEST_EXAMPLE },
      tacita: { summary: 'Aceptación tácita (034)', value: EVENT_TACIT_REQUEST_EXAMPLE },
    },
  })
  @ApiResponse({
    status: 201,
    content: {
      'application/json': {
        examples: liveAndTest(EVENT_RESPONSE_EXAMPLE, EVENT_TEST_RESPONSE_EXAMPLE),
      },
    },
  })
  @ApiResponse({
    status: 409,
    description:
      '`DIAN_EVENT_003`: el evento ya fue aceptado para esta factura. `DIAN_EVENT_001`: la factura no está aceptada por la DIAN o no tiene CUFE. `API_V1_LIVE_KEY_*`: sin configuración DIAN de producción.',
    content: { 'application/json': { example: EVENT_DUPLICATE_EXAMPLE } },
  })
  @ApiResponse({
    status: 412,
    description: '`DIAN_EVENT_004`: la tienda no tiene activa la integración directa con la DIAN.',
  })
  @ApiResponse({
    status: 422,
    description:
      '`API_V1_VALIDATION` (código inexistente, campo desconocido) o `DIAN_EVENT_005` (falta el tipo de operación, los datos de negociación o el endosatario que exige el evento).',
  })
  @Post(':id/events')
  @Permissions(WRITE)
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Req() req: V1Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const event = await this.events.register(principalOf(req), id, body);
    return this.responseService.created(
      event,
      event.test
        ? 'Evento de prueba simulado: sin validez fiscal, no se envió a la DIAN.'
        : event.status === 'accepted'
          ? `Evento RADIAN ${event.event_code} aceptado por la DIAN.`
          : `Evento RADIAN ${event.event_code} registrado con estado ${event.status}.`,
    );
  }
}
