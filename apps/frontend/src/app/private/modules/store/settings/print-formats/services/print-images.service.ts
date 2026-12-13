import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, catchError, map, tap, throwError } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { printImageFileProblem } from '../../../../../../core/lib/print-image';

/** A print format or a store template that places the image (409 on delete). */
export interface PrintImageUse {
  kind: 'print_format' | 'print_template';
  ref: string;
  label: string;
}

/** One image of the store gallery, as `store/templates/print/images` lists it. */
export interface PrintImageItem {
  id: number;
  alt: string | null;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  created_at: string;
  /** Signed for 24 h, only to show it in the editor (the definition keeps `media_id`). */
  url: string | null;
  thumb_url: string | null;
  in_use: PrintImageUse[];
}

export interface PrintImagePage {
  data: PrintImageItem[];
  total: number;
  page: number;
  limit: number;
}

/**
 * QUI-1200 (S4, D3, D19) · Gallery of the store for the print editor
 * (`store/templates/print/images`, permissions of templates). It also keeps
 * the images it has seen by id, so the «Imagen» panel shows the thumbnail of
 * the `media_id` a block points at without another request.
 */
@Injectable({ providedIn: 'root' })
export class PrintImagesService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/templates/print/images`;

  private readonly knownById = signal<ReadonlyMap<number, PrintImageItem>>(new Map());
  private warmed = false;

  /** Last known data of a gallery image, or `null` when it was not seen yet. */
  known(id: number | null | undefined): PrintImageItem | null {
    if (typeof id !== 'number') return null;
    return this.knownById().get(id) ?? null;
  }

  list(params: { search?: string | null; page?: number; limit?: number } = {}): Observable<PrintImagePage> {
    let query = new HttpParams();
    const search = params.search?.trim();
    if (search) query = query.set('search', search);
    if (params.page) query = query.set('page', String(params.page));
    if (params.limit) query = query.set('limit', String(params.limit));
    return this.http
      .get<{ data: PrintImagePage }>(this.apiUrl, { params: query })
      .pipe(
        map((response) => response.data),
        tap((page) => this.remember(page.data)),
      );
  }

  upload(file: File): Observable<PrintImageItem> {
    const body = new FormData();
    body.append('file', file);
    return this.http.post<{ data: PrintImageItem }>(this.apiUrl, body).pipe(
      map((response) => response.data),
      tap((item) => this.remember([item])),
    );
  }

  /**
   * Upload used by the gallery and the «Imagen» panel: checks type and size
   * first (no useless upload) and fails with an `Error` whose message is the
   * one to show (the API message of the repo's error system otherwise).
   */
  uploadChecked(file: File): Observable<PrintImageItem> {
    const problem = printImageFileProblem(file);
    if (problem) return throwError(() => new Error(problem));
    return this.upload(file).pipe(
      catchError((error: unknown) => throwError(() => new Error(parseApiError(error).userMessage))),
    );
  }

  updateAlt(id: number, alt: string | null): Observable<PrintImageItem> {
    return this.http.patch<{ data: PrintImageItem }>(`${this.apiUrl}/${id}`, { alt }).pipe(
      map((response) => response.data),
      tap((item) => this.remember([item])),
    );
  }

  remove(id: number): Observable<void> {
    return this.http.delete<unknown>(`${this.apiUrl}/${id}`).pipe(
      map(() => undefined),
      tap(() =>
        this.knownById.update((current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
      ),
    );
  }

  /**
   * Loads the newest page once, so a block opened in a fresh editor finds its
   * thumbnail. Failures are silent: the panel then shows the image by name.
   */
  warmUp(): void {
    if (this.warmed) return;
    this.warmed = true;
    this.list({ page: 1, limit: 60 }).subscribe({ error: () => (this.warmed = false) });
  }

  private remember(items: PrintImageItem[]): void {
    if (items.length === 0) return;
    this.knownById.update((current) => {
      const next = new Map(current);
      for (const item of items) next.set(item.id, item);
      return next;
    });
  }
}

/** Uses listed by a `PRINT_IMAGE_IN_USE_001` (409) answer, if any. */
export function printImageUsesOf(details: unknown): PrintImageUse[] {
  const uses = (details as { uses?: unknown } | null)?.uses;
  if (!Array.isArray(uses)) return [];
  return uses.filter(
    (use): use is PrintImageUse =>
      !!use && typeof use === 'object' && typeof (use as PrintImageUse).label === 'string',
  );
}
