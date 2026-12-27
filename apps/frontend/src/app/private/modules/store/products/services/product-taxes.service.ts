import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, Observable, expand, map, toArray } from 'rxjs';
import { environment } from '../../../../../../environments/environment';

/** Los mismos nombres que devuelve `store/products/taxes`. */
export interface TaxExcelChange {
  product_id: number;
  name: string;
  sku: string | null;
  from: string;
  to: string;
  price: string;
  price_changes: boolean;
  tax_category_id: number | null;
  excluded: boolean;
  fingerprint: string;
}

export interface TaxExcelPreview {
  batch_id: string;
  rows: number;
  unchanged: number;
  changes: TaxExcelChange[];
  issues: Array<{ row: number; name: string; message: string }>;
}

export interface TaxApplyRow {
  product_id: number;
  name: string;
  status: 'applied' | 'unchanged' | 'error' | 'skipped';
  message?: string;
}

export interface TaxApplyResult {
  batch_id: string;
  applied: number;
  unchanged: number;
  failed: number;
  results: TaxApplyRow[];
}

export interface TaxHistoryBatch {
  batch_id: string | null;
  via: string;
  approved_by: string | null;
  created_at: string;
  reason: string | null;
  products: number;
  reverted: boolean;
  items: Array<{ product_id: number; name: string; from: string; to: string }>;
}

/** Tope de productos por petición del backend. */
export const TAX_APPLY_CHUNK = 100;

@Injectable({ providedIn: 'root' })
export class ProductTaxesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/products/taxes`;

  exportExcel(): Observable<Blob> {
    return this.http.get(`${this.url}/excel/export`, { responseType: 'blob' });
  }

  previewExcel(file: File): Observable<TaxExcelPreview> {
    const body = new FormData();
    body.append('file', file);
    return this.http
      .post<{ data: TaxExcelPreview }>(`${this.url}/excel/preview`, body)
      .pipe(map((response) => response.data));
  }

  /** Una tanda aprobada; todas las tandas comparten el `batch_id`. */
  applyExcel(
    batch_id: string,
    changes: readonly TaxExcelChange[],
  ): Observable<TaxApplyResult> {
    return this.http
      .post<{ data: TaxApplyResult }>(`${this.url}/excel/apply`, {
        batch_id,
        items: changes.map((change) => ({
          product_id: change.product_id,
          tax_category_id: change.tax_category_id,
          excluded: change.excluded,
          fingerprint: change.fingerprint,
        })),
      })
      .pipe(map((response) => response.data));
  }

  recentChanges(): Observable<TaxHistoryBatch[]> {
    return this.http
      .get<{ data: TaxHistoryBatch[] }>(`${this.url}/changes`)
      .pipe(map((response) => response.data ?? []));
  }

  /**
   * Deshace un cambio completo. El backend responde por tandas: se repite
   * mientras falten productos y la tanda anterior haya avanzado.
   */
  revert(
    batch_id: string,
  ): Observable<{ applied: number; failed: number; reason?: string }> {
    const page = () =>
      this.http
        .post<{ data: TaxApplyResult & { remaining: number } }>(
          `${this.url}/changes/${batch_id}/revert`,
          {},
        )
        .pipe(map((response) => response.data));
    return page().pipe(
      expand((result) =>
        result.remaining > 0 && result.applied > 0 ? page() : EMPTY,
      ),
      toArray(),
      map((pages) => {
        // Un producto se repite entre tandas: cuenta una vez, con su último estado.
        const last = new Map(
          pages
            .flatMap((result) => result.results)
            .map((row) => [row.product_id, row]),
        );
        const failed = [...last.values()].filter(
          (row) => row.status === 'error' || row.status === 'skipped',
        );
        return {
          applied: pages.reduce((sum, result) => sum + result.applied, 0),
          // Si una tanda no avanzó, lo que faltaba tampoco se tocó.
          failed: failed.length + pages[pages.length - 1].remaining,
          reason: failed[0]?.message,
        };
      }),
    );
  }
}
