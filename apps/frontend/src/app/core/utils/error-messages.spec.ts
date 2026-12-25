import { HttpErrorResponse } from '@angular/common/http';

import { DEFAULT_ERROR_MESSAGE, ERROR_MESSAGES } from './error-messages';
import { parseApiError } from './parse-api-error';
import {
  formatStockShortageLine,
  formatStockShortageSummary,
  STOCK_SHORTAGE_HINT,
} from './stock-shortage.util';

/**
 * Words that would accuse the merchant of a debt.
 *
 * A store locked by `SUBSCRIPTION_011` had its plan retired from the catalog:
 * the renewal could not run, but nothing is owed. Charging someone with a debt
 * they do not have generates support tickets and destroys trust, so the copy is
 * asserted negatively here — an assert is what stops a future refactor from
 * quietly reintroducing dunning language.
 */
const DEBT_WORDS = ['pago', 'deuda', 'mora', 'pendiente'];

describe('ERROR_MESSAGES — rechazos de cocina C.3', () => {
  for (const [code, status, action] of [
    ['KDS_STATION_LOCKED', 403, 'tome la estación'],
    ['KITCHEN_FIRE_ALL_ALREADY_CONSUMED', 409, 'ya se envió a cocina'],
    ['KITCHEN_TICKET_NOT_TAKEAWAY', 422, 'desde la mesa'],
    ['ORDER_ITEM_NOT_DELIVERABLE', 409, 'KDS'],
  ] as const) {
    it(`${code} tiene una acción concreta y no usa el genérico`, () => {
      const copy = ERROR_MESSAGES[code];
      expect(copy).toContain(action);
      expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
      expect(
        parseApiError({ error: { statusCode: status, error_code: code } }).userMessage,
      ).toBe(copy);
    });
  }

  it('el detalle español de cocina coincide con la acción visible para el ticket de mesa', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 422,
        error_code: 'KITCHEN_TICKET_NOT_TAKEAWAY',
        message: 'Este ticket incluye platos de mesa. Entrégalos desde la mesa, no desde cocina.',
      },
    });
    expect(parsed.userMessage).toBe(
      ERROR_MESSAGES['KITCHEN_TICKET_NOT_TAKEAWAY'],
    );
  });
});

describe('ERROR_MESSAGES — nota del perfil escrita en la Bandeja (QUI-1254 r1 H6)', () => {
  it('CRM_NOTE_002 dice que el texto no se edita y que se puede fijar, sin el genérico', () => {
    const copy = ERROR_MESSAGES['CRM_NOTE_002'];
    expect(copy).toContain('Bandeja');
    expect(copy).toContain('fijarla');
    expect(
      parseApiError({ error: { statusCode: 409, error_code: 'CRM_NOTE_002', message: 'Conflict' } })
        .userMessage,
    ).toBe(copy);
  });
});

describe('ERROR_MESSAGES — POS draft payment guards', () => {
  for (const errorCode of ['POS_DRAFT_DUPLICATE_ORDER_001', 'POS_DRAFT_REQUIRES_PAYMENT_001'] as const) {
    it(`maps ${errorCode} to an actionable Spanish message`, () => {
      const parsed = parseApiError({
        error: { statusCode: 409, error_code: errorCode, message: 'POS draft rejected' },
      });
      expect(parsed.errorCode).toBe(errorCode);
      expect(parsed.userMessage).toBe(ERROR_MESSAGES[errorCode]);
      expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
      expect(parsed.userMessage).not.toContain('POS draft rejected');
    });
  }
});

