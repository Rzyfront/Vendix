import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  TemplateChannelKey,
  TemplateVersionSource,
} from './templates.types';

export interface RecordTemplateVersionInput {
  channel: TemplateChannelKey;
  ref: string;
  /**
   * Content before the change. The first time a template gets a version, it
   * is stored first as `original` (D9). `undefined` = the template is new.
   */
  before?: unknown;
  /** Content after the change. */
  after: unknown;
  source?: TemplateVersionSource;
  label?: string | null;
}

export interface TemplateVersionSummary {
  id: number;
  version: number;
  source: TemplateVersionSource;
  label: string | null;
  created_at: Date;
  author: { id: number; name: string } | null;
}

export interface TemplateVersionDetail extends TemplateVersionSummary {
  snapshot: unknown;
}

const AUTHOR_SELECT = { select: { id: true, first_name: true, last_name: true } } as const;

const MAX_INSERT_ATTEMPTS = 3;

/** Versions kept per template besides its first one (D110). */
export const TEMPLATE_VERSIONS_KEPT = 50;

/**
 * Storage one template's history may take. An email version holds its HTML,
 * its plain text and its MJML (up to ~1.5 MB): fifty of them would be ~75 MB
 * per template. The newest versions are kept while their stored sizes add up
 * within this budget, never fewer than `TEMPLATE_VERSIONS_MIN_KEPT` nor more
 * than `TEMPLATE_VERSIONS_KEPT`. Small templates (every print format) keep 50.
 */
export const TEMPLATE_VERSIONS_BYTES_BUDGET = 16_000_000;
export const TEMPLATE_VERSIONS_MIN_KEPT = 10;

/**
 * How many of the newest versions stay, given their sizes newest first:
 * at least the minimum, then while the running total fits the budget.
 */
export function templateVersionsKept(sizesNewestFirst: number[]): number {
  let total = 0;
  let kept = 0;
  for (const size of sizesNewestFirst) {
    if (kept >= TEMPLATE_VERSIONS_KEPT) break;
    if (kept >= TEMPLATE_VERSIONS_MIN_KEPT && total + size > TEMPLATE_VERSIONS_BYTES_BUDGET) break;
    total += size;
    kept++;
  }
  return kept;
}

/** Refs `forget` accepts: a template id, or `lib:<id>` (print library). Formats are never forgotten. */
const FORGETTABLE_REF = /^(?:lib:)?[1-9]\d{0,9}$/;

/** Page size of `list`: the whole retained history fits in one page. */
export const TEMPLATE_VERSIONS_PAGE_DEFAULT = 100;

export interface TemplateVersionsPage {
  items: TemplateVersionSummary[];
  total: number;
  page: number;
  limit: number;
}

/** Stable JSON: two snapshots with the same content compare equal. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        const item = (value as Record<string, unknown>)[key];
        if (item !== undefined) acc[key] = canonical(item);
        return acc;
      }, {});
  }
  return value;
}

export function sameTemplateSnapshot(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}

/**
 * QUI-1199 (D9) · Version history of the templates of the store, one table
 * for the three channels. The channel services call `record` right after
 * every save; the facade reads, restores and goes back to the factory version.
 *
 * The `original` is captured BEFORE the first update of a template
 * (`captureOriginal`): if it cannot be stored the save does not happen,
 * so the content that was there is never lost. The version of the new content
 * (`record`) is written right after the save, outside its transaction, and
 * never makes it fail: the save already happened and the store must keep
 * printing and sending as always (regla de oro). A failure is logged and the
 * save is kept; the next save writes the next number. After each insert it
 * prunes: the last 50 versions plus the first one (the `original`) stay (D110);
 * a heavy template keeps fewer, down to 10, by size.
 *
 * Rows are scoped to the store of the request (`store_id`): the history of a
 * template shared by several stores (an organization print template, `lib:<id>`)
 * is kept separately by each store that saves it.
 */
