import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { importScopedQueryRaw, importScopedSql, tenantSql, tenantWhere } from '../../common/import-tenant-sql';
import { isImportNumberToken } from '../import-archive-index';
import { type AttachmentNumber, attachmentNumberKey } from './import-attachment-names';

/** The set the attachments are of. */
export interface AttachmentsOwner {
  archive_id: number;
  store_id: number;
  organization_id: number;
}

export interface AttachmentRow {
  id: number;
  file_name: string;
  document_number: string | null;
  mime: string;
  size_bytes: number;
  s3_key: string;
  created_at: Date;
}

export interface NewAttachment {
  file_name: string;
  document_number: string | null;
  mime: string;
  size_bytes: number;
  sha256: string;
  s3_key: string;
  created_by: number | null;
}

/** Only what is whole and nobody asked to delete is ever shown. */
const SHOWN = { stored_at: { not: null }, deleted_at: null } as const;
const ROW = { id: true, file_name: true, document_number: true, mime: true, size_bytes: true, s3_key: true, created_at: true } as const;

/** Rows of `import_archive_attachments` (u6-14): the store goes in every query. */
@Injectable()
export class ImportArchiveAttachmentsRepository {
  constructor(private readonly prisma: StorePrismaService) {}

  private get db() {
    return this.prisma.withoutScope();
  }

  private where<W extends object>(owner: AttachmentsOwner, where: W) {
    return tenantWhere({ store_id: owner.store_id }, { ...where, archive_id: owner.archive_id });
  }

  /**
   * The numbers of the set that are one of `keys`, or one of `figures` after
   * their prefix, and of how many people each
   * one is. With the prefix in another column, «FV-120» is the 120 of «FV» and
   * not the one of «POS»: all the rows of each number come, whatever they have
   * there. The index has no document of whoever came in «CardCode»: there,
   * each name that no row with a document says is one more person.
   */
  async numbers(owner: AttachmentsOwner, keys: readonly string[], figures: readonly string[] = []): Promise<Map<string, AttachmentNumber[]>> {
    const known = new Map<string, AttachmentNumber[]>();
    if (keys.length === 0 && figures.length === 0) return known;
    const rows = await importScopedQueryRaw<{ number: string; prefix: string | null; key: string; document: string | null; name: string[] | null }[]>(
      this.db,
      importScopedSql`WITH f AS (
          SELECT e."document_number" AS number, NULLIF(e."document_prefix", '') AS prefix,
            UPPER(REGEXP_REPLACE(NORMALIZE(e."document_number", NFKD), '[^A-Za-z0-9]', '', 'g')) AS key,
            UPPER(REGEXP_REPLACE(NORMALIZE(CONCAT(e."document_prefix", e."document_number"), NFKD), '[^A-Za-z0-9]', '', 'g')) AS whole,
            e."document_hmac" AS document, e."name_hmacs" AS name
          FROM "import_archive_entries" e
          WHERE e."archive_id" = ${owner.archive_id} AND ${tenantSql({ store_id: owner.store_id }, 'e')} AND e."document_number" IS NOT NULL
        ) SELECT DISTINCT f.number, f.prefix, f.key, f.document, f.name FROM f WHERE f.number IN (
          SELECT f.number FROM f WHERE f.key = ANY(${[...keys]}::text[]) OR f.whole = ANY(${[...keys]}::text[]) OR REGEXP_REPLACE(f.key, '^[A-Z]*0*', '') = ANY(${[...figures]}::text[]))`,
    );
    const nameOf = (row: { name: string[] | null }): string => (row.name ?? []).filter((hmac) => !isImportNumberToken(hmac)).sort().join(' ');
    for (const number of new Set(rows.map((row) => row.number))) {
      const same = rows.filter((row) => row.number === number);
      const documents = same.filter((row) => row.document !== null);
      const named = new Set(documents.map(nameOf));
      const others = new Set(same.filter((row) => row.document === null).map(nameOf).filter((name) => name !== '' && !named.has(name)));
      const { key } = same[0];
      const prefixes = [...new Set(same.map((row) => row.prefix))];
      const found: AttachmentNumber = { number, key, parties: new Set(documents.map((row) => row.document)).size + others.size, prefixes };
      const wholes = prefixes.map((prefix) => attachmentNumberKey(`${prefix ?? ''}${number}`));
      for (const way of new Set([key, ...wholes])) known.set(way, [...(known.get(way) ?? []), found]);
    }
    return known;
  }

