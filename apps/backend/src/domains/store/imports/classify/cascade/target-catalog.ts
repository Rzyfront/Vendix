import { Injectable, Optional } from '@nestjs/common';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  BULK_ENTITY_PROFILES,
  type EntityColumnProfile,
} from '../../../bulk-import/services/bulk-column-mapper.service';
import {
  IMPORT_MOVEMENT_CATALOG,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  importTargetEnabled,
  type FieldSpec,
  type FieldSpecType,
  type ImportDeferredKind,
  type ImportTargetKey,
  type MovementKind,
} from '../../contracts/imports-contract';
import { hasExistingHooks } from '../../match/import-existing.types';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { IMPORT_SKIP_CHOICE, IMPORT_TARGET_LABELS } from './target-labels';

/**
 * What the cascade knows about one importable target: its fields (with the
 * synonyms R matches), the field groups that must be present (cache miss
 * rule, R confidence) and its movements with their impact.
 */
export interface CascadeTargetSpec {
  key: ImportTargetKey;
  fields: readonly FieldSpec[];
  /** Each inner array is an OR group: at least one field of every group. */
  required_groups: readonly (readonly string[])[];
  movements: readonly MovementKind[];
  /** `high` = stock and accounting (D13, §3.3): K never decides there. */
  impact(movement: MovementKind): 'low' | 'high';
}

/**
 * Targets that specialize a more general one: a menu item is a product
 * listed in a menu and a service is a product of type service. In R a
 * specialized target only competes when it explains a column the general
 * target cannot (e.g. «Menú», «Sección», «Servicio», «Duración»); a plain
 * «Nombre · SKU · Precio» list is the general target, not a tie.
 */
export const IMPORT_TARGET_SPECIALIZES: Partial<Record<ImportTargetKey, ImportTargetKey>> = {
  menu_items: 'products',
  services: 'products',
};

/**
 * Targets R only recognises by a column that names the document. Lines of a
 * purchase order or a dispatch note («SKU · Producto · Cantidad · Costo»)
 * look like a stock count or a products list: without a «Pedido» /
 * «Remisión» column (or the POP/Remisiones context) document lines never win
 * nor tie in R, so those files keep the classification they had (D4).
 */
export const IMPORT_TARGET_SIGNAL_FIELDS: Partial<Record<ImportTargetKey, readonly string[]>> = {
  document_lines: ['order_ref'],
  // «SKU · Producto · Cantidad · Costo» alone is a catalogue or a count (u4-07).
  purchase_orders: ['invoice_number', 'nit'],
  // A stock sheet without its store is of ONE store (u3-19).
  org_inventory_adjustments: ['store'],
  // A stock sheet without batches keeps its module (u6-08).
  inventory_batches: ['batch'],
  // «Correo» or «Documento» alone is any list of people (u3-20).
  crm_segment_members: ['segment'],
};

/**
 * Targets that give way in R to a more general one when the table has one of
 * `fields`: a list of customers with their names and a «Segmento» column
 * creates customers, as before u3-20 (D11). The context that names the target
 * lifts it. The other target must be in the catalog and explain the table.
 */
export const IMPORT_TARGET_YIELDS_TO: Partial<
  Record<ImportTargetKey, { to: ImportTargetKey; fields: readonly string[] }>
> = {
  crm_segment_members: { to: 'customers', fields: ['customer_name'] },
  // Stock with a batch is of the module that keeps it, once it is on (u6-08), unless it is a count ({@link movesStock}).
  inventory_adjustments: { to: 'inventory_batches', fields: ['batch'] },
};

/** Words of a sheet that counts or corrects the stock instead of opening it. */
const MOVES_STOCK = /\b(conteos?|contad[oa]s?|counts?|ajustes?|adjustments?|bajas?|mermas?|danos?|danad[oa]s?|averias?|averiad[oa]s?|perdidas?|robos?|hurtos?)\b/;
/** Only as the reason of a row: «Vencimiento» is also the date of a batch. */
const REASON_OF_MOVE = /\b(vencimientos?|vencid[oa]s?|correccion(es)?|manual)\b/;
/** A file of one sheet nobody named: the name of the file speaks for it. */
const UNNAMED_SHEET = /^(hoja|sheet|libro)? ?\d*$/;