describe('ERROR_MESSAGES — SUBSCRIPTION_011 (plan retired from catalog)', () => {
  it('resolves to its own copy, not the generic DEFAULT_ERROR_MESSAGE', () => {
    const copy = ERROR_MESSAGES['SUBSCRIPTION_011'];

    expect(copy).toBeDefined();
    expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
    expect((copy ?? '').trim().length).toBeGreaterThan(0);
  });

  it('parseApiError maps the backend code to the Spanish copy (no generic fallback)', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 402,
        error_code: 'SUBSCRIPTION_011',
        // Backend `message` is the English devMessage from error-codes.ts.
        message: 'Plan retired — choose an active plan to continue',
        details: { subscription_state: 'suspended' },
      },
    });

    expect(parsed.errorCode).toBe('SUBSCRIPTION_011');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['SUBSCRIPTION_011']);
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    // The English dev copy must never become the user-facing message.
    expect(parsed.userMessage).not.toContain('Plan retired');
  });

  it('states the real reason: the plan was retired and an active plan must be picked', () => {
    const copy = (ERROR_MESSAGES['SUBSCRIPTION_011'] ?? '').toLowerCase();

    expect(copy).toContain('retirado');
    expect(copy).toContain('catálogo');
    expect(copy).toContain('vigente');
  });

  it('never mentions a debt (this store owes nothing)', () => {
    const copy = (ERROR_MESSAGES['SUBSCRIPTION_011'] ?? '').toLowerCase();

    for (const word of DEBT_WORDS) {
      expect(copy).not.toContain(word);
    }
  });
});

/**
 * QUI-560 — el código tipado tiene que sobrevivir a la capa de servicio.
 *
 * `store-settings.service.ts` aplanaba el `HttpErrorResponse` a
 * `new Error(message)` en su `catchError`, y con eso `parseApiError` perdía el
 * `error_code` y devolvía SIEMPRE el mensaje genérico: el backend respondía
 * `409 CASH_REGISTER_DISABLE_001`, la copy existía en `ERROR_MESSAGES`, y el
 * usuario igual veía "ocurrió un error inesperado".
 *
 * El servicio ahora re-lanza el error CRUDO, así que el test que importa es el
 * del `HttpErrorResponse` real: es la forma exacta que reciben los consumidores.
 * El último caso fija el bug original — un Error aplanado NO resuelve código —
 * para que reintroducir el `new Error(message)` rompa la suite en vez de
 * degradar el mensaje en silencio.
 */
describe('ERROR_MESSAGES — CASH_REGISTER_DISABLE_001 (caja con sesiones abiertas)', () => {
  it('resuelve a su propia copy y no al DEFAULT_ERROR_MESSAGE', () => {
    const copy = ERROR_MESSAGES['CASH_REGISTER_DISABLE_001'];

    expect(copy).toBeDefined();
    expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
    // Debe decir qué hacer, no sólo que falló.
    expect((copy ?? '').toLowerCase()).toContain('caja registradora');
  });

  it('parseApiError lo mapea desde el cuerpo JSON del 409', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'CASH_REGISTER_DISABLE_001',
        message:
          'No se puede deshabilitar la caja registradora: la tienda tiene 1 sesión abierta en "Caja Principal".',
        details: { open_sessions: 1, registers: [{ id: 19, name: 'Caja Principal' }] },
      },
    });

    expect(parsed.errorCode).toBe('CASH_REGISTER_DISABLE_001');
    // A presentable, specific Spanish backend message takes precedence over
    // the generic catalog copy (e.g. it names the register to close).
    expect(parsed.userMessage).toBe(
      'No se puede deshabilitar la caja registradora: la tienda tiene 1 sesión abierta en "Caja Principal".',
    );
    expect(parsed.details).toEqual({
      open_sessions: 1,
      registers: [{ id: 19, name: 'Caja Principal' }],
    });
  });

  it('lo mapea desde un HttpErrorResponse real, que es lo que re-lanza el servicio', () => {
    const raw = new HttpErrorResponse({
      status: 409,
      statusText: 'Conflict',
      url: 'https://api.vendix.com/api/store/settings',
      error: {
        statusCode: 409,
        error_code: 'CASH_REGISTER_DISABLE_001',
        message: 'Cannot disable the cash register module while ...',
        details: { open_sessions: 2 },
      },
    });

    const parsed = parseApiError(raw);

    expect(parsed.errorCode).toBe('CASH_REGISTER_DISABLE_001');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['CASH_REGISTER_DISABLE_001']);
    // `raw.message` es el texto técnico de Angular ("Http failure response
    // for ..."): nunca debe convertirse en el mensaje del usuario.
    expect(parsed.userMessage).not.toContain('Http failure');
    expect(parsed.details).toEqual({ open_sessions: 2 });
  });

  it('un Error aplanado cae al genérico — así se veía el bug original', () => {
    // Regresión: si alguien vuelve a poner `new Error(message)` en un
    // `catchError`, este es el resultado, y la suite lo deja documentado.
    const parsed = parseApiError(new Error('cualquier cosa'));

    expect(parsed.errorCode).toBeNull();
    expect(parsed.userMessage).toBe(DEFAULT_ERROR_MESSAGE);
  });
});

