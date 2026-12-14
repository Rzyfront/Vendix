import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MenusService } from '../../menus/menus.service';
import { MenuSectionsService } from '../../menus/menu-sections.service';
import { ProductsService } from '../../products/products.service';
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
import { hasBulkImportPermission } from '../services/bulk-import-permissions';

/** Creating what the file references needs the same permissions as the native flow. */
const MENU_CREATE_PERMISSION = 'store:menus:create';
const PRODUCT_CREATE_PERMISSION = 'store:products:create';

/**
 * F2: los servicios de menús devuelven el registro de Prisma, cuyo `id` está
 * tipado como opcional en el cliente del store. Se normaliza aquí para no
 * propagar `undefined` a `createSection` / `addItem` (que exigen number).
 */
function requireNumericId(value: number | undefined | null, label: string): number {
  const id = Number(value);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(`El servicio no devolvió el identificador del ${label}.`);
  }
  return id;
}

/**
 * Records this writer created for one row besides the section item itself
 * (universal importer, D2): the row that first needed a menu, a section or a
 * new dish reports its id, so its undo can withdraw it. Rows that reuse a
 * record created earlier in the session report nothing for it, except when
 * the row that created it failed afterwards: then the next created row of the
 * page that reuses it reports it, so no created record is left without undo.
 */
export interface MenuItemCollateralIds {
  menu_id?: number;
  section_id?: number;
  product_id?: number;
}

/** Row result of this writer: the shared shape plus the additive collaterals. */
export interface MenuItemsApplyRowResult extends BulkImportApplyRowResult {
  /**
   * Present on `created` rows that created something along the way. With
   * `report_unclaimed_collateral`, also on a `failed` row for what it created
   * and no created row of the page claimed.
   */
  collateral?: MenuItemCollateralIds;
}

/**
 * Apply options of this writer. `report_unclaimed_collateral` (universal
 * importer only; the legacy apply never sets it, so its output is unchanged)
 * reports on each failed row the records it created that no created row of
 * the page reused, so the importer can still attach them to the run's undo.
 */
export interface MenuItemsApplyOptions extends BulkImportApplyOptions {
  report_unclaimed_collateral?: boolean;
}

/**
 * Menu items & sections bulk import handler (F2).
 *
 * Validates dishes, sections and menus with the exact same rules as
 * `MenuSectionsService.addItem` (rejects lodging units and non-sellable pure
 * ingredients; prevents duplicates per section). Creates missing menus/sections
 * on apply via `MenusService` / `MenuSectionsService`, and only creates missing
 * dishes in `products` when explicitly authorized via `create_missing_dishes: true`.
 */
