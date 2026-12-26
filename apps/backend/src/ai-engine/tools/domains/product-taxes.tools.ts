import { randomUUID } from 'crypto';
import type { OfficialFiscalQueryService } from '../../../domains/store/official-fiscal/official-fiscal-query.service';
import {
  TAX_CONFIDENCES,
  taxTokens,
  type TaxConfidence,
} from '../../../domains/store/products/tax-review/product-tax-match.util';
import {
  canApproveTaxesInContext,
  TAX_APPROVE_PERMISSION,
} from '../../../domains/store/products/tax-review/product-tax-approval';
import {
  taxFingerprint,
  taxStateOf,
} from '../../../domains/store/products/tax-review/product-tax-plan.util';
import { describeProductTaxState } from '../../../domains/store/products/services/product-tax-change.util';
import { readBack } from './read-back';
import {
  isTaxBatchId,
  type ProductTaxReviewService,
} from '../../../domains/store/products/tax-review/product-tax-review.service';
import {
  NOT_VAT_RESPONSIBLE,
  type ProductTaxChange,
  type ProductTaxReviewItem,
  TAX_REVIEW_MAX_PRODUCTS,
  TAX_REVIEW_SALES_DAYS,
  type TaxProposalInput,
  type TaxReviewResult,
} from '../../../domains/store/products/tax-review/product-tax-review.types';
import {
  APPROVED_STATE_ARG,
  type RegisteredTool,
  type ToolPreview,
} from '../interfaces/tool.interface';
import { cleanString, describeError, toPositiveInt } from './tool-write-helpers';

/**
 * QUI-1209 — Vex y los impuestos de los productos.
 *
 * `review_product_taxes` compara con la tabla oficial (QUI-1208) y devuelve los
 * `batch_steps` de UNA tarjeta: un paso por categoría oficial, con su casilla,
 * así la persona aprueba todo, una parte o nada. Lo dudoso nunca entra a los
 * pasos, y `assign_product_taxes` lo vuelve a comprobar al aplicar.
 */
export interface ProductTaxToolDeps {
  taxReview: ProductTaxReviewService;
  officialFiscal: OfficialFiscalQueryService;
}

const ASSIGN_PRODUCT_TAXES = 'assign_product_taxes';
const REVIEW_PAGE = 50;
const ASK_APPROVER =
  'Esta persona no puede aprobar cambios de impuestos: no propongas la tarjeta. Cuéntale lo que encontraste y dile que solo el dueño o el contador pueden aprobarlos.';
const PAST_SALES_NOTE =
  'Las facturas ya emitidas no cambian: el impuesto nuevo rige para las ventas siguientes.';
const EMPTY_TABLE =
  'Vendix todavía no ha publicado la tabla oficial de impuestos, así que no puedo proponer cambios. Por ahora se asignan en cada producto, y la duda la resuelve el contador.';

const toolError = (error: string, next_step?: string) =>
  JSON.stringify({ error, ...(next_step && { next_step }) });

const NOT_FRANCHISE_HELP =
  'true solo si la persona dijo que su negocio NO opera bajo franquicia.';

const plural = (count: number) =>
  `${count} ${count === 1 ? 'producto' : 'productos'}`;