describe('ERROR_MESSAGES — real unpaid-balance codes stay untouched', () => {
  it('SUBSCRIPTION_008 keeps its unpaid-balance copy', () => {
    expect(ERROR_MESSAGES['SUBSCRIPTION_008']).toBe(
      'Suscripción suspendida por falta de pago.',
    );
  });

  it('SUBSCRIPTION_009 keeps its unpaid-balance copy', () => {
    expect(ERROR_MESSAGES['SUBSCRIPTION_009']).toBe(
      'Suscripción bloqueada. Regulariza tu pago para continuar.',
    );
  });

  it('008/009 resolve through parseApiError to their own copy', () => {
    for (const code of ['SUBSCRIPTION_008', 'SUBSCRIPTION_009']) {
      const parsed = parseApiError({ error: { error_code: code } });
      expect(parsed.userMessage).toBe(ERROR_MESSAGES[code]);
      expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    }
  });
});

/**
 * Escáner de facturas del POP. Ningún `INV_SCAN_*` estaba mapeado, así que el
 * modal enseñaba el devMessage crudo del backend — «AI OCR response parsed but
 * is missing required fields» —, que ni está en español ni dice qué hacer.
 */
describe('ERROR_MESSAGES — INV_SCAN_* (escáner de facturas POP)', () => {
  const CODES = [
    'INV_SCAN_NO_FILE',
    'INV_SCAN_INVALID_FILE',
    'INV_SCAN_AI_FAIL',
    'INV_SCAN_PARSE_FAIL',
    'INV_SCAN_INCOMPLETE',
  ];

  it('todos tienen copy propia, no el genérico', () => {
    for (const code of CODES) {
      const copy = ERROR_MESSAGES[code];
      expect(copy).toBeDefined();
      expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
    }
  });

  it('el devMessage en inglés del 422 nunca llega al usuario', () => {
    const parsed = parseApiError(
      new HttpErrorResponse({
        status: 422,
        statusText: 'Unprocessable Entity',
        error: {
          statusCode: 422,
          error_code: 'INV_SCAN_INCOMPLETE',
          message: 'AI OCR response parsed but is missing required fields',
        },
      }),
    );

    expect(parsed.errorCode).toBe('INV_SCAN_INCOMPLETE');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['INV_SCAN_INCOMPLETE']);
    expect(parsed.userMessage).not.toContain('AI OCR');
  });

  it('INV_SCAN_INCOMPLETE ya no culpa al total: pide proveedor y productos', () => {
    const copy = (ERROR_MESSAGES['INV_SCAN_INCOMPLETE'] ?? '').toLowerCase();

    expect(copy).toContain('proveedor');
    expect(copy).toContain('productos');
  });
});

/**
 * E.5 — respaldos cortos de venta/despacho. El backend redacta el detalle con
 * #orden/estado y `parseApiError` lo prefiere cuando es presentable; estas
 * copies solo aparecen si ese detalle no llega, así que los casos fijan la
 * resolución contra un devMessage inglés no presentable.
 */
