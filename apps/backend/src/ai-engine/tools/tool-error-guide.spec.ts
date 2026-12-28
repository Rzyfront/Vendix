import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import {
  httpErrorMessage,
  isReadableSpanish,
  refusedWrite,
  SAME_NIT_NEXT_STEP,
  toolErrorMessage,
  toolFailure,
  withToolNextStep,
} from './tool-error-guide';
import { TOOL_ERROR_MESSAGES_ES } from './tool-error-messages.es';
import { normalizeToolResult } from './tool-result.normalizer';

describe('tool-error-guide', () => {
  it('same NIT in two stores: says what the guide screen says', () => {
    expect(SAME_NIT_NEXT_STEP).toContain('se conservan');
    expect(SAME_NIT_NEXT_STEP).toContain('no se repiten las pruebas');
    expect(SAME_NIT_NEXT_STEP).toContain('programado para el día 1');
    expect(SAME_NIT_NEXT_STEP).not.toContain('no se trasladan');
  });

  it('a missing cash session offers to open it', () => {
    const failure = toolFailure(
      new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      'payments',
    );
    expect(failure.error_code).toBe('CASH_SESSION_REQUIRED_001');
    expect(failure.next_step).toContain('¿La abro con qué base?');
    expect(failure.next_step).toContain('open_cash_session');
  });

  it('an operation held for approval is not proposed twice nor given as done', () => {
    const held = toolFailure(
      new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_PENDING,
        'Pendiente de aprobación (Pago a proveedor): solicitud FLU-000123.',
      ),
      'receivables-payables',
    );
    expect(held.error).toContain('FLU-000123');
    expect(held.error_code).toBe('WORKFLOW_APPROVAL_PENDING');
    expect(held.next_step).toMatch(/no la propongas otra vez/i);
    expect(held.next_step).toMatch(/aprueben/);
  });

  it('a refused write says it was not applied; an unknown failure never does', () => {
    const say = 'El periodo no se creó.';
    const refused = refusedWrite(new NotFoundException('No existe'), say);
    expect(refused.next_step).toBe(say);
    expect(
      normalizeToolResult(JSON.stringify(refused), { write: true }),
    ).toMatchObject({ status: 'recoverable_error', effect_status: 'not_applied' });

    const unknown = refusedWrite(new Error('ECONNRESET'), say);
    expect(JSON.stringify(unknown)).not.toContain(say);
    expect(
      normalizeToolResult(JSON.stringify(unknown), { write: true }),
    ).toMatchObject({ status: 'unknown_effect', effect_status: 'unknown' });
  });

  it('a refused HTTP response never shows its status or raw body', () => {
    expect(httpErrorMessage(502, '<html>Bad Gateway nginx</html>')).toBe(
      'No se pudo completar por un fallo interno.',
    );
    expect(httpErrorMessage(403, '{"message":"Forbidden"}')).toBe(
      'Tu usuario no tiene permiso para esta acción.',
    );
    expect(
      httpErrorMessage(400, '{"message":"El rango no puede pasar de un año."}'),
    ).toBe('El rango no puede pasar de un año.');
  });

  it('keeps the Spanish detail the service wrote', () => {
    expect(
      toolErrorMessage(
        new VendixHttpException(
          ErrorCodes.INV_STOCK_001,
          'Solo hay 3 de Arroz en Bodega Norte.',
        ),
      ),
    ).toBe('Solo hay 3 de Arroz en Bodega Norte.');
  });

  it('a system failure never invites to repeat what may be applied', () => {
    const inviting = Object.values(ErrorCodes)
      .filter((entry) => entry.httpStatus >= 500)
      .map((entry) => toolErrorMessage(new VendixHttpException(entry as any)))
      .filter((text) => /int[eé]nt[ae]/i.test(text));
    expect(inviting).toEqual([]);
  });

  it('keeps the detail of a refusal instead of the general sentence', () => {
    expect(
      toolErrorMessage(
        new VendixHttpException(
          ErrorCodes.ORD_STATUS_001,
          "Cannot cancel order in state 'shipped'",
        ),
      ),
    ).toBe(
      "El sistema no aceptó los datos: Cannot cancel order in state 'shipped'",
    );
    // …but never the text of a query.
    expect(
      toolErrorMessage(
        new VendixHttpException(ErrorCodes.ORD_STATUS_001, 'prisma invocation'),
      ),
    ).toBe(TOOL_ERROR_MESSAGES_ES.ORD_STATUS_001);
  });

  it('a missing permission is explained, not looked up again', () => {
    const failure = toolFailure(new ForbiddenException('Forbidden'), 'orders');
    expect(failure.next_step).toContain('administrador');
    expect(failure.next_step).not.toContain('find_order');
  });

  it('every known code is explained in Spanish', () => {
    const unreadable = Object.values(ErrorCodes)
      .filter(
        (entry) =>
          !isReadableSpanish(
            toolErrorMessage(new VendixHttpException(entry as any)),
          ),
      )
      .map((entry) => entry.code);
    expect(unreadable).toEqual([]);
  });

  it('the translated texts are sentences, without the code', () => {
    const bad = Object.entries(TOOL_ERROR_MESSAGES_ES).filter(
      ([code, text]) => text.includes(code) || !isReadableSpanish(text),
    );
    expect(bad).toEqual([]);
  });

  it('an internal failure leaks nothing and carries no code', () => {
    const failure = toolFailure(
      new Error('Invalid `prisma.orders.update()` invocation'),
      'orders',
    );
    expect(failure).toEqual({
      error: 'No se pudo completar por un fallo interno.',
    });
  });

  it('a 404 without a Vendix code keeps its way out', () => {
    const failure = toolFailure(new NotFoundException('Not found'), 'orders');
    expect(failure.error).toBe('No se encontró ese registro.');
    expect(failure.error_code).toBe('NOT_FOUND');
    expect(failure.next_step).toContain('find_order');
  });

  describe('withToolNextStep', () => {
    const read = { domain: 'orders' };
    const write = { domain: 'orders', requiresConfirmation: true };

    it('adds the way out to a read that failed without one', () => {
      const body = JSON.parse(
        withToolNextStep(JSON.stringify({ error: 'No existe.' }), read),
      );
      expect(body.next_step).toContain('find_order');
    });

    it('never suggests anything on a write whose effect is unknown', () => {
      const raw = JSON.stringify({ error: 'Se cortó la conexión.' });
      expect(withToolNextStep(raw, write)).toBe(raw);
    });

    it('respects the way out of the tool and successful rows', () => {
      const own = JSON.stringify({ error: 'x', next_step: 'Haz esto.' });
      expect(withToolNextStep(own, read)).toBe(own);
      const row = JSON.stringify({ id: 1, status: 'sent', error: 'rebotó' });
      expect(withToolNextStep(row, read)).toBe(row);
    });
  });
});
