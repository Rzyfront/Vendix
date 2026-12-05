import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Optional,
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
import { InvoicingService } from '../store/invoicing/invoicing.service';
import { InvoiceFlowService } from '../store/invoicing/invoice-flow/invoice-flow.service';
import { InvoicePdfService } from '../store/invoicing/services/invoice-pdf.service';
import { ManualInvoiceEmissionService } from '../store/invoicing/manual-invoice-emission.service';
import { InvoiceDeliveryService } from '../store/invoicing/delivery/invoice-delivery.service';
import { CreateInvoiceDto } from '../store/invoicing/dto/create-invoice.dto';
import { QueryInvoiceDto } from '../store/invoicing/dto/query-invoice.dto';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import {
  V1DianStatusQueryDto,
  V1DocumentsQueryDto,
  V1SendEmailDto,
} from './dto/api-v1-fiscal.dto';
import {
  ApiV1DocumentsService,
  toV1DianResponse,
  toV1Document,
} from './fiscal/api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './fiscal/api-v1-fiscal-environment.service';
import {
  ApiV1IdempotencyService,
  clientRequestIdFor,
  requestHash,
  requireV1IdempotencyKey,
} from './fiscal/api-v1-idempotency.service';
import {
  parseLiveId,
  principalOf,
  rejectReservedFields,
  toV1Emission,
} from './fiscal/api-v1-fiscal.util';
import { ApiV1TestModeService } from './fiscal/api-v1-test-mode.service';
import { ApiV1WebhookEmitter } from './webhooks/api-v1-webhook-emitter.service';
import { validateV1Body, validationError } from './fiscal/api-v1-validation';
import {
  DIAN_STATUS_EXAMPLE,
  DIAN_STATUS_TEST_EXAMPLE,
  ERROR_EXAMPLES,
  INVOICE_REQUEST_EXAMPLE,
  INVOICE_RESPONSE_EXAMPLE,
  INVOICE_TEST_RESPONSE_EXAMPLE,
  liveAndTest,
  PDF_TEST_EXAMPLE,
} from './openapi/api-v1-openapi.examples';
import { ApiV1ErrorResponses, IDEMPOTENCY_HEADER } from './openapi/api-v1-openapi.decorators';

const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

/** Body fields `/v1` sets itself (idempotency, emission, tenant). */
const RESERVED_INVOICE_FIELDS = [
  'client_request_id',
  'emit_immediately',
  'store_id',
  'organization_id',
] as const;

type V1Request = { apiKey?: ApiKeyPrincipal };

/**
 * `/api/v1/invoices`: electronic sales invoices of the API key's store (S8).
 * Thin: it calls the same services as `/api/store/invoicing` with the store
 * and acting user of the key in the request context. The store ALWAYS comes
 * from the key, never from the body.
 *
 * Creation = create + validate + send to the DIAN (same steps as the panel's
 * «emitir de una vez»). The DIAN outcome travels in `emission`; the document
 * exists (and keeps its number) even when the DIAN rejects it. State by
 * polling (`GET …/dian-status`) or by `/v1/webhooks` (post-piloto F4).
 *
 * Test keys (`vdx_test_`) only get simulations (P26): same validation, same
 * response shape, `test_` ids, and nothing stored, numbered nor sent
 * (`ApiV1TestModeService`). A live key never gets a simulation.
 */
@ApiTags('Facturas')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/invoices')
@ApiKeyAuth()
export class ApiV1InvoicesController {
  constructor(
    private readonly invoicing: InvoicingService,
    private readonly flow: InvoiceFlowService,
    private readonly pdf: InvoicePdfService,
    private readonly emission: ManualInvoiceEmissionService,
    private readonly delivery: InvoiceDeliveryService,
    private readonly documents: ApiV1DocumentsService,
    private readonly environment: ApiV1FiscalEnvironmentService,
    private readonly idempotency: ApiV1IdempotencyService,
    private readonly testMode: ApiV1TestModeService,
    private readonly responseService: ResponseService,
    // Optional: specs build the controller with `new`; the app always has it.
    @Optional() private readonly webhookEvents?: ApiV1WebhookEmitter,
  ) {}

  private async parseInvoice(body: unknown): Promise<CreateInvoiceDto> {
    const raw = (body ?? {}) as Record<string, unknown>;
    const reserved = rejectReservedFields(raw, RESERVED_INVOICE_FIELDS);
    if (raw.invoice_type !== undefined && raw.invoice_type !== 'sales_invoice') {
      reserved.invoice_type = [
        'Por /v1/invoices solo se emite factura de venta (sales_invoice). Las notas van por /v1/credit-notes y /v1/debit-notes.',
      ];
    }
    if (Object.keys(reserved).length) throw validationError(reserved);
    return validateV1Body(CreateInvoiceDto, {
      ...raw,
      invoice_type: 'sales_invoice',
    });
  }

