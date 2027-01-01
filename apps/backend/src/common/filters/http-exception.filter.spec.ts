import { HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './http-exception.filter';
import { ErrorCodes, VendixHttpException } from '../errors';
import { markPaymentApplied } from '../errors/mark-payment-applied.util';

function makeHost() {
  const res: any = {
    statusCode: 0,
    body: null as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ method: 'GET', url: '/api/ecommerce/catalog' }),
    }),
  };
  return { host, res };
}

describe('AllExceptionsFilter throttler mapping (D.3 / ERR-22)', () => {
  const filter = new AllExceptionsFilter();

  it('429 sin código (ThrottlerException de fábrica) ⇒ RATE_LIMIT_001', () => {
    const { host, res } = makeHost();

    filter.catch(new ThrottlerException(), host as any);

    expect(res.statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(res.body.error_code).toBe('RATE_LIMIT_001');
    expect(res.body.error_code).toBe(ErrorCodes.RATE_LIMIT_001.code);
  });

  it('429 de dominio conserva su código (no lo tapa RATE_LIMIT_001)', () => {
    const { host, res } = makeHost();

    filter.catch(
      new VendixHttpException(ErrorCodes.SUP_PQR_005),
      host as any,
    );

    expect(res.statusCode).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(res.body.error_code).toBe('SUP_PQR_005');
  });
});

describe('AllExceptionsFilter — transacción vencida y pool agotado (S4)', () => {
  const filter = new AllExceptionsFilter();
  const BUSY = 'El sistema está ocupado, intenta de nuevo en unos segundos';
  const prismaError = (code: string, message: string) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => consoleError.mockRestore());

  it('P2028 (transacción vencida) ⇒ 503 SYS_BUSY_001 con el mensaje exacto, sin el texto de Prisma', () => {
    const { host, res } = makeHost();

    filter.catch(
      prismaError(
        'P2028',
        'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 7344 ms passed since the start of the transaction.',
      ),
      host as any,
    );

    expect(res.statusCode).toBe(503);
    expect(res.body.error_code).toBe('SYS_BUSY_001');
    expect(res.body.message).toBe(BUSY);
    expect(JSON.stringify(res.body)).not.toContain('Transaction API error');
  });

  it('P2024 (pool agotado) ⇒ 503 SYS_BUSY_001 con el mensaje exacto', () => {
    const { host, res } = makeHost();

    filter.catch(
      prismaError('P2024', 'Timed out fetching a new connection from the connection pool.'),
      host as any,
    );

    expect(res.statusCode).toBe(503);
    expect(res.body.error_code).toBe('SYS_BUSY_001');
    expect(res.body.message).toBe(BUSY);
  });

  it('el código del catálogo lleva el mismo 503 y el mismo mensaje cuando un servicio lo lanza', () => {
    const { host, res } = makeHost();

    filter.catch(new VendixHttpException(ErrorCodes.SYS_BUSY_001), host as any);

    expect(res.statusCode).toBe(503);
    expect(res.body.error_code).toBe('SYS_BUSY_001');
    expect(res.body.message).toBe(BUSY);
  });

  it('otro error conocido de Prisma sin traducción (P2010) sigue siendo 500 SYS_INTERNAL_001', () => {
    const { host, res } = makeHost();

    filter.catch(prismaError('P2010', 'Raw query failed.'), host as any);

    expect(res.statusCode).toBe(500);
    expect(res.body.error_code).toBe('SYS_INTERNAL_001');
  });
});

