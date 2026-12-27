// La imagen compila con swc: `import * as` no sirve con `new AdmZip()` (ver zip-guard.ts).
import AdmZip = require('adm-zip');
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- same import as products-bulk-image.service.ts (sharp 0.35 types are ESM-only)
import { isStoreProductImageKey } from '@common/helpers/s3-path.helper';
import type { S3Service } from '@common/services/s3.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { ProductsBulkImageService } from '../../../products/products-bulk-image.service';
import { downloadSource } from '../../analysis/import-analysis-pipeline';
import type { ImportApplyRowResult } from '../../apply/import-apply.types';
import { importScopedQueryRaw, importScopedSql, tenantSql, type ImportScopedSql } from '../../common/import-tenant-sql';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  PreparedRunItem,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { ImportExtractError } from '../../extract/tabular/tabular-limits';
import { inflateZipEntry, type ZipDirectoryEntry } from '../../extract/tabular/zip-guard';
import type { ImportExistingHooks, ImportExistingVerdicts, ImportMatchRow } from '../../match/import-existing.types';
import type { AdoptedRows, ImportAdoptionHook, InterruptedRows } from '../../match/import-interrupted';
import { PosteriorActivityProbe, mergeLaterActivity, type ProbeEntityTable } from '../../revert/posterior-activity.probe';
import { contextStoreId } from '../import-adapter.helpers';
import { PRODUCT_IMAGES_ZIP_HEADERS, imageExtension, imagePathKey, readProductImagesZip } from '../../extract/tabular/product-images-zip.reader';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { blockedOutcome } from './serials-images.outcomes';

/**
 * Product images target of the universal importer: a ZIP with one folder per
 * SKU (odd/tasks/importador-universal.md §5.3.1 row «Imágenes ZIP»; u3-17).
 *
 * Como dueño de una tienda, quiero subir un ZIP con una carpeta de fotos por
 * producto para que cada producto quede con sus imágenes, y poder quitarlas
 * si subí las que no eran.
 *
 * - Every image of the ZIP is a row (folder, path) and every image created is
 *   an item (`product_images.id`). The rows come from the ZIP extractor;
 *   nothing is read with AI.
 * - Writes through today's writer, `ProductsBulkImageService.processImageZip`,
 *   unchanged (D4): it gets one small ZIP per product with the rows to load.
 *   It uploads to S3 and commits image by image on its own connection, so the
 *   undo is `best_effort` and an interrupted page is recognised afterwards
 *   (§13.4). It stops at the first image that fails: what it created are
 *   always the first ones of the list, in `sort_order`.
 *   It looks the SKU up with `ILIKE`, where `_` and `%` stand for anything:
 *   a product whose folder would reach another one is rejected.
 * - Undo: deletes the row while it is what the load left and no variant uses
 *   it; its S3 object goes once that delete is committed. The product page
 *   saves its images by deleting and creating them again with the same
 *   object: an item without its row is undone only if its object is not in
 *   the product either. When the main image goes, the next one takes its
 *   place; that change is of the undo, so no import counts it as an edit.
 */

/** Same cap as the writer (`MAX_IMAGES_PER_PRODUCT`). */
export const PRODUCT_IMAGES_MAX = 5;

/** ZIPs in memory at once (up to 100 MB each): the loads of several stores overlap. */
const MAX_OPEN_ZIPS = 2;

/** How long the ZIP of a load stays in memory without being used. */
const ZIP_IDLE_MS = 60_000;

/**
 * When to look whether an undone image is really gone (its transaction has
 * committed) and delete its S3 object. The undo of an item has 15 s.
 */
const CLEANUP_DELAYS_MS: readonly number[] = [1_000, 5_000, 20_000, 60_000];

export const PRODUCT_IMAGES_ZIP_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'folder_sku',
    label: PRODUCT_IMAGES_ZIP_HEADERS[0],
    type: 'string',
    required: true,
    max_length: 100,
    synonyms: [],
    examples: ['CAM-001'],
    description: 'Nombre de la carpeta del ZIP: el SKU del producto.',
  },
  {
    key: 'zip_path',
    label: PRODUCT_IMAGES_ZIP_HEADERS[1],
    type: 'string',
    required: true,
    synonyms: [],
    examples: ['CAM-001/01-frente.jpg'],
    description: 'Imagen dentro del ZIP. La primera de cada carpeta queda como principal si el producto no tiene una.',
  },
];

const RELATIONS: readonly RelationSpec[] = [
  { field: 'folder_sku', target: 'products', target_field: 'sku', cardinality: 'many_to_one', on_missing: 'error', required: true },
];

/** `product_images` has no tenant column: the store is the product's. */
export const PRODUCT_IMAGES_ENTITY_TABLE: ProbeEntityTable = {
  table: 'product_images',
  via: { table: 'products', fk: 'product_id', tenant: 'store_id' },
};

/** Columns that say the image is still where the load left it (`after_hash`). */
export const PRODUCT_IMAGES_TRACKED_COLUMNS = ['product_id', 'image_url', 'is_main', 'sort_order'] as const;

export const PRODUCT_IMAGES_REVERT_MESSAGE_KEYS = {
  removed: 'imports.revert.product_images_zip.removed',
} as const;

// ─── Helpers ────────────────────────────────────────────────────────────────

