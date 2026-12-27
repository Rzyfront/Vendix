import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';

/** HTTP client of the kept original of each file (ODD §18.2). */
@Injectable({ providedIn: 'root' })
export class ImportSourceArchiveApi {
  private readonly http = inject(HttpClient);

  /** The file as it was uploaded. */
  download(publicId: string, sourceId: number): Observable<Blob> {
    return this.http.get(this.url(publicId, sourceId), { responseType: 'blob' });
  }

  /** For good, only the owner; the server also checks the typed word. */
  remove(publicId: string, sourceId: number, typed: string): Observable<{ source_id: number; deleted_at: string }> {
    return this.http
      .delete<{ data: { source_id: number; deleted_at: string } }>(this.url(publicId, sourceId), {
        body: { typed_confirmation: typed },
      })
      .pipe(map((res) => res.data));
  }

  private url(publicId: string, sourceId: number): string {
    return `${environment.apiUrl}/store/imports/${encodeURIComponent(publicId)}/sources/${sourceId}/original`;
  }
}
