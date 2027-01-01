import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { S3Service } from '../../../../common/services/s3.service';
import { isS3Key, isSafeS3Key } from '../../../../common/helpers/s3-url.helper';
import {
  ArtifactAggregate,
  readArtifactPage,
} from '../../../../ai-engine/context/tool-result-compaction';
import {
  applyAggregate,
  applyCompare,
  applyDerive,
  applyFilters,
  applyJoin,
  applySort,
  VexBlockCompareSpec,
  VexBlockDeriveError,
  VexBlockDeriveSpec,
  VexBlockJoinSpec,
} from './vex-block-derive';
import { isImportHandoffUrl } from '../../imports/vex/import-handoff-url';
import { ExpressionError } from '../../../../ai-engine/tools/compute/decimal-expression';

export type VexBlockKind =
  | 'table'
  | 'chart'
  | 'kpi'
  | 'image'
  | 'file'
  | 'markdown'
  | 'timeline'
  | 'list'
  | 'help_article'
  | 'video'
  | 'learning_path'
  | 'write_batch'
  | 'payment_check'
  | 'import_handoff';

export const VEX_BLOCK_KINDS: readonly VexBlockKind[] = [
  'table',
  'chart',
  'kpi',
  'image',
  'file',
  'markdown',
  'timeline',
  'list',
  'help_article',
  'video',
  'learning_path',
  'write_batch',
  'payment_check',
  'import_handoff',
];

/** Chart types Vex can render; `doughnut` stays accepted for older blocks. */
export const VEX_CHART_TYPES: readonly string[] = [
  'bar',
  'line',
  'pie',
  'area',
  'radar',
  'scatter',
  'gauge',
  'doughnut',
  'rose',
  'stacked_bar',
  'combo',
  'funnel',
  'heatmap',
];

const BLOCK_TONES = ['success', 'warning', 'error', 'info', 'neutral'];
/** Timeline events / list items per block. */
const MAX_COLLECTION_ITEMS = 200;
const MAX_LIST_FIELDS = 8;


/** Learning blocks (Vex Plus F4 T29): payload caps and enums. */
export const VEX_VIDEO_SOURCES = [
  'YOUTUBE',
  'VIMEO',
  'LOOM',
  'DIRECT_S3',
] as const;
const MAX_LEARNING_PATH_ITEMS = 20;
const MAX_ARTICLE_CONTENT_CHARS = 20000;
const MAX_LEARNING_TEXT_CHARS = 500;
const MAX_LEARNING_URL_CHARS = 2048;

/** Beyond this a block is a data export, and it belongs in the module. */
export const MAX_BLOCK_ROWS = 5000;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const DEFAULT_TEXT_LIMIT = 3000;
// Leave room for the envelope below the agent's 6000-char compaction boundary.
// Escaped JSON can be much larger than the raw substring (e.g. control chars).
const MAX_TEXT_JSON_CHARS = 4000;
const MAX_BLOCKS_PER_CONVERSATION = 100;
/** Selected rows folded into the next turn's goal before truncation. */
const MAX_SELECTION_ROWS_IN_CONTEXT = 50;

/** A signed block URL lives as long as a chat link: enough to click, not to leak. */
const BLOCK_LINK_TTL_SECONDS = 900;

export interface VexBlockRow {
  id: string;
  store_id: number;
  conversation_id: number;
  message_id: number | null;
  kind: VexBlockKind;
  spec: Record<string, any>;
  data: Record<string, any>;
  version: number;
  created_at: Date;
}

/**
 * A block as the panel renders it. Mirrors the frontend `VexUiBlock`:
 * `spec` describes HOW to render, `data` carries the payload.
 */
export interface VexUiBlockView {
  block_id: string;
  kind: VexBlockKind;
  version: number;
  spec: Record<string, any>;
  data: Record<string, any>;
}

export interface CreateVexBlockInput {
  conversation_id: number;
  message_id?: number;
  kind: VexBlockKind;
  spec?: Record<string, any>;
  data: Record<string, any>;
}

export interface VexBlockTransform {
  filter?: Array<{ field: string; op: string; value: unknown }>;
  sort?: Array<{ field: string; direction?: 'asc' | 'desc' }>;
  group_by?: string;
  aggregate?: {
    field: string;
    function: 'sum' | 'avg' | 'count' | 'min' | 'max';
  };
  /** Joins another table block of the SAME conversation before anything else. */
  join?: VexBlockJoinSpec & { block_id: string };
  /** Derived columns, computed per row with decimal arithmetic. */
  derive?: VexBlockDeriveSpec[];
  /** Period-over-period comparison; replaces the rows with one per key. */
  compare?: VexBlockCompareSpec;
}

export interface VexBlockInteraction {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Structural view of the `ai_ui_blocks` delegate. The model is registered in
 * `StorePrismaService` (direct store scoping), so the tenant filter is
 * injected by the extension; every query below ALSO filters by `store_id`
 * explicitly — the scope-safe shape from `vendix-prisma-scopes`, and what
 * keeps the cross-store answer a 404 instead of a leak if the registration
 * ever drifts.
 */
interface AiUiBlocksDelegate {
  findFirst(args: any): Promise<VexBlockRow | null>;
  findMany(args: any): Promise<VexBlockRow[]>;
  create(args: any): Promise<VexBlockRow>;
  updateMany(args: any): Promise<{ count: number }>;
  deleteMany(args: any): Promise<{ count: number }>;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Server-side store for Vex's manipulable UI blocks.
 *
 * A block is data the model rendered (a table, a chart, a file) that stays
 * queryable afterwards: `vex_block_read` pages it back into a later turn and
 * `vex_block_transform` derives a new version from it. Every row is
 * store-scoped and every read filters by `store_id` explicitly, so a block id
 * from another store answers 404 — never 403, which would confirm it exists.
 *
 * Images and files persist S3 KEYS only. A signed URL stored in `data` would
 * rot in place and leak through every later read; the fresh URL is minted at
 * read time and attached as `signed_url`, never written back.
 */
@Injectable()
export class VexBlockService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  private get blocks(): AiUiBlocksDelegate {
    return this.prisma.ai_ui_blocks as unknown as AiUiBlocksDelegate;
  }

