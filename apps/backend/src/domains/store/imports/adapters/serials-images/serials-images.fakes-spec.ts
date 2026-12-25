import { createHash } from 'node:crypto';
import * as AdmZip from 'adm-zip';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { HarnessRun, HarnessStore, TwoStoreHarness } from '../../../../../../test/imports/two-store.harness';
import type { ApplyCtx, ApplyRowResult, ImportTargetHandler, RevertCtx } from '../../contracts/import-target-handler.types';
import type { ImportRowValidation, ImportRunItem, ImportStagingRow } from '../../contracts/imports-contract';
import { computeImportAfterHash } from '../bulk-import-target.adapter';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- same import as the target

/** Doubles and helpers of the specs of u3-17 (not a spec itself). */

/** A real image of one colour. */
export const photo = (seed = 0, format: 'png' | 'jpeg' | 'webp' = 'png', size = 48): Promise<Buffer> =>
  sharp({ create: { width: size, height: size, channels: 3, background: { r: (seed * 53) % 256, g: (seed * 97) % 256, b: 120 } } })
    [format]()
    .toBuffer();

export function zipOf(entries: Record<string, Buffer | string>): Buffer {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(entries)) zip.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
  return zip.toBuffer();
}

/** The bucket, in memory. */
export class MemoryS3 {
  readonly objects = new Map<string, Buffer>();
  readonly deleted: string[] = [];
  readonly downloads: string[] = [];
  /** Fails the upload number `n` (1-based) from now on, once. */
  failUpload = 0;

  async downloadFile(key: string): Promise<Buffer> {
    this.downloads.push(key);
    const found = this.objects.get(key);
    if (!found) throw new Error(`NoSuchKey ${key}`);
    return found;
  }

  async uploadImage(file: Buffer, key: string): Promise<{ key: string; thumbKey: string }> {
    if (this.failUpload > 0 && --this.failUpload === 0) throw new Error('S3 is down');
    const main = `${key}.webp`;
    const thumbKey = main.replace(/([^/]+)$/, 'thumb_$1');
    this.objects.set(main, file);
    this.objects.set(thumbKey, file);
    return { key: main, thumbKey };
  }