describe('AllExceptionsFilter — mapeo Prisma P2002/P2025/P2003 y 500 genérico (FQ2 · RQ2.2)', () => {
  const filter = new AllExceptionsFilter();
  const prismaError = (
    code: string,
    message: string,
    meta?: Record<string, unknown>,
  ) =>
    new Prisma.PrismaClientKnownRequestError(message, {
      code,
      clientVersion: 'test',
      meta,
    });
  let consoleError: jest.SpyInstance;
  const env = process.env.NODE_ENV;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    consoleError.mockRestore();
    process.env.NODE_ENV = env;
  });

  const RAW =
    'Unique constraint failed on the fields: (`store_id`,`prefix`) Invalid `prisma.invoice_resolutions.create()` invocation';

  it('P2002 ⇒ 409 SYS_DUPLICATE_001 con el mensaje exacto y sin texto de Prisma ni tablas', () => {
    const { host, res } = makeHost();

    filter.catch(prismaError('P2002', RAW, { target: ['store_id', 'prefix'] }), host as any);

    expect(res.statusCode).toBe(409);
    expect(res.body.error_code).toBe('SYS_DUPLICATE_001');
    expect(res.body.message).toBe(
      'Ya existe un registro con ese valor. Cambia el dato repetido e inténtalo de nuevo.',
    );
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('Unique constraint');
    expect(json).not.toContain('invoice_resolutions');
    expect(json).not.toContain('store_id');
    expect(consoleError).toHaveBeenCalled();
  });

  it('P2002 sin meta.target legible no agrega details.field', () => {
    const { host, res } = makeHost();

    filter.catch(prismaError('P2002', RAW, { target: 'users_email_key' }), host as any);

    expect(res.statusCode).toBe(409);
    expect(res.body.details?.field).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('users_email_key');
  });

  it('P2002 con una columna de la lista legible expone details.field en español', () => {
    const { host, res } = makeHost();

    filter.catch(prismaError('P2002', RAW, { target: ['store_id', 'email'] }), host as any);

    expect(res.body.details).toEqual({ field: 'correo electrónico' });
  });

  it('P2025 ⇒ 404 SYS_RECORD_MISSING_001 con el mensaje exacto y sin texto de Prisma', () => {
    const { host, res } = makeHost();

    filter.catch(
      prismaError('P2025', 'An operation failed because it depends on one or more records that were required but not found. `prisma.invoices.update()`'),
      host as any,
    );

    expect(res.statusCode).toBe(404);
    expect(res.body.error_code).toBe('SYS_RECORD_MISSING_001');
    expect(res.body.message).toBe(
      'No encontramos el registro que buscas. Puede que se haya eliminado.',
    );
    expect(JSON.stringify(res.body)).not.toContain('prisma.');
  });

  it('P2003 ⇒ 409 SYS_IN_USE_001 con el mensaje exacto y sin nombres de restricción', () => {
    const { host, res } = makeHost();

    filter.catch(
      prismaError('P2003', 'Foreign key constraint violated on the constraint: `product_tax_assignments_tax_category_id_fkey`', {
        field_name: 'product_tax_assignments_tax_category_id_fkey',
      }),
      host as any,
    );

    expect(res.statusCode).toBe(409);
    expect(res.body.error_code).toBe('SYS_IN_USE_001');
    expect(res.body.message).toBe(
      'No se puede completar porque otro registro lo está usando.',
    );
    expect(JSON.stringify(res.body)).not.toContain('product_tax_assignments');
  });

  // P1-1 (revisión r1): el frontend tiene ~90 ramas `status === 409|404`.
  // Para que un consumidor no confunda esta red de seguridad con su conflicto
  // de negocio, el 409/404 SIEMPRE lleva un `error_code` que ningún servicio
  // usa para otra cosa (ni SYS_NOT_FOUND_001 ni SYS_CONFLICT_001).
  it.each([
    ['P2002', 409, 'SYS_DUPLICATE_001'],
    ['P2003', 409, 'SYS_IN_USE_001'],
    ['P2025', 404, 'SYS_RECORD_MISSING_001'],
  ])('%s ⇒ %i lleva siempre su error_code propio (%s), aun sin meta', (code, status, errorCode) => {
    const { host, res } = makeHost();

    filter.catch(prismaError(code, RAW), host as any);

    expect(res.statusCode).toBe(status);
    expect(res.body.error_code).toBe(errorCode);
    expect(['SYS_NOT_FOUND_001', 'SYS_CONFLICT_001']).not.toContain(res.body.error_code);
  });

  it('los 4xx de Prisma no se reportan al bot', () => {
    const sink = { captureHttpFailure: jest.fn() };
    const { host } = makeHost();
    new AllExceptionsFilter(sink).catch(prismaError('P2002', RAW), host as any);
    expect(sink.captureHttpFailure).not.toHaveBeenCalled();
  });

  it('error inesperado ⇒ 500 SYS_INTERNAL_001 con request_id solo en su campo, sin traza en producción', () => {
    process.env.NODE_ENV = 'production';
    const { host, res } = makeHost();
    host.switchToHttp = () => ({
      getResponse: () => res,
      getRequest: () => ({
        method: 'GET',
        url: '/api/x',
        headers: { 'x-request-id': 'req-abc-123' },
        request_id: 'req-abc-123',
      }),
    });

    filter.catch(new Error('boom interno'), host as any);

    expect(res.statusCode).toBe(500);
    expect(res.body.error_code).toBe('SYS_INTERNAL_001');
    expect(res.body.request_id).toBe('req-abc-123');
    // P2-1 (r2): el número de soporte viaja SOLO en `request_id`; el frontend
    // lo agrega una vez (`withApiErrorReference`). Si también fuera en el
    // `message`, el toast y el estado vacío lo mostrarían dos veces.
    expect(res.body.message).toBe(
      'Ocurrió un error inesperado. Si se repite, comunícate con soporte.',
    );
    expect(res.body.message).not.toContain('req-abc-123');
    expect(JSON.stringify(res.body).split('req-abc-123')).toHaveLength(2);
    expect(res.body.devDetails).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('stack');
    expect(JSON.stringify(res.body)).not.toContain('boom interno');
  });

  it('error inesperado sin request_id ⇒ el mismo mensaje, sin número de soporte', () => {
    const { host, res } = makeHost();

    filter.catch(new Error('boom'), host as any);

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Ocurrió un error inesperado. Si se repite, comunícate con soporte.');
    expect(res.body.request_id).toBeUndefined();
  });
});