  private storeIdOrThrow(): number {
    const storeId =
      RequestContextService.asyncLocalStorage.getStore()?.store_id;
    if (!storeId || !Number.isSafeInteger(storeId) || storeId <= 0) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  async create(input: CreateVexBlockInput): Promise<VexBlockRow> {
    const storeId = this.storeIdOrThrow();
    // Fail-closed: `where: { user_id: undefined }` hace que Prisma ignore el
    // predicado y la búsqueda degrada a "cualquier conversación de la tienda".
    const userId = RequestContextService.asyncLocalStorage.getStore()?.user_id;
    if (userId === undefined || userId === null) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    if (!VEX_BLOCK_KINDS.includes(input.kind)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `kind debe ser uno de: ${VEX_BLOCK_KINDS.join(', ')}.`,
      );
    }
    const spec = input.spec ?? {};
    const dataToPersist =
      input.kind === 'help_article'
        ? this.sanitizeHelpArticleForStorage(input.data)
        : input.data;
    const errors = this.validate(input.kind, spec, dataToPersist);
    if (errors.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `Bloque ${input.kind} inválido: ${errors.join(' ')}`,
      );
    }
    // La conversación es el ancla de tenant del bloque: tiene que existir en
    // esta tienda (`ai_conversations` es store-scoped) Y pertenecer al usuario
    // del turno. Sin esto, un `conversation_id` adivinado colgaría bloques en
    // un hilo ajeno. 404 y no 403: la existencia de la conversación tampoco se
    // confirma (misma regla que `getById` para los bloques).
    const conversation = await this.prisma.ai_conversations.findFirst({
      where: {
        id: input.conversation_id,
        user_id: userId,
        ...{ store_id: storeId },
      },
    });
    if (!conversation) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Conversación no encontrada.',
      );
    }
    return this.blocks.create({
      data: {
        id: randomUUID(),
        store_id: storeId,
        conversation_id: input.conversation_id,
        message_id: input.message_id ?? null,
        kind: input.kind,
        spec,
        data: dataToPersist,
        version: 1,
      },
    });
  }

  /**
   * One block with a fresh read URL when the kind needs one. Cross-store ids
   * answer 404 — the `store_id` predicate makes "another store's block" and
   * "no such block" indistinguishable.
   */
  async getById(id: string): Promise<VexBlockRow & { signed_url?: string }> {
    const row = await this.findOwnedBlock(id);
    return this.withSignedUrl(row);
  }

  /**
   * El bloque solo existe para quien posee su conversación: filtra por tienda
   * Y exige que la conversación del bloque sea del usuario del contexto. Tienda
   * ajena, bloque inexistente y conversación de otro usuario responden el mismo
   * 404 — la existencia no se confirma. Sin `user_id` en el contexto falla
   * cerrado (Prisma ignoraría un `user_id: undefined`).
   */
  private async findOwnedBlock(id: string): Promise<VexBlockRow> {
    const storeId = this.storeIdOrThrow();
    const userId = RequestContextService.asyncLocalStorage.getStore()?.user_id;
    const notFound = () =>
      new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Bloque no encontrado.',
      );
    if (userId === undefined || userId === null) throw notFound();
    const row = await this.blocks.findFirst({
      where: { id, store_id: storeId },
    });
    if (!row) throw notFound();
    const conversation = await this.prisma.ai_conversations.findFirst({
      where: {
        id: row.conversation_id,
        user_id: userId,
        ...{ store_id: storeId },
      },
      select: { id: true },
    });
    if (!conversation) throw notFound();
    return row;
  }

  async listByConversation(
    conversationId: number,
  ): Promise<Array<VexBlockRow & { signed_url?: string }>> {
    const storeId = this.storeIdOrThrow();
    const rows = await this.blocks.findMany({
      where: { store_id: storeId, conversation_id: conversationId },
      orderBy: { created_at: 'desc' },
      take: MAX_BLOCKS_PER_CONVERSATION,
    });
    return Promise.all(rows.map((row) => this.withSignedUrl(row)));
  }

  /**
   * One block as the panel renders it (`VexUiBlock`): `spec` carries HOW to
   * render (columns, chart type, labels) and `data` the payload. Storage
   * keeps the tool shape (`data.columns`, `data.labels/series`, S3 keys);
   * this mapper is the single bridge between the two, shared by the live
   * `ui_block` frame and the `GET blocks/:id` refresh path.
   */
  async getUiBlock(id: string): Promise<VexUiBlockView> {
    return this.toUiBlock(await this.getById(id));
  }

  private analysisSpecOf(
    spec: Record<string, any>,
  ): { analysis: Record<string, any> } | Record<string, never> {
    const a = spec.analysis;
    if (
      !isRecord(a) ||
      typeof a.run_id !== 'string' ||
      typeof a.source_hash !== 'string' ||
      a.language !== 'python' ||
      typeof a.purpose !== 'string'
    ) {
      return {};
    }
    return {
      analysis: {
        run_id: a.run_id,
        source_hash: a.source_hash,
        language: 'python',
        purpose: a.purpose,
        ...(typeof a.source === 'string' && a.source ? { source: a.source } : {}),
      },
    };
  }

  async toUiBlock(
    row: VexBlockRow & { signed_url?: string },
  ): Promise<VexUiBlockView> {
    const spec = isRecord(row.spec) ? row.spec : {};
    const data = isRecord(row.data) ? row.data : {};
    const analysis = this.analysisSpecOf(spec);
    switch (row.kind) {
      case 'table':
        return {
          block_id: row.id,
          kind: 'table',
          version: row.version,
          spec: {
            kind: 'table',
            ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
            columns: Array.isArray(data.columns) ? data.columns : [],
            selectable: true,
            ...analysis,
          },
          data: { rows: Array.isArray(data.rows) ? data.rows : [] },
        };
      case 'chart': {
        const labels: unknown[] = Array.isArray(data.labels) ? data.labels : [];
        const series: Array<Record<string, any>> = Array.isArray(data.series)
          ? data.series.filter(isRecord)
          : [];
        const keys = series.map((s, i) =>
          typeof s.name === 'string' && s.name
            ? `s${i}_${s.name.replace(/[^a-zA-Z0-9_]+/g, '_')}`
            : `s${i}`,
        );
        const rowCount = Math.max(
          labels.length,
          ...series.map((s) => (Array.isArray(s.data) ? s.data.length : 0)),
        );
        const rows: Array<Record<string, any>> = [];
        for (let i = 0; i < rowCount; i++) {
          const r: Record<string, any> = {
            label: labels[i] ?? `Punto ${i + 1}`,
          };
          series.forEach((s, si) => {
            r[keys[si]] = Array.isArray(s.data) ? (s.data[i] ?? null) : null;
          });
          rows.push(r);
        }
        return {
          block_id: row.id,
          kind: 'chart',
          version: row.version,
          spec: {
            kind: 'chart',
            ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
            chart_type: spec.chart_type,
            x_axis_key: 'label',
            series: series.map((s, i) => ({
              key: keys[i],
              ...(typeof s.name === 'string' ? { label: s.name } : {}),
              // `combo` draws each series as its own mark; the panel needs it.
              ...(s.type === 'bar' || s.type === 'line'
                ? { type: s.type }
                : {}),
            })),
            ...analysis,
          },
          data: { rows },
        };
      }
      case 'kpi':
        return {
          block_id: row.id,
          kind: 'kpi',
          version: row.version,
          spec: {
            kind: 'kpi',
            label:
              typeof data.label === 'string' && data.label
                ? data.label
                : 'Indicador',
            ...analysis,
          },
          data: {
            value: data.value ?? null,
            ...(data.delta !== undefined ? { delta: data.delta } : {}),
            ...(typeof data.hint === 'string' ? { hint: data.hint } : {}),
          },
        };
      case 'image':
      case 'file': {
        const signed =
          row.signed_url ?? (await this.withSignedUrl(row)).signed_url;
        const baseSpec =
          row.kind === 'image'
            ? {
                kind: 'image' as const,
                ...(typeof data.alt === 'string' ? { alt: data.alt } : {}),
              }
            : {
                kind: 'file' as const,
                ...(typeof data.filename === 'string'
                  ? { filename: data.filename }
                  : {}),
                ...(typeof data.mime_type === 'string'
                  ? { mime_type: data.mime_type }
                  : {}),
              };
        return {
          block_id: row.id,
          kind: row.kind,
          version: row.version,
          spec: baseSpec,
          data: {
            ...(signed ? { url: signed } : {}),
            ...(typeof data.filename === 'string'
              ? { filename: data.filename }
              : {}),
            ...(typeof data.mime_type === 'string'
              ? { mime_type: data.mime_type }
              : {}),
          },
        };
      }
      case 'timeline':
        return {
          block_id: row.id,
          kind: 'timeline',
          version: row.version,
          spec: {
            kind: 'timeline',
            ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
          },
          data: { events: Array.isArray(data.events) ? data.events : [] },
        };
      case 'list':
        return {
          block_id: row.id,
          kind: 'list',
          version: row.version,
          spec: {
            kind: 'list',
            ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
            ...(spec.layout === 'cards' || spec.layout === 'rows'
              ? { layout: spec.layout }
              : {}),
          },
          data: { items: Array.isArray(data.items) ? data.items : [] },
        };
      case 'help_article':
        return {
          block_id: row.id,
          kind: 'help_article',
          version: row.version,
          spec: { kind: 'help_article' },
          data: {
            article: isRecord(data.article)
              ? await this.signHelpArticle(data.article)
              : null,
          },
        };
      case 'video':
        return {
          block_id: row.id,
          kind: 'video',
          version: row.version,
          spec: { kind: 'video' },
          data: {
            video: data.video ?? null,
            ...(data.autoplay === true ? { autoplay: true } : {}),
          },
        };
      case 'learning_path':
        return {
          block_id: row.id,
          kind: 'learning_path',
          version: row.version,
          spec: { kind: 'learning_path' },
          data: { series: data.series ?? null },
        };
      case 'write_batch':
        // Pointer only: the card reads the live batch (`GET batches/:id`), so
        // steps, hashes and status never go stale inside the block row.
        return {
          block_id: row.id,
          kind: 'write_batch',
          version: row.version,
          spec: { kind: 'write_batch' },
          data: {
            batch_id: typeof data.batch_id === 'string' ? data.batch_id : '',
            goal: typeof data.goal === 'string' ? data.goal : '',
            part_index: Number(data.part_index) || 1,
            part_total: Number(data.part_total) || 1,
            step_count: Number(data.step_count) || 0,
          },
        };
      case 'payment_check':
        // Solo el número: la tarjeta lee la consulta viva, que solo ve quien preguntó.
        return {
          block_id: row.id,
          kind: 'payment_check',
          version: row.version,
          spec: { kind: 'payment_check' },
          data: { check_id: Number(data.check_id) || 0 },
        };
      // A pointer too: the state, the counts and the cost are read live from
      // `GET store/imports/:public_id`, never stored here.
      case 'import_handoff': {
        const text = (value: unknown) =>
          typeof value === 'string' && value ? value : null;
        return {
          block_id: row.id,
          kind: 'import_handoff',
          version: row.version,
          spec: { kind: 'import_handoff' },
          data: {
            public_id: text(data.public_id),
            context: text(data.context),
            reason: text(data.reason),
            message: text(data.message),
            url: text(data.url),
            from_attachment: data.from_attachment === true,
          },
        };
      }
      case 'markdown':
      default:
        return {
          block_id: row.id,
          kind: 'markdown',
          version: row.version,
          spec: {
            kind: 'markdown',
            ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
          },
          data: {
            content:
              typeof data.content === 'string'
                ? data.content
                : typeof data.text === 'string'
                  ? data.text
                  : '',
          },
        };
    }
  }

  /**
   * Paged read of rows or a bounded fragment of saved markdown. The model never receives
   * the whole dataset blindly — it pages through it, exactly as a person
   * would scroll the rendered table.
   */
  async readPaged(
    id: string,
    page = 1,
    pageSize = DEFAULT_PAGE_SIZE,
    textOptions: {
      offset?: number;
      limit?: number;
      cursor?: string;
      columns?: string[];
      aggregate?: ArtifactAggregate;
    } = {},
  ): Promise<{
    block_id: string;
    kind: VexBlockKind;
    version: number;
    page: number;
    page_size: number;
    total_rows: number;
    rows: Array<Record<string, any>>;
    selection: Array<Record<string, any>>;
    text?: string;
    text_offset?: number;
    total_chars?: number;
    has_more?: boolean;
    next_offset?: number | null;
    cursor?: string | null;
    total?: number;
    complete?: boolean;
    artifact?: true;
    bounded?: true;
    reusable_for_write?: false;
    units?: { pagination: 'records' | 'utf16_code_units'; value?: string };
    format?: 'rows' | 'text' | 'aggregate';
    encoding?: 'json' | 'text';
    aggregate?: ArtifactAggregate;
    aggregate_data?: unknown;
    selection_omitted?: number;
  }> {
    const row = await this.getById(id);
    const rows = this.rowsOf(row);
    const size = Math.min(
      Math.max(pageSize || DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE,
    );
    const current = Math.max(page || 1, 1);
    const start = (current - 1) * size;
    const last = isRecord(row.spec) ? row.spec.last_interaction : undefined;
    const payload =
      isRecord(last) && isRecord(last.payload) ? last.payload : undefined;
    const selection =
      payload && Array.isArray(payload.selection)
        ? payload.selection.filter(isRecord)
        : [];
    const result = {
      block_id: row.id,
      kind: row.kind,
      version: row.version,
      page: current,
      page_size: size,
      total_rows: rows.length,
      rows: rows.slice(start, start + size),
      selection,
    };
    {
      // Selections are context, not an excuse to exceed the reader's budget.
      const selected = selection.slice(0, MAX_SELECTION_ROWS_IN_CONTEXT);
      while (JSON.stringify(selected).length > 512 && selected.length)
        selected.pop();
      const metadata = {
        block_id: row.id,
        kind: row.kind,
        version: row.version,
        page: current,
        page_size: size,
        total_rows: rows.length,
        selection: selected,
        selection_omitted: selection.length - selected.length,
      };
      const text = row.kind === 'markdown';
      const full = text
        ? typeof row.data?.text === 'string'
          ? row.data.text
          : ''
        : rows;
      const project = (saved: ReturnType<typeof readArtifactPage>) => ({
        ...metadata,
        ...saved,
        rows:
          saved.format === 'rows' && Array.isArray(saved.data)
            ? saved.data
            : [],
        // Never duplicate the row payload under data AND rows.
        data: undefined,
        ...(saved.format === 'text' ? { text_offset: saved.offset } : {}),
        ...(saved.format === 'aggregate' ? { aggregate_data: saved.data } : {}),
      });
      return project(
        readArtifactPage(full, {
          cursor: textOptions.cursor,
          offset: text ? textOptions.offset : start,
          ...(textOptions.offset === undefined
            ? {}
            : { text_offset: textOptions.offset }),
          limit: size,
          text_limit: textOptions.limit,
          columns: textOptions.columns,
          aggregate: textOptions.aggregate,
          source_units: { ...row.spec, ...row.data },
          envelope: (saved) => ({
            tool: 'vex_block_read',
            version: '1',
            data: project(saved),
          }),
        }),
      );
    }
  }

  /**
   * Derives a NEW version of a table block (filter/sort/group/aggregate).
   *
   * Versions are rows, not mutations: the original render stays intact for the
   * transcript, and the transform is reviewable as its own block. Only `table`
   * blocks transform — a KPI has no rows to filter and a file has no rows at
   * all.
   */
  async transform(id: string, ops: VexBlockTransform): Promise<VexBlockRow> {
    const storeId = this.storeIdOrThrow();
    const row = await this.findOwnedBlock(id);
    if (row.kind !== 'table') {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `Solo los bloques table se pueden transformar; este es ${row.kind}.`,
      );
    }
    let source = this.rowsOf(row);
    let columns: unknown = row.data?.columns;
    try {
      if (ops.join) {
        // `findOwnedBlock` keeps the store + owner boundary; the conversation
        // check keeps a join from pulling rows out of another thread.
        const other = await this.findOwnedBlock(String(ops.join.block_id));
        if (
          other.kind !== 'table' ||
          other.conversation_id !== row.conversation_id
        ) {
          throw new VendixHttpException(
            ErrorCodes.SYS_VALIDATION_001,
            'join.block_id debe ser otro bloque table de esta misma conversación.',
          );
        }
        source = applyJoin(source, this.rowsOf(other), ops.join);
      }
      if (ops.derive?.length) source = applyDerive(source, ops.derive);
      if (ops.compare) source = applyCompare(source, ops.compare);
    } catch (error) {
      if (
        error instanceof VexBlockDeriveError ||
        error instanceof ExpressionError
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          error.message,
        );
      }
      throw error;
    }
    const rows = this.applyOps(source, ops);
    if (ops.join || ops.derive?.length || ops.compare) {
      // The row shape changed: stale column definitions would hide the new
      // fields, so the columns are rebuilt from the rows actually stored.
      const keys: string[] = [];
      for (const r of rows.slice(0, 50)) {
        for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
      }
      const known = new Map<string, unknown>(
        (Array.isArray(columns) ? columns : [])
          .filter(isRecord)
          .map((c) => [String(c.key), c]),
      );
      columns = keys.map((k) => known.get(k) ?? { key: k, label: k });
    }
    if (rows.length > MAX_BLOCK_ROWS) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `La transformación produce ${rows.length} filas y el máximo por bloque son ${MAX_BLOCK_ROWS}.`,
      );
    }
    return this.blocks.create({
      data: {
        id: randomUUID(),
        store_id: storeId,
        conversation_id: row.conversation_id,
        message_id: row.message_id,
        kind: row.kind,
        spec: { ...row.spec, derived_from: row.id, transform: ops },
        data: {
          ...row.data,
          ...(columns !== undefined ? { columns } : {}),
          rows,
        },
        version: row.version + 1,
      },
    });
  }

  /**
   * Stores what the person did on the block so the next turn receives it as
   * context. Kept inside `spec` (render metadata), never mixed into `data`
   * (the dataset the model transforms).
   */
  async recordInteraction(
    id: string,
    interaction: VexBlockInteraction,
  ): Promise<VexBlockRow> {
    const storeId = this.storeIdOrThrow();
    const row = await this.findOwnedBlock(id);
    const spec = {
      ...row.spec,
      last_interaction: {
        type: interaction.type,
        payload: interaction.payload,
        at: new Date().toISOString(),
      },
    };
    await this.blocks.updateMany({
      where: { id, store_id: storeId },
      data: { spec },
    });
    return { ...row, spec };
  }

  /**
   * The latest thing the person did on each block of the conversation that
   * heard from them, newest first. The chat surface folds this into the next
   * turn's goal so "esas filas" resolves to the actual selection instead of
   * a guess. Selections travel whole (the turn may have to total them) but
   * capped: past 50 rows the model gets the count and reads the block.
   */
  async recentSelections(conversationId: number): Promise<
    Array<{
      block_id: string;
      kind: VexBlockKind;
      title?: string;
      type: string;
      at: string;
      selection: Array<Record<string, any>>;
      truncated: boolean;
    }>
  > {
    const storeId = this.storeIdOrThrow();
    const rows = await this.blocks.findMany({
      where: { store_id: storeId, conversation_id: conversationId },
      orderBy: { created_at: 'desc' },
      take: MAX_BLOCKS_PER_CONVERSATION,
    });
    const out: Array<{
      block_id: string;
      kind: VexBlockKind;
      title?: string;
      type: string;
      at: string;
      selection: Array<Record<string, any>>;
      truncated: boolean;
    }> = [];
    for (const row of rows) {
      const last = isRecord(row.spec)
        ? (row.spec as Record<string, any>).last_interaction
        : undefined;
      if (!isRecord(last) || typeof last.type !== 'string') continue;
      const payload = isRecord(last.payload)
        ? (last.payload as Record<string, any>)
        : {};
      const raw = Array.isArray(payload.selection)
        ? payload.selection.filter(isRecord)
        : [];
      out.push({
        block_id: row.id,
        kind: row.kind,
        ...(typeof (row.spec as Record<string, any>)?.title === 'string'
          ? { title: (row.spec as Record<string, any>).title as string }
          : {}),
        type: last.type,
        at: typeof last.at === 'string' ? last.at : '',
        selection: raw.slice(0, MAX_SELECTION_ROWS_IN_CONTEXT),
        truncated: raw.length > MAX_SELECTION_ROWS_IN_CONTEXT,
      });
    }
    return out;
  }

  async delete(id: string): Promise<void> {
    const storeId = this.storeIdOrThrow();
    const { count } = await this.blocks.deleteMany({
      where: { id, store_id: storeId },
    });
    if (count === 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Bloque no encontrado.',
      );
    }
  }

  /**
   * Links turn blocks to the assistant message that closed the turn.
   *
   * Blocks are born with `message_id` NULL — the assistant row only exists
   * when the stream closes, after the turn ran — and the chat surface calls
   * this right after persisting it. Scoped by store AND restricted to
   * still-unlinked rows, so a retried turn can never steal another message's
   * blocks. Returns how many rows were linked.
   */
  async attachToMessage(
    blockIds: string[],
    messageId: number,
  ): Promise<number> {
    if (blockIds.length === 0) return 0;
    const storeId = this.storeIdOrThrow();
    const { count } = await this.blocks.updateMany({
      where: { id: { in: blockIds }, store_id: storeId, message_id: null },
      data: { message_id: messageId },
    });
    return count;
  }

  // ── validation ────────────────────────────────────────────────────────

  private validate(
    kind: VexBlockKind,
    spec: Record<string, any>,
    data: Record<string, any>,
  ): string[] {
    if (!isRecord(data)) return ['data debe ser un objeto.'];
    switch (kind) {
      case 'table': {
        const errors: string[] = [];
        if (!Array.isArray(data.columns) || data.columns.length === 0) {
          errors.push('data.columns debe ser una lista no vacía.');
        }
        if (!Array.isArray(data.rows)) {
          errors.push('data.rows debe ser una lista.');
        } else if (data.rows.length > MAX_BLOCK_ROWS) {
          errors.push(
            `data.rows trae ${data.rows.length} filas y el máximo por bloque son ${MAX_BLOCK_ROWS}.`,
          );
        }
        return errors;
      }
      case 'chart': {
        const errors: string[] = [];
        if (
          typeof spec.chart_type !== 'string' ||
          !VEX_CHART_TYPES.includes(spec.chart_type)
        ) {
          errors.push(
            `spec.chart_type es obligatorio y debe ser uno de: ${VEX_CHART_TYPES.join(', ')}.`,
          );
        }
        if (!Array.isArray(data.series) || data.series.length === 0) {
          errors.push('data.series debe ser una lista no vacía.');
          return errors;
        }
        if (spec.chart_type === 'combo') {
          const bad = data.series.some(
            (s: unknown) =>
              isRecord(s) &&
              s.type !== undefined &&
              s.type !== 'bar' &&
              s.type !== 'line',
          );
          if (bad) {
            errors.push("series[].type debe ser 'bar' o 'line'.");
          }
        }
        if (spec.chart_type === 'heatmap') {
          const labels = Array.isArray(data.labels) ? data.labels : [];
          const bad = data.series.some(
            (s: unknown) =>
              !isRecord(s) ||
              !Array.isArray(s.data) ||
              s.data.length !== labels.length,
          );
          if (labels.length === 0 || bad) {
            errors.push(
              'En heatmap, labels no puede ir vacío y cada series[].data debe tener un valor por label.',
            );
          }
        }
        return errors;
      }
      case 'timeline': {
        const errors: string[] = [];
        const events = data.events;
        if (
          !Array.isArray(events) ||
          events.length === 0 ||
          events.length > MAX_COLLECTION_ITEMS
        ) {
          return [
            `data.events debe ser una lista de 1 a ${MAX_COLLECTION_ITEMS} eventos.`,
          ];
        }
        events.forEach((e: unknown, i: number) => {
          if (!isRecord(e)) {
            errors.push(`events[${i}] debe ser un objeto.`);
            return;
          }
          if (typeof e.title !== 'string' || !e.title.trim()) {
            errors.push(`events[${i}].title es obligatorio.`);
          }
          if (
            e.timestamp !== undefined &&
            (typeof e.timestamp !== 'string' ||
              Number.isNaN(Date.parse(e.timestamp)))
          ) {
            errors.push(`events[${i}].timestamp debe ser una fecha ISO 8601.`);
          }
          if (e.status !== undefined && !BLOCK_TONES.includes(e.status)) {
            errors.push(
              `events[${i}].status debe ser uno de: ${BLOCK_TONES.join(', ')}.`,
            );
          }
        });
        return errors;
      }
      case 'list': {
        const errors: string[] = [];
        if (
          spec.layout !== undefined &&
          spec.layout !== 'cards' &&
          spec.layout !== 'rows'
        ) {
          errors.push("spec.layout debe ser 'cards' o 'rows'.");
        }
        const items = data.items;
        if (
          !Array.isArray(items) ||
          items.length === 0 ||
          items.length > MAX_COLLECTION_ITEMS
        ) {
          errors.push(
            `data.items debe ser una lista de 1 a ${MAX_COLLECTION_ITEMS} ítems.`,
          );
          return errors;
        }
        items.forEach((it: unknown, i: number) => {
          if (!isRecord(it)) {
            errors.push(`items[${i}] debe ser un objeto.`);
            return;
          }
          if (typeof it.title !== 'string' || !it.title.trim()) {
            errors.push(`items[${i}].title es obligatorio.`);
          }
          if (it.badge !== undefined) {
            if (
              !isRecord(it.badge) ||
              typeof it.badge.label !== 'string' ||
              !it.badge.label ||
              (it.badge.tone !== undefined &&
                !BLOCK_TONES.includes(it.badge.tone))
            ) {
              errors.push(
                `items[${i}].badge debe traer label y, si hay tone, uno de: ${BLOCK_TONES.join(', ')}.`,
              );
            }
          }
          if (it.fields !== undefined) {
            if (
              !Array.isArray(it.fields) ||
              it.fields.length > MAX_LIST_FIELDS ||
              it.fields.some(
                (f: unknown) =>
                  !isRecord(f) ||
                  typeof f.label !== 'string' ||
                  (typeof f.value !== 'string' && typeof f.value !== 'number'),
              )
            ) {
              errors.push(
                `items[${i}].fields admite hasta ${MAX_LIST_FIELDS} {label, value} con value texto o número.`,
              );
            }
          }
        });
        return errors;
      }
      case 'kpi': {
        const errors: string[] = [];
        if (typeof data.label !== 'string' || !data.label) {
          errors.push('data.label es obligatorio.');
        }
        if (typeof data.value !== 'number' && typeof data.value !== 'string') {
          errors.push('data.value debe ser número o texto.');
        }
        return errors;
      }
      case 'image':
      case 'file': {
        const errors: string[] = [];
        if (
          typeof data.s3_key !== 'string' ||
          !isS3Key(data.s3_key) ||
          !isSafeS3Key(data.s3_key)
        ) {
          errors.push(
            'data.s3_key debe ser una clave S3 válida (nunca una URL firmada).',
          );
        }
        if (
          kind === 'file' &&
          (typeof data.filename !== 'string' || !data.filename)
        ) {
          errors.push('data.filename es obligatorio.');
        }
        return errors;
      }
      case 'markdown': {
        if (typeof data.text !== 'string' || !data.text.trim()) {
          return ['data.text es obligatorio.'];
        }
        return [];
      }
      case 'help_article':
        return this.validateHelpArticleData(data);
      case 'video':
        return this.validateVideoData(data);
      case 'learning_path':
        return this.validateLearningPathData(data);
      case 'payment_check':
        return Number.isInteger(data.check_id) && data.check_id > 0 && Object.keys(data).length === 1
          ? []
          : ['data.check_id debe ser un entero positivo, y nada más.'];
      case 'write_batch': {
        const errors: string[] = [];
        if (typeof data.batch_id !== 'string' || !data.batch_id) {
          errors.push('data.batch_id es obligatorio.');
        }
        if (typeof data.goal !== 'string') {
          errors.push('data.goal debe ser texto.');
        }
        for (const key of ['part_index', 'part_total', 'step_count']) {
          if (!Number.isInteger(data[key]) || data[key] < 1) {
            errors.push(`data.${key} debe ser un entero positivo.`);
          }
        }
        return errors;
      }
      case 'import_handoff':
        return this.validateImportHandoffData(data);
    }
  }

  /** Exactly an import or a new one, and only a link built by `buildImportHandoffUrl`. */
  private validateImportHandoffData(data: Record<string, any>): string[] {
    const errors = this.unknownKeys(
      data,
      ['public_id', 'context', 'reason', 'message', 'url', 'from_attachment'],
      'data',
    );
    errors.push(
      ...this.optionalText(data.public_id, 'data.public_id', 64),
      ...this.optionalText(data.context, 'data.context', 64),
      ...this.optionalText(data.reason, 'data.reason', 40),
      ...this.optionalText(data.message, 'data.message'),
    );
    if (!isImportHandoffUrl(data.url)) {
      errors.push('data.url debe ser el enlace del Importador.');
    }
    return errors;
  }

  // ── learning blocks (T29): strict payloads, unknown fields rejected ───

  private unknownKeys(
    value: Record<string, any>,
    allowed: readonly string[],
    path: string,
  ): string[] {
    return Object.keys(value)
      .filter((key) => !allowed.includes(key))
      .map((key) => `${path}.${key} no es un campo permitido.`);
  }

  private isHttpUrl(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > MAX_LEARNING_URL_CHARS) {
      return false;
    }
    try {
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }

  private optionalText(
    value: unknown,
    path: string,
    max = MAX_LEARNING_TEXT_CHARS,
  ): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value !== 'string' || value.length > max) {
      return [`${path} debe ser texto de máximo ${max} caracteres.`];
    }
    return [];
  }

  private requiredText(
    value: unknown,
    path: string,
    max = MAX_LEARNING_TEXT_CHARS,
  ): string[] {
    if (typeof value !== 'string' || !value.trim() || value.length > max) {
      return [`${path} es obligatorio (texto de máximo ${max} caracteres).`];
    }
    return [];
  }

  private positiveInt(value: unknown, path: string): string[] {
    return Number.isSafeInteger(value) && (value as number) > 0
      ? []
      : [`${path} debe ser un entero positivo.`];
  }

  private validateVideoRef(value: unknown, path: string): string[] {
    if (!isRecord(value)) return [`${path} debe ser un objeto.`];
    const errors = this.unknownKeys(
      value,
      [
        'id',
        'title',
        'slug',
        'summary',
        'video_url',
        'video_source',
        'external_id',
        'duration_seconds',
        'thumbnail_url',
      ],
      path,
    );
    errors.push(...this.positiveInt(value.id, `${path}.id`));
    errors.push(...this.requiredText(value.title, `${path}.title`, 255));
    errors.push(...this.requiredText(value.slug, `${path}.slug`, 280));
    errors.push(...this.optionalText(value.summary, `${path}.summary`));
    if (!this.isHttpUrl(value.video_url)) {
      errors.push(`${path}.video_url debe ser una URL http(s).`);
    }
    if (
      typeof value.video_source !== 'string' ||
      !(VEX_VIDEO_SOURCES as readonly string[]).includes(value.video_source)
    ) {
      errors.push(
        `${path}.video_source debe ser uno de: ${VEX_VIDEO_SOURCES.join(', ')}.`,
      );
    }
    errors.push(
      ...this.optionalText(value.external_id, `${path}.external_id`, 255),
    );
    if (
      value.duration_seconds !== undefined &&
      value.duration_seconds !== null &&
      !(
        Number.isSafeInteger(value.duration_seconds) &&
        value.duration_seconds >= 0
      )
    ) {
      errors.push(`${path}.duration_seconds debe ser un entero >= 0.`);
    }
    if (
      value.thumbnail_url !== undefined &&
      value.thumbnail_url !== null &&
      !this.isHttpUrl(value.thumbnail_url)
    ) {
      errors.push(`${path}.thumbnail_url debe ser una URL http(s).`);
    }
    return errors;
  }

  private validateHelpArticleData(data: Record<string, any>): string[] {
    const errors = this.unknownKeys(data, ['article'], 'data');
    const article = data.article;
    if (!isRecord(article))
      return [...errors, 'data.article debe ser un objeto.'];
    errors.push(
      ...this.unknownKeys(
        article,
        [
          'id',
          'title',
          'slug',
          'summary',
          'content',
          'type',
          'module',
          'cover_image_url',
          'video',
        ],
        'data.article',
      ),
    );
    errors.push(...this.positiveInt(article.id, 'data.article.id'));
    errors.push(...this.requiredText(article.title, 'data.article.title', 255));
    errors.push(...this.requiredText(article.slug, 'data.article.slug', 280));
    errors.push(...this.optionalText(article.summary, 'data.article.summary'));
    if (
      typeof article.content !== 'string' ||
      !article.content.trim() ||
      article.content.length > MAX_ARTICLE_CONTENT_CHARS
    ) {
      errors.push(
        `data.article.content es obligatorio (markdown de máximo ${MAX_ARTICLE_CONTENT_CHARS} caracteres).`,
      );
    }
    errors.push(...this.optionalText(article.type, 'data.article.type', 50));
    errors.push(
      ...this.optionalText(article.module, 'data.article.module', 50),
    );
    if (
      article.cover_image_url !== undefined &&
      article.cover_image_url !== null &&
      !this.isHttpUrl(article.cover_image_url) &&
      !this.isSafeCoverKey(article.cover_image_url)
    ) {
      errors.push('data.article.cover_image_url debe ser una URL http(s).');
    }
    if (article.video !== undefined && article.video !== null) {
      errors.push(
        ...this.validateVideoRef(article.video, 'data.article.video'),
      );
    }
    return errors;
  }

  private validateVideoData(data: Record<string, any>): string[] {
    const errors = this.unknownKeys(data, ['video', 'autoplay'], 'data');
    errors.push(...this.validateVideoRef(data.video, 'data.video'));
    if (data.autoplay !== undefined && typeof data.autoplay !== 'boolean') {
      errors.push('data.autoplay debe ser booleano.');
    }
    return errors;
  }

  private validateLearningPathData(data: Record<string, any>): string[] {
    const errors = this.unknownKeys(data, ['series'], 'data');
    const series = data.series;
    if (!isRecord(series))
      return [...errors, 'data.series debe ser un objeto.'];
    errors.push(
      ...this.unknownKeys(
        series,
        ['id', 'title', 'summary', 'items'],
        'data.series',
      ),
    );
    errors.push(...this.positiveInt(series.id, 'data.series.id'));
    errors.push(...this.requiredText(series.title, 'data.series.title', 255));
    errors.push(...this.optionalText(series.summary, 'data.series.summary'));
    if (
      !Array.isArray(series.items) ||
      series.items.length === 0 ||
      series.items.length > MAX_LEARNING_PATH_ITEMS
    ) {
      errors.push(
        `data.series.items debe tener entre 1 y ${MAX_LEARNING_PATH_ITEMS} elementos.`,
      );
      return errors;
    }
    series.items.forEach((item: unknown, index: number) => {
      const path = `data.series.items[${index}]`;
      if (!isRecord(item)) {
        errors.push(`${path} debe ser un objeto.`);
        return;
      }
      errors.push(
        ...this.unknownKeys(
          item,
          ['position', 'video', 'article', 'progress'],
          path,
        ),
      );
      errors.push(...this.positiveInt(item.position, `${path}.position`));
      errors.push(...this.validateVideoRef(item.video, `${path}.video`));
      if (item.article !== undefined && item.article !== null) {
        if (!isRecord(item.article)) {
          errors.push(`${path}.article debe ser un objeto.`);
        } else {
          errors.push(
            ...this.unknownKeys(
              item.article,
              ['id', 'title', 'slug'],
              `${path}.article`,
            ),
          );
          errors.push(
            ...this.positiveInt(item.article.id, `${path}.article.id`),
          );
          errors.push(
            ...this.requiredText(
              item.article.title,
              `${path}.article.title`,
              255,
            ),
          );
          errors.push(
            ...this.requiredText(
              item.article.slug,
              `${path}.article.slug`,
              280,
            ),
          );
        }
      }
      if (item.progress !== undefined && item.progress !== null) {
        if (!isRecord(item.progress)) {
          errors.push(`${path}.progress debe ser un objeto.`);
        } else {
          errors.push(
            ...this.unknownKeys(
              item.progress,
              ['seconds_watched', 'completed'],
              `${path}.progress`,
            ),
          );
          if (
            !Number.isSafeInteger(item.progress.seconds_watched) ||
            item.progress.seconds_watched < 0
          ) {
            errors.push(
              `${path}.progress.seconds_watched debe ser un entero >= 0.`,
            );
          }
          if (typeof item.progress.completed !== 'boolean') {
            errors.push(`${path}.progress.completed debe ser booleano.`);
          }
        }
      }
    });
    return errors;
  }

  // ── reads ─────────────────────────────────────────────────────────────

  private isSafeCoverKey(value: unknown): value is string {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.length > MAX_LEARNING_URL_CHARS
    ) {
      return false;
    }
    if (
      /\s/.test(value) ||
      value.startsWith('/') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
    ) {
      return false;
    }
    return isS3Key(value) && isSafeS3Key(value);
  }

  /**
   * Strips any own-bucket S3 URLs inside a help article's markdown images (and
   * cover image) down to their S3 keys before persisting in `ai_ui_blocks`.
   * Signed URLs are never persisted — fresh read URLs are minted in `toUiBlock`.
   */
  private sanitizeHelpArticleForStorage(
    data: Record<string, any>,
  ): Record<string, any> {
    if (!isRecord(data) || !isRecord(data.article)) return data;
    const article = data.article;
    const nextArticle: Record<string, any> = { ...article };
    if (typeof article.content === 'string') {
      nextArticle.content = this.s3.sanitizeMarkdownContent(article.content);
    }
    if (typeof article.cover_image_url === 'string') {
      const normalized = this.s3.sanitizeForStorage(article.cover_image_url);
      if (normalized) nextArticle.cover_image_url = normalized;
    }
    return { ...data, article: nextArticle };
  }

  /**
   * Mints fresh presigned URLs for S3 image keys (or own-bucket S3 URLs) inside
   * a `help_article` block without mutating the stored row. External valid URLs
   * are preserved untouched.
   */
  private async signHelpArticle(
    article: Record<string, any>,
  ): Promise<Record<string, any>> {
    const next: Record<string, any> = { ...article };
    if (typeof article.content === 'string' && article.content) {
      next.content = await this.s3.signMarkdownContent(
        article.content,
        BLOCK_LINK_TTL_SECONDS,
      );
    }
    if (typeof article.cover_image_url === 'string' && article.cover_image_url) {
      try {
        const signed = await this.s3.signUrl(
          article.cover_image_url,
          false,
          BLOCK_LINK_TTL_SECONDS,
        );
        if (signed) next.cover_image_url = signed;
      } catch {
        // Leave original value if signing fails (e.g. unsafe key in legacy row)
      }
    }
    return next;
  }

  private async withSignedUrl(
    row: VexBlockRow,
  ): Promise<VexBlockRow & { signed_url?: string }> {
    if (
      (row.kind === 'image' || row.kind === 'file') &&
      typeof row.data?.s3_key === 'string'
    ) {
      const signed_url = await this.s3.getPresignedUrl(
        row.data.s3_key,
        BLOCK_LINK_TTL_SECONDS,
      );
      return { ...row, signed_url };
    }
    return { ...row };
  }

  private rowsOf(row: VexBlockRow): Array<Record<string, any>> {
    const data = row.data as Record<string, any>;
    const rows =
      row.kind === 'timeline'
        ? data?.events
        : row.kind === 'list'
          ? data?.items
          : data?.rows;
    return Array.isArray(rows) ? rows : [];
  }

  // ── transform ops ─────────────────────────────────────────────────────

  /** filter → sort → aggregate, numeric-aware (see vex-block-derive.ts). */
  private applyOps(
    rows: Array<Record<string, any>>,
    ops: VexBlockTransform,
  ): Array<Record<string, any>> {
    try {
      let out = applyFilters(rows, ops.filter ?? []);
      out = applySort(out, ops.sort ?? []);
      if (ops.aggregate) out = applyAggregate(out, ops.group_by, ops.aggregate);
      return out;
    } catch (error) {
      if (error instanceof VexBlockDeriveError) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          error.message,
        );
      }
      throw error;
    }
  }
}
