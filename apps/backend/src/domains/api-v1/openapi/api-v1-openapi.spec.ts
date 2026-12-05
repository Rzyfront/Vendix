import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';
import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
} from '../../store/invoicing/credit-notes/dto/create-credit-note.dto';
import { ApiV1InvoicesController } from '../api-v1-invoices.controller';
import {
  ApiV1CreditNotesController,
  ApiV1DebitNotesController,
} from '../api-v1-notes.controller';
import { ApiV1PayrollController } from '../api-v1-payroll.controller';
import {
  ApiV1SupportAdjustmentNotesController,
  ApiV1SupportDocumentsController,
} from '../api-v1-support-documents.controller';
import { ApiV1EventsController } from '../api-v1-events.controller';
import { ApiV1ReceivedDocumentsController } from '../api-v1-received-documents.controller';
import { ManualReceivedDocumentDto } from '../../received-documents/dto/received-document.dto';
import { RegisterDianEventDto } from '../../store/invoicing/dto/register-dian-event.dto';
import { ApiV1WorkflowsController } from '../api-v1-workflows.controller';
import { V1CreatePayrollDocumentDto } from '../dto/api-v1-payroll.dto';
import { V1SupportDocumentDto } from '../dto/api-v1-support.dto';
import { validateV1Body } from '../fiscal/api-v1-validation';
import { ApiV1TestModeService } from '../fiscal/api-v1-test-mode.service';
import { filterFiscalDocument } from './api-v1-openapi.filter';
import * as examples from './api-v1-openapi.examples';
import { ApiV1WebhooksController } from '../webhooks/api-v1-webhooks.controller';
import { V1CreateWebhookDto } from '../webhooks/api-v1-webhook.dto';
import * as webhookExamples from '../webhooks/api-v1-webhook.openapi';
import { API_V1_FISCAL_DESCRIPTION } from './api-v1-openapi.description';

/** Metadata keys of @nestjs/swagger (its constants are not exported by the package). */
const DECORATORS = {
  API_TAGS: 'swagger/apiUseTags',
  API_PARAMETERS: 'swagger/apiParameters',
} as const;

