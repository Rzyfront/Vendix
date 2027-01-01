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
import { InvoicePdfService } from '../store/invoicing/services/invoice-pdf.service';
import { ApiV1DocumentsService, toV1Document } from './fiscal/api-v1-documents.service';
import { requireV1IdempotencyKey } from './fiscal/api-v1-idempotency.service';
import { ApiV1NotesService } from './fiscal/api-v1-notes.service';
import {
  ApiV1SupportDocumentsService,
  V1SupportKind,
} from './fiscal/api-v1-support-documents.service';
import { parseLiveId, principalOf } from './fiscal/api-v1-fiscal.util';
import { ApiV1TestModeService } from './fiscal/api-v1-test-mode.service';
import {
  liveAndTest,
  SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE,
  SUPPORT_ADJUSTMENT_NOTE_RESPONSE_EXAMPLE,
  SUPPORT_ADJUSTMENT_NOTE_TEST_REQUEST_EXAMPLE,
  SUPPORT_ADJUSTMENT_NOTE_TEST_RESPONSE_EXAMPLE,
  SUPPORT_DOCUMENT_BY_ID_REQUEST_EXAMPLE,
  SUPPORT_DOCUMENT_REQUEST_EXAMPLE,
  SUPPORT_DOCUMENT_RESPONSE_EXAMPLE,
  SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE,
} from './openapi/api-v1-openapi.examples';
import { ApiV1ErrorResponses, IDEMPOTENCY_HEADER } from './openapi/api-v1-openapi.decorators';

const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

type V1Request = { apiKey?: ApiKeyPrincipal };

const MESSAGES: Record<V1SupportKind, { replay: string; test: string; ok: string; failed: string }> = {
  support_document: {
    replay: 'Documento soporte existente: misma Idempotency-Key y mismo cuerpo.',
    test: 'Documento soporte de prueba simulado: sin validez fiscal, no se envió a la DIAN.',
    ok: 'Documento soporte creado y enviado a la DIAN.',
    failed: 'Documento soporte creado; el envío a la DIAN falló (ver emission).',
  },
  support_adjustment_note: {
    replay: 'Nota de ajuste existente: misma Idempotency-Key y mismo cuerpo.',
    test: 'Nota de ajuste de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
    ok: 'Nota de ajuste creada y enviada a la DIAN.',
    failed: 'Nota de ajuste creada; el envío a la DIAN falló (ver emission).',
  },
};

/** Shared handlers; each controller fixes its kind. */
abstract class ApiV1SupportControllerBase {
  protected abstract readonly kind: V1SupportKind;

  constructor(
    protected readonly support: ApiV1SupportDocumentsService,
    protected readonly notes: ApiV1NotesService,
    protected readonly documents: ApiV1DocumentsService,
    protected readonly pdf: InvoicePdfService,
    protected readonly testMode: ApiV1TestModeService,
    protected readonly responseService: ResponseService,
  ) {}

  protected async doCreate(req: V1Request, body: Record<string, unknown>, rawKey?: string) {
    const principal = principalOf(req);
    const key = requireV1IdempotencyKey(rawKey);
    const { document, replayed } = await this.support.create(this.kind, principal, key, body);
    const m = MESSAGES[this.kind];
    if (replayed) {
      return this.responseService.success({ ...document, idempotency_replayed: true }, m.replay);
    }
    return this.responseService.created(
      document,
      document.test ? m.test : document.emission?.success ? m.ok : m.failed,
    );
  }

  protected async doList(req: V1Request, query: Record<string, unknown>) {
    const r = await this.notes.list(this.kind, principalOf(req), query);
    return this.responseService.paginated(r.data, r.total, r.page, r.limit);
  }

  protected async doGet(req: V1Request, rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(this.testMode.find(principal, rawId, [this.kind]));
    }
    const id = await parseLiveId(rawId);
    const row = await this.documents.findRow(principal.environment, id, [this.kind]);
    return this.responseService.success(toV1Document(row));
  }

  protected async doPdf(req: V1Request, rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(this.testMode.pdf(principal, rawId, [this.kind]));
    }
    const id = await parseLiveId(rawId);
    await this.documents.findRow(principal.environment, id, [this.kind]);
    return this.responseService.success({ url: await this.pdf.getPdf(id) });
  }

  protected async doXml(req: V1Request, rawId: string, res: Response) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      const fake = this.testMode.xml(principal, rawId, [this.kind]);
      res.status(200).type('application/xml').send(fake);
      return;
    }
    const id = await parseLiveId(rawId);
    const xml = await this.documents.findXml(principal.environment, id, [this.kind]);
    res.status(200).type('application/xml').send(xml);
  }
}

/**
 * `/api/v1/support-documents`: electronic support documents (purchase to a
 * seller not obliged to invoice) of the key's store. Creation = create +
 * validate + send to the DIAN.
 */
@ApiTags('Documentos soporte')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/support-documents')
@ApiKeyAuth()
export class ApiV1SupportDocumentsController extends ApiV1SupportControllerBase {
  protected readonly kind = 'support_document' as const;

  constructor(
    support: ApiV1SupportDocumentsService,
    notes: ApiV1NotesService,
    documents: ApiV1DocumentsService,
    pdf: InvoicePdfService,
    testMode: ApiV1TestModeService,
    responseService: ResponseService,
  ) {
    super(support, notes, documents, pdf, testMode, responseService);
  }

