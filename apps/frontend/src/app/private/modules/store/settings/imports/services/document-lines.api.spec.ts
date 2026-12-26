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
  documentLinesFractionNotice,
  documentLinesHandOffWarning,
  ImportDocumentLine,
  documentLinesNotice,
  documentLinesRefused,
  documentLinesUnpricedNotice,
  documentLineDismissal,
  documentLineLabel,
  documentLinesNotices,
  mergeDocumentLines,
  mixedCostUnits,
  pendingMixedUnits,
  roundMoney,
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
      expect(notice).toEqual({
        kind: 'unmatched',
        title: '2 líneas sin producto',
        hint: DOCUMENT_LINES_COPY.unmatchedHint,
        labels: ['Tornillo 3/8', 'REF-999'],
        keys: ['S1!A29', 'S1!A30'],
      });
    });

    it('singular', () => {
      expect(documentLinesNotice([{ row_ref: 'r', label: 'Tuerca' }])?.title).toBe('1 línea sin producto');
    });

    it('is null when every line entered', () => {
      expect(documentLinesNotice([])).toBeNull();
    });
  });

  describe('documentLinesFractionNotice', () => {
    it('names the lines with a decimal quantity', () => {
      expect(
        documentLinesFractionNotice([
          { key: 'a', name: 'Cable', quantity: 2.5 },
          { key: 'b', name: 'Tornillo', quantity: 3 },
        ]),
      ).toEqual({
        kind: 'fraction',
        title: '1 línea con cantidad decimal',
        hint: DOCUMENT_LINES_COPY.fractionHint,
        labels: ['Cable: 2,5'],
        keys: ['a'],
      });
    });

    it('is null when every quantity is whole', () => {
      expect(documentLinesFractionNotice([{ key: 'b', name: 'Tornillo', quantity: 3 }])).toBeNull();
    });
  });

  describe('documentLinesUnpricedNotice', () => {
    it('names the lines at 0 with the hint of the receiver', () => {
      expect(
        documentLinesUnpricedNotice(
          [
            { key: 'a', name: 'Cable', unit_cost: 0 },
            { key: 'b', name: 'Tornillo', unit_cost: 500 },
          ],
          'pista',
        ),
      ).toEqual({ kind: 'unpriced', title: '1 línea sin costo', hint: 'pista', labels: ['Cable'], keys: ['a'] });
    });

    it('is null when every line has a cost', () => {
      expect(documentLinesUnpricedNotice([{ key: 'b', name: 'Tornillo', unit_cost: 500 }], 'pista')).toBeNull();
    });
  });

  describe('units without cost joined to others with cost (u5-28)', () => {
    const line = (quantity: number, unit_cost?: number): ImportDocumentLine => ({
      product_id: 1,
      sku: 'A',
      name: 'Tornillo',
      quantity,
      ...(unit_cost == null ? {} : { unit_cost }),
    });

    it('mixedCostUnits: 0 when every unit has cost, or none does', () => {
      expect(mixedCostUnits(line(5, 10), 0)).toBe(0);
      expect(mixedCostUnits(line(5), 5)).toBe(0);
      expect(mixedCostUnits(line(5), 5, { quantity: 2, unit_cost: 0, uncosted: 0 })).toBe(0);
    });

    it('mixedCostUnits: those of the import and those already in the assistant', () => {
      expect(mixedCostUnits(line(100, 1000), 99)).toBe(99);
      expect(mixedCostUnits(line(5), 5, { quantity: 2, unit_cost: 10, uncosted: 0 })).toBe(5);
      expect(mixedCostUnits(line(5, 10), 0, { quantity: 2, unit_cost: 0, uncosted: 0 })).toBe(2);
      expect(mixedCostUnits(line(5, 10), 1, { quantity: 9, unit_cost: 8, uncosted: 3 })).toBe(4);
    });

    it('pendingMixedUnits: until the cost changes, and never more than the line has', () => {
      expect(pendingMixedUnits({ units: 99, unit_cost: 10 }, 10, 100)).toBe(99);
      expect(pendingMixedUnits({ units: 99, unit_cost: 10 }, 10, 50)).toBe(50);
      expect(pendingMixedUnits({ units: 99, unit_cost: 10 }, 11, 100)).toBe(0);
      expect(pendingMixedUnits(undefined, 10, 100)).toBe(0);
    });

    it('documentLinesNotices leaves out what was closed for that same line', () => {
      const lines = [
        { key: 'a', name: 'Cable', quantity: 1.5, unit_cost: 0 },
        { key: 'b', name: 'Tubo', quantity: 1, unit_cost: 0 },
        { key: 'c', name: 'Codo', quantity: 3, unit_cost: 5, uncosted: 1.5 },
      ];
      const shown = (closed: string[]) =>
        documentLinesNotices(lines, 'pista', new Set(closed)).map((n) => [n.kind, n.labels]);
      expect(shown([])).toEqual([
        ['unpriced', ['Cable', 'Tubo']],
        ['mixed', ['Codo: 1,5 unidades venían sin costo']],
        ['fraction', ['Cable: 1,5']],
      ]);
      expect(shown([documentLineDismissal('unpriced', 'a'), documentLineDismissal('mixed', 'c')])).toEqual([
        ['unpriced', ['Tubo']],
        ['fraction', ['Cable: 1,5']],
      ]);
    });
  });

  it('documentLinesRefused: a business refusal, not a passing failure', () => {
    const refused = (status: number) => documentLinesRefused(new HttpErrorResponse({ status }));
    expect([400, 403, 404, 409].map(refused)).toEqual([true, true, true, true]);
    expect([0, 401, 408, 429, 500, 503].map(refused)).toEqual([false, false, false, false, false, false]);
    expect(documentLinesRefused(new Error('x'))).toBeFalse();
  });

  it('documentLineLabel adds the code only to a variant', () => {
    expect(documentLineLabel('Camisa', 8, 'CAM-M')).toBe('Camisa (CAM-M)');
    expect(documentLineLabel('Camisa', 8, null)).toBe('Camisa');
    expect(documentLineLabel('CAM-M', 8, 'CAM-M')).toBe('CAM-M');
    expect(documentLineLabel('Tornillo', undefined, 'T-1')).toBe('Tornillo');
  });

  it('roundMoney leaves cents', () => {
    expect([3361.34453781513, 900, 0, 0.004].map(roundMoney)).toEqual([3361.34, 900, 0, 0]);
  });

  describe('mergeDocumentLines', () => {
    const line = (over: Partial<ImportDocumentLine>): ImportDocumentLine => ({
      product_id: 1,
      sku: 'A-1',
      name: 'Tornillo',
      quantity: 1,
      ...over,
    });

    it('keeps distinct products and variants as they come', () => {
      const lines = [
        line({ product_id: 1, quantity: 2, unit_cost: 100 }),
        line({ product_id: 1, product_variant_id: 9, quantity: 3 }),
        line({ product_id: 2, quantity: 4, unit_cost: 50 }),
      ];
      expect(mergeDocumentLines(lines)).toEqual({ lines, merged: 0, uncosted: new Map([['1:9', 3]]) });
    });

    it('counts the units without cost (or at 0) of each product (u5-28)', () => {
      const { lines, uncosted } = mergeDocumentLines([
        line({ quantity: 1, unit_cost: 1000 }),
        line({ quantity: 99 }),
        line({ product_id: 2, quantity: 1, unit_cost: 1000 }),
        line({ product_id: 2, quantity: 1, unit_cost: 0 }),
        line({ product_id: 3, quantity: 1, unit_cost: 5 }),
      ]);
      expect([...uncosted]).toEqual([['1:', 99], ['2:', 1]]);
      expect(lines.map((l) => [l.quantity, l.unit_cost])).toEqual([[100, 1000], [2, 500], [1, 5]]);
    });

    it('a single line also comes out in cents (u5-28)', () => {
      expect(mergeDocumentLines([line({ unit_cost: 3361.34453781513 })]).lines[0].unit_cost).toBe(3361.34);
    });

    it('the same product twice adds its quantities, at the cost weighted by quantity', () => {
      const result = mergeDocumentLines([
        line({ product_id: 7, product_variant_id: 70, quantity: 2, unit_cost: 1000 }),
        line({ product_id: 8, quantity: 1, unit_cost: 5 }),
        line({ product_id: 7, product_variant_id: 70, quantity: 1, unit_cost: 1300 }),
      ]);
      expect(result.merged).toBe(1);
      expect(result.lines).toEqual([
        line({ product_id: 7, product_variant_id: 70, quantity: 3, unit_cost: 1100 }),
        line({ product_id: 8, quantity: 1, unit_cost: 5 }),
      ]);
    });

    it('the cost averages only the lines that bring one; none when no line has it', () => {
      expect(
        mergeDocumentLines([line({ quantity: 2, unit_cost: 10 }), line({ quantity: 5 }), line({ quantity: 1, unit_cost: 13 })])
          .lines,
      ).toEqual([line({ quantity: 8, unit_cost: 11 })]);
      const unpriced = mergeDocumentLines([line({ quantity: 2 }), line({ quantity: 3 })]).lines;
      expect(unpriced).toEqual([line({ quantity: 5 })]);
      expect('unit_cost' in unpriced[0]).toBeFalse();
    });

    it('adds decimals without float noise', () => {
      const lines = [line({ quantity: 0.1 }), line({ quantity: 0.2 }), line({ quantity: 0.7 })];
      expect(mergeDocumentLines(lines).lines[0].quantity).toBe(1);
    });

    it('rounds the average cost to cents', () => {
      expect(
        mergeDocumentLines([line({ quantity: 1, unit_cost: 10 }), line({ quantity: 2, unit_cost: 10.01 })]).lines[0]
          .unit_cost,
      ).toBe(10.01);
    });
  });

  it('loaded says when repeated lines were added up', () => {
    expect(DOCUMENT_LINES_COPY.loaded(28)).toBe('28 líneas de la importación cargadas');
    expect(DOCUMENT_LINES_COPY.loaded(1)).toBe('1 línea de la importación cargada');
    expect(DOCUMENT_LINES_COPY.loaded(28, 1)).toBe(
      '28 líneas de la importación cargadas; las repetidas del mismo producto se sumaron en una.',
    );
  });

  it('loaded says when the order already had other lines', () => {
    expect(DOCUMENT_LINES_COPY.loaded(2, 0, true)).toBe(
      '2 líneas de la importación cargadas. La orden ya tenía otras líneas: revisa que sean de la misma compra.',
    );
    expect(DOCUMENT_LINES_COPY.loaded(2, 1, true)).toBe(
      '2 líneas de la importación cargadas; las repetidas del mismo producto se sumaron en una. La orden ya tenía otras líneas: revisa que sean de la misma compra.',
    );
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