type RawClient = Parameters<typeof importScopedQueryRaw>[0];
type Failure = Pick<ImportRowIssue, 'code' | 'message' | 'field'>;

const query = <T>(db: unknown, sql: ImportScopedSql): Promise<T[]> => importScopedQueryRaw<T[]>(db as RawClient, sql);

const issue = (field: string, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({ field, code, message, severity });

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

/** Name the writer gives to what it creates: `<slug>-bulk-<ms>-<i>.webp`. */
const WRITER_KEY = /-bulk-\d+-\d+\.webp$/;

/** The table and the ZIP keep a SKU with single spaces: the one of the product is compared the same way. */
const skuKey = (sku: string): string => imagePathKey(sku).toLowerCase();
const skuKeySql = (table: 'p' | 'v') => Prisma.sql`lower(btrim(regexp_replace(${Prisma.raw(`${table}."sku"`)}, '\\s+', ' ', 'g')))`;

/** A folder name the writer reads whole: it splits by «/» and ignores hidden ones. */
const isFolderName = (sku: string): boolean => !/[\\/]/.test(sku) && !sku.startsWith('.') && sku !== '__MACOSX';

interface ProductRef {
  id: number;
  sku: string;
  slug: string;
  state: string;
  images: number;
  /** SKU of the product the writer would pick for this folder, when it is another one. */
  taken_by: string | null;
}

interface ImageRow {
  row_id: number;
  product: ProductRef;
  path: string;
}

type Resolution = { ok: true; value: ImageRow; issues: ImportRowIssue[] } | { ok: false; issues: ImportRowIssue[] };

interface CachedZip {
  opened: Promise<OpenZip>;
  timer?: NodeJS.Timeout;
}

interface OpenZip {
  source_id: number;
  entries: Map<string, ZipDirectoryEntry>;
}

/** The file of the run is gone, changed or is not a ZIP of images: every row says so. */
class ZipUnavailableError extends Error {}

function byProduct(rows: readonly ImageRow[]): Map<number, ImageRow[]> {
  const groups = new Map<number, ImageRow[]>();
  for (const row of rows) {
    const group = groups.get(row.product.id);
    if (group) group.push(row);
    else groups.set(row.product.id, [row]);
  }
  for (const group of groups.values()) group.sort((a, b) => a.path.localeCompare(b.path) || a.row_id - b.row_id);
  return groups;
}

// ─── Handler ────────────────────────────────────────────────────────────────

export class ProductImagesZipImportTarget implements ImportTargetHandler, ImportExistingHooks, ImportAdoptionHook {
  private readonly logger = new Logger(ProductImagesZipImportTarget.name);

  readonly key = 'product_images_zip' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = PRODUCT_IMAGES_ZIP_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  readonly dependsOn = ['products'] as const;
  readonly matchKeys = [['zip_path']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.product_images_zip.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.product_images_zip.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** Each image is optimised and uploaded twice: one product per page. */
  readonly maxRowsPerPage = PRODUCT_IMAGES_MAX;
  /** The writer commits on its own connection. */
  readonly undo = 'best_effort' as const;

  /** By `source_id`, the least recently used first. */
  private readonly zips = new Map<number, CachedZip>();
  private readonly cleaning = new Set<Promise<void>>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: Pick<ProductsBulkImageService, 'processImageZip'>,
    private readonly s3: Pick<S3Service, 'downloadFile' | 'deleteFile'>,
    private readonly cleanupDelaysMs: readonly number[] = CLEANUP_DELAYS_MS,
  ) {}

  impact(): 'low' {
    return 'low';
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  private requestStoreId(): number {
    const storeId = contextStoreId();
    if (storeId === null) throw new Error('product images import target needs a store in the request context');
    return storeId;
  }

  /**
   * Products by lower-case SKU, the same one the writer picks: not archived
   * first, then the last changed. `taken_by` asks the writer's own question
   * (`ILIKE`, same order) for the SKUs with wildcards. `variants`: SKUs that
   * are of a variant.
   */
  private async loadProducts(
    db: unknown,
    storeId: number,
    skus: readonly string[],
  ): Promise<{ products: Map<string, ProductRef>; variants: Set<string> }> {
    const wanted = [...new Set(skus.map(skuKey).filter(Boolean))];
    const products = new Map<string, ProductRef>();
    if (wanted.length === 0) return { products, variants: new Set() };
    const store = { store_id: storeId };
    const found = await query<ProductRef>(
      db,
      importScopedSql`
        SELECT p."id", p."sku", p."slug", p."state"::text AS state,
          (SELECT COUNT(*)::int FROM "product_images" i WHERE i."product_id" = p."id") AS images,
          CASE WHEN w."id" <> p."id" THEN w."sku" END AS taken_by
        FROM "products" p
        LEFT JOIN LATERAL (
          SELECT o."id", o."sku" FROM "products" o
          WHERE p."sku" ~ '[%_]' AND strpos(p."sku", chr(92)) = 0
            AND ${tenantSql(store, 'o')} AND o."sku" ILIKE p."sku"
          ORDER BY o."state" ASC, o."updated_at" DESC
          LIMIT 1
        ) w ON true
        WHERE ${tenantSql(store, 'p')} AND ${skuKeySql('p')} = ANY(${wanted}::text[])
        ORDER BY p."state" ASC, p."updated_at" DESC, p."id"`,
    );
    for (const row of found) {
      const key = skuKey(row.sku);
      const first = products.get(key);
      if (!first) products.set(key, { ...row, id: Number(row.id), images: Number(row.images) });
      // «A  1» and «A 1» are two products, and the folder cannot tell which one.
      else if (first.sku.toLowerCase() !== row.sku.toLowerCase() && row.state !== 'archived') first.taken_by ??= row.sku;
    }
    const missing = wanted.filter((sku) => !products.has(sku));
    const variants = missing.length
      ? await query<{ sku: string }>(
          db,
          importScopedSql`
            SELECT ${skuKeySql('v')} AS sku FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id"
            WHERE ${tenantSql(store, 'p')} AND ${skuKeySql('v')} = ANY(${missing}::text[])`,
        )
      : [];
    return { products, variants: new Set(variants.map((v) => v.sku)) };
  }

  private resolve(row: Pick<ImportStagingRow, 'id' | 'data'>, { products, variants }: { products: Map<string, ProductRef>; variants: Set<string> }): Resolution {
    const sku = text(row.data.folder_sku);
    const path = imagePathKey(text(row.data.zip_path));
    const issues: ImportRowIssue[] = [];
    if (!path) issues.push(issue('zip_path', 'required', 'Falta la imagen del ZIP'));
    else if (!imageExtension(path)) issues.push(issue('zip_path', 'invalid_format', 'El archivo no es una imagen que se pueda cargar'));
    const product = products.get(skuKey(sku));
    if (!sku) issues.push(issue('folder_sku', 'required', 'Falta el SKU del producto'));
    else if (!product) {
      issues.push(
        issue(
          'folder_sku',
          'not_found',
          variants.has(skuKey(sku))
            ? `«${sku}» es el SKU de una variante; usa el SKU del producto`
            : `No hay un producto con el SKU «${sku}» en la tienda`,
        ),
      );
    } else if (!isFolderName(product.sku)) {
      issues.push(issue('folder_sku', 'unsupported_sku', `El SKU «${product.sku}» no se puede usar como nombre de carpeta; sube sus imágenes desde la ficha del producto`));
    } else if (product.slug.includes('.')) {
      // `S3Service.uploadImage` cuts the key at the first dot: every image of the product would be the same object.
      issues.push(issue('folder_sku', 'unsupported_slug', `La dirección web de «${product.sku}» («${product.slug}») tiene un punto y así no se cargan fotos por ZIP; quítale el punto o sube sus imágenes desde la ficha del producto`));
    }
    if (issues.length > 0 || !product) return { ok: false, issues };
    return {
      ok: true,
      value: { row_id: row.id, product, path },
      issues:
        product.state === 'active'
          ? []
          : [issue('folder_sku', 'product_not_active', product.state === 'archived' ? 'El producto está archivado' : 'El producto está inactivo', 'warning')],
    };
  }

  /** The folder of this product would leave its images in another one. */
  private takenIssue({ sku, taken_by }: ProductRef): ImportRowIssue | null {
    if (taken_by === null) return null;
    return issue('folder_sku', 'ambiguous_sku', `El SKU «${sku}» se confunde con «${taken_by}» al cargar por ZIP; sube sus imágenes desde la ficha del producto`);
  }

  /** Rows of a product past the images it can still take, with their message. */
  private overLimit(group: readonly ImageRow[]): Map<number, ImportRowIssue> {
    const { images } = group[0].product;
    const free = Math.max(0, PRODUCT_IMAGES_MAX - images);
    return new Map(
      group.slice(free).map((row) => [
        row.row_id,
        issue('zip_path', 'image_limit', `Un producto tiene máximo ${PRODUCT_IMAGES_MAX} imágenes y este ya tiene ${images}: esta no cabe`),
      ]),
    );
  }

  // ── Preview ───────────────────────────────────────────────────────────────

  /** Rows of the table with the folders of `rows` that are not in `rows`. */
  private async siblingsOf(
    rows: readonly Pick<ImportStagingRow, 'id' | 'data'>[],
    scope: ImportValidateScope,
    storeId: number,
  ): Promise<Pick<ImportStagingRow, 'id' | 'data'>[]> {
    const skus = [...new Set(rows.map((row) => skuKey(text(row.data.folder_sku))).filter(Boolean))];
    if (skus.length === 0 || !/^\d+$/.test(String(scope.table_id ?? ''))) return [];
    const known = new Set(rows.map((row) => row.id));
    const found = await query<{ id: string; folder_sku: string | null; zip_path: string | null }>(
      this.prisma.withoutScope(),
      importScopedSql`
        SELECT r."id"::text AS id, r."data"->>'folder_sku' AS folder_sku, r."data"->>'zip_path' AS zip_path
        FROM "import_staging_rows" r
        WHERE r."table_id" = ${BigInt(scope.table_id as string)} AND ${tenantSql({ store_id: storeId }, 'r')}
          AND r."excluded" = false AND r."action" <> 'skip'
          AND lower(btrim(regexp_replace(r."data"->>'folder_sku', '\\s+', ' ', 'g'))) = ANY(${skus}::text[])
        ORDER BY r."id"`,
    );
    return found.flatMap(({ id, ...data }) => (known.has(Number(id)) ? [] : [{ id: Number(id), data }]));
  }

  /** `true` when the table was read from another kind of file (someone moved it here by hand). */
  private async isNotZip(scope: ImportValidateScope, storeId: number): Promise<boolean> {
    if (!/^\d+$/.test(String(scope.table_id ?? ''))) return false;
    const [source] = await query<{ format_class: string | null; file_name: string }>(
      this.prisma.withoutScope(),
      importScopedSql`
        SELECT s."format_class", s."file_name" FROM "import_tables" t JOIN "import_sources" s ON s."id" = t."source_id"
        WHERE t."id" = ${BigInt(scope.table_id as string)} AND ${tenantSql({ store_id: storeId }, 't')}`,
    );
    return !!source && source.format_class !== 'zip' && !/\.zip$/i.test(source.file_name);
  }

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStoreId();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const live = subset.filter((row) => row.action !== 'skip');
    const issues = new Map<number, ImportRowIssue[]>();
    if (await this.isNotZip(scope, storeId)) {
      for (const row of live) issues.set(row.id, [issue('zip_path', 'zip_required', 'Las imágenes solo entran desde un ZIP con una carpeta por SKU')]);
    } else {
      const siblings = await this.siblingsOf(live, scope, storeId);
      const catalog = await this.loadProducts(this.prisma.withoutScope(), storeId, live.map((row) => text(row.data.folder_sku)));
      const resolved: ImageRow[] = [];
      const seen = new Set<string>();
      for (const row of [...live, ...siblings].sort((a, b) => a.id - b.id)) {
        const resolution = this.resolve(row, catalog);
        issues.set(row.id, resolution.issues);
        if (!resolution.ok) continue;
        const taken = this.takenIssue(resolution.value.product);
        if (taken) {
          issues.set(row.id, [taken]);
          continue;
        }
        if (seen.has(resolution.value.path)) {
          issues.set(row.id, [issue('zip_path', 'duplicate_in_file', 'La imagen se repite en otra fila')]);
          continue;
        }
        seen.add(resolution.value.path);
        resolved.push(resolution.value);
      }
      for (const group of byProduct(resolved).values()) {
        for (const [id, limit] of this.overLimit(group)) issues.set(id, [limit]);
      }
    }
    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip') return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      const own = issues.get(row.id) ?? [];
      const failed = own.some((i) => i.severity === 'error');
      return { row_id: row.id, status: failed ? 'error' : own.length ? 'warning' : 'valid', action: failed ? 'error' : 'create', existing_id: null, issues: own };
    });
  }

  // ── Hooks of the repeated rows (§13.4, §18.4) ─────────────────────────────
  // An image has no key to compare it with the ones of the product: none is
  // «Ya existe». The hooks are here because the runner only recognises an
  // interrupted page through them.

  readonly derivedFields: readonly string[] = [];

  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown> } {
    return { data };
  }

  findExisting(): Promise<ImportExistingVerdicts> {
    return Promise.resolve(new Map());
  }

  recheckExisting(): Promise<ImportExistingVerdicts> {
    return Promise.resolve(new Map());
  }

  /** The rows of the same products: which ones fit depends on the others. */
  async rowsTogether(stagingRows: ImportMatchRow[], scope: ImportValidateScope): Promise<number[]> {
    return (await this.siblingsOf(stagingRows, scope, this.requestStoreId())).map((row) => row.id);
  }

  describeExisting(): Promise<Map<number, never>> {
    return Promise.resolve(new Map<number, never>());
  }

  // ── Load ──────────────────────────────────────────────────────────────────

  /** One group per product, so a page carries all its images; a row that will not be loaded goes alone. */
  async previewTree(stagingRows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const loadable = stagingRows.filter((row) => row.action !== 'skip' && (row.status === 'valid' || row.status === 'warning'));
    const catalog = await this.loadProducts(this.prisma.withoutScope(), this.requestStoreId(), loadable.map((row) => text(row.data.folder_sku)));
    const resolved = loadable.flatMap((row) => {
      const resolution = this.resolve(row, catalog);
      return resolution.ok ? [resolution.value] : [];
    });
    const refs = new Map(stagingRows.map((row) => [row.id, row.row_ref]));
    const together = new Set(resolved.map((row) => row.row_id));
    const groups = [...byProduct(resolved).values()].map((group): RowGroup => {
      const ids = group.map((row) => row.row_id);
      const head = Math.min(...ids);
      return { head_row_id: head, group_key: refs.get(head) as string, row_ids: ids };
    });
    const alone = stagingRows
      .filter((row) => !together.has(row.id))
      .map((row): RowGroup => ({ head_row_id: row.id, group_key: row.row_ref, row_ids: [row.id] }));
    return [...groups, ...alone];
  }

  /** Brings the ZIP before the page: its download does not spend the time of the page. */
  async prepareReferences(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<PreparedRunItem[]> {
    if (rows.some((row) => row.action !== 'skip')) {
      await this.openZip(rows[0].table_id, ctx).catch((error) => {
        // The page tells it row by row.
        if (!(error instanceof ZipUnavailableError)) throw error;
      });
    }
    return [];
  }

  /** The ZIP of the table, from the file of its run. In memory only while a load uses it, {@link MAX_OPEN_ZIPS} at most. */
  private async openZip(tableId: string, ctx: ApplyCtx): Promise<OpenZip> {
    const [source] = await query<{ id: number; sha256: string; s3_key: string | null; archive_key: string | null }>(
      ctx.tx,
      importScopedSql`
        SELECT s."id", s."sha256", s."s3_key",
          CASE WHEN s."archived_at" IS NOT NULL AND s."archive_deleted_at" IS NULL THEN s."archive_key" END AS archive_key
        FROM "import_tables" t JOIN "import_sources" s ON s."id" = t."source_id" AND s."run_id" = t."run_id"
        WHERE t."id" = ${BigInt(tableId)} AND t."run_id" = ${ctx.snapshot.run_id}
          AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 't')} AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 's')}`,
    );
    if (!source) throw new ZipUnavailableError('the table has no source');
    const source_id = Number(source.id);
    const known = this.zips.get(source_id);
    const open: CachedZip = known ?? { opened: this.readZip(source_id, source) };
    this.zips.delete(source_id);
    this.zips.set(source_id, open);
    if (!known) open.opened.catch(() => this.forgetZip(source_id, open));
    for (const [id, other] of [...this.zips].slice(0, -MAX_OPEN_ZIPS)) this.forgetZip(id, other);
    const zip = await open.opened;
    clearTimeout(open.timer);
    open.timer = setTimeout(() => this.forgetZip(source_id, open), ZIP_IDLE_MS);
    open.timer.unref();
    return zip;
  }

  private forgetZip(sourceId: number, open: CachedZip): void {
    clearTimeout(open.timer);
    if (this.zips.get(sourceId) === open) this.zips.delete(sourceId);
  }

  private async readZip(source_id: number, source: { sha256: string; s3_key: string | null; archive_key: string | null }): Promise<OpenZip> {
    let cause: unknown = null;
    for (const s3_key of [source.s3_key, source.archive_key]) {
      if (!s3_key) continue;
      try {
        const images = readProductImagesZip(await downloadSource(this.s3, { s3_key, sha256: source.sha256 }));
        if (!images) break;
        return { source_id, entries: new Map(images.images.map((image) => [image.path, image.entry])) };
      } catch (error) {
        // S3 not answering is not a problem of the file: the load stops and «Continuar» resumes it.
        if (!(error instanceof ImportExtractError)) throw error;
        cause = error;
      }
    }
    throw new ZipUnavailableError(`source ${source_id}: ${(cause as Error | null)?.message ?? 'no file or not a ZIP of images'}`);
  }

  /**
   * Bytes of each image, opened for real: the writer stops a whole folder at
   * the first image it cannot open, so those are left out with their error.
   */
  private async readImages(
    rows: readonly ImageRow[],
    zip: OpenZip,
    fail: (rowId: number, error: Failure) => void,
  ): Promise<{ row: ImageRow; data: Buffer }[]> {
    const out: { row: ImageRow; data: Buffer }[] = [];
    for (const row of rows) {
      const entry = zip.entries.get(row.path);
      if (!entry) {
        fail(row.row_id, issue('zip_path', 'not_in_zip', 'Esta imagen no está en el ZIP'));
        continue;
      }
      const max = IMPORT_LIMITS.maxBytesByFormat.image;
      if (entry.declared > max) {
        fail(row.row_id, issue('zip_path', 'image_too_large', `La imagen pesa más de ${Math.round(max / (1024 * 1024))} MB`));
        continue;
      }
      try {
        const data = await inflateZipEntry(entry, max);
        const image = sharp(data, imageExtension(row.path) === 'svg' ? { density: 150 } : {});
        await image.resize(32, 32, { fit: 'inside' }).png().toBuffer();
        out.push({ row, data });
      } catch (error) {
        this.logger.warn(`image of row ${row.row_id} cannot be opened: ${(error as Error)?.message}`);
        fail(row.row_id, issue('zip_path', 'image_unreadable', 'No pudimos abrir esta imagen: está dañada o su formato no se puede leer'));
      }
    }
    return out;
  }

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const storeId = this.requestStoreId();
    if (storeId !== ctx.snapshot.store_id) {
      throw new Error(`product images import: request context store ${storeId} is not the run store ${ctx.snapshot.store_id}`);
    }
    const results = new Map<number, ImportApplyRowResult>();
    const fail = (rowId: number, { code, message, field }: Failure): void => {
      results.set(rowId, { row_id: BigInt(rowId), status: 'error', error: { code, message, ...(field ? { field } : {}) } });
    };
    const live: ImportStagingRow[] = [];
    for (const row of stagingRows) {
      if (row.action === 'skip' || row.status === 'excluded') results.set(row.id, { row_id: BigInt(row.id), status: 'skipped' });
      else if (row.action === 'error' || row.status === 'error') {
        fail(row.id, (row.issues ?? []).find((i) => i.severity === 'error') ?? { code: 'invalid_row', message: 'La fila tiene errores; corrígela en Revisar' });
      } else live.push(row);
    }
    const catalog = await this.loadProducts(ctx.tx, storeId, live.map((row) => text(row.data.folder_sku)));
    const resolved: ImageRow[] = [];
    for (const row of live) {
      const resolution = this.resolve(row, catalog);
      const error = resolution.ok ? this.takenIssue(resolution.value.product) : resolution.issues[0];
      if (error) fail(row.id, error);
      else if (resolution.ok) resolved.push(resolution.value);
    }
    let zip: OpenZip | null = null;
    if (resolved.length > 0) {
      try {
        zip = await this.openZip(live[0].table_id, ctx);
      } catch (error) {
        if (!(error instanceof ZipUnavailableError)) throw error;
        this.logger.warn(`run=${ctx.run_public_id}: ${error.message}`);
        for (const row of resolved) fail(row.row_id, { code: 'source_unavailable', message: 'El ZIP de esta importación ya no está guardado. Súbelo de nuevo' });
      }
    }
    if (!zip) return stagingRows.flatMap((row) => results.get(row.id) ?? []);

    const refs = new Map(stagingRows.map((row) => [row.id, row.row_ref]));
    for (const group of byProduct(resolved).values()) {
      const images = await this.readImages(group, zip, fail);
      if (images.length === 0) continue;
      const over = this.overLimit(images.map(({ row }) => row));
      const writable = images.filter(({ row }) => {
        const limit = over.get(row.row_id);
        if (limit) fail(row.row_id, limit);
        return !limit;
      });
      if (writable.length === 0) continue;
      const { created, message } = await this.write(writable, ctx);
      writable.forEach(({ row }, i) => {
        if (created[i] === undefined) fail(row.row_id, { code: 'writer_rejected', message });
        // Each image is undone on its own: the group only existed to load them together.
        else results.set(row.row_id, { row_id: BigInt(row.row_id), status: 'created', entity_id: created[i], group_key: refs.get(row.row_id) });
      });
    }
    return stagingRows.flatMap((row) => results.get(row.id) ?? []);
  }

  /**
   * One call of the writer with the images of one product. It answers how many
   * it uploaded, not which rows it created: those are read back, in order.
   */
  private async write(images: readonly { row: ImageRow; data: Buffer }[], ctx: ApplyCtx): Promise<{ created: number[]; message: string }> {
    const { product } = images[0].row;
    // Every product the writer could pick, asked as it asks.
    const reachable = { sku: { equals: product.sku, mode: 'insensitive' } } satisfies Prisma.productsWhereInput;
    const before = new Set((await this.writtenImages(ctx, reachable)).map((image) => image.id));
    const zip = new AdmZip();
    images.forEach(({ row, data }, i) => {
      // Already compressed formats: stored as they are. The name keeps the order.
      const entry = zip.addFile(`${product.sku}/${String(i).padStart(3, '0')}.${imageExtension(row.path)}`, data);
      if (entry?.header) entry.header.method = 0;
    });
    const { results } = await this.writer.processImageZip(zip.toBuffer(), ctx.snapshot.store_id);
    const [result] = results;
    const appeared = (await this.writtenImages(ctx, reachable)).filter((image) => !before.has(image.id));
    if (result?.product_id !== undefined && result.product_id !== product.id) {
      // Someone changed the other product after the check: its images are taken back.
      await this.takeBack(appeared.filter((image) => image.product_id === result.product_id), ctx);
      this.logger.warn(`run=${ctx.run_public_id} product=${product.id}: the writer picked product ${result.product_id}`);
      return { created: [], message: `El SKU «${product.sku}» se confunde con el de otro producto; sube sus imágenes desde la ficha del producto` };
    }
    const created = appeared.filter((image) => image.product_id === product.id).map((image) => image.id);
    if (created.length > images.length) {
      throw new Error(`product images import: ${created.length} images appeared in product ${product.id} for ${images.length} rows`);
    }
    if (created.length < images.length) {
      this.logger.warn(`run=${ctx.run_public_id} product=${product.id}: ${created.length}/${images.length} images; ${result?.status}: ${result?.message}`);
    }
    return {
      created,
      message:
        result?.status === 'skipped'
          ? `El producto ya tiene ${PRODUCT_IMAGES_MAX} imágenes, el máximo permitido`
          : 'No pudimos subir esta imagen. Vuelve a intentarlo',
    };
  }

  /** Deletes images this call of the writer left in another product. */
  private async takeBack(images: readonly { id: number; image_url: string }[], ctx: ApplyCtx): Promise<void> {
    const { store_id, organization_id } = ctx.snapshot;
    await ctx.tx.product_images.deleteMany({ where: { id: { in: images.map((image) => image.id) }, products: { store_id } } });
    for (const image of images) this.deleteObjectAfterCommit(image.id, image.image_url, { store_id, organization_id });
  }

  /** Images this writer created in the products of `where`, in the order it creates them. */
  private async writtenImages(ctx: ApplyCtx, where: Prisma.productsWhereInput): Promise<{ id: number; product_id: number | null; image_url: string }[]> {
    const found = await ctx.tx.product_images.findMany({
      where: { products: { ...where, store_id: ctx.snapshot.store_id }, image_url: { contains: '-bulk-' } },
      select: { id: true, product_id: true, image_url: true },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    return found.filter((image) => WRITER_KEY.test(image.image_url));
  }

  /**
   * §13.4: images of a product the cut page created, in no import. They are
   * the first ones of the rows it was writing, in order. When there are more
   * images than rows someone else added some: nothing tells them apart, so
   * the rows are rejected instead of repeating images.
   */
  async adoptCreated({ unmatched, createdByPage }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    const catalog = await this.loadProducts(ctx.tx, ctx.snapshot.store_id, unmatched.map((row) => text(row.data.folder_sku)));
    const resolved = unmatched.flatMap((row) => {
      const resolution = this.resolve(row, catalog);
      return resolution.ok ? [resolution.value] : [];
    });
    const refs = new Map(unmatched.map((row) => [row.id, row.row_ref]));
    let zip: OpenZip | null = null;
    for (const [productId, group] of byProduct(resolved)) {
      const written = await this.writtenImages(ctx, { id: productId });
      const own = await createdByPage(this.key, written.map((image) => image.id));
      const created = written.filter((image) => own.has(image.id));
      if (created.length === 0) continue;
      try {
        zip ??= await this.openZip(unmatched[0].table_id, ctx);
      } catch (error) {
        if (!(error instanceof ZipUnavailableError)) throw error;
        for (const row of group) out.set(row.row_id, null);
        continue;
      }
      // The rows that page was writing: without the ones it could not open.
      const images = await this.readImages(group, zip, () => undefined);
      if (created.length > images.length) {
        for (const row of group) out.set(row.row_id, null);
        continue;
      }
      created.forEach((image, i) => {
        const { row_id } = images[i].row;
        const result: ImportApplyRowResult = { row_id: BigInt(row_id), status: 'created', entity_id: image.id, group_key: refs.get(row_id) };
        out.set(row_id, result);
      });
    }
    return out;
  }

  /** The target only creates. */
  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  private async readTracked(ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> {
    if (ids.length === 0) return {};
    const select = Object.fromEntries(['id', ...PRODUCT_IMAGES_TRACKED_COLUMNS].map((column) => [column, true]));
    const found = await ctx.tx.product_images.findMany({
      where: { id: { in: [...new Set(ids)] }, products: { store_id: ctx.snapshot.store_id } },
      select: select as Prisma.product_imagesSelect,
    });
    return Object.fromEntries(found.map(({ id, ...values }) => [id as number, values]));
  }

  // ── Undo (§9.3, §9.4) ─────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(items: ImportRunItem[], ctx: RevertCtx): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    const unknown = (list: readonly ImportRunItem[]) => list.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    if (!probe) return { probe, blocks: unknown(items) };
    const own = probe.probed(items).filter((item) => item.entity === this.key && item.action === 'created');
    return {
      probe,
      blocks: mergeLaterActivity(
        probe.outOfRun(items),
        unknown(items.filter((item) => item.entity !== this.key || item.action !== 'created')),
        probe.windowExpired(items),
        await this.recreated(own, probe.run.store_id, ctx),
        // Someone already deleted it: there is nothing left to undo (§5.3.1).
        await probe.alreadyGone(own, PRODUCT_IMAGES_ENTITY_TABLE),
        await this.used(own, probe.run.store_id, ctx),
        await probe.changedAfterImport(own, PRODUCT_IMAGES_ENTITY_TABLE),
      ),
    };
  }

  /**
   * Images whose row is gone but whose object is still in the product: saving
   * the images in the product page (another main one, another order, one more)
   * deletes the rows and creates them again with the same object.
   */
  private async recreated(items: readonly ImportRunItem[], storeId: number, ctx: RevertCtx): Promise<LaterActivity[]> {
    const left = items.flatMap((item) => {
      const { product_id, image_url } = (item.after ?? {}) as { product_id?: unknown; image_url?: unknown };
      return typeof product_id === 'number' && typeof image_url === 'string' ? [{ item, product_id, image_url }] : [];
    });
    if (left.length === 0) return [];
    const found = await ctx.tx.product_images.findMany({
      where: {
        products: { store_id: storeId },
        product_id: { in: [...new Set(left.map((x) => x.product_id))] },
        image_url: { in: [...new Set(left.map((x) => x.image_url))] },
      },
      select: { id: true, product_id: true, image_url: true },
    });
    return left.flatMap(({ item, product_id, image_url }): LaterActivity[] => {
      const same = found.filter((image) => image.product_id === product_id && image.image_url === image_url);
      if (same.length === 0 || same.some((image) => image.id === item.entity_id)) return [];
      return [{ item_id: item.id, reason: 'changed_after_import', ref: { ref_table: 'product_images', ref_id: same[0].id } }];
    });
  }

  /** Images a variant or an ad shows: deleting them would leave it without its image. */
  private async used(items: readonly ImportRunItem[], storeId: number, ctx: RevertCtx): Promise<LaterActivity[]> {
    const ids = items.flatMap((item) => (item.entity_id === null ? [] : [item.entity_id]));
    if (ids.length === 0) return [];
    const found = await query<{ id: number; variant_id: number | null; creative_id: number | null }>(
      ctx.tx,
      importScopedSql`
        SELECT i."id",
          (SELECT MIN(v."id") FROM "product_variants" v WHERE v."image_id" = i."id") AS variant_id,
          (SELECT MIN(c."id") FROM "marketing_ad_creative_images" c WHERE c."product_image_id" = i."id") AS creative_id
        FROM "product_images" i JOIN "products" p ON p."id" = i."product_id"
        WHERE i."id" = ANY(${ids}::int[]) AND ${tenantSql({ store_id: storeId }, 'p')}`,
    );
    const byId = new Map(found.map((row) => [Number(row.id), row]));
    return items.flatMap((item): LaterActivity[] => {
      const row = byId.get(item.entity_id as number);
      if (row && row.variant_id !== null) {
        return [{ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'product_variants', ref_id: Number(row.variant_id) } }];
      }
      if (row && row.creative_id !== null) {
        return [{ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'marketing_ad_creative_images', ref_id: Number(row.creative_id) } }];
      }
      return [];
    });
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((block) => [block.item_id, block]));
    const outcomes: RevertOutcome[] = [];
    const touched = new Set<number>();
    for (const item of items) {
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({
          item_id: item.id,
          status: item.revert_status,
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        });
        continue;
      }
      const block = blocked.get(item.id);
      if (block || !probe) {
        outcomes.push(blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
        continue;
      }
      const { store_id, organization_id } = probe.run;
      const id = item.entity_id as number;
      const where = {
        id,
        products: { store_id },
        product_variants: { none: {} },
        marketing_ad_creative_images: { none: {} },
      } satisfies Prisma.product_imagesWhereInput;
      const image = await ctx.tx.product_images.findFirst({ where, select: { image_url: true, product_id: true } });
      const { count } = image ? await ctx.tx.product_images.deleteMany({ where }) : { count: 0 };
      if (!image || count === 0) {
        outcomes.push(blockedOutcome(item, 'used_downstream', { ref_table: 'product_images', ref_id: id }));
        continue;
      }
      if (image.product_id !== null) touched.add(image.product_id);
      this.deleteObjectAfterCommit(id, image.image_url, { store_id, organization_id });
      outcomes.push({ item_id: item.id, status: 'reverted', message_key: PRODUCT_IMAGES_REVERT_MESSAGE_KEYS.removed });
    }
    if (probe) for (const productId of touched) await this.keepMain(productId, probe.run.store_id, ctx);
    return outcomes;
  }

  /**
   * The lists, the POS and the e-commerce only show the main image: a product
   * left with images and no main one gets the first (as `ProductsService`
   * does).
   */
  private async keepMain(productId: number, store_id: number, ctx: RevertCtx): Promise<void> {
    const images = await ctx.tx.product_images.findMany({
      where: { product_id: productId, products: { store_id } },
      select: { id: true, product_id: true, image_url: true, is_main: true, sort_order: true },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    const [next] = images;
    if (!next || images.some((image) => image.is_main)) return;
    await ctx.tx.product_images.updateMany({ where: { id: next.id, products: { store_id } }, data: { is_main: true } });
    await this.expectMain(next, store_id, ctx);
  }

  /**
   * The items (of this import or another one) that still have to undo `image`
   * expect it as {@link keepMain} left it: nobody edited it. One that a person
   * had already changed keeps its hash, so it is still `changed_after_import`.
   */
  private async expectMain(image: { id: number } & Record<string, unknown>, store_id: number, ctx: RevertCtx): Promise<void> {
    const items = await ctx.tx.import_run_items.findMany({
      where: { store_id, entity: this.key, entity_id: image.id, action: 'created', revert_status: { in: ['pending', 'blocked', 'failed'] } },
      select: { id: true, after: true, after_hash: true },
    });
    for (const item of items) {
      const fields = Object.keys(item.after ?? {});
      if (!fields.includes('is_main') || computeImportAfterHash(image, fields) !== item.after_hash) continue;
      const after = { ...(item.after as Prisma.JsonObject), is_main: true };
      await ctx.tx.import_run_items.updateMany({ where: { id: item.id, store_id }, data: { after, after_hash: computeImportAfterHash(after, fields) } });
    }
  }

  // ── S3 objects of the undone images ───────────────────────────────────────

  /**
   * The object goes only once the delete is committed: a transaction that
   * rolls back (or is retried) must find its image whole. The undo engine has
   * no hook after the commit, so another connection looks whether the row is
   * gone. Deleting twice does nothing. If the process dies in between, only an
   * object nobody points to is left.
   */
  private deleteObjectAfterCommit(id: number, key: string, tenant: { store_id: number; organization_id: number }): void {
    if (!isStoreProductImageKey(key, tenant.store_id, tenant.organization_id)) return;
    const job = this.deleteObject(id, key, tenant.store_id).catch((error) => {
      this.logger.warn(`S3 object of undone image ${id} was not deleted: ${(error as Error)?.message}`);
    });
    this.cleaning.add(job);
    void job.finally(() => this.cleaning.delete(job));
  }

  private async deleteObject(id: number, key: string, storeId: number): Promise<void> {
    let failure: unknown = new Error('its row is still there (the undo did not commit)');
    for (const delay of this.cleanupDelaysMs) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
      try {
        // The row itself, or another image with the same object.
        const db = this.prisma.withoutScope();
        const inUse = await db.product_images.count({
          where: { products: { store_id: storeId }, OR: [{ id }, { image_url: key }] },
        });
        if (inUse > 0) continue;
        // An order keeps the key of the photo it was sold with: the photo stays with it.
        const sold =
          (await db.order_items.findFirst({ where: { variant_image_url: key, orders: { store_id: storeId } }, select: { id: true } })) ??
          (await db.sales_order_items.findFirst({ where: { variant_image_url: key }, select: { id: true } }));
        if (sold) return;
        const slash = key.lastIndexOf('/') + 1;
        await this.s3.deleteFile(key);
        await this.s3.deleteFile(`${key.slice(0, slash)}thumb_${key.slice(slash)}`);
        return;
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  /** Resolves when no S3 object is waiting to be deleted. */
  async cleanupsSettled(): Promise<void> {
    await Promise.all(this.cleaning);
  }
}
