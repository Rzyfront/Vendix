import { HttpClient, type HttpEvent, HttpEventType, HttpHeaders, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, type Observable, concat, expand, filter, map, of, reduce, switchMap } from 'rxjs';

import { environment } from '../../../../../../../../../environments/environment';

export interface ImportAttachment {
  id: number;
  file_name: string;
  document_number: string | null;
  size_bytes: number;
}

export interface ImportAttachmentsPage {
  rows: ImportAttachment[];
  next_cursor: number | null;
  total: number;
  unlinked: number;
}

export interface ImportAttachmentsSaved {
  saved: number;
  linked: number;
  unlinked: number;
  repeated: number;
  skipped: { file_name: string; reason: string }[];
}

export type ImportAttachmentsStep =
  | { kind: 'uploading'; percent: number }
  | { kind: 'saving' }
  | { kind: 'saved'; result: ImportAttachmentsSaved };

/** `null`: whoever asks may not open that set, and only how much there is is said. */
export interface ImportPersonSet {
  archive_id: number | null;
  label: string;
  import_number: number | null;
  rows: number;
  mentions: number;
}

/** Rows that may be of the person: with a name to confirm, or with none and then confirmed by set. */
export interface ImportPersonAskedSet extends ImportPersonSet {
  names: string[];
  unnamed: number;
  unnamed_rows: number[];
}

/** What somebody said is of the person: names, and sets whose rows with that document say no name. */
export interface ImportPersonConfirmed {
  names?: readonly string[];
  sets?: readonly number[];
}

export interface ImportPersonKept {
  id: number;
  archive_id: number | null;
  label: string;
  import_number: number | null;
  file_name: string | null;
}

/** What the store has of a person, or what was erased. */
export interface ImportPersonImpact {
  rows: number;
  by_index: number;
  by_content: number;
  same_invoice: number;
  mentions: number;
  same_name: number;
  attachments: number;
  attachment_ids: number[];
  /** They may be of the person and stay: also of somebody else, or of another import. */
  kept: ImportPersonKept[];
  originals: number;
  original_ids: number[];
  unread_original_ids: number[];
  sets: ImportPersonSet[];
  /** Rows with that figure as the number of a voucher or a code: not touched. */
  same_figure: ImportPersonAskedSet[];
  /** With lines of the person's invoices that say nobody: they stay. */
  same_number: ImportPersonSet[];
  /** Where a name of the request serves somebody else, without the document: they stay. */
  called: ImportPersonSet[];
  /** Left by a deletion that was cut. */
  unfinished: ImportPersonSet[];
  names: string[];
  /** Rows that may be of the person or not, with the names they say: confirmed, they go whole. */
  doubtful: ImportPersonAskedSet[];
  /** How the previous system calls the person: rows that only say that stay. */
  codes: string[];
  about: ImportPersonSet[];
  blocked: ImportPersonSet[];
  next: number | null;
  unseen: { open: number; failed: number; unread: number; unlinked: number; reviewing: number } | null;
}

const COUNTS = ['rows', 'by_index', 'by_content', 'same_invoice', 'mentions', 'same_name'] as const;

const once = <T>(a: readonly T[], b: readonly T[]): T[] => [...new Set([...a, ...b])];

const said = ({ names = [], sets = [] }: ImportPersonConfirmed): ImportPersonConfirmed => ({ ...(names.length ? { names } : {}), ...(sets.length ? { sets } : {}) });

function together(a: ImportPersonImpact, b: ImportPersonImpact): ImportPersonImpact {
  const attachment_ids = once(a.attachment_ids, b.attachment_ids);
  const original_ids = once(a.original_ids, b.original_ids);
  const kept = [...a.kept, ...b.kept].filter((file, at, all) => !attachment_ids.includes(file.id) && all.findIndex((one) => one.id === file.id) === at);
  return {
    ...b,
    ...(Object.fromEntries(COUNTS.map((key) => [key, a[key] + b[key]])) as Pick<ImportPersonImpact, (typeof COUNTS)[number]>),
    // The same file may come up in two parts: it is one.
    attachments: attachment_ids.length,
    attachment_ids,
    kept,
    originals: original_ids.length,
    original_ids,
    unread_original_ids: once(a.unread_original_ids, b.unread_original_ids),
    sets: [...a.sets, ...b.sets],
    same_figure: [...a.same_figure, ...b.same_figure],
    same_number: [...a.same_number, ...b.same_number],
    called: [...a.called, ...b.called],
    unfinished: [...a.unfinished, ...b.unfinished],
    names: once(a.names, b.names).slice(0, 20),
    doubtful: [...a.doubtful, ...b.doubtful],
    codes: once(a.codes, b.codes).slice(0, 20),
    about: [...a.about, ...b.about],
    blocked: [...a.blocked, ...b.blocked],
  };
}