  /**
   * The row of a file about to be kept. `stored`: the same file is already
   * there. One that was left half-way is taken again, with its key.
   */
  async claim(owner: AttachmentsOwner, file: NewAttachment): Promise<{ id: number; s3_key: string; stored: boolean }> {
    await this.db.import_archive_attachments.createMany({ data: [{ ...owner, ...file }], skipDuplicates: true });
    const row = await this.db.import_archive_attachments.findFirst({
      where: this.where(owner, { sha256: file.sha256, file_name: file.file_name }),
      select: { id: true, s3_key: true, stored_at: true },
    });
    if (!row) throw new Error(`attachment of archive ${owner.archive_id} not written`);
    return { id: row.id, s3_key: row.s3_key, stored: row.stored_at !== null };
  }

  /** `false`: the set or the store was deleted meanwhile. */
  async markStored(owner: AttachmentsOwner, id: number, number: string | null): Promise<boolean> {
    const { count } = await this.db.import_archive_attachments.updateMany({
      where: this.where(owner, { id, deleted_at: null }),
      data: { stored_at: new Date(), document_number: number },
    });
    return count > 0;
  }

  page(owner: AttachmentsOwner, filter: { document_number?: string | null }, after: number, take: number): Promise<AttachmentRow[]> {
    return this.db.import_archive_attachments.findMany({
      where: this.where(owner, { ...SHOWN, ...filter, id: { gt: after } }),
      select: ROW,
      orderBy: { id: 'asc' },
      take,
    });
  }

  async counts(owner: AttachmentsOwner): Promise<{ total: number; unlinked: number }> {
    const [total, unlinked] = await Promise.all([
      this.db.import_archive_attachments.count({ where: this.where(owner, SHOWN) }),
      this.db.import_archive_attachments.count({ where: this.where(owner, { ...SHOWN, document_number: null }) }),
    ]);
    return { total, unlinked };
  }

  find(owner: AttachmentsOwner, id: number): Promise<AttachmentRow | null> {
    return this.db.import_archive_attachments.findFirst({ where: this.where(owner, { ...SHOWN, id }), select: ROW });
  }

  /** Number of a row of the set; `null` when it has none or its data was erased. */
  async numberOf(owner: AttachmentsOwner, row: number): Promise<string | null> {
    const entry = await this.db.import_archive_entries.findFirst({
      where: this.where(owner, { row_number: row, state: { not: 'erased' } }),
      select: { document_number: true },
    });
    return entry?.document_number ?? null;
  }

  /** Names to look for a person in; also of one whose object is not whole. */
  names(owner: AttachmentsOwner): Promise<{ id: number; file_name: string; document_number: string | null }[]> {
    return this.db.import_archive_attachments.findMany({
      where: this.where(owner, { deleted_at: null }),
      select: { id: true, file_name: true, document_number: true },
      orderBy: { id: 'asc' },
    });
  }

  /** Asked to be deleted and still there. */
  async condemned(owner: AttachmentsOwner, take: number): Promise<{ id: number; s3_key: string }[]> {
    return this.db.import_archive_attachments.findMany({
      where: this.where(owner, { deleted_at: { not: null } }),
      select: { id: true, s3_key: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  async condemnAll(owner: AttachmentsOwner): Promise<void> {
    await this.db.import_archive_attachments.updateMany({ where: this.where(owner, { deleted_at: null }), data: { deleted_at: new Date() } });
  }

  async forget(owner: AttachmentsOwner, ids: readonly number[]): Promise<void> {
    await this.db.import_archive_attachments.deleteMany({ where: this.where(owner, { id: { in: [...ids] }, deleted_at: { not: null } }) });
  }
}