/**
 * Whether a table with stock counts or corrects it («Bajas», «Conteo», «Tipo
 * de ajuste», a reason of adjustment in its cells). Batches only open the
 * stock, so that table stays in inventory, which asks which of the three it is
 * (u6-08): taken as initial stock, five damaged units would add up.
 * `names`: the one of the sheet first, then its headers and those of the files.
 */
export function movesStock(names: { sheet: string; headers: readonly string[]; files: readonly string[] }, reasons: readonly string[]): boolean {
  const sheet = headerKey(names.sheet);
  const files = UNNAMED_SHEET.test(sheet) ? names.files.map((file) => headerKey(file.replace(/[_.-]+/g, ' '))) : [];
  const said = reasons.map(headerKey);
  return [sheet, ...names.headers.map(headerKey), ...files, ...said].some((name) => MOVES_STOCK.test(name)) || said.some((reason) => REASON_OF_MOVE.test(reason));
}

/**
 * Modules that are off and whose data an enabled one takes meanwhile: stock
 * with a batch is the initial stock, whose batch columns are ignored with a
 * notice (§5.3.2, §5.6; u6-08). Never offered, nor «aún no se importa aquí».
 */
export const IMPORT_DEFERRED_TAKEN_BY: Partial<Record<ImportDeferredKind, ImportTargetKey>> = {
  inventory_batches: 'inventory_adjustments',
};

/**
 * Required groups no field of the target says by itself: a member of a
 * segment is found by any one of these, and without one there is no customer
 * (a products list with «Segmento» is not a list of members).
 */
const IMPORT_TARGET_REQUIRED_GROUPS: Partial<Record<ImportTargetKey, readonly (readonly string[])[]>> = {
  crm_segment_members: [['document', 'email', 'phone', 'identifier']],
};

/**
 * Targets R only recognises when a header or the sheet names them. A list of
 * rooms is «Código · Tipo · Piso», words any catalogue has: without
 * «Habitación» / «Cuarto» (or the Rooms context) it never wins nor ties in R,
 * so those files keep the classification they had (D4). Tested on `headerKey`.
 */
export const IMPORT_TARGET_SIGNAL_NAMES: Partial<Record<ImportTargetKey, RegExp>> = {
  rooms: /\b(habitacion(es)?|cuartos?|rooms?)\b/,
  // «Sede» and «Sucursal» already name the warehouse of a count of one store.
  org_inventory_adjustments: /\b(tiendas?|puntos? de venta|stores?)\b/,
  // «Producto · Cantidad · Precio unitario · Valor total» is any stock list: a plan says so, or whose it is or what was paid.
  layaway_opening: /\b(plan(es)?|separes?|separad[oa]s?|apartad[oa]s?|layaway|abon(os?|ad[oa]s?)|pagad[oa]s?|cuotas?|clientes?|compradora?|titular|tercero|cedula)\b/,
};

/**
 * Targets that are a file format, not a table: only the format decides them.
 * The columns of an Excel never make it an electronic document (u3-18).
 */
export const IMPORT_FORMAT_TARGETS: ReadonlySet<ImportTargetKey> = new Set<ImportTargetKey>(['received_documents_xml']);

/**
 * Port of the targets the cascade may choose. Every table is classified
 * against ALL of them: the context hint never filters (D11).
 */
export abstract class CascadeTargetCatalog {
  abstract list(): readonly CascadeTargetSpec[];

  get(key: ImportTargetKey): CascadeTargetSpec | undefined {
    return this.list().find((spec) => spec.key === key);
  }
}

/** Movement impact when the target has no handler yet (D13: stock and accounting). */
export function defaultMovementImpact(movement: MovementKind): 'low' | 'high' {
  return IMPORT_MOVEMENT_CATALOG[movement]?.vex_handoff ? 'high' : 'low';
}

const CONTENT_HINT_TYPES: Readonly<Record<string, FieldSpecType>> = {
  money: 'money',
  integer: 'integer',
  code: 'string',
  email: 'email',
  phone: 'phone',
  date: 'date',
  text: 'text',
};

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * FieldSpecs of a legacy mapper profile (`bulk-column-mapper.service.ts`,
 * the R source named by §3.3) for a target whose v2 handler is not
 * registered yet. Its handler, once registered, replaces it.
 */