describe('ERROR_MESSAGES — E.5 shipping/dispatch guards', () => {
  it('ORD_SHIP_REQUIRED_FOR_FLOW_001 resuelve a su copy y no al genérico', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 422,
        error_code: 'ORD_SHIP_REQUIRED_FOR_FLOW_001',
        message: 'Shipping method required for this order flow',
      },
    });

    expect(parsed.errorCode).toBe('ORD_SHIP_REQUIRED_FOR_FLOW_001');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['ORD_SHIP_REQUIRED_FOR_FLOW_001']);
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    expect(parsed.userMessage).not.toContain('Shipping method required');
  });

  it('DSP_ORDER_DELIVERY_001 resuelve a su copy y no al genérico', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 422,
        error_code: 'DSP_ORDER_DELIVERY_001',
        message: 'On-the-spot deliveries do not generate a dispatch note',
      },
    });

    expect(parsed.errorCode).toBe('DSP_ORDER_DELIVERY_001');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['DSP_ORDER_DELIVERY_001']);
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    expect(parsed.userMessage).not.toContain('dispatch note');
  });

  it('DSP_ORDER_STATE_001 resuelve a su copy y no al genérico', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'DSP_ORDER_STATE_001',
        message: 'Order state does not admit a dispatch note',
      },
    });

    expect(parsed.errorCode).toBe('DSP_ORDER_STATE_001');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['DSP_ORDER_STATE_001']);
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    expect(parsed.userMessage).not.toContain('dispatch note');
  });
});

/**
 * Sin sobreventa — `INV_STOCK_INSUFFICIENT_LINES` (mesa/KDS/POS, varias
 * líneas de producto o insumo) e `INV_STOCK_002` (entrega, un solo faltante
 * plano en `details`, sin `items[]`). La lista estructurada prevalece sobre
 * el texto del backend para mostrar TODOS los faltantes incluso en servicios
 * que reducen el error a string. Sin detalles legibles, se usa el mensaje
 * presentable o el respaldo en `ERROR_MESSAGES`.
 */
describe('ERROR_MESSAGES / stockShortages — INV_STOCK_INSUFFICIENT_LINES (no overselling)', () => {
  it('tiene copy propia, no el genérico', () => {
    const copy = ERROR_MESSAGES['INV_STOCK_INSUFFICIENT_LINES'];
    expect(copy).toBeDefined();
    expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
  });

  it('la lista estructurada gana sobre el mensaje abreviado del backend', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'INV_STOCK_INSUFFICIENT_LINES',
        message: 'Sin stock suficiente para MODELO y Limón.',
        details: {
          items: [
            {
              product_id: 501,
              product_variant_id: null,
              product_name: 'MODELO',
              kind: 'product',
              requested: 1,
              available: 0,
            },
            {
              product_id: 88,
              product_variant_id: null,
              product_name: 'Limón',
              kind: 'ingredient',
              requested: 3,
              available: 1,
              used_by: ['Mojito'],
            },
          ],
        },
      },
    });

    expect(parsed.errorCode).toBe('INV_STOCK_INSUFFICIENT_LINES');
    expect(parsed.userMessage).toContain('MODELO — pedido 1, disponible 0');
    expect(parsed.userMessage).toContain('Limón (insumo, usado en Mojito) — requerido 3, disponible 1');
    expect(parsed.userMessage).toContain(STOCK_SHORTAGE_HINT);
    expect(parsed.userMessage).not.toBe(ERROR_MESSAGES['INV_STOCK_INSUFFICIENT_LINES']);
  });

  it('cae al copy enlatado cuando el backend no manda mensaje presentable', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'INV_STOCK_INSUFFICIENT_LINES',
        message: 'Insufficient stock for lines',
        details: {
          items: [
            {
              product_id: 501,
              product_variant_id: null,
              product_name: 'MODELO',
              kind: 'product',
              requested: 1,
              available: 0,
            },
          ],
        },
      },
    });

    expect(parsed.userMessage).toContain('MODELO — pedido 1, disponible 0');
    expect(parsed.userMessage).not.toContain('Insufficient stock');
  });

  it('parsed.stockShortages normaliza producto e insumo desde details.items[]', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'INV_STOCK_INSUFFICIENT_LINES',
        message: 'Sin stock suficiente para MODELO y Limón.',
        details: {
          items: [
            {
              product_id: 501,
              product_variant_id: null,
              product_name: 'MODELO',
              kind: 'product',
              requested: 1,
              available: 0,
            },
            {
              product_id: 88,
              product_variant_id: null,
              product_name: 'Limón',
              kind: 'ingredient',
              requested: 3,
              available: 1,
              used_by: ['Mojito'],
            },
          ],
        },
      },
    });

    expect(parsed.stockShortages).toEqual([
      {
        product_id: 501,
        product_variant_id: null,
        product_name: 'MODELO',
        kind: 'product',
        requested: 1,
        available: 0,
      },
      {
        product_id: 88,
        product_variant_id: null,
        product_name: 'Limón',
        kind: 'ingredient',
        requested: 3,
        available: 1,
        used_by: ['Mojito'],
      },
    ]);
  });

  it('muestra el faltante al cobrar aunque el código de superficie sea de pago', () => {
    const parsed = parseApiError({
      error: {
        error_code: 'ORD_FLOW_PAYMENT_FAILED_001',
        message: 'Payment failed',
        details: {
          cause_code: 'INV_STOCK_INSUFFICIENT_LINES',
          items: [{
            product_id: 501,
            product_variant_id: null,
            product_name: 'MODELO',
            kind: 'product',
            requested: 1,
            available: 0,
          }],
        },
      },
    });

    expect(parsed.userMessage).toContain('MODELO — pedido 1, disponible 0');
    expect(parsed.userMessage).toContain(STOCK_SHORTAGE_HINT);
  });

  it('formatStockShortageLine produce el texto exacto para producto e insumo', () => {
    expect(
      formatStockShortageLine({
        product_id: 501,
        product_variant_id: null,
        product_name: 'MODELO',
        kind: 'product',
        requested: 1,
        available: 0,
      }),
    ).toBe('MODELO — pedido 1, disponible 0');

    expect(
      formatStockShortageLine({
        product_id: 88,
        product_variant_id: null,
        product_name: 'Limón',
        kind: 'ingredient',
        requested: 3,
        available: 1,
        used_by: ['Mojito'],
      }),
    ).toBe('Limón (insumo, usado en Mojito) — requerido 3, disponible 1');
  });

  it('formatStockShortageSummary une las líneas y agrega la sugerencia', () => {
    const summary = formatStockShortageSummary([
      {
        product_id: 501,
        product_variant_id: null,
        product_name: 'MODELO',
        kind: 'product',
        requested: 1,
        available: 0,
      },
    ]);

    expect(summary).toContain('MODELO — pedido 1, disponible 0');
    expect(summary).toContain(STOCK_SHORTAGE_HINT);
  });
});