@Injectable()
export class TemplateVersionsService {
  private readonly logger = new Logger(TemplateVersionsService.name);

  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Stores what the template holds NOW as its `original` when it has no
   * history yet. Call it before the first update; errors propagate on
   * purpose (a failed capture must stop the edit that would overwrite it).
   * `label`: «Original» for content that existed before the history, «Creada»
   * when it is the content a template was just created with (the same
   * first-version names in every channel).
   */
  async captureOriginal(
    channel: TemplateChannelKey,
    ref: string,
    before: unknown,
    label: 'Original' | 'Creada' = 'Original',
  ): Promise<void> {
    if (before === undefined || before === null) return;
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) return;
    try {
      const exists = await this.prisma.template_versions.findFirst({
        where: { channel, template_ref: ref },
        select: { id: true },
      });
      if (exists) return;
      await this.prisma.template_versions.create({
        data: {
          store_id: storeId,
          channel,
          template_ref: ref,
          version: 1,
          snapshot: before as Prisma.InputJsonValue,
          source: 'original',
          label,
          created_by: RequestContextService.getContext()?.user_id ?? null,
        },
      });
    } catch (error) {
      // A save at the same time captured it first: it is there, which is all we need.
      if ((error as { code?: string })?.code === 'P2002') return;
      // The edit stops on purpose, with a registered code instead of a
      // generic 500 so the editor can say why nothing was applied.
      this.logger.error(
        `No se pudo guardar la versión original de ${channel}:${ref}: ${(error as Error)?.message ?? error}`,
      );
      throw new VendixHttpException(ErrorCodes.TEMPLATE_VERSION_CAPTURE_001);
    }
  }

  /**
   * Writes the version of a save that already happened. Never throws: a
   * database failure is logged and swallowed so it cannot undo the save.
   * Identical content to `before` is not a new version.
   */
  async record(input: RecordTemplateVersionInput): Promise<void> {
    if (input.before !== undefined && sameTemplateSnapshot(input.before, input.after)) {
      return;
    }
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) return;

    for (let attempt = 1; attempt <= MAX_INSERT_ATTEMPTS; attempt++) {
      try {
        await this.insert(storeId, context?.user_id ?? null, input);
        await this.prune(storeId, input.channel, input.ref);
        return;
      } catch (error) {
        // Two saves at the same time took the same number: read it again.
        const retry =
          (error as { code?: string })?.code === 'P2002' && attempt < MAX_INSERT_ATTEMPTS;
        if (retry) continue;
        this.logger.warn(
          `Template version not recorded (${input.channel} ${input.ref}): ${(error as Error)?.message}`,
        );
        return;
      }
    }
  }

  /** One page of the history, newest first (default: the whole retained history). */
  async list(
    channel: TemplateChannelKey,
    ref: string,
    paging: { page?: number; limit?: number } = {},
  ): Promise<TemplateVersionsPage> {
    const page = Math.max(1, Math.trunc(paging.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(paging.limit ?? TEMPLATE_VERSIONS_PAGE_DEFAULT)));
    const where = { channel, template_ref: ref };
    const [total, rows] = await Promise.all([
      this.prisma.template_versions.count({ where }),
      this.listRows(where, (page - 1) * limit, limit),
    ]);
    return { items: rows.map((row) => this.present(row)), total, page, limit };
  }

  private listRows(where: { channel: TemplateChannelKey; template_ref: string }, skip: number, take: number) {
    return this.prisma.template_versions.findMany({
      where,
      skip,
      take,
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        source: true,
        label: true,
        created_at: true,
        author: AUTHOR_SELECT,
      },
    });
  }

  async get(channel: TemplateChannelKey, ref: string, id: number): Promise<TemplateVersionDetail> {
    const row = await this.prisma.template_versions.findFirst({
      where: { id, channel, template_ref: ref },
      include: { author: AUTHOR_SELECT },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.TEMPLATE_VERSION_NOT_FOUND_001);
    return { ...this.present(row), snapshot: row.snapshot };
  }

  /** First version of the template (its `original`), or null. */
  async first(channel: TemplateChannelKey, ref: string): Promise<TemplateVersionDetail | null> {
    const row = await this.prisma.template_versions.findFirst({
      where: { channel, template_ref: ref },
      orderBy: { version: 'asc' },
      include: { author: AUTHOR_SELECT },
    });
    return row ? { ...this.present(row), snapshot: row.snapshot } : null;
  }

  /**
   * QUI-1199 · The template was deleted: its history goes with it, in
   * every store that kept one (`template_ref` has no FK, so nothing else would
   * remove it). Unscoped on purpose: the ref names one template id, and a
   * deleted template has no history left to show anywhere. Call it AFTER the
   * delete succeeded; a failure only leaves rows nobody can reach (logged).
   */
  async forget(channel: TemplateChannelKey, ref: string): Promise<void> {
    // Unscoped delete: only a ref a template can have, never a pattern or ''.
    if (!FORGETTABLE_REF.test(ref)) {
      this.logger.warn(`Template versions not removed: invalid ref (${channel} ${ref})`);
      return;
    }
    try {
      await this.prisma.withoutScope().template_versions.deleteMany({ where: { channel, template_ref: ref } });
    } catch (error) {
      this.logger.warn(`Template versions not removed (${channel} ${ref}): ${(error as Error)?.message}`);
    }
  }

  /**
   * D110: delete the versions beyond the ones `templateVersionsKept` keeps
   * (by their real stored sizes), never the first one (the `original`, or the
   * creation when it never had one: it is what «Volver a la primera versión»
   * goes back to). Runs after every insert; a failure is logged and only
   * leaves old rows.
   */
  private async prune(storeId: number, channel: TemplateChannelKey, ref: string): Promise<void> {
    try {
      const where = { channel, template_ref: ref };
      // Sizes only (no snapshot travels), newest first; one past the cap is
      // enough to find the boundary. Raw SQL is not scoped: name the store.
      const newest = await this.prisma.$queryRaw<{ version: number; size: number }[]>(
        Prisma.sql`SELECT version, pg_column_size(snapshot)::int AS size FROM template_versions
          WHERE store_id = ${storeId} AND channel = ${channel} AND template_ref = ${ref}
          ORDER BY version DESC LIMIT ${TEMPLATE_VERSIONS_KEPT + 1}`,
      );
      const kept = templateVersionsKept(newest.map((row) => Number(row.size)));
      const boundary = newest[kept];
      if (!boundary) return;
      const first = await this.prisma.template_versions.findFirst({
        where,
        orderBy: { version: 'asc' },
        select: { id: true },
      });
      await this.prisma.template_versions.deleteMany({
        where: { ...where, version: { lte: boundary.version }, ...(first && { id: { not: first.id } }) },
      });
    } catch (error) {
      this.logger.warn(`Template versions not pruned (${channel} ${ref}): ${(error as Error)?.message}`);
    }
  }

  private async insert(
    storeId: number,
    userId: number | null,
    input: RecordTemplateVersionInput,
  ): Promise<void> {
    const last = await this.prisma.template_versions.findFirst({
      where: { channel: input.channel, template_ref: input.ref },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    let next = (last?.version ?? 0) + 1;
    const create = (snapshot: unknown, source: TemplateVersionSource, label: string | null) =>
      this.prisma.template_versions.create({
        data: {
          store_id: storeId,
          channel: input.channel,
          template_ref: input.ref,
          version: next++,
          snapshot: (snapshot ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          source,
          label,
          created_by: userId,
        },
      });

    if (!last && input.before !== undefined && input.before !== null) {
      await create(input.before, 'original', 'Original');
    }
    await create(input.after, input.source ?? 'manual', input.label?.slice(0, 120) ?? null);
  }

  private present(row: {
    id: number;
    version: number;
    source: string;
    label: string | null;
    created_at: Date;
    author: { id: number; first_name: string | null; last_name: string | null } | null;
  }): TemplateVersionSummary {
    const name = row.author
      ? [row.author.first_name, row.author.last_name].filter(Boolean).join(' ').trim()
      : '';
    return {
      id: row.id,
      version: row.version,
      source: row.source as TemplateVersionSource,
      label: row.label,
      created_at: row.created_at,
      author: row.author ? { id: row.author.id, name: name || 'Usuario' } : null,
    };
  }
}
