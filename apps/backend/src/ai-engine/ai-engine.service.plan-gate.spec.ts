import { AIEngineService } from './ai-engine.service';
import { RequestContextService } from '../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../common/errors';
import { IMPORT_STATE_ONLY_APPS } from '../domains/store/imports/contracts/import-decisions';

/**
 * Importador universal §8.2 (u1-02, D1/D3/D14): `planGate: 'state_only'`,
 * `providerPreferences` and the log redaction of the importer apps.
 *
 * The real gates run here (`runSubscriptionGate`, `consumeSubscriptionQuota`);
 * only the subscription services, the pool and the provider are fakes. The
 * subscription fake answers like `SubscriptionAccessService` does for a
 * Starter plan in shadow mode with `async_queue.enabled = false`.
 */
const USAGE = { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 };
const STORE_ID = 7;
const NIT = '900123456';

type AccessResult = {
  allowed: boolean;
  mode: 'allow' | 'warn' | 'block';
  severity: string;
  reason?: string;
  subscription_state: string;
  plan_id: number | null;
  has_record: boolean;
};

const STARTER_SHADOW_NO_ASYNC: AccessResult = {
  allowed: false,
  mode: 'block',
  severity: 'blocker',
  reason: 'SUBSCRIPTION_005',
  subscription_state: 'active',
  plan_id: 1,
  has_record: true,
};

const ACTIVE_MODULE: AccessResult = {
  allowed: true,
  mode: 'allow',
  severity: 'none',
  subscription_state: 'active',
  plan_id: 1,
  has_record: true,
};

function appRow(key: string, category = 'async_queue') {
  return {
    key,
    is_active: true,
    config_id: 5,
    fallback_config_id: null,
    model_type: 'text',
    system_prompt: 'sys',
    prompt_template: null,
    ai_feature_category: category,
    temperature: null,
    max_tokens: 100,
    retry_config: null,
    output_format: 'json',
  };
}

function build(
  opts: {
    feature?: AccessResult;
    module?: AccessResult;
    chat?: jest.Mock;
    poolPaused?: boolean;
  } = {},
) {
  const prisma = {
    ai_engine_applications: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) =>
        appRow(where.key),
      ),
    },
  };
  const logRequest = jest.fn().mockResolvedValue(undefined);
  const access = {
    canUseAIFeature: jest.fn(async () => opts.feature ?? STARTER_SHADOW_NO_ASYNC),
    canUseModule: jest.fn(async () => opts.module ?? ACTIVE_MODULE),
    consumeAIQuota: jest.fn(async () => undefined),
  };
  const pool = {
    assertAvailable: jest.fn(async () => {
      if (opts.poolPaused) throw new VendixHttpException(ErrorCodes.AI_POOL_001);
    }),
    consume: jest.fn(async () => undefined),
  };
  const service = new AIEngineService(
    prisma as any,
    { get: jest.fn() } as any,
    { on: jest.fn() } as any,
    {
      calculateCost: jest.fn().mockReturnValue(0),
      logRequest,
    } as any,
    { emit: jest.fn() } as any,
    access as any,
    // STORE_GATE_ENFORCE default (≠ 'false'): the gate enforces.
    { isEnforce: jest.fn().mockReturnValue(true) } as any,
    undefined,
    pool as any,
  );
  jest.spyOn(service as any, 'checkRateLimit').mockResolvedValue(undefined);
  const chat =
    opts.chat ??
    jest.fn().mockResolvedValue({
      success: true,
      content: '{"tables":[]}',
      usage: USAGE,
      finish_reason: 'stop',
    });
  (service as any).providers.set(5, { chat });
  const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
  return { service, access, pool, chat, logRequest, warn };
}

const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.asyncLocalStorage.run(
    { store_id: STORE_ID, organization_id: 3, request_id: 'req-1' } as any,
    fn,
  );

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return (err as VendixHttpException).errorCode;
  }
}