/**
 * `INV_STOCK_002` — entrega sin reserva (`order-stock-commit.service.ts`), un
 * solo faltante plano en `details` (sin `items[]`, y hoy sin `product_name`
 * en el backend actual). `readInsufficientStockItems` debe tolerar la fila
 * completa (con `product_name`) para cuando el backend la mande, y NO debe
 * reventar cuando falta —simplemente no reporta ese shortage.
 */
describe('ERROR_MESSAGES / stockShortages — INV_STOCK_002 (entrega sin stock)', () => {
  it('tiene copy propia, no el genérico', () => {
    const copy = ERROR_MESSAGES['INV_STOCK_002'];
    expect(copy).toBeDefined();
    expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
  });

  it('parsed.stockShortages normaliza la forma plana (details = la fila)', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'INV_STOCK_002',
        message: 'No se puede entregar: stock insuficiente para el producto (disponible 0, requerido 2)',
        details: {
          product_id: 77,
          product_variant_id: null,
          product_name: 'Gaseosa 1.5L',
          requested: 2,
          available: 0,
        },
      },
    });

    expect(parsed.stockShortages).toEqual([
      {
        product_id: 77,
        product_variant_id: null,
        product_name: 'Gaseosa 1.5L',
        kind: 'product',
        requested: 2,
        available: 0,
      },
    ]);
    expect(parsed.userMessage).toContain('Gaseosa 1.5L — pedido 2, disponible 0');
    expect(parsed.userMessage).toContain(STOCK_SHORTAGE_HINT);
  });

  it('sin product_name no reporta shortage (fila ilegible se descarta, no revienta)', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'INV_STOCK_002',
        message: 'No se puede entregar: stock insuficiente para el producto',
        details: { product_id: 77, requested: 2, available: 0 },
      },
    });

    expect(parsed.stockShortages).toBeUndefined();
  });
});

