import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ApiKeyAuth } from '../store/integrations/api-keys/api-key-auth.decorator';
import type { ApiKeyPrincipal } from '../store/integrations/api-keys/api-key-auth.service';
import { principalOf } from './fiscal/api-v1-fiscal.util';
import { requireV1IdempotencyKey } from './fiscal/api-v1-idempotency.service';
import { ApiV1PayrollService } from './fiscal/api-v1-payroll.service';
import { ApiV1ErrorResponses, IDEMPOTENCY_HEADER } from './openapi/api-v1-openapi.decorators';
import {
  liveAndTest,
  PAYROLL_INCONSISTENT_EXAMPLE,
  PAYROLL_REQUEST_EXAMPLE,
  PAYROLL_RESPONSE_EXAMPLE,
  PAYROLL_TEST_RESPONSE_EXAMPLE,
} from './openapi/api-v1-openapi.examples';

// Electronic payroll is a fiscal document: same scopes as invoices
// (`fiscal:documents:read` / `fiscal:documents:write`).
const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

type V1Request = { apiKey?: ApiKeyPrincipal };

/**
 * `/api/v1/payroll-documents`: individual electronic payroll (DSPNE) that
 * arrives already liquidated from the partner's software (post-pilot F2).
 * Vendix validates that it adds up, numbers it and emits it with the ERP
 * engine; it never calculates payroll.
 */
@ApiTags('Nómina electrónica')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/payroll-documents')
@ApiKeyAuth()
export class ApiV1PayrollController {
  constructor(
    private readonly payroll: ApiV1PayrollService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Emitir una nómina electrónica individual (ya liquidada)',
    description:
      'Recibe el comprobante de UN empleado tal como lo liquidó el software del aliado (periodo, empleado, pago, devengos, deducciones y totales) y lo envía a la DIAN con el mismo motor de nómina electrónica del ERP. Vendix no liquida: no calcula salario, seguridad social, PILA ni prestaciones. Valida la estructura (422 `API_V1_VALIDATION`) y que el documento cuadre: `totals.earnings` = suma de los devengos, `totals.deductions` = suma de las deducciones, `totals.net` = earnings − deductions, y fechas en orden; si no cuadra responde 400 `API_V1_PAYROLL_INCONSISTENT` con el valor esperado y el recibido por campo. Vendix numera el documento (`NEA` + consecutivo). El resultado del envío viaja en `emission` (`status`: accepted, rejected o error). Con llave de prueba la respuesta es una simulación (`test: true`, número `PRUEBA-NE-…`, CUNE `TEST…`): no se numera, no se guarda ni se envía. Scope: fiscal:documents:write.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({
    schema: { type: 'object' },
    examples: { nomina: { summary: 'Nómina mensual de un empleado', value: PAYROLL_REQUEST_EXAMPLE } },
  })
  @ApiResponse({
    status: 201,
    content: {
      'application/json': {
        examples: liveAndTest(PAYROLL_RESPONSE_EXAMPLE, PAYROLL_TEST_RESPONSE_EXAMPLE),
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '`API_V1_PAYROLL_INCONSISTENT`: el documento no cuadra (totales o fechas).',
    content: { 'application/json': { example: PAYROLL_INCONSISTENT_EXAMPLE } },
  })
  @Post()
  @Permissions(WRITE)
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Req() req: V1Request,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') rawKey?: string,
  ) {
    const principal = principalOf(req);
    const key = requireV1IdempotencyKey(rawKey);
    const { document, replayed } = await this.payroll.create(principal, key, body);
    if (replayed) {
      return this.responseService.success(
        { ...document, idempotency_replayed: true },
        'Nómina existente: misma Idempotency-Key y mismo cuerpo.',
      );
    }
    return this.responseService.created(
      document,
      document.test
        ? 'Nómina de prueba simulada: sin validez fiscal, no se envió a la DIAN.'
        : document.emission?.success
          ? 'Nómina electrónica creada y enviada a la DIAN.'
          : 'Nómina electrónica creada; el envío a la DIAN falló (ver emission).',
    );
  }

  @ApiOperation({
    summary: 'Listar nóminas electrónicas emitidas por API',
    description:
      'Query: page, limit (máx. 100), status (pending, accepted, rejected, error), period_from y period_to (fin del periodo, YYYY-MM-DD), employee_document. Con llave de prueba la lista viene vacía.',
  })
  @Get()
  @Permissions(READ, WRITE)
  async list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    const r = await this.payroll.list(principalOf(req), query);
    return this.responseService.paginated(r.data, r.total, r.page, r.limit);
  }

  @ApiOperation({
    summary: 'Consultar una nómina electrónica',
    description: 'Las simulaciones de prueba no se guardan: con llave de prueba responde 404.',
  })
  @Get(':id')
  @Permissions(READ, WRITE)
  async get(@Req() req: V1Request, @Param('id') id: string) {
    return this.responseService.success(await this.payroll.get(principalOf(req), id));
  }

  @ApiOperation({ summary: 'XML firmado de la nómina electrónica' })
  @ApiProduces('application/xml')
  @Get(':id/xml')
  @Permissions(READ, WRITE)
  async getXml(@Req() req: V1Request, @Param('id') id: string, @Res() res: Response) {
    const xml = await this.payroll.xml(principalOf(req), id);
    res.status(200).type('application/xml').send(xml);
  }
}
