import { inject, Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  OfficialDocumentDownload,
  OfficialProductCategoryData,
  OfficialReferenceDocument,
  OfficialTaxRateData,
} from './official-fiscal.model';

export interface OfficialTableRow<TData> {
  id: number;
  code: string;
  name: string;
  data: TData;
  effective_from: string;
  source_ref: string;
  source_url: string | null;
}

/** Categoría fiscal y el impuesto que se propone para ella. */
export interface FiscalCategorySuggestion {
  category: OfficialTableRow<OfficialProductCategoryData>;
  tax: OfficialTableRow<OfficialTaxRateData>;
}

export interface StoreOfficialTable {
  on_date: string;
  tax_rates: OfficialTableRow<OfficialTaxRateData>[];
  categories: FiscalCategorySuggestion[];
}

/** QUI-1208 — lo que una tienda lee de la tabla oficial: solo lo activo y publicado. */
@Injectable({ providedIn: 'root' })
export class StoreOfficialFiscalService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/official-fiscal`;

  getTable(): Observable<StoreOfficialTable> {
    return this.http
      .get<{ data: StoreOfficialTable }>(`${this.url}/table`)
      .pipe(map((response) => response.data));
  }

  getDocuments(): Observable<OfficialReferenceDocument[]> {
    return this.http
      .get<{ data: OfficialReferenceDocument[] }>(`${this.url}/documents`)
      .pipe(map((response) => response.data));
  }

  getDownload(id: number): Observable<OfficialDocumentDownload> {
    return this.http
      .get<{ data: OfficialDocumentDownload }>(`${this.url}/documents/${id}/download`)
      .pipe(map((response) => response.data));
  }
}