describe('ERROR_MESSAGES — DISPATCH_NOTE_NO_SHIPPING_ADDRESS (despacho sin dirección)', () => {
  it('explains what is missing and what to do, in Spanish', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 400,
        error_code: 'DISPATCH_NOTE_NO_SHIPPING_ADDRESS',
        // Same copy as the backend devMessage (error-codes.ts).
        message: ERROR_MESSAGES['DISPATCH_NOTE_NO_SHIPPING_ADDRESS'],
      },
    });

    expect(parsed.errorCode).toBe('DISPATCH_NOTE_NO_SHIPPING_ADDRESS');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['DISPATCH_NOTE_NO_SHIPPING_ADDRESS']);
    expect(parsed.userMessage).toContain('Esta orden');
    expect(parsed.userMessage).toContain('no tiene dirección de entrega');
    expect(parsed.userMessage).toContain('Agregar dirección de entrega');
    expect(parsed.userMessage).not.toContain('shipping address');
  });
});

/**
 * T8 — una transacción vencida (P2028) o el pool agotado (P2024) llegan del
 * backend como 503 `SYS_BUSY_001`. El mesero/cajero debe leer el mensaje
 * exacto y reintentar, nunca el genérico ni el texto crudo de Prisma.
 */
describe('ERROR_MESSAGES — SYS_BUSY_001 (sistema ocupado, 503)', () => {
  const BUSY = 'El sistema está ocupado, intenta de nuevo en unos segundos';

  it('el catálogo tiene el mensaje exacto', () => {
    expect(ERROR_MESSAGES['SYS_BUSY_001']).toBe(BUSY);
  });

  it('parseApiError de un 503 SYS_BUSY_001 muestra el mensaje exacto', () => {
    const parsed = parseApiError(
      new HttpErrorResponse({
        status: 503,
        error: { statusCode: 503, error_code: 'SYS_BUSY_001', message: BUSY },
      }),
    );

    expect(parsed.errorCode).toBe('SYS_BUSY_001');
    expect(parsed.userMessage).toBe(BUSY);
  });

  it('sin `message` en el cuerpo cae al copy del catálogo, no al genérico', () => {
    const parsed = parseApiError(
      new HttpErrorResponse({
        status: 503,
        error: { statusCode: 503, error_code: 'SYS_BUSY_001' },
      }),
    );

    expect(parsed.userMessage).toBe(BUSY);
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
  });
});

/**
 * QUI-1063 — reactivar una orden de reserva de hotel: el 409 y el motivo del
 * botón deshabilitado deben leerse en español, nunca el genérico ni inglés.
 */
describe('ERROR_MESSAGES — ORD_RESERVATION_LOCKED_001 (orden de reserva de hotel)', () => {
  it('tiene copy propia en español que manda a gestionar desde la reserva', () => {
    expect(ERROR_MESSAGES['ORD_RESERVATION_LOCKED_001']).toContain('reserva de hotel');
    expect(ERROR_MESSAGES['ORD_RESERVATION_LOCKED_001']).not.toBe(DEFAULT_ERROR_MESSAGE);
  });

  it('parseApiError resuelve el 409 a un mensaje en español (no el genérico)', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 409,
        error_code: 'ORD_RESERVATION_LOCKED_001',
        message:
          'Esta orden pertenece a una reserva de hotel: se gestiona desde la reserva, no se reactiva aquí',
      },
    });

    expect(parsed.errorCode).toBe('ORD_RESERVATION_LOCKED_001');
    expect(parsed.userMessage).not.toBe(DEFAULT_ERROR_MESSAGE);
    expect(parsed.userMessage).toContain('reserva de hotel');
  });
});

/**
 * FQ2 (RQ2.4, RQ2.10) · Códigos financieros: facturación, DIAN, impuestos,
 * contabilidad, documento soporte y asistente fiscal. Cada uno tiene texto en
 * español, accionable y sin identificadores internos.
 */