/** Attachments and deletions of the archive (ODD §18.2, u6-14). */
@Injectable({ providedIn: 'root' })
export class ImportArchiveErasureApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports/archive`;

  attachments(archiveId: number, query: { row?: number; unlinked?: true; cursor?: number }): Observable<ImportAttachmentsPage> {
    return this.http
      .get<{ data: ImportAttachment[]; meta: Omit<ImportAttachmentsPage, 'rows'> }>(`${this.base}/${archiveId}/attachments`, {
        params: new HttpParams({ fromObject: { ...query } }),
      })
      .pipe(map(({ data, meta }) => ({ rows: data, next_cursor: meta.next_cursor, total: meta.total, unlinked: meta.unlinked })));
  }

  attachment(archiveId: number, id: number): Observable<Blob> {
    return this.http.get(`${this.base}/${archiveId}/attachments/${id}/file`, { responseType: 'blob' });
  }

  /** The ZIP goes straight to S3; the server then looks at it whole before keeping anything. */
  addAttachments(archiveId: number, file: File): Observable<ImportAttachmentsStep> {
    const url = `${this.base}/${archiveId}/attachments`;
    return this.http
      .post<{ data: { upload_id: string; upload_url: string; headers: Record<string, string> } }>(`${url}/upload`, {
        file_name: file.name,
        size_bytes: file.size,
      })
      .pipe(
        switchMap(({ data }) => {
          // The browser writes the length by itself and refuses that header.
          const headers = Object.fromEntries(Object.entries(data.headers).filter(([name]) => name.toLowerCase() !== 'content-length'));
          const sent = this.http.put(data.upload_url, file, { headers: new HttpHeaders(headers), reportProgress: true, observe: 'events', responseType: 'text' }).pipe(
            map((event: HttpEvent<string>): ImportAttachmentsStep | null =>
              event.type === HttpEventType.UploadProgress && event.total
                ? { kind: 'uploading', percent: Math.min(99, Math.round((event.loaded / event.total) * 100)) }
                : null,
            ),
            filter((step) => step !== null),
          );
          const saved = this.http
            .post<{ data: ImportAttachmentsSaved }>(url, { upload_id: data.upload_id })
            .pipe(map((res): ImportAttachmentsStep => ({ kind: 'saved', result: res.data })));
          return concat(sent, of<ImportAttachmentsStep>({ kind: 'saving' }), saved);
        }),
      );
  }

  removeSet(archiveId: number, typed: string, withOriginal: boolean): Observable<void> {
    return this.http
      .delete(`${this.base}/${archiveId}`, { body: { typed_confirmation: typed, with_original: withOriginal } })
      .pipe(map(() => undefined));
  }

  /** In the body, never in an address: a document is of somebody. */
  previewPerson(document: string, confirmed: ImportPersonConfirmed = {}): Observable<ImportPersonImpact> {
    return this.whole('erasure/preview', { document, ...said(confirmed) });
  }

  erasePerson(document: string, typed: string, confirmed: ImportPersonConfirmed = {}): Observable<ImportPersonImpact> {
    return this.whole('erasure', { document, typed_confirmation: typed, ...said(confirmed) });
  }

  /** The server goes by parts: `next` says where to go on. */
  private whole(path: string, body: Record<string, unknown>): Observable<ImportPersonImpact> {
    const part = (after?: number) =>
      this.http
        .post<{ data: ImportPersonImpact }>(`${this.base}/${path}`, after === undefined ? body : { ...body, after })
        .pipe(map((res) => res.data));
    return part().pipe(
      expand(({ next }) => (next === null ? EMPTY : part(next))),
      reduce(together),
    );
  }
}
