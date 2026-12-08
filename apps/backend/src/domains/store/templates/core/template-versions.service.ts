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
 * for the three channels. The channel services call `record` after every
 * save; the facade reads, restores and goes back to the factory version.
 *
 * Writing a version never makes a save fail: the save already happened and
 * the store must keep printing and sending as always (regla de oro). A
 * failure is logged and the next save writes the next number.
 */
@Injectable()
export class TemplateVersionsService {
  private readonly logger = new Logger(TemplateVersionsService.name);

  constructor(private readonly prisma: StorePrismaService) {}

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

  async list(channel: TemplateChannelKey, ref: string): Promise<TemplateVersionSummary[]> {
    const rows = await this.prisma.template_versions.findMany({
      where: { channel, template_ref: ref },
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
    return rows.map((row) => this.present(row));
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
