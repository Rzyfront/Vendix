import { Injectable, signal, WritableSignal } from '@angular/core';
import { ParamMap } from '@angular/router';

import { DateRangeFilter } from '../../analytics/interfaces/analytics.interface';
import { getDefaultDateRange } from '../../reports/state/reports.state';
import { queryParamsToDateRange } from '../utils/date-range-params.util';

/**
 * Rango de fechas compartido entre Analíticas y Reportes: el período elegido en
 * una vista sigue puesto al pasar a otra. Vive mientras la app esté abierta.
 */
@Injectable({ providedIn: 'root' })
export class DateRangeSyncService {
  /** Las vistas sin estado propio lo usan directamente como su rango. */
  readonly dateRange: WritableSignal<DateRangeFilter> = signal(getDefaultDateRange());

  setDateRange(range: DateRangeFilter): void {
    this.dateRange.set(range);
  }

  /**
   * Rango con el que debe abrir una vista que guarda el suyo en NgRx: el de la
   * URL (que pasa a ser el compartido) o el ya elegido en otra vista. `null` si
   * nadie ha elegido uno: la vista usa su valor por defecto.
   */
  initialRange(params: ParamMap): DateRangeFilter | null {
    const fromUrl = queryParamsToDateRange(params);
    if (fromUrl) {
      this.dateRange.set(fromUrl);
      return fromUrl;
    }
    const shared = this.dateRange();
    return shared.preset === 'thisMonth' ? null : shared;
  }
}
