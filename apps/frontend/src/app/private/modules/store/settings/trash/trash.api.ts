import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

/** What the person types; the server asks for it too. */
export const TRASH_CONFIRMATION = 'ELIMINAR';

export interface TrashItem {
  type: string;
  type_label: string;
  id: number;
  name: string;
  detail: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  /** Why it cannot be deleted for good; `null` when it can. */
  blocked_reason: string | null;
}

export interface TrashPage {
  items: TrashItem[];
  total: number;
  /** Types with something in the bin, whatever the filter. */
  types: { type: string; label: string; count: number; /** Never deleted for good. */ always_kept: boolean }[];
}

export interface TrashQuery {
  page: number;
  limit: number;
  search?: string;
  type?: string;
}

/** One call empties a part; `next` says where the following one continues. */
export interface EmptyTrashResult {
  deleted: number;
  /** In use: they stay on purpose. */
  kept: number;
  /** An unexpected error: they can be tried again. */
  failed: number;
  next: string | null;
}

const URL = `${environment.apiUrl}/store/trash`;

/** HTTP client of the recycle bin (QUI-1530). */
@Injectable({ providedIn: 'root' })
export class TrashApi {
  private readonly http = inject(HttpClient);

  list(query: TrashQuery): Observable<TrashPage> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params = params.set(key, String(value));
    }
    return this.http.get<{ data: TrashPage }>(URL, { params }).pipe(map((res) => res.data));
  }

  deleteOne(item: Pick<TrashItem, 'type' | 'id'>): Observable<unknown> {
    return this.http.delete(`${URL}/${item.type}/${item.id}`, { body: { confirmation: TRASH_CONFIRMATION } });
  }

  empty(cursor: string | null): Observable<EmptyTrashResult> {
    return this.http
      .post<{ data: EmptyTrashResult }>(`${URL}/empty`, {
        confirmation: TRASH_CONFIRMATION,
        ...(cursor ? { cursor } : {}),
      })
      .pipe(map((res) => res.data));
  }
}
