import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { computeNitDv } from '../../../../common/utils/nit.util';
import { AIMessage } from '../../../../ai-engine/interfaces/ai-provider.interface';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { AiScanFile } from '@common/ai-scan-jobs/interfaces/ai-scan-job.interface';
import { AiScanHandlerRegistry } from '@common/ai-scan-jobs/ai-scan-handler.registry';
import type { AiJobProgress } from '@common/ai-scan-jobs/ai-job-monitor.service';
import {
  DetectedIngestFile,
  detectIngestFile,
  IngestSheetFormat,
} from '@common/ai-ingest/ingest-file.detector';
import { SheetParserService } from '@common/ai-ingest/sheets/sheet-parser.service';
import {
  AiExtractionError,
  AiExtractionService,
  ExtractBatchesResult,
  newIngestQuotaKey,
} from '@common/ai-ingest/extraction/ai-extraction.service';
import { IngestProfileRegistry } from '@common/ai-ingest/profiles/registry';
import { DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { readDocumentWithAi } from '@common/ai-ingest/documents/document-reader';
import {
  canDecodeHeic,
  HEIC_UNSUPPORTED_MESSAGE,
} from '@common/ai-ingest/images/image-prep';
import {
  applyColumnMapping,
  columnMappingSchema,
  ColumnMapping,
  mapColumnsBySynonyms,
  mergeAiColumnMapping,
  missingRequiredGroups,
  unmappedHeadersWithData,
} from '@common/ai-ingest/sheets/column-mapper';
import type { SheetTable } from '@common/ai-ingest/ai-ingest.types';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { CustomersService } from '../customers.service';
import { AddressesService } from '../../addresses/addresses.service';
import { CreateCustomerLocationDto } from '../../addresses/dto';
import { CreateCustomerDto } from '../dto/create-customer.dto';
import { UpdateCustomerDto } from '../dto/update-customer.dto';
import { addressKey } from './customer-ai-import.util';
import {
  applyCustomerAiRow,
  CUSTOMER_DOCUMENT_SCHEMA,
  CUSTOMER_FIELD_DESCRIPTIONS,
  CUSTOMER_ROWS_SCHEMA,
  CUSTOMER_SHEET_FIELDS,
  CustomerAiRow,
  customerAiRowPayload,
  CustomerRowDraft,
  CustomerSheetField,
  customersIngestProfile,
  CustomerWithRows,
  mergeCustomerRows,
  normalizeCustomerRow,
  unresolvedNeedsMessage,
} from './customer-ingest.profile';
import {
  AnalyzeCustomerImportDto,
  AnalyzedImportCustomer,
  AnalyzedImportLocation,
  CommitCustomerImportDto,
  CommitCustomerImportResult,
  CommitCustomerItemDto,
  CommitCustomerResult,
  CustomerImportAnalysis,
  CustomerImportScanResult,
  IMPORT_MAX_LOCATIONS,
  IMPORT_MAX_SHEET_ROWS,
  IMPORT_MAX_SOURCE_ROWS,
  ImportColumnMapping,
  ImportRowIssue,
  ImportSkippedRow,
  ImportCustomer,
  ImportCustomerDto,
  ImportCustomerMatch,
  ImportExistingLocation,
  ImportLocation,
  ImportLocationDto,
  ImportPersonType,
  ImportRowStatus,
} from './dto/customer-ai-import.dto';

const DOCUMENT_TYPES = ['CC', 'CE', 'NIT', 'TI', 'PA', 'PEP', 'PPT', 'RC'];

const IMAGE_MIMETYPES = ['image/jpeg', 'image/png', 'image/webp'];

const MAX_DOCUMENT_BYTES = customersIngestProfile.limits.maxBytes.pdf; // imágenes y PDF
const MAX_SHEET_BYTES = customersIngestProfile.limits.maxBytes.sheet; // xlsx / xls / csv
const APP_KEY = customersIngestProfile.appKey;
const SAMPLE_ROWS_FOR_MAPPING = 5;

type ReportProgress = (progress: AiJobProgress) => Promise<void>;
type CustomerRowsAnswer = { customers: CustomerAiRow[]; warnings?: string[] };

/**
 * Carga masiva de clientes asistida por IA (S7).
 *
 *   POST store/customers/ai-import/async   → encola el escaneo (kind `customer_import`)
 *   POST store/customers/ai-import/analyze → cruza con clientes existentes (sin persistir)
 *   POST store/customers/ai-import/commit  → crea / actualiza / agrega ubicaciones
 *
 * Nada se persiste antes de `commit`. `commit` reutiliza
 * `CustomersService.create/update` y `AddressesService.addCustomerLocation`;
 * no duplica ninguna regla de documento, DV ni deduplicación de direcciones.
 */
@Injectable()
export class CustomerAiImportService implements OnModuleInit {
  private readonly logger = new Logger(CustomerAiImportService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly customersService: CustomersService,
    private readonly addressesService: AddressesService,
    private readonly aiScanRegistry: AiScanHandlerRegistry,
    private readonly sheetParser: SheetParserService,
    private readonly aiExtraction: AiExtractionService,
    private readonly ingestProfiles: IngestProfileRegistry,
    private readonly documentPages: DocumentPagesService,
  ) {}

  /** Registra el handler async `customer_import` (cola genérica `ai-scan`). */
  onModuleInit(): void {
    this.ingestProfiles.register(customersIngestProfile);
    this.aiScanRegistry.register<CustomerImportScanResult>(
      'customer_import',
      ({ files, reportProgress }) => this.scanFromFiles(files, reportProgress),
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Escaneo
  // ─────────────────────────────────────────────────────────────────────────

  toScanFile(file: Express.Multer.File): AiScanFile {
    return {
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      size: file.size,
    };
  }

  /** Validación previa (tipo real/tamaño) reutilizable por el controller antes de encolar. */
  assertValidFile(file?: Express.Multer.File): void {
    this.assertValidScanFile(file ? this.toScanFile(file) : undefined);
  }

  async scanFromFiles(
    files: AiScanFile[],
    reportProgress?: ReportProgress,
  ): Promise<CustomerImportScanResult> {
    const file = files?.[0];
    const detected = this.assertValidScanFile(file);
    // One quota key per load: mapping, batches and repairs charge one job.
    const quotaKey = newIngestQuotaKey();
    if (detected.kind === 'sheet') {
      return this.scanSheet(file!, detected.sheetFormat!, reportProgress, quotaKey);
    }
    return this.scanDocument(file!, detected, reportProgress, quotaKey);
  }

  /**
   * Imagen o PDF (ia-cargas F2): páginas con texto nativo van como texto, las
   * escaneadas y las fotos como imagen (fotos muy altas en franjas); nunca el
   * PDF crudo. Lotes de páginas con esquema (ajv + 1 reparación); un lote
   * cortado por longitud se parte y una página que aún así no se lee se
   * avisa por número. Progreso real por páginas.
   */
  private async scanDocument(
    file: AiScanFile,
    detected: DetectedIngestFile,
    reportProgress?: ReportProgress,
    quotaKey: string = newIngestQuotaKey(),
  ): Promise<CustomerImportScanResult> {
    const read = await readDocumentWithAi<{ customers?: unknown[]; warnings?: unknown[] }>({
      file,
      mimeType: detected.mime,
      pages: this.documentPages,
      extraction: this.aiExtraction,
      appKey: APP_KEY,
      schema: CUSTOMER_DOCUMENT_SCHEMA,
      instruction:
        'Extract all customers and their locations from these pages. Return ONLY the JSON object matching the schema defined in your system instructions. Never invent data.',
      limits: customersIngestProfile.limits,
      quotaKey,
      reportProgress,
      logLabel: 'CustomerImportScan',
    });

    const result = this.normalizeScan({
      customers: read.answers.flatMap((a) =>
        Array.isArray(a.customers) ? a.customers : [],
      ),
      warnings: [
        ...read.answers.flatMap((a) =>
          Array.isArray(a.warnings) ? a.warnings : [],
        ),
        ...read.warnings,
      ],
    });
    return {
      ...result,
      stats: {
        source: 'document',
        total_rows: result.customers.length,
        imported_rows: result.customers.length,
        skipped_rows: 0,
        ai_rows: result.customers.length,
        mapping: null,
        pages: read.pages,
        text_pages: read.textPages,
      },
    };
  }

  /**
   * Hoja de cálculo (ia-cargas F1): parser determinista → columnas por
   * sinónimos (una sola llamada de mapeo si no alcanzan) → normalización por
   * código → IA por lotes solo para las celdas ambiguas → fusión por
   * documento. Todo lo omitido queda en `skipped` con fila y motivo.
   */
  private async scanSheet(
    file: AiScanFile,
    format: IngestSheetFormat,
    reportProgress?: ReportProgress,
    quotaKey: string = newIngestQuotaKey(),
  ): Promise<CustomerImportScanResult> {
    const progress = async (done: number, total: number, stage: string) => {
      if (!reportProgress || total <= 0) return;
      await reportProgress({ done, total, stage, unit: 'filas' });
    };

    const parsed = this.sheetParser.parse(file.buffer, format, {
      maxRows: IMPORT_MAX_SHEET_ROWS,
    });
    const warnings = [...parsed.warnings];
    const skipped: ImportSkippedRow[] = [...parsed.skipped];
    const rowIssues: ImportRowIssue[] = [];
    const columns: ImportColumnMapping[] = [];
    if (!parsed.tables.length) {
      throw new VendixHttpException(ErrorCodes.AI_INGEST_INVALID_FILE);
    }

    const totalRows = parsed.tables.reduce((n, t) => n + t.rows.length, 0);
    await progress(0, totalRows, 'Leyendo la hoja');

    let mappingMode: 'synonyms' | 'ai' = 'synonyms';
    const drafts: CustomerRowDraft[] = [];
    const multi = parsed.tables.length > 1;
    for (const table of parsed.tables) {
      const sheet = multi ? table.sheet : undefined;
      const { mapping, usedAi } = await this.mapColumns(table, warnings, quotaKey);
      if (usedAi) mappingMode = 'ai';
      // No header is a known name: that row may be a customer taken as the
      // header (a sheet of names only). Say so instead of losing it quietly.
      if (
        table.header_row > 0 &&
        !mapColumnsBySynonyms(table.headers, customersIngestProfile.columnSynonyms).size
      ) {
        warnings.push(
          `Ningún encabezado de la fila ${table.header_row}${sheet ? ` de "${sheet}"` : ''} (${table.headers.slice(0, 4).join(', ')}${table.headers.length > 4 ? '…' : ''}) es un nombre de columna conocido; si esa fila era un cliente, agrega una fila de encabezados y vuelve a cargar el archivo.`,
        );
      }
      for (const header of table.headers) {
        columns.push({
          ...(sheet ? { sheet } : {}),
          column: header,
          field: mapping.get(header) ?? null,
        });
      }
      if (!mapping.size) {
        warnings.push(
          `No se reconoció ninguna columna de clientes${sheet ? ` en la hoja "${sheet}"` : ''}; revisa los encabezados.`,
        );
        skipped.push({
          row: table.row_numbers[0],
          row_end: table.row_numbers[table.row_numbers.length - 1],
          ...(sheet ? { sheet } : {}),
          reason: 'unreadable',
          message: 'La hoja no tiene columnas de clientes reconocibles.',
        });
        continue;
      }
      const ignored = table.headers.filter((h) => !mapping.has(h));
      if (ignored.length) {
        warnings.push(
          `Columnas ignoradas${sheet ? ` en "${sheet}"` : ''}: ${ignored.join(', ')}.`,
        );
      }

      table.rows.forEach((row, i) => {
        const ctx = { row: table.row_numbers[i], ...(sheet ? { sheet } : {}) };
        const raw = applyColumnMapping(row, mapping);
        const { record, issues, skipMessage } = normalizeCustomerRow(raw, ctx);
        rowIssues.push(...issues);
        if (record) drafts.push(record);
        else {
          skipped.push({
            ...ctx,
            reason: 'unreadable',
            message: skipMessage ?? 'Fila sin datos de cliente.',
          });
        }
      });
    }

    // IA solo para las filas con celdas ambiguas, en lotes con row_id.
    const ambiguous = drafts.filter((d) => d.needs.length);
    const resolvedDeterministically = totalRows - ambiguous.length;
    await progress(
      resolvedDeterministically,
      totalRows,
      ambiguous.length ? 'Normalizando filas con IA' : 'Preparando la vista previa',
    );
    const resolved = await this.resolveAmbiguousRows(
      ambiguous,
      rowIssues,
      warnings,
      (done) =>
        progress(resolvedDeterministically + done, totalRows, 'Normalizando filas con IA'),
      quotaKey,
    );

    const perRow: CustomerWithRows[] = drafts.map((d) => {
      const draft = resolved.get(d) ?? d;
      const customer = this.normalizeCustomer({
        ...draft,
        locations: draft.location ? [draft.location] : [],
      });
      return {
        ...customer,
        source_rows: [d.row],
        ...(d.sheet ? { source_sheet: d.sheet } : {}),
      };
    });
    const merged = mergeCustomerRows(perRow);
    skipped.push(...merged.skipped);

    const byPosition = (a: { row: number; sheet?: string }, b: { row: number; sheet?: string }) =>
      (a.sheet ?? '').localeCompare(b.sheet ?? '') || a.row - b.row;
    skipped.sort(byPosition);
    rowIssues.sort(byPosition);

    const omitted = skipped.reduce(
      (n, s) => n + (s.row_end ? s.row_end - s.row + 1 : 1),
      0,
    );
    if (omitted) {
      warnings.push(
        `${omitted} fila(s) no se cargaron; mira "Filas omitidas" para ver cuáles y por qué.`,
      );
    }
    await progress(totalRows, totalRows, 'Preparando la vista previa');

    return {
      customers: merged.customers,
      warnings,
      skipped,
      row_issues: rowIssues,
      columns,
      stats: {
        source: 'sheet',
        total_rows: parsed.total_rows,
        imported_rows: drafts.length,
        skipped_rows: omitted,
        ai_rows: ambiguous.length,
        mapping: mappingMode,
      },
    };
  }

  /**
   * Encabezados → campos. Primero sinónimos; si no cubren los obligatorios,
   * UNA llamada con encabezados + 5 filas de muestra devuelve el mapeo, que
   * luego se aplica con código a todas las filas.
   */
  private async mapColumns(
    table: SheetTable,
    warnings: string[],
    quotaKey?: string,
  ): Promise<{ mapping: ColumnMapping<CustomerSheetField>; usedAi: boolean }> {
    const synonyms = mapColumnsBySynonyms<CustomerSheetField>(
      table.headers,
      customersIngestProfile.columnSynonyms,
    );
    const missing = missingRequiredGroups(
      synonyms,
      customersIngestProfile.requiredFields,
    );
    const sample = table.rows.slice(0, SAMPLE_ROWS_FOR_MAPPING);
    // Without a required field the sheet cannot be read: always ask. Without
    // a wanted one (the document), ask only if some column with data is left
    // unmapped ("Ident.", "C.C./NIT No."); otherwise there is nothing to find.
    const wantedMissing =
      !missing.length &&
      missingRequiredGroups(synonyms, customersIngestProfile.wantedFields ?? [])
        .length > 0 &&
      unmappedHeadersWithData(table.headers, synonyms, sample).length > 0;
    if (!missing.length && !wantedMissing) {
      return { mapping: synonyms, usedAi: false };
    }

    const fieldList = CUSTOMER_SHEET_FIELDS.map(
      (f) => `- ${f}: ${CUSTOMER_FIELD_DESCRIPTIONS[f]}`,
    ).join('\n');
    const message: AIMessage = {
      role: 'user',
      content: [
        'TASK FOR THIS REQUEST (it replaces the output format of your instructions): do NOT extract customers.',
        'Map each column of a customer spreadsheet to ONE customer field, or "ignore".',
        'Return ONLY a JSON object: {"columns":[{"column":"<exact column name>","field":"<field or ignore>"}],"warnings":[]}.',
        'Use each field at most once. Use the sample values, not only the column names.',
        'Fields:',
        fieldList,
        `Columns: ${JSON.stringify(table.headers)}`,
        `Sample rows: ${JSON.stringify(sample)}`,
      ].join('\n'),
    };
    try {
      const answer = await this.aiExtraction.extract<{
        columns?: { column?: unknown; field?: unknown }[];
      }>({
        appKey: APP_KEY,
        schema: columnMappingSchema(CUSTOMER_SHEET_FIELDS),
        messages: [message],
        quotaKey,
      });
      const mapping = mergeAiColumnMapping(
        synonyms,
        table.headers,
        CUSTOMER_SHEET_FIELDS,
        answer,
      );
      return { mapping, usedAi: true };
    } catch (error) {
      // Optional call (names already mapped): any AI failure falls back to
      // the synonyms; the load goes on without the extra column.
      if (
        !wantedMissing &&
        (!(error instanceof AiExtractionError) || error.failure === 'ai_failed')
      ) {
        throw error instanceof AiExtractionError ? error.toHttpException() : error;
      }
      this.logger.warn(
        `[CustomerImportScan] column mapping by AI failed (${error instanceof AiExtractionError ? error.failure : 'error'}); using synonyms only`,
      );
      warnings.push(
        'No se pudieron reconocer todas las columnas; revisa nombres y documentos en la vista previa.',
      );
      return { mapping: synonyms, usedAi: false };
    }
  }

  /**
   * Lotes de 50 filas ambiguas con `row_id` (concurrencia 3, división por
   * longitud y reparación en `AiExtractionService`). Una fila que la IA no
   * resuelve se queda con la lectura determinista y un aviso: no se pierde.
   */
  private async resolveAmbiguousRows(
    rows: CustomerRowDraft[],
    rowIssues: ImportRowIssue[],
    warnings: string[],
    onProgress: (done: number) => Promise<void>,
    quotaKey?: string,
  ): Promise<Map<CustomerRowDraft, CustomerRowDraft>> {
    const resolved = new Map<CustomerRowDraft, CustomerRowDraft>();
    if (!rows.length) return resolved;
    const ids = new Map<CustomerRowDraft, number>(
      rows.map((r, i) => [r, i + 1] as const),
    );

    let outcome: ExtractBatchesResult<CustomerRowDraft, CustomerRowsAnswer>;
    try {
      outcome = await this.aiExtraction.extractBatches<
        CustomerRowDraft,
        CustomerRowsAnswer
      >({
        appKey: APP_KEY,
        schema: CUSTOMER_ROWS_SCHEMA,
        items: rows,
        batchSize: customersIngestProfile.limits.rowsPerBatch,
        concurrency: 3,
        maxSplitDepth: 3,
        buildMessages: (batch) => [this.rowsMessage(batch, ids)],
        onProgress: (done) => onProgress(done),
        quotaKey,
      });
    } catch (error) {
      throw error instanceof AiExtractionError ? error.toHttpException() : error;
    }

    for (const { items, data } of outcome.results) {
      const byId = new Map<number, CustomerAiRow>(
        (data.customers ?? []).map((c) => [Number(c.row_id), c] as const),
      );
      for (const draft of items) {
        const ai = byId.get(ids.get(draft)!);
        if (ai) resolved.set(draft, applyCustomerAiRow(draft, ai));
        else this.unresolved(draft, rowIssues);
      }
      for (const w of data.warnings ?? []) {
        if (typeof w === 'string' && w.trim()) warnings.push(w.trim());
      }
    }
    for (const { items } of outcome.failed) {
      items.forEach((draft) => this.unresolved(draft, rowIssues));
    }
    return resolved;
  }

  private unresolved(draft: CustomerRowDraft, rowIssues: ImportRowIssue[]): void {
    rowIssues.push({
      row: draft.row,
      ...(draft.sheet ? { sheet: draft.sheet } : {}),
      level: 'warning',
      message: unresolvedNeedsMessage(draft.needs),
    });
  }

  private rowsMessage(
    batch: CustomerRowDraft[],
    ids: Map<CustomerRowDraft, number>,
  ): AIMessage {
    const lines = batch.map((d) =>
      JSON.stringify(customerAiRowPayload(ids.get(d)!, d)),
    );
    return {
      role: 'user',
      content: [
        'TASK FOR THIS REQUEST (it replaces the output format of your instructions): normalize rows of a customer spreadsheet.',
        'Each input row has a "row_id". Return ONLY a JSON object {"customers":[...],"warnings":[]} with exactly ONE entry per input row, keeping its "row_id".',
        'Do NOT merge rows, do NOT drop rows and NEVER invent data: omit a field you cannot determine.',
        'Fields per entry: row_id, person_type (NATURAL|JURIDICA), first_name, last_name, legal_name, document_type (CC|CE|NIT|TI|PA|PEP|PPT|RC), document_number (digits and letters only, without the NIT verification digit), verification_digit, address_line_1, city, state.',
        'Rules: a company name (S.A.S., LTDA, S.A., etc.) goes to legal_name with person_type JURIDICA; a person goes to first_name (given names) and last_name (both surnames, Colombian convention).',
        '"address" may contain the city and department at the end: split them into address_line_1, city and state.',
        '"document_number" or "document_type" may contain the type in words ("C.C.", "Cédula de extranjería", "NIT 900123456-7"): normalize them.',
        'Rows (one JSON per line):',
        ...lines,
      ].join('\n'),
    };
  }

  /**
   * Normaliza el JSON de la IA (imagen/PDF): tipos, documentos sin
   * puntos/espacios, tipo de persona inferido y fusión de clientes repetidos
   * por (tipo, número). Nada se corta en silencio: si supera el tope se avisa.
   */
  normalizeScan(parsed: unknown): CustomerImportScanResult {
    const raw = (parsed ?? {}) as { customers?: unknown; warnings?: unknown };
    const warnings: string[] = Array.isArray(raw.warnings)
      ? raw.warnings.map((w) => String(w)).filter(Boolean)
      : [];
    const list = Array.isArray(raw.customers) ? raw.customers : [];

    const merged = this.mergeCustomers(
      list.map((c) => this.normalizeCustomer(c)),
    );
    if (merged.length > IMPORT_MAX_SHEET_ROWS) {
      warnings.push(
        `El documento tiene ${merged.length} clientes; solo se cargaron los primeros ${IMPORT_MAX_SHEET_ROWS}. Divide el archivo para cargar el resto.`,
      );
    }
    return {
      customers: merged.slice(0, IMPORT_MAX_SHEET_ROWS),
      warnings,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Análisis (sin persistir)
  // ─────────────────────────────────────────────────────────────────────────

  async analyze(dto: AnalyzeCustomerImportDto): Promise<CustomerImportAnalysis> {
    const ctx = RequestContextService.getContext();
    const storeId = ctx?.store_id;
    const organizationId = ctx?.organization_id;
    if (!storeId || !organizationId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const customers = this.mergeCustomers(
      dto.customers.map((c) => this.normalizeCustomer(c)),
    );

    const analyzed: AnalyzedImportCustomer[] = [];
    for (const customer of customers) {
      analyzed.push(
        await this.analyzeCustomer(customer, organizationId, storeId),
      );
    }

    return {
      customers: analyzed,
      summary: {
        total_customers: analyzed.length,
        total_locations: analyzed.reduce((n, c) => n + c.locations.length, 0),
        existing: analyzed.filter((c) => c.match).length,
        with_errors: analyzed.filter((c) => c.status === 'error').length,
      },
    };
  }

  private async analyzeCustomer(
    customer: ImportCustomer,
    organizationId: number,
    storeId: number,
  ): Promise<AnalyzedImportCustomer> {
    let match: ImportCustomerMatch | null = null;
    let existingKeys = new Set<string>();

    // S8 — coincidencia por identificación O correo, dentro del alcance
    // operativo (tienda u organización).
    const matches =
      customer.document_number || customer.email
        ? await this.customersService.findCustomerMatchesInScope(
            organizationId,
            storeId,
            {
              document_type: customer.document_type ?? null,
              document_number: customer.document_number ?? null,
              email: customer.email ?? null,
            },
          )
        : [];
    // Con documento propio, el cliente existente es el que coincide por
    // documento. Si solo coincide el correo y el documento es otro, NO es el
    // mismo cliente: se informa como error en vez de fusionarlo en silencio.
    const byDocument = matches.find((m) => m.matched_by.includes('document'));
    const otherByEmail =
      customer.document_number && !byDocument
        ? matches.find((m) => m.matched_by.includes('email'))
        : undefined;
    // QUI-1265 — mismo correo Y mismo tipo y número de documento en otra tienda
    // es la misma persona: se vincula a esta. Igual que en la carga masiva, solo
    // si trae dirección, que es lo que la enlaza al confirmar.
    const samePerson =
      otherByEmail &&
      !otherByEmail.in_store &&
      !!customer.document_type &&
      otherByEmail.document_type === customer.document_type &&
      otherByEmail.document_number?.toLowerCase() ===
        customer.document_number?.toLowerCase()
        ? otherByEmail
        : undefined;
    const linkable = customer.locations.length > 0 ? samePerson : undefined;
    const existing = customer.document_number
      ? (byDocument ?? linkable)
      : matches[0];
    const emailOwner = linkable ? undefined : otherByEmail;
    if (existing) {
      const rows = await this.prisma.addresses.findMany({
        where: { store_id: storeId, user_id: existing.id, type: 'shipping' },
        select: {
          id: true,
          label: true,
          address_line1: true,
          city: true,
        },
        orderBy: { id: 'asc' },
      });
      const existingLocations: ImportExistingLocation[] = rows.map((r) => ({
        id: r.id,
        label: r.label ?? null,
        address_line1: r.address_line1 ?? null,
        city: r.city ?? null,
      }));
      existingKeys = new Set(
        rows.map((r) => `${addressKey(r.address_line1)}|${addressKey(r.city)}`),
      );
      match = {
        existing_customer_id: existing.id,
        display_name: existing.in_store
          ? existing.display_name
          : 'Cliente de otra tienda',
        in_store: existing.in_store,
        existing_locations: existingLocations,
        matched_by: existing.matched_by,
        other_matches: matches
          .slice(1)
          .filter((m) => m.in_store)
          .map((m) => ({
            id: m.id,
            display_name: m.display_name,
            matched_by: m.matched_by,
          })),
      };
    }

    const messages: string[] = [];
    let status: ImportRowStatus = 'ready';
    const raise = (level: ImportRowStatus, message: string) => {
      messages.push(message);
      if (level === 'error' || status === 'ready') status = level;
    };

    if (emailOwner) {
      raise(
        'error',
        samePerson
          ? 'Ya es cliente de otra tienda; agrega una dirección para vincularlo a esta.'
          : emailOwner.in_store
            ? `El correo ya lo usa otro cliente (${emailOwner.display_name}); corrígelo o déjalo vacío.`
            : 'El correo ya lo usa un cliente de otra tienda; corrígelo o déjalo vacío.',
      );
    }

    // La IA puede leer mal el dígito de verificación: si no corresponde al
    // NIT se descarta (el alta lo calcula) y se avisa, en vez de fallar al
    // crear el lote.
    let checkedCustomer = customer;
    if (
      customer.document_type === 'NIT' &&
      customer.document_number &&
      customer.verification_digit
    ) {
      const expected = computeNitDv(customer.document_number);
      if (expected && expected !== customer.verification_digit) {
        checkedCustomer = { ...customer, verification_digit: null };
        raise(
          'warning',
          `El dígito de verificación leído (${customer.verification_digit}) no corresponde al NIT; se usará ${expected}.`,
        );
      }
    }

    // Un cliente existente no necesita nombre: solo se agregan ubicaciones.
    if (!match) {
      if (customer.person_type === 'JURIDICA') {
        if (!customer.legal_name) raise('error', 'Falta la razón social.');
      } else if (!customer.first_name) {
        raise('error', 'Falta el nombre.');
      }
      if (!customer.document_number) {
        raise('warning', 'Sin documento: no se puede detectar si ya existe.');
      }
    }

    const seen = new Set<string>();
    const locations: AnalyzedImportLocation[] = customer.locations.map((loc) => {
      const locMessages: string[] = [];
      let locStatus: ImportRowStatus = 'ready';
      if (!loc.address_line_1) {
        locMessages.push('Falta la dirección.');
        locStatus = 'error';
      }
      if (!loc.city) {
        locMessages.push('Falta la ciudad.');
        locStatus = 'error';
      }
      const key = `${addressKey(loc.address_line_1)}|${addressKey(loc.city)}`;
      const alreadyRegistered = existingKeys.has(key) && !!loc.address_line_1;
      if (alreadyRegistered) {
        locMessages.push('Ya registrada para este cliente.');
        if (locStatus === 'ready') locStatus = 'warning';
      } else if (seen.has(key) && loc.address_line_1) {
        locMessages.push('Repetida dentro de este cliente.');
        if (locStatus === 'ready') locStatus = 'warning';
      }
      seen.add(key);
      return {
        ...loc,
        already_registered: alreadyRegistered,
        status: locStatus,
        messages: locMessages,
      };
    });

    if (locations.some((l) => l.status === 'error')) {
      raise('error', 'Hay ubicaciones con datos faltantes.');
    }

    return { ...checkedCustomer, locations, match, status, messages };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Commit
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Procesa los clientes en secuencia. Un cliente que falla NO aborta el lote:
   * queda como `failed` con su mensaje y se continúa con el siguiente.
   */
  async commit(
    dto: CommitCustomerImportDto,
  ): Promise<CommitCustomerImportResult> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const results: CommitCustomerResult[] = [];
    for (let index = 0; index < dto.customers.length; index++) {
      const item = dto.customers[index];
      try {
        results.push(await this.commitCustomer(storeId, index, item));
      } catch (error) {
        results.push({
          index,
          display_name: this.displayName(item),
          outcome: 'failed',
          customer_id: item.existing_customer_id ?? null,
          locations_added: 0,
          locations_already_registered: 0,
          location_errors: [],
          error: this.errorMessage(error),
        });
      }
    }

    return {
      created: results.filter((r) => r.outcome === 'created').length,
      updated: results.filter((r) => r.outcome === 'updated').length,
      locations_added: results.reduce((n, r) => n + r.locations_added, 0),
      locations_already_registered: results.reduce(
        (n, r) => n + r.locations_already_registered,
        0,
      ),
      skipped: results.filter((r) => r.outcome === 'skipped').length,
      failed: results.filter((r) => r.outcome === 'failed').length,
      results,
    };
  }

  private async commitCustomer(
    storeId: number,
    index: number,
    item: CommitCustomerItemDto,
  ): Promise<CommitCustomerResult> {
    const result: CommitCustomerResult = {
      index,
      display_name: this.displayName(item),
      outcome: 'skipped',
      customer_id: null,
      locations_added: 0,
      locations_already_registered: 0,
      location_errors: [],
      error: null,
    };

    if (item.action === 'skip') return result;

    let customerId: number | null = item.existing_customer_id ?? null;
    let action = item.action;
    let resolvedByConflict = false;

    if (action === 'create') {
      try {
        const created = await this.customersService.create(
          storeId,
          this.toCreateDto(item),
        );
        customerId = created.id;
        result.outcome = 'created';
      } catch (error) {
        // Carrera: el documento ya existe → se degrada a "agregar ubicaciones".
        const existingId = this.documentConflictCustomerId(error);
        if (existingId === null) throw error;
        // D6 — el documento ya existe en esta tienda (p. ej. una carrera): se enlaza ese cliente en vez de duplicarlo.
        customerId = existingId;
        action = 'add_locations';
        resolvedByConflict = true;
      }
    }

    if (customerId === null) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Falta el cliente existente al que agregar las ubicaciones.',
      );
    }
    // S8 — un id que llega del cliente (o de un conflicto) debe estar dentro
    // del alcance operativo: con scope STORE no se toca un cliente que solo
    // existe en otra tienda de la organización.
    const organizationId = RequestContextService.getContext()?.organization_id;
    if (
      action !== 'create' &&
      !resolvedByConflict &&
      (!organizationId ||
        !(await this.customersService.isCustomerInDuplicateScope(
          organizationId,
          storeId,
          customerId,
        )))
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El cliente existente no pertenece a esta tienda.',
      );
    }
    result.customer_id = customerId;
    if (action !== 'create') result.outcome = 'locations_added';

    // Primero las ubicaciones: `addCustomerLocation` valida la organización y
    // vincula al cliente con la tienda (necesario antes de actualizarlo).
    for (const loc of item.locations ?? []) {
      try {
        const { created } = await this.addressesService.addCustomerLocation(
          customerId,
          this.toLocationDto(loc),
        );
        if (created) result.locations_added += 1;
        else result.locations_already_registered += 1;
      } catch (error) {
        // QUI-1265 — su documento ya es de otro cliente de esta tienda: no se
        // vinculó, así que falla el cliente y no solo esta ubicación.
        if (this.documentConflictCustomerId(error) !== null) throw error;
        result.location_errors.push(
          `${loc.address_line_1 ?? 'Ubicación'}: ${this.errorMessage(error)}`,
        );
      }
    }

    if (action === 'update_and_add_locations') {
      await this.customersService.update(
        storeId,
        customerId,
        this.toUpdateDto(item),
      );
      result.outcome = 'updated';
    }

    return result;
  }

  private documentConflictCustomerId(error: unknown): number | null {
    if (
      !(error instanceof VendixHttpException) ||
      error.errorCode !== ErrorCodes.SYS_CONFLICT_001.code
    ) {
      return null;
    }
    const body = error.getResponse() as {
      details?: { kind?: string; existing_customer_id?: number };
    };
    if (
      body?.details?.kind === 'document' &&
      typeof body.details.existing_customer_id === 'number'
    ) {
      return body.details.existing_customer_id;
    }
    return null;
  }

  private toCreateDto(item: ImportCustomerDto): CreateCustomerDto {
    const personType = this.resolvePersonType(item);
    const isJuridica = personType === 'JURIDICA';
    return {
      person_type: personType,
      first_name: isJuridica ? null : this.clean(item.first_name),
      last_name: isJuridica ? null : this.clean(item.last_name),
      legal_name: isJuridica ? this.clean(item.legal_name) : null,
      document_type: this.normalizeDocumentType(item.document_type) as
        | CreateCustomerDto['document_type']
        | null,
      document_number: this.normalizeDocumentNumber(item.document_number),
      verification_digit: this.normalizeDv(item.verification_digit),
      email: this.clean(item.email) ?? undefined,
      phone: this.normalizePhone(item.phone),
    };
  }

  /** Solo envía los campos que traen valor; nunca borra datos existentes. */
  private toUpdateDto(item: ImportCustomerDto): UpdateCustomerDto {
    const dto: UpdateCustomerDto = {};
    const isJuridica = this.resolvePersonType(item) === 'JURIDICA';
    const legalName = this.clean(item.legal_name);
    const firstName = this.clean(item.first_name);
    const lastName = this.clean(item.last_name);
    const email = this.clean(item.email);
    const phone = this.normalizePhone(item.phone);
    if (isJuridica) {
      if (legalName) dto.legal_name = legalName;
    } else {
      if (firstName) dto.first_name = firstName;
      if (lastName) dto.last_name = lastName;
    }
    if (email) dto.email = email;
    if (phone) dto.phone = phone;
    return dto;
  }

  private toLocationDto(loc: ImportLocationDto): CreateCustomerLocationDto {
    const code = this.clean(loc.municipality_code);
    const dto = new CreateCustomerLocationDto();
    dto.address_line_1 = this.clean(loc.address_line_1) ?? '';
    dto.address_line_2 = this.clean(loc.address_line_2) ?? undefined;
    dto.city = this.clean(loc.city) ?? '';
    dto.state = this.clean(loc.state) ?? undefined;
    dto.country = 'CO';
    dto.municipality_code = code && /^\d{5}$/.test(code) ? code : undefined;
    dto.label = this.clean(loc.label) ?? undefined;
    dto.phone_number = this.clean(loc.phone) ?? undefined;
    return dto;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers de normalización
  // ─────────────────────────────────────────────────────────────────────────

  private normalizeCustomer(input: unknown): ImportCustomer {
    const c = (input ?? {}) as Record<string, unknown>;
    const documentType = this.normalizeDocumentType(this.str(c.document_type));
    const customer: ImportCustomer = {
      person_type: null,
      first_name: this.clean(this.str(c.first_name)),
      last_name: this.clean(this.str(c.last_name)),
      legal_name: this.clean(this.str(c.legal_name)),
      document_type: documentType,
      document_number: this.normalizeDocumentNumber(this.str(c.document_number)),
      verification_digit: this.normalizeDv(this.str(c.verification_digit)),
      email: this.clean(this.str(c.email))?.toLowerCase() ?? null,
      phone: this.clean(this.str(c.phone)),
      locations: (Array.isArray(c.locations) ? c.locations : [])
        .map((l) => this.normalizeLocation(l))
        .filter((l) => this.hasLocationData(l))
        .slice(0, IMPORT_MAX_LOCATIONS),
    };
    customer.person_type = this.resolvePersonType({
      ...customer,
      person_type: this.str(c.person_type) as ImportPersonType | null,
    });
    const rows = Array.isArray(c.source_rows)
      ? c.source_rows.filter(
          (r): r is number => typeof r === 'number' && Number.isInteger(r) && r > 0,
        )
      : [];
    if (rows.length) customer.source_rows = rows.slice(0, IMPORT_MAX_SOURCE_ROWS);
    const sheet = this.clean(this.str(c.source_sheet));
    if (sheet) customer.source_sheet = sheet;
    return customer;
  }

  private normalizeLocation(input: unknown): ImportLocation {
    const l = (input ?? {}) as Record<string, unknown>;
    const code = this.clean(this.str(l.municipality_code));
    return {
      label: this.clean(this.str(l.label)),
      address_line_1: this.clean(this.str(l.address_line_1)),
      address_line_2: this.clean(this.str(l.address_line_2)),
      city: this.clean(this.str(l.city)),
      state: this.clean(this.str(l.state)),
      municipality_code: code && /^\d{5}$/.test(code) ? code : null,
      phone: this.clean(this.str(l.phone)),
    };
  }

  private hasLocationData(l: ImportLocation): boolean {
    return !!(l.address_line_1 || l.city || l.label);
  }

  /** Une clientes con el mismo (tipo, número) de documento; el resto pasa igual. */
  private mergeCustomers(customers: ImportCustomer[]): ImportCustomer[] {
    const out: ImportCustomer[] = [];
    const byKey = new Map<string, ImportCustomer>();

    for (const c of customers) {
      if (!c.document_number) {
        out.push(c);
        continue;
      }
      const key = `${c.document_type ?? ''}|${c.document_number.toLowerCase()}`;
      const base = byKey.get(key);
      if (!base) {
        byKey.set(key, c);
        out.push(c);
        continue;
      }
      for (const field of [
        'person_type',
        'first_name',
        'last_name',
        'legal_name',
        'verification_digit',
        'email',
        'phone',
      ] as const) {
        if (base[field] === null) {
          (base as unknown as Record<string, unknown>)[field] = c[field];
        }
      }
      if (c.source_rows?.length) {
        base.source_rows = [...(base.source_rows ?? []), ...c.source_rows].slice(
          0,
          IMPORT_MAX_SOURCE_ROWS,
        );
      }
      const known = new Set(
        base.locations.map(
          (l) => `${addressKey(l.address_line_1)}|${addressKey(l.city)}`,
        ),
      );
      for (const loc of c.locations) {
        const lk = `${addressKey(loc.address_line_1)}|${addressKey(loc.city)}`;
        if (loc.address_line_1 && known.has(lk)) continue;
        known.add(lk);
        base.locations.push(loc);
      }
    }
    return out;
  }

  private resolvePersonType(c: {
    person_type?: ImportPersonType | string | null;
    document_type?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    legal_name?: string | null;
  }): ImportPersonType | null {
    if (c.person_type === 'NATURAL' || c.person_type === 'JURIDICA') {
      return c.person_type;
    }
    const docType = this.normalizeDocumentType(c.document_type);
    if (docType === 'NIT') {
      return c.first_name && !c.legal_name ? 'NATURAL' : 'JURIDICA';
    }
    if (c.legal_name && !c.first_name) return 'JURIDICA';
    if (docType || c.first_name) return 'NATURAL';
    return null;
  }

  private normalizeDocumentType(value: string | null | undefined): string | null {
    const v = (value ?? '').toUpperCase().replace(/[^A-Z]/g, '');
    return DOCUMENT_TYPES.includes(v) ? v : null;
  }

  private normalizeDocumentNumber(
    value: string | null | undefined,
  ): string | null {
    const v = (value ?? '').replace(/[^0-9A-Za-z]/g, '');
    return v ? v : null;
  }

  private normalizeDv(value: string | null | undefined): string | null {
    const v = (value ?? '').replace(/\D/g, '');
    return v.length === 1 ? v : null;
  }

  private normalizePhone(value: string | null | undefined): string | null {
    const v = (value ?? '').replace(/[^\d+#*\s()-]/g, '').trim();
    return v ? v : null;
  }

  private str(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return null;
  }

  private clean(value: string | null | undefined): string | null {
    const v = (value ?? '').replace(/\s+/g, ' ').trim();
    return v ? v : null;
  }

  private displayName(c: {
    first_name?: string | null;
    last_name?: string | null;
    legal_name?: string | null;
    email?: string | null;
    document_number?: string | null;
  }): string {
    const person = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
    return (
      c.legal_name?.trim() ||
      person ||
      c.email ||
      c.document_number ||
      'Cliente sin nombre'
    );
  }

  private errorMessage(error: unknown): string {
    if (error instanceof VendixHttpException) {
      const body = error.getResponse() as { message?: string | string[] };
      const message = Array.isArray(body?.message)
        ? body.message.join('; ')
        : body?.message;
      return message || error.message;
    }
    return (error as Error)?.message || 'Error desconocido';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Archivos
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Tipo real por firma (no por el `mimetype` del cliente ni por el que la
   * cola reconstruye desde la key de S3) y tamaño por tipo.
   */
  private assertValidScanFile(file?: AiScanFile): DetectedIngestFile {
    if (!file) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Sube un documento para analizar.',
      );
    }
    const detected = detectIngestFile(file);
    if (detected?.kind === 'sheet') {
      if (file.size > MAX_SHEET_BYTES) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Las hojas de cálculo no pueden superar 5 MB.',
        );
      }
      return detected;
    }
    if (
      detected &&
      (detected.kind === 'pdf' ||
        IMAGE_MIMETYPES.includes(detected.mime) ||
        (detected.mime === 'image/heic' && canDecodeHeic()))
    ) {
      if (file.size > MAX_DOCUMENT_BYTES) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Las imágenes y PDF no pueden superar 10 MB.',
        );
      }
      return detected;
    }
    throw new VendixHttpException(
      ErrorCodes.SYS_VALIDATION_001,
      detected?.mime === 'image/heic'
        ? HEIC_UNSUPPORTED_MESSAGE
        : 'Formato no soportado. Usa imagen (JPG, PNG, WebP), PDF, Excel (xlsx, xls) o CSV.',
    );
  }
}
