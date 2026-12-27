import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { uomRatio } from '../../../common/money-kernel/uom-conversion';
import { RecipesService } from '../../../domains/store/recipes/recipes.service';
import { CreateRecipeDto } from '../../../domains/store/recipes/dto';
import {
  approvedState,
  asideNote,
  bulkPreviewError,
  describeAside,
  INTERRUPTED,
  isRefusal,
  listLabels,
  MAX_BULK_ITEMS,
  notApplied,
  plural,
  quantityText,
  SetAside,
  toNumberOrNull,
  toolError,
} from './bulk-write.helpers';
import { readBack } from './read-back';
import {
  cleanString,
  describeError,
  toPositiveInt,
  toValidatedDto,
} from './tool-write-helpers';

/**
 * Varias recetas con sus ingredientes en UNA aprobación.
 *
 * Una receta entra completa o no entra: si un ingrediente es dudoso se aparta
 * la receta entera, porque a medias descontaría mal el inventario. La cantidad
 * se dicta en la unidad de la persona («medio kilo») y la tarjeta la muestra en
 * la del inventario, que es como se guarda.
 */

export interface BulkRecipeToolDeps {
  recipesService: RecipesService;
}

type Context = Awaited<
  ReturnType<RecipesService['loadBulkRecipeContextForAgent']>
>;
type Unit = Context['units'][number];

const LABEL = 'Recetas';
const DOMAIN = 'menus';
const DEFAULT_YIELD_UNIT = 'porción';

interface RecipeIngredient {
  productId: number;
  name: string;
  /** En la unidad de inventario del ingrediente. */
  quantity: number;
  unit: string;
  waste: number;
  /** Como lo dijo la persona, si hubo que convertirlo. */
  said: string | null;
}

/**
 * Cuándo salen los ingredientes del inventario: al vender el plato, al producir
 * su lote o nunca (esta tienda no manda ese tipo de producto a cocina).
 */
type ConsumedAt = 'sale' | 'production' | 'never';

interface RecipeLine {
  key: string;
  productId: number;
  variantId: number | null;
  label: string;
  yieldQuantity: number;
  yieldUnit: string;
  waste: number;
  notes: string | null;
  ingredients: RecipeIngredient[];
  consumedAt: ConsumedAt;
}

interface RecipePlan {
  lines: RecipeLine[];
  aside: Array<SetAside & { key?: string }>;
  /** Lo que cada receta saca del inventario, por `key`. */
  leaves: Map<string, StockLeaf[]>;
}

/** Producto que el plato gasta de verdad, ya abiertas sus sub-recetas. */
type StockLeaf = Pick<
  Context['products'][number],
  'id' | 'name' | 'is_batch_produced' | 'track_inventory'
>;

type PlanResult =
  | { ok: true; plan: RecipePlan }
  | { ok: false; message: string; nextStep?: string };

/** Lo que define la receta: se firma en la tarjeta y se compara al aprobar. */
interface RecipeShape {
  label: string;
  yields: number;
  ingredients: Array<[number, number]>;
}

const keyOf = (productId: number, variantId: number | null) =>
  `${productId}:${variantId ?? 0}`;

const CHECK_FIRST =
  'Las recetas sin confirmar pudieron quedar guardadas: pide mirarlas en la pantalla de Recetas y NO las vuelvas a proponer hasta saber cuáles faltan.';

const shapeOf = (line: RecipeLine): RecipeShape => ({
  label: line.label,
  yields: line.yieldQuantity,
  ingredients: line.ingredients.map((row) => [row.productId, row.quantity]),
});

const sameShape = (
  a: Pick<RecipeShape, 'yields' | 'ingredients'>,
  b: Pick<RecipeShape, 'yields' | 'ingredients'>,
) => {
  const sorted = (rows: RecipeShape['ingredients']) =>
    [...rows].sort((x, y) => x[0] - y[0]);
  return (
    a.yields === b.yields &&
    JSON.stringify(sorted(a.ingredients)) ===
      JSON.stringify(sorted(b.ingredients))
  );
};