describe('Vendix Factura API OpenAPI (P13)', () => {
  it('keeps only /v1 invoices and notes: no Flujos and no internal routes', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: {
        '/v1/invoices': {},
        '/v1/invoices/{id}/xml': {},
        '/v1/credit-notes': {},
        '/v1/debit-notes/{id}': {},
        '/v1/support-documents': {},
        '/v1/support-adjustment-notes/{id}/xml': {},
        '/v1/workflows/instances': {},
        '/store/invoicing': {},
        '/v1/invoicesX': {},
      },
      tags: [{ name: 'Facturas' }, { name: 'Flujos' }, { name: 'Notas débito' }],
    };
    const out = filterFiscalDocument(doc);
    expect(Object.keys(out.paths).sort()).toEqual([
      '/v1/credit-notes',
      '/v1/debit-notes/{id}',
      '/v1/invoices',
      '/v1/invoices/{id}/xml',
      '/v1/support-adjustment-notes/{id}/xml',
      '/v1/support-documents',
    ]);
    expect(out.tags!.map((t) => t.name)).toEqual(['Facturas', 'Notas débito']);
  });

  it('also keeps /v1/webhooks and its tag (post-piloto F4)', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: { '/v1/webhooks': {}, '/v1/webhooks/{id}/deliveries': {}, '/v1/webhooksX': {} },
      tags: [{ name: 'Webhooks' }, { name: 'Flujos' }],
    };
    const out = filterFiscalDocument(doc);
    expect(Object.keys(out.paths).sort()).toEqual(['/v1/webhooks', '/v1/webhooks/{id}/deliveries']);
    expect(out.tags!.map((t) => t.name)).toEqual(['Webhooks']);
    expect(Reflect.getMetadata(DECORATORS.API_TAGS, ApiV1WebhooksController)).toEqual(['Webhooks']);
  });

  it('documents how to subscribe, the signature and the retries, with a valid example and no credential', async () => {
    await expect(
      validateV1Body(V1CreateWebhookDto, webhookExamples.WEBHOOK_CREATE_EXAMPLE),
    ).resolves.toBeDefined();
    const text = JSON.stringify(webhookExamples);
    expect(text).not.toMatch(/whsec_[A-Za-z0-9_-]{20,}/);
    expect(text).not.toMatch(/vdx_(live|test)_[a-z0-9]{6}_[A-Za-z0-9]/);
    for (const fragment of ['POST /v1/webhooks', 'X-Vendix-Signature', 'HMAC-SHA256', 'X-Vendix-Event-Id', '1 min, 5 min, 30 min, 2 h y 12 h', '`test: true`']) {
      expect(API_V1_FISCAL_DESCRIPTION).toContain(fragment);
    }
  });

  it('documents one example per document, and each example is a valid /v1 body', async () => {
    const bodyOf = (ctrl: any) =>
      Reflect.getMetadata(DECORATORS.API_PARAMETERS, ctrl.prototype.create).find(
        (p: any) => p.in === 'body',
      ).examples;
    expect(Object.values(bodyOf(ApiV1InvoicesController))[0]).toMatchObject({
      value: examples.INVOICE_REQUEST_EXAMPLE,
    });
    expect(Object.values(bodyOf(ApiV1CreditNotesController))[0]).toMatchObject({
      value: examples.CREDIT_NOTE_REQUEST_EXAMPLE,
    });
    expect(Object.values(bodyOf(ApiV1DebitNotesController))[0]).toMatchObject({
      value: examples.DEBIT_NOTE_REQUEST_EXAMPLE,
    });

    const invoiceErrors = await validateV1Body(CreateInvoiceDto, {
      ...examples.INVOICE_REQUEST_EXAMPLE,
      invoice_type: 'sales_invoice',
    }).then(
      () => null,
      (e) => (e.getResponse() as any).details.fields,
    );
    expect(invoiceErrors).toBeNull();
    await expect(
      validateV1Body(CreateCreditNoteDto, examples.CREDIT_NOTE_REQUEST_EXAMPLE),
    ).resolves.toBeDefined();
    await expect(
      validateV1Body(CreateDebitNoteDto, examples.DEBIT_NOTE_REQUEST_EXAMPLE),
    ).resolves.toBeDefined();
  });

  it('the invoicing controllers are tagged and Flujos is not part of this reference', () => {
    const tags = (c: any) => Reflect.getMetadata(DECORATORS.API_TAGS, c);
    expect(tags(ApiV1InvoicesController)).toEqual(['Facturas']);
    expect(tags(ApiV1CreditNotesController)).toEqual(['Notas crédito']);
    expect(tags(ApiV1DebitNotesController)).toEqual(['Notas débito']);
    expect(tags(ApiV1SupportDocumentsController)).toEqual(['Documentos soporte']);
    expect(tags(ApiV1SupportAdjustmentNotesController)).toEqual(['Notas de ajuste']);
    expect(tags(ApiV1WorkflowsController)).toBeUndefined();
  });

  it('documents electronic payroll: its path and tag survive the filter, and its example is a valid body', async () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: { '/v1/payroll-documents': {}, '/v1/payroll-documents/{id}/xml': {}, '/store/payroll': {} },
      tags: [{ name: 'Nómina electrónica' }],
    };
    const out = filterFiscalDocument(doc);
    expect(Object.keys(out.paths).sort()).toEqual(['/v1/payroll-documents', '/v1/payroll-documents/{id}/xml']);
    expect(out.tags!.map((t) => t.name)).toEqual(['Nómina electrónica']);
    expect(Reflect.getMetadata(DECORATORS.API_TAGS, ApiV1PayrollController)).toEqual(['Nómina electrónica']);
    const bodyExamples = Reflect.getMetadata(DECORATORS.API_PARAMETERS, ApiV1PayrollController.prototype.create).find(
      (p: any) => p.in === 'body',
    ).examples;
    expect(Object.values(bodyExamples)[0]).toMatchObject({ value: examples.PAYROLL_REQUEST_EXAMPLE });
    await expect(validateV1Body(V1CreatePayrollDocumentDto, examples.PAYROLL_REQUEST_EXAMPLE)).resolves.toBeDefined();
    expect(examples.PAYROLL_TEST_RESPONSE_EXAMPLE.data).toMatchObject({ test: true, environment: 'test' });
    expect(examples.PAYROLL_TEST_RESPONSE_EXAMPLE.data.number).toMatch(/^PRUEBA-NE-/);
    expect(Object.keys(examples.PAYROLL_TEST_RESPONSE_EXAMPLE.data).sort()).toEqual(
      Object.keys(examples.PAYROLL_RESPONSE_EXAMPLE.data).sort(),
    );
  });

  it('no example carries a credential (only placeholders)', () => {
    const text = JSON.stringify(examples);
    expect(text).not.toMatch(/vdx_(live|test)_[0-9a-f]{6}_/);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // JWT-looking
  });
  it('documents the test-key simulation (P26) with the same keys the simulator returns', async () => {
    const config = { get: (k: string) => (k === 'JWT_SECRET' ? 'openapi-spec-secret' : undefined) } as unknown as ConfigService;
    const sim = new ApiV1TestModeService(config).invoice(
      { store_id: 1 },
      'k',
      examples.INVOICE_REQUEST_EXAMPLE,
      await validateV1Body(CreateInvoiceDto, {
        ...examples.INVOICE_REQUEST_EXAMPLE,
        invoice_type: 'sales_invoice',
      }),
    );
    const doc = examples.INVOICE_TEST_RESPONSE_EXAMPLE.data;
    expect(Object.keys(doc).sort()).toEqual(Object.keys(sim).sort());
    expect(Object.keys(examples.INVOICE_RESPONSE_EXAMPLE.data).sort()).toEqual(Object.keys(sim).sort());
    for (const d of [
      doc,
      examples.CREDIT_NOTE_TEST_RESPONSE_EXAMPLE.data,
      examples.DEBIT_NOTE_TEST_RESPONSE_EXAMPLE.data,
    ]) {
      expect(d).toMatchObject({ test: true, environment: 'test' });
      expect(String(d.id)).toMatch(/^test_/);
      expect(d.number).toMatch(/^PRUEBA-/);
      expect(d.cufe).toMatch(/^TEST/);
    }
    expect(examples.INVOICE_RESPONSE_EXAMPLE.data).toMatchObject({ test: false, environment: 'live' });
    // The test note examples differ from live only in the simulated related invoice.
    await expect(
      validateV1Body(CreateCreditNoteDto, { ...examples.CREDIT_NOTE_TEST_REQUEST_EXAMPLE, related_invoice_id: 1 }),
    ).resolves.toBeDefined();
    expect(examples.CREDIT_NOTE_TEST_REQUEST_EXAMPLE.related_invoice_id).toMatch(/^test_/);
    expect(examples.DEBIT_NOTE_TEST_REQUEST_EXAMPLE.related_invoice_id).toMatch(/^test_/);
  });

  it('documents the support document and its adjustment note with valid bodies and the simulator keys', async () => {
    const bodyOf = (ctrl: any) =>
      Reflect.getMetadata(DECORATORS.API_PARAMETERS, ctrl.prototype.create).find(
        (p: any) => p.in === 'body',
      ).examples;
    expect(Object.values(bodyOf(ApiV1SupportDocumentsController))[0]).toMatchObject({
      value: examples.SUPPORT_DOCUMENT_REQUEST_EXAMPLE,
    });
    expect(Object.values(bodyOf(ApiV1SupportAdjustmentNotesController))[0]).toMatchObject({
      value: examples.SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE,
    });
    for (const body of [examples.SUPPORT_DOCUMENT_REQUEST_EXAMPLE, examples.SUPPORT_DOCUMENT_BY_ID_REQUEST_EXAMPLE]) {
      await expect(
        validateV1Body(V1SupportDocumentDto, { ...body, invoice_type: 'support_document' }),
      ).resolves.toBeDefined();
    }
    await expect(
      validateV1Body(CreateInvoiceDto, { ...examples.SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE, invoice_type: 'support_adjustment_note' }),
    ).resolves.toBeDefined();

    const config = { get: (k: string) => (k === 'JWT_SECRET' ? 'openapi-spec-secret' : undefined) } as unknown as ConfigService;
    const { supplier, ...core } = await validateV1Body(V1SupportDocumentDto, {
      ...examples.SUPPORT_DOCUMENT_REQUEST_EXAMPLE,
      invoice_type: 'support_document',
    });
    const sim = new ApiV1TestModeService(config).supportDocument({ store_id: 1 }, 'k', examples.SUPPORT_DOCUMENT_REQUEST_EXAMPLE, core as CreateInvoiceDto, supplier);
    const keys = (o: object) => Object.keys(o).sort();
    expect(keys(examples.SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE.data)).toEqual(keys(sim));
    expect(keys(examples.SUPPORT_DOCUMENT_RESPONSE_EXAMPLE.data)).toEqual(keys(sim));
    expect(keys(examples.SUPPORT_ADJUSTMENT_NOTE_TEST_RESPONSE_EXAMPLE.data)).toEqual(keys(sim));
    expect(sim.number).toMatch(/^PRUEBA-DS-/);
    expect(examples.SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE.data.number).toMatch(/^PRUEBA-DS-/);
    expect(examples.SUPPORT_ADJUSTMENT_NOTE_TEST_RESPONSE_EXAMPLE.data.number).toMatch(/^PRUEBA-NAS-/);
    expect(examples.SUPPORT_ADJUSTMENT_NOTE_TEST_REQUEST_EXAMPLE.related_invoice_id).toMatch(/^test_/);
  });

  it('documents RADIAN events and received invoices: paths and tags survive the filter, one valid example each', async () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: {
        '/v1/invoices/{id}/events': {},
        '/v1/received-invoices': {},
        '/v1/received-invoices/{id}': {},
        '/store/received-documents': {},
      },
      tags: [{ name: 'Eventos RADIAN' }, { name: 'Facturas recibidas' }],
    };
    const out = filterFiscalDocument(doc);
    expect(Object.keys(out.paths).sort()).toEqual([
      '/v1/invoices/{id}/events',
      '/v1/received-invoices',
      '/v1/received-invoices/{id}',
    ]);
    expect(out.tags!.map((t) => t.name)).toEqual(['Eventos RADIAN', 'Facturas recibidas']);
    expect(Reflect.getMetadata(DECORATORS.API_TAGS, ApiV1EventsController)).toEqual(['Eventos RADIAN']);
    expect(Reflect.getMetadata(DECORATORS.API_TAGS, ApiV1ReceivedDocumentsController)).toEqual(['Facturas recibidas']);

    const bodyOf = (ctrl: any, handler: string) =>
      Reflect.getMetadata(DECORATORS.API_PARAMETERS, ctrl.prototype[handler]).find((p: any) => p.in === 'body').examples;
    const events = Object.values(bodyOf(ApiV1EventsController, 'register')) as any[];
    expect(events.map((e) => e.value.event_code)).toEqual(['030', '031', '034']);
    for (const e of events) await expect(validateV1Body(RegisterDianEventDto, e.value)).resolves.toBeDefined();
    const received = Object.values(bodyOf(ApiV1ReceivedDocumentsController, 'create')) as any[];
    expect(received[0].value).toEqual(examples.RECEIVED_STRUCTURED_REQUEST_EXAMPLE);
    await expect(
      validateV1Body(ManualReceivedDocumentDto, examples.RECEIVED_STRUCTURED_REQUEST_EXAMPLE),
    ).resolves.toBeDefined();
    expect(Object.keys(examples.EVENT_TEST_RESPONSE_EXAMPLE.data).sort()).toEqual(
      Object.keys(examples.EVENT_RESPONSE_EXAMPLE.data).sort(),
    );
    expect(Object.keys(examples.RECEIVED_TEST_RESPONSE_EXAMPLE.data).sort()).toEqual(
      Object.keys(examples.RECEIVED_RESPONSE_EXAMPLE.data).sort(),
    );
  });
});
