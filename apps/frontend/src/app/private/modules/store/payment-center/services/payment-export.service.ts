import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime, storeToday } from '../../../../../shared/utils/date.util';
import {
  PaymentCenterFilters,
  PaymentCenterItem,
  SOURCE_LABELS,
  VALIDATION_LABELS,
} from '../interfaces/payment-center.interface';
import { bankAccountLabel, channelLabel, methodLabel, stateLabel } from '../utils/payment-center-view.util';
import { PaymentCenterService } from './payment-center.service';

/** Tope de filas del export en el navegador (E4). */
export const EXPORT_MAX_ROWS = 5000;
const EXPORT_PAGE_SIZE = 100;

export interface ExportResult {
  rows: number;
  truncated: boolean;
}

/**
 * Exporta a Excel el listado de Pagos con los filtros aplicados (ticket 6).
 * El backend no tiene export propio: se recorren las páginas del listado
 * (100 filas por llamada) y se arma el archivo con `xlsx`, cargado bajo
 * demanda.
 */
@Injectable({ providedIn: 'root' })
export class PaymentExportService {
  private readonly api = inject(PaymentCenterService);
  private readonly storeSettings = inject(StoreSettingsFacade);

  async export(filters: PaymentCenterFilters): Promise<ExportResult> {
    const rows: PaymentCenterItem[] = [];
    let page = 1;
    let total = 0;
    for (;;) {
      const result = await firstValueFrom(
        this.api.list({ ...filters, page, limit: EXPORT_PAGE_SIZE, include_match: false }),
      );
      total = result.total;
      rows.push(...result.data);
      if (!result.data.length || rows.length >= total || rows.length >= EXPORT_MAX_ROWS) break;
      page += 1;
    }
    const kept = rows.slice(0, EXPORT_MAX_ROWS);
    await this.write(kept);
    return { rows: kept.length, truncated: total > kept.length };
  }

  /** Filas del Excel: mismas columnas que la tabla, valor como número. */
  toSheetRows(items: PaymentCenterItem[]): Record<string, string | number>[] {
    const tz = this.storeSettings.timezone();
    return items.map((item) => ({
      Fecha: item.created_at ? formatStoreDateTime(item.created_at, tz) : '',
      Cliente: item.customer?.name ?? '',
      Origen: SOURCE_LABELS[item.source_type] ?? item.source_type,
      'Número de origen': item.origin?.number ?? '',
      Canal: item.channel ? channelLabel(item.channel) : '',
      'Método de pago': methodLabel(item) === '—' ? '' : methodLabel(item),
      'Cuenta de destino': bankAccountLabel(item) === '—' ? '' : bankAccountLabel(item),
      Valor: Number(item.amount) || 0,
      Moneda: item.currency ?? '',
      Estado: stateLabel(item.state),
      Validación: VALIDATION_LABELS[item.validation_state] ?? item.validation_state,
      Comprobante: item.has_receipt ? 'Sí' : 'No',
      Referencia: item.ref,
    }));
  }

  private async write(items: PaymentCenterItem[]): Promise<void> {
    const xlsx = await import('xlsx');
    const sheet = xlsx.utils.json_to_sheet(this.toSheetRows(items));
    const book = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(book, sheet, 'Pagos');
    xlsx.writeFile(book, `pagos-${storeToday(this.storeSettings.timezone())}.xlsx`);
  }
}