/** Lo que la persona puede cambiar en una receta y en sus ingredientes. */
const RECIPE_FIELDS = [
  'product_variant_id',
  'yield_quantity',
  'yield_unit',
  'waste_percent',
  'preparation_notes',
  'is_active',
  'code',
  'version',
  'status',
];
const ITEM_FIELDS = [
  'component_product_id',
  'quantity',
  'waste_percent',
  'waste_mode',
  'waste_absolute',
  'is_optional',
  'notes',
];

/**
 * Huella de la receta recién creada: si al deshacer es otra, alguien la editó y
 * se conserva.
 */
function fingerprint(recipe: Record<string, any>): string {
  const pick = (row: Record<string, any>, fields: string[]) =>
    fields.map((field) => String(row[field] ?? ''));
  return createHash('sha256')
    .update(
      JSON.stringify([
        pick(recipe, RECIPE_FIELDS),
        (recipe.items as any[])
          .map((row) => JSON.stringify(pick(row, ITEM_FIELDS)))
          .sort(),
      ]),
    )
    .digest('hex')
    .slice(0, 12);
}

const normalizeUnit = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.\s]/g, '');

/** Cómo lo dice la gente cuando no es el código ni el nombre del catálogo. */
const UNIT_ALIASES: Readonly<Record<string, string>> = {
  gr: 'g',
  grs: 'g',
  kilo: 'kg',
  lt: 'l',
  lts: 'l',
  cc: 'ml',
  und: 'unit',
  un: 'unit',
  u: 'unit',
};

function findUnit(units: readonly Unit[], said: string): Unit | undefined {
  const token = normalizeUnit(said);
  const candidates = new Set(
    [token, token.replace(/s$/, ''), token.replace(/es$/, '')].flatMap(
      (word) => [word, UNIT_ALIASES[word] ?? word],
    ),
  );
  return units.find(
    (unit) =>
      candidates.has(normalizeUnit(unit.code)) ||
      candidates.has(normalizeUnit(unit.name)),
  );
}

/** La cantidad en la unidad del inventario, o por qué no se puede saber. */
function toStockQuantity(
  product: Context['products'][number],
  quantity: number,
  said: string | undefined,
  units: readonly Unit[],
): { quantity: number; unit: string; said: string | null } | string {
  const stock = product.stock_uom;
  const stockUnit = stock?.code ?? product.stock_unit ?? 'unidad';
  let converted = quantity;
  if (said) {
    const unit = findUnit(units, said);
    if (!unit) return `no conozco la unidad «${said}» de ${product.name}`;
    // Sin unidad en su ficha, el inventario lo cuenta por unidades sueltas.
    const target =
      stock ?? findUnit(units, product.stock_unit ?? 'unit') ?? null;
    const ratio = target ? uomRatio(unit, target) : null;
    if (ratio === null) {
      return `${product.name} se guarda en ${stockUnit} y la cantidad viene en ${said}: no se puede convertir`;
    }
    converted = Number((quantity * ratio).toFixed(6));
  }
  if (!Number.isInteger(converted)) {
    return `la cantidad de ${product.name} da ${quantityText(converted)} ${stockUnit} y el inventario solo descuenta enteros`;
  }
  const spoken = said ? `${quantityText(quantity)} ${said}` : null;
  return {
    quantity: converted,
    unit: stockUnit,
    said:
      spoken && spoken !== `${quantityText(converted)} ${stockUnit}`
        ? spoken
        : null,
  };
}

/** ¿Alguno de los insumos termina usando el propio plato? */
function closesCycle(
  graph: ReadonlyMap<number, readonly number[]>,
  dish: number,
  components: readonly number[],
): boolean {
  const pending = [...components];
  const visited = new Set<number>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === dish) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(graph.get(current) ?? []));
  }
  return false;
}

/**
 * Dónde gasta sus ingredientes, según lo que hace la venta: la cocina solo usa
 * la receta de los «preparados», un producto por lotes la gasta al producirse y
 * fuera de restaurantes solo un combo descuenta lo que trae. `null`: con ese
 * tipo de producto la receta no serviría.
 */
