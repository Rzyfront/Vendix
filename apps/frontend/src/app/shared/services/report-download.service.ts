import { inject, Injectable, WritableSignal } from '@angular/core';
import { catchError, finalize, from, map, Observable, of, switchMap, take } from 'rxjs';

import { parseApiErrorAsync } from '../../core/utils/parse-api-error';
import { ToastService } from '../components/toast/toast.service';
import { ReportFileRange, reportFileName } from '../utils/report-file-name.util';
import { STORE_TIMEZONE } from './store-timezone.token';

/** El reporte no tiene filas con los filtros elegidos: el servidor no genera archivo. */
export const REPORT_EXPORT_EMPTY = 'REPORT_EXPORT_EMPTY';

export interface ReportDownloadOptions {
  /** Nombre base del archivo, p. ej. `ventas_por_producto`. */
  base: string;
  /** Rango aplicado. Sin él, el archivo lleva la fecha de hoy en la tienda. */
  range?: ReportFileRange | null;
  /** El reporte trabaja por días completos: la hora no va en el nombre. */
  dayOnly?: boolean;
  extension?: 'xlsx' | 'pdf';
}

/**
 * Única forma de descargar un reporte: nombra el archivo con su rango, avisa el
 * resultado y, si no hay datos, lo dice sin descargar un archivo vacío.
 */
@Injectable({ providedIn: 'root' })
export class ReportDownloadService {
  private readonly toast = inject(ToastService);
  private readonly timezone = inject(STORE_TIMEZONE);

  /**
   * Descarga y avisa. Emite una vez y nunca falla: `true` si el archivo se
   * guardó. Es la forma para efectos de NgRx.
   */
  file(request$: Observable<Blob>, options: ReportDownloadOptions): Observable<boolean> {
    return request$.pipe(
      take(1),
      map((blob) => {
        this.save(blob, options);
        this.toast.success('Reporte descargado');
        return true;
      }),
      catchError((error) =>
        from(parseApiErrorAsync(error)).pipe(
          switchMap((parsed) => {
            if (parsed.errorCode === REPORT_EXPORT_EMPTY) {
              this.toast.warning('No hay datos para descargar con los filtros seleccionados.');
            } else {
              this.toast.error(parsed.userMessage, 'No se pudo descargar el reporte');
            }
            return of(false);
          }),
        ),
      ),
    );
  }

  /**
   * Descarga desde una pantalla. La descarga sigue aunque la persona cambie de
   * vista; un segundo toque mientras `busy` está activo no hace nada.
   */
  download(
    request$: Observable<Blob>,
    options: ReportDownloadOptions,
    busy: WritableSignal<boolean>,
  ): void {
    if (busy()) return;
    busy.set(true);
    this.file(request$, options)
      .pipe(finalize(() => busy.set(false)))
      .subscribe();
  }

  save(blob: Blob, options: ReportDownloadOptions): void {
    const name = reportFileName(options.base, options.range, {
      timezone: this.timezone(),
      dayOnly: options.dayOnly,
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name}.${options.extension ?? 'xlsx'}`;
    link.click();
    window.URL.revokeObjectURL(url);
  }
}