export function createProductTaxTools({
  taxReview,
  officialFiscal,
}: ProductTaxToolDeps): RegisteredTool[] {
  return [
    {
      name: 'get_official_tax_table',
      version: '1',
      domain: 'products',
      readOnly: true,
      // El mismo permiso que pide la consulta de la tabla en la web.
      requiredPermissions: ['store:taxes:read'],
      description:
        'Consulta la tabla oficial de impuestos de Colombia: tarifas, categorías de producto, norma y condición. Úsala para «¿qué IVA lleva el queso?», «¿excluido y exento son lo mismo?» o para elegir un fiscal_category_code. No la uses para ver qué impuesto tienen los productos de la tienda (review_product_taxes). No tiene requisitos. Devuelve, con query, el detalle de lo que coincide; sin query, el índice de categorías.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Producto o categoría, en palabras sueltas: «queso».',
          },
          include_documents: {
            type: 'boolean',
            description: 'true para listar también los documentos oficiales.',
          },
        },
      },
      discovery: {
        synonyms: [
          'qué IVA lleva',
          'tabla oficial de impuestos',
          'excluido o exento',
          'tarifa de IVA de un producto',
          'impuesto al consumo',
          'norma del IVA',
        ],
      },
      handler: async (args) => {
        const [table, documents] = await Promise.all([
          officialFiscal.getTable(),
          args.include_documents === true
            ? officialFiscal.listDocuments()
            : Promise.resolve(null),
        ]);
        const docs = documents && {
          documents: documents.map(({ title, source, year }) => ({
            title,
            source,
            year,
          })),
        };
        if (!table.categories.length) {
          return JSON.stringify({ summary: EMPTY_TABLE, data: { ...docs } });
        }
        const words = taxTokens(cleanString(args.query));
        const matches = words.length
          ? table.categories.filter(({ category }) => {
              const known = new Set(
                [category.name, ...category.data.examples].flatMap(taxTokens),
              );
              return words.some((word) => known.has(word));
            })
          : [];
        return JSON.stringify({
          summary: words.length
            ? `${matches.length} categorías de la tabla oficial coinciden con «${args.query}».`
            : `La tabla oficial tiene ${table.categories.length} categorías vigentes.`,
          data: {
            rates: table.tax_rates.map(({ name, data, source_ref }) =>
              [name, data.detail, source_ref].filter(Boolean).join(' — '),
            ),
            ...(matches.length
              ? {
                  matches: matches.slice(0, 12).map(({ category, tax }) => ({
                    fiscal_category_code: category.code,
                    category: category.name,
                    tax: tax.name,
                    treatment: tax.data.treatment,
                    examples: category.data.examples,
                    condition: category.data.condition,
                    source: category.source_ref ?? tax.source_ref,
                  })),
                }
              : {
                  // Índice compacto: código | categoría | impuesto.
                  index: table.categories.map(
                    ({ category, tax }) =>
                      `${category.code} | ${category.name} | ${tax.name}`,
                  ),
                }),
            ...docs,
          },
          next_step:
            'Responde en lenguaje sencillo y nombra la norma. Excluido no causa IVA; exento es IVA 0 %. Si hay condición o duda, di que lo confirme el contador.',
        });
      },
    },
    {
      name: 'review_product_taxes',
      version: '1',
      domain: 'products',
      readOnly: true,
      requiredPermissions: ['store:products:read'],
      description: `Compara, SIN cambiar nada, el impuesto de los productos con la tabla oficial. Úsala para «revisa los lácteos» (search_terms con varias palabras) o todo el catálogo (de a ${REVIEW_PAGE}; sigue con after_id y el mismo batch_id). No la uses para consultar la norma (get_official_tax_table) ni para ver cambios ya hechos (list_product_tax_changes). No tiene requisitos. Devuelve los que no tienen impuesto, los que tienen uno que no corresponde, si el precio final cambia, los ya vendidos con el impuesto anterior y batch_steps para UNA tarjeta de propose_write_batch. Los de without_suggestion los puedes clasificar tú: vuelve a llamar con proposals y la categoría de la tabla; confidence «baja» si dudas. Lo que va para el contador no se cambia.`,
      parameters: {
        type: 'object',
        properties: {
          product_ids: {
            type: 'array',
            items: { type: 'number' },
            description: `Productos a revisar (máximo ${TAX_REVIEW_MAX_PRODUCTS}). Omítelo para buscar o para todo el catálogo.`,
          },
          search_terms: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Palabras en el nombre o la categoría; basta con que coincida una. «Lácteos»: ["lácteos","leche","queso","yogur","kumis"].',
          },
          only_without_tax: {
            type: 'boolean',
            description: 'true para ver solo los que no tienen impuesto.',
          },
          proposals: {
            type: 'array',
            description:
              'Tu clasificación de productos concretos, para comprobarla. Revisa solo esos productos.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                fiscal_category_code: { type: 'string' },
                confidence: { type: 'string', enum: [...TAX_CONFIDENCES] },
                reason: { type: 'string', description: 'Motivo corto.' },
                condition_ok: {
                  type: 'boolean',
                  description:
                    'true solo si la persona confirmó categoría y condición.',
                },
                not_franchise: {
                  type: 'boolean',
                  description: NOT_FRANCHISE_HELP,
                },
              },
              required: ['product_id', 'fiscal_category_code', 'confidence'],
            },
          },
          after_id: {
            type: 'number',
            description: 'next_after_id de la página anterior.',
          },
          batch_id: {
            type: 'string',
            description:
              'batch_id de la página anterior, para que todo se apruebe y se deshaga junto.',
          },
          limit: {
            type: 'number',
            description: `Productos por página (1 a ${TAX_REVIEW_MAX_PRODUCTS}; por defecto ${REVIEW_PAGE}).`,
          },
        },
      },
      discovery: {
        synonyms: [
          'revisar impuestos del catálogo',
          'productos sin impuesto',
          'productos con IVA mal puesto',
          'analizar impuestos',
          'asignar impuestos a todos los productos',
          'corregir el IVA de los productos',
        ],
        dependencies: ['get_official_tax_table'],
      },
      handler: async (args) => {
        const proposals = readProposals(args.proposals);
        if (typeof proposals === 'string') return toolError(proposals);
        const product_ids = proposals.length
          ? proposals.map((row) => row.product_id)
          : readIds(args.product_ids);
        if (product_ids.length > TAX_REVIEW_MAX_PRODUCTS) {
          return toolError(
            `Se revisan máximo ${TAX_REVIEW_MAX_PRODUCTS} productos por llamada.`,
          );
        }
        // Una lista ilegible no puede convertirse en «todo el catálogo».
        if (Array.isArray(args.product_ids) && !product_ids.length) {
          return toolError('product_ids no trae ningún id válido.');
        }
        try {
          const result = await taxReview.review({
            product_ids,
            proposals,
            search_terms: Array.isArray(args.search_terms)
              ? args.search_terms.flatMap((term) => cleanString(term) ?? [])
              : [],
            only_without_tax: args.only_without_tax === true,
            after_id: toPositiveInt(args.after_id) ?? undefined,
            limit: product_ids.length || (toPositiveInt(args.limit) ?? REVIEW_PAGE),
          });
          if (result.official_table_empty) {
            return JSON.stringify({
              summary: EMPTY_TABLE,
              data: { total: result.total, batch_steps: [] },
            });
          }
          if (!result.items.length) {
            return JSON.stringify({
              summary: 'No hay productos que coincidan con esa búsqueda.',
              data: { total: 0, batch_steps: [] },
            });
          }
          return JSON.stringify(
            describeReview(
              result.items,
              result,
              isTaxBatchId(args.batch_id) ? args.batch_id : randomUUID(),
              canApproveTaxesInContext(),
            ),
          );
        } catch (error) {
          return toolError(
            `No se pudo revisar: ${describeError(error).message}`,
          );
        }
      },
    },
    {
      name: ASSIGN_PRODUCT_TAXES,
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      revalidatesRows: true,
      fiscalResponsibility: 'strict',
      requiredPermissions: [TAX_APPROVE_PERMISSION],
      description: `Asigna a varios productos (máximo ${TAX_REVIEW_MAX_PRODUCTS}) el impuesto que la tabla oficial da a UNA categoría, tras la aprobación. Úsala para «ponles a estos quesos el IVA que les toca». No la uses varias veces si hay varias categorías: propón los pasos de la revisión tal cual con propose_write_batch. Requiere haber llamado a review_product_taxes. Conserva si el impuesto va incluido en el precio o se suma. Devuelve lo cambiado y lo dudoso, que se aparta solo.`,
      parameters: {
        type: 'object',
        properties: {
          fiscal_category_code: {
            type: 'string',
            description: 'Código de la categoría en la tabla oficial.',
          },
          product_ids: { type: 'array', items: { type: 'number' } },
          confidence: {
            type: 'string',
            enum: ['alta', 'media'],
            description: 'La de la revisión. Con confianza baja no se cambia.',
          },
          reason: {
            type: 'string',
            description: 'Motivo corto; queda en el registro de cambios.',
          },
          condition_ok: {
            type: 'boolean',
            description:
              'true solo si la persona confirmó categoría y condición.',
          },
          not_franchise: { type: 'boolean', description: NOT_FRANCHISE_HELP },
          batch_id: {
            type: 'string',
            description: 'El de la revisión, para deshacer todo junto.',
          },
        },
        required: ['fiscal_category_code', 'product_ids', 'confidence'],
      },
      discovery: {
        synonyms: ['asignar impuesto', 'ponerle IVA', 'marcar como excluido'],
        dependencies: ['review_product_taxes'],
      },
      preview: async (args): Promise<ToolPreview> => {
        const plan = await planAssign(args);
        if (typeof plan === 'string') return previewError(plan);
        const [first] = plan.items;
        const { suggestion } = first;
        const aside = asideText(plan.aside);
        const priced = plan.items.filter((row) => row.change.price.changes);
        // Quien aprueba confirma la condición y lo que era dudoso: se le dice.
        const lowers = plan.items.some((row) => row.lowers);
        const confirms =
          first.condition_ok || (lowers && !!suggestion?.condition);
        const extra = (words: string[]) =>
          first.condition_ok && words.length
            ? `. Su nombre también dice «${words.join('», «')}»`
            : '';
        return {
          status: aside || priced.length || confirms ? 'warning' : 'ok',
          target:
            plan.items.length === 1 ? first.name : plural(plan.items.length),
          label: `${suggestion?.category}: ${suggestion?.tax} en ${plural(plan.items.length)}`,
          changes: plan.items.map(({ change, name_extra }) => ({
            field: `tax:${change.product_id}`,
            label: change.name,
            from: change.from,
            to: `${change.to}${extra(name_extra)}${
              change.price.changes ? `. ${change.price.text}` : ''
            }`,
          })),
          message: [
            `Confianza ${first.confidence}. Motivo: ${groupReason(plan.items)}`,
            priced.length
              ? `El precio final al cliente cambia en ${plural(priced.length)}.`
              : 'El precio final al cliente no cambia.',
            first.not_franchise &&
              'Al aprobar confirmas que tu negocio no opera bajo franquicia.',
            first.condition_ok &&
              `Al aprobar confirmas que ${plan.items.length === 1 ? 'es' : 'todos son'} «${suggestion?.category}».`,
            suggestion?.condition &&
              `${confirms ? 'Al aprobar confirmas que se cumple' : 'Condición'}: ${suggestion.condition}`,
            suggestion?.source && `Norma: ${suggestion.source}.`,
            PAST_SALES_NOTE,
            aside,
          ]
            .filter(Boolean)
            .join(' '),
          domain: 'products',
          approvedState: {
            items: Object.fromEntries(
              plan.items.map((item) => [
                String(item.product_id),
                approvedFingerprint(item),
              ]),
            ),
          },
          affectedRecords: plan.items.length,
        };
      },
      handler: async (args, context) => {
        try {
          const plan = await planAssign(args);
          if (typeof plan === 'string') return toolError(plan);
          // Solo lo que se vio en la tarjeta: si un producto o la tabla
          // cambiaron desde entonces, ese producto se aparta.
          const approved = readApproved(args[APPROVED_STATE_ARG]);
          const ready = plan.items.filter(
            (item) =>
              !approved ||
              approved[String(item.product_id)] === approvedFingerprint(item),
          );
          const moved = plan.items.length - ready.length;
          if (!ready.length) {
            return toolError(
              'No se cambió nada: los productos cambiaron después de revisarlos.',
              'Vuelve a llamar review_product_taxes y propón de nuevo.',
            );
          }
          const result = await taxReview.apply(
            ready.map(({ change }) => change),
            {
              via: 'vex',
              batch_id: isTaxBatchId(args.batch_id) ? args.batch_id : undefined,
              reason: groupReason(ready),
              signal: context.signal,
            },
          );
          const failures = result.results.filter(
            (row) => row.status === 'error' || row.status === 'skipped',
          );
          if (!result.applied) {
            return toolError(
              `No se cambió ningún impuesto: ${failures
                .slice(0, 5)
                .map((row) => `${row.name}: ${row.message}`)
                .join('; ')}`,
            );
          }
          const { suggestion } = ready[0];
          return JSON.stringify({
            summary: `${suggestion?.category}: ${plural(result.applied)} con ${suggestion?.tax}.`,
            data: {
              batch_id: result.batch_id,
              applied: result.applied,
              set_aside: moved + plan.aside.length,
              failed: failures.map((row) => ({
                product_id: row.product_id,
                name: row.name,
                message: row.message,
              })),
            },
            ...(await readTaxes(result.results)),
            note: `${PAST_SALES_NOTE} Se puede deshacer con revert_product_tax_changes.`,
          });
        } catch (error) {
          return toolError(
            `No se pudieron cambiar los impuestos: ${describeError(error).message}`,
          );
        }
      },
      compensate: {
        label: 'Volver a los impuestos anteriores',
        capture: async (args) => ({ product_ids: readIds(args.product_ids) }),
        undo: async ({ args, snapshot, handlerOutput, context }) => {
          const batch_id = isTaxBatchId(args.batch_id)
            ? args.batch_id
            : batchIdOf(handlerOutput);
          const { product_ids } = snapshot as { product_ids: number[] };
          const result = await taxReview.revertBatch(batch_id ?? '', {
            product_ids,
            signal: context.signal,
          });
          if (!result.applied) {
            throw new Error(
              result.results[0]?.message ??
                'Los impuestos ya no se pueden devolver desde aquí.',
            );
          }
          return revertSummary(result.applied, result.failed);
        },
      },
    },
    {
      name: 'list_product_tax_changes',
      version: '1',
      domain: 'products',
      readOnly: true,
      requiredPermissions: ['store:products:read'],
      description:
        'Muestra los últimos cambios de impuesto de los productos, hechos a mano, por Excel o con Vex. Úsala para «¿quién le cambió el IVA al queso?» o para encontrar el cambio que se quiere deshacer. No la uses para saber si el impuesto actual es correcto (review_product_taxes). No tiene requisitos. Devuelve quién aprobó, cuándo, el impuesto anterior y el nuevo, el motivo y el batch_id.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'Solo los cambios de este producto.',
          },
        },
      },
      discovery: {
        synonyms: [
          'historial de impuestos',
          'quién cambió el IVA',
          'cambios de impuesto de un producto',
        ],
      },
      handler: async (args) => {
        const batches = await taxReview.history({
          product_id: toPositiveInt(args.product_id) ?? undefined,
        });
        return JSON.stringify({
          summary: batches.length
            ? `${batches.length} cambios de impuesto recientes.`
            : 'No hay cambios de impuesto registrados.',
          data: {
            rows: batches.map(({ items, ...batch }) => ({
              ...batch,
              examples: items
                .slice(0, 3)
                .map((row) => `${row.name}: ${row.from} → ${row.to}`),
            })),
          },
        });
      },
    },
    {
      name: 'revert_product_tax_changes',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      requiredPermissions: [TAX_APPROVE_PERMISSION],
      description:
        'Deshace en bloque un cambio de impuestos ya aplicado y deja cada producto como estaba. Úsala para «devuelve los impuestos como estaban». No la uses para poner un impuesto distinto (assign_product_taxes). Requiere el batch_id de list_product_tax_changes. Devuelve los productos restaurados y los que no se tocaron porque cambiaron después.',
      parameters: {
        type: 'object',
        properties: {
          batch_id: { type: 'string' },
          product_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'Solo estos productos del cambio. Omítelo para todos.',
          },
        },
        required: ['batch_id'],
      },
      discovery: {
        synonyms: ['deshacer cambio de impuestos', 'devolver el IVA anterior'],
        dependencies: ['list_product_tax_changes'],
      },
      preview: async (args): Promise<ToolPreview> => {
        try {
          const { changes, skipped } = await taxReview.planRevert(
            String(args.batch_id ?? ''),
            readIds(args.product_ids),
          );
          const kept = skipped.filter((row) => row.status === 'skipped');
          if (!changes.length) {
            return previewError(
              (kept[0] ?? skipped[0])?.message ??
                'No hay nada que deshacer en ese cambio.',
            );
          }
          const priced = changes.filter((row) => row.price.changes).length;
          return {
            status: kept.length || priced ? 'warning' : 'ok',
            target: plural(changes.length),
            label: `Devolver el impuesto anterior de ${plural(changes.length)}`,
            changes: changes.map((change) => ({
              field: `tax:${change.product_id}`,
              label: change.name,
              from: change.from,
              to: change.to,
            })),
            message: [
              priced
                ? `El precio final al cliente cambia en ${plural(priced)}.`
                : 'El precio final al cliente no cambia.',
              PAST_SALES_NOTE,
              asideText(
                kept.map(({ name, message }) => ({
                  name,
                  message: message ?? '',
                })),
              ),
            ]
              .filter(Boolean)
              .join(' '),
            domain: 'products',
          };
        } catch (error) {
          return previewError(describeError(error).message);
        }
      },
      handler: async (args, context) => {
        try {
          const result = await taxReview.revertBatch(
            String(args.batch_id ?? ''),
            { product_ids: readIds(args.product_ids), signal: context.signal },
          );
          if (!result.applied) {
            return toolError(
              result.results[0]?.message ??
                'No hay nada que deshacer en ese cambio.',
            );
          }
          return JSON.stringify({
            summary: revertSummary(result.applied, result.failed),
            data: { applied: result.applied, not_changed: result.failed },
            ...(await readTaxes(result.results)),
          });
        } catch (error) {
          return toolError(describeError(error).message);
        }
      },
    },
  ];

  /** El impuesto guardado de los productos a los que sí se les aplicó. */
  function readTaxes(results: Array<{ product_id: number; status: string }>) {
    const ids = results
      .filter((row) => row.status === 'applied')
      .map((row) => row.product_id);
    return readBack(
      () => taxReview.loadProducts({ id: { in: ids } }),
      (products) => {
        const rows = products.map((product) => ({
          product_id: product.id,
          nombre: product.name,
          impuesto: describeProductTaxState(taxStateOf(product)),
        }));
        const counts: Record<string, number> = {};
        for (const row of rows) {
          counts[row.impuesto] = (counts[row.impuesto] ?? 0) + 1;
        }
        return {
          comprobados: rows.length,
          por_impuesto: counts,
          ejemplos: rows.slice(0, 10),
        };
      },
      'list_product_tax_changes',
    );
  }

  /** Lo que se puede cambiar y lo que se aparta; texto si no hay nada. */
  async function planAssign(
    args: Record<string, any>,
  ): Promise<
    | string
    | {
        items: Array<ProductTaxReviewItem & { change: ProductTaxChange }>;
        aside: Array<{ name: string; message: string }>;
      }
  > {
    const code = cleanString(args.fiscal_category_code);
    const ids = readIds(args.product_ids);
    if (!code || !ids.length) {
      return 'Indica la categoría oficial y al menos un producto.';
    }
    if (ids.length > TAX_REVIEW_MAX_PRODUCTS) {
      return `Se cambian máximo ${TAX_REVIEW_MAX_PRODUCTS} productos por paso.`;
    }
    const { items, missing } = await taxReview.evaluateProposals(
      ids.map((product_id) => ({
        product_id,
        fiscal_category_code: code,
        confidence: readConfidence(args.confidence) ?? 'baja',
        reason: cleanString(args.reason) ?? null,
        condition_ok: args.condition_ok === true,
        not_franchise: args.not_franchise === true,
      })),
    );
    const ready: Array<ProductTaxReviewItem & { change: ProductTaxChange }> =
      [];
    const aside = missing.map((id) => ({
      name: `Producto ${id}`,
      message: 'no está en el catálogo',
    }));
    for (const item of items) {
      if (item.change && !item.change.unchanged) {
        ready.push({ ...item, change: item.change });
      } else {
        aside.push({
          name: item.name,
          message:
            item.doubt ??
            (item.suggestion ? 'ya tiene ese impuesto' : item.reason),
        });
      }
    }
    return ready.length
      ? { items: ready, aside }
      : `No hay nada que cambiar. ${asideText(aside)}`;
  }
}