  async deleteFile(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

export const sha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex');

/** A client that fails on ANY use: proves a path never touches it. */
export const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

export const inStore = <T>(store: Pick<HarnessStore, 'store_id' | 'organization_id'>, fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated({ store_id: store.store_id, organization_id: store.organization_id } as never, fn);

export const stagingRow = (id: number, data: Record<string, unknown>, tableId: number | string = 't1'): ImportStagingRow => ({
  id,
  table_id: String(tableId),
  row_ref: `1:s1:${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
});

export const applyCtx = (h: TwoStoreHarness, store: HarnessStore, run: HarnessRun): ApplyCtx => ({
  tx: h.tx,
  run_public_id: run.public_id,
  snapshot: {
    run_id: run.id,
    public_id: run.public_id,
    store_id: store.store_id,
    organization_id: store.organization_id,
    user_id: store.user_id,
    roles: [],
    permissions: [],
    request_id: `import:${run.public_id}`,
  },
});

export const revertCtx = (h: TwoStoreHarness): RevertCtx => ({ tx: h.tx, revert_public_id: 'rev', now: new Date() });

/** Puts the answer of the preview on the rows, as the staging does. */
export const withPreview = (rows: ImportStagingRow[], validations: ImportRowValidation[]): ImportStagingRow[] =>
  rows.map((row) => {
    const v = validations.find((x) => x.row_id === row.id);
    return v ? { ...row, action: v.action, status: v.status, issues: v.issues } : row;
  });

export interface Loaded {
  validations: ImportRowValidation[];
  results: ApplyRowResult[];
  items: ImportRunItem[];
}

/**
 * What the runner does with one page: preview → groups → `applyPage` →
 * columns of what it created, with their hash → one item per record.
 * `between` runs after the preview, before the load.
 */
export async function loadPage(
  h: TwoStoreHarness,
  store: HarnessStore,
  run: HarnessRun,
  handler: ImportTargetHandler,
  rows: ImportStagingRow[],
  between: () => Promise<unknown> = () => Promise.resolve(),
): Promise<Loaded> {
  const ctx = applyCtx(h, store, run);
  return inStore(store, async () => {
    const validations = await handler.validateRows(rows, { table_id: String(run.table_id) });
    const previewed = withPreview(rows, validations);
    const groups = (await handler.previewTree?.(previewed)) ?? [];
    const keys = new Map(groups.flatMap((g) => g.row_ids.map((id) => [Number(id), g.group_key] as const)));
    const ready = previewed.map((row) => ({ ...row, group_key: keys.get(row.id) ?? row.row_ref }));
    await between();
    await handler.prepareReferences?.(ready, ctx);
    const results = await handler.applyPage(ready, ctx);
    const ids = results.flatMap((r) => (r.status === 'created' && r.entity_id ? [r.entity_id] : []));
    const after = await handler.captureAfter(ids, [], ctx);
    const items: ImportRunItem[] = [];
    for (const result of results) {
      if (result.status !== 'created') continue;
      const row = ready.find((r) => BigInt(r.id) === BigInt(result.row_id)) as ImportStagingRow;
      const values = after[result.entity_id as number] as Record<string, unknown>;
      items.push(await itemOf(h, run, handler.key, row.row_ref, result.entity_id as number, values));
    }
    return { validations, results, items };
  });
}

/** A `created` item, stored as the runner stores it (its `after` goes through JSON). */
export async function itemOf(
  h: TwoStoreHarness,
  run: HarnessRun,
  entity: string,
  row_ref: string,
  entity_id: number,
  after: Record<string, unknown>,
): Promise<ImportRunItem> {
  const appliedAt = new Date(Date.now() - 60_000);
  const after_hash = computeImportAfterHash(after, Object.keys(after));
  const stored = JSON.parse(JSON.stringify(after)) as Record<string, unknown>;
  const base = { run_id: run.id, store_id: run.store_id, row_ref, entity, entity_id, action: 'created', movement: 'create', undo_mode: 'best_effort', after_hash };
  const id = (await h.insert('import_run_items', {
    ...base,
    organization_id: run.organization_id,
    table_id: run.table_id,
    applied_at: appliedAt,
    after: stored,
  })) as number;
  return {
    ...base,
    id,
    table_id: String(run.table_id),
    group_key: null,
    normalized_row: null,
    before: null,
    after: stored,
    receipt: null,
    applied_at: appliedAt.toISOString(),
    revert_status: 'pending',
    revert_reason: null,
    revert_message: null,
    revert_ref: null,
    revert_id: null,
    reverted_at: null,
  } as ImportRunItem;
}

let sequence = 0;
export const unique = (prefix: string): string => `${prefix}-${process.pid}-${Date.now().toString(36)}-${++sequence}`.toUpperCase();

export async function createProduct(
  h: TwoStoreHarness,
  store: HarnessStore,
  values: Record<string, string | number | boolean> = {},
): Promise<{ id: number; sku: string }> {
  const sku = String(values.sku ?? unique('SKU'));
  const id = (await h.insert('products', {
    store_id: store.store_id,
    name: `Producto ${sku}`,
    slug: unique('p').toLowerCase(),
    base_price: '10000',
    state: 'active',
    ...values,
    sku,
  })) as number;
  return { id, sku };
}

export const setStock = (h: TwoStoreHarness, store: HarnessStore, productId: number, units: number, variantId: number | null = null) =>
  h.insert('stock_levels', {
    product_id: productId,
    product_variant_id: variantId,
    location_id: store.location_id,
    quantity_on_hand: units,
    quantity_available: units,
  });

export const stockUnits = async (h: TwoStoreHarness, productId: number): Promise<number[]> =>
  (await h.tx.$queryRaw<{ units: number }[]>(Prisma.sql`SELECT quantity_on_hand AS units FROM stock_levels WHERE product_id = ${productId} ORDER BY id`)).map((r) => Number(r.units));