const FQ2_FINANCIAL_CODES = [
    'SYS_DUPLICATE_001', 'SYS_IN_USE_001', 'FISCAL_PROCESS_NOT_READY',
    'FISCAL_SEND_IN_PROGRESS', 'FISCAL_INC_NOT_RESPONSIBLE_001', 'EMAIL_RECEPTION_FISCAL_GATE',
    'PLATFORM_FISCAL_SCOPE_MISSING', 'PRINT_FISCAL_STRUCTURE_VIOLATION_001',
    'TAX_CATEGORY_IN_USE_001', 'TAX_MANAGED_BY_ORGANIZATION_001',
    'TAX_STORE_NOT_IN_ORGANIZATION_001', 'TAX_STORE_REQUIRED_001',
    'ORD_EDIT_TAX_BREAKDOWN_LOCKED_001', 'ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001',
    'ORD_SHIPPING_TAX_REPAIR_BLOCKED_001', 'POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001',
    'POS_TABLE_LINE_TAX_UNRESOLVABLE_001', 'NOTE_TAX_TYPE_UNRESOLVABLE_001',
    'REF_TAX_BREAKDOWN_MISSING_001', 'VENDOR_SUPPORT_DOCUMENT_TAX_UNCLASSIFIABLE_001',
    'CUSTOMER_INVALID_FISCAL_RESPONSIBILITY', 'CUSTOMER_NIT_DV_MISMATCH',
    'ORG_TAX_ID_CONFLICT_001', 'API_PARTNER_FISCAL_SCOPE_STORE_REQUIRED',
    'API_PARTNER_ONBOARDING_INVALID_TAX_ID', 'INVOICING_ACQUIRER_DOCUMENT_TYPE_REQUIRED',
    'INVOICING_AIU_007', 'INVOICING_BULK_EMISSION_FAILED_001',
    'INVOICING_BULK_HOLDER_INCOMPLETE_001', 'INVOICING_CREDIT_CUSTOMER_REQUIRED_001',
    'INVOICING_CREDIT_DUE_DATE_001', 'INVOICING_CREDIT_NOTE_001',
    'INVOICING_CREDIT_ORDER_STATE_001', 'INVOICING_CREDIT_PARTIAL_PAYMENT_001',
    'INVOICING_DATA_REQUEST_005', 'INVOICING_DELIVERY_001', 'INVOICING_DELIVERY_002',
    'INVOICING_DELIVERY_003', 'INVOICING_DOCUMENT_TYPE_UNSUPPORTED_V1',
    'INVOICING_FISCAL_COVERAGE_001', 'INVOICING_NOTE_LIMIT_001', 'INVOICING_NOTE_SOURCE_001',
    'INVOICING_PLATFORM_READINESS_001', 'INVOICING_PLATFORM_READINESS_002',
    'INVOICING_PROFILE_006', 'INVOICING_PROFILE_008', 'INVOICING_PROFILE_009',
    'INVOICING_PROFILE_010', 'INVOICING_RESOLUTION_017', 'INVOICING_SUPPORT_PO_001',
    'INVOICING_SUPPORT_PO_002', 'INVOICING_TENANT_FISCAL_DATA_INCOMPLETE',
    'INVOICING_TENANT_NOT_FOUND', 'INVOICING_TRANSITION_001', 'PO_DELETE_SUPPORT_DOCUMENT_001',
    'API_V1_XML_NOT_AVAILABLE', 'DIAN_TEST_SET_009',
    'DISPATCH_NOTE_VOID_INVOICED_REQUIRES_CREDIT_NOTE', 'ACC_CONFLICT_001', 'ACC_FIND_001',
    'ACC_FIND_002', 'ACC_FIND_003', 'ACC_PERM_001', 'ACC_VALIDATE_001', 'ACC_VALIDATE_002',
    'CONSOLIDATION_ADJUSTMENTS_NOT_BALANCED', 'CONSOLIDATION_NOT_MULTI_STORE', 'CONSOLIDATION_ORG_ONLY',
    'CONSOLIDATION_SESSION_ALREADY_COMPLETED', 'CONSOLIDATION_SESSION_NOT_DRAFT',
    'CONSOLIDATION_SESSION_NOT_FOUND', 'BANK_RECONCILIATION_NOT_FOUND',
    'BANK_RECONCILIATION_ALREADY_COMPLETED', 'BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO',
    'BANK_RECONCILIATION_CASH_METHOD_REJECTED', 'BANK_TRANSACTION_NOT_FOUND',
    'BANK_TRANSACTION_ALREADY_RECONCILED', 'UNSUPPORTED_STATEMENT_FORMAT',
    'FIXED_ASSET_NOT_FOUND', 'FIXED_ASSET_CATEGORY_NOT_FOUND', 'FIXED_ASSET_ALREADY_DISPOSED',
    'FIXED_ASSET_FULLY_DEPRECIATED', 'DEPRECIATION_ALREADY_EXISTS',
    'DEPRECIATION_NO_OPEN_PERIOD', 'BUDGET_NOT_FOUND', 'BUDGET_ALREADY_ACTIVE',
    'BUDGET_NOT_DRAFT', 'BUDGET_CANNOT_APPROVE', 'BUDGET_CANNOT_ACTIVATE',
    'BUDGET_CANNOT_CLOSE', 'INTERCOMPANY_TRANSACTION_NOT_FOUND',
];