/** Resumen, grupos, dudas y los pasos de la tarjeta. */
function describeReview(
  items: ProductTaxReviewItem[],
  page: Pick<
    TaxReviewResult,
    'total' | 'next_after_id' | 'franchise_question'
  >,
  batch_id: string,
  can_approve: boolean,
) {
  const ready = items.flatMap((item) =>
    item.change && !item.change.unchanged && item.suggestion
      ? [{ ...item, change: item.change, suggestion: item.suggestion }]
      : [],
  );
  const groups = new Map<string, typeof ready>();
  for (const item of ready) {
    const key = `${item.suggestion.code}|${item.confidence}|${item.condition_ok}|${item.not_franchise}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  // Sin IVA en una tienda que no lo cobra: un aviso para todos, no uno por uno.
  const uncharged = items.filter(
    (item) =>
      item.status === 'sin_impuesto' && item.doubt === NOT_VAT_RESPONSIBLE,
  );
  // «¿Tu negocio es una franquicia?» se responde una vez para toda la carta,
  // aunque lleve platos, cafetería y bar.
  const business = items.filter((item) => item.asks_business);
  const dishes = new Map<string, ProductTaxReviewItem[]>();
  for (const item of business) {
    const code = item.suggestion?.code ?? '';
    dishes.set(code, [...(dishes.get(code) ?? []), item]);
  }
  const waiting = business.length;
  const both = business.filter((item) => item.asks_product).length;
  const doubts = items.filter(
    (item) => item.asks_product && !uncharged.includes(item),
  );
  const forbidden = items.filter((item) => item.vat_not_allowed);
  const unknown = items.filter((item) => item.status === 'sin_sugerencia');
  const correct = items.filter(
    (item) => item.status === 'correcto' && !item.vat_not_allowed,
  ).length;
  const priced = ready.filter((item) => item.change.price.changes).length;
  return {
    summary: [
      `Revisé ${plural(items.length)} de ${page.total}: ${correct} bien, ${ready.length} por cambiar, ${doubts.length} con duda y ${unknown.length} sin categoría clara.`,
      ready.length
        ? priced
          ? `El precio final al cliente cambia en ${plural(priced)}.`
          : 'El precio final al cliente no cambia.'
        : '',
      waiting
        ? `${plural(waiting)} espera${waiting === 1 ? '' : 'n'} una sola respuesta sobre tu negocio${both ? ` y ${both} de ellos, además, una propia` : ''}.`
        : '',
      forbidden.length
        ? `${plural(forbidden.length)} cobra${forbidden.length === 1 ? '' : 'n'} IVA, pero tu tienda no figura como responsable de IVA: así no se ${forbidden.length === 1 ? 'puede' : 'pueden'} vender.`
        : '',
      uncharged.length
        ? `${plural(uncharged.length)} sin IVA no se toca${uncharged.length === 1 ? '' : 'n'}: tu tienda no figura como responsable de IVA.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
    data: {
      batch_id,
      total: page.total,
      next_after_id: page.next_after_id,
      groups: [...groups.values()].map((group) => ({
        category: group[0].suggestion.category,
        tax: group[0].suggestion.tax,
        source: group[0].suggestion.source,
        condition: group[0].suggestion.condition,
        confidence: group[0].confidence,
        // id | producto | impuesto actual | problema | motivo | precio | ventas
        products: group.map((item) =>
          [
            item.product_id,
            item.name,
            item.current,
            item.status,
            item.reason,
            item.change.price.changes ? item.change.price.text : 'precio igual',
            item.recent_sales
              ? `${item.recent_sales} ventas en ${TAX_REVIEW_SALES_DAYS} días`
              : '',
          ]
            .filter(Boolean)
            .join(' | '),
        ),
      })),
      ...(waiting && {
        business_question: {
          question: page.franchise_question,
          products: waiting,
          lowers_tax: business.filter((item) => item.lowers).length,
          examples: business.slice(0, 5).map((item) => item.name),
          groups: [...dishes].map(([fiscal_category_code, group]) => ({
            fiscal_category_code,
            category: group[0].suggestion?.category,
            suggested: group[0].suggestion?.tax,
            product_ids: group.map((item) => item.product_id),
          })),
        },
      }),
      ...(forbidden.length && {
        vat_not_allowed: {
          products: forbidden.length,
          examples: forbidden.slice(0, 5).map((item) => item.name),
          product_ids: forbidden.map((item) => item.product_id),
          note: `${NOT_VAT_RESPONSIBLE} Mientras siga así, el sistema rechaza la venta de estos productos.`,
        },
      }),
      doubts: doubts.map((item) => ({
        product_id: item.product_id,
        name: item.name,
        current: item.current,
        suggested: item.suggestion?.tax,
        why: item.doubt,
        for: item.doubt_for,
      })),
      ...(uncharged.length && {
        not_vat_responsible: {
          products: uncharged.length,
          note: `${NOT_VAT_RESPONSIBLE} Si debería serlo, el contador lo confirma y se actualiza en los datos fiscales de la tienda.`,
        },
      }),
      without_suggestion: unknown.map(
        (item) =>
          `${item.product_id} | ${item.name} | ${item.product_type} | ${item.current}`,
      ),
      batch_steps: (can_approve ? [...groups.values()] : []).map((group) => ({
        tool: ASSIGN_PRODUCT_TAXES,
        arguments: {
          fiscal_category_code: group[0].suggestion.code,
          product_ids: group.map((item) => item.product_id),
          confidence: group[0].confidence,
          // Con varios motivos, la tarjeta los vuelve a armar con la tabla.
          reason: group.every((item) => item.reason === group[0].reason)
            ? group[0].reason
            : undefined,
          batch_id,
          ...(group[0].condition_ok && { condition_ok: true }),
          ...(group[0].not_franchise && { not_franchise: true }),
        },
        label: `${group[0].suggestion.category}: ${group[0].suggestion.tax} (${plural(group.length)})`,
      })),
    },
    next_step: [
      ready.length && !can_approve ? ASK_APPROVER : '',
      ready.length && can_approve
        ? `Una tarjeta admite hasta ${TAX_REVIEW_MAX_PRODUCTS} productos en total; si son más, propón esos y sigue con los demás cuando la aprueben. Para dejar uno por fuera, quita su id del paso. Si la persona solo pidió analizar, cuéntaselo y ofrece aplicarlo. Si pidió corregir, llama UNA vez a propose_write_batch con batch_steps tal cual: podrá aprobar todo o solo unos grupos.`
        : '',
      can_approve && ready.some((item) => item.confidence === 'media')
        ? 'Antes de proponer los de confianza media, comprueba que el nombre sí sea de esa categoría; si no, corrígelos con proposals.'
        : '',
      waiting
        ? 'business_question es sobre el negocio, no sobre cada producto: hazla UNA sola vez, di cuántos productos son y a cuántos les baja el impuesto. Si responde que NO es franquicia, vuelve a revisar los product_ids de todos sus grupos con proposals (el fiscal_category_code de su grupo, confidence media y not_franchise true). Si ya respondió en esta conversación, no la repitas en las páginas siguientes: usa la misma respuesta. Si SÍ es franquicia, no los cambies y di que lo resuelve el contador.'
        : '',
      forbidden.length
        ? 'De los de vat_not_allowed no digas que están bien: el contador confirma si la tienda debe ser responsable de IVA (se actualiza en sus datos fiscales) o si se les quita el IVA. No lo decidas tú.'
        : '',
      doubts.length
        ? 'Las dudas no se cambian. Las de «contador» no las vuelvas a enviar: di que las resuelve el contador. Las de «tienda» pregúntaselas a la persona, producto por producto; solo si las confirma, vuelve a revisar con proposals y condition_ok true (y not_franchise true si ya respondió eso).'
        : '',
      unknown.length
        ? 'Clasifica los de without_suggestion con get_official_tax_table y vuelve a revisar con proposals.'
        : '',
      page.next_after_id
        ? !can_approve
          ? `Quedan productos: sigue con after_id ${page.next_after_id} y el mismo batch_id.`
          : `Quedan productos: sigue con after_id ${page.next_after_id} y el mismo batch_id. Junta los batch_steps en una sola tarjeta solo si suman ${TAX_REVIEW_MAX_PRODUCTS} productos o menos; si no, propón primero estos.`
        : '',
      'Di siempre si el precio final cambia y que las facturas ya emitidas no cambian.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** Lo que la tarjeta mostró del producto: impuesto, precio final y condición. */
const approvedFingerprint = ({
  change,
  suggestion,
}: ProductTaxReviewItem & { change: ProductTaxChange }) =>
  [
    taxFingerprint(change.before),
    taxFingerprint(change.after),
    change.price.text,
    suggestion?.condition ?? '',
  ].join('>');

/** Un solo motivo para el grupo, aunque sus productos coincidan por varios. */
function groupReason(items: ReadonlyArray<{ reason: string }>): string {
  const reasons = [...new Set(items.map((item) => item.reason))];
  const more = reasons.length - 2;
  return `${reasons.slice(0, 2).join(' ')}${more > 0 ? ` Y ${more} motivos más.` : ''}`;
}

const revertSummary = (applied: number, failed: number) =>
  `${plural(applied)} con el impuesto que tenía${applied === 1 ? '' : 'n'} antes.${
    failed ? ` ${plural(failed)} sin tocar.` : ''
  }`;

const previewError = (message: string): ToolPreview => ({
  status: 'error',
  target: 'Impuestos de productos',
  changes: [],
  message,
  domain: 'products',
});

function asideText(rows: Array<{ name: string; message: string }>): string {
  if (!rows.length) return '';
  const shown = rows.slice(0, 5).map((row) => `${row.name}: ${row.message}`);
  const more = rows.length - shown.length;
  return `Sin cambiar: ${shown.join('; ')}${more > 0 ? `; y ${more} más` : ''}.`;
}

function readIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap((id) => toPositiveInt(id) ?? []))];
}

