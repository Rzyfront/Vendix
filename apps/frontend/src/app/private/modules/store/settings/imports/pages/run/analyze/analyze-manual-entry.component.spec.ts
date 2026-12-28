import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { ImportReviewColumns } from '../../../services/review.api';
import { ImportRunStore } from '../../../state/import-run.store';
import { importSourceFixture } from '../../../state/import-run.testing';
import { IMPORT_WIDE_SCREEN } from '../../../components/import-table-editor/table-editor-model';
import {
  importColumnsFixture,
  importCountsFixture,
  importReviewFixture,
  importReviewProviders,
  importRowFixture,
  importRowsFixture,
  importTableFixture,
} from '../review/review.testing';
import { ReviewStore } from '../review/review.store';
import { AnalyzeManualEntryComponent } from './analyze-manual-entry.component';

/** Como encargado, al escribir a mano una página, quiero empezar a escribir de una vez, sin buscar la fila. */
describe('Escribir a mano en «Analizando» (u5-31)', () => {
  it('la fila nueva se abre aunque las filas lleguen antes que las columnas', async () => {
    const table = importTableFixture({ extracted_by: 'manual', locator: 'a mano', counts: importCountsFixture({ total: 1, create: 1 }) });
    const columns = signal<ImportReviewColumns | null>(null);
    const review = {
      view: signal(importReviewFixture({ sources: [importSourceFixture()] })),
      table: signal(table),
      rows: signal(importRowsFixture([importRowFixture(1, { row_ref: 'm:1', cells: [] })])),
      columns,
      saving: signal(false),
      readOnly: signal(false),
      createTable: () => Promise.resolve({ table_id: '10', row_ref: 'm:1' }),
    };
    TestBed.configureTestingModule({
      providers: [
        ...importReviewProviders(),
        { provide: ImportRunStore, useValue: { manualTable: signal(null) } },
        { provide: IMPORT_WIDE_SCREEN, useValue: signal(true) },
      ],
    });
    TestBed.overrideComponent(AnalyzeManualEntryComponent, { set: { providers: [{ provide: ReviewStore, useValue: review }] } });
    const fixture = TestBed.createComponent(AnalyzeManualEntryComponent);
    document.body.appendChild(fixture.nativeElement);
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) {
        fixture.detectChanges();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    await fixture.componentInstance.start({ source_id: 1, page: 1, target_key: 'products' });
    await settle();
    expect(fixture.nativeElement.querySelector('[data-editor]')).toBeNull();

    columns.set(importColumnsFixture());
    await settle();
    const editor = fixture.nativeElement.querySelector('[data-editor]');
    expect(editor).not.toBeNull();
    expect(document.activeElement).toBe(editor);
  });
});