describe('AllExceptionsFilter — forma de VendixHttpException (FQ2 · RQ2.1/RQ2.12)', () => {
  const filter = new AllExceptionsFilter();

  it('un VendixHttpException existente conserva exactamente su forma', () => {
    const { host, res } = makeHost();

    filter.catch(
      new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'Detalle', {
        blockers: [{ code: 'X', problem: 'p', fix: 'f' }],
      }),
      host as any,
    );

    expect(Object.keys(res.body).sort()).toEqual(
      ['details', 'error_code', 'message', 'path', 'statusCode', 'timestamp'].sort(),
    );
    expect(res.body).toMatchObject({
      statusCode: 409,
      error_code: 'SYS_CONFLICT_001',
      message: 'Detalle',
      details: { blockers: [{ code: 'X', problem: 'p', fix: 'f' }] },
      path: '/api/ecommerce/catalog',
    });
  });

  it('una entrada con suggested_action y field los expone en details sin pisar los del llamador', () => {
    const { host, res } = makeHost();
    const entry = {
      code: 'TEST_ACTION_001',
      httpStatus: 409,
      devMessage: 'Falta algo',
      suggested_action: { label: 'Ir a Impuestos', route: '/admin/taxes' },
      field: 'name',
    };

    filter.catch(new VendixHttpException(entry, undefined, { field: 'otro' }), host as any);

    expect(res.body.details).toEqual({
      suggested_action: { label: 'Ir a Impuestos', route: '/admin/taxes' },
      field: 'otro',
    });
  });
});

describe('AllExceptionsFilter — acción sugerida de las entradas reales (FQ2 · P2-2 r2)', () => {
  const filter = new AllExceptionsFilter();

  it.each([
    ['TAX_CATEGORY_IN_USE_001', 409, { label: 'Ver productos', route: '/admin/products' }],
    [
      'FISCAL_PROCESS_NOT_READY',
      422,
      { label: 'Completar la configuración fiscal', route: '/admin/fiscal/wizard' },
    ],
  ] as const)('%s llega con su acción en details.suggested_action', (code, status, action) => {
    const { host, res } = makeHost();
    const entry = ErrorCodes[code];

    filter.catch(new VendixHttpException(entry), host as any);

    expect(res.statusCode).toBe(status);
    expect(res.body.error_code).toBe(code);
    expect(res.body.details.suggested_action).toEqual(action);
    // DT-68: la ruta es del frontend y nunca lleva ids internos.
    expect(action.route).toMatch(/^\/admin(\/[a-z-]+)+$/);
  });

  it('FISCAL_PROCESS_NOT_READY conserva la lista missing del llamador junto a la acción', () => {
    const { host, res } = makeHost();
    const missing = [{ code: 'NIT', message: 'Falta el NIT.', action_route: '/admin/fiscal/wizard' }];

    filter.catch(
      new VendixHttpException(ErrorCodes.FISCAL_PROCESS_NOT_READY, undefined, { missing }),
      host as any,
    );

    expect(res.body.details).toEqual({
      suggested_action: { label: 'Completar la configuración fiscal', route: '/admin/fiscal/wizard' },
      missing,
    });
  });

  it('TAX_MANAGED_BY_ORGANIZATION_001 no trae acción: desde la tienda no hay ruta al panel de la organización', () => {
    const { host, res } = makeHost();

    filter.catch(new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001), host as any);

    expect(res.statusCode).toBe(400);
    expect(res.body.details).toBeUndefined();
  });
});

