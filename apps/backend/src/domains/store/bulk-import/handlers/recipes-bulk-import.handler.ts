import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RecipesService } from '../../recipes/recipes.service';
import {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportEntityHandler,
  BulkImportHandlerDryRunOutput,
  BulkImportRowIssue,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../bulk-import.types';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';

const YIELD_UNIT_RE = /^[\p{L}0-9_\-/().\s]+$/u;

interface GroupedRecipeDraft {
  key: string;
  first_row: number;
  product_id: number | null;
  product_variant_id: number | null;
  product_label: string;
  yield_quantity: number;
  yield_unit: string;
  waste_percent: number;
  preparation_notes?: string;
  items: Array<{
    row_number: number;
    component_product_id: number;
    quantity: number;
    waste_percent?: number;
    waste_mode?: 'percent' | 'absolute';
    waste_absolute?: number;
    is_optional?: boolean;
    notes?: string;
  }>;
  issues: BulkImportRowIssue[];
}

/**
 * Recipes + ingredients bulk import handler (F2).
 *
 * Groups flat ingredient rows by `(yield product, variant?)` and validates all
 * `RecipesService` invariants before applying:
 * - Yield product exists in store
 * - Variant required iff yield product has variants
 * - Components exist, quantity > 0, no self-reference, components have no variants
 * - No circular BOM dependency across existing + incoming recipes
 * Delegates persistence to `RecipesService.create` and `RecipesService.replaceItems`.
 */
@Injectable()
export class RecipesBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'recipes' as const;
  readonly defaultUploadType = 'recipes' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/recipes/apply';
  readonly requiredPermission = 'store:recipes:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly recipesService: RecipesService,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  async dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    const allIssues: BulkImportRowIssue[] = [];

    if (ctx.missing_required.length > 0 && ctx.raw_rows.length > 0) {
      allIssues.push({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message: `Faltan columnas obligatorias para recetas: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    const [products, existingRecipes] = await Promise.all([
      this.prisma.products.findMany({
        where: { state: { not: 'archived' } },
        select: {
          id: true,
          name: true,
          sku: true,
          product_variants: { select: { id: true, sku: true, name: true } },
        },
      }),
      this.prisma.recipes.findMany({
        select: {
          id: true,
          product_id: true,
          product_variant_id: true,
          items: { select: { component_product_id: true } },
        },
      }),
    ]);

    const productBySku = new Map<string, (typeof products)[number]>();
    const productByName = new Map<string, (typeof products)[number]>();
    for (const p of products) {
      if (p.sku) productBySku.set(p.sku.trim().toLowerCase(), p);
      if (p.name) productByName.set(p.name.trim().toLowerCase(), p);
    }

    const existingRecipeMap = new Map<string, number>();
    const bomGraph = new Map<number, Set<number>>();
    for (const r of existingRecipes) {
      existingRecipeMap.set(
        `${r.product_id}:${r.product_variant_id ?? 'base'}`,
        r.id,
      );
      const edges = bomGraph.get(r.product_id) ?? new Set<number>();
      for (const it of r.items) edges.add(it.component_product_id);
      bomGraph.set(r.product_id, edges);
    }

    // Group rows by recipe key
    const drafts = new Map<string, GroupedRecipeDraft>();
    const draftOrder: GroupedRecipeDraft[] = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const rSku = (m['recipe_product_sku'] || '').trim();
      const rName = (m['recipe_product_name'] || '').trim();
      const vSku = (m['variant_sku'] || '').trim();

      const yieldProduct =
        (rSku ? productBySku.get(rSku.toLowerCase()) : undefined) ??
        (rName ? productByName.get(rName.toLowerCase()) : undefined);

      const groupKey = `${(yieldProduct ? String(yieldProduct.id) : rSku || rName).toLowerCase()}|${vSku.toLowerCase()}`;
      let draft = drafts.get(groupKey);

      if (!draft) {
        const yieldQty = this.mapper.parseMoney(m['yield_quantity']) ?? 1;
        const yieldUnit = (m['yield_unit'] || 'porcion').trim();
        const wastePct = this.mapper.parseMoney(m['waste_percent']) ?? 0;

        let variantId: number | null = null;
        const headerIssues: BulkImportRowIssue[] = [];

        if (!yieldProduct) {
          headerIssues.push({
            row: row.row_number,
            field: 'recipe_product_name',
            code: 'RECIPE_YIELD_PRODUCT_NOT_FOUND',
            severity: 'error',
            message: `No se encontró el producto final "${rName || rSku}" en el catálogo.`,
          });
        } else {
          const hasVariants = yieldProduct.product_variants.length > 0;
          if (hasVariants) {
            if (!vSku) {
              headerIssues.push({
                row: row.row_number,
                field: 'variant_sku',
                code: 'RECIPE_VARIANT_REQUIRED',
                severity: 'error',
                message: `El producto "${yieldProduct.name}" tiene variantes; debes indicar sku_variante.`,
              });
            } else {
              const matchedVar = yieldProduct.product_variants.find(
                (v) =>
                  (v.sku && v.sku.trim().toLowerCase() === vSku.toLowerCase()) ||
                  (v.name && v.name.trim().toLowerCase() === vSku.toLowerCase()),
              );
              if (!matchedVar) {
                headerIssues.push({
                  row: row.row_number,
                  field: 'variant_sku',
                  code: 'RECIPE_VARIANT_MISMATCH',
                  severity: 'error',
                  message: `La variante "${vSku}" no pertenece al producto "${yieldProduct.name}".`,
                });
              } else {
                variantId = matchedVar.id;
              }
            }
          } else if (vSku) {
            headerIssues.push({
              row: row.row_number,
              field: 'variant_sku',
              code: 'RECIPE_VARIANT_MISMATCH',
              severity: 'error',
              message: `El producto "${yieldProduct.name}" no tiene variantes; quita sku_variante.`,
            });
          }
        }

        if (yieldQty <= 0) {
          headerIssues.push({
            row: row.row_number,
            field: 'yield_quantity',
            code: 'INVALID_YIELD_QUANTITY',
            severity: 'error',
            message: 'El rendimiento de la receta debe ser mayor que 0.',
          });
        }
        if (yieldUnit.length > 20 || !YIELD_UNIT_RE.test(yieldUnit)) {
          headerIssues.push({
            row: row.row_number,
            field: 'yield_unit',
            code: 'INVALID_YIELD_UNIT',
            severity: 'error',
            message: `Unidad de rendimiento inválida "${yieldUnit}".`,
          });
        }
        if (wastePct < 0 || wastePct > 100) {
          headerIssues.push({
            row: row.row_number,
            field: 'waste_percent',
            code: 'INVALID_WASTE_PERCENT',
            severity: 'error',
            message: 'La merma de la receta debe estar entre 0 y 100.',
          });
        }

        draft = {
          key: groupKey,
          first_row: row.row_number,
          product_id: yieldProduct?.id ?? null,
          product_variant_id: variantId,
          product_label: yieldProduct?.name ?? (rName || rSku),
          yield_quantity: yieldQty,
          yield_unit: yieldUnit,
          waste_percent: wastePct,
          preparation_notes: m['preparation_notes']?.trim() || undefined,
          items: [],
          issues: headerIssues,
        };
        drafts.set(groupKey, draft);
        draftOrder.push(draft);
      }

      // Validate ingredient component on this row
      const cSku = (m['component_sku'] || '').trim();
      const cName = (m['component_name'] || '').trim();
      const qty = this.mapper.parseMoney(m['quantity']);

      const component =
        (cSku ? productBySku.get(cSku.toLowerCase()) : undefined) ??
        (cName ? productByName.get(cName.toLowerCase()) : undefined);

      if (!component) {
        draft.issues.push({
          row: row.row_number,
          field: 'component_name',
          code: 'RECIPE_COMPONENT_NOT_FOUND',
          severity: 'error',
          message: `No se encontró el ingrediente/insumo "${cName || cSku}" en el catálogo.`,
        });
        continue;
      }

      if (qty === null || qty < 0.0001) {
        draft.issues.push({
          row: row.row_number,
          field: 'quantity',
          code: 'INVALID_INGREDIENT_QUANTITY',
          severity: 'error',
          message: `La cantidad del ingrediente "${component.name}" debe ser mayor o igual a 0.0001.`,
        });
        continue;
      }

      if (draft.product_id && component.id === draft.product_id) {
        draft.issues.push({
          row: row.row_number,
          field: 'component_name',
          code: 'RECIPE_SELF_REFERENCE',
          severity: 'error',
          message: `La receta "${draft.product_label}" no puede usarse a sí misma como ingrediente.`,
        });
        continue;
      }

      if (component.product_variants.length > 0) {
        draft.issues.push({
          row: row.row_number,
          field: 'component_name',
          code: 'RECIPE_COMPONENT_HAS_VARIANTS',
          severity: 'error',
          message: `El ingrediente "${component.name}" tiene variantes y no puede usarse como insumo de receta.`,
        });
        continue;
      }

      if (draft.items.some((i) => i.component_product_id === component.id)) {
        draft.issues.push({
          row: row.row_number,
          field: 'component_name',
          code: 'DUPLICATE_RECIPE_COMPONENT',
          severity: 'error',
          message: `El ingrediente "${component.name}" está repetido dentro de la receta "${draft.product_label}".`,
        });
        continue;
      }

      const compWaste = m['component_waste_percent']
        ? (this.mapper.parseMoney(m['component_waste_percent']) ?? 0)
        : undefined;
      const wasteMode =
        m['waste_mode']?.trim().toLowerCase() === 'absolute'
          ? 'absolute'
          : m['waste_mode']
            ? 'percent'
            : undefined;
      const wasteAbs = m['waste_absolute']
        ? (this.mapper.parseMoney(m['waste_absolute']) ?? undefined)
        : undefined;
      const isOptional = m['is_optional']
        ? (this.mapper.parseBoolean(m['is_optional']) ?? undefined)
        : undefined;

      draft.items.push({
        row_number: row.row_number,
        component_product_id: component.id,
        quantity: qty,
        waste_percent: compWaste,
        waste_mode: wasteMode,
        waste_absolute: wasteAbs,
        is_optional: isOptional,
        notes: m['notes']?.trim() || undefined,
      });
    }

    // Add incoming edges to BOM graph to detect cycles before writing anything
    for (const draft of draftOrder) {
      if (!draft.product_id) continue;
      const edges = bomGraph.get(draft.product_id) ?? new Set<number>();
      for (const it of draft.items) edges.add(it.component_product_id);
      bomGraph.set(draft.product_id, edges);
    }

    const preparedRows: BulkPreparedRow[] = [];
    for (const draft of draftOrder) {
      let action: BulkPreparedRow['action'] = 'create';
      let existingId: number | undefined;

      if (draft.items.length === 0) {
        draft.issues.push({
          row: draft.first_row,
          code: 'RECIPE_ITEMS_REQUIRED',
          severity: 'error',
          message: `La receta "${draft.product_label}" debe tener al menos un ingrediente válido.`,
        });
      }

      if (draft.product_id && this.hasCycle(draft.product_id, bomGraph)) {
        draft.issues.push({
          row: draft.first_row,
          code: 'RECIPE_CYCLE_DETECTED',
          severity: 'error',
          message: `La receta "${draft.product_label}" genera una dependencia circular entre ingredientes y recetas.`,
        });
      }

      if (draft.product_id) {
        const pairKey = `${draft.product_id}:${draft.product_variant_id ?? 'base'}`;
        const existingRecipeId = existingRecipeMap.get(pairKey);
        if (existingRecipeId) {
          if (
            ctx.input.mode === 'create' &&
            ctx.input.uniqueness_rule === 'reject'
          ) {
            draft.issues.push({
              row: draft.first_row,
              code: 'RECIPE_DUP_PRODUCT',
              severity: 'error',
              message: `Ya existe una receta para "${draft.product_label}". Usa mode="upsert" o "update" para reemplazar sus ingredientes.`,
            });
          } else if (
            ctx.input.mode === 'create' &&
            ctx.input.uniqueness_rule === 'skip'
          ) {
            action = 'skip';
            draft.issues.push({
              row: draft.first_row,
              code: 'RECIPE_EXISTS_SKIPPED',
              severity: 'warning',
              message: `La receta de "${draft.product_label}" ya existe; omitida.`,
            });
          } else {
            action = 'update';
            existingId = existingRecipeId;
          }
        } else if (ctx.input.mode === 'update') {
          draft.issues.push({
            row: draft.first_row,
            code: 'RECIPE_NOT_FOUND',
            severity: 'error',
            message: `No existe una receta previa para "${draft.product_label}" que actualizar.`,
          });
        }
      }

      if (draft.issues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      allIssues.push(...draft.issues);
      preparedRows.push({
        row_number: draft.first_row,
        data: {
          product_id: draft.product_id,
          product_variant_id: draft.product_variant_id ?? undefined,
          product_label: draft.product_label,
          yield_quantity: draft.yield_quantity,
          yield_unit: draft.yield_unit,
          waste_percent: draft.waste_percent,
          preparation_notes: draft.preparation_notes,
          items: draft.items.map((it) => ({
            component_product_id: it.component_product_id,
            quantity: it.quantity,
            ...(it.waste_percent !== undefined
              ? { waste_percent: it.waste_percent }
              : {}),
            ...(it.waste_mode ? { waste_mode: it.waste_mode } : {}),
            ...(it.waste_absolute !== undefined
              ? { waste_absolute: it.waste_absolute }
              : {}),
            ...(it.is_optional !== undefined
              ? { is_optional: it.is_optional }
              : {}),
            ...(it.notes ? { notes: it.notes } : {}),
          })),
        },
        action,
        existing_id: existingId,
        issues: draft.issues,
      });
    }

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: [],
      pending_decisions: [],
    };
  }

  async applyPage(
    _session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    _options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const out: BulkImportApplyRowResult[] = [];

    for (const row of rows) {
      const d = row.data as Record<string, any>;
      try {
        if (row.action === 'update' && row.existing_id) {
          await this.recipesService.replaceItems(row.existing_id, {
            items: d.items,
          });
          out.push({
            row: row.row_number,
            status: 'updated',
            id: row.existing_id,
            label: d.product_label,
          });
        } else {
          // Create inactive first, populate items, then activate if needed
          const created = await this.recipesService.create({
            product_id: d.product_id,
            product_variant_id: d.product_variant_id,
            yield_quantity: d.yield_quantity,
            yield_unit: d.yield_unit,
            waste_percent: d.waste_percent,
            preparation_notes: d.preparation_notes,
            is_active: false,
          } as any);
          await this.recipesService.replaceItems(created.id, {
            items: d.items,
          });
          await this.recipesService.update(created.id, {
            is_active: true,
          } as any);
          out.push({
            row: row.row_number,
            status: 'created',
            id: created.id,
            label: d.product_label,
          });
        }
      } catch (err: any) {
        out.push({
          row: row.row_number,
          status: 'failed',
          label: String(d.product_label ?? ''),
          message:
            err?.response?.message ??
            err?.message ??
            'No se pudo guardar la receta.',
        });
      }
    }

    return out;
  }

  private hasCycle(
    startId: number,
    graph: Map<number, Set<number>>,
  ): boolean {
    const visited = new Set<number>();
    const stack: number[] = Array.from(graph.get(startId) ?? []);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === startId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const next = graph.get(cur);
      if (next) {
        for (const n of next) stack.push(n);
      }
    }
    return false;
  }
}
