import { ErrorHandler, Injectable, Injector, inject } from '@angular/core';
import { AppUpdateService } from './app-update.service';
import { isChunkLoadError, isDeferLoadError } from './app-update.util';

/**
 * QUI-1332 — un bloque `@defer` (modales del POS, asistentes) que no pudo bajar su código solo
 * llega por aquí. El resto de errores sigue igual que siempre.
 */
@Injectable()
export class AppUpdateErrorHandler extends ErrorHandler {
  private readonly injector = inject(Injector);

  override handleError(error: unknown): void {
    super.handleError(error);
    if (isDeferLoadError(error) || isChunkLoadError(error)) {
      // Perezoso: ErrorHandler se crea antes que el Router del que depende el servicio.
      this.injector.get(AppUpdateService).reportChunkFailure(error);
    }
  }
}