function consumedAt(
  dish: Context['products'][number],
  isRestaurant: boolean,
): ConsumedAt | null {
  if (dish.is_batch_produced) return 'production';
  if (!isRestaurant && dish.is_combo) return 'sale';
  if (dish.product_type !== 'prepared') return null;
  return isRestaurant ? 'sale' : 'never';
}

/**
 * Lo que sale del inventario al gastar la receta. Una sub-receta se abre en sus
 * ingredientes, salvo la que se produce por lotes y tiene existencias propias.
 */
function stockLeaves(
  components: readonly number[],
  recipeOf: ReadonlyMap<number, readonly number[]>,
  productOf: ReadonlyMap<number, StockLeaf>,
): StockLeaf[] {
  const leaves = new Map<number, StockLeaf>();
  const visited = new Set<number>();
  const pending = [...components];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const product = productOf.get(id);
    const own = product?.is_batch_produced && product.track_inventory;
    const inner = recipeOf.get(id);
    if (inner?.length && !own) pending.push(...inner);
    else if (product) leaves.set(id, product);
  }
  return [...leaves.values()];
}

/** Ingredientes que se gastan sin que cambien sus existencias. */
function untracked(plan: RecipePlan, lines = plan.lines): string[] {
  const off = lines
    .flatMap((line) => plan.leaves.get(line.key) ?? [])
    .filter((leaf) => !leaf.track_inventory);
  return [...new Map(off.map((leaf) => [leaf.id, leaf.name])).values()].sort();
}

/** Qué le pasa al inventario, sin prometer descuentos que no ocurren. */
function stockEffect(plan: RecipePlan): string[] {
  const off = untracked(plan);
  const groupOf = (moment: ConsumedAt) =>
    plan.lines.filter(
      (line) =>
        line.consumedAt === moment &&
        (moment === 'never' ||
          plan.leaves.get(line.key)?.some((leaf) => leaf.track_inventory)),
    );
  const say = (lines: RecipeLine[], text: string, warn = '') => {
    if (!lines.length) return '';
    const which =
      lines.length < plan.lines.length
        ? `: ${listLabels(lines.map((line) => line.label))}`
        : '';
    return `${warn}${text}${which}.`;
  };
  return [
    say(
      groupOf('sale'),
      'Desde que se aprueben, vender el plato descuenta sus ingredientes del inventario',
    ),
    say(
      groupOf('production'),
      'Se producen por lotes: sus ingredientes se descuentan al producirlos',
    ),
    say(
      groupOf('never'),
      'En esta tienda, vender el plato no descuenta sus ingredientes',
      '⚠ ',
    ),
    off.length
      ? `⚠ No manejan inventario y sus existencias NO cambian: ${listLabels(off)}.`
      : '',
  ].filter(Boolean);
}

