import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import type {
  ImportDeferredKind,
  RawTableChunk,
} from '../../contracts/imports-contract';
import { readWholeSource } from './byte-source';
import type { ImportParseSemaphore } from './parse-semaphore';
import { assertImportSourceSize } from './tabular-limits';
import type {
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import { TabularWorkerOutcome, runTabularWorker, wholeFileOptions } from './tabular-worker';

/** Target an electronic document (UBL) derives to (u3-18 owns its handler). */
export const UBL_DERIVED_TARGET: ImportDeferredKind = 'received_documents_xml';

/** Table key of the header row of a UBL document. */
export const UBL_TABLE_KEY = 'ubl1';

/** Columns of the UBL header row, in order. */
export const UBL_HEADERS = [
  'document_type',
  'number',
  'cufe',
  'issue_date',
  'currency',
  'supplier_nit',
  'supplier_name',
  'customer_nit',
  'customer_name',
  'tax_total',
  'total',
  'lines',
] as const;

/**
 * Extractor `xml-ubl` (§3.1 etapa 2, §5.3.3): an electronic invoice, credit
 * or debit note (UBL 2.1, also wrapped in the DIAN `AttachedDocument`)
 * becomes ONE header row (`table_key = ubl1`, `UBL_HEADERS`) and derives to
 * received documents (`received_documents_xml`, u3-18): the detector already
 * reports `derived_target`, and `onDerived` repeats it here. Any other XML is
 * read as a table of its most repeated element (attributes as `@name`, child
 * elements as columns). Parsed in the parse thread with the usual limits.
 */
export class XmlUblExtractor implements TabularExtractor {
  readonly key = 'xml-ubl';

  constructor(
    private readonly deps: TabularExtractorDeps = {},
    private readonly options: {
      semaphore?: ImportParseSemaphore;
      onDerived?: (target: ImportDeferredKind) => void;
    } = {},
  ) {}

  canHandle(src: ImportSourceMeta): boolean {
    return src.format === 'xml';
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<RawTableChunk> {
    const buffer = await readWholeSource(
      input,
      this.deps,
      IMPORT_LIMITS.maxBytesByFormat.text,
      ctx.signal,
    );
    assertImportSourceSize('xml', buffer.length);
    let outcome: TabularWorkerOutcome | null = null;
    yield* runTabularWorker(
      {
        mode: 'xml',
        bytes: buffer,
        signal: ctx.signal,
        onWarning: ctx.onWarning,
        semaphore: this.options.semaphore,
        options: { emit: true, maxRows: ctx.maxRows ?? IMPORT_MAX_ROWS, ...wholeFileOptions(ctx) },
      },
      (o) => (outcome = o),
    );
    const derived = (outcome as TabularWorkerOutcome | null)?.payload
      ?.derived_target;
    if (derived === UBL_DERIVED_TARGET) this.options.onDerived?.(UBL_DERIVED_TARGET);
  }
}