  @ApiOperation({
    summary: 'Emitir una factura electrónica de venta',
    description:
      'Crea la factura, la valida y la envía a la DIAN. El resultado del envío viaja en `emission`; si la DIAN la rechaza, la factura queda creada con su número. Con una llave de prueba (`vdx_test_…`) la respuesta es una simulación con la misma forma (`test: true`, número `PRUEBA-…`, CUFE `TEST…`): no se numera, no se guarda ni se envía a la DIAN. Scope: fiscal:documents:write.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({
    schema: { type: 'object' },
    examples: { factura: { summary: 'Factura de venta', value: INVOICE_REQUEST_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'Factura creada (y enviada a la DIAN), o simulada con llave de prueba.', content: { 'application/json': { examples: liveAndTest(INVOICE_RESPONSE_EXAMPLE, INVOICE_TEST_RESPONSE_EXAMPLE) } } })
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
    const dto = await this.parseInvoice(body);
    if (principal.environment === 'test') {
      this.testMode.assertInvoiceRules(dto);
      const simulated = this.testMode.invoice(principal, key, body, dto);
      // Test subscriptions get the events of the simulation (S4).
      await this.webhookEvents?.publishSimulation(principal.store_id, simulated);
      return this.responseService.created(
        simulated,
        'Factura de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
      );
    }
    await this.environment.assertCanEmit(principal);

    const scope = {
      store_id: principal.store_id,
      environment: principal.environment,
      resource: 'invoices' as const,
      key,
      api_key_id: principal.api_key_id,
    };
    const start = await this.idempotency.begin(scope, requestHash(body));
    if (start.kind === 'replay') {
      const row = await this.documents.findRow(
        principal.environment,
        start.document_id,
        ['invoice'],
      );
      return this.responseService.success(
        { ...toV1Document(row), idempotency_replayed: true },
        'Factura existente: misma Idempotency-Key y mismo cuerpo.',
      );
    }

    let created: { id: number; invoice_type?: string | null } & Record<string, any>;
    let replayed: boolean;
    try {
      const input: CreateInvoiceDto = { ...dto, client_request_id: clientRequestIdFor(scope) };
      ({ invoice: created, replayed } = await this.invoicing.createIdempotently(
        input,
        { require_acquirer_email: true },
      ));
    } catch (err) {
      await this.idempotency.release(start.row_id);
      throw err;
    }
    if (created.invoice_type !== 'sales_invoice') {
      // The key's client_request_id already belongs to another kind of document
      // of this store (a note, a support document): never answer with it.
      await this.idempotency.release(start.row_id);
      throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_CONFLICT);
    }
    await this.idempotency.complete(start.row_id, created.id);

    if (replayed) {
      return this.responseService.success(
        { ...toV1Document(created), idempotency_replayed: true },
        'Factura existente: misma Idempotency-Key y mismo cuerpo.',
      );
    }

    const { invoice, emission } = await this.emission.emitCreated(created);
    return this.responseService.created(
      { ...toV1Document(invoice), emission: toV1Emission(emission) },
      emission?.success
        ? 'Factura creada y enviada a la DIAN.'
        : 'Factura creada; el envío a la DIAN falló (ver emission).',
    );
  }