  @ApiOperation({
    summary: 'Emitir un documento soporte',
    description:
      'Compra a un proveedor no obligado a facturar: el adquiriente es el comercio de la llave y el vendedor va en `supplier` (en línea: name, document_type, tax_id, verification_digit, email, phone, address) o en `supplier_id` (proveedor existente del comercio), exactamente uno. Un `supplier` en línea reutiliza el proveedor del comercio con el mismo `tax_id` o lo crea. Un proveedor residente en Colombia debe llevar `address.postal_code` (6 dígitos): sin él, uno nuevo responde 422, también con llave de prueba. Los campos `customer_*` no se aceptan. La retención se elige por concepto en `withholding_concept_ids`: un `withholding_amount` mayor que cero sin concepto responde 422 `INVOICING_WITHHOLDING_002`, también con llave de prueba. Crea el documento, lo valida y lo envía a la DIAN (configuración DIAN de documento soporte); el resultado viaja en `emission`. Con llave de prueba la respuesta es una simulación (`test: true`, número `PRUEBA-DS-…`): no se numera, no se guarda, no se crea el proveedor, no se contabiliza ni se envía. Scope: fiscal:documents:write.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({
    schema: { type: 'object' },
    examples: {
      documento_soporte: { summary: 'Proveedor en línea', value: SUPPORT_DOCUMENT_REQUEST_EXAMPLE },
      documento_soporte_existente: { summary: 'Proveedor existente (supplier_id)', value: SUPPORT_DOCUMENT_BY_ID_REQUEST_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, content: { 'application/json': { examples: liveAndTest(SUPPORT_DOCUMENT_RESPONSE_EXAMPLE, SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE) } } })
  @Post()
  @Permissions(WRITE)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Req() req: V1Request,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.doCreate(req, body, key);
  }

  @ApiOperation({ summary: 'Listar documentos soporte del comercio', description: 'Query: page, limit (máx. 100), status, date_from, date_to.' })
  @Get()
  @Permissions(READ, WRITE)
  list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    return this.doList(req, query);
  }

  @ApiOperation({ summary: 'Consultar un documento soporte' })
  @Get(':id')
  @Permissions(READ, WRITE)
  get(@Req() req: V1Request, @Param('id') id: string) {
    return this.doGet(req, id);
  }

  @ApiOperation({ summary: 'URL temporal del PDF del documento soporte' })
  @Get(':id/pdf')
  @Permissions(READ, WRITE)
  getPdf(@Req() req: V1Request, @Param('id') id: string) {
    return this.doPdf(req, id);
  }

  @ApiOperation({ summary: 'XML UBL firmado del documento soporte' })
  @ApiProduces('application/xml')
  @Get(':id/xml')
  @Permissions(READ, WRITE)
  getXml(@Req() req: V1Request, @Param('id') id: string, @Res() res: Response) {
    return this.doXml(req, id, res);
  }
}

/**
 * `/api/v1/support-adjustment-notes`: adjustment notes of a support document
 * of the key's store (`related_invoice_id`). The supplier is the original's.
 */
@ApiTags('Notas de ajuste')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/support-adjustment-notes')
@ApiKeyAuth()
export class ApiV1SupportAdjustmentNotesController extends ApiV1SupportControllerBase {
  protected readonly kind = 'support_adjustment_note' as const;

  constructor(
    support: ApiV1SupportDocumentsService,
    notes: ApiV1NotesService,
    documents: ApiV1DocumentsService,
    pdf: InvoicePdfService,
    testMode: ApiV1TestModeService,
    responseService: ResponseService,
  ) {
    super(support, notes, documents, pdf, testMode, responseService);
  }

  @ApiOperation({
    summary: 'Emitir una nota de ajuste al documento soporte',
    description:
      'Sobre un documento soporte del mismo comercio aceptado por la DIAN (`related_invoice_id`). El proveedor es el del documento original: no se envían `supplier`, `supplier_id` ni `customer_*`. Crea la nota, la valida y la envía a la DIAN; el resultado viaja en `emission`. Con llave de prueba se emite sobre un documento soporte simulado (`related_invoice_id: "test_…"`) y la respuesta es una simulación (`test: true`, número `PRUEBA-NAS-…`). Scope: fiscal:documents:write.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({
    schema: { type: 'object' },
    examples: {
      nota_ajuste: { summary: 'Nota de ajuste', value: SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE },
      nota_ajuste_prueba: { summary: 'Nota de ajuste con llave de prueba', value: SUPPORT_ADJUSTMENT_NOTE_TEST_REQUEST_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, content: { 'application/json': { examples: liveAndTest(SUPPORT_ADJUSTMENT_NOTE_RESPONSE_EXAMPLE, SUPPORT_ADJUSTMENT_NOTE_TEST_RESPONSE_EXAMPLE) } } })
  @Post()
  @Permissions(WRITE)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Req() req: V1Request,
    @Body() body: Record<string, unknown>,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.doCreate(req, body, key);
  }

  @ApiOperation({ summary: 'Listar notas de ajuste del comercio', description: 'Query: page, limit (máx. 100), status, date_from, date_to.' })
  @Get()
  @Permissions(READ, WRITE)
  list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    return this.doList(req, query);
  }

  @ApiOperation({ summary: 'Consultar una nota de ajuste' })
  @Get(':id')
  @Permissions(READ, WRITE)
  get(@Req() req: V1Request, @Param('id') id: string) {
    return this.doGet(req, id);
  }

  @ApiOperation({ summary: 'URL temporal del PDF de la nota de ajuste' })
  @Get(':id/pdf')
  @Permissions(READ, WRITE)
  getPdf(@Req() req: V1Request, @Param('id') id: string) {
    return this.doPdf(req, id);
  }

  @ApiOperation({ summary: 'XML UBL firmado de la nota de ajuste' })
  @ApiProduces('application/xml')
  @Get(':id/xml')
  @Permissions(READ, WRITE)
  getXml(@Req() req: V1Request, @Param('id') id: string, @Res() res: Response) {
    return this.doXml(req, id, res);
  }
}
