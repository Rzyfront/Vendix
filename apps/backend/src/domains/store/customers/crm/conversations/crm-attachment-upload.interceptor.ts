import { unlink } from 'fs/promises';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Observable, catchError, finalize, throwError } from 'rxjs';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';

/**
 * QUI-1524 · Goes BEFORE `FileInterceptor`: the upload is written to a
 * temporary file (a 100 MB document never sits in memory) and removed here
 * whatever happens, even when a pipe rejects the request. Multer's «File too
 * large» becomes the message in Spanish.
 */
@Injectable()
export class CrmAttachmentUploadInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<{ file?: { path?: string } }>();
    return next.handle().pipe(
      catchError((error: unknown) =>
        throwError(() =>
          error instanceof PayloadTooLargeException
            ? new VendixHttpException(ErrorCodes.CRM_INBOX_013)
            : error,
        ),
      ),
      finalize(() => {
        const path = request.file?.path;
        if (path) void unlink(path).catch(() => undefined);
      }),
    );
  }
}
