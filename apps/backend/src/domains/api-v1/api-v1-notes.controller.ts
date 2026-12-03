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
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ApiKeyAuth } from '../store/integrations/api-keys/api-key-auth.decorator';
import type { ApiKeyPrincipal } from '../store/integrations/api-keys/api-key-auth.service';
import { InvoicePdfService } from '../store/invoicing/services/invoice-pdf.service';
import { ApiV1DocumentsService, toV1Document } from './fiscal/api-v1-documents.service';
import { requireV1IdempotencyKey } from './fiscal/api-v1-idempotency.service';
import { ApiV1NotesService, V1NoteKind } from './fiscal/api-v1-notes.service';
import { parseLiveId, principalOf } from './fiscal/api-v1-fiscal.util';
import { ApiV1TestModeService } from './fiscal/api-v1-test-mode.service';

const READ = 'invoicing:read';
const WRITE = 'invoicing:write';

type V1Request = { apiKey?: ApiKeyPrincipal };

/** Shared handlers; each controller fixes its kind. */
abstract class ApiV1NotesControllerBase {
  protected abstract readonly kind: V1NoteKind;

  constructor(
    protected readonly notes: ApiV1NotesService,
    protected readonly documents: ApiV1DocumentsService,
    protected readonly pdf: InvoicePdfService,
    protected readonly testMode: ApiV1TestModeService,
    protected readonly responseService: ResponseService,
  ) {}

  protected async doCreate(
    req: V1Request,
    body: Record<string, unknown>,
    rawKey?: string,
  ) {
    const principal = principalOf(req);
    const key = requireV1IdempotencyKey(rawKey);
    const { document, replayed } = await this.notes.create(
      this.kind,
      principal,
      key,
      body,
    );
    if (replayed) {
      return this.responseService.success(
        { ...document, idempotency_replayed: true },
        'Nota existente: misma Idempotency-Key y mismo cuerpo.',
      );
    }
    return this.responseService.created(
      document,
      document.test
        ? 'Nota de prueba simulada: sin validez fiscal, no se envió a la DIAN.'
        : document.emission?.success
        ? 'Nota creada y enviada a la DIAN.'
        : 'Nota creada; el envío a la DIAN falló (ver emission).',
    );
  }

  protected async doList(req: V1Request, query: Record<string, unknown>) {
    const r = await this.notes.list(this.kind, principalOf(req), query);
    return this.responseService.paginated(r.data, r.total, r.page, r.limit);
  }

  protected async doGet(req: V1Request, rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.find(principal, rawId, [this.kind]),
      );
    }
    const id = await parseLiveId(rawId);
    const row = await this.documents.findRow(principal.environment, id, [
      this.kind,
    ]);
    return this.responseService.success(toV1Document(row));
  }

  protected async doPdf(req: V1Request, rawId: string) {
    const principal = principalOf(req);
    if (principal.environment === 'test') {
      return this.responseService.success(
        this.testMode.pdf(principal, rawId, [this.kind]),
      );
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
    const xml = await this.documents.findXml(principal.environment, id, [
      this.kind,
    ]);
    res.status(200).type('application/xml').send(xml);
  }
}

/**
 * `/api/v1/credit-notes`: credit notes of an invoice of the key's store (S8,
 * I5). Creation = create + issue (validate + send to the DIAN).
 */
@Controller('v1/credit-notes')
@ApiKeyAuth()
export class ApiV1CreditNotesController extends ApiV1NotesControllerBase {
  protected readonly kind = 'credit_note' as const;

  constructor(
    notes: ApiV1NotesService,
    documents: ApiV1DocumentsService,
    pdf: InvoicePdfService,
    testMode: ApiV1TestModeService,
    responseService: ResponseService,
  ) {
    super(notes, documents, pdf, testMode, responseService);
  }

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

  @Get()
  @Permissions(READ, WRITE)
  list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    return this.doList(req, query);
  }

  @Get(':id')
  @Permissions(READ, WRITE)
  get(@Req() req: V1Request, @Param('id') id: string) {
    return this.doGet(req, id);
  }

  @Get(':id/pdf')
  @Permissions(READ, WRITE)
  getPdf(@Req() req: V1Request, @Param('id') id: string) {
    return this.doPdf(req, id);
  }

  @Get(':id/xml')
  @Permissions(READ, WRITE)
  getXml(
    @Req() req: V1Request,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    return this.doXml(req, id, res);
  }
}

/**
 * `/api/v1/debit-notes`: debit notes of an invoice of the key's store (S8,
 * I5). Creation = create + issue (validate + send to the DIAN).
 */
@Controller('v1/debit-notes')
@ApiKeyAuth()
export class ApiV1DebitNotesController extends ApiV1NotesControllerBase {
  protected readonly kind = 'debit_note' as const;

  constructor(
    notes: ApiV1NotesService,
    documents: ApiV1DocumentsService,
    pdf: InvoicePdfService,
    testMode: ApiV1TestModeService,
    responseService: ResponseService,
  ) {
    super(notes, documents, pdf, testMode, responseService);
  }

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

  @Get()
  @Permissions(READ, WRITE)
  list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    return this.doList(req, query);
  }

  @Get(':id')
  @Permissions(READ, WRITE)
  get(@Req() req: V1Request, @Param('id') id: string) {
    return this.doGet(req, id);
  }

  @Get(':id/pdf')
  @Permissions(READ, WRITE)
  getPdf(@Req() req: V1Request, @Param('id') id: string) {
    return this.doPdf(req, id);
  }

  @Get(':id/xml')
  @Permissions(READ, WRITE)
  getXml(
    @Req() req: V1Request,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    return this.doXml(req, id, res);
  }
}
