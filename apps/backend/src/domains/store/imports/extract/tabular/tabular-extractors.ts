import type { ImportSourceMeta } from '../../contracts/import-target-handler.types';
import type { ImportDeferredKind } from '../../contracts/imports-contract';
import { BankStatementExtractor } from './bank-statement.extractor';
import { CsvStreamExtractor } from './csv-stream.extractor';
import { DocxExtractor } from './docx.extractor';
import { JsonExtractor } from './json.extractor';
import type { ImportParseSemaphore } from './parse-semaphore';
import { TextExtractor } from './text.extractor';
import type {
  TabularExtractor,
  TabularExtractorDeps,
} from './tabular-extract.types';
import { XlsxWorkerExtractor } from './xlsx.extractor';
import { XmlUblExtractor } from './xml.extractor';
import { ZipExtractor } from './zip.extractor';

export interface TabularExtractorOptions {
  semaphore?: ImportParseSemaphore;
  onDerived?: (target: ImportDeferredKind) => void;
}

/**
 * The deterministic extractors of stage 2 (§3.1), in resolution order. PDF
 * and photos are NOT here: their readers are u4-01 (E2) and u4-02 (L). Bank
 * statements (OFX, MT940; u3-14) go before `TextExtractor`, which would take
 * a `.ofx`/`.sta` the detector classed as `text`.
 */
export class TabularExtractorRegistry {
  readonly extractors: readonly TabularExtractor[];

  constructor(deps: TabularExtractorDeps = {}, options: TabularExtractorOptions = {}) {
    const parse = { semaphore: options.semaphore };
    this.extractors = [
      new XlsxWorkerExtractor(deps, parse),
      new CsvStreamExtractor(deps),
      new DocxExtractor(deps, parse),
      new BankStatementExtractor(deps),
      new TextExtractor(deps),
      new JsonExtractor(deps),
      new XmlUblExtractor(deps, { ...parse, onDerived: options.onDerived }),
      new ZipExtractor((meta) => this.pick(meta), deps),
    ];
  }

  /** First extractor that handles the source, or null (not tabular here). */
  pick(meta: ImportSourceMeta): TabularExtractor | null {
    return this.extractors.find((e) => e.canHandle(meta)) ?? null;
  }
}
