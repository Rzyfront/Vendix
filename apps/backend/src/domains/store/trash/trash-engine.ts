import { Prisma } from '@prisma/client';
import { TRASH_DEFINITIONS, type TrashType } from './trash-types';
import { blockedSentence, reasonOf, TRASH_REFERENCES, type TrashReference } from './trash-references';

/** The Prisma client or a transaction of it: only raw SQL is needed. */
export interface TrashDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): PromiseLike<T>;
  $executeRaw(query: Prisma.Sql): PromiseLike<number>;
}

export interface TrashInspection {
  /** Item id → sentence for the person. Missing: it can be deleted. */
  readonly blocked: ReadonlyMap<number, string>;
  /** Ids still in the bin. */
  readonly present: ReadonlySet<number>;
  /** Rows that belong to the items, by table; the first one is the item's. */
  readonly rows: ReadonlyMap<string, readonly number[]>;
  readonly edges: TrashCatalog;
}

interface CatalogEdge extends TrashReference {
  readonly indexed: boolean;
}
export interface TrashCatalog {
  /** Edges by the table they point at. */
  readonly byParent: ReadonlyMap<string, readonly CatalogEdge[]>;
}

/** Branches of one UNION ALL: below the parameter and planner comfort zone. */
const CHUNK = 40;

const quoted = (name: string) => Prisma.raw(`"${name.replace(/"/g, '""')}"`);
const condition = (reference: TrashReference) =>
  reference.when ? Prisma.raw(` AND (${reference.when})`) : Prisma.empty;
const key = (reference: { table: string; column: string }) => `${reference.table}.${reference.column}`;

/** Tables the engine can walk: the items' own and everything declared as part of them. */
const PARENTS = [
  ...new Set([
    ...Object.values(TRASH_DEFINITIONS).map((definition) => definition.table),
    ...TRASH_REFERENCES.map((reference) => reference.parent),
    ...TRASH_REFERENCES.filter((r) => r.kind === 'own').map((r) => r.table),
  ]),
];

/** Declared references plus every real foreign key; the undeclared ones block. */
export async function readTrashCatalog(db: TrashDb): Promise<TrashCatalog> {
  const keys = await db.$queryRaw<{ parent: string; table: string; column: string | null }[]>(Prisma.sql`
    SELECT p.relname::text AS parent, c.relname::text AS "table",
      (SELECT a.attname::text FROM unnest(k.conkey, k.confkey) AS pair(child, target)
         JOIN pg_attribute t ON t.attrelid = k.confrelid AND t.attnum = pair.target AND t.attname = 'id'
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = pair.child
       LIMIT 1) AS "column"
    FROM pg_constraint k
    JOIN pg_class p ON p.oid = k.confrelid
    JOIN pg_class c ON c.oid = k.conrelid
    WHERE k.contype = 'f' AND k.conparentid = 0
      AND k.connamespace = 'public'::regnamespace AND p.relname::text = ANY(${PARENTS})`);
  const indexes = await db.$queryRaw<{ table: string; column: string }[]>(Prisma.sql`
    SELECT DISTINCT c.relname::text AS "table", a.attname::text AS "column"
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid AND c.relnamespace = 'public'::regnamespace
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]`);
  const indexed = new Set(indexes.map(key));

  const byParent = new Map<string, CatalogEdge[]>();
  const add = (reference: TrashReference) => {
    const list = byParent.get(reference.parent) ?? [];
    list.push({ ...reference, indexed: indexed.has(key(reference)) });
    byParent.set(reference.parent, list);
  };
  TRASH_REFERENCES.forEach(add);
  const declared = new Set(TRASH_REFERENCES.map((r) => `${r.parent}<${key(r)}`));
  for (const { parent, table, column } of keys) {
    if (!column) throw new Error(`Foreign key ${table} → ${parent} does not point at "id": the bin cannot check it.`);
    const reference: TrashReference = { parent, table, column, kind: 'block' };
    const id = `${parent}<${key(reference)}`;
    if (declared.has(id)) continue;
    declared.add(id);
    add(reference);
  }
  return { byParent };
}

/**
 * Looks at the items and everything that hangs from them. With `lock` (inside
 * the deleting transaction) the rows stay locked, so nobody can restore the item
 * or start using it between the check and the DELETE.
 */