describe('AllExceptionsFilter — bot de monitoreo (QUI-1010)', () => {
  let consoleError: jest.SpyInstance;
  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => consoleError.mockRestore());

  const hostFor = (req: Record<string, unknown>) => {
    const { host, res } = makeHost();
    host.switchToHttp = () => ({ getResponse: () => res, getRequest: () => req });
    return { host, res };
  };

  it('cada 5xx llega al bot con la ruta sin valores y sin cuerpo ni cabeceras', () => {
    const sink = { captureHttpFailure: jest.fn() };
    const filter = new AllExceptionsFilter(sink);
    const { host, res } = hostFor({
      method: 'POST',
      originalUrl: '/api/store/orders/123?email=a@b.co',
      body: { password: 'x' },
      headers: { authorization: 'Bearer y' },
    });

    filter.catch(new Error('boom'), host as any);

    expect(res.statusCode).toBe(500);
    expect(sink.captureHttpFailure).toHaveBeenCalledTimes(1);
    const input = sink.captureHttpFailure.mock.calls[0][0];
    expect(input).toMatchObject({ method: 'POST', route: '/api/store/orders/:id', status: 500 });
    expect(JSON.stringify(input)).not.toContain('a@b.co');
    expect(input).not.toHaveProperty('body');
    expect(input).not.toHaveProperty('headers');
  });

  it('el 5xx de una tienda lleva tienda, organización, usuario y parámetros del request', () => {
    const sink = { captureHttpFailure: jest.fn() };
    const filter = new AllExceptionsFilter(sink);
    const { host } = hostFor({
      method: 'POST',
      originalUrl: '/api/store/invoicing/orders/987/emit',
      params: { orderId: '987' },
      user: { id: 7, organization_id: 82, store_id: 105 },
    });

    filter.catch(new Error('boom'), host as any);

    expect(sink.captureHttpFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 82,
        storeId: 105,
        userId: 7,
        params: { orderId: '987' },
      }),
    );
  });

  it('en una ruta pública usa la tienda resuelta por dominio', () => {
    const sink = { captureHttpFailure: jest.fn() };
    const filter = new AllExceptionsFilter(sink);
    const { host } = hostFor({
      method: 'POST',
      originalUrl: '/api/public/ecommerce/checkout',
      domain_context: { store_id: 105, organization_id: 82 },
    });

    filter.catch(new Error('boom'), host as any);

    expect(sink.captureHttpFailure).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: 105, organizationId: 82, userId: null }),
    );
  });

  it('los 4xx no se reportan', () => {
    const sink = { captureHttpFailure: jest.fn() };
    const { host } = hostFor({ method: 'GET', url: '/api/x' });
    new AllExceptionsFilter(sink).catch(
      new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001),
      host as any,
    );
    expect(sink.captureHttpFailure).not.toHaveBeenCalled();
  });

  it('si el bot lanza, la respuesta al cliente no cambia', () => {
    const sink = {
      captureHttpFailure: jest.fn(() => {
        throw new Error('sink down');
      }),
    };
    const { host, res } = hostFor({ method: 'GET', url: '/api/x' });
    new AllExceptionsFilter(sink).catch(new Error('boom'), host as any);
    expect(res.statusCode).toBe(500);
    expect(res.body.error_code).toBeDefined();
  });
});

describe('AllExceptionsFilter — el cobro ya había entrado', () => {
  const filter = new AllExceptionsFilter();
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => consoleError.mockRestore());

  const respond = (exception: unknown) => {
    const { host, res } = makeHost();
    filter.catch(exception, host as any);
    return res;
  };

  it('P2002 marcado: mismo status y código, más details.payment_applied', () => {
    const error = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['email'] },
    });
    const res = respond(markPaymentApplied(error));

    expect(res.statusCode).toBe(HttpStatus.CONFLICT);
    expect(res.body.error_code).toBe(ErrorCodes.SYS_DUPLICATE_001.code);
    expect(res.body.details).toEqual({ field: 'correo electrónico', payment_applied: true });
  });

  it('Error común marcado: 500 con el detalle; sin marca no lo pone', () => {
    const res = respond(markPaymentApplied(new Error('boom')));
    expect(res.statusCode).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(res.body.error_code).toBe('SYS_INTERNAL_001');
    expect(res.body.details).toEqual({ payment_applied: true });

    expect(respond(markPaymentApplied(new Error('boom'), 7)).body.details).toEqual({ payment_applied: true, order_id: 7 });
    expect(respond(markPaymentApplied(new Error('boom'), null, true)).body.details).toEqual({ payment_applied: true, shipped_now: true });
    expect(respond(new Error('boom')).body.details).toBeUndefined();
  });

  it('HttpException con body string conserva su mensaje', () => {
    const res = respond(markPaymentApplied(new HttpException('No se pudo', HttpStatus.CONFLICT)));
    expect(res.statusCode).toBe(HttpStatus.CONFLICT);
    expect(res.body.message).toBe('No se pudo');
    expect(res.body.details).toEqual({ payment_applied: true });
  });
});
