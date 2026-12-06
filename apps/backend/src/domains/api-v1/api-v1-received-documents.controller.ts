import {
  Body,
  Controller,
  Get,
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
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ApiKeyAuth } from '../store/integrations/api-keys/api-key-auth.decorator';
import type { ApiKeyPrincipal } from '../store/integrations/api-keys/api-key-auth.service';
import { principalOf } from './fiscal/api-v1-fiscal.util';
import { ApiV1ReceivedDocumentsService } from './fiscal/api-v1-received-documents.service';
import { ApiV1ErrorResponses } from './openapi/api-v1-openapi.decorators';
import {
  liveAndTest,
  RECEIVED_CONFLICT_EXAMPLE,
  RECEIVED_RESPONSE_EXAMPLE,
  RECEIVED_STRUCTURED_REQUEST_EXAMPLE,
  RECEIVED_TEST_RESPONSE_EXAMPLE,
  RECEIVED_XML_REQUEST_EXAMPLE,
} from './openapi/api-v1-openapi.examples';

// The store panel's reception permissions (allowed by the fiscal scopes).
const READ = 'invoicing:received:read';
const IMPORT = 'invoicing:received:import';

type V1Request = { apiKey?: ApiKeyPrincipal };

/**
 * `/api/v1/received-invoices`: supplier invoices the partner uploads for the
 * key's store (post-pilot F3), over the reception inbox the panel uses.
 */
@ApiTags('Facturas recibidas')
@ApiBearerAuth('api-key')
@ApiV1ErrorResponses()
@Controller('v1/received-invoices')
@ApiKeyAuth()
export class ApiV1ReceivedDocumentsController {
  constructor(
    private readonly received: ApiV1ReceivedDocumentsService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Cargar una factura recibida de un proveedor',
    description:
      'Dos formas: (1) el documento tal como llegó del proveedor, `xml` (texto) o `xml_base64` (Invoice, CreditNote o DebitNote UBL 2.1, o el AttachedDocument de la DIAN), o (2) los datos ya parseados por el software del aliado (`document_type`, `invoice_number`, `document_key` = CUFE si lo tiene, emisor, adquiriente, fechas, montos con 2 decimales en texto e `items`). Se valida la estructura (422 `API_V1_VALIDATION` por campo, o XML ilegible en `details.fields.xml`) y el documento entra a la bandeja de recepción del comercio con su estado: `reception_status` (ready, processing…), `validation_status` (valid, needs_review, invalid: aritmética y NIT del adquirente contra el del comercio) y `review_status` (pending hasta que el comercio lo revisa). Deduplicación: por CUFE si existe; si no, por NIT del emisor + tipo + número + fecha. El mismo documento otra vez responde 200 con el existente y `duplicate: true` (no se guarda otro); la misma identidad con otros datos responde 409 `API_V1_RECEIVED_DOCUMENT_CONFLICT`; si ya entró por otra tienda de la empresa, 409 `API_V1_RECEIVED_DOCUMENT_OTHER_STORE`. La recepción no genera asientos contables ni eventos RADIAN. Con llave de prueba la respuesta es una simulación (`test: true`, id `test_rcv_…`): misma validación de estructura, no se guarda, no deduplica contra la bandeja y no compara el NIT del adquirente. Scope: fiscal:documents:write.',
  })
  @ApiBody({
    schema: { type: 'object' },
    examples: {
      json: { summary: 'Ya parseada (JSON)', value: RECEIVED_STRUCTURED_REQUEST_EXAMPLE },
      xml: { summary: 'XML del proveedor', value: RECEIVED_XML_REQUEST_EXAMPLE },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Documento recibido. 200 con `duplicate: true` si ya estaba.',
    content: {
      'application/json': {
        examples: liveAndTest(RECEIVED_RESPONSE_EXAMPLE, RECEIVED_TEST_RESPONSE_EXAMPLE),
      },
    },
  })
  @ApiResponse({
    status: 409,
    description:
      '`API_V1_RECEIVED_DOCUMENT_CONFLICT`: mismo CUFE (o NIT + número) con otros datos. `API_V1_RECEIVED_DOCUMENT_OTHER_STORE`: ya recibido en otra tienda.',
    content: { 'application/json': { example: RECEIVED_CONFLICT_EXAMPLE } },
  })
  @Post()
  @Permissions(IMPORT)
  async create(
    @Req() req: V1Request,
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const { document, duplicate } = await this.received.create(principalOf(req), body);
    const data = { ...document, duplicate };
    if (duplicate) {
      res?.status(HttpStatus.OK);
      return this.responseService.success(data, 'Documento ya recibido: no se guardó otro.');
    }
    res?.status(HttpStatus.CREATED);
    return this.responseService.created(
      data,
      document.test
        ? 'Recepción de prueba simulada: no se guardó.'
        : 'Documento recibido en la bandeja del comercio.',
    );
  }

  @ApiOperation({
    summary: 'Listar facturas recibidas',
    description:
      'Query: page, limit (máx. 100), reception_status (processing, ready, pending_ocr, duplicate, error), review_status (pending, reviewed), search (número, nombre o NIT del proveedor). Incluye lo recibido por cualquier canal (API, correo, panel). Con llave de prueba la lista viene vacía. Scope: fiscal:documents:read.',
  })
  @Get()
  @Permissions(READ, IMPORT)
  async list(@Req() req: V1Request, @Query() query: Record<string, unknown>) {
    const r = await this.received.list(principalOf(req), query);
    return this.responseService.paginated(r.data, r.total, r.page, r.limit);
  }

  @ApiOperation({
    summary: 'Consultar una factura recibida',
    description:
      'Estado de recepción, validación y revisión. Un documento de otro comercio responde 404; las simulaciones de prueba no se guardan (404).',
  })
  @Get(':id')
  @Permissions(READ, IMPORT)
  @HttpCode(HttpStatus.OK)
  async get(@Req() req: V1Request, @Param('id') id: string) {
    return this.responseService.success(await this.received.get(principalOf(req), id));
  }
}
