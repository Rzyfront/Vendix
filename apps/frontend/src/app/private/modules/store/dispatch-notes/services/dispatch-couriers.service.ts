import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';

/** Nombre guardado de quien lleva los despachos de la tienda. */
export interface DispatchCourier {
  id: number;
  name: string;
  uses_count: number;
  last_used_at: string | null;
  /** Se parece a otro más usado: candidato a unir. */
  similar_to: { id: number; name: string } | null;
}

/** Domiciliarios rápidos. El servidor los devuelve con los más usados primero. */
@Injectable({ providedIn: 'root' })
export class DispatchCouriersService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/dispatch-couriers`;

  list(): Observable<DispatchCourier[]> {
    return this.http.get<{ data: DispatchCourier[] }>(this.url).pipe(map((r) => r.data ?? []));
  }

  create(name: string): Observable<DispatchCourier> {
    return this.http.post<{ data: DispatchCourier }>(this.url, { name }).pipe(map((r) => r.data));
  }

  rename(id: number, name: string): Observable<DispatchCourier> {
    return this.http
      .patch<{ data: DispatchCourier }>(`${this.url}/${id}`, { name })
      .pipe(map((r) => r.data));
  }

  /** `id` desaparece y sus despachos se suman a `into_id`. */
  merge(id: number, into_id: number): Observable<DispatchCourier> {
    return this.http
      .post<{ data: DispatchCourier }>(`${this.url}/${id}/merge`, { into_id })
      .pipe(map((r) => r.data));
  }

  remove(id: number): Observable<void> {
    return this.http.delete<unknown>(`${this.url}/${id}`).pipe(map(() => undefined));
  }
}

/** Cómo compara nombres el servidor: sin mayúsculas, tildes ni espacios de más; la ñ cuenta. */
export function courierNameKey(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/ñ/g, '\u0001')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0001/g, 'ñ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