  @ApiOperation({ summary: 'Listar facturas del comercio', description: 'Query: page, limit (máx. 100), status, date_from, date_to (YYYY-MM-DD).' })
  @Get()
  @Permissions(READ, WRITE)
  async list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    const principal = principalOf(req);
    const q = await validateV1Body(V1DocumentsQueryDto, query ?? {});
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    if (principal.environment !== 'live') {
      return this.responseService.paginated([], 0, page, limit);
    }
    const listQuery: QueryInvoiceDto = {
      page,
      limit,
      status: q.status,
      date_from: q.date_from,
      date_to: q.date_to,
      invoice_type: 'sales_invoice',
      sort_by: 'created_at',
      sort_order: 'desc',
    };
    const r = await this.invoicing.findAll(listQuery);
    return this.responseService.paginated(
      (r.data ?? []).map(toV1Document),
      r.meta?.total ?? 0,
      page,
      limit,
    );
  }

  @ApiOperation({ summary: 'Consultar una factura' })
  @ApiResponse({ status: 200, content: { 'application/json': { examples: liveAndTest({ success: true, data: INVOICE_RESPONSE_EXAMPLE.data }, { success: true, data: INVOICE_TEST_RESPONSE_EXAMPLE.data }) } } })
  @Get(':id')
  @Permissions(READ, WRITE)
  async get(@Req() req: V1Request, @Param('id') rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.find(principal, rawId, ['invoice']),
      );
    }
    const id = await parseLiveId(rawId);
    const row = await this.documents.findRow(principal.environment, id, ['invoice']);
    return this.responseService.success(toV1Document(row));
  }

  @ApiOperation({ summary: 'URL temporal del PDF de la factura' })
  @ApiResponse({ status: 200, content: { 'application/json': { examples: liveAndTest({ success: true, data: { url: 'https://<almacenamiento>/factura-101.pdf?firma=<temporal>' } }, PDF_TEST_EXAMPLE) } } })
  @Get(':id/pdf')
  @Permissions(READ, WRITE)
  async getPdf(@Req() req: V1Request, @Param('id') rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.pdf(principal, rawId, ['invoice']),
      );
    }
    const id = await parseLiveId(rawId);
    await this.documents.findRow(principal.environment, id, ['invoice']);
    const url = await this.pdf.getPdf(id);
    return this.responseService.success({ url });
  }

  /** The signed UBL XML, as `application/xml`. */
  @ApiOperation({ summary: 'XML UBL firmado de la factura', description: '409 API_V1_XML_NOT_AVAILABLE si aún no se ha enviado a la DIAN. Con llave de prueba: XML ficticio (sin firma) con un comentario de simulación.' })
  @ApiProduces('application/xml')
  @Get(':id/xml')
  @Permissions(READ, WRITE)
  async getXml(
    @Req() req: V1Request,
    @Param('id') rawId: string,
    @Res() res: Response,
  ) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      const fake = this.testMode.xml(principal, rawId, ['invoice']);
      res.status(200).type('application/xml').send(fake);
      return;
    }
    const id = await parseLiveId(rawId);
    const xml = await this.documents.findXml(principal.environment, id, ['invoice']);
    res.status(200).type('application/xml').send(xml);
  }

  /**
   * DIAN state for polling. By default the stored state (no call to the
   * DIAN); `?refresh=true` also asks the DIAN now by CUFE and adds its answer
   * in the fixed public shape `dian_response` (`V1DianResponse`).
   */
  @ApiOperation({ summary: 'Estado DIAN (consulta periódica)', description: 'Estado guardado; con ?refresh=true también consulta la DIAN por CUFE. Con llave de prueba: estado simulado, nunca consulta la DIAN.' })
  @ApiResponse({ status: 200, content: { 'application/json': { examples: liveAndTest(DIAN_STATUS_EXAMPLE, DIAN_STATUS_TEST_EXAMPLE) } } })
  @Get(':id/dian-status')
  @Permissions(READ, WRITE)
  async dianStatus(
    @Req() req: V1Request,
    @Param('id') rawId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const principal = principalOf(req);
    const q = await validateV1Body(V1DianStatusQueryDto, query ?? {});
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.dianState(principal, rawId, ['invoice'], q.refresh === 'true'),
      );
    }
    const id = await parseLiveId(rawId);
    const row = await this.documents.findRow(principal.environment, id, ['invoice']);
    const state = this.documents.dianState(row);
    if (q.refresh === 'true' && row.cufe) {
      const dian = await this.flow.getDianStatus(id);
      return this.responseService.success({
        ...state,
        dian_response: toV1DianResponse(dian),
      });
    }
    return this.responseService.success(state);
  }

  /** Sends the invoice (PDF + XML) by email to the given address. */
  @ApiOperation({ summary: 'Enviar la factura por correo (PDF y XML)', description: 'Con llave de prueba no se envía ningún correo: respuesta simulada (`simulated: true`).' })
  @ApiBody({ schema: { type: 'object' }, examples: { correo: { value: { email: 'facturas@cliente-ejemplo.co' } } } })
  @Post(':id/email')
  @Permissions(WRITE)
  @HttpCode(HttpStatus.OK)
  async email(
    @Req() req: V1Request,
    @Param('id') rawId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const principal = principalOf(req);
    const dto = await validateV1Body(V1SendEmailDto, body);
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.email(principal, rawId, dto.email),
        'Envío simulado: con una llave de prueba no se envía ningún correo.',
      );
    }
    const id = await parseLiveId(rawId);
    await this.documents.findRow(principal.environment, id, ['invoice']);
    const result = await this.delivery.deliver(id, dto);
    return this.responseService.success(result, 'Factura enviada por correo.');
  }
}