describe('AIEngineService planGate state_only (importador §8.2, u1-02)', () => {
  it('la lista cerrada es la de import-decisions (solo apps import_*)', () => {
    expect(IMPORT_STATE_ONLY_APPS).toEqual([
      'import_classifier',
      'import_document_extract',
    ]);
  });

  it('(a) Starter en shadow sin async_queue: import_document_extract lee sin SUBSCRIPTION_005 y el pool sube en los tokens de la llamada', async () => {
    const { service, access, pool, chat } = build();

    const res = await inStore(() =>
      service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );

    expect(res.success).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(access.canUseAIFeature).not.toHaveBeenCalled();
    expect(access.canUseModule).toHaveBeenCalledWith(STORE_ID, 'imports');
    expect(pool.assertAvailable).toHaveBeenCalledWith(STORE_ID);
    expect(pool.consume).toHaveBeenCalledTimes(1);
    expect(pool.consume).toHaveBeenCalledWith(
      STORE_ID,
      1200,
      expect.stringMatching(/^req-1:.+:pool$/),
      undefined,
      expect.objectContaining({ kind: 'document' }),
    );
  });

  it('sin consumo de unidades async_queue con state_only (un Pro con 1.000 jobs no se agota por importar)', async () => {
    const { service, access } = build();

    await inStore(() =>
      service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );

    expect(access.consumeAIQuota).not.toHaveBeenCalled();
  });

  it('(b) Pro con async_queue agotado (SUBSCRIPTION_006) lee igual con state_only', async () => {
    const { service, chat } = build({
      feature: { ...STARTER_SHADOW_NO_ASYNC, reason: 'SUBSCRIPTION_006', plan_id: 2 },
    });

    const res = await inStore(() =>
      service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );

    expect(res.success).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('control: la misma app sin planGate sigue con la puerta completa (SUBSCRIPTION_005) y cuenta su unidad async_queue', async () => {
    const blocked = build();
    expect(
      await codeOf(inStore(() => blocked.service.run('import_document_extract'))),
    ).toBe('SUBSCRIPTION_005');
    expect(blocked.chat).not.toHaveBeenCalled();

    const allowed = build({ feature: ACTIVE_MODULE });
    await inStore(() => allowed.service.run('import_document_extract'));
    expect(allowed.access.consumeAIQuota).toHaveBeenCalledWith(
      STORE_ID,
      'async_queue',
      1,
      expect.any(String),
    );
  });

  it('(c) otra app con planGate state_only se rechaza: puerta completa, SUBSCRIPTION_005 y AI_GATE_STATE_ONLY_REJECTED', async () => {
    const { service, chat, access, warn } = build();

    const code = await codeOf(
      inStore(() =>
        service.run('payment_receipt_vision', {}, [], { planGate: 'state_only' }),
      ),
    );

    expect(code).toBe('SUBSCRIPTION_005');
    expect(access.canUseAIFeature).toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'AI_GATE_STATE_ONLY_REJECTED',
    );
  });

  it('(d) tienda suspended con state_only: lanza el SUBSCRIPTION_00x de su estado con details.gate = state y el pool no cambia', async () => {
    const { service, chat, pool } = build({
      module: {
        allowed: false,
        mode: 'block',
        severity: 'blocker',
        reason: 'SUBSCRIPTION_008',
        subscription_state: 'suspended',
        plan_id: 1,
        has_record: true,
      },
    });

    let thrown: VendixHttpException | undefined;
    try {
      await inStore(() =>
        service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
      );
    } catch (err) {
      thrown = err as VendixHttpException;
    }

    expect(thrown).toBeInstanceOf(VendixHttpException);
    expect(thrown!.errorCode).toBe('SUBSCRIPTION_008');
    const body = thrown!.getResponse() as { details: Record<string, unknown> };
    expect(body.details).toEqual(
      expect.objectContaining({
        gate: 'state',
        subscription_state: 'suspended',
        plan_id: 1,
        has_record: true,
      }),
    );
    expect(chat).not.toHaveBeenCalled();
    expect(pool.consume).not.toHaveBeenCalled();
  });

  it('estado en gracia (warn) no bloquea; un reason desconocido cae en SUBSCRIPTION_004', async () => {
    const grace = build({
      module: { ...ACTIVE_MODULE, allowed: true, mode: 'warn', subscription_state: 'grace_soft' },
    });
    const ok = await inStore(() =>
      grace.service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );
    expect(ok.success).toBe(true);

    const unknown = build({
      module: { ...ACTIVE_MODULE, allowed: false, mode: 'block', reason: 'NOT_A_CODE' },
    });
    expect(
      await codeOf(
        inStore(() =>
          unknown.service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
        ),
      ),
    ).toBe('SUBSCRIPTION_004');
  });

  it('state_only no salta la puerta del pool: con el pool pausado lanza AI_POOL_001', async () => {
    const { service, chat } = build({ poolPaused: true });

    expect(
      await codeOf(
        inStore(() =>
          service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
        ),
      ),
    ).toBe('AI_POOL_001');
    expect(chat).not.toHaveBeenCalled();
  });

  it('planGate y providerPreferences nunca llegan al proveedor como opciones de servidor ajenas', async () => {
    const { service, chat } = build();

    await inStore(() =>
      service.run('import_document_extract', {}, [], {
        planGate: 'state_only',
        providerPreferences: { data_collection: 'deny' },
      }),
    );

    const providerOptions = chat.mock.calls[0][1];
    expect(providerOptions).not.toHaveProperty('planGate');
    expect(providerOptions.providerPreferences).toEqual({ data_collection: 'deny' });
  });

  it('app ajena con providerPreferences: el motor la descarta (el proveedor recibe lo de hoy)', async () => {
    const { service, chat, warn } = build({ feature: ACTIVE_MODULE });

    await inStore(() =>
      service.run('payment_receipt_vision', {}, [], {
        providerPreferences: { data_collection: 'deny' },
      }),
    );
    const withOption = chat.mock.calls[0][1];
    await inStore(() => service.run('payment_receipt_vision'));
    const today = chat.mock.calls[1][1];

    expect(withOption).not.toHaveProperty('providerPreferences');
    expect(withOption).toEqual(today);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'AI_PROVIDER_PREFERENCES_REJECTED',
    );
  });

  it('sin tienda en el contexto (llamador interno) state_only no consulta la suscripción, como hoy', async () => {
    const { service, access, chat } = build();

    await service.run('import_document_extract', {}, [], { planGate: 'state_only' });

    expect(access.canUseModule).not.toHaveBeenCalled();
    expect(access.canUseAIFeature).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('AIEngineService log de las apps import_* (§3.4 regla 13, u1-02)', () => {
  const lastLog = (logRequest: jest.Mock) =>
    logRequest.mock.calls[logRequest.mock.calls.length - 1][0];

  it('(j) error de validación en import_document_extract: validation_error solo con código y ruta, sin el NIT', async () => {
    const { service, logRequest } = build();
    const verdict = `invalid_type at $.tables[0].rows[3][2] (value "${NIT}"); schema: /tables/0 must be string`;

    await inStore(() =>
      service.run('import_document_extract', {}, [], {
        planGate: 'state_only',
        logContext: { attempt: 1, validate: () => verdict },
      }),
    );

    const row = lastLog(logRequest);
    expect(row.validation_error).toBe('invalid_type at $.tables[0].rows[3][2]');
    expect(JSON.stringify(row)).not.toContain(NIT);
  });

  it('veredicto sin código reconocible en una app import_*: queda un código genérico, nunca el texto', async () => {
    const { service, logRequest } = build();

    await inStore(() =>
      service.run('import_document_extract', {}, [], {
        planGate: 'state_only',
        logContext: { validate: () => `El NIT ${NIT} no cuadra` },
      }),
    );

    expect(lastLog(logRequest).validation_error).toBe('invalid_output');
  });

  it('en otra app el veredicto se guarda igual que hoy', async () => {
    const { service, logRequest } = build({ feature: ACTIVE_MODULE });
    const verdict = `schema: /rows/0/nit must be integer (${NIT})`;

    await inStore(() =>
      service.run('payment_receipt_vision', {}, [], {
        logContext: { validate: () => verdict },
      }),
    );

    expect(lastLog(logRequest).validation_error).toBe(verdict);
  });

  it('error del proveedor en una app import_*: error_message es solo el código; en otra app, el texto de hoy', async () => {
    const failing = () =>
      jest.fn().mockResolvedValue({
        success: false,
        error: `Invalid output near "${NIT}"`,
        error_code: 'provider_error',
      });

    const imp = build({ chat: failing() });
    await inStore(() =>
      imp.service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );
    expect(lastLog(imp.logRequest).error_message).toBe('provider_error');

    const other = build({ chat: failing(), feature: ACTIVE_MODULE });
    await inStore(() => other.service.run('payment_receipt_vision'));
    expect(lastLog(other.logRequest).error_message).toBe(`Invalid output near "${NIT}"`);
  });

  it('primario fallido con fallback en una app import_*: la fila del primario guarda solo el código', async () => {
    const { service, logRequest, chat } = build({
      chat: jest.fn().mockResolvedValue({
        success: false,
        error: `Bad JSON near "${NIT}"`,
        error_code: 'provider_error',
      }),
    });
    (service as any).prisma.ai_engine_applications.findUnique.mockImplementation(
      async ({ where }: { where: { key: string } }) => ({
        ...appRow(where.key),
        fallback_config_id: 6,
      }),
    );
    const fallbackChat = jest.fn().mockResolvedValue({
      success: true,
      content: '{}',
      usage: USAGE,
      finish_reason: 'stop',
    });
    (service as any).providers.set(6, { chat: fallbackChat });

    await inStore(() =>
      service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(fallbackChat).toHaveBeenCalledTimes(1);
    const rows = logRequest.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.config_id === 5)?.error_message).toBe('provider_error');
    expect(JSON.stringify(rows)).not.toContain(NIT);
  });

  it('una excepción en una app import_* deja en error_message solo su código', async () => {
    const { service, logRequest } = build({
      module: { ...ACTIVE_MODULE, allowed: false, mode: 'block', reason: 'SUBSCRIPTION_008' },
    });

    await codeOf(
      inStore(() =>
        service.run('import_document_extract', {}, [], { planGate: 'state_only' }),
      ),
    );

    expect(lastLog(logRequest).error_message).toBe('SUBSCRIPTION_008');
  });
});
