import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, from } from 'rxjs';
import { RequestContextService } from '../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { RequestContextInterceptor } from '../../common/interceptors/request-context.interceptor';
import { PermissionsGuard } from '../../domains/auth/guards/permissions.guard';
import { ApiKeyFailureLimiter } from '../../domains/store/integrations/api-keys/api-key-failure-limiter';
import { ApiKeyGuard } from '../../domains/store/integrations/api-keys/api-key.guard';
import { effectivePermissions } from '../../domains/store/integrations/api-keys/api-key.util';
import { ApiV1DocumentsService } from '../../domains/api-v1/fiscal/api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from '../../domains/api-v1/fiscal/api-v1-fiscal-environment.service';
import { ApiV1IdempotencyService } from '../../domains/api-v1/fiscal/api-v1-idempotency.service';
import { ApiV1NotesService } from '../../domains/api-v1/fiscal/api-v1-notes.service';
import { ApiV1TestModeService } from '../../domains/api-v1/fiscal/api-v1-test-mode.service';

/**
 * In-memory kit for the `/api/v1` fiscal surface: two stores (1 and 2) of the
 * same organization, the real request chain (ApiKeyGuard → PermissionsGuard →
 * RequestContextInterceptor → controller) and the real `/v1` services over
 * fakes of the invoicing services. The store-scoped Prisma fake filters by
 * the context's store, like `StorePrismaService` does.
 */