function planRecipe(
  context: Context,
  byId: ReadonlyMap<number, Context['products'][number]>,
  item: any,
): RecipeLine | (SetAside & { key?: string }) {
  const productId = toPositiveInt(item?.product_id);
  const variantId = toPositiveInt(item?.product_variant_id);
  const dish = productId ? byId.get(productId) : undefined;
  if (!productId || !dish) {
    return {
      label: `Producto ${item?.product_id ?? 'sin id'}`,
      reason: 'no se encontró en esta tienda',
    };
  }
  const key = keyOf(productId, variantId);
  const variant = dish.product_variants.find((row) => row.id === variantId);
  const label = variant
    ? `${dish.name} — ${variant.name ?? variant.sku ?? `variante ${variant.id}`}`
    : dish.name;
  const aside = (reason: string) => ({ key, label, reason });

  if (dish.state === 'archived') return aside('está archivado');
  if (variantId && !variant) {
    return aside(`la variante ${variantId} no es de este producto`);
  }
  if (dish.product_variants.length && !variant) {
    return aside(
      `falta decir de cuál variante es (${dish.product_variants
        .slice(0, 10)
        .map((row) => `${row.name ?? row.sku ?? 'variante'}, id ${row.id}`)
        .join('; ')})`,
    );
  }
  const existing = context.existing.find(
    (row) => keyOf(row.product_id, row.product_variant_id) === key,
  );
  if (existing) {
    return aside(
      existing.is_active === false
        ? 'ya tiene una receta desactivada: hay que reactivarla o editarla'
        : 'ya tiene receta: se edita con manage_recipe',
    );
  }
  const moment = consumedAt(dish, context.is_restaurant);
  if (!moment) {
    return aside(
      'no es un producto de tipo «preparado» ni se produce por lotes, y venderlo no descontaría sus ingredientes: primero cámbiale el tipo en su ficha',
    );
  }
  const yieldQuantity = toNumberOrNull(item.yield_quantity) ?? 1;
  if (yieldQuantity <= 0) return aside('el rendimiento debe ser mayor que cero');

  const asked: any[] = Array.isArray(item.ingredients) ? item.ingredients : [];
  if (!asked.length) return aside('no trae ingredientes');
  const ingredients: RecipeIngredient[] = [];
  const problems: string[] = [];
  for (const row of asked) {
    const component = byId.get(Number(row?.product_id));
    const quantity = toNumberOrNull(row?.quantity);
    if (!component) {
      problems.push(
        `el ingrediente ${row?.product_id ?? 'sin id'} no se encontró en esta tienda`,
      );
    } else if (component.id === productId) {
      problems.push('el plato no puede ser ingrediente de sí mismo');
    } else if (component.state === 'archived') {
      problems.push(`${component.name} está archivado`);
    } else if (component.product_variants.length) {
      problems.push(
        `${component.name} tiene variantes y no puede ser ingrediente`,
      );
    } else if (ingredients.some((entry) => entry.productId === component.id)) {
      problems.push(`${component.name} viene repetido`);
    } else if (quantity === null || quantity <= 0) {
      problems.push(`falta la cantidad de ${component.name}`);
    } else {
      const stock = toStockQuantity(
        component,
        quantity,
        cleanString(row.unit),
        context.units,
      );
      if (typeof stock === 'string') problems.push(stock);
      else {
        ingredients.push({
          productId: component.id,
          name: component.name,
          waste: toNumberOrNull(row.waste_percent) ?? 0,
          ...stock,
        });
      }
    }
  }
  if (problems.length) return aside(problems.join('; '));
  return {
    key,
    productId,
    variantId: variant ? variant.id : null,
    label,
    yieldQuantity,
    yieldUnit: cleanString(item.yield_unit) ?? DEFAULT_YIELD_UNIT,
    waste: toNumberOrNull(item.waste_percent) ?? 0,
    notes: cleanString(item.preparation_notes) ?? null,
    ingredients,
    consumedAt: moment,
  };
}

function toDto(line: RecipeLine) {
  return toValidatedDto(CreateRecipeDto, {
    product_id: line.productId,
    ...(line.variantId && { product_variant_id: line.variantId }),
    yield_quantity: line.yieldQuantity,
    yield_unit: line.yieldUnit,
    waste_percent: line.waste,
    ...(line.notes && { preparation_notes: line.notes }),
  });
}

/** Deja solo las recetas que siguen como las mostró la tarjeta. */
function keepApproved(
  plan: RecipePlan,
  approved: Record<string, RecipeShape>,
): void {
  plan.lines = plan.lines.filter((line) => {
    const shown = approved[line.key];
    if (shown && sameShape(shown, shapeOf(line))) return true;
    plan.aside.push({
      key: line.key,
      label: line.label,
      reason:
        'cambió después de aprobar: la unidad de algún ingrediente ya no es la de la tarjeta',
    });
    return false;
  });
}