/** Prefijos financieros: ningún texto que ya exista o se agregue puede filtrar internos. */
const FINANCIAL_PREFIXES = /^(INVOICING_|DIAN_|TAX_|FISCAL_|ACC_|CONSOLIDATION_|BANK_|BUDGET_|FIXED_ASSET_|DEPRECIATION_|INTERCOMPANY_|SYS_DUPLICATE|SYS_IN_USE)/;

const INTERNAL_LEAKS: Array<[string, RegExp]> = [
  ['un id', /\bids?\b|_id\b/i],
  ['un código Prisma', /\bP20\d\d\b/],
  ['fiscal_scope', /fiscal_scope/],
  ['un nombre de columna', /\b[a-z]+_[a-z_]+\b/],
];

describe('ERROR_MESSAGES — códigos financieros (FQ2 · RQ2.4, RQ2.10)', () => {
  for (const code of FQ2_FINANCIAL_CODES) {
    it(`${code} tiene texto en español, no el genérico`, () => {
      const copy = ERROR_MESSAGES[code];
      expect(copy).toBeTruthy();
      expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
      expect(/[áéíóúñ]|\s(el|la|los|las|de|que|no|se|en|un|una|con|para|por)\s/i.test(copy)).toBeTrue();
      expect(parseApiError({ error: { error_code: code } }).userMessage).toBe(copy);
    });
  }

  it('ningún texto financiero contiene identificadores internos', () => {
    const offenders: string[] = [];
    for (const [code, copy] of Object.entries(ERROR_MESSAGES)) {
      if (!FINANCIAL_PREFIXES.test(code) && !FQ2_FINANCIAL_CODES.includes(code)) continue;
      for (const [label, pattern] of INTERNAL_LEAKS) {
        if (pattern.test(copy)) offenders.push(`${code}: ${label}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('el genérico y SYS_INTERNAL_001 llevan tilde', () => {
    expect(DEFAULT_ERROR_MESSAGE).toContain('Ocurrió');
    expect(ERROR_MESSAGES['SYS_INTERNAL_001']).toContain('Ocurrió');
  });
});

describe('ERROR_MESSAGES — Operación fiscal FQ4', () => {
  for (const [code, fragment] of [
    ['FISCAL_OBLIGATION_NO_PERIODICITY', 'periodicidad del IVA'],
    ['FISCAL_STORE_REQUIRED_001', 'Elige una tienda'],
  ] as const) {
    it(`${code} tiene su texto en español y no usa el genérico`, () => {
      const copy = ERROR_MESSAGES[code];
      expect(copy).toContain(fragment);
      expect(copy).not.toBe(DEFAULT_ERROR_MESSAGE);
      expect(
        parseApiError({ error: { statusCode: 422, error_code: code } }).userMessage,
      ).toBe(copy);
    });
  }
});