@Injectable()
export class MenuItemsBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'menu_items' as const;
  readonly defaultUploadType = 'menu_items' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/menu-items/apply';
  readonly requiredPermission = 'store:menus:update';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly menusService: MenusService,
    private readonly menuSectionsService: MenuSectionsService,
    private readonly productsService: ProductsService,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  async dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    const allIssues: BulkImportRowIssue[] = [];
    const pendingDecisions: string[] = [];

    if (ctx.missing_required.length > 0 && ctx.raw_rows.length > 0) {
      allIssues.push({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message: `Faltan columnas obligatorias para platos: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    // Load store menus, sections, items and non-archived products once
    const [existingMenus, existingProducts] = await Promise.all([
      this.prisma.menus.findMany({
        include: {
          sections: {
            include: { items: { select: { product_id: true } } },
          },
        },
      }),
      this.prisma.products.findMany({
        where: { state: { not: 'archived' } },
        select: {
          id: true,
          name: true,
          sku: true,
          usage_nature: true,
          is_ingredient: true,
          is_sellable: true,
          lodging_unit_type: { select: { id: true } },
        },
      }),
    ]);

    const productBySku = new Map<string, (typeof existingProducts)[number]>();
    const productByName = new Map<string, (typeof existingProducts)[number]>();
    for (const p of existingProducts) {
      if (p.sku) productBySku.set(p.sku.trim().toLowerCase(), p);
      if (p.name) productByName.set(p.name.trim().toLowerCase(), p);
    }

    const existingMenuNames = new Set(
      existingMenus.map((menu) => menu.name.trim().toLowerCase()),
    );
    const canCreateMenus = hasBulkImportPermission(
      MENU_CREATE_PERMISSION,
      ctx.permissions,
    );
    const canCreateProducts = hasBulkImportPermission(
      PRODUCT_CREATE_PERMISSION,
      ctx.permissions,
    );

    const existingSectionItems = new Set<string>();
    for (const menu of existingMenus) {
      for (const sec of menu.sections) {
        for (const it of sec.items) {
          existingSectionItems.add(
            `${menu.name.trim().toLowerCase()}|${sec.name.trim().toLowerCase()}|${it.product_id}`,
          );
        }
      }
    }

    const seenInFile = new Set<string>();
    const preparedRows: BulkPreparedRow[] = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';

      const menuName = (
        m['menu_name'] ||
        ctx.input.default_menu_name ||
        ''
      ).trim();
      const sectionName = (
        m['section_name'] ||
        ctx.input.default_section_name ||
        ''
      ).trim();
      const productName = (m['product_name'] || '').trim();
      const sku = (m['sku'] || '').trim();
      const basePrice = this.mapper.parseMoney(m['base_price']);
      const costPrice = m['cost_price']
        ? this.mapper.parseMoney(m['cost_price'])
        : null;
      const sortOrder = m['sort_order']
        ? this.mapper.parseInteger(m['sort_order'])
        : null;

      if (!menuName) {
        rowIssues.push({
          row: row.row_number,
          field: 'menu_name',
          code: 'MENU_NAME_REQUIRED',
          severity: 'error',
          message:
            'Falta el nombre del menú (incluye columna Menú o pasa default_menu_name).',
        });
      } else if (menuName.length > 100) {
        rowIssues.push({
          row: row.row_number,
          field: 'menu_name',
          code: 'MENU_NAME_TOO_LONG',
          severity: 'error',
          message: 'El nombre del menú no puede superar 100 caracteres.',
        });
      } else if (
        !existingMenuNames.has(menuName.toLowerCase()) &&
        !canCreateMenus
      ) {
        rowIssues.push({
          row: row.row_number,
          field: 'menu_name',
          code: 'MENU_CREATE_PERMISSION_REQUIRED',
          severity: 'error',
          message: `El menú "${menuName}" no existe y crearlo exige el permiso ${MENU_CREATE_PERMISSION}, que tu rol no tiene. Usa un menú existente o pide ese permiso.`,
        });
      }

      if (!sectionName) {
        rowIssues.push({
          row: row.row_number,
          field: 'section_name',
          code: 'SECTION_NAME_REQUIRED',
          severity: 'error',
          message:
            'Falta el nombre de la sección (incluye columna Sección o pasa default_section_name).',
        });
      } else if (sectionName.length > 100) {
        rowIssues.push({
          row: row.row_number,
          field: 'section_name',
          code: 'SECTION_NAME_TOO_LONG',
          severity: 'error',
          message: 'El nombre de la sección no puede superar 100 caracteres.',
        });
      }

      if (!productName && !sku) {
        rowIssues.push({
          row: row.row_number,
          field: 'product_name',
          code: 'DISH_REQUIRED',
          severity: 'error',
          message: 'Falta el nombre o SKU del plato.',
        });
      }

      // Resolve product
      const matchedProduct =
        (sku ? productBySku.get(sku.toLowerCase()) : undefined) ??
        (productName ? productByName.get(productName.toLowerCase()) : undefined);

      let willCreateProduct = false;
      if (matchedProduct) {
        if (matchedProduct.lodging_unit_type) {
          rowIssues.push({
            row: row.row_number,
            field: 'product_name',
            code: 'MENU_ITEM_LODGING_FORBIDDEN',
            severity: 'error',
            message: `"${matchedProduct.name}" es una unidad de hospedaje y no puede agregarse a un menú.`,
          });
        }
        const isPureIngredient =
          matchedProduct.usage_nature === 'ingredient' ||
          (matchedProduct.is_ingredient && !matchedProduct.is_sellable);
        if (isPureIngredient) {
          rowIssues.push({
            row: row.row_number,
            field: 'product_name',
            code: 'MENU_ITEM_NOT_SALE_NATURE',
            severity: 'error',
            message: `"${matchedProduct.name}" está marcado como insumo puro y no es vendible en menú.`,
          });
        }

        const dbKey = `${menuName.toLowerCase()}|${sectionName.toLowerCase()}|${matchedProduct.id}`;
        if (existingSectionItems.has(dbKey)) {
          if (ctx.input.uniqueness_rule === 'skip') {
            action = 'skip';
            rowIssues.push({
              row: row.row_number,
              field: 'product_name',
              code: 'MENU_SECTION_ITEM_DUP_SKIPPED',
              severity: 'warning',
              message: `"${matchedProduct.name}" ya está en "${menuName} / ${sectionName}"; omitido.`,
            });
          } else {
            rowIssues.push({
              row: row.row_number,
              field: 'product_name',
              code: 'MENU_SECTION_ITEM_DUP',
              severity: 'error',
              message: `"${matchedProduct.name}" ya existe en la sección "${sectionName}" del menú "${menuName}".`,
            });
          }
        }
      } else if (productName || sku) {
        if (ctx.input.create_missing_dishes) {
          if (!productName) {
            rowIssues.push({
              row: row.row_number,
              field: 'product_name',
              code: 'DISH_NAME_REQUIRED',
              severity: 'error',
              message: 'Para crear un plato nuevo se requiere su nombre.',
            });
          }
          if (basePrice === null || basePrice < 0) {
            rowIssues.push({
              row: row.row_number,
              field: 'base_price',
              code: 'DISH_PRICE_REQUIRED',
              severity: 'error',
              message:
                'El plato no existe en el catálogo; para crearlo automáticamente indica un precio válido (>= 0).',
            });
          } else if (!canCreateProducts) {
            rowIssues.push({
              row: row.row_number,
              field: 'product_name',
              code: 'PRODUCT_CREATE_PERMISSION_REQUIRED',
              severity: 'error',
              message: `El plato "${productName || sku}" no existe y crearlo exige el permiso ${PRODUCT_CREATE_PERMISSION}, que tu rol no tiene.`,
            });
          } else {
            willCreateProduct = true;
          }
        } else {
          rowIssues.push({
            row: row.row_number,
            field: 'product_name',
            code: 'PRODUCT_NOT_FOUND',
            severity: 'error',
            message: `No existe el plato "${productName || sku}" en el catálogo de productos. Créalo primero o activa create_missing_dishes=true (requiere columna Precio).`,
          });
        }
      }

      const fileKey = `${menuName.toLowerCase()}|${sectionName.toLowerCase()}|${(matchedProduct ? String(matchedProduct.id) : sku || productName).toLowerCase()}`;
      if (seenInFile.has(fileKey)) {
        if (ctx.input.uniqueness_rule === 'skip') {
          action = 'skip';
          rowIssues.push({
            row: row.row_number,
            code: 'DUPLICATE_IN_FILE_SKIPPED',
            severity: 'warning',
            message: `Plato duplicado en la misma sección "${sectionName}"; fila omitida.`,
          });
        } else {
          rowIssues.push({
            row: row.row_number,
            code: 'DUPLICATE_IN_FILE',
            severity: 'error',
            message: `Plato repetido dentro de la misma sección "${sectionName}" en el archivo.`,
          });
        }
      }
      seenInFile.add(fileKey);

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: row.row_number,
        data: {
          menu_name: menuName,
          section_name: sectionName,
          product_id: matchedProduct?.id ?? null,
          product_name: productName || matchedProduct?.name || '',
          sku: sku || matchedProduct?.sku || undefined,
          base_price: basePrice ?? undefined,
          cost_price: costPrice ?? undefined,
          description: m['description']?.trim() || undefined,
          sort_order: sortOrder !== null && sortOrder >= 0 ? sortOrder : undefined,
          will_create_product: willCreateProduct,
        },
        action,
        issues: rowIssues,
      });
    }

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: [],
      pending_decisions: pendingDecisions,
    };
  }

  async applyPage(
    _session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: MenuItemsApplyOptions,
  ): Promise<MenuItemsApplyRowResult[]> {
    const out: MenuItemsApplyRowResult[] = [];

    // Cache resolved menu IDs and section IDs across rows in the page
    const existingMenus = await this.prisma.menus.findMany({
      include: { sections: true },
    });
    const menuByName = new Map<string, number>();
    const sectionByKey = new Map<string, number>();
    for (const menu of existingMenus) {
      menuByName.set(menu.name.trim().toLowerCase(), menu.id);
      for (const sec of menu.sections) {
        sectionByKey.set(`${menu.id}|${sec.name.trim().toLowerCase()}`, sec.id);
      }
    }

    // One product per new dish across the whole session: rows of this page
    // share the map, and dishes created by earlier pages are found in the
    // catalog with the same sku-or-name match the dry-run uses.
    const dishIdByKey = rows.some(
      (r) => (r.data as Record<string, unknown>).will_create_product,
    )
      ? await this.loadDishIdsByKey()
      : new Map<string, number>();

    // Records created by a row that then failed: no undo item carries them,
    // so the next created row of this page that reuses them reports them.
    const unclaimed = {
      menu: new Set<number>(),
      section: new Set<number>(),
      product: new Set<number>(),
    };
    // Index of the failed result each held collateral belongs to: every
    // `holdUnclaimed` is immediately followed by that row's `out.push`.
    const held: [number, MenuItemCollateralIds][] = [];
    const holdUnclaimed = (c: MenuItemCollateralIds): void => {
      held.push([out.length, c]);
      if (c.menu_id) unclaimed.menu.add(c.menu_id);
      if (c.section_id) unclaimed.section.add(c.section_id);
      if (c.product_id) unclaimed.product.add(c.product_id);
    };

    for (const row of rows) {
      const d = row.data as Record<string, any>;
      const collateral: MenuItemCollateralIds = {};
      try {
        const menuKey = String(d.menu_name).trim().toLowerCase();
        let menuId = menuByName.get(menuKey) ?? 0;
        if (!menuId) {
          if (!hasBulkImportPermission(MENU_CREATE_PERMISSION)) {
            out.push({
              row: row.row_number,
              status: 'failed',
              code: 'MENU_CREATE_PERMISSION_REQUIRED',
              label: String(d.product_name ?? ''),
              message: `El menú "${d.menu_name}" no existe y crearlo exige el permiso ${MENU_CREATE_PERMISSION}.`,
            });
            continue;
          }
          const createdMenu = await this.menusService.create({
            name: d.menu_name,
            is_active: true,
          });
          menuId = requireNumericId(createdMenu?.id, 'menú');
          menuByName.set(menuKey, menuId);
          collateral.menu_id = menuId;
        }

        const secKey = `${menuId}|${String(d.section_name).trim().toLowerCase()}`;
        let sectionId = sectionByKey.get(secKey) ?? 0;
        if (!sectionId) {
          const createdSec = await this.menuSectionsService.createSection(
            menuId,
            { name: d.section_name },
          );
          sectionId = requireNumericId(createdSec?.id, 'sección del menú');
          sectionByKey.set(secKey, sectionId);
          collateral.section_id = sectionId;
        }

        let productId = d.product_id as number | null;
        const dishKey = dishLookupKey(d.sku, d.product_name);
        if (!productId && d.will_create_product && dishIdByKey.has(dishKey)) {
          productId = dishIdByKey.get(dishKey)!;
        }
        if (!productId && d.will_create_product) {
          if (!hasBulkImportPermission(PRODUCT_CREATE_PERMISSION)) {
            holdUnclaimed(collateral);
            out.push({
              row: row.row_number,
              status: 'failed',
              code: 'PRODUCT_CREATE_PERMISSION_REQUIRED',
              label: String(d.product_name ?? ''),
              message: `El plato "${d.product_name}" no existe y crearlo exige el permiso ${PRODUCT_CREATE_PERMISSION}.`,
            });
            continue;
          }
          const createdProd = await this.productsService.create({
            name: d.product_name,
            sku: d.sku,
            base_price: d.base_price,
            cost_price: d.cost_price,
            description: d.description,
            product_type: 'prepared' as any,
            is_sellable: true,
          } as any);
          productId = requireNumericId(createdProd?.id, 'plato');
          dishIdByKey.set(dishKey, productId);
          collateral.product_id = productId;
        }

        if (!productId) {
          holdUnclaimed(collateral);
          out.push({
            row: row.row_number,
            status: 'failed',
            label: d.product_name,
            message: 'No se encontró el producto para vincular al menú.',
          });
          continue;
        }

        const added = await this.menuSectionsService.addItem(menuId, sectionId, {
          product_id: productId,
          sort_order: d.sort_order,
        });
        if (unclaimed.menu.delete(menuId)) collateral.menu_id = menuId;
        if (unclaimed.section.delete(sectionId)) {
          collateral.section_id = sectionId;
        }
        if (unclaimed.product.delete(productId)) {
          collateral.product_id = productId;
        }
        out.push({
          row: row.row_number,
          status: 'created',
          id: added?.id ?? productId,
          label: `${d.menu_name} / ${d.section_name} / ${d.product_name}`,
          ...(Object.keys(collateral).length > 0 ? { collateral } : {}),
        });
      } catch (err: any) {
        holdUnclaimed(collateral);
        out.push({
          row: row.row_number,
          status: 'failed',
          label: String(d.product_name ?? ''),
          message:
            err?.response?.message ??
            err?.message ??
            'No se pudo agregar el plato al menú.',
        });
      }
    }

    if (options?.report_unclaimed_collateral) {
      for (const [index, c] of held) {
        const left: MenuItemCollateralIds = {};
        if (c.menu_id && unclaimed.menu.has(c.menu_id)) left.menu_id = c.menu_id;
        if (c.section_id && unclaimed.section.has(c.section_id)) {
          left.section_id = c.section_id;
        }
        if (c.product_id && unclaimed.product.has(c.product_id)) {
          left.product_id = c.product_id;
        }
        if (out[index] && Object.keys(left).length > 0) {
          out[index].collateral = left;
        }
      }
    }

    return out;
  }

  private async loadDishIdsByKey(): Promise<Map<string, number>> {
    const products = await this.prisma.products.findMany({
      where: { state: { not: 'archived' } },
      select: { id: true, name: true, sku: true },
    });
    const byKey = new Map<string, number>();
    for (const p of products) {
      if (p.sku) byKey.set(dishLookupKey(p.sku, p.name), p.id);
      if (p.name) byKey.set(dishLookupKey(undefined, p.name), p.id);
    }
    return byKey;
  }
}

/** `sku || name`, case-insensitive: the identity of a dish within a session. */
function dishLookupKey(sku: unknown, name: unknown): string {
  const skuKey = String(sku ?? '').trim().toLowerCase();
  if (skuKey) return `sku:${skuKey}`;
  return `name:${String(name ?? '').trim().toLowerCase()}`;
}