export function buildFiscalKit() {
  const db = {
    invoices: [] as any[],
    idem: [] as any[],
    /** DIAN own-software configurations per store. */
    dian: { 1: ['production'], 2: ['production'] } as Record<number, string[]>,
  };
  let seq = 0;
  const ctxStore = () => RequestContextService.getContext()?.store_id;

  const storePrisma: any = {
    invoices: {
      findFirst: jest.fn(async ({ where }: any) => {
        const types: string[] | undefined = where.invoice_type?.in;
        return (
          db.invoices.find(
            (r) =>
              r.store_id === ctxStore() &&
              r.id === where.id &&
              (!types || types.includes(r.invoice_type)),
          ) ?? null
        );
      }),
    },
  };

  const idemTable = {
    create: jest.fn(async ({ data }: any) => {
      const dup = db.idem.find(
        (r) =>
          r.store_id === data.store_id &&
          r.environment === data.environment &&
          r.resource === data.resource &&
          r.idempotency_key === data.idempotency_key,
      );
      if (dup) throw Object.assign(new Error('unique'), { code: 'P2002' });
      const row = {
        id: ++seq,
        document_id: null,
        created_at: new Date(),
        updated_at: new Date(),
        ...data,
      };
      db.idem.push(row);
      return { id: row.id };
    }),
    findFirst: jest.fn(async ({ where }: any) =>
      db.idem.find((r) =>
        Object.entries(where).every(([k, v]) => r[k] === v),
      ) ?? null,
    ),
    update: jest.fn(async ({ where, data }: any) => {
      const r = db.idem.find((x) => x.id === where.id);
      Object.assign(r, data);
      return r;
    }),
    updateMany: jest.fn(async () => ({ count: 0 })),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = db.idem.length;
      db.idem = db.idem.filter(
        (r) => !(r.id === where.id && r.status === where.status),
      );
      return { count: before - db.idem.length };
    }),
  };
  const globalPrisma: any = {
    api_v1_idempotency_keys: idemTable,
    dian_configurations: {
      findMany: jest.fn(async ({ where }: any) =>
        (db.dian[where.accounting_entity_id / 100] ?? []).map((environment) => ({
          environment,
        })),
      ),
    },
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn(async ({ store_id }: any) => ({
      id: store_id * 100,
    })),
  };

  /** Fake of `InvoicingService`: create (by client_request_id) and list. */
  const invoicing: any = {
    createIdempotently: jest.fn(async (dto: any) => {
      const existing = db.invoices.find(
        (r) =>
          r.store_id === ctxStore() &&
          r.client_request_id === dto.client_request_id,
      );
      if (existing) return { invoice: existing, replayed: true };
      const row = {
        id: ++seq,
        store_id: ctxStore(),
        invoice_type: dto.invoice_type,
        client_request_id: dto.client_request_id,
        status: 'draft',
        dian_status: 'pending',
        issue_date: dto.issue_date,
        total_amount: 1190,
        customer_name: dto.customer_name ?? null,
      };
      db.invoices.push(row);
      return { invoice: row, replayed: false };
    }),
    findAll: jest.fn(async (q: any) => {
      const data = db.invoices.filter(
        (r) => r.store_id === ctxStore() && r.invoice_type === q.invoice_type,
      );
      return { data, meta: { total: data.length, page: q.page, limit: q.limit } };
    }),
  };
  const accept = (row: any) => {
    row.status = 'accepted';
    row.dian_status = 'accepted';
    row.cufe = `CUFE-${row.id}`;
    row.xml_document = `<Invoice><ID>${row.id}</ID></Invoice>`;
    return row;
  };
  const emission: any = {
    emitCreated: jest.fn(async (created: any) => ({
      invoice: accept(db.invoices.find((r) => r.id === created.id)),
      emission: { attempted: true, success: true, phase: null },
    })),
  };
  const createNote = (type: string) =>
    jest.fn(async (dto: any) => {
      const row = {
        id: ++seq,
        store_id: ctxStore(),
        invoice_type: type,
        related_invoice_id: dto.related_invoice_id,
        status: 'draft',
        dian_status: 'pending',
      };
      db.invoices.push(row);
      return row;
    });
  const creditNotes: any = {
    createCreditNote: createNote('credit_note'),
    createDebitNote: createNote('debit_note'),
    issueNote: jest.fn(async (id: number) => {
      const row = db.invoices.find((r) => r.id === id);
      if (!row || row.store_id !== ctxStore()) {
        throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
      }
      return { invoice: accept(row) };
    }),
  };
  const pdf: any = {
    getPdf: jest.fn(async (id: number) => `https://s3.example/invoice-${id}.pdf`),
  };
  const delivery: any = { deliver: jest.fn(async () => ({ sent: true })) };
  const flow: any = { getDianStatus: jest.fn(async () => ({ is_valid: true })) };
  const responses: any = {
    success: (d: any) => d,
    created: (d: any) => d,
    updated: (d: any) => d,
    paginated: (data: any, total: number) => ({ data, total }),
  };

  const documents = new ApiV1DocumentsService(storePrisma);
  const environment = new ApiV1FiscalEnvironmentService(globalPrisma, fiscalScope);
  const idempotency = new ApiV1IdempotencyService(globalPrisma);
  const testMode = new ApiV1TestModeService();
  const notes = new ApiV1NotesService(
    creditNotes,
    invoicing,
    documents,
    environment,
    idempotency,
    testMode,
  );

  /**
   * Every fake that reaches the invoicing core, the data or the outside
   * (numbering lives inside `createIdempotently` / `createCreditNote` /
   * `createDebitNote`). A simulated (test key) request must call none.
   */
  const coreSpies = () => ({
    'invoicing.createIdempotently': invoicing.createIdempotently,
    'invoicing.findAll': invoicing.findAll,
    'emission.emitCreated': emission.emitCreated,
    'creditNotes.createCreditNote': creditNotes.createCreditNote,
    'creditNotes.createDebitNote': creditNotes.createDebitNote,
    'creditNotes.issueNote': creditNotes.issueNote,
    'storePrisma.invoices.findFirst': storePrisma.invoices.findFirst,
    'idempotency.create': idemTable.create,
    'idempotency.update': idemTable.update,
    'dian_configurations.findMany': globalPrisma.dian_configurations.findMany,
    'fiscalScope.resolve': fiscalScope.resolveAccountingEntityForFiscal,
    'pdf.getPdf': pdf.getPdf,
    'delivery.deliver': delivery.deliver,
    'flow.getDianStatus': flow.getDianStatus,
  });
  /** Names of the core fakes that were called (empty = nothing touched). */
  const touchedCore = () =>
    Object.entries(coreSpies())
      .filter(([, fn]) => (fn as jest.Mock).mock.calls.length > 0)
      .map(([name]) => name);

  const reflector = new Reflector();
  const permissionsGuard = new PermissionsGuard(reflector);
  const interceptor = new RequestContextInterceptor();

  function principal(over: {
    store_id?: number;
    environment?: 'test' | 'live';
    scopes?: string[];
    userPerms?: string[];
  } = {}) {
    const scopes = over.scopes ?? ['fiscal:documents:read', 'fiscal:documents:write'];
    return {
      api_key_id: 7,
      store_id: over.store_id ?? 1,
      organization_id: 1,
      user_id: 3,
      environment: over.environment ?? 'live',
      scopes,
      permissions: effectivePermissions(
        over.userPerms ?? ['invoicing:read', 'invoicing:write'],
        scopes,
      ),
    };
  }

  /**
   * Runs one request through the chain. `build(req)` returns the handler
   * arguments (it receives the request so it can pass `@Req()`).
   */
  async function call<C extends object>(
    ctrl: C,
    ctrlClass: new (...a: any[]) => C,
    handler: string,
    p: ReturnType<typeof principal>,
    build: (req: any) => unknown[],
    method = 'GET',
  ): Promise<any> {
    const auth: any = { authenticate: jest.fn(async () => p) };
    const access: any = { canUseModule: jest.fn(async () => ({ mode: 'allow' })) };
    const guard = new ApiKeyGuard(
      auth,
      access,
      { isEnforce: () => true } as any,
      new ApiKeyFailureLimiter(),
    );
    const req: any = {
      method,
      headers: { 'x-api-key': `vdx_${p.environment}_abc123_zzzzzzzz` },
      query: {},
    };
    const res = { setHeader: jest.fn() };
    const http = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    };
    await guard.canActivate(http as any);
    permissionsGuard.canActivate({
      ...http,
      getHandler: () => (ctrlClass.prototype as any)[handler],
      getClass: () => ctrlClass,
    } as any);
    return firstValueFrom(
      interceptor.intercept(http as any, {
        handle: () => from((ctrl as any)[handler](...build(req))),
      } as any),
    );
  }

  return {
    db,
    storePrisma,
    globalPrisma,
    invoicing,
    emission,
    creditNotes,
    pdf,
    delivery,
    flow,
    responses,
    documents,
    environment,
    idempotency,
    notes,
    testMode,
    touchedCore,
    principal,
    call,
  };
}

/** Captures the rejection of a promise (fails the test if it resolves). */
export async function failure(p: Promise<unknown>): Promise<VendixHttpException> {
  try {
    await p;
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected rejection');
}

export const errorCode = (e: VendixHttpException) =>
  (e.getResponse() as any).error_code;

/** Minimal valid `/v1/invoices` body. */
export const INVOICE_BODY = {
  issue_date: '2026-12-03',
  customer_name: 'Cliente Uno',
  items: [{ description: 'Servicio', quantity: 1, unit_price: 1000 }],
};