export async function inspectTrash(
  db: TrashDb,
  type: TrashType,
  storeId: number,
  ids: readonly number[],
  options: { readonly lock?: boolean; readonly catalog?: TrashCatalog } = {},
): Promise<TrashInspection> {
  const definition = TRASH_DEFINITIONS[type];
  const forUpdate = options.lock ? Prisma.sql` FOR UPDATE` : Prisma.empty;
  const catalog = options.catalog ?? (await readTrashCatalog(db));
  const found = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
    SELECT t.id FROM ${quoted(definition.table)} t
    WHERE t.id = ANY(${[...ids]}::int[]) AND ${definition.inTrash(storeId)}
    ORDER BY t.id${forUpdate}`);
  const present = new Set(found.map((row) => row.id));
  const blocked = new Map<number, string>();
  const alive = () => [...present].filter((id) => !blocked.has(id));

  for (const guard of definition.guards ?? []) {
    const rows = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
      SELECT t.id FROM ${quoted(definition.table)} t
      WHERE t.id = ANY(${alive()}::int[]) AND ${guard.when(storeId)}`);
    for (const row of rows) blocked.set(row.id, guard.reason);
  }

  // table → its rows → the item each one belongs to.
  const owners = new Map<string, Map<number, number>>([
    [definition.table, new Map(alive().map((id) => [id, id]))],
  ]);
  const queue: { table: string; ids: number[] }[] = [{ table: definition.table, ids: alive() }];
  const blocks: { edge: CatalogEdge; ids: number[] }[] = [];
  while (queue.length) {
    const { table, ids: parents } = queue.shift()!;
    if (!parents.length) continue;
    const rootOf = owners.get(table)!;
    for (const edge of catalog.byParent.get(table) ?? []) {
      if (edge.kind === 'block') blocks.push({ edge, ids: parents });
      // Rows nobody points at are deleted by their column, without loading them.
      if (edge.kind !== 'own' || !catalog.byParent.has(edge.table)) continue;
      const children = await db.$queryRaw<{ id: number; parent: number }[]>(Prisma.sql`
        SELECT c.id, c.${quoted(edge.column)} AS parent FROM ${quoted(edge.table)} c
        WHERE c.${quoted(edge.column)} = ANY(${parents}::int[])${condition(edge)}
        ORDER BY c.id${forUpdate}`);
      const known = owners.get(edge.table) ?? new Map<number, number>();
      owners.set(edge.table, known);
      const fresh = children.filter((child) => !known.has(child.id));
      for (const child of fresh) known.set(child.id, rootOf.get(child.parent)!);
      queue.push({ table: edge.table, ids: fresh.map((child) => child.id) });
    }
  }

  // Indexed references first: a blocked item skips the ones that need a full scan.
  const reasons = new Map<number, Set<string>>();
  for (const indexed of [true, false]) {
    const pending = blocks
      .filter(({ edge }) => edge.indexed === indexed)
      .map(({ edge, ids: parents }) => ({
        edge,
        ids: parents.filter((id) => !blocked.has(owners.get(edge.parent)!.get(id)!)),
      }))
      .filter(({ ids: parents }) => parents.length > 0);
    for (let start = 0; start < pending.length; start += CHUNK) {
      const chunk = pending.slice(start, start + CHUNK);
      const hits = await db.$queryRaw<{ edge: number; parent: number }[]>(
        Prisma.join(
          chunk.map(({ edge, ids: parents }, index) => Prisma.sql`
            (SELECT DISTINCT ${index}::int AS edge, c.${quoted(edge.column)}::int AS parent
             FROM ${quoted(edge.table)} c
             WHERE c.${quoted(edge.column)} = ANY(${parents}::int[])${condition(edge)})`),
          ' UNION ALL ',
        ),
      );
      for (const hit of hits) {
        const { edge } = chunk[hit.edge];
        const root = owners.get(edge.parent)!.get(hit.parent)!;
        reasons.set(root, (reasons.get(root) ?? new Set()).add(reasonOf(edge.table)));
      }
    }
    for (const [root, list] of reasons) blocked.set(root, blockedSentence(list));
  }

  return {
    blocked,
    present,
    rows: new Map([...owners].map(([table, rows]) => [table, [...rows.keys()]])),
    edges: catalog,
  };
}

/**
 * Deletes what {@link inspectTrash} found, children first. Only for an
 * inspection made with `lock` in the same transaction and with nothing blocked.
 */
export async function deleteInspected(db: TrashDb, inspection: TrashInspection): Promise<void> {
  if (inspection.blocked.size) throw new Error('A blocked item cannot be deleted.');
  const { rows, edges } = inspection;
  const edgesOf = (kind: TrashReference['kind']) =>
    [...rows].flatMap(([table, ids]) =>
      ids.length ? (edges.byParent.get(table) ?? []).filter((e) => e.kind === kind).map((edge) => ({ edge, ids })) : [],
    );

  for (const { edge, ids } of edgesOf('unlink')) {
    await db.$executeRaw(Prisma.sql`
      UPDATE ${quoted(edge.table)} AS c SET ${quoted(edge.column)} = NULL
      WHERE c.${quoted(edge.column)} = ANY(${[...ids]}::int[])${condition(edge)}`);
  }
  const own = edgesOf('own');
  for (const { edge, ids } of own.filter(({ edge }) => !rows.has(edge.table))) {
    await db.$executeRaw(Prisma.sql`
      DELETE FROM ${quoted(edge.table)} AS c
      WHERE c.${quoted(edge.column)} = ANY(${[...ids]}::int[])${condition(edge)}`);
  }
  // A table goes once no other pending table points at it.
  const pending = new Set(rows.keys());
  while (pending.size) {
    const next = [...pending].find(
      (table) => !own.some(({ edge }) => edge.parent === table && edge.table !== table && pending.has(edge.table)),
    );
    if (!next) throw new Error(`Circular ownership between ${[...pending].join(', ')}.`);
    pending.delete(next);
    const ids = rows.get(next)!;
    if (!ids.length) continue;
    await db.$executeRaw(Prisma.sql`DELETE FROM ${quoted(next)} WHERE id = ANY(${[...ids]}::int[])`);
  }
}
