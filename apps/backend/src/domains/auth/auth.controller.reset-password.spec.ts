import { BadRequestException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { ErrorCodes, VendixHttpException } from '@common/errors';

/**
 * QUI-1044 — restablecer la contraseña con un enlace inválido, caducado o ya
 * usado.
 *
 * Historia: como dueño (o cliente de la tienda) que abre un enlace de
 * recuperación viejo, quiero ver «El enlace no es válido o caducó. Pide uno
 * nuevo.» para saber que mi contraseña NO cambió, en vez de un «Contraseña
 * restablecida con éxito» y una redirección al login.
 *
 * El controlador no puede convertir el error del servicio en
 * `responseService.error` (HTTP 200 con `success: false`): el error tiene que
 * llegar al `AllExceptionsFilter` para salir con su status 4xx, su
 * `error_code` y su mensaje.
 */
describe('AuthController — restablecer contraseña con enlace inválido (QUI-1044)', () => {
  const RESET_LINK_INVALID = 'El enlace no es válido o caducó. Pide uno nuevo.';

  const authService = {
    resetPassword: jest.fn(),
    resetCustomerPassword: jest.fn(),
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

  describe('POST /auth/reset-owner-password', () => {
    const url = '/api/auth/reset-owner-password';
    const dto = { token: 'viejo', new_password: 'Nueva#Clave2026' } as any;

    it('enlace inválido: 400 con AUTH_RESET_TOKEN_001 y el mensaje en español, no un 200', async () => {
      authService.resetPassword.mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001),
      );

      const error = await thrownBy(controller.resetOwnerPassword(dto));
      const http = asHttp(error, url);

      expect(http.statusCode).toBe(400);
      expect(http.body).toMatchObject({
        statusCode: 400,
        error_code: 'AUTH_RESET_TOKEN_001',
        message: RESET_LINK_INVALID,
      });
      expect(http.body.success).not.toBe(true);
      expect(responseService.error).not.toHaveBeenCalled();
      expect(responseService.success).not.toHaveBeenCalled();
    });

    it('clave débil: el 400 conserva el mensaje de la política', async () => {
      authService.resetPassword.mockRejectedValue(
        new BadRequestException('La contraseña debe tener al menos 8 caracteres'),
      );

      const error = await thrownBy(controller.resetOwnerPassword(dto));
      const http = asHttp(error, url);

      expect(http.statusCode).toBe(400);
      expect(http.body.message).toBe(
        'La contraseña debe tener al menos 8 caracteres',
      );
      expect(responseService.error).not.toHaveBeenCalled();
    });

    it('enlace válido: sigue respondiendo el éxito con su mensaje', async () => {
      authService.resetPassword.mockResolvedValue({
        message: 'Contraseña restablecida exitosamente',
      });

      await expect(controller.resetOwnerPassword(dto)).resolves.toEqual({
        success: true,
        message: 'Contraseña restablecida exitosamente',
        data: { message: 'Contraseña restablecida exitosamente' },
      });
      expect(authService.resetPassword).toHaveBeenCalledWith(
        'viejo',
        'Nueva#Clave2026',
      );
    });
  });

  describe('POST /auth/reset-customer-password', () => {
    const url = '/api/auth/reset-customer-password';
    const dto = {
      token: 'viejo',
      new_password: 'Nueva#Clave2026',
      store_id: 22,
    } as any;

    it('enlace inválido: 400 con AUTH_RESET_TOKEN_001 y el mensaje en español, no un 200', async () => {
      authService.resetCustomerPassword.mockRejectedValue(
        new VendixHttpException(ErrorCodes.AUTH_RESET_TOKEN_001),
      );

      const error = await thrownBy(controller.resetCustomerPassword(dto));
      const http = asHttp(error, url);

      expect(http.statusCode).toBe(400);
      expect(http.body).toMatchObject({
        statusCode: 400,
        error_code: 'AUTH_RESET_TOKEN_001',
        message: RESET_LINK_INVALID,
      });
      expect(responseService.error).not.toHaveBeenCalled();
      expect(responseService.success).not.toHaveBeenCalled();
    });

    it('enlace válido: sigue respondiendo el éxito con su mensaje', async () => {
      const result = {
        message: 'Contraseña restablecida exitosamente',
        activated: false,
      };
      authService.resetCustomerPassword.mockResolvedValue(result);

      await expect(controller.resetCustomerPassword(dto)).resolves.toEqual({
        success: true,
        message: result.message,
        data: result,
      });
      expect(authService.resetCustomerPassword).toHaveBeenCalledWith(
        'viejo',
        'Nueva#Clave2026',
        22,
      );
    });
  });
});
