import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { ActivatedRoute, Router } from '@angular/router';

import { environment } from '../../../../../../../environments/environment';
import {
  DOCUMENT_LINES_COPY,
  DocumentLinesApi,
  clearDocumentLinesHandoff,
  documentLinesErrorMessage,
  documentLinesHandOffWarning,
  documentLinesNotice,
  readDocumentLinesHandoff,
} from './document-lines.api';

const PUBLIC_ID = '3f2b8c1e-9a4d-4c2e-8f1a-0b6d7e5c4a21';

describe('document-lines.api (u5-20)', () => {
  describe('readDocumentLinesHandoff', () => {
    it('reads ?import_run=<uuid>&table=<id> of handoff_url', () => {
      expect(readDocumentLinesHandoff({ import_run: PUBLIC_ID, table: '42' })).toEqual({
        public_id: PUBLIC_ID,
        table_id: '42',
      });
    });

    it('is null without the params, so the assistant works as today (D4)', () => {
      expect(readDocumentLinesHandoff({})).toBeNull();
      expect(readDocumentLinesHandoff(null)).toBeNull();
      expect(readDocumentLinesHandoff({ product_id: '7' })).toBeNull();
      expect(readDocumentLinesHandoff({ import_run: PUBLIC_ID })).toBeNull();
      expect(readDocumentLinesHandoff({ table: '42' })).toBeNull();
    });

    it('ignores malformed or repeated params (nothing goes to the server)', () => {
      expect(readDocumentLinesHandoff({ import_run: 'abc', table: '42' })).toBeNull();
      expect(readDocumentLinesHandoff({ import_run: PUBLIC_ID, table: '4a' })).toBeNull();
      expect(readDocumentLinesHandoff({ import_run: PUBLIC_ID, table: '1234567890123456789' })).toBeNull();
      expect(readDocumentLinesHandoff({ import_run: [PUBLIC_ID, PUBLIC_ID], table: '42' })).toBeNull();
    });
  });

  describe('documentLinesNotice', () => {
    it('«2 líneas sin producto» with each label', () => {
      const notice = documentLinesNotice([
        { row_ref: 'S1!A29', label: 'Tornillo 3/8' },
        { row_ref: 'S1!A30', label: 'REF-999' },
      ]);
      expect(notice).toEqual([
        {
          key: 'unmatched',
          title: '2 líneas sin producto',
          hint: DOCUMENT_LINES_COPY.unmatchedHint,
          labels: ['Tornillo 3/8', 'REF-999'],
        },
      ]);
    });

    it('singular and the group of lines without SKU', () => {
      const notice = documentLinesNotice([{ row_ref: 'r', label: 'Tuerca' }], ['Arandela']);
      expect(notice.map((g) => g.title)).toEqual(['1 línea sin producto', '1 línea sin SKU en tu catálogo']);
      expect(notice[1].labels).toEqual(['Arandela']);
    });

    it('is empty when every line entered', () => {
      expect(documentLinesNotice([], [])).toEqual([]);
    });
  });

  describe('error texts', () => {
    const businessError = new HttpErrorResponse({
      status: 409,
      error: { error_code: 'IMPORT_RUN_STATE_CONFLICT', message: 'Esta importación ya no se puede llevar al asistente.' },
    });

    it('uses the server message, else the fallback', () => {
      expect(documentLinesErrorMessage(businessError, 'x')).toBe(
        'Esta importación ya no se puede llevar al asistente.',
      );
      expect(documentLinesErrorMessage(new HttpErrorResponse({ status: 0 }), 'fallback')).toBe('fallback');
    });

    it('hand-off warning says the lines stayed', () => {
      expect(documentLinesHandOffWarning(businessError)).toBe(
        `${DOCUMENT_LINES_COPY.handOffError} Esta importación ya no se puede llevar al asistente.`,
      );
      expect(documentLinesHandOffWarning(new HttpErrorResponse({ status: 0 }))).toBe(
        DOCUMENT_LINES_COPY.handOffError,
      );
    });
  });

  it('clearDocumentLinesHandoff removes only import_run and table, without a history entry', async () => {
    const navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    const route = {} as ActivatedRoute;
    await clearDocumentLinesHandoff({ navigate } as unknown as Router, route);
    expect(navigate).toHaveBeenCalledOnceWith([], {
      relativeTo: route,
      queryParams: { import_run: null, table: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  describe('DocumentLinesApi', () => {
    let api: DocumentLinesApi;
    let http: HttpTestingController;
    const handoff = { public_id: PUBLIC_ID, table_id: '42' };
    const base = `${environment.apiUrl}/store/imports/${PUBLIC_ID}/tables/42`;

    beforeEach(() => {
      TestBed.configureTestingModule({
        providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
      });
      api = TestBed.inject(DocumentLinesApi);
      http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => http.verify());

    it('GET …/tables/:table_id/document-lines unwraps lines and unmatched', () => {
      let result: unknown;
      api.lines(handoff).subscribe((view) => (result = view));
      const req = http.expectOne(`${base}/document-lines`);
      expect(req.request.method).toBe('GET');
      req.flush({
        success: true,
        data: {
          lines: [{ product_id: 1, sku: 'A-1', name: 'Tornillo', quantity: 3, unit_cost: 1200 }],
          unmatched: [{ row_ref: 'S1!A5', label: 'Sin código' }],
        },
      });
      expect(result).toEqual({
        lines: [{ product_id: 1, sku: 'A-1', name: 'Tornillo', quantity: 3, unit_cost: 1200 }],
        unmatched: [{ row_ref: 'S1!A5', label: 'Sin código' }],
      });
    });

    it('POST …/tables/:table_id/handed-off with an empty body', () => {
      let status: string | undefined;
      api.handedOff(handoff).subscribe((run) => (status = run.status));
      const req = http.expectOne(`${base}/handed-off`);
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toEqual({});
      req.flush({ success: true, data: { status: 'completed', close_reason: 'handed_off' } });
      expect(status).toBe('completed');
    });
  });
});