export function createBulkRecipeTools(
  deps: BulkRecipeToolDeps,
): RegisteredTool[] {
  const { recipesService } = deps;

  async function resolvePlan(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<PlanResult> {
    const fail = (message: string, nextStep?: string): PlanResult => ({
      ok: false,
      message,
      nextStep,
    });
    if (!storeId) {
      return fail(
        'Sin tienda en contexto: las recetas se crean siempre dentro de una tienda.',
      );
    }
    const items: any[] = Array.isArray(args.items) ? args.items : [];
    if (!items.length) return fail('Falta la lista de recetas en items.');
    const lines = items.reduce(
      (sum, item) =>
        sum + (Array.isArray(item?.ingredients) ? item.ingredients.length : 0),
      0,
    );
    if (items.length > MAX_BULK_ITEMS || lines > MAX_BULK_ITEMS) {
      return fail(
        `Caben hasta ${MAX_BULK_ITEMS} ingredientes por aprobación, sumando todas las recetas, y llegaron ${Math.max(lines, items.length)}.`,
        'Parte la lista en grupos de recetas completas y propón el primero.',
      );
    }
    const ids = [
      ...new Set(
        items
          .flatMap((item) => [
            item?.product_id,
            ...(Array.isArray(item?.ingredients) ? item.ingredients : []).map(
              (row: any) => row?.product_id,
            ),
          ])
          .map(toPositiveInt)
          .filter((id): id is number => id !== null),
      ),
    ];
    const context = await recipesService.loadBulkRecipeContextForAgent(ids);
    const byId = new Map<number, any>(
      context.products.map((row) => [row.id, row]),
    );

    const plan: RecipePlan = { lines: [], aside: [], leaves: new Map() };
    const graph = new Map<number, readonly number[]>(
      context.sub_recipes.map((recipe) => [
        recipe.product_id,
        recipe.items.map((row) => row.component_product_id),
      ]),
    );
    for (const item of items) {
      const outcome = planRecipe(context, byId, item);
      if ('reason' in outcome) {
        plan.aside.push(outcome);
        continue;
      }
      const { key, label } = outcome;
      if (plan.lines.some((line) => line.key === key)) {
        plan.aside.push({ key, label, reason: 'viene repetida en la lista' });
        continue;
      }
      const components = outcome.ingredients.map((row) => row.productId);
      if (closesCycle(graph, outcome.productId, components)) {
        plan.aside.push({
          key,
          label,
          reason: 'uno de sus ingredientes ya se prepara con este mismo plato',
        });
        continue;
      }
      const checked = toDto(outcome);
      if (!checked.ok) {
        plan.aside.push({ key, label, reason: checked.message });
        continue;
      }
      if (!outcome.variantId) graph.set(outcome.productId, components);
      plan.lines.push(outcome);
    }
    // Repetida con datos distintos: no se adivina cuál de las dos vale.
    const repeated = new Set(
      plan.aside
        .filter((row) => row.reason === 'viene repetida en la lista')
        .map((row) => row.key),
    );
    plan.lines = plan.lines.filter((line) => !repeated.has(line.key));

    // Con la lista ya definitiva: una receta de aquí puede ser insumo de otra.
    const recipeOf = new Map<number, readonly number[]>([
      ...context.sub_recipes.map(
        (recipe) =>
          [
            recipe.product_id,
            recipe.items.map((row) => row.component_product_id),
          ] as const,
      ),
      ...plan.lines
        .filter((line) => !line.variantId)
        .map(
          (line) =>
            [
              line.productId,
              line.ingredients.map((row) => row.productId),
            ] as const,
        ),
    ]);
    const productOf = new Map<number, StockLeaf>(
      [
        ...context.sub_recipes.flatMap((recipe) =>
          recipe.items.map((row) => row.component_product),
        ),
        ...context.products,
      ].map((row) => [row.id, row]),
    );
    for (const line of plan.lines) {
      const components = line.ingredients.map((row) => row.productId);
      plan.leaves.set(line.key, stockLeaves(components, recipeOf, productOf));
    }

    if (!plan.lines.length) {
      return fail(
        `No hay ninguna receta para crear. ${describeAside(plan.aside)}.`,
        'Aclara estas dudas con la persona en un solo mensaje y vuelve a llamar una vez con la lista completa.',
      );
    }
    return { ok: true, plan };
  }

  function previewOf(plan: RecipePlan): ToolPreview {
    const recipes = plural(plan.lines.length, 'receta', 'recetas');
    const note = asideNote(plan.aside);
    const effect = stockEffect(plan);
    return {
      status:
        note || effect.some((text) => text.startsWith('⚠')) ? 'warning' : 'ok',
      target: recipes,
      label: `Crear ${recipes}`,
      changes: plan.lines.flatMap((line) => [
        {
          field: `recipe:${line.key}`,
          label: `Receta de ${line.label}`,
          from: null,
          to: [
            `Rinde ${quantityText(line.yieldQuantity)} ${line.yieldUnit}`,
            line.waste ? `merma ${quantityText(line.waste)} %` : '',
            line.notes ?? '',
          ]
            .filter(Boolean)
            .join(' · '),
        },
        ...line.ingredients.map((row) => ({
          field: `ingredient:${line.key}:${row.productId}`,
          label: `${line.label} · ${row.name}`,
          from: null,
          to: [
            `${quantityText(row.quantity)} ${row.unit}`,
            row.said ? `(${row.said})` : '',
            row.waste ? `· merma ${quantityText(row.waste)} %` : '',
          ]
            .filter(Boolean)
            .join(' '),
        })),
      ]),
      message: [
        `${recipes} con ${plural(
          plan.lines.reduce((sum, line) => sum + line.ingredients.length, 0),
          'ingrediente',
          'ingredientes',
        )}.`,
        ...effect,
        note,
      ]
        .filter(Boolean)
        .join(' '),
      domain: DOMAIN,
      affectedRecords: plan.lines.reduce(
        (sum, line) => sum + line.ingredients.length,
        0,
      ),
      approvedState: Object.fromEntries(
        plan.lines.map((line) => [line.key, shapeOf(line)]),
      ),
    };
  }

  /**
   * De las que se cayeron, las que sí alcanzaron a guardarse, por `key`. El plato
   * no tenía receta al empezar; si aparece una, tiene que ser la misma.
   */
  async function findSaved(lines: RecipeLine[]): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    try {
      const { existing } = await recipesService.loadBulkRecipeContextForAgent(
        lines.map((line) => line.productId),
      );
      for (const line of lines) {
        const row = existing.find(
          (entry) =>
            keyOf(entry.product_id, entry.product_variant_id) === line.key,
        );
        if (!row) continue;
        const saved = await recipesService.findOne(row.id);
        const shape = {
          yields: Number(saved.yield_quantity),
          ingredients: saved.items.map((item): [number, number] => [
            item.component_product_id,
            Number(item.quantity),
          ]),
        };
        if (sameShape(shape, shapeOf(line))) found.set(line.key, row.id);
      }
    } catch {
      // Tampoco se pudo leer: lo que falte sigue sin confirmar.
    }
    return found;
  }

  /** Cada receta se guarda completa o no se guarda; las demás siguen. */
  async function applyPlan(
    plan: RecipePlan,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const created: Array<{ id: number; line: RecipeLine }> = [];
    const failed: SetAside[] = [];
    // Una falla que no sea un rechazo pudo alcanzar a guardar.
    const fallen: Array<{ line: RecipeLine; reason: string }> = [];
    for (const line of plan.lines) {
      if (signal?.aborted) {
        failed.push({ label: line.label, reason: INTERRUPTED });
        continue;
      }
      try {
        const checked = toDto(line);
        if (!checked.ok) throw new BadRequestException(checked.message);
        const recipe = await recipesService.createWithItems(
          checked.dto,
          line.ingredients.map((row) => ({
            component_product_id: row.productId,
            quantity: row.quantity,
            waste_percent: row.waste,
          })),
        );
        created.push({ id: recipe.id, line });
      } catch (error) {
        const reason = describeError(error).message;
        if (isRefusal(error)) failed.push({ label: line.label, reason });
        else fallen.push({ line, reason });
      }
    }
    const unsure: SetAside[] = [];
    if (fallen.length) {
      const saved = await findSaved(fallen.map(({ line }) => line));
      for (const { line, reason } of fallen) {
        const id = saved.get(line.key);
        if (id) created.push({ id, line });
        else unsure.push({ label: line.label, reason });
      }
    }
    if (!created.length) {
      return unsure.length
        ? toolError(
            `No pude confirmar si se crearon ${plural(unsure.length, 'receta', 'recetas')}. ${describeAside(unsure)}.${failed.length ? ` No se crearon: ${describeAside(failed)}.` : ''}`,
            CHECK_FIRST,
          )
        : notApplied(
            `No se creó ninguna receta. ${describeAside(failed)}.`,
            'Explica la razón; no repitas la misma propuesta sin corregirla.',
          );
    }
    const recipes: Array<Record<string, unknown>> = [];
    const prints: Record<string, string> = {};
    for (const { id, line } of created) {
      recipes.push({
        recipe_id: id,
        plato: line.label,
        ...(await readBack(
          () => recipesService.findOne(id),
          (saved) => {
            prints[id] = fingerprint(saved);
            return {
              activa: saved.is_active,
              ingredientes: saved.items.map(
                (row) =>
                  `${row.component_product.name}: ${quantityText(Number(row.quantity))} ${row.component_product.stock_uom?.code ?? row.component_product.stock_unit ?? 'unidad'}`,
              ),
            };
          },
          'la pantalla de Recetas',
        )),
      });
    }
    const off = untracked(
      plan,
      created.map(({ line }) => line),
    );
    return JSON.stringify({
      // De primeros a propósito: `undo` los lee aunque la respuesta se recorte.
      recipe_ids: created.map(({ id }) => id),
      huellas: prints,
      summary: [
        `${created.length} de ${plural(plan.lines.length, 'receta quedó creada', 'recetas quedaron creadas')}`,
        failed.length ? `${failed.length} no se crearon` : '',
        unsure.length ? `${unsure.length} sin confirmar` : '',
        plan.aside.length ? `${plan.aside.length} se apartaron` : '',
      ]
        .filter(Boolean)
        .join('; ')
        .concat('.'),
      recetas: recipes,
      ...(off.length && {
        sin_inventario: `No manejan inventario y sus existencias NO cambian: ${listLabels(off)}. Dilo; si la persona quiere que cuenten, se carga su cantidad real con adjust_stock.`,
      }),
      ...(failed.length && { fallaron: describeAside(failed) }),
      ...(unsure.length && { sin_confirmar: describeAside(unsure) }),
      ...(plan.aside.length && { apartadas: describeAside(plan.aside) }),
      ...((failed.length || unsure.length || plan.aside.length) && {
        next_step: [
          failed.length || plan.aside.length
            ? 'Cuenta cuáles no quedaron y por qué. Si la persona lo corrige, llama otra vez SOLO con esas recetas.'
            : '',
          unsure.length ? CHECK_FIRST : '',
        ]
          .filter(Boolean)
          .join(' '),
      }),
    });
  }

  return [
    {
      name: 'create_recipes',
      version: '1',
      domain: DOMAIN,
      requiresConfirmation: true,
      description:
        'Crea varias recetas de una vez, cada una con sus ingredientes. Úsala para «móntame las recetas de estos platos» o cuando la persona dicta o pega varias. No la uses para cambiar, desactivar o borrar una receta que ya existe (manage_recipe), ni para un archivo de Excel (bulk_recipes). Requiere el product_id de cada plato y de cada ingrediente (find_products los trae todos juntos); los que no existan se crean antes. El plato debe ser de tipo preparado o de producción por lotes. Convierte sola la unidad: «0.5» con unit «kg» se guarda como 500 g. Devuelve cada receta como quedó; si un ingrediente es dudoso, aparta esa receta entera con su razón y crea las demás. Propónla como ÚNICO paso de propose_write_batch: así la tarjeta ofrece Deshacer.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BULK_ITEMS,
            description:
              'Las recetas; hasta 100 ingredientes sumando todas.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number', description: 'El plato.' },
                product_variant_id: {
                  type: 'number',
                  description: 'Obligatorio si el plato tiene variantes.',
                },
                yield_quantity: {
                  type: 'number',
                  description: 'Cuánto rinde (por defecto 1).',
                },
                yield_unit: {
                  type: 'string',
                  description: 'Por defecto «porción».',
                },
                waste_percent: {
                  type: 'number',
                  description: 'Merma de la receta, 0-100.',
                },
                preparation_notes: { type: 'string' },
                ingredients: {
                  type: 'array',
                  minItems: 1,
                  items: {
                    type: 'object',
                    properties: {
                      product_id: { type: 'number' },
                      quantity: { type: 'number' },
                      unit: {
                        type: 'string',
                        description:
                          'Unidad que dijo la persona: g, kg, lb, ml, L, unit… Si falta, la del inventario.',
                      },
                      waste_percent: { type: 'number' },
                    },
                    required: ['product_id', 'quantity'],
                  },
                },
              },
              required: ['product_id', 'ingredients'],
            },
          },
        },
        required: ['items'],
      },
      discovery: {
        examples: [
          {
            intent: 'Crear la receta de una limonada',
            arguments: {
              items: [
                {
                  product_id: 10,
                  ingredients: [
                    { product_id: 21, quantity: 2, unit: 'unit' },
                    { product_id: 22, quantity: 0.03, unit: 'kg' },
                  ],
                },
              ],
            },
          },
        ],
        dependencies: ['find_products'],
      },
      // Eliminar va incluido porque es lo que hace «Deshacer».
      requiredPermissions: ['store:recipes:create', 'store:recipes:delete'],
      preview: async (args, context): Promise<ToolPreview> => {
        const resolved = await resolvePlan(args, context.store_id);
        return resolved.ok
          ? previewOf(resolved.plan)
          : bulkPreviewError(
              LABEL,
              DOMAIN,
              [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            );
      },
      handler: async (args, context) => {
        try {
          const resolved = await resolvePlan(args, context.store_id);
          if (!resolved.ok) {
            return notApplied(resolved.message, resolved.nextStep);
          }
          const { plan } = resolved;
          const approved =
            approvedState<Record<string, RecipeShape>>(args);
          if (approved) keepApproved(plan, approved);
          if (!plan.lines.length) {
            return notApplied(
              `No se creó ninguna receta. ${describeAside(plan.aside)}.`,
              'Cuéntale a la persona qué cambió y propón de nuevo SOLO si lo pide.',
            );
          }
          return await applyPlan(plan, context.signal);
        } catch (error) {
          return toolError(
            `No se pudieron crear las recetas: ${describeError(error).message}`,
            'Comprueba cuáles alcanzaron a crearse antes de volver a proponer.',
          );
        }
      },
      compensate: {
        label: 'Eliminar las recetas creadas',
        capture: async () => ({ delete_created: true }),
        undo: async ({ handlerOutput }) => {
          const ids = (
            /"recipe_ids":\[([\d,]+)\]/.exec(handlerOutput)?.[1] ?? ''
          )
            .split(',')
            .filter(Boolean)
            .map(Number);
          const prints: Record<string, string> = JSON.parse(
            /"huellas":(\{[^}]*\})/.exec(handlerOutput)?.[1] ?? '{}',
          );
          let removed = 0;
          const kept: string[] = [];
          for (const id of ids) {
            let label = `receta ${id}`;
            try {
              const recipe = await recipesService.findOne(id);
              label = recipe.product?.name ?? label;
              if (prints[id] !== fingerprint(recipe)) {
                kept.push(
                  prints[id]
                    ? `${label} (la editaron después)`
                    : `${label} (no pude comprobar si la editaron)`,
                );
                continue;
              }
              await recipesService.hardDelete(id);
              removed += 1;
            } catch (error) {
              kept.push(`${label} (${describeError(error).message})`);
            }
          }
          if (!removed) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              `No eliminé ninguna receta: ${kept.join('; ') || 'ya no existen'}.`,
            );
          }
          return `${plural(removed, 'receta eliminada', 'recetas eliminadas')}.${kept.length ? ` Siguen: ${kept.join('; ')}.` : ''}`;
        },
      },
    },
  ];
}