export function fieldsFromBulkProfile(profile: EntityColumnProfile): FieldSpec[] {
  const required = new Set(
    profile.requiredGroups.filter((group) => group.length === 1).map((g) => g[0]),
  );
  return Object.entries(profile.synonyms).map(([key, synonyms]) => ({
    key,
    label: capitalize(synonyms[0] ?? key.replace(/_/g, ' ')),
    type: CONTENT_HINT_TYPES[profile.contentHints[key] ?? ''] ?? 'string',
    required: required.has(key),
    synonyms: [...synonyms],
  }));
}

/** A value any document, code or barcode field takes. */
const PROBE_VALUE = '900123456';

/**
 * One group per required field, with the fields its adapter takes the key
 * from when the file does not bring it (R21-4: the NIT of a supplier for its
 * code). The adapter is asked (`deriveKeys`): there is no second list.
 */
function requiredGroupsOf(handler: object, fields: readonly FieldSpec[]): string[][] {
  const hooks = hasExistingHooks(handler) ? handler : null;
  return fields
    .filter((field) => field.required)
    .map(({ key }) => {
      if (!hooks?.derivedFields.includes(key)) return [key];
      const sources = fields.filter((f) => f.key !== key && !!hooks.deriveKeys({ [f.key]: PROBE_VALUE }).data[key]);
      return [key, ...sources.map((f) => f.key)];
    });
}

function isTargetKey(value: unknown): value is ImportTargetKey {
  return typeof value === 'string' && (IMPORT_TARGET_KEYS as readonly string[]).includes(value);
}

/**
 * Catalog backed by the target registry: every registered handler (v2 or the
 * F0 adapters that still coexist, D4) plus, for targets whose handler is not
 * registered yet, the legacy mapper profile of the same entity, so R and K
 * can already recognise them (§3.3).
 */
@Injectable()
export class RegistryCascadeTargetCatalog extends CascadeTargetCatalog {
  constructor(@Optional() private readonly registry?: ImportTargetRegistry) {
    super();
  }

  list(): readonly CascadeTargetSpec[] {
    const specs = new Map<ImportTargetKey, CascadeTargetSpec>();
    for (const handler of this.registry?.list() ?? []) {
      const fields = handler.fields ?? [];
      if (!isTargetKey(handler.key) || fields.length === 0) continue;
      const impactOf = (handler as { impact?: (m: MovementKind) => 'low' | 'high' }).impact;
      specs.set(handler.key, {
        key: handler.key,
        fields,
        required_groups: [...requiredGroupsOf(handler, fields), ...(IMPORT_TARGET_REQUIRED_GROUPS[handler.key] ?? [])],
        movements: [...handler.movements],
        impact: (movement) =>
          typeof impactOf === 'function'
            ? impactOf.call(handler, movement)
            : defaultMovementImpact(movement),
      });
    }
    for (const [entity, profile] of Object.entries(BULK_ENTITY_PROFILES)) {
      if (!isTargetKey(entity) || specs.has(entity)) continue;
      specs.set(entity, {
        key: entity,
        fields: fieldsFromBulkProfile(profile),
        required_groups: profile.requiredGroups.map((group) => [...group]),
        movements: [...IMPORT_TARGET_MOVEMENTS[entity]],
        impact: defaultMovementImpact,
      });
    }
    // Catalogue order: deterministic tie-breaks.
    return IMPORT_TARGET_KEYS.filter((key) => specs.has(key)).map((key) => specs.get(key)!);
  }
}

/** Fixed catalog (specs and tools): the given specs, in catalogue order. */
export class StaticCascadeTargetCatalog extends CascadeTargetCatalog {
  private readonly specs: readonly CascadeTargetSpec[];

  constructor(specs: readonly CascadeTargetSpec[]) {
    super();
    this.specs = IMPORT_TARGET_KEYS.flatMap((key) => specs.filter((s) => s.key === key));
  }

  list(): readonly CascadeTargetSpec[] {
    return this.specs;
  }
}

/** Answers of «¿A qué módulo va esta tabla?» when the cascade does not ask it: every module that is on, or leaving it out. */
export function importTargetChoices(catalog: Pick<CascadeTargetCatalog, 'list'>): { value: string; label: string }[] {
  return [
    ...catalog
      .list()
      .filter((spec) => importTargetEnabled(spec.key) && !IMPORT_FORMAT_TARGETS.has(spec.key))
      .map((spec) => ({ value: spec.key as string, label: IMPORT_TARGET_LABELS[spec.key] })),
    IMPORT_SKIP_CHOICE,
  ];
}