function readConfidence(value: unknown): TaxConfidence | null {
  return TAX_CONFIDENCES.find((level) => level === value) ?? null;
}

function readProposals(value: unknown): TaxProposalInput[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return 'proposals debe ser una lista.';
  const rows = new Map<number, TaxProposalInput>();
  for (const raw of value as Array<Record<string, unknown>>) {
    const product_id = toPositiveInt(raw?.product_id);
    const fiscal_category_code = cleanString(raw?.fiscal_category_code);
    if (!product_id || !fiscal_category_code) {
      return 'Cada propuesta lleva product_id y fiscal_category_code.';
    }
    rows.set(product_id, {
      product_id,
      fiscal_category_code,
      confidence: readConfidence(raw.confidence) ?? 'baja',
      reason: cleanString(raw.reason) ?? null,
      condition_ok: raw.condition_ok === true,
      not_franchise: raw.not_franchise === true,
    });
  }
  return [...rows.values()];
}

function readApproved(value: unknown): Record<string, string> | null {
  const items = (value as { items?: unknown } | undefined)?.items;
  return items && typeof items === 'object'
    ? (items as Record<string, string>)
    : null;
}

function batchIdOf(output: string): string | null {
  try {
    const id = JSON.parse(output)?.data?.batch_id;
    return isTaxBatchId(id) ? id : null;
  } catch {
    return null;
  }
}
