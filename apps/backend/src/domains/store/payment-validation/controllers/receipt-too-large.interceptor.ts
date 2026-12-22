import {
  CallHandler,
  ExecutionContext,
  NestInterceptor,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Observable, catchError, throwError } from 'rxjs';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';

type ErrorEntry = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Multer corta un byte después del tope (el archivo nunca queda entero en
 * memoria) y lo reporta como `PayloadTooLargeException('File too large')`;
 * aquí se vuelve el mismo mensaje en español que usa el servicio.
 */
export class ReceiptTooLargeInterceptor implements NestInterceptor {
  constructor(private readonly entry: ErrorEntry) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) =>
        throwError(() =>
          error instanceof PayloadTooLargeException ? new VendixHttpException(this.entry) : error,
        ),
      ),
    );
  }
}
