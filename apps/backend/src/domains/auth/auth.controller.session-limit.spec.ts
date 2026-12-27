import { HttpStatus } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { Request } from 'express';
import { AuthController } from './auth.controller';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { ErrorCodes, VendixHttpException } from '@common/errors';

/**
 * QUI-1093 — tope de sesiones concurrentes por plan, contrato HTTP.
 *
 * Historia: como dueño de Vendix, con un plan de tope 1 y un cajero ya
 * conectado, hago login directo a la tienda y veo la lista de sesiones para
 * cerrar la del cajero y entrar; el cajero, en su siguiente renovación, ve
 * «el dueño cerró tu sesión».
 *
 * El controlador NO puede convertir estos errores en `responseService.error`
 * (HTTP 200, sin `error_code` ni `details`): deben llegar al
 * `AllExceptionsFilter` para salir con su status, su código y la lista.
 */
describe('AuthController — tope de sesiones (QUI-1093)', () => {
  const sessions = [
    {
      id: 55,
      user_id: 9,
      user_name: 'Ana Caja',
      user_email: 'ana@tienda.co',
      device: 'Chrome · Windows',
      ip_address: '10.0.0.1',
      last_activity: '2026-12-02T10:00:00.000Z',
    },
  ];

  const authService = {
    login: jest.fn(),
    loginCustomer: jest.fn(),
    refreshToken: jest.fn(),
  };
  const responseService = {
    success: jest.fn((data: unknown, message: string) => ({
      success: true,
      message,
      data,
    })),
    error: jest.fn((message: string, _error: unknown, status: number) => ({
      success: false,
      message,
      status,
    })),
  };
  const controller = new AuthController(
    authService as any,
    {} as any,
    {} as any,
    responseService as any,
    {} as any,
  );
  const request = {
    get: () => 'Mozilla/5.0 Chrome/120',
    ip: '10.0.0.2',
    headers: {},
    socket: {},
  } as unknown as Request;

  /** Response the client receives once the global filter handles `error`. */
  function asHttp(error: unknown, url: string) {
    const res: any = {
      statusCode: 0,
      body: null,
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
        getRequest: () => ({ method: 'POST', url }),
      }),
    };
    new AllExceptionsFilter().catch(error, host);
    return res as { statusCode: number; body: any };
  }

  async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected the controller to throw');
  }

  beforeEach(() => jest.clearAllMocks());

  it.each(['login', 'loginCustomer'] as const)(
    'QUI-1264: %s con el ingreso bloqueado sale con 423 y su código',
    async (method) => {
      authService[method].mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_ACCOUNT_LOCKED_001, 'guía'),
      );

      const error = await thrownBy(
        controller[method]({ email: 'a@t.co', password: 'x' } as any, request),
      );
      const http = asHttp(error, '/api/auth/login');

      expect(http.statusCode).toBe(423);
      expect(http.body.error_code).toBe('AUTH_ACCOUNT_LOCKED_001');
      expect(http.body.message).toBe('guía');
      expect(responseService.error).not.toHaveBeenCalled();
    },
  );

  describe('POST /auth/login', () => {
    it('owner con el cupo lleno: 409 con AUTH_SESSION_LIMIT_OWNER_001 y la lista de sesiones', async () => {
      authService.login.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.AUTH_SESSION_LIMIT_OWNER_001,
          'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
          { limit: 1, active_count: 1, sessions_to_close: 1, sessions },
        ),
      );

      const error = await thrownBy(
        controller.login({ email: 'owner@t.co', password: 'x' } as any, request),
      );
      const http = asHttp(error, '/api/auth/login');

      expect(http.statusCode).toBe(HttpStatus.CONFLICT);
      expect(http.body.error_code).toBe('AUTH_SESSION_LIMIT_OWNER_001');
      expect(http.body.message).toBe(
        'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      );
      expect(http.body.details.sessions).toEqual(sessions);
      expect(http.body.details.limit).toBe(1);
      expect(responseService.error).not.toHaveBeenCalled();
    });

    it('no owner con el cupo lleno: 403 con AUTH_SESSION_LIMIT_001 y sin lista', async () => {
      authService.login.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.AUTH_SESSION_LIMIT_001,
          'Ya hay 1 sesión activa en esta tienda y el límite de tu plan es 1.',
          { limit: 1, active_count: 1 },
        ),
      );

      const error = await thrownBy(
        controller.login({ email: 'caja@t.co', password: 'x' } as any, request),
      );
      const http = asHttp(error, '/api/auth/login');

      expect(http.statusCode).toBe(HttpStatus.FORBIDDEN);
      expect(http.body.error_code).toBe('AUTH_SESSION_LIMIT_001');
      expect(http.body.details.sessions).toBeUndefined();
    });

    it('credenciales inválidas conservan la respuesta previa', async () => {
      authService.login.mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_CREDENTIALS_001),
      );

      const result: any = await controller.login(
        { email: 'x@t.co', password: 'mal' } as any,
        request,
      );

      expect(result.success).toBe(false);
      expect(responseService.error).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /auth/refresh', () => {
    it.each([
      ['AUTH_SESSION_CLOSED_001', HttpStatus.UNAUTHORIZED],
      ['AUTH_SESSION_CLOSED_002', HttpStatus.UNAUTHORIZED],
      ['AUTH_SESSION_LIMIT_001', HttpStatus.FORBIDDEN],
      ['AUTH_STORE_INACTIVE_001', ErrorCodes.AUTH_STORE_INACTIVE_001.httpStatus],
    ])('%s sale con su código y status', async (code, status) => {
      authService.refreshToken.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes[code as keyof typeof ErrorCodes] as any,
        ),
      );

      const error = await thrownBy(
        controller.refreshToken({ refresh_token: 'rt' } as any, request),
      );
      const http = asHttp(error, '/api/auth/refresh');

      expect(http.statusCode).toBe(status);
      expect(http.body.error_code).toBe(code);
      expect(responseService.error).not.toHaveBeenCalled();
    });

    it('un token inválido conserva la respuesta previa', async () => {
      authService.refreshToken.mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_TOKEN_001),
      );

      const result: any = await controller.refreshToken(
        { refresh_token: 'rt' } as any,
        request,
      );

      expect(result.success).toBe(false);
      expect(responseService.error).toHaveBeenCalledTimes(1);
    });
  });

  // QUI-1394: el nombre del parámetro no coincidía con la ruta, así que cerrar
  // un dispositivo propio llegaba sin id y siempre fallaba.
  it('DELETE sessions/:sessionId lee el id de la ruta', () => {
    const path: string = Reflect.getMetadata(
      'path',
      AuthController.prototype.revokeSession,
    );
    const args: Record<string, { index: number; data?: unknown }> =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, AuthController, 'revokeSession');
    const id = Object.values(args).find((arg) => arg.index === 1);

    expect(path).toBe('sessions/:sessionId');
    expect(id?.data).toBe('sessionId');
  });
});
