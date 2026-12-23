import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../environments/environment';

export interface OfficialUvt {
  id: number;
  year: number;
  value_cop: number;
  /** Fecha de calendario: 1 de enero del año. */
  effective_from: string;
  source_ref: string | null;
}

export interface OfficialUvtList {
  values: OfficialUvt[];
  /** Años cuya UVT ya debería estar cargada (el siguiente, desde diciembre). */
  missing_years: number[];
}

export interface SaveOfficialUvt {
  year: number;
  value_cop: number;
  source_ref: string;
}

/** QUI-1207 — UVT oficial por año, heredada por todas las organizaciones. */
@Injectable({ providedIn: 'root' })
export class OfficialUvtService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/official-uvt`;

  getAll(): Observable<OfficialUvtList> {
    return this.http
      .get<{ data: OfficialUvtList }>(this.url)
      .pipe(map((res) => res.data));
  }

  create(dto: SaveOfficialUvt): Observable<unknown> {
    return this.http.post(this.url, dto);
  }

  update({ year, value_cop, source_ref }: SaveOfficialUvt): Observable<unknown> {
    return this.http.patch(`${this.url}/${year}`, { value_cop, source_ref });
  }
}
